//! Desktop writes and explicit native consent. CLI/phone expose only reads.
use crate::paths::Canonical;
use crate::store::configuration::{self, Layer, Resolution, Store};
use serde_json::Value;

type CmdResult<T> = Result<T, String>;

/// Each value carries every layer that supplies it (PRO-140); environment values are redacted in all of them.
#[tauri::command]
pub async fn configuration_resolve(project_path: Option<String>) -> CmdResult<configuration::LayeredResolution> {
    tauri::async_runtime::spawn_blocking(move || configuration::layered_view(project_path.as_deref()))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}
/// Settings files: every file the project's settings resolve from, highest layer first. Paths, key counts,
/// Git state and the first problem by key and line; never a value.
#[tauri::command]
pub async fn settings_files_list(project_path: Option<String>) -> CmdResult<Vec<configuration::FileLayer>> {
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<_> {
        let repository = project_path.as_deref().map(|p| configuration::repository(std::path::Path::new(p))).transpose()?;
        Ok(Store::current()?.files(repository.as_ref()))
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}
/// The editors Settings may open a settings file in. The webview names one of these ids; it never
/// names a program.
const EDITORS: [(&str, &str); 3] = [("cursor", "Cursor"), ("vscode", "Visual Studio Code"), ("zed", "Zed")];

/// The program behind an editor id of [`EDITORS`]; `None` is the file's default app.
pub(crate) fn editor_program(editor: Option<&str>) -> Result<Option<&'static str>, String> {
    match editor {
        None => Ok(None),
        Some(id) => EDITORS.iter().find(|(known, _)| *known == id).map(|(_, program)| Some(*program)).ok_or_else(|| format!("Unknown editor: {}", id.chars().take(40).collect::<String>())),
    }
}

/// A path Settings may open: an existing settings file of a layer the app reads (the user file, the
/// managed policy, or a repository's `.terminalx/settings.json` / `settings.local.json`).
fn settings_file(path: &std::path::Path, user: Option<&std::path::Path>) -> anyhow::Result<std::path::PathBuf> {
    let path = crate::files::existing_local_path(path)?;
    anyhow::ensure!(path.is_file(), "{} is not a settings file", path.display());
    let canonical = |known: &std::path::Path| known.canonical().ok();
    let known = user.and_then(canonical).is_some_and(|user| user == path)
        || crate::store::managed_configuration::path().and_then(canonical).is_some_and(|managed| managed == path)
        || (path.parent().and_then(|dir| dir.file_name()).is_some_and(|dir| dir == ".terminalx")
            && path.file_name().is_some_and(|name| name == "settings.json" || name == "settings.local.json"));
    anyhow::ensure!(known, "{} is not a settings file", path.display());
    Ok(path)
}

