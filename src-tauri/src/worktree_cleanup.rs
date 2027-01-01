//! Bulk clean-up of worktrees across the projects open on one host.
//!
//! This runs on the host that owns the worktrees: in the desktop app for
//! local projects, in the workspace runtime for a cloud VM. A path is only
//! ever resolved, inspected and removed where it lives.
//!
//! [`scan`] only reads (apart from fetching a project's default branch when a
//! worktree's commits are not on any remote, to see whether they were merged).
//! It lists every worktree git knows for each open project with one verdict:
//!
//! - **protected**: the repository's primary worktree, the root of any open
//!   project (also one nested inside the worktree, or reached through a
//!   symlink or another spelling of the path), a worktree that has another
//!   worktree checked out inside it, or a locked worktree. Never removable,
//!   whatever a request says.
//! - **active**: an agent is running or waiting for an answer, a terminal is
//!   open, or some process has its working directory there. Nothing is ever
//!   stopped to make a worktree removable.
//! - **inProgress** / **dirty**: a merge, rebase, cherry-pick, revert or
//!   bisect is under way, or there are modified, staged, conflicted or
//!   untracked files.
//! - **unpushed**: commits that no remote has and that are not in the default
//!   branch as the remote has it now.
//! - **unverifiable**: the answer could not be established (not a working
//!   tree of the project, files hidden from `git status`, submodules, another
//!   checkout inside an ignored folder, git failing, a pull request created
//!   from it that GitHub has not yet confirmed). Unknown is never read as
//!   clean.
//! - **ignoredData**: clean, but it holds ignored files that are not known
//!   build or dependency output (`.env`, a local database). Removable only
//!   when the request says so for that worktree. Known output is a fixed list
//!   of names (`node_modules`, `target`, `.build`, ...) plus what the
//!   repository itself declares regenerable in [`DECLARED_FILE`] on its
//!   default branch.
//! - **eligible**: none of the above.
//!
//! [`remove`] inspects each named worktree again, immediately before it is
//! removed, and removes it only if the verdict and everything it rests on
//! (commit, branch, changed files, ignored files, sessions) is what the
//! person was shown: the scan's `token`. Git is not forced, so it refuses by
//! itself if a file appeared in between. The branch always stays. Sessions
//! keep their conversations and are filed under the project as belonging to
//! a removed workspace, unless the request asks for them to be deleted.
//!
//! A removal says how far it is while it runs ([`Progress`]): which worktree
//! it is on, the step, and what each one came to as soon as that is known.
//! Reporting changes nothing about what is removed, and neither does being
//! told to stop: that is only read between worktrees, never during one.

use std::cell::OnceCell;
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::git;
use crate::issue_pipeline::admission;
use crate::landed::{self, Fetch};
use crate::session_ops;
use crate::sink::EventSink;
use crate::store::index::{self, SessionEntry, TabStatus};
use crate::store::projects::Project;

/// How many file names a verdict spells out before it says "and N more".
const NAMED: usize = 5;

/// Ignored directories and files that a build or an install makes again.
const DISPOSABLE_NAMES: &[&str] = &[
    "node_modules", "target", "dist", "build", "out", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", ".vite", ".svelte-kit", ".angular", ".expo",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".venv", "venv", ".gradle", ".build", "Pods", "DerivedData", "coverage", ".nyc_output",
    ".eslintcache", ".stylelintcache", ".DS_Store", "Thumbs.db",
];
const DISPOSABLE_SUFFIXES: &[&str] = &[".pyc", ".pyo", ".o", ".obj", ".class", ".tsbuildinfo"];

/// Where a repository lists the ignored paths of its own that a build makes
/// again (`src-tauri/gen/`, a downloaded sidecar), one pattern a line. It is
/// read from the default branch, never from the worktree being judged: a
/// branch cannot declare its own files disposable. A pattern is a path from
/// the repository's root; `*` and `?` match within a name, `**` any number of
/// folders, and a trailing `/` matches folders only. It covers what is below
/// it too. A pattern made only of wildcards, or that climbs out with `..`, is
/// ignored. `#` starts a comment.
pub const DECLARED_FILE: &str = ".terminalx/cleanup";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Verdict {
    Eligible,
    IgnoredData,
    Protected,
    Active,
    InProgress,
    Dirty,
    Unpushed,
    Unverifiable,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionImpact {
    pub id: String,
    pub title: String,
    pub modified: String,
    /// What it is doing now, when it is doing anything.
    pub live: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub project_path: String,
    /// Resolved on this host; what a removal names.
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    /// Lives in the project's own worktree folder.
    pub managed: bool,
    pub verdict: Verdict,
    /// Why it is not eligible. `None` when it is.
    pub reason: Option<String>,
    /// The same in a few words, for a row that has no room for a sentence
    /// ("2 uncommitted files"). `None` when it is eligible, protected or
    /// could not be checked.
    pub brief: Option<String>,
    /// The newest of its last commit and its sessions' last change.
    pub last_activity: Option<String>,
    pub sessions: Vec<SessionImpact>,
    /// Ignored entries that a build makes again, and would go with it.
    pub disposable: Vec<String>,
    /// Ignored entries that may be local data.
    pub ignored_data: Vec<String>,
    /// Stands for everything this verdict rests on.
    pub token: String,
    /// When this worktree belongs to an agent team (swarm), its swarm id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm_id: Option<String>,
    /// Human-readable title of the agent team (swarm) that owns this worktree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarm_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScan {
    pub path: String,
    pub name: String,
    /// Why nothing is listed, when nothing can be.
    pub note: Option<String>,
    pub candidates: Vec<Candidate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveItem {
    pub project_path: String,
    pub path: String,
    pub token: String,
    /// Delete the conversations of the sessions in it too. Otherwise they
    /// are kept and filed under the project.
    #[serde(default)]
    pub delete_sessions: bool,
    /// The person chose to remove it although it holds ignored local files.
    #[serde(default)]
    pub accept_ignored: bool,
    /// What the review measured it at. When given, the tree is not walked a
    /// second time and this is what the result reports, marked as an estimate.
    #[serde(default)]
    pub estimated_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_failure: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Removed,
    /// It was gone before this call: an earlier one removed it.
    AlreadyRemoved,
    Skipped,
    Failed,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ItemResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    // Boxed: a failure carries its log and detail, and Progress::Finished holds this result.
    pub archive_failure: Option<Box<crate::archive_script::Failure>>,
    pub project_path: String,
    pub path: String,
    pub outcome: Outcome,
    pub reason: Option<String>,
    pub freed_bytes: u64,
    /// `freed_bytes` is what the review measured, not a walk made just before the removal.
    pub freed_estimated: bool,
    /// The branch it was on, which stays.
    pub kept_branch: Option<String>,
    pub sessions_kept: Vec<String>,
    pub sessions_deleted: Vec<String>,
}

/// How much of what is alive keeps a worktree where it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Activity {
    /// Anything: a turn, an agent's process even when it sits idle at its
    /// prompt, a terminal, any process whose working directory is there. The
    /// bulk clean-up stops nothing, so all of it counts.
    Anything,
    /// A turn that is running or waiting, or a terminal the reader opened.
    /// An agent the app started that sits idle at its prompt is not work in
    /// progress: the removal that follows this check stops it, as the
    /// removal dialog does. A tab that follows its terminal (#437) and is a
    /// shell now, or holds an agent the reader started by hand, is theirs
    /// like any terminal they opened.
    Engaged,
}

/// The desktop's event for [`Progress`], with the id of the removal it belongs
/// to. A cloud runtime sends the same to the caller as `cleanup.progress`.
pub const PROGRESS_EVENT: &str = "worktree_cleanup_progress";

/// What a removal is doing to the worktree it is on.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Step {
    Archiving,
    /// Walking the tree to see what removing it frees.
    Measuring,
    /// Reading it again, to compare with what was reviewed.
    Checking,
    /// Git is removing it.
    Removing,
    /// Filing, or deleting, the sessions that ran in it.
    Sessions,
}

