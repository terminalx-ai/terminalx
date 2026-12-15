//! The agent-browser bridge: one named daemon session per browser profile,
//! commands serialized per session, each bounded by a timeout, and a stuck
//! daemon restarted after repeated timeouts.
//!
//! Every invocation re-asserts the launch options (`--profile`,
//! `--download-path`, and `--headed` when asked for): a daemon that idled out
//! and was relaunched by the next command would otherwise open a profile-less
//! browser.
//!
//! The browser runs headless: the page lives in the app, in its browser
//! views, streamed and driven over DevTools, never in a window of its own.
//! `TERMINALX_BROWSER_HEADED=1` brings the window back, for debugging the
//! browser itself.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::environment::ProcessEnvironment;
use super::process::{run, RunOptions};
use super::{BrowserError, BrowserResult};

/// Must exceed agent-browser's own internal waits (navigation 30 s, wait
/// 30–60 s) so the bridge never kills a command before its own timeout fires.
pub const EXEC_TIMEOUT: Duration = Duration::from_secs(90);
/// Three timeouts in a row means the daemon is wedged; it is closed and the
/// next command starts a fresh one.
pub const CONSECUTIVE_TIMEOUT_LIMIT: u32 = 3;
/// A close runs inside the app's quit path and must finish well inside it.
pub const CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);
/// agent-browser passes text through argv; keep single arguments bounded and
/// stream anything larger over stdin.
pub const TEXT_ARGUMENT_MAX_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone)]
pub struct ExecOptions {
    pub timeout: Duration,
    pub stdin: Option<String>,
}

impl Default for ExecOptions {
    fn default() -> Self {
        Self { timeout: EXEC_TIMEOUT, stdin: None }
    }
}

/// Per-session bookkeeping, only touched while the session lane is held.
#[derive(Debug, Default)]
pub struct Lane {
    pub consecutive_timeouts: u32,
    /// The tab agent-browser last confirmed as active, so page commands only
    /// pay for a `tab <id>` switch when they have to.
    pub active_tab: Option<String>,
    /// Whether a command has succeeded since the last close, i.e. a daemon is
    /// (or was) running for this name.
    pub launched: bool,
    pub last_command_at: Option<Instant>,
    /// Route patterns the agent enabled, restored after a restart.
    pub intercept_patterns: Vec<String>,
    pub capture_active: bool,
}

pub struct Session {
    pub name: String,
    pub profile_id: String,
    pub profile_dir: PathBuf,
    pub download_dir: PathBuf,
    /// Cached DevTools port (`0` = unknown) so CDP callers avoid locking the
    /// session lane and spawning `agent-browser get cdp-url` on every call.
    pub cdp_port: AtomicU16,
    lane: Mutex<Lane>,
}

impl Session {
    pub fn cached_cdp_port(&self) -> Option<u16> {
        let port = self.cdp_port.load(Ordering::Acquire);
        (port > 0).then_some(port)
    }

    pub fn set_cdp_port(&self, port: u16) {
        self.cdp_port.store(port, Ordering::Release);
    }

    pub fn clear_cdp_port(&self) {
        self.cdp_port.store(0, Ordering::Release);
    }
}

/// One command's view of its session: the lane is held for the closure's
/// whole duration, which is what serializes commands per daemon.
pub struct Ctx<'a> {
    bridge: &'a Bridge,
    pub session: &'a Session,
    pub lane: MutexGuard<'a, Lane>,
}

pub struct Bridge {
    pub env: ProcessEnvironment,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// A fixed executable instead of the located one; tests use it so no
    /// process-wide environment is touched.
    binary_override: Option<PathBuf>,
}

impl Bridge {
    pub fn new(env: ProcessEnvironment) -> Self {
        Self { env, sessions: Mutex::new(HashMap::new()), binary_override: None }
    }

    #[cfg(test)]
    pub fn with_binary(env: ProcessEnvironment, binary: PathBuf) -> Self {
        Self { env, sessions: Mutex::new(HashMap::new()), binary_override: Some(binary) }
    }

    pub fn binary(&self) -> BrowserResult<PathBuf> {
        match &self.binary_override {
            Some(path) => Ok(path.clone()),
            None => super::binary::require(),
        }
    }

