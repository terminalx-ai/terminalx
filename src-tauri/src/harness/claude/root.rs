//! Claude Code as root, as on a server whose only user is root.
//!
//! It does not start in bypass mode there: "--dangerously-skip-permissions
//! cannot be used with root/sudo privileges for security reasons", and it
//! exits. Every other mode starts. A chat meant to run in Bypass goes on in
//! [`MODE_INSTEAD`] and says so ([`NOTICE`]), rather than fail at its first
//! message.
//!
//! The refusal does not hold where the owner of the computer has told Claude
//! Code that it runs in a sandbox. That is theirs to say: TerminalX looks for
//! it, and never sets it to get past the refusal.
//!
//! Probed as root on Linux with 2.1.358. Refused: `--permission-mode
//! bypassPermissions`, `--dangerously-skip-permissions`,
//! `--allow-dangerously-skip-permissions` beside another mode, and a live
//! switch to bypass. A sandbox is `IS_SANDBOX`, only as `1`, or
//! `CLAUDE_CODE_BUBBLEWRAP`, as `1`, `true`, `yes` or `on`, in the environment
//! or under `env` in the user's `settings.json`.

use std::path::Path;

use crate::harness::settings::BYPASS_MODE;

/// The nearest mode Claude Code starts in as root.
pub const MODE_INSTEAD: &str = "auto";

pub const NOTICE: &str = "TerminalX runs as root on this computer, and Claude Code refuses to bypass permissions as root. This chat is in Auto mode instead. To use Bypass permissions here, run TerminalX as another user.";

/// How a chat's agent is started, which decides what it finds in its environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start {
    /// In a pane, from the user's login shell and so after their profile.
    Terminal,
    /// Over pipes, straight from this process.
    Pipes,
}

/// The mode to start or switch to in place of `mode`, where Claude Code would refuse that one in `cwd`.
pub fn instead_of(mode: &str, cwd: &Path, start: Start) -> Option<&'static str> {
    (super::normalize_mode(mode) == BYPASS_MODE && refuses_bypass(cwd, start)).then_some(MODE_INSTEAD)
}

/// Whether Claude Code, started here for `cwd`, refuses bypass mode.
pub fn refuses_bypass(cwd: &Path, start: Start) -> bool {
    runs_as_root(cwd) && !declares_sandbox(inherited) && !project_declares_sandbox(cwd) && !settings_declare_sandbox()
        && !(start == Start::Terminal && login_shell_declares_sandbox(cwd))
}

/// Whether `output`, the last a CLI printed, says that it refused bypass mode.
/// Only a line that begins with it counts, not a chat about it.
pub fn refused_bypass(output: &str) -> bool {
    output.lines().any(|line| {
        let line = line.trim();
        line.strip_prefix("Error: ").unwrap_or(line).starts_with("--dangerously-skip-permissions cannot be used with root/sudo privileges")
    })
}

