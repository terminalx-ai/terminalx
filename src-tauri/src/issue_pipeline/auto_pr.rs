//! Auto PR: Autopilot, on for every session a person works in until they turn
//! it off. A session that has no run yet gets one with the next message sent
//! to it. The window decides this in `src/lib/autoPr.ts`; here is the same
//! rule for a phone, whose messages come through this process. What a person
//! chose is kept with the session, so the Mac and every phone follow one switch.
use std::collections::BTreeMap;
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{store, Pipeline, State};
use crate::forge::ForgeKind;
use crate::session::SessionManager;
use crate::store::index::{self, SessionEntry, TabStatus};
use crate::store::projects::{self, IssuePipelineSettings};

/// What a person chose for one session. What is absent follows the project.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Choice {
    /// The whole mode.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolve_conflicts: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_merge: Option<bool>,
}

impl Choice {
    pub fn is_empty(&self) -> bool { *self == Self::default() }

    /// This choice with what `patch` names changed.
    pub fn with(self, patch: Choice) -> Self {
        Self { on: patch.on.or(self.on), resolve_conflicts: patch.resolve_conflicts.or(self.resolve_conflicts), auto_merge: patch.auto_merge.or(self.auto_merge) }
    }
}

/// What the next run of a session starts with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Launch { pub on: bool, pub resolve_conflicts: bool, pub auto_merge: bool, pub trial: bool }

/// Said of a session an automation made, while nobody chose otherwise there.
const AUTOMATION_SAYS: &str = "Off. This session's automation says what happens to its work.";

/// An automation has its own word on pull requests and merging: in a session it
/// made, or a copy of one, only a person turns Auto PR on, and nobody has.
pub(super) fn left_to_its_automation(session: &SessionEntry) -> bool {
    session.automation.is_some() && session.auto_pr.on.is_none()
}

/// Why it is off where only a person turns it on, and nobody has.
fn left_to_a_person(session: &SessionEntry) -> Option<&'static str> {
    if crate::outside_code::autopilot_waits(session) && session.auto_pr.on.is_none() { return Some(crate::outside_code::AUTOPILOT_WAITS); }
    left_to_its_automation(session).then_some(AUTOMATION_SAYS)
}

pub(super) fn launch(session: &SessionEntry, settings: &IssuePipelineSettings) -> Launch {
    launch_with(session.auto_pr, settings, session.cwd != session.project_path && left_to_a_person(session).is_none())
}

/// `by_default`: whether it is on where nobody chose. Not in the project's own
/// folder, which is shared with whatever else is done there.
fn launch_with(choice: Choice, settings: &IssuePipelineSettings, by_default: bool) -> Launch {
    let trial = settings.in_trial();
    // As a session started from an issue starts, which is one a person started too.
    let auto_merge = !settings.require_person && !trial && choice.auto_merge.unwrap_or_else(|| settings.auto_merge_at_start(true));
    let resolve_conflicts = choice.resolve_conflicts.unwrap_or_else(|| settings.resolve_conflicts_at_start(true));
    // A project that turned both off, and nobody turned one on here.
    let on = choice.on.unwrap_or(by_default && (auto_merge || resolve_conflicts || trial || settings.require_person));
    Launch { on, resolve_conflicts, auto_merge, trial }
}

/// Why a project's sessions cannot have a run, in a sentence.
fn project_refuses(project: Option<&projects::Project>, settings: &IssuePipelineSettings) -> Option<String> {
    let Some(project) = project.filter(|project| project.kind == projects::ProjectKind::Git) else {
        return Some("This chat has no Git branch to open a pull request from.".into());
    };
    let path = std::path::Path::new(&project.path);
    match crate::forge::kind_for(path) {
        Some(ForgeKind::Github) => {}
        Some(_) => return Some("Auto PR works with GitHub pull requests for now.".into()),
        // A company's own GitHub, or an SSH alias: its name does not say, and `gh` may know it.
        None if crate::git::remote_url(path).is_some_and(|url| crate::github_identity::classify_remote_host(&url) == crate::github_identity::RemoteHost::Unknown) => {}
        None => return Some("This project has no GitHub remote to open a pull request on.".into()),
    }
    (!settings.enabled).then(|| "Autopilot is off for this project.".into())
}

