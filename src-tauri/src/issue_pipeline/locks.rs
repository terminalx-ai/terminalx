//! Locks a git command left behind when the machine under it was stopped.
//!
//! Git writes `index.lock` beside the index, renames it into place and is
//! done. In a workspace that is stopped in between the file stays, and every
//! later commit of the agent's and every push of the pipeline's fails with
//! "Another git process seems to be running". A person removes it after a
//! look. In a ticket's workspace nobody is there to do so.
//!
//! What makes one safe to remove is that whoever took it is gone. That the
//! runtime was started since does not say so by itself: it also starts again
//! for an update, while an agent's git may still run. So a lock goes only if
//! it is older than this start and no git runs on the machine at all. Where
//! that cannot be told it stays, and git's own message says what to do.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

/// The runtime's own first looks at the checkouts are short. A git that runs
/// longer than this may be anything, and is not waited for.
const QUIET_WITHIN: Duration = Duration::from_secs(10);
const LOOK_EVERY: Duration = Duration::from_millis(100);

static STARTED: OnceLock<SystemTime> = OnceLock::new();

/// This process begins to carry its pipelines, and took none over from a
/// runtime before it. Without it nothing is ever removed.
pub fn began() {
    let _ = STARTED.set(SystemTime::now());
}

/// Remove what a git of before this start left locked in the checkout at
/// `cwd`, for work on `branch`. The locks that are gone, as git names them.
pub fn clear(cwd: &Path, branch: &str) -> Vec<String> {
    let Some(started) = STARTED.get() else { return Vec::new() };
    clear_older(cwd, branch, *started, Path::new("/proc"), QUIET_WITHIN)
}

/// [`clear`] on a computer, in the worktree made for a ticket. Only what is
/// that worktree's and its branch's: the repository's own files are shared
/// with the folders a person works in, and what is locked there is theirs to see.
pub fn clear_worktree(cwd: &Path, branch: &str) -> Vec<String> {
    let Some(started) = STARTED.get() else { return Vec::new() };
    clear_worktree_older(cwd, branch, *started, &git_on_this_computer, QUIET_WITHIN)
}

fn clear_worktree_older(cwd: &Path, branch: &str, started: SystemTime, runs: &dyn Fn() -> Option<bool>, within: Duration) -> Vec<String> {
    let its = ["index.lock".to_string(), "HEAD.lock".into(), format!("refs/heads/{branch}.lock")];
    clear_these(cwd, locks(cwd, branch).into_iter().filter(|(name, _)| its.contains(name)).collect(), started, runs, within)
}

/// Whether any git runs here, by the name of its program: a prompt's status
/// helper that starts with the same letters runs all day and locks nothing.
fn git_on_this_computer() -> Option<bool> {
    let running = crate::local_runtime::idle::processes().ok()?;
    Some(running.iter().any(|process| !process.dead && (process.name == "git" || process.name.starts_with("git-"))))
}

fn clear_older(cwd: &Path, branch: &str, started: SystemTime, processes: &Path, within: Duration) -> Vec<String> {
    clear_these(cwd, locks(cwd, branch), started, &|| git_runs(processes), within)
}

fn clear_these(cwd: &Path, locks: Vec<(String, PathBuf)>, started: SystemTime, runs: &dyn Fn() -> Option<bool>, within: Duration) -> Vec<String> {
    let left: Vec<(String, PathBuf)> = locks.into_iter().filter(|(_, path)| older(path, started)).collect();
    if left.is_empty() { return Vec::new(); }
    let until = Instant::now() + within;
    loop {
        match runs() {
            Some(false) => break,
            Some(true) if Instant::now() < until => std::thread::sleep(LOOK_EVERY),
            runs => {
                let why = if runs.is_some() { "a git process is running" } else { "whether a git process is running cannot be told" };
                log::warn!("{} keeps {} from before this start: {why}", cwd.display(), left.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>().join(", "));
                return Vec::new();
            }
        }
    }
    // Looked at once more: what is there by now may be somebody's new one.
    left.into_iter().filter(|(_, path)| older(path, started)).filter_map(|(name, path)| match std::fs::remove_file(&path) {
        Ok(()) => Some(name),
        Err(error) => {
            log::warn!("remove {}: {error}", path.display());
            None
        }
    }).collect()
}

/// The locks a commit, a fetch or a push on `branch` takes. Those of another
/// working tree of the same repository are not among them.
fn locks(cwd: &Path, branch: &str) -> Vec<(String, PathBuf)> {
    let Ok(out) = crate::git::run(cwd, &["rev-parse", "--absolute-git-dir"]) else { return Vec::new() };
    let Some(shared) = crate::git::common_dir(cwd) else { return Vec::new() };
    let own = PathBuf::from(crate::git::path_line(&out));
    let of_tree = ["index.lock", "HEAD.lock"].into_iter().map(|name| (name.to_string(), own.join(name)));
    let of_repository = ["config.lock".into(), "packed-refs.lock".into(), "shallow.lock".into(), format!("refs/heads/{branch}.lock"), format!("refs/remotes/origin/{branch}.lock")];
    of_tree.chain(of_repository.into_iter().map(|name: String| (name.clone(), shared.join(name)))).collect()
}

fn older(path: &Path, started: SystemTime) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|file| file.is_file() && file.modified().is_ok_and(|at| at < started))
}

