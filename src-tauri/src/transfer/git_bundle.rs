//! Git bundle + synthetic snapshot commit & secret-filtered folder archive
//! packaging and atomic apply logic for bidirectional workspace transfers.

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{anyhow, bail, ensure, Context, Result};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};

use super::fingerprint::{
    compute_working_tree_fingerprint, verify_target_not_clobbered, WorkingTreeFingerprint,
};
use super::{
    normalize_sha256, sanitize_project_name, validate_transfer_id, TransferKind,
    MAX_TRANSFER_BUNDLE_BYTES,
};

const GIT_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_FOLDER_WALK_DEPTH: usize = 64;
const MAX_EXTRACTED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_EXTRACTED_ENTRIES: usize = 100_000;
const TEMP_REF_PREFIX: &str = "refs/terminalx-transfer";
const TEMP_REF_TIP: &str = "refs/terminalx-transfer/tip";
const TEMP_REF_SNAPSHOT: &str = "refs/terminalx-transfer/snapshot";

/// Serializes creating/removing temporary `refs/terminalx-transfer/{tip,snapshot}`
/// during `pack_git_bundle` so concurrent packs never collide on temporary refs.
static PACK_REF_LOCK: Mutex<()> = Mutex::new(());

/// Returned when a bundle or folder archive exceeds the 50 MiB transfer limit.
#[derive(Debug, thiserror::Error)]
#[error("Unpushed changes exceed the 50 MB transfer limit. Push your branch first, then transfer again.")]
pub struct TransferLimitExceeded;

/// Returned when an incremental bundle's prerequisites are absent on the destination
/// and cannot be fetched from `origin`.
#[derive(Debug, thiserror::Error)]
#[error("Destination repository is missing base commits. Push the branch on the source machine first.")]
pub struct MissingBaseCommits;

/// Returned when the received payload's SHA-256 digest does not match the manifest.
#[derive(Debug, thiserror::Error)]
#[error("Transfer integrity check failed: SHA-256 mismatch.")]
pub struct Sha256Mismatch;

/// Output of `pack_workspace`. Dropping `_temp_dir` automatically removes the temporary bundle/archive file.
pub struct PackedWorkspace {
    pub _temp_dir: tempfile::TempDir,
    pub payload_path: PathBuf,
    pub kind: TransferKind,
    pub project_name: String,
    pub branch: Option<String>,
    pub tip: Option<String>,
    pub snapshot: Option<String>,
    pub remote_url: Option<String>,
    pub has_uncommitted: bool,
    pub total_bytes: u64,
    pub sha256: String,
    pub source_tree_fingerprint: Option<WorkingTreeFingerprint>,
}

/// Parameters for `apply_workspace`.
#[derive(Debug, Clone)]
pub struct ApplyWorkspaceOptions {
    pub transfer_id: String,
    pub kind: TransferKind,
    pub project_name: String,
    pub destination_parent: PathBuf,
    pub target_project_path: Option<PathBuf>,
    pub branch: Option<String>,
    pub tip: Option<String>,
    pub snapshot: Option<String>,
    pub remote_url: Option<String>,
    pub expected_sha256: String,
    pub create_worktree: bool,
    pub expected_target_fingerprint: Option<String>,
    pub force_overwrite: bool,
}

/// Output of `apply_workspace`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyWorkspaceResult {
    pub project_path: String,
    pub project_name: String,
    pub worktree_path: String,
    pub branch: Option<String>,
}

/// Build a strictly non-interactive `git` command scoped to `cwd`.
fn git_command(cwd: &Path) -> Command {
    let mut cmd = crate::git::git();
    cmd.args(crate::git::HOOKS_OFF).current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("SSH_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("GIT_NO_REPLACE_OBJECTS", "1");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_QUARANTINE_PATH",
    ] {
        cmd.env_remove(key);
    }
    cmd
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String> {
    let mut cmd = git_command(cwd);
    cmd.args(args);
    crate::git::output_within(cmd, GIT_TIMEOUT)
        .map_err(|error| anyhow!("git {}: {error}", args.first().copied().unwrap_or("")))
}

fn run_git_with_index(cwd: &Path, index_path: &Path, args: &[&str]) -> Result<String> {
    let mut cmd = git_command(cwd);
    cmd.env("GIT_INDEX_FILE", index_path);
    cmd.args(args);
    crate::git::output_within(cmd, GIT_TIMEOUT)
        .map_err(|error| anyhow!("git {}: {error}", args.first().copied().unwrap_or("")))
}

fn run_git_feeding(cwd: &Path, args: &[&str], stdin: Vec<u8>) -> Result<String> {
    let mut cmd = git_command(cwd);
    cmd.args(args);
    crate::git::output_feeding(cmd, stdin, GIT_TIMEOUT)
        .map_err(|error| anyhow!("git {}: {error}", args.first().copied().unwrap_or("")))
}

fn run_git_with_index_feeding(
    cwd: &Path,
    index_path: &Path,
    args: &[&str],
    stdin: Vec<u8>,
) -> Result<String> {
    let mut cmd = git_command(cwd);
    cmd.env("GIT_INDEX_FILE", index_path);
    cmd.args(args);
    crate::git::output_feeding(cmd, stdin, GIT_TIMEOUT)
        .map_err(|error| anyhow!("git {}: {error}", args.first().copied().unwrap_or("")))
}

/// Strip `user:pass@` credentials from a remote URL and reject unsafe flag-like strings.
pub fn sanitize_remote_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    if trimmed.contains("://") {
        if let Ok(mut parsed) = url::Url::parse(trimmed) {
            let scheme = parsed.scheme().to_ascii_lowercase();
            match scheme.as_str() {
                "http" | "https" => {
                    let _ = parsed.set_username("");
                    let _ = parsed.set_password(None);
                    return Some(parsed.to_string());
                }
                "ssh" => {
                    if parsed.password().is_some() {
                        let _ = parsed.set_password(None);
                        let _ = parsed.set_username("");
                    }
                    return Some(parsed.to_string());
                }
                "git" | "file" => return Some(parsed.to_string()),
                _ => {
                    // Unknown URL scheme with password: strip credentials.
                    if parsed.password().is_some() {
                        let _ = parsed.set_password(None);
                        let _ = parsed.set_username("");
                    }
                    return Some(parsed.to_string());
                }
            }
        }
    }
    // SCP-style remote like `git@github.com:org/repo.git` or `user:pass@host:org/repo.git`.
    if let Some((userinfo, rest)) = trimmed.split_once('@') {
        if userinfo.contains(':') && !userinfo.contains('/') {
            return Some(rest.to_string());
        }
    }
    Some(trimmed.to_string())
}

fn is_valid_oid(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_branch_name(branch: &str) -> Result<String> {
    let trimmed = branch.trim();
    ensure!(
        !trimmed.is_empty()
            && !trimmed.starts_with('-')
            && !trimmed.eq_ignore_ascii_case("HEAD")
            && crate::remote::git::valid_ref_name(trimmed)
            && !trimmed.split_once('/').is_some_and(|(prefix, _)| {
                ["refs", "remotes", "tags", "heads"]
                    .iter()
                    .any(|reserved| prefix.eq_ignore_ascii_case(reserved))
            }),
        "Invalid transfer branch name."
    );
    Ok(trimmed.to_string())
}

/// Compute the lowercase hex SHA-256 digest of a file on disk.
pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

/// Guard that deletes temporary `refs/terminalx-transfer/{tip,snapshot}` from the source repository on drop.
struct SourceTempRefGuard<'a> {
    cwd: &'a Path,
}

impl Drop for SourceTempRefGuard<'_> {
    fn drop(&mut self) {
        let _ = run_git(self.cwd, &["update-ref", "-d", TEMP_REF_TIP]);
        let _ = run_git(self.cwd, &["update-ref", "-d", TEMP_REF_SNAPSHOT]);
    }
}

/// Guard that deletes temporary `refs/terminalx-transfer/<id>/*` from the destination repository on drop.
struct DestTempRefGuard<'a> {
    repo_root: &'a Path,
    ref_ns: String,
}

impl Drop for DestTempRefGuard<'_> {
    fn drop(&mut self) {
        if let Ok(refs) = run_git(
            self.repo_root,
            &["for-each-ref", "--format=%(refname)", &self.ref_ns],
        ) {
            let all: String = refs.lines().map(str::trim).filter(|r| !r.is_empty()).map(|r| format!("delete {r}\n")).collect();
            let _ = run_git_feeding(self.repo_root, &["update-ref", "--stdin"], all.into_bytes());
        }
    }
}

/// Atomic rollback guard that deletes a newly created directory if an operation fails.
struct DirRollbackGuard {
    path: PathBuf,
    armed: bool,
}

