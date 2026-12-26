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

use std::collections::{BTreeMap, BTreeSet};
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
/// Where it is on already, for the code that was there before.
const SWITCHED_ON_BEFORE: &str = "This folder is on another repository's code now, and Auto PR was turned on before that. Turn it off and on again to let Autopilot work on this code.";
/// How the note of a run begins that stopped for it. The window and the phone
/// know it by this, and say it at the switch instead of a plain "Off".
pub(crate) const RUN_STOPPED: &str = "Autopilot stopped because this folder is on code from ";

/// Said to the person at a run that stopped: why, and what to press.
pub(crate) fn why_a_run_stopped(from: &str) -> String {
    format!("{RUN_STOPPED}{from}; press Resume, or turn on Auto PR, to let it work on that code.")
}

/// Said where a run may not start in this session.
pub(crate) fn why_none_starts(entry: &SessionEntry) -> &'static str {
    if from(entry).is_none() && entry.auto_pr.on == Some(true) { SWITCHED_ON_BEFORE } else { AUTOPILOT_WAITS }
}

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

/// The commit of such a branch up to which a person said yes in a folder that
/// is no workspace made for it.
const SEEN_KEY: &str = "terminalxSeenCommit";
/// The worktree in which a person started the setup for such a branch
/// ([`crate::git::setup_ran`]). In the branch's own section, which Git takes
/// along when the branch is renamed.
const SETUP_KEY: &str = "terminalxSetupRan";

/// Whose code the folder at `cwd` stands on now, while no person has said yes
/// to it: another repository's branch, checked out here by hand or by an
/// agent, or work begun from one. Asked anew each time and kept nowhere, so it
/// ends as the folder goes to another branch.
pub(crate) fn unseen(cwd: &Path) -> Result<Option<String>> { Ok(not_seen(cwd)?.map(|stand| stand.from)) }

fn not_seen(cwd: &Path) -> Result<Option<Stand>> {
    let branch = crate::git::current_branch(cwd);
    let stands = stands_on(cwd, branch.as_deref().unwrap_or("HEAD"))?;
    let waits = without_a_yes(cwd, branch.as_deref(), &stands)?;
    // Begun there by hand or by an agent: it says so itself from now on, also
    // once the branch it came from is gone.
    if let Some(branch) = branch.filter(|_| stands.iter().any(|stand| stand.begun)) {
        if let Err(error) = what_it_says(cwd, &stands, waits.is_some()).and_then(|begun| begin_from(cwd, &branch, &begun)) {
            log::warn!("say on {branch} whose code it holds: {error:#}");
        }
    }
    Ok(waits.map(|waits| stands.into_iter().nth(waits)).unwrap_or_default())
}

/// The first of `stands` that no person has said yes to. Several branches may
/// have been begun from one of theirs, and each say so: a yes to one covers
/// what another holds as far as that was in what the person saw, and no more.
fn without_a_yes(cwd: &Path, branch: Option<&str>, stands: &[Stand]) -> Result<Option<usize>> {
    if stands.is_empty() { return Ok(None); }
    let head = crate::git::run(cwd, &["rev-parse", "--verify", "HEAD"])?;
    let (mut covered, mut open) = (BTreeSet::new(), Vec::new());
    for (index, stand) in stands.iter().enumerate() {
        if said_yes(cwd, branch, head.trim(), stand.on.as_deref())? { covered.extend(&stand.holds); } else { open.push(index); }
    }
    for index in open {
        let holds = &stands[index].holds;
        if holds.is_empty() || covered.is_empty() { return Ok(Some(index)); }
        let args: Vec<&str> = ["rev-list", "--max-count=1"].into_iter().chain(holds.iter().map(String::as_str))
            .chain(["--not"]).chain(covered.iter().map(|commit: &&String| commit.as_str())).collect();
        if !crate::git::run(cwd, &args)?.trim().is_empty() { return Ok(Some(index)); }
    }
    Ok(None)
}

fn of_section(cwd: &Path, branch: &str, key: &str) -> Result<String> {
    crate::git::run(cwd, &["config", "--default", "", "--get", &format!("branch.{branch}.{key}")]).map(|value| crate::git::path_line(&value).to_owned())
}

