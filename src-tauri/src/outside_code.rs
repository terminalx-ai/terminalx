//! Workspaces on code from another repository: a pull request from a fork, a
//! branch made from one, a copy of a session on one. Until a person starts
//! the setup there, nothing of that code runs by itself: Git hooks are off in
//! that worktree, the project's agent settings are not used, and its setup script, its "Run after setup" actions and the
//! copies of ignored files wait ([`crate::workspace_setup`]). Autopilot waits
//! until a person turns it on in the session.
//!
//! The session says whose code it is ([`FROM`]) for good, and whether its
//! setup still waits ([`HELD`]). The branch says it too, so that work started
//! from it later knows.

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::Result;

use crate::session::SessionManager;
use crate::store::index::{self, SessionEntry, TabEntry};

/// The session entry key for whose code it is: `owner/name`, or
/// [`SOMEBODY_ELSE`]. Kept among the entry's unknown fields, so a build that
/// knows nothing of it carries it along unchanged.
pub(crate) const FROM: &str = "outsideCode";
/// The session entry key which says that the setup waits for a person.
pub(crate) const HELD: &str = "outsideCodeHeld";
/// Where the repository is not known, as after its fork was deleted.
pub(crate) const SOMEBODY_ELSE: &str = "another repository";
/// Set on the branch, in the repository's own Git configuration.
const BRANCH_KEY: &str = "terminalxOutsideCode";
/// The modes in which an agent asks before it changes or runs anything.
const ASKING_MODES: [&str; 2] = ["plan", index::FIRST_RUN_PERMISSION_MODE];

pub(crate) const AUTOPILOT_WAITS: &str = "Off. This session works on code from another repository, so Autopilot starts only once you turn Auto PR on here.";

/// Whose code the session works on, when it is not the project's own.
pub(crate) fn from(entry: &SessionEntry) -> Option<&str> {
    entry.unknown.get(FROM).map(|from| from.as_str().unwrap_or(SOMEBODY_ELSE))
}

/// Whether the session's setup waits for a person to start it.
pub(crate) fn held(entry: &SessionEntry) -> bool {
    entry.unknown.contains_key(HELD)
}

pub(crate) fn mark(entry: &mut SessionEntry, from: &str, held: bool) {
    entry.unknown.insert(FROM.into(), from.into());
    if held { entry.unknown.insert(HELD.into(), true.into()); }
}

/// Autopilot pushes, and may merge. On such code only a person's own switch
/// in this very session starts it.
pub(crate) fn autopilot_waits(entry: &SessionEntry) -> bool {
    from(entry).is_some() && entry.auto_pr.on != Some(true)
}

/// A session from before the mark: its branch may still say whose code it is.
/// It is marked then, and waits as the others do. A branch that cannot be read waits.
pub(crate) fn found_on_its_branch(entry: &SessionEntry) -> bool {
    if from(entry).is_some() || entry.auto_pr.on == Some(true) { return false; }
    let Some(branch) = entry.branch.as_deref().filter(|_| Path::new(&entry.project_path).exists()) else { return false };
    let found = match of_branch(Path::new(&entry.project_path), branch) {
        Ok(None) => return false,
        Ok(Some(found)) => found,
        Err(error) => { log::warn!("Whose code {branch} holds could not be read: {error:#}"); return true }
    };
    if let Err(error) = index::update_session(&entry.id, |session| { mark(session, &found, false); Ok(()) }) {
        log::warn!("Mark session {} as on another repository's code: {error:#}", entry.id);
    }
    true
}

/// What somebody chose for Auto PR before the session was there, and so
/// before they were told whose code it is: that starts nothing.
pub(crate) fn chosen_before(entry: &SessionEntry, mut choice: crate::issue_pipeline::auto_pr::Choice) -> crate::issue_pipeline::auto_pr::Choice {
    if from(entry).is_some() && choice.on == Some(true) { choice.on = None; }
    choice
}

/// Have the first conversation ask before it does something. The mode in the
/// request may be a saved default, from a window or a phone that could not
/// show whose code it is; the person can change it in the session.
pub(crate) fn ask_first(tab: &mut TabEntry) {
    if ASKING_MODES.contains(&tab.permission_mode.as_str()) { return; }
    tab.permission_mode = index::FIRST_RUN_PERMISSION_MODE.into();
    // Codex can ask every time only in its terminal.
    if tab.transport == index::AgentTransport::ExperimentalCodexStdio { tab.transport = index::AgentTransport::Pty; }
}

/// Git's name for a key of `branch`'s section; only the section and the
/// variable are case-insensitive, and listed in lower case.
fn branch_config<'a>(config: &'a str, branch: &str) -> BTreeMap<&'a str, &'a str> {
    let prefix = format!("branch.{branch}.");
    config.split('\0').filter_map(|entry| {
        let (key, value) = entry.split_once('\n')?;
        key.strip_prefix(&prefix).filter(|variable| !variable.contains('.')).map(|variable| (variable, value))
    }).collect()
}