/// How far a removal is. `index` counts from 0 over the `total` worktrees of
/// the call. A worktree that is not attempted, because the removal was told
/// to stop, is only ever `Finished`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Progress {
    Started { index: usize, total: usize, project_path: String, path: String },
    Step { index: usize, total: usize, path: String, step: Step },
    Finished { index: usize, total: usize, result: ItemResult },
}

/// A progress report with the id of the removal it belongs to, as it is sent:
/// the report's own fields, and `run`.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct OfRun<'a, T: Serialize> {
    pub run: &'a str,
    #[serde(flatten)]
    pub progress: &'a T,
}

/// How a removal is followed while it runs. Neither part changes what is
/// removed.
#[derive(Clone, Copy, Default)]
pub struct Watch<'a> {
    /// Told each [`Progress`], in order.
    pub report: Option<&'a dyn Fn(&Progress)>,
    /// Set to leave the worktrees that were not started yet. The one under
    /// way is always finished.
    pub stop: Option<&'a AtomicBool>,
}

impl Watch<'_> {
    fn tell(&self, progress: Progress) {
        if let Some(report) = self.report {
            report(&progress);
        }
    }

    fn stopped(&self) -> bool {
        self.stop.is_some_and(|stop| stop.load(Ordering::SeqCst))
    }
}

/// Why a worktree was left when the removal was told to stop.
pub const STOPPED: &str = "Not attempted: the clean-up was stopped.";

/// What is running on this host right now.
#[derive(Debug, Clone, Default)]
pub struct Live {
    /// Open terminals whose process is alive: `(pane id, directory)`.
    pub panes: Vec<(String, PathBuf)>,
    /// Agent tabs with a live process: `(session id, tab id)`.
    pub tabs: HashSet<(String, String)>,
    /// Agent tabs in a turn or waiting on an answer, where the host knows
    /// more than the session index says (a permission a runtime holds open).
    pub turns: HashSet<(String, String)>,
    /// The working directory of every process that could be read.
    pub process_dirs: Vec<PathBuf>,
}

impl Live {
    /// Read the terminals, the agents `running` knows, and the machine's
    /// processes.
    pub fn observe(terminals: &crate::pty::Terminals, sessions: &[SessionEntry], running: &dyn Fn(&str, &str) -> bool) -> Self {
        let panes = terminals.panes().into_iter().filter(|pane| pane.running).map(|pane| (pane.id, canonical(Path::new(&pane.cwd)))).collect();
        let tabs = sessions
            .iter()
            .flat_map(|session| session.tabs.iter().map(move |tab| (session.id.clone(), tab.id.clone())))
            .filter(|(session, tab)| running(session, tab))
            .collect();
        Self { panes, tabs, turns: HashSet::new(), process_dirs: process_dirs() }
    }

    fn session(&self, session: &SessionEntry, activity: Activity) -> Option<String> {
        if session.tabs.iter().any(|tab| tab.status == TabStatus::Waiting) {
            return Some("waiting for an answer".into());
        }
        let idle_counts = activity == Activity::Anything;
        let is = |set: &HashSet<(String, String)>, tab: &crate::store::index::TabEntry| set.contains(&(session.id.clone(), tab.id.clone()));
        if session.tabs.iter().any(|tab| tab.status == TabStatus::InProgress || is(&self.turns, tab) || (idle_counts && is(&self.tabs, tab))) {
            return Some("an agent is running".into());
        }
        // What a tab's terminal holds when the reader put it there, not the
        // app. Where an idle agent counts, it is covered by the lines around.
        let open = |tab: &crate::store::index::TabEntry| !idle_counts && self.panes.iter().any(|(pane, _)| *pane == tab.pane_id());
        if session.tabs.iter().any(|tab| tab.by_hand() && open(tab)) {
            return Some("an agent started by hand is open".into());
        }
        let prefix = format!("{}:", session.id);
        let own = |pane: &str| pane.starts_with(&prefix) || (idle_counts && session.tabs.iter().any(|tab| pane.strip_prefix("tab:") == Some(tab.id.as_str())));
        (self.panes.iter().any(|(pane, _)| own(pane)) || session.tabs.iter().any(|tab| tab.is_terminal() && open(tab))).then(|| "a terminal is open".into())
    }
}

/// Everything a scan or a removal reads about this host.
pub struct Host<'a> {
    /// The projects open here. Their roots are never removable.
    pub projects: &'a [Project],
    /// Further directories that are never removable (a cloud workspace's root).
    pub protected: &'a [PathBuf],
    /// When set, only worktrees inside this directory are this host's to remove.
    pub confine: Option<&'a Path>,
    pub live: &'a dyn Fn(&[SessionEntry]) -> Live,
    pub fetch: Fetch,
    /// Stops a session's agents and waits for them to be gone, for a removal
    /// finished after its worktree went ([`reconcile`]). `None` where this
    /// host runs no agents.
    pub stop_agents: Option<StopAgents<'a>>,
    pub archive: Option<crate::archive_script::Runner<'a>>,
}

/// Stops a session's agents, waiting for them to be gone; why not, if not.
pub type StopAgents<'a> = &'a dyn Fn(&SessionEntry) -> Result<(), String>;

pub(crate) fn canonical(path: &Path) -> PathBuf {
    crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Whether two paths are one directory, however each is spelled.
#[cfg_attr(not(unix), allow(clippy::needless_bool))]
pub(crate) fn same_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (std::fs::metadata(a), std::fs::metadata(b)) {
            return a.dev() == b.dev() && a.ino() == b.ino();
        }
    }
    false
}

/// The working directory of each process on this machine that can be read.
#[cfg(target_os = "linux")]
fn process_dirs() -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir("/proc") else { return Vec::new() };
    entries
        .flatten()
        .filter(|entry| entry.file_name().to_str().is_some_and(|name| name.bytes().all(|b| b.is_ascii_digit())))
        .filter_map(|entry| std::fs::read_link(entry.path().join("cwd")).ok())
        .collect()
}

#[cfg(target_os = "macos")]
fn process_dirs() -> Vec<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let width = std::mem::size_of::<libc::pid_t>();
    // SAFETY: with a null buffer the call only reports how many there are.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids: Vec<libc::pid_t> = vec![0; count as usize + 64];
    // SAFETY: the buffer is `pids.len() * width` bytes, as the call is told.
    let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), (pids.len() * width) as libc::c_int) };
    if filled <= 0 {
        return Vec::new();
    }
    pids.truncate(filled as usize);
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    let mut out = Vec::new();
    for pid in pids {
        // SAFETY: `info` is a plain C struct of exactly `size` bytes; the
        // kernel fills it or reports another length, and it is read only
        // when the length matches. The path is NUL-terminated within it.
        let dir = unsafe {
            let mut info: libc::proc_vnodepathinfo = std::mem::zeroed();
            if libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, (&mut info as *mut libc::proc_vnodepathinfo).cast(), size) != size {
                continue;
            }
            let bytes = std::slice::from_raw_parts(info.pvi_cdir.vip_path.as_ptr().cast::<u8>(), std::mem::size_of_val(&info.pvi_cdir.vip_path));
            let end = bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len());
            PathBuf::from(std::ffi::OsStr::from_bytes(&bytes[..end]))
        };
        if !dir.as_os_str().is_empty() {
            out.push(dir);
        }
    }
    out
}

