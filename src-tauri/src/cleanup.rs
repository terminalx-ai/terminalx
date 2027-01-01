//! Finding what earlier deletes left on disk, and removing it on request.
//!
//! Three kinds of leftover, each tied to a project the app knows:
//!
//! - **worktree**: a directory in the project's worktree folder that no
//!   session runs in;
//! - **agent data**: conversations Claude Code or Codex kept for a managed
//!   worktree that is gone and that no session refers to;
//! - **branch**: a `raccoon/*` branch with no worktree.
//!
//! The scan only reads (and fetches each project's default branch, so
//! "merged" is about now). Removing takes the ids the person confirmed,
//! scans again, and deletes only what the fresh scan still calls removable,
//! so a session started or a commit made since the list was shown is
//! respected.
//!
//! Work is never lost here. A worktree or a branch is removable only when
//! the clean-and-merged check ([`crate::landed`]) finds it safe: nothing
//! uncommitted, untracked or stashed, everything on it in the default
//! branch, verified against the remote, and no ignored file that only it has.
//! Anything else is listed with the
//! reason it is kept and can only be removed from the workspace dialog,
//! which asks for the second confirmation. Deletes are direct; nothing goes
//! to the Trash.
//!
//! A removal says how far it is while it runs ([`Progress`]): first that
//! everything is being looked at again, then each leftover as it starts and
//! what it came to.

use std::collections::{HashMap, HashSet};
use std::io::BufRead;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::agent_data;
use crate::git;
use crate::harness::claude::transcript::encoded_cwd;
use crate::landed::{self, Fetch};
use crate::store::index::SessionEntry;
use crate::store::projects::Project;

/// How far into a transcript to look for the directory it was written in.
const CWD_SCAN_LINES: usize = 64;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LeftoverKind {
    Worktree,
    AgentData,
    Branch,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Leftover {
    /// Stable across scans; what a removal request names.
    pub id: String,
    pub kind: LeftoverKind,
    pub project_path: String,
    pub project_name: String,
    /// The worktree's name, or the branch.
    pub name: String,
    /// `Claude` or `Codex`, for agent data.
    pub agent: Option<String>,
    /// What would be deleted. Empty for a branch.
    pub paths: Vec<String>,
    pub size_bytes: u64,
    /// Why the clean-up will not remove this. `None` when it can.
    pub kept_because: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Failed {
    pub id: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Removal {
    pub removed: Vec<String>,
    pub failed: Vec<Failed>,
    pub freed_bytes: u64,
}

/// The desktop's event for [`Progress`], with the id of the removal it belongs to.
pub const PROGRESS_EVENT: &str = "leftover_cleanup_progress";

/// How far a removal is. `index` counts from 0 over the `total` leftovers
/// that were asked for.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Progress {
    /// Everything is scanned again before anything is deleted.
    Checking { total: usize },
    Started { index: usize, total: usize, id: String },
    /// `error` says why it was kept; `None` when it was deleted.
    Finished { index: usize, total: usize, id: String, freed_bytes: u64, error: Option<String> },
}

/// Everything the scan reads, so tests can hand it temporary places.
pub(crate) struct Sources<'a> {
    pub projects: &'a [Project],
    pub sessions: &'a [SessionEntry],
    pub claude_root: Option<&'a Path>,
    pub codex_home: Option<&'a Path>,
    pub fetch: Fetch,
}

fn canonical(path: &Path) -> PathBuf {
    crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Why a sessionless worktree stays while a pull request created from it is
/// unconfirmed (#1382), as bulk cleanup keeps one (#1367). Unknown is never
/// read as none.
fn pending_pr_creation(path: &Path) -> Option<String> {
    crate::worktree_cleanup::pending_pr_creation(&canonical(path))
}

/// Pre-canonicalized session facts computed once per scan/removal to avoid
/// O(W × S) `realpath` syscalls inside worktree/branch/transcript loops.
struct SessionIndex {
    cwds: Vec<PathBuf>,
    claimed_worktrees: HashSet<(PathBuf, String)>,
    in_use_branches: HashSet<(PathBuf, String)>,
    referred_folder_keys: HashSet<String>,
    referenced_conversations: HashSet<String>,
}

impl SessionIndex {
    fn build(sessions: &[SessionEntry]) -> Self {
        let mut cwd_set = HashSet::new();
        let mut claimed_worktrees = HashSet::new();
        let mut in_use_branches = HashSet::new();
        let mut referred_folder_keys = HashSet::new();
        let mut project_cache: HashMap<&str, PathBuf> = HashMap::new();
        for session in sessions {
            if !session.cwd.is_empty() {
                cwd_set.insert(canonical(Path::new(&session.cwd)));
            }
            let proj = project_cache
                .entry(session.project_path.as_str())
                .or_insert_with(|| canonical(Path::new(&session.project_path)))
                .clone();
            if !session.worktree_removed {
                if let Some(wt) = &session.worktree_name {
                    claimed_worktrees.insert((proj.clone(), wt.clone()));
                }
            }
            if let Some(branch) = &session.branch {
                in_use_branches.insert((proj, branch.clone()));
            }
            for dir in agent_data::session_dirs(session) {
                referred_folder_keys.insert(agent_data::folder_key(dir));
            }
        }
        let referenced_conversations = agent_data::referenced_conversations(sessions)
            .into_iter()
            .map(String::from)
            .collect();
        Self {
            cwds: cwd_set.into_iter().collect(),
            claimed_worktrees,
            in_use_branches,
            referred_folder_keys,
            referenced_conversations,
        }
    }

    fn used_by_dir(&self, dir: &Path) -> bool {
        let dir = canonical(dir);
        self.cwds.iter().any(|cwd| cwd.starts_with(&dir))
    }
}

/// Whether any session runs in `dir` or below it.
fn used_by_a_session(sessions: &[SessionEntry], dir: &Path) -> bool {
    let dir = canonical(dir);
    sessions.iter().any(|session| !session.cwd.is_empty() && canonical(Path::new(&session.cwd)).starts_with(&dir))
}

/// What a project's branches are compared with, read once per project.
struct Base {
    name: Option<String>,
    not_verified: Option<String>,
    /// The remote default branch was fetched for this scan.
    fresh: bool,
}

fn worktree_leftovers(
    project: &Project,
    base: &Base,
    index: &SessionIndex,
    only_names: Option<&HashSet<&str>>,
    measure_size: bool,
    out: &mut Vec<Leftover>,
) {
    let project_path = Path::new(&project.path);
    let project_canon = canonical(project_path);
    let root = git::worktree_root(project_path);
    let Ok(entries) = std::fs::read_dir(&root) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let Some(name) = entry.file_name().to_str().map(String::from) else { continue };
        if let Some(only) = only_names {
            if !only.contains(name.as_str()) { continue; }
        }
        let Ok(path) = git::managed_worktree_path(project_path, &name) else { continue };
        // A link is never a worktree Raccoon made, and is never followed.
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        if index.used_by_dir(&path) {
            continue;
        }
        if index.claimed_worktrees.contains(&(project_canon.clone(), name.clone())) {
            continue;
        }
        // The project's default branch was fetched once for the whole scan.
        let state = landed::check(project_path, &path, if base.fresh { Fetch::JustFetched } else { Fetch::Skip });
        let kept_because = if !state.checked {
            Some("Not a working git checkout of this project, so it cannot be checked for unsaved work. Delete it by hand if it is not needed.".to_string())
        } else if let Some(why) = pending_pr_creation(&path) {
            Some(why)
        } else if let Some(reason) = base.not_verified.as_ref().or(state.not_verified.as_ref()) {
            Some(format!("Not verified: {reason}"))
        } else if !state.loses_nothing() {
            Some(format!("{} Delete the workspace from the sidebar if that is intended.", state.losses.join(" ")))
        } else {
            None
        };
        let size_bytes = if measure_size || kept_because.is_none() { git::size_on_disk(&path) } else { 0 };
        out.push(Leftover {
            id: format!("worktree:{}:{name}", project.path),
            kind: LeftoverKind::Worktree,
            project_path: project.path.clone(),
            project_name: project.name.clone(),
            name,
            agent: None,
            size_bytes,
            paths: vec![path.to_string_lossy().into_owned()],
            kept_because,
        });
    }
}

fn branch_leftovers(
    project: &Project,
    base: &Base,
    index: &SessionIndex,
    only_branches: Option<&HashSet<&str>>,
    out: &mut Vec<Leftover>,
) {
    let project_path = Path::new(&project.path);
    let project_canon = canonical(project_path);
    let Ok(prefix) = crate::store::configuration::branch_prefix(project_path) else { return };
    // Without a prefix every branch would look like one of Raccoon's.
    if prefix.is_empty() {
        return;
    }
    let Ok(worktrees) = git::list_worktrees(project_path) else { return };
    let checked_out: HashSet<String> = worktrees.into_iter().filter_map(|(_, branch)| branch).collect();
    let Ok(refs) = git::run(project_path, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]) else { return };
    for branch in refs.lines().map(str::trim) {
        if let Some(only) = only_branches {
            if !only.contains(branch) { continue; }
        }
        let Some(name) = branch.strip_prefix(&prefix) else { continue };
        if name.is_empty() || checked_out.contains(branch) {
            continue;
        }
        // A directory of that name is listed as a worktree instead.
        if git::managed_worktree_path(project_path, name).is_ok_and(|path| std::fs::symlink_metadata(path).is_ok()) {
            continue;
        }
        if index.in_use_branches.contains(&(project_canon.clone(), branch.to_string())) {
            continue;
        }
        let kept_because = match (&base.not_verified, &base.name) {
            (Some(reason), _) => Some(format!("Not verified: {reason}")),
            (None, None) => Some("There is nothing to compare the branch with.".to_string()),
            (None, Some(base)) => match landed::merged_rev(project_path, base, branch) {
                Some((Some(_), _)) => None,
                Some((None, unmerged)) => Some(format!("Has {unmerged} commit{} not in {base}.", if unmerged == 1 { "" } else { "s" })),
                None => Some("Git could not compare the branch, so it is kept.".to_string()),
            },
        };
        let kept_because = if crate::github_process::ticket().valid() { kept_because }
            else { Some(format!("Not verified: {}", crate::data_privacy::MESSAGE)) };
        out.push(Leftover {
            id: format!("branch:{}:{branch}", project.path),
            kind: LeftoverKind::Branch,
            project_path: project.path.clone(),
            project_name: project.name.clone(),
            name: branch.to_string(),
            agent: None,
            paths: Vec::new(),
            size_bytes: 0,
            kept_because,
        });
    }
}