/// Whether a person said yes to what `branch` holds at `head`, or, where that
/// was begun from the branch `on`, to that one. In a workspace made for the
/// branch its setup is the yes, for the whole branch. Elsewhere a yes is to
/// one commit, since a pull may bring other programs behind the same settings,
/// and goes on over what is committed here on top of it.
fn said_yes(cwd: &Path, branch: Option<&str>, head: &str, on: Option<&str>) -> Result<bool> {
    if let (Some(on), Some(here)) = (on, crate::git::setup_ran(cwd)) {
        if of_section(cwd, on, SETUP_KEY)? == here { return Ok(true); }
    }
    let mut begun = Some(head.to_owned());
    if let Some(branch) = branch {
        let log = moves(cwd, branch)?;
        if only_committed_since(&log, head, &of_section(cwd, branch, SEEN_KEY)?) { return Ok(true); }
        begun = begun_at(&log, head);
    }
    let (Some(on), Some(begun)) = (on.filter(|on| Some(*on) != branch), begun) else { return Ok(false) };
    Ok(only_committed_since(&moves(cwd, on)?, &begun, &of_section(cwd, on, SEEN_KEY)?))
}

/// Where a branch has been, newest first: the commit, and what brought it
/// there. Empty when the repository keeps no such list.
fn moves(cwd: &Path, branch: &str) -> Result<Vec<(String, String)>> {
    let log = crate::git::run(cwd, &["log", "-g", "-z", "--format=%H %gs", &format!("refs/heads/{branch}"), "--"])?;
    Ok(log.split('\0').filter_map(|entry| entry.split_once(' ')).map(|(commit, what)| (commit.to_owned(), what.to_owned())).collect())
}

/// Work done here, which brings nothing of anybody else's.
fn done_here(what: &str) -> bool {
    ["commit: ", "commit (amend): ", "Branch: renamed "].iter().any(|start| what.starts_with(start))
}

/// Whether the branch came from `since` to `at` by commits made here alone.
fn only_committed_since(log: &[(String, String)], at: &str, since: &str) -> bool {
    if since.is_empty() { return false; }
    if at == since { return true; }
    for (commit, what) in log.iter().skip_while(|(commit, _)| commit != at) {
        if commit == since { return true; }
        if !done_here(what) { return false; }
    }
    false
}

/// How Git writes down that a branch was made.
const CREATED: &str = "branch: Created from ";

/// The commit at which the branch was made, if only commits made here followed.
fn begun_at(log: &[(String, String)], head: &str) -> Option<String> {
    for (commit, what) in log.iter().skip_while(|(commit, _)| commit != head) {
        if what.starts_with(CREATED) { return Some(commit.clone()); }
        if !done_here(what) { return None; }
    }
    None
}

/// Whether what the project trusts its agents with waits in this folder. What
/// cannot be read in a repository waits.
pub(crate) fn waits_in(cwd: &Path) -> bool {
    crate::git::setup_waits(cwd) || match unseen(cwd) {
        Ok(from) => from.is_some(),
        Err(error) => { log::warn!("Whose code {} holds could not be read: {error:#}", cwd.display()); true }
    }
}

/// A person looked at the commit they were shown, and lets it be used here.
pub(crate) fn seen(cwd: &Path, shown: &str) -> Result<()> {
    let branch = crate::git::current_branch(cwd).ok_or_else(|| anyhow::anyhow!("This folder is on no branch. Check out a branch first."))?;
    let head = crate::git::run(cwd, &["rev-parse", "--verify", "HEAD"])?;
    anyhow::ensure!(head.trim() == shown, "The branch moved while you were looking. Look at it again.");
    crate::git::run(cwd, &["config", "--local", &format!("branch.{branch}.{SEEN_KEY}"), shown]).map(|_| ())
}

/// A person started the setup of the workspace at `cwd`: the yes for the
/// branch it is on.
pub(crate) fn setup_started(cwd: &Path) -> Result<()> {
    let (Some(here), Some(branch)) = (crate::git::setup_ran(cwd), crate::git::current_branch(cwd)) else { return Ok(()) };
    crate::git::run(cwd, &["config", "--local", &format!("branch.{branch}.{SETUP_KEY}"), &here]).map(|_| ())
}