impl DirRollbackGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for DirRollbackGuard {
    fn drop(&mut self) {
        if self.armed && self.path.exists() {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

/// Atomic rollback guard that removes a newly created Git worktree on failure.
struct WorktreeRollbackGuard {
    repo_root: PathBuf,
    wt_path: PathBuf,
    armed: bool,
}

impl WorktreeRollbackGuard {
    fn new(repo_root: PathBuf, wt_path: PathBuf) -> Self {
        Self {
            repo_root,
            wt_path,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for WorktreeRollbackGuard {
    fn drop(&mut self) {
        if self.armed {
            if let Some(wt_str) = self.wt_path.to_str() {
                let _ = run_git(&self.repo_root, &["worktree", "remove", "--force", wt_str]);
            }
            if self.wt_path.exists() {
                let _ = fs::remove_dir_all(&self.wt_path);
            }
            let _ = run_git(&self.repo_root, &["worktree", "prune"]);
        }
    }
}

/// Check whether a symlink at `root.join(rel)` resolves safely inside `root_canon`.
fn symlink_stays_within_root(root_canon: &Path, abs_path: &Path) -> bool {
    match crate::paths::canonicalize(abs_path) {
        Ok(resolved) => resolved.starts_with(root_canon),
        Err(_) => false,
    }
}

/// Pack a workspace directory using the default 50 MiB limit.
pub fn pack_workspace(cwd: &Path, project_name_hint: Option<&str>) -> Result<PackedWorkspace> {
    pack_workspace_with_limit(cwd, project_name_hint, MAX_TRANSFER_BUNDLE_BYTES)
}

/// Pack a workspace directory (`gitBundle` if `cwd` is a Git repository root/worktree with >= 1 commit,
/// otherwise secret-filtered `folderArchive`) enforcing `max_bytes`.
pub fn pack_workspace_with_limit(
    cwd: &Path,
    project_name_hint: Option<&str>,
    max_bytes: usize,
) -> Result<PackedWorkspace> {
    let cwd_canon = crate::paths::canonicalize(cwd)
        .with_context(|| format!("resolve workspace directory {}", cwd.display()))?;
    ensure!(
        cwd_canon.is_dir(),
        "Workspace path is not a directory: {}",
        cwd_canon.display()
    );

    let fallback_name = cwd_canon
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("workspace");
    let raw_name = project_name_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_name);
    let project_name = sanitize_project_name(raw_name)?;

    if let Some(tip) = detect_git_repo_tip(&cwd_canon) {
        pack_git_bundle(&cwd_canon, project_name, tip, max_bytes)
    } else {
        pack_folder_archive(&cwd_canon, project_name, max_bytes)
    }
}

/// Returns `Some(head_oid)` only when `cwd_canon` is the top-level of a Git repository/worktree
/// with at least one commit. Plain folders or 0-commit repos return `None` -> `folderArchive`.
fn detect_git_repo_tip(cwd_canon: &Path) -> Option<String> {
    let inside = run_git(cwd_canon, &["rev-parse", "--is-inside-work-tree"]).ok()?;
    if inside.trim() != "true" {
        return None;
    }
    let toplevel = run_git(cwd_canon, &["rev-parse", "--show-toplevel"]).ok()?;
    let toplevel_canon = crate::paths::canonicalize(toplevel.trim()).ok()?;
    if toplevel_canon != cwd_canon {
        return None;
    }
    let tip = run_git(cwd_canon, &["rev-parse", "--verify", "HEAD^{commit}"]).ok()?;
    let tip = tip.trim().to_ascii_lowercase();
    is_valid_oid(&tip).then_some(tip)
}

fn pack_git_bundle(
    cwd: &Path,
    project_name: String,
    tip: String,
    max_bytes: usize,
) -> Result<PackedWorkspace> {
    let temp_dir = tempfile::Builder::new()
        .prefix("terminalx-transfer-pack-")
        .tempdir()
        .context("create temporary transfer staging directory")?;

    let branch = run_git(cwd, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let head_tree = run_git(cwd, &["rev-parse", "--verify", "HEAD^{tree}"])?
        .trim()
        .to_ascii_lowercase();
    let remote_url = run_git(cwd, &["remote", "get-url", "origin"])
        .ok()
        .and_then(|s| sanitize_remote_url(&s));

    // Build synthetic snapshot tree using a temporary GIT_INDEX_FILE so the real
    // working tree and `.git/index` are never touched.
    let temp_index = temp_dir.path().join("snapshot.index");
    run_git_with_index(cwd, &temp_index, &["read-tree", "HEAD"])
        .context("initialize temporary snapshot index from HEAD")?;

    let local_ignore = crate::mirror_rules::LocalIgnore::load(cwd);
    let mut paths_to_stage: Vec<String> = Vec::new();
    let mut paths_to_remove: Vec<String> = Vec::new();

    // 1. Tracked modifications, deletions, and typechanges compared to HEAD.
    let diff_out = run_git_with_index(cwd, &temp_index, &["diff-files", "--name-status", "-z"])?;
    let mut diff_parts = diff_out.split('\0');
    while let Some(status) = diff_parts.next() {
        if status.is_empty() {
            break;
        }
        let Some(rel_path) = diff_parts.next() else {
            break;
        };
        if rel_path.is_empty() {
            continue;
        }
        if status.starts_with('D') {
            if !crate::mirror_rules::reserved(rel_path) {
                paths_to_remove.push(rel_path.to_string());
            }
            continue;
        }
        if crate::mirror_rules::upload_forbidden(rel_path, false, &local_ignore) {
            continue;
        }
        let abs = cwd.join(rel_path);
        let Ok(meta) = fs::symlink_metadata(&abs) else {
            continue;
        };
        if meta.file_type().is_symlink() && !symlink_stays_within_root(cwd, &abs) {
            continue;
        }
        if meta.is_file() || meta.file_type().is_symlink() {
            paths_to_stage.push(rel_path.to_string());
        }
    }

    // 2. Non-ignored untracked files (and newly staged files absent from HEAD).
    let untracked_out = run_git_with_index(
        cwd,
        &temp_index,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )?;
    let mut untracked_candidates: Vec<String> = Vec::new();
    for rel_path in untracked_out.split('\0').filter(|p| !p.is_empty()) {
        if rel_path.ends_with('/') {
            continue;
        }
        if crate::mirror_rules::upload_forbidden(rel_path, false, &local_ignore) {
            continue;
        }
        let abs = cwd.join(rel_path);
        let Ok(meta) = fs::symlink_metadata(&abs) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            if !symlink_stays_within_root(cwd, &abs) {
                continue;
            }
        } else if !meta.is_file() {
            continue;
        }
        untracked_candidates.push(rel_path.to_string());
    }
    let camouflaged_git_dirs = crate::mirror_rules::git_directories(
        untracked_candidates.iter().map(String::as_str),
    );
    for rel_path in untracked_candidates {
        if !crate::mirror_rules::inside(&rel_path, &camouflaged_git_dirs) {
            paths_to_stage.push(rel_path);
        }
    }

    if !paths_to_remove.is_empty() {
        let mut stdin = Vec::new();
        for p in &paths_to_remove {
            stdin.extend_from_slice(p.as_bytes());
            stdin.push(0);
        }
        run_git_with_index_feeding(
            cwd,
            &temp_index,
            &["update-index", "--force-remove", "-z", "--stdin"],
            stdin,
        )
        .context("record deleted tracked paths in snapshot index")?;
    }

    if !paths_to_stage.is_empty() {
        let mut stdin = Vec::new();
        for p in &paths_to_stage {
            stdin.extend_from_slice(p.as_bytes());
            stdin.push(0);
        }
        run_git_with_index_feeding(
            cwd,
            &temp_index,
            &["update-index", "--add", "--replace", "-z", "--stdin"],
            stdin,
        )
        .context("stage working-tree snapshot paths in temporary index")?;
    }

    let snapshot_tree = run_git_with_index(cwd, &temp_index, &["write-tree"])?
        .trim()
        .to_ascii_lowercase();

    let (snapshot, has_uncommitted) = if snapshot_tree == head_tree {
        (tip.clone(), false)
    } else {
        let mut commit_cmd = git_command(cwd);
        commit_cmd
            .env("GIT_AUTHOR_NAME", "TerminalX")
            .env("GIT_AUTHOR_EMAIL", "transfer@terminalx.ai")
            .env("GIT_COMMITTER_NAME", "TerminalX")
            .env("GIT_COMMITTER_EMAIL", "transfer@terminalx.ai")
            .args([
                "commit-tree",
                &snapshot_tree,
                "-p",
                &tip,
                "-m",
                "TerminalX transfer snapshot",
            ]);
        let commit_oid = crate::git::output_within(commit_cmd, GIT_TIMEOUT)
            .map_err(|error| anyhow!("create synthetic transfer snapshot commit: {error}"))?
            .trim()
            .to_ascii_lowercase();
        ensure!(
            is_valid_oid(&commit_oid),
            "git commit-tree did not return a valid commit ID"
        );
        (commit_oid, true)
    };

    let bundle_path = temp_dir.path().join("workspace.bundle");
    let bundle_str = bundle_path
        .to_str()
        .context("temporary bundle path is not valid UTF-8")?;

    // Create temporary transfer refs, pack bundle (incremental when remotes exist,
    // falling back to full bundle), and immediately delete the temporary refs via drop guard.
    {
        let _lock = PACK_REF_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _guard = SourceTempRefGuard { cwd };
        // One left by a transfer that a power cut ended cannot be written over.
        crate::git::checkpoints::refs::mend(cwd);

        run_git(cwd, &["update-ref", TEMP_REF_TIP, &tip])
            .context("create temporary transfer tip ref")?;
        run_git(cwd, &["update-ref", TEMP_REF_SNAPSHOT, &snapshot])
            .context("create temporary transfer snapshot ref")?;

        let remote_refs: Vec<String> = run_git(
            cwd,
            &["for-each-ref", "--format=%(refname)", "refs/remotes"],
        )
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(str::to_string)
        .collect();

        let mut bundled = false;
        if !remote_refs.is_empty() {
            // Try incremental bundle excluding all remote-tracking refs so only unpushed
            // commits + synthetic snapshot travel.
            let mut revs = format!("{TEMP_REF_TIP}\n{TEMP_REF_SNAPSHOT}\n").into_bytes();
            for r in &remote_refs {
                revs.push(b'^');
                revs.extend_from_slice(r.as_bytes());
                revs.push(b'\n');
            }
            if run_git_feeding(cwd, &["bundle", "create", bundle_str, "--stdin"], revs).is_ok()
                && bundle_path.metadata().is_ok_and(|m| m.len() > 0)
            {
                bundled = true;
            } else {
                let _ = fs::remove_file(&bundle_path);
                // If clean tree at an already-pushed commit that has a parent reachable from
                // remotes, pack a tiny 1-commit incremental bundle anchored at `tip~1`.
                if let Ok(parent) = run_git(cwd, &["rev-parse", "--verify", &format!("{tip}~1")]) {
                    let parent = parent.trim();
                    if is_valid_oid(parent)
                        && remote_refs.iter().any(|r| {
                            run_git(cwd, &["merge-base", "--is-ancestor", parent, r]).is_ok()
                        })
                    {
                        let revs = format!(
                            "{TEMP_REF_TIP}\n{TEMP_REF_SNAPSHOT}\n^{parent}\n"
                        )
                        .into_bytes();
                        if run_git_feeding(cwd, &["bundle", "create", bundle_str, "--stdin"], revs)
                            .is_ok()
                            && bundle_path.metadata().is_ok_and(|m| m.len() > 0)
                        {
                            bundled = true;
                        } else {
                            let _ = fs::remove_file(&bundle_path);
                        }
                    }
                }
            }
        }

        if !bundled {
            run_git(
                cwd,
                &[
                    "bundle",
                    "create",
                    bundle_str,
                    TEMP_REF_TIP,
                    TEMP_REF_SNAPSHOT,
                ],
            )
            .context("create full Git transfer bundle")?;
        }
    }

    let total_bytes = fs::metadata(&bundle_path)
        .context("stat transfer bundle")?
        .len();
    if total_bytes > max_bytes as u64 {
        return Err(TransferLimitExceeded.into());
    }
    let sha256 = sha256_file(&bundle_path)?;
    let source_tree_fingerprint = compute_working_tree_fingerprint(cwd).ok();

    Ok(PackedWorkspace {
        _temp_dir: temp_dir,
        payload_path: bundle_path,
        kind: TransferKind::GitBundle,
        project_name,
        branch,
        tip: Some(tip),
        snapshot: Some(snapshot),
        remote_url,
        has_uncommitted,
        total_bytes,
        sha256,
        source_tree_fingerprint,
    })
}

struct LimitedWriter<W: Write> {
    inner: W,
    written: usize,
    limit: usize,
}

impl<W: Write> LimitedWriter<W> {
    fn new(inner: W, limit: usize) -> Self {
        Self {
            inner,
            written: 0,
            limit,
        }
    }
}

impl<W: Write> Write for LimitedWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.written.saturating_add(buf.len()) > self.limit {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "transfer limit exceeded",
            ));
        }
        let n = self.inner.write(buf)?;
        self.written += n;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn pack_folder_archive(
    cwd: &Path,
    project_name: String,
    max_bytes: usize,
) -> Result<PackedWorkspace> {
    let temp_dir = tempfile::Builder::new()
        .prefix("terminalx-transfer-pack-")
        .tempdir()
        .context("create temporary archive staging directory")?;
    let archive_path = temp_dir.path().join("workspace.tar.gz");

    let local_ignore = crate::mirror_rules::LocalIgnore::load(cwd);
    let mut collected: Vec<(String, PathBuf)> = Vec::new();
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(cwd.to_path_buf(), String::new(), 0)];

    while let Some((dir, prefix, depth)) = stack.pop() {
        if depth > MAX_FOLDER_WALK_DEPTH {
            continue;
        }
        let entries = fs::read_dir(&dir)
            .with_context(|| format!("read directory {}", dir.display()))?;
        for entry in entries.filter_map(Result::ok) {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            // Never follow or pack symlinks in folder archives.
            if file_type.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains('\0') {
                continue;
            }
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            let is_dir = file_type.is_dir();
            if crate::mirror_rules::upload_forbidden(&rel, is_dir, &local_ignore) {
                continue;
            }
            let abs = entry.path();
            if is_dir {
                stack.push((abs, rel, depth + 1));
            } else if file_type.is_file() {
                collected.push((rel, abs));
            }
        }
    }

    let camouflaged_git_dirs =
        crate::mirror_rules::git_directories(collected.iter().map(|(rel, _)| rel.as_str()));
    collected.retain(|(rel, _)| !crate::mirror_rules::inside(rel, &camouflaged_git_dirs));
    collected.sort_by(|(a, _), (b, _)| a.cmp(b));

    let write_result = write_tar_gz(&archive_path, &collected, max_bytes);
    if let Err(err) = write_result {
        if err
            .chain()
            .any(|cause| cause.downcast_ref::<TransferLimitExceeded>().is_some())
        {
            return Err(TransferLimitExceeded.into());
        }
        return Err(err);
    }

    let total_bytes = fs::metadata(&archive_path)
        .context("stat transfer archive")?
        .len();
    if total_bytes > max_bytes as u64 {
        return Err(TransferLimitExceeded.into());
    }
    let sha256 = sha256_file(&archive_path)?;
    let source_tree_fingerprint = compute_working_tree_fingerprint(cwd).ok();

    Ok(PackedWorkspace {
        _temp_dir: temp_dir,
        payload_path: archive_path,
        kind: TransferKind::FolderArchive,
        project_name,
        branch: None,
        tip: None,
        snapshot: None,
        remote_url: None,
        has_uncommitted: false,
        total_bytes,
        sha256,
        source_tree_fingerprint,
    })
}

#[cfg(unix)]
fn write_tar_gz(archive_path: &Path, files: &[(String, PathBuf)], max_bytes: usize) -> Result<()> {
    let file = File::create(archive_path)
        .with_context(|| format!("create archive {}", archive_path.display()))?;
    let limited = LimitedWriter::new(file, max_bytes);
    let gz = GzEncoder::new(limited, Compression::default());
    let mut builder = tar::Builder::new(gz);
    builder.follow_symlinks(false);

    let mut total_uncompressed: u64 = 0;
    for (rel, abs) in files {
        let meta = fs::symlink_metadata(abs)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        total_uncompressed = total_uncompressed.saturating_add(meta.len());
        if total_uncompressed > MAX_EXTRACTED_BYTES {
            return Err(TransferLimitExceeded.into());
        }
        let mut src = File::open(abs)?;
        if let Err(err) = builder.append_file(rel, &mut src) {
            if err.kind() == io::ErrorKind::FileTooLarge {
                return Err(TransferLimitExceeded.into());
            }
            return Err(err.into());
        }
    }

    let gz = builder.into_inner().map_err(|err| {
        if err.kind() == io::ErrorKind::FileTooLarge {
            anyhow::Error::new(TransferLimitExceeded)
        } else {
            err.into()
        }
    })?;
    gz.finish().map_err(|err| {
        if err.kind() == io::ErrorKind::FileTooLarge {
            anyhow::Error::new(TransferLimitExceeded)
        } else {
            err.into()
        }
    })?;
    Ok(())
}

/// Pure-Rust USTAR `.tar.gz` writer for non-Unix targets where the `tar` crate is not enabled.
#[cfg(not(unix))]
fn write_tar_gz(archive_path: &Path, files: &[(String, PathBuf)], max_bytes: usize) -> Result<()> {
    let file = File::create(archive_path)
        .with_context(|| format!("create archive {}", archive_path.display()))?;
    let limited = LimitedWriter::new(file, max_bytes);
    let mut gz = GzEncoder::new(limited, Compression::default());

    let mut total_uncompressed: u64 = 0;
    for (rel, abs) in files {
        let meta = fs::symlink_metadata(abs)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let size = meta.len();
        total_uncompressed = total_uncompressed.saturating_add(size);
        if total_uncompressed > MAX_EXTRACTED_BYTES {
            return Err(TransferLimitExceeded.into());
        }
        let header = build_ustar_header(rel, size, 0o644)?;
        write_gz_checked(&mut gz, &header)?;
        let mut src = File::open(abs)?;
        let mut buf = [0u8; 32 * 1024];
        let mut copied = 0u64;
        loop {
            let n = src.read(&mut buf)?;
            if n == 0 {
                break;
            }
            write_gz_checked(&mut gz, &buf[..n])?;
            copied += n as u64;
        }
        ensure!(copied == size, "file changed while packing: {rel}");
        let pad = (512 - (size % 512)) % 512;
        if pad > 0 {
            write_gz_checked(&mut gz, &vec![0u8; pad as usize])?;
        }
    }
    write_gz_checked(&mut gz, &[0u8; 1024])?;
    gz.finish().map_err(|err| {
        if err.kind() == io::ErrorKind::FileTooLarge {
            anyhow::Error::new(TransferLimitExceeded)
        } else {
            err.into()
        }
    })?;
    Ok(())
}

#[cfg(not(unix))]
fn write_gz_checked<W: Write>(gz: &mut GzEncoder<W>, data: &[u8]) -> Result<()> {
    gz.write_all(data).map_err(|err| {
        if err.kind() == io::ErrorKind::FileTooLarge {
            anyhow::Error::new(TransferLimitExceeded)
        } else {
            err.into()
        }
    })
}

#[cfg(not(unix))]
fn build_ustar_header(rel: &str, size: u64, mode: u32) -> Result<[u8; 512]> {
    let mut header = [0u8; 512];
    let bytes = rel.as_bytes();
    if bytes.len() <= 100 {
        header[..bytes.len()].copy_from_slice(bytes);
    } else if bytes.len() <= 255 {
        let split = bytes[..bytes.len().min(155)]
            .iter()
            .rposition(|&b| b == b'/')
            .ok_or_else(|| anyhow!("path too long for USTAR archive: {rel}"))?;
        let (prefix, name) = (&bytes[..split], &bytes[split + 1..]);
        ensure!(
            name.len() <= 100 && prefix.len() <= 155,
            "path too long for USTAR archive: {rel}"
        );
        header[..name.len()].copy_from_slice(name);
        header[345..345 + prefix.len()].copy_from_slice(prefix);
    } else {
        bail!("path too long for USTAR archive: {rel}");
    }
    let write_octal = |slice: &mut [u8], val: u64| {
        let formatted = format!("{:0width$o}\0", val, width = slice.len() - 1);
        slice.copy_from_slice(&formatted.as_bytes()[..slice.len()]);
    };
    write_octal(&mut header[100..108], mode as u64);
    write_octal(&mut header[108..116], 0);
    write_octal(&mut header[116..124], 0);
    write_octal(&mut header[124..136], size);
    write_octal(&mut header[136..148], 0);
    header[148..156].fill(b' ');
    header[156] = b'0';
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let checksum: u32 = header.iter().map(|&b| b as u32).sum();
    let chk = format!("{checksum:06o}\0 ");
    header[148..156].copy_from_slice(chk.as_bytes());
    Ok(header)
}

/// Inspect a Git bundle header to determine whether it is incremental (contains `-<oid>` prerequisites).
fn bundle_has_prerequisites(bundle_path: &Path) -> Result<bool> {
    let file = File::open(bundle_path).context("open transfer bundle for header inspection")?;
    let mut reader = BufReader::new(file).take(128 * 1024);
    let mut line = Vec::new();
    reader.read_until(b'\n', &mut line)?;
    ensure!(
        matches!(line.as_slice(), b"# v2 git bundle\n" | b"# v3 git bundle\n"),
        "Invalid Git bundle header."
    );
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line)?;
        ensure!(n > 0 && line.ends_with(b"\n"), "Incomplete Git bundle header.");
        if line == b"\n" {
            return Ok(false);
        }
        if line.starts_with(b"-") {
            return Ok(true);
        }
    }
}