/// Open a settings file in its default app, or in one of `EDITORS` by id.
#[tauri::command]
pub async fn open_settings_file(app: tauri::AppHandle, path: String, editor: Option<String>) -> CmdResult<()> {
    let program = editor_program(editor.as_deref())?;
    let path = tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<_> {
        let user = crate::store::settings::file::status().ok().map(|status| std::path::PathBuf::from(status.path()));
        settings_file(std::path::Path::new(&path), user.as_deref())
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_path(path.to_string_lossy(), program).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn configuration_write(state: tauri::State<'_, crate::AppState>, project_path: Option<String>, layer: Layer, key: String, value: Option<Value>) -> CmdResult<()> {
    // The runtime runs setup and archive hooks; one that predates script keys would ignore them.
    require_runtime_level(&state, if [configuration::SETUP_SCRIPT, configuration::ARCHIVE_SCRIPT, configuration::ARCHIVE_TIMEOUT].contains(&key.as_str()) { 2 } else { 1 })?;
    tauri::async_runtime::spawn_blocking(move || {
        let repository = project_path.as_deref().map(|p| configuration::repository(std::path::Path::new(p))).transpose()?;
        Store::current()?.write(repository.as_ref(), layer, &key, value)
    }).await.map_err(|e| e.to_string())?.map_err(|e: anyhow::Error| e.to_string())
}
#[tauri::command]
pub async fn configuration_review(app: tauri::AppHandle, state: tauri::State<'_, crate::AppState>, project_path: String) -> CmdResult<bool> {
    require_runtime(&state)?;
    review(&app, &project_path).await
}

pub(crate) async fn review(app: &tauri::AppHandle, project: &str) -> CmdResult<bool> {
    let project_path = project.to_string();
    let (repository, resolved, layered) = tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<_> {
        let repository = configuration::repository(std::path::Path::new(&project_path))?;
        let files = Store::current()?.resolve(Some(&repository))?;
        let layered = files.values.values().any(|value| !matches!(value.source, Layer::User | Layer::Defaults));
        let resolved = configuration::with_private_sources(Some(&project_path), files);
        Ok((repository, resolved, layered))
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    use tauri::Manager;
    if layered { require_runtime(&app.state::<crate::AppState>())?; }
    let Some(trust) = resolved.trust.as_ref().filter(|trust| trust.required) else { return Ok(true); };
    let hash = trust.hash.clone();
    let message = review_message(&repository.root, &resolved, false);
    let revealed = review_message(&repository.root, &resolved, true);
    let answer = crate::commands::cloud_control_question_with_details(app.clone(), "Trust repository configuration".into(), message, Some(revealed), "Trust settings".into()).await;
    if !matches!(answer, crate::cloud_control::Answer::Accepted) { return Ok(false); }
    tauri::async_runtime::spawn_blocking(move || Store::current()?.trust(&repository, &hash))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    Ok(true)
}

/// What a project brings along for Codex and its chat here leaves out.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProjectLeftOut {
    files: Vec<String>,
    /// It could be read whole, so a person may approve it.
    approvable: bool,
}

struct CodexProject { cwd: std::path::PathBuf, found: crate::harness::codex::project::Found }

/// The project of a Codex chat on this computer, where Codex would now start
/// without the settings it brings.
fn codex_project(session_id: &str, tab_id: &str) -> anyhow::Result<Option<CodexProject>> {
    use crate::harness::codex::{home, project};
    let session = crate::store::index::get(session_id)?;
    let tab = session.tab(tab_id).ok_or_else(|| anyhow::anyhow!("This tab no longer exists."))?;
    if tab.harness != "codex" || tab.transport == crate::store::index::AgentTransport::Pty { return Ok(None); }
    let (cwd, home) = (std::path::PathBuf::from(tab.effective_cwd(&session.cwd)), home::user_root());
    if project::word(&cwd, home.as_deref()) != project::Word::Untrusted { return Ok(None); }
    let found = project::look(&cwd, home.as_deref());
    Ok(Some(CodexProject { cwd, found }))
}

#[tauri::command]
pub async fn codex_project_left_out(session_id: String, tab_id: String) -> CmdResult<Option<CodexProjectLeftOut>> {
    tauri::async_runtime::spawn_blocking(move || codex_project(&session_id, &tab_id))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
        .map(|project| project.map(|project| CodexProjectLeftOut { approvable: project.found.hash.is_some() && !crate::outside_code::waits_in(&project.cwd), files: project.found.files }))
}

/// Ask the person at this computer, in a window of its own: an agent can ask
/// for this, and cannot answer it.
#[tauri::command]
pub async fn codex_project_review(app: tauri::AppHandle, session_id: String, tab_id: String) -> CmdResult<bool> {
    use crate::harness::codex::{home, project};
    let Some(CodexProject { cwd, found }) = tauri::async_runtime::spawn_blocking(move || codex_project(&session_id, &tab_id))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())? else { return Ok(true) };
    let Some(hash) = found.hash else { return Err("These settings cannot be read whole, so they cannot be approved. Codex goes on without them.".into()) };
    let message = codex_project_message(&cwd, &found.files);
    let answer = crate::commands::cloud_control_question_with_details(app, "Use this project's Codex settings?".into(), message, None, "Use settings".into()).await;
    if !matches!(answer, crate::cloud_control::Answer::Accepted) { return Ok(false); }
    tauri::async_runtime::spawn_blocking(move || project::approve(&cwd, home::user_root().as_deref(), &hash))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    Ok(true)
}

/// Whether the folder of a session on this computer is on another
/// repository's branch that nobody has said yes to.
#[tauri::command]
pub async fn outside_code_in_folder(session_id: String) -> CmdResult<Option<crate::outside_code::InFolder>> {
    tauri::async_runtime::spawn_blocking(move || crate::outside_code::in_folder(&crate::store::index::get(&session_id)?))
        .await.map_err(|e| e.to_string())?.map_err(|e: anyhow::Error| format!("{e:#}"))
}

/// Ask the person at this computer, in a window of its own: an agent can ask
/// for this, and cannot answer it. The yes is to the commit they were shown.
#[tauri::command]
pub async fn outside_code_review(app: tauri::AppHandle, session_id: String) -> CmdResult<bool> {
    let look = move || -> anyhow::Result<_> {
        let entry = crate::store::index::get(&session_id)?;
        Ok(crate::outside_code::in_folder(&entry)?.map(|found| (entry.cwd, found)))
    };
    let Some((cwd, found)) = tauri::async_runtime::spawn_blocking(look).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))? else { return Ok(true) };
    let message = outside_code_message(&cwd, &found);
    let answer = crate::commands::cloud_control_question_with_details(app, "Use this branch's settings and hooks?".into(), message, None, "Use them".into()).await;
    if !matches!(answer, crate::cloud_control::Answer::Accepted) { return Ok(false); }
    tauri::async_runtime::spawn_blocking(move || crate::outside_code::seen(std::path::Path::new(&cwd), &found.commit))
        .await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))?;
    Ok(true)
}