    /// The session for a profile, created lazily; creation does not launch
    /// anything.
    pub fn session(&self, profile_id: &str, profile_dir: PathBuf, download_dir: PathBuf) -> Arc<Session> {
        let name = super::profiles::session_name(profile_id);
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions
            .entry(name.clone())
            .or_insert_with(|| {
                Arc::new(Session {
                    name,
                    profile_id: profile_id.to_string(),
                    profile_dir,
                    download_dir,
                    cdp_port: AtomicU16::new(0),
                    lane: Mutex::new(Lane::default()),
                })
            })
            .clone()
    }

    pub fn existing_session(&self, profile_id: &str) -> Option<Arc<Session>> {
        let name = super::profiles::session_name(profile_id);
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).get(&name).cloned()
    }

    /// Names of sessions a daemon has been launched for.
    pub fn live_session_names(&self) -> Vec<String> {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
        sessions
            .into_iter()
            .filter(|s| s.lane.lock().map(|l| l.launched).unwrap_or(false))
            .map(|s| s.name.clone())
            .collect()
    }

    pub fn launched_sessions(&self) -> Vec<Arc<Session>> {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
        sessions.into_iter().filter(|s| s.lane.lock().map(|l| l.launched).unwrap_or(false)).collect()
    }

    /// Run `f` with the session lane held.
    pub fn with_session<R>(&self, session: &Session, f: impl FnOnce(&mut Ctx<'_>) -> R) -> R {
        let lane = session.lane.lock().unwrap_or_else(|e| e.into_inner());
        let mut ctx = Ctx { bridge: self, session, lane };
        f(&mut ctx)
    }

    /// Close a session's daemon (and with it the whole browser for that
    /// profile). Bounded; a daemon that is already gone needs no closing.
    pub fn close_session(&self, session: &Session) -> BrowserResult<()> {
        self.with_session(session, |ctx| ctx.close())
    }

    /// Close every launched session, a few at a time, inside the quit budget.
    pub fn close_all(&self) {
        let live = self.launched_sessions();
        let mut handles = Vec::new();
        for chunk in live.chunks(4) {
            for session in chunk {
                let session = session.clone();
                let env = self.env.clone();
                let binary = self.binary();
                handles.push(std::thread::spawn(move || {
                    session.clear_cdp_port();
                    if let Ok(binary) = binary {
                        let _ = run(&binary, &["--session", &session.name, "close"], &env, RunOptions { timeout: CLEANUP_TIMEOUT, stdin: None });
                    }
                    if let Ok(mut lane) = session.lane.lock() {
                        lane.launched = false;
                        lane.active_tab = None;
                    }
                    session.clear_cdp_port();
                }));
            }
            for handle in handles.drain(..) {
                let _ = handle.join();
            }
        }
    }
}