/// Verify payload SHA-256 and apply a received workspace bundle or folder archive with atomic rollback.
pub fn apply_workspace(
    payload_path: &Path,
    opts: &ApplyWorkspaceOptions,
) -> Result<ApplyWorkspaceResult> {
    validate_transfer_id(&opts.transfer_id)?;
    let expected = normalize_sha256(&opts.expected_sha256)?;
    let actual = sha256_file(payload_path)?;
    if actual != expected {
        let _ = fs::remove_file(payload_path);
        return Err(Sha256Mismatch.into());
    }

    let sanitized_name = sanitize_project_name(&opts.project_name)?;
    match opts.kind {
        TransferKind::GitBundle => apply_git_bundle(payload_path, opts, &sanitized_name),
        TransferKind::FolderArchive => apply_folder_archive(payload_path, opts, &sanitized_name),
    }
}

fn apply_git_bundle(
    bundle_path: &Path,
    opts: &ApplyWorkspaceOptions,
    sanitized_name: &str,
) -> Result<ApplyWorkspaceResult> {
    let tip = opts
        .tip
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| is_valid_oid(s))
        .ok_or_else(|| anyhow!("Git bundle transfer requires a valid tip commit ID."))?;
    let snapshot = match opts.snapshot.as_deref().map(|s| s.trim().to_ascii_lowercase()) {
        Some(ref s) if !s.is_empty() => {
            ensure!(is_valid_oid(s), "Invalid snapshot commit ID.");
            s.clone()
        }
        _ => tip.clone(),
    };
    let branch = opts
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(validate_branch_name)
        .transpose()?;
    let remote_url = opts
        .remote_url
        .as_deref()
        .and_then(sanitize_remote_url);

    let has_prerequisites = bundle_has_prerequisites(bundle_path)?;

    let repo_root = match &opts.target_project_path {
        Some(target) => target.clone(),
        None => opts.destination_parent.join(sanitized_name),
    };

    let fresh_repo = !repo_root.exists();
    let mut repo_rollback: Option<DirRollbackGuard> = None;

    if fresh_repo {
        let parent = repo_root
            .parent()
            .context("Destination repository path has no parent directory.")?;
        fs::create_dir_all(parent)
            .with_context(|| format!("create destination parent {}", parent.display()))?;
        repo_rollback = Some(DirRollbackGuard::new(repo_root.clone()));

        let mut cloned = false;
        if let Some(ref url) = remote_url {
            let repo_str = repo_root
                .to_str()
                .context("Destination path is not valid UTF-8.")?;
            let mut clone_args: Vec<&str> = crate::git::NO_LFS_SMUDGE_ARGS.to_vec();
            clone_args.extend(["-c", "core.hooksPath=/dev/null", "clone", "--template=", "--", url, repo_str]);
            if run_git(parent, &clone_args).is_ok() {
                cloned = true;
            } else if repo_root.exists() {
                let _ = fs::remove_dir_all(&repo_root);
            }
        }

        if !cloned {
            if has_prerequisites {
                return Err(MissingBaseCommits.into());
            }
            fs::create_dir_all(&repo_root)
                .with_context(|| format!("create repository directory {}", repo_root.display()))?;
            run_git(&repo_root, &["init"]).context("initialize destination Git repository")?;
            if let Some(ref url) = remote_url {
                let _ = run_git(&repo_root, &["remote", "add", "origin", "--", url]);
            }
        }
    } else {
        ensure!(
            repo_root.is_dir(),
            "Destination path exists and is not a directory: {}",
            repo_root.display()
        );
        let inside = run_git(&repo_root, &["rev-parse", "--is-inside-work-tree"])
            .context("destination folder is not a Git repository")?;
        ensure!(
            inside.trim() == "true",
            "Destination folder is not a Git repository: {}",
            repo_root.display()
        );
    }

    crate::git::checkpoints::refs::mend(&repo_root);
    // Read before anything is fetched, which may bring the other project's in.
    let own_commits = if fresh_repo { BTreeSet::new() } else { commits_held(&repo_root)? };
    let ref_ns = format!("{TEMP_REF_PREFIX}/{}", opts.transfer_id);
    let _ref_cleanup = DestTempRefGuard {
        repo_root: &repo_root,
        ref_ns: ref_ns.clone(),
    };
    let bundle_str = bundle_path
        .to_str()
        .context("Bundle path is not valid UTF-8.")?;
    let refspec = format!("{TEMP_REF_PREFIX}/*:{ref_ns}/*");

    let fetch_bundle = || {
        run_git(
            &repo_root,
            &[
                "-c",
                "fetch.fsckObjects=true",
                "-c",
                "transfer.fsckObjects=true",
                "fetch",
                "--no-write-fetch-head",
                "--no-tags",
                "--no-auto-maintenance",
                "--no-recurse-submodules",
                "--",
                bundle_str,
                &refspec,
            ],
        )
    };

    let has_objects = || {
        run_git(&repo_root, &["cat-file", "-e", &format!("{tip}^{{commit}}")]).is_ok()
            && run_git(
                &repo_root,
                &["cat-file", "-e", &format!("{snapshot}^{{commit}}")],
            )
            .is_ok()
    };

    let mut missing_origin = None;
    if fetch_bundle().is_err() || !has_objects() {
        if run_git(&repo_root, &["remote", "get-url", "origin"]).is_ok() {
            let _ = run_git(
                &repo_root,
                &["-c", "core.hooksPath=/dev/null", "fetch", "--no-tags", "origin"],
            );
            let _ = fetch_bundle();
        } else if let Some(ref url) = remote_url {
            // Not made a remote yet: only with its commits here can this
            // repository be told from another one of the same name.
            let _ = run_git(
                &repo_root,
                &[
                    "-c",
                    "core.hooksPath=/dev/null",
                    "fetch",
                    "--no-write-fetch-head",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "--",
                    url,
                    &format!("+refs/heads/*:{ref_ns}/remote/*"),
                ],
            );
            let _ = fetch_bundle();
            missing_origin = Some(url);
        }
        if !has_objects() {
            return Err(MissingBaseCommits.into());
        }
    }
    if !fresh_repo {
        ensure!(
            is_same_project(&repo_root, &own_commits, &tip, remote_url.as_deref())?,
            "{} is a different project that only has the same name, so nothing was changed in it. Choose another destination folder, or rename one of the two projects, then transfer again.",
            repo_root.display()
        );
    }
    // Only once the work is in: a refused transfer changes no settings.
    let add_missing_origin = || {
        if let Some(url) = missing_origin {
            let _ = run_git(&repo_root, &["remote", "add", "origin", "--", url]);
        }
    };

    if fresh_repo {
        if let Some(ref b) = branch {
            run_git(
                &repo_root,
                &["-c", "core.hooksPath=/dev/null", "checkout", "-B", b, &snapshot],
            )
            .context("check out transferred branch snapshot")?;
        } else {
            run_git(
                &repo_root,
                &[
                    "-c",
                    "core.hooksPath=/dev/null",
                    "checkout",
                    "--detach",
                    &snapshot,
                ],
            )
            .context("check out detached transfer snapshot")?;
        }
        if snapshot != tip {
            run_git(&repo_root, &["reset", "--mixed", &tip])
                .context("restore transferred uncommitted changes")?;
        }
        if let Some(mut guard) = repo_rollback {
            guard.disarm();
        }
        let canon = crate::paths::canonicalize(&repo_root)
            .unwrap_or_else(|_| repo_root.clone())
            .to_string_lossy()
            .into_owned();
        return Ok(ApplyWorkspaceResult {
            project_path: canon.clone(),
            project_name: sanitized_name.to_string(),
            worktree_path: canon,
            branch,
        });
    }

    if opts.create_worktree {
        let wt_parent = resolve_worktree_parent(&repo_root);
        let short_id: String = opts
            .transfer_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(8)
            .collect();
        let short_id = if short_id.is_empty() {
            "transfer".to_string()
        } else {
            short_id
        };
        let leaf_base = branch
            .as_deref()
            .map(sanitize_worktree_leaf)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| short_id.clone());
        let project_wt_dir = wt_parent.join(sanitized_name);
        fs::create_dir_all(&project_wt_dir).with_context(|| {
            format!(
                "create worktree parent directory {}",
                project_wt_dir.display()
            )
        })?;
        let wt_path = unique_worktree_path(&project_wt_dir, &leaf_base, &short_id);
        let wt_str = wt_path
            .to_str()
            .context("Worktree path is not valid UTF-8.")?;

        let effective_branch = choose_worktree_branch(&repo_root, branch.as_deref(), &tip, &short_id)?;

        let mut wt_rollback = WorktreeRollbackGuard::new(repo_root.clone(), wt_path.clone());
        run_git(
            &repo_root,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "worktree",
                "add",
                "--detach",
                wt_str,
                &snapshot,
            ],
        )
        .context("create transfer worktree")?;

        if let Some(ref b) = effective_branch {
            run_git(
                &wt_path,
                &["-c", "core.hooksPath=/dev/null", "checkout", "-B", b, &snapshot],
            )
            .context("attach branch in transfer worktree")?;
        }
        if snapshot != tip {
            run_git(&wt_path, &["reset", "--mixed", &tip])
                .context("restore uncommitted working tree changes in worktree")?;
        }

        wt_rollback.disarm();
        add_missing_origin();
        let project_canon = crate::paths::canonicalize(&repo_root)
            .unwrap_or_else(|_| repo_root.clone())
            .to_string_lossy()
            .into_owned();
        let wt_canon = crate::paths::canonicalize(&wt_path)
            .unwrap_or(wt_path)
            .to_string_lossy()
            .into_owned();
        return Ok(ApplyWorkspaceResult {
            project_path: project_canon,
            project_name: sanitized_name.to_string(),
            worktree_path: wt_canon,
            branch: effective_branch,
        });
    }

    // Applying directly into an existing repository without creating a worktree:
    // verify the live working-tree fingerprint against `expected_target_fingerprint`
    // (failing closed with `AntiClobberConflict` whenever dirty or stale, even
    // when `force_overwrite` is true).
    let target_fp = verify_target_not_clobbered(
        &repo_root,
        opts.expected_target_fingerprint.as_deref(),
        opts.force_overwrite,
    )?;
    require_no_commits_lost(&repo_root, branch.as_deref(), &tip)?;
    let checkout_force = target_fp.dirty || opts.force_overwrite;
    if let Some(ref b) = branch {
        let mut args = vec!["-c", "core.hooksPath=/dev/null", "checkout"];
        if checkout_force {
            args.push("-f");
        }
        args.extend(["-B", b.as_str(), snapshot.as_str()]);
        run_git(&repo_root, &args).context("check out transferred branch snapshot")?;
    } else {
        let mut args = vec!["-c", "core.hooksPath=/dev/null", "checkout"];
        if checkout_force {
            args.push("-f");
        }
        args.extend(["--detach", snapshot.as_str()]);
        run_git(&repo_root, &args).context("check out detached transfer snapshot")?;
    }
    if snapshot != tip {
        run_git(&repo_root, &["reset", "--mixed", &tip])
            .context("restore transferred uncommitted changes")?;
    }
    add_missing_origin();
    let canon = crate::paths::canonicalize(&repo_root)
        .unwrap_or_else(|_| repo_root.clone())
        .to_string_lossy()
        .into_owned();
    Ok(ApplyWorkspaceResult {
        project_path: canon.clone(),
        project_name: sanitized_name.to_string(),
        worktree_path: canon,
        branch,
    })
}