/// Why the work of a session goes somewhere else than to a run that is only on by default, in a sentence.
pub(super) fn reports_elsewhere(session: &SessionEntry) -> Option<&'static str> {
    if crate::orchestration::guard::limited(session) { return Some("This session works for a run, which collects its branch."); }
    if crate::bots::chat::acting_bot(session).is_some() || crate::bots::builtins::of_session(session).is_some() { return Some("A bot's own rules say what happens to its work."); }
    // Also once its run is over, or no longer on record.
    if store::reviewer_sessions().is_ok_and(|reviewers| reviewers.contains(&session.id)) { return Some("This session reviews another one's work and has none of its own."); }
    session.tabs.iter().any(|tab| crate::worker_report::expected(&session.id, &tab.id)).then_some("This session reports to the one that started it, which decides what happens to its work.")
}

fn refuses(session: &SessionEntry, project: Option<&projects::Project>, settings: &IssuePipelineSettings) -> Option<String> {
    if session.is_quick() { return Some("This chat has no Git branch to open a pull request from.".into()); }
    if session.worktree_removed { return Some("This session's worktree was removed.".into()); }
    if let Some(reason) = reports_elsewhere(session) { return Some(reason.into()); }
    if session.issue.as_ref().is_some_and(|issue| issue.provider == "jira") { return Some("Autopilot does not carry Jira issues.".into()); }
    if let Some(reason) = project_refuses(project, settings) { return Some(reason); }
    let branch = session.branch.as_deref();
    if session.cwd == session.project_path && matches!(branch, None | Some("main" | "master")) {
        return Some(format!("You are working on {} itself. Start a session on its own branch to use Auto PR.", branch.unwrap_or("the base branch")));
    }
    None
}

/// Where Auto PR stands, as a phone's menu shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// Why it cannot be used here; the rest is then only what it would be.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
    pub on: bool,
    pub resolve_conflicts: bool,
    pub auto_merge: bool,
    /// Why "Merge pull request" cannot be changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_locked: Option<&'static str>,
    /// A run is there: its switches are the ones shown.
    pub running: bool,
    /// What it is doing now, in a sentence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

fn merge_locked(settings: &IssuePipelineSettings, trial: bool) -> Option<&'static str> {
    if settings.require_person { Some("This project has a person merge") }
    else if trial { Some("This project is in Trial: it says what it would merge, and does not") }
    else { None }
}

fn run_of(session_id: &str) -> Option<Pipeline> {
    store::for_session(session_id).ok().flatten()
}

fn settings_of(project: Option<&projects::Project>) -> IssuePipelineSettings {
    project.and_then(|project| project.issue_pipeline.clone()).unwrap_or_default()
}

fn project_at(path: &str) -> Option<projects::Project> {
    projects::list().ok()?.0.into_iter().find(|project| project.path == path)
}

fn view_of(session: &SessionEntry, project: Option<&projects::Project>, run: Option<&Pipeline>) -> View {
    let settings = settings_of(project);
    if let Some(run) = run {
        return View {
            unavailable: (run.state == State::Merged).then(|| "This branch's pull request was merged. Autopilot goes on once another one is open from new commits here.".into()),
            on: !run.stopped, resolve_conflicts: run.resolve_conflicts, auto_merge: run.auto_merge,
            merge_locked: merge_locked(&settings, super::trial::in_trial(run)), running: true, note: run.note.clone(),
        };
    }
    let next = launch(session, &settings);
    let note = if next.on { refusal(session).map(|why| format!("It could not start: {why}")) }
        else { left_to_a_person(session).map(Into::into) };
    View { unavailable: refuses(session, project, &settings), on: next.on, resolve_conflicts: next.resolve_conflicts, auto_merge: next.auto_merge,
        merge_locked: merge_locked(&settings, next.trial), running: false, note }
}

pub fn view(session_id: &str) -> anyhow::Result<View> {
    let session = index::get(session_id)?;
    Ok(view_of(&session, project_at(&session.project_path).as_ref(), run_of(session_id).as_ref()))
}

/// What a session not started yet would have, in `project` on a branch of its own or on the checkout's.
pub fn view_for_new(project: &projects::Project, worktree: bool) -> View {
    let settings = settings_of(Some(project));
    let next = launch_with(Choice::default(), &settings, true);
    let unavailable = project_refuses(Some(project), &settings)
        .or_else(|| (!worktree).then(|| "Start on a new worktree to use Auto PR.".into()));
    View { unavailable, on: next.on, resolve_conflicts: next.resolve_conflicts, auto_merge: next.auto_merge, merge_locked: merge_locked(&settings, next.trial), running: false, note: None }
}