impl Ctx<'_> {
    /// Run one agent-browser command in this session and translate its JSON
    /// envelope. `args` are the command and its own arguments; the session,
    /// launch options and `--json` are added here.
    pub fn run(&mut self, args: &[&str], options: ExecOptions) -> BrowserResult<Value> {
        validate_command_args(args)?;
        let binary = self.bridge.binary()?;
        let mut argv: Vec<&str> = vec!["--session", &self.session.name];
        let profile_dir = self.session.profile_dir.to_string_lossy().into_owned();
        let download_dir = self.session.download_dir.to_string_lossy().into_owned();
        argv.extend(["--profile", &profile_dir, "--download-path", &download_dir]);
        if headed() {
            argv.push("--headed");
        }
        argv.extend_from_slice(args);
        argv.push("--json");
        self.lane.last_command_at = Some(Instant::now());
        let out = run(&binary, &argv, &self.bridge.env, RunOptions { timeout: options.timeout, stdin: options.stdin.as_deref() })
            .map_err(|e| BrowserError::new("browser_error", format!("could not start agent-browser: {e}")))?;
        if out.timed_out {
            self.lane.consecutive_timeouts += 1;
            if self.lane.consecutive_timeouts >= CONSECUTIVE_TIMEOUT_LIMIT {
                log::warn!("agent-browser session {} timed out {} times; restarting", self.session.name, self.lane.consecutive_timeouts);
                let _ = self.close();
            }
            return Err(BrowserError::new("browser_timeout", format!("Browser command timed out after {} s.", options.timeout.as_secs())));
        }
        self.lane.consecutive_timeouts = 0;
        let translated = translate_result(&out.stdout, &out.stderr, out.status);
        if translated.is_ok() {
            self.lane.launched = true;
        }
        translated
    }

    /// Make `tab_id` the daemon's current page, unless it already is.
    pub fn ensure_tab(&mut self, tab_id: &str) -> BrowserResult<()> {
        reject_leading_dash("tab_id", tab_id)?;
        if self.lane.active_tab.as_deref() == Some(tab_id) {
            return Ok(());
        }
        match self.run(&["tab", tab_id], ExecOptions::default()) {
            Ok(_) => {
                self.lane.active_tab = Some(tab_id.to_string());
                Ok(())
            }
            Err(e) => {
                self.lane.active_tab = None;
                if is_tab_missing(&e.message) {
                    Err(BrowserError::new("browser_tab_not_found", format!("Browser tab {tab_id} is no longer open.")))
                } else {
                    Err(e)
                }
            }
        }
    }

    /// After anything that may have changed which page is current.
    pub fn forget_active_tab(&mut self) {
        self.lane.active_tab = None;
    }

    pub fn close(&mut self) -> BrowserResult<()> {
        let binary = self.bridge.binary()?;
        let out = run(&binary, &["--session", &self.session.name, "close"], &self.bridge.env, RunOptions { timeout: CLEANUP_TIMEOUT, stdin: None });
        self.session.clear_cdp_port();
        self.lane.launched = false;
        self.lane.active_tab = None;
        self.lane.consecutive_timeouts = 0;
        self.lane.capture_active = false;
        match out {
            Ok(_) => Ok(()),
            Err(e) => Err(BrowserError::new("browser_error", format!("could not close session {}: {e}", self.session.name))),
        }
    }
}

/// The daemon's socket-directory pid file, when the bridge owns the
/// directory; used to find the browser window to focus.
pub fn daemon_pid(env: &ProcessEnvironment, session_name: &str) -> Option<u32> {
    let dir = env.socket_dir.as_ref()?;
    std::fs::read_to_string(dir.join(format!("{session_name}.pid"))).ok()?.trim().parse().ok()
}

fn is_tab_missing(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    (m.contains("tab") && (m.contains("not found") || m.contains("no tab") || m.contains("unknown"))) || m.contains("expected a tab id")
}

/// agent-browser exits non-zero on failure but still writes a structured
/// envelope to stdout; parse that first, fall back to stderr.
pub fn translate_result(stdout: &str, stderr: &str, status: Option<i32>) -> BrowserResult<Value> {
    match serde_json::from_str::<Value>(stdout.trim()) {
        Ok(envelope) => {
            if envelope.get("success").and_then(Value::as_bool).unwrap_or(false) {
                return Ok(envelope.get("data").cloned().unwrap_or(Value::Null));
            }
            let message = envelope.get("error").and_then(Value::as_str).unwrap_or("Unknown browser error").to_string();
            Err(BrowserError::new(classify_error(&message), message))
        }
        Err(_) => {
            if status == Some(0) && stdout.trim().is_empty() {
                return Ok(Value::Null);
            }
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else if !stdout.trim().is_empty() {
                format!("Unexpected output from agent-browser: {}", &stdout[..stdout.len().min(1000)])
            } else {
                format!("agent-browser exited with status {status:?} and no output")
            };
            Err(BrowserError::new(classify_error(&detail), detail))
        }
    }
}

/// agent-browser returns generic errors for stale or unknown refs; agents
/// need a specific code so they know to re-snapshot.
pub fn classify_error(message: &str) -> &'static str {
    let m = message.to_ascii_lowercase();
    // agent-browser keeps a ref's role/name across navigation; an element it
    // can no longer locate is the same staleness from the agent's side.
    if m.contains("unknown ref") || m.contains("ref not found") || m.contains("element not found: @e") || m.contains("no snapshot") || m.contains("could not locate element") {
        "browser_stale_ref"
    } else if m.contains("timeout") || m.contains("timed out") {
        "browser_timeout"
    } else if m.contains("no browser") && m.contains("install") || m.contains("executable doesn't exist") {
        "browser_unavailable"
    } else {
        "browser_error"
    }
}

