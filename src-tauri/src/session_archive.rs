//! Archived sessions (#718): out of the sidebar's list, kept whole, and back
//! in it at their next message.
//!
//! Archiving hides a session and nothing more. Its transcript, its worktree
//! and its agent's own conversation stay as they are, and it is listed under
//! Show archived, found by the command palette and by
//! `terminalx sessions list --archived`. Every way in or out goes through
//! [`set_archived`]: a row's menu, the sidebar's bulk bar, removing a
//! project, the CLI, the idle sweep, a completed automation run, and a new message, so whichever did it
//! the windows hear of it the same way (`session_updated`) at once.
//!
//! **The idle sweep.** A session nobody has written in for the limit in
//! Settings (a week unless the reader chose another, or never) is archived
//! by [`sweep`], unless any of these holds ([`Kept`]):
//!
//! - it is pinned, or open in a window;
//! - a tab is in a turn, waits on a permission or a question, holds a
//!   message waiting to be sent, waits on work its agent left running, or
//!   has a terminal in use;
//! - its last reply has not been read;
//! - its own worktree has uncommitted changes, or commits no other branch,
//!   remote or tag has;
//! - an issue pipeline it takes part in still waits on its pull request.
//!
//! Idle is the time since the last message in any of its tabs
//! ([`last_active`]), or since it last came back from the archive, not
//! since it was created. Stopping its idle agents stays `idle_agents.rs`'s.
//!
//! **Coming back.** A message sent to an archived session (from the window,
//! the CLI, a phone, a shared session's guest, an automation or a pipeline)
//! is a new message in it like any other, and `SessionManager::publish`
//! brings the session back as the message is recorded ([`bring_back`]).

use std::collections::HashSet;
use std::path::Path;

use anyhow::{bail, Result};
use chrono::{DateTime, Utc};
use serde::Serialize;

use crate::sink::EventSink;
use crate::store::index::{self, SessionEntry, TabStatus};

/// Who archived a session, or brought it back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// A person: a row's menu, the bulk bar, removing a project, the CLI.
    Person,
    /// The idle sweep.
    Idle,
    /// An automation whose run completed (#887). Set aside on purpose, so
    /// retention leaves it alone, as for a person.
    Automation,
    /// A new message in it.
    Message,
    /// A session's agent, with its tab's own token (`sessions_archive`). Not
    /// set aside on purpose: retention may still let it go, as after the sweep.
    Agent,
}

/// Archive or bring back every one of `ids`, or none of them when one is
/// not a session. Returns them as they are now, in the order asked, and
/// tells the windows about each one that changed.
pub fn set_archived(sink: &dyn EventSink, ids: &[String], archived: bool, by: By) -> Result<Vec<SessionEntry>> {
    let (sessions, changed) = apply(ids, archived, by)?;
    for session in sessions.iter().filter(|session| changed.contains(&session.id)) {
        sink.emit("session_updated", session);
    }
    if archived && !changed.is_empty() {
        if let Ok(root) = crate::store::root() {
            let swarms_root = root.join("swarms");
            if swarms_root.is_dir() {
                let archived_ids: Vec<String> = changed.into_iter().collect();
                std::thread::spawn(move || {
                    let Ok(all_sessions) = index::load() else { return };
                    let live = crate::worktree_cleanup::Live {
                        process_dirs: crate::worktree_cleanup::current_process_dirs(),
                        ..Default::default()
                    };
                    crate::swarm_board::reclaim_worktrees_for_archived_sessions(&swarms_root, &archived_ids, &all_sessions, &live);
                });
            }
        }
    }
    Ok(sessions)
}

/// [`set_archived`] without telling anybody: what changed is the second half.
fn apply(ids: &[String], archived: bool, by: By) -> Result<(Vec<SessionEntry>, HashSet<String>)> {
    let _delivery = if archived {
        Some(crate::store::workstreams::lock_portfolio_delivery()?)
    } else {
        None
    };
    let now = index::now();
    let mut seen = HashSet::new();
    let ids: Vec<&String> = ids.iter().filter(|id| seen.insert(id.as_str())).collect();
    let (mut sessions, changed) = index::update(|sessions| {
        if let Some(missing) = ids.iter().find(|id| !sessions.iter().any(|session| &session.id == **id)) {
            bail!("session {missing} not found");
        }
        let mut out = Vec::with_capacity(ids.len());
        let mut changed = HashSet::new();
        for id in &ids {
            let session = sessions.iter_mut().find(|session| &session.id == *id).expect("checked above");
            if mark(session, archived, by, &now) {
                changed.insert(session.id.clone());
            }
            out.push(session.clone());
        }
        Ok((out, changed))
    })?;
    // What the windows hear carries the session's message time, as a list read does.
    crate::store::message_activity::project(&mut sessions)?;
    Ok((sessions, changed))
}

