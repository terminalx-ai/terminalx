//! Workspaces: every checkout a project has, whoever made it. The project
//! root, the worktrees Raccoon created, and worktrees the reader made by
//! hand all show up the same way, each with what it has going on: uncommitted
//! lines, commits nothing else knows about, and the pull request its branch
//! is on. Sessions attach to a workspace by their working directory.

use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Serialize;

use crate::git;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub path: String,
    /// Folder name for worktrees; the project's own name for the root.
    pub name: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub is_main: bool,
    /// Created by Raccoon (lives under the project's worktree folder).
    pub managed: bool,
    pub uncommitted: u32,
    pub additions: u32,
    pub deletions: u32,
    /// Lines the branch adds against the default branch, committed or not:
    /// what its pull request would show. Untracked files are not counted.
    pub branch_additions: u32,
    pub branch_deletions: u32,
    /// The branch still has the name drawn for its worktree
    /// (`calm-ember-panda`): nobody has named it, so it is not yet a branch
    /// worth showing; its conversation goes by its title until it is.
    pub placeholder: bool,
    /// Commits on this branch that no remote has.
    pub unpushed: u32,
    /// Commits ahead of this checkout's configured upstream.
    pub ahead: u32,
    /// Commits behind this checkout's configured upstream.
    pub behind: u32,
    /// Clean, uncommitted, unmerged or merged, as known locally (no fetch).
    pub state: crate::landed::State,
}

/// A branch named only by a drawn worktree name, after any branch prefix
/// (`dc/calm-ember-panda`).
fn placeholder_branch(branch: &str) -> bool {
    crate::names::is_worktree_name(branch.rsplit('/').next().unwrap_or(branch))
}

fn shortstat(cwd: &Path) -> (u32, u32) {
    diffstat(cwd, &["diff", "--shortstat", "HEAD", "--"])
}

/// The files as they are now against where the branch left `base`: its
/// commits and its uncommitted edits together.
fn branch_shortstat(cwd: &Path, base: &str) -> (u32, u32) {
    diffstat(cwd, &["diff", "--shortstat", "--merge-base", base, "--"])
}

type BranchShortstatCache = std::sync::Mutex<std::collections::HashMap<(PathBuf, String, String), (u32, u32)>>;

/// Cached merge-base diffstat for clean checkouts (`tracked_changed == 0`),
/// keyed by `(canonical_root, head_sha, base_sha)`. Two pinned commit OIDs
/// have an immutable diffstat, avoiding repeated `git diff --merge-base`
/// spawns on clean worktrees across refreshes.
fn branch_shortstat_cache() -> &'static BranchShortstatCache {
    static CACHE: std::sync::OnceLock<BranchShortstatCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn branch_shortstat_cached(root: &Path, cwd: &Path, head_sha: &str, base_sha: &str) -> (u32, u32) {
    let key = (root.to_path_buf(), head_sha.to_string(), base_sha.to_string());
    if let Some(&cached) = branch_shortstat_cache().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return cached;
    }
    let Ok(out) = git::run(cwd, &["diff", "--shortstat", "--merge-base", base_sha, "--"]) else {
        return (0, 0);
    };
    let stats = parse_diffstat(&out);
    let mut cache = branch_shortstat_cache().lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() > 4096 {
        cache.clear();
    }
    cache.insert(key, stats);
    stats
}

fn diffstat(cwd: &Path, args: &[&str]) -> (u32, u32) {
    let out = git::run(cwd, args).unwrap_or_default();
    parse_diffstat(&out)
}

fn parse_diffstat(out: &str) -> (u32, u32) {
    let mut add = 0;
    let mut del = 0;
    for part in out.split(',') {
        let part = part.trim();
        let n: u32 = part.split_whitespace().next().and_then(|n| n.parse().ok()).unwrap_or(0);
        if part.contains("insertion") {
            add = n;
        } else if part.contains("deletion") {
            del = n;
        }
    }
    (add, del)
}

fn unpushed(cwd: &Path, branch: Option<&str>) -> u32 {
    let Some(branch) = branch else { return 0 };
    git::run(cwd, &["rev-list", "--count", "HEAD", "--not", &format!("--exclude={branch}"), "--branches", "--remotes", "--tags"])
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0)
}

/// Lightweight workspace identity: enough to match a selector, verify worktree
/// ownership, or resolve a workspace path without running per-worktree git
/// status, diffstat, rev-list, or landed checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceEntry {
    pub path: String,
    /// Folder name for worktrees; the project's own name for the root.
    pub name: String,
    pub is_main: bool,
    /// Created by Raccoon (lives under the project's worktree folder).
    pub managed: bool,
}

fn non_git_workspace(root: &Path) -> Workspace {
    Workspace {
        name: crate::store::projects::project_name(&root.to_string_lossy()),
        path: root.to_string_lossy().into_owned(),
        branch: None, head: None, is_main: true, managed: false,
        uncommitted: 0, additions: 0, deletions: 0, branch_additions: 0, branch_deletions: 0, placeholder: false, unpushed: 0, ahead: 0, behind: 0,
        state: crate::landed::State::Unknown,
    }
}

fn has_git_env_override() -> bool {
    std::env::var_os("GIT_DIR").is_some()
        || std::env::var_os("GIT_WORK_TREE").is_some()
        || std::env::var_os("GIT_COMMON_DIR").is_some()
}

/// Whether `root` has no `.git` entry in itself or any ancestor (and no git
/// environment override), proving it is not inside any git repository without
/// spawning `git`.
fn definitely_not_git_repo(root: &Path) -> bool {
    !has_git_env_override() && !root.ancestors().any(|dir| dir.join(".git").exists())
}

/// Whether `root` is a standard non-bare repository root with a `.git`
/// directory on disk, so worktree paths can be resolved directly from
/// `.git/worktrees/*/gitdir` without spawning `git`.
fn is_standard_repo_root(root: &Path) -> bool {
    if has_git_env_override() {
        return false;
    }
    let dot_git = root.join(".git");
    if !dot_git.is_dir() || !dot_git.join("HEAD").is_file() {
        return false;
    }
    if let Ok(config) = std::fs::read_to_string(dot_git.join("config")) {
        let mut in_core = false;
        for line in config.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('[') {
                in_core = trimmed.eq_ignore_ascii_case("[core]");
            } else if in_core {
                if let Some((key, value)) = trimmed.split_once('=') {
                    if key.trim().eq_ignore_ascii_case("bare") && value.trim().eq_ignore_ascii_case("true") {
                        return false;
                    }
                }
            }
        }
    }
    true
}

/// Parse a linked worktree's `.git` file (`gitdir: <path>`) and return its
/// canonicalized admin directory path.
fn read_gitfile_target(worktree: &Path) -> Option<PathBuf> {
    let dot_git = worktree.join(".git");
    if !dot_git.is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(&dot_git).ok()?;
    let line = raw.lines().next()?.trim_end_matches(['\r', '\n']);
    let target = line.strip_prefix("gitdir:")?.trim();
    if target.is_empty() {
        return None;
    }
    let path = Path::new(target);
    let resolved = if path.is_absolute() { path.to_path_buf() } else { worktree.join(path) };
    crate::paths::canonicalize(&resolved).ok()
}

/// Read `<admin_dir>/gitdir` and return the linked worktree directory it points
/// to, matching `git worktree list --porcelain`. Returns `None` for unusual
/// layouts so callers fall back to `git`.
fn worktree_path_from_admin_gitdir(admin_dir: &Path) -> Option<PathBuf> {
    let raw = std::fs::read_to_string(admin_dir.join("gitdir")).ok()?;
    let line = raw.trim_end_matches(['\r', '\n']);
    if line.is_empty() {
        return None;
    }
    let gitfile = Path::new(line);
    let resolved = if gitfile.is_absolute() { gitfile.to_path_buf() } else { admin_dir.join(gitfile) };
    if resolved.file_name() != Some(std::ffi::OsStr::new(".git")) {
        return None;
    }
    resolved.parent().map(Path::to_path_buf)
}

fn make_entry(root: &Path, project_name: &str, managed_root: &Path, path: &Path) -> WorkspaceEntry {
    let is_main = path == root;
    let managed = path.parent().map(|parent| parent == managed_root).unwrap_or(false);
    let name = if is_main {
        project_name.to_string()
    } else {
        path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string_lossy().into_owned())
    };
    WorkspaceEntry {
        path: path.to_string_lossy().into_owned(),
        name,
        is_main,
        managed,
    }
}

/// Verify in O(1) whether `target` (already canonicalized and known to exist)
/// is a registered linked worktree of standard repo root `root` by checking
/// both directions of the gitdir link (`target/.git` -> `<root>/.git/worktrees/<id>`
/// and `<id>/gitdir` -> `target/.git`).
fn is_direct_linked_worktree(root: &Path, target: &Path) -> bool {
    let Some(admin_dir) = read_gitfile_target(target) else {
        return false;
    };
    let Ok(worktrees_dir) = crate::paths::canonicalize(root.join(".git").join("worktrees")) else {
        return false;
    };
    if admin_dir.parent() != Some(worktrees_dir.as_path()) {
        return false;
    }
    let Some(wt_path) = worktree_path_from_admin_gitdir(&admin_dir) else {
        return false;
    };
    crate::paths::canonicalize(&wt_path).unwrap_or(wt_path) == target
}

/// Lightweight list of a project's workspaces without per-worktree git status,
/// diffstat, rev-list, or landed checks. Reads `.git/worktrees/*/gitdir`
/// directly on standard repository layouts and falls back to `git worktree list
/// --porcelain` otherwise.
pub fn list_entries(project: &Path) -> Result<Vec<WorkspaceEntry>> {
    let root = PathBuf::from(crate::store::projects::canonical_directory(&project.to_string_lossy())?);
    let project_name = crate::store::projects::project_name(&root.to_string_lossy());
    if definitely_not_git_repo(&root) {
        return Ok(vec![WorkspaceEntry {
            path: root.to_string_lossy().into_owned(),
            name: project_name,
            is_main: true,
            managed: false,
        }]);
    }
    let managed_root = git::worktree_root(project);
    let managed_root = crate::paths::canonicalize(&managed_root).unwrap_or(managed_root);
    if is_standard_repo_root(&root) {
        let mut out = vec![make_entry(&root, &project_name, &managed_root, &root)];
        let worktrees_dir = root.join(".git").join("worktrees");
        let mut fallback = false;
        if worktrees_dir.is_dir() {
            match std::fs::read_dir(&worktrees_dir) {
                Ok(read_dir) => {
                    for entry in read_dir {
                        let Ok(entry) = entry else {
                            fallback = true;
                            break;
                        };
                        let admin_dir = entry.path();
                        if !admin_dir.is_dir() {
                            continue;
                        }
                        let Some(wt_path) = worktree_path_from_admin_gitdir(&admin_dir) else {
                            fallback = true;
                            break;
                        };
                        let p = crate::paths::canonicalize(&wt_path).unwrap_or(wt_path);
                        if p.exists() && p != root {
                            out.push(make_entry(&root, &project_name, &managed_root, &p));
                        }
                    }
                }
                Err(_) => fallback = true,
            }
        }
        if !fallback {
            out.sort_by_key(|w| (!w.is_main, !w.managed));
            return Ok(out);
        }
    }
    if !git::is_repo(&root) {
        return Ok(vec![WorkspaceEntry {
            path: root.to_string_lossy().into_owned(),
            name: project_name,
            is_main: true,
            managed: false,
        }]);
    }
    let entries = git::list_worktrees_detailed(project)?;
    let mut out: Vec<WorkspaceEntry> = entries
        .into_iter()
        .filter_map(|entry| {
            let p = PathBuf::from(&entry.path);
            let p = crate::paths::canonicalize(&p).unwrap_or(p);
            p.exists().then(|| make_entry(&root, &project_name, &managed_root, &p))
        })
        .collect();
    out.sort_by_key(|w| (!w.is_main, !w.managed));
    Ok(out)
}