fn outside_code_message(cwd: &str, found: &crate::outside_code::InFolder) -> String {
    format!("This folder is on {}, code from {}.\n\nWith your yes, the project's Claude and Codex settings you approved are used here, and Git hooks run for the agent. Both can start programs that come with this branch.\n\nin {}\n\nYour yes holds for commit {} alone. After another one you are asked again.",
        clean(&found.branch, 200), clean(&found.from, 200), clean(cwd, 1024), found.commit.chars().take(12).collect::<String>())
}

/// `text` on one line, whatever a repository named it.
fn clean(text: &str, limit: usize) -> String {
    text.chars().flat_map(char::escape_default).take(limit).collect()
}

fn codex_project_message(cwd: &std::path::Path, files: &[String]) -> String {
    let shown: Vec<_> = files.iter().take(20).map(|file| format!("  {}", clean(file, 200))).collect();
    let more = if files.len() > 20 { format!("\n  and {} more", files.len() - 20) } else { String::new() };
    format!("Codex chats in this project start without the settings it brings along, and without its AGENTS.md. TerminalX asks also where Codex knows the folder already.\n\nThese settings can start programs on this computer:\n\n{}{more}\n\nin {}\n\nYour yes holds for exactly these files, in this project. If one changes, you are asked again. Scripts they call can change without another question.", shown.join("\n"), clean(&cwd.to_string_lossy(), 1024))
}

fn require_runtime(state: &crate::AppState) -> CmdResult<()> { require_runtime_level(state, 1) }
fn require_runtime_level(state: &crate::AppState, needed: u64) -> CmdResult<()> {
    let compatible = state.runtime().is_some_and(|runtime| runtime.build().mobile.get("layeredConfiguration").and_then(Value::as_u64).is_some_and(|level| level >= needed));
    if !compatible { return Err("Restart TerminalX with an updated local runtime before saving or trusting layered configuration. The current runtime cannot enforce these settings.".into()); }
    Ok(())
}