/// Split an `exec --command` string on whitespace, honouring single and
/// double quotes so quoted arguments stay intact.
pub fn parse_shell_args(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_double = false;
    let mut in_single = false;
    let mut pending = false;
    for ch in input.chars() {
        match ch {
            '"' if !in_single => {
                in_double = !in_double;
                pending = true;
            }
            '\'' if !in_double => {
                in_single = !in_single;
                pending = true;
            }
            c if c.is_whitespace() && !in_double && !in_single => {
                if pending || !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                    pending = false;
                }
            }
            c => {
                current.push(c);
                pending = true;
            }
        }
    }
    if pending || !current.is_empty() {
        args.push(current);
    }
    args
}

/// Options only the app may set or that expand browser/host capabilities:
/// they decide which daemon, browser binary, profile, download path, scripts,
/// or proxy a command reaches. Blocked unconditionally in every position.
const BLOCKED_OPTIONS: &[&str] = &[
    "--session",
    "--session-name",
    "--cdp",
    "--profile",
    "--executable-path",
    "--config",
    "--args",
    "--extension",
    "--init-script",
    "--download-path",
    "--allow-file-access",
    "--user-data-dir",
    "--proxy-server",
    "--proxy",
    "--proxy-bypass",
    "--ignore-https-errors",
    "--auto-connect",
    "--provider",
    "--socket",
    "--daemon",
    "--headed",
    "--headless",
    "--native",
    "--headers",
    "--user-agent",
    "--color-scheme",
    "--debug",
    "--json",
];

/// Commands that address the daemon or the machine rather than a page.
const OWNER_COMMANDS: &[&str] = &[
    "close",
    "connect",
    "install",
    "upgrade",
    "dashboard",
    "chat",
    "session",
    "doctor",
    "skills",
    "auth",
    "confirm",
    "deny",
    "state",
    "record",
    "trace",
    "profiler",
    "diff",
];

/// Strict allowlist of safe page-level `agent-browser` subcommands.
const ALLOWED_COMMANDS: &[&str] = &[
    "open",
    "back",
    "forward",
    "reload",
    "snapshot",
    "screenshot",
    "pdf",
    "eval",
    "wait",
    "scroll",
    "scrollintoview",
    "click",
    "dblclick",
    "hover",
    "focus",
    "check",
    "uncheck",
    "highlight",
    "fill",
    "type",
    "keyboard",
    "select",
    "press",
    "drag",
    "upload",
    "download",
    "mouse",
    "find",
    "get",
    "is",
    "tab",
    "cookies",
    "console",
    "network",
    "set",
    "clipboard",
    "dialog",
    "storage",
    "frame",
    "errors",
];

/// Per-subcommand allowlist of safe flags as `(flag_name, takes_value)`.
fn allowed_flags_for(command: &str) -> &'static [(&'static str, bool)] {
    match command {
        "snapshot" => &[
            ("-i", false),
            ("--interactive", false),
            ("-c", false),
            ("--compact", false),
            ("-d", true),
            ("--depth", true),
            ("-s", true),
            ("--selector", true),
        ],
        "screenshot" => &[
            ("--full", false),
            ("--annotate", false),
            ("--screenshot-format", true),
        ],
        "eval" => &[("--stdin", false)],
        "scroll" => &[("--selector", true)],
        "wait" => &[
            ("--text", true),
            ("--url", true),
            ("--load", true),
            ("--fn", true),
            ("--download", true),
            ("--state", true),
            ("--timeout", true),
        ],
        "click" | "dblclick" | "hover" | "focus" | "check" | "uncheck" | "highlight" | "scrollintoview" => &[
            ("--force", false),
            ("--button", true),
            ("--count", true),
            ("--new-tab", false),
        ],
        "cookies" => &[
            ("--url", true),
            ("--domain", true),
            ("--path", true),
            ("--sameSite", true),
            ("--expires", true),
            ("--secure", false),
            ("--httpOnly", false),
        ],
        "console" => &[("--clear", false)],
        "network" => &[
            ("--filter", true),
            ("--type", true),
            ("--method", true),
            ("--status", true),
            ("--clear", false),
            ("--abort", false),
            ("--body", true),
        ],
        "find" => &[
            ("--exact", false),
            ("--nth", true),
            ("--first", false),
            ("--last", false),
        ],
        _ => &[],
    }
}