/// A person changed something in the menu: on the run where there is one, and
/// kept for the session either way. Resuming a run can push and send, which
/// take locks of their own: call it holding none.
pub fn choose(manager: &SessionManager, session_id: &str, patch: Choice) -> anyhow::Result<View> {
    let updated = crate::session_ops::update_session_meta(session_id, &crate::session_ops::SessionPatch { auto_pr: Some(patch), ..Default::default() }).map_err(anyhow::Error::msg)?;
    try_again(session_id);
    manager.sink().emit("session_updated", &updated);
    if let Some(run) = run_of(session_id) {
        if let Some(value) = patch.resolve_conflicts { manager.pipeline("resolveConflicts", json!({ "id": run.id, "value": value }))?; }
        if let Some(value) = patch.auto_merge { manager.pipeline("autoMerge", json!({ "id": run.id, "value": value }))?; }
        if let Some(on) = patch.on.filter(|on| *on == run.stopped) { manager.pipeline("act", json!({ "id": run.id, "action": if on { "resume" } else { "stop" } }))?; }
    }
    view(session_id)
}

/// A person asked for a run by name, in this session: where only their own
/// switch lets one start, this is it.
pub(crate) fn asked_by_a_person(manager: &SessionManager, session_id: &str) -> anyhow::Result<()> {
    // Of a session that is gone there is nothing to keep it with.
    let Ok(session) = index::get(session_id) else { return Ok(()) };
    if !crate::outside_code::autopilot_waits(&session) && !crate::outside_code::found_on_its_branch(&session) { return Ok(()); }
    let patch = crate::session_ops::SessionPatch { auto_pr: Some(Choice { on: Some(true), ..Default::default() }), ..Default::default() };
    let updated = crate::session_ops::update_session_meta(session_id, &patch).map_err(anyhow::Error::msg)?;
    manager.sink().emit("session_updated", &updated);
    Ok(())
}

/// How long a message waits for a run nobody asked for (`STANDBY_WAIT_MS` in the window).
const WAIT: Duration = if cfg!(test) { Duration::from_secs(60) } else { Duration::from_millis(1_500) };

/// A run that could not start for a session: not tried with every message.
struct Refusal { choice: Choice, at: Instant, why: String }
/// How long until it is tried again by itself. A change in the menu, here or on the Mac, tries at once.
const TRY_AGAIN: Duration = Duration::from_secs(10 * 60);
static REFUSED: Mutex<BTreeMap<String, Refusal>> = Mutex::new(BTreeMap::new());

fn refusal(session: &SessionEntry) -> Option<String> {
    let mut refused = REFUSED.lock().unwrap_or_else(|error| error.into_inner());
    refused.retain(|_, refusal| refusal.at.elapsed() < TRY_AGAIN);
    refused.get(&session.id).filter(|refusal| refusal.choice == session.auto_pr).map(|refusal| refusal.why.clone())
}

fn try_again(session_id: &str) {
    REFUSED.lock().unwrap_or_else(|error| error.into_inner()).remove(session_id);
}

/// A message is about to go to `tab_id`: the run of its session, started on
/// standby where there is none, and the instructions for the tab where it does
/// not have them. The one place that says what a run nobody asked for starts
/// with, for the window as for a phone: what the session has kept, then its
/// project. `new` is what a session's first launch may leave to it besides.
pub fn stand_by(manager: &SessionManager, session_id: &str, tab_id: &str, new: super::Switches) -> anyhow::Result<(Pipeline, Option<String>)> {
    let session = index::get(session_id)?;
    let run = run_of(session_id);
    // At work already, or another session's, which this one reviews or resolves for: no message here is for it.
    if let Some(run) = run.as_ref().filter(|run| !run.standby || run.stopped || run.author.session_id != session_id) { return Ok((run.clone(), None)); }
    let mut switches = super::Switches { standby: true, ..Default::default() };
    if run.is_none() {
        let project = project_at(&session.project_path);
        let settings = settings_of(project.as_ref());
        if let Some(reason) = refuses(&session, project.as_ref(), &settings) { anyhow::bail!(reason); }
        let next = launch(&session, &settings);
        anyhow::ensure!(next.on, "Auto PR is off for this session.");
        let trial = next.trial && new.trial != Some(false);
        switches = super::Switches { auto_merge: Some(next.auto_merge), resolve_conflicts: Some(next.resolve_conflicts), trial: next.trial.then_some(trial), fix_checks: new.fix_checks, standby: true, issue_kind: None };
    }
    let told = |pipeline: &Pipeline| pipeline.told.iter().any(|told| told == tab_id);
    let knew = run.as_ref().is_some_and(told);
    let host = super::host::LocalHost::new(manager.sink().clone(), manager.clone());
    let pipeline = super::engine::start_with_switches(&host, session_id, tab_id, switches, None, &super::SwitchActor::Person)?;
    let brief = (pipeline.standby && !pipeline.stopped && pipeline.author.tab_id == tab_id && told(&pipeline) && !knew).then(|| {
        let require_person = super::prompts::project_requires_person(&pipeline.project_path);
        super::prompts::standby_brief_for_pipeline(&pipeline, Some(&session), require_person)
    });
    Ok((pipeline, brief))
}