/// The commits the branches of `repo_root` stand at, its remotes' and HEAD's.
fn commits_held(repo_root: &Path) -> Result<BTreeSet<String>> {
    let refs = run_git(repo_root, &["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes"])
        .context("read the branches of the destination repository")?;
    let head = run_git(repo_root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).unwrap_or_default();
    Ok(refs.lines().chain(head.lines()).map(|oid| oid.trim().to_string()).filter(|oid| is_valid_oid(oid)).collect())
}

/// Whether the transferred work belongs in `repo_root`. A project is found by
/// its name, and a bundle with its whole history applies in any repository. It
/// belongs there when nothing is in it yet, when both have the same remote, or
/// when the history of `tip` has a commit of those in `own`.
fn is_same_project(repo_root: &Path, own: &BTreeSet<String>, tip: &str, remote_url: Option<&str>) -> Result<bool> {
    if own.is_empty() {
        return Ok(true);
    }
    if let Some(url) = remote_url {
        let theirs = run_git(repo_root, &["config", "--get-regexp", r"^remote\..*\.url$"]).unwrap_or_default();
        let same = |line: &str| {
            line.split_once(' ')
                .and_then(|(_, address)| sanitize_remote_url(address))
                .is_some_and(|address| crate::project_start::same_repository(&address, url))
        };
        if theirs.lines().any(same) {
            return Ok(true);
        }
    }
    let count = |without: &BTreeSet<String>| {
        let mut revisions = format!("{tip}\n");
        without.iter().for_each(|oid| revisions.push_str(&format!("^{oid}\n")));
        run_git_feeding(repo_root, &["rev-list", "--count", "--stdin"], revisions.into_bytes()).context("compare the histories of the two projects")
    };
    Ok(count(&BTreeSet::new())?.trim() != count(own)?.trim())
}