/// Put one session in or out of the archive; whether anything changed.
/// `update_session_meta` marks a remote client's archive with it too.
pub(crate) fn mark(session: &mut SessionEntry, archived: bool, by: By, now: &str) -> bool {
    if session.archived == archived {
        // A person archiving what the sweep archived makes it theirs: set
        // aside on purpose, which retention then leaves alone.
        if archived && by == By::Person && session.archive.auto_archived {
            session.archive.auto_archived = false;
            session.archive.kept_by_person = true;
            return true;
        }
        return false;
    }
    session.archived = archived;
    // The archive takes its place, and coming back from there is to be in the list.
    session.set_aside = None;
    // A person's (or an automation's) archive stays theirs until a person brings the
    // session back: an agent bringing it back and archiving it again does not strip it.
    match (archived, by) {
        (true, By::Person | By::Automation) => session.archive.kept_by_person = true,
        (false, By::Person) => session.archive.kept_by_person = false,
        _ => {}
    }
    session.archive.auto_archived = archived && (by == By::Idle || (by == By::Agent && !session.archive.kept_by_person));
    if !archived {
        session.archive.unarchived_at = Some(now.to_string());
    }
    // The sweep is nobody's doing; a person's choice and a message are, as before.
    if by != By::Idle {
        session.modified = now.to_string();
    }
    true
}

/// A new message was recorded in `session`, which is archived: it is back
/// in the list. The caller tells the windows, with what this returns.
pub fn bring_back(session: SessionEntry) -> SessionEntry {
    match apply(std::slice::from_ref(&session.id), false, By::Message) {
        Ok((mut sessions, _)) => sessions.pop().unwrap_or(session),
        Err(error) => {
            log::warn!("bring {} back from the archive: {error:#}", session.id);
            session
        }
    }
}

/// Why a session that may have gone quiet is not archived.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kept {
    /// Written in within the limit, or brought back from the archive since.
    Recent,
    Pinned,
    /// Set aside until later, or back from it for less than the limit.
    SetAside,
    /// A bot's chat (PRO-468): it stands as long as its bot does.
    Bot,
    /// Open in a window.
    Shown,
    /// A tab in a turn, waiting on work its agent left running, or a
    /// terminal of the session in use.
    Working,
    /// A tab waiting on a permission or a question.
    WaitingForYou,
    /// A message waiting to be sent.
    Queued,
    /// A reply nobody has read.
    Unread,
    /// Uncommitted changes, or commits nothing else has, in its own worktree.
    LocalWork,
    /// An issue pipeline it takes part in still waits on its pull request.
    PipelineOpen,
}

/// When a session was last written in: its newest message in any tab, its
/// closed ones too, or when it last came back from the archive, whichever is
/// later. A session no message of which was ever timed (all of it written
/// before message times were kept, #600) goes by `logs_written`, when its
/// tabs' logs were last written, and else by when it was created. `None`
/// when no time can be read: not knowing is not idle.
pub fn last_active(session: &SessionEntry, logs_written: impl FnOnce() -> Option<DateTime<Utc>>) -> Option<DateTime<Utc>> {
    let parse = |value: &str| DateTime::parse_from_rfc3339(value).ok().map(|time| time.with_timezone(&Utc));
    let message = crate::store::message_activity::last_message_at(session)
        .or_else(logs_written)
        .or_else(|| parse(&session.created));
    let back = session.archive.unarchived_at.as_deref().and_then(parse);
    message.max(back)
}

/// When any tab log of the session was last written, closed tabs' too.
fn logs_written(session_id: &str) -> Option<DateTime<Utc>> {
    let dir = crate::store::sessions_dir().ok()?.join(session_id);
    std::fs::read_dir(dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.path().extension().is_some_and(|extension| extension == "jsonl"))
        .filter_map(|entry| entry.metadata().ok()?.modified().ok())
        .max()
        .map(DateTime::<Utc>::from)
}

