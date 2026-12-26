//! Deterministic cryptographic working-tree fingerprinting and anti-clobber
//! guard for workspace transfers (Laptop <-> SSH <-> Cloud VM).
//!
//! Computes a SHA-256 [`WorkingTreeFingerprint`] over `(headCommit, branch,
//! staged Git index entries `(mode, object_id, stage, path)`, staged & unstaged
//! tracked file paths + working-tree content/mode SHA-256 digests, and untracked
//! non-ignored file paths + content/mode SHA-256 digests)`.
//!
//! Before applying a transfer directly onto an existing target checkout,
//! [`verify_target_not_clobbered`] compares the target's live fingerprint
//! against `expected_target_fingerprint`. Even when `force_overwrite` is `true`,
//! `expected_target_fingerprint` MUST be present and strictly match the live
//! recomputed target fingerprint; if the target changed after conflict
//! inspection (stale fingerprint) or has unexpected dirty work, it **fails
//! closed** with a fresh [`AntiClobberConflict`] listing the live fingerprint
//! and conflicting dirty paths so unrelated local work is never clobbered.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use anyhow::{anyhow, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const FINGERPRINT_GIT_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_FOLDER_DEPTH: usize = 64;

/// Deterministic cryptographic snapshot of a workspace working tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeFingerprint {
    /// Full `HEAD` commit OID when inside a Git repository with at least one commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    /// Active branch name when attached to a local branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// True when any staged, unstaged tracked, or untracked non-ignored change exists.
    pub dirty: bool,
    /// Number of staged/unstaged modified, added, or deleted tracked paths.
    pub tracked_dirty_count: usize,
    /// Number of untracked non-ignored paths.
    pub untracked_count: usize,
    /// Sorted relative paths of all dirty working-tree entries.
    #[serde(default)]
    pub dirty_paths: Vec<String>,
    /// Lowercase hex SHA-256 digest uniquely representing this working-tree state.
    pub tree_digest: String,
}

/// Structured fail-closed conflict returned when applying a transfer would
/// overwrite unexpected dirty work on the destination checkout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("Anti-clobber guard blocked transfer into {target_path}: {reason}")]
pub struct AntiClobberConflict {
    pub code: String,
    pub target_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_fingerprint: Option<String>,
    pub actual_fingerprint: String,
    pub conflicting_paths: Vec<String>,
    pub reason: String,
}

impl AntiClobberConflict {
    pub const CODE: &'static str = "anti_clobber_conflict";
}

fn git_cmd(cwd: &Path) -> Command {
    let mut cmd = crate::git::git();
    cmd.args(crate::git::HOOKS_OFF).current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_NO_REPLACE_OBJECTS", "1");
    for var in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_QUARANTINE_PATH",
    ] {
        cmd.env_remove(var);
    }
    cmd
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String> {
    let mut cmd = git_cmd(cwd);
    cmd.args(args);
    crate::git::output_within(cmd, FINGERPRINT_GIT_TIMEOUT)
        .map_err(|error| anyhow!("fingerprint git {}: {error}", args.first().copied().unwrap_or("")))
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_path_entry(abs_path: &Path) -> Result<String> {
    let meta = match fs::symlink_metadata(abs_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok("deleted".to_string());
        }
        Err(err) => return Err(err.into()),
    };
    if meta.file_type().is_symlink() {
        let target = fs::read_link(abs_path)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        return Ok(format!("symlink:{}", sha256_bytes_hex(target.as_bytes())));
    }
    if meta.is_dir() {
        return Ok("dir".to_string());
    }
    #[cfg(unix)]
    let mode_tag = {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            "100755"
        } else {
            "100644"
        }
    };
    #[cfg(not(unix))]
    let mode_tag = "100644";
    let mut file = File::open(abs_path)
        .with_context(|| format!("open working-tree file {}", abs_path.display()))?;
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
    let content_hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("file:{mode_tag}:{content_hex}"))
}

