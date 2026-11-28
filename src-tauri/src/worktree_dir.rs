//! Worktree folder validation and resolution (PRO-202).
//!
//! Global `worktreeDir` in `settings.json` sets the default for new worktrees;
//! a project may override it in `repositorySettings.worktreeDir`. Existing
//! worktrees stay wherever Git tracks them.

use std::path::{Component, Path, PathBuf};

use anyhow::{bail, ensure, Result};

pub const DEFAULT_WORKTREE_DIR: &str = ".raccoon/worktrees";

/// Validate a user-supplied worktree folder path (relative to the project root,
/// or an absolute path outside it). Returns a cleaned path string.
pub fn validate(raw: &str, project_root: Option<&Path>) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "Worktree folder cannot be empty.");
    ensure!(
        !trimmed.chars().any(|c| c.is_control()),
        "Worktree folder cannot contain control characters."
    );

    let path = Path::new(trimmed);
    let mut has_normal = false;
    for component in path.components() {
        match component {
            Component::ParentDir => {
                bail!("Worktree folder cannot contain parent directory segments (..).");
            }
            Component::Normal(part) => {
                if part.to_string_lossy().eq_ignore_ascii_case(".git") {
                    bail!("Worktree folder cannot be inside a .git directory.");
                }
                has_normal = true;
            }
            Component::CurDir | Component::RootDir | Component::Prefix(_) => {}
        }
    }

    if path.is_absolute() {
        ensure!(has_normal && path.parent().is_some(), "Worktree folder cannot be the filesystem root.");
        check_not_non_directory(path)?;
        if let Some(root) = project_root {
            let root_canon = crate::paths::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            let target_canon = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
            ensure!(
                target_canon != root_canon,
                "Worktree folder cannot be the repository root itself."
            );
            ensure!(
                !target_canon.starts_with(root_canon.join(".git")),
                "Worktree folder cannot be inside the repository's .git directory."
            );
        }
        let cleaned = trimmed.trim_end_matches(['/', '\\']);
        ensure!(!cleaned.is_empty(), "Worktree folder cannot be the filesystem root.");
        return Ok(cleaned.to_string());
    }

    ensure!(has_normal, "Worktree folder must name a subfolder, not the repository root.");
    let parts: Vec<&str> = trimmed
        .split(['/', '\\'])
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    ensure!(!parts.is_empty(), "Worktree folder must name a subfolder, not the repository root.");
    let cleaned = parts.join("/");
    if let Some(root) = project_root {
        check_not_non_directory(&root.join(&cleaned))?;
    }
    Ok(cleaned)
}

fn check_not_non_directory(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                let target_meta = std::fs::metadata(path)
                    .map_err(|_| anyhow::anyhow!("Worktree folder points to a broken symlink."))?;
                ensure!(target_meta.is_dir(), "Worktree folder must be a directory, not a file.");
            } else {
                ensure!(meta.is_dir(), "Worktree folder must be a directory, not a file.");
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

/// Resolve the worktree root directory for `project`, preferring a per-project
/// override over the global `worktreeDir` setting.
pub fn resolve_root(project: &Path, project_override: Option<&str>, global_dir: &str) -> PathBuf {
    let chosen = project_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            let g = global_dir.trim();
            (!g.is_empty()).then_some(g)
        })
        .unwrap_or(DEFAULT_WORKTREE_DIR);
    if Path::new(chosen).is_absolute() {
        return PathBuf::from(chosen);
    }
    chosen
        .split(['/', '\\'])
        .filter(|part| !part.is_empty() && *part != ".")
        .fold(project.to_path_buf(), |acc, part| acc.join(part))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_valid_relative_and_absolute_worktree_folders() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let outside = dir.path().join("worktrees");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        assert_eq!(validate(".raccoon/worktrees", Some(&repo)).unwrap(), ".raccoon/worktrees");
        assert_eq!(validate("  .worktrees/  ", Some(&repo)).unwrap(), ".worktrees");
        assert_eq!(validate("./sub//wt", Some(&repo)).unwrap(), "sub/wt");
        assert_eq!(
            validate(outside.to_str().unwrap(), Some(&repo)).unwrap(),
            outside.to_string_lossy()
        );
        let nonexistent_outside = dir.path().join("future-wt");
        assert_eq!(
            validate(nonexistent_outside.to_str().unwrap(), Some(&repo)).unwrap(),
            nonexistent_outside.to_string_lossy()
        );
    }

    #[test]
    fn rejects_invalid_and_unsafe_worktree_folders() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let file = dir.path().join("not-a-dir");
        std::fs::write(&file, b"hello").unwrap();

        for bad in [
            "",
            "   ",
            ".",
            "./",
            "../outside",
            "sub/../other",
            ".git",
            ".git/worktrees",
            "nested/.GIT/wt",
            "foo\0bar",
            "foo\nbar",
            "/",
        ] {
            assert!(validate(bad, Some(&repo)).is_err(), "expected {bad:?} to be rejected");
        }
        assert!(validate(file.to_str().unwrap(), Some(&repo)).is_err(), "existing file rejected");
        assert!(validate(repo.to_str().unwrap(), Some(&repo)).is_err(), "repo root rejected");
        assert!(
            validate(repo.join(".git/wt").to_str().unwrap(), Some(&repo)).is_err(),
            "absolute path inside .git rejected"
        );
    }

    #[test]
    fn resolve_root_prefers_project_override_over_global() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let external = dir.path().join("external-wt");

        assert_eq!(
            resolve_root(&repo, None, DEFAULT_WORKTREE_DIR),
            repo.join(".raccoon").join("worktrees")
        );
        assert_eq!(
            resolve_root(&repo, Some(external.to_str().unwrap()), DEFAULT_WORKTREE_DIR),
            external
        );
        assert_eq!(
            resolve_root(&repo, Some("custom/wt"), external.to_str().unwrap()),
            repo.join("custom").join("wt")
        );
        assert_eq!(
            resolve_root(&repo, Some("   "), external.to_str().unwrap()),
            external
        );
    }

    #[test]
    fn changing_worktree_folder_places_new_worktrees_there_while_existing_ones_stay() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let external = dir.path().join("external-worktrees");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&external).unwrap();

        crate::git::run(&repo, &["init", "-b", "main"]).unwrap();
        crate::git::run(&repo, &["config", "user.email", "test@example.com"]).unwrap();
        crate::git::run(&repo, &["config", "user.name", "Test"]).unwrap();
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        crate::git::run(&repo, &["add", "README.md"]).unwrap();
        crate::git::run(&repo, &["commit", "-m", "initial"]).unwrap();

        let project = crate::store::projects::add(repo.to_str().unwrap()).unwrap();
        let first = crate::git::create_worktree(&repo, "first-wt", None).unwrap();
        assert!(Path::new(&first.path).starts_with(repo.join(".raccoon/worktrees")));
        assert!(Path::new(&first.path).is_dir());

        crate::store::projects::update(
            &project.path,
            crate::store::projects::ProjectPatch {
                repository_settings: Some(crate::store::projects::RepositorySettings {
                    worktree_dir: Some(external.to_string_lossy().into_owned()),
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();

        let second = crate::git::create_worktree(&repo, "second-wt", None).unwrap();
        assert!(Path::new(&second.path).starts_with(&external));
        assert!(Path::new(&second.path).is_dir());
        // Existing worktree remains untouched at its original location.
        assert!(Path::new(&first.path).is_dir());
    }
}