/// The project whose managed worktree `cwd` was, when that worktree is known
/// to be gone from disk (not merely unreadable) and no session refers to it.
fn gone_worktree_of<'a>(projects: &'a [Project], index: &SessionIndex, cwd: &str) -> Option<(&'a Project, String)> {
    let path = Path::new(cwd);
    let gone = matches!(std::fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound);
    if !path.is_absolute() || !gone {
        return None;
    }
    let name = path.file_name()?.to_str()?.to_string();
    let project = projects.iter().find(|project| {
        std::fs::symlink_metadata(&project.path).is_ok() && git::managed_worktree_path(Path::new(&project.path), &name).is_ok_and(|managed| managed == path)
    })?;
    let key = agent_data::folder_key(cwd);
    (!index.referred_folder_keys.contains(&key)).then_some((project, name))
}

/// The directory a Claude transcript says it was written in.
fn recorded_cwd(transcript: &Path) -> Option<String> {
    let file = std::fs::File::open(transcript).ok()?;
    std::io::BufReader::new(file)
        .lines()
        .take(CWD_SCAN_LINES)
        .map_while(|line| line.ok())
        .find_map(|line| serde_json::from_str::<serde_json::Value>(&line).ok()?.get("cwd")?.as_str().map(String::from))
}

fn children(dir: &Path) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
    paths.sort();
    paths
}

/// The conversations in a Claude folder that are leftovers: every transcript
/// there, with its side folder, when all of them say they were written in
/// one managed worktree that is gone, and no session holds or has forked
/// from any of them. A folder with a transcript that says anything else, or
/// nothing, is left alone entirely: whose it is cannot be told.
/// The `projects` folders of added Claude Code accounts that are folders of
/// their own rather than the link to the person's (#980), by account id.
/// The linked ones lead to the person's folder, which is scanned already.
fn claude_account_roots() -> Vec<(String, PathBuf)> {
    agent_data::claude_account_projects_roots()
        .into_iter()
        .filter_map(|projects| Some((projects.parent()?.file_name()?.to_str()?.to_string(), projects)))
        .collect()
}

/// The prefix of a Claude leftover's id: `claude:` in the person's folder,
/// `claude@<account>:` in an account's own (#980).
fn claude_prefix(account: Option<&str>) -> String {
    match account {
        Some(account) => format!("claude@{account}:"),
        None => "claude:".to_string(),
    }
}

/// The Claude projects folder a leftover id names and the folder in it:
/// the person's (`claude:<folder>`), or the account's own
/// (`claude@<account>:<folder>`), canonical.
fn claude_root_of<'i>(id: &'i str, sources: &Sources<'_>) -> std::result::Result<(PathBuf, &'i str), String> {
    match id.strip_prefix("claude@").and_then(|rest| rest.split_once(':')) {
        Some((account, folder)) => claude_account_roots()
            .into_iter()
            .find(|(id, _)| id == account)
            .and_then(|(_, root)| crate::paths::canonicalize(root).ok())
            .map(|root| (root, folder))
            .ok_or_else(|| "That account's Claude data folder is not there".to_string()),
        None => sources.claude_root
            .and_then(|root| crate::paths::canonicalize(root).ok())
            .map(|root| (root, id.strip_prefix("claude:").unwrap_or_default()))
            .ok_or_else(|| "Claude's data folder is not there".to_string()),
    }
}

fn claude_leftovers(
    root: &Path,
    account: Option<&str>,
    projects: &[Project],
    index: &SessionIndex,
    only_folders: Option<&HashSet<&str>>,
    measure_size: bool,
    out: &mut Vec<Leftover>,
) {
    let Ok(root) = crate::paths::canonicalize(root) else { return };
    let names: Vec<String> = match only_folders {
        Some(only) => {
            let mut v: Vec<String> = only.iter().map(|s| (*s).to_string()).collect();
            v.sort();
            v
        }
        None => children(&root).iter().filter_map(|path| path.file_name()?.to_str().map(String::from)).collect(),
    };
    for folder_name in names {
        let Some(folder) = agent_data::real_child_dir(&root, &folder_name) else { continue };
        let transcripts: Vec<PathBuf> = children(&folder)
            .into_iter()
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") && std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file()))
            .collect();
        let Some(cwd) = transcripts.first().and_then(|path| recorded_cwd(path)) else { continue };
        if encoded_cwd(&cwd) != folder_name || !transcripts.iter().all(|path| recorded_cwd(path).as_deref() == Some(cwd.as_str())) {
            continue;
        }
        let ids: Vec<&str> = transcripts.iter().filter_map(|path| path.file_stem()?.to_str()).collect();
        if ids.len() != transcripts.len() || ids.iter().any(|id| agent_data::conversation_id(id).is_none() || index.referenced_conversations.contains(*id)) {
            continue;
        }
        let Some((project, name)) = gone_worktree_of(projects, index, &cwd) else { continue };
        let mut paths = Vec::new();
        let mut size = 0;
        for (transcript, id) in transcripts.iter().zip(&ids) {
            if measure_size {
                size += git::size_on_disk(transcript);
            }
            paths.push(transcript.to_string_lossy().into_owned());
            if let Some(side) = agent_data::real_child_dir(&folder, id) {
                if measure_size {
                    size += git::size_on_disk(&side);
                }
                paths.push(side.to_string_lossy().into_owned());
            }
        }
        out.push(Leftover {
            id: format!("{}{folder_name}", claude_prefix(account)),
            kind: LeftoverKind::AgentData,
            project_path: project.path.clone(),
            project_name: project.name.clone(),
            name,
            agent: Some("Claude".into()),
            size_bytes: size,
            paths,
            kept_because: None,
        });
    }
}

/// What a rollout's first record says: the conversation id and where it ran.
fn rollout_meta(rollout: &Path) -> Option<(String, String)> {
    let file = std::fs::File::open(rollout).ok()?;
    let line = std::io::BufReader::new(file).lines().next()?.ok()?;
    let record: serde_json::Value = serde_json::from_str(&line).ok()?;
    if record["type"] != "session_meta" {
        return None;
    }
    let payload = &record["payload"];
    Some((payload["id"].as_str()?.to_string(), payload["cwd"].as_str()?.to_string()))
}

fn codex_leftovers(
    home: &Path,
    projects: &[Project],
    index: &SessionIndex,
    only_cwds: Option<&HashSet<&str>>,
    measure_size: bool,
    out: &mut Vec<Leftover>,
) {
    let Ok(sessions_root) = crate::paths::canonicalize(home.join("sessions")) else { return };
    let mut found: Vec<Leftover> = Vec::new();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    for year in children(&sessions_root) {
        for month in children(&year) {
            for day in children(&month) {
                for rollout in children(&day) {
                    let is_file = std::fs::symlink_metadata(&rollout).is_ok_and(|meta| meta.is_file());
                    let is_rollout = rollout.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(".jsonl"));
                    if !is_file || !is_rollout || !agent_data::rollout_inside(&sessions_root, &rollout) {
                        continue;
                    }
                    let Some((id, cwd)) = rollout_meta(&rollout) else { continue };
                    if let Some(only) = only_cwds {
                        if !only.contains(cwd.as_str()) { continue; }
                    }
                    // The id in the name is what resume looks for; both must agree.
                    let named_for_id = rollout.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(&format!("-{id}.jsonl")));
                    if !named_for_id || agent_data::conversation_id(&id).is_none() || index.referenced_conversations.contains(id.as_str()) {
                        continue;
                    }
                    let Some((project, name)) = gone_worktree_of(projects, index, &cwd) else { continue };
                    let leftover_id = format!("codex:{cwd}");
                    let size = if measure_size { git::size_on_disk(&rollout) } else { 0 };
                    let path = rollout.to_string_lossy().into_owned();
                    if let Some(&pos) = by_id.get(&leftover_id) {
                        found[pos].paths.push(path);
                        found[pos].size_bytes += size;
                    } else {
                        by_id.insert(leftover_id.clone(), found.len());
                        found.push(Leftover {
                            id: leftover_id,
                            kind: LeftoverKind::AgentData,
                            project_path: project.path.clone(),
                            project_name: project.name.clone(),
                            name,
                            agent: Some("Codex".into()),
                            paths: vec![path],
                            size_bytes: size,
                            kept_because: None,
                        });
                    }
                }
            }
        }
    }
    out.extend(found);
}