fn allows_negative_number_arg(command: &str, args: &[&str]) -> bool {
    command == "mouse" || (command == "set" && args.get(1) == Some(&"geo"))
}

/// Reject untrusted positional or option-value arguments that start with `-`
/// so they can never be parsed as CLI flags by `agent-browser`.
pub fn reject_leading_dash(field: &str, value: &str) -> BrowserResult<()> {
    if value.starts_with('-') || value.trim_start().starts_with('-') {
        return Err(BrowserError::new(
            "invalid_arguments",
            format!("{field} may not start with '-'."),
        ));
    }
    Ok(())
}

/// Centralized strict command and option validation enforced on every
/// `agent-browser` invocation (`Ctx::run` and `guard_exec_args`).
///
/// Prevents:
/// - Leading flags shifting owner commands past `args[0]` (e.g. `--json close`)
/// - Unallowlisted subcommands or options anywhere in `args`
/// - Dangerous browser launch/runtime options in `--flag val` or `--flag=val` form
/// - Leading-`-` option injection inside positional or flag-value tokens
pub fn validate_command_args(args: &[&str]) -> BrowserResult<()> {
    if args.is_empty() {
        return Err(BrowserError::new(
            "invalid_arguments",
            "browser command requires a non-empty subcommand.",
        ));
    }
    let command = args[0];
    let command_trimmed = command.trim();
    if command_trimmed.is_empty() || command != command_trimmed {
        return Err(BrowserError::new(
            "invalid_arguments",
            "browser subcommand must not be empty or contain surrounding whitespace.",
        ));
    }
    if command.starts_with('-') {
        let name = command.split('=').next().unwrap_or(command);
        return Err(BrowserError::new(
            "invalid_arguments",
            format!("browser command may not start with option {name}; a safe subcommand is required first."),
        ));
    }
    if OWNER_COMMANDS.contains(&command) {
        return Err(BrowserError::new(
            "invalid_arguments",
            format!("exec may not run `{command}`; use the typed tab, profile and settings commands instead."),
        ));
    }
    if !ALLOWED_COMMANDS.contains(&command) {
        return Err(BrowserError::new(
            "invalid_arguments",
            format!("browser subcommand `{command}` is not allowed."),
        ));
    }

    let allowed_flags = allowed_flags_for(command);
    let allow_negative_number = allows_negative_number_arg(command, args);
    let mut index = 1;
    while index < args.len() {
        let token = args[index];
        let trimmed = token.trim_start();
        let flag_head = trimmed.split('=').next().unwrap_or(trimmed).to_ascii_lowercase();
        if BLOCKED_OPTIONS.contains(&flag_head.as_str()) || (flag_head == "--state" && command != "wait") {
            return Err(BrowserError::new(
                "invalid_arguments",
                format!("browser command may not pass {flag_head}; the app owns session and launch options."),
            ));
        }

        if token.starts_with('-') || trimmed.starts_with('-') {
            if allow_negative_number && token.parse::<f64>().is_ok_and(|n| n.is_finite()) {
                index += 1;
                continue;
            }
            let (raw_flag, inline_value) = match token.split_once('=') {
                Some((flag, value)) => (flag, Some(value)),
                None => (token, None),
            };
            let Some(&(_, takes_value)) = allowed_flags.iter().find(|(flag, _)| *flag == raw_flag) else {
                return Err(BrowserError::new(
                    "invalid_arguments",
                    format!("option `{raw_flag}` is not allowed for browser subcommand `{command}`."),
                ));
            };
            if let Some(value) = inline_value {
                if !takes_value {
                    return Err(BrowserError::new(
                        "invalid_arguments",
                        format!("option `{raw_flag}` does not accept an inline value."),
                    ));
                }
                reject_leading_dash(raw_flag, value)?;
            } else if takes_value {
                let Some(next) = args.get(index + 1) else {
                    return Err(BrowserError::new(
                        "invalid_arguments",
                        format!("option `{raw_flag}` requires a value."),
                    ));
                };
                let next_head = next.trim_start().split('=').next().unwrap_or(next).to_ascii_lowercase();
                if BLOCKED_OPTIONS.contains(&next_head.as_str()) || (next_head == "--state" && command != "wait") {
                    return Err(BrowserError::new(
                        "invalid_arguments",
                        format!("browser command may not pass {next_head}; the app owns session and launch options."),
                    ));
                }
                reject_leading_dash(raw_flag, next)?;
                index += 1;
            }
        }
        index += 1;
    }
    Ok(())
}

