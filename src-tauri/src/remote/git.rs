//! `git/1` and the repository half of `lifecycle/1`: the Git repositories of
//! one cloud workspace, as the runtime serves them (PRO-27).
//!
//! - **Repositories.** A workspace is one repository (its root) or several
//!   clones below it (`targetDirectory` of the setup, at most two levels
//!   deep). Every call names its repository with `repo` (workspace-relative,
//!   as `git.repositories` lists it). Leaving it out works only when there is
//!   exactly one; with several the call is refused as `ambiguous_repository`,
//!   never answered for whichever came first.
//! - **Authorship and credentials are separate.** `git.commit` takes the
//!   author (`{ name, email }`) from the client, which is the signed-in
//!   person's Git identity on their desktop; the runtime has none of its own.
//!   Pushing and pull requests authenticate with the workspace's GitHub App
//!   token through the credential helper and `gh` shim (PRO-14,
//!   `cloud_github`), which never appears here.
//! - **Uncertain outcomes are reconciled before anything is repeated.** A push
//!   first asks the remote for the branch head and does nothing when it is
//!   already there; a push that fails in an ambiguous way asks again before
//!   reporting. A pull request is created only when the remote has the
//!   branch at the local head and no open one exists for it, and a failed
//!   create looks for the one it may have made. What still cannot be known is
//!   `outcome_unknown`, and repeating the call is safe.
//! - Pull requests go through `gh` in the repository, so the shim mints a
//!   token for that repository. `TERMINALX_SERVE_GH` replaces the `gh` run
//!   (tests use `scripts/remote-runtime/fake-gh`).

use crate::paths::Canonical;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::github::conversation::Target;

use super::files::WorkspaceFiles;
use super::protocol::RpcError;

/// At most this many repositories are listed (the disposition contract's bound).
pub const MAX_REPOSITORIES: usize = 20;
const MAX_DEPTH: usize = 2;
const MAX_DIFF_BYTES: usize = 768 * 1024;
/// One side of a file comparison; both fit a relay frame with room to spare.
const MAX_CONTENT_BYTES: usize = 384 * 1024;
const MAX_CHANGED_FILES: usize = 2000;
const MAX_BODY_BYTES: usize = 4096;
const HEADER_DIFF_TIMEOUT: Duration = Duration::from_secs(5);
const LOCAL_TIMEOUT: Duration = Duration::from_secs(60);
const NETWORK_TIMEOUT: Duration = Duration::from_secs(120);
const PR_LOCATOR_TIMEOUT: Duration = Duration::from_secs(8);
const LEGACY_PR_REPO_PREFIX: &str = "pr-association://";
/// Per repository in `lifecycle.dispositionFacts`.
pub const FACTS_TIMEOUT: Duration = Duration::from_secs(2);
const TOO_LARGE: &str = "<file too large to show>";
/// Directories never searched for repositories.
const SKIPPED_DIRS: &[&str] = &["node_modules", "target", "vendor", "dist", "build"];

pub struct WorkspaceGit {
    root: PathBuf,
    files: Arc<WorkspaceFiles>,
    gh: Option<PathBuf>,
    /// A machine's project (`machine/1`): its repositories are its checkout
    /// and its own worktrees, not clones found below a workspace root.
    project: bool,
    #[cfg(test)]
    github_origin_fixture: Option<String>,
    /// Runs at named points between a check and the step it guards, so tests
    /// can change the repository deterministically in that window.
    #[cfg(test)]
    barrier: Option<Barrier>,
    #[cfg(test)]
    git_without_hook_run: bool,
}

#[cfg(test)]
type Barrier = Arc<dyn Fn(&str) + Send + Sync>;

/// At most this many of a machine project's checkout and worktrees are listed.
pub const MAX_PROJECT_REPOSITORIES: usize = 100;

/// One repository a call was routed to.
struct Repo {
    /// Workspace-relative, `.` for the root.
    name: String,
    dir: PathBuf,
    /// A machine checkout, as `machine_repo` verified it. Git commands for
    /// this call run in that checkout, not in whatever `dir` names later.
    bound: Option<BoundCheckout>,
}

/// The verified checkout: its top-level directory, held open, and the Git
/// directory discovered from it.
///
/// On Unix a command made by `repo_command` starts in the opened directory
/// itself, without a chdir to the path first, so Git discovers from that
/// checkout and replacing the checkout at its path does not move the command.
/// A checkout moved away mid-call keeps receiving that call's commands at its
/// new place; one deleted mid-call makes them fail. The next call verifies
/// whatever the path names then.
///
/// Commands that run no ordinary hooks (`HOOKLESS`) also name the Git directory and
/// work tree in the environment, so a `core.worktree` written after
/// verification is not read. Commands that can run hooks (checkout, pull,
/// fetch, push, update-ref, branch) do not: Git exports GIT_DIR and
/// GIT_WORK_TREE to hooks, and a hook that runs Git from a subdirectory then
/// fails or sees the wrong top level. For those a `core.worktree` change
/// between verification and the command is still read. The guarded commit
/// runs in a private Git directory and names the work tree by its verified
/// path in its private configuration; the PR push's private copy has no
/// work tree.
///
/// The Git processes of the shared helpers in `crate::git` (and
/// `crate::git_media`, `crate::landed`, `crate::pr_associations`, which run
/// Git through it) are bound the same way: while the Repo lives, a local Git
/// command they start on this thread for `repo.dir` (spelled as given or
/// canonically) starts in the opened directory, and a hookless one names
/// the Git directory and work tree (`crate::git::bind`).
/// So `operation_in_progress`, status, working changes, history and the
/// branch comparison read the checkout the rest of the call works on. `gh`
/// starts in the opened directory too, so the Git it runs finds that
/// checkout's remotes. The listing, the per-repository facts before archive
/// or delete, `pr_reconcile_creation` and a mention lookup in one of the
/// project's checkouts verify and bind their checkout like any other call.
///
/// Not bound, deliberately:
/// - commands that can run hooks still read a `core.worktree` changed after
///   verification (see above);
/// - the `.git` entry inside a main checkout: it is named relative to the
///   opened directory, not held open, so replacing it with a link or gitfile
///   after verification still redirects configuration, refs and objects.
///   Holding it open would mean naming the Git directory to every command,
///   which hooks cannot take;
/// - a Git directory outside the checkout (a linked worktree's admin
///   directory), which is named by its verified absolute path, as Git
///   itself names it in the checkout's `.git` file;
/// - files the helpers read themselves rather than through Git: they take
///   `repo.dir` or a path Git printed and open it by path (the index copied
///   for a snapshot, working-tree file contents and media, `common_dir`'s
///   result, the sparse-checkout and `.git` presence checks in `crate::landed`). Only
///   their Git processes are bound;
/// - transfers through `crate::git` (fetch, pull, push, clone, ls-remote),
///   which keep their own runners and start by path; helper commands started
///   on another thread, or for any path other than `repo.dir`; and
///   `add_private_config`, which only writes a private file;
/// - a mention lookup for a session in a subfolder of its checkout, or in a
///   workspace runtime, where nothing was verified to bind: `gh` runs there
///   by path, as before;
/// - everything off Unix, where there is no directory to start a process in
///   but its path.
struct BoundCheckout {
    /// Binds the shared `crate::git` helpers called with `repo.dir` on this
    /// thread. Declared first so it is released before `top` closes.
    _helpers: crate::git::Bound,
    #[cfg(unix)]
    top: std::fs::File,
    #[cfg(not(unix))]
    top: PathBuf,
    /// Relative to the top-level directory when inside it (Unix).
    git_dir: PathBuf,
}

use crate::git::HOOKLESS;

/// Start `command` in the opened `directory`, whatever its path names now.
/// The caller's Repo owns the descriptor for the whole call.
#[cfg(unix)]
fn run_in_directory(command: &mut Command, directory: &std::fs::File) {
    use std::os::unix::io::AsRawFd;
    crate::git::start_in(command, directory.as_raw_fd());
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
struct CheckoutIdentity {
    path: PathBuf,
    git_dir: PathBuf,
    directory: DirectoryIdentity,
    admin: DirectoryIdentity,
}

/// A successful create's URL, held until GitHub confirms its branch and commit.
/// Unverified entries never participate in session PR discovery.
#[derive(Clone, Deserialize, Serialize)]
struct PendingPrCreation {
    session: String,
    checkout: CheckoutIdentity,
    branch: String,
    base: String,
    head: String,
    url: String,
}

fn pending_pr_creations<T>(change: impl FnOnce(&mut Vec<PendingPrCreation>) -> (T, bool)) -> Result<T, RpcError> {
    let path = crate::store::root().map_err(RpcError::internal)?.join("pending-machine-pr-creations.json");
    crate::store::transaction::run(&path.with_extension("lock"), Duration::from_secs(30), || {
        let mut pending = crate::store::read_json(&path)?.unwrap_or_default();
        let (result, changed) = change(&mut pending);
        if changed { crate::store::write_json(&path, &pending)?; }
        Ok(result)
    }).map_err(RpcError::internal)
}

pub(crate) fn pending_pr_creation_in(path: &Path) -> Result<Option<String>, RpcError> {
    pending_pr_creations(|entries| (entries.iter().find(|entry| entry.checkout.path == path).map(|entry| entry.url.clone()), false))
}

#[cfg(test)]
pub(crate) fn record_test_pending_pr_creation(path: &Path, url: &str) {
    let canonical = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let directory = directory_identity(&canonical).unwrap();
    let entry = PendingPrCreation {
        session: "test-session".into(),
        checkout: CheckoutIdentity {
            path: canonical.clone(),
            git_dir: canonical.join(".git"),
            directory,
            admin: directory,
        },
        branch: "feature/test".into(),
        base: "main".into(),
        head: "0".repeat(40),
        url: url.into(),
    };
    pending_pr_creations(|entries| {
        entries.push(entry);
        ((), true)
    })
    .unwrap();
}

fn github_repository_from_origin(remote: &str) -> Option<String> {
    let parsed = url::Url::parse(&if remote.contains("://") { remote.to_owned() } else { format!("ssh://{}", remote.replacen(':', "/", 1)) }).ok()?;
    if !matches!(parsed.scheme(), "http" | "https" | "ssh" | "git") || parsed.query().is_some() || parsed.fragment().is_some() { return None; }
    let (owner, name) = parsed.path().trim_matches('/').split_once('/')?;
    let name = name.strip_suffix(".git").unwrap_or(name);
    let valid = |part: &str| !part.is_empty() && !matches!(part, "." | "..")
        && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !valid(owner) || !valid(name) { return None; }
    let host = crate::github::hostname_from_remote(remote)?;
    Some(format!("{host}/{owner}/{name}").to_ascii_lowercase())
}

#[cfg(unix)]
type DirectoryIdentity = (u64, u64);
#[cfg(not(unix))]
type DirectoryIdentity = std::time::SystemTime;

fn directory_identity(path: &Path) -> std::io::Result<DirectoryIdentity> {
    let meta = std::fs::metadata(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    meta.created()
}

/// What one Git or `gh` process did.
pub(super) struct Ran<T = String> {
    pub(super) ok: bool,
    pub(super) stdout: T,
    stderr: String,
    timed_out: bool,
}

impl Ran {
    fn text(&self) -> String {
        // `git push --porcelain` reports a rejected ref on stdout.
        let text = [self.stderr.trim(), self.stdout.trim()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
        if self.timed_out {
            format!("timed out{}{text}", if text.is_empty() { "" } else { ": " })
        } else {
            text
        }
    }
}

/// How a failed Git or GitHub call failed, for the client to act on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure {
    /// The GitHub token was refused or could not be minted.
    Auth,
    /// The remote has work the local branch does not (or a merge conflicts).
    Conflict,
    /// The remote could not be reached: whether it happened is unknown.
    Network,
    Other,
}

fn classify(text: &str, timed_out: bool) -> Failure {
    let lower = text.to_ascii_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|needle| lower.contains(needle));
    if has(&[
        "authentication failed",
        "could not read username",
        "could not read password",
        "invalid username or password",
        "bad credentials",
        "http 401",
        "error: 401",
        "returned error: 403",
        // GitHub answers 404 for a repository the token may not see.
        "returned error: 404",
        "repository not found",
        "permission to",
        "no longer accepts this workspace's runtime credential",
        "github app installation",
        "not one of this workspace's repositories",
        "gh auth login",
    ]) {
        return Failure::Auth;
    }
    if has(&[
        "non-fast-forward",
        "fetch first",
        "[rejected]",
        "remote contains work that you do",
        "not possible to fast-forward",
        "diverging branches",
        "conflict (",
        "merge conflict",
        "fix conflicts",
        "not mergeable",
        // `gh pr merge --match-head-commit` when the head moved.
        "head branch was modified",
        "would be overwritten",
    ]) {
        return Failure::Conflict;
    }
    if timed_out
        || has(&[
            "could not resolve host",
            "connection timed out",
            "operation timed out",
            "connection refused",
            "connection reset",
            "network is unreachable",
            "the remote end hung up",
            "early eof",
            "unable to access",
            "error connecting to",
            "tls handshake",
            "i/o timeout",
            "broken pipe",
        ])
    {
        return Failure::Network;
    }
    Failure::Other
}

fn failure_error(what: &str, text: &str, failure: Failure) -> RpcError {
    match failure {
        Failure::Auth => RpcError::new("auth_failed", format!("{what}: GitHub refused this workspace's credentials: {text}")),
        Failure::Conflict => RpcError::new("conflict", format!("{what}: {text}")),
        Failure::Network => RpcError::new("outcome_unknown", format!("{what}: the remote could not be reached, so whether it happened is unknown; trying again checks first: {text}")),
        Failure::Other => RpcError::new("git_failed", format!("{what}: {text}")),
    }
}

pub(super) fn run_bounded(command: Command, timeout: Duration) -> std::io::Result<Ran> {
    run_bounded_with_stdout(command, timeout, |bytes| String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
std::thread_local! {
    static RUN_BOUNDED_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn run_bounded_with_stdout<T: Default>(command: Command, timeout: Duration, decode: impl FnOnce(Vec<u8>) -> T) -> std::io::Result<Ran<T>> {
    #[cfg(test)]
    RUN_BOUNDED_CALLS.with(|count| count.set(count.get() + 1));
    // Delegate to `crate::git::capture_within`, which drains both pipes
    // event-driven (`poll` on Unix with zero helper threads, `Condvar` +
    // `WaitForSingleObject` on Windows) and kills the process group on timeout.
    match crate::git::capture_within(command, timeout) {
        Ok(output) => Ok(Ran {
            ok: output.status.success(),
            stdout: decode(output.stdout),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            timed_out: false,
        }),
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => Ok(Ran {
            ok: false,
            stdout: T::default(),
            stderr: String::new(),
            timed_out: true,
        }),
        Err(error) => Err(error),
    }
}

fn read_commit_config(mut command: Command) -> Result<Vec<u8>, RpcError> {
    command.env_remove("GIT_CONFIG").args(["config", "--includes", "--null", "--show-scope", "--list"]);
    let result = run_bounded_with_stdout(command, LOCAL_TIMEOUT, std::convert::identity).map_err(RpcError::internal)?;
    if !result.ok {
        let detail = if result.timed_out { "timed out" } else { result.stderr.trim() };
        return Err(failure_error("read checkout config", detail, Failure::Other));
    }
    Ok(result.stdout)
}

type ConfigEntry<'a> = (&'a [u8], &'a [u8]);

fn config_entries(listing: &[u8]) -> Result<Vec<ConfigEntry<'_>>, RpcError> {
    let mut fields = listing.split_inclusive(|&byte| byte == 0);
    let mut entries = Vec::new();
    while let Some(scope) = fields.next() {
        let entry = fields.next().and_then(|field| field.strip_suffix(b"\0"))
            .ok_or_else(|| RpcError::internal("Invalid Git config listing"))?;
        let key = entry.split(|&byte| byte == b'\n').next().unwrap_or_default();
        // Apple Git reads its bundled defaults separately from GIT_CONFIG_SYSTEM.
        if scope == b"unknown\0" {
            continue;
        }
        // Git followed these directives in their original locations already.
        if key != b"include.path" && !(key.starts_with(b"includeif.") && key.ends_with(b".path")) {
            entries.push((scope, entry));
        }
    }
    Ok(entries)
}

fn append_config_entry(config: &mut Vec<u8>, entry: &[u8]) -> Result<(), RpcError> {
    let invalid = || RpcError::internal("Invalid Git config entry");
    let mut parts = entry.splitn(2, |&byte| byte == b'\n');
    let key = parts.next().ok_or_else(invalid)?;
    let value = parts.next();
    let first_dot = key.iter().position(|&byte| byte == b'.').ok_or_else(invalid)?;
    let last_dot = key.iter().rposition(|&byte| byte == b'.').ok_or_else(invalid)?;
    config.push(b'[');
    config.extend_from_slice(&key[..first_dot]);
    if first_dot != last_dot {
        config.extend_from_slice(b" \"");
        for &byte in &key[first_dot + 1..last_dot] {
            if matches!(byte, b'"' | b'\\') {
                config.push(b'\\');
            }
            config.push(byte);
        }
        config.push(b'"');
    }
    config.extend_from_slice(b"]\n\t");
    config.extend_from_slice(&key[last_dot + 1..]);
    if let Some(value) = value {
        config.extend_from_slice(b" = \"");
        for &byte in value {
            match byte {
                b'\n' => config.extend_from_slice(b"\\n"),
                b'\t' => config.extend_from_slice(b"\\t"),
                8 => config.extend_from_slice(b"\\b"),
                b'"' | b'\\' => config.extend_from_slice(&[b'\\', byte]),
                _ => config.push(byte),
            }
        }
        config.push(b'"');
    }
    config.push(b'\n');
    Ok(())
}

/// Resolve includes in the real checkout and replay each Git scope in order.
/// Git's protected-config reader has no repository context, so entries that
/// require one must still be conditional in the private config.
fn snapshot_commit_config(checkout_git: impl Fn() -> Command, scratch: &Path, object_format: &str, include_worktree: bool) -> Result<(), RpcError> {
    let live = read_commit_config(checkout_git())?;
    // An explicit, absent GIT_DIR makes git config read only non-repo scopes.
    let mut outside = checkout_git();
    outside.env("GIT_DIR", scratch.join("no-repository")).env_remove("GIT_COMMON_DIR");
    let outside = read_commit_config(outside)?;
    let entries = config_entries(&live)?;
    let mut protected = config_entries(&outside)?.into_iter()
        .filter(|(scope, _)| matches!(*scope, b"system\0" | b"global\0" | b"command\0")).peekable();

    for (scope, file, is_protected) in [
        (b"system\0".as_slice(), "config.system", true),
        (b"global\0", "config.global", true),
        (b"local\0", "repo/config.local", false),
        (b"worktree\0", "repo/config.worktree-values", false),
        (b"command\0", "config.command", true),
    ] {
        let mut config = Vec::new();
        let mut conditional = Vec::new();
        let mut include_number = 0;
        let mut flush_conditional = |config: &mut Vec<u8>, conditional: &mut Vec<u8>| -> Result<(), RpcError> {
            if !conditional.is_empty() {
                let path = format!("{file}.{}", include_number);
                include_number += 1;
                std::fs::write(scratch.join(&path), std::mem::take(conditional)).map_err(RpcError::internal)?;
                config.extend_from_slice(format!("[includeIf \"gitdir:./repo\"]\n\tpath = {path}\n").as_bytes());
            }
            Ok(())
        };
        for &(_, entry) in entries.iter().filter(|&&(entry_scope, _)| entry_scope == scope) {
            if is_protected && protected.next_if_eq(&(scope, entry)).is_none() {
                append_config_entry(&mut conditional, entry)?;
            } else {
                flush_conditional(&mut config, &mut conditional)?;
                append_config_entry(&mut config, entry)?;
            }
        }
        flush_conditional(&mut config, &mut conditional)?;
        std::fs::write(scratch.join(file), config).map_err(RpcError::internal)?;
    }
    if protected.next().is_some() {
        return Err(RpcError::internal("Git configuration changed while preparing the commit"));
    }

    // Keep the private repository format independent of the live ref backend.
    // Git reads these top-level files without includes when discovering the format.
    let worktree_config = if include_worktree {
        "\tworktreeConfig = true\n"
    } else {
        ""
    };
    let config = format!(
        "[core]\n\trepositoryFormatVersion = 1\n[extensions]\n\tobjectFormat = {object_format}\n{worktree_config}[include]\n\tpath = config.local\n"
    );
    std::fs::write(scratch.join("repo/config"), config).map_err(RpcError::internal)?;
    std::fs::write(scratch.join("repo/config.worktree"), "[include]\n\tpath = config.worktree-values\n").map_err(RpcError::internal)?;
    Ok(())
}

/// Add one value to a private configuration file, quoted as Git writes it.
fn add_private_config(dir: &Path, file: &Path, key: &str, value: &Path, what: &str) -> Result<(), RpcError> {
    let mut command = git_command(dir);
    command.args(["config", "--file"]).arg(file).args(["--add", key]).arg(value);
    let result = run_bounded(command, LOCAL_TIMEOUT).map_err(RpcError::internal)?;
    if !result.ok {
        return Err(failure_error(what, &result.text(), Failure::Other));
    }
    Ok(())
}

fn bounded_branch_output(mut command: Command, args: &[&str], deadline: Instant) -> Result<Ran, RpcError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(RpcError::new("timeout", "Reading the branch comparison took too long."));
    }
    command.args(args);
    let output = run_bounded(command, remaining).map_err(RpcError::internal)?;
    if output.timed_out || Instant::now() >= deadline {
        return Err(RpcError::new("timeout", "Reading the branch comparison took too long."));
    }
    Ok(output)
}

fn bounded_branch_git(command: Command, args: &[&str], deadline: Instant) -> Result<String, RpcError> {
    let output = bounded_branch_output(command, args, deadline)?;
    if !output.ok {
        return Err(failure_error("git branch comparison", &output.text(), Failure::Other));
    }
    Ok(output.stdout)
}

fn comparison_refs(repo: &Repo, base: &str, deadline: Instant) -> Result<Option<(String, String)>, RpcError> {
    let resolve = |reference: &str| {
        let args = ["rev-parse", "--verify", "--quiet", "--end-of-options", reference];
        let output = bounded_branch_output(WorkspaceGit::repo_command(repo, true), &args, deadline)?;
        if output.ok {
            Ok(Some(output.stdout.trim().to_string()))
        } else if output.stderr.is_empty() {
            Ok(None)
        } else {
            Err(failure_error("git branch comparison", &output.text(), Failure::Other))
        }
    };
    let Some(head) = resolve("HEAD^{commit}")? else { return Ok(None) };
    let remote = format!("refs/remotes/origin/{base}^{{commit}}");
    let local = format!("refs/heads/{base}^{{commit}}");
    let target = match resolve(&remote)? {
        Some(target) => target,
        None => resolve(&local)?.ok_or_else(|| RpcError::new("base_not_found", format!("The branch {base} could not be found.")))?,
    };
    Ok(Some((head, target)))
}

/// Compare the worktree to the merge base using an intent-to-add index so
/// untracked contents are never written as objects.
fn branch_diff_size(repo: &Repo, base: &str, deadline: Instant) -> Result<Value, RpcError> {
    let run = |command, args: &[&str]| bounded_branch_git(command, args, deadline);
    // Every command here (rev-parse, merge-base, hash-object, config, add
    // into a private index, diff) runs no ordinary hooks.
    let read = |args: &[&str]| run(WorkspaceGit::repo_command(repo, true), args);
    let (head, base_commit) = match comparison_refs(repo, base, deadline)? {
        Some((head, target)) => {
            let merge_base = read(&["merge-base", &head, &target])?;
            (Some(head), merge_base)
        }
        None => (None, read(&["hash-object", "-t", "tree", "--stdin"])?),
    };

    let mut scratch = tempfile::Builder::new();
    scratch.prefix("terminalx-git-diff-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        scratch.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let scratch = scratch.tempdir().map_err(RpcError::internal)?;
    let index = scratch.path().join("index");
    let current_index = read(&["rev-parse", "--path-format=absolute", "--git-path", "index"])?;
    let current_index = Path::new(crate::git::path_line(&current_index));
    if current_index.exists() {
        std::fs::copy(current_index, &index).map_err(RpcError::internal)?;
    }
    let objects = scratch.path().join("objects");
    std::fs::create_dir_all(objects.join("info")).map_err(RpcError::internal)?;
    let alternate = read(&["rev-parse", "--path-format=absolute", "--git-path", "objects"])?;
    let alternate = alternate.strip_suffix('\n').unwrap_or(&alternate);
    if alternate.contains(['\r', '\n']) {
        return Err(RpcError::invalid("Git object directory contains a line break"));
    }
    std::fs::write(objects.join("info/alternates"), format!("{alternate}\n")).map_err(RpcError::internal)?;
    // A clean filter can write outside Git's object directory (for example,
    // Git LFS). Do not run filters, index hooks or fsmonitor during polling.
    let config = read(&["config", "--null", "--name-only", "--list"])?;
    let filters: std::collections::BTreeSet<_> = config.split('\0')
        .filter_map(|key| key.strip_prefix("filter.")?.rsplit_once('.').map(|(name, _)| name))
        .collect();
    let hooks = format!("core.hooksPath={}", scratch.path().join("hooks").display());
    let command = || {
        let mut command = WorkspaceGit::repo_command(repo, true);
        command.env("GIT_INDEX_FILE", &index).env("GIT_OBJECT_DIRECTORY", &objects)
            .args(["-c", &hooks, "-c", "core.splitIndex=false", "-c", "core.fsmonitor=false"]);
        for filter in &filters {
            for setting in ["clean=", "process=", "required=false"] {
                command.args(["-c", &format!("filter.{filter}.{setting}")]);
            }
        }
        command
    };
    run(command(), &["add", "--intent-to-add", "-A", "--", "."])?;
    let output = run(command(), &["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-M", base_commit.trim(), "--"])?;
    let (mut additions, mut deletions) = (0, 0);
    for line in output.lines() {
        let mut fields = line.splitn(3, '\t');
        match (fields.next(), fields.next()) {
            (Some("-"), Some("-")) => {}
            (Some(added), Some(deleted)) => {
                additions += added.parse::<u64>().map_err(RpcError::internal)?;
                deletions += deleted.parse::<u64>().map_err(RpcError::internal)?;
            }
            _ => return Err(RpcError::internal("Malformed Git diff statistics")),
        }
    }
    Ok(json!({ "additions": additions, "deletions": deletions, "head": head }))
}

/// Only app-owned network operations use this boundary. Local Git inspection,
/// edits and the agent process runner keep their existing execution paths.
enum Network { Git, Github }

fn run_network(command: Command, timeout: Duration, kind: Network) -> Result<Ran, RpcError> {
    let ticket = crate::github_process::ticket();
    let (what, output) = match kind {
        Network::Git => ("git", crate::github_process::git_output_admitted(command, timeout, ticket.clone())),
        Network::Github => ("gh", crate::github_process::output_admitted(command, timeout, None, ticket.clone())),
    };
    let out = match output {
        Ok(out) => out,
        Err(_) if !ticket.valid() => return Err(RpcError::forbidden(crate::data_privacy::MESSAGE)),
        // Keep uncertain outcomes eligible for the caller's existing read-back
        // reconciliation, under the same ticket. Revocation never gets here.
        Err(error) if error.is::<crate::github_process::TimedOut>() =>
            return Ok(Ran { ok: false, stdout: String::new(), stderr: String::new(), timed_out: true }),
        Err(error) => return Err(failure_error(what, &error.to_string(), classify(&error.to_string(), false))),
    };
    Ok(Ran { ok: out.status.success(), stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(), timed_out: false })
}

pub(super) fn git_command(dir: &Path) -> Command {
    let mut command = git_command_anywhere();
    command.current_dir(dir);
    command
}

/// `git_command` without a start directory, for a caller that sets its own.
fn git_command_anywhere() -> Command {
    let mut command = Command::new(crate::binpath::resolve("git").unwrap_or_else(|| PathBuf::from("git")));
    command
        .env("PATH", crate::binpath::login_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        // A read-only diff/status call must not demand-fetch promised objects,
        // and app-managed Git operations must not trigger implicit Git LFS
        // smudge downloads that can stall indefinitely.
        // Explicit network verbs still go through run_network.
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        // Paths are file names, never pathspec magic such as `:(top)` or `:!x`.
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("LC_ALL", "C");
    command
}

/// `origin` without credentials that someone may have written into it.
fn display_remote(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(mut parsed) if parsed.password().is_some() || !parsed.username().is_empty() => {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.to_string()
        }
        _ => url.to_string(),
    }
}

/// A branch name as `git check-ref-format --branch` accepts it (so `fix#1`,
/// `user+topic` and non-ASCII names pass), and never an option.
pub fn valid_ref_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('-')
        && !name.starts_with('/')
        && !name.starts_with('.')
        && !name.ends_with('/')
        && !name.ends_with('.')
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("/.")
        && !name.contains("@{")
        && name != "@"
        && !name.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
}

fn valid_object_id(value: &str) -> bool {
    (7..=64).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn required_str<'a>(params: &'a Value, name: &str) -> Result<&'a str, RpcError> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| RpcError::invalid(format!("{name} is required")))
}