fn declares_sandbox(value: impl Fn(&str) -> Option<String>) -> bool {
    value("IS_SANDBOX").is_some_and(|value| value == "1")
        || value("CLAUDE_CODE_BUBBLEWRAP").is_some_and(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

/// The variables the project's sessions are started with.
fn project_declares_sandbox(cwd: &Path) -> bool {
    crate::store::environment::launch(&cwd.to_string_lossy()).is_ok_and(|launch| declares_sandbox(|name| launch.values.get(name).cloned()))
}

/// `env` in the user's own `settings.json`. A repository's is not read: it has no say in this.
fn settings_declare_sandbox() -> bool {
    let settings = super::trust::settings_file().and_then(|path| std::fs::read(path).ok()).and_then(|text| serde_json::from_slice::<serde_json::Value>(&text).ok());
    settings.is_some_and(|settings| declares_sandbox(|name| {
        let value = settings.get("env")?.get(name)?;
        Some(value.as_str().map_or_else(|| value.to_string(), str::to_owned))
    }))
}

/// What `shell` has in the two variables once it has read the user's profile.
#[cfg(unix)]
fn login_shell_says(shell: &str) -> bool {
    const SAID: &str = "terminalx-sandbox=";
    // A profile that takes longer is taken to say nothing.
    const WITHIN: std::time::Duration = std::time::Duration::from_secs(5);
    let mut command = std::process::Command::new(shell);
    command.args(["-l", "-c", &format!("printf '\\n{SAID}%s,%s\\n' \"$IS_SANDBOX\" \"$CLAUDE_CODE_BUBBLEWRAP\"")]);
    let Ok(output) = crate::git::output_within(command, WITHIN) else { return false };
    // A profile may print something of its own first.
    let Some((sandbox, bubblewrap)) = output.lines().rev().find_map(|line| line.strip_prefix(SAID)?.split_once(',')) else { return false };
    declares_sandbox(|name| Some(if name == "IS_SANDBOX" { sandbox } else { bubblewrap }.to_owned()))
}

#[cfg(not(test))]
fn runs_as_root(_cwd: &Path) -> bool {
    crate::listen::current_user().1
}

#[cfg(not(test))]
fn inherited(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

#[cfg(all(unix, not(test)))]
fn login_shell_declares_sandbox(_cwd: &Path) -> bool {
    login_shell_says(&crate::pty::shell())
}

/// Nobody is root there, so nothing asks.
#[cfg(all(not(unix), not(test)))]
fn login_shell_declares_sandbox(_cwd: &Path) -> bool {
    false
}

#[cfg(test)]
use stand_in::{inherited, login_shell_declares_sandbox, runs_as_root};

/// Who a test's chats run as, by folder. Not root, where none said: no test
/// depends on who runs it, or on what that user declares.
#[cfg(test)]
pub(crate) mod stand_in {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    /// Folders worked in as root, with whether the login shell declares a sandbox.
    static AS_ROOT: Mutex<BTreeMap<PathBuf, bool>> = Mutex::new(BTreeMap::new());

    pub(crate) fn as_root(cwd: &Path, sandbox_in_profile: bool) {
        AS_ROOT.lock().unwrap_or_else(|error| error.into_inner()).insert(cwd.to_path_buf(), sandbox_in_profile);
    }

    fn said(cwd: &Path) -> Option<bool> {
        AS_ROOT.lock().unwrap_or_else(|error| error.into_inner()).get(cwd).copied()
    }

    pub(super) fn runs_as_root(cwd: &Path) -> bool { said(cwd).is_some() }
    pub(super) fn login_shell_declares_sandbox(cwd: &Path) -> bool { said(cwd) == Some(true) }
    pub(super) fn inherited(_name: &str) -> Option<String> { None }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn declared(name: &'static str, value: &'static str) -> bool {
        declares_sandbox(|asked| (asked == name).then(|| value.to_owned()))
    }

    #[test]
    fn a_sandbox_is_declared_in_the_words_claude_code_takes_and_no_others() {
        assert!(declared("IS_SANDBOX", "1"));
        for no in ["", "0", "true", "TRUE", "yes", "on"] { assert!(!declared("IS_SANDBOX", no), "IS_SANDBOX={no}"); }
        for yes in ["1", "true", "TRUE", "yes", "on"] { assert!(declared("CLAUDE_CODE_BUBBLEWRAP", yes), "CLAUDE_CODE_BUBBLEWRAP={yes}"); }
        for no in ["", "0", "false", "x"] { assert!(!declared("CLAUDE_CODE_BUBBLEWRAP", no), "CLAUDE_CODE_BUBBLEWRAP={no}"); }
    }

    #[test]
    fn the_refusal_is_known_by_the_line_the_cli_prints() {
        let printed = "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";
        assert!(refused_bypass(printed) && refused_bypass(&format!("a warning\nError: {printed}\n")));
        assert!(!refused_bypass("Error: settings.json line 14: Unexpected token }"));
        assert!(!refused_bypass(&format!("The ticket is about \"{printed}\", which Claude prints.")));
    }

    #[test]
    fn only_bypass_as_root_is_replaced() {
        let _home = crate::store::temp_home();
        let (root, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        stand_in::as_root(root.path(), false);
        for start in [Start::Terminal, Start::Pipes] {
            // No mode at all is the default one, which is bypass.
            for mode in ["bypassPermissions", "bypass", "yolo", ""] {
                assert_eq!(instead_of(mode, root.path(), start), Some("auto"), "{mode:?} {start:?}");
                assert_eq!(instead_of(mode, other.path(), start), None, "another user keeps {mode:?}");
            }
            for mode in ["plan", "manual", "auto", "acceptEdits"] { assert_eq!(instead_of(mode, root.path(), start), None, "{mode}"); }
        }
    }

    #[test]
    fn a_sandbox_the_owner_declared_keeps_bypass_where_the_agent_will_see_it() {
        let _home = crate::store::temp_home();
        let profile = tempfile::tempdir().unwrap();
        stand_in::as_root(profile.path(), true);
        assert!(!refuses_bypass(profile.path(), Start::Terminal), "a pane's agent starts after the profile");
        assert!(refuses_bypass(profile.path(), Start::Pipes), "over pipes no profile is read");

        let settings = super::super::trust::settings_file().unwrap();
        std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
        for (env, refused) in [(r#"{"IS_SANDBOX":"1"}"#, false), (r#"{"IS_SANDBOX":"0"}"#, true), (r#"{"CLAUDE_CODE_BUBBLEWRAP":true}"#, false), ("{}", true)] {
            std::fs::write(&settings, format!(r#"{{"env":{env}}}"#)).unwrap();
            assert_eq!(refuses_bypass(profile.path(), Start::Pipes), refused, "{env}");
        }
    }

    #[test]
    fn a_sandbox_declared_for_the_project_keeps_bypass() {
        let _home = crate::store::temp_home();
        let root = tempfile::tempdir().unwrap();
        stand_in::as_root(root.path(), false);
        crate::store::environment::set_test_launch([("IS_SANDBOX".to_string(), "1".to_string())].into());
        assert!(!refuses_bypass(root.path(), Start::Pipes));
    }

    #[cfg(unix)]
    #[test]
    fn the_login_shell_is_asked_after_its_profile_and_past_what_that_prints() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let shell = |name: &str, profile: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\nunset IS_SANDBOX CLAUDE_CODE_BUBBLEWRAP\n{profile}\n[ \"$1\" = -l ] && [ \"$2\" = -c ] && eval \"$3\"\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            login_shell_says(path.to_str().unwrap())
        };
        assert!(shell("declares", "echo Welcome; export IS_SANDBOX=1"));
        assert!(shell("bubblewrap", "printf 'no newline'; export CLAUDE_CODE_BUBBLEWRAP=true"));
        assert!(!shell("silent", "echo Welcome"));
        assert!(!shell("fails", "exit 3"));
        assert!(!login_shell_says(dir.path().join("missing").to_str().unwrap()));
    }
}