pub(crate) fn scan_sources(sources: &Sources<'_>) -> Vec<Leftover> {
    scan_sources_targeted(sources, None)
}

/// Scan either everything (`wanted == None`) or only the specific requested
/// deletion IDs (`wanted == Some(ids)`), skipping unrelated projects, remote
/// fetches, transcript trees, and unneeded `size_on_disk` walks.
fn scan_sources_targeted(sources: &Sources<'_>, wanted: Option<&[&String]>) -> Vec<Leftover> {
    let _github_request = crate::github_process::scope();
    let index = SessionIndex::build(sources.sessions);
    let mut out = Vec::new();
    let Some(wanted) = wanted else {
        for project in sources.projects {
            let path = Path::new(&project.path);
            if !path.is_dir() || !git::is_repo(path) { continue; }
            let (name, not_verified, fresh) = landed::base_for(path, sources.fetch);
            let not_verified = not_verified.or_else(|| (!fresh).then(|| "the default branch was not fetched for this scan.".to_string()));
            let base = Base { name, not_verified, fresh };
            worktree_leftovers(project, &base, &index, None, true, &mut out);
            branch_leftovers(project, &base, &index, None, &mut out);
        }
        if let Some(root) = sources.claude_root {
            claude_leftovers(root, None, sources.projects, &index, None, true, &mut out);
            for (account, root) in claude_account_roots() {
                claude_leftovers(&root, Some(&account), sources.projects, &index, None, true, &mut out);
            }
        }
        if let Some(home) = sources.codex_home {
            codex_leftovers(home, sources.projects, &index, None, true, &mut out);
        }
        return out;
    };

    // Partition requested deletion IDs by project / source so deleting 1 leftover
    // never fetches unrelated repos or walks unrelated worktrees/transcripts.
    let mut wanted_worktrees: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut wanted_branches: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut wanted_claude_default: HashSet<&str> = HashSet::new();
    let mut wanted_claude_accounts: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut wanted_codex: HashSet<&str> = HashSet::new();

    for id in wanted {
        if let Some(rest) = id.strip_prefix("worktree:") {
            for project in sources.projects {
                if let Some(name) = rest.strip_prefix(&project.path).and_then(|s| s.strip_prefix(':')) {
                    wanted_worktrees.entry(project.path.as_str()).or_default().insert(name);
                }
            }
        } else if let Some(rest) = id.strip_prefix("branch:") {
            for project in sources.projects {
                if let Some(branch) = rest.strip_prefix(&project.path).and_then(|s| s.strip_prefix(':')) {
                    wanted_branches.entry(project.path.as_str()).or_default().insert(branch);
                }
            }
        } else if let Some(folder) = id.strip_prefix("claude:") {
            wanted_claude_default.insert(folder);
        } else if let Some((account, folder)) = id.strip_prefix("claude@").and_then(|rest| rest.split_once(':')) {
            wanted_claude_accounts.entry(account).or_default().insert(folder);
        } else if let Some(cwd) = id.strip_prefix("codex:") {
            wanted_codex.insert(cwd);
        }
    }

    for project in sources.projects {
        let wt_names = wanted_worktrees.get(project.path.as_str());
        let br_names = wanted_branches.get(project.path.as_str());
        if wt_names.is_none() && br_names.is_none() {
            continue;
        }
        let path = Path::new(&project.path);
        if !path.is_dir() || !git::is_repo(path) { continue; }
        let (name, not_verified, fresh) = landed::base_for(path, sources.fetch);
        let not_verified = not_verified.or_else(|| (!fresh).then(|| "the default branch was not fetched for this scan.".to_string()));
        let base = Base { name, not_verified, fresh };
        if let Some(wt_names) = wt_names {
            worktree_leftovers(project, &base, &index, Some(wt_names), false, &mut out);
        }
        if let Some(br_names) = br_names {
            branch_leftovers(project, &base, &index, Some(br_names), &mut out);
        }
    }
    if let Some(root) = sources.claude_root {
        if !wanted_claude_default.is_empty() {
            claude_leftovers(root, None, sources.projects, &index, Some(&wanted_claude_default), false, &mut out);
        }
        if !wanted_claude_accounts.is_empty() {
            for (account, root) in claude_account_roots() {
                if let Some(folders) = wanted_claude_accounts.get(account.as_str()) {
                    claude_leftovers(&root, Some(&account), sources.projects, &index, Some(folders), false, &mut out);
                }
            }
        }
    }
    if !wanted_codex.is_empty() {
        if let Some(home) = sources.codex_home {
            codex_leftovers(home, sources.projects, &index, Some(&wanted_codex), false, &mut out);
        }
    }
    out
}

fn remove_one(leftover: &Leftover, sources: &Sources<'_>, runner: Option<crate::archive_script::Runner<'_>>) -> std::result::Result<u64, String> {
    let project = Path::new(&leftover.project_path);
    match leftover.kind {
        LeftoverKind::Worktree => {
            // By path, through the same removal as every workspace. Never a
            // direct delete: a directory git cannot remove is reported.
            let path = git::managed_worktree_path(project, &leftover.name).map_err(|e| format!("{e:#}"))?;
            // Checked once more, against the default branch the scan fetched
            // a moment ago, for the commit it is safe at. Git is then not
            // forced (it refuses if a file appeared since) and the branch is
            // deleted only while it is still at that commit.
            let _lease = crate::archive_script::RemovalLease::acquire(&path).map_err(|e| e.to_string())?;
            let _fence = crate::issue_pipeline::admission::fence(crate::issue_pipeline::admission::Kind::Refuse(crate::issue_pipeline::admission::WORKSPACE_REMOVED), [crate::issue_pipeline::admission::Scope::checkout(&path)]);
            let unused = || -> Result<(), String> {
                let current = crate::store::index::stored().map_err(|e| e.to_string())?;
                if used_by_a_session(sources.sessions, &path) || used_by_a_session(&current, &path) {
                    return Err("A session now uses this workspace; it was not deleted.".into());
                }
                Ok(())
            };
            unused()?;
            if let Some(why) = pending_pr_creation(&path) { return Err(why) }
            let before = landed::check(project, &path, Fetch::JustFetched);
            if !before.loses_nothing() { return Err("It is no longer clean and merged, or has ignored files that are only there; it was not deleted.".into()) }
            crate::archive_script::before_removal(project, &path, &[], None, None, runner, &|| {}).map_err(|e| e.to_string())?;
            unused()?;
            // A pull request created while the archive hook ran keeps it too.
            if let Some(why) = pending_pr_creation(&path) { return Err(why) }
            let state = landed::check(project, &path, Fetch::JustFetched);
            let Some(head) = state.head.as_deref().filter(|_| state.loses_nothing() && state.head == before.head && state.branch == before.branch) else {
                return Err("It is no longer clean and merged, or changed during its archive script; it was not deleted.".into());
            };
            let options = crate::workspaces::DeleteOptions { delete_branch: true, direct: git::DirectDelete::Never, verified_head: Some(head) };
            crate::workspaces::delete(project, &path, options).map_err(|e| format!("{e:#}"))?;
            Ok(leftover.size_bytes)
        }
        LeftoverKind::Branch => {
            // The scan's fetch is no longer proof once its request expires,
            // including a privacy toggle in a progress callback between items.
            let _verified = crate::github_process::ticket().enter().map_err(|error| error.to_string())?;
            let prefix = crate::store::configuration::branch_prefix(project).map_err(|e| e.to_string())?;
            let plain = leftover.name.strip_prefix(&prefix).is_some_and(|name| !prefix.is_empty() && !name.is_empty() && !name.contains("..") && !name.starts_with('-'));
            if !plain || leftover.name.starts_with('-') {
                return Err("refusing to delete: not one of TerminalX's branches".into());
            }
            git::run(project, &["check-ref-format", "--branch", &leftover.name]).map_err(|e| format!("{e:#}"))?;
            git::run(project, &["branch", "-D", "--", &leftover.name]).map_err(|e| format!("{e:#}"))?;
            Ok(0)
        }
        LeftoverKind::AgentData if leftover.agent.as_deref() == Some("Claude") => {
            let (root, folder_name) = claude_root_of(&leftover.id, sources)?;
            let folder = agent_data::real_child_dir(&root, folder_name).ok_or("refusing to delete: not a folder under Claude's projects")?;
            let mut freed = 0;
            // Only the conversations the scan listed: a transcript and its
            // side folder, each a real entry directly in this folder.
            for path in leftover.paths.iter().map(Path::new) {
                if !path.parent().is_some_and(|parent| crate::paths::same(parent, &folder)) {
                    continue;
                }
                match std::fs::symlink_metadata(path) {
                    Ok(meta) if meta.is_file() => freed += agent_data::remove_file_counted(path),
                    Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => freed += agent_data::remove_dir_counted(path),
                    _ => {}
                }
            }
            // What is not a conversation (memory, notes) stays, and then so
            // does the folder: `remove_dir` refuses one that is not empty.
            let _ = std::fs::remove_dir(&folder);
            Ok(freed)
        }
        LeftoverKind::AgentData => {
            let sessions_root = sources.codex_home.and_then(|home| crate::paths::canonicalize(home.join("sessions")).ok()).ok_or("Codex's data folder is not there")?;
            let mut freed = 0;
            for path in leftover.paths.iter().map(Path::new) {
                if agent_data::rollout_inside(&sessions_root, path) {
                    freed += agent_data::remove_file_counted(path);
                }
            }
            Ok(freed)
        }
    }
}

