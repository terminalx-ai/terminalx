//! Projects the installed agents already know, for the start screen's
//! "Found on this computer" list.
//!
//! Claude Code and Codex each keep a record of the folders they have been run
//! in, as the keys of `projects` in their own config file: `.claude.json`
//! (`harness::claude::trust` reads the same keys) and `config.toml`
//! (`harness::codex::home`). Only those keys are read here. No conversation is
//! opened, nothing is written, and nothing leaves this computer; the reader
//! adds a project by choosing it, as they would from the folder picker.
//!
//! A folder is offered when it is still there, is the main folder of a Git
//! repository, and is not a project already. A linked worktree is left out:
//! a session's own worktree is recorded by the agents too, and it is not a
//! project. Whether a folder is a repository is read from the folder itself
//! and Git is never run in it, so listing cannot run a repository's own
//! configuration.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use serde::Serialize;

/// As many as the start screen lists.
const LIMIT: usize = 5;
/// A config file larger than this is not read: it is not one an agent wrote.
const CONFIG_LIMIT: u64 = 64 * 1024 * 1024;

/// A folder an agent has worked in that is not a project yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundProject {
    pub path: String,
    /// The folder's own name.
    pub name: String,
    /// Which agents record it: `claude`, `codex`, in that order.
    pub agents: Vec<&'static str>,
}

/// The config file as text, or nothing when it is missing, unreadable or too large.
fn config_text(path: &Path) -> Option<String> {
    let size = std::fs::metadata(path).ok().filter(|meta| meta.is_file())?.len();
    if size > CONFIG_LIMIT {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// The folders Claude Code records: the keys of `projects` in `.claude.json`.
fn claude_folders(config: &Path) -> Vec<String> {
    let Some(text) = config_text(config) else { return Vec::new() };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else { return Vec::new() };
    value.get("projects").and_then(|projects| projects.as_object()).map(|projects| projects.keys().cloned().collect()).unwrap_or_default()
}

/// The folders Codex records: the names of the `[projects."<folder>"]` tables in `config.toml`.
fn codex_folders(config: &Path) -> Vec<String> {
    let Some(text) = config_text(config) else { return Vec::new() };
    let Ok(value) = text.parse::<toml::Table>() else { return Vec::new() };
    value.get("projects").and_then(|projects| projects.as_table()).map(|projects| projects.keys().cloned().collect()).unwrap_or_default()
}

/// `recorded` as a folder to look at: absolute, with this system's separators
/// and nothing to resolve (`.` or `..`), below a root, and not `home` itself.
fn candidate(recorded: &str, home: Option<&Path>) -> Option<PathBuf> {
    // `\\?\C:\code\app` as `C:\code\app`, the form Git and the agents read and the projects are kept in.
    let written = crate::paths::simplified(Path::new(recorded.trim()));
    if !written.is_absolute() || written.components().any(|part| matches!(part, Component::CurDir | Component::ParentDir)) {
        return None;
    }
    let folder: PathBuf = written.components().collect();
    folder.parent()?;
    folder.file_name()?;
    if home.is_some_and(|home| crate::paths::same(home, &folder)) {
        return None;
    }
    Some(folder)
}

/// When the repository in `folder` last changed, if `folder` is the main
/// folder of one: it holds a `.git` directory. A linked worktree and a
/// submodule hold a `.git` file instead, and a link is not followed.
fn repository_changed(folder: &Path) -> Option<SystemTime> {
    if !std::fs::metadata(folder).is_ok_and(|meta| meta.is_dir()) {
        return None;
    }
    let git = std::fs::symlink_metadata(folder.join(".git")).ok().filter(|meta| meta.is_dir())?;
    Some(git.modified().unwrap_or(SystemTime::UNIX_EPOCH))
}

/// Newest first, then by name, and no more than the screen lists.
fn ranked(mut found: Vec<(FoundProject, SystemTime)>) -> Vec<FoundProject> {
    found.sort_by(|(a, a_changed), (b, b_changed)| b_changed.cmp(a_changed).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())).then_with(|| a.path.cmp(&b.path)));
    found.into_iter().take(LIMIT).map(|(project, _)| project).collect()
}

