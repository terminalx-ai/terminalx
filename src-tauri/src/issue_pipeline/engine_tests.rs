//! The pipeline run end to end against a world that answers as GitHub, git
//! and the sessions would. Every way it can stop short of a merge is here,
//! and the one way it merges.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Mutex;

use anyhow::{bail, Result};
use chrono::{DateTime, TimeDelta, Utc};

use crate::github::{PinnedMerge, PrCheck, PrSnapshot};
use crate::store::index::{IssueRef, SessionEntry};
use crate::store::projects::IssuePipelineSettings;

use super::engine::{self, act, answered, note_merge, note_tracker, poll, recover, resume, set_auto_merge, start, turn_completed, turn_failed, Action, AgentStop, Diff, Host, ResolverEnd, Workspace};
use super::carry::{BaseMerges, Carry};
use super::gate::StopReason;
use super::verdict::Severity;
use super::engine::set_resolve_conflicts;
use super::{store, MergedBy, Pipeline, SessionRef, Stage, State};

const C1: &str = "1111111111111111111111111111111111111111";
const C2: &str = "2222222222222222222222222222222222222222";
const C3: &str = "3333333333333333333333333333333333333333";
const C4: &str = "4444444444444444444444444444444444444444";
/// The base commit a conflict resolver is pinned to.
const BASE: &str = "5555555555555555555555555555555555555555";

fn launch_switches_are_independent_and_issue_defaults_respect_project_choices() {
    let _home = crate::store::temp_home();
    for issue in [github_issue(), linear_issue()] {
        for (merge, conflicts, expected) in [
            (None, None, (true, true)),
            (Some(false), None, (false, true)),
            (None, Some(false), (true, false)),
            (Some(true), Some(true), (true, true)),
        ] {
            let host = FakeHost::new(&issue);
            let id = uuid::Uuid::new_v4().to_string();
            host.world().sessions.insert(id.clone(), session(&id, Some(&issue)));
            let p = engine::start_with_switches(&host, &id, "t1", super::Switches { auto_merge: merge, resolve_conflicts: conflicts, ..Default::default() }, None, &super::SwitchActor::Person).unwrap();
            assert_eq!((p.auto_merge, p.resolve_conflicts), expected);
        }
        for (merge, conflicts, person, expected) in [
            (Some(false), None, false, (false, true)),
            (None, Some(false), false, (true, false)),
            (Some(false), Some(false), false, (false, false)),
            (None, None, true, (false, true)),
        ] {
            let host = FakeHost::new(&issue);
            host.world().settings.auto_merge = merge;
            host.world().settings.resolve_conflicts = conflicts;
            host.world().settings.require_person = person;
            let id = uuid::Uuid::new_v4().to_string();
            host.world().sessions.insert(id.clone(), session(&id, Some(&issue)));
            let p = engine::start_with_switches(&host, &id, "t1", super::Switches::default(), None, &super::SwitchActor::Person).unwrap();
            assert_eq!((p.auto_merge, p.resolve_conflicts), expected);
        }
    }
    let host = cloud_host(&linear_issue());
    let p = engine::start_with_switches(&host, "author", "t1", super::Switches { auto_merge: Some(true), resolve_conflicts: Some(true), ..Default::default() }, None, &super::SwitchActor::Person).unwrap();
    assert!(!p.auto_merge && p.resolve_conflicts);
}

fn switch_history_names_people_author_sessions_and_other_cli_sessions_and_survives_a_step() {
    use super::SwitchActor;
    let run = Run::start(&github_issue(), true);
    let author = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t1".into()) };
    let p = engine::set_auto_merge_by(&run.host, &run.id, false, author.clone()).unwrap();
    let event = p.events.last().unwrap();
    assert_eq!(event.actor.as_ref(), Some(&author));
    assert_eq!(event.session_id.as_deref(), Some("author"));
    assert!(event.message.contains("author session author through the CLI"));
    let mut stale = p.clone();
    let other = SwitchActor::Cli { session_id: Some("other".into()), tab_id: Some("t2".into()) };
    engine::set_resolve_conflicts_by(&run.host, &run.id, false, other.clone()).unwrap();
    engine::set_resolve_conflicts_by(&run.host, &run.id, true, SwitchActor::Person).unwrap();
    stale.record("2026-10-12T10:00:01.000Z", "note", "The step finished.");
    store::commit(&mut stale).unwrap();
    let p = store::get(&run.id).unwrap();
    assert!(!p.auto_merge && p.resolve_conflicts);
    let events: Vec<_> = p.events.iter().filter(|event| event.kind == "resolveConflicts").collect();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].actor.as_ref(), Some(&other));
    assert!(events[0].message.contains("session other through the CLI"));
    assert_eq!(events[1].actor, Some(SwitchActor::Person));
    assert!(events[1].message.contains("the person in the app"));
    let count = p.events.len();
    assert_eq!(engine::set_resolve_conflicts_by(&run.host, &run.id, true, SwitchActor::Person).unwrap().events.len(), count);
}

type Hook = Box<dyn FnOnce() + Send>;
type LocalHook = Box<dyn FnOnce(&FakeHost) -> Result<()> + Send>;

struct World {
    now: DateTime<Utc>,
    sessions: BTreeMap<String, SessionEntry>,
    settings: IssuePipelineSettings,
    workspace: Workspace,
    diff: Diff,
    /// The pull request as GitHub has it.
    pr: Option<PrSnapshot>,
    /// The ones from the same branch before it.
    earlier_prs: Vec<PrSnapshot>,
    /// The checks a commit gets when it is pushed.
    checks: Vec<PrCheck>,
    sent: Vec<(String, String)>,
    pushes: Vec<String>,
    resolution_push_targets: Vec<Option<super::ResolutionTarget>>,
    created: Vec<(String, String)>,
    associations: Vec<(String, String)>,
    association_error: bool,
    edited: Vec<String>,
    comments: Vec<String>,
    /// Issues opened: beside which one, title and body.
    issues: Vec<(Option<String>, String, String)>,
    issue_error: Option<String>,
    merges: Vec<(String, String)>,
    moved_to_review: Vec<String>,
    reviewers: u32,
    resolvers: u32,
    resolver_recovery: Option<crate::session::Warning>,
    resolver_stop_error: bool,
    remote_resolved: bool,
    conflict: bool,
    local_runs: Vec<(String, String)>,
    local_error: bool,
    startup_blocker: Option<String>,
    validation_pending: bool,
    /// Whether the base branch requires a check, reported or not. `None`: GitHub does not say.
    base_requires_checks: Option<bool>,
    /// The Apps that check nothing here. `None`: GitHub does not say.
    quiet_apps: Option<crate::github::QuietApps>,
    /// How often that was asked.
    quiet_apps_asked: usize,
    /// What happens on GitHub while it is.
    during_quiet_apps: Option<fn(&mut PrSnapshot)>,
    during_local: Option<LocalHook>,
    resolution_error: Option<String>,
    /// Merges TerminalX aborted: `(head, merge_head)`.
    aborts: Vec<(String, String)>,
    /// What git says when asked to abort a merge it will not.
    abort_error: Option<String>,
    reviewer_tabs: bool,
    announced: u32,
    during_changed: Option<Hook>,
    issue_body: Option<String>,
    push_error: Option<String>,
    send_error: Option<String>,
    merge_answer: Option<PinnedMerge>,
    merge_error: Option<String>,
    /// Something that happens in the world while the pipeline is reading the diff.
    during_diff: Option<Hook>,
    during_background_work: Option<Hook>,
    /// A commit something else makes in the checkout while the pipeline is reading the diff.
    commit_during_diff: Option<String>,
    /// A commit made at the moment of the push, after everything was read.
    commit_at_push: Option<String>,
    /// Reads of the pull request that still show the head from before the last push.
    stale_reads: u32,
    previous_head: Option<String>,
    pauses: u32,
    /// How long the pipeline waited before it asked GitHub again, each time.
    waits: Vec<u64>,
    /// What GitHub's next answers about pull requests fail with, the first one first.
    pr_errors: std::collections::VecDeque<String>,
    /// The next pull request is opened, and the answer that says so is lost.
    lost_create: Option<String>,
    /// A checkout on no branch only shows somebody else's commit.
    visiting: bool,
    settings_error: Option<String>,
    /// A merge that tells the test it has begun and waits to be let go.
    merge_hold: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
    /// A cloud workspace's runtime.
    cloud: bool,
    /// Each session's last finished turn, as its transcript has it.
    replies: BTreeMap<String, (DateTime<Utc>, String)>,
    /// Conversations whose agent process is running, by [`key`].
    running: BTreeSet<String>,
    /// Of those, the ones in a turn or with a prompt waiting.
    busy: BTreeSet<String>,
    /// Those with a message in the held queue.
    holding: BTreeSet<String>,
    /// Those a message of their team waits to wake.
    team_writes: BTreeSet<String>,
    /// Those whose agent does not run. Its tab says whether it was stopped for sitting idle.
    gone: BTreeSet<String>,
    /// Those whose turn began with a message not known to be a person's.
    by_agent: BTreeSet<String>,
    /// Asks the store whether a ticket's run goes on by itself, as a computer does.
    asks_the_store: bool,
    /// Agents TerminalX stopped, with the note left in each transcript.
    stopped_agents: Vec<(String, String)>,
    /// Pipeline helper tabs marked read when released.
    marked_read: Vec<String>,
    /// What each conversation's agent left running, by [`key`]: it goes
    /// with the agent when that is stopped.
    background: BTreeMap<String, String>,
    /// What git makes of the commits after the reviewed one; new work unless a test says.
    carry: Option<Carry>,
    /// The `(reviewed, head)` pairs the pipeline asked git about.
    carry_asked: Vec<(String, String)>,
    /// What asking git about them fails with.
    carry_error: Option<String>,
    /// The diff against a particular base, where it is not `diff`.
    diff_against: BTreeMap<String, Diff>,
    ci: ci_fix::CiWorld,
    server: ticket::ServerWorld,
}

struct FakeHost(Mutex<World>);

fn check(name: &str, state: &str) -> PrCheck {
    PrCheck { name: name.into(), state: state.into(), url: None, actions: None, ..Default::default() }
}

fn github_issue() -> IssueRef {
    IssueRef { provider: "github".into(), id: "433".into(), identifier: "#433".into(), title: "Open a pull request".into(), url: "https://github.com/acme/widgets/issues/433".into() }
}

fn linear_issue() -> IssueRef {
    IssueRef { provider: "linear".into(), id: "uuid-42".into(), identifier: "ENG-42".into(), title: "Fix login timeout".into(), url: "https://linear.app/acme/issue/ENG-42".into() }
}

fn session(id: &str, issue: Option<&IssueRef>) -> SessionEntry {
    serde_json::from_value(serde_json::json!({
        "id": id, "projectPath": "/repo", "cwd": "/repo/.raccoon/worktrees/433", "branch": "raccoon/433-open-a-pull-request",
        "worktreeName": "433-open-a-pull-request", "title": "Work", "issue": issue,
        "created": "2026-10-12T00:00:00.000Z", "modified": "2026-10-12T00:00:00.000Z",
        "tabs": [{"id": "t1", "harness": "claude", "model": "opus", "created": "2026-10-12T00:00:00.000Z"}],
    }))
    .unwrap()
}

impl FakeHost {
    fn new(issue: &IssueRef) -> Self {
        Self(Mutex::new(World {
            now: DateTime::parse_from_rfc3339("2026-10-12T10:00:00Z").unwrap().with_timezone(&Utc),
            sessions: BTreeMap::from([("author".to_string(), session("author", Some(issue)))]),
            settings: IssuePipelineSettings::default(),
            workspace: Workspace { head: C1.into(), branch: Some("raccoon/433-open-a-pull-request".into()), default_branch: Some("main".into()), dirty: Vec::new(), ahead_of_base: 2, merging: Vec::new() },
            diff: Diff { paths: vec!["src/lib/format.ts".into()], patch: "+++ b/src/lib/format.ts\n+export const pad = (n: number) => String(n).padStart(2);\n".into() },
            pr: None,
            earlier_prs: Vec::new(),
            checks: vec![check("build", "success")],
            sent: Vec::new(),
            pushes: Vec::new(),
            resolution_push_targets: Vec::new(),
            created: Vec::new(),
            associations: Vec::new(),
            association_error: false,
            edited: Vec::new(),
            comments: Vec::new(),
            issues: Vec::new(),
            issue_error: None,
            merges: Vec::new(),
            moved_to_review: Vec::new(),
            reviewers: 0,
            resolvers: 0,
            resolver_recovery: None,
            resolver_stop_error: false,
            remote_resolved: false,
            conflict: false,
            local_runs: Vec::new(),
            local_error: false,
            startup_blocker: None,
            validation_pending: false,
            base_requires_checks: None,
            quiet_apps: None,
            quiet_apps_asked: 0,
            during_quiet_apps: None,
            during_local: None,
            resolution_error: None,
            aborts: Vec::new(),
            abort_error: None,
            reviewer_tabs: false,
            announced: 0,
            during_changed: None,
            issue_body: Some("Sessions stop at code.".into()),
            push_error: None,
            send_error: None,
            merge_answer: None,
            merge_error: None,
            during_diff: None,
            during_background_work: None,
            commit_during_diff: None,
            commit_at_push: None,
            stale_reads: 0,
            previous_head: None,
            pauses: 0,
            waits: Vec::new(),
            pr_errors: Default::default(),
            lost_create: None,
            visiting: false,
            settings_error: None,
            merge_hold: None,
            cloud: false,
            replies: BTreeMap::new(),
            running: BTreeSet::new(),
            busy: BTreeSet::new(),
            holding: BTreeSet::new(),
            team_writes: BTreeSet::new(),
            gone: BTreeSet::new(),
            by_agent: BTreeSet::new(),
            asks_the_store: false,
            stopped_agents: Vec::new(),
            marked_read: Vec::new(),
            background: BTreeMap::new(),
            carry: None,
            carry_asked: Vec::new(),
            carry_error: None,
            diff_against: BTreeMap::new(),
            ci: Default::default(),
            server: Default::default(),
        }))
    }

    fn world(&self) -> std::sync::MutexGuard<'_, World> {
        self.0.lock().unwrap()
    }

    /// The author commits: the checkout moves to `commit`.
    fn commit(&self, commit: &str) {
        self.world().workspace.head = commit.into();
    }

    fn prompts_to(&self, session_id: &str) -> Vec<String> {
        self.world().sent.iter().filter(|(to, _)| to == session_id).map(|(_, prompt)| prompt.clone()).collect()
    }

    /// A conversation's agent is running; `busy` while it is in a turn.
    fn agent(&self, who: &SessionRef, busy: bool) {
        let mut world = self.world();
        world.running.insert(key(who));
        if busy {
            world.busy.insert(key(who));
        } else {
            world.busy.remove(&key(who));
        }
    }

    /// A conversation's agent left `what` running, or nothing.
    fn left_running(&self, who: &SessionRef, what: Option<&str>) {
        let mut world = self.world();
        match what {
            Some(what) => world.background.insert(key(who), what.into()),
            None => world.background.remove(&key(who)),
        };
    }

    fn stopped_agents(&self) -> Vec<String> {
        self.world().stopped_agents.iter().map(|(who, _)| who.clone()).collect()
    }

    /// The resolver has run `git merge --no-ff --no-commit` of the pinned base
    /// and not committed: every file the base brought in is uncommitted.
    fn half_merge(&self) {
        let mut world = self.world();
        world.workspace.merging = vec![BASE.into()];
        world.workspace.dirty = vec!["CHANGELOG.md".into(), "src/a.rs".into(), "src/b.rs".into()];
    }

    fn aborts(&self) -> Vec<(String, String)> {
        self.world().aborts.clone()
    }

}

impl Host for FakeHost {
    fn now(&self) -> DateTime<Utc> {
        self.world().now
    }

    fn cloud(&self) -> bool {
        self.world().cloud
    }

    fn last_reply(&self, session: &SessionRef) -> Option<(DateTime<Utc>, String)> {
        self.world().replies.get(&session.session_id).cloned()
    }

    fn agent_busy(&self, who: &SessionRef) -> bool {
        self.world().busy.contains(&key(who))
    }

    fn holds_message(&self, who: &SessionRef) -> bool {
        self.world().holding.contains(&key(who))
    }

    fn team_message_waits(&self, who: &SessionRef) -> bool {
        self.world().team_writes.contains(&key(who))
    }

    fn takes_a_message(&self, who: &SessionRef) -> bool {
        let world = self.world();
        super::host::takes_a_message(!world.gone.contains(&key(who)), world.sessions.get(&who.session_id), &who.tab_id)
    }

    fn unattended(&self, pipeline: &Pipeline) -> bool {
        self.world().asks_the_store && crate::automations::taken_up::is_unattended(pipeline)
    }

    fn asked_by_person(&self, who: &SessionRef) -> bool {
        !self.world().by_agent.contains(&key(who))
    }

    fn send_fix(&self, to: &SessionRef, prompt: &str, pipeline_id: &str) -> Result<()> {
        self.send(to, prompt)?;
        self.world().ci.turn_for = Some(pipeline_id.to_string());
        Ok(())
    }

    fn turn_for(&self, _who: &SessionRef, pipeline_id: &str) -> bool {
        self.world().ci.turn_for.as_deref() == Some(pipeline_id)
    }

    fn defer_ci_fix(&self, _pipeline_id: &str) -> bool {
        let mut world = self.world();
        world.ci.deferred += usize::from(world.ci.defers);
        world.ci.defers
    }

    fn run_attempts(&self, _pr_url: &str, runs: &[u64]) -> Result<Vec<crate::github::checks::RunAttempt>> {
        let world = self.world();
        if let Some(error) = &world.ci.attempt_error { bail!("{error}"); }
        Ok(runs.iter().map(|run_id| crate::github::checks::RunAttempt { run_id: *run_id, attempt: world.ci.attempt.0, finished: world.ci.attempt.1 }).collect())
    }

    fn rerun_failed(&self, _pr_url: &str, check_url: &str) -> Result<()> {
        let mut world = self.world();
        world.ci.reruns.push(check_url.to_string());
        if let Some(error) = world.ci.rerun_error.clone() { bail!("{error}"); }
        Ok(())
    }

    fn failed_logs(&self, _pr_url: &str, _head_sha: &str, _checks: &[PrCheck]) -> Result<crate::github::checks::FailedLogs> {
        let hook = self.world().ci.during_log.take();
        if let Some(hook) = hook { hook(); }
        let world = self.world();
        if let Some(error) = &world.ci.log_error { bail!("{error}"); }
        Ok(crate::github::checks::FailedLogs { text: world.ci.log.clone(), missing: world.ci.missing.clone(), ..Default::default() })
    }

    fn check_annotations(&self, _pr_url: &str, _head_sha: &str, checks: &[PrCheck]) -> Result<crate::github::checks::CheckAnnotations> {
        let mut world = self.world();
        world.ci.annotations_asked.push(checks.iter().map(|check| check.name.clone()).collect());
        if let Some(error) = &world.ci.annotations_error { bail!("{error}"); }
        Ok(world.ci.annotations.clone())
    }

    fn save_check_log(&self, _session_id: &str, log: &str) -> Result<std::path::PathBuf> {
        self.world().ci.saved.push(log.to_string());
        Ok("/store/check-failures.log".into())
    }

    fn gone(&self, _cwd: &Path, _from: &str, _to: &str) -> Result<Vec<(String, Option<String>)>> {
        Ok(self.world().ci.gone.clone())
    }

    fn unpushed(&self, _cwd: &Path, commit: &str) -> bool {
        let world = self.world();
        !world.pushes.iter().any(|pushed| pushed == commit) && world.pr.as_ref().is_none_or(|pr| pr.head_sha != commit)
    }

    fn stop_agent(&self, who: &SessionRef, note: &str) -> Result<AgentStop> {
        let mut world = self.world();
        if !world.running.contains(&key(who)) {
            return Ok(AgentStop::NotRunning);
        }
        if world.busy.contains(&key(who)) {
            return Ok(AgentStop::Busy);
        }
        world.running.remove(&key(who));
        world.background.remove(&key(who));
        world.stopped_agents.push((key(who), note.to_string()));
        Ok(AgentStop::Stopped)
    }

    fn mark_read(&self, who: &SessionRef) {
        self.world().marked_read.push(key(who));
    }

    fn background_work(&self, who: &SessionRef) -> Option<String> {
        let hook = self.world().during_background_work.take();
        if let Some(hook) = hook {
            hook();
        }
        self.world().background.get(&key(who)).cloned()
    }

    fn session(&self, session_id: &str) -> Result<SessionEntry> {
        self.world().sessions.get(session_id).cloned().ok_or_else(|| anyhow::anyhow!("session {session_id} not found"))
    }

    fn settings(&self, _project_path: &str) -> Result<IssuePipelineSettings> {
        let world = self.world();
        match &world.settings_error {
            Some(error) => bail!("{error}"),
            None => Ok(world.settings.clone()),
        }
    }

    fn pause(&self) {
        self.world().pauses += 1;
    }

    fn pause_for(&self, wait: std::time::Duration) {
        self.world().waits.push(wait.as_secs());
    }

    fn only_visits(&self, _cwd: &Path, _branch: &str, _since: &str) -> Result<bool> {
        Ok(self.world().visiting)
    }

    fn send(&self, to: &SessionRef, prompt: &str) -> Result<()> {
        let mut world = self.world();
        if let Some(error) = world.send_error.take() {
            bail!("{error}");
        }
        world.sent.push((to.session_id.clone(), prompt.to_string()));
        Ok(())
    }

    fn open_reviewer(&self, pipeline: &Pipeline, author: &SessionEntry) -> Result<SessionRef> {
        // As the app's: the reviewer runs on the author tab's agent.
        if author.tab(&pipeline.author.tab_id).is_none() { bail!("the author's conversation is gone"); }
        let mut world = self.world();
        world.reviewers += 1;
        let id = format!("reviewer-{}", world.reviewers);
        if world.reviewer_tabs {
            let mut tab = session("unused", None).tabs.remove(0);
            tab.id = id.clone();
            tab.title = Some("Reviewer".into());
            world.sessions.get_mut(&author.id).unwrap().tabs.push(tab);
            return Ok(SessionRef { session_id: author.id.clone(), tab_id: id });
        }

        let mut entry = session(&id, None);
        entry.cwd = author.cwd.clone();
        world.sessions.insert(id.clone(), entry);
        Ok(SessionRef { session_id: id, tab_id: "t1".into() })
    }

    fn startup_blocker(&self, _pipeline: &Pipeline, _new_validation: bool) -> Result<Option<String>> { Ok(self.world().startup_blocker.clone()) }

    fn validation_pending(&self, _pipeline: &Pipeline) -> Result<bool> { Ok(self.world().validation_pending) }

    fn run_local_check(&self, _pipeline: &Pipeline, _cwd: &Path, command: &str) -> Result<()> {
        let hook = {
            let mut world = self.world();
            let head = world.workspace.head.clone();
            world.local_runs.push((head, command.into()));
            if world.local_error { bail!("Local check command failed"); }
            world.during_local.take()
        };
        if let Some(hook) = hook { hook(self)?; }
        Ok(())
    }

    fn resolution_needed(&self, _cwd: &Path, _branch: &str, base: &str, required: bool, pr: Option<&PrSnapshot>) -> Result<Option<super::Resolution>> {
        let world = self.world();
        Ok((world.conflict || required).then(|| super::Resolution { head: world.workspace.head.clone(), remote_head: world.pr.as_ref().map(|pr| pr.head_sha.clone()), target: Some(super::ResolutionTarget { remote: "fixture".into(), repository: pr.and_then(|pr| pr.head_repository.clone()), url_hash: "fixture".into() }), base: base.into(), base_commit: BASE.into(), return_stage: Stage::Work, waiting_since: None }))
    }
    fn push_resolution(&self, cwd: &Path, resolution: &super::Resolution, _branch: &str, _head: &str) -> Result<()> {
        self.world().resolution_push_targets.push(resolution.target.clone());
        self.push(cwd)
    }
    fn resolver_failure(&self, who: &SessionRef) -> Result<Option<ResolverEnd>> {
        let world = self.world();
        Ok(if world.sessions.get(&who.session_id).and_then(|session| session.tab(&who.tab_id)).is_none() {
            Some(ResolverEnd::closed())
        } else { world.resolver_recovery.and_then(ResolverEnd::by) })
    }
    fn stop_resolver(&self, who: &SessionRef) -> Result<()> {
        let mut world = self.world();
        if world.resolver_stop_error { bail!("The resolver process exit could not be confirmed"); }
        world.busy.remove(&key(who));
        world.running.remove(&key(who));
        world.background.remove(&key(who));
        Ok(())
    }
    fn close_resolver(&self, who: &SessionRef) -> Result<()> {
        self.stop_resolver(who)?;
        let mut world = self.world();
        world.sessions.remove(&who.session_id);
        world.resolver_recovery = None;
        Ok(())
    }
    fn remote_resolution_complete(&self, _cwd: &Path, pr: &PrSnapshot) -> Result<bool> {
        Ok(self.world().remote_resolved && pr.mergeable != "CONFLICTING" && !matches!(pr.merge_state.as_str(), "DIRTY" | "BEHIND"))
    }
    fn adopt_remote_head(&self, _cwd: &Path, head: &str) -> Result<()> {
        let mut world = self.world();
        if !world.workspace.dirty.is_empty() || !world.workspace.merging.is_empty() { bail!("Unfinished checkout changes"); }
        world.workspace.head = head.into();
        Ok(())
    }
    fn open_resolver(&self, pipeline: &Pipeline, author: &SessionEntry) -> Result<SessionRef> {
        if author.tab(&pipeline.author.tab_id).is_none() { bail!("the author's conversation is gone"); }
        let mut world = self.world();
        world.resolvers += 1;
        let id = if world.resolvers == 1 { "resolver".into() } else { format!("resolver-{}", world.resolvers) };
        let mut resolver = session(&id, None);
        resolver.cwd = author.cwd.clone();
        world.sessions.insert(resolver.id.clone(), resolver);
        Ok(SessionRef { session_id: id, tab_id: "t1".into() })
    }
    fn verify_resolution(&self, _cwd: &Path, resolution: &super::Resolution, head: &str, _branch: &str) -> Result<()> {
        let world = self.world();
        if let Some(error) = &world.resolution_error { bail!("{error}"); }
        if resolution.remote_head != world.pr.as_ref().map(|pr| pr.head_sha.clone()) { bail!("Someone pushed during resolution"); }
        if head == resolution.head { bail!("No merge commit was made"); }
        Ok(())
    }

    fn base_merges(&self, _cwd: &Path, reviewed: &str, head: &str, _pr: &PrSnapshot) -> Result<Carry> {
        let mut world = self.world();
        world.carry_asked.push((reviewed.into(), head.into()));
        if let Some(error) = &world.carry_error { bail!("{error}"); }
        Ok(world.carry.clone().unwrap_or_else(|| Carry::NewWork(format!("{} is a commit of its own", &head[..10]))))
    }

    fn abort_merge(&self, _cwd: &Path, head: &str, merge_head: &str) -> Result<()> {
        let mut world = self.world();
        if let Some(error) = world.abort_error.take() {
            bail!("{error}");
        }
        // `unfinished_merge::abort`'s own check.
        if world.workspace.head != head || world.workspace.merging != [merge_head] {
            bail!("The checkout no longer holds that merge.");
        }
        world.aborts.push((head.into(), merge_head.into()));
        world.workspace.merging.clear();
        world.workspace.dirty.clear();
        Ok(())
    }

    fn workspace(&self, _cwd: &Path) -> Result<Workspace> {
        Ok(self.world().workspace.clone())
    }

    fn base_ref(&self, _cwd: &Path, base_branch: &str) -> String {
        format!("origin/{base_branch}")
    }

    fn diff(&self, _cwd: &Path, base: &str, _head: &str) -> Result<Diff> {
        let hook = self.world().during_diff.take();
        if let Some(hook) = hook {
            hook();
        }
        let mut world = self.world();
        if let Some(commit) = world.commit_during_diff.take() {
            world.workspace.head = commit;
        }
        Ok(world.diff_against.get(base).cloned().unwrap_or_else(|| world.diff.clone()))
    }

    fn push(&self, cwd: &Path) -> Result<()> {
        let head = {
            let mut world = self.world();
            if let Some(late) = world.commit_at_push.take() { world.workspace.head = late; }
            world.workspace.head.clone()
        };
        self.push_commit(cwd, "", "", &head)
    }

    fn push_commit(&self, _cwd: &Path, _branch: &str, _to: &str, commit: &str) -> Result<()> {
        let mut world = self.world();
        if let Some(late) = world.commit_at_push.take() { world.workspace.head = late; }
        if let Some(error) = world.push_error.take() {
            bail!("{error}");
        }
        let head = commit.to_string();
        world.pushes.push(head.clone());
        let checks = world.checks.clone();
        let mut previous = None;
        if let Some(pr) = world.pr.as_mut().filter(|pr| pr.state == "OPEN") {
            previous = Some(std::mem::replace(&mut pr.head_sha, head));
            pr.checks = checks;
        }
        world.previous_head = previous;
        Ok(())
    }

    fn open_pull_request(&self, _cwd: &Path, _branch: &str) -> Result<Option<PrSnapshot>> {
        let mut world = self.world();
        if let Some(error) = world.pr_errors.pop_front() { bail!("{error}"); }
        Ok(world.pr.clone().filter(|pr| pr.state == "OPEN"))
    }

    fn create_pull_request(&self, _cwd: &Path, title: &str, body: &str) -> Result<u64> {
        let mut world = self.world();
        world.created.push((title.to_string(), body.to_string()));
        let Some(head) = world.pushes.last().cloned() else {
            bail!("the branch was never pushed");
        };
        let before = world.pr.take();
        let number = before.as_ref().map_or(7, |before| before.number + 1);
        world.earlier_prs.extend(before);
        world.pr = Some(PrSnapshot {
            number,
            url: format!("https://github.com/acme/widgets/pull/{number}"),
            title: title.into(),
            body: body.into(),
            state: "OPEN".into(),
            is_draft: false,
            base: "main".into(),
            head: "raccoon/433-open-a-pull-request".into(),
            head_sha: head,
            head_repository: Some("acme/widgets".into()),
            mergeable: "MERGEABLE".into(),
            merge_state: "CLEAN".into(),
            review_decision: None,
            checks: world.checks.clone(),
            required_checks: None,
            checks_unread: false,
            validation: Some(vec![check("CI", "success")]),
        });
        if let Some(error) = world.lost_create.take() { bail!("{error}"); }
        Ok(number)
    }

    fn associate_pull_request(&self, session_id: &str, _cwd: &Path, pr: &PrSnapshot) -> Result<()> {
        let mut world = self.world();
        if world.association_error { bail!("Could not associate the pull request."); }
        world.associations.push((session_id.into(), pr.url.clone()));
        Ok(())
    }

    fn pull_request(&self, _cwd: &Path, number: u64) -> Result<PrSnapshot> {
        let mut world = self.world();
        if let Some(error) = world.pr_errors.pop_front() { bail!("{error}"); }
        if let Some(earlier) = world.earlier_prs.iter().find(|pr| pr.number == number) { return Ok(earlier.clone()); }
        let mut pr = world.pr.clone().ok_or_else(|| anyhow::anyhow!("no pull request"))?;
        // GitHub still showing the head from before the push.
        if world.stale_reads > 0 {
            world.stale_reads -= 1;
            if let Some(previous) = world.previous_head.clone() {
                pr.head_sha = previous;
            }
        }
        Ok(pr)
    }

    fn base_requires_checks(&self, _pr: &PrSnapshot) -> Result<bool> {
        self.world().base_requires_checks.ok_or_else(|| anyhow::anyhow!("HTTP 502"))
    }

    fn quiet_apps(&self, pr_url: &str, base: &str) -> Result<crate::github::QuietApps> {
        assert!(pr_url.ends_with("/pull/7") && base == "main", "{pr_url} into {base}");
        let mut world = self.world();
        world.quiet_apps_asked += 1;
        if let Some(meanwhile) = world.during_quiet_apps.take() { meanwhile(world.pr.as_mut().unwrap()); }
        world.quiet_apps.clone().ok_or_else(|| anyhow::anyhow!("HTTP 502"))
    }

    fn edit_pull_request_body(&self, _cwd: &Path, _number: u64, body: &str) -> Result<()> {
        let mut world = self.world();
        if world.server.may_not_write { bail!("HTTP 403: Resource not accessible by integration"); }
        world.edited.push(body.to_string());
        if let Some(pr) = world.pr.as_mut() {
            pr.body = body.to_string();
        }
        Ok(())
    }

    fn comment(&self, _cwd: &Path, number: u64, body: &str) -> Result<String> {
        let mut world = self.world();
        assert!(world.earlier_prs.iter().all(|pr| pr.number != number), "a comment on a pull request that is over");
        if world.server.may_not_write { bail!("HTTP 403: Resource not accessible by integration"); }
        world.comments.push(body.to_string());
        Ok(format!("https://github.com/acme/widgets/pull/7#issuecomment-{}", world.comments.len()))
    }

    fn merge(&self, _cwd: &Path, number: u64, method: &str, commit: &str) -> Result<PinnedMerge> {
        assert!(self.world().earlier_prs.iter().all(|pr| pr.number != number), "a merge of a pull request that is over");
        let hold = self.world().merge_hold.take();
        if let Some((begun, release)) = hold {
            begun.send(()).unwrap();
            release.recv().unwrap();
        }
        let mut world = self.world();
        world.merges.push((method.to_string(), commit.to_string()));
        if let Some(error) = world.merge_error.take() {
            bail!("{error}");
        }
        if let Some(answer) = world.merge_answer.take() {
            return Ok(answer);
        }
        let pr = world.pr.as_mut().expect("a pull request to merge");
        // GitHub's own check of `--match-head-commit`.
        if pr.head_sha != commit {
            return Ok(PinnedMerge::HeadMoved { head: pr.head_sha.clone() });
        }
        pr.state = "MERGED".into();
        Ok(PinnedMerge::Merged)
    }

    fn clear_dead_locks(&self, _cwd: &Path, _branch: &str) -> Vec<String> {
        std::mem::take(&mut self.world().server.locks)
    }

    fn broken_turn(&self, who: &SessionRef) -> Option<DateTime<Utc>> {
        self.world().server.broken.get(&key(who)).copied()
    }

    fn signed_in(&self, _who: &SessionRef) -> Result<()> {
        if self.world().server.signed_out { bail!("the agent (claude) is not signed in in this workspace"); }
        Ok(())
    }

    fn ask_to_merge(&self, ask: &super::ticket::MergeAsk) -> Result<super::ticket::MergeAnswer> {
        ticket::answer(self, ask)
    }

    fn issue_body(&self, _project_path: &str, _issue: &IssueRef) -> Option<String> {
        self.world().issue_body.clone()
    }

    fn open_issue(&self, _cwd: &Path, pr_url: &str, beside: Option<&IssueRef>, title: &str, body: &str) -> Result<(String, String)> {
        let mut world = self.world();
        assert_eq!(pr_url, "https://github.com/acme/widgets/pull/7");
        if let Some(error) = &world.issue_error { bail!("{error}"); }
        world.issues.push((beside.map(|issue| issue.identifier.clone()), title.into(), body.into()));
        let number = 500 + world.issues.len();
        Ok((format!("#{number}"), format!("https://github.com/acme/widgets/issues/{number}")))
    }

    fn move_to_review(&self, issue: &IssueRef) -> Result<Option<String>> {
        if issue.provider != "linear" {
            return Ok(None);
        }
        self.world().moved_to_review.push(issue.identifier.clone());
        Ok(Some(format!("Moved {} to In Review in Linear.", issue.identifier)))
    }

    fn changed(&self, _pipeline: &Pipeline) {
        let hook = { let mut world = self.world(); world.announced += 1; world.during_changed.take() };
        if let Some(hook) = hook { hook(); }
    }
}

/// The author's last message of a turn.
fn done(summary: &str) -> String {
    format!("All committed.\n\n```terminalx-status\n{{\"status\": \"done\", \"checks\": \"passed\", \"summary\": \"{summary}\"}}\n```")
}

/// The reviewer's last message of a turn.
fn reviewed(commit: &str, verdict: &str, findings: &str) -> String {
    reviewed_with(commit, verdict, findings, "not_needed")
}

fn reviewed_with(commit: &str, verdict: &str, findings: &str, security: &str) -> String {
    format!("Read it.\n\n```terminalx-review\n{{\"commit\": \"{commit}\", \"verdict\": \"{verdict}\", \"securityPass\": \"{security}\", \"checks\": \"passed\", \"findings\": {findings}}}\n```")
}

/// A verdict that says what the reviewer's own checks came to.
fn reviewed_checks(commit: &str, verdict: &str, checks: &str, note: &str) -> String {
    format!("Read it.\n\n```terminalx-review\n{{\"commit\": \"{commit}\", \"verdict\": \"{verdict}\", \"securityPass\": \"not_needed\", \"checks\": \"{checks}\", \"checksNote\": \"{note}\", \"findings\": []}}\n```")
}

/// The reviewer ends its turn to wait for checks it started.
fn pending_review(commit: &str, reason: &str) -> String {
    format!("The tests are still running.\n\n```terminalx-review\n{{\"commit\": \"{commit}\", \"verdict\": \"pending\", \"reason\": \"{reason}\"}}\n```")
}

fn key(who: &SessionRef) -> String {
    format!("{}/{}", who.session_id, who.tab_id)
}

fn author_tab() -> SessionRef {
    SessionRef { session_id: "author".into(), tab_id: "t1".into() }
}

const HIGH: &str = r#"[{"severity": "high", "title": "Off by one", "file": "src/lib/format.ts", "line": 3}]"#;
const LOW: &str = r#"[{"severity": "low", "title": "Name could be clearer"}]"#;

struct Run {
    _home: crate::store::TempHome,
    host: FakeHost,
    id: String,
}

impl Run {
    /// A session started from an issue, with the issue's switch as given.
    fn start(issue: &IssueRef, auto_merge: bool) -> Self {
        Self::start_in(FakeHost::new(issue), auto_merge)
    }

    fn start_in(host: FakeHost, auto_merge: bool) -> Self {
        Self::start_with(host, Some(auto_merge), None)
    }

    /// With the issue's text as the session was started with it.
    fn start_with(host: FakeHost, auto_merge: Option<bool>, issue_body: Option<&str>) -> Self {
        let home = crate::store::temp_home();
        let pipeline = start(&host, "author", "t1", auto_merge, issue_body).unwrap();
        Self { _home: home, host, id: pipeline.id }
    }

    fn pipeline(&self) -> Pipeline {
        store::get(&self.id).unwrap()
    }

    fn author(&self, message: &str) -> Pipeline {
        turn_completed(&self.host, "author", "t1", Some(message));
        self.pipeline()
    }

    /// The reviewer answers, a few minutes after it was asked.
    fn reviewer(&self, message: &str) -> Pipeline {
        self.reviewer_after(TimeDelta::minutes(4), message)
    }

    fn reviewer_after(&self, took: TimeDelta, message: &str) -> Pipeline {
        self.host.world().now += took;
        let reviewer = self.pipeline().reviewer.expect("a reviewer session");
        turn_completed(&self.host, &reviewer.session_id, &reviewer.tab_id, Some(message));
        self.pipeline()
    }

    /// Work done, pull request open, reviewer asked to read C1.
    fn to_review(&self) -> Pipeline {
        let pipeline = self.author(&done("Pads the minutes."));
        assert_eq!((pipeline.stage, pipeline.state), (Stage::Review, State::Working), "{:?}", pipeline.note);
        pipeline
    }

    /// Reviewed clean at C1, with whatever the gate then decided.
    fn to_gate(&self) -> Pipeline {
        self.to_review();
        self.reviewer(&reviewed(C1, "merge", "[]"))
    }

    fn poll(&self) -> Pipeline {
        // Past the pause between looks at a parked pipeline.
        self.host.world().now += TimeDelta::minutes(6);
        poll(&self.host);
        self.pipeline()
    }

    /// A look at it, `minutes` after the last thing that happened.
    fn look_after(&self, minutes: i64) -> Pipeline {
        self.host.world().now += TimeDelta::minutes(minutes);
        poll(&self.host);
        self.pipeline()
    }

    fn kinds(&self) -> Vec<String> {
        self.pipeline().events.iter().map(|event| event.kind.clone()).collect()
    }

    fn merges(&self) -> Vec<(String, String)> {
        self.host.world().merges.clone()
    }
}

// ---- acceptance: the switch off ------------------------------------------------

fn with_the_switch_off_an_issue_session_ends_reviewed_and_ready_and_nothing_merges() {
    let run = Run::start(&github_issue(), false);
    let started = run.pipeline();
    assert_eq!((started.stage, started.state, started.auto_merge), (Stage::Work, State::Working, false));
    assert_eq!(started.max_rounds, 3);

    // The author reports the work done and its checks passing: TerminalX pushes and opens the pull request.
    let reviewing = run.to_review();
    assert_eq!(run.host.world().pushes, [C1]);
    assert_eq!(run.host.world().created, [("Open a pull request".to_string(), "Pads the minutes.\n\nCloses #433".to_string())]);
    let expected_url = run.host.world().pr.as_ref().unwrap().url.clone();
    assert_eq!(run.host.world().associations, [("author".into(), expected_url)]);
    let link = reviewing.pr.clone().unwrap();
    assert_eq!((link.number, link.base.as_str()), (7, "main"));

    // The reviewer is another session, in the same checkout, told the commit and not the author's account.
    let reviewer = reviewing.reviewer.clone().unwrap();
    assert_ne!(reviewer.session_id, reviewing.author.session_id);
    assert_eq!(run.host.world().sessions[&reviewer.session_id].cwd, "/repo/.raccoon/worktrees/433");
    let asked = run.host.prompts_to(&reviewer.session_id);
    assert_eq!(asked.len(), 1);
    assert!(asked[0].contains(&format!("Commit to review: {C1}")) && asked[0].contains(&format!("git diff origin/main...{C1}")));
    assert!(asked[0].contains("> Sessions stop at code."));
    assert!(!asked[0].contains("Pads the minutes"), "the reviewer is not given the author's conclusion");
    assert_eq!((reviewing.round, reviewing.review_commit.as_deref()), (1, Some(C1)));

    // A clean verdict on that commit: posted on the pull request, and left for a person.
    run.host.world().settings.small_findings = Some("leave".into());
    let ready = run.reviewer(&reviewed(C1, "merge", LOW));
    assert_eq!((ready.stage, ready.state), (Stage::Merge, State::ReadyToMerge));
    assert_eq!(ready.reason, Some(StopReason::AutoMergeOff));
    assert_eq!(ready.verdict.as_ref().unwrap().commit, C1);
    let comments = run.host.world().comments.clone();
    assert_eq!(comments.len(), 1);
    assert!(comments[0].contains("no blocking findings") && comments[0].contains("Name could be clearer"));
    assert!(run.merges().is_empty());
    assert_eq!(run.kinds(), ["started", "workDone", "pullRequest", "reviewRequested", "verdict", "findingsPosted", "readyToMerge"]);

    // Looked at again and again, it stays where it is.
    assert_eq!(run.poll().state, State::ReadyToMerge);
    assert!(run.merges().is_empty());
    // The record links the sessions and the pull request.
    let record = run.pipeline().events;
    assert_eq!(record[0].session_id.as_deref(), Some("author"));
    assert_eq!(record[2].url.as_deref(), Some("https://github.com/acme/widgets/pull/7"));
    assert_eq!((record[3].session_id.as_deref(), record[3].commit.as_deref()), (Some(reviewer.session_id.as_str()), Some(C1)));
    assert_eq!(record[5].url.as_deref(), Some("https://github.com/acme/widgets/pull/7#issuecomment-1"));
}

fn a_session_without_an_issue_opens_reviews_and_merges_without_tracker_updates() {
    let host = FakeHost::new(&github_issue());
    host.world().sessions.get_mut("author").unwrap().issue = None;
    let run = Run::start_in(host, true);
    assert!(run.pipeline().issue.is_none());
    run.to_review();
    assert_eq!(run.host.world().created, [("Work".to_string(), "Pads the minutes.".to_string())]);
    assert!(run.host.world().moved_to_review.is_empty());
    let merged = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(merged.state, State::Merged);
}

// ---- acceptance: the switch on --------------------------------------------------

fn with_the_switch_on_a_clean_pull_request_merges_at_the_reviewed_commit() {
    let run = Run::start(&github_issue(), true);
    let merged = run.to_gate();
    assert_eq!((merged.stage, merged.state), (Stage::Merge, State::Merged));
    assert_eq!(run.merges(), [("merge".to_string(), C1.to_string())]);
    let record = merged.merged.unwrap();
    assert_eq!((record.commit.as_str(), record.by), (C1, MergedBy::Pipeline));
    let last = merged.events.last().unwrap();
    assert_eq!((last.kind.as_str(), last.commit.as_deref()), ("merged", Some(C1)));
    assert_eq!(last.message, "TerminalX merged pull request #7 at 1111111111 into main.");
    // Nothing merges twice.
    run.poll();
    assert_eq!(run.merges().len(), 1);
}

fn the_projects_merge_method_is_the_one_used() {
    let host = FakeHost::new(&github_issue());
    host.world().settings.merge_method = "squash".into();
    let run = Run::start_in(host, true);
    run.to_gate();
    assert_eq!(run.merges(), [("squash".to_string(), C1.to_string())]);
}

fn an_open_finding_goes_back_to_the_author_and_the_new_head_is_reviewed_before_it_merges() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let addressing = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!((addressing.stage, addressing.state), (Stage::Address, State::Working));
    assert!(run.merges().is_empty());
    assert!(run.host.world().comments[0].contains("changes requested") && run.host.world().comments[0].contains("Off by one"));
    let to_author = run.host.prompts_to("author");
    assert_eq!(to_author.len(), 1);
    assert!(to_author[0].contains("Off by one (`src/lib/format.ts:3`)") && to_author[0].contains("review 1 of 3") && to_author[0].contains("Do not push"));

    // The author fixes and commits; TerminalX pushes and the same reviewer reads the new head.
    run.host.commit(C2);
    let reviewing = run.author(&done("Fixed."));
    assert_eq!((reviewing.stage, reviewing.round, reviewing.review_commit.as_deref()), (Stage::Review, 2, Some(C2)));
    assert_eq!(run.host.world().pushes, [C1, C2]);
    assert_eq!(run.host.world().reviewers, 1, "one reviewer for every round");
    let reviewer = reviewing.reviewer.clone().unwrap();
    let again = run.host.prompts_to(&reviewer.session_id);
    assert_eq!(again.len(), 2);
    assert!(again[1].contains(&format!("Commit to review: {C2}")) && again[1].contains("git diff 1111111111..2222222222"));

    let merged = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!(merged.state, State::Merged);
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
    assert_eq!(run.host.world().comments.len(), 2);
}

fn an_open_finding_of_medium_or_higher_does_not_merge_even_under_a_verdict_of_merge() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let pipeline = run.reviewer(&reviewed(C1, "merge", r#"[{"severity": "medium", "title": "Unchecked index"}]"#));
    // The findings are what count: it goes back to the author, not to GitHub.
    assert_eq!(pipeline.stage, Stage::Address);
    assert!(run.merges().is_empty());
}

fn the_review_rounds_are_capped_and_then_it_is_a_persons() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    run.host.commit(C2);
    run.author(&done("Second try."));
    run.reviewer(&reviewed(C2, "changes", HIGH));
    run.host.commit(C3);
    let third = run.author(&done("Third try."));
    assert_eq!((third.stage, third.round), (Stage::Review, 3));
    let stopped = run.reviewer(&reviewed(C3, "changes", HIGH));
    assert_eq!((stopped.stage, stopped.state), (Stage::Review, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::RoundLimit { rounds: 3, count: 1, worst: Some(Severity::High) }));
    // The open findings stay on the page, and the author is not sent round four.
    assert_eq!(stopped.verdict.as_ref().unwrap().findings[0].title, "Off by one");
    assert_eq!(run.host.prompts_to("author").len(), 2);
    assert!(run.merges().is_empty());

    // A person may still ask for one more review; the cap was the pipeline's, not theirs.
    run.host.commit(C4);
    run.host.world().pr.as_mut().unwrap().head_sha = C4.into();
    let asked = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((asked.stage, asked.round, asked.max_rounds), (Stage::Review, 4, 4));
    assert_eq!(run.reviewer(&reviewed(C4, "merge", "[]")).state, State::Merged);
}

fn a_failing_check_does_not_merge_and_a_rerun_that_passes_does() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("build", "success"), check("test", "failure")];
    let run = Run::start_in(host, true);
    let stopped = run.to_gate();
    assert_eq!((stopped.stage, stopped.state), (Stage::Merge, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::ChecksFailed { names: vec!["test".into()] }));
    assert!(run.merges().is_empty());
    // The same commit, checks rerun and green: every condition now holds for it.
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success"), check("test", "success")];
    assert_eq!(run.poll().state, State::Merged);
    assert_eq!(run.merges(), [("merge".to_string(), C1.to_string())]);
}

fn checks_still_running_are_waited_for_and_left_to_a_person_if_they_never_finish() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("build", "in_progress"), check("desktop (windows-latest)", "queued")];
    let run = Run::start_in(host, true);
    let waiting = run.to_gate();
    assert_eq!((waiting.stage, waiting.state), (Stage::Merge, State::Waiting));
    assert_eq!(waiting.note.as_deref(), Some("Waiting for checks on 1111111111: build and desktop (windows-latest)."));
    assert!(run.merges().is_empty());

    run.host.world().pr.as_mut().unwrap().checks[0].state = "success".into();
    let still = run.poll();
    assert_eq!(still.state, State::Waiting);
    assert_eq!(still.note.as_deref(), Some("Waiting for checks on 1111111111: desktop (windows-latest)."));

    // An hour on, the queued job has no runner and never will.
    run.host.world().now += TimeDelta::minutes(60);
    let stalled = run.poll();
    assert_eq!(stalled.state, State::NeedsYou);
    assert_eq!(stalled.reason, Some(StopReason::ChecksStalled { names: vec!["desktop (windows-latest)".into()], minutes: 60 }));
    assert!(run.merges().is_empty());

    // The project names it as a check that never holds a merge.
    run.host.world().settings.ignored_checks = vec!["windows-latest".into()];
    assert_eq!(run.poll().state, State::Merged);
}

/// A pipeline waiting on checks, as the issue page's check list reads it
/// (`issuePipeline.test.ts` reads the same file).
fn a_wait_on_checks_is_stored_in_the_shape_the_issue_page_reads() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!("../fixtures/issue_pipeline_checks.json")).unwrap();
    let pipeline: Pipeline = serde_json::from_value(fixture.clone()).unwrap();
    assert_eq!(serde_json::to_value(&pipeline).unwrap(), fixture);
    let checks = pipeline.checks.as_ref().unwrap();
    assert_eq!((pipeline.state, checks.limit_minutes, checks.since.as_deref()), (State::Waiting, engine::CHECKS_WAIT_MINUTES, pipeline.waiting_since.as_deref()));
    // What the engine produces has the same keys, for the list and for each kind of check in it.
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![
        PrCheck { actions: Some(crate::github::checks::ActionsCheck { run_id: 90, job_id: Some(5) }), summary: Some("macOS".into()), ..timed("check", "in_progress", "2026-11-11T10:00:00Z") },
        PrCheck { completed_at: Some("2026-11-11T10:04:00Z".into()), actions: Some(crate::github::checks::ActionsCheck { run_id: 90, job_id: Some(6) }), ..timed("headless-serve", "success", "2026-11-11T10:00:00Z") },
    ];
    let run = Run::start_in(host, true);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().required_checks = Some(vec!["check".into(), "desktop-platforms".into(), "headless-serve".into()]);
    let produced = serde_json::to_value(run.reviewer(&reviewed(C1, "merge", "[]"))).unwrap();
    let keys = |value: &serde_json::Value| value.as_object().map(|object| object.keys().cloned().collect::<std::collections::BTreeSet<_>>()).unwrap_or_default();
    assert_eq!(keys(&produced["checks"]), keys(&fixture["checks"]));
    let by_name = |value: &serde_json::Value, name: &str| value["checks"]["checks"].as_array().unwrap().iter().find(|check| check["name"] == name).cloned().unwrap();
    for name in ["check", "headless-serve", "desktop-platforms"] {
        assert_eq!(keys(&by_name(&produced, name)), keys(&by_name(&fixture, name)), "{name}");
    }
}

fn timed(name: &str, state: &str, started: &str) -> PrCheck {
    PrCheck { name: name.into(), state: state.into(), url: Some(format!("https://github.com/o/r/actions/runs/7/job/{}", name.len())), started_at: Some(started.into()), ..Default::default() }
}

fn a_wait_on_checks_carries_each_check_the_names_it_waits_on_and_its_clock() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![
        timed("check", "in_progress", "2026-11-11T10:00:00Z"),
        timed("headless-serve", "success", "2026-11-11T10:00:00Z"),
        timed("lint", "success", "2026-11-11T10:00:00Z"),
    ];
    let run = Run::start_in(host, true);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().required_checks = Some(vec!["check".into(), "desktop-platforms".into(), "headless-serve".into()]);
    let waiting = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(waiting.state, State::Waiting);
    let checks = waiting.checks.clone().expect("the wait carries its checks");
    assert_eq!(checks.commit, C1);
    assert_eq!(checks.required, ["check", "desktop-platforms", "headless-serve"]);
    assert_eq!(checks.limit_minutes, engine::CHECKS_WAIT_MINUTES);
    assert_eq!((checks.since.as_deref(), checks.until.as_deref()), (waiting.waiting_since.as_deref(), None));
    // Every reported check as GitHub gave it, and a required one it has not reported yet as expected.
    let found = |name: &str| checks.checks.iter().find(|check| check.name == name).cloned().unwrap();
    assert_eq!(found("check"), timed("check", "in_progress", "2026-11-11T10:00:00Z"));
    assert_eq!(found("lint").state, "success", "an optional check is listed too");
    assert_eq!((found("desktop-platforms").state.as_str(), found("desktop-platforms").url), ("expected", None));
    // The words stay, for the sidebar and the phone.
    assert_eq!(waiting.note.as_deref(), Some("Waiting for checks on 1111111111: check and desktop-platforms."));

    // A later read with nothing changed writes nothing new: the clock is the wait's start, not the read's.
    run.host.world().now += TimeDelta::minutes(5);
    assert_eq!(run.poll().checks, Some(checks.clone()));

    // When the stall stop fires, the list stays with the wait it ended.
    // (Each poll is six minutes past the last: 11 so far, 60 at the next.)
    run.host.world().now += TimeDelta::minutes(43);
    let stalled = run.poll();
    assert!(matches!(stalled.reason, Some(StopReason::ChecksStalled { .. })));
    let after = stalled.checks.expect("the stop keeps the checks it stopped on");
    assert_eq!(after.since, checks.since);
    let until = after.until.clone().expect("the wait has ended");
    let minutes = (DateTime::parse_from_rfc3339(&until).unwrap() - DateTime::parse_from_rfc3339(after.since.as_deref().unwrap()).unwrap()).num_minutes();
    assert_eq!(minutes, i64::from(engine::CHECKS_WAIT_MINUTES), "the clock the page shows ends where the stop fired");
    run.host.world().now += TimeDelta::minutes(5);
    assert_eq!(run.poll().checks.and_then(|checks| checks.until), Some(until), "looked at again, the stop keeps when the wait ended");
}

fn a_failed_required_check_is_listed_with_the_wait_it_ended_and_a_rerun_starts_a_new_one() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![timed("check", "in_progress", "2026-11-11T10:00:00Z"), timed("lint", "success", "2026-11-11T10:00:00Z")];
    let run = Run::start_in(host, true);
    let started = run.to_gate().waiting_since.clone().unwrap();
    run.host.world().now += TimeDelta::minutes(41);
    run.host.world().pr.as_mut().unwrap().checks[0] = PrCheck { completed_at: Some("2026-11-11T10:41:00Z".into()), ..timed("check", "failure", "2026-11-11T10:00:00Z") };
    let failed = run.poll();
    assert_eq!(failed.reason, Some(StopReason::ChecksFailed { names: vec!["check".into()] }));
    assert_eq!(failed.waiting_since, None);
    let checks = failed.checks.expect("a failed check is listed");
    assert_eq!(checks.since.as_deref(), Some(started.as_str()));
    assert!(checks.until.is_some());
    let failing = checks.checks.iter().find(|check| check.name == "check").unwrap();
    assert_eq!((failing.state.as_str(), failing.url.is_some()), ("failure", true));

    // Run again: a new wait, with its own clock.
    run.host.world().now += TimeDelta::minutes(2);
    run.host.world().pr.as_mut().unwrap().checks[0] = timed("check", "queued", "2026-11-11T10:43:00Z");
    let again = run.poll();
    assert_eq!(again.state, State::Waiting);
    let checks = again.checks.unwrap();
    assert_eq!((checks.since.as_deref(), checks.until), (again.waiting_since.as_deref(), None));
    assert_ne!(checks.since.as_deref(), Some(started.as_str()));
}

fn a_failed_workflow_behind_passing_checks_is_said_by_the_note_not_listed() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("build", "success")];
    let run = Run::start_in(host, true);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().validation = Some(vec![check("CI (check_suites #9)", "failure")]);
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(stopped.reason, Some(StopReason::ChecksFailed { names: vec!["CI (check_suites #9)".into()] }));
    assert_eq!(stopped.checks, None, "no check in the list failed, so there is no list to name it in");
    assert!(stopped.note.as_deref().is_some_and(|note| note.contains("CI (check_suites #9)")), "{:?}", stopped.note);
}

fn checks_are_carried_while_the_merge_waits_on_them_stops_on_them_or_is_ready() {
    // Unreadable: no list, and the note says what it can.
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("build", "in_progress")];
    let run = Run::start_in(host, false);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().checks_unread = true;
    let unread = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(unread.checks, None);
    assert!(unread.note.is_some());
    drop(run);
    // Passed, and a person's to merge: listed as they passed.
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("build", "in_progress")];
    let run = Run::start_in(host, false);
    assert!(run.to_gate().checks.is_some());
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success")];
    let ready = run.poll();
    let checks = ready.checks.clone().expect("the checks that passed");
    assert_eq!((ready.state, checks.commit.as_str(), checks.required), (State::ReadyToMerge, C1, vec!["build".to_string()]));
    assert_eq!(checks.checks, vec![check("build", "success")]);
    // Looked at again with nothing new, nothing is written.
    let announced = run.host.world().announced;
    assert_eq!(run.poll(), ready);
    assert_eq!(run.host.world().announced, announced);
    // Merged: nothing listed.
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    assert_eq!((run.poll().state, run.pipeline().checks), (State::Merged, None));
}

fn a_head_that_moved_after_the_verdict_is_not_merged_until_it_is_reviewed() {
    let run = Run::start(&github_issue(), false);
    assert_eq!(run.to_gate().state, State::ReadyToMerge);
    // Someone pushes to the branch after the review, and then turns the switch on.
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let stopped = set_auto_merge(&run.host, &run.id, true).unwrap();
    assert_eq!(stopped.state, State::NeedsYou);
    assert_eq!(stopped.reason, Some(StopReason::HeadMoved { reviewed: C1.into(), head: C2.into() }));
    assert!(run.merges().is_empty(), "GitHub was never asked to merge the unreviewed commit");

    // Reviewing the new head is what makes it mergeable again.
    run.host.commit(C2);
    let reviewing = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((reviewing.stage, reviewing.review_commit.as_deref()), (Stage::Review, Some(C2)));
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Merged);
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
}

fn a_head_that_moves_between_the_decision_and_the_merge_is_refused_by_the_pin() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    // The push lands after the pipeline read the pull request and before GitHub is asked to merge.
    run.host.world().merge_answer = Some(PinnedMerge::HeadMoved { head: C2.into() });
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(run.merges(), [("merge".to_string(), C1.to_string())], "the merge named the reviewed commit");
    assert_eq!(stopped.state, State::NeedsYou);
    assert_eq!(stopped.reason, Some(StopReason::HeadMoved { reviewed: C1.into(), head: C2.into() }));
    assert!(stopped.merged.is_none());
}

fn a_change_in_a_protected_category_is_left_for_a_person() {
    let host = FakeHost::new(&github_issue());
    host.world().diff.paths = vec!["src/lib/format.ts".into(), "saas/drizzle/0042_add_plan.sql".into()];
    let run = Run::start_in(host, true);
    let ready = run.to_gate();
    assert_eq!(ready.state, State::ReadyToMerge);
    assert!(matches!(&ready.reason, Some(StopReason::ProtectedCategory { hits }) if hits.len() == 1 && hits[0].category == "migrations" && hits[0].evidence == ["saas/drizzle/0042_add_plan.sql"]));
    assert!(run.merges().is_empty());
    // The project decides what is protected: with migrations unmarked, this one merges.
    run.host.world().settings.protected.migrations = false;
    assert_eq!(run.poll().state, State::Merged);
}

fn anything_the_security_pass_flagged_is_left_for_a_person() {
    let host = FakeHost::new(&github_issue());
    host.world().diff = Diff { paths: vec!["src-tauri/src/auth.rs".into()], patch: String::new() };
    let run = Run::start_in(host, true);
    let reviewing = run.to_review();
    assert_eq!(reviewing.security_areas, ["authorization"]);
    let reviewer = reviewing.reviewer.unwrap();
    assert!(run.host.prompts_to(&reviewer.session_id)[0].contains("touches authorization, so a security pass is required"));
    // A low finding does not block the merge, but it was raised by the security pass.
    run.host.world().settings.small_findings = Some("leave".into());
    let ready = run.reviewer(&reviewed_with(C1, "merge", r#"[{"severity": "low", "title": "Token lifetime is long", "security": true}]"#, "flagged"));
    assert_eq!(ready.state, State::ReadyToMerge);
    assert!(matches!(&ready.reason, Some(StopReason::ProtectedCategory { hits }) if hits[0].category == "security" && hits[0].evidence == ["Token lifetime is long"]));
    assert!(run.merges().is_empty());
}

fn a_required_security_pass_is_asked_for_once_and_then_it_is_a_persons() {
    let host = FakeHost::new(&github_issue());
    host.world().diff = Diff { paths: vec!["saas/src/billing/plans.ts".into()], patch: String::new() };
    let run = Run::start_in(host, true);
    let reviewer = run.to_review().reviewer.unwrap();
    // The reviewer answers as if no pass were needed.
    let asked = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((asked.stage, asked.state, asked.reminded), (Stage::Review, State::Working, true));
    assert!(asked.verdict.is_none());
    let prompts = run.host.prompts_to(&reviewer.session_id);
    assert!(prompts[1].contains("the change touches billing and it reports no security pass"));
    // Again: no pass, no merge.
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(stopped.reason, Some(StopReason::SecurityPassMissing { areas: vec!["billing".into()] }));
    assert!(run.merges().is_empty());
}

fn a_required_security_pass_that_comes_back_clean_merges() {
    let host = FakeHost::new(&github_issue());
    host.world().diff = Diff { paths: vec!["saas/src/billing/plans.ts".into()], patch: String::new() };
    let run = Run::start_in(host, true);
    run.to_review();
    assert_eq!(run.reviewer(&reviewed_with(C1, "merge", "[]", "clean")).state, State::Merged);
}

fn a_project_that_requires_a_person_never_merges_whatever_the_switch_says() {
    let host = FakeHost::new(&github_issue());
    host.world().settings.require_person = true;
    let run = Run::start_in(host, true);
    let ready = run.to_gate();
    assert_eq!((ready.state, ready.reason.clone()), (State::ReadyToMerge, Some(StopReason::PersonRequired)));
    assert!(run.merges().is_empty());
    // The person it waits for presses Merge: the reviewed commit, pinned.
    let merged = act(&run.host, &run.id, Action::Merge).unwrap();
    assert_eq!(merged.state, State::Merged);
    assert_eq!(merged.merged.unwrap().by, MergedBy::Person);
    assert_eq!(run.merges(), [("merge".to_string(), C1.to_string())]);
}

fn a_person_pressing_merge_cannot_merge_what_the_gate_refuses() {
    let run = Run::start(&github_issue(), false);
    assert_eq!(run.to_gate().state, State::ReadyToMerge);
    // Ready when the page was drawn; a check has failed on a rerun since.
    run.host.world().pr.as_mut().unwrap().checks = vec![check("test", "failure")];
    let refused = act(&run.host, &run.id, Action::Merge).unwrap();
    assert_eq!((refused.state, refused.reason.clone()), (State::NeedsYou, Some(StopReason::ChecksFailed { names: vec!["test".into()] })));
    assert!(run.merges().is_empty());
    // And from there Merge is not on offer at all.
    assert!(act(&run.host, &run.id, Action::Merge).is_err());

    // Nor does a person's Merge reach past a head that moved after the review.
    drop(run);
    let run = Run::start(&github_issue(), false);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let moved = act(&run.host, &run.id, Action::Merge).unwrap();
    assert_eq!(moved.reason, Some(StopReason::HeadMoved { reviewed: C1.into(), head: C2.into() }));
    assert!(run.merges().is_empty());
}

fn conflicts_and_branch_protection_stop_it_and_github_refusing_is_reported_in_its_words() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    // Conflicts are left to a person.
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.mergeable = "CONFLICTING".into();
        pr.merge_state = "DIRTY".into();
    }
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).reason, Some(StopReason::Conflicts));

    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.mergeable = "MERGEABLE".into();
        pr.merge_state = "BLOCKED".into();
        pr.review_decision = Some("REVIEW_REQUIRED".into());
    }
    assert_eq!(run.poll().reason, Some(StopReason::ReviewRequired));
    assert!(run.merges().is_empty(), "a required review is never bypassed");

    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.merge_state = "CLEAN".into();
        pr.review_decision = Some("APPROVED".into());
        world.merge_answer = Some(PinnedMerge::Refused("Merge commits are not allowed on this repository.".into()));
    }
    let refused = run.poll();
    assert_eq!(refused.reason, Some(StopReason::MergeRefused { message: "Merge commits are not allowed on this repository.".into() }));
    assert_eq!(refused.state, State::NeedsYou);
}

// ---- the switch, turned off and on ----------------------------------------------

fn turning_the_switch_off_stops_the_pipeline_before_the_merge() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("build", "in_progress")];
    let run = Run::start_in(host, true);
    assert_eq!(run.to_gate().state, State::Waiting);
    // Off while the checks run.
    let off = set_auto_merge(&run.host, &run.id, false).unwrap();
    assert!(!off.auto_merge);
    run.host.world().pr.as_mut().unwrap().checks[0].state = "success".into();
    let ready = run.poll();
    assert_eq!((ready.state, ready.reason.clone()), (State::ReadyToMerge, Some(StopReason::AutoMergeOff)));
    assert!(run.merges().is_empty());
    // And on again merges what was only waiting for it.
    let merged = set_auto_merge(&run.host, &run.id, true).unwrap();
    assert_eq!(merged.state, State::Merged);
    assert_eq!(run.kinds().iter().filter(|kind| *kind == "autoMerge").count(), 3);
    // Setting it to what it already is says nothing.
    set_auto_merge(&run.host, &run.id, true).unwrap();
    assert_eq!(run.kinds().iter().filter(|kind| *kind == "autoMerge").count(), 3);
}

fn the_switch_turned_off_while_the_merge_step_is_reading_github_still_stops_it() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let id = run.id.clone();
    // The step has the pull request in hand and is reading the diff when the reader flips the switch.
    run.host.world().during_diff = Some(Box::new(move || {
        store::set_switches(&id, |pipeline| pipeline.auto_merge = false).unwrap();
    }));
    // The hook must fire in the gate's read, not the review request's: that one is behind us.
    let ready = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(run.host.world().during_diff.is_none(), "the switch was flipped mid-step");
    assert_eq!((ready.state, ready.reason.clone()), (State::ReadyToMerge, Some(StopReason::AutoMergeOff)));
    assert!(!ready.auto_merge, "the step's commit did not write the old switch back");
    assert!(run.merges().is_empty());
}

fn stopping_while_the_merge_step_is_reading_github_still_stops_it() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let id = run.id.clone();
    run.host.world().during_diff = Some(Box::new(move || {
        store::set_switches(&id, |pipeline| pipeline.stopped = true).unwrap();
    }));
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(stopped.state, State::Stopped);
    assert!(stopped.stopped && run.merges().is_empty());
}

fn a_stopped_pipeline_does_nothing_until_it_is_resumed() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let stopped = act(&run.host, &run.id, Action::Stop).unwrap();
    assert_eq!((stopped.stage, stopped.state, stopped.stopped), (Stage::Review, State::Stopped, true));
    // The reviewer finishes meanwhile: its verdict is not acted on.
    let ignored = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(ignored.verdict.is_none() && run.merges().is_empty() && run.host.world().comments.is_empty());
    poll(&run.host);
    assert_eq!(run.pipeline().state, State::Stopped);
    // Resumed in review: the head is reviewed again rather than trusting what was missed.
    let resumed = act(&run.host, &run.id, Action::Resume).unwrap();
    assert_eq!((resumed.stage, resumed.state, resumed.stopped, resumed.round), (Stage::Review, State::Working, false, 2));
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Merged);
}

// ---- the author's side ------------------------------------------------------------

fn work_that_is_not_reported_done_opens_no_pull_request() {
    let run = Run::start(&github_issue(), true);
    // A reply with no status block: asked for it, once.
    let asked = run.author("I have a question about the schema.");
    assert_eq!((asked.stage, asked.state, asked.reminded), (Stage::Work, State::Working, true));
    assert!(run.host.prompts_to("author")[0].contains("did not end with the `terminalx-status` block"));
    // It says what it needs: shown on the issue page, and nothing is pushed.
    let blocked = run.author("```terminalx-status\n{\"status\": \"blocked\", \"reason\": \"Which table holds the plans?\"}\n```");
    assert_eq!(blocked.reason, Some(StopReason::AuthorNotDone { detail: "Which table holds the plans?".into() }));
    assert_eq!(blocked.note.as_deref(), Some("The author session has not reported the work done. Which table holds the plans?"));
    // Another reply without the block is not asked about a second time.
    let silent = run.author("Thanks, continuing.");
    assert_eq!(silent.state, State::NeedsYou);
    assert_eq!(run.host.prompts_to("author").len(), 1);
    assert!(run.host.world().pushes.is_empty() && run.host.world().pr.is_none());
    // Answered, the author finishes: the pipeline picks up from the stop.
    assert_eq!(run.author(&done("Done after all.")).stage, Stage::Review);
}

fn failing_local_checks_open_no_pull_request() {
    let run = Run::start(&github_issue(), true);
    for checks in ["failed", "not_run"] {
        let stopped = run.author(&format!("```terminalx-status\n{{\"status\": \"done\", \"checks\": \"{checks}\"}}\n```"));
        assert_eq!((stopped.stage, stopped.state, stopped.reason.clone()), (Stage::Work, State::NeedsYou, Some(StopReason::LocalChecksFailed)), "{checks}");
    }
    assert!(run.host.world().pr.is_none());
    // A project with nothing to run is not held to checks it does not have.
    let reviewing = run.author("```terminalx-status\n{\"status\": \"done\", \"checks\": \"none\"}\n```");
    assert_eq!(reviewing.stage, Stage::Review);
    assert_eq!(run.host.world().created[0].1, "#433 Open a pull request\n\nCloses #433");
}

fn uncommitted_work_and_an_empty_branch_open_no_pull_request() {
    let run = Run::start(&github_issue(), true);
    run.host.world().workspace.dirty = vec!["src/lib/format.ts".into(), "notes.txt".into()];
    let dirty = run.author(&done("Done."));
    assert_eq!((dirty.stage, dirty.state), (Stage::PullRequest, State::NeedsYou));
    assert_eq!(dirty.reason, Some(StopReason::UncommittedChanges { files: vec!["src/lib/format.ts".into(), "notes.txt".into()] }));
    assert!(run.host.world().pushes.is_empty());

    run.host.world().workspace.dirty.clear();
    run.host.world().workspace.ahead_of_base = 0;
    assert_eq!(act(&run.host, &run.id, Action::Advance).unwrap().reason, Some(StopReason::NothingToReview));

    // Committed: trying again carries on.
    run.host.world().workspace.ahead_of_base = 1;
    assert_eq!(act(&run.host, &run.id, Action::Advance).unwrap().stage, Stage::Review);
}

fn a_pull_request_that_could_not_be_opened_is_tried_again_when_the_author_next_says_done() {
    let run = Run::start(&github_issue(), true);
    run.host.world().workspace.dirty = vec!["notes.txt".into()];
    assert_eq!(run.author(&done("Done.")).reason, Some(StopReason::UncommittedChanges { files: vec!["notes.txt".into()] }));
    // Told about it, the author answers a question first: nothing happens, and it is not nagged.
    assert_eq!(run.author("Which file do you mean?").state, State::NeedsYou);
    assert!(run.host.prompts_to("author").is_empty());
    // Then it commits the file and reports done again.
    run.host.world().workspace.dirty.clear();
    let reviewing = run.author(&done("Committed the notes too."));
    assert_eq!(reviewing.stage, Stage::Review);
    assert_eq!(run.host.world().created.len(), 1);
}

fn a_push_that_is_refused_is_reported_and_can_be_tried_again() {
    let run = Run::start(&github_issue(), true);
    run.host.world().push_error = Some("remote: Permission to acme/widgets denied".into());
    let failed = run.author(&done("Done."));
    assert_eq!((failed.stage, failed.state), (Stage::PullRequest, State::NeedsYou));
    assert_eq!(failed.reason, Some(StopReason::Failed { step: "Pushing the branch".into(), message: "remote: Permission to acme/widgets denied".into() }));
    assert!(run.host.world().pr.is_none());
    assert_eq!(act(&run.host, &run.id, Action::Advance).unwrap().stage, Stage::Review);
}

fn a_person_can_take_unreported_work_as_done() {
    let run = Run::start(&github_issue(), false);
    let reviewing = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!(reviewing.stage, Stage::Review);
    assert!(run.kinds().contains(&"workDone".to_string()));
    assert_eq!(run.host.world().created.len(), 1);
}

fn an_author_who_changes_nothing_in_answer_to_the_review_is_not_reviewed_again() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    // "Done", with the checkout still at the reviewed commit.
    let stopped = run.author(&done("I disagree with the finding."));
    assert_eq!((stopped.stage, stopped.state, stopped.reason.clone()), (Stage::Address, State::NeedsYou, Some(StopReason::NoChangesMade)));
    assert_eq!(run.host.world().pushes, [C1]);
    assert_eq!(stopped.round, 1);
}

fn a_pull_request_the_session_opened_itself_is_used_and_linked_to_the_issue() {
    let host = FakeHost::new(&github_issue());
    {
        let mut world = host.world();
        world.pushes.push(C1.into());
        let checks = world.checks.clone();
        world.pr = Some(PrSnapshot {
            number: 12, url: "https://github.com/acme/widgets/pull/12".into(), title: "wip".into(), body: "Pads minutes.".into(), state: "OPEN".into(), is_draft: false,
            base: "main".into(), head: "raccoon/433-open-a-pull-request".into(), head_sha: C1.into(), head_repository: Some("acme/widgets".into()), mergeable: "MERGEABLE".into(), merge_state: "CLEAN".into(),
            review_decision: None, checks, required_checks: None, checks_unread: false, validation: Some(vec![check("CI", "success")]),
        });
    }
    let run = Run::start_in(host, false);
    let reviewing = run.to_review();
    assert_eq!(reviewing.pr.unwrap().number, 12);
    assert!(run.host.world().created.is_empty(), "no second pull request");
    let expected_url = run.host.world().pr.as_ref().unwrap().url.clone();
    assert_eq!(run.host.world().associations, [("author".into(), expected_url)]);
    assert_eq!(run.host.world().edited, ["Pads minutes.\n\nCloses #433"]);
    // Already linked: left alone.
    let linked = FakeHost::new(&github_issue());
    linked.world().pr = run.host.world().pr.clone();
    drop(run);
    let run = Run::start_in(linked, false);
    run.to_review();
    assert!(run.host.world().edited.is_empty());
}

// ---- the reviewer's side ----------------------------------------------------------

fn a_reply_that_is_not_a_verdict_is_asked_for_once_and_never_taken_as_approval() {
    let run = Run::start(&github_issue(), true);
    let reviewer = run.to_review().reviewer.unwrap();
    let asked = run.reviewer("Looks good to me, ship it.");
    assert_eq!((asked.stage, asked.state, asked.reminded), (Stage::Review, State::Working, true));
    assert!(run.host.prompts_to(&reviewer.session_id)[1].contains("could not use your reply as a verdict: its reply did not end with the review block."));
    let stopped = run.reviewer("Really, it is fine.");
    assert_eq!(stopped.state, State::NeedsYou);
    assert_eq!(stopped.reason, Some(StopReason::NoVerdict { detail: "Its reply did not end with the review block.".into() }));
    assert!(stopped.verdict.is_none() && run.merges().is_empty() && run.host.world().comments.is_empty());
    // Asked again by a person, a real verdict counts.
    act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Merged);
}

fn a_verdict_on_another_commit_is_not_a_verdict_on_this_one() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let asked = run.reviewer(&reviewed(C3, "merge", "[]"));
    assert_eq!((asked.state, asked.reminded), (State::Working, true));
    assert!(asked.verdict.is_none());
    let stopped = run.reviewer(&reviewed(C3, "merge", "[]"));
    assert!(matches!(&stopped.reason, Some(StopReason::NoVerdict { detail }) if detail.contains("3333333333") && detail.contains("1111111111")), "{:?}", stopped.reason);
    assert!(run.merges().is_empty());
}

fn a_reviewer_that_changes_the_checkout_voids_its_review() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    // It committed a fix of its own.
    run.host.commit(C2);
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(matches!(&stopped.reason, Some(StopReason::ReviewerChangedWorkspace { detail }) if detail.contains("2222222222")), "{:?}", stopped.reason);
    assert!(stopped.verdict.is_none() && run.merges().is_empty());
    assert_eq!(run.host.world().pushes, [C1], "the reviewer's commit is not pushed");

    // Or left edits behind.
    drop(run);
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().workspace.dirty = vec!["src/lib/format.ts".into()];
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(matches!(&stopped.reason, Some(StopReason::ReviewerChangedWorkspace { detail }) if detail.contains("src/lib/format.ts")));
    assert!(run.merges().is_empty());
}

impl Run {
    /// The author pushes `commit` to the pull request while the reviewer reads.
    fn pushed(&self, commit: &str) {
        self.host.commit(commit);
        let mut world = self.host.world();
        world.pr.as_mut().unwrap().head_sha = commit.into();
        // In a turn of its own that ends after the review was asked for.
        let now = world.now;
        world.replies.insert("author".into(), (now, "Pushed a fix.".into()));
    }

    /// The poller's pass, `minutes` from now.
    fn poll_after(&self, minutes: i64) -> Pipeline {
        self.host.world().now += TimeDelta::minutes(minutes);
        poll(&self.host);
        self.pipeline()
    }
}

fn a_commit_pushed_mid_review_is_reviewed_again_in_the_same_round_with_no_person() {
    let run = Run::start(&github_issue(), true);
    let first = run.to_review();
    assert_eq!(first.round, 1);
    let reviewer = first.reviewer.unwrap();
    run.pushed(C2);
    let again = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((again.stage, again.state, again.round, again.review_commit.as_deref()), (Stage::Review, State::Working, 1, Some(C2)), "{:?}", again.note);
    assert!(again.verdict.is_none() && again.reason.is_none() && run.merges().is_empty());
    assert!(again.events.iter().any(|event| event.kind == "reviewAgain" && event.message == "Reviewing again: the branch moved from 1111111111 to 2222222222 during the review."), "{:?}", run.kinds());
    let asked = run.host.prompts_to(&reviewer.session_id);
    assert_eq!(asked.len(), 2);
    assert!(asked[1].contains("so your verdict on 1111111111 does not count") && asked[1].contains("Commit to review: 2222222222"), "{}", asked[1]);

    let merged = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!((merged.state, merged.round, merged.moved_reviews), (State::Merged, 1, 0));
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
    assert!(!run.kinds().iter().any(|kind| kind == "needsYou"), "{:?}", run.kinds());
}

fn a_commit_pushed_during_the_last_round_does_not_use_up_the_round_limit() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    run.host.commit(C2);
    run.author(&done("Second try."));
    run.reviewer(&reviewed(C2, "changes", HIGH));
    run.host.commit(C3);
    let third = run.author(&done("Third try."));
    assert_eq!((third.round, third.max_rounds), (3, 3));
    run.pushed(C4);
    let again = run.reviewer(&reviewed(C3, "merge", "[]"));
    assert_eq!((again.stage, again.state, again.round, again.review_commit.as_deref()), (Stage::Review, State::Working, 3, Some(C4)), "{:?}", again.reason);
    assert_eq!(run.reviewer(&reviewed(C4, "merge", "[]")).state, State::Merged);
}

fn a_head_that_keeps_moving_is_waited_on_until_still_and_then_left_to_a_person() {
    const C6: &str = "6666666666666666666666666666666666666666";
    const C7: &str = "7777777777777777777777777777777777777777";
    let run = Run::start(&github_issue(), true);
    run.to_review();
    // The first move: read again at once.
    run.pushed(C2);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).review_commit.as_deref(), Some(C2));

    // The second: the branch is waited on until it holds still.
    run.pushed(C3);
    let waiting = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!((waiting.stage, waiting.state, waiting.round, waiting.review_commit.as_deref()), (Stage::Review, State::Waiting, 1, Some(C2)), "{:?}", waiting.note);
    assert!(waiting.note.as_deref().unwrap().contains("held still for 2 minutes"), "{:?}", waiting.note);
    assert_eq!(run.poll_after(1).state, State::Waiting);
    // It moves again while waited on: the clock starts over.
    run.pushed(C4);
    assert_eq!(run.poll_after(1).head_wait.unwrap().head, C4);
    assert_eq!(run.poll_after(1).state, State::Waiting);
    let reading = run.poll_after(1);
    assert_eq!((reading.state, reading.round, reading.review_commit.as_deref()), (State::Working, 1, Some(C4)), "{:?}", reading.note);
    assert!(reading.head_wait.is_none());
    assert!(run.pipeline().events.iter().any(|event| event.kind == "reviewAgain" && event.message == "Reviewing again: the branch moved from 2222222222 to 4444444444 during the review."));

    // The third.
    run.pushed(C6);
    assert_eq!(run.reviewer(&reviewed(C4, "merge", "[]")).state, State::Waiting);
    assert_eq!(run.poll_after(2).review_commit.as_deref(), Some(C6));

    // The fourth is past the tries: a person's, with the reason.
    run.pushed(C7);
    let stopped = run.reviewer(&reviewed(C6, "merge", "[]"));
    assert_eq!((stopped.stage, stopped.state, stopped.round), (Stage::Review, State::NeedsYou, 1));
    assert!(
        matches!(&stopped.reason, Some(StopReason::ReviewerChangedWorkspace { detail }) if detail == "the branch moved during 4 reviews in a row, most recently from 6666666666 to 7777777777. Review it again once it holds still."),
        "{:?}",
        stopped.reason
    );
    assert!(stopped.verdict.is_none() && stopped.head_wait.is_none() && run.merges().is_empty());

    // A person asking reviews the head in a new round.
    let asked = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((asked.state, asked.round, asked.moved_reviews, asked.review_commit.as_deref()), (State::Working, 2, 0, Some(C7)));
}

fn a_branch_that_never_holds_still_is_left_to_a_person() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.pushed(C2);
    run.reviewer(&reviewed(C1, "merge", "[]"));
    run.pushed(C3);
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Waiting);
    let mut stopped = run.pipeline();
    for minute in 0..40 {
        run.pushed(if minute % 2 == 0 { C4 } else { C3 });
        stopped = run.poll_after(1);
        if stopped.state != State::Waiting {
            break;
        }
    }
    assert_eq!(stopped.state, State::NeedsYou);
    assert!(matches!(&stopped.reason, Some(StopReason::ReviewerChangedWorkspace { detail }) if detail.contains("did not hold still for 2 minutes within 30")), "{:?}", stopped.reason);
    assert_eq!(stopped.review_commit.as_deref(), Some(C2), "never reviewed while it moved");
}

fn a_commit_the_reviewer_pushed_itself_is_not_reviewed_as_the_authors() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    // On the pull request, but the author did nothing while the review ran.
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((stopped.state, stopped.round, stopped.review_commit.as_deref()), (State::NeedsYou, 1, Some(C1)));
    assert!(matches!(&stopped.reason, Some(StopReason::ReviewerChangedWorkspace { detail }) if detail.contains("author session was not at work meanwhile")), "{:?}", stopped.reason);
    assert!(!run.kinds().iter().any(|kind| kind == "reviewAgain"));

    // An author turn still running counts as the author at work.
    drop(run);
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    run.host.agent(&author_tab(), true);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).review_commit.as_deref(), Some(C2));
}

fn a_commit_made_only_in_the_checkout_while_waiting_is_left_to_a_person() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.pushed(C2);
    run.reviewer(&reviewed(C1, "merge", "[]"));
    run.pushed(C3);
    run.reviewer(&reviewed(C2, "merge", "[]"));
    // Committed here and never pushed: whose it is cannot be told.
    run.host.commit(C4);
    run.poll_after(1);
    let stopped = run.poll_after(2);
    assert_eq!(stopped.state, State::NeedsYou);
    assert!(matches!(&stopped.reason, Some(StopReason::ReviewerChangedWorkspace { detail }) if detail.contains("4444444444, which is not on the pull request (at 3333333333)")), "{:?}", stopped.reason);
    assert_eq!(run.host.world().pushes, [C1], "nothing made in the checkout is pushed");
}

fn the_author_session_is_never_asked_to_review() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    run.host.commit(C2);
    run.author(&done("Fixed."));
    let pipeline = run.pipeline();
    let reviewer = pipeline.reviewer.unwrap().session_id;
    for (to, prompt) in run.host.world().sent.iter() {
        let is_review = prompt.contains("terminalx-review");
        assert_eq!(is_review, *to == reviewer, "{to} got: {}", &prompt[..60]);
    }
    // A verdict typed into the author's own session moves nothing.
    drop(run);
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let unmoved = run.author(&reviewed(C1, "merge", "[]"));
    assert_eq!((unmoved.stage, unmoved.state), (Stage::Review, State::Working));
    assert!(unmoved.verdict.is_none() && run.merges().is_empty());
}

fn a_deleted_reviewer_is_replaced_by_a_new_one_given_the_whole_brief() {
    let run = Run::start(&github_issue(), true);
    let first = run.to_review().reviewer.unwrap();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    run.host.world().sessions.remove(&first.session_id);
    run.host.commit(C2);
    let reviewing = run.author(&done("Fixed."));
    let second = reviewing.reviewer.unwrap();
    assert_ne!(second.session_id, first.session_id);
    assert!(run.host.prompts_to(&second.session_id)[0].contains("You are reviewing a pull request you did not write."));
}

fn a_session_that_stops_mid_turn_leaves_the_stage_to_a_person() {
    let run = Run::start(&github_issue(), true);
    turn_failed(&run.host, "author", "t1", "Its turn was interrupted.");
    let stopped = run.pipeline();
    assert_eq!(stopped.reason, Some(StopReason::SessionStopped { role: "author".into(), detail: "Its turn was interrupted.".into() }));
    // The person redirects it and it finishes.
    let reviewer = run.author(&done("Done.")).reviewer.unwrap();
    turn_failed(&run.host, &reviewer.session_id, "t1", "Its agent ended before the turn finished.");
    assert_eq!(run.pipeline().reason, Some(StopReason::SessionStopped { role: "reviewer".into(), detail: "Its agent ended before the turn finished.".into() }));
    // The author being interrupted while the reviewer holds the stage is not the pipeline's business.
    act(&run.host, &run.id, Action::Advance).unwrap();
    turn_failed(&run.host, "author", "t1", "Its turn was interrupted.");
    assert_eq!(run.pipeline().state, State::Working);
}

// ---- Linear, and what happens outside ---------------------------------------------

fn a_linear_issue_is_linked_by_its_key_and_moved_to_review() {
    let run = Run::start(&linear_issue(), false);
    let reviewing = run.to_review();
    assert_eq!(run.host.world().created, [("Fix login timeout".to_string(), "Pads the minutes.\n\nFixes ENG-42 (https://linear.app/acme/issue/ENG-42)".to_string())]);
    assert_eq!(run.host.world().moved_to_review, ["ENG-42"]);
    let tracker = reviewing.events.iter().find(|event| event.kind == "tracker").unwrap();
    assert_eq!(tracker.message, "Moved ENG-42 to In Review in Linear.");
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::ReadyToMerge);
    // A GitHub issue has no state to move: the pull request's closing line is the link.
    drop(run);
    let run = Run::start(&github_issue(), false);
    run.to_review();
    assert!(run.host.world().moved_to_review.is_empty() && !run.kinds().contains(&"tracker".to_string()));
}

fn a_merge_made_elsewhere_is_noticed_and_recorded_as_such() {
    let run = Run::start(&github_issue(), false);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!(merged.state, State::Merged);
    assert_eq!(merged.merged.unwrap().by, MergedBy::Elsewhere);
    assert!(run.merges().is_empty());
    assert_eq!(merged.events.last().unwrap().message, "Merged outside Autopilot: pull request #7 at 1111111111 into main.");
}

fn a_pull_request_closed_without_merging_is_reported() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).reason, Some(StopReason::PullRequestClosed));
    assert!(run.merges().is_empty());
}

fn a_merge_queue_that_accepts_the_merge_is_waited_for_not_asked_twice() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().merge_answer = Some(PinnedMerge::Accepted);
    let queued = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(queued.state, State::Waiting);
    assert_eq!(queued.merge_requested.as_ref().map(|request| request.commit.as_str()), Some(C1));
    assert_eq!(run.poll().state, State::Waiting);
    assert_eq!(run.merges().len(), 1);
    // Turning the switch off now cannot take the merge back, and the record says so rather than pretend.
    let off = set_auto_merge(&run.host, &run.id, false).unwrap();
    assert_eq!(off.events.last().unwrap().message, "GitHub had already accepted the merge of 1111111111; turning this off does not withdraw it.");
    assert_eq!(run.merges().len(), 1);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!((merged.state, merged.merged.unwrap().by), (State::Merged, MergedBy::Pipeline));
}

fn a_merge_the_queue_never_completes_is_brought_to_a_person_and_still_noticed_if_it_lands() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().merge_answer = Some(PinnedMerge::Accepted);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Waiting);
    run.host.world().now += TimeDelta::minutes(61);
    let stalled = run.poll();
    assert_eq!(stalled.state, State::NeedsYou);
    assert!(matches!(&stalled.reason, Some(StopReason::Failed { step, message }) if step == "Merging the pull request" && message.contains("has not completed it after 60 minutes")), "{:?}", stalled.reason);
    assert_eq!(run.merges().len(), 1, "it is not asked for a second time");
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    assert_eq!(run.poll().merged.unwrap().by, MergedBy::Pipeline);
}

fn a_merge_github_refused_is_not_put_to_it_again_until_someone_asks_or_the_head_changes() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().merge_answer = Some(PinnedMerge::Refused("Merge commits are not allowed on this repository.".into()));
    assert!(matches!(run.reviewer(&reviewed(C1, "merge", "[]")).reason, Some(StopReason::MergeRefused { .. })));
    // Looked at again and again: GitHub is asked nothing more, and the reason stands.
    for _ in 0..3 {
        assert!(matches!(run.poll().reason, Some(StopReason::MergeRefused { .. })));
    }
    assert_eq!(run.merges().len(), 1);
    // The person changes the repository's setting and asks.
    assert_eq!(act(&run.host, &run.id, Action::Advance).unwrap().state, State::Merged);
    assert_eq!(run.merges().len(), 2);
}

fn a_merge_whose_answer_was_lost_is_settled_from_the_pull_request() {
    // The request went through; only the reply did not come back.
    let run = Run::start(&github_issue(), true);
    run.to_review();
    // The gate reads an open pull request; the merge call fails; the read-back finds it merged.
    run.host.world().merge_error = Some("connection reset".into());
    let merged_after = {
        // Flip the pull request to merged exactly when the failing merge call is made.
        let (begun_tx, begun_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        run.host.world().merge_hold = Some((begun_tx, release_rx));
        let (host, reviewer) = (&run.host, run.pipeline().reviewer.unwrap());
        host.world().now += TimeDelta::minutes(4);
        std::thread::scope(|scope| {
            let step = scope.spawn(move || turn_completed(host, &reviewer.session_id, &reviewer.tab_id, Some(&reviewed(C1, "merge", "[]"))));
            begun_rx.recv().unwrap();
            host.world().pr.as_mut().unwrap().state = "MERGED".into();
            release_tx.send(()).unwrap();
            step.join().unwrap();
        });
        run.pipeline()
    };
    assert_eq!(merged_after.state, State::Merged);
    assert_eq!(merged_after.merged.unwrap().by, MergedBy::Pipeline, "it was this pipeline that asked");

    // The request never reached GitHub: nothing merged, said so, and tried again at the next look.
    drop(run);
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().merge_error = Some("could not resolve host: api.github.com".into());
    let failed = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((failed.stage, failed.state), (Stage::Merge, State::NeedsYou));
    assert!(matches!(&failed.reason, Some(StopReason::Failed { step, .. }) if step == "Merging the pull request"));
    assert!(failed.merge_requested.is_none() && failed.merged.is_none());
    assert_eq!(run.poll().state, State::Merged);
    assert_eq!(run.merges().len(), 2);
}

fn stop_pressed_while_github_is_merging_does_not_unmerge_the_record() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let (begun_tx, begun_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    run.host.world().merge_hold = Some((begun_tx, release_rx));
    let (host, id, reviewer) = (&run.host, run.id.as_str(), run.pipeline().reviewer.unwrap());
    host.world().now += TimeDelta::minutes(4);
    std::thread::scope(|scope| {
        let merging = scope.spawn(move || turn_completed(host, &reviewer.session_id, &reviewer.tab_id, Some(&reviewed(C1, "merge", "[]"))));
        // GitHub has the merge request in hand when the reader presses Stop.
        begun_rx.recv().unwrap();
        let stopping = scope.spawn(move || act(host, id, Action::Stop));
        // Stop is now waiting for the step that is merging. Let the merge finish.
        while !store::get(id).unwrap().stopped {
            std::thread::yield_now();
        }
        release_tx.send(()).unwrap();
        merging.join().unwrap();
        stopping.join().unwrap().unwrap();
    });
    let after = run.pipeline();
    assert_eq!(after.state, State::Merged, "{:?}", after.note);
    assert_eq!(after.merged.unwrap().by, MergedBy::Pipeline);
    assert_eq!(run.merges().len(), 1);
}

fn a_review_that_passed_is_not_repeated_because_github_could_not_be_read_afterwards() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    // The verdict is in; the read of the pull request that follows it fails.
    let pr = run.host.world().pr.take();
    let stuck = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((stuck.stage, stuck.state), (Stage::Merge, State::NeedsYou));
    assert!(matches!(&stuck.reason, Some(StopReason::Failed { step, .. }) if step == "Reading the pull request"));
    assert_eq!(stuck.verdict.as_ref().map(|verdict| verdict.commit.as_str()), Some(C1));
    // GitHub is back: the next look merges, with no second review.
    run.host.world().pr = pr;
    assert_eq!(run.poll().state, State::Merged);
    assert_eq!((run.pipeline().round, run.host.world().reviewers), (1, 1));
}

fn an_action_the_pipeline_is_in_no_position_for_is_refused_and_changes_nothing() {
    let run = Run::start(&github_issue(), true);
    let working = run.pipeline();
    // No pull request yet: nothing to review, nothing to merge.
    assert!(act(&run.host, &run.id, Action::Review).unwrap_err().to_string().contains("no pull request to review"));
    assert!(act(&run.host, &run.id, Action::Merge).unwrap_err().to_string().contains("not at Ready to merge"));
    assert!(act(&run.host, &run.id, Action::RestartResolve).unwrap_err().to_string().contains("not resolving conflicts"));
    assert_eq!(run.pipeline(), working);

    // A review under way is not asked for twice.
    let reviewing = run.to_review();
    for action in [Action::Review, Action::Advance] {
        assert!(act(&run.host, &run.id, action).unwrap_err().to_string().contains("already under way"));
    }
    assert_eq!(run.pipeline(), reviewing);
    assert_eq!(run.host.prompts_to(&reviewing.reviewer.unwrap().session_id).len(), 1);

    // Findings open and the author at work: Merge is not a way round them.
    run.reviewer(&reviewed(C1, "changes", HIGH));
    assert!(act(&run.host, &run.id, Action::Merge).is_err());
    assert_eq!(run.pipeline().stage, Stage::Address);
    assert!(run.merges().is_empty());

    // Stopped: only Resume moves it.
    act(&run.host, &run.id, Action::Stop).unwrap();
    assert!(act(&run.host, &run.id, Action::Advance).unwrap_err().to_string().contains("Resume it first"));
    act(&run.host, &run.id, Action::Resume).unwrap();

    // Merged is the end: it cannot be stopped back into something else.
    run.host.commit(C2);
    run.author(&done("Fixed."));
    let merged = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!(merged.state, State::Merged);
    for action in [Action::Stop, Action::Advance, Action::Review, Action::Merge] {
        assert!(act(&run.host, &run.id, action).is_err(), "{action:?}");
    }
    assert_eq!(run.pipeline(), merged);
}

fn github_being_unreachable_for_a_look_changes_nothing() {
    let run = Run::start(&github_issue(), false);
    let ready = run.to_gate();
    let pr = run.host.world().pr.take();
    let unchanged = run.poll();
    assert_eq!((unchanged.state, unchanged.reason.clone(), unchanged.events.len()), (State::ReadyToMerge, ready.reason, ready.events.len()));
    // A person asking for the look is told why it failed.
    assert!(act(&run.host, &run.id, Action::Refresh).is_err());
    run.host.world().pr = pr;
    assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap().state, State::ReadyToMerge);
}

// ---- starting, and starting again -------------------------------------------------

fn a_pipeline_starts_for_any_session_on_a_branch_of_its_own() {
    let _home = crate::store::temp_home();
    let host = FakeHost::new(&github_issue());
    // The project's default for the switch is what an issue starts at.
    host.world().settings.auto_merge = Some(true);
    host.world().settings.max_rounds = 5;
    let pipeline = start(&host, "author", "t1", None, None).unwrap();
    assert!(pipeline.auto_merge);
    assert_eq!(pipeline.max_rounds, 5);
    assert_eq!(pipeline.events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(), ["started", "autoMerge"]);
    // Asked twice, it is the same pipeline.
    assert_eq!(start(&host, "author", "t1", Some(false), None).unwrap().id, pipeline.id);
    assert_eq!(store::list().unwrap().len(), 1);

    host.world().sessions.insert("plain".into(), session("plain", None));
    assert!(start(&host, "plain", "t1", None, None).unwrap().issue.is_none());
    assert!(start(&host, "author", "nope", None, None).is_err());

    host.world().sessions.insert("main".into(), session("main", Some(&github_issue())));
    host.world().workspace.branch = Some("main".into());
    assert!(start(&host, "main", "t1", None, None).unwrap_err().to_string().contains("runs on main itself"));

    host.world().workspace.branch = Some("raccoon/other".into());
    host.world().settings.enabled = false;
    assert!(start(&host, "main", "t1", None, None).unwrap_err().to_string().contains("turned off for this project"));
    assert_eq!(store::list().unwrap().len(), 2);
}

/// What `terminalx sessions create --issue` with no merge flag, and an issue
/// started from the palette, get: the switches as the project leaves them (#700).
fn a_session_from_an_issue_starts_set_to_resolve_and_merge_unless_the_project_says_otherwise() {
    /// The issue session "author"'s new pipeline, in a store of its own.
    fn started(host: &FakeHost, auto_merge: Option<bool>) -> Pipeline {
        let _home = crate::store::temp_home();
        start(host, "author", "t1", auto_merge, None).unwrap()
    }
    let kinds = |pipeline: &Pipeline| pipeline.events.iter().map(|event| event.kind.clone()).collect::<Vec<_>>();
    for issue in [github_issue(), linear_issue()] {
        let _home = crate::store::temp_home();
        let host = FakeHost::new(&issue);
        host.world().sessions.insert("plain".into(), session("plain", None));
        let pipeline = start(&host, "author", "t1", None, None).unwrap();
        assert!(pipeline.auto_merge && pipeline.resolve_conflicts, "{}", issue.provider);
        assert_eq!(kinds(&pipeline), ["started", "autoMerge"]);
        // A session not started from an issue is as it was: both off.
        let plain = start(&host, "plain", "t1", None, None).unwrap();
        assert!(!plain.auto_merge && !plain.resolve_conflicts);
    }

    // `--no-auto-merge` turns off the merge for that session only; resolving stays.
    let pipeline = started(&FakeHost::new(&github_issue()), Some(false));
    assert!(!pipeline.auto_merge && pipeline.resolve_conflicts);

    // A project that turned them off keeps them off.
    let host = FakeHost::new(&github_issue());
    host.world().settings.auto_merge = Some(false);
    host.world().settings.resolve_conflicts = Some(false);
    let pipeline = started(&host, None);
    assert!(!pipeline.auto_merge && !pipeline.resolve_conflicts);

    // Where a person does the merge it is never set to merge by itself.
    let host = FakeHost::new(&github_issue());
    host.world().settings.require_person = true;
    let pipeline = started(&host, None);
    assert!(!pipeline.auto_merge && pipeline.resolve_conflicts);
    assert_eq!(kinds(&pipeline), ["started"]);

    // Nor in a cloud workspace, which never merges.
    let pipeline = started(&cloud_host(&linear_issue()), None);
    assert!(!pipeline.auto_merge && pipeline.resolve_conflicts);

    // What the session keeps as turned off holds for a run started by name, though the project would merge.
    use super::{SwitchActor, Switches};
    let kept_off = || {
        let host = FakeHost::new(&github_issue());
        host.world().sessions.get_mut("author").unwrap().auto_pr = super::auto_pr::Choice { on: Some(false), auto_merge: Some(false), resolve_conflicts: Some(false) };
        host
    };
    let pipeline = started(&kept_off(), None);
    assert!(!pipeline.auto_merge && !pipeline.resolve_conflicts);
    // No agent turns the merge on over it, and a person does.
    let merging = |actor: SwitchActor| {
        let _home = crate::store::temp_home();
        engine::start_with_switches(&kept_off(), "author", "t1", Switches { auto_merge: Some(true), ..Default::default() }, None, &actor)
    };
    let refused = merging(SwitchActor::Cli { session_id: Some("other".into()), tab_id: None }).unwrap_err();
    assert_eq!(refused.downcast_ref::<engine::Refused>().unwrap().0, engine::PERSON_TURNS_ON);
    assert!(merging(SwitchActor::Person).unwrap().auto_merge);
}

fn a_turn_ending_in_a_session_outside_any_pipeline_does_nothing() {
    let run = Run::start(&github_issue(), true);
    turn_completed(&run.host, "someone-else", "t1", Some(&done("Done.")));
    // The author's other tab is not the conversation the pipeline listens to.
    turn_completed(&run.host, "author", "t2", Some(&done("Done.")));
    let untouched = run.pipeline();
    assert_eq!((untouched.stage, untouched.events.len()), (Stage::Work, 2));
    assert!(run.host.world().pushes.is_empty());
}

fn after_a_restart_a_stage_that_was_in_flight_says_so() {
    let run = Run::start(&github_issue(), true);
    recover(&run.host);
    assert_eq!(run.pipeline().reason, Some(StopReason::SessionStopped { role: "author".into(), detail: "TerminalX was closed before it finished.".into() }));
    run.author(&done("Done."));
    recover(&run.host);
    let stopped = run.pipeline();
    assert_eq!((stopped.stage, stopped.reason.clone()), (Stage::Review, Some(StopReason::SessionStopped { role: "reviewer".into(), detail: "TerminalX was closed before it finished.".into() })));
    // Something that had come to rest is left as it was.
    assert_eq!(act(&run.host, &run.id, Action::Advance).unwrap().state, State::Working);
    let merged = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(merged.state, State::Merged);
    recover(&run.host);
    assert_eq!(run.pipeline(), merged);
}

fn a_step_that_changes_nothing_writes_and_announces_nothing() {
    let run = Run::start(&github_issue(), false);
    let ready = run.to_gate();
    let announced = run.host.world().announced;
    let again = run.poll();
    assert_eq!((again.modified, run.host.world().announced), (ready.modified, announced));
}

fn a_prompt_that_cannot_be_delivered_does_not_use_up_a_review_round() {
    let run = Run::start(&github_issue(), true);
    run.host.world().send_error = Some("the agent is not running".into());
    let failed = run.author(&done("Done."));
    assert_eq!((failed.stage, failed.state, failed.round), (Stage::Review, State::NeedsYou, 0));
    assert_eq!(failed.reason, Some(StopReason::Failed { step: "Starting the review".into(), message: "the agent is not running".into() }));
    let retried = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!((retried.state, retried.round), (State::Working, 1));
}

/// The issue page reads pipelines as this file spells them:
/// `src/lib/issuePipeline.test.ts` loads the same one. A field added here
/// changes what is written, this test fails until the file says so too, and
/// then that test fails until the page knows the field.
fn a_pipeline_is_stored_in_the_shape_the_issue_page_reads() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!("../fixtures/issue_pipeline.json")).unwrap();
    let pipeline: Pipeline = serde_json::from_value(fixture.clone()).unwrap();
    assert_eq!(serde_json::to_value(&pipeline).unwrap(), fixture);
    assert_eq!((pipeline.stage, pipeline.state), (Stage::Review, State::NeedsYou));
    assert_eq!(pipeline.reason, Some(StopReason::RoundLimit { rounds: 3, count: 2, worst: Some(Severity::High) }));
    // And the sentence in it is the one the engine writes for that reason.
    assert_eq!(pipeline.note.as_deref(), pipeline.reason.as_ref().map(StopReason::describe).as_deref());

    // What the engine itself produces has the same keys, at every level the page reads.
    let run = Run::start(&github_issue(), true);
    run.host.world().diff = Diff { paths: vec!["src-tauri/src/auth.rs".into()], patch: String::new() };
    run.to_review();
    let findings = r#"[{"severity": "high", "title": "Token is logged", "detail": "It reaches the log.", "file": "src/auth.rs", "line": 42, "security": true}]"#;
    let produced = serde_json::to_value(run.reviewer(&reviewed_with(C1, "changes", findings, "flagged"))).unwrap();
    let keys = |value: &serde_json::Value| value.as_object().map(|object| object.keys().cloned().collect::<std::collections::BTreeSet<_>>()).unwrap_or_default();
    // The two are in different states, so only what both always carry is compared at the top.
    let optional = ["reason", "note", "summary", "reviewCommit", "reviewRequestedAt", "verdict", "reviewer", "pr", "waitingSince", "mergeRequested", "mergeRefused", "merged", "fixChecks"];
    let always = |value: &serde_json::Value| keys(value).into_iter().filter(|key| !optional.contains(&key.as_str())).collect::<Vec<_>>();
    assert_eq!(always(&produced), always(&fixture));
    for part in ["issue", "author", "reviewer", "pr", "verdict"] {
        assert_eq!(keys(&produced[part]), keys(&fixture[part]), "{part}");
    }
    assert_eq!(keys(&produced["verdict"]["findings"][0]), keys(&fixture["verdict"]["findings"][0]));
    assert_eq!(keys(&produced["events"][0]), keys(&fixture["events"][0]));
}

// ---- what the review of this change found ------------------------------------------

fn missing_validation_never_becomes_success_with_age_and_no_ci_requires_opt_in() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = Vec::new();
    let run = Run::start_in(host, true);
    assert_eq!(run.to_gate().state, State::Waiting);
    run.host.world().now += TimeDelta::minutes(10);
    assert_eq!(run.poll().state, State::Waiting);
    assert!(run.merges().is_empty());
    run.host.world().settings.allow_no_ci = true;
    run.host.world().pr.as_mut().unwrap().validation = Some(Vec::new());
    assert_eq!(run.poll().state, State::Merged);
}

fn queued_workflows_partial_checks_and_pending_reruns_hold_the_pipeline() {
    for checks in [vec![], vec![check("build", "success")], vec![check("build", "success"), check("test", "success")]] {
        let run = Run::start(&github_issue(), true);
        run.to_review();
        {
            let mut world = run.host.world();
            let pr = world.pr.as_mut().unwrap();
            pr.checks = checks;
            pr.validation = Some(vec![check("CI workflow", "queued")]);
        }
        assert_eq!(run.reviewer_after(TimeDelta::minutes(10), &reviewed(C1, "merge", "[]")).state, State::Waiting);
        assert!(run.merges().is_empty());
        {
            let mut world = run.host.world();
            let pr = world.pr.as_mut().unwrap();
            pr.checks = vec![check("build", "success"), check("test", "success")];
            pr.validation = Some(vec![check("CI workflow", "success")]);
        }
        assert_eq!(run.poll().state, State::Merged);
        assert_eq!(run.merges(), [("merge".into(), C1.into())]);
    }
}

fn only_the_pipelines_own_branch_is_ever_pushed() {
    // The author's session was moved to the project's own checkout, on main, and commits there.
    let run = Run::start(&github_issue(), true);
    assert_eq!(run.pipeline().branch, "raccoon/433-open-a-pull-request");
    run.host.world().workspace.branch = Some("main".into());
    let stopped = run.author(&done("Done."));
    assert_eq!(stopped.reason, Some(StopReason::WorkspaceMoved { expected: "raccoon/433-open-a-pull-request".into(), found: "main".into() }));
    assert_eq!(stopped.note.as_deref(), Some("The session's checkout is on main, not on raccoon/433-open-a-pull-request, the branch this pull request is opened from. Nothing was pushed."));
    assert!(run.host.world().pushes.is_empty() && run.host.world().pr.is_none());
    // A person pressing on does not push it either.
    assert!(matches!(act(&run.host, &run.id, Action::Advance).unwrap().reason, Some(StopReason::WorkspaceMoved { .. })));
    assert!(run.host.world().pushes.is_empty());

    // The same after a review, when the fixes would be pushed.
    drop(run);
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    run.host.world().workspace.branch = None;
    run.host.commit(C2);
    let stopped = run.author(&done("Fixed."));
    assert_eq!(stopped.reason, Some(StopReason::WorkspaceMoved { expected: "raccoon/433-open-a-pull-request".into(), found: "no branch".into() }));
    assert_eq!(run.host.world().pushes, [C1]);
}

fn a_pull_request_that_still_shows_the_old_head_after_a_push_is_given_a_moment() {
    // The review's own reads are counted: the conflict watcher, which reads the
    // pull request too, is off as the project turned it off.
    let host = FakeHost::new(&github_issue());
    host.world().settings.resolve_conflicts = Some(false);
    let run = Run::start_in(host, true);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    run.host.commit(C2);
    // GitHub shows the push on the pull request two reads late.
    run.host.world().stale_reads = 2;
    let reviewing = run.author(&done("Fixed."));
    assert_eq!((reviewing.stage, reviewing.state, reviewing.review_commit.as_deref()), (Stage::Review, State::Working, Some(C2)));
    assert_eq!(run.host.world().pauses, 2);

    // One that never catches up is a real difference, and is said to be.
    run.reviewer(&reviewed(C2, "changes", HIGH));
    run.host.commit(C3);
    run.host.world().stale_reads = 100;
    let stuck = run.author(&done("Fixed again."));
    assert!(matches!(&stuck.reason, Some(StopReason::Failed { step, message }) if step == "Starting the review" && message.contains("The workspace is at 3333333333 and the pull request is at 2222222222")), "{:?}", stuck.reason);
    assert_eq!(stuck.round, 2);
}

fn a_pull_request_merged_or_closed_by_hand_is_noticed_at_any_stage() {
    // The author disputes the finding and changes nothing; the person agrees and merges on GitHub.
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!(run.author(&done("The finding is wrong.")).reason, Some(StopReason::NoChangesMade));
    assert_eq!(run.poll().stage, Stage::Address, "an open pull request is left as it is");
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!((merged.state, merged.merged.as_ref().unwrap().by), (State::Merged, MergedBy::Elsewhere));

    // Closed without merging, with the round limit reached.
    drop(run);
    let host = FakeHost::new(&github_issue());
    host.world().settings.max_rounds = 1;
    let run = Run::start_in(host, true);
    run.to_review();
    assert!(matches!(run.reviewer(&reviewed(C1, "changes", HIGH)).reason, Some(StopReason::RoundLimit { .. })));
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    assert_eq!(run.poll().reason, Some(StopReason::PullRequestClosed));
}

fn findings_that_never_reached_the_author_are_sent_again_not_skipped() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    run.host.world().send_error = Some("the agent is not running".into());
    let failed = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!((failed.stage, failed.state, failed.findings_sent_round), (Stage::Address, State::NeedsYou, 0));
    assert!(matches!(&failed.reason, Some(StopReason::Failed { step, .. }) if step == "Sending the findings to the author"));
    assert!(run.host.prompts_to("author").is_empty());
    let sent = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!((sent.stage, sent.state, sent.findings_sent_round), (Stage::Address, State::Working, 1));
    assert!(run.host.prompts_to("author")[0].contains("Off by one"));
}

fn settings_that_cannot_be_read_never_let_a_merge_through() {
    // The project keeps the merge for a person; then its settings become unreadable.
    let host = FakeHost::new(&github_issue());
    host.world().settings.require_person = true;
    let run = Run::start_in(host, true);
    run.to_review();
    run.host.world().settings_error = Some("The project at /repo is no longer attached.".into());
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(stopped.state, State::NeedsYou);
    assert!(matches!(&stopped.reason, Some(StopReason::Failed { step, message }) if step == "Reading the project's settings" && message.contains("Nothing is merged automatically")), "{:?}", stopped.reason);
    assert!(run.merges().is_empty());
    // Readable again, the project's own rule applies.
    run.host.world().settings_error = None;
    assert_eq!(run.poll().reason, Some(StopReason::PersonRequired));
    assert!(run.merges().is_empty());
    // And a pipeline is not started on a guess at the settings.
    let other = FakeHost::new(&github_issue());
    other.world().settings_error = Some("unreadable".into());
    other.world().sessions.insert("second".into(), session("second", Some(&github_issue())));
    assert!(start(&other, "second", "t1", None, None).unwrap_err().to_string().contains("settings could not be read"));
}

fn the_record_keeps_its_newest_lines() {
    let mut pipeline = {
        let run = Run::start(&github_issue(), false);
        run.pipeline()
    };
    for n in 0..300 {
        pipeline.record("2026-10-12T00:00:00.000Z", "note", format!("line {n}"));
    }
    assert_eq!(pipeline.events.len(), 200);
    assert_eq!(pipeline.events.last().unwrap().message, "line 299");
    let _ = engine::CHECKS_WAIT_MINUTES;
}

// ---- a cloud workspace ------------------------------------------------------------

/// A cloud workspace's runtime: it cannot read the tracker, and never merges.
fn cloud_host(issue: &IssueRef) -> FakeHost {
    let host = FakeHost::new(issue);
    host.world().cloud = true;
    host.world().issue_body = None;
    host
}

fn in_a_cloud_workspace_a_clean_pull_request_stops_at_ready_to_merge_whatever_the_switch_said() {
    // Asked for on, as a desktop that knows no better might: it stays off.
    let run = Run::start_in(cloud_host(&github_issue()), true);
    let started = run.pipeline();
    assert!(started.cloud && !started.auto_merge);
    assert_eq!(run.kinds(), ["started", "note"]);
    assert!(started.events[1].message.contains("stops at Ready to merge"));

    let ready = run.to_gate();
    assert_eq!((ready.stage, ready.state, ready.reason.clone()), (Stage::Merge, State::ReadyToMerge, Some(StopReason::CloudWorkspace)));
    assert_eq!(run.host.world().comments.len(), 1, "the review is posted as on this computer");
    assert!(run.merges().is_empty());
    // Neither the switch nor Merge makes the runtime merge.
    assert!(set_auto_merge(&run.host, &run.id, true).unwrap_err().to_string().contains("never merges by itself"));
    assert!(act(&run.host, &run.id, Action::Merge).unwrap_err().to_string().contains("cloud workspace"));
    assert_eq!(run.poll().state, State::ReadyToMerge);
    assert!(run.merges().is_empty());
    assert!(!run.pipeline().auto_merge);
}

fn a_cloud_pipeline_stops_for_the_same_reasons_as_one_on_this_computer() {
    // A failing check on the reviewed commit.
    let host = cloud_host(&github_issue());
    host.world().checks = vec![check("build", "failure")];
    let run = Run::start_in(host, false);
    assert_eq!(run.to_gate().reason, Some(StopReason::ChecksFailed { names: vec!["build".into()] }));
    // One run at a time: each holds the test home.
    drop(run);
    // A head pushed by hand after the review.
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    assert_eq!(run.poll().reason, Some(StopReason::HeadMoved { reviewed: C1.into(), head: C2.into() }));
    drop(run);
    // Findings still open after the last round.
    let host = cloud_host(&github_issue());
    host.world().settings.max_rounds = 1;
    let run = Run::start_in(host, false);
    run.to_review();
    let limited = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert!(matches!(limited.reason, Some(StopReason::RoundLimit { rounds: 1, count: 1, .. })), "{:?}", limited.reason);
}

fn a_cloud_workspace_that_may_not_read_the_checks_stops_at_ready_to_merge_saying_so() {
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_review();
    // GitHub refuses the workspace's token the commit's checks.
    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.checks.clear();
        pr.checks_unread = true;
    }
    let ready = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((ready.state, ready.reason), (State::ReadyToMerge, Some(StopReason::ChecksUnreadable { workspace: true })));
    assert!(ready.note.unwrap().contains("your own GitHub sign-in"));
    assert!(run.merges().is_empty());
}

fn a_cloud_workspaces_linear_issue_is_moved_to_review_by_a_desktop_and_recorded_once() {
    let run = Run::start_in(cloud_host(&linear_issue()), false);
    // No pull request yet: nothing to have moved it for.
    assert!(note_tracker(&run.host, &run.id, "Moved ENG-42 to In Review in Linear.").unwrap_err().to_string().contains("no pull request"));
    run.to_review();
    // The desktop's line, once; a second desktop saying it again adds nothing.
    let noted = note_tracker(&run.host, &run.id, "Moved ENG-42 to In Review in Linear.").unwrap();
    let tracker: Vec<_> = noted.events.iter().filter(|event| event.kind == "tracker").collect();
    assert_eq!(tracker.len(), 1);
    assert_eq!((tracker[0].message.as_str(), tracker[0].url.as_deref()), ("Moved ENG-42 to In Review in Linear.", Some("https://linear.app/acme/issue/ENG-42")));
    assert_eq!(note_tracker(&run.host, &run.id, "ENG-42 is In Review in Linear and was left there.").unwrap().events.iter().filter(|event| event.kind == "tracker").count(), 1);
    drop(run);
    // Only for a Linear issue in a cloud workspace.
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_review();
    assert!(note_tracker(&run.host, &run.id, "Moved.").unwrap_err().to_string().contains("not a Linear issue"));
}

fn a_cloud_reviewer_reads_the_issue_as_the_session_was_started_with_it() {
    let run = Run::start_with(cloud_host(&linear_issue()), None, Some("  Login times out after 30s.\n  "));
    assert_eq!(run.pipeline().issue_body.as_deref(), Some("Login times out after 30s."));
    let reviewing = run.to_review();
    let asked = run.host.prompts_to(&reviewing.reviewer.unwrap().session_id);
    assert!(asked[0].contains("> Login times out after 30s."), "{}", asked[0]);
    drop(run);

    // A very long issue is kept to its start.
    let long = "word ".repeat(10_000);
    let run = Run::start_with(cloud_host(&github_issue()), None, Some(&long));
    let kept = run.pipeline().issue_body.unwrap();
    assert!(kept.len() < long.len() && kept.len() <= 16 * 1024 + 8 && kept.ends_with("[…]"));
}

fn a_merge_made_from_the_desktop_is_recorded_as_the_persons_once_the_runtime_reads_it() {
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_gate();
    // The desktop merged it, pinned, with the reader's own gh.
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = note_merge(&run.host, &run.id, C1).unwrap();
    assert_eq!(merged.state, State::Merged);
    let record = merged.merged.clone().unwrap();
    assert_eq!((record.commit.as_str(), record.by), (C1, MergedBy::Person));
    assert_eq!(merged.events.last().unwrap().message, "Merged from the issue page: pull request #7 at 1111111111 into main.");
    assert!(run.merges().is_empty(), "the runtime merged nothing itself");
    // Said twice, it is still one merge.
    assert_eq!(note_merge(&run.host, &run.id, C1).unwrap().events.len(), merged.events.len());
}

fn a_desktop_merge_github_has_only_queued_is_waited_for_and_stays_the_persons() {
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_gate();
    // GitHub took it into a merge queue: the pull request is still open at the reviewed commit.
    let queued = note_merge(&run.host, &run.id, C1).unwrap();
    assert_eq!((queued.state, queued.merge_requested.as_ref().map(|request| request.by)), (State::Waiting, Some(MergedBy::Person)));
    assert_eq!(engine::holding_at(run.host.now()), 1, "waiting on GitHub holds the workspace awake");
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!((merged.state, merged.merged.unwrap().by), (State::Merged, MergedBy::Person));
    assert_eq!(engine::holding_at(run.host.now()), 0);
}

fn a_pipeline_waiting_on_checks_holds_a_cloud_workspace_awake_until_they_finish() {
    let host = cloud_host(&github_issue());
    host.world().checks = vec![check("build", "in_progress")];
    let run = Run::start_in(host, false);
    let waiting = run.to_gate();
    assert_eq!(waiting.state, State::Waiting);
    assert_eq!(engine::holding_at(run.host.now()), 1);
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success")];
    assert_eq!(run.poll().state, State::ReadyToMerge);
    assert_eq!(engine::holding_at(run.host.now()), 0);
    drop(run);
    // Not for ever: checks that never finish are left to a person, and the workspace may sleep.
    let host = cloud_host(&github_issue());
    host.world().checks = vec![check("build", "queued")];
    let run = Run::start_in(host, false);
    run.to_gate();
    run.host.world().now += TimeDelta::minutes(i64::from(engine::CHECKS_WAIT_MINUTES));
    assert!(matches!(run.poll().reason, Some(StopReason::ChecksStalled { .. })));
    assert_eq!(engine::holding_at(run.host.now()), 0);
}

fn a_wait_on_github_holds_a_cloud_workspace_no_longer_than_its_limit_even_when_github_cannot_be_read() {
    let host = cloud_host(&github_issue());
    host.world().checks = vec![check("build", "in_progress")];
    let run = Run::start_in(host, false);
    assert_eq!(run.to_gate().state, State::Waiting);
    // The App was removed from the repository, or GitHub is down: the pull request cannot be read.
    run.host.world().pr = None;
    assert_eq!(run.poll().state, State::Waiting, "a look that fails changes nothing at first");
    assert_eq!(engine::holding_at(run.host.now()), 1);
    // The hold ends with the limit whatever happens to the looks.
    let limit = TimeDelta::minutes(i64::from(engine::CHECKS_WAIT_MINUTES));
    assert_eq!(engine::holding_at(run.host.now() + limit), 0);
    // And the next look after it stops the pipeline for a person, saying why.
    run.host.world().now += limit;
    let stopped = run.poll();
    assert_eq!(stopped.state, State::NeedsYou);
    assert!(matches!(&stopped.reason, Some(StopReason::Failed { step, message }) if step == "Reading the pull request" && message.contains("could not be read")), "{:?}", stopped.reason);
    assert_eq!(engine::holding_at(run.host.now()), 0);
    assert!(run.merges().is_empty());
}

fn a_report_whose_step_the_restart_lost_is_taken_when_the_runtime_wakes_and_an_older_one_is_not() {
    // The author reported the work done; the runtime stopped before the step that opens the pull request wrote anything.
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.host.world().replies.insert("author".into(), (Utc::now() + TimeDelta::minutes(1), done("Pads the minutes.")));
    resume(&run.host, &[]);
    let reviewing = run.pipeline();
    assert_eq!((reviewing.stage, reviewing.state), (Stage::Review, State::Working));
    assert_eq!(run.host.world().pushes, [C1]);
    assert_eq!(run.host.world().created.len(), 1);
    let reviewer = reviewing.reviewer.unwrap().session_id;

    // A reply from before the pipeline last changed was already acted on, or answered by a person: not taken again.
    run.host.world().replies.insert(reviewer.clone(), (Utc::now() - TimeDelta::hours(1), reviewed(C1, "merge", "[]")));
    resume(&run.host, &[]);
    assert_eq!((run.pipeline().stage, run.pipeline().state), (Stage::Review, State::Working));
    // The reviewer's verdict whose step was lost is.
    run.host.world().now += TimeDelta::minutes(4);
    run.host.world().replies.insert(reviewer, (Utc::now() + TimeDelta::minutes(1), reviewed(C1, "merge", "[]")));
    resume(&run.host, &[]);
    let ready = run.pipeline();
    assert_eq!((ready.stage, ready.state, ready.reason), (Stage::Merge, State::ReadyToMerge, Some(StopReason::CloudWorkspace)));
    assert_eq!(run.host.world().created.len(), 1, "one pull request, however often the runtime wakes");
}

fn a_stages_work_holds_a_cloud_workspace_awake_and_a_look_at_a_parked_pipeline_does_not() {
    let run = Run::start_in(cloud_host(&github_issue()), false);
    let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
    let watch = |seen: &std::sync::Arc<Mutex<Vec<usize>>>| -> Hook {
        let seen = seen.clone();
        Box::new(move || seen.lock().unwrap().push(engine::holding()))
    };
    // Opening the pull request and starting the review: the diff is read mid-step.
    run.host.world().during_diff = Some(watch(&seen));
    run.to_review();
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::ReadyToMerge);
    // Parked on a person, the poller looks at it every few minutes for days: that is no reason to stay up.
    run.host.world().during_diff = Some(watch(&seen));
    assert_eq!(run.poll().state, State::ReadyToMerge);
    assert_eq!(*seen.lock().unwrap(), [1, 0]);
    assert_eq!(engine::holding(), 0);
}

fn a_cloud_workspace_that_wakes_picks_its_pipelines_up_where_they_were() {
    // Waiting for the author to report: still waiting once the runtime is back.
    let run = Run::start_in(cloud_host(&github_issue()), false);
    resume(&run.host, &[("someone".into(), "else".into())]);
    assert_eq!((run.pipeline().stage, run.pipeline().state), (Stage::Work, State::Working));
    // Unless the restart ended the author's turn: that is said.
    resume(&run.host, &[("author".into(), "t1".into())]);
    let stopped = run.pipeline();
    assert_eq!(stopped.state, State::NeedsYou);
    assert!(matches!(&stopped.reason, Some(StopReason::SessionStopped { role, detail }) if role == "author" && detail.contains("restarted")), "{:?}", stopped.reason);
    // Its next report carries it on, as after any stop for one of its own reasons.
    assert_eq!(run.author(&done("Pads the minutes.")).stage, Stage::Review);

    // The reviewer's turn, likewise.
    let reviewer = run.pipeline().reviewer.unwrap();
    resume(&run.host, &[]);
    assert_eq!((run.pipeline().stage, run.pipeline().state), (Stage::Review, State::Working));
    resume(&run.host, &[(reviewer.session_id.clone(), reviewer.tab_id.clone())]);
    assert!(matches!(run.pipeline().reason, Some(StopReason::SessionStopped { ref role, .. }) if role == "reviewer"));
    drop(run);

    // At the merge stage nothing is said: the poller looks at it again.
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_gate();
    resume(&run.host, &[("author".into(), "t1".into())]);
    assert_eq!(run.pipeline().state, State::ReadyToMerge);
}

fn pr_associations_migrate_only_author_evidence_and_outlive_pipeline_history() {
    let run = Run::start(&github_issue(), false);
    let first = run.to_review();
    let reviewer = first.reviewer.as_ref().unwrap();
    assert!(crate::pr_associations::for_session(&reviewer.session_id, vec![]).unwrap().is_empty());
    let saved = crate::pr_associations::for_session("author", vec![]).unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].url, first.pr.as_ref().unwrap().url);

    let mut followup = first.clone();
    followup.id = "followup".into();
    followup.branch = "followup-branch".into();
    followup.pr.as_mut().unwrap().number = 8;
    followup.pr.as_mut().unwrap().url = "https://github.com/acme/widgets/pull/8".into();
    store::insert(&followup).unwrap();
    assert_eq!(crate::pr_associations::for_session("author", vec![]).unwrap().len(), 2);
    // A restart reads the separate file, including after pipeline retention.
    crate::store::write_json(&crate::store::root().unwrap().join("issue-pipelines.json"), &serde_json::json!({"pipelines":[]})).unwrap();
    assert_eq!(crate::pr_associations::for_session("author", vec![]).unwrap().len(), 2);
    assert!(crate::pr_associations::for_session("unrelated", vec![]).unwrap().is_empty());
}

fn reviewer_tabs_are_independent_and_reused_after_a_changed_head() {
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, false);
    run.to_review();
    let self_review = run.author(&reviewed(C1, "merge", "[]"));
    assert_eq!(self_review.stage, Stage::Review);
    assert!(self_review.verdict.is_none(), "the author cannot certify its own change");
    let ready = run.reviewer(&reviewed(C1, "merge", "[]"));
    let reviewer = ready.reviewer.clone().unwrap();
    assert_eq!(reviewer.session_id, ready.author.session_id);
    assert_ne!(reviewer.tab_id, ready.author.tab_id);
    assert_eq!(run.host.world().sessions.len(), 1);
    assert!(store::reviewer_sessions().unwrap().is_empty(), "the owning session still owns issue work");
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let again = run.poll();
    assert_eq!((again.stage, again.state, again.round), (Stage::Review, State::Working, 2));
    assert_eq!(again.reviewer, Some(reviewer));
    assert_eq!(again.verdict.as_ref().unwrap().commit, C1, "retain findings until a fresh verdict");
    assert_eq!(run.host.world().reviewers, 1);
    assert!(run.merges().is_empty());
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::ReadyToMerge);
}

fn automatic_head_review_waits_for_idle_clean_current_checkout_and_respects_limits() {
    for obstacle in ["active", "waiting", "dirty", "stale", "stopped", "limit"] {
        let run = Run::start(&github_issue(), false);
        run.to_gate();
        run.host.commit(C2);
        run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
        match obstacle {
            "active" => run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress,
            "waiting" => run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::Waiting,
            "dirty" => run.host.world().workspace.dirty.push("work.rs".into()),
            "stale" => run.host.commit(C1),
            "stopped" => { act(&run.host, &run.id, Action::Stop).unwrap(); }
            "limit" => { let mut p = run.pipeline(); p.max_rounds = p.round; store::commit(&mut p).unwrap(); }
            _ => unreachable!(),
        }
        let parked = run.poll();
        assert_ne!(parked.stage, Stage::Review, "{obstacle}");
        assert_eq!(parked.round, 1, "{obstacle}");
        assert!(run.merges().is_empty());
    }
}

fn agent_merge_uses_the_gate_without_person_authority() {
    for hold in ["none", "person", "protected", "security", "ci", "workflow", "unread", "findings", "stale", "unpublished", "dirty", "stopped", "cloud"] {
        let run = Run::start(&github_issue(), false);
        run.to_gate();
        match hold {
            "person" => run.host.world().settings.require_person = true,
            "protected" => run.host.world().diff.paths = vec![".github/workflows/ci.yml".into()],
            "security" => { let mut p = run.pipeline(); p.security_areas = vec!["authorization".into()]; store::commit(&mut p).unwrap(); }
            "ci" => run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "failure")],
            "workflow" => run.host.world().pr.as_mut().unwrap().validation = Some(vec![check("rerun", "pending")]),
            "unread" => run.host.world().pr.as_mut().unwrap().checks_unread = true,
            "findings" => { let mut p = run.pipeline(); p.verdict.as_mut().unwrap().decision = super::verdict::Decision::Changes; store::commit(&mut p).unwrap(); }
            "unpublished" => run.host.commit(C2),
            "dirty" => run.host.world().workspace.dirty.push("work.rs".into()),
            "stale" => run.host.world().pr.as_mut().unwrap().head_sha = C2.into(),
            "stopped" => { act(&run.host, &run.id, Action::Stop).unwrap(); }
            "cloud" => { let mut p = run.pipeline(); p.cloud = true; store::commit(&mut p).unwrap(); }
            _ => {}
        }
        // Off, it is a person's merge, whatever else holds.
        assert!(engine::act_from_agent(&run.host, &run.id, Action::Merge, &cli_actor()).unwrap_err().is::<engine::Refused>(), "{hold}");
        assert!(run.merges().is_empty(), "{hold}");
        // On, an agent may ask for what the pipeline would do by itself, and no more.
        store::set_switches(&run.id, |pipeline| pipeline.auto_merge = true).unwrap();
        let result = engine::act_from_agent(&run.host, &run.id, Action::Merge, &cli_actor());
        if hold == "none" {
            assert_eq!(result.unwrap().merged.unwrap().by, MergedBy::Pipeline);
            assert_eq!(run.merges(), [("merge".into(), C1.into())]);
        } else {
            assert!(run.merges().is_empty(), "{hold}");
        }
    }
}

fn failed_local_checks_cannot_be_advanced_to_merge_by_an_agent() {
    let run = Run::start(&github_issue(), false);
    run.author("```terminalx-status\n{\"status\":\"done\",\"checks\":\"failed\"}\n```");
    assert!(engine::act_from_agent(&run.host, &run.id, Action::Merge, &cli_actor()).is_err());
    assert!(run.merges().is_empty());
}

fn legacy_separate_reviewer_is_reused_without_migrating_history() {
    let run = Run::start(&github_issue(), false);
    let ready = run.to_gate();
    let reviewer = ready.reviewer.clone().unwrap();
    assert_ne!(reviewer.session_id, ready.author.session_id);
    assert!(store::reviewer_sessions().unwrap().contains(&reviewer.session_id));
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let next = run.poll();
    assert_eq!(next.reviewer, Some(reviewer));
    assert_eq!(next.round, 2);
    assert_eq!(run.host.world().sessions.len(), 2);
    assert_eq!(run.host.world().reviewers, 1);
}

fn stop_during_head_review_preparation_sends_no_review() {
    let run = Run::start(&github_issue(), false);
    run.to_gate();
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let id = run.id.clone();
    run.host.world().during_diff = Some(Box::new(move || { store::set_switches(&id, |p| p.stopped = true).unwrap(); }));
    let stopped = run.poll();
    assert_eq!(stopped.state, State::Stopped);
    assert_eq!(stopped.round, 1);
    assert!(run.merges().is_empty());
}

fn a_missing_reviewer_can_be_replaced_when_the_head_moves() {
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, false);
    let old = run.to_gate().reviewer.unwrap();
    run.host.world().sessions.get_mut("author").unwrap().tabs.retain(|tab| tab.id != old.tab_id);
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let again = run.poll();
    assert_eq!(again.stage, Stage::Review);
    assert_ne!(again.reviewer.as_ref(), Some(&old));
    assert_eq!(again.reviewer.unwrap().session_id, "author");
    assert_eq!(run.host.world().sessions.len(), 1);
}

// ---- #1014: the pipeline follows its session, not one tab ----------------------

/// TerminalX restarted: the author's tab is gone and the lead carries on in
/// `tab`, which the session now shows.
fn restart_into(host: &FakeHost, tab: &str) {
    let mut world = host.world();
    let session = world.sessions.get_mut("author").unwrap();
    session.tabs.retain(|entry| entry.id != "t1");
    let mut entry = session_tab(tab);
    entry.title = Some("Work".into());
    session.tabs.push(entry);
    session.active_tab = Some(tab.into());
}

fn session_tab(id: &str) -> crate::store::index::TabEntry {
    let mut tab = session("unused", None).tabs.remove(0);
    tab.id = id.into();
    tab
}

fn a_pipeline_whose_author_tab_is_replaced_goes_on_to_review_findings_and_merge() {
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, true);
    restart_into(&run.host, "t2");

    // The lead reports from its new tab: that tab is the author from here on.
    turn_completed(&run.host, "author", "t2", Some(&done("Pads the minutes.")));
    let reviewing = run.pipeline();
    assert_eq!((reviewing.stage, reviewing.state), (Stage::Review, State::Working), "{:?}", reviewing.note);
    assert_eq!(reviewing.author, SessionRef { session_id: "author".into(), tab_id: "t2".into() });
    let moved = reviewing.events.iter().find(|event| event.kind == "authorMoved").expect("an event says the author moved");
    assert!(moved.message.contains("Tab t2 became the author") && moved.message.contains("t1 is no longer in this session"), "{}", moved.message);
    assert_eq!(moved.session_id.as_deref(), Some("author"));
    let reviewer = reviewing.reviewer.clone().unwrap();
    assert_ne!(reviewer.tab_id, "t2");

    // Findings go to the new author tab, which fixes them; the fix is reviewed and merged.
    let addressing = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!(addressing.stage, Stage::Address, "{:?} {:?} {:?}", addressing.state, addressing.note, addressing.events.iter().map(|e| (&e.kind, &e.message)).collect::<Vec<_>>());
    assert!(run.host.prompts_to("author").last().unwrap().contains("Off by one"));
    run.host.commit(C2);
    turn_completed(&run.host, "author", "t2", Some(&done("Fixed.")));
    assert_eq!(run.pipeline().stage, Stage::Review);
    assert_eq!(run.pipeline().reviewer, Some(reviewer), "the same reviewer reads the fix");
    let merged = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!(merged.state, State::Merged, "{:?}", merged.note);
    assert_eq!(run.merges().len(), 1);
    assert_eq!(merged.events.iter().filter(|event| event.kind == "authorMoved").count(), 1);
}

fn the_successor_is_never_a_reviewer_tab_and_a_report_from_another_tab_is_ignored() {
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, true);
    restart_into(&run.host, "t2");
    {
        let mut world = run.host.world();
        let session = world.sessions.get_mut("author").unwrap();
        let mut reviewer = session_tab("t3");
        reviewer.title = Some(super::REVIEWER_TAB.into());
        session.tabs.push(reviewer);
        session.active_tab = Some("t3".into());
    }
    // A tab that is not the successor reports: nothing moves.
    turn_completed(&run.host, "author", "t3", Some(&done("Not mine.")));
    assert_eq!(run.pipeline().stage, Stage::Work);
    // The most recent agent tab is: it carries on as the author.
    turn_completed(&run.host, "author", "t2", Some(&done("Pads the minutes.")));
    let reviewing = run.pipeline();
    assert_eq!((reviewing.author.tab_id.as_str(), reviewing.stage), ("t2", Stage::Review));
    assert!(reviewing.events.iter().any(|event| event.kind == "authorMoved" && event.message.contains("most recent agent tab")));
}

fn a_pipeline_stuck_on_a_gone_author_moves_on_when_asked_again() {
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, true);
    // The author's tab went with nothing in its place: the review cannot start.
    run.host.world().sessions.get_mut("author").unwrap().tabs.clear();
    let stuck = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!((stuck.stage, stuck.state), (Stage::PullRequest, State::NeedsYou));
    assert!(matches!(&stuck.reason, Some(StopReason::Failed { message, .. }) if message.contains("the author's conversation is gone")), "{:?}", stuck.reason);
    // The lead's new tab appears; asking for the review again starts it.
    restart_into(&run.host, "t2");
    let reviewing = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((reviewing.stage, reviewing.state, reviewing.author.tab_id.as_str()), (Stage::Review, State::Working, "t2"), "{:?}", reviewing.note);
}

fn start_adopt_pr_takes_over_a_pipeline_whose_author_tab_is_gone() {
    use super::SwitchActor;
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, true);
    let stuck = stuck_without_author(&run);
    let pr = stuck.pr.clone().expect("the pull request was opened");
    let events = stuck.events.len();
    {
        // Two tabs after the restart; the session shows the other one.
        let mut world = run.host.world();
        let session = world.sessions.get_mut("author").unwrap();
        session.tabs.push(session_tab("t2"));
        session.tabs.push(session_tab("t3"));
        session.active_tab = Some("t3".into());
    }
    let actor = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t2".into()) };
    let taken = engine::start_existing(&run.host, "author", "t2", None, None, true, actor.clone()).unwrap();
    assert_eq!(taken.id, run.id, "the old pipeline is kept, not replaced");
    assert_eq!(taken.author.tab_id, "t2");
    assert_eq!(taken.pr.as_ref().map(|link| link.number), Some(pr.number));
    assert!(taken.auto_merge);
    assert!(taken.events.len() > events && taken.events[..events] == stuck.events[..], "its record is kept");
    let moves: Vec<_> = taken.events.iter().filter(|event| event.kind == "authorMoved").map(|event| event.message.as_str()).collect();
    assert_eq!(moves.len(), 1, "no move that did not stick is recorded: {moves:?}");
    assert!(moves[0].contains("Tab t2 took this pipeline over") && moves[0].contains("t1 is no longer in this session"), "{}", moves[0]);
    assert!(!taken.author_followed);
    assert_eq!((taken.stage, taken.state), (Stage::Review, State::Working), "{:?}", taken.note);
    // Asked again, it is the same pipeline; the review carries it to a merge.
    assert_eq!(engine::start_existing(&run.host, "author", "t2", None, None, true, actor.clone()).unwrap().author.tab_id, "t2");
    let refused = engine::start_existing(&run.host, "author", "t3", None, None, true, actor).unwrap_err();
    assert!(refused.to_string().contains("Use its author tab, t2"), "{refused:#}");
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Merged);
}

/// Stuck as in #1014: the PR is open and its review stopped on the gone author tab.
fn stuck_without_author(run: &Run) -> Pipeline {
    run.host.world().sessions.get_mut("author").unwrap().tabs.clear();
    let stuck = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!((stuck.stage, stuck.state), (Stage::PullRequest, State::NeedsYou));
    stuck
}

fn adopt_pr_corrects_a_successor_terminalx_chose_wrongly() {
    use super::SwitchActor;
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, true);
    stuck_without_author(&run);
    {
        // The lead works in t2; the session shows another agent tab, t3.
        let mut world = run.host.world();
        let session = world.sessions.get_mut("author").unwrap();
        session.tabs.push(session_tab("t2"));
        session.tabs.push(session_tab("t3"));
        session.active_tab = Some("t3".into());
    }
    // A background pass makes the shown tab the author.
    let guessed = act(&run.host, &run.id, Action::Refresh).unwrap();
    assert_eq!((guessed.author.tab_id.as_str(), guessed.author_followed), ("t3", true));
    // The lead's report is not the author's, but its adoption is honoured.
    turn_completed(&run.host, "author", "t2", Some(&done("Pads the minutes.")));
    assert_eq!(run.pipeline().state, State::NeedsYou);
    let actor = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t2".into()) };
    let taken = engine::start_existing(&run.host, "author", "t2", None, None, true, actor).unwrap();
    assert_eq!((taken.author.tab_id.as_str(), taken.author_followed), ("t2", false));
    assert!(taken.events.iter().any(|event| event.kind == "authorMoved" && event.message.contains("from tab t3, which TerminalX had made the author")));
    assert_eq!((taken.stage, taken.state), (Stage::Review, State::Working), "{:?}", taken.note);
    // Chosen by the agent now, not guessed: another tab cannot take it.
    let other = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t3".into()) };
    assert!(engine::start_existing(&run.host, "author", "t3", None, None, true, other).is_err());
}

fn adopt_pr_from_the_tab_already_chosen_takes_the_stopped_step_again() {
    use super::SwitchActor;
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    let run = Run::start_in(host, true);
    stuck_without_author(&run);
    restart_into(&run.host, "t2");
    // A background pass already made t2 the author; the pipeline is still stopped.
    let moved = act(&run.host, &run.id, Action::Refresh).unwrap();
    assert_eq!((moved.author.tab_id.as_str(), moved.state), ("t2", State::NeedsYou));
    let actor = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t2".into()) };
    let taken = engine::start_existing(&run.host, "author", "t2", None, None, true, actor).unwrap();
    assert_eq!((taken.stage, taken.state), (Stage::Review, State::Working), "{:?}", taken.note);
    assert!(taken.events.iter().any(|event| event.kind == "authorMoved" && event.message.contains("confirmed as the author")));
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Merged);
}

fn a_changed_heads_failed_local_checks_survive_polling_and_require_a_pass_for_that_head() {
    for status in ["done", "blocked"] {
        let run = Run::start(&github_issue(), false);
        run.to_gate();
        run.host.commit(C2);
        run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
        let failed = run.author(&format!("```terminalx-status\n{{\"status\":\"{status}\",\"checks\":\"failed\"}}\n```"));
        assert_eq!(failed.reason, Some(StopReason::LocalChecksFailed));
        assert_eq!(store::get(&run.id).unwrap().failed_local_checks, [C2]);
        assert_eq!(run.poll().reason, Some(StopReason::LocalChecksFailed));
        assert_eq!(act(&run.host, &run.id, Action::Review).unwrap().reason, Some(StopReason::LocalChecksFailed));
        assert_eq!(run.pipeline().round, 1);
        assert!(engine::act_from_agent(&run.host, &run.id, Action::Merge, &cli_actor()).is_err());
        // A different head's passing report cannot clear the failed commit.
        run.host.commit(C3);
        run.author(&done("Checks pass on a different commit."));
        run.host.commit(C2);
        assert_eq!(run.poll().reason, Some(StopReason::LocalChecksFailed));
        run.author("```terminalx-status\n{\"status\":\"done\",\"checks\":\"none\"}\n```");
        assert_eq!(run.pipeline().failed_local_checks, [C2]);
        run.host.world().workspace.dirty.push("uncommitted-fix.rs".into());
        run.author(&done("Only the uncommitted tree passes."));
        assert_eq!(run.pipeline().failed_local_checks, [C2]);
        run.host.world().workspace.dirty.clear();
        let reviewing = run.author(&done("The failing check now passes on this commit."));
        assert_eq!((reviewing.stage, reviewing.round), (Stage::Review, 2));
        assert!(reviewing.failed_local_checks.is_empty());
        run.reviewer(&reviewed(C2, "merge", "[]"));
        assert_eq!(act(&run.host, &run.id, Action::Merge).unwrap().state, State::Merged);
    }
}

fn a_clean_verdict_cannot_override_a_local_failure_reported_during_review() {
    let run = Run::start(&github_issue(), false);
    run.to_gate();
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    assert_eq!(run.poll().stage, Stage::Review);
    run.author("```terminalx-status\n{\"status\":\"done\",\"checks\":\"failed\"}\n```");
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).reason, Some(StopReason::LocalChecksFailed));
    assert!(set_auto_merge(&run.host, &run.id, true).unwrap().merged.is_none());
    // Even a stale Ready state cannot let either caller bypass the stored failure.
    for person in [false, true] {
        let mut stale = run.pipeline();
        stale.state = State::ReadyToMerge;
        store::commit(&mut stale).unwrap();
        assert!(stale.auto_merge, "a person turned it on above");
        let blocked = if person { act(&run.host, &run.id, Action::Merge) } else { engine::act_from_agent(&run.host, &run.id, Action::Merge, &cli_actor()) }.unwrap();
        assert_eq!(blocked.reason, Some(StopReason::LocalChecksFailed));
    }
    assert!(run.merges().is_empty());
}

fn conflict_resolution_waits_for_author_then_reviews_and_checks_the_new_head() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    set_resolve_conflicts(&run.host, &run.id, true).unwrap();
    {
        let mut world = run.host.world();
        world.conflict = true;
        world.pr.as_mut().unwrap().merge_state = "DIRTY".into();
        world.sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress;
    }
    assert_eq!(run.poll().stage, Stage::Review);
    assert!(run.host.prompts_to("resolver").is_empty());
    run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::Completed;
    assert_eq!(run.poll().stage, Stage::Resolve);
    assert_eq!(run.host.prompts_to("resolver").len(), 1);
    run.host.commit(C2);
    {
        let mut world = run.host.world();
        world.conflict = false;
        world.pr.as_mut().unwrap().merge_state = "CLEAN".into();
        world.checks = vec![check("build", "pending")];
    }
    turn_completed(&run.host, "resolver", "t1", Some(&done("Merged the base.")));
    assert_eq!(run.pipeline().stage, Stage::Review);
    assert_eq!(run.pipeline().review_commit.as_deref(), Some(C2));
    assert!(run.pipeline().resolution.is_none());
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Waiting);
    assert!(run.merges().is_empty());
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success")];
    assert_eq!(run.poll().state, State::Merged);
    assert_eq!(run.merges()[0].1, C2);
}

fn a_resolution_limit_dirty_checkout_and_remote_writer_stop_without_push() {
    for stop in ["limit", "dirty", "writer", "failed"] {
        let run = Run::start(&github_issue(), false);
        run.to_review();
        set_resolve_conflicts(&run.host, &run.id, true).unwrap();
        {
            let mut world = run.host.world();
            world.conflict = true;
            world.pr.as_mut().unwrap().merge_state = "DIRTY".into();
            if stop == "limit" { world.settings.max_resolutions = 1; }
            if stop == "dirty" { world.workspace.dirty.push("work.txt".into()); }
        }
        if stop == "limit" {
            let mut pipeline = run.pipeline();
            pipeline.resolutions = 1;
            store::commit(&mut pipeline).unwrap();
        }
        let state = run.poll();
        if matches!(stop, "writer" | "failed") {
            assert_eq!(state.stage, Stage::Resolve);
            run.host.commit(C2);
            if stop == "writer" { run.host.world().pr.as_mut().unwrap().head_sha = "someone-else".into(); }
            let report = if stop == "failed" { "```terminalx-status\n{\"status\":\"blocked\",\"checks\":\"failed\",\"reason\":\"Intent is ambiguous\"}\n```".into() } else { done("Resolved") };
            turn_completed(&run.host, "resolver", "t1", Some(&report));
        }
        assert_eq!(run.pipeline().state, State::NeedsYou, "{stop}");
        assert_eq!(run.host.world().pushes, [C1], "{stop}");
        assert!(run.merges().is_empty());
    }
}

fn a_conflict_github_finds_and_git_does_not_is_resolved_not_left_to_a_person() {
    // Criss-crossed history (#748): GitHub merges from one of two merge
    // bases and finds a conflict, git merges the two bases first and none.
    let run = Run::start(&github_issue(), true);
    run.to_review();
    conflict(&run);
    assert!(!run.host.world().conflict);
    let resolving = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((resolving.stage, resolving.reason, resolving.resolutions), (Stage::Resolve, None, 1));
    assert_eq!(resolving.resolution.as_ref().map(|resolution| resolution.base_commit.as_str()), Some(BASE));
    assert_eq!(run.host.prompts_to("resolver").len(), 1);
    // Its merge completes without a conflict, and leaves GitHub one merge base.
    run.host.commit(C2);
    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.mergeable = "MERGEABLE".into();
        pr.merge_state = "CLEAN".into();
    }
    turn_completed(&run.host, "resolver", "t1", Some(&done("Merged the base; git found no conflicts.")));
    assert_eq!(run.host.world().pushes, [C1, C2]);
    assert_eq!(run.pipeline().stage, Stage::Review);
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Merged);
    assert_eq!(run.merges()[0].1, C2);
}

fn conflicts_are_watched_before_a_pull_request_exists() {
    let run = Run::start(&github_issue(), false);
    set_resolve_conflicts(&run.host, &run.id, true).unwrap();
    run.host.world().conflict = true;
    assert_eq!(run.poll().stage, Stage::Resolve);
    assert!(run.pipeline().pr.is_none());
    run.host.commit(C2);
    turn_completed(&run.host, "resolver", "t1", Some(&done("Resolved")));
    assert_eq!(run.pipeline().stage, Stage::Work);
    assert!(run.pipeline().pr.is_none());
}

fn local_checks_are_run_by_terminalx_again_for_each_head_and_policy_change() {
    let run = Run::start(&github_issue(), false);
    run.host.world().settings.local_check_command = Some("project-check".into());
    assert_eq!(run.to_gate().state, State::ReadyToMerge);
    assert_eq!(run.host.world().local_runs, [(C1.into(), "project-check".into())]);
    run.poll();
    assert_eq!(run.host.world().local_runs.len(), 1);
    run.host.world().settings.local_check_command = Some("new-project-check".into());
    run.poll();
    assert_eq!(run.host.world().local_runs.len(), 2);
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    run.poll();
    assert_eq!(run.pipeline().stage, Stage::Review);
    run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!(run.host.world().local_runs.last(), Some(&(C2.into(), "new-project-check".into())));
}

fn failed_local_command_does_not_merge_even_with_successful_hosted_checks() {
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().local_error = true;
    assert_eq!(run.to_gate().state, State::NeedsYou);
    assert!(!run.pipeline().checking_locally);
    assert!(run.pipeline().local_check.is_none());
    assert!(run.merges().is_empty());
}

fn host_startup_blockers_escalate_author_work_without_a_pr_or_changed_tab_metadata() {
    let run = Run::start(&github_issue(), true);
    run.host.world().startup_blocker = Some("Incident a is unresolved; recorder pending".into());
    run.poll();
    let blocked = run.pipeline();
    assert_eq!(blocked.state, State::NeedsYou);
    assert!(blocked.pr.is_none());
    assert!(blocked.note.as_ref().is_some_and(|note| note.contains("Incident a")));
    let events = blocked.events.len();
    run.poll();
    assert_eq!(run.pipeline().events.len(), events, "unchanged incident does not repeat alerts");
    run.host.world().startup_blocker = Some("Incident a needs attention; recorder still pending".into());
    run.poll();
    assert!(run.pipeline().note.as_ref().is_some_and(|note| note.contains("needs attention")));
    assert!(run.host.world().local_runs.is_empty());
    assert!(run.host.world().sent.is_empty());
}

fn host_incident_admits_no_new_local_check_even_with_successful_ci() {
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.to_review();
    run.host.world().startup_blocker = Some("Incident a: demonstrate health before validation".into());
    let blocked = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(blocked.state, State::NeedsYou);
    assert!(blocked.local_check.is_none());
    assert!(blocked.failed_local_checks.is_empty(), "host-blocked is not an application test failure");
    assert!(run.host.world().local_runs.is_empty());
    assert!(run.merges().is_empty());
}

fn a_check_finishing_during_an_incident_requires_a_fresh_retry() {
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().during_local = Some(Box::new(|host| {
        host.world().startup_blocker = Some("Incident a: fresh health required".into());
        Ok(())
    }));
    let blocked = run.to_gate();
    assert_eq!(blocked.state, State::NeedsYou);
    assert!(blocked.local_check.is_none());
    assert!(blocked.failed_local_checks.is_empty());
    assert!(run.merges().is_empty());
    run.poll();
    run.poll();
    assert_eq!(run.host.world().local_runs.len(), 1, "no retry during the incident");
    // The runtime only removes its blocker after fresh health is established.
    run.host.world().startup_blocker = None;
    assert_eq!(run.poll().state, State::Merged);
    assert_eq!(run.host.world().local_runs.len(), 2, "the late result was not cached");
}

fn pending_recorders_survive_restart_without_certifying_or_repeating_a_check() {
    let run = Run::start(&github_issue(), false);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().during_local = Some(Box::new(|host| {
        host.world().validation_pending = true;
        host.world().startup_blocker = Some("Incident a: recorder pending".into());
        Err(crate::startup::ValidationHeld("Incident a: recorder pending".into()).into())
    }));
    let blocked = run.to_gate();
    assert!(blocked.checking_locally);
    assert!(blocked.local_check.is_none());
    let reason = blocked.reason.clone();
    recover(&run.host);
    recover(&run.host);
    assert_eq!(run.pipeline().reason, reason, "restart retains the incident blocker");
    assert!(run.pipeline().checking_locally);
    let events = run.pipeline().events.len();
    run.poll();
    assert_eq!(run.pipeline().events.len(), events);
    run.host.world().validation_pending = false;
    run.poll();
    assert!(!run.pipeline().checking_locally, "durable completion releases checkout ownership");
    assert!(run.pipeline().local_check.is_none(), "completion never promotes a late result");
    assert_eq!(run.host.world().local_runs.len(), 1);
    run.host.world().startup_blocker = None;
    assert_eq!(run.poll().state, State::ReadyToMerge);
    assert_eq!(run.host.world().local_runs.len(), 2);
}

fn a_successful_observer_cannot_certify_a_still_pending_recorder() {
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().during_local = Some(Box::new(|host| {
        host.world().validation_pending = true;
        Ok(())
    }));
    let blocked = run.to_gate();
    assert_eq!(blocked.state, State::NeedsYou);
    assert!(blocked.checking_locally);
    assert!(blocked.local_check.is_none());
    let events = blocked.events.len();
    run.poll();
    run.poll();
    assert_eq!(run.pipeline().events.len(), events, "pending recorder alerts are deduplicated");
    assert_eq!(run.host.world().local_runs.len(), 1);
    assert!(run.merges().is_empty());
}

fn pending_validation_owns_the_checkout_even_when_policy_is_disabled_or_a_check_is_cached() {
    for disabled in [false, true] {
        let run = Run::start(&github_issue(), false);
        run.host.world().settings.local_check_command = Some("project-check".into());
        assert_eq!(run.to_gate().state, State::ReadyToMerge);
        let checked = run.pipeline().local_check;
        run.host.world().validation_pending = true;
        if disabled { run.host.world().settings.local_check_command = None; }
        let held = run.poll();
        assert_eq!(held.state, State::NeedsYou);
        assert!(held.checking_locally);
        assert_eq!(held.local_check, checked, "pending work certifies no new result");
        let events = held.events.len();
        run.poll();
        assert_eq!(run.pipeline().events.len(), events);
        let reason = run.pipeline().reason;
        recover(&run.host);
        recover(&run.host);
        assert_eq!(run.pipeline().reason, reason, "reopening preserves the recorder blocker");
        assert_eq!(run.pipeline().events.len(), events);
        assert!(run.pipeline().checking_locally);
        assert_eq!(run.host.world().local_runs.len(), 1);
        assert!(run.merges().is_empty());
    }
}

fn interrupted_recorder_details_survive_polling_and_restart_without_duplicate_alerts() {
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().during_local = Some(Box::new(|host| {
        host.world().validation_pending = true;
        Err(crate::startup::ValidationHeld("Recorder a is pending after the observer timed out".into()).into())
    }));
    let blocked = run.to_gate();
    let reason = blocked.reason.clone();
    assert!(blocked.note.unwrap().contains("Recorder a"));
    let events = blocked.events.len();
    run.poll();
    recover(&run.host);
    run.poll();
    recover(&run.host);
    assert_eq!(run.pipeline().reason, reason);
    assert_eq!(run.pipeline().events.len(), events);
    assert!(run.pipeline().checking_locally);
    assert!(run.pipeline().local_check.is_none());
    assert!(run.pipeline().failed_local_checks.is_empty());
    assert_eq!(run.host.world().local_runs.len(), 1);
    assert!(run.merges().is_empty());
}

fn fresh_health_does_not_release_a_pending_recorder_or_accept_its_late_result() {
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().during_local = Some(Box::new(|host| {
        host.world().validation_pending = true;
        host.world().startup_blocker = Some("Incident a: fresh health required".into());
        Err(crate::startup::ValidationHeld("Incident a: fresh health required".into()).into())
    }));
    assert_eq!(run.to_gate().state, State::NeedsYou);
    run.host.world().startup_blocker = None;
    let held = run.poll();
    assert!(held.checking_locally);
    assert!(held.local_check.is_none());
    assert_eq!(run.host.world().local_runs.len(), 1);
    assert!(run.merges().is_empty());
    run.host.world().validation_pending = false;
    assert_eq!(run.poll().state, State::Merged);
    assert_eq!(run.host.world().local_runs.len(), 2, "only a fresh check certifies the head");
}

fn a_real_check_failure_is_not_erased_by_incident_recovery() {
    let run = Run::start(&github_issue(), true);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().during_local = Some(Box::new(|host| {
        host.world().startup_blocker = Some("Incident a: fresh health required".into());
        bail!("Local validation exited 23")
    }));
    let blocked = run.to_gate();
    assert_eq!(blocked.failed_local_checks, [C1]);
    assert!(blocked.local_check.is_none());
    run.poll();
    run.host.world().startup_blocker = None;
    let failed = run.poll();
    assert_eq!(failed.reason, Some(StopReason::LocalChecksFailed));
    assert_eq!(failed.failed_local_checks, [C1]);
    assert_eq!(run.host.world().local_runs.len(), 1);
    assert!(run.merges().is_empty());
}

/// A suite of `app` that nothing was put in, as GitHub reports it.
fn announced(app: &str, at: Option<DateTime<Utc>>) -> PrCheck {
    PrCheck { silent: Some(app.into()), announced_at: at.map(|at| at.to_rfc3339()), ..check(&format!("{app} (check_suites #10)"), "queued") }
}

fn quiet(never: &[&str], on_branch_only: &[&str]) -> Option<crate::github::QuietApps> {
    let set = |apps: &[&str]| apps.iter().map(|app| app.to_string()).collect();
    Some(crate::github::QuietApps { never: set(never), on_branch_only: set(on_branch_only) })
}

/// Reviewed clean, with these suites on the head beside a CI that passed.
fn reviewed_beside(suites: Vec<PrCheck>, apps: Option<crate::github::QuietApps>, change: impl FnOnce(&mut World)) -> (Run, Pipeline) {
    reviewed_beside_in(FakeHost::new(&github_issue()), suites, apps, change)
}

/// A project that said it fixes no failed checks by itself: a failed check
/// stops its runs for a person, as the merge gate alone decides.
fn no_ci_fixing() -> FakeHost {
    let host = FakeHost::new(&github_issue());
    host.world().settings.fix_checks = Some(crate::store::projects::FixChecks { enabled: false, ..Default::default() });
    host
}

fn reviewed_beside_in(host: FakeHost, suites: Vec<PrCheck>, apps: Option<crate::github::QuietApps>, change: impl FnOnce(&mut World)) -> (Run, Pipeline) {
    let run = Run::start_in(host, true);
    run.to_review();
    {
        let mut world = run.host.world();
        world.quiet_apps = apps;
        world.pr.as_mut().unwrap().validation = Some([vec![check("CI", "success")], suites].concat());
        change(&mut world);
    }
    let end = run.reviewer(&reviewed(C1, "merge", "[]"));
    (run, end)
}

fn left_out(pipeline: &Pipeline) -> Vec<&str> {
    pipeline.events.iter().filter(|event| event.message.starts_with("Not waited for")).map(|event| event.message.as_str()).collect()
}

/// GitHub opens a suite for every App that may write checks. One that never
/// does anything here held every merge for an hour, and then asked a person.
#[test]
fn an_app_that_checks_nothing_here_holds_up_no_merge_on_a_computer() {
    let (run, end) = reviewed_beside(vec![announced("code-insight", None)], quiet(&["code-insight", "another"], &[]), |_| {});
    assert_eq!((end.state, run.merges().len(), run.host.world().quiet_apps_asked), (State::Merged, 1, 1), "{:?}", end.note);
    assert_eq!(left_out(&end), ["Not waited for: code-insight. It has not checked anything here lately."]);
}

/// Also beside one that never does; and so is what was not read.
#[test]
fn an_app_that_checked_something_here_lately_is_waited_for() {
    for (suites, apps) in [
        (vec![announced("other-ci", None)], quiet(&[], &[])),
        (vec![announced("other-ci", None), announced("code-insight", None)], quiet(&["code-insight"], &[])),
        (vec![announced("code-insight", None)], None),
    ] {
        let (run, end) = reviewed_beside(suites, apps.clone(), |_| {});
        assert_eq!(end.state, State::Waiting, "{apps:?} {:?}", end.note);
        assert_eq!((run.look_after(5).state, run.merges().len(), run.host.world().quiet_apps_asked), (State::Waiting, 0, 1), "asked once for a head, not at every look");
    }
}

#[test]
fn beside_a_check_that_is_running_or_red_no_app_is_asked_about() {
    for (state, expected) in [("in_progress", State::Waiting), ("failure", State::NeedsYou)] {
        let (run, end) = reviewed_beside_in(no_ci_fixing(), vec![announced("code-insight", None)], quiet(&["code-insight"], &[]), |world| world.pr.as_mut().unwrap().checks = vec![check("build", state)]);
        assert_eq!((end.state, run.merges().len(), run.host.world().quiet_apps_asked), (expected, 0, 0), "{state}: {:?}", end.note);
    }
    // Where failed checks are fixed, as by default, the red one waits for the rest before its fix: no app is asked about either.
    let (run, end) = reviewed_beside(vec![announced("code-insight", None)], quiet(&["code-insight"], &[]), |world| world.pr.as_mut().unwrap().checks = vec![check("build", "failure")]);
    assert_eq!((end.state, run.merges().len(), run.host.world().quiet_apps_asked), (State::Waiting, 0, 0), "{:?}", end.note);
    assert!(end.fix_checks && end.ci_fix.as_ref().is_some_and(|fix| fix.is("settling")), "{:?}", end.ci_fix);
}

/// Reviewed clean, beside a suite that `branch-ci` began so many minutes before the first look.
fn beside_a_ci_of_the_branch(minutes_ago: Option<i64>) -> (Run, Pipeline) {
    reviewed_beside(Vec::new(), quiet(&[], &["branch-ci"]), |world| {
        // The review that follows takes four minutes.
        let began = minutes_ago.map(|ago| world.now + TimeDelta::minutes(4 - ago));
        world.pr.as_mut().unwrap().validation.as_mut().unwrap().push(announced("branch-ci", began));
    })
}

/// It may check the branch alone, or begin on certain changes only. Counted
/// from when GitHub opened the suite; without that, from the first look.
#[test]
fn an_app_that_checked_the_branch_and_no_pull_request_is_waited_for_ten_minutes() {
    {
        let (_run, end) = beside_a_ci_of_the_branch(Some(11));
        assert_eq!((end.state, left_out(&end)), (State::Merged, vec!["Not waited for: branch-ci. It has checked none of the last pull requests here."]));
    }
    for (ago, wait) in [(Some(4), 5), (None, 9)] {
        let (run, end) = beside_a_ci_of_the_branch(ago);
        assert_eq!(end.state, State::Waiting, "{ago:?}");
        assert_eq!(run.look_after(wait).state, State::Waiting, "{ago:?}");
        assert_eq!((run.look_after(2).state, run.host.world().quiet_apps_asked), (State::Merged, 1), "{ago:?}");
    }
}

#[test]
fn a_check_that_begins_in_the_ninth_minute_and_fails_stops_the_merge() {
    let (run, end) = beside_a_ci_of_the_branch(Some(0));
    assert_eq!((end.state, run.look_after(8).state), (State::Waiting, State::Waiting));
    // With no fix by itself, the failure is a person's at once.
    engine::set_fix_checks_by(&run.host, &run.id, false, super::SwitchActor::Person).unwrap();
    run.host.world().pr.as_mut().unwrap().checks = vec![check("ios", "failure")];
    assert_eq!((run.look_after(4).state, run.merges().len()), (State::NeedsYou, 0));
}

#[test]
fn a_check_that_begins_while_the_apps_are_asked_about_is_seen_before_the_merge() {
    let (run, end) = reviewed_beside_in(no_ci_fixing(), vec![announced("code-insight", None)], quiet(&["code-insight"], &[]), |world| {
        world.during_quiet_apps = Some(|pr| pr.checks = vec![check("scan", "failure")]);
    });
    assert_eq!((end.state, run.merges().len(), left_out(&end).len()), (State::NeedsYou, 0, 0), "{:?}", end.note);
}

#[test]
fn which_apps_check_nothing_is_asked_again_when_it_was_not_read() {
    let (run, end) = reviewed_beside(vec![announced("code-insight", None)], None, |_| {});
    assert_eq!(end.state, State::Waiting);
    run.host.world().quiet_apps = quiet(&["code-insight"], &[]);
    assert_eq!((run.look_after(5).state, run.host.world().quiet_apps_asked), (State::Waiting, 1), "GitHub gave no answer five minutes ago");
    assert_eq!((run.look_after(6).state, run.host.world().quiet_apps_asked), (State::Merged, 2));
}

/// Reviewed clean, and the merge loses the race with another one, in the words
/// `gh` passes on.
fn lost_the_race() -> (Run, Pipeline) {
    reviewed_beside(Vec::new(), None, |world| world.merge_answer = base_modified())
}

fn base_modified() -> Option<PinnedMerge> {
    Some(PinnedMerge::Refused("GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)".into()))
}

/// Two tickets done at the same moment: GitHub refuses the second merge, and
/// says to try it again.
#[test]
fn a_merge_that_lost_the_race_with_another_is_tried_again() {
    let (run, end) = lost_the_race();
    assert_eq!((end.state, run.merges().len()), (State::Waiting, 1), "{:?}", end.note);
    assert!(end.note.unwrap().contains("tried again"));
    assert_eq!((run.look_after(1).state, run.merges().len()), (State::Merged, 2));
}

#[test]
fn before_a_merge_is_tried_again_every_rule_is_held_against_the_pull_request_as_it_is() {
    let (run, _) = lost_the_race();
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "failure")];
    assert_eq!((run.look_after(1).state, run.merges().len()), (State::NeedsYou, 1));
}

/// Refused at every look: a person is asked, with GitHub's words.
#[test]
fn a_merge_that_goes_on_losing_the_race_is_a_persons_after_ten_minutes() {
    let (run, _) = lost_the_race();
    for minute in 1..=9 {
        run.host.world().merge_answer = base_modified();
        assert_eq!(run.look_after(1).state, State::Waiting, "after {minute} minutes");
    }
    run.host.world().merge_answer = base_modified();
    let p = run.look_after(1);
    assert!(p.state == State::NeedsYou && matches!(&p.reason, Some(StopReason::MergeRefused { message }) if message.contains("Base branch was modified")), "{:?}", p.reason);
}

#[test]
fn only_githubs_own_words_for_a_lost_race_have_a_merge_tried_again() {
    for (words, again) in [
        ("GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)", true),
        ("Base branch was modified. Review and try the merge again.", true),
        ("GraphQL: Pull request is not mergeable: Base branch was modified by a rule. (mergePullRequest)", false),
        ("Merge commits are not allowed on this repository.", false),
    ] {
        let (run, end) = reviewed_beside(Vec::new(), None, |world| world.merge_answer = Some(PinnedMerge::Refused(words.into())));
        assert_eq!(end.state, if again { State::Waiting } else { State::NeedsYou }, "{words}");
        assert_eq!(run.look_after(1).state, if again { State::Merged } else { State::NeedsYou }, "{words}");
    }
}

/// GitHub's words, and `gh`'s own where it looked first, as they came for two
/// tickets that had changed the same lines as one merged seconds before.
const CONFLICT_REFUSALS: [&str; 2] = [
    "GraphQL: Pull Request has merge conflicts (mergePullRequest)",
    "X Pull request acme/widgets#7 is not mergeable: the merge commit cannot be cleanly created.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.\nRun the following to resolve the merge conflicts locally:\n  gh pr checkout 7 && git fetch origin main && git merge origin/main",
];

fn refused_with(words: &str) -> (Run, Pipeline) {
    reviewed_beside(Vec::new(), None, |world| world.merge_answer = Some(PinnedMerge::Refused(words.into())))
}

fn github_says(run: &Run, mergeable: &str, state: &str) {
    let mut world = run.host.world();
    let pr = world.pr.as_mut().unwrap();
    (pr.mergeable, pr.merge_state) = (mergeable.into(), state.into());
}

/// The conflict is resolved, reviewed again and merged, with nobody asked.
fn resolved_and_merged(run: &Run) {
    let p = run.pipeline();
    assert_eq!((p.stage, p.state), (Stage::Resolve, State::Working), "{:?}", p.note);
    github_says(run, "MERGEABLE", "CLEAN");
    run.host.commit(C2);
    turn_completed(&run.host, "resolver", "t1", Some(&done("Merged the base.")));
    let p = run.pipeline();
    assert_eq!((p.stage, p.review_commit.as_deref()), (Stage::Review, Some(C2)), "{:?}", p.note);
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Merged);
}

#[test]
fn a_merge_that_meets_a_conflict_another_one_left_has_it_resolved() {
    for words in CONFLICT_REFUSALS {
        let (run, end) = refused_with(words);
        assert_eq!((end.state, end.reason), (State::Waiting, None), "nobody is called for it: {words}");
        // GitHub still works it out, and then says so.
        github_says(&run, "UNKNOWN", "UNKNOWN");
        assert_eq!((run.look_after(1).state, run.merges().len()), (State::Waiting, 1));
        conflict(&run);
        run.look_after(1);
        resolved_and_merged(&run);
        assert_eq!(run.merges().len(), 2);
        assert!(!run.kinds().contains(&"needsYou".to_string()), "{:?}", run.kinds());
    }
}

#[test]
fn a_conflict_at_the_merge_is_a_persons_where_none_are_resolved() {
    let (run, _) = refused_with(CONFLICT_REFUSALS[0]);
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    conflict(&run);
    assert_eq!(run.look_after(1).reason, Some(StopReason::Conflicts));
    drop(run);

    // Refused for one all the time, and GitHub never shows it.
    let (run, _) = refused_with(CONFLICT_REFUSALS[1]);
    for _ in 0..10 {
        run.host.world().merge_answer = Some(PinnedMerge::Refused(CONFLICT_REFUSALS[1].into()));
        run.look_after(1);
    }
    assert!(matches!(run.pipeline().reason, Some(StopReason::MergeRefused { .. })));
}

/// Stopped by a build that did not know better, or with other words: what
/// GitHub shows now is what counts.
#[test]
fn a_run_that_stands_at_a_refused_merge_is_taken_up_when_it_was_a_conflict() {
    let (run, end) = refused_with("The merge could not be made.");
    assert!(matches!(end.reason, Some(StopReason::MergeRefused { .. })));
    conflict(&run);
    run.poll();
    resolved_and_merged(&run);
}

#[test]
fn a_refusal_that_is_no_conflict_stays_a_persons_whatever_github_works_out() {
    let (run, _) = refused_with("Merge commits are not allowed on this repository.");
    for (mergeable, state) in [("UNKNOWN", "UNKNOWN"), ("MERGEABLE", "CLEAN"), ("UNKNOWN", "UNKNOWN")] {
        github_says(&run, mergeable, state);
        let p = run.poll();
        assert!(p.stage == Stage::Merge && p.state == State::NeedsYou && matches!(p.reason, Some(StopReason::MergeRefused { .. })), "{state}: {:?}", p.note);
    }
    assert_eq!(run.merges().len(), 1);
}

/// Somebody sits at a computer: what stands at them is not looked at in every pass.
#[test]
fn a_run_at_a_person_on_a_computer_keeps_its_five_minutes() {
    let run = Run::start(&github_issue(), false);
    assert_eq!(run.to_gate().state, State::ReadyToMerge);
    run.look_after(1);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    assert_eq!(run.look_after(4).state, State::ReadyToMerge);
    assert_eq!(run.look_after(1).state, State::Merged);
}

/// `gh` puts a rule's refusal in the same form as a conflict's.
#[test]
fn a_refusal_by_a_rule_calls_a_person_at_once() {
    for words in ["X Pull request acme/widgets#7 is not mergeable: the base branch policy prohibits the merge.\nTo have the pull request merged after all the requirements have been met, add the `--auto` flag.", "GraphQL: Pull Request is not mergeable (mergePullRequest)"] {
        let (run, end) = refused_with(words);
        assert!(end.state == State::NeedsYou && matches!(end.reason, Some(StopReason::MergeRefused { .. })), "{words}");
        assert_eq!(run.merges().len(), 1);
    }
}

/// Checks that ran again since are a new question. Not asked, it would be
/// shown as waiting for ever.
#[test]
fn a_refused_merge_whose_checks_ran_again_is_asked_for_once_more() {
    let (run, _) = refused_with("Merge commits are not allowed on this repository.");
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "in_progress")];
    assert_eq!(run.poll().state, State::Waiting);
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success")];
    run.host.world().merge_answer = Some(PinnedMerge::Refused("Merge commits are not allowed on this repository.".into()));
    assert!(matches!(run.poll().reason, Some(StopReason::MergeRefused { .. })));
    assert_eq!(run.merges().len(), 2);
}

/// "Use local checks instead of optional hosted checks", from what `gh` says
/// to the merge. A hosted check is red all the while.
fn local_checks_merge_past_a_red_check_only_where_nothing_requires_one() {
    let none = "no required checks reported on the 'raccoon/433-open-a-pull-request' branch";
    let build = r#"[{"name":"build"}]"#;
    type Change = fn(&mut PrSnapshot);
    let as_it_is: Change = |_| {};
    let cases: [(&str, &str, Option<bool>, Change, bool); 6] = [
        ("nobody requires it", none, Some(false), as_it_is, true),
        ("it is the required one", build, Some(true), as_it_is, false),
        ("another one is required and has not reported", none, Some(true), as_it_is, false),
        ("GitHub does not say what is required", none, None, as_it_is, false),
        ("GitHub blocks the merge", none, Some(false), |pr| pr.merge_state = "BLOCKED".into(), false),
        ("the checks could not be read", none, Some(false), |pr| pr.checks_unread = true, false),
    ];
    for (case, gh_says, requires, change, merges) in cases {
        let run = Run::start(&github_issue(), true);
        {
            let mut world = run.host.world();
            world.settings.local_check_command = Some("project-check".into());
            world.settings.local_checks_only = true;
            world.base_requires_checks = requires;
            world.checks = vec![check("build", "failure")];
        }
        run.to_review();
        {
            let said = crate::github::GhOutput { success: false, stdout: if gh_says == none { String::new() } else { gh_says.into() }, stderr: if gh_says == none { gh_says.into() } else { String::new() } };
            let mut world = run.host.world();
            let pr = world.pr.as_mut().unwrap();
            pr.required_checks = Some(crate::github::parse_required_checks(&said).unwrap());
            change(pr);
        }
        let end = run.reviewer(&reviewed(C1, "merge", "[]"));
        assert_eq!((end.state == State::Merged, run.merges().len()), (merges, usize::from(merges)), "{case}: {:?}", end.note);
        assert_eq!(run.host.world().local_runs.len(), 1, "{case}: they ran and passed");
    }
}

fn a_successful_check_on_an_old_head_does_not_certify_the_final_head() {
    let run = Run::start(&github_issue(), false);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.host.world().during_local = Some(Box::new(|host| {
        host.commit(C2);
        host.world().pr.as_mut().unwrap().head_sha = C2.into();
        Ok(())
    }));
    let blocked = run.to_gate();
    assert_eq!(blocked.state, State::NeedsYou);
    assert!(blocked.local_check.is_none());
    assert!(run.merges().is_empty());
    assert_eq!(run.poll().stage, Stage::Review);
    let checked = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!(checked.state, State::ReadyToMerge);
    assert_eq!(checked.local_check.unwrap().head, C2);
    assert_eq!(run.host.world().local_runs, [(C1.into(), "project-check".into()), (C2.into(), "project-check".into())]);
}

fn local_checks_wait_for_an_active_author_then_resume_on_the_next_poll() {
    let run = Run::start(&github_issue(), false);
    run.host.world().settings.local_check_command = Some("project-check".into());
    run.to_review();
    run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress;
    let waiting = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((waiting.stage, waiting.state), (Stage::Merge, State::Waiting));
    assert!(run.host.world().local_runs.is_empty());
    run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::Completed;
    assert_eq!(run.poll().state, State::ReadyToMerge);
    assert_eq!(run.host.world().local_runs.len(), 1);
}

fn a_resolver_never_runs_beside_a_reviewer_or_discards_its_security_findings() {
    let run = Run::start(&github_issue(), false);
    run.to_review();
    set_resolve_conflicts(&run.host, &run.id, true).unwrap();
    let reviewer = run.pipeline().reviewer.unwrap();
    {
        let mut world = run.host.world();
        world.conflict = true;
        world.pr.as_mut().unwrap().merge_state = "DIRTY".into();
        world.sessions.get_mut(&reviewer.session_id).unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress;
    }
    assert_eq!(run.poll().stage, Stage::Review);
    assert!(run.host.prompts_to("resolver").is_empty());
    run.host.world().sessions.get_mut(&reviewer.session_id).unwrap().tabs[0].status = crate::store::index::TabStatus::Completed;
    let findings = r#"[{"severity":"high","title":"Authorization bypass","security":true}]"#;
    run.reviewer(&reviewed_with(C1, "changes", findings, "flagged"));
    let verdict = run.pipeline().verdict;
    run.poll();
    assert_eq!(run.pipeline().stage, Stage::Resolve);
    assert_eq!(run.pipeline().verdict, verdict);
    run.host.commit(C2);
    run.host.world().conflict = false;
    run.host.world().pr.as_mut().unwrap().merge_state = "CLEAN".into();
    turn_completed(&run.host, "resolver", "t1", Some(&done("Merged the base")));
    assert_eq!(run.pipeline().stage, Stage::Review);
    assert_eq!(run.pipeline().verdict, verdict);
    assert!(run.merges().is_empty());
}

fn an_author_handoff_requires_an_idle_resumed_pipeline_and_preserves_review_evidence() {
    let run = Run::start(&github_issue(), false);
    let reviewed = run.to_gate().verdict;
    {
        let mut world = run.host.world();
        let author = world.sessions.get_mut("author").unwrap();
        let mut tab = author.tabs[0].clone();
        tab.id = "continuation".into();
        author.tabs.push(tab);
        author.tabs[0].status = crate::store::index::TabStatus::InProgress;
    }
    assert!(start(&run.host, "author", "continuation", Some(false), None).is_err());
    assert_eq!(run.pipeline().author.tab_id, "t1");
    run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::Completed;
    act(&run.host, &run.id, Action::Stop).unwrap();
    assert!(start(&run.host, "author", "continuation", Some(false), None).unwrap_err().to_string().contains("Resume"));
    store::set_switches(&run.id, |pipeline| { pipeline.stopped = false; }).unwrap();
    let continued = start(&run.host, "author", "continuation", Some(false), None).unwrap();
    assert_eq!(continued.author.tab_id, "continuation");
    assert_eq!(continued.stage, Stage::Work);
    assert_eq!(continued.verdict, reviewed);
    assert_eq!(run.host.world().sessions.get("author").unwrap().tabs[0].id, "t1");
}

fn a_continuation_persists_its_explicit_merge_choice_without_merging() {
    for (before, choice, cloud, expected) in [(true, false, false, false), (false, true, false, true), (false, true, true, false)] {
        let run = Run::start(&github_issue(), before);
        set_resolve_conflicts(&run.host, &run.id, true).unwrap();
        let mut pipeline = run.pipeline();
        pipeline.cloud = cloud;
        store::commit(&mut pipeline).unwrap();
        {
            let mut world = run.host.world();
            let author = world.sessions.get_mut("author").unwrap();
            let mut tab = author.tabs[0].clone();
            tab.id = "continuation".into();
            author.tabs.push(tab);
        }
        let continued = start(&run.host, "author", "continuation", Some(choice), None).unwrap();
        assert_eq!(continued.auto_merge, expected);
        assert_eq!(run.pipeline().auto_merge, expected);
        assert!(continued.resolve_conflicts);
        assert_eq!(continued.author.tab_id, "continuation");
        assert!(run.merges().is_empty());
    }
}

fn resolver_termination_releases_a_stopped_pipelines_checkout() {
    for interrupted in [true, false] {
        let run = Run::start(&github_issue(), false);
        set_resolve_conflicts(&run.host, &run.id, true).unwrap();
        run.host.world().conflict = true;
        assert_eq!(run.poll().stage, Stage::Resolve);
        act(&run.host, &run.id, Action::Stop).unwrap();
        assert!(run.pipeline().resolution.is_some(), "Stop cannot release a still-running resolver");
        turn_failed(&run.host, "resolver", "t1", engine::turn_failure(interrupted));
        let stopped = run.pipeline();
        assert!(stopped.stopped);
        assert_eq!(stopped.state, State::Stopped);
        assert!(stopped.resolution.is_none());
        assert!(stopped.events.iter().any(|event| event.kind == "resolutionStopped"));
        assert!(super::admission::check("author", "t1").is_ok());
        assert!(run.merges().is_empty());
        assert!(run.host.world().pushes.is_empty());
    }
}

fn all_off_continuation_revokes_both_permissions_and_hands_over_the_existing_pipeline() {
    let run = Run::start(&github_issue(), true);
    set_resolve_conflicts(&run.host, &run.id, true).unwrap();
    {
        let mut world = run.host.world();
        let author = world.sessions.get_mut("author").unwrap();
        let mut tab = author.tabs[0].clone();
        tab.id = "continuation".into();
        author.tabs.push(tab);
    }
    let continued = engine::continue_launch(&run.host, "author", "continuation", &super::LaunchOptions::default()).unwrap().unwrap();
    assert_eq!(continued.id, run.id);
    assert_eq!(continued.author.tab_id, "continuation");
    assert!(!continued.auto_merge && !continued.resolve_conflicts);
    assert!(!run.pipeline().auto_merge && !run.pipeline().resolve_conflicts);
    assert_eq!(store::list().unwrap().len(), 1);
    assert!(run.merges().is_empty());
    // Retry on the already-created destination must apply revocations too.
    store::set_switches(&run.id, |pipeline| { pipeline.auto_merge = true; pipeline.resolve_conflicts = true; }).unwrap();
    engine::continue_launch(&run.host, "author", "continuation", &super::LaunchOptions::default()).unwrap();
    assert!(!run.pipeline().auto_merge && !run.pipeline().resolve_conflicts);
}

fn all_off_continuation_does_not_create_a_pipeline_and_read_errors_are_not_absence() {
    let _home = crate::store::temp_home();
    let host = FakeHost::new(&github_issue());
    assert!(engine::continue_launch(&host, "author", "t1", &super::LaunchOptions::default()).unwrap().is_none());
    assert!(store::list().unwrap().is_empty());
    std::fs::write(crate::store::root().unwrap().join("issue-pipelines.json"), "not valid JSON").unwrap();
    assert!(engine::continue_launch(&host, "author", "t1", &super::LaunchOptions::default()).is_err());
}

fn all_off_continuation_preserves_a_merged_pipeline_even_after_workspace_cleanup() {
    for cleaned in [false, true] {
        let run = Run::start(&github_issue(), true);
        set_resolve_conflicts(&run.host, &run.id, true).unwrap();
        let completed = run.to_gate();
        assert_eq!(completed.state, State::Merged);
        assert!(completed.auto_merge && completed.resolve_conflicts);
        let (announced, sent, pushes, merges) = {
            let mut world = run.host.world();
            let author = world.sessions.get_mut("author").unwrap();
            if cleaned {
                crate::store::index::mark_workspace_removed(author, Some("main".into()));
                assert_eq!(author.cwd, author.project_path);
                assert!(author.worktree_removed);
            }
            let mut tab = author.tabs[0].clone();
            tab.id = "continuation".into();
            author.tabs.push(tab);
            (world.announced, world.sent.clone(), world.pushes.clone(), world.merges.clone())
        };
        assert!(engine::continue_launch(&run.host, "author", "continuation", &super::LaunchOptions::default()).unwrap().is_none());
        let now = run.pipeline();
        assert!(!now.auto_merge && !now.resolve_conflicts && now.rests, "a next pull request of the branch must not have what was switched off");
        assert_eq!(Pipeline { auto_merge: true, resolve_conflicts: true, rests: false, modified: completed.modified.clone(), ..now }, completed, "Completed author, review and history must stay unchanged");
        assert_eq!(store::list().unwrap().len(), 1);
        let world = run.host.world();
        assert_eq!(world.announced, announced + 1);
        assert_eq!(world.sent, sent);
        assert_eq!(world.pushes, pushes);
        assert_eq!(world.merges, merges);
    }
}

fn refused_continuation_still_revokes_explicit_off_permissions() {
    for stopped in [false, true] {
        let run = Run::start(&github_issue(), true);
        set_resolve_conflicts(&run.host, &run.id, true).unwrap();
        {
            let mut world = run.host.world();
            let author = world.sessions.get_mut("author").unwrap();
            let mut tab = author.tabs[0].clone();
            tab.id = "continuation".into();
            author.tabs.push(tab);
            author.tabs[0].status = crate::store::index::TabStatus::InProgress;
        }
        if stopped { act(&run.host, &run.id, Action::Stop).unwrap(); }
        assert!(engine::continue_launch(&run.host, "author", "continuation", &super::LaunchOptions::default()).is_err());
        assert_eq!(run.pipeline().author.tab_id, "t1");
        assert!(!run.pipeline().auto_merge && !run.pipeline().resolve_conflicts);
        assert!(run.merges().is_empty());
    }
}

// ---- the end of a pipeline, for the conversations in it (#689) ----------------------

fn a_merge_made_elsewhere_stops_the_idle_reviewer_and_author_and_a_later_reply_changes_nothing() {
    // The reviewer gave its verdict with its tests still running in the background, and went on waking up after the merge.
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("desktop-platforms (ubuntu-latest)", "failure")];
    let run = Run::start_in(host, true);
    let reviewer = run.to_review().reviewer.unwrap();
    let stopped = run.reviewer(&reviewed_checks(C1, "merge", "not_run", "the tests are still compiling"));
    assert_eq!(stopped.reason, Some(StopReason::ChecksFailed { names: vec!["desktop-platforms (ubuntu-latest)".into()] }));
    // Both agents sit idle between turns, the reviewer with a watch that will wake it.
    run.host.agent(&reviewer, false);
    run.host.agent(&author_tab(), false);

    // A person merges the pull request on GitHub.
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!(merged.state, State::Merged);
    assert_eq!(run.host.stopped_agents(), [key(&author_tab()), key(&reviewer)]);
    assert!(run.host.world().stopped_agents[1].1.starts_with("Pull request #7 was merged at 1111111111, so this pipeline is finished. TerminalX stopped this tab's agent"));
    let released = merged.events.last().unwrap();
    assert_eq!(released.kind, "participantsReleased");
    assert_eq!(released.message, "Pull request #7 was merged at 1111111111, so this pipeline is finished. Stopped the agents of the author and the reviewer, which sat idle; their conversations can be resumed.");
    // Nothing was typed into them: an idle agent would only read it when it woke.
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1);
    assert!(run.host.prompts_to("author").is_empty());
    assert!(merged.releasing.is_empty());
    // Looked at again, nothing is released twice.
    assert_eq!(run.poll().events.len(), merged.events.len());

    // Woken anyway, by a person typing into it, the reviewer revises its verdict: noted once, and nothing moves.
    let late = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!(late.state, State::Merged);
    assert_eq!(late.events.last().unwrap().message, "The reviewer replied after the merge; its reply was ignored.");
    assert_eq!(late.events.last().unwrap().session_id.as_deref(), Some(reviewer.session_id.as_str()));
    assert_eq!(run.reviewer("Still waiting on the tests.").events.len(), late.events.len());
    assert_eq!(run.host.world().comments.len(), 1);
    // The author's conversation is a person's own again: its turns are not the pipeline's to note.
    assert_eq!(run.author("Thanks, all done.").events.len(), late.events.len());
    assert!(run.host.prompts_to("author").is_empty());
}

fn a_conversation_still_in_a_turn_when_the_pipeline_ends_is_told_and_stopped_once_the_turn_ends() {
    let run = Run::start(&github_issue(), false);
    let reviewer = run.to_review().reviewer.unwrap();
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::ReadyToMerge);
    // The reviewer is in a turn when the merge lands.
    run.host.agent(&reviewer, true);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!(merged.releasing, std::slice::from_ref(&reviewer));
    assert!(run.host.stopped_agents().is_empty(), "a turn is never cut off");
    let told = run.host.prompts_to(&reviewer.session_id);
    assert_eq!(told.len(), 2);
    assert!(told[1].starts_with("Pull request #7 was merged at 1111111111, so this pipeline is finished. TerminalX will not use another report or verdict"), "{}", told[1]);
    assert!(told[1].contains("Stop any background commands and watches you started for this pipeline"));
    assert!(merged.events.last().unwrap().message.ends_with("Told the reviewer, still in a turn, to stop what it started for the pipeline; its agent is stopped when that turn ends."));

    // That turn ends with the notice still waiting for it: left for the turn that reads it.
    let waiting = run.reviewer("Checking the tests once more.");
    assert_eq!(waiting.releasing, std::slice::from_ref(&reviewer));
    assert!(run.host.stopped_agents().is_empty());
    // The next ends idle: its agent is stopped, and the reply noted.
    run.host.agent(&reviewer, false);
    let done = run.reviewer("Understood. Stopped the watch.");
    assert!(done.releasing.is_empty());
    assert_eq!(run.host.stopped_agents(), [key(&reviewer)]);
    assert_eq!(done.events.last().unwrap().message, "The reviewer replied after the merge; its reply was ignored. TerminalX stopped its agent.");
    assert_eq!(done.state, State::Merged);
}

fn stopping_a_pipeline_releases_its_reviewer_and_leaves_the_authors_work_alone() {
    let run = Run::start(&github_issue(), true);
    let reviewer = run.to_review().reviewer.unwrap();
    run.host.agent(&author_tab(), true);
    run.host.agent(&reviewer, true);
    let stopped = act(&run.host, &run.id, Action::Stop).unwrap();
    // The author's work goes on, only without the pipeline; the reviewer is told its review is off.
    assert!(run.host.prompts_to("author").is_empty());
    assert_eq!(stopped.releasing, std::slice::from_ref(&reviewer));
    assert!(run.host.prompts_to(&reviewer.session_id)[1].starts_with("This pipeline was stopped. TerminalX will not use another report or verdict"));
    run.host.agent(&reviewer, false);
    let ignored = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(ignored.verdict.is_none() && run.merges().is_empty() && run.host.world().comments.is_empty());
    assert_eq!(run.host.stopped_agents(), [key(&reviewer)]);
    assert_eq!(ignored.events.last().unwrap().message, "The reviewer replied after the pipeline was stopped; its reply was ignored. TerminalX stopped its agent.");
    // A turn of the author's while it is stopped is still nobody's business.
    assert_eq!(run.author(&done("Done.")).events.len(), ignored.events.len());

    // Resumed, the same reviewer is asked again: the prompt resumes its conversation.
    let resumed = act(&run.host, &run.id, Action::Resume).unwrap();
    assert_eq!((resumed.stage, resumed.state, resumed.round), (Stage::Review, State::Working, 2));
    assert!(resumed.releasing.is_empty());
    assert_eq!(run.host.world().reviewers, 1);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Merged);
}

fn a_pull_request_closed_without_merging_releases_its_conversations_once() {
    let run = Run::start(&github_issue(), false);
    let reviewer = run.to_review().reviewer.unwrap();
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::ReadyToMerge);
    run.host.agent(&author_tab(), false);
    run.host.agent(&reviewer, false);
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    let closed = run.poll();
    assert_eq!(closed.reason, Some(StopReason::PullRequestClosed));
    assert_eq!(run.host.stopped_agents(), [key(&author_tab()), key(&reviewer)]);
    assert_eq!(closed.events.last().unwrap().message, "Pull request #7 was closed without merging, so this pipeline is finished. Stopped the agents of the author and the reviewer, which sat idle; their conversations can be resumed.");
    assert_eq!(run.poll().events.len(), closed.events.len());
    // Its turns after that are noted, not acted on.
    assert_eq!(run.reviewer("One more thought.").events.last().unwrap().message, "The reviewer replied after the pull request was closed; its reply was ignored.");
}

// ---- a reviewer whose own checks are still running (#689) ---------------------------

fn a_reviewer_still_running_its_checks_is_waited_for_and_then_asked_once_for_its_verdict() {
    let run = Run::start(&github_issue(), true);
    let reviewer = run.to_review().reviewer.unwrap();
    // It ends its turn to wait for the tests it started.
    let pending = run.reviewer(&pending_review(C1, "cargo test is still compiling"));
    assert_eq!((pending.stage, pending.state, pending.reminded), (Stage::Review, State::Working, false));
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1, "not reminded of a verdict it is working towards");
    assert!(pending.verdict.is_none() && run.host.world().comments.is_empty());
    assert_eq!(pending.note.as_deref(), Some("The reviewer is running its checks on 1111111111; its verdict is due within 20 minutes."));
    let said = pending.events.last().unwrap();
    assert_eq!((said.kind.as_str(), said.message.as_str()), ("reviewPending", "The reviewer is still running its checks on 1111111111: cargo test is still compiling. Its verdict is waited for up to 20 minutes."));
    // A watch wakes it with the tests still running: the same wait, not a new one.
    let still = run.reviewer(&pending_review(C1, "still compiling"));
    assert_eq!((still.events.len(), still.review_pending_since.clone()), (pending.events.len(), pending.review_pending_since.clone()));
    // Looked at within its time, nothing is sent.
    run.poll();
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1);

    // Past it, the idle reviewer is asked once for its verdict on what it has.
    run.host.world().now += TimeDelta::minutes(5);
    let asked = run.poll();
    assert!(asked.reminded);
    let prompts = run.host.prompts_to(&reviewer.session_id);
    assert_eq!(prompts.len(), 2);
    assert!(prompts[1].contains("have been running for 20 minutes") && prompts[1].contains("do not reply pending again"), "{}", prompts[1]);
    assert_eq!(asked.events.last().unwrap().kind, "reminder");
    run.poll();
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 2, "asked once");

    // It says its checks never finished: taken, and shown as a review by reading.
    let merged = run.reviewer(&reviewed_checks(C1, "merge", "not_run", "the build waits on a file lock"));
    assert_eq!(merged.state, State::Merged, "CI ran the tests: {:?}", merged.note);
    assert!(merged.review_pending_since.is_none());
    let verdict = merged.events.iter().find(|event| event.kind == "verdict").unwrap();
    assert!(verdict.message.ends_with("Reviewed by reading only, tests not run: the build waits on a file lock."), "{}", verdict.message);
    assert!(run.host.world().comments[0].contains("Reviewed by reading only, tests not run: the build waits on a file lock."));
}

fn a_reviewer_that_still_gives_no_verdict_once_its_time_ran_out_is_left_to_a_person() {
    let run = Run::start(&github_issue(), true);
    let reviewer = run.to_review().reviewer.unwrap();
    run.reviewer(&pending_review(C1, "tests running"));
    // Back at work when its time runs out: not interrupted.
    run.host.agent(&reviewer, true);
    run.host.world().now += TimeDelta::minutes(30);
    run.poll();
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1);
    // That turn ends saying pending again: asked for its verdict now, once.
    run.host.agent(&reviewer, false);
    let asked = run.reviewer(&pending_review(C1, "tests running"));
    assert!(asked.reminded);
    assert!(run.host.prompts_to(&reviewer.session_id)[1].contains("do not reply pending again"));
    // Pending once more is a person's.
    let stopped = run.reviewer(&pending_review(C1, "tests running"));
    assert_eq!(stopped.state, State::NeedsYou);
    assert_eq!(stopped.reason, Some(StopReason::NoVerdict { detail: "Its checks were still running after 20 minutes, and it gave no verdict.".into() }));
    assert!(run.merges().is_empty());
}

fn a_reviewer_reminded_of_its_verdict_may_answer_that_its_checks_are_still_running() {
    let run = Run::start(&github_issue(), true);
    let reviewer = run.to_review().reviewer.unwrap();
    let asked = run.reviewer("The tests are still compiling. I'll give the verdict when the run reports back.");
    assert!(asked.reminded);
    assert!(run.host.prompts_to(&reviewer.session_id)[1].contains("If checks you started are still running, say so with a pending block"));
    let pending = run.reviewer(&pending_review(C1, "cargo test"));
    assert_eq!((pending.state, pending.reminded), (State::Working, false));
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::Merged);
}

fn a_reviewer_waiting_on_its_own_checks_holds_a_cloud_workspace_awake() {
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_review();
    assert_eq!(engine::holding_at(run.host.now()), 0);
    run.reviewer(&pending_review(C1, "tests"));
    assert_eq!(engine::holding_at(run.host.now()), 1);
    run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(engine::holding_at(run.host.now()), 0);
}

// ---- what the reviewer's checks came to (#689) ---------------------------------------

fn a_review_by_reading_alone_does_not_merge_a_project_without_ci_by_itself() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = Vec::new();
    host.world().settings.allow_no_ci = true;
    let run = Run::start_in(host, true);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().validation = Some(Vec::new());
    let ready = run.reviewer(&reviewed_checks(C1, "merge", "not_run", "no time to build"));
    assert_eq!((ready.state, ready.reason.clone()), (State::ReadyToMerge, Some(StopReason::ReviewChecksNotRun)));
    assert!(run.merges().is_empty());
    // The person it waits for presses Merge.
    assert_eq!(act(&run.host, &run.id, Action::Merge).unwrap().state, State::Merged);
    assert_eq!(run.merges(), [("merge".to_string(), C1.to_string())]);
    // Reviewed with its checks run, the same project merges by itself.
    drop(run);
    let host = FakeHost::new(&github_issue());
    host.world().checks = Vec::new();
    host.world().settings.allow_no_ci = true;
    let run = Run::start_in(host, true);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().validation = Some(Vec::new());
    assert_eq!(run.reviewer(&reviewed_checks(C1, "merge", "passed", "cargo test")).state, State::Merged);
}

fn checks_that_failed_for_the_reviewer_are_a_persons_to_judge_whatever_its_verdict() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let stopped = run.reviewer(&reviewed_checks(C1, "merge", "failed", "status::usage tests fail"));
    assert_eq!((stopped.stage, stopped.state), (Stage::Merge, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::ReviewChecksFailed { note: Some("status::usage tests fail".into()) }));
    assert!(run.merges().is_empty());
    assert!(run.host.world().comments[0].contains("The reviewer's checks failed: status::usage tests fail."));
}

fn an_author_in_a_turn_when_its_pull_request_merges_is_left_to_finish_and_never_told_to_stop() {
    let run = Run::start(&github_issue(), false);
    let reviewer = run.to_review().reviewer.unwrap();
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).state, State::ReadyToMerge);
    // A person is using the author's tab for a follow-up of their own when the merge lands.
    run.host.agent(&author_tab(), true);
    run.host.agent(&reviewer, false);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert!(run.host.prompts_to("author").is_empty(), "nothing is typed into a person's turn");
    assert!(merged.releasing.is_empty());
    assert_eq!(run.host.stopped_agents(), [key(&reviewer)]);
    assert_eq!(merged.events.last().unwrap().message, "Pull request #7 was merged at 1111111111, so this pipeline is finished. Stopped the reviewer's agent, which sat idle; its conversation can be resumed. Left the author's agent running: it is in a turn.");
    // That turn ends: the conversation is the person's, and its agent is not stopped for it.
    run.host.agent(&author_tab(), false);
    let after = run.author("Changelog updated.");
    assert_eq!(after.events.len(), merged.events.len());
    assert_eq!(run.host.stopped_agents(), [key(&reviewer)]);
}

fn an_overdue_verdict_that_cannot_be_asked_for_is_left_to_a_person() {
    let run = Run::start(&github_issue(), true);
    let reviewer = run.to_review().reviewer.unwrap();
    run.reviewer(&pending_review(C1, "tests running"));
    // Its tab cannot take the request when the poller asks.
    run.host.world().send_error = Some("the agent could not be started".into());
    run.host.world().now += TimeDelta::minutes(30);
    let stopped = run.poll();
    assert_eq!((stopped.stage, stopped.state), (Stage::Review, State::NeedsYou));
    assert_eq!(stopped.reason, Some(StopReason::Failed { step: "Asking the session again".into(), message: "the agent could not be started".into() }));
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1);
    // From there a person asks for the review again.
    assert_eq!(act(&run.host, &run.id, Action::Advance).unwrap().stage, Stage::Review);
}

// ---- a person answering the author (#725) -------------------------------------------

/// The author's last message of a turn in which it is not done.
fn not_done(reason: &str) -> String {
    format!("Stuck.\n\n```terminalx-status\n{{\"status\": \"blocked\", \"checks\": \"none\", \"reason\": \"{reason}\"}}\n```")
}

const ANSWERED: &str = "Answered; waiting for the author session to report.";

/// GitHub finds the pull request in conflict with its base.
fn conflict(run: &Run) {
    let mut world = run.host.world();
    let pr = world.pr.as_mut().unwrap();
    pr.mergeable = "CONFLICTING".into();
    pr.merge_state = "DIRTY".into();
}

impl Run {
    /// A person sends the author a message, and its agent takes it: what
    /// the session manager tells the pipeline once the tab has it.
    fn answer(&self) -> Pipeline {
        self.host.agent(&author_tab(), true);
        answered(&self.host, "author", "t1");
        self.pipeline()
    }

    /// The turn the answer started ends with `message`.
    fn answered_turn(&self, message: &str) -> Pipeline {
        self.host.agent(&author_tab(), false);
        self.author(message)
    }
}

/// Stopped because the author is not done, then answered: working again at
/// once, announced, and carried on from there when that turn ends done.
fn an_answer_to_an_author_that_is_not_done_is_working_before_its_turn_ends(issue: &IssueRef) {
    let run = Run::start(issue, false);
    let blocked = run.author(&not_done("Which table holds the plans?"));
    assert_eq!((blocked.stage, blocked.state), (Stage::Work, State::NeedsYou));
    let announced = run.host.world().announced;

    let working = run.answer();
    assert_eq!((working.stage, working.state, working.reason.clone()), (Stage::Work, State::Working, None), "{}", issue.identifier);
    assert_eq!(working.note.as_deref(), Some(ANSWERED));
    assert_eq!(working.answered, Some(StopReason::AuthorNotDone { detail: "Which table holds the plans?".into() }));
    // Announced as it happens: the Issues list hears it when the session's sidebar does, not when the turn ends.
    assert_eq!(run.host.world().announced, announced + 1);
    let line = working.events.last().unwrap();
    assert_eq!((line.kind.as_str(), line.session_id.as_deref()), ("answered", Some("author")));
    // Nothing is pushed or opened on an answer: only the turn's end decides that.
    assert!(run.host.world().pushes.is_empty() && run.host.world().pr.is_none());

    let reviewing = run.answered_turn(&done("The plans are in billing_plans."));
    assert_eq!((reviewing.stage, reviewing.state, reviewing.answered), (Stage::Review, State::Working, None));
}

fn a_message_to_an_author_that_is_not_done_puts_a_github_issues_pipeline_to_work_at_once() {
    an_answer_to_an_author_that_is_not_done_is_working_before_its_turn_ends(&github_issue());
}

fn a_message_to_an_author_that_is_not_done_puts_a_linear_issues_pipeline_to_work_at_once() {
    an_answer_to_an_author_that_is_not_done_is_working_before_its_turn_ends(&linear_issue());
}

fn an_answered_turn_that_ends_not_done_stops_for_a_person_again() {
    let run = Run::start(&github_issue(), false);
    run.author(&not_done("Which table holds the plans?"));
    assert_eq!(run.answer().state, State::Working);
    let again = run.answered_turn(&not_done("The plans table has no owner column."));
    assert_eq!((again.stage, again.state, again.answered.clone()), (Stage::Work, State::NeedsYou, None));
    assert_eq!(again.reason, Some(StopReason::AuthorNotDone { detail: "The plans table has no owner column.".into() }));
    assert!(run.host.world().pushes.is_empty());
    // And it can be answered again, as many times as it takes.
    assert_eq!(run.answer().state, State::Working);
    assert_eq!(run.answered_turn(&done("Added the column.")).stage, Stage::Review);
}

fn a_message_to_the_author_does_not_clear_a_required_review() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.merge_state = "BLOCKED".into();
        pr.review_decision = Some("REVIEW_REQUIRED".into());
    }
    let required = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((required.state, required.reason.clone()), (State::NeedsYou, Some(StopReason::ReviewRequired)));
    let announced = run.host.world().announced;
    // GitHub wants an approval, which nothing the author does gives.
    assert_eq!(run.answer(), required);
    assert_eq!(run.host.world().announced, announced, "nothing changed, so nothing is announced");
    // Its turn ends: the gate is asked again, and says the same.
    assert_eq!(run.answered_turn(&done("Nothing to change.")).reason, Some(StopReason::ReviewRequired));
    // Once approved, a look at it again carries it on.
    run.host.world().pr.as_mut().unwrap().review_decision = Some("APPROVED".into());
    run.host.world().pr.as_mut().unwrap().merge_state = "CLEAN".into();
    assert_eq!(run.poll().state, State::Merged);
}

fn only_the_authors_answer_to_a_stop_of_its_own_puts_the_pipeline_back_to_work() {
    let run = Run::start(&github_issue(), false);
    let blocked = run.author(&not_done("Which table holds the plans?"));
    // A message that never reached a running agent (the tab refused it, the agent is gone) is no answer.
    answered(&run.host, "author", "t1");
    assert_eq!(run.pipeline(), blocked);
    // Nor is one stopped by a person: nothing happens until it is resumed.
    act(&run.host, &run.id, Action::Stop).unwrap();
    let stopped = run.answer();
    assert_eq!(stopped.state, State::Stopped);
    // Resumed, it waits for the author's report as before; answering a working pipeline changes nothing.
    run.host.agent(&author_tab(), false);
    let resumed = act(&run.host, &run.id, Action::Resume).unwrap();
    assert_eq!(run.answer(), resumed);
    drop(run);

    // The reviewer, answered while the pipeline is stopped on it, is not the author.
    let run = Run::start(&github_issue(), true);
    let reviewer = run.to_review().reviewer.unwrap();
    let no_verdict = run.reviewer("Looks fine to me.");
    assert!(no_verdict.reminded);
    let stopped = run.reviewer("Still fine.");
    assert!(matches!(stopped.reason, Some(StopReason::NoVerdict { .. })), "{:?}", stopped.reason);
    run.host.agent(&reviewer, true);
    answered(&run.host, &reviewer.session_id, &reviewer.tab_id);
    assert_eq!(run.pipeline(), stopped);
    // And the author's answer does not clear a stop on the reviewer's verdict either.
    assert_eq!(run.answer(), stopped);
    drop(run);

    // A pull request closed without merging ended the pipeline.
    let run = Run::start(&github_issue(), false);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    let closed = run.poll();
    assert_eq!(closed.reason, Some(StopReason::PullRequestClosed));
    assert_eq!(run.answer(), closed);
}

fn a_pull_request_that_could_not_be_opened_is_working_once_its_author_is_answered() {
    let run = Run::start(&github_issue(), true);
    run.host.world().workspace.dirty = vec!["notes.txt".into()];
    let dirty = run.author(&done("Done."));
    assert_eq!((dirty.stage, dirty.state), (Stage::PullRequest, State::NeedsYou));
    let working = run.answer();
    assert_eq!((working.stage, working.state, working.note.as_deref()), (Stage::PullRequest, State::Working, Some(ANSWERED)));
    // The author asks which file: the turn settles nothing, and the stop is back as it was.
    let again = run.answered_turn("Which file do you mean?");
    assert_eq!((again.stage, again.state), (Stage::PullRequest, State::NeedsYou));
    assert_eq!(again.reason, Some(StopReason::UncommittedChanges { files: vec!["notes.txt".into()] }));
    assert!(run.host.prompts_to("author").is_empty(), "it is not nagged for the block");
    // Answered again, it commits the file and reports done: the pull request opens.
    run.answer();
    run.host.world().workspace.dirty.clear();
    assert_eq!(run.answered_turn(&done("Committed the notes too.")).stage, Stage::Review);
    assert_eq!(run.host.world().created.len(), 1);
    drop(run);

    // A refused push, likewise.
    let run = Run::start(&github_issue(), true);
    run.host.world().push_error = Some("remote: Permission to acme/widgets denied".into());
    assert!(matches!(run.author(&done("Done.")).reason, Some(StopReason::Failed { .. })));
    assert_eq!(run.answer().state, State::Working);
    assert_eq!(run.answered_turn(&done("The remote is fixed.")).stage, Stage::Review);
}

fn conflicts_answered_by_a_person_are_left_to_the_authors_turn_not_put_back_by_the_poller() {
    let run = Run::start(&github_issue(), false);
    run.to_review();
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    let conflicting = |conflict: bool| {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.mergeable = if conflict { "CONFLICTING" } else { "MERGEABLE" }.into();
        pr.merge_state = if conflict { "DIRTY" } else { "CLEAN" }.into();
    };
    conflicting(true);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).reason, Some(StopReason::Conflicts));
    let working = run.answer();
    assert_eq!((working.stage, working.state, working.answered.clone()), (Stage::Merge, State::Working, Some(StopReason::Conflicts)));
    // GitHub still shows the conflict while the author works on it: the poller leaves it to the turn.
    let polled = run.poll();
    assert_eq!((polled.state, polled.note.as_deref()), (State::Working, Some(ANSWERED)));
    // The turn ends with the conflict still there: stopped for it again.
    assert_eq!(run.answered_turn(&done("Merged main.")).reason, Some(StopReason::Conflicts));
    // Answered again; by the end of this turn GitHub has it resolved.
    run.answer();
    conflicting(false);
    let ready = run.answered_turn(&done("Merged main again."));
    assert_eq!((ready.state, ready.answered), (State::ReadyToMerge, None));
    drop(run);

    // A merge made elsewhere while the author works on an answer is still noticed.
    let run = Run::start_in(no_ci_fixing(), false);
    run.to_review();
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "failure")];
    let failed = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert!(matches!(failed.reason, Some(StopReason::ChecksFailed { .. })), "{:?}", failed.reason);
    assert_eq!(run.answer().state, State::Working);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    assert_eq!(run.poll().state, State::Merged);
}

fn a_message_sent_while_the_author_works_answers_the_stop_its_turn_ends_on() {
    let run = Run::start(&github_issue(), false);
    // A person sends a message while the author works; it waits for the turn's end.
    run.host.agent(&author_tab(), true);
    answered(&run.host, "author", "t1");
    assert_eq!((run.pipeline().state, run.pipeline().answered), (State::Working, None));
    // The turn ends not done, and the next one starts on that message at once.
    let working = run.author(&not_done("Which table holds the plans?"));
    assert_eq!((working.state, working.note.as_deref()), (State::Working, Some(ANSWERED)));
    assert_eq!(working.answered, Some(StopReason::AuthorNotDone { detail: "Which table holds the plans?".into() }));
    assert!(run.kinds().ends_with(&["needsYou".to_string(), "answered".to_string()]), "{:?}", run.kinds());
    assert_eq!(run.answered_turn(&done("Found it.")).stage, Stage::Review);
}

fn an_answered_turn_cut_short_or_lost_to_a_restart_is_a_persons_again() {
    let interrupted = StopReason::SessionStopped { role: "author".into(), detail: "Its turn was interrupted.".into() };
    let closed = StopReason::SessionStopped { role: "author".into(), detail: "TerminalX was closed before it finished.".into() };
    // Answered at a stage that does not wait on the author, its turn is interrupted.
    let run = Run::start(&github_issue(), true);
    run.host.world().workspace.dirty = vec!["notes.txt".into()];
    run.author(&done("Done."));
    run.answer();
    turn_failed(&run.host, "author", "t1", "Its turn was interrupted.");
    let stopped = run.pipeline();
    assert_eq!((stopped.stage, stopped.state, stopped.reason.clone(), stopped.answered), (Stage::PullRequest, State::NeedsYou, Some(interrupted), None));
    // Answered again, and TerminalX closes during that turn.
    assert_eq!(run.answer().state, State::Working);
    recover(&run.host);
    assert_eq!((run.pipeline().state, run.pipeline().reason), (State::NeedsYou, Some(closed.clone())));
    drop(run);

    // At the merge stage too, where a working pipeline is otherwise the poller's.
    let run = Run::start(&github_issue(), false);
    run.to_review();
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    conflict(&run);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).reason, Some(StopReason::Conflicts));
    run.answer();
    recover(&run.host);
    let recovered = run.pipeline();
    assert_eq!((recovered.stage, recovered.state, recovered.reason), (Stage::Merge, State::NeedsYou, Some(closed)));
    drop(run);

    // A cloud workspace's runtime that restarts during the answered turn says so when it wakes.
    let run = Run::start_in(cloud_host(&github_issue()), false);
    run.to_review();
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    conflict(&run);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).reason, Some(StopReason::Conflicts));
    run.answer();
    // Another tab's turn ended with it: the author is still at work on the answer.
    resume(&run.host, &[("someone".into(), "else".into())]);
    assert_eq!(run.pipeline().state, State::Working);
    resume(&run.host, &[("author".into(), "t1".into())]);
    let woke = run.pipeline();
    assert_eq!(woke.state, State::NeedsYou);
    assert!(matches!(&woke.reason, Some(StopReason::SessionStopped { role, detail }) if role == "author" && detail.contains("restarted")), "{:?}", woke.reason);
}

// ---- the author's fix for a failed check, asked for by a person ----------------

/// Reviewed clean at C1, stopped on its failed `test` check, and a person has
/// just sent the author the failure. What is pushed next passes its checks.
/// The project fixes no failed checks by itself: the fix is the person's.
fn fixing_ci(host: FakeHost) -> Run {
    {
        let mut world = host.world();
        world.settings.fix_checks = Some(crate::store::projects::FixChecks { enabled: false, ..Default::default() });
        world.checks = vec![check("build", "success"), check("test", "failure")];
    }
    let run = Run::start_in(host, false);
    let stopped = run.to_gate();
    assert_eq!((stopped.stage, stopped.state, stopped.reason.clone()), (Stage::Merge, State::NeedsYou, Some(test_failed())));
    run.host.world().checks = vec![check("build", "success"), check("test", "success")];
    let working = run.answer();
    assert_eq!((working.state, working.answered), (State::Working, Some(test_failed())));
    run
}

fn test_failed() -> StopReason {
    StopReason::ChecksFailed { names: vec!["test".into()] }
}

/// What the author's fix changed since the commit whose check failed.
fn fix_changes(run: &Run, paths: &[&str]) {
    run.host.world().diff_against.insert(C1.into(), Diff { paths: paths.iter().map(|path| path.to_string()).collect(), patch: String::new() });
}

fn ci_fix_refused(message: &str) -> StopReason {
    StopReason::Failed { step: "Pushing the CI fix".into(), message: message.into() }
}

/// Only the first push, the one that opened the pull request, was made, and
/// the pipeline is parked where an author's later "done" pushes nothing.
fn nothing_pushed(run: &Run) {
    assert_eq!(run.host.world().pushes, [C1]);
    assert_eq!(run.pipeline().stage, Stage::Merge);
    assert!(!run.kinds().contains(&"pushed".to_string()), "{:?}", run.kinds());
}

fn a_ci_fix_a_person_asked_for_is_pushed_once_and_its_head_reviewed() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    let reviewing = run.answered_turn(&done("Fixed the test."));
    assert_eq!(run.host.world().pushes, [C1, C2]);
    assert_eq!((reviewing.stage, reviewing.state, reviewing.round, reviewing.review_commit.as_deref()), (Stage::Review, State::Working, 2, Some(C2)));
    assert_eq!(reviewing.answered, None);
    assert_eq!(run.kinds().iter().filter(|kind| *kind == "pushed").count(), 1);
    let asked = run.host.prompts_to(&reviewing.reviewer.unwrap().session_id);
    assert_eq!(asked.len(), 2);
    assert!(asked[1].contains(&format!("Commit to review: {C2}")));
    // Reviewed and green, it is a person's to merge, with nothing pushed again.
    let ready = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!((ready.stage, ready.state), (Stage::Merge, State::ReadyToMerge));
    run.poll();
    assert_eq!(run.host.world().pushes, [C1, C2]);
}

/// The end of a turn is told on a thread of its own. A look at GitHub that
/// comes first finds the author idle and nothing reported yet.
#[test]
fn a_fix_a_person_asked_for_is_pushed_though_a_look_came_before_its_report() {
    for look in ["the poller's", "the issue page's"] {
        let run = fixing_ci(FakeHost::new(&github_issue()));
        run.host.commit(C2);
        run.host.agent(&author_tab(), false);
        // The check that failed still shows so on the head it failed on.
        run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success"), check("test", "failure")];
        if look == "the poller's" { run.poll(); } else { act(&run.host, &run.id, Action::Refresh).unwrap(); }
        assert_eq!((run.pipeline().state, run.pipeline().answered), (State::Working, Some(test_failed())), "{look}");
        assert_eq!(run.author(&done("Fixed the test.")).stage, Stage::Review, "{look}");
        assert_eq!(run.host.world().pushes, [C1, C2], "{look}");
    }
    // A report that never comes: the stop is back at the look after that.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.agent(&author_tab(), false);
    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success"), check("test", "failure")];
    run.poll();
    let back = run.poll();
    assert_eq!((back.state, back.reason), (State::NeedsYou, Some(test_failed())));
}

fn a_ci_fix_that_is_not_reported_done_or_changes_nothing_is_not_pushed() {
    // Blocked, no status block, and local checks that failed: each with a commit made.
    let failing = done("Fixed.").replace("\"checks\": \"passed\"", "\"checks\": \"failed\"");
    for report in [not_done("Which fixture is right?"), "I changed the test.".to_string(), failing] {
        let run = fixing_ci(FakeHost::new(&github_issue()));
        run.host.commit(C2);
        let stopped = run.answered_turn(&report);
        assert_eq!((stopped.state, stopped.reason.clone()), (State::NeedsYou, Some(test_failed())), "{report}");
        nothing_pushed(&run);
        // Answered again and done with its checks passing, the fix goes out.
        run.answer();
        assert_eq!(run.answered_turn(&done("Fixed the test.")).stage, Stage::Review, "{report}");
        assert_eq!(run.host.world().pushes, [C1, C2]);
        drop(run);
    }

    // A failure reported on this very commit is not cleared by "nothing to run".
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.answered_turn(&done("Fixed.").replace("\"checks\": \"passed\"", "\"checks\": \"failed\""));
    run.answer();
    run.answered_turn(&done("Fixed.").replace("\"checks\": \"passed\"", "\"checks\": \"none\""));
    nothing_pushed(&run);
    drop(run);

    // Done, and no new commit to push.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    assert_eq!(run.answered_turn(&done("It passes here.")).reason, Some(test_failed()));
    nothing_pushed(&run);
}

fn an_author_turn_nobody_asked_for_at_the_merge_stage_pushes_nothing() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    assert_eq!(run.answered_turn(&not_done("Which fixture is right?")).reason, Some(test_failed()));
    run.host.commit(C2);
    assert_eq!(run.author(&done("Fixed the test.")).reason, Some(test_failed()));
    nothing_pushed(&run);
    drop(run);

    // Answered out of another stop, its "done" is not a CI fix either.
    let run = Run::start(&github_issue(), false);
    run.to_review();
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    conflict(&run);
    assert_eq!(run.reviewer(&reviewed(C1, "merge", "[]")).reason, Some(StopReason::Conflicts));
    run.answer();
    run.host.commit(C2);
    assert_eq!(run.answered_turn(&done("Merged main.")).reason, Some(StopReason::Conflicts));
    nothing_pushed(&run);
}

fn a_ci_fix_that_edits_a_protected_path_is_never_pushed() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    fix_changes(&run, &["src/lib/format.ts", ".github/workflows/ci.yml"]);
    let refused = ci_fix_refused("it changes .github/workflows/ci.yml. Review and push it yourself, or press Check again and ask the author for a different fix.");
    let stopped = run.answered_turn(&done("Skipped the flaky job."));
    assert_eq!((stopped.state, stopped.reason.clone()), (State::NeedsYou, Some(refused.clone())));
    assert_eq!(stopped.note.as_deref(), Some("Pushing the CI fix did not work: it changes .github/workflows/ci.yml. Review and push it yourself, or press Check again and ask the author for a different fix."));
    nothing_pushed(&run);
    // The reason is still there when a person comes to look, and is said once.
    let events = run.kinds().len();
    assert_eq!(run.poll().reason, Some(refused.clone()));
    // Opening the issue page looks too, and must not take away what it is opened to read.
    for _ in 0..2 {
        assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap().reason, Some(refused.clone()));
    }
    assert_eq!(run.kinds().len(), events);

    // No later way round it: another "done", an agent's advance, a restart.
    run.author(&done("Done again."));
    nothing_pushed(&run);
    // An agent may press Check again, but what follows meets the same guard,
    // whether or not the author is then sent a message.
    for answered in [false, true] {
        engine::act_from_agent(&run.host, &run.id, Action::Advance, &cli_actor()).unwrap();
        if answered { assert_eq!(run.answer().answered, Some(test_failed())); }
        let after = run.answered_turn(&done("Done, as the agent asked."));
        assert_eq!(after.reason, Some(if answered { refused.clone() } else { test_failed() }));
        nothing_pushed(&run);
    }
    act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!(run.answer().answered, Some(test_failed()));
    recover(&run.host);
    run.author(&done("Still done."));
    nothing_pushed(&run);
    run.answer();
    run.answered_turn(&done("Asked again, and unchanged."));
    nothing_pushed(&run);

    // Check again puts it back on the failed check. Sent that, the author
    // takes the workflow edit out, and now it goes.
    assert_eq!(act(&run.host, &run.id, Action::Advance).unwrap().reason, Some(test_failed()));
    assert_eq!(run.answer().answered, Some(test_failed()));
    run.host.commit(C3);
    fix_changes(&run, &["src/lib/format.ts"]);
    assert_eq!(run.answered_turn(&done("Fixed the code instead.")).stage, Stage::Review);
    assert_eq!(run.host.world().pushes, [C1, C3]);
}

fn a_ci_fix_keeps_to_the_projects_protected_paths_and_workflows_are_always_protected() {
    // With every category off, a workflow still runs as soon as it is pushed.
    let host = FakeHost::new(&github_issue());
    host.world().settings.protected = crate::store::projects::ProtectedCategories { migrations: false, deploy: false, security: false, paths: vec!["/billing/".into()] };
    let run = fixing_ci(host);
    run.host.commit(C2);
    fix_changes(&run, &[".github/workflows/ci.yml", "billing/plans.ts", "src/lib/format.ts"]);
    assert_eq!(run.answered_turn(&done("Fixed.")).reason, Some(ci_fix_refused("it changes .github/workflows/ci.yml, billing/plans.ts. Review and push it yourself, or press Check again and ask the author for a different fix.")));
    nothing_pushed(&run);
    drop(run);

    // Settings that cannot be read may protect what the fix changed.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().settings_error = Some("projects.json is not readable".into());
    let stopped = run.answered_turn(&done("Fixed."));
    assert!(matches!(&stopped.reason, Some(StopReason::Failed { step, message }) if step == "Pushing the CI fix" && message.contains("projects.json is not readable")), "{:?}", stopped.reason);
    nothing_pushed(&run);
}

fn a_ci_fix_the_author_pushed_itself_is_reviewed_and_not_pushed_again() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    let reviewing = run.answered_turn(&done("Fixed and pushed."));
    assert_eq!((reviewing.stage, reviewing.state, reviewing.review_commit.as_deref()), (Stage::Review, State::Working, Some(C2)));
    assert_eq!(run.host.world().pushes, [C1]);
    drop(run);

    // Someone else moved the pull request while the author fixed it: theirs to sort out.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C3.into();
    assert_eq!(run.answered_turn(&done("Fixed.")).reason, Some(StopReason::HeadMoved { reviewed: C1.into(), head: C3.into() }));
    nothing_pushed(&run);
}

fn a_ci_fix_is_not_pushed_once_the_pipeline_or_its_pull_request_ended() {
    // Stopped before the author's turn ended.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    act(&run.host, &run.id, Action::Stop).unwrap();
    assert_eq!(run.answered_turn(&done("Fixed.")).state, State::Stopped);
    nothing_pushed(&run);
    drop(run);

    // Stopped while the change was being read, just before the push.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    let id = run.id.clone();
    run.host.world().during_diff = Some(Box::new(move || {
        store::set_switches(&id, |pipeline| pipeline.stopped = true).unwrap();
    }));
    assert_eq!(run.answered_turn(&done("Fixed.")).state, State::Stopped);
    nothing_pushed(&run);
    drop(run);

    // Merged or closed by someone meanwhile.
    for (state, ended) in [("MERGED", State::Merged), ("CLOSED", State::NeedsYou)] {
        let run = fixing_ci(FakeHost::new(&github_issue()));
        run.host.commit(C2);
        run.host.world().pr.as_mut().unwrap().state = state.into();
        assert_eq!(run.answered_turn(&done("Fixed.")).state, ended);
        nothing_pushed(&run);
        drop(run);
    }
}

fn a_ci_fix_is_pushed_only_from_the_pipelines_branch_with_everything_committed() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().workspace.branch = Some("someone/else".into());
    assert_eq!(run.answered_turn(&done("Fixed.")).reason, Some(StopReason::WorkspaceMoved { expected: "raccoon/433-open-a-pull-request".into(), found: "someone/else".into() }));
    nothing_pushed(&run);
    drop(run);

    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().workspace.dirty = vec!["src/lib/format.ts".into()];
    assert_eq!(run.answered_turn(&done("Fixed.")).reason, Some(StopReason::UncommittedChanges { files: vec!["src/lib/format.ts".into()] }));
    // Committed later without being asked: not a fix a person is waiting for any more.
    run.host.world().workspace.dirty.clear();
    run.author(&done("Committed it."));
    nothing_pushed(&run);
    drop(run);

    // A commit made while the change was read was never looked at.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().commit_during_diff = Some(C3.into());
    let stopped = run.answered_turn(&done("Fixed."));
    assert!(matches!(&stopped.reason, Some(StopReason::Failed { step, .. }) if step == "Pushing the CI fix"), "{:?}", stopped.reason);
    nothing_pushed(&run);
}

fn a_refused_ci_fix_push_says_so_and_is_never_forced_or_repeated_unasked() {
    let run = fixing_ci(FakeHost::new(&github_issue()));
    run.host.commit(C2);
    run.host.world().push_error = Some("rejected: non-fast-forward".into());
    let refused = ci_fix_refused("rejected: non-fast-forward");
    assert_eq!(run.answered_turn(&done("Rebased and fixed.")).reason, Some(refused.clone()));
    nothing_pushed(&run);
    assert_eq!(run.poll().reason, Some(refused));
    run.author(&done("Done."));
    nothing_pushed(&run);
}

fn a_ci_fix_past_the_review_limit_is_pushed_and_left_for_a_person_to_have_reviewed() {
    let host = FakeHost::new(&github_issue());
    host.world().settings.max_rounds = 1;
    let run = fixing_ci(host);
    run.host.commit(C2);
    let stopped = run.answered_turn(&done("Fixed."));
    assert_eq!(run.host.world().pushes, [C1, C2]);
    assert_eq!(stopped.state, State::NeedsYou);
    assert!(matches!(&stopped.reason, Some(StopReason::MovedAfterFinalReview { reviewed, head, rounds: 1, .. }) if reviewed == C1 && head == C2), "{:?}", stopped.reason);
    assert_eq!(stopped.round, 1);
    // What the author does next, unasked, is not pushed on the back of that fix.
    run.host.commit(C3);
    run.author(&done("One more thing."));
    assert_eq!(run.host.world().pushes, [C1, C2]);
    assert_eq!(run.pipeline().stage, Stage::Merge);
    run.host.commit(C2);
    // A person allows one more review, and it carries on from there.
    let reviewing = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((reviewing.stage, reviewing.round, reviewing.review_commit.as_deref()), (Stage::Review, 2, Some(C2)));
}

// ---- a conflict resolver's unfinished merge (#736) ---------------------------

fn resolver_tab() -> SessionRef {
    SessionRef { session_id: "resolver".into(), tab_id: "t1".into() }
}

/// A resolver's report that it could not finish.
fn resolver_blocked(reason: &str) -> String {
    format!("Stopping.\n\n```terminalx-status\n{{\"status\": \"blocked\", \"checks\": \"none\", \"reason\": \"{reason}\"}}\n```")
}

/// The pull request conflicts with its base, and the resolver has merged the
/// pinned base without committing it yet.
/// A warning just raised, in a turn that is over.
fn warning(kind: crate::recovery::RecoveryKind) -> crate::session::Warning {
    crate::session::Warning { kind, turn_open: false, stood: std::time::Duration::ZERO }
}

fn resolving(run: &Run) -> Pipeline {
    run.to_review();
    set_resolve_conflicts(&run.host, &run.id, true).unwrap();
    run.host.world().conflict = true;
    conflict(run);
    let resolving = run.poll();
    assert_eq!((resolving.stage, resolving.state), (Stage::Resolve, State::Working), "{:?}", resolving.note);
    run.host.half_merge();
    resolving
}

const ABORTED: &str = "Aborted the conflict resolver's unfinished merge of main at 5555555555; the checkout is back at 1111111111.";

fn a_resolver_that_stops_short_of_its_merge_commit_has_its_unfinished_merge_aborted() {
    let failed = |message: &str| StopReason::Failed { step: "Resolving conflicts".into(), message: message.into() };
    let checks_failed = "Red.\n\n```terminalx-status\n{\"status\": \"done\", \"checks\": \"failed\", \"summary\": \"cargo test fails\"}\n```".to_string();
    for (report, reason) in [
        (resolver_blocked("The remote moved while the checks ran"), failed("The remote moved while the checks ran")),
        (checks_failed, StopReason::LocalChecksFailed),
        ("I could not settle the changelog.".to_string(), failed("The resolver ended without a status block.")),
        // Said done, never committed: not "uncommitted changes in" the base's files.
        (done("Merged the base."), failed("The resolver reported its merge done without committing it.")),
    ] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        turn_completed(&run.host, "resolver", "t1", Some(&report));
        if reason == failed("The resolver ended without a status block.") {
            // Asked once more first, its merge left as it is meanwhile (#753).
            assert!(run.pipeline().resolution.is_some() && run.host.aborts().is_empty());
            assert_eq!(run.host.prompts_to("resolver").len(), 2);
            turn_completed(&run.host, "resolver", "t1", Some(&report));
        }
        let stopped = run.pipeline();
        assert_eq!((stopped.state, stopped.reason.clone()), (State::NeedsYou, Some(reason.clone())));
        assert!(stopped.resolution.is_none(), "the checkout is released");
        assert_eq!(run.host.aborts(), [(C1.to_string(), BASE.to_string())], "{reason:?}");
        assert!(run.host.world().workspace.merging.is_empty() && run.host.world().workspace.dirty.is_empty());
        // Said after why it stopped, with the commit it went back to.
        let kinds = run.kinds();
        assert_eq!(kinds[kinds.len() - 2..], ["needsYou", "mergeAborted"]);
        let aborted = stopped.events.last().unwrap();
        assert_eq!((aborted.message.as_str(), aborted.commit.as_deref()), (ABORTED, Some(C1)));
        assert_eq!(run.host.world().pushes, [C1], "nothing of the resolution was pushed");
    }
}

fn a_merge_the_pipeline_did_not_ask_for_is_left_as_it_is() {
    for moved in ["head", "merging"] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        if moved == "head" {
            run.host.commit(C2);
        } else {
            run.host.world().workspace.merging = vec![C3.into()];
        }
        turn_completed(&run.host, "resolver", "t1", Some(&resolver_blocked("Intent is ambiguous")));
        assert!(run.host.aborts().is_empty(), "{moved}");
        assert!(!run.host.world().workspace.merging.is_empty());
        let left = run.pipeline().events.last().unwrap().clone();
        assert_eq!(left.kind, "mergeLeft");
        let expected = if moved == "head" { "The checkout is at 2222222222 merging 5555555555" } else { "The checkout is at 1111111111 merging 3333333333" };
        assert!(left.message.starts_with(expected) && left.message.ends_with("which is not the merge of main at 5555555555 the pipeline asked for. It is left as it is."), "{}", left.message);
    }
}

fn a_merge_a_person_may_be_looking_at_or_git_will_not_undo_is_left_as_it_is() {
    for case in ["interrupted", "stopped", "in use", "refused"] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        let report = resolver_blocked("Tests fail");
        match case {
            "interrupted" => turn_failed(&run.host, "resolver", "t1", engine::turn_failure(true)),
            "stopped" => {
                act(&run.host, &run.id, Action::Stop).unwrap();
                turn_completed(&run.host, "resolver", "t1", Some(&report));
            }
            "in use" => {
                run.host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress;
                turn_completed(&run.host, "resolver", "t1", Some(&report));
            }
            _ => {
                run.host.world().abort_error = Some("git merge --abort: error: Entry 'src/a.rs' not uptodate. Cannot merge.".into());
                turn_completed(&run.host, "resolver", "t1", Some(&report));
            }
        }
        let pipeline = run.pipeline();
        assert!(run.host.aborts().is_empty(), "{case}");
        assert_eq!(run.host.world().workspace.merging, [BASE], "{case}");
        assert!(pipeline.resolution.is_none(), "{case}: its turn is over either way");
        let left = pipeline.events.iter().rev().find(|event| event.kind == "mergeLeft").unwrap_or_else(|| panic!("{case}: {:?}", run.kinds()));
        let expected = match case {
            "interrupted" | "stopped" => "The conflict resolver's merge of main at 5555555555 is unfinished. It is left as it is for you to inspect: commit or abort it from the Changes panel.",
            "in use" => "The conflict resolver's merge of main at 5555555555 is unfinished, and another conversation is at work in the checkout. It is left as it is.",
            _ => "The conflict resolver's unfinished merge of main at 5555555555 could not be aborted, so it is left as it is: git merge --abort: error: Entry 'src/a.rs' not uptodate. Cannot merge.",
        };
        assert_eq!(left.message, expected, "{case}");
    }
}

fn a_resolver_whose_agent_went_mid_merge_has_the_merge_aborted() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    turn_failed(&run.host, "resolver", "t1", engine::turn_failure(false));
    let stopped = run.pipeline();
    assert_eq!(stopped.reason, Some(StopReason::SessionStopped { role: "conflict resolver".into(), detail: "Its agent ended before the turn finished.".into() }));
    assert_eq!(run.host.aborts(), [(C1.to_string(), BASE.to_string())]);
    assert_eq!(stopped.events.last().unwrap().message, ABORTED);
}

fn a_pull_request_merged_or_closed_while_the_resolver_works_stops_it_at_once_and_its_merge_is_aborted_when_its_turn_ends() {
    for outcome in ["MERGED", "CLOSED"] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        // At work on the checks; the switch turned off since does not stop the watch.
        run.host.agent(&resolver_tab(), true);
        set_resolve_conflicts(&run.host, &run.id, false).unwrap();
        run.host.world().pr.as_mut().unwrap().state = outcome.into();
        let ended = run.poll();
        if outcome == "MERGED" {
            assert_eq!(ended.state, State::Merged);
        } else {
            assert_eq!(ended.reason, Some(StopReason::PullRequestClosed));
        }
        let told = run.host.prompts_to("resolver");
        assert_eq!(told.len(), 2, "{outcome}");
        assert!(told[1].contains("The merge you are resolving can no longer land") && told[1].contains("do not commit, amend, push or abort the merge"), "{}", told[1]);
        // Never undone under a running turn: the checkout stays reserved for it.
        assert!(run.host.aborts().is_empty());
        assert!(ended.resolution.is_some());
        assert_eq!(ended.releasing, [resolver_tab()]);

        // That turn ends with the notice still waiting for it: reserved until the turn that reads it ends.
        turn_completed(&run.host, "resolver", "t1", Some("Checking once more."));
        assert!(run.pipeline().resolution.is_some() && run.host.aborts().is_empty());
        // It ends idle: its agent stopped, the checkout released, and its merge undone.
        run.host.agent(&resolver_tab(), false);
        turn_completed(&run.host, "resolver", "t1", Some("Stopped the checks."));
        let after = run.pipeline();
        assert!(after.resolution.is_none() && after.releasing.is_empty());
        assert_eq!(run.host.stopped_agents(), [key(&resolver_tab())]);
        assert_eq!(run.host.aborts(), [(C1.to_string(), BASE.to_string())]);
        assert_eq!((after.state, after.reason.clone()), (ended.state, ended.reason.clone()), "it stays as it ended");
        let kinds = run.kinds();
        assert_eq!(kinds[kinds.len() - 2..], ["lateReply", "mergeAborted"]);
        assert!(super::admission::check("author", "t1").is_ok());
        assert!(run.merges().is_empty());
    }
}

fn a_resolver_found_idle_when_its_pull_request_merges_has_its_merge_aborted_at_once() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    // Out of its turn, with the checkout still reserved: that turn's end was never heard.
    run.host.agent(&resolver_tab(), false);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!(merged.state, State::Merged);
    assert!(merged.resolution.is_none());
    assert_eq!(run.host.stopped_agents(), [key(&resolver_tab())]);
    assert_eq!(run.host.aborts(), [(C1.to_string(), BASE.to_string())]);
    assert_eq!(merged.events.last().unwrap().message, ABORTED);
    assert_eq!(run.host.prompts_to("resolver").len(), 1, "an idle agent is not typed to");
}

fn a_resolver_turn_cut_short_after_the_merge_leaves_the_pipeline_merged() {
    for interrupted in [true, false] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        run.host.agent(&resolver_tab(), true);
        run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
        assert_eq!(run.poll().state, State::Merged);
        turn_failed(&run.host, "resolver", "t1", engine::turn_failure(interrupted));
        let after = run.pipeline();
        assert_eq!(after.state, State::Merged, "not Needs you for a pull request that merged");
        assert!(after.resolution.is_none());
        assert!(after.events.iter().any(|event| event.kind == "lateReply" && event.message.starts_with("The conflict resolver's turn ended after the merge: ")));
        // A person who interrupted it has the merge as it was; an agent that went leaves it to the pipeline.
        assert_eq!(run.host.aborts().is_empty(), interrupted);
        assert_eq!(after.events.last().unwrap().kind, if interrupted { "mergeLeft" } else { "mergeAborted" });
    }
}

fn a_poll_while_the_resolver_works_on_an_open_pull_request_changes_nothing() {
    let run = Run::start(&github_issue(), false);
    let resolving = resolving(&run);
    run.host.agent(&resolver_tab(), true);
    let looked = run.poll();
    assert_eq!((looked.stage, looked.state, looked.events.len()), (Stage::Resolve, State::Working, resolving.events.len()));
    assert!(looked.resolution.is_some() && run.host.aborts().is_empty());
    assert_eq!(run.host.prompts_to("resolver").len(), 1);
}

// ---- a conflict resolver still at work when its turn ends (#753) ------------

const TESTS_RUNNING: &str = "a background command it has not heard back from";

impl Run {
    /// The resolver committed its merge at C2, and the base no longer
    /// conflicts with it.
    fn merge_committed(&self) {
        let mut world = self.host.world();
        world.workspace.head = C2.into();
        world.workspace.merging.clear();
        world.workspace.dirty.clear();
        world.conflict = false;
        let pr = world.pr.as_mut().unwrap();
        pr.mergeable = "MERGEABLE".into();
        pr.merge_state = "CLEAN".into();
    }
}

fn a_resolver_that_ends_its_turn_to_wait_for_its_own_checks_is_judged_on_the_turn_they_wake() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    // Resolved and staged, the tests started in the background, and the turn ended to wait for them.
    run.host.left_running(&resolver_tab(), Some(TESTS_RUNNING));
    assert_eq!(engine::holding_at(run.host.now()), 0);
    turn_completed(&run.host, "resolver", "t1", Some("The Rust tests take about seven minutes; waiting for them."));
    let waiting = run.pipeline();
    assert_eq!((waiting.stage, waiting.state, waiting.reason.clone()), (Stage::Resolve, State::Working, None));
    assert!(waiting.resolution.as_ref().is_some_and(|resolution| resolution.waiting_since.is_some()), "the checkout stays reserved");
    assert!(super::admission::check("author", "t1").is_err());
    assert!(run.host.aborts().is_empty());
    assert_eq!(run.host.world().workspace.merging, [BASE], "its staged resolution is not undone under its tests");
    assert_eq!(run.host.prompts_to("resolver").len(), 1, "nothing is typed into it while it waits");
    let pending = waiting.events.last().unwrap();
    assert_eq!((pending.kind.as_str(), pending.message.as_str()), ("resolutionPending", "The conflict resolver ended its turn waiting on a background command it has not heard back from. Its report is waited for up to 30 minutes."));
    assert_eq!(waiting.note.as_deref(), Some("The conflict resolver is waiting on a background command it has not heard back from; its report is due within 30 minutes."));
    assert_eq!(engine::holding_at(run.host.now()), 1, "a cloud workspace is kept awake for it");

    // A poll meanwhile changes nothing, and nor does another turn it ends to wait again.
    assert_eq!(run.poll().events.len(), waiting.events.len());
    turn_completed(&run.host, "resolver", "t1", Some("Still running."));
    assert_eq!(run.pipeline().events.len(), waiting.events.len());
    assert!(run.pipeline().resolution.is_some());

    // The tests pass, and the turn they wake commits the merge and reports.
    run.host.left_running(&resolver_tab(), None);
    run.merge_committed();
    turn_completed(&run.host, "resolver", "t1", Some(&done("Merged pinned main as one merge commit.")));
    let resolved = run.pipeline();
    assert_eq!((resolved.stage, resolved.state, resolved.review_commit.as_deref()), (Stage::Review, State::Working, Some(C2)));
    assert!(resolved.resolution.is_none());
    assert_eq!(run.host.world().pushes, [C1, C2]);
    assert!(run.host.aborts().is_empty());
    assert!(run.kinds().contains(&"resolved".to_string()));
    assert_eq!(engine::holding_at(run.host.now()), 0);
}

fn a_resolver_that_ends_its_turn_without_a_report_and_nothing_running_is_asked_once_more() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    turn_completed(&run.host, "resolver", "t1", Some("Resolved the six files."));
    let asked = run.pipeline();
    assert_eq!((asked.stage, asked.state, asked.reminded), (Stage::Resolve, State::Working, true));
    assert!(asked.resolution.is_some() && run.host.aborts().is_empty());
    let prompts = run.host.prompts_to("resolver");
    assert_eq!(prompts.len(), 2);
    assert!(prompts[1].contains("nothing you started is still running") && prompts[1].contains("```terminalx-status"), "{}", prompts[1]);
    let reminder = asked.events.last().unwrap();
    assert_eq!((reminder.kind.as_str(), reminder.message.as_str()), ("reminder", "Asked the conflict resolver session again: it ended its turn without a status block, with nothing it started still running."));

    // The turn that answers finishes the merge.
    run.merge_committed();
    turn_completed(&run.host, "resolver", "t1", Some(&done("Committed the merge; checks pass.")));
    let resolved = run.pipeline();
    assert_eq!((resolved.stage, resolved.review_commit.as_deref()), (Stage::Review, Some(C2)));
    assert_eq!(run.host.world().pushes, [C1, C2]);
}

fn a_resolver_still_waiting_after_its_time_is_asked_for_its_report_and_then_left_to_a_person() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    run.host.agent(&resolver_tab(), false);
    run.host.left_running(&resolver_tab(), Some(TESTS_RUNNING));
    turn_completed(&run.host, "resolver", "t1", Some("Waiting for the tests."));
    // Not interrupted while it is at work, however long it has waited.
    run.host.world().now += TimeDelta::minutes(30);
    run.host.agent(&resolver_tab(), true);
    run.poll();
    assert_eq!(run.host.prompts_to("resolver").len(), 1);

    // Idle past its time: asked once for its report on what it has.
    run.host.agent(&resolver_tab(), false);
    let asked = run.poll();
    let prompts = run.host.prompts_to("resolver");
    assert_eq!(prompts.len(), 2);
    assert!(prompts[1].contains("waiting on work you started for 30 minutes") && prompts[1].contains("do not end this turn to wait again"), "{}", prompts[1]);
    assert!(asked.reminded && asked.resolution.is_some());
    assert_eq!(asked.events.last().unwrap().message, "Asked the conflict resolver session again: it has waited 30 minutes on work it started, and gave no report.");
    run.poll();
    assert_eq!(run.host.prompts_to("resolver").len(), 2, "asked once");

    // It ends that turn without a report, its tests still running: a
    // person's, and its merge is not undone under them.
    turn_completed(&run.host, "resolver", "t1", Some("The tests are still going."));
    let stopped = run.pipeline();
    let failed = StopReason::Failed { step: "Resolving conflicts".into(), message: "The resolver ended without a status block.".into() };
    assert_eq!((stopped.state, stopped.reason.clone()), (State::NeedsYou, Some(failed)));
    assert!(stopped.resolution.is_none());
    assert!(run.host.aborts().is_empty());
    assert_eq!(stopped.events.last().unwrap().message, "The conflict resolver's merge of main at 5555555555 is unfinished, and the resolver is still waiting on a background command it has not heard back from. It is left as it is.");
}

fn stopping_a_pipeline_whose_resolver_waits_on_its_checks_hands_over_the_checkout() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    run.host.agent(&resolver_tab(), false);
    run.host.left_running(&resolver_tab(), Some(TESTS_RUNNING));
    turn_completed(&run.host, "resolver", "t1", Some("Waiting for the tests."));
    assert!(run.pipeline().resolution.is_some());
    let stopped = act(&run.host, &run.id, Action::Stop).unwrap();
    assert_eq!(stopped.state, State::Stopped);
    // Stopped with its checks: no turn is left to end and release the checkout.
    assert_eq!(run.host.stopped_agents(), [key(&resolver_tab())]);
    assert!(stopped.resolution.is_none());
    assert!(super::admission::check("author", "t1").is_ok());
    assert!(run.host.aborts().is_empty(), "after Stop the merge is the person's");
    assert_eq!(stopped.events.last().unwrap().message, "The conflict resolver's merge of main at 5555555555 is unfinished. It is left as it is for you to inspect: commit or abort it from the Changes panel.");
}

fn carrying_on_from_a_failed_resolution_compares_the_head_with_the_base_before_pushing() {
    for case in ["conflicts", "clean", "switch off"] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        // It committed its merge and then gave up: the merge sits unpushed while the base moves on.
        run.merge_committed();
        turn_completed(&run.host, "resolver", "t1", Some(&resolver_blocked("The remote moved while the checks ran")));
        assert_eq!((run.pipeline().stage, run.pipeline().state), (Stage::Resolve, State::NeedsYou));
        run.host.world().conflict = case != "clean";
        if case == "switch off" {
            set_resolve_conflicts(&run.host, &run.id, false).unwrap();
        }
        let carried = act(&run.host, &run.id, Action::Advance).unwrap();
        match case {
            "conflicts" => {
                // Resolved again from the head it left, with nothing pushed.
                assert_eq!((carried.stage, carried.state, carried.resolutions), (Stage::Resolve, State::Working, 2), "{:?}", carried.note);
                assert_eq!(carried.resolution.as_ref().map(|resolution| resolution.head.as_str()), Some(C2));
                assert_eq!(run.host.prompts_to("resolver").len(), 2);
                assert_eq!(run.host.world().pushes, [C1]);
            }
            "clean" => {
                assert_eq!((carried.stage, carried.state, carried.review_commit.as_deref()), (Stage::Review, State::Working, Some(C2)));
                assert_eq!(run.host.world().pushes, [C1, C2]);
            }
            _ => {
                assert_eq!((carried.state, carried.reason), (State::NeedsYou, Some(StopReason::Conflicts)));
                assert_eq!(run.host.prompts_to("resolver").len(), 1);
                assert_eq!(run.host.world().pushes, [C1]);
            }
        }
    }
}

fn carrying_on_from_an_aborted_resolution_resolves_a_conflict_only_github_finds() {
    // Its merge aborted, the checkout is the pull request's head again, and
    // GitHub's conflict is about it, though git merges cleanly (#748).
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    turn_completed(&run.host, "resolver", "t1", Some(&resolver_blocked("The remote moved while the checks ran")));
    assert_eq!(run.host.aborts(), [(C1.to_string(), BASE.to_string())]);
    run.host.world().conflict = false;
    let carried = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!((carried.stage, carried.state, carried.resolutions), (Stage::Resolve, State::Working, 2), "{:?}", carried.note);
    assert_eq!(carried.resolution.as_ref().map(|resolution| resolution.head.as_str()), Some(C1));
    assert_eq!(run.host.prompts_to("resolver").len(), 2);
    assert_eq!(run.host.world().pushes, [C1]);
}

// #871: start/attach uses the original conversation and exact existing PR.
fn existing_pr_host() -> FakeHost {
    let host = FakeHost::new(&github_issue());
    host.push(Path::new("/repo")).unwrap();
    host.create_pull_request(Path::new("/repo"), "Already reviewed", "Keep this body").unwrap();
    host.world().pushes.clear();
    host.world().created.clear();
    host.world().reviewer_tabs = true;
    host
}
fn cli_actor() -> super::SwitchActor {
    super::SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t1".into()) }
}
fn existing_session_start_is_idempotent_and_sends_the_brief_once() {
    let _home = crate::store::temp_home();
    let host = FakeHost::new(&github_issue());
    let p = engine::start_existing(&host, "author", "t1", Some(false), Some(false), false, cli_actor()).unwrap();
    assert_eq!(p.author, SessionRef { session_id: "author".into(), tab_id: "t1".into() });
    assert_eq!(host.world().sessions.len(), 1);
    assert_eq!(host.prompts_to("author").len(), 1);
    assert_eq!(p.events.last().unwrap().actor, Some(cli_actor()));
    let repeated = engine::start_existing(&host, "author", "t1", None, Some(true), false, cli_actor()).unwrap();
    assert_eq!(repeated.id, p.id);
    assert!(!repeated.auto_merge && !repeated.resolve_conflicts);
    assert_eq!(host.prompts_to("author").len(), 1);
    assert_eq!(store::list().unwrap().len(), 1);
}
fn adoption_waits_for_idle_and_reviews_the_same_pr_without_push_or_history_changes() {
    let _home = crate::store::temp_home();
    let host = existing_pr_host();
    host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress;
    let actor = super::SwitchActor::SelfUi { session_id: Some("author".into()), tab_id: Some("t1".into()) };
    let p = engine::start_existing(&host, "author", "t1", Some(false), Some(false), true, actor.clone()).unwrap();
    assert_eq!(p.pr.as_ref().unwrap().number, 7);
    assert_eq!(p.stage, Stage::Merge);
    assert_eq!(p.events.last().unwrap().actor, Some(actor));
    poll(&host);
    assert_eq!(host.world().reviewers, 0);
    host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::Idle;
    poll(&host);
    let reviewing = store::get(&p.id).unwrap();
    assert_eq!(reviewing.stage, Stage::Review);
    assert_eq!(reviewing.review_commit.as_deref(), Some(C1));
    let reviewer = reviewing.reviewer.as_ref().unwrap();
    assert_eq!(reviewer.session_id, "author");
    assert_ne!(reviewer.tab_id, "t1");
    let repeated = engine::start_existing(&host, "author", "t1", None, None, true, cli_actor()).unwrap();
    assert_eq!(repeated.id, p.id);
    let world = host.world();
    assert_eq!(world.sessions.len(), 1);
    assert_eq!(world.reviewers, 1);
    assert!(world.pushes.is_empty() && world.created.is_empty() && world.edited.is_empty());
    assert_eq!(world.pr.as_ref().unwrap().body, "Keep this body");
}
fn adoption_refuses_unmatched_or_dirty_work_without_creating_a_pipeline() {
    let _home = crate::store::temp_home();
    for condition in ["dirty", "head", "branch", "missing", "merging", "stdio"] {
        let host = existing_pr_host();
        {
            let mut world = host.world();
            match condition {
                "dirty" => world.workspace.dirty.push("uncommitted.ts".into()),
                "head" => world.workspace.head = C2.into(),
                "branch" => world.pr.as_mut().unwrap().head = "another-branch".into(),
                "missing" => world.pr = None,
                "merging" => world.workspace.merging.push(BASE.into()),
                "stdio" => world.sessions.get_mut("author").unwrap().tabs[0].transport = crate::store::index::AgentTransport::ExperimentalCodexStdio,
                _ => unreachable!(),
            }
        }
        assert!(engine::start_existing(&host, "author", "t1", None, None, true, cli_actor()).is_err(), "{condition}");
        assert!(store::list().unwrap().is_empty());
        assert!(host.world().sent.is_empty());
    }
}
fn adoption_preserves_person_only_merge_and_existing_author_ownership() {
    let _home = crate::store::temp_home();
    let host = existing_pr_host();
    host.world().settings.require_person = true;
    // An existing issue pipeline at Work can adopt, too.
    let original = start(&host, "author", "t1", Some(true), None).unwrap();
    let p = engine::start_existing(&host, "author", "t1", None, None, true, cli_actor()).unwrap();
    assert_eq!(p.id, original.id);
    poll(&host);
    let p = store::get(&p.id).unwrap();
    let reviewer = p.reviewer.as_ref().unwrap();
    assert!(engine::start_existing(&host, &reviewer.session_id, &reviewer.tab_id, None, None, true, cli_actor()).is_err());
    turn_completed(&host, &reviewer.session_id, &reviewer.tab_id, Some(&reviewed(C1, "merge", "[]")));
    assert!(host.world().merges.is_empty());
    let p = store::get(&p.id).unwrap();
    assert!(matches!(p.reason, Some(StopReason::PersonRequired)));
    assert_eq!(p.author.tab_id, "t1");
}

fn adoption_is_initialized_before_completion_events_and_polling_can_see_it() {
    let _home = crate::store::temp_home();
    let host = std::sync::Arc::new(existing_pr_host());
    host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::InProgress;
    let callback_host = host.clone();
    host.world().during_changed = Some(Box::new(move || {
        let p = store::for_session("author").unwrap().unwrap();
        assert_eq!((p.stage, p.state), (Stage::Merge, State::Waiting));
        assert_eq!(p.pr.as_ref().unwrap().number, 7);
        assert_eq!(p.events.iter().find(|event| event.kind == "adopted").unwrap().actor, Some(cli_actor()));
        // These are the real entry points that could previously push and edit
        // the PR between publishing Work and acquiring the adoption step lock.
        turn_completed(callback_host.as_ref(), "author", "t1", Some(&done("Ready for review")));
        poll(callback_host.as_ref());
    }));
    let p = engine::start_existing(host.as_ref(), "author", "t1", Some(false), Some(false), true, cli_actor()).unwrap();
    assert_eq!(store::get(&p.id).unwrap().stage, Stage::Merge);
    host.world().sessions.get_mut("author").unwrap().tabs[0].status = crate::store::index::TabStatus::Idle;
    poll(host.as_ref());
    let reviewing = store::get(&p.id).unwrap();
    assert_eq!(reviewing.stage, Stage::Review);
    assert_eq!(reviewing.pr.as_ref().unwrap().number, 7);
    assert_eq!(reviewing.author, p.author);
    let world = host.world();
    assert!(world.pushes.is_empty() && world.created.is_empty() && world.edited.is_empty());
    assert_eq!(world.pr.as_ref().unwrap().body, "Keep this body");
    assert_eq!(world.sessions.len(), 1);
    assert_eq!(world.reviewers, 1);
}

fn adoption_association_failure_does_not_publish_a_work_pipeline() {
    let _home = crate::store::temp_home();
    let host = existing_pr_host();
    host.world().association_error = true;
    assert!(engine::start_existing(&host, "author", "t1", None, None, true, cli_actor()).is_err());
    assert!(store::list().unwrap().is_empty());
    assert_eq!(host.world().announced, 0);
    turn_completed(&host, "author", "t1", Some(&done("Ready for review")));
    assert!(host.world().pushes.is_empty());
}

fn adoption_does_not_overwrite_a_stopped_pipeline() {
    let _home = crate::store::temp_home();
    let host = existing_pr_host();
    let p = start(&host, "author", "t1", Some(false), None).unwrap();
    engine::act_from_agent(&host, &p.id, Action::Stop, &cli_actor()).unwrap();
    assert!(engine::start_existing(&host, "author", "t1", None, None, true, cli_actor()).is_err());
    assert!(store::get(&p.id).unwrap().stopped);
}

fn adopted_fork_identity_reaches_resolution_detection_and_the_push() {
    let _home = crate::store::temp_home();
    let host = existing_pr_host();
    {
        let mut world = host.world();
        world.conflict = true;
        let pr = world.pr.as_mut().unwrap();
        pr.head_repository = Some("me/widgets".into());
        pr.merge_state = "DIRTY".into();
    }
    let p = engine::start_existing(&host, "author", "t1", Some(false), Some(true), true, cli_actor()).unwrap();
    poll(&host);
    let resolving = store::get(&p.id).unwrap();
    assert_eq!(resolving.stage, Stage::Resolve);
    let target = resolving.resolution.as_ref().unwrap().target.clone();
    assert_eq!(target.as_ref().unwrap().repository.as_deref(), Some("me/widgets"));
    host.commit(C2);
    host.world().conflict = false;
    host.world().pr.as_mut().unwrap().merge_state = "CLEAN".into();
    turn_completed(&host, "resolver", "t1", Some(&done("Resolved conflicts")));
    assert_eq!(host.world().resolution_push_targets, [target]);
    assert_eq!(host.world().pushes, [C2]);
    assert_eq!(store::get(&p.id).unwrap().stage, Stage::Review);
}

fn closed_or_terminal_recovery_resolvers_release_author_admission_without_reminders() {
    for kind in [None, Some(crate::recovery::RecoveryKind::SignedOut), Some(crate::recovery::RecoveryKind::Failed)] {
        let detail = kind.map_or("The conflict resolver tab was closed.", |kind| kind.message());
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        crate::store::index::save(&[run.host.world().sessions["author"].clone()]).unwrap();
        assert!(super::admission::check("author", "t1").is_err());
        if detail.contains("tab was closed") { run.host.world().sessions.remove("resolver"); }
        else { run.host.world().resolver_recovery = kind.map(warning); }
        let stopped = run.poll();
        assert!(stopped.resolution.is_none());
        assert_eq!(stopped.reason, Some(StopReason::SessionStopped { role: "conflict resolver".into(), detail: detail.into() }));
        assert!(super::admission::check("author", "t1").is_ok());
        run.poll();
        turn_completed(&run.host, "resolver", "t1", None);
        assert_eq!(run.host.prompts_to("resolver").len(), 1);
        assert_eq!(run.pipeline().reason, stopped.reason);
        assert!(run.host.aborts().is_empty(), "recovery preserves unfinished changes for inspection");
    }
}

#[test]
fn a_resolver_that_only_seems_to_hang_goes_on_and_one_at_its_limit_leaves_no_half_merge() {
    use crate::recovery::RecoveryKind::*;
    let open = |kind, stood| crate::session::Warning { kind, turn_open: true, stood };
    let short = engine::WARNING_STANDS - std::time::Duration::from_secs(1);
    // A guess, however long it stands, or something the agent may get past: taken back when it moves.
    for seen in [warning(Timeout), open(Timeout, 10 * short), open(DeliveryUnconfirmed, short), open(PermissionExpired, short),
        open(Capacity, short), open(Disconnected, short), open(UsageLimit, short)] {
        let kind = seen.kind;
        let run = Run::start(&github_issue(), false);
        let before = resolving(&run);
        assert_eq!(run.host.world().pushes, [C1], "the author's own, before the merge");
        run.host.world().resolver_recovery = Some(seen);
        for _ in 0..3 { run.poll(); }
        let after = run.pipeline();
        assert_eq!((after.state, &after.resolution, &after.resolver), (State::Working, &before.resolution, &before.resolver), "{kind:?}");
        assert!(super::admission::check("author", "t1").is_err(), "the folder is still its own");
        assert!(run.host.aborts().is_empty() && !run.host.world().workspace.merging.is_empty());
        // It moves again, and its result counts.
        run.host.world().resolver_recovery = None;
        run.host.commit(C2);
        {
            let mut world = run.host.world();
            world.workspace.merging.clear();
            world.workspace.dirty.clear();
            world.conflict = false;
            world.pr.as_mut().unwrap().merge_state = "CLEAN".into();
        }
        turn_completed(&run.host, "resolver", "t1", Some(&done("Resolved conflicts")));
        assert_eq!(run.host.world().pushes, [C1, C2], "{kind:?}");
    }
    // Over, or never closed by a connection that is really gone.
    for seen in [warning(UsageLimit), warning(Capacity), warning(ContextLimit), warning(Disconnected), open(Disconnected, engine::WARNING_STANDS)] {
        let kind = seen.kind;
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        run.host.world().workspace.dirty.push("from-the-base.rs".into());
        run.host.world().resolver_recovery = Some(seen);
        let stopped = run.poll();
        assert_eq!(stopped.reason, Some(StopReason::SessionStopped { role: "conflict resolver".into(), detail: kind.message().into() }));
        assert!(stopped.resolution.is_none() && super::admission::check("author", "t1").is_ok());
        assert_eq!(run.host.aborts(), [(C1.to_string(), BASE.to_string())], "{kind:?}");
        assert!(run.host.world().workspace.merging.is_empty() && run.host.world().workspace.dirty.is_empty());
        let kinds = run.kinds();
        assert_eq!(kinds[kinds.len() - 2..], ["needsYou", "mergeAborted"]);
        // Its last word comes after that and changes nothing.
        turn_failed(&run.host, "resolver", "t1", kind.message());
        assert_eq!((run.host.aborts().len(), run.pipeline().reason), (1, stopped.reason));
        // Once it can again, a fresh one begins from the start.
        run.host.world().resolver_recovery = None;
        let restarted = act(&run.host, &run.id, Action::RestartResolve).unwrap();
        assert_eq!((restarted.stage, restarted.state), (Stage::Resolve, State::Working));
        assert!(!run.host.prompts_to(&restarted.resolver.unwrap().session_id)[0].contains("Continue the existing merge"));
    }
}

fn restart_replaces_the_resolver_and_ignores_late_events_even_at_round_limits() {
    let run = Run::start(&github_issue(), false);
    let mut pipeline = resolving(&run);
    pipeline.round = pipeline.max_rounds;
    pipeline.resolutions = run.host.world().settings.max_resolutions;
    store::commit(&mut pipeline).unwrap();
    run.host.agent(&resolver_tab(), true);
    let restarted = act(&run.host, &run.id, Action::RestartResolve).unwrap();
    assert_eq!((restarted.stage, restarted.state), (Stage::Resolve, State::Working));
    let fresh = restarted.resolver.unwrap();
    assert_ne!(fresh, resolver_tab());
    assert!(restarted.resolution.is_some());
    assert_eq!(run.host.prompts_to(&fresh.session_id).len(), 1);
    assert_eq!(restarted.round, pipeline.round);
    turn_failed(&run.host, "resolver", "t1", "Old process exited.");
    turn_completed(&run.host, "resolver", "t1", Some(&done("Old reply")));
    assert_eq!(run.pipeline().resolver, Some(fresh));
    assert!(run.pipeline().resolution.is_some());
    assert_eq!(serde_json::to_string(&Action::RestartResolve).unwrap(), "\"restartResolve\"");
    // The restarted resolver's result still receives an independent review
    // when the original attempt had exhausted the automatic round budget.
    run.host.commit(C2);
    run.host.world().workspace.dirty.clear();
    run.host.world().workspace.merging.clear();
    let fresh = run.pipeline().resolver.unwrap();
    turn_completed(&run.host, &fresh.session_id, &fresh.tab_id, Some(&done("Resolved the merge.")));
    let reviewing = run.pipeline();
    assert_eq!((reviewing.stage, reviewing.state), (Stage::Review, State::Working));
    assert_eq!(reviewing.review_commit.as_deref(), Some(C2));
    assert!(run.merges().is_empty());
}

fn advance_accepts_a_remotely_resolved_head_and_requires_a_fresh_review() {
    for resolver in ["closed", "live", "no resolver"] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        if resolver == "no resolver" {
            let mut p = run.pipeline();
            p.resolver = None;
            p.resolution = None;
            store::commit(&mut p).unwrap();
        }
        if resolver == "live" { run.host.agent(&resolver_tab(), true); }
        {
            let mut world = run.host.world();
            if resolver != "live" { world.sessions.remove("resolver"); }
            world.workspace.dirty.clear();
            world.workspace.merging.clear();
            world.remote_resolved = true;
            world.conflict = false;
            let pr = world.pr.as_mut().unwrap();
            pr.head_sha = C2.into();
            pr.mergeable = "MERGEABLE".into();
            pr.merge_state = "CLEAN".into();
        }
        let advanced = act(&run.host, &run.id, Action::Advance).unwrap();
        assert_eq!((advanced.stage, advanced.state), (Stage::Review, State::Working));
        assert!(advanced.resolution.is_none());
        assert_eq!(advanced.review_commit.as_deref(), Some(C2));
        assert!(!run.host.world().running.contains(&key(&resolver_tab())));
        assert!(run.merges().is_empty());
    }
}

fn remote_advance_preserves_process_ownership_local_changes_and_failed_check_gates() {
    for gate in ["process exit", "local changes", "failed checks"] {
        let run = Run::start(&github_issue(), true);
        let mut before = resolving(&run);
        if gate == "failed checks" {
            before.failed_local_checks.push(C2.into());
            store::commit(&mut before).unwrap();
        }
        {
            let mut world = run.host.world();
            world.workspace.dirty = if gate == "local changes" { vec!["keep.rs".into()] } else { vec![] };
            world.workspace.merging.clear();
            world.resolver_stop_error = gate == "process exit";
            world.remote_resolved = true;
            world.conflict = false;
            let pr = world.pr.as_mut().unwrap();
            pr.head_sha = C2.into();
            pr.mergeable = "MERGEABLE".into();
            pr.merge_state = "CLEAN".into();
        }
        let after = act(&run.host, &run.id, Action::Advance).unwrap();
        assert_eq!(after.state, State::NeedsYou, "{gate}");
        assert_eq!(after.round, before.round);
        assert!(run.merges().is_empty());
        match gate {
            "process exit" => {
                assert_eq!(after.resolution, before.resolution);
                assert_eq!(after.resolver, before.resolver);
                assert_eq!(run.host.world().workspace.head, C1);
            }
            "local changes" => {
                assert!(after.resolution.is_none());
                assert_eq!(run.host.world().workspace.head, C1);
                assert_eq!(run.host.world().workspace.dirty, ["keep.rs"]);
                assert!(matches!(after.reason, Some(StopReason::UncommittedChanges { .. })));
            }
            _ => {
                assert!(after.resolution.is_none());
                assert_eq!(after.reason, Some(StopReason::LocalChecksFailed));
                assert_eq!(after.failed_local_checks, [C2]);
            }
        }
    }
}

fn handover_preserves_a_live_resolvers_checkout_ownership() {
    let run = Run::start(&github_issue(), false);
    let resolving = resolving(&run);
    run.host.agent(&resolver_tab(), true);
    engine::handed_over(&run.host);
    let after = run.pipeline();
    assert_eq!(after.resolution, resolving.resolution);
    assert_eq!((after.stage, after.state), (Stage::Resolve, State::Working));
}

fn stopped_resolution_can_be_restarted_explicitly_with_automation_disabled() {
    let run = Run::start(&github_issue(), false);
    resolving(&run);
    run.host.agent(&resolver_tab(), false);
    act(&run.host, &run.id, Action::Stop).unwrap();
    set_resolve_conflicts(&run.host, &run.id, false).unwrap();
    let restarted = act(&run.host, &run.id, Action::RestartResolve).unwrap();
    assert!(!restarted.stopped && !restarted.resolve_conflicts);
    assert_eq!((restarted.stage, restarted.state), (Stage::Resolve, State::Working));
    assert_ne!(restarted.resolver, Some(resolver_tab()));
}

fn an_unconfirmed_resolver_exit_keeps_its_reservation_and_identity() {
    for action in [None, Some(Action::RestartResolve)] {
        let run = Run::start(&github_issue(), false);
        let before = resolving(&run);
        run.host.world().resolver_stop_error = true;
        run.host.world().resolver_recovery = Some(warning(crate::recovery::RecoveryKind::SignedOut));
        if let Some(action) = action { act(&run.host, &run.id, action).unwrap(); }
        else { run.poll(); }
        let after = run.pipeline();
        assert_eq!(after.resolution, before.resolution);
        assert_eq!(after.resolver, before.resolver);
        assert_eq!(after.state, State::NeedsYou);
        assert_eq!(run.host.world().resolvers, 1);
        assert_eq!(run.host.prompts_to("resolver").len(), 1);
    }
}


fn a_closed_resolver_restarts_its_pinned_merge_without_discarding_manual_edits() {
    let run = Run::start(&github_issue(), false);
    let before = resolving(&run);
    run.host.world().sessions.remove("resolver");
    let closed = run.poll();
    assert!(closed.resolution.is_none());
    assert_eq!(closed.interrupted_resolution, before.resolution);
    run.host.world().workspace.dirty.push("manual-resolution.rs".into());
    let dirty = run.host.world().workspace.dirty.clone();
    let restarted = act(&run.host, &run.id, Action::RestartResolve).unwrap();
    assert_eq!((restarted.stage, restarted.state), (Stage::Resolve, State::Working));
    assert!(restarted.resolution.is_some() && restarted.interrupted_resolution.is_none());
    assert_ne!(restarted.resolver, before.resolver);
    let fresh = restarted.resolver.unwrap();
    assert!(run.host.prompts_to(&fresh.session_id)[0].contains("Continue the existing merge"));
    assert!(run.host.aborts().is_empty());
    assert_eq!(run.host.world().workspace.dirty, dirty);
    turn_completed(&run.host, &fresh.session_id, &fresh.tab_id, Some(&resolver_blocked("Needs manual inspection")));
    assert!(run.host.aborts().is_empty());
    assert_eq!(run.host.world().workspace.dirty, dirty);
}

fn restart_without_resolver_identity_retains_the_reservation() {
    let run = Run::start(&github_issue(), false);
    let mut before = resolving(&run);
    before.resolver = None;
    store::commit(&mut before).unwrap();
    let after = act(&run.host, &run.id, Action::RestartResolve).unwrap();
    assert_eq!(after.resolution, before.resolution);
    assert_eq!(after.state, State::NeedsYou);
    assert!(after.note.as_deref().is_some_and(|note| note.contains("identity is missing")));
    assert_eq!(run.host.world().resolvers, 1);
    assert!(run.host.aborts().is_empty());
}

fn remote_advance_and_recovery_keep_reservations_without_resolver_identity() {
    for action in ["advance", "recover", "handover"] {
        let run = Run::start(&github_issue(), false);
        let mut before = resolving(&run);
        before.resolver = None;
        store::commit(&mut before).unwrap();
        {
            let mut world = run.host.world();
            world.remote_resolved = true;
            world.conflict = false;
            let pr = world.pr.as_mut().unwrap();
            pr.head_sha = C2.into();
            pr.mergeable = "MERGEABLE".into();
            pr.merge_state = "CLEAN".into();
        }
        match action {
            "advance" => { act(&run.host, &run.id, Action::Advance).unwrap(); }
            "recover" => engine::recover(&run.host),
            _ => engine::handed_over(&run.host),
        }
        let after = run.pipeline();
        assert_eq!(after.resolution, before.resolution, "{action}");
        assert_eq!(after.state, State::NeedsYou);
        assert!(after.note.as_deref().is_some_and(|note| note.contains("identity is missing")));
        assert_eq!(run.host.world().workspace.head, C1);
        assert!(run.host.aborts().is_empty());
        assert!(run.merges().is_empty());
    }
}

fn restart_can_retry_delivery_without_losing_the_preserved_merge() {
    let run = Run::start(&github_issue(), false);
    let before = resolving(&run);
    run.host.world().sessions.remove("resolver");
    run.poll();
    run.host.world().workspace.dirty.push("manual-resolution.rs".into());
    let dirty = run.host.world().workspace.dirty.clone();
    run.host.world().send_error = Some("The agent could not be started".into());
    let failed = act(&run.host, &run.id, Action::RestartResolve).unwrap();
    assert_eq!(failed.state, State::NeedsYou);
    assert!(failed.resolution.is_none());
    let pinned = failed.interrupted_resolution.as_ref().unwrap();
    assert_eq!(pinned.head, before.resolution.as_ref().unwrap().head);
    assert_eq!(pinned.base_commit, before.resolution.as_ref().unwrap().base_commit);
    let restarted = act(&run.host, &run.id, Action::RestartResolve).unwrap();
    assert_eq!((restarted.stage, restarted.state), (Stage::Resolve, State::Working));
    assert!(restarted.resolution.is_some());
    assert_ne!(restarted.resolver, failed.resolver);
    let fresh = restarted.resolver.unwrap();
    assert!(run.host.prompts_to(&fresh.session_id)[0].contains("Continue the existing merge"));
    assert_eq!(run.host.world().workspace.dirty, dirty);
    assert!(run.host.aborts().is_empty());
}

// ---- #947: a passing verdict carries over merges of the base --------------------

/// Only clean merges of main since the review: the change is what it was.
fn clean_merges() -> Carry {
    Carry::BaseMerges(BaseMerges { base_commit: BASE.into(), merges: vec![C2.into()], resolution: String::new(), change_set_moved: false })
}

/// A merge of main that resolved a conflict in `package.json`.
fn resolved_merge() -> Carry {
    Carry::BaseMerges(BaseMerges {
        base_commit: BASE.into(),
        merges: vec![C2.into()],
        resolution: format!("Merge {C2}:\ndiff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -2,5 +2,1 @@\n-<<<<<<< {C1}\n-  \"version\": \"1.1.0\"\n-=======\n-  \"version\": \"1.0.1\"\n->>>>>>> {BASE}\n+  \"version\": \"1.1.1\"\n"),
        change_set_moved: true,
    })
}

/// Review 1 of 1 passed C1 while the checks ran; then main moved and the
/// branch merged it, as `carry` says, to C2. With the checks on C2 green,
/// the next look is the one that decides.
fn moved_after_final_review(diff: Option<Diff>, security: &str, carry: Option<Carry>) -> Run {
    let host = FakeHost::new(&github_issue());
    host.world().settings.max_rounds = 1;
    host.world().checks = vec![check("build", "pending")];
    if let Some(diff) = diff {
        host.world().diff = diff;
    }
    let run = Run::start_in(host, true);
    run.to_review();
    let waiting = run.reviewer(&reviewed_with(C1, "merge", "[]", security));
    assert_eq!((waiting.stage, waiting.state, waiting.round, waiting.max_rounds), (Stage::Merge, State::Waiting, 1, 1), "{:?}", waiting.note);
    run.host.commit(C2);
    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.head_sha = C2.into();
        pr.checks = vec![check("build", "success")];
        world.carry = carry;
    }
    run
}

fn a_clean_merge_of_main_after_the_final_review_carries_the_verdict_and_merges() {
    let run = moved_after_final_review(None, "not_needed", Some(clean_merges()));
    let reviewer = run.pipeline().reviewer.unwrap();
    let merged = run.poll();
    assert_eq!(merged.state, State::Merged, "{:?} {:?}", merged.note, merged.reason);
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
    assert_eq!(run.host.world().carry_asked, [(C1.to_string(), C2.to_string())]);
    // No review round spent, and the reviewer was not asked anything more.
    assert_eq!(merged.round, 1);
    assert_eq!(run.host.prompts_to(&reviewer.session_id).len(), 1);
    let verdict = merged.verdict.clone().unwrap();
    assert_eq!((verdict.commit.as_str(), verdict.carried_from.as_deref(), verdict.round), (C2, Some(C1), 1));
    // The reviewer's checks ran on C1, not on the merge.
    assert_eq!(verdict.checks, Some(super::verdict::ReviewChecks::NotRun));
    assert!(verdict.checks_note.as_deref().unwrap().contains("passed on 1111111111, before the merge of main"));
    let carried = merged.events.iter().find(|event| event.kind == "verdictCarried").expect("the carry is in the record");
    assert_eq!(carried.commit.as_deref(), Some(C2));
    assert_eq!(carried.message, "The branch moved to 2222222222 with a clean merge of main and nothing else, and the pull request's change against main is the same as at 1111111111: review 1 of 1 carries forward to the new head.");
    assert!(!merged.events.iter().any(|event| event.kind == "needsYou"), "{:?}", merged.events);
    let comments = run.host.world().comments.clone();
    assert!(comments.last().unwrap().starts_with("### TerminalX review of `1111111111` carries forward to `2222222222`"), "{comments:?}");
}

fn a_merge_of_main_that_resolved_a_conflict_gets_a_light_check_that_is_not_a_round() {
    let run = moved_after_final_review(None, "not_needed", Some(resolved_merge()));
    let reviewer = run.pipeline().reviewer.unwrap();
    let checking = run.poll();
    assert_eq!((checking.stage, checking.state), (Stage::Review, State::Working), "{:?} {:?}", checking.note, checking.reason);
    assert_eq!((checking.round, checking.max_rounds), (1, 1), "the check is not a round, and the limit did not refuse it");
    assert_eq!((checking.review_commit.as_deref(), checking.merge_check.as_deref()), (Some(C2), Some(C1)));
    assert_eq!(checking.note.as_deref(), Some("The branch only merged main since review 1 of 1 passed 1111111111: the reviewer conversation is checking what the merge changed at 2222222222. This is not a review round."));
    assert_eq!(checking.events.last().unwrap().kind, "mergeCheckRequested");
    let prompts = run.host.prompts_to(&reviewer.session_id);
    assert_eq!(prompts.len(), 2);
    let check = &prompts[1];
    assert!(check.contains("This is not another review round"), "{check}");
    assert!(check.contains("Commit to check: 2222222222222222222222222222222222222222"));
    assert!(check.contains("`git show --remerge-diff 2222222222`"));
    assert!(check.contains("+  \"version\": \"1.1.1\""), "the resolution is quoted: {check}");
    assert!(check.contains("Compare `git diff 5555555555...1111111111` with `git diff 5555555555...2222222222"), "{check}");
    assert!(!check.contains("Judge the whole change"), "it is not a full review");

    // The check passes: the verdict stands for the merge, and it merges.
    let merged = run.reviewer(&reviewed(C2, "merge", LOW));
    assert_eq!(merged.state, State::Merged, "{:?} {:?}", merged.note, merged.reason);
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
    assert_eq!(merged.round, 1);
    assert!(merged.merge_check.is_none());
    let verdict = merged.verdict.unwrap();
    assert_eq!((verdict.commit.as_str(), verdict.carried_from.as_deref(), verdict.findings.len()), (C2, Some(C1), 1));
    let line = merged.events.iter().rev().find(|event| event.kind == "verdict").unwrap();
    assert_eq!(line.message, "Check of the merge in 2222222222 (review 1 of 1 passed 1111111111): merge, 1 finding, none of medium severity or higher. The reviewer's checks passed.");
    assert!(run.host.world().comments.last().unwrap().starts_with("### TerminalX check of the merge in `2222222222` — no blocking findings"));
}

fn a_light_check_that_finds_a_bad_resolution_stops_on_what_it_found() {
    let run = moved_after_final_review(None, "not_needed", Some(resolved_merge()));
    run.poll();
    let stopped = run.reviewer(&reviewed(C2, "changes", HIGH));
    assert_eq!(stopped.state, State::NeedsYou);
    assert_eq!(stopped.reason, Some(StopReason::RoundLimit { rounds: 1, count: 1, worst: Some(Severity::High) }));
    assert!(run.merges().is_empty());
}

fn a_light_check_with_rounds_left_sends_its_findings_to_the_author() {
    let run = moved_after_final_review(None, "not_needed", Some(resolved_merge()));
    { let mut p = run.pipeline(); p.max_rounds = 3; store::commit(&mut p).unwrap(); }
    assert_eq!(run.poll().round, 1);
    let addressing = run.reviewer(&reviewed(C2, "changes", HIGH));
    assert_eq!((addressing.stage, addressing.round), (Stage::Address, 1));
    assert!(run.host.prompts_to("author").last().unwrap().contains("Off by one"));
}

fn a_real_commit_after_the_final_review_still_needs_a_review_and_says_so() {
    let run = moved_after_final_review(None, "not_needed", None);
    let stopped = run.poll();
    assert_eq!((stopped.stage, stopped.state), (Stage::Merge, State::NeedsYou));
    let reason = stopped.reason.clone().unwrap();
    assert_eq!(reason, StopReason::MovedAfterFinalReview { reviewed: C1.into(), head: C2.into(), rounds: 1, why: "2222222222 is a commit of its own".into() });
    assert_eq!(stopped.note.as_deref(), Some("The branch moved to 2222222222 after the final review (1 of 1) approved 1111111111, and that review does not carry to the new head: 2222222222 is a commit of its own. Allow one more review of the new head."));
    assert!(!reason.describe().contains("still asks for changes"));
    assert!(run.merges().is_empty());

    // The one action on the issue page: review the new head once more.
    let reviewing = act(&run.host, &run.id, Action::Review).unwrap();
    assert_eq!((reviewing.stage, reviewing.round, reviewing.max_rounds, reviewing.review_commit.as_deref()), (Stage::Review, 2, 2, Some(C2)));
    assert!(reviewing.merge_check.is_none());
    let reviewer = reviewing.reviewer.unwrap();
    assert!(run.host.prompts_to(&reviewer.session_id).last().unwrap().contains("Judge the whole change"), "a full review");
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Merged);
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
}

fn with_rounds_left_a_real_commit_gets_a_full_round_and_a_clean_merge_spends_none() {
    for (carry, round) in [(None, 2), (Some(clean_merges()), 1)] {
        let run = moved_after_final_review(None, "not_needed", carry.clone());
        { let mut p = run.pipeline(); p.max_rounds = 3; store::commit(&mut p).unwrap(); }
        let next = run.poll();
        assert_eq!(next.round, round, "{carry:?}");
        assert_eq!(next.state == State::Merged, carry.is_some(), "{carry:?} {:?}", next.note);
    }
}

fn a_carried_verdict_keeps_the_security_pass_rule() {
    let billing = || Some(Diff { paths: vec!["saas/src/billing/plans.ts".into()], patch: String::new() });
    // A flagged pass, even with nothing blocking, is not carried: the new head is reviewed.
    let flagged = r#"[{"severity": "low", "title": "Token lifetime is long", "security": true}]"#;
    let host = FakeHost::new(&github_issue());
    host.world().settings.max_rounds = 1;
    host.world().checks = vec![check("build", "pending")];
    host.world().diff = billing().unwrap();
    let run = Run::start_in(host, true);
    run.to_review();
    assert_eq!(run.reviewer(&reviewed_with(C1, "merge", flagged, "flagged")).state, State::Waiting);
    run.host.commit(C2);
    {
        let mut world = run.host.world();
        world.pr.as_mut().unwrap().head_sha = C2.into();
        world.pr.as_mut().unwrap().checks = vec![check("build", "success")];
        world.carry = Some(clean_merges());
    }
    let stopped = run.poll();
    assert_eq!(stopped.reason, Some(StopReason::MovedAfterFinalReview { reviewed: C1.into(), head: C2.into(), rounds: 1, why: "the change touches billing and that review's security pass was not clean".into() }));
    assert!(stopped.note.unwrap().contains("security pass was not clean"), "only merges of main came in, so the reason is the pass, not new work");
    assert!(run.merges().is_empty());
    // One temporary home at a time: a second waits for the first to go.
    drop(run);

    // A clean pass carries over clean merges.
    let run = moved_after_final_review(billing(), "clean", Some(clean_merges()));
    assert_eq!(run.poll().state, State::Merged);
    assert_eq!(run.pipeline().verdict.unwrap().security_pass, super::verdict::SecurityPass::Clean);
    drop(run);

    // A light check of a resolution asks for the pass, and one that reports none does not count.
    let run = moved_after_final_review(billing(), "clean", Some(resolved_merge()));
    let reviewer = run.pipeline().reviewer.unwrap();
    run.poll();
    assert!(run.host.prompts_to(&reviewer.session_id)[1].contains("so a security pass is required as well"));
    let asked = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!((asked.stage, asked.reminded), (Stage::Review, true));
    assert!(run.merges().is_empty());
    assert_eq!(run.reviewer(&reviewed_with(C2, "merge", "[]", "clean")).state, State::Merged);
}

fn a_conflict_the_pipelines_resolver_merged_after_the_final_review_gets_the_light_check() {
    let run = moved_after_final_review(None, "not_needed", None);
    // Undo the move: this time GitHub reports the conflict and the resolver merges main.
    run.host.commit(C1);
    {
        let mut world = run.host.world();
        let pr = world.pr.as_mut().unwrap();
        pr.head_sha = C1.into();
        pr.merge_state = "DIRTY".into();
        world.conflict = true;
    }
    set_resolve_conflicts(&run.host, &run.id, true).unwrap();
    assert_eq!(run.poll().stage, Stage::Resolve);
    run.host.commit(C2);
    {
        let mut world = run.host.world();
        world.conflict = false;
        world.pr.as_mut().unwrap().merge_state = "CLEAN".into();
        // The checks the pushed merge gets.
        world.checks = vec![check("build", "success")];
        world.carry = Some(resolved_merge());
    }
    turn_completed(&run.host, "resolver", "t1", Some(&done("Merged main, kept both version bumps.")));
    let checking = run.pipeline();
    assert_eq!((checking.stage, checking.state, checking.round, checking.merge_check.as_deref()), (Stage::Review, State::Working, 1, Some(C1)), "{:?} {:?}", checking.note, checking.reason);
    assert_eq!(run.reviewer(&reviewed(C2, "merge", "[]")).state, State::Merged);
    assert_eq!(run.merges(), [("merge".to_string(), C2.to_string())]);
}

fn a_stale_base_ref_does_not_count_the_bases_own_changes_against_a_carry() {
    // The checkout's origin/main lags behind the main that was merged: a
    // three-dot diff against it holds main's own billing change. Against the
    // base the merges were compared with, the change touches nothing.
    let run = moved_after_final_review(None, "not_needed", Some(clean_merges()));
    run.host.world().diff_against.insert("origin/main".into(), Diff { paths: vec!["saas/src/billing/plans.ts".into(), "src/lib/format.ts".into()], patch: String::new() });
    let merged = run.poll();
    assert_eq!(merged.state, State::Merged, "{:?} {:?}", merged.note, merged.reason);
    assert!(merged.security_areas.is_empty());
    assert_eq!(merged.verdict.unwrap().carried_from.as_deref(), Some(C1));
}

fn a_comparison_that_cannot_be_made_is_said_as_the_reason_not_new_work() {
    let run = moved_after_final_review(None, "not_needed", Some(clean_merges()));
    run.host.world().carry_error = Some("Fetching the pull request base failed: timed out".into());
    let stopped = run.poll();
    let note = stopped.note.clone().unwrap();
    assert!(matches!(&stopped.reason, Some(StopReason::MovedAfterFinalReview { why, .. }) if why.contains("could not be told")), "{:?}", stopped.reason);
    assert!(note.contains("whether the new commits only merge main could not be told (Fetching the pull request base failed: timed out)"), "{note}");
    assert!(!note.contains("not only merges"), "{note}");
    assert!(stopped.events.iter().any(|event| event.kind == "note" && event.message.contains("timed out")));
}

fn agent_resolver_actions_cannot_grant_more_automation() {
    for limit in ["review", "resolution", "remote advance"] {
        let run = Run::start(&github_issue(), false);
        let mut p = resolving(&run);
        if limit == "resolution" { p.resolutions = run.host.world().settings.max_resolutions; }
        else { p.round = p.max_rounds; }
        store::commit(&mut p).unwrap();
        if limit == "remote advance" {
            let mut world = run.host.world();
            world.workspace.dirty.clear();
            world.workspace.merging.clear();
            world.remote_resolved = true;
            world.conflict = false;
            let pr = world.pr.as_mut().unwrap();
            pr.head_sha = C2.into();
            pr.mergeable = "MERGEABLE".into();
            pr.merge_state = "CLEAN".into();
        }
        let action = if limit == "remote advance" { Action::Advance } else { Action::RestartResolve };
        let after = engine::act_from_agent(&run.host, &run.id, action, &cli_actor()).unwrap();
        assert_eq!(after.max_rounds, p.max_rounds);
        assert_eq!(after.resolutions, p.resolutions);
        assert_eq!(after.round, p.round);
        assert_eq!(after.state, State::NeedsYou);
        assert!(run.merges().is_empty());
        if limit != "remote advance" { assert_eq!(after.resolver, p.resolver); }
    }
}

fn agent_resolver_restart_within_limits_consumes_a_resolution() {
    let run = Run::start(&github_issue(), false);
    let p = resolving(&run);
    run.host.world().settings.max_resolutions = p.resolutions + 1;
    let after = engine::act_from_agent(&run.host, &run.id, Action::RestartResolve, &cli_actor()).unwrap();
    assert_eq!((after.stage, after.state), (Stage::Resolve, State::Working));
    assert_eq!(after.resolutions, p.resolutions + 1);
    assert_eq!(after.max_rounds, p.max_rounds);
    let refused = engine::act_from_agent(&run.host, &run.id, Action::RestartResolve, &cli_actor()).unwrap();
    assert_eq!(refused.state, State::NeedsYou);
    assert_eq!(refused.resolver, after.resolver);
}

fn signed_out_resolver_retry_restores_ownership_before_delivery() {
    for outcome in ["sent", "failed", "unconfirmed exit"] {
        let failure = outcome != "sent";
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        let sessions: Vec<_> = run.host.world().sessions.values().cloned().collect();
        crate::store::index::save(&sessions).unwrap();
        run.host.world().resolver_recovery = Some(warning(crate::recovery::RecoveryKind::SignedOut));
        run.poll();
        assert!(super::admission::check("author", "t1").is_ok());
        let result = engine::retry_interrupted_resolver(&run.host, "resolver", "t1", || {
            assert!(super::admission::check("author", "t1").is_err());
            assert!(super::admission::check("resolver", "t1").is_ok());
            assert_eq!(run.pipeline().state, State::Working);
            assert!(run.pipeline().resolution.is_some());
            if failure {
                run.host.world().resolver_stop_error = outcome == "unconfirmed exit";
                bail!("Delivery failed");
            }
            run.host.world().resolver_recovery = None;
            Ok(())
        });
        assert_eq!(result.is_err(), failure);
        let released = outcome == "failed";
        assert_eq!(run.pipeline().resolution.is_none(), released);
        assert_eq!(run.pipeline().interrupted_resolution.is_some(), released);
        assert_eq!(super::admission::check("author", "t1").is_ok(), released);
    }
}

fn resolver_retry_does_not_reclaim_a_changed_checkout_or_stopped_pipeline() {
    for stopped in [false, true] {
        let run = Run::start(&github_issue(), false);
        resolving(&run);
        run.host.world().resolver_recovery = Some(warning(crate::recovery::RecoveryKind::SignedOut));
        run.poll();
        if stopped { act(&run.host, &run.id, Action::Stop).unwrap(); }
        else { run.host.commit(C2); }
        assert!(engine::retry_interrupted_resolver(&run.host, "resolver", "t1", || -> Result<()> { panic!("must not send") }).is_err());
        assert!(run.pipeline().resolution.is_none());
    }
}

// ---- a paired phone's news (#990) ------------------------------------------------

fn a_phone_is_told_once_that_checks_failed_and_once_that_it_merged() {
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("build", "success"), check("test", "failure")];
    let run = Run::start_in(host, true);
    // Working, under review: nothing a phone is told.
    let reviewing = run.to_review();
    assert_eq!(engine::phone_notice(&reviewing, Some("Work"), run.host.now()), None);
    let stopped = run.reviewer(&reviewed(C1, "merge", "[]"));
    let failed = engine::phone_notice(&stopped, Some("Work"), run.host.now()).expect("checks failed is news");
    assert_eq!(failed.kind, engine::PhoneNoticeKind::ChecksFailed);
    assert_eq!(failed.pull_request, github_issue().title, "named as the pipeline titled the pull request");
    assert_eq!(failed.detail, "Failed: test.");
    assert_eq!(failed.author, author_tab(), "it belongs to the author's conversation");
    // Announced again with nothing new: the same news, under the same key.
    assert_eq!(engine::phone_notice(&run.pipeline(), Some("Work"), run.host.now()).map(|notice| notice.key), Some(failed.key.clone()));
    // Long after, it is old news.
    let later = run.host.now() + TimeDelta::minutes(engine::PHONE_NOTICE_MINUTES + 1);
    assert_eq!(engine::phone_notice(&stopped, Some("Work"), later), None);

    run.host.world().pr.as_mut().unwrap().checks = vec![check("build", "success"), check("test", "success")];
    let merged = run.poll();
    let notice = engine::phone_notice(&merged, Some("Work"), run.host.now()).expect("a merge is news");
    assert_eq!(notice.kind, engine::PhoneNoticeKind::Merged);
    assert_ne!(notice.key, failed.key);
    assert!(notice.detail.contains("merged pull request"), "{}", notice.detail);
}

#[test]
fn a_phone_is_told_once_for_each_commit_that_is_ready_to_merge() {
    let run = Run::start(&github_issue(), false);
    let ready = run.to_gate();
    let notice = engine::phone_notice(&ready, Some("Work"), run.host.now()).expect("ready to merge is news");
    assert_eq!((notice.kind, notice.detail.as_str()), (engine::PhoneNoticeKind::ReadyToMerge, "Reviewed, checks passed. Automatic merge is off for this issue."));
    // The base moved: GitHub works out again whether it merges, and it does. The same news.
    run.host.world().pr.as_mut().unwrap().mergeable = "UNKNOWN".into();
    assert_eq!(run.poll().state, State::Waiting);
    run.host.world().pr.as_mut().unwrap().mergeable = "MERGEABLE".into();
    let again = run.poll();
    assert_eq!(again.state, State::ReadyToMerge);
    assert_eq!(engine::phone_notice(&again, Some("Work"), run.host.now()).unwrap().key, notice.key);
    // Long after, it is old news.
    assert_eq!(engine::phone_notice(&again, Some("Work"), run.host.now() + TimeDelta::minutes(engine::PHONE_NOTICE_MINUTES + 1)), None);
    // Another commit, reviewed and ready, is news of its own.
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    run.poll();
    let next = run.reviewer(&reviewed(C2, "merge", "[]"));
    assert_eq!(next.state, State::ReadyToMerge);
    assert_ne!(engine::phone_notice(&next, Some("Work"), run.host.now()).unwrap().key, notice.key);
}

/// Back-dates a pipeline as one nobody has touched for `days`.
fn untouched_for(run: &Run, days: i64) {
    let path = crate::store::root().unwrap().join("issue-pipelines.json");
    let mut file: serde_json::Value = crate::store::read_json(&path).unwrap().unwrap();
    let at = run.host.now() - TimeDelta::days(days);
    file["pipelines"][0]["modified"] = serde_json::json!(at.to_rfc3339());
    crate::store::write_json(&path, &file).unwrap();
}

#[test]
fn a_long_parked_pipeline_is_looked_at_once_a_day_until_it_ends() {
    let run = Run::start(&github_issue(), false);
    assert_eq!(run.to_gate().state, State::ReadyToMerge);
    run.poll();
    untouched_for(&run, 20);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    // Looked at minutes ago: not again until a day has passed.
    assert_eq!(run.poll().state, State::ReadyToMerge);
    run.host.world().now += TimeDelta::hours(20);
    assert_eq!(run.poll().state, State::ReadyToMerge);
    run.host.world().now += TimeDelta::hours(4);
    assert_eq!(run.poll().state, State::Merged);
    drop(run);

    // Left for weeks, it only ends: checks someone reran and a branch that moved
    // start nothing, even with automatic merge on.
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("test", "failure")];
    let run = Run::start_in(host, true);
    assert_eq!(run.to_gate().reason, Some(test_failed()));
    untouched_for(&run, 20);
    let left = run.pipeline();
    let sent = run.host.world().sent.len();
    run.host.world().pr.as_mut().unwrap().checks = vec![check("test", "success")];
    run.host.world().now += TimeDelta::days(2);
    assert_eq!(run.poll(), left);
    run.host.commit(C2);
    run.host.world().pr.as_mut().unwrap().head_sha = C2.into();
    run.host.world().now += TimeDelta::days(2);
    assert_eq!(run.poll(), left);
    assert!(run.merges().is_empty());
    assert_eq!(run.host.world().sent.len(), sent);
    // Merged on GitHub, it ends.
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    run.host.world().now += TimeDelta::days(2);
    assert_eq!(run.poll().state, State::Merged);
    assert!(run.merges().is_empty(), "merged by someone else");
    drop(run);
    // Asking for a look is another matter: that is the whole look, as ever.
    let host = FakeHost::new(&github_issue());
    host.world().checks = vec![check("test", "failure")];
    let run = Run::start_in(host, true);
    run.to_gate();
    untouched_for(&run, 20);
    run.host.world().pr.as_mut().unwrap().checks = vec![check("test", "success")];
    assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap().state, State::Merged);
    drop(run);

    // Closed long ago, it waits for nobody and is not asked about for ever.
    let run = Run::start(&github_issue(), false);
    run.to_gate();
    run.host.world().pr.as_mut().unwrap().state = "CLOSED".into();
    assert_eq!(run.poll().reason, Some(StopReason::PullRequestClosed));
    untouched_for(&run, 20);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    run.host.world().now += TimeDelta::days(3);
    assert_eq!(run.poll().reason, Some(StopReason::PullRequestClosed));
}

#[test]
fn check_again_notices_a_merge_or_a_close_at_every_stage_and_nothing_else() {
    for cloud in [false, true] {
        for (state, ended) in [("MERGED", (State::Merged, None)), ("CLOSED", (State::NeedsYou, Some(StopReason::PullRequestClosed)))] {
            for stage in [Stage::Review, Stage::Address, Stage::Merge] {
                let host = if cloud { cloud_host(&github_issue()) } else { FakeHost::new(&github_issue()) };
                let run = Run::start_in(host, false);
                run.to_review();
                match stage {
                    Stage::Address => { run.reviewer(&reviewed(C1, "changes", HIGH)); }
                    Stage::Merge => { run.reviewer(&reviewed(C1, "merge", "[]")); }
                    _ => {}
                }
                let before = run.pipeline();
                assert_eq!(before.stage, stage);
                // Open still: nothing changes, and nothing is sent or pushed.
                let done_so_far = || { let world = run.host.world(); (world.sent.len(), world.pushes.len()) };
                let had_done = done_so_far();
                assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap(), before, "{stage:?}");
                assert_eq!(done_so_far(), had_done);
                run.host.world().pr.as_mut().unwrap().state = state.into();
                let after = act(&run.host, &run.id, Action::Refresh).unwrap();
                assert_eq!((after.state, after.reason), ended, "{stage:?} {state} cloud {cloud}");
                drop(run);
            }
        }
    }
    // Before there is a pull request there is nothing to look at.
    let run = Run::start(&github_issue(), false);
    let working = run.pipeline();
    assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap(), working);
    drop(run);

    // While the author works on a failure it was sent, a look does not put the stop back.
    let run = fixing_ci(FakeHost::new(&github_issue()));
    let working = run.pipeline();
    assert_eq!(act(&run.host, &run.id, Action::Refresh).unwrap(), working);
    run.host.commit(C2);
    assert_eq!(run.answered_turn(&done("Fixed the test.")).stage, Stage::Review);
    assert_eq!(run.host.world().pushes, [C1, C2]);
}

fn a_pull_request_without_an_issue_is_named_by_its_session() {
    let host = FakeHost::new(&github_issue());
    host.world().sessions.get_mut("author").unwrap().issue = None;
    let run = Run::start_in(host, true);
    run.to_review();
    let merged = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(merged.state, State::Merged);
    let notice = engine::phone_notice(&merged, Some("Work"), run.host.now()).unwrap();
    assert_eq!((notice.kind, notice.pull_request.as_str()), (engine::PhoneNoticeKind::Merged, "Work"));
    assert_eq!(engine::phone_notice(&merged, None, run.host.now()).unwrap().pull_request, merged.branch, "the branch, as the pipeline would title it");
}

#[test]
fn issue_pipeline_engine_batch_1() {
    launch_switches_are_independent_and_issue_defaults_respect_project_choices();
    switch_history_names_people_author_sessions_and_other_cli_sessions_and_survives_a_step();
    with_the_switch_off_an_issue_session_ends_reviewed_and_ready_and_nothing_merges();
    a_session_without_an_issue_opens_reviews_and_merges_without_tracker_updates();
    with_the_switch_on_a_clean_pull_request_merges_at_the_reviewed_commit();
    the_projects_merge_method_is_the_one_used();
    an_open_finding_goes_back_to_the_author_and_the_new_head_is_reviewed_before_it_merges();
    an_open_finding_of_medium_or_higher_does_not_merge_even_under_a_verdict_of_merge();
    the_review_rounds_are_capped_and_then_it_is_a_persons();
    a_failing_check_does_not_merge_and_a_rerun_that_passes_does();
    checks_still_running_are_waited_for_and_left_to_a_person_if_they_never_finish();
    a_wait_on_checks_is_stored_in_the_shape_the_issue_page_reads();
    a_wait_on_checks_carries_each_check_the_names_it_waits_on_and_its_clock();
    a_failed_required_check_is_listed_with_the_wait_it_ended_and_a_rerun_starts_a_new_one();
    a_failed_workflow_behind_passing_checks_is_said_by_the_note_not_listed();
    checks_are_carried_while_the_merge_waits_on_them_stops_on_them_or_is_ready();
}

#[test]
fn issue_pipeline_engine_batch_2() {
    a_head_that_moved_after_the_verdict_is_not_merged_until_it_is_reviewed();
    a_head_that_moves_between_the_decision_and_the_merge_is_refused_by_the_pin();
    a_change_in_a_protected_category_is_left_for_a_person();
    anything_the_security_pass_flagged_is_left_for_a_person();
    a_required_security_pass_is_asked_for_once_and_then_it_is_a_persons();
    a_required_security_pass_that_comes_back_clean_merges();
    a_project_that_requires_a_person_never_merges_whatever_the_switch_says();
    a_person_pressing_merge_cannot_merge_what_the_gate_refuses();
    conflicts_and_branch_protection_stop_it_and_github_refusing_is_reported_in_its_words();
    turning_the_switch_off_stops_the_pipeline_before_the_merge();
    the_switch_turned_off_while_the_merge_step_is_reading_github_still_stops_it();
    stopping_while_the_merge_step_is_reading_github_still_stops_it();
    a_stopped_pipeline_does_nothing_until_it_is_resumed();
    work_that_is_not_reported_done_opens_no_pull_request();
    failing_local_checks_open_no_pull_request();
    uncommitted_work_and_an_empty_branch_open_no_pull_request();
}

#[test]
fn issue_pipeline_engine_batch_3() {
    a_pull_request_that_could_not_be_opened_is_tried_again_when_the_author_next_says_done();
    a_push_that_is_refused_is_reported_and_can_be_tried_again();
    a_person_can_take_unreported_work_as_done();
    an_author_who_changes_nothing_in_answer_to_the_review_is_not_reviewed_again();
    a_pull_request_the_session_opened_itself_is_used_and_linked_to_the_issue();
    a_reply_that_is_not_a_verdict_is_asked_for_once_and_never_taken_as_approval();
    a_verdict_on_another_commit_is_not_a_verdict_on_this_one();
    a_reviewer_that_changes_the_checkout_voids_its_review();
    a_commit_pushed_mid_review_is_reviewed_again_in_the_same_round_with_no_person();
    a_commit_pushed_during_the_last_round_does_not_use_up_the_round_limit();
    a_head_that_keeps_moving_is_waited_on_until_still_and_then_left_to_a_person();
    a_branch_that_never_holds_still_is_left_to_a_person();
    a_commit_the_reviewer_pushed_itself_is_not_reviewed_as_the_authors();
    a_commit_made_only_in_the_checkout_while_waiting_is_left_to_a_person();
    the_author_session_is_never_asked_to_review();
    a_deleted_reviewer_is_replaced_by_a_new_one_given_the_whole_brief();
}

#[test]
fn issue_pipeline_engine_batch_4() {
    a_session_that_stops_mid_turn_leaves_the_stage_to_a_person();
    a_linear_issue_is_linked_by_its_key_and_moved_to_review();
    a_merge_made_elsewhere_is_noticed_and_recorded_as_such();
    a_pull_request_closed_without_merging_is_reported();
    a_merge_queue_that_accepts_the_merge_is_waited_for_not_asked_twice();
    a_merge_the_queue_never_completes_is_brought_to_a_person_and_still_noticed_if_it_lands();
    a_merge_github_refused_is_not_put_to_it_again_until_someone_asks_or_the_head_changes();
    a_merge_whose_answer_was_lost_is_settled_from_the_pull_request();
    stop_pressed_while_github_is_merging_does_not_unmerge_the_record();
    a_review_that_passed_is_not_repeated_because_github_could_not_be_read_afterwards();
    an_action_the_pipeline_is_in_no_position_for_is_refused_and_changes_nothing();
    github_being_unreachable_for_a_look_changes_nothing();
    a_pipeline_starts_for_any_session_on_a_branch_of_its_own();
    a_session_from_an_issue_starts_set_to_resolve_and_merge_unless_the_project_says_otherwise();
    a_turn_ending_in_a_session_outside_any_pipeline_does_nothing();
    after_a_restart_a_stage_that_was_in_flight_says_so();
}

#[test]
fn issue_pipeline_engine_batch_5() {
    a_step_that_changes_nothing_writes_and_announces_nothing();
    a_prompt_that_cannot_be_delivered_does_not_use_up_a_review_round();
    a_pipeline_is_stored_in_the_shape_the_issue_page_reads();
    missing_validation_never_becomes_success_with_age_and_no_ci_requires_opt_in();
    queued_workflows_partial_checks_and_pending_reruns_hold_the_pipeline();
    only_the_pipelines_own_branch_is_ever_pushed();
    a_pull_request_that_still_shows_the_old_head_after_a_push_is_given_a_moment();
    a_pull_request_merged_or_closed_by_hand_is_noticed_at_any_stage();
    findings_that_never_reached_the_author_are_sent_again_not_skipped();
    settings_that_cannot_be_read_never_let_a_merge_through();
    the_record_keeps_its_newest_lines();
    in_a_cloud_workspace_a_clean_pull_request_stops_at_ready_to_merge_whatever_the_switch_said();
    a_cloud_pipeline_stops_for_the_same_reasons_as_one_on_this_computer();
    a_cloud_workspace_that_may_not_read_the_checks_stops_at_ready_to_merge_saying_so();
    a_cloud_workspaces_linear_issue_is_moved_to_review_by_a_desktop_and_recorded_once();
    a_cloud_reviewer_reads_the_issue_as_the_session_was_started_with_it();
}

#[test]
fn issue_pipeline_engine_batch_6() {
    a_merge_made_from_the_desktop_is_recorded_as_the_persons_once_the_runtime_reads_it();
    a_desktop_merge_github_has_only_queued_is_waited_for_and_stays_the_persons();
    a_pipeline_waiting_on_checks_holds_a_cloud_workspace_awake_until_they_finish();
    a_wait_on_github_holds_a_cloud_workspace_no_longer_than_its_limit_even_when_github_cannot_be_read();
    a_report_whose_step_the_restart_lost_is_taken_when_the_runtime_wakes_and_an_older_one_is_not();
    a_stages_work_holds_a_cloud_workspace_awake_and_a_look_at_a_parked_pipeline_does_not();
    a_cloud_workspace_that_wakes_picks_its_pipelines_up_where_they_were();
    pr_associations_migrate_only_author_evidence_and_outlive_pipeline_history();
    reviewer_tabs_are_independent_and_reused_after_a_changed_head();
    automatic_head_review_waits_for_idle_clean_current_checkout_and_respects_limits();
    agent_merge_uses_the_gate_without_person_authority();
    failed_local_checks_cannot_be_advanced_to_merge_by_an_agent();
    legacy_separate_reviewer_is_reused_without_migrating_history();
    stop_during_head_review_preparation_sends_no_review();
    a_missing_reviewer_can_be_replaced_when_the_head_moves();
    a_pipeline_whose_author_tab_is_replaced_goes_on_to_review_findings_and_merge();
}

#[test]
fn issue_pipeline_engine_batch_7() {
    the_successor_is_never_a_reviewer_tab_and_a_report_from_another_tab_is_ignored();
    a_pipeline_stuck_on_a_gone_author_moves_on_when_asked_again();
    start_adopt_pr_takes_over_a_pipeline_whose_author_tab_is_gone();
    adopt_pr_corrects_a_successor_terminalx_chose_wrongly();
    adopt_pr_from_the_tab_already_chosen_takes_the_stopped_step_again();
    a_changed_heads_failed_local_checks_survive_polling_and_require_a_pass_for_that_head();
    a_clean_verdict_cannot_override_a_local_failure_reported_during_review();
    conflict_resolution_waits_for_author_then_reviews_and_checks_the_new_head();
    a_resolution_limit_dirty_checkout_and_remote_writer_stop_without_push();
    a_conflict_github_finds_and_git_does_not_is_resolved_not_left_to_a_person();
    conflicts_are_watched_before_a_pull_request_exists();
    local_checks_are_run_by_terminalx_again_for_each_head_and_policy_change();
    failed_local_command_does_not_merge_even_with_successful_hosted_checks();
    host_startup_blockers_escalate_author_work_without_a_pr_or_changed_tab_metadata();
    host_incident_admits_no_new_local_check_even_with_successful_ci();
    a_check_finishing_during_an_incident_requires_a_fresh_retry();
}

#[test]
fn issue_pipeline_engine_batch_8() {
    pending_recorders_survive_restart_without_certifying_or_repeating_a_check();
    a_successful_observer_cannot_certify_a_still_pending_recorder();
    pending_validation_owns_the_checkout_even_when_policy_is_disabled_or_a_check_is_cached();
    interrupted_recorder_details_survive_polling_and_restart_without_duplicate_alerts();
    fresh_health_does_not_release_a_pending_recorder_or_accept_its_late_result();
    a_real_check_failure_is_not_erased_by_incident_recovery();
    local_checks_merge_past_a_red_check_only_where_nothing_requires_one();
    a_successful_check_on_an_old_head_does_not_certify_the_final_head();
    local_checks_wait_for_an_active_author_then_resume_on_the_next_poll();
    a_resolver_never_runs_beside_a_reviewer_or_discards_its_security_findings();
    an_author_handoff_requires_an_idle_resumed_pipeline_and_preserves_review_evidence();
    a_continuation_persists_its_explicit_merge_choice_without_merging();
    resolver_termination_releases_a_stopped_pipelines_checkout();
    all_off_continuation_revokes_both_permissions_and_hands_over_the_existing_pipeline();
    all_off_continuation_does_not_create_a_pipeline_and_read_errors_are_not_absence();
    all_off_continuation_preserves_a_merged_pipeline_even_after_workspace_cleanup();
    refused_continuation_still_revokes_explicit_off_permissions();
}

#[test]
fn issue_pipeline_engine_batch_9() {
    a_merge_made_elsewhere_stops_the_idle_reviewer_and_author_and_a_later_reply_changes_nothing();
    a_conversation_still_in_a_turn_when_the_pipeline_ends_is_told_and_stopped_once_the_turn_ends();
    stopping_a_pipeline_releases_its_reviewer_and_leaves_the_authors_work_alone();
    a_pull_request_closed_without_merging_releases_its_conversations_once();
    a_reviewer_still_running_its_checks_is_waited_for_and_then_asked_once_for_its_verdict();
    a_reviewer_that_still_gives_no_verdict_once_its_time_ran_out_is_left_to_a_person();
    a_reviewer_reminded_of_its_verdict_may_answer_that_its_checks_are_still_running();
    a_reviewer_waiting_on_its_own_checks_holds_a_cloud_workspace_awake();
    a_review_by_reading_alone_does_not_merge_a_project_without_ci_by_itself();
    checks_that_failed_for_the_reviewer_are_a_persons_to_judge_whatever_its_verdict();
    an_author_in_a_turn_when_its_pull_request_merges_is_left_to_finish_and_never_told_to_stop();
    an_overdue_verdict_that_cannot_be_asked_for_is_left_to_a_person();
    a_message_to_an_author_that_is_not_done_puts_a_github_issues_pipeline_to_work_at_once();
    a_message_to_an_author_that_is_not_done_puts_a_linear_issues_pipeline_to_work_at_once();
    an_answered_turn_that_ends_not_done_stops_for_a_person_again();
    a_message_to_the_author_does_not_clear_a_required_review();
}

#[test]
fn issue_pipeline_engine_batch_10() {
    only_the_authors_answer_to_a_stop_of_its_own_puts_the_pipeline_back_to_work();
    a_pull_request_that_could_not_be_opened_is_working_once_its_author_is_answered();
    conflicts_answered_by_a_person_are_left_to_the_authors_turn_not_put_back_by_the_poller();
    a_message_sent_while_the_author_works_answers_the_stop_its_turn_ends_on();
    an_answered_turn_cut_short_or_lost_to_a_restart_is_a_persons_again();
    a_resolver_that_stops_short_of_its_merge_commit_has_its_unfinished_merge_aborted();
    a_merge_the_pipeline_did_not_ask_for_is_left_as_it_is();
    a_merge_a_person_may_be_looking_at_or_git_will_not_undo_is_left_as_it_is();
    a_resolver_whose_agent_went_mid_merge_has_the_merge_aborted();
    a_pull_request_merged_or_closed_while_the_resolver_works_stops_it_at_once_and_its_merge_is_aborted_when_its_turn_ends();
    a_resolver_found_idle_when_its_pull_request_merges_has_its_merge_aborted_at_once();
    a_resolver_turn_cut_short_after_the_merge_leaves_the_pipeline_merged();
    a_poll_while_the_resolver_works_on_an_open_pull_request_changes_nothing();
    a_resolver_that_ends_its_turn_to_wait_for_its_own_checks_is_judged_on_the_turn_they_wake();
    a_resolver_that_ends_its_turn_without_a_report_and_nothing_running_is_asked_once_more();
    a_resolver_still_waiting_after_its_time_is_asked_for_its_report_and_then_left_to_a_person();
}

#[test]
fn issue_pipeline_engine_batch_11() {
    stopping_a_pipeline_whose_resolver_waits_on_its_checks_hands_over_the_checkout();
    carrying_on_from_a_failed_resolution_compares_the_head_with_the_base_before_pushing();
    carrying_on_from_an_aborted_resolution_resolves_a_conflict_only_github_finds();
    existing_session_start_is_idempotent_and_sends_the_brief_once();
    adoption_waits_for_idle_and_reviews_the_same_pr_without_push_or_history_changes();
    adoption_refuses_unmatched_or_dirty_work_without_creating_a_pipeline();
    adoption_preserves_person_only_merge_and_existing_author_ownership();
    adoption_is_initialized_before_completion_events_and_polling_can_see_it();
    adoption_association_failure_does_not_publish_a_work_pipeline();
    adoption_does_not_overwrite_a_stopped_pipeline();
    adopted_fork_identity_reaches_resolution_detection_and_the_push();
    closed_or_terminal_recovery_resolvers_release_author_admission_without_reminders();
    restart_replaces_the_resolver_and_ignores_late_events_even_at_round_limits();
    advance_accepts_a_remotely_resolved_head_and_requires_a_fresh_review();
    remote_advance_preserves_process_ownership_local_changes_and_failed_check_gates();
    handover_preserves_a_live_resolvers_checkout_ownership();
}

#[test]
fn issue_pipeline_engine_batch_12() {
    stopped_resolution_can_be_restarted_explicitly_with_automation_disabled();
    an_unconfirmed_resolver_exit_keeps_its_reservation_and_identity();
    a_closed_resolver_restarts_its_pinned_merge_without_discarding_manual_edits();
    restart_without_resolver_identity_retains_the_reservation();
    remote_advance_and_recovery_keep_reservations_without_resolver_identity();
    restart_can_retry_delivery_without_losing_the_preserved_merge();
    a_clean_merge_of_main_after_the_final_review_carries_the_verdict_and_merges();
    a_merge_of_main_that_resolved_a_conflict_gets_a_light_check_that_is_not_a_round();
    a_light_check_that_finds_a_bad_resolution_stops_on_what_it_found();
    a_light_check_with_rounds_left_sends_its_findings_to_the_author();
    a_real_commit_after_the_final_review_still_needs_a_review_and_says_so();
    with_rounds_left_a_real_commit_gets_a_full_round_and_a_clean_merge_spends_none();
    a_carried_verdict_keeps_the_security_pass_rule();
    a_conflict_the_pipelines_resolver_merged_after_the_final_review_gets_the_light_check();
    a_stale_base_ref_does_not_count_the_bases_own_changes_against_a_carry();
    a_comparison_that_cannot_be_made_is_said_as_the_reason_not_new_work();
}

#[test]
fn issue_pipeline_engine_batch_13() {
    agent_resolver_actions_cannot_grant_more_automation();
    agent_resolver_restart_within_limits_consumes_a_resolution();
    signed_out_resolver_retry_restores_ownership_before_delivery();
    resolver_retry_does_not_reclaim_a_changed_checkout_or_stopped_pipeline();
    a_phone_is_told_once_that_checks_failed_and_once_that_it_merged();
    a_pull_request_without_an_issue_is_named_by_its_session();
}

#[test]
fn issue_pipeline_engine_batch_14() {
    a_ci_fix_a_person_asked_for_is_pushed_once_and_its_head_reviewed();
    a_ci_fix_that_is_not_reported_done_or_changes_nothing_is_not_pushed();
    an_author_turn_nobody_asked_for_at_the_merge_stage_pushes_nothing();
    a_ci_fix_that_edits_a_protected_path_is_never_pushed();
    a_ci_fix_keeps_to_the_projects_protected_paths_and_workflows_are_always_protected();
    a_ci_fix_the_author_pushed_itself_is_reviewed_and_not_pushed_again();
    a_ci_fix_is_not_pushed_once_the_pipeline_or_its_pull_request_ended();
    a_ci_fix_is_pushed_only_from_the_pipelines_branch_with_everything_committed();
    a_refused_ci_fix_push_says_so_and_is_never_forced_or_repeated_unasked();
    a_ci_fix_past_the_review_limit_is_pushed_and_left_for_a_person_to_have_reviewed();
}

/// The same cases `needsPerson` in `packages/portable` is checked against.
#[test]
fn needs_person_agrees_with_the_shared_cases() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../packages/portable/src/pipelineNeedsPersonCases.json")).unwrap();
    assert!(!cases.is_empty());
    let home = Run::start(&github_issue(), false);
    let mut seen = BTreeSet::new();
    for case in &cases {
        let (name, shared) = (case["name"].as_str().unwrap(), &case["pipeline"]);
        let expected = case["needsPerson"].as_bool().unwrap();
        // A state this build does not know is one it cannot hold: it needs nobody.
        let Ok(state) = serde_json::from_value::<State>(shared["state"].clone()) else {
            assert!(!expected, "{name}");
            continue;
        };
        seen.insert(shared["state"].as_str().unwrap().to_string());
        let mut pipeline = home.pipeline();
        pipeline.state = state;
        // The cases name a reason by its kind alone; the ones with more to them are not told apart by the rule.
        pipeline.reason = shared["reason"]["kind"].as_str().map(|kind| match kind {
            "pullRequestClosed" => StopReason::PullRequestClosed,
            _ => serde_json::from_value(serde_json::json!({ "kind": kind })).unwrap_or(StopReason::ChecksFailed { names: vec!["test".into()] }),
        });
        assert_eq!(super::needs_person(&pipeline), expected, "{name}");
    }
    assert_eq!(seen.len(), 6, "every state has a case: {seen:?}");
}

/// A Jira issue's session gets no pipeline through any way one starts: a
/// start, a continuation with switches on, or an attach that adopts a pull request.
#[test]
fn a_jira_issues_session_never_gets_a_pipeline() {
    let _home = crate::store::temp_home();
    let jira = IssueRef { provider: "jira".into(), id: "ENG-42".into(), identifier: "ENG-42".into(), title: "Fix login timeout".into(), url: "https://acme.atlassian.net/browse/ENG-42".into() };
    let host = FakeHost::new(&jira);
    let said = |result: Result<Pipeline>| result.unwrap_err().to_string();
    assert_eq!(said(start(&host, "author", "t1", Some(true), None)), engine::JIRA_NO_PIPELINE);
    assert_eq!(said(engine::start_with_switches(&host, "author", "t1", super::Switches { resolve_conflicts: Some(true), ..Default::default() }, None, &super::SwitchActor::Person)), engine::JIRA_NO_PIPELINE);
    let on = super::LaunchOptions { auto_merge: true, resolve_conflicts: true, ..Default::default() };
    assert_eq!(engine::continue_launch(&host, "author", "t1", &on).unwrap_err().to_string(), engine::JIRA_NO_PIPELINE);
    for adopt in [false, true] {
        assert_eq!(said(engine::start_existing(&host, "author", "t1", None, None, adopt, super::SwitchActor::Person)), engine::JIRA_NO_PIPELINE, "adopt {adopt}");
    }
    // Nothing to continue with every switch off, as for any session.
    assert!(engine::continue_launch(&host, "author", "t1", &super::LaunchOptions::default()).unwrap().is_none());
    assert!(store::list().unwrap().is_empty());
    // The same session on a GitHub issue still gets one.
    let github = FakeHost::new(&github_issue());
    assert!(start(&github, "author", "t1", Some(false), None).is_ok());
}

#[path = "small_findings_tests.rs"]
mod small_findings;
#[path = "waiting_tests.rs"]
mod waiting;
#[path = "trial_tests.rs"]
mod trial;

#[path = "next_pr_tests.rs"]
mod next_pr;
#[path = "one_run_tests.rs"]
mod one_run;

#[path = "ci_fix_tests.rs"]
mod ci_fix;

#[path = "ticket_tests.rs"]
mod ticket;

#[path = "triage_tests.rs"]
mod triage;

#[path = "restart_tests.rs"]
mod restart;

// ---- on by default in the chat box -----------------------------------------

/// A session with no issue, whose run is there because automation is on by default.
fn standing_by() -> Run {
    use super::{Switches, SwitchActor};
    let host = FakeHost::new(&github_issue());
    host.world().sessions.values_mut().for_each(|session| session.issue = None);
    let home = crate::store::temp_home();
    let switches = Switches { auto_merge: Some(true), resolve_conflicts: Some(true), standby: true, ..Default::default() };
    let pipeline = engine::start_with_switches(&host, "author", "t1", switches, None, &SwitchActor::Person).unwrap();
    assert!(pipeline.standby && pipeline.auto_merge && pipeline.resolve_conflicts);
    host.world().workspace.ahead_of_base = 0;
    Run { _home: home, host, id: pipeline.id }
}

#[test]
fn a_run_on_by_default_lets_a_question_be_a_question() {
    let run = standing_by();
    let asked = run.host.prompts_to("author").len();
    // With no status block, with one that says done, with one that says blocked, and with uncommitted files.
    for message in ["It parses the time.", &done("Explained the parser."), "Which file?\n\n```terminalx-status\n{\"status\": \"blocked\", \"reason\": \"Which file do you mean?\"}\n```"] {
        let pipeline = run.author(message);
        assert_eq!((pipeline.stage, pipeline.state), (Stage::Work, State::Working), "{message}");
        assert!(pipeline.standby && pipeline.reason.is_none());
    }
    run.host.world().workspace.dirty = vec!["src/time.rs".into()];
    let pipeline = run.author(&done("Tried something."));
    assert!(pipeline.standby && pipeline.state == State::Working && pipeline.note.unwrap().contains("not committed"));
    assert_eq!(run.host.prompts_to("author").len(), asked, "it is not reminded of a status block");
    assert!(!engine::waits_on_pull_request(&run.pipeline()), "nothing holds its session from being archived");
}

/// The same on a branch that had commits when the run started: an old session, or one with work half done.
fn standing_by_with_commits() -> Run {
    let run = standing_by();
    run.host.world().workspace.ahead_of_base = 2;
    run
}

#[test]
fn a_question_on_a_branch_with_earlier_commits_opens_nothing() {
    let run = standing_by_with_commits();
    let pipeline = run.author(&done("Explained the parser."));
    assert_eq!((pipeline.stage, pipeline.state, pipeline.standby), (Stage::Work, State::Working, true));
    assert!(pipeline.note.unwrap().contains("commits from before") && run.host.world().pushes.is_empty());
    // Asked for by the person, those commits go.
    let asked = "Here it comes.\n\n```terminalx-status\n{\"status\": \"done\", \"checks\": \"passed\", \"summary\": \"Pads.\", \"pullRequest\": true}\n```";
    assert_eq!(run.author(asked).stage, Stage::Review);
}

/// A run somebody asked for by name, in a session with no issue.
fn asked_for_without_an_issue() -> Run {
    let host = FakeHost::new(&github_issue());
    host.world().sessions.values_mut().for_each(|session| session.issue = None);
    let run = Run::start_in(host, true);
    assert!(!run.pipeline().standby);
    run
}

#[test]
fn an_author_that_finishes_without_a_commit_leaves_the_run_waiting_quietly() {
    let run = asked_for_without_an_issue();
    run.host.world().workspace.ahead_of_base = 0;
    let quiet = run.author(&done("Reviewed the pull request; nothing to change here."));
    assert_eq!((quiet.stage, quiet.state, quiet.standby, quiet.reason.clone()), (Stage::Work, State::Working, true, None), "{:?}", quiet.note);
    assert!(quiet.auto_merge, "its switches are the ones it was started with");
    assert!(!engine::waits_on_pull_request(&quiet) && !super::needs_person(&quiet));
    assert!(engine::leaves_its_issue(&quiet, false), "it keeps nothing from being started again");
    assert!(run.host.world().pushes.is_empty() && run.host.world().pr.is_none());
    let told = quiet.events.iter().filter(|event| event.message.contains("without a commit")).count();
    assert_eq!((told, quiet.events.iter().filter(|event| event.kind == "needsYou").count()), (1, 0));

    // Answers that finish no work are answers: nobody is reminded and nothing is said twice.
    let prompts = run.host.prompts_to("author").len();
    for reply in ["It is the third one.", &done("Explained it."), "```terminalx-status\n{\"status\": \"blocked\", \"reason\": \"Which one?\"}\n```"] {
        let still = run.author(reply);
        assert!(still.standby && still.state == State::Working, "{reply}");
        assert_eq!(still.events.iter().filter(|event| event.message.contains("without a commit")).count(), 1);
    }
    assert_eq!(run.host.prompts_to("author").len(), prompts);

    // A commit after that is work, and the run somebody asked for carries it, though Auto PR is off by default here.
    run.host.world().settings.auto_merge = Some(false);
    run.host.world().settings.resolve_conflicts = Some(false);
    run.host.world().workspace.ahead_of_base = 1;
    run.host.commit(C2);
    let reviewing = run.author(&done("Pads the minutes."));
    assert_eq!((reviewing.stage, reviewing.standby, reviewing.auto_merge), (Stage::Review, false, true), "{:?}", reviewing.note);
}

#[test]
fn a_run_an_older_build_stopped_for_an_empty_branch_goes_quiet_at_the_authors_next_reply() {
    let run = asked_for_without_an_issue();
    run.host.world().workspace.ahead_of_base = 0;
    // A person who asks for the pull request themselves is told why there is none.
    let stopped = act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!((stopped.stage, stopped.reason), (Stage::PullRequest, Some(StopReason::NothingToReview)));
    let quiet = run.author("There was nothing to change.");
    assert_eq!((quiet.stage, quiet.state, quiet.standby, quiet.reason), (Stage::Work, State::Working, true, None));
}

#[test]
fn a_checkout_of_somebody_elses_commit_is_no_missing_branch() {
    let run = asked_for_without_an_issue();
    {
        let mut world = run.host.world();
        world.workspace.branch = None;
        world.workspace.ahead_of_base = 3;
        world.visiting = true;
    }
    let quiet = run.author(&done("Reviewed the pull request."));
    assert_eq!((quiet.stage, quiet.state, quiet.standby, quiet.reason), (Stage::Work, State::Working, true, None));
    assert!(run.host.world().pushes.is_empty());

    // Commits made there are on no branch: said with the way back, and nothing is pushed.
    drop(run);
    let run = asked_for_without_an_issue();
    run.host.world().workspace.branch = None;
    let stopped = run.author(&done("Fixed it."));
    assert_eq!((stopped.stage, stopped.state), (Stage::PullRequest, State::NeedsYou));
    let note = stopped.note.unwrap();
    assert!(note.contains("on no branch") && note.contains("raccoon/433-open-a-pull-request") && note.contains("Try again"), "{note}");
    assert!(run.host.world().pushes.is_empty());
}

#[test]
fn an_answer_of_github_that_broke_off_is_asked_for_again_with_growing_pauses() {
    const BROKEN: &str = "unexpected end of JSON input";
    let run = asked_for_without_an_issue();
    run.host.world().pr_errors = [BROKEN, "HTTP 502: Bad Gateway (https://api.github.com/graphql)"].map(String::from).into();
    let reviewing = run.author(&done("Done."));
    assert_eq!((reviewing.stage, reviewing.state), (Stage::Review, State::Working), "{:?}", reviewing.note);
    let waits = run.host.world().waits.clone();
    assert!(waits.len() == 2 && waits[0] < waits[1], "{waits:?}");
    let sent = |run: &Run| { let world = run.host.world(); (world.pushes.len(), world.created.len()) };
    assert_eq!(sent(&run), (1, 1));

    // The pull request was opened and only the answer was lost: it is found, and no second one is opened.
    drop(run);
    let run = asked_for_without_an_issue();
    run.host.world().lost_create = Some(BROKEN.into());
    let reviewing = run.author(&done("Done."));
    assert_eq!((reviewing.stage, sent(&run)), (Stage::Review, (1, 1)), "{:?}", reviewing.note);

    // It ends: what failed, that it was tried, and what to press.
    drop(run);
    let run = asked_for_without_an_issue();
    run.host.world().pr_errors = std::iter::repeat_n(BROKEN.to_string(), 40).collect();
    let failed = run.author(&done("Done."));
    assert_eq!((failed.stage, failed.state), (Stage::PullRequest, State::NeedsYou));
    let note = failed.note.unwrap();
    assert!(note.contains(BROKEN) && note.contains("tried") && note.contains("Try again"), "{note}");
    let waits = run.host.world().waits.clone();
    assert!((3..=6).contains(&waits.len()) && waits.windows(2).all(|pair| pair[0] < pair[1]) && waits.iter().sum::<u64>() <= 120, "{waits:?}");

    // What is no broken answer is said at once, as before.
    drop(run);
    let run = asked_for_without_an_issue();
    run.host.world().pr_errors = ["HTTP 403: Resource not accessible by integration".to_string()].into();
    assert_eq!(run.author(&done("Done.")).state, State::NeedsYou);
    assert!(run.host.world().waits.is_empty());
}

#[test]
fn nothing_acts_on_a_run_that_is_only_on_by_default() {
    let run = standing_by_with_commits();
    let asked = run.host.world().sent.len();
    let still = |what: &str| {
        let pipeline = run.pipeline();
        assert_eq!((pipeline.stage, pipeline.state, pipeline.standby, pipeline.reason), (Stage::Work, State::Working, true, None), "{what}");
        let world = run.host.world();
        assert!(world.sent.len() == asked && world.pushes.is_empty() && world.resolvers == 0, "{what}");
    };
    // The poller, over a conflict and over files the person has open.
    run.host.world().conflict = true;
    run.poll();
    still("a conflict with the base");
    run.host.world().workspace.dirty = vec!["src/time.rs".into()];
    run.poll();
    still("uncommitted files");
    turn_failed(&run.host, "author", "t1", super::engine::turn_failure(true));
    still("a turn the person stopped");
    run.host.world().holding.insert(key(&run.pipeline().author));
    engine::message_held(&run.host, "author", "t1", "Its terminal asks something");
    still("a held message");
    recover(&run.host);
    still("a restart");
    engine::resume(&run.host, &[("author".into(), "t1".into())]);
    still("a restart of a cloud workspace");
}

#[test]
fn a_reply_that_shows_the_instructions_were_lost_has_the_next_message_carry_them() {
    use super::{Switches, SwitchActor};
    let run = standing_by();
    let again = |tab: &str| engine::start_with_switches(&run.host, "author", tab, Switches { auto_merge: Some(false), standby: true, ..Default::default() }, None, &SwitchActor::Person).unwrap();
    let told = |pipeline: &Pipeline| pipeline.told.clone();
    assert_eq!(told(&run.author(&done("Told."))), ["t1"]);
    assert!(run.author("It parses the time.").told.is_empty());
    let once_more = again("t1");
    assert!(told(&once_more) == ["t1"] && once_more.auto_merge, "its switches are left alone");
    // Another tab of the session: the work is where the person writes, unless the first is still at it.
    let mut second = run.host.world().sessions["author"].tabs[0].clone();
    second.id = "t2".into();
    run.host.world().sessions.get_mut("author").unwrap().tabs.push(second);
    run.host.agent(&once_more.author, true);
    assert_eq!(again("t2").author.tab_id, "t1");
    run.host.agent(&once_more.author, false);
    assert_eq!(again("t2").author.tab_id, "t2");
    // Back and forth, each has been told.
    let back = again("t1");
    assert_eq!((back.author.tab_id.as_str(), told(&back)), ("t1", vec!["t1".to_string(), "t2".into()]));
    again("t2");
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    turn_completed(&run.host, "author", "t2", Some(&done("Pads the minutes.")));
    assert_eq!(run.pipeline().stage, Stage::Review);
    // A run at work is nobody's to stand by with.
    assert_eq!(again("t1").author.tab_id, "t2");
}

#[test]
fn new_work_whose_author_was_never_told_is_asked_about_once() {
    let run = standing_by();
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    // The first message left before the run had started: nobody may write here again.
    assert!(run.author("Fixed and committed.").standby);
    assert_eq!(run.host.prompts_to("author"), [super::prompts::standby_brief()]);
    assert!(run.author("It is fixed.").standby);
    assert_eq!(run.host.prompts_to("author").len(), 1, "once");
    assert_eq!(run.author(&done("Pads the minutes.")).stage, Stage::Review);
}

/// Asked for by nobody: the session's next message is what starts it.
fn by_default(host: &FakeHost, session: &str, tab: &str) -> Result<Pipeline> {
    use super::{Switches, SwitchActor};
    engine::start_with_switches(host, session, tab, Switches { auto_merge: Some(true), resolve_conflicts: Some(true), standby: true, ..Default::default() }, None, &SwitchActor::Person)
}

/// A second session in the author's checkout, as a copy of its chat is. Both
/// are on record: a waiting run whose session is not is cleared away.
fn beside_the_author(host: &FakeHost) {
    let mut world = host.world();
    let mut beside = world.sessions["author"].clone();
    beside.id = "beside".into();
    world.sessions.insert("beside".into(), beside);
    let both: Vec<SessionEntry> = world.sessions.values().cloned().collect();
    crate::store::index::update(|sessions| { *sessions = both; Ok(()) }).unwrap();
}

#[test]
fn a_run_on_by_default_does_not_start_on_a_branch_another_run_carries() {
    use super::{Switches, SwitchActor};
    let host = FakeHost::new(&github_issue());
    let _home = crate::store::temp_home();
    beside_the_author(&host);
    let asked_for = engine::start_with_switches(&host, "author", "t1", Switches::default(), None, &SwitchActor::Person).unwrap();
    let refused = by_default(&host, "beside", "t1").unwrap_err().to_string();
    assert!(refused.contains("Another Autopilot run"), "{refused}");
    assert_eq!(super::store::list().unwrap(), std::slice::from_ref(&asked_for));
    // Nobody carries it any more: stopped, its pull request closed, or its session deleted.
    let free = |what: &str| {
        let next = SessionEntry { id: what.into(), ..host.world().sessions["beside"].clone() };
        host.world().sessions.insert(what.into(), next);
        assert!(by_default(&host, what, "t1").unwrap_or_else(|error| panic!("{what}: {error:#}")).standby);
    };
    store::set_switches(&asked_for.id, |pipeline| pipeline.stopped = true).unwrap();
    free("stopped");
    store::set_switches(&asked_for.id, |pipeline| pipeline.stopped = false).unwrap();
    let mut held = store::get(&asked_for.id).unwrap();
    (held.state, held.reason) = (State::NeedsYou, Some(StopReason::PullRequestClosed));
    store::commit(&mut held).unwrap();
    free("closed");
    (held.state, held.reason) = (State::Working, None);
    store::commit(&mut held).unwrap();
    assert!(by_default(&host, "beside", "t1").is_err());
    host.world().sessions.remove("author");
    free("deleted");
}

/// The other one started while this one waited, and is not held up by it.
#[test]
fn a_run_on_by_default_does_not_go_ahead_on_a_branch_another_run_carries_by_now() {
    use super::{Switches, SwitchActor};
    let run = standing_by();
    beside_the_author(&run.host);
    let asked_for = engine::start_with_switches(&run.host, "beside", "t1", Switches::default(), None, &SwitchActor::Person).unwrap();
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    let waits = run.author(&done("Pads the minutes."));
    assert!(waits.standby && waits.state == State::Working && run.host.world().pushes.is_empty());
    assert!(waits.note.as_ref().unwrap().contains("Another Autopilot run"), "{:?}", waits.note);
    // It is over: the next report goes ahead.
    super::store::set_switches(&asked_for.id, |pipeline| pipeline.stopped = true).unwrap();
    assert_eq!(run.author(&done("Pads the minutes.")).stage, Stage::Review);
}

/// One checkout under two projects: a repository added by its folder and by a
/// worktree of it. Asked at the start, and again before it goes ahead.
#[test]
fn a_checkout_is_the_same_whatever_project_its_session_belongs_to() {
    use super::{Switches, SwitchActor};
    let other_project = |host: &FakeHost| host.world().sessions.get_mut("beside").unwrap().project_path = "/worktree-of-repo".into();
    let host = FakeHost::new(&github_issue());
    let home = crate::store::temp_home();
    beside_the_author(&host);
    other_project(&host);
    engine::start_with_switches(&host, "author", "t1", Switches::default(), None, &SwitchActor::Person).unwrap();
    let refused = by_default(&host, "beside", "t1").map(|run| run.branch);
    assert!(refused.as_ref().is_err_and(|error| error.to_string().contains("Another Autopilot run")), "{refused:?}");
    drop(home);

    let run = standing_by();
    beside_the_author(&run.host);
    other_project(&run.host);
    engine::start_with_switches(&run.host, "beside", "t1", Switches::default(), None, &SwitchActor::Person).unwrap();
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    let waits = run.author(&done("Pads the minutes."));
    assert!(waits.standby && run.host.world().pushes.is_empty() && waits.note.as_ref().unwrap().contains("Another Autopilot run"), "{:?}", waits.note);
}

/// Two that nobody asked for wait side by side. The first with finished work goes ahead.
#[test]
fn of_two_runs_on_by_default_the_first_with_finished_work_takes_the_branch() {
    let run = standing_by();
    beside_the_author(&run.host);
    let other = by_default(&run.host, "beside", "t1").unwrap();
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    assert_eq!(run.author(&done("Pads the minutes.")).stage, Stage::Review);
    engine::turn_completed(&run.host, "beside", "t1", Some(&done("Pads them too.")));
    let other = super::store::get(&other.id).unwrap();
    assert!(other.standby && other.pr.is_none(), "{:?}", other.note);
}

/// An automation with Autopilot off opens no pull request, and a message
/// typed in its session changes nothing about that.
#[test]
fn a_run_on_by_default_does_not_start_in_an_automations_session() {
    let host = FakeHost::new(&github_issue());
    let _home = crate::store::temp_home();
    let turned = |on: Option<bool>| {
        let mut world = host.world();
        let session = world.sessions.get_mut("author").unwrap();
        session.automation = Some(crate::store::index::AutomationRef { id: "a".into(), name: "Tickets".into(), run_id: "r".into(), run_number: 1 });
        session.auto_pr.on = on;
    };
    turned(None);
    let refused = by_default(&host, "author", "t1").unwrap_err().to_string();
    assert_eq!(refused, "This session's automation says what happens to its work.");
    assert!(super::store::list().unwrap().is_empty());
    // Unless a person turned it on there.
    turned(Some(true));
    assert!(by_default(&host, "author", "t1").unwrap().standby);
}

#[test]
fn an_answer_is_not_finished_work_even_where_there_is_some() {
    let run = standing_by();
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    let answered = "It pads.\n\n```terminalx-status\n{\"status\": \"answered\"}\n```";
    assert_eq!((run.author(answered).standby, run.host.prompts_to("author").len()), (true, 0));
    // Nor does it stop a run at work, or have it remind the author.
    let started = engine::start_with_switches(&run.host, "author", "t1", super::Switches::default(), None, &super::SwitchActor::Person).unwrap();
    assert!(!started.standby);
    let still = run.author(answered);
    assert_eq!((still.stage, still.state, still.reminded), (Stage::Work, State::Working, false));
}

#[test]
fn a_run_someone_asks_for_is_no_longer_on_standby() {
    use super::{Switches, SwitchActor};
    // From the Branch tab, by an agent, and by "Open pull request now".
    let run = standing_by_with_commits();
    let started = engine::start_with_switches(&run.host, "author", "t1", Switches { auto_merge: Some(false), ..Default::default() }, None, &SwitchActor::Person).unwrap();
    assert!(!started.standby && !started.auto_merge && engine::waits_on_pull_request(&started));
    assert_eq!(run.author("No block.").state, State::Working);
    assert_eq!(run.host.prompts_to("author").len(), 1, "it is reminded, as any run is");
    drop(run);

    let run = standing_by_with_commits();
    let agent = SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t1".into()) };
    assert!(!engine::start_existing(&run.host, "author", "t1", None, None, false, agent).unwrap().standby);
    drop(run);

    let run = standing_by_with_commits();
    let pipeline = engine::act(&run.host, &run.id, engine::Action::Advance).unwrap();
    assert_eq!((pipeline.stage, pipeline.standby), (Stage::Review, false));
}

#[test]
fn a_run_on_standby_goes_with_its_session() {
    use crate::store::index;
    let run = standing_by();
    index::save(&[session("kept", None)]).unwrap();
    let first = run.pipeline();
    let other = |id: &str, author: &str, standby: bool| {
        let mut pipeline = first.clone();
        pipeline.id = id.into();
        pipeline.author.session_id = author.into();
        pipeline.standby = standby;
        pipeline
    };
    store::insert(&other("at-work", "gone", false)).unwrap();
    store::insert(&other("waiting", "kept", true)).unwrap();
    let ids: Vec<String> = store::list().unwrap().into_iter().map(|pipeline| pipeline.id).collect();
    assert_eq!(ids, ["at-work", "waiting"], "the first one's session is gone, and one at work is never dropped");

    // Past the limit the oldest go, but for those where a person turned something off.
    let mut quiet = other("no-merge", "kept", true);
    quiet.auto_merge = false;
    quiet.modified = "2026-01-01".into();
    store::insert(&quiet).unwrap();
    let mut stopped = other("stopped", "kept", true);
    stopped.stopped = true;
    store::insert(&stopped).unwrap();
    for n in 0..202 {
        let mut one = other(&format!("w{n:03}"), "kept", true);
        one.modified = format!("2027-01-01T00:00:00.{n:03}Z");
        store::insert(&one).unwrap();
    }
    let ids: Vec<String> = store::list().unwrap().into_iter().map(|pipeline| pipeline.id).collect();
    let there = |id: &str| ids.iter().any(|kept| kept == id);
    assert!(there("no-merge") && there("stopped") && there("w201") && !there("waiting") && !there("w000"), "{}", ids.len());
}

#[test]
fn a_run_on_by_default_goes_ahead_with_the_first_finished_commit() {
    let run = standing_by();
    run.author("Reading the code first.");
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    // Committed, and not said to be done: the work goes on.
    assert!(run.author("Half of it is committed.").standby);
    let pipeline = run.author(&done("Pads the minutes."));
    assert_eq!((pipeline.stage, pipeline.state, pipeline.standby), (Stage::Review, State::Working, false), "{:?}", pipeline.note);
    assert!(pipeline.pr.is_some() && engine::waits_on_pull_request(&pipeline));
}

#[test]
fn what_the_project_or_the_session_says_now_goes_before_what_the_run_started_with() {
    let finished = |change: &dyn Fn(&Run)| {
        let run = standing_by();
        change(&run);
        run.host.world().workspace.ahead_of_base = 1;
        run.host.world().workspace.head = C2.into();
        let pipeline = run.author(&done("Pads the minutes."));
        let pushed = !run.host.world().pushes.is_empty();
        (pipeline, pushed)
    };
    let (off, pushed) = finished(&|run| run.host.world().settings.enabled = false);
    assert!(off.standby && !pushed && off.note.unwrap().contains("off for this project"));
    let choose = |run: &Run, choice| run.host.world().sessions.get_mut("author").unwrap().auto_pr = choice;
    let (off, pushed) = finished(&|run| choose(run, super::auto_pr::Choice { on: Some(false), ..Default::default() }));
    assert!(off.standby && !pushed);
    // Merging turned off for the project, or for the session: reviewed, and left to a person.
    for change in [&(|run: &Run| run.host.world().settings.auto_merge = Some(false)) as &dyn Fn(&Run), &|run| choose(run, super::auto_pr::Choice { auto_merge: Some(false), ..Default::default() })] {
        let (pipeline, _) = finished(change);
        assert_eq!((pipeline.stage, pipeline.auto_merge, pipeline.resolve_conflicts), (Stage::Review, false, true));
    }
    let (trial, _) = finished(&|run| run.host.world().settings.trial = Some(true));
    assert!(super::in_trial(&trial) && !trial.auto_merge && trial.stage == Stage::Review);
    // Turned on since: the run was started without it, and a person switches that on the run.
    let run = standing_by();
    store::set_switches(&run.id, |pipeline| pipeline.auto_merge = false).unwrap();
    run.host.world().workspace.ahead_of_base = 1;
    run.host.world().workspace.head = C2.into();
    assert!(!run.author(&done("Pads the minutes.")).auto_merge);
}

#[test]
fn a_waiting_run_is_held_to_what_holds_now_whoever_has_it_go_ahead() {
    use super::{Switches, SwitchActor};
    let agent = || SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t1".into()) };
    let by_hand = |run: &Run| engine::act(&run.host, &run.id, engine::Action::Advance).unwrap();
    let by_name = |run: &Run| engine::start_existing(&run.host, "author", "t1", None, None, false, agent()).unwrap();
    let from_the_branch_tab = |run: &Run| engine::start_with_switches(&run.host, "author", "t1", Switches::default(), None, &SwitchActor::Person).unwrap();
    for go in [&by_hand as &dyn Fn(&Run) -> Pipeline, &by_name, &from_the_branch_tab] {
        let run = standing_by_with_commits();
        run.host.world().settings.auto_merge = Some(false);
        let pipeline = go(&run);
        assert_eq!((pipeline.standby, pipeline.auto_merge, pipeline.resolve_conflicts), (false, false, true));
        drop(run);
        let run = standing_by_with_commits();
        run.host.world().settings.trial = Some(true);
        let pipeline = go(&run);
        assert!(super::in_trial(&pipeline) && !pipeline.auto_merge);
        assert!(pipeline.events.iter().any(|event| event.message.contains("Put in Trial by TerminalX")), "nobody did that");
    }
    // What they name goes before the project's default.
    let run = standing_by_with_commits();
    run.host.world().settings.auto_merge = Some(false);
    let named = Switches { auto_merge: Some(true), ..Default::default() };
    assert!(engine::start_with_switches(&run.host, "author", "t1", named, None, &SwitchActor::Person).unwrap().auto_merge);
    drop(run);
    // A person's word, that is: merging was on when the run started, and an agent cannot name it once it is off.
    let run = standing_by_with_commits();
    run.host.world().settings.auto_merge = Some(false);
    assert!(engine::start_existing(&run.host, "author", "t1", Some(true), None, false, agent()).is_err());
    assert!(!run.pipeline().auto_merge);
    drop(run);
    // Stopped while it waited, as when Auto PR is turned off: what is named counts once it is resumed.
    let run = standing_by_with_commits();
    engine::act(&run.host, &run.id, engine::Action::Stop).unwrap();
    engine::start_existing(&run.host, "author", "t1", Some(false), None, false, agent()).unwrap();
    assert!(!engine::act(&run.host, &run.id, engine::Action::Resume).unwrap().auto_merge);
    drop(run);
    let run = standing_by_with_commits();
    run.host.world().settings.enabled = false;
    assert!(engine::start_existing(&run.host, "author", "t1", None, None, false, agent()).unwrap_err().to_string().contains("turned off for this project"));
    assert!(run.pipeline().standby);
}

#[test]
fn adopting_a_pull_request_where_a_run_waits_takes_the_switches_that_were_named() {
    let run = standing_by_with_commits();
    let there = existing_pr_host();
    run.host.world().pr = there.world().pr.clone();
    let agent = super::SwitchActor::Cli { session_id: Some("author".into()), tab_id: Some("t1".into()) };
    let pipeline = engine::start_existing(&run.host, "author", "t1", Some(false), Some(false), true, agent).unwrap();
    assert!(pipeline.pr.is_some() && !pipeline.standby);
    assert_eq!((pipeline.auto_merge, pipeline.resolve_conflicts), (false, false));
}

#[test]
fn a_waiting_run_a_person_took_out_of_trial_stays_out_of_it() {
    let host = FakeHost::new(&github_issue());
    host.world().sessions.values_mut().for_each(|session| session.issue = None);
    host.world().settings.trial = Some(true);
    let home = crate::store::temp_home();
    let switches = super::Switches { trial: Some(true), resolve_conflicts: Some(true), standby: true, ..Default::default() };
    let id = engine::start_with_switches(&host, "author", "t1", switches, None, &super::SwitchActor::Person).unwrap().id;
    let run = Run { _home: home, host, id };
    engine::act(&run.host, &run.id, engine::Action::LeaveTrial).unwrap();
    engine::set_auto_merge(&run.host, &run.id, true).unwrap();
    run.host.world().workspace.head = C2.into();
    let pipeline = run.author(&done("Pads the minutes."));
    assert_eq!((pipeline.stage, pipeline.auto_merge, super::in_trial(&pipeline)), (Stage::Review, true, false));
}

#[test]
fn an_author_sent_findings_is_asked_again_when_it_only_answers() {
    let run = Run::start(&github_issue(), true);
    run.to_review();
    let pipeline = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!(pipeline.stage, Stage::Address);
    let before = run.host.prompts_to("author").len();
    let answered = "The finding is wrong.\n\n```terminalx-status\n{\"status\": \"answered\"}\n```";
    assert!(run.author(answered).reminded && run.host.prompts_to("author").len() == before + 1);
    assert_eq!(run.author(answered).state, State::NeedsYou);
}

/// Started with everything off, forked, or written to from a phone: what is on by default is so for it too.
#[test]
fn a_message_in_an_issues_session_starts_a_run_on_standby_as_in_any_other() {
    use super::{Switches, SwitchActor};
    let host = FakeHost::new(&github_issue());
    let _home = crate::store::temp_home();
    assert!(engine::start_with_switches(&host, "author", "t1", Switches { standby: true, ..Default::default() }, None, &SwitchActor::Person).unwrap().standby);
}

/// Legacy 0.2.81 runs could persist `standby: true` alongside `Stage::Resolve`
/// and an active checkout reservation. Loading clears `standby` so polling
/// reconciles the resolver and `stand_by_with` cannot overwrite the author tab.
#[test]
fn a_legacy_standby_pipeline_holding_a_resolution_is_normalized_and_reconciled() {
    use super::{Resolution, SessionRef, Switches, SwitchActor};
    let host = FakeHost::new(&github_issue());
    let _home = crate::store::temp_home();
    let mut pipeline: Pipeline = serde_json::from_str(include_str!("../fixtures/issue_pipeline.json")).unwrap();
    pipeline.id = "legacy-standby-resolve".into();
    pipeline.author = SessionRef { session_id: "author".into(), tab_id: "t1".into() };
    pipeline.resolver = Some(SessionRef { session_id: "resolver".into(), tab_id: "t1".into() });
    pipeline.stage = Stage::Resolve;
    pipeline.state = State::Working;
    pipeline.standby = true;
    pipeline.resolution = Some(Resolution {
        head: C1.into(),
        remote_head: Some(C1.into()),
        target: None,
        base: "main".into(),
        base_commit: BASE.into(),
        return_stage: Stage::Work,
        waiting_since: None,
    });
    // Write raw JSON directly to simulate a file persisted by an older build.
    let path = crate::store::root().unwrap().join("issue-pipelines.json");
    std::fs::write(&path, serde_json::json!({ "pipelines": [pipeline] }).to_string()).unwrap();

    let loaded = store::get("legacy-standby-resolve").unwrap();
    assert!(!loaded.standby, "a pipeline holding a resolution is no longer on standby");

    // Sending a standby message in another tab must not overwrite the author tab.
    host.world().sessions.get_mut("author").unwrap().tabs.push(serde_json::from_value(serde_json::json!({
        "id": "t3", "harness": "claude", "created": "2026-10-24T00:00:00Z"
    })).unwrap());
    let after_standby = engine::start_with_switches(&host, "author", "t3", Switches { standby: true, ..Default::default() }, None, &SwitchActor::Person).unwrap();
    assert_eq!(after_standby.author.tab_id, "t1");

    // Polling reconciles the missing resolver tab and releases the checkout reservation.
    engine::poll(&host);
    let reconciled = store::get("legacy-standby-resolve").unwrap();
    assert!(reconciled.resolution.is_none(), "missing resolver releases checkout reservation");
    assert_eq!(reconciled.state, State::NeedsYou);
}

/// The author's folder on disk, on the run's branch, with a branch of somebody
/// else's beside it, as with everybody who looks after a project.
fn on_disk(host: &FakeHost, switched_on: bool) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    git_in(dir.path(), &["init", "-q", "-b", "main"]);
    git_in(dir.path(), &["commit", "-q", "--allow-empty", "-m", "First"]);
    git_in(dir.path(), &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git_in(dir.path(), &["checkout", "-q", "-b", "theirs"]);
    git_in(dir.path(), &["commit", "-q", "--allow-empty", "-m", "Theirs"]);
    git_in(dir.path(), &["config", "branch.theirs.remote", "https://github.com/sam/app.git"]);
    git_in(dir.path(), &["config", "branch.theirs.merge", "refs/heads/fix"]);
    git_in(dir.path(), &["checkout", "-q", "-b", "raccoon/433-open-a-pull-request", "main"]);
    let mut world = host.world();
    let author = world.sessions.get_mut("author").unwrap();
    author.cwd = dir.path().to_string_lossy().into_owned();
    author.project_path = author.cwd.clone();
    author.auto_pr.on = switched_on.then_some(true);
    drop(world);
    dir
}

fn git_in(cwd: &Path, args: &[&str]) -> String {
    crate::git::run(cwd, &[&["-c", "user.name=T", "-c", "user.email=t@example.com"], args].concat()).unwrap()
}

/// The end of a turn is when a run goes on to the push, and that step runs
/// even for a stopped one.
#[test]
fn a_run_whose_folder_went_to_another_repositorys_branch_pushes_and_merges_nothing_until_a_person_resumes_it() {
    for switched_on in [false, true] {
        let host = FakeHost::new(&github_issue());
        let dir = on_disk(&host, switched_on);
        let run = Run::start_in(host, true);
        git_in(dir.path(), &["checkout", "-q", "theirs"]);
        let nothing = |what: &str| {
            let held = run.pipeline();
            assert!(held.stopped && held.state == State::Stopped && held.stage == Stage::Work && held.pr.is_none(), "{what}: {:?}", held.events);
            assert_eq!(held.events.iter().filter(|event| event.message == crate::outside_code::why_a_run_stopped("sam/app")).count(), 1, "{what}");
            let world = run.host.world();
            assert!(world.pushes.is_empty() && world.created.is_empty() && world.merges.is_empty() && world.reviewers == 0, "{what}");
        };
        run.author(&done("Mended."));
        nothing("as the author reports");
        run.poll();
        nothing("at a look by the timer");
        // Resumed without the person's word for this code, as from anywhere but their own switch.
        act(&run.host, &run.id, Action::Resume).unwrap();
        run.author(&done("Mended."));
        assert!(run.pipeline().stopped && run.host.world().pushes.is_empty());

        // `auto_pr_tests` has how a person's resume keeps this.
        { let mut world = run.host.world(); let author = world.sessions.get_mut("author").unwrap(); author.auto_pr.on = Some(true); crate::outside_code::keep_switched_on(author, Some("sam/app".into())); }
        act(&run.host, &run.id, Action::Resume).unwrap();
        run.to_gate();
        assert_eq!(run.merges().len(), 1, "it goes on to its end: {:?}", run.pipeline().events);
    }
}

/// Its verdict is not taken while the run waits, so it has to be asked for again.
#[test]
fn a_run_held_as_its_reviewer_answers_asks_for_the_review_again_once_resumed() {
    let host = FakeHost::new(&github_issue());
    let dir = on_disk(&host, false);
    let run = Run::start_in(host, true);
    run.to_review();
    let asked = run.host.world().sent.len();
    git_in(dir.path(), &["checkout", "-q", "theirs"]);
    let held = run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((held.stopped, held.state, held.stage, run.merges().len()), (true, State::Stopped, Stage::Review, 0), "{:?}", held.events);

    git_in(dir.path(), &["checkout", "-q", "raccoon/433-open-a-pull-request"]);
    act(&run.host, &run.id, Action::Resume).unwrap();
    let again = run.pipeline();
    assert_eq!((again.stopped, again.state, again.stage), (false, State::Working, Stage::Review), "{:?}", again.events);
    assert!(run.host.world().sent.len() > asked, "the reviewer is asked again");
    run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!(run.merges().len(), 1, "{:?}", run.pipeline().events);
}

/// As when a person stops it: a reviewer has no more work there, in a folder
/// that holds another repository's code now.
#[test]
fn a_run_held_at_a_look_by_the_timer_lets_its_reviewer_go() {
    let host = FakeHost::new(&github_issue());
    let dir = on_disk(&host, false);
    let run = Run::start_in(host, true);
    let reviewer = run.to_review().reviewer.unwrap();
    run.host.agent(&reviewer, true);
    git_in(dir.path(), &["checkout", "-q", "theirs"]);
    let held = run.poll();
    assert_eq!((held.stopped, held.state), (true, State::Stopped), "{:?}", held.events);
    assert_eq!(held.releasing, std::slice::from_ref(&reviewer));
    assert!(run.host.prompts_to(&reviewer.session_id).last().unwrap().starts_with("This pipeline was stopped."), "told to wind down");
    run.host.agent(&reviewer, false);
    run.reviewer(&reviewed(C1, "merge", "[]"));
    assert_eq!((run.host.stopped_agents(), run.merges().len()), (vec![key(&reviewer)], 0), "and stopped once its turn ended");
}

/// The folder may go there while a step is at work, and Git may not say.
#[test]
fn a_push_asks_whose_code_it_is_and_is_left_out_where_nobody_can_say() {
    // Between the look at the start of the step and the push.
    let host = FakeHost::new(&github_issue());
    let dir = on_disk(&host, false);
    let run = Run::start_in(host, true);
    let folder = dir.path().to_path_buf();
    run.host.world().during_changed = Some(Box::new(move || { git_in(&folder, &["checkout", "-q", "theirs"]); }));
    let held = run.author(&done("Mended."));
    assert_eq!((held.stopped, held.state), (true, State::Stopped), "{:?}", held.events);
    assert!(run.host.world().pushes.is_empty());
    drop(run);

    let host = FakeHost::new(&github_issue());
    let dir = on_disk(&host, false);
    let run = Run::start_in(host, true);
    let config = std::fs::read_to_string(dir.path().join(".git/config")).unwrap();
    std::fs::write(dir.path().join(".git/config"), "[unfinished").unwrap();
    let failed = run.author(&done("Mended."));
    assert_eq!((failed.stopped, failed.state), (false, State::NeedsYou), "{:?}", failed.events);
    assert!(matches!(&failed.reason, Some(StopReason::Failed { message, .. }) if message.contains("nothing was pushed")), "{:?}", failed.reason);
    assert!(run.host.world().pushes.is_empty());
    // Once Git answers again, a person lets it go on.
    std::fs::write(dir.path().join(".git/config"), config).unwrap();
    act(&run.host, &run.id, Action::Advance).unwrap();
    assert_eq!(run.host.world().pushes.len(), 1, "{:?}", run.pipeline().events);
}

/// What agents do all day with the project's own code.
#[test]
fn a_run_on_the_projects_own_code_never_waits_for_what_its_agent_does_with_branches() {
    for switched_on in [false, true] {
        let host = FakeHost::new(&github_issue());
        let dir = on_disk(&host, switched_on);
        let git = |args: &[&str]| git_in(dir.path(), args);
        let run = Run::start_in(host, true);
        let goes_on = |what: &str| {
            let session = run.host.session("author").unwrap();
            assert!(crate::outside_code::a_run_waits(&session).unwrap().is_none() && !crate::outside_code::found_on_its_branch(&session), "{what}");
            assert!(!run.poll().stopped, "{what}");
        };
        goes_on("as it began");
        git(&["commit", "-q", "--allow-empty", "-m", "Work"]);
        git(&["checkout", "-q", "-b", "another-try"]);
        git(&["commit", "-q", "--allow-empty", "-m", "More work"]);
        goes_on("on a branch of its own");
        git(&["branch", "-m", "another-try", "better-name"]);
        goes_on("renamed");
        // Meanwhile the project took in what the other branch holds.
        let merged = git(&["commit-tree", "main^{tree}", "-p", "main", "-p", "theirs", "-m", "Merge 12"]).trim().to_owned();
        git(&["update-ref", "refs/remotes/origin/main", &merged]);
        git(&["merge", "-q", "--no-edit", "origin/main"]);
        goes_on("brought up to date by a merge");
        git(&["commit", "-q", "--allow-empty", "-m", "Yet more"]);
        let next = git(&["commit-tree", "main^{tree}", "-p", "origin/main", "-m", "Main goes on"]).trim().to_owned();
        git(&["update-ref", "refs/remotes/origin/main", &next]);
        git(&["rebase", "-q", "origin/main"]);
        goes_on("brought up to date by a rebase");
        git(&["checkout", "-q", "--detach"]);
        goes_on("between two branches");
        run.to_gate();
        assert_eq!(run.merges().len(), 1, "{:?}", run.pipeline().events);
        assert!(run.pipeline().events.iter().all(|event| !event.message.starts_with(crate::outside_code::RUN_STOPPED)));
    }
}

#[test]
fn releasing_a_finished_pipeline_marks_helper_tabs_read_while_keeping_the_author_unread() {
    let host = FakeHost::new(&github_issue());
    host.world().reviewer_tabs = true;
    host.world().checks = vec![check("build", "failure")];
    let run = Run::start_in(host, true);
    let reviewer = run.to_review().reviewer.unwrap();
    assert_eq!(reviewer.session_id, "author", "reviewer is a helper tab in the author session");
    let stopped = run.reviewer(&reviewed_checks(C1, "merge", "not_run", "checks failed"));
    assert!(matches!(stopped.reason, Some(StopReason::ChecksFailed { .. })));
    // Both author and reviewer sit idle when the pull request is merged elsewhere.
    run.host.agent(&author_tab(), false);
    run.host.agent(&reviewer, false);
    run.host.world().pr.as_mut().unwrap().state = "MERGED".into();
    let merged = run.poll();
    assert_eq!(merged.state, State::Merged);
    assert_eq!(run.host.world().marked_read, vec![key(&reviewer)], "only helper tabs are marked read on release; author stays unread");

    // A late reply from the reviewer after merge also marks the helper tab read.
    let _ = run.reviewer(&reviewed(C1, "changes", HIGH));
    assert_eq!(
        run.host.world().marked_read,
        vec![key(&reviewer), key(&reviewer)],
        "ignored late helper reply keeps the helper tab marked read"
    );
    assert!(!run.host.world().marked_read.contains(&key(&author_tab())));
}
