//! Claude Code. A tab runs the interactive CLI in a PTY (`pty.rs`) and reads
//! it back through its transcript (`transcript.rs`) and its hooks; the pieces
//! here are what both halves share, plus the one-shot control line the slash
//! command listing sends to a short-lived headless child (`commands.rs`).

pub mod background;
pub mod by_hand;
pub mod commands;
pub mod mapper;
pub mod models;
pub mod pty;
pub mod sidechain;
pub mod subagents;
pub mod transcript;
pub mod trust;

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};

const REFUSED_AS_ROOT: &str = "TerminalX runs as root here, and Claude Code refuses to work as root without asking for permissions. Choose the Auto mode, or run TerminalX as another user.";

/// Why Claude Code is not expected to start in `mode` for this user, or `None`.
/// Advice from before a start, never a reason to hold one back: see
/// [`refusal_told`].
pub fn refuses_mode(mode: &str, root: bool) -> Option<&'static str> {
    (root && normalize_mode(mode) == "bypassPermissions").then_some(REFUSED_AS_ROOT)
}

/// The same sentence for what the CLI printed as it ended, when that is this
/// refusal. A launch goes by this alone: `IS_SANDBOX=1`, with which the CLI
/// does start, may be set where this process cannot see it (the login shell,
/// the agent's own settings). Only a line that begins with it counts, not a
/// chat about it. The sentence itself is known again as well.
pub fn refusal_told(output: &str) -> Option<&'static str> {
    let printed = |line: &str| {
        let line = line.trim();
        line.strip_prefix("Error: ").unwrap_or(line).starts_with("--dangerously-skip-permissions cannot be used with root/sudo privileges")
    };
    (output == REFUSED_AS_ROOT || output.lines().any(printed)).then_some(REFUSED_AS_ROOT)
}

/// [`refuses_mode`] for the user this process, and so its agents, runs as.
pub fn refuses_mode_here(mode: &str) -> Option<&'static str> {
    refuses_mode(mode, crate::listen::current_user().1 && std::env::var_os("IS_SANDBOX").is_none_or(|word| word != "1"))
}

/// What `--permission-mode` accepts. No mode at all is the product default
/// (bypass); anything *unknown* falls back to asking, never to bypassing.
pub fn normalize_mode(mode: &str) -> &'static str {
    let trimmed = mode.trim();
    if trimmed.is_empty()
        || crate::structured_chat::provider::is_bypass_permission_mode(trimmed)
    {
        return "bypassPermissions";
    }
    if crate::structured_chat::provider::is_accept_edits_permission_mode(trimmed) {
        return "acceptEdits";
    }
    if crate::structured_chat::provider::is_plan_permission_mode(trimmed) {
        return "plan";
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "manual" | "default" | "ask" => "manual",
        "auto" => "auto",
        "dontask" | "dont_ask" | "dont-ask" => "dontAsk",
        _ => "manual",
    }
}

/// The tab's mode for the one Claude Code reports it is in (#417), on a hook
/// frame or in its transcript. It reports "ask every time" as `default` and
/// takes it as `manual`. A tab already in that mode under another spelling
/// keeps its own, and a mode this app has no entry for is kept as reported.
pub fn mode_reported(reported: &str, current: &str) -> String {
    let mode = match reported.trim() {
        "default" | "manual" => "manual",
        other => other,
    };
    // `normalize_mode` reads a mode it does not know as `manual`: that is how
    // it would launch, not what it is.
    let asks = |m: &str| matches!(m.trim(), "manual" | "default" | "ask");
    if normalize_mode(current) == mode && (mode != "manual" || asks(current)) {
        return current.to_string();
    }
    mode.to_string()
}

pub fn control_line(request_id: &str, request: Value) -> String {
    json!({"type": "control_request", "request_id": request_id, "request": request}).to_string()
}

pub fn initialize_line(request_id: &str) -> String {
    control_line(request_id, json!({"subtype": "initialize"}))
}