/// `new` was begun in the folder at `cwd` from another repository's code: it
/// says so itself from now on, whatever becomes of the branch it came from. A
/// yes to that one goes along.
pub(crate) fn begin_from(cwd: &Path, new: &str, begun: &Begun) -> Result<()> {
    let set = |key: &str, value: &str| crate::git::run(cwd, &["config", "--local", &format!("branch.{new}.{key}"), value]).map(|_| ());
    set(BRANCH_KEY, &begun.from)?;
    if let Some(commit) = &begun.seen { set(SEEN_KEY, commit)?; }
    if let Some(here) = &begun.setup { set(SETUP_KEY, here)?; }
    Ok(())
}

/// What a branch made in a folder has to say of its code.
pub(crate) struct Begun { from: String, seen: Option<String>, setup: Option<String> }

/// Asked in the folder before a branch is made there.
pub(crate) fn before_beginning(cwd: &Path) -> Result<Option<Begun>> {
    let branch = crate::git::current_branch(cwd);
    let stands = stands_on(cwd, branch.as_deref().unwrap_or("HEAD"))?;
    if stands.is_empty() { return Ok(None); }
    let waits = without_a_yes(cwd, branch.as_deref(), &stands)?.is_some();
    what_it_says(cwd, &stands, waits).map(Some)
}

fn what_it_says(cwd: &Path, stands: &[Stand], waits: bool) -> Result<Begun> {
    let from = stands.first().map_or_else(|| SOMEBODY_ELSE.to_owned(), |stand| stand.from.clone());
    if waits { return Ok(Begun { from, seen: None, setup: None }); }
    let head = crate::git::run(cwd, &["rev-parse", "--verify", "HEAD"])?.trim().to_owned();
    // By the setup only where that was the yes to all of it.
    let mut setup = crate::git::setup_ran(cwd);
    for stand in stands {
        let said = stand.on.as_deref().map(|on| of_section(cwd, on, SETUP_KEY)).transpose()?;
        if said != setup { setup = None; }
    }
    Ok(Begun { from, seen: Some(head), setup })
}

/// What an agent's environment gets for a start in `cwd`, so that no Git hook
/// runs in what it starts while the folder waits. The person's own terminal
/// has them as ever. Not only for the branch the folder is on: a branch the
/// agent makes from there holds the same code. It starts anew as soon as the
/// folder no longer waits.
///
/// By the variable Git itself hands `-c` on with, and not `GIT_CONFIG_COUNT`:
/// an agent that keeps variables with KEY in their names from its commands
/// would leave Git a count without its keys, and every Git command would fail.
/// Written as every version of Git reads it, and as Claude Code does, which
/// adds its own behind this and refuses what it cannot follow.
fn without_hooks() -> (String, String) {
    let ours = "'core.hookspath=/dev/null'";
    let given = std::env::var(PARAMETERS).ok().filter(|given| !given.trim().is_empty());
    (PARAMETERS.into(), given.map_or_else(|| ours.into(), |given| format!("{given} {ours}")))
}

const PARAMETERS: &str = "GIT_CONFIG_PARAMETERS";

/// The agents that were started in a folder that waited, by session and tab.
static STARTED_CAREFULLY: std::sync::Mutex<BTreeSet<(String, String)>> = std::sync::Mutex::new(BTreeSet::new());

/// An agent starts in `cwd`: its variables, and how it was started is kept.
pub(crate) fn starting(session_id: &str, tab_id: &str, cwd: &Path) -> Option<(String, String)> {
    let waits = waits_in(cwd);
    let agent = (session_id.to_owned(), tab_id.to_owned());
    let mut started = STARTED_CAREFULLY.lock().unwrap_or_else(|error| error.into_inner());
    if waits { started.insert(agent); } else { started.remove(&agent); }
    waits.then(without_hooks)
}

/// Whether the folder would be answered for otherwise now than as the tab's
/// agent started, so that it has to start anew. One this runtime did not start
/// counts as started without a care.
pub(crate) fn answers_otherwise(session_id: &str, tab_id: &str, cwd: &Path) -> bool {
    let before = STARTED_CAREFULLY.lock().unwrap_or_else(|error| error.into_inner()).contains(&(session_id.to_owned(), tab_id.to_owned()));
    waits_in(cwd) != before
}

/// Said at a queued message that waits for it.
pub(crate) const HELD_MESSAGE: &str = "What may run in this folder has changed since the agent started. The follow-up is still held. Use Send now to start the agent anew with it, or delete it.";