/// What a sweep goes by besides the session itself.
pub struct Sweep<'a> {
    /// How long a session may go without a message.
    pub limit: chrono::Duration,
    pub now: DateTime<Utc>,
    /// Sessions open in a window.
    pub shown: &'a HashSet<String>,
    /// What only the runtime that owns the agents knows ([`busy`]).
    pub busy: &'a dyn Fn(&SessionEntry) -> Option<Kept>,
    /// The part of `busy` a prompt changes ([`taken_up`]), asked again under
    /// admission just before the archiving: quick, since no prompt is
    /// admitted while it is asked.
    pub taken_up: &'a dyn Fn(&SessionEntry) -> Option<Kept>,
    /// Whether an issue pipeline the session takes part in still waits on
    /// its pull request ([`Pipelines::keep`]). Asked last: it may ask GitHub.
    pub in_open_pipeline: &'a dyn Fn(&SessionEntry) -> bool,
    /// Whether a session's own worktree holds work nothing else has ([`local_work`]).
    pub local_work: &'a dyn Fn(&SessionEntry) -> bool,
    /// When a session's tab logs were last written, for one with no message time.
    pub logs_written: &'a dyn Fn(&SessionEntry) -> Option<DateTime<Utc>>,
}

/// Why `session` stays in the list, or `None` when it goes to the archive.
/// What is cheap to know is asked first; then the worktree, and GitHub last.
pub fn kept(session: &SessionEntry, sweep: &Sweep) -> Option<Kept> {
    if session.pinned {
        return Some(Kept::Pinned);
    }
    if session.set_aside.as_ref().is_some_and(|aside| aside.lasts_past(sweep.now - sweep.limit)) {
        return Some(Kept::SetAside);
    }
    if crate::bots::chat::session_bot(session).is_some() {
        return Some(Kept::Bot);
    }
    if sweep.shown.contains(&session.id) {
        return Some(Kept::Shown);
    }
    let quiet = last_active(session, || (sweep.logs_written)(session)).is_some_and(|last| sweep.now - last >= sweep.limit);
    if !quiet {
        return Some(Kept::Recent);
    }
    // As the index last had it: a runtime that has not looked at the tab since still says so.
    for tab in &session.tabs {
        if tab.marked_unread { return Some(Kept::Unread); }
        match tab.status {
            TabStatus::InProgress => return Some(Kept::Working),
            TabStatus::Waiting => return Some(Kept::WaitingForYou),
            TabStatus::Completed => return Some(Kept::Unread),
            TabStatus::Idle => {}
        }
    }
    if let Some(why) = (sweep.busy)(session) {
        return Some(why);
    }
    if (sweep.local_work)(session) {
        return Some(Kept::LocalWork);
    }
    if (sweep.in_open_pipeline)(session) {
        return Some(Kept::PipelineOpen);
    }
    None
}

/// Archive every session [`kept`] lets go. Returns them, archived, after
/// telling the windows. The look takes no admission: git, GitHub and the
/// process table are slow, and no prompt may wait on them (#727). The
/// decision does: under it no prompt is admitted, the tabs' runtimes are
/// asked again whether one took something up since the look ([`taken_up`]),
/// and each session is looked at again under the index's lock before it
/// goes, so a message that landed meanwhile keeps it.
pub fn sweep(sink: &dyn EventSink, sweep: &Sweep) -> Result<Vec<SessionEntry>> {
    let sessions = index::load()?;
    let due: Vec<String> = sessions
        .iter()
        .filter(|session| !session.archived)
        .filter(|session| match kept(session, sweep) {
            Some(why) => {
                log::trace!("archive: {} kept ({why:?})", session.id);
                false
            }
            None => true,
        })
        .map(|session| session.id.clone())
        .collect();
    if due.is_empty() {
        return Ok(Vec::new());
    }
    let _admission = crate::issue_pipeline::admission::lock();
    let due: Vec<String> = sessions
        .iter()
        .filter(|session| due.contains(&session.id))
        .filter(|session| match (sweep.taken_up)(session) {
            Some(why) => {
                log::trace!("archive: {} kept ({why:?}) since the look", session.id);
                false
            }
            None => true,
        })
        .map(|session| session.id.clone())
        .collect();
    if due.is_empty() {
        return Ok(Vec::new());
    }
    let now = index::now();
    let _delivery = crate::store::workstreams::lock_portfolio_delivery()?;
    let mut archived = index::update(|sessions| {
        let mut out = Vec::new();
        for session in sessions.iter_mut().filter(|session| due.contains(&session.id)) {
            // The list read above carried the message times; the file under the lock does not.
            let mut again = session.clone();
            crate::store::message_activity::project(std::slice::from_mut(&mut again))?;
            let still = !again.archived && !again.pinned && !again.set_aside.as_ref().is_some_and(|aside| aside.lasts_past(sweep.now - sweep.limit)) && !sweep.shown.contains(&again.id)
                && last_active(&again, || (sweep.logs_written)(&again)).is_some_and(|last| sweep.now - last >= sweep.limit)
                && again.tabs.iter().all(|tab| tab.status == TabStatus::Idle);
            if still && mark(session, true, By::Idle, &now) {
                out.push(session.clone());
            }
        }
        Ok(out)
    })?;
    crate::store::message_activity::project(&mut archived)?;
    for session in &archived {
        log::info!("archive: {} had no message for {} days", session.id, sweep.limit.num_days());
        sink.emit("session_updated", session);
    }
    Ok(archived)
}