fn optional_ref<'a>(params: &'a Value, name: &str) -> Result<Option<&'a str>, RpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if valid_ref_name(value) => Ok(Some(value)),
        Some(_) => Err(RpcError::invalid(format!("{name} is not a valid branch name"))),
    }
}

/// The desktop user's Git identity, for authorship only.
#[derive(Deserialize)]
struct Author {
    name: String,
    email: String,
}

impl Author {
    fn check(&self) -> Result<(), RpcError> {
        let clean = |value: &str| !value.chars().any(|c| c.is_control() || c == '<' || c == '>');
        let name = self.name.trim();
        let email = self.email.trim();
        if name.is_empty() || name.len() > 200 || !clean(name) {
            return Err(RpcError::invalid("author.name must be a name"));
        }
        if email.len() < 3 || email.len() > 254 || !email.contains('@') || email.contains(char::is_whitespace) || !clean(email) {
            return Err(RpcError::invalid("author.email must be an email address"));
        }
        Ok(())
    }
}

fn truncate_text(text: &mut String, max: usize) -> bool {
    if text.len() <= max {
        return false;
    }
    let mut cut = max;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    true
}

impl WorkspaceGit {
    /// `files` resolves working-tree paths with the same containment rules as `fs/1`.
    pub fn new(root: PathBuf, files: Arc<WorkspaceFiles>) -> Self {
        Self { root, files, gh: std::env::var_os("TERMINALX_SERVE_GH").map(PathBuf::from), project: false,
            #[cfg(test)] github_origin_fixture: None, #[cfg(test)] barrier: None,
            #[cfg(test)] git_without_hook_run: false }
    }

    /// The Git of one of a machine's projects (`machine/1`). `repo` names its
    /// checkout (`.`) or one of its worktrees: relative to the project's
    /// folder, or absolute for one outside it (docs/MACHINES.md, Project scoping).
    pub fn for_project(root: PathBuf, files: Arc<WorkspaceFiles>) -> Self {
        Self { project: true, ..Self::new(root, files) }
    }

    fn barrier(&self, _point: &str) {
        #[cfg(test)]
        if let Some(barrier) = &self.barrier {
            barrier(_point);
        }
    }

    #[cfg(test)]
    pub fn set_gh(&mut self, gh: PathBuf) {
        self.gh = Some(gh);
    }

    #[cfg(test)]
    pub fn handle(&self, method: &str, params: &Value) -> Option<Result<Value, RpcError>> {
        self.handle_negotiated(method, params, true)
    }

    /// Answer a `git.*` method; `None` for any other.
    pub(crate) fn handle_negotiated(&self, method: &str, params: &Value, url_targets: bool) -> Option<Result<Value, RpcError>> {
        let _request = crate::github_process::scope();
        if !url_targets && params.get("url").is_some() && params.get("number").is_none() && matches!(method, "git.prs" | "git.prReady" | "git.prMerge") {
            return Some(Err(RpcError::new("capability_not_granted", "Pull request URL targeting was not negotiated.")));
        }
        let bound;
        let params = if let Some(locator) = params["repo"].as_str().and_then(|repo| repo.strip_prefix(LEGACY_PR_REPO_PREFIX)) {
            bound = match self.bind_legacy_pr_repo(method, params, locator) {
                Ok(value) => value,
                Err(error) => return Some(Err(error)),
            };
            &bound
        } else {
            params
        };
        let result = match method {
            "git.repositories" => Ok(self.list(params)),
            "git.status" => self.status(params),
            "git.branchBase" => self.branch_base(params),
            "git.branchDiffSize" => self.branch_diff_size(params),
            "git.diff" => self.diff(params),
            "git.workingChanges" => self.working_changes(params),
            "git.reviewRange" => self.review_range(params),
            "git.changesBetween" => self.changes_between(params),
            "git.fileContents" => self.file_contents(params),
            "git.mediaContent" => self.media_content(params),
            "git.log" => self.log(params),
            "git.branches" => self.branches(params),
            "git.checkout" => self.checkout(params),
            "git.stage" => self.paths(params, &["add", "-A", "--"]),
            "git.unstage" => self.unstage(params),
            "git.commit" => self.commit(params, false),
            "git.commitForPush" => self.commit(params, true),
            "git.fetch" => self.fetch(params),
            "git.push" => self.push(params),
            "git.pushHead" if params.get("head").is_some() && params.get("branch").and_then(Value::as_str).is_some_and(valid_ref_name) => self.push(params),
            "git.pushHead" => Err(RpcError::invalid("branch and head are required")),
            "git.pull" => self.pull(params),
            "git.prs" => self.prs(params),
            "git.prConversation" | "git.prConversationAction" | "git.prReviewerSearch" => self.pr_conversation(method, params),
            "git.prAssociations" => self.pr_associations(params, url_targets),
            "git.prLinkBranch" => self.pr_link_branch(params),
            "git.prUnlink" => self.pr_unlink(params),
            "git.prLanded" => self.pr_landed(params),
            "git.prCreate" | "git.prCreateForSession" => self.pr_create(params, method == "git.prCreateForSession"),
            "git.prReconcileCreation" => self.pr_reconcile_creation(params),
            "git.prReady" => self.pr_ready(params),
            "git.prMerge" => self.pr_merge(params),
            _ => return None,
        };
        Some(result)
    }

    fn bind_legacy_pr_repo(&self, method: &str, params: &Value, locator: &str) -> Result<Value, RpcError> {
        if !self.project || !matches!(method, "git.prs" | "git.prReady" | "git.prMerge" | "git.prConversation" | "git.prConversationAction" | "git.prReviewerSearch") {
            return Err(RpcError::invalid("This repository locator is only for machine pull requests."));
        }
        let (checkout, url): (String, String) = serde_json::from_str(locator).map_err(|_| RpcError::invalid("Invalid pull request repository locator."))?;
        let target = Target::new(&url).map_err(|error| RpcError::invalid(error.to_string()))?;
        if checkout.is_empty() {
            return Err(RpcError::invalid("Invalid legacy pull request repository locator."));
        }
        target.require_exact_cli_host().map_err(|error| RpcError::invalid(error.to_string()))?;
        if params.get("url").is_some()
            && params["url"].as_str().and_then(|url| crate::pr_associations::identity(url).ok()).as_deref() != Some(&target.url)
        {
            return Err(RpcError::invalid("The pull request does not match its repository locator."));
        }
        let mut bound = params.clone();
        bound["repo"] = json!(checkout);
        bound["url"] = json!(target.url);
        Ok(bound)
    }

    // ---- repositories ----------------------------------------------------

    /// Workspace-relative repository directories, including nested checkouts
    /// beside an older blank root. Symlinks, hidden and build directories are skipped.
    pub fn repositories(&self) -> (Vec<String>, bool) {
        if self.project {
            return self.listed_project_repositories(None);
        }
        // The root itself, or a directory inside a checkout (a package of a
        // monorepo as the target directory, development runtimes).
        let mut found = if self.root.join(".git").exists() || crate::git::is_repo(&self.root) { vec![".".into()] } else { Vec::new() };
        let mut truncated = false;
        let mut frontier = vec![(self.root.clone(), 0usize)];
        while let Some((dir, depth)) = frontier.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            let mut children: Vec<_> = entries.filter_map(Result::ok).collect();
            children.sort_by_key(|entry| entry.file_name());
            for entry in children {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || SKIPPED_DIRS.contains(&name.as_str()) {
                    continue;
                }
                let Ok(kind) = entry.file_type() else { continue };
                if !kind.is_dir() {
                    continue;
                }
                let path = entry.path();
                if path.join(".git").exists() {
                    if found.len() >= MAX_REPOSITORIES {
                        truncated = true;
                        continue;
                    }
                    let relative = path.strip_prefix(&self.root).unwrap_or(&path);
                    found.push(relative.components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"));
                } else if depth + 1 < MAX_DEPTH {
                    frontier.push((path, depth + 1));
                }
            }
        }
        found.sort();
        (found, truncated)
    }

    /// The worktree of this workspace `path` is in, by the name a call gives
    /// it: a linked worktree inside the workspace's folder, registered with a
    /// repository that is inside it too. Read from git's own link files, both
    /// ways, so it costs no process and finds one `repositories` skips.
    pub(super) fn workspace_worktree_of(&self, path: &Path) -> Option<String> {
        if self.project {
            return None;
        }
        let root = crate::paths::canonicalize(&self.root).ok()?;
        let path = crate::paths::canonicalize(path).ok()?;
        let top = path.ancestors().take_while(|dir| *dir != root && dir.starts_with(&root)).find(|dir| dir.join(".git").exists())?;
        // The worktree says which registration is its own...
        let link = std::fs::read_to_string(top.join(".git")).ok()?;
        let registration = crate::paths::canonicalize(top.join(link.trim().strip_prefix("gitdir:")?.trim())).ok()?;
        // ...the registration names the worktree back, and sits in a repository of this workspace.
        let back = std::fs::read_to_string(registration.join("gitdir")).ok()?;
        let named = crate::paths::canonicalize(registration.join(back.trim())).ok()?;
        let registered = registration.parent().and_then(Path::file_name).is_some_and(|dir| dir == "worktrees") && registration.starts_with(&root);
        if !registered || named != crate::paths::canonicalize(top.join(".git")).ok()? {
            return None;
        }
        let relative = top.strip_prefix(&root).ok()?;
        Some(relative.components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"))
    }

    /// Whether `name` is exactly one of this workspace's worktrees
    /// ([`Self::workspace_worktree_of`]), not a folder in one or a path to one.
    fn is_workspace_worktree(&self, name: &str) -> bool {
        self.workspace_worktree_of(&self.root.join(name)).as_deref() == Some(name)
    }

    /// A machine project: its checkout, then each of its worktrees. The ones
    /// outside its folder are also the only absolute paths `fs/1` takes for it.
    fn project_repositories(&self) -> Vec<String> {
        let worktrees = super::machine::worktrees(&self.root);
        let has_worktrees = !worktrees.is_empty();
        let mut found = vec![".".to_string()];
        found.extend(worktrees.iter().map(|worktree| self.files.relative(&worktree.path)));
        self.files.set_worktrees(worktrees);
        // `machine::worktrees` only returns entries when `owns_git_checkout` succeeded.
        if !has_worktrees && !self.project_has_git() {
            return Vec::new();
        }
        found
    }

    pub(super) fn project_has_git(&self) -> bool {
        super::machine::owns_git_checkout(&self.root)
    }

    fn limit_project_repositories(mut found: Vec<String>, preferred: Option<&str>) -> (Vec<String>, bool) {
        let truncated = found.len() > MAX_PROJECT_REPOSITORIES;
        if let Some(index) = preferred.and_then(|preferred| found.iter().position(|name| name == preferred)) {
            if truncated && index >= MAX_PROJECT_REPOSITORIES {
                found.swap(index, MAX_PROJECT_REPOSITORIES - 1);
            }
        }
        found.truncate(MAX_PROJECT_REPOSITORIES);
        (found, truncated)
    }


    /// `name` as a Repo. A machine checkout must be its own top level, and is
    /// bound to what was verified (see BoundCheckout).
    fn machine_repo(&self, name: &str) -> Option<Repo> {
        let dir = self.dir(name);
        if !self.project {
            return Some(Repo { name: name.to_owned(), dir, bound: None });
        }
        let path = dir.canonical().ok()?;
        #[cfg(unix)]
        let top = std::fs::File::open(&path).ok()?;
        #[cfg(not(unix))]
        let top = path.clone();
        let mut command = git_command(&path);
        #[cfg(unix)]
        run_in_directory(&mut command, &top);
        command.args(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir"]);
        let ran = run_bounded(command, LOCAL_TIMEOUT).ok().filter(|ran| ran.ok)?;
        let [shown, git_dir] = ran.stdout.lines().collect::<Vec<_>>()[..] else { return None };
        // The opened directory is its own top level, and the path still names it.
        if Path::new(shown).canonical().ok()? != path {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let opened = top.metadata().ok()?;
            if directory_identity(&path).ok()? != (opened.dev(), opened.ino()) {
                return None;
            }
        }
        let git_dir = Path::new(git_dir).canonical().ok()?;
        #[cfg(unix)]
        let git_dir = git_dir.strip_prefix(&path).map(Path::to_path_buf).unwrap_or(git_dir);
        self.barrier("verified");
        #[cfg(unix)]
        let helpers = crate::git::bind(&dir, &top, &git_dir);
        #[cfg(not(unix))]
        let helpers = crate::git::bind(&dir);
        Some(Repo { name: name.to_owned(), dir, bound: Some(BoundCheckout { _helpers: helpers, top, git_dir }) })
    }

    /// A Git command for `repo`, bound to its verified checkout if it has one
    /// (see BoundCheckout). `pin` names the Git directory and work tree too:
    /// only for commands that run no hooks.
    fn repo_command(repo: &Repo, pin: bool) -> Command {
        let Some(bound) = &repo.bound else { return git_command(&repo.dir) };
        #[cfg(unix)]
        let mut command = git_command_anywhere();
        #[cfg(unix)]
        run_in_directory(&mut command, &bound.top);
        #[cfg(not(unix))]
        let mut command = git_command(&bound.top);
        if pin {
            command.env("GIT_DIR", &bound.git_dir).env("GIT_WORK_TREE", Self::work_tree(repo)).env_remove("GIT_COMMON_DIR");
        }
        command
    }

    /// The work tree a `repo_command` names: its start directory when bound.
    fn work_tree(repo: &Repo) -> &std::ffi::OsStr {
        match &repo.bound {
            #[cfg(unix)]
            Some(_) => std::ffi::OsStr::new("."),
            #[cfg(not(unix))]
            Some(bound) => bound.top.as_os_str(),
            None => repo.dir.as_os_str(),
        }
    }

    fn current_branch(&self, repo: &Repo) -> Option<String> {
        self.git(repo, &["symbolic-ref", "--short", "-q", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    }

    fn head_commit(&self, repo: &Repo) -> Option<String> {
        self.git(repo, &["rev-parse", "HEAD"]).ok().map(|s| s.trim().to_string())
    }

    fn worktree_porcelain(repo: &Repo) -> Option<HashMap<PathBuf, PorcelainWorktree>> {
        let mut command = Self::repo_command(repo, true);
        command.args(["worktree", "list", "--porcelain"]);
        let ran = run_bounded(command, LOCAL_TIMEOUT).ok().filter(|ran| ran.ok)?;
        Some(parse_worktree_porcelain(&ran.stdout))
    }

    fn probe_worktree_config(&self, repo: &Repo) -> ConfigProbe {
        let mut probe = ConfigProbe::default();
        if std::env::var_os("GIT_DIR").is_some()
            || std::env::var_os("GIT_WORK_TREE").is_some()
            || std::env::var_os("GIT_COMMON_DIR").is_some()
        {
            probe.requires_per_worktree_verify = true;
            return probe;
        }
        #[cfg(test)]
        if self.barrier.is_some() {
            probe.requires_per_worktree_verify = true;
            return probe;
        }
        let mut command = Self::repo_command(repo, true);
        command.args([
            "config",
            "--includes",
            "--null",
            "--get-regexp",
            "^(core\\.worktree|includeif\\.|extensions\\.worktreeconfig$)",
        ]);
        match run_bounded(command, LOCAL_TIMEOUT) {
            Ok(ran) if ran.ok => {
                for entry in ran.stdout.split('\0').filter(|entry| !entry.is_empty()) {
                    let mut parts = entry.splitn(2, '\n');
                    let key = parts.next().unwrap_or_default().to_ascii_lowercase();
                    let value = parts.next().unwrap_or_default().trim();
                    if key == "extensions.worktreeconfig" {
                        if value.eq_ignore_ascii_case("true") || value == "1" {
                            probe.worktree_config = true;
                        }
                    } else {
                        // `core.worktree` or `includeIf.*` can redirect any worktree.
                        probe.requires_per_worktree_verify = true;
                    }
                }
            }
            // Exit 1 with empty stderr means no matching keys exist.
            Ok(ran) if !ran.timed_out && ran.stderr.trim().is_empty() => {}
            _ => {
                probe.requires_per_worktree_verify = true;
            }
        }
        probe
    }

    /// Repository-wide default branch (`origin/HEAD`, else `main`, else `master`),
    /// shared across all worktrees of the same Git repository. Callers fall back
    /// to each worktree's own `current_branch` when this returns `None`, matching
    /// [`crate::git::default_branch`].
    fn shared_default_branch(repo: &Repo) -> Option<String> {
        let mut sym = Self::repo_command(repo, true);
        sym.args(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
        if let Ok(ran) = run_bounded(sym, LOCAL_TIMEOUT) {
            if ran.ok {
                let value = ran.stdout.trim();
                return Some(value.strip_prefix("origin/").unwrap_or(value).to_string());
            }
        }
        for candidate in ["main", "master"] {
            let mut check = Self::repo_command(repo, true);
            check.args(["show-ref", "--verify", "--quiet", &format!("refs/heads/{candidate}")]);
            if run_bounded(check, LOCAL_TIMEOUT).is_ok_and(|ran| ran.ok) {
                return Some(candidate.to_string());
            }
        }
        None
    }

    fn listed_project_repositories(&self, preferred: Option<&str>) -> (Vec<String>, bool) {
        let (candidates, truncated) = Self::limit_project_repositories(self.project_repositories(), preferred);
        if candidates.is_empty() {
            return (candidates, truncated);
        }
        let Some(root_repo) = self.machine_repo(".") else {
            let verified = candidates.into_iter().filter(|name| name != "." && self.machine_repo(name).is_some()).collect();
            return (verified, truncated);
        };
        if candidates.len() == 1 && candidates[0] == "." {
            return (candidates, truncated);
        }
        let porcelain = Self::worktree_porcelain(&root_repo);
        let config = self.probe_worktree_config(&root_repo);
        let mut verified = Vec::with_capacity(candidates.len());
        for name in candidates {
            if name == "." {
                verified.push(name);
                continue;
            }
            let dir = self.dir(&name);
            let canon = dir.canonical().ok();
            let listed = canon.as_ref().and_then(|c| porcelain.as_ref()?.get(c)).is_some_and(|wt| !wt.bare && !wt.prunable);
            let has_local_cfg = config.worktree_config && canon.as_deref().is_none_or(worktree_has_local_config);
            if (!config.requires_per_worktree_verify && !has_local_cfg && listed) || self.machine_repo(&name).is_some() {
                verified.push(name);
            }
        }
        (verified, truncated)
    }

    fn list(&self, params: &Value) -> Value {
        if self.project {
            return self.list_project_repositories(params["preferredRepo"].as_str());
        }
        let (mut names, truncated) = self.repositories();
        // A session's own worktree, for a client that asks for it.
        if let Some(preferred) = params["preferredRepo"].as_str().filter(|name| !names.iter().any(|known| known == name)) {
            if self.is_workspace_worktree(preferred) {
                names.push(preferred.to_string());
            }
        }
        let mut cached_worktrees: HashMap<PathBuf, CachedWorkspaceWorktree> = HashMap::new();
        let mut repositories = Vec::with_capacity(names.len());
        for name in &names {
            let dir = self.dir(name);
            let canon = crate::paths::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            if let Some(cached) = cached_worktrees.get(&canon) {
                let is_linked_file = std::fs::symlink_metadata(dir.join(".git")).is_ok_and(|meta| meta.file_type().is_file());
                let has_local_cfg = cached.worktree_config && worktree_has_local_config(&canon);
                if is_linked_file && !has_local_cfg {
                    let branch = cached.branch.clone();
                    let default_branch = cached.default_branch.clone().or_else(|| branch.clone());
                    repositories.push(json!({
                        "repo": name,
                        "branch": branch,
                        "head": cached.head,
                        "remote": cached.remote,
                        "defaultBranch": default_branch,
                    }));
                    continue;
                }
            }
            let repo = Repo { name: name.clone(), dir: dir.clone(), bound: None };
            let porcelain = Self::worktree_porcelain(&repo);
            let entry = porcelain.as_ref().and_then(|map| map.get(&canon)).filter(|wt| !wt.bare && !wt.prunable);
            let (branch, head) = match entry {
                Some(wt) => (wt.branch.clone(), wt.head.clone()),
                None => (crate::git::current_branch(&dir), crate::git::head_commit(&dir)),
            };
            let remote = crate::git::remote_url(&dir).map(|url| display_remote(&url));
            let shared_default = Self::shared_default_branch(&repo);
            let default_branch = shared_default.clone().or_else(|| branch.clone());
            if names.len() > 1 {
                if let Some(map) = porcelain.filter(|map| map.len() > 1) {
                    let config = self.probe_worktree_config(&repo);
                    let root_has_cfg = config.worktree_config && worktree_has_local_config(&canon);
                    if !config.requires_per_worktree_verify && !root_has_cfg {
                        for (wt_path, wt) in map {
                            if wt_path != canon && !wt.bare && !wt.prunable {
                                cached_worktrees.insert(
                                    wt_path,
                                    CachedWorkspaceWorktree {
                                        branch: wt.branch,
                                        head: wt.head,
                                        remote: remote.clone(),
                                        default_branch: shared_default.clone(),
                                        worktree_config: config.worktree_config,
                                    },
                                );
                            }
                        }
                    }
                }
            }
            repositories.push(json!({
                "repo": name,
                "branch": branch,
                "head": head,
                "remote": remote,
                "defaultBranch": default_branch,
            }));
        }
        json!({ "repositories": repositories, "truncated": truncated })
    }

    fn list_project_repositories(&self, preferred: Option<&str>) -> Value {
        let (candidates, truncated) = Self::limit_project_repositories(self.project_repositories(), preferred);
        if candidates.is_empty() {
            return json!({ "repositories": [], "truncated": truncated });
        }
        let Some(root_repo) = self.machine_repo(".") else {
            let repositories: Vec<Value> = candidates
                .iter()
                .filter(|name| name.as_str() != ".")
                .filter_map(|name| {
                    let repo = self.machine_repo(name)?;
                    Some(Self::repository_info_fallback(name, &repo.dir))
                })
                .collect();
            return json!({ "repositories": repositories, "truncated": truncated });
        };

        let root_canon = root_repo.dir.canonical().ok();
        let porcelain = Self::worktree_porcelain(&root_repo);
        let shared_remote = crate::git::remote_url(&root_repo.dir).map(|url| display_remote(&url));
        let shared_default = Self::shared_default_branch(&root_repo);

        if candidates.len() == 1 && candidates[0] == "." {
            let entry = root_canon.as_ref().and_then(|c| porcelain.as_ref()?.get(c)).filter(|wt| !wt.bare && !wt.prunable);
            let (branch, head) = match entry {
                Some(wt) => (wt.branch.clone(), wt.head.clone()),
                None => (crate::git::current_branch(&root_repo.dir), crate::git::head_commit(&root_repo.dir)),
            };
            let default_branch = shared_default.or_else(|| branch.clone());
            return json!({
                "repositories": [json!({
                    "repo": ".",
                    "branch": branch,
                    "head": head,
                    "remote": shared_remote,
                    "defaultBranch": default_branch,
                })],
                "truncated": truncated,
            });
        }

        let config = self.probe_worktree_config(&root_repo);
        let root_has_wt_cfg = config.worktree_config && root_canon.as_deref().is_none_or(worktree_has_local_config);
        let mut repositories = Vec::with_capacity(candidates.len());
        for name in &candidates {
            if name == "." {
                let entry = root_canon.as_ref().and_then(|c| porcelain.as_ref()?.get(c)).filter(|wt| !wt.bare && !wt.prunable);
                let (branch, head) = match entry {
                    Some(wt) => (wt.branch.clone(), wt.head.clone()),
                    None => (crate::git::current_branch(&root_repo.dir), crate::git::head_commit(&root_repo.dir)),
                };
                let default_branch = shared_default.clone().or_else(|| branch.clone());
                repositories.push(json!({
                    "repo": name,
                    "branch": branch,
                    "head": head,
                    "remote": shared_remote,
                    "defaultBranch": default_branch,
                }));
                continue;
            }
            let dir = self.dir(name);
            let canon = dir.canonical().ok();
            let entry = canon.as_ref().and_then(|c| porcelain.as_ref()?.get(c)).filter(|wt| !wt.bare && !wt.prunable);
            let wt_has_local_cfg = config.worktree_config && canon.as_deref().is_none_or(worktree_has_local_config);
            if !config.requires_per_worktree_verify && !wt_has_local_cfg {
                if let Some(wt) = entry {
                    let branch = wt.branch.clone();
                    let remote = if root_has_wt_cfg {
                        crate::git::remote_url(&dir).map(|url| display_remote(&url))
                    } else {
                        shared_remote.clone()
                    };
                    let default_branch = shared_default.clone().or_else(|| branch.clone());
                    repositories.push(json!({
                        "repo": name,
                        "branch": branch,
                        "head": wt.head,
                        "remote": remote,
                        "defaultBranch": default_branch,
                    }));
                    continue;
                }
            }
            let Some(repo) = self.machine_repo(name) else { continue };
            repositories.push(Self::repository_info_fallback(name, &repo.dir));
        }
        json!({ "repositories": repositories, "truncated": truncated })
    }

    fn repository_info_fallback(name: &str, dir: &Path) -> Value {
        json!({
            "repo": name,
            "branch": crate::git::current_branch(dir),
            "head": crate::git::head_commit(dir),
            "remote": crate::git::remote_url(dir).map(|url| display_remote(&url)),
            "defaultBranch": crate::git::default_branch(dir),
        })
    }

    fn dir(&self, name: &str) -> PathBuf {
        if name == "." {
            self.root.clone()
        } else {
            // Absolute only for a machine project's worktree outside its
            // folder, which `repositories` listed so.
            self.root.join(name)
        }
    }

    /// Resolve the repository checkout directory named by `params["repo"]`
    /// (or the workspace's sole repository) using `git/1` containment rules.
    pub(crate) fn repo_dir(&self, params: &Value) -> Result<PathBuf, RpcError> {
        self.repo(params).map(|repo| repo.dir)
    }

    /// The repository a call names, or the only one there is.
    fn repo(&self, params: &Value) -> Result<Repo, RpcError> {
        // A named machine checkout is resolved against the full registration
        // set. The listing limit only bounds the response to discovery.
        let names = if self.project && params["repo"].is_string() {
            self.project_repositories()
        } else {
            self.repositories().0
        };
        match params.get("repo") {
            None | Some(Value::Null) => match names.len() {
                0 => Err(RpcError::not_found("this workspace has no Git repository")),
                1 => self.machine_repo(&names[0]).ok_or_else(|| RpcError::not_found(format!("{} is not a repository in this workspace", names[0]))),
                count => Err(RpcError::new(
                    "ambiguous_repository",
                    format!("this workspace has {count} repositories ({}); name one with repo", names.join(", ")),
                )),
            },
            Some(Value::String(name)) => {
                let name = if name.is_empty() { "." } else { name.trim_end_matches('/') };
                names
                    .into_iter()
                    .find(|known| known == name)
                    .or_else(|| self.is_workspace_worktree(name).then(|| name.to_string()))
                    .and_then(|known| self.machine_repo(&known))
                    .ok_or_else(|| RpcError::not_found(format!("{name} is not a repository in this workspace")))
            }
            Some(_) => Err(RpcError::invalid("repo must be a string")),
        }
    }

    fn git(&self, repo: &Repo, args: &[&str]) -> Result<String, RpcError> {
        self.git_timed(repo, args, LOCAL_TIMEOUT, &[])
    }

    fn git_timed(&self, repo: &Repo, args: &[&str], timeout: Duration, env: &[(&str, &str)]) -> Result<String, RpcError> {
        let ran = self.run_git(repo, args, timeout, env)?;
        if ran.ok {
            return Ok(ran.stdout);
        }
        let text = ran.text();
        Err(failure_error(&format!("git {}", args.first().copied().unwrap_or("")), &text, classify(&text, ran.timed_out)))
    }

    fn run_git(&self, repo: &Repo, args: &[&str], timeout: Duration, env: &[(&str, &str)]) -> Result<Ran, RpcError> {
        let mut command = Self::repo_command(repo, args.first().is_some_and(|first| HOOKLESS.contains(first)));
        if args.first().copied().is_some_and(crate::git::is_lfs_smudge_subcommand) {
            crate::git::apply_no_lfs_smudge_env(&mut command, false);
        }
        command.args(args);
        self.barrier("git");
        for (key, value) in env {
            command.env(key, value);
        }
        if matches!(args.first().copied(), Some("fetch" | "pull" | "push" | "ls-remote")) {
            run_network(command, timeout, Network::Git)
        } else {
            run_bounded(command, timeout).map_err(RpcError::internal)
        }
    }

    /// A repository-relative path: lexically inside it, and written with `/`
    /// as Git names it, on Windows too. Git refuses paths outside the
    /// repository itself, and pathspec magic is off.
    fn repo_path(relative: &str) -> Result<String, RpcError> {
        if relative.is_empty() || relative.len() > 4096 || relative.contains('\0') {
            return Err(RpcError::new("path_forbidden", "invalid path"));
        }
        let mut parts = Vec::new();
        for component in Path::new(relative).components() {
            match component {
                Component::Normal(part) => parts.push(part.to_string_lossy()),
                Component::CurDir => {}
                _ => return Err(RpcError::new("path_forbidden", "paths are repository-relative and may not leave it")),
            }
        }
        let clean = parts.join("/");
        Ok(if clean.is_empty() { ".".into() } else { clean })
    }

    fn path_list(params: &Value) -> Result<Vec<String>, RpcError> {
        params
            .get("paths")
            .and_then(Value::as_array)
            .filter(|paths| !paths.is_empty() && paths.len() <= 1000)
            .ok_or_else(|| RpcError::invalid("paths must list 1 to 1000 paths"))?
            .iter()
            .map(|path| path.as_str().ok_or_else(|| RpcError::invalid("paths must be strings")).and_then(Self::repo_path))
            .collect()
    }

    // ---- reads -----------------------------------------------------------

    fn status(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = match self.repo(params) {
            Ok(repo) => repo,
            // Older clients ask a workspace that is no repository at all.
            Err(error) if error.code == "not_found" && params.get("repo").is_none() => return Ok(json!({ "repository": false })),
            Err(error) => return Err(error),
        };
        let porcelain = self.git(&repo, &["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
        let mut files = Vec::new();
        let mut conflicted = Vec::new();
        let mut parts = porcelain.split('\0').filter(|part| !part.is_empty());
        while let Some(entry) = parts.next() {
            if entry.len() < 4 {
                continue;
            }
            let (index, worktree, path) = (&entry[0..1], &entry[1..2], &entry[3..]);
            let mut file = json!({ "path": path, "index": index, "worktree": worktree });
            if index == "R" || index == "C" {
                file["from"] = json!(parts.next());
            }
            if matches!(&entry[0..2], "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU") {
                conflicted.push(path.to_string());
            }
            files.push(file);
        }
        let status = crate::git::work_status(&repo.dir);
        Ok(json!({
            "repository": true,
            "repo": repo.name,
            "branch": status.branch,
            "head": status.head,
            "upstream": status.upstream,
            "ahead": status.ahead,
            "behind": status.behind,
            "defaultBranch": status.default_branch,
            "aheadOfBase": status.ahead_of_base,
            "dirty": status.dirty,
            "operation": self.operation(&repo),
            "conflicted": conflicted,
            "files": files,
        }))
    }

    /// A merge, rebase or cherry-pick left in progress.
    fn operation(&self, repo: &Repo) -> Option<&'static str> {
        let git_dir = self.git(repo, &["rev-parse", "--absolute-git-dir"]).ok()?;
        let git_dir = PathBuf::from(crate::git::path_line(&git_dir));
        if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
            Some("rebase")
        } else if git_dir.join("MERGE_HEAD").exists() {
            Some("merge")
        } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
            Some("cherry-pick")
        } else {
            None
        }
    }

    fn diff(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let mut args = vec!["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
        if params.get("staged").and_then(Value::as_bool) == Some(true) {
            args.push("--cached");
        }
        args.push("--");
        let path = match params.get("path").and_then(Value::as_str) {
            Some(path) => Some(Self::repo_path(path)?),
            None => None,
        };
        if let Some(path) = &path {
            args.push(path);
        }
        let mut diff = self.git(&repo, &args)?;
        let truncated = truncate_text(&mut diff, MAX_DIFF_BYTES);
        Ok(json!({ "repo": repo.name, "diff": diff, "truncated": truncated }))
    }

    /// The desktop's `working_changes`: HEAD's tree, and what differs from it
    /// in the working tree (untracked files included).
    fn working_changes(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let head = crate::git::head_tree(&repo.dir).map_err(git_error)?;
        let snapshot = crate::git::snapshot_tree(&repo.dir).map_err(git_error)?;
        let mut files = if head == snapshot { Vec::new() } else { crate::git::changes_between_options(&repo.dir, &head, Some(&snapshot), params.get("hideWhitespace").and_then(Value::as_bool).unwrap_or(false)).map_err(git_error)? };
        let truncated = files.len() > MAX_CHANGED_FILES;
        files.truncate(MAX_CHANGED_FILES);
        Ok(json!({ "repo": repo.name, "head": head, "files": files, "truncated": truncated }))
    }

    fn branch_base(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let base = optional_ref(params, "base")?.ok_or_else(|| RpcError::invalid("base is required"))?;
        let deadline = Instant::now() + HEADER_DIFF_TIMEOUT;
        let Some((head, target)) = comparison_refs(&repo, base, deadline)? else {
            return Ok(json!({ "head": null, "aheadOfBase": 0 }));
        };
        let range = format!("{target}..{head}");
        let count = bounded_branch_git(Self::repo_command(&repo, true), &["rev-list", "--count", &range], deadline)?;
        let ahead = count.trim().parse::<u64>().map_err(RpcError::internal)?;
        Ok(json!({ "head": head, "aheadOfBase": ahead }))
    }

    fn branch_diff_size(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let base = optional_ref(params, "base")?.ok_or_else(|| RpcError::invalid("base is required"))?;
        branch_diff_size(&repo, base, Instant::now() + HEADER_DIFF_TIMEOUT)
    }

    fn review_range(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let target = params.get("target").and_then(Value::as_str);
        let uncommitted = params.get("uncommitted").and_then(Value::as_bool).unwrap_or(false);
        let range = crate::git::review_range(&repo.dir, target, uncommitted).map_err(git_error)?;
        Ok(json!(range))
    }

    fn changes_between(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let base = required_str(params, "base")?;
        let head = params.get("head").and_then(Value::as_str);
        if !valid_object_id(base) || head.is_some_and(|head| !valid_object_id(head)) {
            return Err(RpcError::invalid("base and head are tree ids"));
        }
        let mut files = crate::git::changes_between_options(&repo.dir, base, head, params.get("hideWhitespace").and_then(Value::as_bool).unwrap_or(false)).map_err(git_error)?;
        let truncated = files.len() > MAX_CHANGED_FILES;
        files.truncate(MAX_CHANGED_FILES);
        Ok(json!({ "repo": repo.name, "files": files, "truncated": truncated }))
    }

    fn media_content(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let path = Self::repo_path(required_str(params, "path")?)?;
        let tree = params.get("tree").and_then(Value::as_str);
        // The same workspace containment check as text and fs/1, before any live read.
        if tree.is_none() {
            let relative = if repo.name == "." { path.clone() } else { format!("{}/{path}", repo.name) };
            match self.files.existing_path(&relative) {
                Ok(_) => {},
                Err(error) if error.code == "not_found" => return Ok(Value::Null),
                Err(error) => return Err(error),
            }
        }
        // Base64 plus the envelope fits the relay's 1 MiB frame.
        let content = crate::git_media::read(&repo.dir, &path, tree, 512 * 1024).map_err(git_error)?;
        Ok(json!(content))
    }

    /// One file at tree `base` and at tree `head` (or in the working tree).
    fn file_contents(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let path = Self::repo_path(required_str(params, "path")?)?;
        let base = required_str(params, "base")?;
        let head = params.get("head").and_then(Value::as_str);
        if !valid_object_id(base) || head.is_some_and(|head| !valid_object_id(head)) {
            return Err(RpcError::invalid("base and head are tree ids"));
        }
        let (before, before_size) = crate::git::blob_text_at(&repo.dir, base, &path, MAX_CONTENT_BYTES).map_err(git_error)?;
        let (after, after_size) = match head {
            Some(head) => crate::git::blob_text_at(&repo.dir, head, &path, MAX_CONTENT_BYTES).map_err(git_error)?,
            None => self.working_file(&repo, &path)?,
        };
        Ok(json!({ "before": before, "after": after, "beforeSize": before_size, "afterSize": after_size }))
    }

    /// A working-tree file, never through a link that leaves the workspace.
    fn working_file(&self, repo: &Repo, path: &str) -> Result<(Option<String>, Option<u64>), RpcError> {
        let relative = if repo.name == "." { path.to_string() } else { format!("{}/{path}", repo.name) };
        let resolved = match self.files.existing_path(&relative) {
            Ok(resolved) => resolved,
            Err(error) if error.code == "not_found" => return Ok((None, None)),
            Err(error) => return Err(error),
        };
        let Ok(meta) = std::fs::metadata(&resolved) else { return Ok((None, None)) };
        if !meta.is_file() {
            return Ok((None, None));
        }
        if meta.len() > MAX_CONTENT_BYTES as u64 {
            return Ok((Some(TOO_LARGE.into()), Some(meta.len())));
        }
        Ok(match std::fs::read(&resolved) {
            Ok(bytes) => (Some(String::from_utf8_lossy(&bytes).into_owned()), Some(bytes.len() as u64)),
            Err(_) => (None, None),
        })
    }

    fn log(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 500) as u32;
        let from = params.get("from").and_then(Value::as_str);
        // ScopePicker excludes the selected base's history. Accept only this
        // bounded range form in addition to the existing commit-id cursor.
        if from.is_some_and(|from| !valid_object_id(from) && !from.strip_suffix("..HEAD").is_some_and(valid_ref_name)) {
            return Err(RpcError::invalid("from is a commit id or a base branch followed by ..HEAD"));
        }
        if self.head_commit(&repo).is_none() && from.is_none() {
            return Ok(json!({ "repo": repo.name, "commits": [] }));
        }
        let mut commits = crate::git::log_commits(&repo.dir, from, limit).map_err(git_error)?;
        for commit in &mut commits {
            truncate_text(&mut commit.body, MAX_BODY_BYTES);
        }
        Ok(json!({ "repo": repo.name, "commits": commits }))
    }

    fn branches(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let branches = crate::git::list_branches(&repo.dir).map_err(git_error)?;
        Ok(json!({
            "repo": repo.name,
            "branches": branches,
            "current": self.current_branch(&repo),
            "defaultBranch": crate::git::default_branch(&repo.dir),
        }))
    }

    // ---- local writes ----------------------------------------------------

    fn checkout(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let branch = required_str(params, "branch")?;
        if !valid_ref_name(branch) {
            return Err(RpcError::invalid("invalid branch name"));
        }
        let create = params.get("create").and_then(Value::as_bool).unwrap_or(false);
        let from = optional_ref(params, "from")?;
        match (create, from) {
            (true, Some(from)) => self.git(&repo, &["checkout", "-b", branch, from, "--"])?,
            (true, None) => self.git(&repo, &["checkout", "-b", branch, "--"])?,
            (false, _) => self.git(&repo, &["checkout", branch, "--"])?,
        };
        Ok(json!({ "repo": repo.name, "branch": branch }))
    }

    fn paths(&self, params: &Value, prefix: &[&str]) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let paths = Self::path_list(params)?;
        let mut args: Vec<&str> = prefix.to_vec();
        args.extend(paths.iter().map(String::as_str));
        self.git(&repo, &args)?;
        Ok(json!({ "repo": repo.name, "paths": paths }))
    }

    fn unstage(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let paths = Self::path_list(params)?;
        // Before the first commit there is no HEAD to restore from.
        let mut args = if self.head_commit(&repo).is_some() { vec!["restore", "--staged", "--"] } else { vec!["rm", "--cached", "-r", "-q", "--"] };
        args.extend(paths.iter().map(String::as_str));
        self.git(&repo, &args)?;
        Ok(json!({ "repo": repo.name, "paths": paths }))
    }

    fn commit(&self, params: &Value, guarded: bool) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let expected = match (optional_ref(params, "expectedBranch")?, params.get("expectedHead")) {
            (None, None) if !guarded => None,
            (Some(branch), Some(Value::String(head))) if valid_object_id(head) => Some((branch, head.as_str())),
            _ => return Err(RpcError::invalid("expectedBranch and expectedHead are required together")),
        };
        let message = required_str(params, "message")?;
        if message.trim().is_empty() || message.len() > 64 * 1024 {
            return Err(RpcError::invalid("a commit message is required"));
        }
        let author: Author = params
            .get("author")
            .cloned()
            .ok_or_else(|| RpcError::invalid("author ({ name, email }) is required: commits carry the person's identity, not the workspace's"))
            .and_then(|author| serde_json::from_value(author).map_err(|error| RpcError::invalid(format!("author: {error}"))))?;
        author.check()?;
        let (name, email) = (author.name.trim(), author.email.trim());
        let staged_only = params.get("staged").and_then(Value::as_bool) == Some(true);
        let paths = match params.get("paths") {
            Some(Value::Null) | None => None,
            Some(_) => Some(Self::path_list(params)?),
        };
        if let Some((branch, head)) = expected {
            if staged_only || paths.is_some() {
                return Err(RpcError::invalid("A guarded branch commit includes all changes."));
            }
            return self.commit_to_branch(&repo, branch, head, message, name, email);
        }
        match &paths {
            Some(paths) => {
                let mut args = vec!["add", "-A", "--"];
                args.extend(paths.iter().map(String::as_str));
                self.git(&repo, &args)?;
            }
            None if !staged_only => {
                self.git(&repo, &["add", "-A", "--", "."])?;
            }
            None => {}
        }
        let staged = self.git(&repo, &["diff", "--cached", "--name-only", "-z", "--"])?;
        if staged.is_empty() {
            return Err(RpcError::invalid("nothing to commit"));
        }
        let env = [
            ("GIT_AUTHOR_NAME", name),
            ("GIT_AUTHOR_EMAIL", email),
            ("GIT_COMMITTER_NAME", name),
            ("GIT_COMMITTER_EMAIL", email),
        ];
        let user_name = format!("user.name={name}");
        let user_email = format!("user.email={email}");
        let mut args = vec!["-c", &user_name, "-c", &user_email, "commit", "--quiet", "-m", message];
        if let Some(paths) = &paths {
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }
        self.git_timed(&repo, &args, LOCAL_TIMEOUT, &env)?;
        let commit = self.head_commit(&repo);
        let branch = self.current_branch(&repo);
        Ok(json!({
            "repo": repo.name,
            "commit": commit,
            "branch": branch,
            "author": { "name": name, "email": email },
        }))
    }

    /// Prepare with Git's ordinary commit machinery and hooks against a private
    /// copy of the branch refs. Only the confirmed real ref can receive the commit,
    /// via a compare-and-swap against the head the caller confirmed.
    fn commit_to_branch(&self, repo: &Repo, branch: &str, head: &str, message: &str, name: &str, email: &str) -> Result<Value, RpcError> {
        let reference = format!("refs/heads/{branch}");
        let check_checkout = || {
            let current = self.git(repo, &["symbolic-ref", "--quiet", "HEAD"]).ok();
            if current.as_deref().map(str::trim) != Some(reference.as_str()) || self.local_head(repo, branch)? != head {
                return Err(RpcError::new("conflict", "The checkout changed before the commit. Refresh and try again."));
            }
            if crate::git::operation_in_progress(&repo.dir).map_err(git_error)?.is_some() {
                return Err(RpcError::new("conflict", "Finish the Git operation before committing and pushing."));
            }
            Ok(())
        };
        let path = |args: &[&str]| self.git(repo, args).map(|out| PathBuf::from(crate::git::path_line(&out)));
        let git_dir = path(&["rev-parse", "--absolute-git-dir"])?;
        let index = path(&["rev-parse", "--path-format=absolute", "--git-path", "index"])?;
        let objects = path(&["rev-parse", "--path-format=absolute", "--git-path", "objects"])?;
        let mut lock_path = index.as_os_str().to_owned();
        lock_path.push(".lock");
        std::fs::OpenOptions::new().write(true).create_new(true).open(&lock_path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                RpcError::new("busy", "Another Git operation is using the worktree index. Try again shortly.")
            } else {
                RpcError::internal(error)
            }
        })?;
        let lock = tempfile::TempPath::try_from_path(lock_path).map_err(RpcError::internal)?;
        check_checkout()?;

        let mut scratch = tempfile::Builder::new();
        scratch.prefix("terminalx-branch-commit-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            scratch.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let scratch = scratch.tempdir().map_err(RpcError::internal)?;
        let private = scratch.path().join("repo");
        std::fs::create_dir(&private).map_err(RpcError::internal)?;
        let staged = private.join("index");
        if index.exists() {
            std::fs::copy(&index, &staged).map_err(RpcError::internal)?;
            // Expand the split index while Git can still find its shared part.
            let mut command = Self::repo_command(repo, true);
            command.env("GIT_INDEX_FILE", &staged).args(["update-index", "--no-split-index"]);
            let result = run_bounded(command, LOCAL_TIMEOUT).map_err(RpcError::internal)?;
            if !result.ok {
                return Err(failure_error("prepare commit index", &result.text(), Failure::Other));
            }
        }
        let object_format = self.git(repo, &["rev-parse", "--show-object-format"])?;
        let object_format = match object_format.trim() {
            "sha1" => "sha1",
            "sha256" => "sha256",
            _ => return Err(RpcError::internal("Unsupported Git object format")),
        };
        let refs = self.git(repo, &["for-each-ref", "--sort=refname", "--format=%(objectname) %(refname)"])?;
        std::fs::write(private.join("packed-refs"), refs).map_err(RpcError::internal)?;
        let private_ref = private.join(&reference);
        std::fs::create_dir_all(private_ref.parent().expect("a branch ref has a parent")).map_err(RpcError::internal)?;
        std::fs::write(private_ref, format!("{head}\n")).map_err(RpcError::internal)?;
        std::fs::write(private.join("HEAD"), format!("ref: {reference}\n")).map_err(RpcError::internal)?;
        let include_worktree = self.git(repo, &["config", "--local", "--no-includes", "--bool", "--get", "extensions.worktreeConfig"])
            .is_ok_and(|value| value.trim() == "true");
        snapshot_commit_config(|| Self::repo_command(repo, true), scratch.path(), object_format, include_worktree)?;
        // Name the work tree in the private repository's own config file (Git
        // reads core.worktree there without includes), not in GIT_WORK_TREE:
        // Git exports that to hooks as `.`, and a hook that runs Git from a
        // subdirectory would take the subdirectory for the work tree.
        let top = path(&["rev-parse", "--show-toplevel"])?;
        add_private_config(&repo.dir, &private.join("config"), "core.worktree", &top, "prepare branch commit config")?;

        let add_config = |file: &Path, key: &str, value: &Path| add_private_config(&repo.dir, file, key, value, "prepare branch commit config");
        let sparse_config = git_dir.join("info/sparse-checkout");
        if sparse_config.is_file() {
            std::fs::create_dir_all(private.join("info")).map_err(RpcError::internal)?;
            std::fs::copy(sparse_config, private.join("info/sparse-checkout")).map_err(RpcError::internal)?;
        }

        let mut command_config = std::ffi::OsString::from("include.path=");
        command_config.push(scratch.path().join("config.command"));

        let run = |args: &[&str]| {
            let mut command = Self::repo_command(repo, false);
            command.env("GIT_DIR", &private).env_remove("GIT_COMMON_DIR").env_remove("GIT_WORK_TREE")
                .env("GIT_OBJECT_DIRECTORY", &objects).env("GIT_INDEX_FILE", &staged)
                .env("GIT_CONFIG_SYSTEM", scratch.path().join("config.system"))
                .env("GIT_CONFIG_GLOBAL", scratch.path().join("config.global"))
                .env_remove("GIT_CONFIG_COUNT").env_remove("GIT_CONFIG_PARAMETERS")
                .env("GIT_AUTHOR_NAME", name).env("GIT_AUTHOR_EMAIL", email)
                .env("GIT_COMMITTER_NAME", name).env("GIT_COMMITTER_EMAIL", email)
                .arg("-c").arg(&command_config)
                .args(["-c", "core.bare=false", "-c", "core.splitIndex=false",
                "-c", &format!("user.name={name}"), "-c", &format!("user.email={email}")]).args(args);
            let result = run_bounded(command, LOCAL_TIMEOUT).map_err(RpcError::internal)?;
            if !result.ok {
                return Err(failure_error("prepare branch commit", &result.text(), Failure::Other));
            }
            Ok(result.stdout)
        };
        // Keep configured hooks in their original scope. If the private Git
        // directory changes hook resolution (including the default hooks
        // directory), pin the real path in the private repository's config.
        let hooks_args = ["rev-parse", "--path-format=absolute", "--git-path", "hooks"];
        let hooks = path(&hooks_args)?;
        let private_hooks = run(&hooks_args)?;
        if Path::new(private_hooks.strip_suffix('\n').unwrap_or(&private_hooks)) != hooks {
            let hooks_config = scratch.path().join("hooks.config");
            add_config(&hooks_config, "core.hooksPath", &hooks)?;
            let scoped_config = private.join(if include_worktree { "config.worktree" } else { "config" });
            // A second include loads after the original config. Writing
            // core.hooksPath directly could place it before the snapshot include.
            add_config(&scoped_config, "include.path", &hooks_config)?;
        }
        run(&["add", "-A", "--", "."])?;
        if run(&["diff", "--cached", "--name-only", "-z", "--"])?.is_empty() {
            return Err(RpcError::invalid("nothing to commit"));
        }
        run(&["commit", "--quiet", "-m", message])?;
        let output = run(&["rev-parse", "--verify", &reference])?;
        let commit = output.trim();
        if commit == head || run(&["rev-parse", &format!("{commit}^1")])?.trim() != head {
            return Err(RpcError::new("conflict", "The prepared commit no longer matches the confirmed branch and head."));
        }
        check_checkout()?;
        std::fs::copy(&staged, &lock).map_err(RpcError::internal)?;
        self.git(repo, &["update-ref", "--no-deref", "-m", "commit: TerminalX", &reference, commit, head])?;
        lock.persist(&index).map_err(|error| RpcError::internal(format!("Committed on {branch}, but could not update the worktree index: {error}")))?;
        Ok(json!({ "repo": repo.name, "commit": commit, "branch": branch, "author": { "name": name, "email": email } }))
    }

    // ---- the remote ------------------------------------------------------

    fn fetch(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        self.git_timed(&repo, &["fetch", "--prune", "origin"], NETWORK_TIMEOUT, &[])?;
        let (ahead, behind) = crate::git::upstream_counts(&repo.dir);
        Ok(json!({ "repo": repo.name, "ahead": ahead, "behind": behind }))
    }

    fn pull(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let output = self.git_timed(&repo, &["pull", "--ff-only", "--no-rebase"], NETWORK_TIMEOUT, &[])?;
        Ok(json!({ "repo": repo.name, "output": output, "head": self.head_commit(&repo) }))
    }

    /// The commit `origin` has for `branch`: `Some(None)` when it has no
    /// such branch, `Err` when it could not be asked.
    fn remote_head(&self, repo: &Repo, branch: &str, timeout: Duration) -> Result<Option<String>, RpcError> {
        self.remote_head_at(repo, "origin", branch, timeout)
    }

    fn remote_head_at(&self, repo: &Repo, remote: &str, branch: &str, timeout: Duration) -> Result<Option<String>, RpcError> {
        let reference = format!("refs/heads/{branch}");
        let out = self.git_timed(repo, &["ls-remote", "--", remote, &reference], timeout, &[])?;
        Ok(out
            .lines()
            .find_map(|line| line.split_once('\t').filter(|(_, name)| *name == reference).map(|(sha, _)| sha.to_string())))
    }

    fn local_head(&self, repo: &Repo, branch: &str) -> Result<String, RpcError> {
        self.git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")])
            .map(|sha| sha.trim().to_string())
            .map_err(|_| RpcError::not_found(format!("there is no local branch {branch}")))
    }

    /// Point `branch` at `origin/<branch>` once the remote has it.
    fn track(&self, repo: &Repo, branch: &str, verify: impl Fn() -> Result<(), RpcError>) -> Result<(), RpcError> {
        let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
        verify()?;
        let _ = self.git_timed(repo, &["fetch", "--no-tags", "origin", &refspec], NETWORK_TIMEOUT, &[]);
        verify()?;
        let _ = self.git(repo, &["branch", &format!("--set-upstream-to=origin/{branch}"), branch]);
        Ok(())
    }

    fn push(&self, params: &Value) -> Result<Value, RpcError> {
        self.push_with(params, |repo, branch, head| {
            let source = if params.get("head").is_some() { head.to_owned() } else { format!("refs/heads/{branch}") };
            self.push_ref(repo, branch, &source)
        })
    }

    fn push_ref(&self, repo: &Repo, branch: &str, source: &str) -> Result<Ran, RpcError> {
        let refspec = format!("{source}:refs/heads/{branch}");
        self.run_git(repo, &["push", "--porcelain", "origin", &refspec], NETWORK_TIMEOUT, &[])
    }

    fn push_with(&self, params: &Value, push: impl FnOnce(&Repo, &str, &str) -> Result<Ran, RpcError>) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let branch = match optional_ref(params, "branch")? {
            Some(branch) => branch.to_string(),
            None => self.current_branch(&repo).ok_or_else(|| RpcError::invalid("HEAD is detached; name a branch to push"))?,
        };
        let local = self.local_head(&repo, &branch)?;
        if let Some(head) = params.get("head") {
            let head = head.as_str().filter(|head| valid_object_id(head)).ok_or_else(|| RpcError::invalid("head is a commit id"))?;
            if head != local {
                return Err(RpcError::new("conflict", "The branch moved before the push. Refresh and try again."));
            }
        }
        self.push_branch(&repo, &branch, &local, push, || Ok(()))
    }

    fn push_branch(
        &self, repo: &Repo, branch: &str, local: &str,
        push: impl FnOnce(&Repo, &str, &str) -> Result<Ran, RpcError>,
        verify: impl Fn() -> Result<(), RpcError>,
    ) -> Result<Value, RpcError> {
        let answer = |pushed: bool, reconciled: bool| {
            json!({ "repo": repo.name, "branch": branch, "head": local, "pushed": pushed, "reconciled": reconciled })
        };
        let track = || self.track(repo, branch, &verify);
        // A resend, or a retry after an answer that never arrived: ask first.
        if self.remote_head(repo, branch, NETWORK_TIMEOUT)?.as_deref() == Some(local) {
            track()?;
            return Ok(answer(false, true));
        }
        verify()?;
        let ran = push(repo, branch, local)?;
        if ran.ok {
            track()?;
            return Ok(answer(true, false));
        }
        let text = ran.text();
        let failure = classify(&text, ran.timed_out);
        if matches!(failure, Failure::Network | Failure::Other) {
            // It may have landed before the connection went.
            if let Ok(Some(remote)) = self.remote_head(repo, branch, NETWORK_TIMEOUT) {
                if remote == local {
                    track()?;
                    return Ok(answer(true, true));
                }
            }
        }
        Err(match failure {
            Failure::Conflict => RpcError::new(
                "conflict",
                format!("push {branch}: the remote branch has commits this one does not; pull (or fetch and merge) first: {text}"),
            ),
            other => failure_error(&format!("push {branch}"), &text, other),
        })
    }

    // ---- pull requests ---------------------------------------------------

    fn gh(&self, repo: &Repo, args: &[&str], timeout: Duration) -> Result<String, RpcError> {
        let ran = self.gh_output(repo, args, timeout)?;
        if ran.ok { return Ok(ran.stdout); }
        let text = ran.text();
        Err(failure_error(&format!("gh {}", args.iter().take(2).copied().collect::<Vec<_>>().join(" ")), &text, classify(&text, ran.timed_out)))
    }

    fn gh_output(&self, repo: &Repo, args: &[&str], timeout: Duration) -> Result<Ran, RpcError> {
        let bin = self
            .gh
            .clone()
            .or_else(|| crate::binpath::resolve("gh"))
            .ok_or_else(|| RpcError::new("unavailable", "the GitHub CLI is not installed in this workspace"))?;
        // The tests' stand-in for `gh` is a POSIX script, which Windows can't start itself.
        #[cfg(all(test, windows))]
        let mut command = if bin.extension().is_none() {
            let mut through_sh = Command::new(crate::binpath::posix_sh().expect("Git for Windows' sh"));
            through_sh.arg(&bin);
            through_sh
        } else {
            Command::new(bin)
        };
        #[cfg(not(all(test, windows)))]
        let mut command = Command::new(bin);
        // In the verified checkout, so the Git that gh runs finds that
        // checkout's remotes (see BoundCheckout).
        match &repo.bound {
            #[cfg(unix)]
            Some(bound) => run_in_directory(&mut command, &bound.top),
            _ => { command.current_dir(&repo.dir); }
        }
        command
            .args(args)
            .env("PATH", crate::binpath::login_path())
            .env("GH_PROMPT_DISABLED", "1")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env("NO_COLOR", "1");
        run_network(command, timeout, Network::Github)
    }

    fn panel_pr(&self, repo: &Repo, pr: &mut crate::github::PullRequest) {
        crate::github::enrich_panel_pr(pr, |args| {
            let ran = self.gh_output(repo, args, NETWORK_TIMEOUT).map_err(|error| anyhow::anyhow!("{}", error.message))?;
            if ran.timed_out { anyhow::bail!("GitHub did not answer within {} seconds.", NETWORK_TIMEOUT.as_secs()); }
            Ok(crate::github::GhOutput { success: ran.ok, stdout: ran.stdout, stderr: ran.stderr })
        });
    }

    fn list_prs(&self, repo: &Repo, branch: &str, state: &str, timeout: Duration, github_repo: Option<&str>) -> Result<Vec<crate::github::PullRequest>, RpcError> {
        let fields = format!("{},isCrossRepository", crate::github::FIELDS);
        let mut args = vec!["pr", "list", "--head", branch, "--state", state, "--json", &fields, "--limit", "100"];
        if let Some(github_repo) = github_repo { args.extend(["--repo", github_repo]); }
        let out = self.gh(repo, &args, timeout)?;
        let value: Value = serde_json::from_str(&out).map_err(|error| RpcError::new("git_failed", format!("gh pr list: {error}")))?;
        let mut prs: Vec<_> = value.as_array().map(|prs| own_prs(prs).map(crate::github::parse_pr).collect()).unwrap_or_default();
        prs.sort_by(|a, b| (b.state == "OPEN").cmp(&(a.state == "OPEN")).then(b.number.cmp(&a.number)));
        Ok(prs)
    }

    fn branch_param(&self, repo: &Repo, params: &Value) -> Result<String, RpcError> {
        match optional_ref(params, "branch")? {
            Some(branch) => Ok(branch.to_string()),
            None => self.current_branch(repo).ok_or_else(|| RpcError::invalid("HEAD is detached; name a branch")),
        }
    }

    fn project_session(&self, session: &str) -> Result<crate::store::index::SessionEntry, RpcError> {
        let entry = crate::store::index::get(session).map_err(|_| RpcError::not_found("session not found"))?;
        // The runtime may host more than one workspace. Never expose another
        // workspace's journal or pipeline evidence through this connection.
        // Match WorkspaceRpc::workspace_sessions exactly: a checkout location
        // does not grant visibility into its owning project.
        if !super::session_target::owns_project(&self.root, &entry.project_path) {
            return Err(RpcError::not_found("session is not in this workspace"));
        }
        Ok(entry)
    }

    fn pr_creation_checkout(&self, session: &str, repo: &Repo) -> Result<CheckoutIdentity, RpcError> {
        let refused = || RpcError::new("conflict", "Select this session's checkout before creating a pull request.");
        let entry = self.project_session(session)?;
        let path = repo.dir.canonical().map_err(|_| refused())?;
        let authorized = super::machine::session_checkout(&self.root, &self.files, &entry, || self.project_has_git())
            .and_then(|(_, name)| name);
        if authorized.as_deref() != Some(repo.name.as_str()) || !crate::git::is_own_worktree(&path) {
            return Err(refused());
        }
        let git_dir = self.git(repo, &["rev-parse", "--absolute-git-dir"]).map_err(|_| refused())?;
        let git_dir = Path::new(crate::git::path_line(&git_dir)).canonical().map_err(|_| refused())?;
        let directory = directory_identity(&path).map_err(|_| refused())?;
        let admin = directory_identity(&git_dir).map_err(|_| refused())?;
        Ok(CheckoutIdentity { path, git_dir, directory, admin })
    }

    fn pr_associations(&self, params: &Value, url_targets: bool) -> Result<Value, RpcError> {
        let session = self.project_session(required_str(params, "sessionId")?)?;
        let associations = crate::pr_associations::for_session(&session.id, vec![])
            .map_err(|error| RpcError::new("internal_error", error.to_string()))?;
        let mut response = self.locate_pr_associations(&session, associations, url_targets);
        if self.project {
            response["branchPrLinks"] = json!(true);
            let pending = pending_pr_creations(|entries| (entries.iter().filter(|entry| entry.session == session.id)
                .map(|entry| entry.url.clone()).collect::<Vec<_>>(), false))?;
            if !pending.is_empty() {
                response["pendingCreation"] = json!(true);
                // What `git.prReconcileCreation` takes, once the PR has merged or closed.
                response["pendingCreationUrls"] = json!(pending);
            }
        }
        Ok(response)
    }

    fn checkout_contains(root: &Path, cwd: &Path) -> bool {
        cwd == root || (cwd.starts_with(root)
            && crate::git::run(cwd, &["rev-parse", "--show-toplevel"]).ok()
                .and_then(|top| Path::new(crate::git::path_line(&top)).canonical().ok()).as_deref() == Some(root))
    }

    /// A prior branch may have contained the directory the link saved.
    /// Walk back only through missing paths and verify the surviving directory.
    fn existing_link_directory(cwd: &Path) -> Option<(PathBuf, bool)> {
        for ancestor in cwd.ancestors() {
            match ancestor.canonical() {
                Ok(path) if path.is_dir() => return Some((path, ancestor != cwd)),
                Ok(_) => {}
                Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => {}
                Err(_) => return None,
            }
        }
        None
    }

    fn pr_link_branch(&self, params: &Value) -> Result<Value, RpcError> {
        if !self.project {
            return Err(RpcError::forbidden("Branch PR linking is only available on paired machines."));
        }
        let session = self.project_session(required_str(params, "sessionId")?)?;
        let repo = self.repo(params)?;
        let repo_root = repo.dir.canonical().map_err(RpcError::internal)?;
        let matches_checkout = match Path::new(&session.cwd).canonical() {
            Ok(cwd) => Self::checkout_contains(&repo_root, &cwd),
            Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => {
                session.checkout_root().and_then(|root| Path::new(root).canonical().ok()).as_ref() == Some(&repo_root)
            }
            Err(_) => false,
        };
        if session.worktree_removed || !matches_checkout {
            return Err(RpcError::invalid("Select the session's checkout to link its pull request."));
        }
        let requested = crate::pr_associations::identity(required_str(params, "url")?)
            .map_err(|_| RpcError::invalid("Expected a pull request URL."))?;
        let branch = required_str(params, "branch")?;
        let checkout_matches = || self.current_branch(&repo).as_deref() == Some(branch);
        if !checkout_matches() {
            return Err(RpcError::invalid("The session's checkout is no longer on the pull request branch."));
        }
        let found = self.list_prs(&repo, branch, "open", NETWORK_TIMEOUT, None)?.into_iter().find(|pr| {
            pr.state == "OPEN" && pr.head == branch
                && crate::pr_associations::identity(&pr.url).is_ok_and(|url| url == requested)
        });
        if found.is_none() || !checkout_matches() {
            return Err(RpcError::not_found("GitHub did not verify an open pull request on the session's branch."));
        }
        crate::pr_associations::link_local(&session.id, &repo_root, &requested, branch).map_err(RpcError::internal)?;
        Ok(json!({ "sessionAssociated": true }))
    }

    fn pr_unlink(&self, params: &Value) -> Result<Value, RpcError> {
        if !self.project {
            return Err(RpcError::forbidden("PR unlinking is only available on paired machines."));
        }
        let session = self.project_session(required_str(params, "sessionId")?)?;
        crate::pr_associations::unlink(&session.id, required_str(params, "url")?).map_err(RpcError::internal)?;
        Ok(json!({}))
    }

    fn linked_pr_checkout<'a>(session: &crate::store::index::SessionEntry, cwd: &str, checkouts: &[(&'a String, PathBuf)]) -> Option<&'a String> {
        let (path, missing) = Self::existing_link_directory(Path::new(cwd))?;
        let (name, root) = checkouts.iter().filter(|(_, root)| path.starts_with(root))
            .max_by_key(|(_, root)| root.components().count())?;
        // A vanished worktree must never resolve to the enclosing project's checkout.
        if missing && (session.worktree_removed || match session.checkout_root() {
            Some(saved) => Path::new(saved).canonical().ok().as_ref() != Some(root),
            None => name.as_str() == "." && (session.worktree_name.is_some() || cwd != session.cwd),
        }) {
            return None;
        }
        Self::checkout_contains(root, &path).then_some(*name)
    }

    fn locate_pr_associations(&self, session: &crate::store::index::SessionEntry, associations: Vec<crate::pr_associations::Association>, url_targets: bool) -> Value {
        use crate::pr_associations::Scope;

        if associations.is_empty() {
            return json!({ "associations": [] });
        }
        let names = if self.project { self.project_repositories() } else { self.repositories().0 };
        let can_locate = |association: &crate::pr_associations::Association| {
            url_targets || association.url.starts_with("https://github.com/") || (self.project && association.linked)
        };
        let linked_checkouts = if self.project && associations.iter().any(|association| association.linked) {
            names.iter().filter_map(|name| Some((name, self.dir(name).canonical().ok()?))).collect()
        } else {
            Vec::new()
        };
        let selected: Vec<_> = associations.iter().map(|association| match &association.scope {
            Scope::Local { cwd } if self.project && association.linked => {
                Self::linked_pr_checkout(session, cwd, &linked_checkouts)
            }
            Scope::Local { cwd } if can_locate(association) => names.iter().find(|name| self.dir(name) == Path::new(cwd)),
            _ => None,
        }).collect();

        // Give recorded checkouts their own budget before scanning fallbacks.
        // Several histories can point at the same checkout, so resolve it once.
        let mut recorded = std::collections::HashSet::new();
        let recorded: Vec<_> = selected.iter().flatten().copied().filter(|name| recorded.insert(*name)).collect();
        const BATCH_SIZE: usize = 8;
        let batch_count = u32::try_from(recorded.len().div_ceil(BATCH_SIZE)).unwrap_or(u32::MAX).max(1);
        let batch_timeout = (2 * PR_LOCATOR_TIMEOUT) / batch_count;
        let mut identities = std::collections::HashMap::new();
        for batch in recorded.chunks(BATCH_SIZE) {
            // Reserve time for every batch, including when an earlier host stalls.
            let deadline = Instant::now() + batch_timeout;
            std::thread::scope(|scope| {
                let jobs: Vec<_> = batch.iter().map(|&name| {
                    (name, scope.spawn(crate::github_process::queued(move || self.pr_locator_identity(name, deadline))))
                }).collect();
                // An unanswered recorded probe can still be retried under the fallback budget.
                for (name, task) in jobs {
                    if let Ok(Some(identity)) = task.join() {
                        identities.insert(name.clone(), Some(identity));
                    }
                }
            });
        }
        let deadline = Instant::now() + PR_LOCATOR_TIMEOUT;
        let mut matches = |name: &str, repository: &str| {
            identities.entry(name.to_owned()).or_insert_with(|| self.pr_locator_identity(name, deadline)).as_deref() == Some(repository)
        };
        json!({ "associations": associations.into_iter().zip(selected).map(|(association, selected)| {
            let repo = association.url.rsplit_once("/pull/").and_then(|(repository, _)| {
                if !can_locate(&association) { return None; }
                let selected = selected.filter(|name| matches(name, repository));
                if self.project && association.linked { return selected; }
                selected.or_else(|| {
                    // Journal and pipeline records may only know the project root.
                    // Keep the association even if no available checkout matches.
                    let limit = if self.project { MAX_PROJECT_REPOSITORIES } else { names.len() };
                    names.iter().take(limit).find(|name| matches(name, repository))
                })
            }).map(|name| {
                // Older desktop clients pass this value back as an opaque repo
                // string. Bind their numeric actions to this specific PR.
                if self.project && !url_targets {
                    format!("{LEGACY_PR_REPO_PREFIX}{}", json!([name, association.url]))
                } else {
                    name.clone()
                }
            });
            json!({ "url": association.url, "number": association.number, "head": association.head, "repo": repo, "linked": association.linked })
        }).collect::<Vec<_>>() })
    }

    fn pr_locator_identity(&self, name: &str, deadline: Instant) -> Option<String> {
        if Instant::now() >= deadline {
            return None;
        }
        let repo = self.machine_repo(name)?;
        self.default_pr_repository(&repo, deadline.saturating_duration_since(Instant::now())).ok()
    }

    fn pr_conversation(&self, method: &str, params: &Value) -> Result<Value, RpcError> {
        use crate::github::conversation::{self, Action};
        // Cloud gh uses an organisation App installation token, never the
        // caller's personal identity. It must not satisfy required reviews.
        let action = if method == "git.prConversationAction" {
            let action = serde_json::from_value(params["action"].clone()).map_err(|_| RpcError::invalid("Invalid PR action"))?;
            if matches!(action, Action::Approve { .. }) {
                return Err(RpcError::forbidden("Approve from GitHub with your personal account. Cloud workspaces cannot approve as the organisation App."));
            }
            if matches!(action, Action::RequestChanges { .. }) {
                return Err(RpcError::forbidden("Ask for changes on GitHub with your personal account. Cloud workspaces cannot review as the organisation App."));
            }
            Some(action)
        } else { None };
        let repo = self.repo(params)?;
        let target = Target::new(required_str(params, "url")?).map_err(|error| RpcError::invalid(error.to_string()))?;
        if action.is_some() {
            target.require_exact_cli_host().map_err(|error| RpcError::invalid(error.to_string()))?;
        }
        self.require_pr_repository(&repo, &target.repository_url())?;
        let run = |args: &[&str]| self.gh(&repo, args, NETWORK_TIMEOUT).map_err(|error| anyhow::anyhow!("{}", error.message));
        match method {
            "git.prConversation" => conversation::read_with(&target, run).map(|value| json!(value)),
            "git.prReviewerSearch" => conversation::search_with(&target, required_str(params, "query")?, run).map(|value| json!(value)),
            _ => {
                conversation::update_with(&target, action.ok_or_else(|| RpcError::invalid("Invalid PR action"))?, run).map(|value| json!(value))
            }
        }.map_err(RpcError::internal)
    }

    fn pr_landed(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        // Use the runtime's bounded, authenticated Git transport, then the
        // same squash/rebase-aware verifier as local workspace cleanup.
        self.git_timed(&repo, &["fetch", "--prune", "origin"], NETWORK_TIMEOUT, &[])?;
        Ok(json!(crate::landed::check(&repo.dir, &repo.dir, crate::landed::Fetch::JustFetched)))
    }

    fn prs(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        if params.get("number").is_some() || params.get("url").is_some() {
            let mut pr = self.pr_view(&repo, &self.pr_selector(&repo, params)?)?;
            self.panel_pr(&repo, &mut pr);
            return Ok(json!({ "repo": repo.name, "branch": pr.head, "prs": [pr] }));
        }
        let branch = self.branch_param(&repo, params)?;
        let mut prs = self.list_prs(&repo, &branch, "all", NETWORK_TIMEOUT, None)?;
        for pr in &mut prs { self.panel_pr(&repo, pr); }
        Ok(json!({ "repo": repo.name, "branch": branch, "prs": prs }))
    }

    /// The composer's `#` list for a session whose checkout is `dir`
    /// (`composer/5`, #1329): the pull requests a typed number or words
    /// match, read with this workspace's `gh`, as a local tab's list is read
    /// with this computer's (`github::search_prs`).
    pub(super) fn mention_prs(&self, dir: &Path, query: &str) -> Result<Vec<crate::github::PullRequest>, RpcError> {
        let repo = self.mention_repo(dir);
        let refused = std::cell::RefCell::new(None);
        let found = crate::github::search_prs_with(dir, query, |_, args| self.gh_for_mention(&repo, args, &refused));
        found.map_err(|error| refused.take().unwrap_or_else(|| RpcError::new("git_failed", format!("{error:#}"))))
    }

    /// What picking pull request `number` in that list attaches: its context
    /// file, as Markdown (`github::pr_context_with`).
    pub(super) fn mention_pr_context(&self, dir: &Path, number: u64) -> Result<String, RpcError> {
        if number == 0 {
            return Err(RpcError::invalid("number is a pull request number"));
        }
        let repo = self.mention_repo(dir);
        let refused = std::cell::RefCell::new(None);
        let text = crate::github::pr_context_with(dir, number, |_, args| self.gh_for_mention(&repo, args, &refused));
        text.map_err(|error| refused.take().unwrap_or_else(|| RpcError::new("git_failed", format!("{error:#}"))))
    }

    /// The session checkout a mention lookup's `gh` runs in: bound when it is
    /// one of this machine project's checkouts (see BoundCheckout), by path
    /// otherwise (a workspace runtime, or a session in a subfolder).
    fn mention_repo(&self, dir: &Path) -> Repo {
        let unbound = || Repo { name: ".".into(), dir: dir.to_path_buf(), bound: None };
        if !self.project {
            return unbound();
        }
        self.project_repositories().into_iter().find(|name| self.dir(name).canonical().ok().as_deref() == Some(dir))
            .and_then(|name| self.machine_repo(&name))
            .unwrap_or_else(unbound)
    }

    /// One `gh` call of a mention lookup, as the shared `github` code runs
    /// it: its refusal is kept, so the caller answers with the runtime's own
    /// code (`auth_failed`, `unavailable`, the privacy gate's `forbidden`)
    /// rather than a bare message.
    fn gh_for_mention(&self, repo: &Repo, args: &[&str], refused: &std::cell::RefCell<Option<RpcError>>) -> anyhow::Result<String> {
        self.gh(repo, args, NETWORK_TIMEOUT).map_err(|error| {
            let message = anyhow::anyhow!("{}", error.message);
            *refused.borrow_mut() = Some(error);
            message
        })
    }

    fn pr_create(&self, params: &Value, for_session: bool) -> Result<Value, RpcError> {
        if for_session && !self.project {
            return Err(RpcError::invalid("This pull request operation requires a machine session"));
        }
        let repo = self.repo(params)?;
        let session = if for_session || (self.project && params.get("sessionId").is_some()) {
            Some(required_str(params, "sessionId")?)
        } else {
            None
        };
        let pinned_head = if for_session && params.get("pushHead").is_some() {
            let head = required_str(params, "pushHead")?;
            if !valid_object_id(head) { return Err(RpcError::invalid("pushHead is a commit id")); }
            Some(head)
        } else { None };
        let branch = if pinned_head.is_some() {
            optional_ref(params, "branch")?.ok_or_else(|| RpcError::invalid("branch is required"))?.to_owned()
        } else {
            self.branch_param(&repo, params)?
        };
        let checkout = session.map(|session| self.pr_creation_checkout(session, &repo)).transpose()?;
        let _lease = checkout.as_ref().map(|checkout| crate::archive_script::RemovalLease::acquire(&checkout.path))
            .transpose().map_err(|error| RpcError::new("conflict", error.to_string()))?;
        let origin = if self.project {
            Some(self.git(&repo, &["remote", "get-url", "origin"])?.trim().to_owned())
        } else { None };
        let github_repo = origin.as_deref().map(|origin| self.pr_creation_repository(origin)).transpose()?;
        let github_repo = github_repo.as_deref();
        let known_url = |url: &str| github_repo.is_none_or(|name| url.starts_with(&format!("https://{name}/pull/")));
        let verify_identity = || {
            if let Some((session, expected)) = session.zip(checkout.as_ref()) {
                if self.pr_creation_checkout(session, &repo)? != *expected {
                    return Err(RpcError::new("conflict", "The session's checkout was replaced. Refresh and try again."));
                }
            }
            Ok(())
        };
        let verify_checkout = || {
            verify_identity()?;
            if session.is_some() && self.current_branch(&repo).as_deref() != Some(&branch) {
                return Err(RpcError::new("conflict", "The selected branch is no longer checked out in this session. Refresh and try again."));
            }
            Ok(())
        };
        let verify_publish = || {
            verify_checkout()?;
            if let Some(head) = pinned_head {
                if self.head_commit(&repo).as_deref() != Some(head) {
                    return Err(RpcError::new("conflict", "The branch no longer matches the commit shown in the pull request form. Refresh and try again."));
                }
            }
            Ok(())
        };
        let title = required_str(params, "title")?.trim();
        if title.is_empty() || title.len() > 1024 {
            return Err(RpcError::invalid("a title is required"));
        }
        let body = params.get("body").and_then(Value::as_str).unwrap_or("");
        if body.len() > 64 * 1024 {
            return Err(RpcError::invalid("the description is too long"));
        }
        let base = match optional_ref(params, "base")? {
            Some(base) => base.to_string(),
            None => crate::git::default_branch(&repo.dir).ok_or_else(|| RpcError::invalid("name a base branch"))?,
        };
        if base == branch {
            return Err(RpcError::invalid("the base branch is the branch itself"));
        }
        let draft = params.get("draft").and_then(Value::as_bool).unwrap_or(false);
        // Existing git/1 clients rely on Create attaching an open PR. The
        // newer desktop leaves that choice to the explicit link action.
        let legacy_link = match params.get("associateExisting") {
            None => true,
            Some(Value::Bool(value)) => *value,
            Some(_) => return Err(RpcError::invalid("associateExisting must be a boolean")),
        };
        let open = |prs: Vec<crate::github::PullRequest>| prs.into_iter().find(|pr| pr.state == "OPEN");
        let answer = |pr: crate::github::PullRequest, existing: bool, reconciled: bool| {
            let mut value = json!({ "repo": repo.name, "pr": pr, "created": !existing, "existing": existing });
            if let Some(session) = session {
                let identity = crate::pr_associations::identity(&pr.url).map_err(RpcError::internal)?;
                if !known_url(&identity) {
                    return Err(RpcError::new("conflict", "GitHub returned a pull request outside the origin repository."));
                }
                let associated = if existing && !for_session && legacy_link && pr.head == branch && verify_identity().is_ok() {
                    crate::pr_associations::reconcile_existing(session, &repo.dir, &identity, &pr.head)
                        .map_err(RpcError::internal)?
                } else {
                    crate::pr_associations::for_session(session, vec![]).map_err(RpcError::internal)?
                        .iter().any(|row| row.url == identity)
                };
                value["sessionAssociated"] = json!(associated);
            }
            if reconciled {
                value["reconciled"] = json!(true);
            }
            Ok(value)
        };
        // Legacy callers can look up a removable link for another branch of
        // the same checkout. The guarded method requires the live branch.
        if for_session { verify_publish()?; } else { verify_identity()?; }
        let read_created = |url: &str| {
            let unresolved = || RpcError::new("outcome_unknown", format!("GitHub reported {url}, but the pull request could not be verified yet. Try again."));
            if !known_url(url) { return Err(RpcError::new("conflict", "The pull request belongs to a different repository than origin.")); }
            let target = Target::new(url).map_err(|_| unresolved())?;
            target.require_exact_cli_host().map_err(|_| unresolved())?;
            let pr = self.pr_view_reference(&repo, &target.url).map_err(|_| unresolved())?;
            Self::verify_pr_url(&pr, url).map_err(|_| unresolved())?;
            if self.project && pr.head_sha.is_empty() { return Err(unresolved()); }
            Ok(pr)
        };
        let pending = if let Some((session, checkout)) = session.zip(checkout.as_ref()) {
            pending_pr_creations(|entries| (entries.iter().rev().find(|entry|
                entry.session == session && entry.checkout == *checkout && entry.branch == branch && entry.base == base
            ).cloned(), false))?
        } else { None };
        let recovered = if let Some(evidence) = pending {
            let pr = read_created(&evidence.url)?;
            Self::finish_pr_creation(&evidence, &pr, verify_checkout)?;
            Some(pr)
        } else { None };
        let existing = if recovered.is_none() {
            open(self.list_prs(&repo, &branch, "open", NETWORK_TIMEOUT, github_repo)?)
        } else { None };
        if let Some(head) = pinned_head {
            let push = |repo: &Repo, branch: &str, head: &str| {
                // Checked against the configuration copy the push itself reads,
                // so a push URL or rewrite pointing away from the verified origin,
                // written before or after the check, does not get the push. Other
                // transport settings are not checked (see push_to_verified_origin).
                self.push_to_verified_origin(repo, origin.as_deref(), branch, head)
            };
            self.push_branch(&repo, &branch, head, push, verify_publish)?;
            // Confirm the source GitHub reads through origin before relying
            // on the successful push.
            self.verify_pr_remote_head(&repo, origin.as_deref(), &branch, head)?;
        }
        if let Some(pr) = recovered {
            return answer(pr, false, true);
        }
        // A branch match can locate a PR, but only a successful create URL or
        // existing session evidence establishes ownership.
        if let Some(existing) = existing {
            return answer(existing, true, false);
        }
        verify_publish()?;
        let local = if let Some(head) = pinned_head {
            head.to_owned()
        } else {
            let local = self.local_head(&repo, &branch)?;
            self.verify_pr_remote_head(&repo, origin.as_deref(), &branch, &local)?;
            local
        };
        let mut args = vec!["pr", "create", "--title", title, "--body", body, "--base", &base, "--head", &branch];
        if draft {
            args.push("--draft");
        }
        if let Some(github_repo) = github_repo { args.extend(["--repo", github_repo]); }
        verify_publish()?;
        let reported = match self.gh(&repo, &args, NETWORK_TIMEOUT) {
            Ok(url) => url,
            Err(error) => return match self.list_prs(&repo, &branch, "open", NETWORK_TIMEOUT, github_repo).map(open) {
                Ok(Some(pr)) => answer(pr, true, true),
                _ => Err(error),
            },
        };
        let url = crate::pr_associations::identity(reported.trim())
            .map_err(|_| RpcError::new("outcome_unknown", "GitHub did not return a valid URL for the new pull request."))?;
        if !known_url(&url) { return Err(RpcError::new("conflict", "GitHub returned a pull request outside the origin repository.")); }
        let evidence = session.zip(checkout.as_ref()).filter(|_| verify_checkout().is_ok()).map(|(session, checkout)| PendingPrCreation {
            session: session.into(), checkout: checkout.clone(), branch: branch.clone(), base, head: local, url: url.clone(),
        });
        if let Some(evidence) = &evidence {
            pending_pr_creations(|entries| {
                entries.retain(|entry| entry.session != evidence.session || entry.url != evidence.url);
                entries.push(evidence.clone());
                ((), true)
            })?;
        }
        let pr = read_created(&url)?;
        if let Some(evidence) = &evidence {
            Self::finish_pr_creation(evidence, &pr, verify_checkout)?;
        }
        answer(pr, false, false)
    }

    fn pr_creation_repository(&self, origin: &str) -> Result<String, RpcError> {
        #[cfg(test)]
        if let Some(fixture) = self.github_origin_fixture.as_ref().filter(|_| Path::new(origin).is_absolute()) {
            return Ok(fixture.clone());
        }
        github_repository_from_origin(origin).ok_or_else(|| RpcError::invalid("Choose a GitHub origin repository before creating a pull request."))
    }

    /// Every URL `git push origin` would write to, after `pushurl`,
    /// `pushInsteadOf` and `insteadOf`, must be the one verified fetch origin.
    ///
    /// Git rereads its configuration in every process, so a check in one
    /// process does not bind a later `git push`. Copy the configuration once
    /// (system, global, checkout and command scopes, as a guarded commit does)
    /// into a private Git directory that shares the checkout's objects, resolve
    /// the push destination from that copy, and push from it. A push URL or URL
    /// rewrite written to any live configuration file after the copy cannot
    /// redirect the push; a change before the copy fails the destination check.
    ///
    /// The checkout's pre-push hook runs in the checkout itself (`git hook
    /// run`, fed what `git push` would feed it), not against the private copy,
    /// so hooks such as Git LFS see the real repository; the private push then
    /// runs no hook files (an empty `core.hooksPath`, `--no-verify`); hooks
    /// defined in configuration (`hook.<name>.*`, newer Git) are not turned
    /// off. A Git without `git hook run --to-stdin` (before 2.40) pushes as
    /// long as the checkout has no executable pre-push hook file, and is
    /// refused before anything is sent when it has one.
    ///
    /// Submodules are never pushed from here, whatever `push.recurseSubmodules`
    /// or `submodule.recurse` say: each would go out through the submodule's
    /// own live configuration, which nothing checked. Where the configuration
    /// asks for submodule pushes, Git instead checks locally, as `git push
    /// --recurse-submodules=check` does, the commits origin does not have
    /// yet: the push is refused when one points at a submodule commit Git
    /// finds on no submodule remote. A submodule that is not initialised, or a
    /// submodule commit Git cannot find, is not checked; nothing is pushed
    /// for it either way.
    ///
    /// What this deliberately does not bind: only the destination URL is
    /// checked. Settings people set on purpose for keys and proxies, which
    /// the copy carries over unchecked, still decide how the bytes travel
    /// while that URL is origin: `core.sshCommand`, `core.gitProxy`,
    /// `http.proxy`, `remote.origin.receivepack`, SSH host aliases and
    /// inherited `GIT_SSH*` variables. The copy lives in an owner-only
    /// temporary directory that another process of the same user could still
    /// rewrite (such a process can already do anything this runtime can), and
    /// hooks and credential helpers (programs the configuration names) run as
    /// before. A hook runs before the push, so it sees the repository as it
    /// was then.
    fn push_to_verified_origin(&self, repo: &Repo, origin: Option<&str>, branch: &str, head: &str) -> Result<Ran, RpcError> {
        let origin = origin.ok_or_else(|| RpcError::invalid("Choose a GitHub origin repository before creating a pull request."))?;
        let path = |args: &[&str]| self.git(repo, args).map(|out| PathBuf::from(crate::git::path_line(&out)));
        let objects = path(&["rev-parse", "--path-format=absolute", "--git-path", "objects"])?;
        let shallow = path(&["rev-parse", "--path-format=absolute", "--git-path", "shallow"])?;
        let object_format = match self.git(repo, &["rev-parse", "--show-object-format"])?.trim() {
            "sha1" => "sha1",
            "sha256" => "sha256",
            _ => return Err(RpcError::internal("Unsupported Git object format")),
        };
        let include_worktree = self.git(repo, &["config", "--local", "--no-includes", "--bool", "--get", "extensions.worktreeConfig"])
            .is_ok_and(|value| value.trim() == "true");

        let mut scratch = tempfile::Builder::new();
        scratch.prefix("terminalx-pr-push-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            scratch.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let scratch = scratch.tempdir().map_err(RpcError::internal)?;
        let private = scratch.path().join("repo");
        std::fs::create_dir_all(private.join("refs")).map_err(RpcError::internal)?;
        std::fs::write(private.join("HEAD"), format!("ref: refs/heads/{branch}\n")).map_err(RpcError::internal)?;
        // Origin's remote-tracking refs, so the submodule check below looks
        // only at the commits origin does not have yet (`--not
        // --remotes=origin`), as an ordinary `git push` does, not the whole
        // history. The copy shares the checkout's objects.
        let tracking = self.git(repo, &["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/origin/"])?;
        let packed: String = tracking.lines()
            .filter(|line| line.split_once(' ').is_some_and(|(id, name)| !id.is_empty() && name.starts_with("refs/remotes/origin/")))
            .map(|line| format!("{line}\n"))
            .collect();
        std::fs::write(private.join("packed-refs"), packed).map_err(RpcError::internal)?;
        if shallow.is_file() {
            std::fs::copy(&shallow, private.join("shallow")).map_err(RpcError::internal)?;
        }
        let no_hooks = scratch.path().join("no-hooks");
        std::fs::create_dir(&no_hooks).map_err(RpcError::internal)?;
        snapshot_commit_config(|| Self::repo_command(repo, true), scratch.path(), object_format, include_worktree)?;

        let mut command_config = std::ffi::OsString::from("include.path=");
        command_config.push(scratch.path().join("config.command"));
        let mut hooks_config = std::ffi::OsString::from("core.hooksPath=");
        hooks_config.push(&no_hooks);
        let command = |args: &[&str]| {
            let mut command = Self::repo_command(repo, false);
            command.env("GIT_DIR", &private).env_remove("GIT_COMMON_DIR").env_remove("GIT_WORK_TREE")
                .env("GIT_OBJECT_DIRECTORY", &objects)
                .env("GIT_CONFIG_SYSTEM", scratch.path().join("config.system"))
                .env("GIT_CONFIG_GLOBAL", scratch.path().join("config.global"))
                .env_remove("GIT_CONFIG").env_remove("GIT_CONFIG_COUNT").env_remove("GIT_CONFIG_PARAMETERS")
                // No hook file runs against the private copy (reference-transaction
                // included); pre-push runs in the checkout below.
                .arg("-c").arg(&command_config).arg("-c").arg(&hooks_config).args(args);
            command
        };
        let urls = run_bounded(command(&["remote", "get-url", "--push", "--all", "origin"]), LOCAL_TIMEOUT).map_err(RpcError::internal)?;
        if !urls.ok {
            return Err(failure_error("prepare push", &urls.text(), Failure::Other));
        }
        let urls: Vec<_> = urls.stdout.lines().filter(|url| !url.is_empty()).collect();
        if urls != [origin] {
            return Err(RpcError::new(
                "conflict",
                "Git would push this branch somewhere other than the verified origin. Check the repository's push URL and URL rewrites.",
            ));
        }
        self.barrier("transmit");

        // What `git push` feeds pre-push: local ref, local object, remote ref,
        // remote object (zeros for a new branch).
        let reference = format!("refs/heads/{branch}");
        let advertised = run_network(command(&["ls-remote", "--", "origin", &reference]), NETWORK_TIMEOUT, Network::Git)?;
        if !advertised.ok {
            return Ok(advertised);
        }
        let remote = advertised.stdout.lines()
            .find_map(|line| line.split_once('\t').filter(|(_, name)| *name == reference).map(|(sha, _)| sha.to_owned()))
            .unwrap_or_else(|| "0".repeat(head.len()));
        let updates = scratch.path().join("pre-push-updates");
        std::fs::write(&updates, format!("{head} {head} {reference} {remote}\n")).map_err(RpcError::internal)?;
        let mut to_stdin = std::ffi::OsString::from("--to-stdin=");
        to_stdin.push(&updates);
        let hook = |name: &str| {
            let mut command = Self::repo_command(repo, false);
            command.args(["hook", "run", "--ignore-missing"]).arg(&to_stdin).args([name, "--", "origin", origin]);
            command
        };
        // Run pre-push itself; no probe with an invented hook name, which
        // newer Git refuses as an unknown hook event.
        let ran = if self.git_without_hook_run() {
            Ran { ok: false, stdout: String::new(), stderr: "git: 'hook' is not a git command. See 'git --help'.".into(), timed_out: false }
        } else {
            run_network(hook("pre-push"), NETWORK_TIMEOUT, Network::Git)?
        };
        if ran.timed_out {
            return Ok(ran);
        }
        if !ran.ok {
            // Git before 2.36 has no `git hook`, and before 2.40 no
            // `--to-stdin`. Such a Git knows only hook files, so with none
            // there is nothing to run and the push goes ahead as on main.
            let unsupported = ran.stderr.contains("'hook' is not a git command") || ran.stderr.contains("unknown option `to-stdin");
            if !unsupported {
                let mut declined = ran;
                declined.stderr.push_str("\nerror: the pre-push hook declined the push");
                return Ok(declined);
            }
            if self.has_pre_push_hook(repo)? {
                return Err(RpcError::new(
                    "git_failed",
                    "This Git cannot run the repository's pre-push hook for a verified push (it needs `git hook run --to-stdin`, Git 2.40 or later). Update Git and try again; nothing was pushed.",
                ));
            }
        }

        // Submodules are never pushed from here: each would go out through
        // its own live, unchecked configuration. Where the configuration asks
        // for submodule pushes, Git only checks that the commits sent point at
        // submodule commits already on a submodule remote.
        let recurse = if self.recurses_into_submodules(command)? { "--recurse-submodules=check" } else { "--recurse-submodules=no" };
        let refspec = format!("{head}:{reference}");
        let pushed = run_network(command(&["push", "--porcelain", "--no-verify", recurse, "origin", &refspec]), NETWORK_TIMEOUT, Network::Git)?;
        if !pushed.ok && recurse.ends_with("check") && pushed.stderr.contains("not be found on any remote") {
            return Err(RpcError::new(
                "conflict",
                "The commits this push would send point at submodule commits that are not on a submodule remote, and a verified push does not push submodules. Push them from the submodule first; nothing was pushed.",
            ));
        }
        Ok(pushed)
    }

    /// Whether `git push` would recurse into submodules with this
    /// configuration: `push.recurseSubmodules` set to anything but off, or
    /// unset with `submodule.recurse` on.
    fn recurses_into_submodules(&self, command: impl Fn(&[&str]) -> Command) -> Result<bool, RpcError> {
        let read = |args: &[&str]| -> Result<Option<String>, RpcError> {
            let ran = run_bounded(command(args), LOCAL_TIMEOUT).map_err(RpcError::internal)?;
            match (ran.ok, ran.stdout.trim()) {
                (true, value) => Ok(Some(value.to_ascii_lowercase())),
                // Exit 1: not set.
                (false, _) if !ran.timed_out && ran.stderr.trim().is_empty() => Ok(None),
                (false, _) => Err(failure_error("prepare push", &ran.text(), Failure::Other)),
            }
        };
        if let Some(value) = read(&["config", "--get", "push.recurseSubmodules"])? {
            return Ok(!matches!(value.as_str(), "no" | "false" | "off" | "0" | ""));
        }
        Ok(read(&["config", "--bool", "--get", "submodule.recurse"])?.as_deref() == Some("true"))
    }

    /// Whether the checkout has a pre-push hook file Git would run: in
    /// `core.hooksPath` or the default hooks directory, and executable.
    fn has_pre_push_hook(&self, repo: &Repo) -> Result<bool, RpcError> {
        let hook = self.git(repo, &["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"])?;
        let hook = Path::new(crate::git::path_line(&hook));
        let Ok(metadata) = std::fs::metadata(hook) else { return Ok(false) };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            Ok(metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
        }
        #[cfg(not(unix))]
        Ok(metadata.is_file())
    }

    /// Tests stand in for a Git that predates `git hook run --to-stdin`.
    #[cfg(test)]
    fn git_without_hook_run(&self) -> bool {
        self.git_without_hook_run
    }

    #[cfg(not(test))]
    fn git_without_hook_run(&self) -> bool {
        false
    }

    fn verify_pr_remote_head(&self, repo: &Repo, origin: Option<&str>, branch: &str, head: &str) -> Result<(), RpcError> {
        if let Some(origin) = origin {
            let effective = self.git(repo, &["ls-remote", "--get-url", "--", origin])?;
            if effective.trim() != origin {
                return Err(RpcError::new("conflict", "Git rewrote the verified origin URL. Check the repository's remote configuration."));
            }
        }
        if self.remote_head_at(repo, origin.unwrap_or("origin"), branch, NETWORK_TIMEOUT)?.as_deref() != Some(head) {
            return Err(RpcError::new("unpushed", format!("push {branch} first: the remote does not have its latest commit")));
        }
        Ok(())
    }

    fn finish_pr_creation(evidence: &PendingPrCreation, pr: &crate::github::PullRequest, verify_checkout: impl Fn() -> Result<(), RpcError>) -> Result<(), RpcError> {
        let PendingPrCreation { session, checkout, url, branch, base, head } = evidence;
        let matches = pr.head == *branch && pr.base == *base && pr.head_sha == *head;
        if matches {
            if verify_checkout().is_err() { return Ok(()); }
            crate::pr_associations::record_local(session, &checkout.path, url, branch)
                .map_err(|error| RpcError::internal(format!("Pull request #{} is open, but could not be saved to the session: {error}", pr.number)))?;
        }
        if matches || matches!(pr.state.as_str(), "CLOSED" | "MERGED") {
            pending_pr_creations(|entries| {
                let count = entries.len();
                entries.retain(|entry| &entry.session != session || &entry.url != url);
                ((), entries.len() != count)
            })?;
        }
        if !matches {
            return Err(RpcError::new("conflict", format!("GitHub opened {url} with a different head, base, or commit.")));
        }
        Ok(())
    }

    /// `git.prReconcileCreation`: settle a create whose readback never
    /// completed, by its URL alone. The original session, its Create form and
    /// the topic branch may all be gone by now (the PR merged and GitHub
    /// deleted the branch), so nothing here depends on them. The record must
    /// belong to one of this project's checkouts (its Git directory is under
    /// the project's), the URL must be a pull request of the project's origin
    /// repository, and GitHub must report it merged or closed. An open PR,
    /// or one GitHub cannot answer for, keeps the record and with it the
    /// cleanup guard.
    fn pr_reconcile_creation(&self, params: &Value) -> Result<Value, RpcError> {
        if !self.project || !self.project_has_git() {
            return Err(RpcError::invalid("Pending pull request creations are only recorded on a paired machine's project."));
        }
        let url = crate::pr_associations::identity(required_str(params, "url")?)
            .map_err(|_| RpcError::invalid("Give the pull request's URL."))?;
        let repo = self.machine_repo(".").ok_or_else(|| RpcError::not_found("this project's checkout is not a Git repository of its own"))?;
        let common = self.git(&repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
        let common = Path::new(crate::git::path_line(&common)).canonical().map_err(RpcError::internal)?;
        let owned = |entry: &PendingPrCreation| entry.url == url && entry.checkout.git_dir.starts_with(&common);
        let evidence = pending_pr_creations(|entries| (entries.iter().filter(|entry| owned(entry)).cloned().collect::<Vec<_>>(), false))?;
        if evidence.is_empty() {
            // Nothing of this project waits on it: already reconciled, or never ours.
            return Ok(json!({ "url": url, "cleared": 0 }));
        }
        let origin = self.git(&repo, &["remote", "get-url", "origin"])?;
        let github_repo = self.pr_creation_repository(origin.trim())?;
        if !url.starts_with(&format!("https://{github_repo}/pull/")) {
            return Err(RpcError::new("conflict", "The pull request belongs to a different repository than this project's origin."));
        }
        let unresolved = || RpcError::new("outcome_unknown", format!("GitHub could not confirm {url} yet, so this workspace stays protected. Try again."));
        let target = Target::new(&url).map_err(|_| unresolved())?;
        target.require_exact_cli_host().map_err(|_| unresolved())?;
        let pr = self.pr_view_reference(&repo, &target.url).map_err(|_| unresolved())?;
        Self::verify_pr_url(&pr, &url).map_err(|_| unresolved())?;
        if !matches!(pr.state.as_str(), "MERGED" | "CLOSED") {
            return Err(RpcError::new("conflict", format!("Pull request #{} is still open. Merge or close it before removing its workspace.", pr.number))
                .with_data(json!({ "url": url, "state": pr.state })));
        }
        // Where the session and its exact checkout survive and GitHub shows
        // the very head, base and commit that were created, keep the PR on
        // the session, as a completed retry would have.
        for entry in &evidence {
            let matches = pr.head == entry.branch && pr.base == entry.base && pr.head_sha == entry.head;
            if matches && self.project_session(&entry.session).is_ok() && Self::same_checkout(&entry.checkout) {
                crate::pr_associations::record_local(&entry.session, &entry.checkout.path, &url, &entry.branch)
                    .map_err(|error| RpcError::internal(format!("Pull request #{} could not be saved to its session: {error}", pr.number)))?;
            }
        }
        let cleared = pending_pr_creations(|entries| {
            let count = entries.len();
            entries.retain(|entry| !owned(entry));
            (count - entries.len(), entries.len() != count)
        })?;
        Ok(json!({ "url": url, "state": pr.state, "cleared": cleared }))
    }

    /// Whether the recorded checkout is still the very directory it was.
    fn same_checkout(checkout: &CheckoutIdentity) -> bool {
        let Ok(path) = checkout.path.canonical() else { return false };
        let git_dir = crate::git::run(&path, &["rev-parse", "--absolute-git-dir"]).ok()
            .and_then(|dir| Path::new(crate::git::path_line(&dir)).canonical().ok());
        path == checkout.path && git_dir.as_deref() == Some(checkout.git_dir.as_path())
            && directory_identity(&path).ok() == Some(checkout.directory)
            && directory_identity(&checkout.git_dir).ok() == Some(checkout.admin)
    }

    fn pr_number(params: &Value) -> Result<String, RpcError> {
        params
            .get("number")
            .and_then(Value::as_u64)
            .filter(|number| *number > 0)
            .map(|number| number.to_string())
            .ok_or_else(|| RpcError::invalid("number is required"))
    }

    fn verify_pr_url(pr: &crate::github::PullRequest, url: &str) -> Result<(), RpcError> {
        if !crate::pr_associations::identity(&pr.url).is_ok_and(|found| found == url) {
            return Err(RpcError::not_found("GitHub returned a different pull request for this checkout."));
        }
        Ok(())
    }

    fn default_pr_repository(&self, repo: &Repo, timeout: Duration) -> Result<String, RpcError> {
        let info = self.gh(repo, &["repo", "view", "--json", "url"], timeout)?;
        let info: Value = serde_json::from_str(&info).map_err(RpcError::internal)?;
        let url = info["url"].as_str().ok_or_else(|| RpcError::invalid("GitHub did not return a repository URL."))?;
        let target = crate::github::conversation::Target::new(&format!("{}/pull/1", url.trim_end_matches('/')))
            .map_err(|error| RpcError::invalid(error.to_string()))?;
        Ok(target.repository_url())
    }

    fn require_pr_repository(&self, repo: &Repo, expected: &str) -> Result<(), RpcError> {
        if self.default_pr_repository(repo, NETWORK_TIMEOUT)? != expected {
            return Err(RpcError::invalid("The pull request belongs to another repository."));
        }
        Ok(())
    }

    fn pr_selector(&self, repo: &Repo, params: &Value) -> Result<String, RpcError> {
        if params.get("url").is_none() {
            return Self::pr_number(params);
        }
        let target = crate::github::conversation::Target::new(required_str(params, "url")?).map_err(|error| RpcError::invalid(error.to_string()))?;
        target.require_exact_cli_host().map_err(|error| RpcError::invalid(error.to_string()))?;
        if params.get("number").is_some() && Self::pr_number(params)? != target.number {
            return Err(RpcError::invalid("Pull request number does not match its URL."));
        }
        self.require_pr_repository(repo, &target.repository_url())?;
        Ok(target.url)
    }

    fn pr_view(&self, repo: &Repo, selector: &str) -> Result<crate::github::PullRequest, RpcError> {
        let number = selector.rsplit('/').next().unwrap_or(selector);
        let pr = self.pr_view_reference(repo, number)?;
        if selector.starts_with("https://") {
            Self::verify_pr_url(&pr, selector)?;
        }
        Ok(pr)
    }

    fn pr_view_reference(&self, repo: &Repo, reference: &str) -> Result<crate::github::PullRequest, RpcError> {
        let out = self.gh(repo, &["pr", "view", reference, "--json", crate::github::FIELDS], NETWORK_TIMEOUT)?;
        let value: Value = serde_json::from_str(&out).map_err(|error| RpcError::new("git_failed", format!("gh pr view: {error}")))?;
        Ok(crate::github::parse_pr(&value))
    }

    fn verified_pr(&self, repo: &Repo, url: &str) -> Result<(Target, String, crate::github::PullRequest), RpcError> {
        let target = Target::new(url).map_err(RpcError::internal)?;
        let fields = format!("id,{}", crate::github::FIELDS);
        let out = self.gh(repo, &["pr", "view", &target.number, "--json", &fields], NETWORK_TIMEOUT)?;
        let value: Value = serde_json::from_str(&out).map_err(RpcError::internal)?;
        let pr = crate::github::parse_pr(&value);
        Self::verify_pr_url(&pr, url)?;
        let id = target.verified_pr_id(&value).map_err(|error| RpcError::invalid(error.to_string()))?.to_owned();
        Ok((target, id, pr))
    }

    fn pr_graphql(&self, repo: &Repo, target: &Target, query: &str, fields: &[String]) -> Result<Value, RpcError> {
        target.graphql(query, fields, |args| self.gh(repo, args, NETWORK_TIMEOUT))
    }

    fn pr_by_id(&self, repo: &Repo, target: &Target, id: &str, fields: &str) -> Result<Value, RpcError> {
        let query = format!("query($id: ID!) {{ node(id: $id) {{ ... on PullRequest {{ id {fields} }} }} }}");
        let reply = self.pr_graphql(repo, target, &query, &[format!("id={id}")])?;
        let pr = &reply["data"]["node"];
        if pr["id"].as_str() != Some(id) {
            return Err(RpcError::invalid("GitHub returned a different pull request."));
        }
        Ok(pr.clone())
    }

    fn ready_verified_pr(&self, repo: &Repo, url: &str) -> Result<Value, RpcError> {
        let (target, id, mut pr) = self.verified_pr(repo, url)?;
        if pr.is_draft {
            const READY: &str = "mutation($id: ID!) { change: markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id isDraft } } }";
            let result = self.pr_graphql(repo, &target, READY, &[format!("id={id}")]);
            let ready = match &result {
                Ok(reply) => {
                    let current = &reply["data"]["change"]["pullRequest"];
                    current["id"].as_str() == Some(&id) && current["isDraft"] == false
                }
                Err(_) => self.pr_by_id(repo, &target, &id, "isDraft").is_ok_and(|current| current["isDraft"] == false),
            };
            if !ready {
                return Err(result.err().unwrap_or_else(|| RpcError::new("outcome_unknown", "GitHub did not confirm this pull request is ready.")));
            }
            pr.is_draft = false;
        }
        Ok(json!({ "repo": repo.name, "pr": pr }))
    }

    fn merge_verified_pr(&self, repo: &Repo, url: &str, method: &str, head: Option<&str>) -> Result<Value, RpcError> {
        let (target, id, mut pr) = self.verified_pr(repo, url)?;
        if head.is_some_and(|head| head != pr.head_sha) {
            return Err(RpcError::new("conflict", "The pull request head changed. Refresh and try again."));
        }
        if pr.state == "MERGED" && method != "queue" {
            return Ok(json!({ "repo": repo.name, "pr": pr }));
        }
        let queue = self.pr_by_id(repo, &target, &id, "state mergeStateStatus isMergeQueueEnabled mergeQueueEntry { position state } autoMergeRequest { enabledAt }")?;
        let queue_required = queue["isMergeQueueEnabled"].as_bool()
            .ok_or_else(|| RpcError::new("outcome_unknown", "GitHub did not confirm whether this branch needs a merge queue."))?;
        let mut fields = vec![format!("id={id}")];
        if let Some(head) = head {
            fields.push(format!("head={head}"));
        }
        if method == "queue" || queue_required {
            crate::github::ensure_queue_enabled(&queue).map_err(|error| RpcError::new("conflict", error.to_string()))?;
            const ENQUEUE: &str = "mutation($id: ID!, $head: GitObjectID) { change: enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) { mergeQueueEntry { position state } } }";
            const AUTO: &str = "mutation($id: ID!, $head: GitObjectID) { change: enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head}) { pullRequest { id autoMergeRequest { enabledAt } } } }";
            pr.merge_queue_enabled = Some(true);
            pr.merge_queue_entry = serde_json::from_value(queue["mergeQueueEntry"].clone()).map_err(RpcError::internal)?;
            pr.auto_merge_enabled = queue["autoMergeRequest"].is_object();
            if pr.merge_queue_entry.is_none() && !pr.auto_merge_enabled {
                if matches!(queue["mergeStateStatus"].as_str(), Some("CLEAN" | "HAS_HOOKS" | "UNSTABLE")) {
                    let reply = self.pr_graphql(repo, &target, ENQUEUE, &fields)?;
                    pr.merge_queue_entry = Some(serde_json::from_value(reply["data"]["change"]["mergeQueueEntry"].clone()).map_err(RpcError::internal)?);
                } else {
                    let reply = self.pr_graphql(repo, &target, AUTO, &fields)?;
                    let current = &reply["data"]["change"]["pullRequest"];
                    if current["id"].as_str() != Some(&id) || !current["autoMergeRequest"].is_object() {
                        return Err(RpcError::new("outcome_unknown", "GitHub did not confirm auto-merge for this pull request."));
                    }
                    pr.auto_merge_enabled = true;
                }
            }
        } else {
            fields.push(format!("method={}", method.to_ascii_uppercase()));
            const MERGE: &str = "mutation($id: ID!, $head: GitObjectID, $method: PullRequestMergeMethod!) { change: mergePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method}) { pullRequest { id state } } }";
            let result = self.pr_graphql(repo, &target, MERGE, &fields);
            let merged = match &result {
                Ok(reply) => {
                    let current = &reply["data"]["change"]["pullRequest"];
                    current["id"].as_str() == Some(&id) && current["state"] == "MERGED"
                }
                Err(_) => self.pr_by_id(repo, &target, &id, "state").is_ok_and(|current| current["state"] == "MERGED"),
            };
            if !merged {
                return Err(result.err().unwrap_or_else(|| RpcError::new("outcome_unknown", "GitHub did not confirm this pull request was merged.")));
            }
            pr.state = "MERGED".into();
        }
        Ok(json!({ "repo": repo.name, "pr": pr }))
    }

    fn pr_ready(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let selector = self.pr_selector(&repo, params)?;
        if selector.starts_with("https://") {
            return self.ready_verified_pr(&repo, &selector);
        }
        let result = self.gh(&repo, &["pr", "ready", &selector], NETWORK_TIMEOUT);
        let pr = self.pr_view(&repo, &selector);
        match (result, pr) {
            (_, Ok(pr)) if !pr.is_draft => Ok(json!({ "repo": repo.name, "pr": pr })),
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error),
            (Ok(_), Ok(_)) => Err(RpcError::new("outcome_unknown", "GitHub still reports a draft")),
        }
    }

    fn pr_merge(&self, params: &Value) -> Result<Value, RpcError> {
        let repo = self.repo(params)?;
        let selector = self.pr_selector(&repo, params)?;
        let method = params.get("method").and_then(Value::as_str).unwrap_or("merge");
        // A merge pinned to the head the person saw: GitHub refuses it once the head has moved.
        let head = match params.get("head") {
            None | Some(Value::Null) => None,
            Some(Value::String(head)) if valid_object_id(head) => Some(head.as_str()),
            _ => return Err(RpcError::invalid("head is a commit id")),
        };
        let flag = match method {
            "merge" => "--merge",
            "squash" => "--squash",
            "rebase" => "--rebase",
            "queue" => "--auto",
            _ => return Err(RpcError::invalid("method is merge, squash, rebase or queue")),
        };
        if selector.starts_with("https://") {
            return self.merge_verified_pr(&repo, &selector, method, head);
        }
        if method == "queue" {
            let pr = self.pr_view(&repo, &selector)?;
            let (host, query) = crate::github::queue_query(&pr.url).map_err(RpcError::internal)?;
            let out = self.gh(&repo, &["api", "graphql", "--hostname", &host, "-f", &query], NETWORK_TIMEOUT)?;
            let queue = crate::github::parse_queue_response(&out).map_err(RpcError::internal)?;
            crate::github::ensure_queue_enabled(&queue).map_err(|error| RpcError::new("conflict", error.to_string()))?;
        }
        let mut args = vec!["pr", "merge", selector.as_str(), flag];
        if let Some(head) = head {
            args.extend(["--match-head-commit", head]);
        }
        let result = self.gh(&repo, &args, NETWORK_TIMEOUT);
        // `gh pr merge` can fail with the merge already through; ask again.
        match (result, self.pr_view(&repo, &selector)) {
            (_, Ok(pr)) if pr.state == "MERGED" => Ok(json!({ "repo": repo.name, "pr": pr })),
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error),
            (Ok(_), Ok(pr)) => Ok(json!({ "repo": repo.name, "pr": pr })),
        }
    }

    // ---- lifecycle.dispositionFacts --------------------------------------

    /// Unpublished work per repository, for the dialog before archive or
    /// delete. Read-only and bounded; a forge that cannot be asked in time is
    /// `openPullRequests: null`, never an error.
    pub fn disposition_repositories(&self) -> Vec<Value> {
        let _request = crate::github_process::scope();
        let (names, _) = self.repositories();
        // Side by side, so the whole answer takes about one repository's budget.
        std::thread::scope(|scope| {
            let running: Vec<_> = names.iter().map(|name| scope.spawn(crate::github_process::queued(move || self.repository_facts(name)))).collect();
            running.into_iter().zip(&names).map(|(handle, name)| handle.join().unwrap_or_else(|_| json!({ "path": name }))).collect()
        })
    }

    fn repository_facts(&self, name: &str) -> Value {
        // Verified and bound on this thread (see BoundCheckout).
        let Some(repo) = self.machine_repo(name) else { return json!({ "path": name }) };
        let deadline = Instant::now() + FACTS_TIMEOUT;
        let left = || deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
        let git = |args: &[&str]| self.run_git(&repo, args, left(), &[]).ok().filter(|ran| ran.ok).map(|ran| ran.stdout);
        let branch = git(&["symbolic-ref", "--short", "-q", "HEAD"]).map(|out| out.trim().to_string()).filter(|out| !out.is_empty());
        let porcelain = git(&["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
        let (dirty, untracked) = match &porcelain {
            Some(out) => {
                let mut dirty = 0u32;
                let mut untracked = 0u32;
                let mut parts = out.split('\0').filter(|part| !part.is_empty());
                while let Some(entry) = parts.next() {
                    dirty += 1;
                    if entry.starts_with("??") {
                        untracked += 1;
                    }
                    if entry.starts_with('R') || entry.starts_with('C') {
                        parts.next();
                    }
                }
                (Some(dirty), Some(untracked))
            }
            None => (None, None),
        };
        let has_upstream = git(&["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).is_some();
        let count = |out: Option<String>| out.and_then(|out| out.trim().parse::<u32>().ok());
        let unpushed = if has_upstream { count(git(&["rev-list", "--count", "@{upstream}..HEAD"])) } else { None };
        // Commits no remote-tracking ref has, whatever the upstream: what a delete would lose.
        let local_only = if git(&["rev-parse", "--verify", "--quiet", "HEAD"]).is_some() {
            count(git(&["rev-list", "--count", "HEAD", "--not", "--remotes"]))
        } else {
            Some(0)
        };
        let open_prs = branch.as_ref().and_then(|branch| {
            let out = self.gh(&repo, &["pr", "list", "--head", branch, "--state", "open", "--json", "number,url,state,isCrossRepository", "--limit", "20"], left()).ok()?;
            let value: Value = serde_json::from_str(&out).ok()?;
            Some(
                own_prs(value.as_array()?)
                    .map(|pr| json!({ "number": pr["number"], "url": pr["url"], "state": pr["state"].as_str().unwrap_or("OPEN").to_ascii_lowercase() }))
                    .collect::<Vec<_>>(),
            )
        });
        json!({
            "path": name,
            "branch": branch,
            "dirtyFiles": dirty,
            "untrackedFiles": untracked,
            "unpushedCommits": unpushed,
            "hasUpstream": has_upstream,
            "localOnlyCommits": local_only,
            "openPullRequests": open_prs,
        })
    }
}

/// `gh pr list --head` matches the branch name only: a fork's pull request
/// from a branch of the same name is someone else's.
fn own_prs(prs: &[Value]) -> impl Iterator<Item = &Value> {
    prs.iter().filter(|pr| pr["isCrossRepository"].as_bool() != Some(true))
}

/// One entry parsed from `git worktree list --porcelain`.
#[derive(Debug, Clone)]
struct PorcelainWorktree {
    path: PathBuf,
    head: Option<String>,
    branch: Option<String>,
    bare: bool,
    prunable: bool,
}

#[derive(Default)]
struct ConfigProbe {
    /// Any `core.worktree` or `includeIf.*` found in config (or env/test barrier).
    requires_per_worktree_verify: bool,
    /// `extensions.worktreeConfig` is enabled for the repository.
    worktree_config: bool,
}

struct CachedWorkspaceWorktree {
    branch: Option<String>,
    head: Option<String>,
    remote: Option<String>,
    default_branch: Option<String>,
    worktree_config: bool,
}

/// Parse `git worktree list --porcelain` without trimming trailing spaces on
/// `worktree <path>` lines (a checkout directory name may end in a space).
fn parse_worktree_porcelain(output: &str) -> HashMap<PathBuf, PorcelainWorktree> {
    let mut map = HashMap::new();
    let mut current: Option<PorcelainWorktree> = None;

    let finish = |entry: Option<PorcelainWorktree>, map: &mut HashMap<PathBuf, PorcelainWorktree>| {
        if let Some(mut wt) = entry {
            wt.path = crate::paths::canonicalize(&wt.path).unwrap_or(wt.path);
            map.insert(wt.path.clone(), wt);
        }
    };

    for line in output.lines() {
        if line.is_empty() {
            finish(current.take(), &mut map);
            continue;
        }
        if let Some(path) = line.strip_prefix("worktree ") {
            finish(current.take(), &mut map);
            current = Some(PorcelainWorktree {
                path: PathBuf::from(path),
                head: None,
                branch: None,
                bare: false,
                prunable: false,
            });
        } else if let Some(wt) = current.as_mut() {
            if let Some(sha) = line.strip_prefix("HEAD ") {
                let sha = sha.trim();
                // An unborn branch prints an all-zero OID; `head_commit` returns `None`.
                if !sha.is_empty() && !sha.bytes().all(|b| b == b'0') {
                    wt.head = Some(sha.to_string());
                }
            } else if let Some(reference) = line.strip_prefix("branch ") {
                let short = reference.strip_prefix("refs/heads/").unwrap_or(reference);
                if !short.is_empty() {
                    wt.branch = Some(short.to_string());
                }
            } else if line == "bare" {
                wt.bare = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                wt.prunable = true;
            }
        }
    }
    finish(current, &mut map);
    map
}

/// Whether `dir` has a per-worktree `config.worktree` file (or an unexpected
/// `.git` layout that warrants falling back to per-worktree verification).
fn worktree_has_local_config(dir: &Path) -> bool {
    let dot_git = dir.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&dot_git) else {
        return true;
    };
    let git_dir = if meta.is_dir() {
        dot_git
    } else if meta.is_file() {
        let Ok(text) = std::fs::read_to_string(&dot_git) else {
            return true;
        };
        let Some(target) = text.trim_end_matches(['\r', '\n']).strip_prefix("gitdir: ") else {
            return true;
        };
        let target = Path::new(target);
        if target.is_absolute() {
            target.to_path_buf()
        } else {
            dir.join(target)
        }
    } else {
        return true;
    };
    std::fs::symlink_metadata(git_dir.join("config.worktree")).is_ok()
}

fn git_error(error: anyhow::Error) -> RpcError {
    let text = format!("{error:#}");
    failure_error("git", &text, classify(&text, false))
}

#[cfg(test)]
#[path = "git_tests.rs"]
mod tests;

#[cfg(test)]
mod fast_list_tests {
    use super::*;
    use std::time::Instant;

    fn run_git_ok(cwd: &Path, args: &[&str]) {
        let out = git_command(cwd).args(args).output().unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn setup_worktree_repo(linked_count: usize) -> (tempfile::TempDir, PathBuf, WorkspaceGit) {
        let dir = tempfile::tempdir().unwrap();
        let base = crate::paths::canonicalize(dir.path()).unwrap();
        let remote = base.join("origin.git");
        std::fs::create_dir(&remote).unwrap();
        run_git_ok(&remote, &["init", "--bare", "-q", "-b", "main"]);

        let root = base.join("repo");
        run_git_ok(&base, &["clone", "-q", remote.to_str().unwrap(), root.to_str().unwrap()]);
        run_git_ok(&root, &["config", "user.name", "Bench"]);
        run_git_ok(&root, &["config", "user.email", "bench@example.com"]);
        std::fs::write(root.join("README.md"), "hello\n").unwrap();
        run_git_ok(&root, &["add", "README.md"]);
        run_git_ok(&root, &["commit", "-qm", "init"]);
        run_git_ok(&root, &["push", "-q", "-u", "origin", "main"]);

        let wt_parent = base.join("wts");
        std::fs::create_dir(&wt_parent).unwrap();
        for i in 0..linked_count {
            let wt = wt_parent.join(format!("wt-{i:03}"));
            if i % 5 == 4 {
                run_git_ok(&root, &["worktree", "add", "-q", "--detach", "--no-checkout", wt.to_str().unwrap()]);
            } else {
                let branch = format!("feat/{i:03}");
                run_git_ok(&root, &["worktree", "add", "-q", "-b", &branch, "--no-checkout", wt.to_str().unwrap()]);
            }
        }

        let files = Arc::new(WorkspaceFiles::for_machine_project(root.clone()));
        let git = WorkspaceGit::for_project(root.clone(), files);
        (dir, base, git)
    }

    #[test]
    fn workspace_git_list_matches_exact_facts_with_o1_spawns_across_worktrees_and_edge_cases() {
        let _home = crate::store::temp_home();
        let (_dir, base, git) = setup_worktree_repo(12);

        // Add a locked worktree and a worktree whose name ends in a space (has one, where no name can end so).
        let locked = base.join("wts/locked");
        run_git_ok(&git.root, &["worktree", "add", "-q", "-b", "locked-branch", "--no-checkout", locked.to_str().unwrap()]);
        run_git_ok(&git.root, &["worktree", "lock", locked.to_str().unwrap()]);
        let trailing_space = base.join(if cfg!(windows) { "wts/topic space" } else { "wts/topic " });
        // As paths: Windows takes both slashes for the same.
        let names = |repo: &Value, path: &Path| repo["repo"].as_str().is_some_and(|name| Path::new(name) == path);
        run_git_ok(&git.root, &["worktree", "add", "-q", "-b", "topic-space", "--no-checkout", trailing_space.to_str().unwrap()]);

        RUN_BOUNDED_CALLS.with(|c| c.set(0));
        let listed = git.list(&json!({}));
        let spawns = RUN_BOUNDED_CALLS.with(|c| c.get());
        // O(1) bounded commands regardless of the 15 repositories (root verify,
        // worktree list --porcelain, config probe, shared default branch).
        assert!(spawns <= 6, "expected O(1) run_bounded calls for 15 repos, got {spawns}");

        let repos = listed["repositories"].as_array().unwrap();
        assert_eq!(repos.len(), 15);
        assert_eq!(listed["truncated"], false);
        for entry in repos {
            let name = entry["repo"].as_str().unwrap();
            let dir = git.dir(name);
            let expected = WorkspaceGit::repository_info_fallback(name, &dir);
            assert_eq!(entry, &expected, "mismatch for repo {name}");
        }
        assert!(repos.iter().any(|r| r["branch"].is_null() && r["head"].is_string()), "detached worktree represented");
        assert!(repos.iter().any(|r| names(r, &trailing_space)), "trailing-space worktree listed");
        assert!(repos.iter().any(|r| names(r, &locked) && r["branch"] == "locked-branch"), "locked worktree listed");

        // Redirected worktree via `extensions.worktreeConfig` + `core.worktree` is excluded.
        let other = base.join("other-dir");
        std::fs::create_dir(&other).unwrap();
        run_git_ok(&git.root, &["config", "extensions.worktreeConfig", "true"]);
        run_git_ok(&locked, &["config", "--worktree", "core.worktree", other.to_str().unwrap()]);
        let after_redirect = git.list(&json!({}));
        let after_repos = after_redirect["repositories"].as_array().unwrap();
        assert_eq!(after_repos.len(), 14);
        assert!(after_repos.iter().all(|r| !names(r, &locked)), "redirected worktree must be excluded");
        let (listed_names, _) = git.listed_project_repositories(None);
        assert!(listed_names.iter().all(|n| Path::new(n) != locked));
    }

    #[test]
    fn workspace_git_list_handles_unborn_branch_custom_default_and_nested_workspace_repos() {
        let _home = crate::store::temp_home();

        // 1. Unborn branch (fresh repo with 0 commits).
        let unborn_dir = tempfile::tempdir().unwrap();
        let unborn_root = crate::paths::canonicalize(unborn_dir.path()).unwrap();
        run_git_ok(&unborn_root, &["init", "-q", "-b", "main"]);
        let files = Arc::new(WorkspaceFiles::for_machine_project(unborn_root.clone()));
        let git = WorkspaceGit::for_project(unborn_root.clone(), files);
        let listed = git.list(&json!({}));
        let repos = listed["repositories"].as_array().unwrap();
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0]["branch"], "main");
        assert_eq!(repos[0]["head"], Value::Null);
        assert_eq!(repos[0]["defaultBranch"], "main");
        assert_eq!(repos[0], WorkspaceGit::repository_info_fallback(".", &unborn_root));

        // 2. Repo with no origin/HEAD, no main, no master: defaultBranch falls back per worktree.
        let custom_dir = tempfile::tempdir().unwrap();
        let custom_base = crate::paths::canonicalize(custom_dir.path()).unwrap();
        let custom_root = custom_base.join("custom");
        std::fs::create_dir(&custom_root).unwrap();
        run_git_ok(&custom_root, &["init", "-q", "-b", "develop"]);
        run_git_ok(&custom_root, &["config", "user.name", "Test"]);
        run_git_ok(&custom_root, &["config", "user.email", "test@example.com"]);
        std::fs::write(custom_root.join("f.txt"), "x\n").unwrap();
        run_git_ok(&custom_root, &["add", "f.txt"]);
        run_git_ok(&custom_root, &["commit", "-qm", "init"]);
        let wt_feat = custom_base.join("wt-feat");
        let wt_detach = custom_base.join("wt-detach");
        run_git_ok(&custom_root, &["worktree", "add", "-q", "-b", "feature/a", wt_feat.to_str().unwrap()]);
        run_git_ok(&custom_root, &["worktree", "add", "-q", "--detach", wt_detach.to_str().unwrap()]);
        let files = Arc::new(WorkspaceFiles::for_machine_project(custom_root.clone()));
        let git = WorkspaceGit::for_project(custom_root.clone(), files);
        let listed = git.list(&json!({}));
        for entry in listed["repositories"].as_array().unwrap() {
            let name = entry["repo"].as_str().unwrap();
            assert_eq!(entry, &WorkspaceGit::repository_info_fallback(name, &git.dir(name)), "custom default mismatch for {name}");
        }

        // 3. Cloud workspace (`project: false`) with nested independent repo + linked worktree.
        let ws_dir = tempfile::tempdir().unwrap();
        let ws_root = crate::paths::canonicalize(ws_dir.path()).unwrap();
        run_git_ok(&ws_root, &["init", "-q", "-b", "main"]);
        run_git_ok(&ws_root, &["config", "user.name", "Test"]);
        run_git_ok(&ws_root, &["config", "user.email", "test@example.com"]);
        std::fs::write(ws_root.join("root.txt"), "root\n").unwrap();
        run_git_ok(&ws_root, &["add", "root.txt"]);
        run_git_ok(&ws_root, &["commit", "-qm", "root init"]);
        run_git_ok(&ws_root, &["remote", "add", "origin", "https://example.com/org/root.git"]);
        let nested = ws_root.join("nested-service");
        std::fs::create_dir(&nested).unwrap();
        run_git_ok(&nested, &["init", "-q", "-b", "trunk"]);
        run_git_ok(&nested, &["config", "user.name", "Test"]);
        run_git_ok(&nested, &["config", "user.email", "test@example.com"]);
        std::fs::write(nested.join("svc.txt"), "svc\n").unwrap();
        run_git_ok(&nested, &["add", "svc.txt"]);
        run_git_ok(&nested, &["commit", "-qm", "svc init"]);
        run_git_ok(&nested, &["remote", "add", "origin", "https://example.com/org/service.git"]);
        let own_wt = ".raccoon/worktrees/feat-1";
        run_git_ok(&ws_root, &["worktree", "add", "-q", "-b", "feat-1", own_wt]);

        let files = Arc::new(WorkspaceFiles::new(ws_root.clone()));
        let git = WorkspaceGit::new(ws_root.clone(), files);
        let listed = git.list(&json!({ "preferredRepo": own_wt }));
        let repos = listed["repositories"].as_array().unwrap();
        assert_eq!(repos.len(), 3);
        for entry in repos {
            let name = entry["repo"].as_str().unwrap();
            assert_eq!(entry, &WorkspaceGit::repository_info_fallback(name, &git.dir(name)), "workspace repo mismatch for {name}");
        }
    }

    #[test]
    fn run_bounded_with_stdout_has_no_sleep_floor_and_enforces_timeouts() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(dir.path()).unwrap();
        run_git_ok(&root, &["init", "-q"]);

        // The old way looked every 10 ms whether a command had ended, so none took less. The fastest of ten is compared
        // with the fastest of the same command run plainly, in turns: a busy computer makes single calls slow, and hardly
        // all of them. Where the plain call takes 4 ms or less, as on Linux in CI, such a pause is always found.
        let mut times = Vec::with_capacity(10);
        let mut plain = Vec::with_capacity(10);
        for _ in 0..10 {
            let t0 = Instant::now();
            assert!(git_command(&root).args(["rev-parse", "--is-inside-work-tree"]).output().unwrap().status.success());
            plain.push(t0.elapsed());
            let mut cmd = git_command(&root);
            cmd.args(["rev-parse", "--is-inside-work-tree"]);
            let t0 = Instant::now();
            let ran = run_bounded(cmd, LOCAL_TIMEOUT).unwrap();
            times.push(t0.elapsed());
            assert!(ran.ok && !ran.timed_out);
            assert_eq!(ran.stdout.trim(), "true");
        }
        let (fastest, plain) = (times.iter().min().unwrap(), *plain.iter().min().unwrap());
        // Not on Windows: a command is tied to a job there before it runs, which the plain call does not do.
        let limit = (plain * 2).max(Duration::from_millis(8));
        assert!(
            cfg!(windows) || *fastest < limit,
            "the fastest git command took {fastest:?}, expected < {limit:?} (run plainly: {plain:?}) without 10 ms sleep floor"
        );

        // Non-zero exit captures stderr and sets ok=false, timed_out=false.
        let mut bad = git_command(&root);
        bad.args(["rev-parse", "--verify", "refs/heads/does-not-exist"]);
        let ran = run_bounded(bad, LOCAL_TIMEOUT).unwrap();
        assert!(!ran.ok && !ran.timed_out);
        assert!(!ran.stderr.is_empty());

        // Hung command is killed cleanly at timeout instead of running to completion.
        #[cfg(unix)]
        {
            let mut slow = Command::new("sh");
            slow.args(["-c", "sleep 5"]);
            let t0 = Instant::now();
            let ran = run_bounded(slow, Duration::from_millis(60)).unwrap();
            let elapsed = t0.elapsed();
            assert!(!ran.ok && ran.timed_out);
            assert!(elapsed < Duration::from_secs(2), "timeout kill took too long: {elapsed:?}");
        }
    }
}