/// Before the checkout in `repo_root` moves to `tip`: refuse when that would
/// leave commits on no branch, or move a branch another worktree is on. Not
/// something to force: a confirmation is about the files it listed.
fn require_no_commits_lost(repo_root: &Path, branch: Option<&str>, tip: &str) -> Result<()> {
    let in_tip = |commit: &str| run_git(repo_root, &["merge-base", "--is-ancestor", commit, tip]).is_ok();
    if let Some(branch) = branch {
        let full_ref = format!("refs/heads/{branch}");
        if let Ok(at) = run_git(repo_root, &["rev-parse", "--verify", "--quiet", &full_ref]) {
            ensure!(
                in_tip(at.trim()),
                "The branch {branch} in {} has commits that the transferred work does not have. It was not moved and no files were changed. Transfer into a new worktree instead.",
                repo_root.display()
            );
            let open_in = run_git(repo_root, &["for-each-ref", "--format=%(worktreepath)", &full_ref])?;
            let open_in = Path::new(open_in.trim_end_matches(['\r', '\n']));
            let resolved = |path: &Path| crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
            ensure!(
                open_in.as_os_str().is_empty() || resolved(open_in) == resolved(repo_root),
                "The branch {branch} is open in {}. It was not moved and no files were changed. Transfer into a new worktree instead.",
                open_in.display()
            );
        }
    }
    // On no branch: only HEAD holds a commit made there.
    if run_git(repo_root, &["symbolic-ref", "--quiet", "HEAD"]).is_err() {
        if let Ok(head) = run_git(repo_root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) {
            let head = head.trim();
            let held = in_tip(head)
                || !run_git(repo_root, &["for-each-ref", "--count=1", "--contains", head, "refs/heads", "refs/remotes", "refs/tags"])?.trim().is_empty();
            ensure!(
                held,
                "{} has commits that are on no branch. No files were changed. Make a branch for them, or transfer into a new worktree instead.",
                repo_root.display()
            );
        }
    }
    Ok(())
}

fn resolve_worktree_parent(repo_root: &Path) -> PathBuf {
    let project_override = crate::store::projects::repository_settings(repo_root)
        .ok()
        .and_then(|s| s.worktree_dir);
    let global_dir = crate::store::settings::load().worktree_dir;
    crate::worktree_dir::resolve_root(repo_root, project_override.as_deref(), &global_dir)
}

fn sanitize_worktree_leaf(branch: &str) -> String {
    let cleaned: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    cleaned.trim_matches('-').chars().take(64).collect()
}

fn unique_worktree_path(parent: &Path, base: &str, short_id: &str) -> PathBuf {
    let first = parent.join(base);
    if !first.exists() {
        return first;
    }
    let with_id = parent.join(format!("{base}-{short_id}"));
    if !with_id.exists() {
        return with_id;
    }
    for n in 2..=1000u32 {
        let candidate = parent.join(format!("{base}-{short_id}-{n}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    parent.join(format!("transfer-{}", uuid::Uuid::new_v4().simple()))
}

fn choose_worktree_branch(
    repo_root: &Path,
    requested: Option<&str>,
    tip: &str,
    short_id: &str,
) -> Result<Option<String>> {
    let Some(branch) = requested else {
        return Ok(None);
    };
    let full_ref = format!("refs/heads/{branch}");
    let checked_out = run_git(
        repo_root,
        &["for-each-ref", "--format=%(worktreepath)", &full_ref],
    )
    .unwrap_or_default();
    let unborn_head = run_git(repo_root, &["symbolic-ref", "--quiet", "HEAD"])
        .is_ok_and(|h| h.trim() == full_ref);
    let existing_oid = run_git(repo_root, &["rev-parse", "--verify", &full_ref])
        .ok()
        .map(|s| s.trim().to_ascii_lowercase());
    let branch_free = checked_out.trim().is_empty()
        && !unborn_head
        && existing_oid.as_deref().is_none_or(|oid| oid == tip);
    if branch_free {
        return Ok(Some(branch.to_string()));
    }
    // Requested branch is already checked out elsewhere or points to a different commit;
    // create a non-colliding transfer branch so existing work is never overwritten.
    let base_alt = format!("{branch}-transfer-{short_id}");
    if run_git(
        repo_root,
        &["rev-parse", "--verify", &format!("refs/heads/{base_alt}")],
    )
    .is_err()
    {
        return Ok(Some(validate_branch_name(&base_alt)?));
    }
    for n in 2..=100u32 {
        let candidate = format!("{base_alt}-{n}");
        if run_git(
            repo_root,
            &["rev-parse", "--verify", &format!("refs/heads/{candidate}")],
        )
        .is_err()
        {
            return Ok(Some(validate_branch_name(&candidate)?));
        }
    }
    Ok(None)
}

fn apply_folder_archive(
    archive_path: &Path,
    opts: &ApplyWorkspaceOptions,
    sanitized_name: &str,
) -> Result<ApplyWorkspaceResult> {
    let dest_dir = match &opts.target_project_path {
        Some(target) => target.clone(),
        None => opts.destination_parent.join(sanitized_name),
    };
    if dest_dir.exists() {
        ensure!(
            dest_dir.is_dir(),
            "Destination path already exists and is not a directory: {}",
            dest_dir.display()
        );
        let is_empty = fs::read_dir(&dest_dir)?.next().is_none();
        ensure!(
            is_empty,
            "Destination folder already exists and is not empty: {}",
            dest_dir.display()
        );
    }

    if let Some(parent) = dest_dir.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("create destination parent {}", parent.display()))?;
    }
    let mut rollback = DirRollbackGuard::new(dest_dir.clone());
    fs::create_dir_all(&dest_dir)
        .with_context(|| format!("create destination directory {}", dest_dir.display()))?;

    extract_tar_gz_safely(archive_path, &dest_dir)?;

    rollback.disarm();
    let canon = crate::paths::canonicalize(&dest_dir)
        .unwrap_or(dest_dir)
        .to_string_lossy()
        .into_owned();
    Ok(ApplyWorkspaceResult {
        project_path: canon.clone(),
        project_name: sanitized_name.to_string(),
        worktree_path: canon,
        branch: None,
    })
}

/// Normalize and strictly validate a tar archive entry path.
fn validate_archive_entry_path(raw: &str, is_dir: bool) -> Result<Option<String>> {
    ensure!(!raw.contains('\0'), "Archive entry path contains NUL byte.");
    ensure!(
        !raw.starts_with('/') && !raw.starts_with('\\'),
        "Archive entry path must be relative: {raw}"
    );
    ensure!(
        !raw.contains('\\'),
        "Archive entry path contains invalid separator: {raw}"
    );
    let path = Path::new(raw);
    let mut parts: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg
                    .to_str()
                    .ok_or_else(|| anyhow!("Archive entry path is not valid UTF-8."))?;
                if s.is_empty() {
                    continue;
                }
                parts.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                bail!("Archive entry path escapes destination directory: {raw}");
            }
        }
    }
    if parts.is_empty() {
        return Ok(None);
    }
    let normalized = parts.join("/");
    if crate::mirror_rules::reserved(&normalized)
        || crate::mirror_rules::secret(&normalized)
        || crate::mirror_rules::tool_config(&normalized)
        || crate::mirror_rules::git_pointer(&normalized)
        || (!is_dir && crate::mirror_rules::transient_local(&normalized))
    {
        bail!("Archive contains forbidden path: {normalized}");
    }
    Ok(Some(normalized))
}

fn ensure_safe_parent_dirs(dest_dir: &Path, rel: &str) -> Result<PathBuf> {
    let mut current = dest_dir.to_path_buf();
    let parts: Vec<&str> = rel.split('/').collect();
    for dir_part in &parts[..parts.len().saturating_sub(1)] {
        current.push(dir_part);
        if let Ok(meta) = fs::symlink_metadata(&current) {
            ensure!(
                !meta.file_type().is_symlink() && meta.is_dir(),
                "Archive path collides with symlink or file: {}",
                current.display()
            );
        } else {
            fs::create_dir(&current)?;
        }
    }
    if let Some(last) = parts.last() {
        current.push(last);
    }
    Ok(current)
}

#[cfg(unix)]
fn extract_tar_gz_safely(archive_path: &Path, dest_dir: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;

    let file = File::open(archive_path).context("open folder archive")?;
    let gz = GzDecoder::new(file);
    let mut archive = tar::Archive::new(gz);
    archive.set_preserve_permissions(false);
    archive.set_unpack_xattrs(false);

    let mut total_bytes = 0u64;
    let mut entry_count = 0usize;
    let mut extracted_paths: Vec<String> = Vec::new();
    let mut seen_folded: BTreeSet<String> = BTreeSet::new();

    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        entry_count += 1;
        ensure!(
            entry_count <= MAX_EXTRACTED_ENTRIES,
            "Archive exceeds maximum entry count."
        );

        let entry_type = entry.header().entry_type();
        let is_dir = match entry_type {
            tar::EntryType::Regular | tar::EntryType::Continuous => false,
            tar::EntryType::Directory => true,
            tar::EntryType::Symlink | tar::EntryType::Link => {
                bail!("Archive contains disallowed symlink or hardlink entry.");
            }
            _ => {
                bail!("Archive contains unsupported entry type.");
            }
        };

        let path_bytes = entry.path_bytes();
        let raw_path = std::str::from_utf8(&path_bytes)
            .map_err(|_| anyhow!("Archive entry path is not valid UTF-8."))?;
        let Some(rel) = validate_archive_entry_path(raw_path, is_dir)? else {
            continue;
        };

        if is_dir {
            let dir_path = ensure_safe_parent_dirs(dest_dir, &rel)?;
            if !dir_path.exists() {
                fs::create_dir_all(&dir_path)?;
            }
            continue;
        }

        let folded = crate::mirror_rules::fold(&rel);
        ensure!(
            seen_folded.insert(folded),
            "Archive contains duplicate or case-colliding file path: {rel}"
        );
        extracted_paths.push(rel.clone());

        let out_path = ensure_safe_parent_dirs(dest_dir, &rel)?;
        if let Ok(meta) = fs::symlink_metadata(&out_path) {
            ensure!(
                !meta.file_type().is_symlink(),
                "Refusing to write through symlink: {rel}"
            );
        }
        let mut out_file = File::create(&out_path)?;
        let mut buf = [0u8; 32 * 1024];
        loop {
            let n = entry.read(&mut buf)?;
            if n == 0 {
                break;
            }
            total_bytes = total_bytes.saturating_add(n as u64);
            ensure!(
                total_bytes <= MAX_EXTRACTED_BYTES,
                "Extracted archive exceeds maximum allowed size."
            );
            out_file.write_all(&buf[..n])?;
        }
        if let Ok(mode) = entry.header().mode() {
            let safe_mode = if mode & 0o111 != 0 { 0o755 } else { 0o644 };
            let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(safe_mode));
        }
    }

    let git_dirs =
        crate::mirror_rules::git_directories(extracted_paths.iter().map(String::as_str));
    ensure!(
        git_dirs.is_empty(),
        "Archive contains disallowed Git directory metadata."
    );
    Ok(())
}