/// Why a message is refused that cannot be held.
pub(crate) const STILL_AT_WORK: &str = "What may run in this folder has changed since the agent started, and it still has something open from before. Stop the agent, then send the message again.";

/// The same to a guest of a shared chat.
pub(crate) const HOST_FIRST: &str = "What may run in this folder has changed since the agent started. The person who shares this chat has to send the next message.";

/// What the window shows of such a folder, and the person is asked about.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InFolder {
    pub from: String,
    pub branch: String,
    pub commit: String,
    /// The branch is the project's own, and took theirs in.
    pub taken_in: bool,
}

/// The folder a session works in, where it is on such a branch. A workspace
/// made for one says it by its setup instead.
pub(crate) fn in_folder(entry: &SessionEntry) -> Result<Option<InFolder>> {
    let cwd = Path::new(&entry.cwd);
    if entry.is_quick() || held(entry) || !cwd.is_dir() { return Ok(None); }
    let Some(Stand { on, from, begun, .. }) = not_seen(cwd)? else { return Ok(None) };
    let commit = crate::git::run(cwd, &["rev-parse", "--verify", "HEAD"])?.trim().to_owned();
    let taken_in = !begun && on != crate::git::current_branch(cwd);
    let branch = crate::git::current_branch(cwd).unwrap_or_else(|| format!("no branch, at {}", commit.chars().take(12).collect::<String>()));
    Ok(Some(InFolder { from, branch, commit, taken_in }))
}

/// Said in the chat of an agent that is stopped for it.
pub(crate) const STARTS_ANEW: &str = "What may run in this folder has changed, so the agent starts anew with the next message. The conversation stays; a command it had left running in the background was ended.";

/// What an automation's run ends with whose background command was ended so.
pub(crate) const RUN_LOST: &str = "What may run in the folder has changed. The agent started anew, which ended the background command this run was waiting for.";

/// The session entry key for whose code its folder stood on as a person turned
/// Auto PR on there. Their switch counts for that code: a folder that goes to
/// another repository's later is not what they said it to.
const SWITCHED_ON: &str = "outsideCodeSwitchedOn";

/// Whether Autopilot waits in a session that does not say itself whose code it
/// works on ([`autopilot_waits`]): one from before the mark, whose branch may
/// say it, or one whose folder is on such a branch now, for as long as it is.
/// A branch that cannot be read waits.
pub(crate) fn found_on_its_branch(entry: &SessionEntry) -> bool {
    waits_on_its_branch(entry).map(|from| from.is_some()).unwrap_or_else(|error| {
        log::warn!("Whose code session {} works on could not be read: {error:#}", entry.id);
        true
    })
}

/// Whose code a run already going waits for, asked at each of its steps. An error says
/// that Git could not answer, and is for the step to judge: one failed look is
/// no reason to stop a run, and reason enough not to push.
pub(crate) fn a_run_waits(entry: &SessionEntry) -> Result<Option<String>> {
    if autopilot_waits(entry) { return Ok(from(entry).map(str::to_owned)); }
    waits_on_its_branch(entry)
}

/// Another repository's code in the session's folder, and the branch it is on.
/// That need not be the one the session was made on.
fn in_its_folder(entry: &SessionEntry) -> Result<Option<(String, Stand)>> {
    let now = crate::git::current_branch(Path::new(&entry.cwd)).or_else(|| entry.branch.clone());
    let Some(branch) = now.filter(|_| Path::new(&entry.project_path).exists()) else { return Ok(None) };
    Ok(stands_on(Path::new(&entry.project_path), &branch)?.into_iter().next().map(|stand| (branch, stand)))
}

fn waits_on_its_branch(entry: &SessionEntry) -> Result<Option<String>> {
    if from(entry).is_some() { return Ok(None); }
    let Some((branch, Stand { on, from: found, .. })) = in_its_folder(entry)? else { return Ok(None) };
    if entry.auto_pr.on == Some(true) {
        let given = entry.unknown.get(SWITCHED_ON).and_then(|from| from.as_str()) == Some(found.as_str());
        return Ok((!given && unseen(Path::new(&entry.cwd))?.is_some()).then_some(found));
    }
    // Kept with a session whose own branch says it. A folder that only stands
    // on it now goes back to another, and then nothing of this may be left.
    let own = crate::git::is_linked_worktree(Path::new(&entry.cwd)) && entry.branch.as_deref() == Some(branch.as_str()) && on.as_deref() == Some(branch.as_str());
    if own {
        if let Err(error) = index::update_session(&entry.id, |session| { mark(session, &found, false); Ok(()) }) {
            log::warn!("Mark session {} as on another repository's code: {error:#}", entry.id);
        }
    }
    Ok(Some(found))
}