/// Compute a deterministic cryptographic [`WorkingTreeFingerprint`] for `root`.
///
/// For Git repositories, incorporates `HEAD`, active branch, every staged or
/// unstaged tracked modification/deletion with its content SHA-256 digest, and
/// every untracked non-ignored file with its content SHA-256 digest.
/// For non-Git folders, incorporates all non-ignored files sorted by path.
pub fn compute_working_tree_fingerprint(root: &Path) -> Result<WorkingTreeFingerprint> {
    let root_canon = crate::paths::canonicalize(root)
        .with_context(|| format!("resolve workspace root {}", root.display()))?;
    ensure!(
        root_canon.is_dir(),
        "Workspace root is not a directory: {}",
        root_canon.display()
    );

    let inside_git = run_git(&root_canon, &["rev-parse", "--is-inside-work-tree"])
        .ok()
        .is_some_and(|out| out.trim() == "true");

    if inside_git {
        compute_git_fingerprint(&root_canon)
    } else {
        compute_folder_fingerprint(&root_canon)
    }
}

fn compute_git_fingerprint(root: &Path) -> Result<WorkingTreeFingerprint> {
    let head_commit = run_git(root, &["rev-parse", "--verify", "HEAD^{commit}"])
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()));
    let branch = run_git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Capture every staged index entry `(mode, object_id, stage, path)` in
    // deterministic sorted order so changing staged content A -> B while
    // keeping working-tree content C always produces a distinct fingerprint.
    let stage_raw = run_git(root, &["ls-files", "--stage", "-z"])?;
    let mut index_entries: Vec<(String, String, String, String)> = Vec::new();
    for record in stage_raw.split('\0').filter(|r| !r.is_empty()) {
        let Some((meta_part, rel_path)) = record.split_once('\t') else {
            continue;
        };
        if rel_path.is_empty() {
            continue;
        }
        let mut parts = meta_part.split_whitespace();
        let (Some(mode), Some(object_id), Some(stage)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        index_entries.push((
            rel_path.to_string(),
            stage.to_string(),
            mode.to_string(),
            object_id.to_ascii_lowercase(),
        ));
    }
    index_entries.sort();

    let mut index_hasher = Sha256::new();
    index_hasher.update(b"terminalx-index-fp-v1\0");
    for (rel_path, stage, mode, object_id) in &index_entries {
        index_hasher.update(mode.as_bytes());
        index_hasher.update(b"\0");
        index_hasher.update(object_id.as_bytes());
        index_hasher.update(b"\0");
        index_hasher.update(stage.as_bytes());
        index_hasher.update(b"\0");
        index_hasher.update(rel_path.as_bytes());
        index_hasher.update(b"\0");
    }
    let index_bytes = index_hasher.finalize();
    let index_digest: String = index_bytes.iter().map(|b| format!("{b:02x}")).collect();

    // `--porcelain=v1 -z --no-renames --untracked-files=all` gives exact,
    // unescaped, NUL-delimited staged/unstaged/untracked entries.
    let status_raw = run_git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
        ],
    )?;

    // Map rel_path -> (status_xy, is_untracked, entry_digest)
    let mut entries: BTreeMap<String, (String, bool, String)> = BTreeMap::new();
    let mut tracked_dirty_count = 0usize;
    let mut untracked_count = 0usize;

    for record in status_raw.split('\0').filter(|r| !r.is_empty()) {
        if record.len() < 4 {
            continue;
        }
        let status_xy = &record[..2];
        let rel_path = &record[3..];
        if rel_path.is_empty() {
            continue;
        }
        let is_untracked = status_xy == "??";
        let abs_path = root.join(rel_path);
        let entry_digest = sha256_path_entry(&abs_path)?;
        if is_untracked {
            untracked_count += 1;
        } else {
            tracked_dirty_count += 1;
        }
        entries.insert(
            rel_path.to_string(),
            (status_xy.to_string(), is_untracked, entry_digest),
        );
    }

    let mut tree_hasher = Sha256::new();
    tree_hasher.update(b"terminalx-tree-fp-v2\0git\0");
    tree_hasher.update(head_commit.as_deref().unwrap_or("").as_bytes());
    tree_hasher.update(b"\0");
    tree_hasher.update(branch.as_deref().unwrap_or("").as_bytes());
    tree_hasher.update(b"\0");
    tree_hasher.update(index_digest.as_bytes());
    tree_hasher.update(b"\0");

    let mut dirty_paths = Vec::with_capacity(entries.len());
    for (rel_path, (status_xy, is_untracked, entry_digest)) in entries {
        tree_hasher.update(if is_untracked { b"U\0" } else { b"T\0" });
        tree_hasher.update(status_xy.as_bytes());
        tree_hasher.update(b"\0");
        tree_hasher.update(rel_path.as_bytes());
        tree_hasher.update(b"\0");
        tree_hasher.update(entry_digest.as_bytes());
        tree_hasher.update(b"\0");
        dirty_paths.push(rel_path);
    }

    let final_bytes = tree_hasher.finalize();
    let tree_digest: String = final_bytes.iter().map(|b| format!("{b:02x}")).collect();

    Ok(WorkingTreeFingerprint {
        head_commit,
        branch,
        dirty: !dirty_paths.is_empty(),
        tracked_dirty_count,
        untracked_count,
        dirty_paths,
        tree_digest,
    })
}