fn review_message(root: &std::path::Path, resolved: &Resolution, reveal: bool) -> String {
    let name = clean(&root.file_name().unwrap_or_default().to_string_lossy(), 120);
    let keys = resolved.trust.as_ref().map(|trust| trust.keys.as_slice()).unwrap_or_default();
    let entries: Vec<_> = keys.iter().take(20).filter_map(|key| {
        let value = resolved.values.get(key)?;
        let displayed = if key.starts_with("environment.") && !reveal { "••••••••".into() }
            else { let value = value.value.as_str().unwrap_or_default();
                let text = clean(value, 512);
                if value.chars().flat_map(char::escape_default).count() > 512 { format!("{text}… [truncated; inspect file]") } else { text }
            };
        Some(format!("{key} = {displayed}"))
    }).collect();
    let remaining = if keys.len() > 20 { format!("\n{} more settings; inspect the file before trusting.", keys.len() - 20) } else { String::new() };
    let scripts = if keys.iter().any(|key| key == configuration::SETUP_SCRIPT || key == configuration::ARCHIVE_SCRIPT) {
        " This repository wants to run commands: setupScript runs in each new workspace, archiveScript runs before a workspace is removed."
    } else { "" };
    format!("Trust shared settings from {name}?\n\nThese settings apply to new launches.{scripts} Environment variables can make programs execute code, including NODE_OPTIONS, BASH_ENV, ENV, ZDOTDIR, PYTHONSTARTUP, PERL5OPT, RUBYOPT, GIT_SSH_COMMAND, GIT_CONFIG_* and LD_LIBRARY_PATH. The branch prefix changes which branches workspace cleanup recognizes.\n\nFile: {}\n\n{}{remaining}\n\nOnly these exact file contents are trusted. Changes require another review. Cancel starts nothing.", clean(&root.join(".terminalx/settings.json").to_string_lossy(), 1024), entries.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use configuration::{ResolvedValue, Trust};
    #[test]
    fn review_masks_values_until_revealed_and_escapes_untrusted_text() {
        let resolved = Resolution { values: BTreeMap::from([("environment.NODE_OPTIONS".into(), ResolvedValue { value: Value::String("--require=secret\nTrust me".into()), source: Layer::RepositoryShared, locked: false, redacted: false })]), registry: configuration::REGISTRY, warnings: vec![], trust: Some(Trust { hash: "hash".into(), required: true, keys: vec!["environment.NODE_OPTIONS".into()] }) };
        let masked = review_message(std::path::Path::new("/repo"), &resolved, false);
        assert!(masked.contains("environment.NODE_OPTIONS = ••••••••"));
        assert!(!masked.contains("--require"));
        assert!(!masked.contains("wants to run commands"));
        let revealed = review_message(std::path::Path::new("/repo"), &resolved, true);
        assert!(revealed.contains("--require=secret\\nTrust me"));
        assert!(!revealed.contains("secret\nTrust me"));
        assert!(!masked.contains("not supported"));
    }
    #[test]
    fn review_shows_committed_scripts_as_commands() {
        let resolved = Resolution { values: BTreeMap::from([("setupScript".into(), ResolvedValue { value: Value::String("pnpm install\ncurl x".into()), source: Layer::RepositoryShared, locked: false, redacted: false })]), registry: configuration::REGISTRY, warnings: vec![], trust: Some(Trust { hash: "hash".into(), required: true, keys: vec!["setupScript".into()] }) };
        let message = review_message(std::path::Path::new("/repo"), &resolved, false);
        assert!(message.contains("wants to run commands"));
        assert!(message.contains("setupScript = pnpm install\\ncurl x"), "{message}");
    }
}

#[cfg(test)]
mod open_tests {
    use super::{codex_project_message, settings_file, EDITORS};

    #[test]
    fn only_settings_files_of_known_layers_open() {
        let dir = tempfile::tempdir().unwrap();
        let user = dir.path().join("settings.json");
        std::fs::write(&user, "{}").unwrap();
        let repo = dir.path().join("repo/.terminalx");
        std::fs::create_dir_all(&repo).unwrap();
        for name in ["settings.json", "settings.local.json", "run.sh"] { std::fs::write(repo.join(name), "{}").unwrap(); }
        let other = dir.path().join("other.json");
        std::fs::write(&other, "{}").unwrap();
        assert!(settings_file(&user, Some(&user)).is_ok());
        assert!(settings_file(&repo.join("settings.json"), Some(&user)).is_ok());
        assert!(settings_file(&repo.join("settings.local.json"), Some(&user)).is_ok());
        assert!(settings_file(&repo.join("run.sh"), Some(&user)).is_err());
        assert!(settings_file(&other, Some(&user)).is_err());
        assert!(settings_file(&dir.path().join("repo"), Some(&user)).is_err());
        assert!(settings_file(&dir.path().join("missing.json"), Some(&user)).is_err());
    }

    #[test]
    fn the_question_about_codex_settings_lists_the_files_and_says_what_a_yes_covers() {
        let files: Vec<String> = std::iter::once(".codex/config.toml\nUse settings".to_string()).chain((0..24).map(|n| format!(".codex/rules/{n}.rules"))).collect();
        let message = codex_project_message(std::path::Path::new("/work/app"), &files);
        assert!(message.contains("  .codex/config.toml") && message.contains("and 5 more") && message.contains("in /work/app"), "{message}");
        assert!(!message.contains("\nUse settings"), "a file's name adds no line of its own: {message}");
        for word in ["can start programs", "exactly these files", "asked again", "Scripts they call can change"] { assert!(message.contains(word), "{word}"); }
    }

    #[test]
    fn editors_are_a_fixed_list() {
        assert_eq!(EDITORS.map(|(id, _)| id), ["cursor", "vscode", "zed"]);
    }
}