/// What a copy of `session` keeps: its own choice, and what is off on its run,
/// which may have been started that way by name (the Issues page, an automation).
pub fn choice_of(session: &SessionEntry) -> Choice {
    let Some(run) = run_of(&session.id).filter(|run| run.author.session_id == session.id) else { return session.auto_pr };
    session.auto_pr.with(Choice {
        on: run.stopped.then_some(false),
        auto_merge: (!run.auto_merge && !super::in_trial(&run)).then_some(false),
        resolve_conflicts: (!run.resolve_conflicts).then_some(false),
    })
}

/// A person switched something of a run, wherever they did: its session keeps
/// it, so that no later run goes back on it.
pub fn remember(manager: &SessionManager, run: &Pipeline, choice: Choice) {
    let kept = index::get(&run.author.session_id).is_ok_and(|session| session.auto_pr.with(choice) == session.auto_pr);
    if kept { return; }
    let patch = crate::session_ops::SessionPatch { auto_pr: Some(choice), ..Default::default() };
    match crate::session_ops::update_session_meta(&run.author.session_id, &patch) {
        Ok(updated) => manager.sink().emit("session_updated", &updated),
        // The run itself has it; a session that is gone has nothing to keep.
        Err(error) => log::warn!("an Auto PR choice was not kept with its session: {error}"),
    }
}

/// The prompt as the agent gets it, by [`stand_by`]. Never in the way of the
/// message: where a run cannot start, or not soon, it goes as it was written,
/// and the reply then shows that the instructions are missing.
pub fn prompt(manager: &SessionManager, session_id: &str, tab_id: &str, prompt: String) -> String {
    if prompt.trim().is_empty() || prompt.trim_start().starts_with(['/', '!']) { return prompt; }
    // Into a running turn, or held for its end: the next message of its own starts it.
    if manager.status_of(session_id, tab_id) == TabStatus::InProgress { return prompt; }
    let Ok(session) = index::get(session_id) else { return prompt };
    match run_of(session_id) {
        // One at work already, or that knows this tab.
        Some(run) => if !run.standby || run.stopped || (run.author.tab_id == tab_id && run.told.iter().any(|told| told == tab_id)) { return prompt; },
        None => {
            let project = project_at(&session.project_path);
            let settings = settings_of(project.as_ref());
            if !launch(&session, &settings).on || refuses(&session, project.as_ref(), &settings).is_some() || refusal(&session).is_some() { return prompt; }
        }
    }
    let (tell, started) = mpsc::channel();
    let (runner, tab) = (manager.clone(), tab_id.to_string());
    std::thread::spawn(move || {
        let brief = match stand_by(&runner, &session.id, &tab, Default::default()) {
            Ok((_, brief)) => brief,
            Err(error) => {
                // Not which session: the menu there says it.
                log::info!("Auto PR did not start: {error:#}");
                let refusal = Refusal { choice: session.auto_pr, at: Instant::now(), why: format!("{error:#}") };
                REFUSED.lock().unwrap_or_else(|error| error.into_inner()).insert(session.id.clone(), refusal);
                None
            }
        };
        let _ = tell.send(brief);
    });
    match started.recv_timeout(WAIT).ok().flatten() {
        Some(brief) => format!("{prompt}\n\n{brief}"),
        None => prompt,
    }
}

#[cfg(test)]
#[path = "auto_pr_tests.rs"]
mod tests;