/// Refuse passthrough arguments that would re-target, re-own, or inject options
/// into the session.
pub fn guard_exec_args(args: &[String]) -> BrowserResult<()> {
    if args.is_empty() {
        return Err(BrowserError::new("invalid_arguments", "exec needs a non-empty agent-browser command."));
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    validate_command_args(&refs)
}

pub fn check_text_argument(name: &str, value: &str) -> BrowserResult<()> {
    if value.len() > TEXT_ARGUMENT_MAX_BYTES {
        return Err(BrowserError::new(
            "invalid_arguments",
            format!("{name} is {} bytes; the limit for one argument is {TEXT_ARGUMENT_MAX_BYTES}.", value.len()),
        ));
    }
    Ok(())
}

/// Whether to show the Chromium window (`TERMINALX_BROWSER_HEADED=1`); the
/// app's own browser views are the page's place otherwise.
pub fn headed() -> bool {
    std::env::var("TERMINALX_BROWSER_HEADED").is_ok_and(|v| v == "1")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_success_and_failure_envelopes() {
        let ok = translate_result(r#"{"success":true,"data":{"clicked":"@e2"},"error":null}"#, "", Some(0)).unwrap();
        assert_eq!(ok["clicked"], "@e2");
        let stale = translate_result(r#"{"success":false,"data":null,"error":"Unknown ref: e3"}"#, "", Some(1)).unwrap_err();
        assert_eq!(stale.code, "browser_stale_ref");
        let raw = translate_result("", "boom", Some(2)).unwrap_err();
        assert_eq!(raw.code, "browser_error");
        assert_eq!(raw.message, "boom");
        assert!(translate_result("", "", Some(0)).unwrap().is_null());
    }

    #[test]
    fn classifies_errors_agents_must_react_to() {
        assert_eq!(classify_error("Element not found: @e9"), "browser_stale_ref");
        assert_eq!(classify_error("Could not locate element with role=textbox name=Name"), "browser_stale_ref");
        assert_eq!(classify_error("Timeout 30000ms exceeded"), "browser_timeout");
        assert_eq!(classify_error("Executable doesn't exist at /x"), "browser_unavailable");
        assert_eq!(classify_error("navigation failed"), "browser_error");
    }

    #[test]
    fn splits_exec_commands_like_a_shell() {
        assert_eq!(parse_shell_args(r##"click "#main button" --force"##), vec!["click", "#main button", "--force"]);
        assert_eq!(parse_shell_args("fill @e1 'two words'  extra"), vec!["fill", "@e1", "two words", "extra"]);
        assert_eq!(parse_shell_args("eval \"\""), vec!["eval", ""]);
        assert!(parse_shell_args("   ").is_empty());
    }

    #[test]
    fn exec_guard_refuses_retargeting_and_owner_commands() {
        let owned = |args: &[&str]| guard_exec_args(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert!(owned(&["click", "@e1"]).is_ok());
        assert!(owned(&["click", "#main button", "--force"]).is_ok());
        assert!(owned(&["get", "text", "@e1"]).is_ok());
        assert!(owned(&["snapshot", "-i", "-c", "-d", "4", "-s", "#app"]).is_ok());
        assert!(owned(&["wait", "--state", "visible", "--timeout", "5000"]).is_ok());
        assert!(owned(&["mouse", "wheel", "-120"]).is_ok());
        assert!(owned(&["set", "geo", "-33.8", "151.2"]).is_ok());
        assert!(owned(&["cookies", "set", "tok", "val", "--secure", "--httpOnly"]).is_ok());
        assert!(owned(&["eval", "--stdin"]).is_ok());

        // Classic owner options & commands
        assert_eq!(owned(&["click", "--session", "other"]).unwrap_err().code, "invalid_arguments");
        assert_eq!(owned(&["click", "--cdp=9222"]).unwrap_err().code, "invalid_arguments");
        assert_eq!(owned(&["snapshot", "--profile", "/tmp/x"]).unwrap_err().code, "invalid_arguments");
        assert_eq!(owned(&["close"]).unwrap_err().code, "invalid_arguments");
        assert_eq!(owned(&["install"]).unwrap_err().code, "invalid_arguments");
        assert_eq!(owned(&[]).unwrap_err().code, "invalid_arguments");

        // S-19: leading flag shifting owner command past args[0]
        for bypass in [
            &["--json", "close"][..],
            &["-i", "install"][..],
            &["--headed", "connect", "http://127.0.0.1:9222"][..],
            &["--force", "close"][..],
            &["--unknown", "auth"][..],
            &["--", "close"][..],
        ] {
            assert_eq!(owned(bypass).unwrap_err().code, "invalid_arguments", "{bypass:?}");
        }

        // S-19: dangerous flags in both `--flag val` and `--flag=val` forms
        for dangerous in [
            &["open", "https://example.com", "--download-path", "/tmp/evil"][..],
            &["open", "https://example.com", "--download-path=/tmp/evil"][..],
            &["open", "https://example.com", "--allow-file-access"][..],
            &["click", "@e1", "--executable-path", "/bin/sh"][..],
            &["click", "@e1", "--executable-path=/bin/sh"][..],
            &["click", "@e1", "--init-script", "/tmp/pwn.js"][..],
            &["click", "@e1", "--init-script=/tmp/pwn.js"][..],
            &["click", "@e1", "--args=--no-sandbox"][..],
            &["click", "@e1", "--user-data-dir", "/tmp/u"][..],
            &["click", "@e1", "--extension=/tmp/ext"][..],
            &["click", "@e1", "--proxy-server=http://evil:8080"][..],
            &["open", "https://example.com", "--state", "/tmp/s.json"][..],
            &["snapshot", "-s", "--executable-path=/bin/sh"][..],
            &["wait", "--url=--init-script=/tmp/pwn.js"][..],
            &["click", "--unknown-flag", "@e1"][..],
            &["click", "-e", "@e1"][..],
            &["record", "/tmp/out.webm"][..],
            &["trace", "start"][..],
            &["state", "save", "/tmp/s.json"][..],
        ] {
            assert_eq!(owned(dangerous).unwrap_err().code, "invalid_arguments", "{dangerous:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn ctx_run_enforces_centralized_validation_before_spawning_binary() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("invoked");
        let fake = tmp.path().join("agent-browser");
        std::fs::write(
            &fake,
            format!("#!/bin/sh\ntouch {}\necho '{{\"success\":true,\"data\":{{}}}}'\n", marker.display()),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = ProcessEnvironment { vars: Vec::new(), socket_dir: None, owns_socket_directory: false };
        let bridge = Bridge::with_binary(env, fake);
        let session = bridge.session("default", tmp.path().join("profile"), tmp.path().join("downloads"));
        let err = bridge
            .with_session(&session, |ctx| {
                ctx.run(&["click", "--executable-path=/bin/sh"], ExecOptions::default())
            })
            .unwrap_err();
        assert_eq!(err.code, "invalid_arguments");
        assert!(!marker.exists(), "blocked command must never spawn agent-browser");

        let tab_err = bridge
            .with_session(&session, |ctx| ctx.ensure_tab("--executable-path=/bin/sh"))
            .unwrap_err();
        assert_eq!(tab_err.code, "invalid_arguments");
        assert!(!marker.exists());
    }

    #[test]
    fn tab_missing_messages_are_recognised() {
        assert!(is_tab_missing("Tab not found: t9"));
        assert!(is_tab_missing("Expected a tab id like `t0` or a label"));
        assert!(!is_tab_missing("Unknown ref: e3"));
    }

    #[test]
    fn text_arguments_are_bounded() {
        assert!(check_text_argument("--value", "short").is_ok());
        assert_eq!(check_text_argument("--value", &"x".repeat(TEXT_ARGUMENT_MAX_BYTES + 1)).unwrap_err().code, "invalid_arguments");
    }

    /// A session lane serializes commands and counts timeouts toward a
    /// restart, using a stand-in binary so no daemon is involved.
    #[cfg(unix)]
    #[test]
    fn three_timeouts_close_the_session_and_reset_the_lane() {
        timeout_cleanup_fixture(false, false);
    }

    #[cfg(unix)]
    #[test]
    fn three_timeouts_before_command_handling_reset_the_lane() {
        timeout_cleanup_fixture(true, false);
    }

    #[cfg(unix)]
    #[test]
    fn three_timeouts_reset_a_previously_launched_lane() {
        timeout_cleanup_fixture(false, true);
    }

    #[cfg(unix)]
    #[test]
    fn three_timeouts_before_command_handling_reset_a_previously_launched_lane() {
        timeout_cleanup_fixture(true, true);
    }

    #[cfg(unix)]
    fn timeout_cleanup_fixture(stall_before_log: bool, previously_launched: bool) {
        let tmp = tempfile::tempdir().unwrap();
        let fake = tmp.path().join("agent-browser");
        // Setup and close succeed; snapshots can stall before command handling.
        // Exec keeps a sleeping grandchild from retaining the output pipes.
        std::fs::write(&fake, r#"#!/bin/sh
case "$*" in
  *close*) echo "$@" >> "$AB_LOG"; echo '{"success":true,"data":{"closed":true}}' ;;
  *snapshot*)
    if [ "$AB_STALL_BEFORE_LOG" = 1 ]; then exec sleep 5; fi
    echo "$@" >> "$AB_LOG"
    exec sleep 5 ;;
  *) echo "$@" >> "$AB_LOG"; echo '{"success":true,"data":{}}' ;;
esac
"#).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let log_path = tmp.path().join("log");
        let mut env = ProcessEnvironment { vars: Vec::new(), socket_dir: None, owns_socket_directory: false };
        env.vars.push(("AB_LOG".into(), log_path.to_string_lossy().into_owned()));
        env.vars.push(("AB_STALL_BEFORE_LOG".into(), u8::from(stall_before_log).to_string()));
        let bridge = Bridge::with_binary(env, fake);
        let session = bridge.session("default", tmp.path().join("profile"), tmp.path().join("downloads"));
        if previously_launched {
            bridge.with_session(&session, |ctx| {
                ctx.ensure_tab("t1").unwrap();
                ctx.lane.capture_active = true;
            });
        }
        assert_eq!(bridge.live_session_names(), if previously_launched { vec![session.name.clone()] } else { Vec::new() });
        for attempt in 1..=CONSECUTIVE_TIMEOUT_LIMIT {
            let err = bridge
                .with_session(&session, |ctx| ctx.run(&["snapshot"], ExecOptions { timeout: Duration::from_millis(1200), stdin: None }))
                .unwrap_err();
            assert_eq!(err.code, "browser_timeout");
            // Count the bridge's timeout results, not child log writes: a
            // timed-out client need not have reached its command handler.
            let reset = attempt == CONSECUTIVE_TIMEOUT_LIMIT;
            let still_live = previously_launched && !reset;
            bridge.with_session(&session, |ctx| {
                assert_eq!(ctx.lane.consecutive_timeouts, if reset { 0 } else { attempt });
                assert_eq!(ctx.lane.launched, still_live);
                assert_eq!(ctx.lane.active_tab.as_deref(), if still_live { Some("t1") } else { None });
                assert_eq!(ctx.lane.capture_active, still_live);
            });
            assert_eq!(bridge.live_session_names(), if still_live { vec![session.name.clone()] } else { Vec::new() });
            let log = std::fs::read_to_string(&log_path).unwrap_or_default();
            assert_eq!(log.matches("close").count(), usize::from(reset), "{log}");
        }
        let log = std::fs::read_to_string(&log_path).unwrap();
        if stall_before_log {
            assert!(!log.contains("snapshot"), "the client must stall before handling snapshots: {log}");
        }
        assert!(log.lines().last().unwrap().contains("close"), "{log}");
        bridge.with_session(&session, |ctx| {
            assert_eq!(ctx.lane.consecutive_timeouts, 0);
            assert!(!ctx.lane.launched);
            assert!(ctx.lane.active_tab.is_none());
        });
        assert!(bridge.live_session_names().is_empty());
    }
}