/// What the runtime that owns the agents knows keeps `session`: a tab in a
/// turn, asking, holding a message, or waiting on work its agent left
/// running, or a terminal of the session in use. `live_shells` names the
/// session of each shell that has not exited.
pub fn busy(manager: &crate::session::SessionManager, session: &SessionEntry, live_shells: &[&str]) -> Option<Kept> {
    if let Some(why) = taken_up(manager, session) {
        return Some(why);
    }
    // A queue survives its runtime. Before the tab is opened after a restart,
    // wait_view has no runtime to report it from. Keep that session visible.
    if session.tabs.iter().any(|tab| manager.has_held_queue(&session.id, &tab.id).unwrap_or(true)) {
        return Some(Kept::Queued);
    }
    // Work a turn left running: a file to read, and the process table.
    if session.tabs.iter().any(|tab| manager.background_work(&session.id, &tab.id).is_some()) {
        return Some(Kept::Working);
    }
    let terminals = manager.terminals();
    crate::session_ops::has_shell_in_use(session, live_shells, |pane| terminals.is_running(pane)).then_some(Kept::Working)
}

/// What a prompt changes of [`busy`]: a tab in a turn, asking, holding a
/// message, or with a reply nobody has read. Read from the tabs' runtimes
/// alone, so it is quick enough to ask while holding admission.
pub fn taken_up(manager: &crate::session::SessionManager, session: &SessionEntry) -> Option<Kept> {
    for tab in &session.tabs {
        let view = manager.wait_view(&session.id, &tab.id);
        if view.asks || view.status == TabStatus::Waiting {
            return Some(Kept::WaitingForYou);
        }
        if view.queued {
            return Some(Kept::Queued);
        }
        if view.status == TabStatus::InProgress || !manager.pipeline_idle(&session.id, &tab.id) {
            return Some(Kept::Working);
        }
        if tab.marked_unread || view.status == TabStatus::Completed {
            return Some(Kept::Unread);
        }
    }
    None
}

/// The issue pipelines that may still wait on their pull request
/// (`issue_pipeline::engine::waits_on_pull_request`), by the sessions taking
/// part in them: author, reviewer and resolver.
pub struct Pipelines {
    waiting: std::collections::HashMap<String, Vec<Waiting>>,
}

/// A pipeline as a session waits on it.
#[derive(Clone)]
struct Waiting {
    project_path: String,
    /// `None` until it opens one: it is at work, which keeps its sessions.
    pr: Option<crate::issue_pipeline::PrLink>,
}

impl Pipelines {
    pub fn load() -> Result<Self> {
        let mut waiting: std::collections::HashMap<String, Vec<Waiting>> = std::collections::HashMap::new();
        for pipeline in crate::issue_pipeline::store::list()?.into_iter().filter(crate::issue_pipeline::engine::waits_on_pull_request) {
            let part = Waiting { project_path: pipeline.project_path.clone(), pr: pipeline.pr.clone() };
            let parts = std::iter::once(&pipeline.author).chain(pipeline.reviewer.iter()).chain(pipeline.resolver.iter());
            for session in parts.map(|part| part.session_id.clone()).collect::<HashSet<_>>() {
                waiting.entry(session).or_default().push(part.clone());
            }
        }
        Ok(Self { waiting })
    }