/// Resolved, since a process may hold its folder under another spelling (a
/// short name, a different case) and it is compared by path.
#[cfg(windows)]
fn process_dirs() -> Vec<PathBuf> {
    let Ok(table) = crate::win::process::processes() else { return Vec::new() };
    table
        .iter()
        .filter_map(|entry| crate::win::process::working_directory(entry.pid))
        .map(|dir| crate::paths::canonicalize(&dir).unwrap_or(dir))
        .collect()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn process_dirs() -> Vec<PathBuf> {
    Vec::new()
}

/// One entry of `git worktree list --porcelain`.
#[derive(Debug, Default, Clone)]
pub(crate) struct Listed {
    pub(crate) path: String,
    pub(crate) head: Option<String>,
    pub(crate) branch: Option<String>,
    bare: bool,
    locked: bool,
    pub(crate) prunable: bool,
}

pub(crate) fn list_worktrees(project: &Path) -> anyhow::Result<Vec<Listed>> {
    let out = git::shared::run(project, &["worktree", "list", "--porcelain"])?;
    let mut entries: Vec<Listed> = Vec::new();
    for line in out.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            entries.push(Listed { path: path.to_string(), ..Default::default() });
            continue;
        }
        let Some(entry) = entries.last_mut() else { continue };
        if let Some(head) = line.strip_prefix("HEAD ") {
            let head = head.trim();
            if !head.is_empty() && !head.bytes().all(|b| b == b'0') {
                entry.head = Some(head.to_string());
            }
        } else if let Some(branch) = line.strip_prefix("branch ") {
            entry.branch = Some(branch.strip_prefix("refs/heads/").unwrap_or(branch).to_string());
        } else if line == "bare" {
            entry.bare = true;
        } else if line == "locked" || line.starts_with("locked ") {
            entry.locked = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            entry.prunable = true;
        }
    }
    Ok(entries)
}

/// One open project, as a scan or a removal sees it.
pub(crate) struct Repository<'a> {
    pub(crate) project: &'a Project,
    pub(crate) root: PathBuf,
    /// Git's primary worktree of the repository this project belongs to.
    pub(crate) primary: PathBuf,
    pub(crate) listed: Vec<Listed>,
    fetch: Fetch,
    privacy: crate::data_privacy::Ticket,
    /// What unpushed commits are compared with, read (and fetched) only
    /// when some worktree has any.
    base: OnceCell<(Option<String>, bool)>,
    /// What the repository declares regenerable, read once.
    declared: OnceCell<Vec<Declared>>,
}

impl<'a> Repository<'a> {
    pub(crate) fn open(project: &'a Project, fetch: Fetch) -> Result<Self, String> {
        let privacy = crate::github_process::ticket();
        let root = crate::paths::canonicalize(&project.path).map_err(|_| "Its folder is not on disk.".to_string())?;
        if !root.is_dir() || !git::is_repo(&root) {
            return Err("Not a Git repository, so it has no worktrees.".into());
        }
        let listed = list_worktrees(&root).map_err(|error| format!("Git could not list its worktrees: {error:#}"))?;
        let primary = listed.first().map(|entry| canonical(Path::new(&entry.path))).ok_or("Git lists no worktree for it.")?;
        Ok(Self { project, root, primary, listed, fetch, privacy, base: OnceCell::new(), declared: OnceCell::new() })
    }

    /// `(base, verified against the remote as it is now)`.
    fn base(&self) -> (Option<String>, bool) {
        let (base, verified) = self.base.get_or_init(|| crate::github_process::with_ticket(self.privacy.clone(), || {
            let (base, not_verified, fresh) = landed::base_for(&self.root, self.fetch);
            (base, fresh && not_verified.is_none())
        }));
        (base.clone(), *verified && self.privacy.valid())
    }

    /// The patterns of [`DECLARED_FILE`] on the default branch, as the remote
    /// has it, else as this machine has it. None when neither holds the file,
    /// or when no branch is known to be the default.
    fn declared(&self) -> &[Declared] {
        self.declared.get_or_init(|| declared_in(&self.root))
    }
}