/// Resolve a single workspace of `project` by path in O(1) without scanning
/// sibling worktrees on standard repository layouts. Returns `Ok(None)` when
/// `path` does not exist or is not registered with `project`.
pub fn find_entry_by_path(project: &Path, path: &Path) -> Result<Option<WorkspaceEntry>> {
    let root = PathBuf::from(crate::store::projects::canonical_directory(&project.to_string_lossy())?);
    let target = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !target.exists() {
        return Ok(None);
    }
    let project_name = crate::store::projects::project_name(&root.to_string_lossy());
    if definitely_not_git_repo(&root) {
        return Ok((target == root).then(|| WorkspaceEntry {
            path: root.to_string_lossy().into_owned(),
            name: project_name,
            is_main: true,
            managed: false,
        }));
    }
    if is_standard_repo_root(&root) && (target == root || is_direct_linked_worktree(&root, &target)) {
        let managed_root = git::worktree_root(project);
        let managed_root = crate::paths::canonicalize(&managed_root).unwrap_or(managed_root);
        return Ok(Some(make_entry(&root, &project_name, &managed_root, &target)));
    }
    Ok(list_entries(project)?.into_iter().find(|entry| Path::new(&entry.path) == target))
}

/// Whether `path` is an existing, non-main worktree registered with `project`.
pub fn is_removable_worktree(project: &Path, path: &Path) -> Result<bool> {
    Ok(find_entry_by_path(project, path)?.is_some_and(|entry| !entry.is_main))
}

/// Inspect a single workspace of `project` by path, producing the exact same
/// `Workspace` fields as [`list`] without inspecting any sibling worktrees.
pub fn find_by_path(project: &Path, path: &Path) -> Result<Option<Workspace>> {
    let root = PathBuf::from(crate::store::projects::canonical_directory(&project.to_string_lossy())?);
    let target = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !target.exists() {
        return Ok(None);
    }
    if definitely_not_git_repo(&root) {
        return Ok((target == root).then(|| non_git_workspace(&root)));
    }
    let managed_root = git::worktree_root(project);
    let managed_root = crate::paths::canonicalize(&managed_root).unwrap_or(managed_root);
    let single = if is_standard_repo_root(&root) && (target == root || is_direct_linked_worktree(&root, &target)) {
        git::WorktreeEntry { path: target.to_string_lossy().into_owned(), head: None, branch: None }
    } else {
        if !git::is_repo(&root) {
            return Ok((target == root).then(|| non_git_workspace(&root)));
        }
        let Some(entry) = git::list_worktrees_detailed(project)?
            .into_iter()
            .find(|entry| {
                let p = PathBuf::from(&entry.path);
                crate::paths::canonicalize(&p).unwrap_or(p) == target
            })
        else {
            return Ok(None);
        };
        entry
    };
    Ok(inspect_all(&root, &managed_root, &[single])?.into_iter().next())
}

/// Resolve all worktree paths directly from `.git/worktrees/*/gitdir` on a
/// standard repository root without spawning `git rev-parse --git-dir` or
/// `git worktree list --porcelain`. Falls back (`None`) if any existing linked
/// worktree has an unusual layout or is missing its `.git` file (in which case
/// `git worktree list --porcelain` still supplies its admin-dir head/branch).
fn list_direct_worktree_entries(root: &Path) -> Option<Vec<git::WorktreeEntry>> {
    if !is_standard_repo_root(root) {
        return None;
    }
    let mut out = vec![git::WorktreeEntry {
        path: root.to_string_lossy().into_owned(),
        head: None,
        branch: None,
    }];
    let worktrees_dir = root.join(".git").join("worktrees");
    if worktrees_dir.is_dir() {
        let mut admin_dirs = Vec::new();
        for entry in std::fs::read_dir(&worktrees_dir).ok()? {
            let entry = entry.ok()?;
            let admin_dir = entry.path();
            if admin_dir.is_dir() {
                admin_dirs.push(admin_dir);
            }
        }
        admin_dirs.sort();
        for admin_dir in admin_dirs {
            let wt_path = worktree_path_from_admin_gitdir(&admin_dir)?;
            let p = crate::paths::canonicalize(&wt_path).unwrap_or(wt_path);
            if !p.exists() || p == root {
                continue;
            }
            if !p.join(".git").exists() {
                return None;
            }
            out.push(git::WorktreeEntry {
                path: p.to_string_lossy().into_owned(),
                head: None,
                branch: None,
            });
        }
    }
    Some(out)
}

/// The project root plus every worktree, root first, Raccoon's own after,
/// then the rest in git's order.
pub fn list(project: &Path) -> Result<Vec<Workspace>> {
    let root = PathBuf::from(crate::store::projects::canonical_directory(&project.to_string_lossy())?);
    if definitely_not_git_repo(&root) {
        return Ok(vec![non_git_workspace(&root)]);
    }
    let managed_root = git::worktree_root(project);
    let managed_root = crate::paths::canonicalize(&managed_root).unwrap_or(managed_root);
    let entries = if let Some(direct) = list_direct_worktree_entries(&root) {
        direct
    } else {
        if !git::is_repo(&root) {
            return Ok(vec![non_git_workspace(&root)]);
        }
        // In the caller's own lane: whoever asks for the same listing meanwhile
        // waits for this very run.
        git::list_worktrees_detailed(project)?
    };
    // Several Git commands for every worktree: behind what a person asks for.
    crate::git_limiter::with_lane(LIST_LANE, || inspect_all(&root, &managed_root, &entries))
}

const LIST_LANE: crate::git_limiter::GitLane = crate::git_limiter::GitLane::BackgroundPoll;

/// The lane each worktree was looked at in, by its path.
#[cfg(test)]
static LANES: std::sync::Mutex<Vec<(PathBuf, crate::git_limiter::GitLane)>> = std::sync::Mutex::new(Vec::new());