/// Whose code a person turns Auto PR on for in this session, when that is not
/// the project's own.
pub(crate) fn switched_on_for(session_id: &str) -> Option<String> {
    let entry = index::get(session_id).ok()?;
    from(&entry).map(str::to_owned).or_else(|| in_its_folder(&entry).ok().flatten().map(|(_, stand)| stand.from))
}

pub(crate) fn keep_switched_on(entry: &mut SessionEntry, from: Option<String>) {
    match from {
        Some(from) => { entry.unknown.insert(SWITCHED_ON.into(), from.into()); }
        None => { entry.unknown.remove(SWITCHED_ON); }
    }
}

/// What somebody chose for Auto PR before the session was there, and so
/// before they were told whose code it is: that starts nothing.
pub(crate) fn chosen_before(entry: &SessionEntry, mut choice: crate::issue_pipeline::auto_pr::Choice) -> crate::issue_pipeline::auto_pr::Choice {
    if choice.on == Some(true) && (from(entry).is_some() || !matches!(in_its_folder(entry), Ok(None))) { choice.on = None; }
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

type Section<'a> = BTreeMap<&'a str, &'a str>;

/// What `config` says of each local branch. Only the first and the last part
/// of such a key are case-insensitive, and listed in lower case.
fn sections(config: &str) -> BTreeMap<&str, Section<'_>> {
    let mut sections: BTreeMap<&str, Section<'_>> = BTreeMap::new();
    for (key, value) in config.split('\0').filter_map(|entry| entry.split_once('\n')) {
        let Some((branch, variable)) = key.strip_prefix("branch.").and_then(|key| key.rsplit_once('.')) else { continue };
        sections.entry(branch).or_default().insert(variable, value);
    }
    sections
}

/// Whose code a local branch holds by what its own section says, when it is
/// not the project's: as TerminalX wrote it there, or as `gh pr checkout` left
/// it. A branch that tracks a remote the person added is theirs.
fn said_by(config: &str, section: &Section<'_>) -> Option<String> {
    if let Some(from) = section.get(BRANCH_KEY.to_ascii_lowercase().as_str()) {
        return Some(if from.is_empty() { SOMEBODY_ELSE.into() } else { from.to_string() });
    }
    let remotes: Vec<(&str, &str)> = config.split('\0').filter_map(|entry| entry.split_once('\n'))
        .filter_map(|(key, value)| Some((key.strip_prefix("remote.")?.strip_suffix(".url")?, value))).collect();
    let remote = section.get("remote").copied().unwrap_or_default();
    // A name, or `.` for this repository; else `gh` wrote the fork's address.
    let address = (!remote.is_empty() && remote != "." && !remotes.iter().any(|(name, _)| *name == remote)).then_some(remote);
    let repository = address.and_then(crate::github::remote_repo);
    // The refs of a pull request: `gh` tracks those only for another repository's.
    let pull = section.get("merge").is_some_and(|merge| merge.starts_with("refs/pull/"));
    let ours = !pull && address.is_none_or(|address| remotes.iter().any(|(_, url)| {
        *url == address || repository.as_deref().zip(crate::github::remote_repo(url).as_deref()).is_some_and(|(one, other)| one.eq_ignore_ascii_case(other))
    }));
    (!ours).then(|| repository.unwrap_or_else(|| SOMEBODY_ELSE.into()))
}

/// Another repository's code that a branch or a commit holds, and the local
/// branch which says whose it is. `begun`: the branch asked about was made at
/// a commit of theirs, and does not say so.
/// `holds`: the commits of that branch which it holds, but for one that says it itself.
struct Stand { on: Option<String>, from: String, begun: bool, holds: BTreeSet<String> }

/// Whose code `target`, a branch or a commit of `project`, holds when it is not
/// the project's own.
pub(crate) fn of_branch(project: &Path, target: &str) -> Result<Option<String>> {
    Ok(stands_on(project, target)?.into_iter().next().map(|stand| stand.from))
}