    /// Whether one that `session_id` takes part in still waits: it has not
    /// opened its pull request yet, or `open` says that one is open. A
    /// pipeline does not always learn of its pull request's end: one stopped
    /// is no longer polled, nor one parked on a person for weeks, and that
    /// pull request may be merged or closed by hand since. So `open` asks
    /// ([`pull_request_open`]), and only for a session nothing else keeps.
    pub fn keep(&self, session_id: &str, open: &dyn Fn(&str, &crate::issue_pipeline::PrLink) -> bool) -> bool {
        self.waiting.get(session_id).is_some_and(|parts| parts.iter().any(|part| part.pr.as_ref().is_none_or(|pr| open(&part.project_path, pr))))
    }
}

/// Whether GitHub says a pipeline's pull request is open. Not knowing (no
/// network, no `gh`, no access) is not finished: it is taken as open.
pub fn pull_request_open(project_path: &str, pr: &crate::issue_pipeline::PrLink) -> bool {
    let url = Some(pr.url.as_str()).filter(|url| !url.is_empty());
    match crate::github::pr_state(Path::new(project_path), pr.number, url) {
        Ok(state) => state == "OPEN",
        Err(error) => {
            log::debug!("archive: whether pull request #{} is open could not be read: {error:#}", pr.number);
            true
        }
    }
}

/// Whether a session's own worktree holds work nothing else has: changes
/// not committed, or commits no other branch, remote or tag has. A session
/// in its project's own checkout has no worktree of its own, nor one whose
/// workspace was removed. One whose folder is gone holds nothing; one git
/// cannot read is said to hold work, since not knowing is not finished.
pub fn local_work(session: &SessionEntry) -> bool {
    if session.worktree_name.is_none() || session.worktree_removed {
        return false;
    }
    let cwd = Path::new(&session.cwd);
    if !cwd.is_dir() {
        return false;
    }
    match crate::git::run(cwd, &["status", "--porcelain", "--untracked-files=normal", "--"]) {
        Ok(status) if status.trim().is_empty() => {}
        _ => return true,
    }
    // Commits on HEAD that are on no other branch (`--exclude` takes its own
    // out of `--branches`), remote or tag. A detached HEAD has none of its own.
    let own = crate::git::current_branch(cwd).map(|branch| format!("--exclude={branch}"));
    let mut args = vec!["rev-list", "--count", "HEAD", "--not"];
    args.extend(own.as_deref());
    args.extend(["--branches", "--remotes", "--tags"]);
    crate::git::run(cwd, &args).ok().and_then(|count| count.trim().parse::<u32>().ok()).is_none_or(|count| count > 0)
}

/// One sweep in the runtime that owns the agents, with what it knows of
/// them. `shown`: the sessions open in a window. Nothing is archived while
/// the limit is Never, or while the pipelines cannot be read.
pub fn sweep_owned(manager: &crate::session::SessionManager, sink: &dyn EventSink, shown: &HashSet<String>) -> Result<Vec<SessionEntry>> {
    // Run archival is independent of the user's idle-retention preference.
    // Retry failed preservation after restart, without repeatedly stopping final workers
    // or re-archiving a conversation the person deliberately recovered.
    let host = crate::orchestration::host::ManagerHost::new(manager.sink().clone(), manager.clone());
    if let Ok(runs) = crate::orchestration::store::list() {
        for run in runs.iter().filter(|run| run.state.ended()) {
            host.retire_automatically(run, false);
        }
    }
    let Some(limit) = crate::store::settings::load().conversations.archive_after() else {
        return Ok(Vec::new());
    };
    let shells = manager.terminals().shells();
    let live: Vec<&str> = shells.iter().filter(|shell| !shell.exited).map(|shell| shell.session_id.as_str()).collect();
    let pipelines = Pipelines::load()?;
    // Asked once a sweep for each pull request: its author and reviewer share it.
    let asked = std::cell::RefCell::new(std::collections::HashMap::<(String, u64), bool>::new());
    let open = |project_path: &str, pr: &crate::issue_pipeline::PrLink| {
        let key = (project_path.to_string(), pr.number);
        if let Some(&open) = asked.borrow().get(&key) {
            return open;
        }
        let open = pull_request_open(project_path, pr);
        asked.borrow_mut().insert(key, open);
        open
    };
    sweep(
        sink,
        &Sweep {
            limit,
            now: Utc::now(),
            shown,
            busy: &|session| busy(manager, session, &live),
            taken_up: &|session| taken_up(manager, session),
            in_open_pipeline: &|session| pipelines.keep(&session.id, &open),
            local_work: &local_work,
            logs_written: &|session| logs_written(&session.id),
        },
    )
}

#[cfg(test)]
#[path = "session_archive_tests.rs"]
mod tests;