/// The folders the two config files record that can be offered, given the
/// projects there are already (`added`) and the reader's home folder.
pub(crate) fn found_in(claude_config: Option<&Path>, codex_config: Option<&Path>, added: &[String], home: Option<&Path>) -> Vec<FoundProject> {
    let recorded = claude_config.map(claude_folders).unwrap_or_default().into_iter().map(|folder| (folder, "claude"))
        .chain(codex_config.map(codex_folders).unwrap_or_default().into_iter().map(|folder| (folder, "codex")));
    let mut found: Vec<(FoundProject, SystemTime)> = Vec::new();
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut refused: HashSet<PathBuf> = HashSet::new();
    for (recorded, agent) in recorded {
        let Some(folder) = candidate(&recorded, home) else { continue };
        if refused.contains(&folder) {
            continue;
        }
        // The same folder written two ways, or by both agents, is one project.
        let real = crate::paths::canonicalize(&folder).unwrap_or_else(|_| folder.clone());
        if let Some(at) = seen.iter().position(|known| *known == real) {
            let agents = &mut found[at].0.agents;
            if !agents.contains(&agent) {
                agents.push(agent);
            }
            continue;
        }
        let path = folder.to_string_lossy().into_owned();
        let changed = repository_changed(&folder).filter(|_| !added.iter().any(|project| crate::worktree_control::same_folder(project, &path)));
        let Some(changed) = changed else {
            refused.insert(folder);
            continue;
        };
        let name = folder.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        seen.push(real);
        found.push((FoundProject { path, name, agents: vec![agent] }, changed));
    }
    ranked(found)
}