fn inspect_all(root: &Path, managed_root: &Path, entries: &[git::WorktreeEntry]) -> Result<Vec<Workspace>> {
    // Read all branch, remote, tag, and stash refs once for the project in a
    // single `for-each-ref` call, then derive the landed context from it.
    let refs = crate::landed::RepoRefs::read(root);
    let context = crate::landed::list_context_from_refs(root, &refs);
    let project_name = crate::store::projects::project_name(&root.to_string_lossy());

    let inspect = |entry: &git::WorktreeEntry| -> Option<Workspace> {
        let p = PathBuf::from(&entry.path);
        let p = crate::paths::canonicalize(&p).unwrap_or(p);
        if !p.exists() {
            return None;
        }
        #[cfg(test)]
        LANES.lock().unwrap().push((p.clone(), crate::git_limiter::current_lane()));
        let is_main = p == root;
        let managed = p.parent().map(|parent| parent == managed_root).unwrap_or(false);
        // Single `git status --porcelain=v2 --branch -z` supplies changed count,
        // branch/head fallback, and configured upstream ahead/behind counts.
        let v2 = git::run(&p, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--"])
            .ok()
            .map(|s| git::parse_status_v2(&s));
        let branch = entry.branch.clone().or_else(|| v2.as_ref().and_then(|s| s.branch.clone()));
        let head = entry.head.clone().or_else(|| v2.as_ref().and_then(|s| s.head.clone()));
        let changed = v2.as_ref().map(|s| s.changed).unwrap_or(0);
        let tracked_changed = v2.as_ref().map(|s| s.tracked_changed).unwrap_or(0);
        // Untracked-only worktrees (`tracked_changed == 0`) have empty `git diff HEAD`.
        let (additions, deletions) = if tracked_changed > 0 && head.is_some() { shortstat(&p) } else { (0, 0) };
        // The project's own checkout is the default branch, or wherever it was switched: no branch of its own to measure.
        let (branch_additions, branch_deletions) = match context.base() {
            Some(base) if !is_main => match (v2.as_ref(), head.as_deref(), context.base_commit()) {
                // When HEAD is literally the base commit, `diff --merge-base <base>` is
                // identical to `diff HEAD` (`(additions, deletions)`).
                (Some(_), Some(head_sha), Some(base_sha)) if head_sha == base_sha => (additions, deletions),
                // When no tracked files are modified in the working tree, the merge-base
                // diffstat depends only on the two pinned commit SHAs.
                (Some(status), Some(head_sha), Some(base_sha)) if status.tracked_changed == 0 => {
                    branch_shortstat_cached(root, &p, head_sha, base_sha)
                }
                _ => branch_shortstat(&p, base),
            },
            _ => (0, 0),
        };
        let placeholder = !is_main && branch.as_deref().is_some_and(placeholder_branch);
        let (ahead, behind) = if let Some(ab) = v2.as_ref().and_then(|s| s.ab) {
            ab
        } else if v2.as_ref().is_some_and(|s| s.upstream.is_some()) {
            (0, 0)
        } else if let Some(b) = branch.as_deref() {
            let remote_ref = format!("refs/remotes/origin/{b}");
            if let (Some(head_sha), Some(remote_oid)) = (head.as_deref(), refs.ref_oid(&remote_ref)) {
                if head_sha == remote_oid {
                    (0, 0)
                } else {
                    git::run(&p, &["rev-list", "--left-right", "--count", "--end-of-options", &format!("HEAD...{remote_ref}"), "--"])
                        .ok()
                        .and_then(|s| git::parse_upstream_counts(&s))
                        .unwrap_or((0, 0))
                }
            } else {
                (0, 0)
            }
        } else {
            (0, 0)
        };
        // The project's own checkout is never removed, so only whether it
        // has uncommitted work is worth a word.
        let state = if is_main {
            if changed > 0 { crate::landed::State::Uncommitted } else { crate::landed::State::Clean }
        } else {
            crate::landed::state_in_list(&context, &p, branch.as_deref(), head.as_deref(), changed)
        };
        let unpushed_count = match (head.as_deref(), branch.as_deref()) {
            (Some(head_sha), Some(b)) => {
                let provably_pushed_or_shared = refs.ok
                    && v2.as_ref().is_some_and(|status| {
                        let up_zero = status.ab.is_some_and(|(a, _)| a == 0)
                            && status.upstream.as_deref().is_some_and(|up| refs.upstream_is_other_ref(up, b));
                        up_zero || refs.has_other_ref_at_oid(head_sha, b)
                    });
                if provably_pushed_or_shared {
                    0
                } else {
                    unpushed(&p, Some(b))
                }
            }
            _ => 0,
        };
        Some(Workspace {
            name: if is_main {
                project_name.clone()
            } else {
                p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| entry.path.clone())
            },
            path: p.to_string_lossy().into_owned(),
            unpushed: unpushed_count,
            head,
            ahead,
            behind,
            branch,
            is_main,
            managed,
            state,
            uncommitted: changed,
            additions,
            deletions,
            branch_additions,
            branch_deletions,
            placeholder,
        })
    };

    let workers = entries.len().min(4);
    let mut out: Vec<Workspace> = if workers <= 1 {
        entries.iter().filter_map(inspect).collect()
    } else {
        let next = std::sync::atomic::AtomicUsize::new(0);
        let results: Vec<std::sync::Mutex<Option<Workspace>>> = (0..entries.len()).map(|_| std::sync::Mutex::new(None)).collect();
        std::thread::scope(|scope| {
            for _ in 0..workers {
                // A new thread starts in the lane for a person's own actions.
                scope.spawn(|| crate::git_limiter::with_lane(LIST_LANE, || {
                    loop {
                        let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if idx >= entries.len() {
                            break;
                        }
                        if let Some(ws) = inspect(&entries[idx]) {
                            *results[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(ws);
                        }
                    }
                }));
            }
        });
        results.into_iter().filter_map(|slot| slot.into_inner().unwrap_or_else(|e| e.into_inner())).collect()
    };
    out.sort_by_key(|w| (!w.is_main, !w.managed));
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePr {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// OPEN | MERGED | CLOSED
    pub state: String,
    pub is_draft: bool,
}

/// What deleting a workspace would lose, and where its branch stands.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDisposition {
    pub exists: bool,
    /// Whether the counts could be read. False for a directory that is no
    /// longer a working tree of its own: they are then 0 and mean "unknown".
    pub checked: bool,
    pub is_main: bool,
    pub branch: Option<String>,
    pub uncommitted: u32,
    pub unpushed: u32,
    /// Commits ahead of the default branch, so an unmerged branch shows work.
    pub ahead_of_base: Option<u32>,
    pub pr: Option<WorkspacePr>,
    /// `gh` was usable and a remote exists, so `pr: None` means "no PR".
    pub pr_checked: bool,
    /// Sessions that ran in this checkout; deleting it removes them and
    /// their transcripts. Filled in by the command layer, which owns the index.
    pub sessions: usize,
    /// Their titles, so the confirmation can name what goes.
    pub session_titles: Vec<String>,
    /// Their ids, in the same order: what the removal is told to expect.
    pub session_ids: Vec<String>,
    /// Whether the work here is clean and merged into the default branch.
    /// Filled in by the command layer: it fetches, so it is not part of the
    /// quick read every listing does.
    pub landed: Option<crate::landed::Landed>,
}

pub fn disposition(project: &Path, path: &Path) -> WorkspaceDisposition {
    let _request = crate::github_process::scope();
    if !path.exists() {
        return WorkspaceDisposition::default();
    }
    let root = crate::paths::canonicalize(project).unwrap_or_else(|_| project.to_path_buf());
    let p = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !git::is_worktree_of(project, &p) {
        // Git would answer for another repository here: the enclosing
        // project (and report nothing), or a clone that sits at this path.
        return WorkspaceDisposition { exists: true, checked: false, is_main: p == root, ..Default::default() };
    }
    let (status, extra) = match git::work_status_detailed(&p) {
        Ok(pair) => pair,
        Err(_) => return WorkspaceDisposition { exists: true, checked: false, is_main: p == root, ..Default::default() },
    };
    let branch = status.branch.clone();
    let has_head = status.head.is_some();
    let check_pr = branch.is_some() && git::remote_url(&p).is_some() && crate::github::available();
    // Overlap the branch-wide rev-list scan with the GitHub PR query when both run.
    let (unpushed_count, pr_result) = if has_head && check_pr {
        let ticket = crate::github_process::ticket();
        let lane = crate::git_limiter::current_lane();
        let branch_name = branch.as_deref().unwrap_or_default();
        std::thread::scope(|scope| {
            let pr_handle = scope.spawn(|| {
                crate::github_process::with_ticket(ticket, || {
                    crate::git_limiter::with_lane(lane, || crate::github::branch_prs(&p, &[branch_name.to_string()]))
                })
            });
            let count = unpushed(&p, Some(branch_name));
            (count, pr_handle.join().ok().and_then(Result::ok))
        })
    } else {
        let count = if has_head { unpushed(&p, branch.as_deref()) } else { 0 };
        let pr = if check_pr {
            branch.as_deref().and_then(|b| crate::github::branch_prs(&p, &[b.to_string()]).ok())
        } else {
            None
        };
        (count, pr)
    };
    let mut d = WorkspaceDisposition {
        exists: true,
        checked: true,
        is_main: p == root,
        uncommitted: extra.changed,
        unpushed: unpushed_count,
        ahead_of_base: status.ahead_of_base,
        branch: branch.clone(),
        pr: None,
        pr_checked: false,
        sessions: 0,
        session_titles: Vec::new(),
        session_ids: Vec::new(),
        landed: None,
    };
    if let (Some(b), Some(mut prs)) = (branch.as_deref(), pr_result) {
        d.pr_checked = true;
        d.pr = prs.remove(b).map(|pr| WorkspacePr { number: pr.number, title: pr.title, url: pr.url, state: pr.state, is_draft: pr.draft });
    }
    d
}

/// What a workspace takes on disk, for the list. Only a checkout of this
/// project is measured: its root or one of its worktrees. Symlinks are
/// counted as links and never followed.
pub fn size(project: &Path, path: &Path) -> Result<u64> {
    let target = crate::paths::canonicalize(path)?;
    let known = git::list_worktrees(project)?.into_iter().any(|(worktree, _)| crate::paths::canonicalize(worktree).is_ok_and(|p| p == target));
    if !known {
        anyhow::bail!("{} is not a workspace of this project", path.display());
    }
    Ok(git::size_on_disk(&target))
}

/// How a worktree is removed.
#[derive(Debug, Clone, Copy)]
pub struct DeleteOptions<'a> {
    /// Delete the branch the worktree is on, when that loses nothing.
    pub delete_branch: bool,
    /// Whether a directory git cannot remove may be deleted directly.
    pub direct: git::DirectDelete,
    /// The clean-and-merged check found the worktree safe a moment ago, with
    /// HEAD at this commit: nothing uncommitted, and everything up to it in
    /// the default branch. Only then is the worktree removed without
    /// `--force` (so git itself refuses if a file appeared since) and its
    /// branch deleted although its commits are in the default branch only
    /// as a squash; and the branch is deleted only while it is still at
    /// this commit, so one made in between is never dropped.
    pub verified_head: Option<&'a str>,
}

/// How long a program is given to leave a workspace before it is not removed.
/// Git commands of this app's own work in one for a moment at a time.
#[cfg(windows)]
const LEAVE_WITHIN: std::time::Duration = std::time::Duration::from_secs(2);

/// The programs that keep Windows from deleting `dir`: those whose current
/// folder is in it, and those started from a file in it. Name and process id.
#[cfg(windows)]
fn programs_in(dir: &Path) -> Vec<String> {
    use crate::win::process;
    let inside = |path: PathBuf| crate::paths::canonicalize(&path).unwrap_or(path).starts_with(dir);
    let Ok(table) = process::processes() else { return Vec::new() };
    table
        .iter()
        .filter(|entry| process::working_directory(entry.pid).is_some_and(inside) || process::image_path(entry.pid).is_ok_and(inside))
        .map(|entry| format!("{} (process {})", entry.name, entry.pid))
        .collect()
}