fn compute_folder_fingerprint(root: &Path) -> Result<WorkingTreeFingerprint> {
    let local_ignore = crate::mirror_rules::LocalIgnore::load(root);
    let mut files: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(root.to_path_buf(), String::new(), 0)];

    while let Some((dir, prefix, depth)) = stack.pop() {
        if depth > MAX_FOLDER_DEPTH {
            continue;
        }
        let entries = fs::read_dir(&dir)
            .with_context(|| format!("read directory {}", dir.display()))?;
        for entry in entries.filter_map(Result::ok) {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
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
            if is_dir {
                stack.push((entry.path(), rel, depth + 1));
            } else if file_type.is_file() {
                files.insert(rel, entry.path());
            }
        }
    }

    let mut digest_hasher = Sha256::new();
    digest_hasher.update(b"terminalx-tree-fp-v1\0folder\0");

    let mut dirty_paths = Vec::with_capacity(files.len());
    for (rel_path, abs_path) in files {
        let entry_digest = sha256_path_entry(&abs_path)?;
        digest_hasher.update(b"F\0");
        digest_hasher.update(rel_path.as_bytes());
        digest_hasher.update(b"\0");
        digest_hasher.update(entry_digest.as_bytes());
        digest_hasher.update(b"\0");
        dirty_paths.push(rel_path);
    }

    let final_bytes = digest_hasher.finalize();
    let tree_digest: String = final_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let untracked_count = dirty_paths.len();

    Ok(WorkingTreeFingerprint {
        head_commit: None,
        branch: None,
        dirty: !dirty_paths.is_empty(),
        tracked_dirty_count: 0,
        untracked_count,
        dirty_paths,
        tree_digest,
    })
}