/// Whose code a local branch of `project` holds, when it is not the
/// project's own: as TerminalX wrote it there, or as `gh pr checkout` left
/// it. A branch that tracks a remote the person added is theirs.
pub(crate) fn of_branch(project: &Path, branch: &str) -> Result<Option<String>> {
    let branch = branch.strip_prefix("refs/heads/").unwrap_or(branch);
    if branch.is_empty() || branch.starts_with('-') { return Ok(None); }
    let config = crate::git::run(project, &["config", "--null", "--list"])?;
    if !crate::git::branch_exists(project, branch) {
        // A remote's, unless the repository fetches pull requests to that place.
        let name = format!("refs/remotes/{}", branch.strip_prefix("refs/remotes/").unwrap_or(branch));
        let pulls = config.split('\0').filter_map(|entry| entry.split_once('\n'))
            .filter(|(key, _)| key.starts_with("remote.") && key.ends_with(".fetch"))
            .filter_map(|(_, value)| value.trim_start_matches('+').split_once(':'))
            .any(|(source, place)| source.starts_with("refs/pull/") && name.starts_with(place.split('*').next().unwrap_or(place)));
        return Ok(pulls.then(|| SOMEBODY_ELSE.into()));
    }
    let found = branch_config(&config, branch);
    if let Some(from) = found.get(BRANCH_KEY.to_ascii_lowercase().as_str()) {
        return Ok(Some(if from.is_empty() { SOMEBODY_ELSE.into() } else { from.to_string() }));
    }
    let remotes: Vec<(&str, &str)> = config.split('\0').filter_map(|entry| entry.split_once('\n'))
        .filter_map(|(key, value)| Some((key.strip_prefix("remote.")?.strip_suffix(".url")?, value))).collect();
    let remote = found.get("remote").copied().unwrap_or_default();
    // A name, or `.` for this repository; else `gh` wrote the fork's address.
    let address = (!remote.is_empty() && remote != "." && !remotes.iter().any(|(name, _)| *name == remote)).then_some(remote);
    let repository = address.and_then(crate::github::remote_repo);
    // The refs of a pull request: `gh` tracks those only for another repository's.
    let pull = found.get("merge").is_some_and(|merge| merge.starts_with("refs/pull/"));
    let ours = !pull && address.is_none_or(|address| remotes.iter().any(|(_, url)| {
        *url == address || repository.as_deref().zip(crate::github::remote_repo(url).as_deref()).is_some_and(|(one, other)| one.eq_ignore_ascii_case(other))
    }));
    Ok((!ours).then(|| repository.unwrap_or_else(|| SOMEBODY_ELSE.into())))
}

/// Make a new worktree one that runs nothing of its code by itself, and say
/// on its branch whose code it is.
pub(crate) fn settle_worktree(worktree: &Path, branch: &str, from: &str) -> Result<()> {
    crate::git::hooks_off(worktree)?;
    crate::git::run(worktree, &["config", "--local", &format!("branch.{branch}.{BRANCH_KEY}"), from]).map(|_| ())
}

/// Whether a workspace may be packed for another machine. The other one would
/// not know that its setup waits, and start it.
pub(crate) fn may_be_sent(workspace: &Path) -> Result<()> {
    let waiting = crate::session_ops::sessions_within(index::load()?, workspace).into_iter().find(held);
    let Some(from) = waiting.as_ref().and_then(from) else { return Ok(()) };
    anyhow::bail!("This workspace has code from {from}, and its setup has not run yet. Look at the code and run the setup here before you send it to another machine.")
}

/// A person started the setup: the hooks run as in every other workspace,
/// the project's ignored files are copied, and the sessions in the workspace
/// no longer wait. What follows is the setup itself.
pub(crate) fn release(manager: &SessionManager, entry: &SessionEntry) -> Result<()> {
    let root = crate::session_ops::session_checkout_root(entry);
    crate::git::hooks_on(&root)?;
    let copied = crate::worktree_files::copy_on_create(Path::new(&entry.project_path), &root);
    let here: Vec<String> = crate::session_ops::sessions_within(index::load()?, &root).into_iter().map(|session| session.id).collect();
    let changed = index::update(|sessions| {
        Ok(sessions.iter_mut().filter(|session| session.id == entry.id || here.contains(&session.id)).filter_map(|session| {
            session.unknown.remove(HELD)?;
            if let Some(base) = session.worktree_base.as_mut() { base.file_copy = copied.clone(); }
            Some(session.clone())
        }).collect::<Vec<_>>())
    })?;
    for session in changed { manager.sink().emit("session_updated", &session); }
    Ok(())
}

#[cfg(all(test, unix))]
#[path = "outside_code_tests.rs"]
mod tests;