/// Remove the leftovers named by `ids`. Each is looked up in a fresh scan:
/// one that is no longer a leftover, or that the scan would keep, is
/// reported as failed and left alone. `report` hears about each as it goes;
/// what is returned is what happened.
#[cfg(test)]
pub(crate) fn remove_from_sources(sources: &Sources<'_>, ids: &[String], report: &dyn Fn(&Progress)) -> Removal {
    remove_from_sources_with_runner(sources, ids, report, None)
}

fn remove_from_sources_with_runner(sources: &Sources<'_>, ids: &[String], report: &dyn Fn(&Progress), runner: Option<crate::archive_script::Runner<'_>>) -> Removal {
    let _github_request = crate::github_process::scope();
    // Worktrees first: removing one also removes its branch when it can.
    let mut wanted: Vec<&String> = ids.iter().collect();
    wanted.sort_by_key(|id| !id.starts_with("worktree:"));
    wanted.dedup();
    let total = wanted.len();
    report(&Progress::Checking { total });
    let fresh = scan_sources_targeted(sources, Some(&wanted));
    let mut removal = Removal::default();
    for (index, id) in wanted.into_iter().enumerate() {
        report(&Progress::Started { index, total, id: id.clone() });
        let outcome = match fresh.iter().find(|leftover| &leftover.id == id) {
            None => Err("This is no longer a leftover; it was not deleted.".to_string()),
            Some(Leftover { kept_because: Some(reason), .. }) => Err(reason.clone()),
            Some(leftover) => remove_one(leftover, sources, runner),
        };
        report(&Progress::Finished { index, total, id: id.clone(), freed_bytes: *outcome.as_ref().unwrap_or(&0), error: outcome.as_ref().err().cloned() });
        match outcome {
            Ok(freed) => {
                removal.freed_bytes += freed;
                removal.removed.push(id.clone());
            }
            Err(error) => removal.failed.push(Failed { id: id.clone(), error }),
        }
    }
    removal
}