/// Fail-closed anti-clobber verification before applying a transfer onto an
/// existing target checkout.
///
/// - When `force_overwrite` is `true`:
///   - REQUIRES `expected_target_fingerprint` to be present AND strictly equal
///     to the live recomputed `actual.tree_digest` (case-insensitive 64-hex SHA-256).
///   - If missing or stale (target changed after conflict inspection), **fails
///     closed** with a fresh [`AntiClobberConflict`] containing the new live
///     fingerprint and dirty paths.
/// - When `force_overwrite` is `false`:
///   - If the target checkout is clean (`!actual.dirty`) and no
///     `expected_target_fingerprint` was provided, allows apply.
///   - If `expected_target_fingerprint` was provided, requires it to match
///     `actual.tree_digest`.
///   - If the target checkout is dirty, allows apply ONLY if
///     `expected_target_fingerprint` matches `actual.tree_digest`; otherwise
///     **fails closed** with [`AntiClobberConflict`] listing every conflicting
///     dirty path.
pub fn verify_target_not_clobbered(
    target_root: &Path,
    expected_target_fingerprint: Option<&str>,
    force_overwrite: bool,
) -> Result<WorkingTreeFingerprint> {
    let actual = compute_working_tree_fingerprint(target_root)?;
    let expected_norm = expected_target_fingerprint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    if force_overwrite {
        if expected_norm.as_deref() == Some(actual.tree_digest.as_str()) {
            return Ok(actual);
        }

        let reason = if expected_norm.is_some() {
            format!(
                "Target checkout changed after conflict inspection: live working-tree fingerprint ({}) no longer matches expectedTargetFingerprint ({} conflicting path{}).",
                &actual.tree_digest[..12.min(actual.tree_digest.len())],
                actual.dirty_paths.len(),
                if actual.dirty_paths.len() == 1 { "" } else { "s" }
            )
        } else {
            format!(
                "Force overwrite requires expectedTargetFingerprint matching the live working-tree fingerprint ({}) before overwriting {} conflicting path{}.",
                &actual.tree_digest[..12.min(actual.tree_digest.len())],
                actual.dirty_paths.len(),
                if actual.dirty_paths.len() == 1 { "" } else { "s" }
            )
        };

        return Err(AntiClobberConflict {
            code: AntiClobberConflict::CODE.to_string(),
            target_path: target_root.to_string_lossy().into_owned(),
            expected_fingerprint: expected_norm,
            actual_fingerprint: actual.tree_digest,
            conflicting_paths: actual.dirty_paths,
            reason,
        }
        .into());
    }

    if !actual.dirty {
        if let Some(ref exp) = expected_norm {
            if exp.as_str() != actual.tree_digest.as_str() {
                let reason = format!(
                    "Target checkout working-tree fingerprint ({}) does not match expectedTargetFingerprint.",
                    &actual.tree_digest[..12.min(actual.tree_digest.len())]
                );
                return Err(AntiClobberConflict {
                    code: AntiClobberConflict::CODE.to_string(),
                    target_path: target_root.to_string_lossy().into_owned(),
                    expected_fingerprint: expected_norm,
                    actual_fingerprint: actual.tree_digest,
                    conflicting_paths: actual.dirty_paths,
                    reason,
                }
                .into());
            }
        }
        return Ok(actual);
    }

    if expected_norm.as_deref() == Some(actual.tree_digest.as_str()) {
        return Ok(actual);
    }

    let reason = if expected_norm.is_some() {
        format!(
            "Target checkout has dirty changes whose working-tree fingerprint ({}) does not match expectedTargetFingerprint ({} conflicting path{}).",
            &actual.tree_digest[..12.min(actual.tree_digest.len())],
            actual.dirty_paths.len(),
            if actual.dirty_paths.len() == 1 { "" } else { "s" }
        )
    } else {
        format!(
            "Target checkout has {} uncommitted/untracked path{} and no matching expectedTargetFingerprint was provided.",
            actual.dirty_paths.len(),
            if actual.dirty_paths.len() == 1 { "" } else { "s" }
        )
    };

    Err(AntiClobberConflict {
        code: AntiClobberConflict::CODE.to_string(),
        target_path: target_root.to_string_lossy().into_owned(),
        expected_fingerprint: expected_norm,
        actual_fingerprint: actual.tree_digest,
        conflicting_paths: actual.dirty_paths,
        reason,
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        run_git(dir, &["init", "-b", "main"]).unwrap();
        run_git(dir, &["config", "user.name", "Test"]).unwrap();
        run_git(dir, &["config", "user.email", "test@example.com"]).unwrap();
        fs::write(dir.join("README.md"), "hello\n").unwrap();
        run_git(dir, &["add", "."]).unwrap();
        run_git(dir, &["commit", "-m", "init"]).unwrap();
    }

    #[test]
    fn working_tree_fingerprint_is_deterministic_and_sensitive_to_content_and_untracked_files() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        init_repo(&repo);

        let clean1 = compute_working_tree_fingerprint(&repo).unwrap();
        let clean2 = compute_working_tree_fingerprint(&repo).unwrap();
        assert_eq!(clean1, clean2);
        assert!(!clean1.dirty);
        assert_eq!(clean1.branch.as_deref(), Some("main"));
        assert!(clean1.head_commit.is_some());
        assert_eq!(clean1.tree_digest.len(), 64);

        // Modify tracked file -> digest changes and dirty flag flips.
        fs::write(repo.join("README.md"), "hello modified\n").unwrap();
        let mod_fp = compute_working_tree_fingerprint(&repo).unwrap();
        assert!(mod_fp.dirty);
        assert_eq!(mod_fp.tracked_dirty_count, 1);
        assert_eq!(mod_fp.untracked_count, 0);
        assert_eq!(mod_fp.dirty_paths, vec!["README.md".to_string()]);
        assert_ne!(mod_fp.tree_digest, clean1.tree_digest);

        // Add untracked file -> digest changes again.
        fs::write(repo.join("notes.txt"), "wip\n").unwrap();
        let untracked_fp = compute_working_tree_fingerprint(&repo).unwrap();
        assert_eq!(untracked_fp.tracked_dirty_count, 1);
        assert_eq!(untracked_fp.untracked_count, 1);
        assert_eq!(
            untracked_fp.dirty_paths,
            vec!["README.md".to_string(), "notes.txt".to_string()]
        );
        assert_ne!(untracked_fp.tree_digest, mod_fp.tree_digest);
    }

    #[test]
    fn anti_clobber_guard_fails_closed_on_mismatched_dirty_target_and_allows_exact_match_or_force() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("target");
        init_repo(&repo);

        // Clean target always passes.
        assert!(verify_target_not_clobbered(&repo, None, false).is_ok());

        // Dirty target without expected fingerprint fails closed with AntiClobberConflict.
        fs::write(repo.join("README.md"), "local edits\n").unwrap();
        fs::write(repo.join("scratch.rs"), "fn wip() {}\n").unwrap();
        let live = compute_working_tree_fingerprint(&repo).unwrap();

        let err = verify_target_not_clobbered(&repo, None, false).unwrap_err();
        let conflict = err.downcast_ref::<AntiClobberConflict>().unwrap();
        assert_eq!(conflict.code, AntiClobberConflict::CODE);
        assert_eq!(conflict.actual_fingerprint, live.tree_digest);
        assert_eq!(
            conflict.conflicting_paths,
            vec!["README.md".to_string(), "scratch.rs".to_string()]
        );

        // Wrong expected fingerprint also fails closed.
        let wrong_err =
            verify_target_not_clobbered(&repo, Some(&"0".repeat(64)), false).unwrap_err();
        assert!(wrong_err.is::<AntiClobberConflict>());

        // Exact matching expected fingerprint is allowed.
        let matched = verify_target_not_clobbered(&repo, Some(&live.tree_digest), false).unwrap();
        assert_eq!(matched.tree_digest, live.tree_digest);

        // force_overwrite WITHOUT expected_target_fingerprint MUST fail closed.
        let missing_force = verify_target_not_clobbered(&repo, None, true).unwrap_err();
        let missing_conflict = missing_force.downcast_ref::<AntiClobberConflict>().unwrap();
        assert_eq!(missing_conflict.actual_fingerprint, live.tree_digest);

        // force_overwrite WITH exact matching live fingerprint succeeds.
        let forced = verify_target_not_clobbered(&repo, Some(&live.tree_digest), true).unwrap();
        assert_eq!(forced.tree_digest, live.tree_digest);

        // Target changes AFTER conflict inspection -> stale fingerprint MUST fail closed
        // even when force_overwrite is true, returning the refreshed live fingerprint.
        fs::write(repo.join("extra.rs"), "fn newer() {}\n").unwrap();
        let refreshed = compute_working_tree_fingerprint(&repo).unwrap();
        assert_ne!(refreshed.tree_digest, live.tree_digest);
        let stale_err =
            verify_target_not_clobbered(&repo, Some(&live.tree_digest), true).unwrap_err();
        let stale_conflict = stale_err.downcast_ref::<AntiClobberConflict>().unwrap();
        assert_eq!(stale_conflict.actual_fingerprint, refreshed.tree_digest);
        assert_eq!(
            stale_conflict.expected_fingerprint.as_deref(),
            Some(live.tree_digest.as_str())
        );
        assert!(stale_conflict.conflicting_paths.contains(&"extra.rs".to_string()));
    }

    #[test]
    fn working_tree_fingerprint_distinguishes_staged_index_changes_with_identical_working_content() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("staged-repo");
        init_repo(&repo);

        // Stage content A, then write working-tree content C (status = MM).
        fs::write(repo.join("README.md"), "staged content A\n").unwrap();
        run_git(&repo, &["add", "README.md"]).unwrap();
        fs::write(repo.join("README.md"), "working content C\n").unwrap();
        let fp_a = compute_working_tree_fingerprint(&repo).unwrap();

        // Stage content B, then restore the exact same working-tree content C (status is still MM).
        fs::write(repo.join("README.md"), "staged content B\n").unwrap();
        run_git(&repo, &["add", "README.md"]).unwrap();
        fs::write(repo.join("README.md"), "working content C\n").unwrap();
        let fp_b = compute_working_tree_fingerprint(&repo).unwrap();

        assert!(fp_a.dirty);
        assert!(fp_b.dirty);
        assert_eq!(fp_a.dirty_paths, fp_b.dirty_paths);
        assert_ne!(
            fp_a.tree_digest, fp_b.tree_digest,
            "changing staged index blob A -> B with identical working content C must change tree_digest"
        );
    }
}