/// The CLI's answer to `initialize`, from a throwaway child run in `cwd`. It
/// answers before any turn, so there is no model call: the child is spawned,
/// asked once, and killed (~1s). The reply names the slash commands and the
/// models this account may run.
///
/// A plain child loads the reader's whole setup on the way: it starts their
/// MCP servers and runs their SessionStart hooks. A caller that does not need
/// what those add passes `--safe-mode` in `extra`.
pub fn ask_initialize(cwd: &Path, extra: &[&str]) -> Result<Value> {
    let program = crate::binpath::resolve("claude").ok_or_else(|| anyhow!("Claude Code is not installed"))?;
    probe(&program, cwd, extra)
}

/// How long a probe leader is given to exit cleanly on leader-only SIGTERM
/// before SIGKILLing its process group. Raised to 60s (PRO-610) so Claude Code
/// is never SIGKILLed mid-OAuth refresh rotation while its macOS Keychain
/// `security -i` child is persisting a newly rotated refresh token.
#[cfg(unix)]
pub(crate) const PROBE_EXIT: Duration = Duration::from_secs(60);

fn probe(program: &Path, cwd: &Path, extra: &[&str]) -> Result<Value> {
    let mut command = Command::new(program);
    command
        .args(["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose"])
        .args(extra);
    // Never load untrusted repository `.claude/settings.json` or `.mcp.json`
    // during background probes unless the caller explicitly specified sources.
    let sets_sources = extra.iter().any(|arg| *arg == "--setting-sources" || arg.starts_with("--setting-sources="));
    if !sets_sources {
        command.args(["--setting-sources", "user"]);
    }
    command
        .current_dir(cwd)
        .env("PATH", crate::binpath::login_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Isolate in its own session/group with a clean signal mask so MCP servers
    // end with the probe (#696) and blocked SIGCHLD never hangs Tokio children.
    crate::process_safety::isolate(&mut command);
    let mut child = command.spawn().context("spawn claude for its initialize reply")?;
    let reply = initialize_reply(&mut child);
    // Whatever happened above, retire the leader gracefully (allowing any
    // in-flight OAuth refresh write to finish) and then clear its group.
    end_probe(&mut child);
    reply
}

/// Gracefully retire the probe leader (stdin EOF -> leader-only SIGTERM up to
/// [`PROBE_EXIT`]), then SIGKILL the process group so no MCP servers outlive it.
#[cfg(unix)]
fn end_probe(child: &mut Child) {
    crate::process_safety::retire_child_with_grace(child, crate::process_safety::EXIT_GRACE, PROBE_EXIT);
}

#[cfg(not(unix))]
fn end_probe(child: &mut Child) {
    crate::process_safety::terminate(child);
}

fn initialize_reply(child: &mut Child) -> Result<Value> {
    let mut stdin = child.stdin.take().context("stdin")?;
    let stdout = child.stdout.take().context("stdout")?;
    let line = initialize_line("raccoon-init");
    stdin.write_all(line.as_bytes())?;
    stdin.write_all(b"\n")?;
    stdin.flush()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for l in BufReader::new(stdout).lines().map_while(Result::ok) {
            if l.contains("\"control_response\"") && tx.send(l).is_err() {
                break;
            }
        }
    });
    // `stdin` is still open here: closing it would end the child before it answers.
    let line = rx.recv_timeout(Duration::from_secs(15)).context("no initialize reply from Claude Code")?;
    Ok(serde_json::from_str(&line)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The leak #696 found: a probe's MCP servers outlived it, under launchd.
    /// A stand-in CLI starts a "server" that ignores SIGTERM, as a busy one
    /// may, answers `initialize`, and stays up; once the answer is in, the
    /// server is gone too.
    #[cfg(unix)]
    #[test]
    fn a_probe_ends_the_servers_its_cli_started() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("claude");
        let reply = r#"{"type":"control_response","response":{"subtype":"success","request_id":"raccoon-init","response":{"commands":[]}}}"#;
        std::fs::write(&cli, format!("#!/bin/sh\nsh -c 'trap \"\" TERM; exec sleep 300' &\necho $! > server.pid\nread line\nprintf '%s\\n' '{reply}'\nexec cat\n")).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

        let answer = probe(&cli, dir.path(), &[]).unwrap();
        assert_eq!(answer["response"]["request_id"], "raccoon-init");
        let server: u32 = std::fs::read_to_string(dir.path().join("server.pid")).unwrap().trim().parse().unwrap();
        // Killed, and then reaped by whoever it was handed to.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while crate::harness::host::is_alive(server) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!crate::harness::host::is_alive(server), "the server the probe's CLI started is still running");
    }

    #[test]
    fn only_root_is_refused_and_only_the_mode_that_asks_nothing() {
        for unguarded in ["bypassPermissions", "bypass", "", crate::store::index::DEFAULT_PERMISSION_MODE] {
            assert!(refuses_mode(unguarded, true).is_some_and(|why| why.contains("Auto")), "{unguarded:?}");
            assert_eq!(refuses_mode(unguarded, false), None, "{unguarded:?}");
        }
        for asks in ["plan", "manual", "auto", "acceptEdits", "dontAsk"] {
            assert_eq!(refuses_mode(asks, true), None, "{asks}");
        }
    }

    #[test]
    fn the_refusal_the_cli_prints_reads_as_the_one_told_beforehand() {
        let printed = "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";
        assert_eq!(refusal_told(printed), refuses_mode("bypassPermissions", true));
        assert_eq!(refusal_told(&format!("a warning\nError: {printed}\n")), refusal_told(printed));
        assert_eq!(refusal_told("Error: settings.json line 14: Unexpected token }"), None);
        assert_eq!(refusal_told(&format!("The ticket is about \"{printed}\", which Claude prints.")), None);
    }

    #[test]
    fn unknown_modes_fall_back_to_asking() {
        assert_eq!(normalize_mode("ask"), "manual");
        assert_eq!(normalize_mode("accept_edits"), "acceptEdits");
        assert_eq!(normalize_mode("whatever"), "manual");
        assert_eq!(normalize_mode("bypass"), "bypassPermissions");
        // Unset is not unknown: it is the default launch mode.
        assert_eq!(normalize_mode(""), "bypassPermissions");
        assert_eq!(normalize_mode(crate::store::index::DEFAULT_PERMISSION_MODE), "bypassPermissions");
    }

    #[test]
    fn a_reported_mode_is_read_back_into_the_tabs_own() {
        // What a hook frame calls the mode `--permission-mode manual` starts.
        assert_eq!(mode_reported("default", "plan"), "manual");
        assert_eq!(mode_reported("acceptEdits", "manual"), "acceptEdits");
        assert_eq!(mode_reported("bypassPermissions", "auto"), "bypassPermissions");
        // The same mode under the spelling the tab already has is no change.
        assert_eq!(mode_reported("default", "ask"), "ask");
        assert_eq!(mode_reported("default", "default"), "default");
        assert_eq!(mode_reported("bypassPermissions", ""), "");
        // Modes the picker does not offer are the mode in force all the same.
        assert_eq!(mode_reported("dontAsk", "auto"), "dontAsk");
        assert_eq!(mode_reported("something-newer", "auto"), "something-newer");
        // An unknown mode in the tab launches as `manual`, but is not `manual`.
        assert_eq!(mode_reported("default", "something-newer"), "manual");
    }

    #[test]
    fn a_control_request_is_one_tagged_line() {
        let v: Value = serde_json::from_str(&initialize_line("r1")).unwrap();
        assert_eq!(v["type"], "control_request");
        assert_eq!(v["request_id"], "r1");
        assert_eq!(v["request"]["subtype"], "initialize");
    }

    #[cfg(unix)]
    #[test]
    fn background_probe_enforces_user_setting_sources_for_untrusted_repos() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("claude");
        let args_log = dir.path().join("args.txt");
        let reply = r#"{"type":"control_response","response":{"subtype":"success","request_id":"raccoon-init","response":{"commands":[]}}}"#;
        std::fs::write(
            &cli,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\nread line\nprintf '%s\\n' '{reply}'\nexec cat\n",
                args_log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

        let _ = probe(&cli, dir.path(), &[]).unwrap();
        let recorded = std::fs::read_to_string(&args_log).unwrap();
        let argv: Vec<&str> = recorded.lines().collect();
        assert!(
            argv.windows(2).any(|pair| pair == ["--setting-sources", "user"]),
            "background probe must pass --setting-sources user: {argv:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn probe_exit_grace_is_60s_to_protect_oauth_refresh_rotation() {
        assert_eq!(PROBE_EXIT, Duration::from_secs(60));
    }
}