/// Whether any git runs on this machine, from the kernel's list of processes
/// at `processes`. `None` where there is none to read, as on a Mac.
fn git_runs(processes: &Path) -> Option<bool> {
    let mut read = false;
    for entry in std::fs::read_dir(processes).ok()?.flatten() {
        if !entry.file_name().to_str().is_some_and(|name| name.bytes().all(|byte| byte.is_ascii_digit())) { continue; }
        // One that ended since the list was read has no name any more.
        let Ok(name) = std::fs::read_to_string(entry.path().join("comm")) else { continue };
        if name.starts_with("git") { return Some(true); }
        read = true;
    }
    read.then_some(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(cwd: &Path, args: &[&str]) -> std::process::Output {
        std::process::Command::new("git").current_dir(cwd).args(["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false"]).args(args).output().unwrap()
    }

    /// A checkout on `work`, with the locks of a commit that was cut off.
    fn cut_off() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["commit", "-q", "--allow-empty", "-m", "one"], &["checkout", "-q", "-b", "work"]] {
            assert!(git(dir.path(), args).status.success(), "{args:?}");
        }
        for name in ["index.lock", "HEAD.lock", "refs/heads/work.lock"] { std::fs::write(dir.path().join(".git").join(name), "").unwrap(); }
        dir
    }

    /// A list of processes as the kernel gives it.
    fn processes(names: &[&str]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sys")).unwrap();
        for (pid, name) in names.iter().enumerate() {
            let process = dir.path().join((pid + 1).to_string());
            std::fs::create_dir(&process).unwrap();
            std::fs::write(process.join("comm"), format!("{name}\n")).unwrap();
        }
        dir
    }

    fn later() -> SystemTime {
        SystemTime::now() + Duration::from_secs(60)
    }

    #[test]
    fn a_commit_works_again_once_the_locks_of_a_dead_git_are_gone() {
        let (repo, quiet) = (cut_off(), processes(&["systemd", "node"]));
        let refused = git(repo.path(), &["commit", "-q", "--allow-empty", "-m", "two"]);
        assert!(!refused.status.success() && String::from_utf8_lossy(&refused.stderr).contains(".lock"));
        assert_eq!(clear_older(repo.path(), "work", later(), quiet.path(), Duration::ZERO), ["index.lock", "HEAD.lock", "refs/heads/work.lock"]);
        assert!(git(repo.path(), &["commit", "-q", "--allow-empty", "-m", "two"]).status.success());
        assert!(clear_older(repo.path(), "work", later(), quiet.path(), Duration::ZERO).is_empty(), "nothing is left to remove");
    }

    #[test]
    fn a_lock_somebody_may_hold_stays() {
        let repo = cut_off();
        let kept = |started: SystemTime, list: &Path, what: &str| {
            assert!(clear_older(repo.path(), "work", started, list, Duration::from_millis(150)).is_empty(), "{what}");
            assert!(repo.path().join(".git/index.lock").exists() && repo.path().join(".git/refs/heads/work.lock").exists(), "{what}");
        };
        let quiet = processes(&["systemd"]);
        kept(SystemTime::now() - Duration::from_secs(3600), quiet.path(), "taken since the start");
        kept(later(), processes(&["systemd", "git"]).path(), "a git runs");
        kept(later(), processes(&["git-remote-http"]).path(), "a push runs");
        kept(later(), processes(&[]).path(), "a list with nothing in it says nothing");
        kept(later(), &quiet.path().join("none"), "no list");
        // Nothing at all without the word that a cloud workspace's runtime began.
        assert!(clear(repo.path(), "work").is_empty() && repo.path().join(".git/index.lock").exists());
    }

    #[test]
    fn on_a_computer_only_the_worktrees_own_locks_go() {
        let repo = cut_off();
        let shared = repo.path().join(".git/config.lock");
        std::fs::write(&shared, "").unwrap();
        let clear = |runs: Option<bool>| clear_worktree_older(repo.path(), "work", later(), &|| runs, Duration::ZERO);
        assert!(clear(Some(true)).is_empty(), "a git runs, a person's perhaps");
        assert!(clear(None).is_empty(), "nobody can tell");
        assert_eq!(clear(Some(false)), ["index.lock", "HEAD.lock", "refs/heads/work.lock"]);
        assert!(shared.exists(), "the folder a person works in shares it");
    }

    #[test]
    fn the_locks_of_another_working_tree_and_of_another_branch_are_not_touched() {
        let (repo, quiet) = (cut_off(), processes(&["systemd"]));
        for name in ["index.lock", "HEAD.lock", "refs/heads/work.lock"] { std::fs::remove_file(repo.path().join(".git").join(name)).unwrap(); }
        let other = repo.path().join("other");
        assert!(git(repo.path(), &["worktree", "add", "-q", "-b", "side", other.to_str().unwrap()]).status.success());
        let theirs = [repo.path().join(".git/worktrees/other/index.lock"), repo.path().join(".git/refs/heads/side.lock")];
        for lock in &theirs { std::fs::write(lock, "").unwrap(); }
        assert!(clear_older(repo.path(), "work", later(), quiet.path(), Duration::ZERO).is_empty());
        assert!(theirs.iter().all(|lock| lock.exists()));
        assert_eq!(clear_older(&other, "side", later(), quiet.path(), Duration::ZERO), ["index.lock", "refs/heads/side.lock"]);
    }
}