/// Windows deletes no folder a program works in, but Git finds out only after
/// it deleted the files around it and its own record of the worktree. So ask
/// first, and say which program it is.
#[cfg(windows)]
fn require_no_program_in(dir: &Path) -> Result<()> {
    let until = std::time::Instant::now() + LEAVE_WITHIN;
    loop {
        let found = programs_in(dir);
        if found.is_empty() {
            return Ok(());
        }
        if std::time::Instant::now() >= until {
            anyhow::bail!("No files were removed from {}, because Windows cannot delete a folder that is in use. Close {}, then remove the workspace again.", dir.display(), found.join(", "));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

/// Remove a worktree that is not the project root, and its branch if asked.
///
/// When git cannot remove it and `direct` allows, a worktree Raccoon made is
/// deleted directly behind [`git::remove_managed_worktree_dir`]'s guard; one
/// made by hand elsewhere stays git's to remove.
///
/// A branch that holds commits no other branch, remote or tag has is never
/// deleted here, whatever was confirmed, unless the check verified its work
/// as merged. It is kept and named in the result, so the commits can still
/// be reached.
pub fn delete(project: &Path, path: &Path, options: DeleteOptions<'_>) -> Result<git::WorktreeRemoval> {
    let root = crate::paths::canonicalize(project).unwrap_or_else(|_| project.to_path_buf());
    let p = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if p == root {
        anyhow::bail!("the project's own checkout cannot be deleted from here");
    }
    // A pull request created from it and not yet confirmed (#1382): its
    // pending record is the only evidence, so the checkout and its branch
    // stay. A record that cannot be read keeps them too.
    if let Some(url) = crate::remote::git::pending_pr_creation_in(&p).map_err(|error| anyhow::anyhow!("Pull requests created from it could not be checked: {}", error.message))? {
        anyhow::bail!("Verify the pull request at {url} before removing this workspace.");
    }
    // Before anything is changed: git's record, the files or the branch.
    #[cfg(windows)]
    require_no_program_in(&p)?;
    let mut removal = git::WorktreeRemoval::default();
    // Asked of a directory that is not a working tree of this project, git
    // would name some other repository's branch.
    let branch = git::is_worktree_of(project, &p).then(|| git::current_branch(&p)).flatten();
    let detached = git::detached_head(project, &p);
    let target = p.to_str().unwrap_or_default();
    let _ = git::run(project, &["worktree", "unlock", target]);
    let verified = options.verified_head.is_some();
    // Where each branch stands now, so it is deleted there or not at all.
    let tip = |branch: &str| git::run(project, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).ok().map(|sha| sha.trim().to_string());
    let branch_tip = branch.as_deref().and_then(tip);
    let removed = if verified {
        // No `--force`: if anything was written since the check, git says so
        // and nothing is removed.
        git::run(project, &["worktree", "remove", target])
    } else {
        git::run(project, &["worktree", "remove", "--force", target])
    };
    if let Err(git_error) = removed {
        if verified {
            anyhow::bail!("Could not remove the worktree at {}: {git_error:#}. It was found clean and merged a moment ago; if something changed in it, check it again. {}", p.display(), git::leftover_state(&p));
        }
        if options.direct == git::DirectDelete::Never {
            anyhow::bail!("Could not remove the worktree at {}: {git_error:#}. {}", p.display(), git::leftover_state(&p));
        }
        if let (Some(commit), Some(name)) = (&detached, p.file_name().and_then(|name| name.to_str())) {
            removal.rescued_branch = git::rescue_detached(project, name, commit);
        }
        if let Err(direct_error) = git::remove_managed_worktree_dir(project, &p) {
            anyhow::bail!("Could not remove the worktree at {}: {direct_error:#} ({git_error:#}). {}", p.display(), git::leftover_state(&p));
        }
    }
    if let Err(error) = crate::store::root().and_then(|root| crate::store::review_comments::remove_workspace(&root, &p)) {
        eprintln!("Could not remove review comments for {}: {error:#}", p.display());
    }
    let _ = git::run(project, &["worktree", "prune"]);
    if let Some(b) = branch {
        // The commit the branch may be deleted at: the one the check
        // verified, or the one found to hold nothing of its own.
        let at = match options.verified_head {
            Some(head) => Some(head.to_string()),
            None => branch_tip.filter(|_| git::unique_commits(project, &b) == Some(0)),
        };
        match at {
            Some(at) if options.delete_branch => {
                // `update-ref -d <ref> <old>` deletes only if the branch is
                // still at that commit.
                if git::run(project, &["update-ref", "-d", &format!("refs/heads/{b}"), &at]).is_err() {
                    removal.kept_branch = Some(b);
                }
            }
            Some(_) => {}
            None => removal.kept_branch = Some(b),
        }
    }
    Ok(removal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn sh(cwd: &Path, args: &[&str]) {
        assert!(Command::new("git").args(args).current_dir(cwd).output().unwrap().status.success(), "git {args:?}");
    }

    #[test]
    fn lists_root_and_worktrees_with_counts() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        sh(p, &["init", "-q", "-b", "main"]);
        sh(p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        std::fs::write(p.join("a.txt"), "one\n").unwrap();
        sh(p, &["add", "a.txt"]);
        sh(p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "a"]);
        let wt = p.join("wt-feature");
        sh(p, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
        std::fs::write(wt.join("a.txt"), "one\ntwo\n").unwrap();
        let ws = list(p).unwrap();
        assert_eq!(ws.len(), 2);
        assert!(ws[0].is_main);
        let f = &ws[1];
        assert_eq!(f.branch.as_deref(), Some("feature"));
        assert_eq!(f.additions, 1);
        assert_eq!(f.uncommitted, 1);
        assert_eq!(f.ahead, 0);
        assert_eq!(f.behind, 0);
        assert!(!f.managed);
        assert_eq!(f.state, crate::landed::State::Uncommitted);
        // The worktree was made inside the project here, so the project's
        // own checkout sees it as an untracked folder.
        assert_eq!(ws[0].state, crate::landed::State::Uncommitted);
        let d = disposition(p, &wt);
        assert_eq!(d.uncommitted, 1);
        assert!(!d.is_main);
        delete(p, &wt, DeleteOptions { delete_branch: true, direct: git::DirectDelete::Allowed, verified_head: None }).unwrap();
        assert_eq!(list(p).unwrap().len(), 1);
        assert!(delete(p, p, DeleteOptions { delete_branch: false, direct: git::DirectDelete::Allowed, verified_head: None }).is_err());
    }

    #[test]
    fn every_worktree_is_looked_at_in_the_background_lane() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(dir.path()).unwrap();
        let p = root.join("project");
        std::fs::create_dir(&p).unwrap();
        sh(&p, &["init", "-q", "-b", "main"]);
        sh(&p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        for name in ["one", "two", "three"] {
            sh(&p, &["worktree", "add", "-q", "-b", name, root.join(name).to_str().unwrap()]);
        }
        assert_eq!(list(&p).unwrap().len(), 4);
        let seen: Vec<_> = LANES.lock().unwrap().iter().filter(|(path, _)| path.starts_with(&root)).map(|(_, lane)| *lane).collect();
        assert_eq!(seen, [LIST_LANE; 4]);
        assert_eq!(crate::git_limiter::current_lane(), crate::git_limiter::GitLane::Interactive, "the caller keeps its own lane");
    }

    #[test]
    fn size_is_measured_only_for_this_projects_workspaces() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("project");
        std::fs::create_dir_all(&p).unwrap();
        sh(&p, &["init", "-q", "-b", "main"]);
        sh(&p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        let wt = dir.path().join("wt-feature");
        sh(&p, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
        std::fs::write(wt.join("big.bin"), vec![1u8; 300 * 1024]).unwrap();
        // A link out of the workspace is counted as a link, not followed.
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("huge.bin"), vec![1u8; 4 * 1024 * 1024]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, wt.join("link")).unwrap();

        let bytes = size(&p, &wt).unwrap();
        assert!((300 * 1024..2 * 1024 * 1024).contains(&bytes), "{bytes}");
        assert!(size(&p, &outside).is_err(), "not one of this project's workspaces");
        assert!(size(&p, dir.path()).is_err());
    }

    #[test]
    fn a_branch_counts_its_committed_and_uncommitted_lines_against_the_default_branch() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("project");
        std::fs::create_dir_all(&p).unwrap();
        let commit = |cwd: &Path, message: &str| sh(cwd, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", message]);
        sh(&p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join("a.txt"), "one\ntwo\n").unwrap();
        sh(&p, &["add", "a.txt"]);
        commit(&p, "init");
        let wt = dir.path().join("wt-feature");
        sh(&p, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
        // Two lines committed on the branch, one more not committed yet, one removed.
        std::fs::write(wt.join("a.txt"), "one\ntwo\nthree\nfour\n").unwrap();
        commit(&wt, "more");
        std::fs::write(wt.join("a.txt"), "one\nthree\nfour\nfive\n").unwrap();
        // The default branch moving on does not count against the branch.
        std::fs::write(p.join("b.txt"), "elsewhere\n").unwrap();
        sh(&p, &["add", "b.txt"]);
        commit(&p, "main moves");

        let listed = list(&p).unwrap();
        let feature = listed.iter().find(|w| w.branch.as_deref() == Some("feature")).unwrap();
        assert_eq!((feature.branch_additions, feature.branch_deletions), (3, 1));
        assert_eq!((feature.additions, feature.deletions), (1, 1), "uncommitted alone, as before");
        let root = listed.iter().find(|w| w.is_main).unwrap();
        assert_eq!((root.branch_additions, root.branch_deletions), (0, 0));
    }

    #[test]
    fn a_drawn_branch_name_is_a_placeholder_until_the_branch_is_named() {
        assert!(placeholder_branch("calm-ember-panda"));
        assert!(placeholder_branch("dc/calm-ember-panda-2"));
        assert!(!placeholder_branch("dc/prd"));
        assert!(!placeholder_branch("main"));
    }

    #[test]
    fn a_branch_with_commits_of_its_own_is_kept_whatever_was_confirmed() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        sh(p, &["init", "-q", "-b", "main"]);
        sh(p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        let wt = p.join("wt-feature");
        let has_branch = || git::run(p, &["rev-parse", "--verify", "--quiet", "refs/heads/feature"]).is_ok();
        // Confirmed or not, directly deletable or not: the only copy of a commit stays reachable.
        for direct in [git::DirectDelete::Never, git::DirectDelete::Allowed] {
            sh(p, &["worktree", "add", "-q", "-B", "feature", wt.to_str().unwrap()]);
            sh(&wt, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "only here"]);
            let removal = delete(p, &wt, DeleteOptions { delete_branch: true, direct, verified_head: None }).unwrap();
            assert!(!wt.exists());
            assert_eq!(removal.kept_branch.as_deref(), Some("feature"));
            assert!(has_branch());
        }
        // When the check verified the work as merged, the branch goes.
        sh(p, &["worktree", "add", "-q", "-B", "feature", wt.to_str().unwrap()]);
        let head = git::run(&wt, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let removal = delete(p, &wt, DeleteOptions { delete_branch: true, direct: git::DirectDelete::Never, verified_head: Some(&head) }).unwrap();
        assert_eq!(removal.kept_branch, None);
        assert!(!has_branch());

        // Verified at one commit, but the branch has moved on since: the
        // commit made in between is not dropped.
        sh(p, &["worktree", "add", "-q", "-B", "feature", wt.to_str().unwrap(), "main"]);
        let checked = git::run(&wt, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        sh(&wt, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "made in between"]);
        let later = git::run(&wt, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let removal = delete(p, &wt, DeleteOptions { delete_branch: true, direct: git::DirectDelete::Never, verified_head: Some(&checked) }).unwrap();
        assert_eq!(removal.kept_branch.as_deref(), Some("feature"));
        assert_eq!(git::run(p, &["rev-parse", "feature"]).unwrap().trim(), later);
        sh(p, &["branch", "-q", "-D", "feature"]);
        // A branch with nothing of its own goes when asked, and stays when not.
        sh(p, &["worktree", "add", "-q", "-B", "feature", wt.to_str().unwrap(), "main"]);
        let removal = delete(p, &wt, DeleteOptions { delete_branch: false, direct: git::DirectDelete::Never, verified_head: None }).unwrap();
        assert_eq!(removal.kept_branch, None);
        assert!(has_branch());
    }

    #[cfg(windows)]
    #[test]
    fn a_workspace_a_program_works_in_is_left_whole_and_the_program_is_named() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("project");
        std::fs::create_dir_all(p.join("web")).unwrap();
        sh(&p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join("a.txt"), "a").unwrap();
        std::fs::write(p.join("web/b.txt"), "b").unwrap();
        sh(&p, &["add", "."]);
        sh(&p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
        let wt = dir.path().join("wt-feature");
        sh(&p, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
        let head = git::run(&wt, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let mut program = Command::new("ping").args(["-n", "60", "127.0.0.1"]).current_dir(wt.join("web")).stdout(std::process::Stdio::null()).spawn().unwrap();
        let whole = || wt.join("a.txt").exists() && wt.join("web/b.txt").exists() && git::is_worktree_of(&p, &wt);
        for (direct, verified_head) in [(git::DirectDelete::Never, Some(head.as_str())), (git::DirectDelete::Never, None), (git::DirectDelete::Allowed, None)] {
            let error = delete(&p, &wt, DeleteOptions { delete_branch: true, direct, verified_head }).map(|_| ()).map_err(|error| error.to_string());
            if error.is_ok() || !whole() {
                let _ = program.kill();
            }
            let error = error.unwrap_err();
            assert!(error.to_lowercase().contains(&format!("ping.exe (process {})", program.id())), "{error}");
            assert!(whole(), "{error}");
        }
        program.kill().unwrap();
        program.wait().unwrap();
        delete(&p, &wt, DeleteOptions { delete_branch: true, direct: git::DirectDelete::Never, verified_head: Some(&head) }).unwrap();
        assert!(!wt.exists());
    }

    #[test]
    fn a_verified_removal_does_not_force_and_stops_at_a_file_written_since() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("project");
        std::fs::create_dir_all(&p).unwrap();
        sh(&p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join(".gitignore"), "target/\n").unwrap();
        sh(&p, &["add", "."]);
        sh(&p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
        let wt = dir.path().join("wt-feature");
        sh(&p, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
        let head = git::run(&wt, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let verified = DeleteOptions { delete_branch: true, direct: git::DirectDelete::Never, verified_head: Some(&head) };

        // Written after the check said "clean": git refuses, nothing goes.
        std::fs::write(wt.join("written-since.txt"), "new work").unwrap();
        let error = format!("{:#}", delete(&p, &wt, verified).unwrap_err());
        assert!(error.contains("wt-feature"), "{error}");
        assert!(wt.join("written-since.txt").exists());
        assert!(git::run(&p, &["rev-parse", "--verify", "--quiet", "refs/heads/feature"]).is_ok());

        // Ignored build output is not unsaved work and does not stop it.
        std::fs::remove_file(wt.join("written-since.txt")).unwrap();
        std::fs::create_dir_all(wt.join("target")).unwrap();
        std::fs::write(wt.join("target/out.bin"), "x").unwrap();
        delete(&p, &wt, verified).unwrap();
        assert!(!wt.exists());
    }

    #[test]
    fn a_worktree_git_cannot_remove_is_deleted_directly_only_when_managed() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        sh(p, &["init", "-q", "-b", "main"]);
        sh(p, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        let managed = git::create_worktree(p, "quiet-amber-fox", None).unwrap();
        let by_hand = p.join("wt-feature");
        sh(p, &["worktree", "add", "-q", "-b", "feature", by_hand.to_str().unwrap()]);
        // Without its `.git` file git no longer accepts a directory as a worktree.
        std::fs::remove_file(Path::new(&managed.path).join(".git")).unwrap();
        std::fs::remove_file(by_hand.join(".git")).unwrap();

        // Its state cannot be read any more, and must not read as clean.
        let d = disposition(p, Path::new(&managed.path));
        assert!(d.exists && !d.checked && d.branch.is_none(), "{d:?}");
        // A caller that showed nothing may not delete it directly.
        assert!(delete(p, Path::new(&managed.path), DeleteOptions { delete_branch: true, direct: git::DirectDelete::Never, verified_head: None }).is_err());
        assert!(Path::new(&managed.path).exists());

        delete(p, Path::new(&managed.path), DeleteOptions { delete_branch: true, direct: git::DirectDelete::Allowed, verified_head: None }).unwrap();
        assert!(!Path::new(&managed.path).exists());
        assert!(git::run(p, &["rev-parse", "--verify", "main"]).is_ok(), "the project's own branch is never the one deleted");

        let error = format!("{:#}", delete(p, &by_hand, DeleteOptions { delete_branch: false, direct: git::DirectDelete::Allowed, verified_head: None }).unwrap_err());
        assert!(error.contains("wt-feature"), "{error}");
        assert!(by_hand.exists(), "a directory outside the worktree folder is never deleted directly");
    }

    #[test]
    fn direct_lookup_and_list_entries_match_list_across_normal_and_edge_cases() {
        use std::process::Stdio;

        fn git_quiet(cwd: &Path, args: &[&str]) {
            let status = Command::new("git")
                .args(args)
                .current_dir(cwd)
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("spawn git");
            assert!(status.success(), "git {args:?} failed in {}", cwd.display());
        }

        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(tmp.path()).unwrap();

        let repo = root.join("project");
        std::fs::create_dir_all(&repo).unwrap();
        git_quiet(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("base.txt"), "one\n").unwrap();
        git_quiet(&repo, &["add", "base.txt"]);
        git_quiet(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);

        // Normal linked worktree with committed + uncommitted edits.
        let linked = root.join("wt-linked");
        git_quiet(&repo, &["worktree", "add", "-q", "-b", "feature", linked.to_str().unwrap()]);
        std::fs::write(linked.join("base.txt"), "one\ntwo\n").unwrap();
        git_quiet(&linked, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "commit"]);
        std::fs::write(linked.join("base.txt"), "one\ntwo\nthree\n").unwrap();

        // Managed worktree created by TerminalX.
        let managed = git::create_worktree(&repo, "bright-cedar-owl", None).unwrap();
        let managed_path = crate::paths::canonicalize(&managed.path).unwrap();

        // Detached HEAD worktree.
        let detached = root.join("wt-detached");
        git_quiet(&repo, &["worktree", "add", "-q", "--detach", detached.to_str().unwrap()]);

        // Worktree renamed cleanly via `git worktree move` (folder name differs from admin dir name).
        let move_orig = root.join("wt-before-move");
        let moved_git = root.join("wt-after-move");
        git_quiet(&repo, &["worktree", "add", "-q", "-b", "moved", move_orig.to_str().unwrap()]);
        git_quiet(&repo, &["worktree", "move", move_orig.to_str().unwrap(), moved_git.to_str().unwrap()]);

        // Worktree moved on disk with raw rename (not registered at new path).
        let raw_orig = root.join("wt-raw-orig");
        let raw_moved = root.join("wt-raw-moved");
        git_quiet(&repo, &["worktree", "add", "-q", "-b", "rawmv", raw_orig.to_str().unwrap()]);
        std::fs::rename(&raw_orig, &raw_moved).unwrap();

        // Deleted / missing worktree.
        let missing = root.join("wt-missing");
        git_quiet(&repo, &["worktree", "add", "-q", "-b", "missing", missing.to_str().unwrap()]);
        std::fs::remove_dir_all(&missing).unwrap();

        // Broken worktree whose `.git` file was deleted while its folder remains on disk.
        let broken = root.join("wt-broken");
        git_quiet(&repo, &["worktree", "add", "-q", "-b", "broken", broken.to_str().unwrap()]);
        std::fs::remove_file(broken.join(".git")).unwrap();

        // Forged directory whose `.git` file points at a real admin dir of `repo`.
        let forged = root.join("forged-dir");
        std::fs::create_dir_all(&forged).unwrap();
        let real_gitfile = std::fs::read_to_string(linked.join(".git")).unwrap();
        std::fs::write(forged.join(".git"), real_gitfile).unwrap();

        // Separate unrelated repository and its linked worktree.
        let other_repo = root.join("other-repo");
        std::fs::create_dir_all(&other_repo).unwrap();
        git_quiet(&other_repo, &["init", "-q", "-b", "main"]);
        git_quiet(&other_repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        let other_wt = root.join("other-wt");
        git_quiet(&other_repo, &["worktree", "add", "-q", "-b", "other", other_wt.to_str().unwrap()]);

        // Non-git directory.
        let non_git = root.join("plain-folder");
        std::fs::create_dir_all(&non_git).unwrap();

        // Symlinks to both the main repo and a linked worktree.
        #[cfg(unix)]
        let (repo_link, wt_link) = {
            let rl = root.join("project-link");
            let wl = root.join("linked-symlink");
            std::os::unix::fs::symlink(&repo, &rl).unwrap();
            std::os::unix::fs::symlink(&linked, &wl).unwrap();
            (rl, wl)
        };

        // Compare `list_entries` against `list` projected to `WorkspaceEntry` (order-insensitive within same sort bucket, exact set).
        let full = list(&repo).unwrap();
        let entries = list_entries(&repo).unwrap();
        let mut expected_entries: Vec<WorkspaceEntry> = full
            .iter()
            .map(|w| WorkspaceEntry { path: w.path.clone(), name: w.name.clone(), is_main: w.is_main, managed: w.managed })
            .collect();
        let mut actual_entries = entries.clone();
        expected_entries.sort_by(|a, b| (!a.is_main, !a.managed, &a.path).cmp(&(!b.is_main, !b.managed, &b.path)));
        actual_entries.sort_by(|a, b| (!a.is_main, !a.managed, &a.path).cmp(&(!b.is_main, !b.managed, &b.path)));
        assert_eq!(actual_entries, expected_entries, "list_entries must match list()");

        let mut probe_paths: Vec<(&str, PathBuf)> = vec![
            ("main", repo.clone()),
            ("linked", linked.clone()),
            ("managed", managed_path.clone()),
            ("detached", detached.clone()),
            ("moved_git", moved_git.clone()),
            ("raw_moved", raw_moved.clone()),
            ("raw_orig_gone", raw_orig.clone()),
            ("missing", missing.clone()),
            ("broken_no_dot_git", broken.clone()),
            ("forged", forged.clone()),
            ("other_repo", other_repo.clone()),
            ("other_wt", other_wt.clone()),
            ("non_git_as_target", non_git.clone()),
        ];
        #[cfg(unix)]
        probe_paths.push(("symlink_to_linked", wt_link.clone()));

        for (label, target) in &probe_paths {
            let target_canon = crate::paths::canonicalize(target).unwrap_or_else(|_| target.clone());
            let expected_ws = full.iter().find(|w| Path::new(&w.path) == target_canon).cloned();
            let expected_entry = expected_ws.as_ref().map(|w| WorkspaceEntry {
                path: w.path.clone(),
                name: w.name.clone(),
                is_main: w.is_main,
                managed: w.managed,
            });
            let expected_removable = expected_ws.as_ref().is_some_and(|w| !w.is_main);

            assert_eq!(find_entry_by_path(&repo, target).unwrap(), expected_entry, "find_entry_by_path mismatch for {label}");
            assert_eq!(find_by_path(&repo, target).unwrap(), expected_ws, "find_by_path mismatch for {label}");
            assert_eq!(is_removable_worktree(&repo, target).unwrap(), expected_removable, "is_removable_worktree mismatch for {label}");
        }

        // Security assertions: forged and raw-moved directories are never removable worktrees.
        assert!(!is_removable_worktree(&repo, &forged).unwrap());
        assert!(!is_removable_worktree(&repo, &raw_moved).unwrap());
        assert!(!is_removable_worktree(&repo, &repo).unwrap());
        assert!(is_removable_worktree(&repo, &linked).unwrap());
        assert!(is_removable_worktree(&repo, &detached).unwrap());
        assert!(is_removable_worktree(&repo, &moved_git).unwrap());

        // Symlinked project path resolves identically.
        #[cfg(unix)]
        {
            assert_eq!(find_entry_by_path(&repo_link, &wt_link).unwrap(), find_entry_by_path(&repo, &linked).unwrap());
            assert_eq!(find_by_path(&repo_link, &wt_link).unwrap(), find_by_path(&repo, &linked).unwrap());
            assert!(is_removable_worktree(&repo_link, &wt_link).unwrap());
        }

        // Non-git project directory parity.
        let non_git_full = list(&non_git).unwrap();
        assert_eq!(non_git_full.len(), 1);
        assert_eq!(find_by_path(&non_git, &non_git).unwrap(), Some(non_git_full[0].clone()));
        assert_eq!(find_by_path(&non_git, &linked).unwrap(), None);
        assert!(!is_removable_worktree(&non_git, &non_git).unwrap());
        assert_eq!(
            list_entries(&non_git).unwrap(),
            vec![WorkspaceEntry {
                path: non_git.to_string_lossy().into_owned(),
                name: "plain-folder".into(),
                is_main: true,
                managed: false,
            }]
        );

        // Linked worktree passed as the `project` argument (non-standard layout fallback).
        let via_linked_full = list(&linked).unwrap();
        let via_linked_entries = list_entries(&linked).unwrap();
        assert_eq!(via_linked_entries.len(), via_linked_full.len());
        assert_eq!(find_by_path(&linked, &detached).unwrap(), via_linked_full.iter().find(|w| Path::new(&w.path) == detached).cloned());
    }

    #[test]
    #[ignore]
    fn bench_worktree_lookup_after() {
        use std::process::Stdio;
        use std::time::Instant;

        fn git_quiet(cwd: &Path, args: &[&str]) {
            let status = Command::new("git")
                .args(args)
                .current_dir(cwd)
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("spawn git");
            assert!(status.success(), "git {args:?} failed in {}", cwd.display());
        }

        fn make_repo(parent: &Path, name: &str, count: usize) -> (PathBuf, Vec<PathBuf>) {
            let repo = parent.join(name);
            std::fs::create_dir_all(&repo).unwrap();
            git_quiet(&repo, &["init", "-q", "-b", "main"]);
            git_quiet(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
            let mut wts = Vec::with_capacity(count);
            for i in 0..count {
                let wt = parent.join(format!("{name}-wt-{i:02}"));
                let branch = format!("br-{i:02}");
                git_quiet(&repo, &["worktree", "add", "-q", "--no-checkout", "-b", &branch, wt.to_str().unwrap()]);
                wts.push(crate::paths::canonicalize(&wt).unwrap_or(wt));
            }
            (crate::paths::canonicalize(&repo).unwrap_or(repo), wts)
        }

        fn measure_us<F: FnMut()>(iters: usize, mut f: F) -> f64 {
            let t0 = Instant::now();
            for _ in 0..iters {
                f();
            }
            t0.elapsed().as_secs_f64() * 1_000_000.0 / (iters as f64)
        }

        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(tmp.path()).unwrap();

        let sink: std::sync::Arc<dyn crate::sink::EventSink> = std::sync::Arc::new(crate::sink::BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let manager = crate::session::SessionManager::new(
            sink.clone(),
            std::sync::Arc::new(crate::sink::NoObserver),
            std::sync::Arc::new(crate::harness::host::Host::new()),
            std::sync::Arc::new(crate::pty::Terminals::new()),
            std::sync::Arc::new(Default::default()),
            std::sync::Arc::new(Default::default()),
            endpoint.clone(),
        );
        let service = crate::control::ControlService::headless(sink, manager, endpoint, "bench".into());

        for &count in &[10usize, 40usize] {
            let (repo, wts) = make_repo(&root, &format!("repo-{count}"), count);
            let repo_str = repo.to_string_lossy().into_owned();
            crate::store::projects::add(&repo_str).unwrap();
            let target = &wts[count / 2];
            let target_str = target.to_string_lossy().into_owned();
            let target_name = target.file_name().unwrap().to_string_lossy().into_owned();

            let archive_us = measure_us(50, || {
                assert!(is_removable_worktree(&repo, target).unwrap());
            });
            #[cfg(feature = "desktop")]
            let browser_name_us = measure_us(50, || {
                let res = crate::browser::control::resolve_workspace(&serde_json::json!({"worktree": target_name})).unwrap();
                assert_eq!(res.as_deref(), Some(target_str.as_str()));
            });
            #[cfg(feature = "desktop")]
            let browser_path_us = measure_us(50, || {
                let res = crate::browser::control::resolve_workspace(&serde_json::json!({"worktree": target_str})).unwrap();
                assert_eq!(res.as_deref(), Some(target_str.as_str()));
            });
            #[cfg(feature = "desktop")]
            let browser_cwd_us = measure_us(50, || {
                let res = crate::browser::control::workspace_for_cwd(&target_str).unwrap();
                assert_eq!(res, target_str);
            });
            let control_name_us = measure_us(50, || {
                let res = service.execute_for_tests("sessions.list", serde_json::json!({"project": repo_str, "worktree": target_name})).unwrap();
                assert_eq!(res["worktree"].as_str(), Some(target_str.as_str()));
            });
            let control_path_us = measure_us(50, || {
                let res = service.execute_for_tests("sessions.list", serde_json::json!({"project": repo_str, "worktree": target_str})).unwrap();
                assert_eq!(res["worktree"].as_str(), Some(target_str.as_str()));
            });
            let control_dry_run_us = measure_us(5, || {
                let res = service.execute_for_tests("worktrees.delete", serde_json::json!({"project": repo_str, "worktree": target_name, "dryRun": true})).unwrap();
                assert_eq!(res["worktree"]["path"].as_str(), Some(target_str.as_str()));
            });

            println!("AFTER count={count}: archive={:.3}ms ({:.1}us) | control_name={:.3}ms ({:.1}us) | control_path={:.3}ms ({:.1}us) | control_dry_run={:.2}ms",
                archive_us / 1000.0, archive_us, control_name_us / 1000.0, control_name_us, control_path_us / 1000.0, control_path_us, control_dry_run_us / 1000.0);
            #[cfg(feature = "desktop")]
            println!("AFTER count={count} browser: by_name={:.3}ms ({:.1}us) | by_path={:.3}ms ({:.1}us) | cwd={:.3}ms ({:.1}us)",
                browser_name_us / 1000.0, browser_name_us, browser_path_us / 1000.0, browser_path_us, browser_cwd_us / 1000.0, browser_cwd_us);

            crate::store::projects::remove(&repo_str).unwrap();
        }

        // Bad conditions repo (10 worktrees + edge cases)
        let (bad_repo, bad_wts) = make_repo(&root, "repo-bad", 10);
        let bad_repo_str = bad_repo.to_string_lossy().into_owned();
        let detached = root.join("bad-detached");
        git_quiet(&bad_repo, &["worktree", "add", "-q", "--no-checkout", "--detach", detached.to_str().unwrap()]);
        let detached = crate::paths::canonicalize(&detached).unwrap_or(detached);

        let moved_orig = root.join("bad-move-orig");
        let moved_dest = root.join("bad-moved-git");
        git_quiet(&bad_repo, &["worktree", "add", "-q", "--no-checkout", "-b", "br-move", moved_orig.to_str().unwrap()]);
        git_quiet(&bad_repo, &["worktree", "move", moved_orig.to_str().unwrap(), moved_dest.to_str().unwrap()]);
        let moved_dest = crate::paths::canonicalize(&moved_dest).unwrap_or(moved_dest);

        let mv_orig = root.join("bad-mv-orig");
        let mv_dest = root.join("bad-mv-raw");
        git_quiet(&bad_repo, &["worktree", "add", "-q", "--no-checkout", "-b", "br-mv", mv_orig.to_str().unwrap()]);
        std::fs::rename(&mv_orig, &mv_dest).unwrap();

        let missing = root.join("bad-missing");
        git_quiet(&bad_repo, &["worktree", "add", "-q", "--no-checkout", "-b", "br-miss", missing.to_str().unwrap()]);
        std::fs::remove_dir_all(&missing).unwrap();

        let symlink = root.join("bad-symlink");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&bad_wts[3], &symlink).unwrap();

        let non_git = root.join("non-git-dir");
        std::fs::create_dir_all(&non_git).unwrap();

        crate::store::projects::add(&bad_repo_str).unwrap();
        crate::store::projects::add(&non_git.to_string_lossy()).unwrap();

        let cases: Vec<(&str, &Path, &Path, bool)> = vec![
            ("detached", &bad_repo, &detached, true),
            ("renamed_git", &bad_repo, &moved_dest, true),
            ("renamed_raw_mv", &bad_repo, &mv_dest, false),
            ("main_checkout", &bad_repo, &bad_repo, false),
            ("symlink_target", &bad_repo, &symlink, true),
            ("missing_wt", &bad_repo, &missing, false),
            ("non_git_root", &non_git, &non_git, false),
        ];
        for (label, proj, target, expect_removable) in cases {
            let us = measure_us(50, || {
                let ok = is_removable_worktree(proj, target).unwrap();
                assert_eq!(ok, expect_removable, "case {label}");
            });
            println!("AFTER bad_case={label}: {:.3}ms ({:.1}us) removable={expect_removable}", us / 1000.0, us);
        }
    }

    /// Reference pre-optimization workspace listing that spawns the full
    /// legacy sequence (`is_repo`, `worktree list`, `symbolic-ref`, `remote`,
    /// `rev-parse`, `stash list`, `for-each-ref`, per-worktree `status`,
    /// unconditional `diff --merge-base`, unconditional `rev-list` unpushed)
    /// so tests can assert 100% field-by-field parity and exact before/after
    /// benchmarks on the exact same repositories.
    fn list_legacy_reference(project: &Path) -> Result<Vec<Workspace>> {
        let root = PathBuf::from(crate::store::projects::canonical_directory(&project.to_string_lossy())?);
        if !git::is_repo(&root) {
            return Ok(vec![non_git_workspace(&root)]);
        }
        let managed_root = git::worktree_root(project);
        let managed_root = crate::paths::canonicalize(&managed_root).unwrap_or(managed_root);
        let entries = git::list_worktrees_detailed(project)?;
        let project_name = crate::store::projects::project_name(&root.to_string_lossy());
        crate::git_limiter::with_lane(LIST_LANE, || {
            let (base, _, _) = crate::landed::base_for(&root, crate::landed::Fetch::Skip);
            let _base_commit = base
                .as_deref()
                .and_then(|b| git::run(&root, &["rev-parse", "--verify", "--quiet", &format!("{b}^{{commit}}")]).ok())
                .map(|s| s.trim().to_string());
            let _stashes = git::run(&root, &["stash", "list", "--format=%gs"]).ok();
            let context = crate::landed::list_context(&root);
            let origin_refs: std::collections::HashSet<String> = git::run(&root, &["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"])
                .map(|s| s.lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect())
                .unwrap_or_default();

            let inspect_one = |entry: &git::WorktreeEntry| -> Option<Workspace> {
                let p = PathBuf::from(&entry.path);
                let p = crate::paths::canonicalize(&p).unwrap_or(p);
                if !p.exists() {
                    return None;
                }
                let is_main = p == root;
                let managed = p.parent().map(|parent| parent == managed_root).unwrap_or(false);
                let v2 = git::run(&p, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--"])
                    .ok()
                    .map(|s| git::parse_status_v2(&s));
                let branch = entry.branch.clone().or_else(|| v2.as_ref().and_then(|s| s.branch.clone()));
                let head = entry.head.clone().or_else(|| v2.as_ref().and_then(|s| s.head.clone()));
                let changed = v2.as_ref().map(|s| s.changed).unwrap_or(0);
                let (additions, deletions) = if changed > 0 { shortstat(&p) } else { (0, 0) };
                let (branch_additions, branch_deletions) = match context.base() {
                    Some(base) if !is_main => branch_shortstat(&p, base),
                    _ => (0, 0),
                };
                let placeholder = !is_main && branch.as_deref().is_some_and(placeholder_branch);
                let (ahead, behind) = if let Some(ab) = v2.as_ref().and_then(|s| s.ab) {
                    ab
                } else if v2.as_ref().is_some_and(|s| s.upstream.is_some()) {
                    (0, 0)
                } else if let Some(b) = branch.as_deref() {
                    let remote_ref = format!("refs/remotes/origin/{b}");
                    if head.is_some() && origin_refs.contains(&remote_ref) {
                        git::run(&p, &["rev-list", "--left-right", "--count", "--end-of-options", &format!("HEAD...{remote_ref}"), "--"])
                            .ok()
                            .and_then(|s| git::parse_upstream_counts(&s))
                            .unwrap_or((0, 0))
                    } else {
                        (0, 0)
                    }
                } else {
                    (0, 0)
                };
                let state = if is_main {
                    if changed > 0 { crate::landed::State::Uncommitted } else { crate::landed::State::Clean }
                } else {
                    crate::landed::check(&root, &p, crate::landed::Fetch::Skip).state()
                };
                Some(Workspace {
                    name: if is_main {
                        project_name.clone()
                    } else {
                        p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| entry.path.clone())
                    },
                    path: p.to_string_lossy().into_owned(),
                    unpushed: if head.is_some() { unpushed(&p, branch.as_deref()) } else { 0 },
                    head,
                    ahead,
                    behind,
                    branch,
                    is_main,
                    managed,
                    state,
                    uncommitted: changed,
                    additions,
                    deletions,
                    branch_additions,
                    branch_deletions,
                    placeholder,
                })
            };

            let workers = entries.len().min(4);
            let mut out: Vec<Workspace> = if workers <= 1 {
                entries.iter().filter_map(inspect_one).collect()
            } else {
                let next = std::sync::atomic::AtomicUsize::new(0);
                let results: Vec<std::sync::Mutex<Option<Workspace>>> = (0..entries.len()).map(|_| std::sync::Mutex::new(None)).collect();
                std::thread::scope(|scope| {
                    for _ in 0..workers {
                        scope.spawn(|| crate::git_limiter::with_lane(LIST_LANE, || {
                            loop {
                                let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                if idx >= entries.len() {
                                    break;
                                }
                                if let Some(ws) = inspect_one(&entries[idx]) {
                                    *results[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(ws);
                                }
                            }
                        }));
                    }
                });
                results.into_iter().filter_map(|slot| slot.into_inner().unwrap_or_else(|e| e.into_inner())).collect()
            };
            out.sort_by_key(|w| (!w.is_main, !w.managed));
            Ok(out)
        })
    }

    #[test]
    fn optimized_list_and_find_by_path_match_reference_and_skip_redundant_git_spawns() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let base_dir = crate::paths::canonicalize(tmp.path()).unwrap();
        let remote = base_dir.join("origin.git");
        let repo = base_dir.join("project");
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::create_dir_all(&repo).unwrap();

        sh(&remote, &["init", "-q", "--bare", "-b", "main"]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        sh(&repo, &["config", "user.name", "Bench"]);
        sh(&repo, &["config", "user.email", "bench@example.invalid"]);
        std::fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-q", "-m", "initial"]);
        sh(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
        sh(&repo, &["push", "-q", "-u", "origin", "main"]);
        sh(&repo, &["remote", "set-head", "origin", "main"]);

        // 1. Clean worktree at origin/main.
        let wt_clean = base_dir.join("wt-clean");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/clean", wt_clean.to_str().unwrap(), "main"]);

        // 2. Committed & pushed branch with configured upstream.
        let wt_pushed = base_dir.join("wt-pushed");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/pushed", wt_pushed.to_str().unwrap(), "main"]);
        std::fs::write(wt_pushed.join("a.txt"), "one\ntwo\nthree\npushed\n").unwrap();
        sh(&wt_pushed, &["commit", "-q", "-am", "pushed commit"]);
        sh(&wt_pushed, &["push", "-q", "-u", "origin", "feat/pushed"]);

        // 3. Committed & pushed branch WITHOUT configured upstream.
        let wt_pushed_no_up = base_dir.join("wt-pushed-no-up");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/pushed-no-up", wt_pushed_no_up.to_str().unwrap(), "main"]);
        std::fs::write(wt_pushed_no_up.join("a.txt"), "one\ntwo\nthree\nno-up\n").unwrap();
        sh(&wt_pushed_no_up, &["commit", "-q", "-am", "pushed without upstream"]);
        sh(&wt_pushed_no_up, &["push", "-q", "origin", "feat/pushed-no-up"]);

        // 4. Committed & unpushed branch.
        let wt_unpushed = base_dir.join("wt-unpushed");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/unpushed", wt_unpushed.to_str().unwrap(), "main"]);
        std::fs::write(wt_unpushed.join("a.txt"), "one\ntwo\nthree\nunpushed\n").unwrap();
        sh(&wt_unpushed, &["commit", "-q", "-am", "unpushed commit"]);

        // 5. Dirty tracked worktree at origin/main.
        let wt_dirty_main = base_dir.join("wt-dirty-main");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/dirty-main", wt_dirty_main.to_str().unwrap(), "main"]);
        std::fs::write(wt_dirty_main.join("a.txt"), "one\ntwo\nchanged\nfour\n").unwrap();

        // 6. Dirty worktree with commits + uncommitted edits.
        let wt_dirty_branch = base_dir.join("wt-dirty-branch");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/dirty-branch", wt_dirty_branch.to_str().unwrap(), "main"]);
        std::fs::write(wt_dirty_branch.join("a.txt"), "one\ntwo\nthree\ncommitted\n").unwrap();
        sh(&wt_dirty_branch, &["commit", "-q", "-am", "committed change"]);
        std::fs::write(wt_dirty_branch.join("a.txt"), "one\ntwo\nthree\ncommitted\nwip\n").unwrap();

        // 7. Untracked-only worktree at origin/main.
        let wt_untracked = base_dir.join("wt-untracked");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/untracked", wt_untracked.to_str().unwrap(), "main"]);
        std::fs::write(wt_untracked.join("notes.txt"), "hello\n").unwrap();

        // 8. Detached HEAD worktree.
        let wt_detached = base_dir.join("wt-detached");
        sh(&repo, &["worktree", "add", "-q", "--detach", wt_detached.to_str().unwrap(), "main"]);

        // 9. Unpushed branch whose tip is pointed to by an annotated tag -> unpushed == 0.
        let wt_tagged = base_dir.join("wt-tagged");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/tagged", wt_tagged.to_str().unwrap(), "main"]);
        std::fs::write(wt_tagged.join("tag.txt"), "tagged\n").unwrap();
        sh(&wt_tagged, &["add", "tag.txt"]);
        sh(&wt_tagged, &["commit", "-q", "-m", "tagged commit"]);
        sh(&wt_tagged, &["tag", "-a", "v1.0", "-m", "release v1.0"]);

        // 10. Unpushed branch sharing tip commit with another local branch -> unpushed == 0.
        let wt_shared = base_dir.join("wt-shared");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/shared", wt_shared.to_str().unwrap(), "main"]);
        std::fs::write(wt_shared.join("shared.txt"), "shared\n").unwrap();
        sh(&wt_shared, &["add", "shared.txt"]);
        sh(&wt_shared, &["commit", "-q", "-m", "shared commit"]);
        sh(&wt_shared, &["branch", "feat/shared-alias"]);

        // 11. Self-tracking branch (`remote = .`, `merge = refs/heads/self-track`) -> unpushed MUST stay 1.
        let wt_self_track = base_dir.join("wt-self-track");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/self-track", wt_self_track.to_str().unwrap(), "main"]);
        std::fs::write(wt_self_track.join("self.txt"), "self\n").unwrap();
        sh(&wt_self_track, &["add", "self.txt"]);
        sh(&wt_self_track, &["commit", "-q", "-m", "self tracked commit"]);
        sh(&wt_self_track, &["config", "branch.feat/self-track.remote", "."]);
        sh(&wt_self_track, &["config", "branch.feat/self-track.merge", "refs/heads/feat/self-track"]);

        // 12. Squash-merged/landed worktree (after remote main advances and is fetched).
        let wt_merged = base_dir.join("wt-merged");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat/merged", wt_merged.to_str().unwrap(), "main"]);
        std::fs::write(wt_merged.join("merged.txt"), "landed\n").unwrap();
        sh(&wt_merged, &["add", "merged.txt"]);
        sh(&wt_merged, &["commit", "-q", "-m", "part 1"]);
        std::fs::write(wt_merged.join("merged.txt"), "landed\npart 2\n").unwrap();
        sh(&wt_merged, &["commit", "-q", "-am", "part 2"]);
        sh(&wt_merged, &["push", "-q", "-u", "origin", "feat/merged"]);
        let other = base_dir.join("other-clone");
        sh(&base_dir, &["clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]);
        sh(&other, &["config", "user.name", "Other"]);
        sh(&other, &["config", "user.email", "other@example.invalid"]);
        sh(&other, &["merge", "-q", "--squash", "origin/feat/merged"]);
        sh(&other, &["commit", "-q", "-m", "squash feat/merged"]);
        sh(&other, &["push", "-q", "origin", "main"]);
        sh(&repo, &["fetch", "-q", "origin", "main"]);
        sh(&repo, &["merge", "-q", "--ff-only", "origin/main"]);
        // Advance wt_clean so it stays at the latest origin/main for the spawn-count check below.
        sh(&wt_clean, &["reset", "-q", "--hard", "origin/main"]);

        // Compare optimized list() against the legacy reference implementation (field-for-field).
        let expected = list_legacy_reference(&repo).unwrap();
        let actual_cold = list(&repo).unwrap();
        let actual_warm = list(&repo).unwrap();

        let sort_by_path = |mut v: Vec<Workspace>| {
            v.sort_by(|a, b| a.path.cmp(&b.path));
            v
        };
        let expected_sorted = sort_by_path(expected);
        let cold_sorted = sort_by_path(actual_cold);
        let warm_sorted = sort_by_path(actual_warm);
        assert_eq!(cold_sorted, expected_sorted, "cold optimized list() must match legacy reference exactly");
        assert_eq!(warm_sorted, expected_sorted, "warm optimized list() must match legacy reference exactly");

        // Verify key semantic assertions on edge cases.
        let by_branch = |name: &str| warm_sorted.iter().find(|w| w.branch.as_deref() == Some(name)).unwrap();
        assert_eq!(by_branch("feat/tagged").unpushed, 0, "annotated tag marks commit as not unpushed");
        assert_eq!(by_branch("feat/shared").unpushed, 0, "another local branch at same OID marks commit as not unpushed");
        assert_eq!(by_branch("feat/self-track").unpushed, 1, "self-tracking branch must still report unpushed commit");
        assert_eq!(by_branch("feat/merged").state, crate::landed::State::Merged);
        assert_eq!(by_branch("feat/untracked").uncommitted, 1);
        assert_eq!((by_branch("feat/untracked").additions, by_branch("feat/untracked").deletions), (0, 0));

        // Verify find_by_path() matches list() for EVERY checkout and never spawns git in siblings.
        for expected_ws in &expected_sorted {
            let wt_path = PathBuf::from(&expected_ws.path);
            let rec = git::TestCallRecorder::new(&base_dir);
            let found = find_by_path(&repo, &wt_path).unwrap().unwrap();
            let calls = rec.calls();
            assert_eq!(found, *expected_ws, "find_by_path mismatch for {}", expected_ws.path);
            for (cwd, args) in &calls {
                assert!(
                    *cwd == repo || *cwd == wt_path,
                    "find_by_path({wt_path:?}) must never spawn git in sibling {cwd:?} (args: {args:?})"
                );
            }
        }

        // Verify git spawn elimination on clean/pushed worktrees (no stash in repo yet).
        let rec = git::TestCallRecorder::new(&base_dir);
        let _ = list(&repo).unwrap();
        let calls = rec.calls();
        let calls_in = |dir: &Path| -> Vec<Vec<String>> {
            calls.iter().filter(|(cwd, _)| cwd == dir).map(|(_, args)| args.clone()).collect()
        };
        let has_cmd = |list: &[Vec<String>], sub: &str, needle: &str| {
            list.iter().any(|args| args.first().map(String::as_str) == Some(sub) && args.iter().any(|a| a.contains(needle)))
        };

        // Prologue skips `worktree list`, `symbolic-ref`, `remote`, and `stash list` when no stashes exist.
        let root_calls = calls_in(&repo);
        assert!(!has_cmd(&root_calls, "worktree", "list"), "standard repo skips git worktree list: {root_calls:?}");
        assert!(!has_cmd(&root_calls, "symbolic-ref", "origin/HEAD"), "for-each-ref supplies origin/HEAD: {root_calls:?}");
        assert!(!has_cmd(&root_calls, "stash", "list"), "no refs/stash skips git stash list: {root_calls:?}");

        // Clean worktree at origin/main skips both `diff --merge-base` and `rev-list` unpushed.
        let clean_calls = calls_in(&wt_clean);
        assert_eq!(clean_calls.len(), 1, "clean worktree at base_sha should run only git status: {clean_calls:?}");
        assert_eq!(clean_calls[0].first().map(String::as_str), Some("status"));

        // Warm pushed worktree skips both `diff --merge-base` and `rev-list` unpushed.
        let pushed_calls = calls_in(&wt_pushed);
        assert_eq!(pushed_calls.len(), 1, "warm pushed worktree should run only git status: {pushed_calls:?}");

        // Pushed without configured upstream at same OID skips both `rev-list --left-right` and `unpushed`.
        let pushed_no_up_calls = calls_in(&wt_pushed_no_up);
        assert_eq!(pushed_no_up_calls.len(), 1, "warm pushed-no-upstream worktree at same OID should run only git status: {pushed_no_up_calls:?}");

        // Now add a stash on wt_clean and verify `refs/stash` triggers `stash list` and reports Uncommitted!
        std::fs::write(wt_clean.join("a.txt"), "stashed edit\n").unwrap();
        sh(&wt_clean, &["stash", "push", "-q", "-m", "wip"]);
        let with_stash_expected = list_legacy_reference(&repo).unwrap();
        let with_stash_actual = list(&repo).unwrap();
        assert_eq!(sort_by_path(with_stash_actual), sort_by_path(with_stash_expected));
        assert_eq!(
            find_by_path(&repo, &wt_clean).unwrap().unwrap().state,
            crate::landed::State::Uncommitted,
            "stash on branch must still report State::Uncommitted"
        );
    }

    /// Real Rust before/after benchmark on temporary Git repos with N = 10, 100, and 200
    /// worktrees matching `/tmp/10wh-background/bench_workspaces.py`.
    /// Run with: `(cd src-tauri && CARGO_BUILD_BUILD_DIR=target cargo test --locked --lib -- workspaces::tests::bench_workspaces_turn_end_and_full_list --ignored --nocapture)`
    #[test]
    #[ignore]
    fn bench_workspaces_turn_end_and_full_list() {
        use std::time::Instant;

        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let base_dir = crate::paths::canonicalize(tmp.path()).unwrap();

        for &n in &[10usize, 100usize, 200usize] {
            let remote = base_dir.join(format!("origin-{n}.git"));
            let repo = base_dir.join(format!("repo-{n}"));
            std::fs::create_dir_all(&remote).unwrap();
            std::fs::create_dir_all(&repo).unwrap();

            sh(&remote, &["init", "-q", "--bare", "-b", "main"]);
            sh(&repo, &["init", "-q", "-b", "main"]);
            sh(&repo, &["config", "user.name", "Bench"]);
            sh(&repo, &["config", "user.email", "bench@example.invalid"]);
            for d in 0..8 {
                let ddir = repo.join(format!("pkg{d}"));
                std::fs::create_dir_all(&ddir).unwrap();
                for f in 0..10 {
                    let body: String = (0..40).map(|i| format!("export const v_{d}_{f}_{i} = {i};\n")).collect();
                    std::fs::write(ddir.join(format!("mod{f}.ts")), body).unwrap();
                }
            }
            sh(&repo, &["add", "."]);
            sh(&repo, &["commit", "-q", "-m", "initial commit"]);
            sh(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
            sh(&repo, &["push", "-q", "-u", "origin", "main"]);
            sh(&repo, &["remote", "set-head", "origin", "main"]);

            let wt_root = repo.join(".raccoon").join("worktrees");
            std::fs::create_dir_all(&wt_root).unwrap();
            let mut worktrees = Vec::with_capacity(n);
            for i in 0..n {
                let name = format!("wt-{i:03}");
                let branch = format!("feat/{name}");
                let wt_path = wt_root.join(&name);
                sh(&repo, &["worktree", "add", "-q", "-b", &branch, wt_path.to_str().unwrap(), "main"]);
                let kind = i % 20;
                if kind < 10 {
                    // clean at main
                } else if kind < 15 {
                    let mut s = std::fs::read_to_string(wt_path.join("pkg0/mod0.ts")).unwrap();
                    s.push_str(&format!("// change {i}\n"));
                    std::fs::write(wt_path.join("pkg0/mod0.ts"), s).unwrap();
                    sh(&wt_path, &["commit", "-q", "-am", &format!("feat {i}")]);
                    sh(&wt_path, &["push", "-q", "-u", "origin", &branch]);
                } else if kind < 18 {
                    let mut s = std::fs::read_to_string(wt_path.join("pkg1/mod1.ts")).unwrap();
                    s.push_str(&format!("// unpushed {i}\n"));
                    std::fs::write(wt_path.join("pkg1/mod1.ts"), s).unwrap();
                    sh(&wt_path, &["commit", "-q", "-am", &format!("wip {i}")]);
                } else {
                    let mut s = std::fs::read_to_string(wt_path.join("pkg2/mod2.ts")).unwrap();
                    s.push_str(&format!("// dirty {i}\n"));
                    std::fs::write(wt_path.join("pkg2/mod2.ts"), s).unwrap();
                }
                worktrees.push(wt_path);
            }

            // Warm merged_cache first so "warm" legacy and "warm" optimized compare apples to apples.
            let _ = list(&repo).unwrap();
            // Clear branch_shortstat_cache for cold full-list measurement.
            branch_shortstat_cache().lock().unwrap().clear();

            // Measure BEFORE: legacy full workspaces::list() (what turn-end AND full list ran previously).
            // Note: list_legacy_reference uses landed::state_in_list (warm merged_cache) in the hot path below.
            let rec_before = git::TestCallRecorder::new(&repo);
            let t0 = Instant::now();
            let before_ws = {
                let root = crate::paths::canonicalize(&repo).unwrap();
                let managed_root = crate::paths::canonicalize(git::worktree_root(&repo)).unwrap();
                assert!(git::is_repo(&root));
                let entries = git::list_worktrees_detailed(&repo).unwrap();
                let project_name = crate::store::projects::project_name(&root.to_string_lossy());
                crate::git_limiter::with_lane(LIST_LANE, || {
                    let (base, _, _) = crate::landed::base_for(&root, crate::landed::Fetch::Skip);
                    let _ = base.as_deref().and_then(|b| git::run(&root, &["rev-parse", "--verify", "--quiet", &format!("{b}^{{commit}}")]).ok());
                    let _ = git::run(&root, &["stash", "list", "--format=%gs"]).ok();
                    let context = crate::landed::list_context(&root);
                    let origin_refs: std::collections::HashSet<String> = git::run(&root, &["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"])
                        .map(|s| s.lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect())
                        .unwrap_or_default();
                    let next = std::sync::atomic::AtomicUsize::new(0);
                    let results: Vec<std::sync::Mutex<Option<Workspace>>> = (0..entries.len()).map(|_| std::sync::Mutex::new(None)).collect();
                    std::thread::scope(|scope| {
                        for _ in 0..entries.len().min(4) {
                            scope.spawn(|| crate::git_limiter::with_lane(LIST_LANE, || {
                                loop {
                                    let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                    if idx >= entries.len() { break; }
                                    let entry = &entries[idx];
                                    let p = crate::paths::canonicalize(Path::new(&entry.path)).unwrap_or_else(|_| PathBuf::from(&entry.path));
                                    let is_main = p == root;
                                    let managed = p.parent().map(|parent| parent == managed_root).unwrap_or(false);
                                    let v2 = git::run(&p, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--"]).ok().map(|s| git::parse_status_v2(&s));
                                    let branch = entry.branch.clone().or_else(|| v2.as_ref().and_then(|s| s.branch.clone()));
                                    let head = entry.head.clone().or_else(|| v2.as_ref().and_then(|s| s.head.clone()));
                                    let changed = v2.as_ref().map(|s| s.changed).unwrap_or(0);
                                    let (additions, deletions) = if changed > 0 { shortstat(&p) } else { (0, 0) };
                                    let (branch_additions, branch_deletions) = match context.base() { Some(b) if !is_main => branch_shortstat(&p, b), _ => (0, 0) };
                                    let placeholder = !is_main && branch.as_deref().is_some_and(placeholder_branch);
                                    let (ahead, behind) = if let Some(ab) = v2.as_ref().and_then(|s| s.ab) { ab } else if v2.as_ref().is_some_and(|s| s.upstream.is_some()) { (0, 0) } else if let Some(b) = branch.as_deref() {
                                        let remote_ref = format!("refs/remotes/origin/{b}");
                                        if head.is_some() && origin_refs.contains(&remote_ref) {
                                            git::run(&p, &["rev-list", "--left-right", "--count", "--end-of-options", &format!("HEAD...{remote_ref}"), "--"]).ok().and_then(|s| git::parse_upstream_counts(&s)).unwrap_or((0, 0))
                                        } else { (0, 0) }
                                    } else { (0, 0) };
                                    let state = if is_main { if changed > 0 { crate::landed::State::Uncommitted } else { crate::landed::State::Clean } } else { crate::landed::state_in_list(&context, &p, branch.as_deref(), head.as_deref(), changed) };
                                    let ws = Workspace {
                                        name: if is_main { project_name.clone() } else { p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default() },
                                        path: p.to_string_lossy().into_owned(),
                                        unpushed: if head.is_some() { unpushed(&p, branch.as_deref()) } else { 0 },
                                        head, ahead, behind, branch, is_main, managed, state, uncommitted: changed, additions, deletions, branch_additions, branch_deletions, placeholder,
                                    };
                                    *results[idx].lock().unwrap() = Some(ws);
                                }
                            }));
                        }
                    });
                    let mut out: Vec<Workspace> = results.into_iter().filter_map(|s| s.into_inner().unwrap()).collect();
                    out.sort_by_key(|w| (!w.is_main, !w.managed));
                    out
                })
            };
            let before_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let before_spawns = rec_before.calls().len();
            drop(rec_before);

            // Measure AFTER Part 2 (cold branch_shortstat cache): full workspaces::list().
            let rec_after_cold = git::TestCallRecorder::new(&repo);
            let t1 = Instant::now();
            let after_cold_ws = list(&repo).unwrap();
            let after_cold_ms = t1.elapsed().as_secs_f64() * 1000.0;
            let after_cold_spawns = rec_after_cold.calls().len();
            drop(rec_after_cold);

            // Measure AFTER Part 2 (warm cache): full workspaces::list().
            let rec_after_warm = git::TestCallRecorder::new(&repo);
            let t2 = Instant::now();
            let after_warm_ws = list(&repo).unwrap();
            let after_warm_ms = t2.elapsed().as_secs_f64() * 1000.0;
            let after_warm_spawns = rec_after_warm.calls().len();
            drop(rec_after_warm);

            // Measure AFTER Part 1: scoped turn-end refresh on a dirty worktree.
            let target = worktrees.last().unwrap();
            let rec_one = git::TestCallRecorder::new(&repo);
            let t3 = Instant::now();
            let one_ws = crate::git_limiter::with_lane(LIST_LANE, || find_by_path(&repo, target).unwrap()).unwrap();
            let one_ms = t3.elapsed().as_secs_f64() * 1000.0;
            let one_spawns = rec_one.calls().len();
            drop(rec_one);

            // Assert exact parity on the benchmark repo too.
            let sort_by_path = |mut v: Vec<Workspace>| { v.sort_by(|a, b| a.path.cmp(&b.path)); v };
            let b_sorted = sort_by_path(before_ws);
            assert_eq!(sort_by_path(after_cold_ws), b_sorted);
            assert_eq!(sort_by_path(after_warm_ws), b_sorted);
            assert_eq!(one_ws, *b_sorted.iter().find(|w| Path::new(&w.path) == target.as_path()).unwrap());

            println!("BENCH N={n:3} ({} checkouts):", n + 1);
            println!("  BEFORE full list (warm merged):  {before_spawns:4} git spawns | {before_ms:8.1} ms");
            println!("  AFTER  full list (cold stat):    {after_cold_spawns:4} git spawns | {after_cold_ms:8.1} ms  ({:.2}x spawns, {:.2}x ms)", before_spawns as f64 / after_cold_spawns as f64, before_ms / after_cold_ms);
            println!("  AFTER  full list (warm cache):   {after_warm_spawns:4} git spawns | {after_warm_ms:8.1} ms  ({:.2}x spawns, {:.2}x ms)", before_spawns as f64 / after_warm_spawns as f64, before_ms / after_warm_ms);
            println!("  AFTER  turn-end find_by_path:    {one_spawns:4} git spawns | {one_ms:8.1} ms  ({:.1}x spawns, {:.1}x ms)", before_spawns as f64 / one_spawns as f64, before_ms / one_ms);
        }
    }
}