/// What the start screen lists. Nothing in data-privacy mode, and nothing
/// when the projects there are cannot be read, since none could be left out.
pub fn found() -> Vec<FoundProject> {
    if crate::data_privacy::enabled() {
        return Vec::new();
    }
    let Ok((projects, _)) = crate::store::projects::list() else { return Vec::new() };
    let added: Vec<String> = projects.into_iter().map(|project| project.path).collect();
    let claude = crate::harness::claude::trust::config_file();
    let codex = crate::harness::codex::home::user_root().map(|root| root.join("config.toml"));
    found_in(claude.as_deref(), codex.as_deref(), &added, dirs::home_dir().as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// A folder under `root` holding a `.git` directory, as a repository's main folder does.
    fn repository(root: &Path, name: &str) -> PathBuf {
        let folder = root.join(name);
        std::fs::create_dir_all(folder.join(".git")).unwrap();
        folder
    }

    /// `.claude.json` under `root` recording `folders`, beside keys this module must not need.
    fn claude_config(root: &Path, folders: &[&Path]) -> PathBuf {
        let projects: serde_json::Map<String, serde_json::Value> = folders.iter().map(|folder| (folder.to_string_lossy().into_owned(), serde_json::json!({"hasTrustDialogAccepted": true}))).collect();
        let path = root.join(".claude.json");
        std::fs::write(&path, serde_json::to_vec(&serde_json::json!({"numStartups": 3, "projects": projects})).unwrap()).unwrap();
        path
    }

    /// `config.toml` under `root` recording `folders`.
    fn codex_config(root: &Path, folders: &[&Path]) -> PathBuf {
        let mut projects = toml::Table::new();
        for folder in folders {
            let mut entry = toml::Table::new();
            entry.insert("trust_level".into(), toml::Value::String("trusted".into()));
            projects.insert(folder.to_string_lossy().into_owned(), toml::Value::Table(entry));
        }
        let mut config = toml::Table::new();
        config.insert("model".into(), toml::Value::String("gpt".into()));
        config.insert("projects".into(), toml::Value::Table(projects));
        let path = root.join("config.toml");
        std::fs::write(&path, toml::to_string(&config).unwrap()).unwrap();
        path
    }

    fn names(found: &[FoundProject]) -> Vec<&str> {
        let mut names: Vec<&str> = found.iter().map(|project| project.name.as_str()).collect();
        names.sort_unstable();
        names
    }

    #[test]
    fn a_repository_either_agent_records_is_found_once_and_says_which_agents_know_it() {
        let dir = tempfile::tempdir().unwrap();
        let (api, web, docs) = (repository(dir.path(), "api"), repository(dir.path(), "web"), repository(dir.path(), "docs"));
        let claude = claude_config(dir.path(), &[&api, &web]);
        let codex = codex_config(dir.path(), &[&web, &docs]);
        let found = found_in(Some(&claude), Some(&codex), &[], None);
        assert_eq!(names(&found), ["api", "docs", "web"]);
        let agents = |name: &str| found.iter().find(|project| project.name == name).unwrap().agents.clone();
        assert_eq!(agents("api"), ["claude"]);
        assert_eq!(agents("web"), ["claude", "codex"]);
        assert_eq!(agents("docs"), ["codex"]);
        assert_eq!(found.iter().find(|project| project.name == "api").unwrap().path, api.to_string_lossy());
    }

    /// A folder one agent records with Windows' verbatim prefix is the
    /// same project as the plain path, and is offered in the plain form.
    #[cfg(windows)]
    #[test]
    fn a_folder_recorded_with_the_verbatim_prefix_is_listed_once_in_the_ordinary_form() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(dir.path()).unwrap();
        let api = repository(&root, "api");
        let verbatim = PathBuf::from(format!(r"\\?\{}", api.display()));
        let claude = claude_config(dir.path(), &[&verbatim]);
        let codex = codex_config(dir.path(), &[&api]);
        let found = found_in(Some(&claude), Some(&codex), &[], None);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].path, api.to_string_lossy());
        assert_eq!(found[0].agents, ["claude", "codex"]);
    }

    #[test]
    fn a_folder_that_is_gone_not_a_repository_or_only_a_worktree_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let kept = repository(dir.path(), "kept");
        let gone = dir.path().join("gone");
        let plain = dir.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        // A linked worktree and a submodule have a `.git` file that points elsewhere.
        let worktree = dir.path().join("kept-session-worktree");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(worktree.join(".git"), "gitdir: ../kept/.git/worktrees/session\n").unwrap();
        // A folder inside a repository is not that repository's main folder.
        let inside = kept.join("packages").join("core");
        std::fs::create_dir_all(&inside).unwrap();
        let claude = claude_config(dir.path(), &[&kept, &gone, &plain, &worktree, &inside]);
        assert_eq!(names(&found_in(Some(&claude), None, &[], None)), ["kept"]);
    }

    #[test]
    fn a_project_there_is_already_and_the_home_folder_are_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let (added, fresh) = (repository(dir.path(), "added"), repository(dir.path(), "fresh"));
        let home = repository(dir.path(), "home");
        let claude = claude_config(dir.path(), &[&added, &fresh, &home]);
        let found = found_in(Some(&claude), None, &[added.to_string_lossy().into_owned()], Some(&home));
        assert_eq!(names(&found), ["fresh"]);
    }

    #[test]
    fn a_path_that_is_relative_or_has_something_to_resolve_is_not_looked_at() {
        let dir = tempfile::tempdir().unwrap();
        let api = repository(dir.path(), "api");
        let round = dir.path().join("other").join("..").join("api");
        assert_eq!(candidate("api", None), None);
        assert_eq!(candidate("", None), None);
        assert_eq!(candidate(&round.to_string_lossy(), None), None);
        assert_eq!(candidate(&api.to_string_lossy(), None), Some(api.clone()));
        // The folder written with a trailing separator is the same folder.
        let trailing = format!("{}{}", api.to_string_lossy(), std::path::MAIN_SEPARATOR);
        let claude = claude_config(dir.path(), &[&api, Path::new(&trailing), &round]);
        assert_eq!(names(&found_in(Some(&claude), None, &[], None)), ["api"]);
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_folder_written_with_forward_slashes_is_the_same_folder() {
        let dir = tempfile::tempdir().unwrap();
        let api = repository(dir.path(), "api");
        let forward = api.to_string_lossy().replace('\\', "/");
        let claude = claude_config(dir.path(), &[Path::new(&forward)]);
        let codex = codex_config(dir.path(), &[&api]);
        let found = found_in(Some(&claude), Some(&codex), &[], None);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].agents, ["claude", "codex"]);
        assert!(!found[0].path.contains('/'), "{}", found[0].path);
        // A drive's root is nobody's project.
        assert_eq!(candidate("C:\\", None), None);
    }

    #[test]
    fn a_config_that_is_missing_or_not_what_the_agent_writes_finds_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let api = repository(dir.path(), "api");
        let missing = dir.path().join("absent.json");
        assert!(found_in(Some(&missing), Some(&missing), &[], None).is_empty());
        assert!(found_in(None, None, &[], None).is_empty());
        let broken = dir.path().join(".claude.json");
        std::fs::write(&broken, "{ not json").unwrap();
        let broken_toml = dir.path().join("config.toml");
        std::fs::write(&broken_toml, "[projects\n").unwrap();
        assert!(found_in(Some(&broken), Some(&broken_toml), &[], None).is_empty());
        // `projects` of another shape is not a list of folders.
        std::fs::write(&broken, serde_json::to_vec(&serde_json::json!({"projects": [api.to_string_lossy()]})).unwrap()).unwrap();
        std::fs::write(&broken_toml, "projects = \"none\"\n").unwrap();
        assert!(found_in(Some(&broken), Some(&broken_toml), &[], None).is_empty());
    }

    #[test]
    fn the_newest_repositories_are_listed_first_and_no_more_than_the_screen_shows() {
        let at = |seconds: u64| SystemTime::UNIX_EPOCH + Duration::from_secs(seconds);
        let project = |name: &str| FoundProject { path: format!("/work/{name}"), name: name.into(), agents: vec!["claude"] };
        let listed = ranked(vec![(project("old"), at(10)), (project("Beta"), at(50)), (project("new"), at(90)), (project("alpha"), at(50))]);
        assert_eq!(listed.iter().map(|project| project.name.as_str()).collect::<Vec<_>>(), ["new", "alpha", "Beta", "old"]);
        let many: Vec<_> = (0..LIMIT as u64 + 3).map(|n| (project(&format!("p{n}")), at(n))).collect();
        assert_eq!(ranked(many).len(), LIMIT);
    }
}