/// Pure-Rust USTAR `.tar.gz` reader for non-Unix targets where the `tar` crate is not enabled.
#[cfg(not(unix))]
fn extract_tar_gz_safely(archive_path: &Path, dest_dir: &Path) -> Result<()> {
    let file = File::open(archive_path).context("open folder archive")?;
    let mut gz = GzDecoder::new(file);

    let mut total_bytes = 0u64;
    let mut entry_count = 0usize;
    let mut extracted_paths: Vec<String> = Vec::new();
    let mut seen_folded: BTreeSet<String> = BTreeSet::new();
    let mut header = [0u8; 512];

    loop {
        let mut read = 0usize;
        while read < 512 {
            let n = gz.read(&mut header[read..])?;
            if n == 0 {
                break;
            }
            read += n;
        }
        if read == 0 || header.iter().all(|&b| b == 0) {
            break;
        }
        ensure!(read == 512, "Truncated tar header.");
        entry_count += 1;
        ensure!(
            entry_count <= MAX_EXTRACTED_ENTRIES,
            "Archive exceeds maximum entry count."
        );

        let name_end = header[..100].iter().position(|&b| b == 0).unwrap_or(100);
        let name = std::str::from_utf8(&header[..name_end])?;
        let prefix_end = header[345..500].iter().position(|&b| b == 0).unwrap_or(155);
        let prefix = std::str::from_utf8(&header[345..345 + prefix_end])?;
        let raw_path = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        let size_str = std::str::from_utf8(&header[124..136])?
            .trim_matches(|c: char| c == '\0' || c.is_ascii_whitespace());
        let size = if size_str.is_empty() {
            0
        } else {
            u64::from_str_radix(size_str, 8)?
        };
        let typeflag = header[156];
        let is_dir = match typeflag {
            b'0' | 0 => false,
            b'5' => true,
            b'1' | b'2' => bail!("Archive contains disallowed symlink or hardlink entry."),
            _ => bail!("Archive contains unsupported entry type."),
        };

        let validated = validate_archive_entry_path(&raw_path, is_dir)?;
        if is_dir {
            if let Some(rel) = validated {
                let dir_path = ensure_safe_parent_dirs(dest_dir, &rel)?;
                if !dir_path.exists() {
                    fs::create_dir_all(&dir_path)?;
                }
            }
        } else if let Some(rel) = validated {
            let folded = crate::mirror_rules::fold(&rel);
            ensure!(
                seen_folded.insert(folded),
                "Archive contains duplicate or case-colliding file path: {rel}"
            );
            extracted_paths.push(rel.clone());
            let out_path = ensure_safe_parent_dirs(dest_dir, &rel)?;
            let mut out_file = File::create(&out_path)?;
            let mut remaining = size;
            let mut buf = [0u8; 32 * 1024];
            while remaining > 0 {
                let want = (remaining as usize).min(buf.len());
                gz.read_exact(&mut buf[..want])?;
                total_bytes = total_bytes.saturating_add(want as u64);
                ensure!(
                    total_bytes <= MAX_EXTRACTED_BYTES,
                    "Extracted archive exceeds maximum allowed size."
                );
                out_file.write_all(&buf[..want])?;
                remaining -= want as u64;
            }
        } else {
            let mut remaining = size;
            let mut discard = [0u8; 4096];
            while remaining > 0 {
                let want = (remaining as usize).min(discard.len());
                gz.read_exact(&mut discard[..want])?;
                remaining -= want as u64;
            }
        }

        let pad = (512 - (size % 512)) % 512;
        if pad > 0 {
            let mut pad_buf = [0u8; 512];
            gz.read_exact(&mut pad_buf[..pad as usize])?;
        }
    }

    let git_dirs =
        crate::mirror_rules::git_directories(extracted_paths.iter().map(String::as_str));
    ensure!(
        git_dirs.is_empty(),
        "Archive contains disallowed Git directory metadata."
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_test_repo(dir: &Path, branch: &str) {
        fs::create_dir_all(dir).unwrap();
        run_git(dir, &["init", "-b", branch]).unwrap();
        run_git(dir, &["config", "user.email", "test@terminalx.ai"]).unwrap();
        run_git(dir, &["config", "user.name", "TerminalX Test"]).unwrap();
    }

    #[test]
    fn sanitize_remote_url_strips_credentials_and_rejects_flags() {
        assert_eq!(
            sanitize_remote_url("https://alice:s3cr3t@github.com/org/repo.git").as_deref(),
            Some("https://github.com/org/repo.git")
        );
        assert_eq!(
            sanitize_remote_url("https://ghp_token123@github.com/org/repo.git").as_deref(),
            Some("https://github.com/org/repo.git")
        );
        assert_eq!(
            sanitize_remote_url("ssh://alice:secret@example.com/org/repo.git").as_deref(),
            Some("ssh://example.com/org/repo.git")
        );
        assert_eq!(
            sanitize_remote_url("git@github.com:org/repo.git").as_deref(),
            Some("git@github.com:org/repo.git")
        );
        assert_eq!(
            sanitize_remote_url("user:pass@host.example:org/repo.git").as_deref(),
            Some("host.example:org/repo.git")
        );
        assert_eq!(sanitize_remote_url("--upload-pack=evil"), None);
        assert_eq!(sanitize_remote_url("https://github.com/a\nb"), None);
    }

    #[test]
    fn git_repo_preserves_unpushed_edits_untracked_excludes_secrets_and_leaves_source_clean() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("my-app");
        let dst_parent = tmp.path().join("dest");
        init_test_repo(&src, "main");

        fs::write(src.join(".gitignore"), "build/\n*.log\n").unwrap();
        fs::write(src.join("tracked.txt"), "base\n").unwrap();
        fs::write(src.join("staged.txt"), "initial\n").unwrap();
        fs::write(src.join("to_delete.txt"), "bye\n").unwrap();
        run_git(&src, &["add", "."]).unwrap();
        run_git(&src, &["commit", "-m", "initial commit"]).unwrap();

        // Second (unpushed) commit.
        fs::write(src.join("unpushed.txt"), "from unpushed commit\n").unwrap();
        run_git(&src, &["add", "unpushed.txt"]).unwrap();
        run_git(&src, &["commit", "-m", "unpushed feature"]).unwrap();

        // Staged edit, unstaged edit, deleted file, untracked file.
        fs::write(src.join("staged.txt"), "staged modification\n").unwrap();
        run_git(&src, &["add", "staged.txt"]).unwrap();
        fs::write(src.join("tracked.txt"), "unstaged modification\n").unwrap();
        fs::remove_file(src.join("to_delete.txt")).unwrap();
        fs::create_dir_all(src.join("src")).unwrap();
        fs::write(src.join("src/new_untracked.rs"), "pub fn hi() {}\n").unwrap();

        // Secrets, tool configs, and gitignored files that MUST NOT transfer.
        fs::write(src.join(".env"), "API_KEY=super-secret\n").unwrap();
        fs::write(src.join(".env.local"), "TOKEN=top-secret\n").unwrap();
        fs::create_dir_all(src.join(".ssh")).unwrap();
        fs::write(src.join(".ssh/id_rsa"), "PRIVATE KEY\n").unwrap();
        fs::create_dir_all(src.join(".claude")).unwrap();
        fs::write(src.join(".claude/settings.json"), "{}\n").unwrap();
        fs::write(src.join(".mcp.json"), "{}\n").unwrap();
        fs::create_dir_all(src.join("build")).unwrap();
        fs::write(src.join("build/output.log"), "ignored\n").unwrap();

        let status_before = run_git(&src, &["status", "--porcelain=v1"]).unwrap();
        let head_before = run_git(&src, &["rev-parse", "HEAD"]).unwrap();
        let refs_before = run_git(&src, &["for-each-ref"]).unwrap();

        let packed = pack_workspace(&src, None).unwrap();
        assert_eq!(packed.kind, TransferKind::GitBundle);
        assert_eq!(packed.branch.as_deref(), Some("main"));
        assert!(packed.has_uncommitted);
        assert_ne!(packed.tip, packed.snapshot);

        // Source repository must be 100% untouched.
        assert_eq!(run_git(&src, &["status", "--porcelain=v1"]).unwrap(), status_before);
        assert_eq!(run_git(&src, &["rev-parse", "HEAD"]).unwrap(), head_before);
        assert_eq!(run_git(&src, &["for-each-ref"]).unwrap(), refs_before);
        assert!(!refs_before.contains("terminalx-transfer"));

        let applied = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-test-1".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: dst_parent.clone(),
                target_project_path: None,
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: None,
                force_overwrite: false,
            },
        )
        .unwrap();

        let dst = PathBuf::from(&applied.worktree_path);
        assert_eq!(run_git(&dst, &["rev-parse", "HEAD"]).unwrap().trim(), head_before.trim());
        assert_eq!(run_git(&dst, &["symbolic-ref", "--short", "HEAD"]).unwrap().trim(), "main");
        assert_eq!(fs::read_to_string(dst.join("unpushed.txt")).unwrap(), "from unpushed commit\n");
        assert_eq!(fs::read_to_string(dst.join("staged.txt")).unwrap(), "staged modification\n");
        assert_eq!(fs::read_to_string(dst.join("tracked.txt")).unwrap(), "unstaged modification\n");
        assert!(!dst.join("to_delete.txt").exists());
        assert_eq!(fs::read_to_string(dst.join("src/new_untracked.rs")).unwrap(), "pub fn hi() {}\n");

        // Secrets & ignored files excluded.
        for forbidden in [
            ".env",
            ".env.local",
            ".ssh/id_rsa",
            ".claude/settings.json",
            ".mcp.json",
            "build/output.log",
        ] {
            assert!(!dst.join(forbidden).exists(), "{forbidden} must not be transferred");
        }

        // Destination must have no lingering temporary refs.
        let dst_refs = run_git(&dst, &["for-each-ref"]).unwrap();
        assert!(!dst_refs.contains("terminalx-transfer"));
    }

    #[test]
    fn incremental_bundle_against_shared_bare_remote_applies_to_fresh_clone_and_worktree() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let bare = tmp.path().join("origin.git");
        fs::create_dir_all(&bare).unwrap();
        run_git(&bare, &["init", "--bare", "-b", "main"]).unwrap();

        let src = tmp.path().join("repo-src");
        init_test_repo(&src, "main");
        fs::write(src.join("base.txt"), "base content\n").unwrap();
        run_git(&src, &["add", "base.txt"]).unwrap();
        run_git(&src, &["commit", "-m", "base commit"]).unwrap();
        run_git(&src, &["remote", "add", "origin", bare.to_str().unwrap()]).unwrap();
        run_git(&src, &["push", "-u", "origin", "main"]).unwrap();

        // Create feature branch with unpushed commit + uncommitted edit + untracked file.
        run_git(&src, &["checkout", "-b", "feat/sync"]).unwrap();
        fs::write(src.join("feature.txt"), "committed feature\n").unwrap();
        run_git(&src, &["add", "feature.txt"]).unwrap();
        run_git(&src, &["commit", "-m", "feature commit"]).unwrap();
        fs::write(src.join("base.txt"), "edited base\n").unwrap();
        fs::write(src.join("scratch.txt"), "untracked note\n").unwrap();

        let packed = pack_workspace(&src, Some("demo-repo")).unwrap();
        assert_eq!(packed.kind, TransferKind::GitBundle);
        assert_eq!(packed.branch.as_deref(), Some("feat/sync"));
        assert!(packed.remote_url.is_some());
        assert!(packed.has_uncommitted);
        assert!(
            bundle_has_prerequisites(&packed.payload_path).unwrap(),
            "bundle against pushed remote should be incremental"
        );

        // 1) Apply into a fresh destination (clones remote + applies incremental bundle).
        let fresh_parent = tmp.path().join("fresh-dest");
        let fresh = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-inc-fresh".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: fresh_parent.clone(),
                target_project_path: None,
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: None,
                force_overwrite: false,
            },
        )
        .unwrap();
        let fresh_dir = PathBuf::from(&fresh.worktree_path);
        assert_eq!(run_git(&fresh_dir, &["symbolic-ref", "--short", "HEAD"]).unwrap().trim(), "feat/sync");
        assert_eq!(fs::read_to_string(fresh_dir.join("feature.txt")).unwrap(), "committed feature\n");
        assert_eq!(fs::read_to_string(fresh_dir.join("base.txt")).unwrap(), "edited base\n");
        assert_eq!(fs::read_to_string(fresh_dir.join("scratch.txt")).unwrap(), "untracked note\n");

        // 2) Apply into an existing checkout as a clean new worktree.
        let existing = tmp.path().join("existing-clone");
        run_git(
            tmp.path(),
            &["clone", bare.to_str().unwrap(), existing.to_str().unwrap()],
        )
        .unwrap();
        let wt = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-inc-wt".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: tmp.path().to_path_buf(),
                target_project_path: Some(existing.clone()),
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree: true,
                expected_target_fingerprint: None,
                force_overwrite: false,
            },
        )
        .unwrap();
        let wt_dir = PathBuf::from(&wt.worktree_path);
        assert_ne!(wt_dir, crate::paths::canonicalize(&existing).unwrap());
        assert_eq!(wt.branch.as_deref(), Some("feat/sync"));
        assert_eq!(run_git(&existing, &["symbolic-ref", "--short", "HEAD"]).unwrap().trim(), "main");
        assert_eq!(fs::read_to_string(existing.join("base.txt")).unwrap(), "base content\n");
        assert_eq!(run_git(&wt_dir, &["symbolic-ref", "--short", "HEAD"]).unwrap().trim(), "feat/sync");
        assert_eq!(fs::read_to_string(wt_dir.join("feature.txt")).unwrap(), "committed feature\n");
        assert_eq!(fs::read_to_string(wt_dir.join("base.txt")).unwrap(), "edited base\n");
        assert_eq!(fs::read_to_string(wt_dir.join("scratch.txt")).unwrap(), "untracked note\n");
    }

    #[test]
    fn local_only_zero_remote_git_repo_packs_full_bundle_and_applies_cleanly() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("solo-repo");
        init_test_repo(&src, "main");
        fs::write(src.join("a.txt"), "one\n").unwrap();
        run_git(&src, &["add", "a.txt"]).unwrap();
        run_git(&src, &["commit", "-m", "c1"]).unwrap();
        fs::write(src.join("b.txt"), "two\n").unwrap();
        run_git(&src, &["add", "b.txt"]).unwrap();
        run_git(&src, &["commit", "-m", "c2"]).unwrap();
        fs::write(src.join("b.txt"), "two-edited\n").unwrap();

        let packed = pack_workspace(&src, None).unwrap();
        assert_eq!(packed.kind, TransferKind::GitBundle);
        assert!(packed.remote_url.is_none());
        assert!(!bundle_has_prerequisites(&packed.payload_path).unwrap());

        let dst_parent = tmp.path().join("brand-new");
        let applied = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-solo".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: dst_parent,
                target_project_path: None,
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: None,
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: None,
                force_overwrite: false,
            },
        )
        .unwrap();
        let dst = PathBuf::from(&applied.worktree_path);
        assert_eq!(run_git(&dst, &["rev-list", "--count", "HEAD"]).unwrap().trim(), "2");
        assert_eq!(fs::read_to_string(dst.join("a.txt")).unwrap(), "one\n");
        assert_eq!(fs::read_to_string(dst.join("b.txt")).unwrap(), "two-edited\n");
    }

    #[test]
    fn plain_non_git_folder_archive_preserves_files_and_excludes_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("notes-folder");
        fs::create_dir_all(src.join("docs")).unwrap();
        fs::write(src.join("README.md"), "# Notes\n").unwrap();
        fs::write(src.join("docs/guide.txt"), "hello world\n").unwrap();
        fs::write(src.join(".gitignore"), "*.log\n").unwrap();
        fs::write(src.join("debug.log"), "noise\n").unwrap();
        fs::write(src.join(".env"), "SECRET=1\n").unwrap();
        fs::create_dir_all(src.join(".ssh")).unwrap();
        fs::write(src.join(".ssh/id_ed25519"), "KEY\n").unwrap();
        fs::create_dir_all(src.join(".aws")).unwrap();
        fs::write(src.join(".aws/credentials"), "AWS\n").unwrap();

        let packed = pack_workspace(&src, None).unwrap();
        assert_eq!(packed.kind, TransferKind::FolderArchive);
        assert!(packed.branch.is_none());
        assert!(packed.tip.is_none());

        let dst_parent = tmp.path().join("out");
        let applied = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-folder".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: dst_parent,
                target_project_path: None,
                branch: None,
                tip: None,
                snapshot: None,
                remote_url: None,
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: None,
                force_overwrite: false,
            },
        )
        .unwrap();
        let dst = PathBuf::from(&applied.worktree_path);
        assert_eq!(fs::read_to_string(dst.join("README.md")).unwrap(), "# Notes\n");
        assert_eq!(fs::read_to_string(dst.join("docs/guide.txt")).unwrap(), "hello world\n");
        assert!(!dst.join(".env").exists());
        assert!(!dst.join(".ssh").exists());
        assert!(!dst.join(".aws").exists());
        assert!(!dst.join("debug.log").exists());
    }

    #[test]
    fn sha256_mismatch_and_invalid_archive_roll_back_atomically() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("plain");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("hello.txt"), "hi\n").unwrap();

        let packed = pack_workspace(&src, None).unwrap();
        let dst_parent = tmp.path().join("dest");
        let bad_sha = "0".repeat(64);
        let copy_path = tmp.path().join("payload-copy.tar.gz");
        fs::copy(&packed.payload_path, &copy_path).unwrap();

        let err = apply_workspace(
            &copy_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-bad-sha".into(),
                kind: packed.kind,
                project_name: "plain".into(),
                destination_parent: dst_parent.clone(),
                target_project_path: None,
                branch: None,
                tip: None,
                snapshot: None,
                remote_url: None,
                expected_sha256: bad_sha,
                create_worktree: false,
                expected_target_fingerprint: None,
                force_overwrite: false,
            },
        )
        .unwrap_err();
        assert!(err.is::<Sha256Mismatch>(), "expected Sha256Mismatch, got {err:#}");
        assert!(!copy_path.exists(), "mismatched payload file must be deleted");
        assert!(!dst_parent.join("plain").exists(), "no partial directory may remain");

        // Crafted tar.gz with `.env` secret must fail and roll back partial extraction.
        #[cfg(unix)]
        {
            let evil_archive = tmp.path().join("evil.tar.gz");
            {
                let f = File::create(&evil_archive).unwrap();
                let gz = GzEncoder::new(f, Compression::default());
                let mut builder = tar::Builder::new(gz);
                let mut h1 = tar::Header::new_gnu();
                h1.set_size(4);
                h1.set_mode(0o644);
                h1.set_cksum();
                builder.append_data(&mut h1, "ok.txt", &b"good"[..]).unwrap();
                let mut h2 = tar::Header::new_gnu();
                h2.set_size(6);
                h2.set_mode(0o644);
                h2.set_cksum();
                builder.append_data(&mut h2, ".env", &b"SECRET"[..]).unwrap();
                builder.into_inner().unwrap().finish().unwrap();
            }
            let evil_sha = sha256_file(&evil_archive).unwrap();
            let err = apply_workspace(
                &evil_archive,
                &ApplyWorkspaceOptions {
                    transfer_id: "tx-evil".into(),
                    kind: TransferKind::FolderArchive,
                    project_name: "evil-proj".into(),
                    destination_parent: dst_parent.clone(),
                    target_project_path: None,
                    branch: None,
                    tip: None,
                    snapshot: None,
                    remote_url: None,
                    expected_sha256: evil_sha,
                    create_worktree: false,
                    expected_target_fingerprint: None,
                    force_overwrite: false,
                },
            )
            .unwrap_err();
            assert!(
                err.to_string().contains("forbidden path"),
                "unexpected error: {err:#}"
            );
            assert!(
                !dst_parent.join("evil-proj").exists(),
                "atomic rollback must remove partially extracted folder"
            );
        }
    }

    #[test]
    fn over_limit_workspace_is_rejected_with_clear_error() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("big-repo");
        init_test_repo(&src, "main");
        // Incompressible pseudo-random bytes so bundle/archive exceeds custom tight limit.
        let mut data = Vec::with_capacity(64 * 1024);
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        for _ in 0..(8 * 1024) {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            data.extend_from_slice(&state.to_le_bytes());
        }
        fs::write(src.join("blob.bin"), &data).unwrap();
        run_git(&src, &["add", "blob.bin"]).unwrap();
        run_git(&src, &["commit", "-m", "add blob"]).unwrap();

        let err = pack_workspace_with_limit(&src, None, 1024)
            .err()
            .expect("expected transfer limit error");
        assert!(err.is::<TransferLimitExceeded>());
        assert_eq!(
            err.to_string(),
            "Unpushed changes exceed the 50 MB transfer limit. Push your branch first, then transfer again."
        );
    }

    #[test]
    fn apply_git_bundle_enforces_tree_fingerprint_anti_clobber_guard() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src-repo");
        init_test_repo(&src, "main");
        fs::write(src.join("app.txt"), "v1\n").unwrap();
        run_git(&src, &["add", "."]).unwrap();
        run_git(&src, &["commit", "-m", "v1"]).unwrap();

        let target = tmp.path().join("target-repo");
        run_git(tmp.path(), &["clone", src.to_str().unwrap(), target.to_str().unwrap()]).unwrap();
        run_git(&target, &["config", "user.name", "Test"]).unwrap();
        run_git(&target, &["config", "user.email", "test@example.com"]).unwrap();

        // Advance source with a new commit + uncommitted change.
        fs::write(src.join("app.txt"), "v2 from source\n").unwrap();
        run_git(&src, &["add", "."]).unwrap();
        run_git(&src, &["commit", "-m", "v2"]).unwrap();

        let packed = pack_workspace(&src, None).unwrap();
        assert!(packed.source_tree_fingerprint.is_some());

        // Make target dirty with unrelated local work.
        fs::write(target.join("app.txt"), "unrelated local edit\n").unwrap();
        fs::write(target.join("wip.txt"), "local untracked\n").unwrap();
        let target_fp = compute_working_tree_fingerprint(&target).unwrap();

        // 1. Applying without matching expected_target_fingerprint fails closed with AntiClobberConflict.
        let err = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-clobber-1".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: tmp.path().to_path_buf(),
                target_project_path: Some(target.clone()),
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: None,
                force_overwrite: false,
            },
        )
        .unwrap_err();
        let conflict = err
            .downcast_ref::<super::super::AntiClobberConflict>()
            .expect("must fail closed with AntiClobberConflict");
        assert!(conflict.conflicting_paths.contains(&"app.txt".to_string()));
        assert!(conflict.conflicting_paths.contains(&"wip.txt".to_string()));
        // Local edit must remain completely untouched.
        assert_eq!(fs::read_to_string(target.join("app.txt")).unwrap(), "unrelated local edit\n");

        // 1b. Force overwrite with missing or stale expected_target_fingerprint MUST also fail closed.
        let force_missing_err = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-clobber-force-missing".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: tmp.path().to_path_buf(),
                target_project_path: Some(target.clone()),
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: None,
                force_overwrite: true,
            },
        )
        .unwrap_err();
        assert!(force_missing_err.is::<super::super::AntiClobberConflict>());

        let force_stale_err = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-clobber-force-stale".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: tmp.path().to_path_buf(),
                target_project_path: Some(target.clone()),
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: Some("0".repeat(64)),
                force_overwrite: true,
            },
        )
        .unwrap_err();
        let stale_conflict = force_stale_err
            .downcast_ref::<super::super::AntiClobberConflict>()
            .expect("stale force overwrite must fail closed with refreshed AntiClobberConflict");
        assert_eq!(stale_conflict.actual_fingerprint, target_fp.tree_digest);
        assert_eq!(fs::read_to_string(target.join("app.txt")).unwrap(), "unrelated local edit\n");

        // 2. Providing exact expected_target_fingerprint lets apply succeed.
        let applied = apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-clobber-2".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: tmp.path().to_path_buf(),
                target_project_path: Some(target.clone()),
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree: false,
                expected_target_fingerprint: Some(target_fp.tree_digest),
                force_overwrite: false,
            },
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(PathBuf::from(&applied.worktree_path).join("app.txt")).unwrap(),
            "v2 from source\n"
        );
    }

    /// A source with one commit more than its clone, and that clone.
    fn source_ahead_of_its_clone(tmp: &Path) -> (PathBuf, PathBuf) {
        let src = tmp.join("web");
        init_test_repo(&src, "main");
        for (at, text) in ["one\n", "two\n"].into_iter().enumerate() {
            fs::write(src.join("app.txt"), text).unwrap();
            run_git(&src, &["add", "."]).unwrap();
            run_git(&src, &["commit", "-m", text.trim()]).unwrap();
            if at == 0 {
                run_git(tmp, &["clone", src.to_str().unwrap(), "clone"]).unwrap();
            }
        }
        let clone = tmp.join("clone");
        run_git(&clone, &["config", "user.name", "Test"]).unwrap();
        run_git(&clone, &["config", "user.email", "test@example.com"]).unwrap();
        (src, clone)
    }

    fn into_checkout(packed: &PackedWorkspace, parent: &Path, target: Option<&Path>, force: Option<String>) -> Result<ApplyWorkspaceResult> {
        into_repository(packed, parent, target, false, force)
    }

    fn into_repository(packed: &PackedWorkspace, parent: &Path, target: Option<&Path>, create_worktree: bool, force: Option<String>) -> Result<ApplyWorkspaceResult> {
        apply_workspace(
            &packed.payload_path,
            &ApplyWorkspaceOptions {
                transfer_id: "tx-into-checkout".into(),
                kind: packed.kind,
                project_name: packed.project_name.clone(),
                destination_parent: parent.to_path_buf(),
                target_project_path: target.map(Path::to_path_buf),
                branch: packed.branch.clone(),
                tip: packed.tip.clone(),
                snapshot: packed.snapshot.clone(),
                remote_url: packed.remote_url.clone(),
                expected_sha256: packed.sha256.clone(),
                create_worktree,
                force_overwrite: force.is_some(),
                expected_target_fingerprint: force,
            },
        )
    }

    #[test]
    fn a_transfer_never_moves_a_branch_that_has_commits_of_its_own() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let (src, clone) = source_ahead_of_its_clone(tmp.path());
        fs::write(clone.join("own.txt"), "own\n").unwrap();
        run_git(&clone, &["add", "."]).unwrap();
        run_git(&clone, &["commit", "-m", "own"]).unwrap();
        let own = run_git(&clone, &["rev-parse", "main"]).unwrap();
        let packed = pack_workspace(&src, None).unwrap();

        let error = into_checkout(&packed, tmp.path(), Some(&clone), None).unwrap_err().to_string();
        assert!(error.contains("The branch main in"), "{error}");
        // Confirming that files are overwritten does not say commits may go.
        let seen = compute_working_tree_fingerprint(&clone).unwrap().tree_digest;
        assert!(into_checkout(&packed, tmp.path(), Some(&clone), Some(seen)).is_err());
        assert_eq!(run_git(&clone, &["rev-parse", "main"]).unwrap(), own);
        assert_eq!(fs::read_to_string(clone.join("app.txt")).unwrap().trim(), "one");
        assert!(clone.join("own.txt").exists());

        // The same commit on no branch at all.
        run_git(&clone, &["checkout", "--detach"]).unwrap();
        run_git(&clone, &["branch", "-f", "main", "main~1"]).unwrap();
        let error = into_checkout(&packed, tmp.path(), Some(&clone), None).unwrap_err().to_string();
        assert!(error.contains("on no branch"), "{error}");
        assert_eq!(run_git(&clone, &["rev-parse", "HEAD"]).unwrap(), own);

        // Kept by a branch, it may be left; and main, with nothing of its own, moves.
        run_git(&clone, &["branch", "kept"]).unwrap();
        into_checkout(&packed, tmp.path(), Some(&clone), None).unwrap();
        assert_eq!(run_git(&clone, &["rev-parse", "main"]).unwrap().trim(), packed.tip.as_deref().unwrap());
        assert_eq!(run_git(&clone, &["rev-parse", "kept"]).unwrap(), own);
    }

    #[test]
    fn a_refused_transfer_adds_no_remote() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let (src, clone) = source_ahead_of_its_clone(tmp.path());
        let bare = tmp.path().join("origin.git");
        run_git(tmp.path(), &["init", "--bare", "-b", "main", "origin.git"]).unwrap();
        run_git(&src, &["remote", "add", "origin", bare.to_str().unwrap()]).unwrap();
        run_git(&src, &["push", "-u", "origin", "main"]).unwrap();
        fs::write(src.join("app.txt"), "three\n").unwrap();
        run_git(&src, &["commit", "-am", "three"]).unwrap();
        // The bundle needs a commit that the target can only get from the source's remote.
        run_git(&clone, &["remote", "remove", "origin"]).unwrap();
        fs::write(clone.join("own.txt"), "own\n").unwrap();
        run_git(&clone, &["add", "."]).unwrap();
        run_git(&clone, &["commit", "-m", "own"]).unwrap();
        // The same once more, without what the refused transfer fetched.
        run_git(tmp.path(), &["clone", "--no-local", clone.to_str().unwrap(), "other"]).unwrap();
        let other = tmp.path().join("other");
        run_git(&other, &["remote", "remove", "origin"]).unwrap();
        let packed = pack_workspace(&src, None).unwrap();
        assert!(bundle_has_prerequisites(&packed.payload_path).unwrap());
        let before = run_git(&clone, &["for-each-ref"]).unwrap();

        let error = into_checkout(&packed, tmp.path(), Some(&clone), None).unwrap_err().to_string();
        assert!(error.contains("The branch main in"), "{error}");
        assert!(run_git(&clone, &["remote"]).unwrap().trim().is_empty());
        assert_eq!(run_git(&clone, &["for-each-ref"]).unwrap(), before);

        // Beside it, in a worktree of its own, nothing is in the way.
        into_repository(&packed, tmp.path(), Some(&other), true, None).unwrap();
        assert_eq!(run_git(&other, &["remote", "get-url", "origin"]).unwrap().trim(), bare.to_str().unwrap());
    }

    #[test]
    fn a_transfer_never_moves_a_branch_that_is_open_in_another_worktree() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let (src, clone) = source_ahead_of_its_clone(tmp.path());
        let other = tmp.path().join("other");
        run_git(&clone, &["checkout", "-b", "elsewhere"]).unwrap();
        run_git(&clone, &["worktree", "add", other.to_str().unwrap(), "main"]).unwrap();
        let before = run_git(&clone, &["rev-parse", "main"]).unwrap();
        let packed = pack_workspace(&src, None).unwrap();
        let error = into_checkout(&packed, tmp.path(), Some(&clone), None).unwrap_err().to_string();
        assert!(error.contains("The branch main is open in"), "{error}");
        assert_eq!(run_git(&clone, &["rev-parse", "main"]).unwrap(), before);
        assert!(run_git(&other, &["status", "--porcelain"]).unwrap().is_empty());
    }

    #[test]
    fn another_project_of_the_same_name_is_not_changed() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let (src, _) = source_ahead_of_its_clone(tmp.path());
        let packed = pack_workspace(&src, None).unwrap();
        let parent = tmp.path().join("projects");
        let there = parent.join(&packed.project_name);
        init_test_repo(&there, "trunk");
        fs::write(there.join("theirs.txt"), "theirs\n").unwrap();
        run_git(&there, &["add", "."]).unwrap();
        run_git(&there, &["commit", "-m", "theirs"]).unwrap();
        let refs = run_git(&there, &["for-each-ref"]).unwrap();

        // Chosen by its name or only found there, and as a new worktree too.
        for (target, create_worktree) in [(None, false), (Some(there.as_path()), false), (Some(there.as_path()), true)] {
            let error = into_repository(&packed, &parent, target, create_worktree, None).unwrap_err().to_string();
            assert!(error.contains("is a different project"), "{error}");
        }
        assert_eq!(run_git(&there, &["for-each-ref"]).unwrap(), refs);
        assert!(run_git(&there, &["remote"]).unwrap().trim().is_empty());
        assert_eq!(run_git(&there, &["worktree", "list", "--porcelain"]).unwrap().matches("worktree ").count(), 1);
        assert_eq!(run_git(&there, &["symbolic-ref", "--short", "HEAD"]).unwrap().trim(), "trunk");
        assert!(there.join("theirs.txt").exists());

        // The same remote says it is the same project, however it is written.
        run_git(&there, &["remote", "add", "origin", "git@example.com:Acme/web.git"]).unwrap();
        let own = commits_held(&there).unwrap();
        let tip = run_git(&there, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let unrelated = run_git(&there, &["commit-tree", "-m", "unrelated", "HEAD^{tree}"]).unwrap().trim().to_string();
        assert!(!is_same_project(&there, &own, &unrelated, None).unwrap());
        assert!(!is_same_project(&there, &own, &unrelated, Some("git@example.com:Acme/site.git")).unwrap());
        assert!(is_same_project(&there, &own, &unrelated, Some("git@example.com:Acme/web")).unwrap());
        assert!(is_same_project(&there, &own, &tip, None).unwrap());
        // Nothing is in it yet.
        assert!(is_same_project(&there, &BTreeSet::new(), &unrelated, None).unwrap());
    }
}