/// [`Repository::declared`] of the repository at `root`.
pub(crate) fn declared_in(root: &Path) -> Vec<Declared> {
    let Some(default) = declared_branch(root) else { return Vec::new() };
    let commit = [format!("refs/remotes/origin/{default}"), format!("refs/heads/{default}")]
        .into_iter()
        .find(|reference| git::run(root, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")]).is_ok());
    let Some(commit) = commit else { return Vec::new() };
    git::run(root, &["cat-file", "blob", &format!("{commit}:{DECLARED_FILE}")]).map(|text| parse_declared(&text)).unwrap_or_default()
}

/// The branch [`DECLARED_FILE`] is read from: the one `origin/HEAD` names,
/// else a local `main` or `master`. Never whatever the main directory has
/// checked out, which may be a branch nobody has reviewed.
fn declared_branch(root: &Path) -> Option<String> {
    if let Ok(head) = git::run(root, &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]) {
        let head = head.trim();
        return Some(head.strip_prefix("origin/").unwrap_or(head).to_string());
    }
    ["main", "master"].into_iter().find(|name| git::run(root, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{name}")]).is_ok()).map(str::to_string)
}

/// One pattern of [`DECLARED_FILE`].
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Declared {
    segments: Vec<String>,
    dir_only: bool,
}

pub(crate) fn parse_declared(text: &str) -> Vec<Declared> {
    text.lines()
        .map(|line| line.split('#').next().unwrap_or_default().trim())
        .filter(|line| !line.is_empty())
        .filter_map(|line| {
            let dir_only = line.ends_with('/');
            let segments: Vec<String> = line.trim_matches('/').split('/').filter(|segment| !segment.is_empty() && *segment != ".").map(str::to_string).collect();
            let literal = segments.iter().any(|segment| segment.chars().any(|c| c != '*' && c != '?'));
            let climbs = segments.iter().any(|segment| segment == ".." || segment == ".git");
            (literal && !climbs).then_some(Declared { segments, dir_only })
        })
        .collect()
}

fn name_matches(pattern: &[u8], name: &[u8]) -> bool {
    match pattern.split_first() {
        None => name.is_empty(),
        Some((b'*', rest)) => name_matches(rest, name) || (!name.is_empty() && name_matches(pattern, &name[1..])),
        Some((b'?', rest)) => !name.is_empty() && name_matches(rest, &name[1..]),
        Some((c, rest)) => name.first() == Some(c) && name_matches(rest, &name[1..]),
    }
}

fn path_matches(pattern: &[String], path: &[&str]) -> bool {
    match pattern.split_first() {
        None => path.is_empty(),
        Some((first, rest)) if first == "**" => path_matches(rest, path) || (!path.is_empty() && path_matches(pattern, &path[1..])),
        Some((first, rest)) => path.first().is_some_and(|name| name_matches(first.as_bytes(), name.as_bytes())) && path_matches(rest, &path[1..]),
    }
}

impl Declared {
    /// Whether the ignored entry `entry` (as `git ls-files` spells it: a
    /// folder ends in `/`) is this pattern or lies below it.
    pub(crate) fn covers(&self, entry: &str) -> bool {
        let folder = entry.ends_with('/');
        let names: Vec<&str> = entry.trim_end_matches('/').split('/').collect();
        (1..=names.len()).any(|n| (!self.dir_only || n < names.len() || folder) && path_matches(&self.segments, &names[..n]))
    }
}

pub(crate) struct Roots {
    /// `(root, what it is)` for every directory that must survive.
    protected: Vec<(PathBuf, String)>,
}

impl Roots {
    pub(crate) fn of(host: &Host<'_>, sessions: &[SessionEntry]) -> Self {
        let mut protected: Vec<(PathBuf, String)> = host
            .projects
            .iter()
            .map(|project| (canonical(Path::new(&project.path)), format!("the open project {}", project.name)))
            .collect();
        protected.extend(host.protected.iter().map(|root| (canonical(root), "this workspace's root".to_string())));
        // A session's project is a root too, even one the list above has lost.
        let known: HashSet<PathBuf> = protected.iter().map(|(root, _)| root.clone()).collect();
        let more: BTreeSet<PathBuf> = sessions.iter().map(|session| canonical(Path::new(&session.project_path))).filter(|root| !known.contains(root)).collect();
        protected.extend(more.into_iter().map(|root| (root, "a project its sessions belong to".to_string())));
        Self { protected }
    }

    /// Why `path` must never be removed, if it must not.
    fn protection(&self, repository: &Repository<'_>, path: &Path) -> Option<String> {
        if same_dir(path, &repository.primary) {
            return Some("This is the repository's main directory. It is never removed.".into());
        }
        for (root, what) in &self.protected {
            if same_dir(path, root) {
                return Some(format!("This directory is {what}. It is never removed."));
            }
            if root.starts_with(path) {
                return Some(format!("It contains {what} ({}). It is never removed.", root.display()));
            }
        }
        None
    }
}

pub(crate) fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn named(names: &[String]) -> String {
    let shown: Vec<&str> = names.iter().take(NAMED).map(String::as_str).collect();
    let more = names.len().saturating_sub(NAMED);
    if more > 0 { format!("{} and {more} more", shown.join(", ")) } else { shown.join(", ") }
}

pub(crate) fn disposable(entry: &str) -> bool {
    let name = entry.trim_end_matches('/').rsplit('/').next().unwrap_or(entry);
    DISPOSABLE_NAMES.contains(&name) || DISPOSABLE_SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
}

/// How far into an ignored folder a nested checkout is looked for.
const NESTED_CHECKOUT_DEPTH: usize = 4;
/// Maximum subdirectories inspected inside a disposable dependency folder
/// (like `node_modules`) so huge dependency trees never cause a walk storm.
const DISPOSABLE_WALK_BUDGET: usize = 256;

/// Known build/cache/venv directories whose interior never holds user checkouts.
const SKIP_NESTED_DESCENT: &[&str] = &[
    "target", "dist", "build", "out", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", ".vite", ".svelte-kit", ".angular", ".expo",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".venv", "venv", ".gradle", ".build", "Pods", "DerivedData",
    "coverage", ".nyc_output", ".pnpm", ".bin",
];

/// Whether `dir`, or a folder up to `NESTED_CHECKOUT_DEPTH` levels below it,
/// contains a nested `.git` checkout.
pub(crate) fn holds_git_dir_pub(dir: &Path) -> bool {
    holds_git_dir(dir, NESTED_CHECKOUT_DEPTH)
}

/// Whether `dir`, or a folder up to `depth` levels below it, is a Git
/// checkout (has a `.git`). Links are not followed. Known disposable build
/// directories are not walked deeply.
fn holds_git_dir(dir: &Path, depth: usize) -> bool {
    let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if SKIP_NESTED_DESCENT.contains(&name) {
        return std::fs::symlink_metadata(dir.join(".git")).is_ok();
    }
    let is_node_modules = name == "node_modules";
    let max_depth = if is_node_modules { depth.min(2) } else { depth };
    let mut budget = if is_node_modules { DISPOSABLE_WALK_BUDGET } else { usize::MAX };
    holds_git_dir_bounded(dir, max_depth, &mut budget, is_node_modules)
}

fn holds_git_dir_bounded(dir: &Path, depth: usize, budget: &mut usize, inside_node_modules: bool) -> bool {
    if std::fs::symlink_metadata(dir.join(".git")).is_ok() {
        return true;
    }
    if depth == 0 || *budget == 0 {
        return false;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let child_name = entry.file_name();
        let child_str = child_name.to_str().unwrap_or("");
        if SKIP_NESTED_DESCENT.contains(&child_str) || (inside_node_modules && child_str == "node_modules") {
            continue;
        }
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        if holds_git_dir_bounded(&entry.path(), depth - 1, budget, inside_node_modules || child_str == "node_modules") {
            return true;
        }
    }
    false
}

fn describe_changes(listing: &str) -> String {
    let (mut conflicts, mut untracked, mut staged, mut modified) = (0, 0, 0, 0);
    for line in listing.lines() {
        let mut flags = line.chars();
        let (x, y) = (flags.next().unwrap_or(' '), flags.next().unwrap_or(' '));
        if x == '?' {
            untracked += 1;
        } else if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
            conflicts += 1;
        } else {
            if x != ' ' {
                staged += 1;
            }
            if y != ' ' {
                modified += 1;
            }
        }
    }
    let mut parts = Vec::new();
    if conflicts > 0 {
        parts.push(plural(conflicts, "unresolved conflict", "unresolved conflicts"));
    }
    if staged > 0 {
        parts.push(plural(staged, "staged change", "staged changes"));
    }
    if modified > 0 {
        parts.push(plural(modified, "modified file", "modified files"));
    }
    if untracked > 0 {
        parts.push(plural(untracked, "untracked file", "untracked files"));
    }
    format!("It has {}.", parts.join(", "))
}

fn last_activity(path: &Path, sessions: &[SessionEntry]) -> Option<String> {
    let parse = |text: &str| chrono::DateTime::parse_from_rfc3339(text.trim()).ok().map(|at| at.with_timezone(&chrono::Utc));
    let commit = git::run(path, &["log", "-1", "--format=%cI", "HEAD"]).ok().and_then(|out| parse(&out));
    let newest = sessions.iter().filter_map(|session| parse(&session.modified)).chain(commit).max()?;
    Some(newest.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

fn swarm_worktree_map() -> std::collections::HashMap<PathBuf, crate::swarm_board::SwarmWorktreeEntry> {
    let Ok(root) = crate::store::root() else { return Default::default() };
    crate::swarm_board::list_swarm_worktrees(&root.join("swarms"))
        .into_iter()
        .map(|entry| (canonical(&entry.path), entry))
        .collect()
}

/// Read one listed worktree and decide what it is. `activity` says how much
/// of what is alive counts as the worktree being in use.
pub(crate) fn inspect(host: &Host<'_>, roots: &Roots, repository: &Repository<'_>, entry: &Listed, all_sessions: &[SessionEntry], live: &Live, activity: Activity) -> Candidate {
    inspect_with_swarms(host, roots, repository, entry, all_sessions, live, activity, None)
}

#[allow(clippy::too_many_arguments)]
fn inspect_with_swarms(
    host: &Host<'_>,
    roots: &Roots,
    repository: &Repository<'_>,
    entry: &Listed,
    all_sessions: &[SessionEntry],
    live: &Live,
    activity: Activity,
    swarms: Option<&std::collections::HashMap<PathBuf, crate::swarm_board::SwarmWorktreeEntry>>,
) -> Candidate {
    let path = canonical(Path::new(&entry.path));
    let sessions = session_ops::sessions_within(all_sessions.to_vec(), &path);
    let managed_root = canonical(&git::worktree_root(&repository.root));
    let swarm_entry = swarms.and_then(|map| map.get(&path));
    let mut candidate = Candidate {
        project_path: repository.project.path.clone(),
        path: path.to_string_lossy().into_owned(),
        name: path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| entry.path.clone()),
        branch: entry.branch.clone(),
        head: None,
        managed: path.parent() == Some(managed_root.as_path()),
        verdict: Verdict::Unverifiable,
        reason: None,
        brief: None,
        last_activity: None,
        sessions: sessions.iter().map(|session| SessionImpact { id: session.id.clone(), title: session.title.clone(), modified: session.modified.clone(), live: live.session(session, activity) }).collect(),
        disposable: Vec::new(),
        ignored_data: Vec::new(),
        token: String::new(),
        swarm_id: swarm_entry.map(|s| s.swarm_id.clone()),
        swarm_title: swarm_entry.map(|s| s.swarm_title.clone()),
    };
    let mut listing = String::new();
    let (verdict, reason) = (|| -> (Verdict, Option<String>) {
        let unverifiable = |why: &str| (Verdict::Unverifiable, Some(why.to_string()));
        // Protection comes before anything is read: no state of a protected
        // directory makes it removable.
        if let Some(why) = roots.protection(repository, &path) {
            return (Verdict::Protected, Some(why));
        }
        if let Err(reason) = session_ops::ensure_workspace_identity(all_sessions, &path) {
            return (Verdict::Unverifiable, Some(reason));
        }
        if entry.bare {
            return (Verdict::Protected, Some("This is the repository itself. It is never removed.".into()));
        }
        if entry.locked {
            return (Verdict::Protected, Some("It is locked with `git worktree lock`. Unlock it first if it is meant to go.".into()));
        }
        // Removing a directory removes everything below it: another worktree
        // checked out inside this one would go too, whatever state it is in.
        let nested = repository.listed.iter().map(|other| canonical(Path::new(&other.path))).find(|other| *other != path && other.starts_with(&path));
        if let Some(nested) = nested {
            return (Verdict::Protected, Some(format!("It contains another worktree ({}). It is never removed while that is there.", nested.display())));
        }
        if host.confine.is_some_and(|inside| !path.starts_with(canonical(inside))) {
            return unverifiable("It is outside this workspace, so it is not removed from here.");
        }
        if !git::is_worktree_of(&repository.root, &path) {
            return unverifiable("It is not a working Git checkout of this project, so it cannot be checked for unsaved work.");
        }
        if let Some(why) = pending_pr_creation(&path) {
            candidate.brief = Some("pull request to verify".into());
            return (Verdict::Unverifiable, Some(why));
        }
        candidate.head = entry.head.clone().or_else(|| git::head_commit(&path));
        candidate.branch = entry.branch.clone().or_else(|| git::current_branch(&path));
        candidate.last_activity = last_activity(&path, &sessions);

        if let Some(session) = candidate.sessions.iter().find(|session| session.live.is_some()) {
            let doing = session.live.as_deref().unwrap_or_default();
            candidate.brief = Some(format!("{doing} in \"{}\"", session.title));
            return (Verdict::Active, Some(format!("The session \"{}\" is live: {doing}. Nothing is stopped to clean up.", session.title)));
        }
        if let Some(swarm) = swarm_entry.filter(|s| s.member_working) {
            candidate.brief = Some(format!("agent team member @{} is working", swarm.worker_name));
            return (Verdict::Active, Some(format!("Agent team member @{} is currently working in it. Nothing is stopped to clean up.", swarm.worker_name)));
        }
        // Local swarm worker tabs live inside the coordinator session and store
        // their worktree path in `tab.cwd_override()`.
        for session in all_sessions {
            for tab in &session.tabs {
                let Some(override_cwd) = tab.cwd_override() else { continue };
                if !canonical(Path::new(override_cwd)).starts_with(&path) {
                    continue;
                }
                let key = (session.id.clone(), tab.id.clone());
                let idle_counts = activity == Activity::Anything;
                let active = matches!(tab.status, TabStatus::InProgress | TabStatus::Waiting)
                    || live.turns.contains(&key)
                    || (idle_counts && live.tabs.contains(&key))
                    || live.panes.iter().any(|(pane, _)| *pane == tab.pane_id());
                if active {
                    candidate.brief = Some(format!("an agent tab is active in \"{}\"", session.title));
                    return (Verdict::Active, Some(format!("A tab of session \"{}\" is active in this worktree. Nothing is stopped to clean up.", session.title)));
                }
            }
        }
        // An agent's own terminal (`tab:<id>`) is its CLI, and its processes
        // run in the worktree: both are covered by the session check above
        // when an idle agent counts, and are not in use when it does not. One
        // that holds what the reader started was covered there too.
        let idle_counts = activity == Activity::Anything;
        let terminals = live.panes.iter().filter(|(pane, dir)| dir.starts_with(&path) && (idle_counts || !pane.starts_with("tab:"))).count();
        if terminals > 0 {
            let open = format!("{} open in it", plural(terminals, "terminal is", "terminals are"));
            candidate.brief = Some(open.clone());
            return (Verdict::Active, Some(format!("{open}.")));
        }
        let processes = if idle_counts { live.process_dirs.iter().filter(|dir| dir.starts_with(&path)).count() } else { 0 };
        if processes > 0 {
            let running = format!("{} running in it", plural(processes, "process is", "processes are"));
            candidate.brief = Some(running.clone());
            return (Verdict::Active, Some(format!("{running}.")));
        }

        match git::operation_in_progress(&path) {
            Ok(None) => {}
            Ok(Some(what)) => {
                candidate.brief = Some(format!("a {what} is in progress"));
                return (Verdict::InProgress, Some(format!("A {what} is in progress.")));
            }
            Err(_) => return unverifiable("Git could not read the checkout's state."),
        }
        match git::run(&path, &["status", "--porcelain", "--untracked-files=all", "--"]) {
            Ok(out) => listing = out,
            Err(_) => return unverifiable("Git could not read the working tree's status."),
        }
        if !listing.trim().is_empty() {
            candidate.brief = Some(plural(listing.lines().count(), "uncommitted file", "uncommitted files"));
            return (Verdict::Dirty, Some(describe_changes(&listing)));
        }
        if candidate.head.is_none() {
            return unverifiable("It has no commit checked out.");
        }
        match landed::hidden_from_status(&path) {
            Some(0) => {}
            Some(hidden) => return unverifiable(&format!("{} hidden from git status (skip-worktree or assume-unchanged), so changes cannot be seen.", plural(hidden as usize, "file is", "files are"))),
            None => return unverifiable("Git could not list the files in the working tree."),
        }
        match landed::submodules_in(&path) {
            Some(0) => {}
            Some(_) => return unverifiable("It has submodules, and work inside a submodule cannot be checked from here."),
            None => return unverifiable("Git could not read the index."),
        }

        // Commits no remote has. The branch stays when the worktree goes,
        // but a branch that exists only on this machine is not a backup.
        let local_only = git::run(&path, &["rev-list", "--count", "HEAD", "--not", "--remotes"]).ok().and_then(|out| out.trim().parse::<usize>().ok());
        match local_only {
            None => return unverifiable("Git could not tell whether its commits are on a remote."),
            Some(0) => {}
            Some(count) => {
                let (base, verified) = repository.base();
                let merged = match &base {
                    Some(base) if verified => matches!(landed::merged_rev(&path, base, "HEAD"), Some((Some(_), _))),
                    _ => false,
                };
                if !merged && !candidate.head.as_deref().is_some_and(|head| crate::orchestration::retirement::landed(&repository.root, &path, head)) {
                    let against = match &base {
                        Some(base) if verified => format!("and not merged into {base}"),
                        _ => "and whether they were merged could not be verified".to_string(),
                    };
                    candidate.brief = Some(plural(count, "unpushed commit", "unpushed commits"));
                    return (Verdict::Unpushed, Some(format!("{} only on this machine: not on any remote, {against}.", plural(count, "commit is", "commits are"))));
                }
            }
        }

        let Ok(ignored) = git::run(&path, &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]) else {
            return unverifiable("Git could not list the ignored files.");
        };
        let mut names: Vec<&str> = ignored.split('\0').filter(|name| !name.is_empty()).collect();
        // Sort once so container checks are O(N log N) instead of O(N²): in byte
        // order, any child starting with `dir/` immediately follows `dir/`.
        names.sort_unstable();
        names.dedup();
        // An untracked folder that holds only ignored entries is listed as
        // well as each of them (`native/` with `native/helper/.build/`):
        // what it holds is judged by those lines, not by the folder.
        let mut containers = Vec::new();
        for (idx, name) in names.iter().copied().enumerate() {
            let is_container = name.ends_with('/') && names.get(idx + 1).is_some_and(|next| next.starts_with(name));
            if is_container {
                containers.push(name.to_string());
            } else if disposable(name) || repository.declared().iter().any(|declared| declared.covers(name)) {
                candidate.disposable.push(name.to_string())
            } else {
                candidate.ignored_data.push(name.to_string())
            }
        }
        // An ignored folder can hold a whole checkout (a clone, or a worktree
        // of some other repository) whose state nothing here has read.
        let holds_checkout = candidate.disposable.iter().chain(&candidate.ignored_data).chain(&containers).find(|name| name.ends_with('/') && holds_git_dir(&path.join(name), NESTED_CHECKOUT_DEPTH));
        if let Some(name) = holds_checkout {
            return unverifiable(&format!("The ignored folder {name} holds another Git checkout, and work in it cannot be checked from here."));
        }
        if !candidate.ignored_data.is_empty() {
            candidate.brief = Some(format!("ignored local files: {}", named(&candidate.ignored_data)));
            return (
                Verdict::IgnoredData,
                Some(format!(
                    "{} may be local data: {}. If a build makes {} again, list {} in {DECLARED_FILE} on the default branch.",
                    plural(candidate.ignored_data.len(), "ignored file or folder", "ignored files or folders"),
                    named(&candidate.ignored_data),
                    if candidate.ignored_data.len() == 1 { "it" } else { "them" },
                    if candidate.ignored_data.len() == 1 { "it" } else { "them" },
                )),
            );
        }
        (Verdict::Eligible, None)
    })();
    candidate.verdict = verdict;
    candidate.reason = reason;
    candidate.token = token(&candidate, &listing);
    candidate
}

/// Why a worktree must stay while a pull request created from it is not yet
/// confirmed: GitHub accepted the create but its read-back failed, so the
/// pending record in it is the only evidence of an open pull request. The
/// branch it was made on may since have been switched for a clean, merged
/// one, so nothing else in the review sees it. Unknown is never read as none.
pub(crate) fn pending_pr_creation(path: &Path) -> Option<String> {
    match crate::remote::git::pending_pr_creation_in(path) {
        Ok(None) => None,
        Ok(Some(url)) => Some(format!("Verify the pull request at {url} before removing this workspace.")),
        Err(error) => Some(format!("Pull requests created from it could not be checked: {}", error.message)),
    }
}

fn token(candidate: &Candidate, listing: &str) -> String {
    let mut hasher = Sha256::new();
    let mut field = |value: &str| {
        hasher.update((value.len() as u64).to_le_bytes());
        hasher.update(value.as_bytes());
    };
    field(&candidate.path);
    field(&format!("{:?}", candidate.verdict));
    field(candidate.head.as_deref().unwrap_or("-"));
    field(candidate.branch.as_deref().unwrap_or("-"));
    field(listing);
    field(&candidate.ignored_data.join("\0"));
    let sessions: BTreeSet<&str> = candidate.sessions.iter().map(|session| session.id.as_str()).collect();
    field(&sessions.into_iter().collect::<Vec<_>>().join("\0"));
    hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Every worktree of the open projects on this host, with its verdict.
/// `scope` narrows the listing to those projects; protection always covers
/// all of them.
pub fn scan(host: &Host<'_>, scope: Option<&[String]>) -> anyhow::Result<Vec<ProjectScan>> {
    let _github_request = crate::github_process::scope();
    let sessions = index::load()?;
    let live = (host.live)(&sessions);
    let roots = Roots::of(host, &sessions);
    let wanted: Option<HashSet<PathBuf>> = scope.map(|paths| paths.iter().map(|path| canonical(Path::new(path))).collect());
    let mut opened: Vec<(&Project, Result<Repository<'_>, String>)> = host
        .projects
        .iter()
        .filter(|project| wanted.as_ref().is_none_or(|wanted| wanted.contains(&canonical(Path::new(&project.path)))))
        .map(|project| (project, Repository::open(project, host.fetch)))
        .collect();
    // A worktree is listed once, under the project that is its repository's
    // main directory when that one is open too.
    opened.sort_by_key(|(_, repository)| !repository.as_ref().is_ok_and(|repository| repository.root == repository.primary));
    let swarms = swarm_worktree_map();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut out = Vec::new();
    for (project, repository) in &opened {
        let mut found = ProjectScan { path: project.path.clone(), name: project.name.clone(), note: None, candidates: Vec::new() };
        match repository {
            Err(note) => found.note = Some(note.clone()),
            Ok(repository) => {
                for entry in repository.listed.iter().filter(|entry| !entry.prunable) {
                    let path = canonical(Path::new(&entry.path));
                    if std::fs::symlink_metadata(&path).is_err() || !seen.insert(path) {
                        continue;
                    }
                    found.candidates.push(inspect_with_swarms(host, &roots, repository, entry, &sessions, &live, Activity::Anything, Some(&swarms)));
                }
                if found.candidates.is_empty() {
                    found.note = Some("Its worktrees are listed under the project that holds its repository.".into());
                }
            }
        }
        out.push(found);
    }
    // In the order the projects are open in, not the order they were read in.
    out.sort_by_key(|found| host.projects.iter().position(|project| project.path == found.path));
    // Surface agent team (swarm) worktrees under `$TERMINALX_HOME/swarms/*/worktrees/`
    // whose repository is not currently open as a project, so they are still visible
    // and reclaimable in bulk cleanup.
    if scope.is_none() && host.confine.is_none() && !swarms.is_empty() {
        let mut by_repo: std::collections::BTreeMap<PathBuf, Vec<&crate::swarm_board::SwarmWorktreeEntry>> = std::collections::BTreeMap::new();
        for (path, swarm_entry) in &swarms {
            if seen.contains(path) || std::fs::symlink_metadata(path).is_err() {
                continue;
            }
            let repo_root = canonical(Path::new(&swarm_entry.root_dir));
            if repo_root.is_dir() && git::is_repo(&repo_root) {
                by_repo.entry(repo_root).or_default().push(swarm_entry);
            }
        }
        for (repo_root, entries) in by_repo {
            let repo_str = repo_root.to_string_lossy().into_owned();
            let repo_name = crate::store::projects::project_name(&repo_str);
            let synthetic: Project = match serde_json::from_value(serde_json::json!({ "path": repo_str, "name": repo_name })) {
                Ok(project) => project,
                Err(_) => continue,
            };
            let Ok(repository) = Repository::open(&synthetic, host.fetch) else { continue };
            let mut candidates = Vec::new();
            for swarm_entry in entries {
                let target = canonical(&swarm_entry.path);
                if !seen.insert(target.clone()) {
                    continue;
                }
                if let Some(listed) = repository.listed.iter().find(|listed| !listed.prunable && same_dir(&canonical(Path::new(&listed.path)), &target)) {
                    candidates.push(inspect_with_swarms(host, &roots, &repository, listed, &sessions, &live, Activity::Anything, Some(&swarms)));
                }
            }
            if !candidates.is_empty() {
                out.push(ProjectScan { path: synthetic.path, name: synthetic.name, note: None, candidates });
            }
        }
    }
    Ok(out)
}

fn result(item: &RemoveItem, outcome: Outcome, reason: impl Into<Option<String>>) -> ItemResult {
    ItemResult {
        archive_failure: None,
        project_path: item.project_path.clone(),
        path: item.path.clone(),
        outcome,
        reason: reason.into(),
        freed_bytes: 0,
        freed_estimated: false,
        kept_branch: None,
        sessions_kept: Vec::new(),
        sessions_deleted: Vec::new(),
    }
}

/// A worktree that is not on disk. Nothing can be read of it, so nothing is
/// removed and git's records are left as they are. The one thing done here
/// finishes a removal that was cut short: when git no longer lists the
/// worktree but sessions that ran in it still point there, their agents are
/// stopped and they are filed under the project (never deleted).
fn reconcile(host: &Host<'_>, sink: &dyn EventSink, repository: &Repository<'_>, item: &RemoveItem, target: &Path) -> ItemResult {
    let Some(parent) = target.parent().filter(|parent| parent.is_dir()) else {
        return result(item, Outcome::Skipped, "Its folder cannot be reached, so nothing about it could be checked.".to_string());
    };
    let spelled = canonical(parent).join(target.file_name().unwrap_or_default());
    let sessions = match index::load() {
        Ok(sessions) => sessions,
        Err(error) => return result(item, Outcome::Failed, format!("The session index could not be read: {error:#}")),
    };
    // A root that is missing is still a root.
    let roots = Roots::of(host, &sessions);
    if roots.protected.iter().any(|(root, _)| root.starts_with(target) || root.starts_with(&spelled)) || host.confine.is_some_and(|inside| !spelled.starts_with(canonical(inside))) {
        return result(item, Outcome::Skipped, "That path is protected or outside this host's projects. Nothing was changed.".to_string());
    }
    let recorded = match list_worktrees(&repository.root) {
        Ok(listed) => listed.iter().any(|entry| Path::new(&entry.path) == target || Path::new(&entry.path) == spelled),
        Err(_) => return result(item, Outcome::Skipped, "Git could not list the project's worktrees, so nothing was changed.".to_string()),
    };
    if recorded {
        // Not removed by a clean-up: git would have dropped its record.
        return result(item, Outcome::Skipped, "Its folder is missing, but Git still lists it as a worktree. Nothing was changed.".to_string());
    }
    if let Err(reason) = session_ops::ensure_workspace_identity(&sessions, &spelled) {
        return result(item, Outcome::Skipped, reason);
    }
    let left: Vec<SessionEntry> = session_ops::sessions_within(sessions, &spelled)
        .into_iter()
        .filter(|session| !session.worktree_removed
            && canonical(Path::new(&session.project_path)) == repository.root)
        .collect();
    if left.is_empty() {
        return result(item, Outcome::Skipped, "Nothing is at that path. If an earlier clean-up removed it, there is nothing left to do.".to_string());
    }
    // An agent still running there works in a folder that is gone, and filed
    // under the project its session would go on from the project's own
    // checkout (#696). Stopped first, or nothing is filed, and nothing starts
    // in those sessions again until they are filed.
    let _filing = admission::fence(admission::Kind::Refuse(admission::SESSION_MOVED), left.iter().map(|session| admission::Scope::Session(session.id.clone())));
    if let Some(stop) = host.stop_agents {
        let failed: Vec<String> = left.iter().filter_map(|session| stop(session).err().map(|error| format!("\"{}\": {error}", session.title))).collect();
        if !failed.is_empty() {
            return result(item, Outcome::Failed, format!("It was already removed, but its sessions' agents could not be stopped, so its sessions were left as they were. {}", failed.join("; ")));
        }
    }
    match session_ops::mark_workspace_sessions_removed(&repository.root, &left, None) {
        Ok(moved) => {
            let mut done = result(item, Outcome::AlreadyRemoved, "It was already removed; its conversations are now filed under the project.".to_string());
            done.sessions_kept = moved.iter().map(|session| session.id.clone()).collect();
            session_ops::notify_workspace_settled(sink, &repository.project.path, &moved);
            done
        }
        Err(error) => result(item, Outcome::Failed, format!("It is removed, but its sessions could not be updated: {error}")),
    }
}

fn remove_one(
    host: &Host<'_>,
    sink: &dyn EventSink,
    repositories: &[Repository<'_>],
    swarms: &std::collections::HashMap<PathBuf, crate::swarm_board::SwarmWorktreeEntry>,
    item: &RemoveItem,
    step: &dyn Fn(Step),
) -> ItemResult {
    // The project is one that is open here, by where it really is — or the
    // owning repository of a swarm worktree under `$TERMINALX_HOME/swarms/`.
    let asked = canonical(Path::new(&item.project_path));
    if let Some(repository) = repositories.iter().find(|repository| same_dir(&repository.root, &asked)) {
        return remove_one_in_repo(host, sink, repository, swarms, item, step);
    }
    if host.confine.is_none()
        && swarms
            .get(&canonical(Path::new(&item.path)))
            .is_some_and(|s| same_dir(&canonical(Path::new(&s.root_dir)), &asked))
    {
        let repo_str = asked.to_string_lossy().into_owned();
        let repo_name = crate::store::projects::project_name(&repo_str);
        if let Ok(proj) = serde_json::from_value::<Project>(serde_json::json!({ "path": repo_str, "name": repo_name })) {
            if let Ok(repo) = Repository::open(&proj, host.fetch) {
                return remove_one_in_repo(host, sink, &repo, swarms, item, step);
            }
        }
    }
    result(item, Outcome::Skipped, "That project is not open on this host.".to_string())
}

fn remove_one_in_repo(
    host: &Host<'_>,
    sink: &dyn EventSink,
    repository: &Repository<'_>,
    swarms: &std::collections::HashMap<PathBuf, crate::swarm_board::SwarmWorktreeEntry>,
    item: &RemoveItem,
    step: &dyn Fn(Step),
) -> ItemResult {
    let target = Path::new(&item.path);
    let _lease = match crate::archive_script::RemovalLease::acquire(target) {
        Ok(lease) => lease,
        Err(error) => return result(item, Outcome::Skipped, error.to_string()),
    };
    if !target.is_absolute() {
        return result(item, Outcome::Skipped, "Not a path on this host.".to_string());
    }
    if std::fs::symlink_metadata(target).is_err() {
        return reconcile(host, sink, repository, item, target);
    }
    let target = canonical(target);
    // Only what git lists for this project's repository is a worktree of it.
    let Ok(listed) = list_worktrees(&repository.root) else {
        return result(item, Outcome::Skipped, "Git could not list the project's worktrees, so nothing was removed.".to_string());
    };
    let Some(entry) = listed.iter().find(|entry| !entry.prunable && same_dir(&canonical(Path::new(&entry.path)), &target)) else {
        return result(item, Outcome::Skipped, "That path is not a worktree of this project.".to_string());
    };
    // Measured first: walking a large tree takes a while, and nothing may
    // come between the inspection below and the removal. A tree the review
    // already measured is not walked again; its figure is kept as an estimate.
    let freed = item.estimated_bytes.unwrap_or_else(|| {
        step(Step::Measuring);
        git::size_on_disk(&target)
    });
    // Everything is read again now, as late as it can be, and from here to
    // the end nothing starts in it: a prompt admitted before this is a turn
    // the inspection sees, and one sent after is refused. Every other
    // workspace's prompts are admitted meanwhile (#727).
    step(Step::Checking);
    let _removing = admission::fence(admission::Kind::Refuse(admission::WORKSPACE_REMOVED), [admission::Scope::checkout(&target)]);
    let sessions = match index::load() {
        Ok(sessions) => sessions,
        Err(error) => return result(item, Outcome::Skipped, format!("The session index could not be read, so nothing was removed: {error:#}")),
    };
    let roots = Roots::of(host, &sessions);
    let live = (host.live)(&sessions);
    let now = inspect_with_swarms(host, &roots, repository, entry, &sessions, &live, Activity::Anything, Some(swarms));
    let allowed = match now.verdict {
        Verdict::Eligible => true,
        Verdict::IgnoredData => item.accept_ignored,
        _ => false,
    };
    if now.verdict == Verdict::Protected || (!allowed && now.token == item.token) {
        return result(item, Outcome::Skipped, now.reason.clone().unwrap_or_else(|| "It is not eligible for clean-up.".into()));
    }
    if now.token != item.token {
        let why = now.reason.as_deref().map(|reason| format!(" {reason}")).unwrap_or_default();
        return result(item, Outcome::Skipped, format!("It changed since it was reviewed, so it was left alone.{why}"));
    }
    let Some(head) = now.head.as_deref() else {
        return result(item, Outcome::Skipped, "It has no commit checked out.".to_string());
    };
    let affected = session_ops::sessions_within(sessions, &target);
    let ran = match crate::archive_script::before_removal(&repository.root, &target, &affected, item.archive_failure.as_deref(), None, host.archive, &|| step(Step::Archiving)) {
        Ok(ran) => ran,
        Err(error) => {
            let failure = crate::archive_script::Failure::from_error(&error.to_string());
            let mut failed = result(item, Outcome::Failed, failure.as_ref().map_or_else(|| error.to_string(), |failure| failure.message()));
            failed.archive_failure = failure.map(Box::new);
            return failed;
        }
    };
    // The final admission, after any archive hook: a pull request created
    // meanwhile keeps the worktree and its conversations.
    if let Some(why) = pending_pr_creation(&target) {
        return result(item, Outcome::Skipped, why);
    }
    if ran {
        // A hook may modify files or start processes: reapply the full review,
        // including ignored data and sessions, after it has finished.
        let sessions = match index::load() {
            Ok(sessions) => sessions,
            Err(error) => return result(item, Outcome::Failed, error.to_string()),
        };
        let roots = Roots::of(host, &sessions);
        let live = (host.live)(&sessions);
        let refreshed = match Repository::open(repository.project, repository.fetch) {
            Ok(repository) => repository,
            Err(error) => return result(item, Outcome::Skipped, error),
        };
        let Some(entry) = refreshed.listed.iter().find(|entry| !entry.prunable && same_dir(&canonical(Path::new(&entry.path)), &target)) else {
            return result(item, Outcome::Skipped, "The worktree listing changed during its archive script.".to_string());
        };
        let after = inspect_with_swarms(host, &roots, &refreshed, entry, &sessions, &live, Activity::Anything, Some(swarms));
        // Removing ignored data that was already reviewed is the point of many
        // cleanup scripts. New ignored data still needs a separate review.
        let allowed = matches!(after.verdict, Verdict::Eligible | Verdict::IgnoredData)
            && after.ignored_data.iter().all(|name| now.ignored_data.contains(name));
        let mut comparable = after.clone();
        comparable.verdict = now.verdict;
        comparable.ignored_data.clone_from(&now.ignored_data);
        if !allowed || token(&comparable, "") != now.token {
            return result(item, Outcome::Skipped, "It changed during its archive script. Review it again before removing it.".to_string());
        }
    }
    let swarm_entry = swarms.get(&target);
    let delete_swarm_branch = swarm_entry
        .zip(now.branch.as_deref())
        .is_some_and(|(swarm, branch)| branch == crate::swarm_board::swarm_branch_name(&swarm.swarm_id, &swarm.worker_name));
    let removed_workspace = crate::workspace_restore::removal_record(&repository.root, &target);
    step(Step::Removing);
    // Never forced, never deleted directly: git removes it or says why not.
    let options = crate::workspaces::DeleteOptions { delete_branch: delete_swarm_branch, direct: git::DirectDelete::Never, verified_head: Some(head) };
    if let Err(error) = crate::workspaces::delete(&repository.root, &target, options) {
        return result(item, Outcome::Failed, format!("{error:#}"));
    }
    if let Some(swarm) = swarm_entry {
        if let Some(parent) = target.parent() {
            let _ = std::fs::remove_dir(parent);
            if let Some(swarm_dir) = parent.parent() {
                crate::swarm_board::clear_removed_swarm_worktree(None, swarm_dir, &swarm.swarm_id, &swarm.worker_name, &target);
            }
        }
    }
    let mut done = result(item, Outcome::Removed, None);
    done.freed_bytes = freed;
    done.freed_estimated = item.estimated_bytes.is_some();
    done.kept_branch = if delete_swarm_branch { None } else { now.branch.clone() };
    step(Step::Sessions);
    if item.delete_sessions {
        if let Err(error) = session_ops::remove_session_entries(&affected) {
            done.outcome = Outcome::Failed;
            done.reason = Some(format!("It is removed, but its sessions could not be deleted: {error}. Run the clean-up again."));
            return done;
        }
        session_ops::notify_workspace_deleted(sink, &repository.project.path, &affected);
        done.sessions_deleted = affected.iter().map(|session| session.id.clone()).collect();
        let _ = crate::pr_associations::prune_sessions(&done.sessions_deleted);
    } else {
        match session_ops::mark_workspace_sessions_removed(&repository.root, &affected, Some(&removed_workspace)) {
            Ok(moved) => {
                session_ops::notify_workspace_settled(sink, &repository.project.path, &moved);
                done.sessions_kept = moved.iter().map(|session| session.id.clone()).collect();
            }
            Err(error) => {
                done.outcome = Outcome::Failed;
                done.reason = Some(format!("It is removed, but its sessions could not be updated: {error}. Run the clean-up again."));
            }
        }
    }
    done
}

/// Remove the worktrees the person confirmed, each checked again first. One
/// that fails or is skipped never stops the others. `watch` hears about each
/// as it goes; the list returned is what happened.
pub fn remove(host: &Host<'_>, sink: &dyn EventSink, items: &[RemoveItem], watch: Watch<'_>) -> Vec<ItemResult> {
    let _github_request = crate::github_process::scope();
    let repositories: Vec<Repository<'_>> = host.projects.iter().filter_map(|project| Repository::open(project, host.fetch).ok()).collect();
    let swarms = swarm_worktree_map();
    let mut seen = HashSet::new();
    let items: Vec<&RemoveItem> = items.iter().filter(|item| seen.insert(item.path.clone())).collect();
    let total = items.len();
    let mut results = Vec::with_capacity(total);
    for (index, item) in items.into_iter().enumerate() {
        // Read between worktrees only: one that was started is finished.
        let done = if watch.stopped() {
            result(item, Outcome::Skipped, STOPPED.to_string())
        } else {
            watch.tell(Progress::Started { index, total, project_path: item.project_path.clone(), path: item.path.clone() });
            remove_one(host, sink, &repositories, &swarms, item, &|step| watch.tell(Progress::Step { index, total, path: item.path.clone(), step }))
        };
        watch.tell(Progress::Finished { index, total, result: done.clone() });
        results.push(done);
    }
    results
}

/// Work that is under way, so each piece can be stopped by its id.
#[derive(Default)]
pub struct Jobs {
    running: Mutex<Vec<(String, Arc<AtomicBool>)>>,
}

impl Jobs {
    /// The size estimates of this process.
    pub fn sizes() -> &'static Jobs {
        static JOBS: std::sync::OnceLock<Jobs> = std::sync::OnceLock::new();
        JOBS.get_or_init(Default::default)
    }

    /// The removals of this process. Stopping one leaves the worktrees it has
    /// not started ([`Watch::stop`]).
    pub fn removals() -> &'static Jobs {
        static JOBS: std::sync::OnceLock<Jobs> = std::sync::OnceLock::new();
        JOBS.get_or_init(Default::default)
    }

    pub fn start(&self, id: &str) -> Arc<AtomicBool> {
        let stop = Arc::new(AtomicBool::new(false));
        self.running.lock().unwrap().push((id.to_string(), stop.clone()));
        stop
    }

    pub fn finish(&self, stop: &Arc<AtomicBool>) {
        self.running.lock().unwrap().retain(|(_, running)| !Arc::ptr_eq(running, stop));
    }

    /// Stop the jobs whose id starts with `prefix`.
    pub fn cancel(&self, prefix: &str) {
        for (id, stop) in self.running.lock().unwrap().iter() {
            if id.starts_with(prefix) {
                stop.store(true, Ordering::SeqCst);
            }
        }
    }
}

/// Where a test holds a sizing mid-walk (#727): run once, at the first entry walked.
#[cfg(test)]
pub(crate) static WALKING: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);

fn walk_size(path: &Path, stop: &AtomicBool) -> Option<u64> {
    #[cfg(test)]
    {
        let hold = WALKING.lock().unwrap_or_else(|error| error.into_inner()).take();
        if let Some(hold) = hold { hold(); }
    }
    if stop.load(Ordering::Relaxed) {
        return None;
    }
    let Ok(meta) = std::fs::symlink_metadata(path) else { return Some(0) };
    #[cfg(unix)]
    let own = {
        use std::os::unix::fs::MetadataExt;
        meta.blocks() * 512
    };
    #[cfg(not(unix))]
    let own = meta.len();
    if !meta.is_dir() {
        return Some(own);
    }
    let mut total = own;
    for entry in std::fs::read_dir(path).into_iter().flatten().flatten() {
        total += walk_size(&entry.path(), stop)?;
    }
    Some(total)
}

/// What removing the worktree at `path` would free, or `None` when the
/// estimate was stopped. Only a worktree of an open project (or a swarm
/// worktree under `$TERMINALX_HOME/swarms/`) is measured.
pub fn estimate_size(host: &Host<'_>, jobs: &Jobs, job: &str, project_path: &str, path: &str) -> anyhow::Result<Option<u64>> {
    let asked = canonical(Path::new(project_path));
    let target = crate::paths::canonicalize(path)?;
    let repo_path = if let Some(project) = host.projects.iter().find(|project| same_dir(&canonical(Path::new(&project.path)), &asked)) {
        PathBuf::from(&project.path)
    } else if host.confine.is_none()
        && swarm_worktree_map()
            .get(&target)
            .is_some_and(|s| same_dir(&canonical(Path::new(&s.root_dir)), &asked))
    {
        asked
    } else {
        anyhow::bail!("that project is not open on this host");
    };
    let known = list_worktrees(&repo_path)?.iter().any(|entry| same_dir(&canonical(Path::new(&entry.path)), &target));
    anyhow::ensure!(known, "{path} is not a worktree of this project");
    let stop = jobs.start(job);
    let size = walk_size(&target, &stop);
    jobs.finish(&stop);
    Ok(size)
}

#[cfg(test)]
#[path = "worktree_cleanup_tests.rs"]
mod tests;
