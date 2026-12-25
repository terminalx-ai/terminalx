//! Auto PR: Autopilot, on for every session a person works in until they turn
//! it off. A session that has no run yet gets one with the next message sent
//! to it. The window decides this in `src/lib/autoPr.ts`; here is the same
//! rule for a phone, whose messages come through this process. What a person
//! chose is kept with the session, so the Mac and every phone follow one switch.
use std::collections::HashSet;
use std::sync::{mpsc, Mutex};
use std::time::Duration;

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
struct Launch { on: bool, resolve_conflicts: bool, auto_merge: bool, trial: bool }

fn launch(choice: Choice, settings: &IssuePipelineSettings) -> Launch {
    let trial = settings.in_trial();
    // As a session started from an issue starts, which is one a person started too.
    let auto_merge = !settings.require_person && !trial && choice.auto_merge.unwrap_or_else(|| settings.auto_merge_at_start(true));
    let resolve_conflicts = choice.resolve_conflicts.unwrap_or_else(|| settings.resolve_conflicts_at_start(true));
    // A project that turned both off, and nobody turned one on here.
    let on = choice.on.unwrap_or(auto_merge || resolve_conflicts || trial || settings.require_person);
    Launch { on, resolve_conflicts, auto_merge, trial }
}

/// Why a project's sessions cannot have a run, in a sentence.
fn project_refuses(project: Option<&projects::Project>, settings: &IssuePipelineSettings) -> Option<String> {
    let Some(project) = project.filter(|project| project.kind == projects::ProjectKind::Git) else {
        return Some("This chat has no Git branch to open a pull request from.".into());
    };
    match crate::forge::kind_for(std::path::Path::new(&project.path)) {
        Some(ForgeKind::Github) => {}
        Some(_) => return Some("Auto PR works with GitHub pull requests for now.".into()),
        None => return Some("This project has no GitHub remote to open a pull request on.".into()),
    }
    (!settings.enabled).then(|| "Autopilot is off for this project.".into())
}

fn refuses(session: &SessionEntry, project: Option<&projects::Project>, settings: &IssuePipelineSettings) -> Option<String> {
    if session.is_quick() { return Some("This chat has no Git branch to open a pull request from.".into()); }
    if session.worktree_removed { return Some("This session's worktree was removed.".into()); }
    if crate::orchestration::guard::limited(session) { return Some("This session works for a run, which collects its branch.".into()); }
    if crate::bots::chat::session_bot(session).is_some() || crate::bots::builtins::of_session(session).is_some() { return Some("A bot's own rules say what happens to its work.".into()); }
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
            unavailable: (run.state == State::Merged).then(|| "This branch's pull request was merged. Start new work in a new session.".into()),
            on: !run.stopped, resolve_conflicts: run.resolve_conflicts, auto_merge: run.auto_merge,
            merge_locked: merge_locked(&settings, super::trial::in_trial(run)), running: true, note: run.note.clone(),
        };
    }
    let next = launch(session.auto_pr, &settings);
    View { unavailable: refuses(session, project, &settings), on: next.on, resolve_conflicts: next.resolve_conflicts, auto_merge: next.auto_merge,
        merge_locked: merge_locked(&settings, next.trial), running: false, note: None }
}

pub fn view(session_id: &str) -> anyhow::Result<View> {
    let session = index::get(session_id)?;
    Ok(view_of(&session, project_at(&session.project_path).as_ref(), run_of(session_id).as_ref()))
}

/// What a session not started yet would have, in `project` on a branch of its own or on the checkout's.
pub fn view_for_new(project: &projects::Project, worktree: bool) -> View {
    let settings = settings_of(Some(project));
    let next = launch(Choice::default(), &settings);
    let unavailable = project_refuses(Some(project), &settings)
        .or_else(|| (!worktree).then(|| "Start on a new worktree to use Auto PR.".into()));
    View { unavailable, on: next.on, resolve_conflicts: next.resolve_conflicts, auto_merge: next.auto_merge, merge_locked: merge_locked(&settings, next.trial), running: false, note: None }
}

/// A person changed something in the menu: on the run where there is one, and
/// kept for the session either way.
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

/// How long a message waits for a run nobody asked for (`STANDBY_WAIT_MS` in the window).
const WAIT: Duration = Duration::from_millis(1_500);

/// Sessions whose run started after its message had gone: the next one carries the instructions.
static OWED: Mutex<Option<HashSet<String>>> = Mutex::new(None);
/// Sessions a run could not start for, until a person changes something or the runtime starts again.
static REFUSED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn note(set: &Mutex<Option<HashSet<String>>>, session_id: &str) {
    set.lock().unwrap_or_else(|error| error.into_inner()).get_or_insert_default().insert(session_id.into());
}

fn take(set: &Mutex<Option<HashSet<String>>>, session_id: &str) -> bool {
    set.lock().unwrap_or_else(|error| error.into_inner()).get_or_insert_default().remove(session_id)
}

fn with_brief(prompt: String) -> String { format!("{prompt}\n\n{}", super::prompts::author_brief()) }

/// The prompt as the agent gets it, with a run started for its session where
/// Auto PR is on and there is none. Never in the way of the message: where a
/// run cannot start, or not soon, it goes as it was written.
pub fn prompt(manager: &SessionManager, session_id: &str, tab_id: &str, prompt: String) -> String {
    if prompt.trim().is_empty() || prompt.trim_start().starts_with(['/', '!']) { return prompt; }
    // Into a running turn, or held for its end: the next message of its own starts it.
    if manager.status_of(session_id, tab_id) == TabStatus::InProgress { return prompt; }
    if run_of(session_id).is_some() { return if take(&OWED, session_id) { with_brief(prompt) } else { prompt }; }
    let Ok(session) = index::get(session_id) else { return prompt };
    let project = project_at(&session.project_path);
    let settings = settings_of(project.as_ref());
    let next = launch(session.auto_pr, &settings);
    if !next.on || refuses(&session, project.as_ref(), &settings).is_some() { return prompt; }
    if REFUSED.lock().unwrap_or_else(|error| error.into_inner()).as_ref().is_some_and(|refused| refused.contains(session_id)) { return prompt; }
    let (told, started) = mpsc::channel();
    let (runner, session, tab) = (manager.clone(), session_id.to_string(), tab_id.to_string());
    std::thread::spawn(move || {
        let mut params = json!({ "sessionId": session, "tabId": tab, "autoMerge": next.auto_merge, "resolveConflicts": next.resolve_conflicts, "standby": true });
        if next.trial { params["trial"] = json!(true); }
        let result = runner.pipeline("start", params);
        if let Err(error) = &result { log::info!("Auto PR did not start for {session}: {error:#}"); note(&REFUSED, &session); }
        // The message has gone without it: the next one says it.
        if told.send(result.is_ok()).is_err() && result.is_ok() { note(&OWED, &session); }
    });
    let ready = started.recv_timeout(WAIT).or_else(|_| started.try_recv()).unwrap_or(false);
    if ready { with_brief(prompt) } else { prompt }
}

/// A change in the menu lets a run that could not start be tried again.
pub fn try_again(session_id: &str) { take(&REFUSED, session_id); }

#[cfg(test)]
#[path = "auto_pr_tests.rs"]
mod tests;