fn with_sources<R>(f: impl FnOnce(&Sources<'_>) -> R) -> anyhow::Result<R> {
    let _github_request = crate::github_process::scope();
    let (projects, _) = crate::store::projects::list()?;
    let sessions = crate::store::index::stored()?;
    let claude_root = agent_data::claude_projects_root();
    let codex_home = agent_data::codex_managed_root();
    Ok(f(&Sources { projects: &projects, sessions: &sessions, claude_root: claude_root.as_deref(), codex_home: codex_home.as_deref(), fetch: Fetch::Fresh }))
}

/// What earlier deletes left behind, across every project the app knows.
pub fn scan() -> anyhow::Result<Vec<Leftover>> {
    with_sources(scan_sources)
}

/// Delete confirmed leftovers without an archive runner, for refusal tests.
#[cfg(test)]
pub fn remove(ids: &[String], report: &dyn Fn(&Progress)) -> anyhow::Result<Removal> {
    with_sources(|sources| remove_from_sources(sources, ids, report))
}

pub fn remove_with_runner(ids: &[String], report: &dyn Fn(&Progress), runner: crate::archive_script::Runner<'_>) -> anyhow::Result<Removal> {
    with_sources(|sources| remove_from_sources_with_runner(sources, ids, report, Some(runner)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::index::{self, TabEntry, TabStatus};
    use std::collections::BTreeMap;

    const CONV_A: &str = "11111111-1111-4111-8111-111111111111";
    const CONV_B: &str = "22222222-2222-4222-8222-222222222222";

    struct Fixture {
        _home: crate::store::TempHome,
        dir: tempfile::TempDir,
        project: Project,
        claude_root: PathBuf,
        codex_home: PathBuf,
    }

    fn sh(cwd: &Path, args: &[&str]) {
        git::run(cwd, args).unwrap_or_else(|e| panic!("git {args:?}: {e:#}"));
    }

    fn commit(cwd: &Path, file: &str) {
        std::fs::write(cwd.join(file), file).unwrap();
        sh(cwd, &["add", "."]);
        sh(cwd, &["commit", "-q", "-m", file]);
    }

    impl Fixture {
        fn new() -> Self {
            let home = crate::store::temp_home();
            let dir = tempfile::tempdir().unwrap();
            let base = crate::paths::canonicalize(dir.path()).unwrap();
            // A bare remote, so "pushed" means something.
            let remote = base.join("remote.git");
            std::fs::create_dir_all(&remote).unwrap();
            sh(&remote, &["init", "-q", "--bare", "-b", "main"]);
            let path = base.join("project");
            std::fs::create_dir_all(&path).unwrap();
            sh(&path, &["init", "-q", "-b", "main"]);
            sh(&path, &["config", "user.email", "t@example.com"]);
            sh(&path, &["config", "user.name", "T"]);
            commit(&path, "a.txt");
            sh(&path, &["remote", "add", "origin", remote.to_str().unwrap()]);
            sh(&path, &["push", "-q", "-u", "origin", "main"]);
            let claude_root = base.join("home/.claude/projects");
            std::fs::create_dir_all(&claude_root).unwrap();
            let codex_home = base.join("codex");
            std::fs::create_dir_all(codex_home.join("sessions")).unwrap();
            let project: Project = serde_json::from_value(serde_json::json!({ "path": path, "name": "project" })).unwrap();
            Self { _home: home, dir, project, claude_root, codex_home }
        }

        fn path(&self) -> &Path {
            Path::new(&self.project.path)
        }

        fn worktree(&self, name: &str) -> PathBuf {
            PathBuf::from(git::create_worktree(self.path(), name, Some("main")).unwrap().path)
        }

        fn scan(&self, sessions: &[SessionEntry]) -> Vec<Leftover> {
            scan_sources(&self.sources(std::slice::from_ref(&self.project), sessions))
        }

        fn remove(&self, sessions: &[SessionEntry], ids: &[&str]) -> Removal {
            let ids: Vec<String> = ids.iter().map(|id| id.to_string()).collect();
            remove_from_sources(&self.sources(std::slice::from_ref(&self.project), sessions), &ids, &|_| {})
        }

        /// Remove `ids`, with everything the removal reported on the way.
        fn remove_watched(&self, ids: &[&str]) -> (Removal, Vec<Progress>) {
            let ids: Vec<String> = ids.iter().map(|id| id.to_string()).collect();
            let seen = std::sync::Mutex::new(Vec::new());
            let removal = remove_from_sources(&self.sources(std::slice::from_ref(&self.project), &[]), &ids, &|progress| seen.lock().unwrap().push(progress.clone()));
            (removal, seen.into_inner().unwrap())
        }

        fn sources<'a>(&'a self, projects: &'a [Project], sessions: &'a [SessionEntry]) -> Sources<'a> {
            Sources { projects, sessions, claude_root: Some(&self.claude_root), codex_home: Some(&self.codex_home), fetch: Fetch::Fresh }
        }

        fn session(&self, cwd: &Path, tabs: Vec<TabEntry>) -> SessionEntry {
            SessionEntry {
                auto_pr: Default::default(),
                id: uuid::Uuid::now_v7().to_string(),
                kind: crate::store::index::SessionKind::Project,
                project_path: self.project.path.clone(),
                cwd: cwd.to_string_lossy().into_owned(),
                worktree_name: None,
                branch: None,
                base_ref: None,
                worktree_base: None,
                worktree_removed: false,
                removed_workspace: None,
                issue: None,
                issue_work: Default::default(),
                automation: None,
                title: "t".into(),
                created: index::now(),
                modified: index::now(),
                archived: false,
                archive: Default::default(),
                pinned: false,
                manual_status: Default::default(), set_aside: None,
                active_tab: None,
                link: None,
                parent: None,
                tabs,
                unknown: BTreeMap::new(),
            }
        }

        fn claude_transcript(&self, cwd: &Path, conversation: &str) -> PathBuf {
            let folder = self.claude_root.join(encoded_cwd(&cwd.to_string_lossy()));
            std::fs::create_dir_all(&folder).unwrap();
            let file = folder.join(format!("{conversation}.jsonl"));
            std::fs::write(&file, format!("{}\n", serde_json::json!({ "type": "user", "cwd": cwd }))).unwrap();
            file
        }

        fn codex_rollout(&self, cwd: &Path, conversation: &str) -> PathBuf {
            let day = self.codex_home.join("sessions/2026/10/03");
            std::fs::create_dir_all(&day).unwrap();
            let file = day.join(format!("rollout-2026-10-03T10-00-00-{conversation}.jsonl"));
            std::fs::write(&file, format!("{}\n", serde_json::json!({ "type": "session_meta", "payload": { "id": conversation, "cwd": cwd } }))).unwrap();
            file
        }
    }

    fn tab(harness: &str, conversation: &str) -> TabEntry {
        TabEntry { marked_unread: false, transport: Default::default(),
            id: uuid::Uuid::now_v7().to_string(),
            harness: harness.into(),
            title: None,
            model: String::new(),
            effort: None, requested_model: None, requested_effort: None, requested_permission_mode: None, request_privacy: Default::default(),
            permission_mode: "default".into(),
            provider_session_id: Some(conversation.into()),
            status: TabStatus::Idle,
            created: index::now(),
            modified: index::now(),
            context_used: None,
            context_max: None,
            fork_from: None, continuation: None, parked: false, usage: None,
            follow: Default::default(),
            unknown: BTreeMap::new(),
        }
    }

    fn find<'a>(leftovers: &'a [Leftover], kind: LeftoverKind, name: &str) -> Option<&'a Leftover> {
        leftovers.iter().find(|leftover| leftover.kind == kind && leftover.name == name)
    }

    #[test]
    fn leftovers_run_archive_and_keep_failures_or_post_script_changes() {
        use std::sync::Arc;
        let f = Fixture::new();
        let project = crate::store::projects::add(f.project.path.as_str()).unwrap();
        let save = |archive: &str| crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
            scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: archive.into(), archive_timeout_minutes: None }), ..Default::default()
        }).unwrap();
        save("echo ran >> \"$TERMINALX_REPO_ROOT/runs\"; case $TERMINALX_BRANCH in *fails*) echo cleanup-failed; exit 7;; esac");
        let success = f.worktree("success");
        let fails = f.worktree("fails");
        let ids: Vec<String> = ["success", "fails"].iter().map(|name| format!("worktree:{}:{name}", f.project.path)).collect();
        // A path with no runner must refuse, never silently delete.
        let refused = remove_from_sources(&f.sources(std::slice::from_ref(&f.project), &[]), &ids, &|_| {});
        assert_eq!(refused.failed.len(), 2);
        assert!(success.exists() && fails.exists() && !f.path().join("runs").exists());
        let terminals = Arc::new(crate::pty::Terminals::new());
        let sink: Arc<dyn crate::sink::EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let runner = crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false };
        let result = remove_from_sources_with_runner(&f.sources(std::slice::from_ref(&f.project), &[]), &ids, &|_| {}, Some(runner));
        assert_eq!(result.removed, vec![ids[0].clone()]);
        assert!(!success.exists() && fails.exists());
        let failure = crate::archive_script::Failure::from_error(&result.failed[0].error).unwrap();
        assert_eq!(failure.code, Some(7));
        assert!(String::from_utf8_lossy(&terminals.read_output(&failure.pane).unwrap()).contains("cleanup-failed"));
        assert_eq!(std::fs::read_to_string(f.path().join("runs")).unwrap().lines().count(), 2);
        save("echo keep > new-file");
        let result = remove_from_sources_with_runner(&f.sources(std::slice::from_ref(&f.project), &[]), &ids[1..], &|_| {}, Some(runner));
        assert!(result.removed.is_empty());
        assert!(fails.join("new-file").exists());
        terminals.kill_all();
    }

    #[test]
    fn a_leftover_with_an_ignored_file_that_only_it_has_is_kept_and_says_so() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        std::fs::write(f.path().join(".git/info/exclude"), "/.raccoon/\n.env.local\n").unwrap();
        std::fs::write(wt.join(".env.local"), "KEY=1\n").unwrap();
        let leftover = find(&f.scan(&[]), LeftoverKind::Worktree, "quiet-amber-fox").cloned().expect("listed");
        assert!(leftover.kept_because.as_deref().is_some_and(|why| why.contains("only here: .env.local.")), "{leftover:?}");
        assert!(f.remove(&[], &[&leftover.id]).removed.is_empty());
        // Asked directly, as a stale preview would, the removal refuses too.
        assert!(remove_one(&leftover, &f.sources(std::slice::from_ref(&f.project), &[]), None).is_err());
        assert!(wt.join(".env.local").exists());
    }

    #[test]
    fn a_clean_worktree_with_no_session_is_listed_with_its_size_and_removed_on_request() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        std::fs::create_dir_all(wt.join("target")).unwrap();
        // An ignored build folder: the bulk of a real leftover, and not unsaved work.
        std::fs::write(wt.join("target/big.bin"), vec![7u8; 256 * 1024]).unwrap();
        std::fs::write(f.path().join(".git/info/exclude"), "/.raccoon/\ntarget/\n").unwrap();

        let leftovers = f.scan(&[]);
        let leftover = find(&leftovers, LeftoverKind::Worktree, "quiet-amber-fox").expect("listed");
        assert_eq!(leftover.kept_because, None);
        assert!(leftover.size_bytes >= 256 * 1024, "{}", leftover.size_bytes);
        assert_eq!(leftover.paths, vec![wt.to_string_lossy().into_owned()]);
        assert!(find(&leftovers, LeftoverKind::Branch, "raccoon/quiet-amber-fox").is_none(), "its branch is not listed twice");

        // Scanning deletes nothing.
        assert!(wt.join("a.txt").exists());

        let removal = f.remove(&[], &[&leftover.id]);
        assert_eq!(removal.failed, vec![]);
        assert_eq!(removal.removed, vec![leftover.id.clone()]);
        assert!(removal.freed_bytes >= 256 * 1024);
        assert!(!wt.exists());
        assert!(!git::worktree_branch_names(f.path()).contains(&"quiet-amber-fox".to_string()));
        assert!(f.scan(&[]).is_empty());
    }

    /// A pending record for a pull request created from `tree` (#1382), as a
    /// create whose read-back failed leaves it.
    fn pending_record(tree: &Path, url: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!([{
            "session": "gone-session",
            "checkout": { "path": canonical(tree), "git_dir": tree.join(".git"), "directory": [0, 0], "admin": [0, 0] },
            "branch": "feature/pr", "base": "main", "head": "0000000", "url": url,
        }])).unwrap()
    }

    #[test]
    fn a_sessionless_worktree_with_an_unconfirmed_pull_request_is_kept() {
        let f = Fixture::new();
        let wt = f.worktree("pending-pr");
        let record = crate::store::root().unwrap().join("pending-machine-pr-creations.json");
        let url = "https://github.test/octo/repo/pull/3";
        std::fs::write(&record, pending_record(&wt, url)).unwrap();
        let why = format!("Verify the pull request at {url} before removing this workspace.");
        let leftover = find(&f.scan(&[]), LeftoverKind::Worktree, "pending-pr").cloned().expect("listed");
        assert_eq!(leftover.kept_because.as_deref(), Some(why.as_str()), "the preview says why");
        let removal = f.remove(&[], &[&leftover.id]);
        assert!(removal.removed.is_empty());
        assert_eq!(removal.failed[0].error, why);
        // Asked directly, as a stale preview would, the removal refuses too.
        assert_eq!(remove_one(&leftover, &f.sources(std::slice::from_ref(&f.project), &[]), None), Err(why.clone()));
        let options = crate::workspaces::DeleteOptions { delete_branch: true, direct: git::DirectDelete::Never, verified_head: None };
        assert_eq!(crate::workspaces::delete(f.path(), &wt, options).unwrap_err().to_string(), why);
        assert!(wt.join("a.txt").exists());
        assert!(git::worktree_branch_names(f.path()).contains(&"pending-pr".to_string()));
        // An unreadable record is not read as none.
        std::fs::write(&record, b"not json").unwrap();
        let kept = find(&f.scan(&[]), LeftoverKind::Worktree, "pending-pr").cloned().unwrap();
        assert!(kept.kept_because.as_deref().unwrap().starts_with("Pull requests created from it could not be checked"), "{kept:?}");
        assert!(f.remove(&[], &[&kept.id]).removed.is_empty());
        assert!(wt.exists());
        // Once reconciliation settles it, ordinary cleanup removes it.
        std::fs::remove_file(&record).unwrap();
        assert_eq!(f.remove(&[], &[&kept.id]).removed, vec![kept.id.clone()]);
        assert!(!wt.exists());
        assert!(!git::worktree_branch_names(f.path()).contains(&"pending-pr".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn a_pull_request_created_during_a_leftovers_archive_hook_keeps_it() {
        use std::sync::Arc;
        let f = Fixture::new();
        let wt = f.worktree("hook-pr");
        let url = "https://github.test/octo/repo/pull/4";
        let staged = f.dir.path().join("pending.json");
        std::fs::write(&staged, pending_record(&wt, url)).unwrap();
        let record = crate::store::root().unwrap().join("pending-machine-pr-creations.json");
        let marker = f.dir.path().join("hook-ran");
        let project = crate::store::projects::add(f.project.path.as_str()).unwrap();
        crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
            scripts: Some(crate::store::projects::RepositoryScripts {
                setup: String::new(),
                archive: format!("cp '{}' '{}' && touch '{}'", staged.display(), record.display(), marker.display()),
                archive_timeout_minutes: None,
            }), ..Default::default()
        }).unwrap();
        let id = format!("worktree:{}:hook-pr", f.project.path);
        let terminals = Arc::new(crate::pty::Terminals::new());
        let sink: Arc<dyn crate::sink::EventSink> = Arc::new(crate::sink::BroadcastSink::new(64));
        let runner = crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false };
        let result = remove_from_sources_with_runner(&f.sources(std::slice::from_ref(&f.project), &[]), std::slice::from_ref(&id), &|_| {}, Some(runner));
        terminals.kill_all();
        assert!(marker.exists(), "the archive hook ran");
        assert!(result.removed.is_empty());
        assert_eq!(result.failed[0].error, format!("Verify the pull request at {url} before removing this workspace."));
        assert!(wt.join("a.txt").exists());
        assert!(git::worktree_branch_names(f.path()).contains(&"hook-pr".to_string()));
    }

    #[test]
    fn a_directory_a_session_uses_is_never_listed_or_removed() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        let in_root = f.session(&wt, vec![]);
        let in_subdirectory = f.session(&wt.join("."), vec![]);
        let mut named = f.session(f.path(), vec![]);
        named.worktree_name = Some("quiet-amber-fox".into());
        for sessions in [vec![in_root], vec![in_subdirectory], vec![named]] {
            assert_eq!(f.scan(&sessions), vec![], "a live session's worktree and branch are not leftovers");
            // Even when asked by id, as a stale list would.
            let id = format!("worktree:{}:quiet-amber-fox", f.project.path);
            let removal = f.remove(&sessions, &[&id]);
            assert!(removal.removed.is_empty());
            assert_eq!(removal.failed.len(), 1);
            assert!(wt.join("a.txt").exists());
        }
    }

    #[test]
    fn uncommitted_or_unmerged_work_is_listed_but_never_removed() {
        let f = Fixture::new();
        let dirty = f.worktree("dirty-red-owl");
        std::fs::write(dirty.join("notes.txt"), "unsaved").unwrap();
        let ahead = f.worktree("ahead-blue-elk");
        sh(&ahead, &["config", "user.email", "t@example.com"]);
        commit(&ahead, "work.txt");
        // The same commit on a second raccoon branch does not make it saved.
        sh(f.path(), &["branch", "raccoon/twin", "raccoon/ahead-blue-elk"]);

        let leftovers = f.scan(&[]);
        let dirty_item = find(&leftovers, LeftoverKind::Worktree, "dirty-red-owl").unwrap();
        assert!(dirty_item.kept_because.as_deref().unwrap().contains("1 uncommitted file"), "{dirty_item:?}");
        let ahead_item = find(&leftovers, LeftoverKind::Worktree, "ahead-blue-elk").unwrap();
        assert!(ahead_item.kept_because.as_deref().unwrap().contains("1 commit is not in origin/main"), "{ahead_item:?}");
        let twin = find(&leftovers, LeftoverKind::Branch, "raccoon/twin").unwrap();
        assert!(twin.kept_because.as_deref().unwrap().contains("1 commit not in origin/main"), "{twin:?}");

        let removal = f.remove(&[], &[&dirty_item.id, &ahead_item.id, &twin.id]);
        assert!(removal.removed.is_empty());
        assert_eq!(removal.failed.len(), 3);
        assert_eq!(removal.freed_bytes, 0);
        assert!(dirty.join("notes.txt").exists());
        assert!(ahead.join("work.txt").exists());
        assert!(git::run(f.path(), &["rev-parse", "--verify", "raccoon/twin"]).is_ok());

        // Pushed is not merged: still kept.
        sh(&ahead, &["push", "-q", "origin", "raccoon/ahead-blue-elk"]);
        let leftovers = f.scan(&[]);
        assert!(find(&leftovers, LeftoverKind::Worktree, "ahead-blue-elk").unwrap().kept_because.is_some());
        assert!(find(&leftovers, LeftoverKind::Branch, "raccoon/twin").unwrap().kept_because.is_some());
    }

    #[test]
    fn a_squash_merged_worktree_and_its_branch_are_removable() {
        let f = Fixture::new();
        let wt = f.worktree("done-green-yak");
        sh(&wt, &["config", "user.email", "t@example.com"]);
        commit(&wt, "feature-1.txt");
        commit(&wt, "feature-2.txt");
        sh(&wt, &["push", "-q", "origin", "raccoon/done-green-yak"]);
        sh(f.path(), &["branch", "raccoon/same-work", "raccoon/done-green-yak"]);
        // Squash-merged on the remote, the way the project merges; this
        // clone has not fetched it. The scan does.
        let other = f.dir.path().join("other");
        sh(f.dir.path(), &["clone", "-q", f.dir.path().join("remote.git").to_str().unwrap(), other.to_str().unwrap()]);
        sh(&other, &["config", "user.email", "o@example.com"]);
        sh(&other, &["config", "user.name", "O"]);
        sh(&other, &["merge", "-q", "--squash", "origin/raccoon/done-green-yak"]);
        sh(&other, &["commit", "-q", "-m", "squashed (#1)"]);
        sh(&other, &["push", "-q", "origin", "main"]);

        let leftovers = f.scan(&[]);
        let worktree = find(&leftovers, LeftoverKind::Worktree, "done-green-yak").unwrap();
        assert_eq!(worktree.kept_because, None, "{worktree:?}");
        let branch = find(&leftovers, LeftoverKind::Branch, "raccoon/same-work").unwrap();
        assert_eq!(branch.kept_because, None);

        let removal = f.remove(&[], &[&worktree.id, &branch.id]);
        assert_eq!(removal.failed, vec![]);
        assert!(!wt.exists());
        assert!(git::run(f.path(), &["rev-parse", "--verify", "--quiet", "refs/heads/raccoon/same-work"]).is_err());
        // The worktree's own branch went with it: everything on it was
        // verified to be in main.
        assert!(git::run(f.path(), &["rev-parse", "--verify", "--quiet", "refs/heads/raccoon/done-green-yak"]).is_err());
        assert!(f.scan(&[]).is_empty());
    }

    #[test]
    fn a_worktree_that_changed_after_the_scan_is_not_removed() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        let leftovers = f.scan(&[]);
        let worktree = find(&leftovers, LeftoverKind::Worktree, "quiet-amber-fox").unwrap();
        assert_eq!(worktree.kept_because, None, "{worktree:?}");
        std::fs::write(wt.join("new-work.txt"), "not saved anywhere\n").unwrap();
        let removal = f.remove(&[], &[&worktree.id]);
        assert_eq!(removal.removed, Vec::<String>::new());
        assert_eq!(removal.failed.len(), 1);
        assert!(wt.join("new-work.txt").exists());
    }

    #[test]
    fn a_branch_left_by_a_removed_squash_merged_worktree_is_offered() {
        let f = Fixture::new();
        let wt = f.worktree("done-green-yak");
        sh(&wt, &["config", "user.email", "t@example.com"]);
        commit(&wt, "feature.txt");
        sh(&wt, &["push", "-q", "origin", "raccoon/done-green-yak"]);
        let other = f.dir.path().join("other");
        sh(f.dir.path(), &["clone", "-q", f.dir.path().join("remote.git").to_str().unwrap(), other.to_str().unwrap()]);
        sh(&other, &["config", "user.email", "o@example.com"]);
        sh(&other, &["config", "user.name", "O"]);
        sh(&other, &["merge", "-q", "--squash", "origin/raccoon/done-green-yak"]);
        sh(&other, &["commit", "-q", "-m", "squashed (#1)"]);
        sh(&other, &["push", "-q", "origin", "main"]);
        // The remote branch is deleted after the merge, as GitHub does.
        sh(&other, &["push", "-q", "origin", "--delete", "raccoon/done-green-yak"]);
        sh(f.path(), &["fetch", "-q", "--prune", "origin"]);

        // An earlier delete took the directory and kept the branch: its
        // commits are in main only as a squash, so no other branch, remote
        // or tag has them. The scan offers it, on the strength of the merged
        // check.
        sh(f.path(), &["worktree", "remove", "--force", wt.to_str().unwrap()]);
        assert!(!wt.exists());
        let leftovers = f.scan(&[]);
        let branch = find(&leftovers, LeftoverKind::Branch, "raccoon/done-green-yak").expect("the branch is listed");
        assert_eq!(branch.kept_because, None);
        assert_eq!(f.remove(&[], &[&branch.id]).failed, vec![]);
        assert!(f.scan(&[]).is_empty());
    }

    #[test]
    fn nothing_is_removable_when_the_remote_cannot_be_reached() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        sh(f.path(), &["branch", "raccoon/idle", "main"]);
        sh(f.path(), &["remote", "set-url", "origin", f.dir.path().join("nowhere.git").to_str().unwrap()]);
        let leftovers = f.scan(&[]);
        assert_eq!(leftovers.len(), 2);
        for leftover in &leftovers {
            assert!(leftover.kept_because.as_deref().is_some_and(|reason| reason.starts_with("Not verified:")), "{leftover:?}");
        }
        let ids: Vec<&str> = leftovers.iter().map(|l| l.id.as_str()).collect();
        assert!(f.remove(&[], &ids).removed.is_empty());
        assert!(wt.join("a.txt").exists());
    }

    #[test]
    fn work_done_after_the_list_was_shown_is_still_protected() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        let leftovers = f.scan(&[]);
        let id = find(&leftovers, LeftoverKind::Worktree, "quiet-amber-fox").unwrap().id.clone();
        std::fs::write(wt.join("late.txt"), "written after the scan").unwrap();
        let removal = f.remove(&[], &[&id]);
        assert!(removal.removed.is_empty());
        assert!(wt.join("late.txt").exists());
    }

    #[test]
    fn a_directory_that_is_not_a_worktree_is_kept_because_it_cannot_be_checked() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        std::fs::remove_file(wt.join(".git")).unwrap();
        std::fs::write(wt.join("unsaved.txt"), "x").unwrap();
        let stray = git::worktree_path(f.path(), "stray");
        std::fs::create_dir_all(&stray).unwrap();

        let leftovers = f.scan(&[]);
        for name in ["quiet-amber-fox", "stray"] {
            let item = find(&leftovers, LeftoverKind::Worktree, name).unwrap();
            assert!(item.kept_because.as_deref().unwrap().contains("cannot be checked"), "{name}");
            assert!(f.remove(&[], &[&item.id]).removed.is_empty());
        }
        assert!(wt.join("unsaved.txt").exists());
        assert!(stray.exists());
    }

    #[cfg(unix)]
    #[test]
    fn links_in_the_worktree_folder_are_not_leftovers() {
        let f = Fixture::new();
        f.worktree("quiet-amber-fox");
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("keep.txt"), "keep").unwrap();
        let link = git::worktree_path(f.path(), "link");
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        let to_project = git::worktree_path(f.path(), "project");
        std::os::unix::fs::symlink(f.path(), &to_project).unwrap();

        let leftovers = f.scan(&[]);
        assert!(find(&leftovers, LeftoverKind::Worktree, "link").is_none());
        assert!(find(&leftovers, LeftoverKind::Worktree, "project").is_none());
        for name in ["link", "project"] {
            let id = format!("worktree:{}:{name}", f.project.path);
            assert!(f.remove(&[], &[&id]).removed.is_empty());
        }
        assert!(outside.path().join("keep.txt").exists());
        assert!(f.path().join("a.txt").exists());
    }

    #[test]
    fn ids_that_name_anything_else_remove_nothing() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        let project = &f.project.path;
        let hostile = [
            String::new(),
            "worktree::".to_string(),
            format!("worktree:{project}:"),
            format!("worktree:{project}:.."),
            format!("worktree:{project}:../.."),
            format!("worktree:{project}:quiet-amber-fox/../.."),
            format!("branch:{project}:main"),
            format!("branch:{project}:"),
            "claude:".to_string(),
            "claude:..".to_string(),
            "claude:../..".to_string(),
            "codex:/".to_string(),
        ];
        let ids: Vec<&str> = hostile.iter().map(String::as_str).collect();
        let removal = f.remove(&[], &ids);
        assert!(removal.removed.is_empty(), "{:?}", removal.removed);
        assert_eq!(removal.freed_bytes, 0);
        assert!(wt.join("a.txt").exists());
        assert!(f.path().join("a.txt").exists());
        assert!(git::run(f.path(), &["rev-parse", "--verify", "main"]).is_ok());
        assert!(f.claude_root.exists());
        assert!(f.dir.path().join("home/.claude").exists());
    }

    #[test]
    fn a_merged_branch_with_no_worktree_is_removable_and_others_are_left() {
        let f = Fixture::new();
        // Nothing of its own: points at a pushed commit.
        sh(f.path(), &["branch", "raccoon/done-green-yak", "main"]);
        // Not Raccoon's.
        sh(f.path(), &["branch", "feature/keep", "main"]);
        // Still checked out in a worktree made by hand.
        let by_hand = f.dir.path().join("by-hand");
        sh(f.path(), &["worktree", "add", "-q", "-b", "raccoon/in-use", by_hand.to_str().unwrap()]);
        // The branch a session is on.
        sh(f.path(), &["branch", "raccoon/session-branch", "main"]);
        let mut session = f.session(f.path(), vec![]);
        session.branch = Some("raccoon/session-branch".into());
        let sessions = [session];

        let leftovers = f.scan(&sessions);
        let branches: Vec<&str> = leftovers.iter().filter(|l| l.kind == LeftoverKind::Branch).map(|l| l.name.as_str()).collect();
        assert_eq!(branches, vec!["raccoon/done-green-yak"]);

        let id = leftovers[0].id.clone();
        let removal = f.remove(&sessions, &[&id, &format!("branch:{}:feature/keep", f.project.path), &format!("branch:{}:raccoon/in-use", f.project.path)]);
        assert_eq!(removal.removed, vec![id]);
        assert_eq!(removal.failed.len(), 2);
        for kept in ["feature/keep", "raccoon/in-use", "raccoon/session-branch", "main"] {
            assert!(git::run(f.path(), &["rev-parse", "--verify", kept]).is_ok(), "{kept}");
        }
        assert!(git::run(f.path(), &["rev-parse", "--verify", "raccoon/done-green-yak"]).is_err());
    }

    #[test]
    fn agent_data_for_a_gone_worktree_is_listed_and_everything_else_is_not() {
        let f = Fixture::new();
        let gone = git::worktree_path(f.path(), "gone");
        let live = f.worktree("live");
        let claude_gone = f.claude_transcript(&gone, CONV_A);
        let codex_gone = f.codex_rollout(&gone, CONV_A);
        // The worktree still exists; the project's own folder; a path the app does not manage.
        let claude_live = f.claude_transcript(&live, CONV_A);
        let claude_project = f.claude_transcript(f.path(), CONV_A);
        let unmanaged = f.dir.path().join("elsewhere/gone");
        let claude_unmanaged = f.claude_transcript(&unmanaged, CONV_A);
        let codex_unmanaged = f.codex_rollout(&unmanaged, CONV_B);

        let sessions = [f.session(&live, vec![])];
        let leftovers = f.scan(&sessions);
        let agent: Vec<&Leftover> = leftovers.iter().filter(|l| l.kind == LeftoverKind::AgentData).collect();
        assert_eq!(agent.len(), 2, "{agent:?}");
        assert!(agent.iter().all(|l| l.name == "gone" && l.size_bytes > 0 && l.kept_because.is_none()));

        let ids: Vec<&str> = agent.iter().map(|l| l.id.as_str()).collect();
        let removal = f.remove(&sessions, &ids);
        assert_eq!(removal.failed, vec![]);
        assert!(removal.freed_bytes > 0);
        assert!(!claude_gone.parent().unwrap().exists());
        assert!(!codex_gone.exists());
        for kept in [&claude_live, &claude_project, &claude_unmanaged, &codex_unmanaged] {
            assert!(kept.exists(), "{}", kept.display());
        }
    }

    #[test]
    #[cfg(unix)]
    fn an_accounts_own_claude_folder_is_scanned_and_a_linked_one_is_not_listed_twice() {
        // No remote and no repository: only the agents' data is looked at.
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let base = crate::paths::canonicalize(dir.path()).unwrap();
        let path = base.join("project");
        std::fs::create_dir_all(&path).unwrap();
        let project: Project = serde_json::from_value(serde_json::json!({ "path": path, "name": "project" })).unwrap();
        let claude_root = base.join("home/.claude/projects");
        let codex_home = base.join("codex");
        std::fs::create_dir_all(codex_home.join("sessions")).unwrap();
        let sources = Sources { projects: std::slice::from_ref(&project), sessions: &[], claude_root: Some(&claude_root), codex_home: Some(&codex_home), fetch: Fetch::Fresh };
        let gone = git::worktree_path(&path, "gone");
        let named = encoded_cwd(&gone.to_string_lossy());
        let transcript_in = |projects: &Path, conversation: &str| {
            let folder = projects.join(&named);
            std::fs::create_dir_all(&folder).unwrap();
            let file = folder.join(format!("{conversation}.jsonl"));
            std::fs::write(&file, format!("{}\n", serde_json::json!({ "type": "user", "cwd": gone }))).unwrap();
            file
        };
        let accounts = crate::store::root().unwrap().join(crate::agent_accounts::DIRECTORY).join("claude");
        // An account whose `projects` is a folder of its own (#980).
        let own = accounts.join("0123456789abcdef/projects");
        let transcript = transcript_in(&own, CONV_A);
        // One whose `projects` is the link to the person's folder.
        std::fs::create_dir_all(&claude_root).unwrap();
        std::fs::create_dir_all(accounts.join("fedcba9876543210")).unwrap();
        std::os::unix::fs::symlink(&claude_root, accounts.join("fedcba9876543210/projects")).unwrap();
        let person = transcript_in(&claude_root, CONV_B);

        let leftovers = scan_sources(&sources);
        let mut ids: Vec<&str> = leftovers.iter().filter(|l| l.agent.as_deref() == Some("Claude")).map(|l| l.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, [format!("claude:{named}"), format!("claude@0123456789abcdef:{named}")]);

        // A made-up account or folder names nothing.
        let hostile: Vec<String> = [format!("claude@ffffffffffffffff:{named}"), "claude@0123456789abcdef:..".into(), "claude@..:x".into(), "claude@0123456789abcdef:".into()].into();
        let removal = remove_from_sources(&sources, &hostile, &|_| {});
        assert!(removal.removed.is_empty() && transcript.exists() && person.exists());

        let removal = remove_from_sources(&sources, &[format!("claude@0123456789abcdef:{named}")], &|_| {});
        assert_eq!(removal.failed, vec![]);
        assert!(!transcript.exists(), "the account's own copy is removed");
        assert!(person.exists(), "the person's is a leftover of its own");
        assert!(own.exists() && accounts.join("fedcba9876543210/projects").exists());

        // Without Claude's data in the scan, no account's is scanned either.
        let without = Sources { claude_root: None, ..sources };
        transcript_in(&own, CONV_A);
        assert!(scan_sources(&without).iter().all(|l| l.agent.as_deref() != Some("Claude")));
    }

    #[test]
    fn only_conversations_are_removed_from_a_claude_folder() {
        let f = Fixture::new();
        let gone = git::worktree_path(f.path(), "gone");
        let transcript = f.claude_transcript(&gone, CONV_A);
        let folder = transcript.parent().unwrap().to_path_buf();
        std::fs::create_dir_all(folder.join(CONV_A).join("subagents")).unwrap();
        std::fs::create_dir_all(folder.join("memory")).unwrap();
        std::fs::write(folder.join("memory/MEMORY.md"), "notes").unwrap();

        let leftovers = f.scan(&[]);
        let claude = leftovers.iter().find(|l| l.agent.as_deref() == Some("Claude")).unwrap();
        assert_eq!(claude.paths.len(), 2, "the transcript and its side folder: {:?}", claude.paths);
        assert_eq!(f.remove(&[], &[&claude.id]).failed, vec![]);
        assert!(!transcript.exists());
        assert!(!folder.join(CONV_A).exists());
        assert!(folder.join("memory/MEMORY.md").exists(), "what is not a conversation stays");
    }

    #[test]
    fn a_claude_folder_that_cannot_be_placed_is_left_alone() {
        let f = Fixture::new();
        let gone = git::worktree_path(f.path(), "gone");
        // One transcript says it was written somewhere else: the folder name is shared.
        let mine = f.claude_transcript(&gone, CONV_A);
        std::fs::write(mine.with_file_name(format!("{CONV_B}.jsonl")), format!("{}\n", serde_json::json!({ "cwd": "/somewhere/else" }))).unwrap();
        assert_eq!(f.scan(&[]), vec![]);

        // One transcript says nothing about where it was written.
        std::fs::write(mine.with_file_name(format!("{CONV_B}.jsonl")), "{\"type\":\"summary\"}\n").unwrap();
        assert_eq!(f.scan(&[]), vec![]);

        // A tab elsewhere has forked from the conversation and not started yet.
        std::fs::remove_file(mine.with_file_name(format!("{CONV_B}.jsonl"))).unwrap();
        assert_eq!(f.scan(&[]).len(), 1);
        let mut fork_tab = tab("claude", CONV_B);
        fork_tab.provider_session_id = None;
        fork_tab.fork_from = Some(CONV_A.into());
        let fork = f.session(f.path(), vec![fork_tab]);
        assert_eq!(f.scan(&[fork]), vec![]);
        assert!(mine.exists());
    }

    #[test]
    fn agent_data_a_session_still_refers_to_is_not_a_leftover() {
        let f = Fixture::new();
        let gone = git::worktree_path(f.path(), "gone");
        f.claude_transcript(&gone, CONV_A);
        f.codex_rollout(&gone, CONV_A);
        f.codex_rollout(&gone, CONV_B);

        // A session settled out of the worktree still resumes from the old folder.
        let mut settled = f.session(f.path(), vec![tab("claude", CONV_A)]);
        settled.removed_workspace = Some(index::RemovedWorkspace { path: gone.to_string_lossy().into_owned(), name: "gone".into(), branch: None, ..Default::default() });
        assert_eq!(f.scan(&[settled]), vec![]);

        // A session elsewhere that holds one of the Codex conversations keeps that one.
        let holder = f.session(f.path(), vec![tab("codex", CONV_A)]);
        let leftovers = f.scan(&[holder]);
        let codex = leftovers.iter().find(|l| l.agent.as_deref() == Some("Codex")).unwrap();
        assert_eq!(codex.paths.len(), 1);
        assert!(codex.paths[0].contains(CONV_B));
    }

    #[cfg(unix)]
    #[test]
    fn linked_agent_folders_are_never_listed() {
        let f = Fixture::new();
        let gone = git::worktree_path(f.path(), "gone");
        let target = tempfile::tempdir().unwrap();
        std::fs::write(target.path().join(format!("{CONV_A}.jsonl")), format!("{}\n", serde_json::json!({ "cwd": gone }))).unwrap();
        std::os::unix::fs::symlink(target.path(), f.claude_root.join(encoded_cwd(&gone.to_string_lossy()))).unwrap();
        let month = f.codex_home.join("sessions/2026/10");
        std::fs::create_dir_all(&month).unwrap();
        let rollouts = tempfile::tempdir().unwrap();
        std::fs::write(
            rollouts.path().join(format!("rollout-x-{CONV_A}.jsonl")),
            format!("{}\n", serde_json::json!({ "type": "session_meta", "payload": { "id": CONV_A, "cwd": gone } })),
        )
        .unwrap();
        std::os::unix::fs::symlink(rollouts.path(), month.join("03")).unwrap();

        assert_eq!(f.scan(&[]), vec![]);
        let removal = f.remove(&[], &[&format!("claude:{}", encoded_cwd(&gone.to_string_lossy())), &format!("codex:{}", gone.display())]);
        assert!(removal.removed.is_empty());
        assert!(target.path().join(format!("{CONV_A}.jsonl")).exists());
        assert!(rollouts.path().join(format!("rollout-x-{CONV_A}.jsonl")).exists());
    }

    #[test]
    fn the_real_entry_points_read_only_the_temporary_home() {
        let _home = crate::store::temp_home();
        assert_eq!(scan().unwrap(), vec![]);
        assert_eq!(remove(&["worktree:/:x".to_string()], &|_| {}).unwrap().removed, Vec::<String>::new());
    }

    #[test]
    fn a_removal_reports_each_leftover_in_order_as_it_goes() {
        let f = Fixture::new();
        let wt = f.worktree("quiet-amber-fox");
        // Build output gives it a size. Any other ignored file would keep it.
        std::fs::create_dir_all(wt.join("target")).unwrap();
        std::fs::write(wt.join("target/big.bin"), vec![7u8; 64 * 1024]).unwrap();
        std::fs::write(f.path().join(".git/info/exclude"), "/.raccoon/\ntarget/\n").unwrap();
        let dirty = f.worktree("dirty-red-owl");
        std::fs::write(dirty.join("notes.txt"), "unsaved").unwrap();
        sh(f.path(), &["branch", "raccoon/idle", "main"]);
        let worktree = format!("worktree:{}:quiet-amber-fox", f.project.path);
        let kept = format!("worktree:{}:dirty-red-owl", f.project.path);
        let branch = format!("branch:{}:raccoon/idle", f.project.path);

        // Asked for in another order: worktrees still go first, and that is the order reported.
        let (removal, progress) = f.remove_watched(&[&branch, &kept, &worktree]);
        let told: Vec<String> = progress
            .iter()
            .map(|progress| match progress {
                Progress::Checking { total } => format!("checking {total}"),
                Progress::Started { index, total, id } => format!("started {index}/{total} {}", id.rsplit(':').next().unwrap()),
                Progress::Finished { index, error, .. } => format!("{} {index}", if error.is_some() { "kept" } else { "deleted" }),
            })
            .collect();
        assert_eq!(told, ["checking 3", "started 0/3 dirty-red-owl", "kept 0", "started 1/3 quiet-amber-fox", "deleted 1", "started 2/3 raccoon/idle", "deleted 2"]);
        // What was reported adds up to what the call returns.
        let freed: u64 = progress.iter().map(|progress| if let Progress::Finished { freed_bytes, .. } = progress { *freed_bytes } else { 0 }).sum();
        assert!(freed >= 64 * 1024);
        assert_eq!(removal.freed_bytes, freed);
        assert_eq!(removal.removed, vec![worktree.clone(), branch.clone()]);
        assert_eq!(removal.failed.len(), 1);
        let Progress::Finished { error, .. } = &progress[2] else { panic!("{:?}", progress[2]) };
        assert_eq!(error.as_ref(), Some(&removal.failed[0].error));
        assert_eq!(serde_json::to_value(&progress[4]).unwrap(), serde_json::json!({ "kind": "finished", "index": 1, "total": 3, "id": worktree, "freedBytes": freed, "error": null }));
        assert!(!wt.exists() && dirty.join("notes.txt").exists());
    }

    #[test]
    fn targeted_removal_deletes_requested_branch_without_scanning_unrelated_worktrees() {
        let f = Fixture::new();
        let kept_wt = f.worktree("untouched-wt");
        std::fs::write(kept_wt.join("dirty.txt"), "keep").unwrap();
        sh(f.path(), &["branch", "raccoon/target-branch", "main"]);
        let target = format!("branch:{}:raccoon/target-branch", f.project.path);
        let removal = f.remove(&[], &[&target]);
        assert_eq!(removal.removed, vec![target]);
        assert!(removal.failed.is_empty());
        assert!(kept_wt.join("dirty.txt").exists());
    }
}