/// All of it: by what the branch says itself, or because it was begun from a
/// local branch that says so, or took one in, and the project has not
/// ([`own_commits`]).
///
/// Asked at every message and every look at a folder. Whoever looks after a
/// project may have a hundred branches of others: one call for all of them.
fn stands_on(project: &Path, target: &str) -> Result<Vec<Stand>> {
    let target = target.strip_prefix("refs/heads/").unwrap_or(target);
    if target.is_empty() || target.starts_with('-') { return Ok(Vec::new()); }
    let config = crate::git::run(project, &["config", "--null", "--list"])?;
    let sections = sections(&config);
    let mut said: BTreeMap<&str, String> = sections.iter().filter_map(|(name, section)| Some((*name, said_by(&config, section)?))).collect();
    // The places to which the repository fetches pull requests.
    let pulls: Vec<&str> = config.split('\0').filter_map(|entry| entry.split_once('\n'))
        .filter(|(key, _)| key.starts_with("remote.") && key.ends_with(".fetch"))
        .filter_map(|(_, value)| value.trim_start_matches('+').split_once(':'))
        .filter(|(source, _)| source.starts_with("refs/pull/")).map(|(_, place)| place.split('*').next().unwrap_or(place)).collect();
    if said.is_empty() && pulls.is_empty() { return Ok(Vec::new()); }

    let listed = crate::git::run(project, &["for-each-ref", "--format=%(refname) %(objectname) %(symref)", "refs/heads", "refs/remotes"])?;
    let refs: Refs<'_> = listed.lines().filter_map(|line| {
        let mut parts = line.split(' ');
        Some((parts.next()?, (parts.next()?, parts.next().unwrap_or_default())))
    }).collect();
    let here = format!("refs/heads/{target}");
    let local = refs.contains_key(here.as_str());
    if local {
        if let Some(from) = said.remove(target) { return Ok(vec![Stand { on: Some(target.into()), from, begun: false, holds: BTreeSet::new() }]); }
    } else {
        let name = format!("refs/remotes/{}", target.strip_prefix("refs/remotes/").unwrap_or(target));
        if pulls.iter().any(|place| name.starts_with(place)) { return Ok(vec![Stand { on: None, from: SOMEBODY_ELSE.into(), begun: false, holds: BTreeSet::new() }]); }
    }
    said.retain(|name, _| refs.contains_key(format!("refs/heads/{name}").as_str()));
    if said.is_empty() { return Ok(Vec::new()); }
    let tip = if local { refs[here.as_str()].0.to_owned() } else {
        let commit = |name: &str| crate::git::run(project, &["rev-parse", "--verify", "--quiet", "--end-of-options", &format!("{name}^{{commit}}")]).ok();
        // Nothing to begin from: who asked finds that out.
        let Some(tip) = [target, &format!("refs/remotes/{target}"), &format!("refs/remotes/origin/{target}")].into_iter().find_map(commit) else { return Ok(Vec::new()) };
        tip.trim().to_owned()
    };

    let own = own_commits(project, &sections, &refs, &said);
    if own.is_empty() {
        // No branch to compare with, so where theirs has been before could be
        // the project's own; where it is now is theirs.
        let merged = crate::git::run(project, &["for-each-ref", "--format=%(refname:lstrip=2)", &format!("--merged={tip}"), "refs/heads"])?;
        let merged: BTreeSet<&str> = merged.lines().collect();
        return Ok(said.into_iter().filter(|(name, _)| merged.contains(name))
            .map(|(name, from)| Stand { on: Some(name.into()), from, begun: false, holds: refs.get(format!("refs/heads/{name}").as_str()).map(|(commit, _)| commit.to_string()).into_iter().collect() }).collect());
    }
    let beyond = |commit: &str| crate::git::run(project, &[&["rev-list", commit, "--not"], own.as_slice()].concat());
    let listed = beyond(&tip)?;
    let mut holds: BTreeSet<&str> = listed.lines().collect();
    if holds.is_empty() { return Ok(Vec::new()); }
    // After a rebase it holds none of their commits by number, but it was made at one.
    let made = if local { moves(project, target)?.pop().filter(|(_, what)| what.starts_with(CREATED)).map(|(commit, _)| commit) } else { None };
    let made = match made { Some(commit) if holds.contains(commit.as_str()) || !beyond(&commit)?.is_empty() => Some(commit), _ => None };
    holds.extend(made.as_deref());

    // Where each of theirs is, and where it has been: it may have moved on since.
    let mut been: BTreeMap<&str, BTreeSet<&str>> = said.keys().map(|name| (*name, refs.get(format!("refs/heads/{name}").as_str()).map(|(commit, _)| *commit).into_iter().collect())).collect();
    let theirs: Vec<String> = said.keys().map(|name| format!("refs/heads/{name}")).collect();
    let mut args = vec!["log", "-g", "--format=%H %gD"];
    args.extend(theirs.iter().map(String::as_str));
    args.push("--");
    let log = crate::git::run(project, &args)?;
    for (commit, place) in log.lines().filter_map(|line| line.split_once(' ')) {
        let Some(name) = place.strip_prefix("refs/heads/").and_then(|place| place.rsplit_once("@{")).map(|(name, _)| name) else { continue };
        if let Some(been) = been.get_mut(name) { been.insert(commit); }
    }
    Ok(said.into_iter().filter(|(name, _)| !been[name].is_disjoint(&holds)).map(|(name, from)| {
        let begun = made.as_deref().is_some_and(|made| been[name].contains(made));
        Stand { on: Some(name.into()), from, begun, holds: been[name].intersection(&holds).map(|commit| commit.to_string()).collect() }
    }).collect())
}

/// Each local and remote branch: its commit, and the branch it stands for.
type Refs<'a> = BTreeMap<&'a str, (&'a str, &'a str)>;

/// The commits up to which code is the project's own, whoever wrote it: its
/// default branch, the base branch a person chose for it, and the branches
/// that by custom take work in. As the project's own remotes have them, where
/// only who may push there can bring something in. Not every remote: somebody
/// may have added another repository to look at it. A local one counts only
/// where none of those has it, and then not by its name alone, which an agent
/// may give to any branch.
fn own_commits<'a>(project: &Path, sections: &BTreeMap<&str, Section<'_>>, refs: &Refs<'a>, said: &BTreeMap<&str, String>) -> Vec<&'a str> {
    const TAKE_WORK_IN: [&str; 4] = ["develop", "dev", "trunk", "next"];
    let mut remotes: BTreeSet<&str> = ["origin", "upstream"].into();
    let named = |remotes: &BTreeSet<&str>| -> BTreeSet<&str> {
        remotes.iter().filter_map(|remote| {
            let (_, head) = refs.get(format!("refs/remotes/{remote}/HEAD").as_str())?;
            head.strip_prefix(format!("refs/remotes/{remote}/").as_str())
        }).collect()
    };
    let or_usual = |names: BTreeSet<&'a str>| if names.is_empty() { ["main", "master"].into() } else { names };
    // The remote that the default branch follows is the project too.
    for name in or_usual(named(&remotes)) {
        if said.contains_key(name) { continue; }
        remotes.extend(sections.get(name).and_then(|section| section.get("remote")).copied().filter(|remote| !remote.is_empty() && *remote != "."));
    }
    let defaults = or_usual(named(&remotes));

    let settings = crate::git::settings_of(project);
    let base = settings.default_base_branch.as_deref().filter(|base| !base.is_empty());
    let mut own = Vec::new();
    for (name, chosen) in defaults.iter().map(|name| (*name, false)).chain(base.map(|base| (base, true))) {
        let mut places: Vec<String> = remotes.iter().map(|remote| format!("refs/remotes/{remote}/{name}")).collect();
        if chosen {
            // Their choice may name the remote, or have it from the setting beside it.
            places.push(format!("refs/remotes/{name}"));
            places.extend(settings.remote.as_deref().map(|remote| format!("refs/remotes/{remote}/{name}")));
        }
        let before = own.len();
        own.extend(places.iter().filter_map(|place| refs.get(place.as_str())).map(|(commit, _)| *commit));
        if own.len() == before && !said.contains_key(name) { own.extend(refs.get(format!("refs/heads/{name}").as_str()).map(|(commit, _)| *commit)); }
    }
    for remote in &remotes {
        let place = format!("refs/remotes/{remote}/");
        own.extend(refs.iter().filter_map(|(name, (commit, _))| Some((name.strip_prefix(place.as_str())?, *commit)))
            .filter(|(name, _)| TAKE_WORK_IN.contains(name) || name.starts_with("release/")).map(|(_, commit)| commit));
    }
    own.sort_unstable();
    own.dedup();
    own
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
