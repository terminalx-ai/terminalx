//! Signing an agent account in and out (#980, PRO-610) with the agent's own CLI.
//!
//! - **Claude Code**: `claude auth login --claudeai` — for added accounts with
//!   `CLAUDE_CONFIG_DIR` set to the account's directory, and for `local`
//!   ("This Mac's login") against the user's own config directory/Keychain.
//!   A `BROWSER=` capture interceptor captures the authorize URL cleanly for
//!   copy-link / incognito / inline recovery even when the CLI does not print it.
//! - **Codex**: the device-code login of `codex_device_login`, with
//!   `CODEX_HOME` set to the account's directory (or `~/.codex` for `local`)
//!   and the file store so Codex writes `auth.json` cleanly.
//! - **Unified 6-CLI headless login** (Claude, Codex, Gemini, OpenCode,
//!   Copilot, Kimi): runs each CLI headless with `process_safety::isolate`,
//!   `BROWSER=` URL capture, and graceful `process_safety::retire_child_with_grace`
//!   shutdown so OAuth credential writes are never cut off mid-flight.
//!
//! Adapted in part from MonoCode's MIT-licensed `accounts/login.rs`
//! (Copyright (c) MonoCode contributors, MIT License).
//!
//! The CLI's output is never logged, and nothing a CLI prints reaches a log.

use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use serde::Serialize;

use super::{claude_dir, complete, discard, make_dir, Finished, Identity, SignOut};
use crate::agent_keys::{Agent, Store};

/// How long `start` waits for the CLI to print or hand `$BROWSER` its initial
/// sign-in URL before returning (exits immediately once seen).
const INITIAL_PAGE_WAIT: Duration = Duration::from_secs(5);
/// How long a browser sign-in may stay open, as long as a device code lives.
const LOGIN_LIFETIME: Duration = Duration::from_secs(15 * 60 + 30);
/// How long a logout may take.
const LOGOUT_TIMEOUT: Duration = Duration::from_secs(30);
/// Variables that would make Claude Code sign in, or out, somewhere other
/// than the account's directory.
const CLAUDE_UNSET: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDECODE",
];

/// Supported CLIs for unified terminal-free headless OAuth / device-code login (PRO-610).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LoginCli {
    Claude,
    Codex,
    Gemini,
    OpenCode,
    Copilot,
    Kimi,
}

impl LoginCli {
    #[allow(dead_code)]
    pub const ALL: [LoginCli; 6] = [
        Self::Claude,
        Self::Codex,
        Self::Gemini,
        Self::OpenCode,
        Self::Copilot,
        Self::Kimi,
    ];

    pub fn parse(harness: &str) -> Option<Self> {
        match harness {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "gemini" => Some(Self::Gemini),
            "opencode" => Some(Self::OpenCode),
            "copilot" => Some(Self::Copilot),
            "kimi" => Some(Self::Kimi),
            _ => None,
        }
    }

    pub fn from_agent(agent: Agent) -> Self {
        match agent {
            Agent::Claude => Self::Claude,
            Agent::Codex => Self::Codex,
        }
    }

    pub fn account_agent(self) -> Option<Agent> {
        match self {
            Self::Claude => Some(Agent::Claude),
            Self::Codex => Some(Agent::Codex),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
            Self::OpenCode => "opencode",
            Self::Copilot => "copilot",
            Self::Kimi => "kimi",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Gemini => "Gemini CLI",
            Self::OpenCode => "OpenCode",
            Self::Copilot => "GitHub Copilot",
            Self::Kimi => "Kimi",
        }
    }

    #[allow(dead_code)]
    pub fn binary(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
            Self::OpenCode => "opencode",
            Self::Copilot => "copilot",
            Self::Kimi => "kimi",
        }
    }

    pub fn login_args(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["auth", "login", "--claudeai"],
            Self::Codex => &["login", "--device-auth"],
            Self::Gemini => &["auth", "login"],
            Self::OpenCode => &["auth", "login"],
            Self::Copilot => &["login"],
            Self::Kimi => &["login"],
        }
    }

    #[allow(dead_code)]
    pub fn logout_args(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["auth", "logout"],
            Self::Codex => &["logout"],
            Self::Gemini => &["auth", "logout"],
            Self::OpenCode => &["auth", "logout"],
            Self::Copilot => &["logout"],
            Self::Kimi => &["logout"],
        }
    }

    pub fn allowed_hosts(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &["claude.ai", "claude.com", "anthropic.com"],
            Self::Codex => &["auth.openai.com", "chatgpt.com", "openai.com"],
            Self::Gemini => &["accounts.google.com", "oauth2.googleapis.com", "google.com", "gemini.google.com"],
            Self::OpenCode => &["opencode.ai", "auth.openai.com", "claude.ai", "claude.com", "accounts.google.com", "github.com"],
            Self::Copilot => &["github.com", "api.github.com"],
            Self::Kimi => &["kimi.com", "code.kimi.com", "auth.kimi.com", "moonshot.cn", "moonshot.ai"],
        }
    }

    /// Map into the paired-machine `auth-relay/1` CLI catalog.
    #[allow(dead_code)]
    pub fn to_relay_cli(self) -> crate::remote::auth_relay::RelayCli {
        use crate::remote::auth_relay::RelayCli;
        match self {
            Self::Claude => RelayCli::Claude,
            Self::Codex => RelayCli::Codex,
            Self::Gemini => RelayCli::Gemini,
            Self::OpenCode => RelayCli::OpenCode,
            Self::Copilot => RelayCli::Copilot,
            Self::Kimi => RelayCli::Kimi,
        }
    }
}

/// The CLIs a sign-in runs, as this Mac has them; tests give stand-ins.
#[derive(Clone, Debug, Default)]
pub struct Programs {
    pub claude: Option<PathBuf>,
    pub codex: Option<PathBuf>,
    pub gemini: Option<PathBuf>,
    pub opencode: Option<PathBuf>,
    pub copilot: Option<PathBuf>,
    pub kimi: Option<PathBuf>,
    /// What a debug build adds to Codex's login (a stand-in issuer).
    pub codex_args: Vec<String>,
    pub path_env: String,
}

impl Programs {
    /// The installed CLIs, the same ones a tab runs.
    pub fn installed() -> Self {
        let dev = |name: &str| if cfg!(debug_assertions) { std::env::var(name).ok().filter(|value| !value.is_empty()) } else { None };
        Self {
            claude: crate::binpath::resolve("claude"),
            codex: dev("TERMINALX_DEV_CODEX_BIN").map(PathBuf::from).or_else(|| crate::binpath::resolve("codex")),
            gemini: crate::binpath::resolve("gemini"),
            opencode: crate::binpath::resolve("opencode"),
            copilot: crate::binpath::resolve("copilot"),
            kimi: crate::binpath::resolve("kimi"),
            codex_args: dev("TERMINALX_DEV_CODEX_ISSUER").map(|issuer| vec!["--experimental_issuer".to_string(), issuer]).unwrap_or_default(),
            path_env: crate::binpath::login_path(),
        }
    }

    fn program(&self, agent: Agent) -> Result<&Path> {
        self.program_for(LoginCli::from_agent(agent))
    }

    pub fn program_for(&self, cli: LoginCli) -> Result<&Path> {
        let program = match cli {
            LoginCli::Claude => self.claude.as_deref(),
            LoginCli::Codex => self.codex.as_deref(),
            LoginCli::Gemini => self.gemini.as_deref(),
            LoginCli::OpenCode => self.opencode.as_deref(),
            LoginCli::Copilot => self.copilot.as_deref(),
            LoginCli::Kimi => self.kimi.as_deref(),
        };
        program.filter(|program| program.is_file()).with_context(|| {
            crate::platform_profile::localize(&format!(
                "{} is not installed on this Mac. Install it in Settings → Agents first.",
                cli.label()
            ))
        })
    }
}

/// How the person finishes a sign-in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Flow {
    /// The CLI opened the browser; the page finishes it.
    Browser,
    /// A code to enter at the page.
    DeviceCode,
}

/// A sign-in that has begun. The device code is what the person types at
/// OpenAI's page; it is shown in the dialog and nowhere else.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub attempt_id: String,
    pub agent: &'static str,
    pub account_id: String,
    /// Signing an account that is already listed in again.
    pub again: bool,
    pub flow: Flow,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    pub expires_in_seconds: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Waiting,
    SignedIn,
    Expired,
    Cancelled,
    Failed,
}

// ------------------------------------------------ BROWSER= copy-link capture

/// Captures the OAuth authorize URL a CLI hands to `$BROWSER` into a private
/// (`0o700`) temp directory so the UI always has a copyable link (for incognito
/// or another browser) even when the CLI suppresses or omits stdout links.
#[cfg(unix)]
pub struct BrowserInterceptor {
    _dir: tempfile::TempDir,
    script_path: PathBuf,
    url_path: PathBuf,
}

#[cfg(unix)]
impl BrowserInterceptor {
    /// Create a new `BROWSER=` interceptor. When `copy_only` is true (or during
    /// tests), the helper captures the URL without invoking the system browser.
    pub fn new(copy_only: bool) -> Result<Self> {
        use std::os::unix::fs::PermissionsExt;
        let mut builder = tempfile::Builder::new();
        builder.prefix("terminalx-browser-");
        builder.permissions(std::fs::Permissions::from_mode(0o700));
        let dir = builder.tempdir().context("create private browser interceptor folder")?;
        let script_path = dir.path().join("terminalx-sign-in-browser");
        let url_path = dir.path().join("terminalx-sign-in-browser.url");
        let open_browser = !copy_only && !cfg!(test);
        let script = crate::harness::setup::browser_capture_script(open_browser);
        std::fs::write(&script_path, script).context("write browser capture script")?;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700))
            .context("chmod browser capture script")?;
        Ok(Self { _dir: dir, script_path, url_path })
    }

    pub fn script_path(&self) -> &Path {
        &self.script_path
    }

    /// Read the captured URL once written by the CLI, if any.
    pub fn read_url(&self) -> Option<String> {
        let raw = std::fs::read_to_string(&self.url_path).ok()?;
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }
}

/// Whether `value` is an allowed sign-in page for `cli`: HTTPS, no embedded
/// credentials, bounded length, and an allowlisted provider host.
pub fn allowed_auth_page(cli: LoginCli, value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else { return false };
    if value.len() > 4096 || !url.username().is_empty() || url.password().is_some() || url.scheme() != "https" {
        return false;
    }
    let host = url.host_str().unwrap_or("");
    cli.allowed_hosts()
        .iter()
        .any(|domain| host == *domain || host.strip_suffix(domain).is_some_and(|rest| rest.ends_with('.')))
}

/// Whether `value` is an allowed sign-in page for any supported login CLI.
#[allow(dead_code)]
pub fn allowed_any_auth_page(value: &str) -> bool {
    LoginCli::ALL.iter().any(|cli| allowed_auth_page(*cli, value))
}

/// Whether `value` is a Claude sign-in page that may be opened: Anthropic's
/// own over `https`, with no credentials in the address.
#[allow(dead_code)]
pub fn claude_page(value: &str) -> bool {
    allowed_auth_page(LoginCli::Claude, value)
}

/// The first sign-in page for `cli` in a line of the CLI's output, if any.
fn page_in_for(cli: LoginCli, line: &str) -> Option<String> {
    line.split(|c: char| c.is_whitespace() || c == '\u{1b}')
        .map(|word| word.trim_matches(|c: char| matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | ',' | '.')))
        .find(|word| word.starts_with("https://") && allowed_auth_page(cli, word))
        .map(str::to_string)
}

/// Extract a short device-auth user code (e.g. `ABCD-1234` or `1234-5678`) from
/// a line of device-flow output when present alongside or after a prompt.
fn device_code_in(line: &str) -> Option<String> {
    for raw in line.split(|c: char| c.is_whitespace() || c == '\u{1b}') {
        let token = raw.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
        if let Some((left, right)) = token.split_once('-') {
            if !left.is_empty()
                && !right.is_empty()
                && left.len() >= 3
                && right.len() >= 3
                && token.len() <= 16
                && left.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                && right.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                && token.bytes().any(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
            {
                return Some(token.to_string());
            }
        }
    }
    None
}

/// `claude auth login` (or any headless CLI login) running for one account.
struct HeadlessLogin {
    /// Only read to validate a `BROWSER=`-captured page, which is Unix-only.
    #[cfg(unix)]
    cli: LoginCli,
    inner: Arc<Mutex<HeadlessInner>>,
}

struct HeadlessInner {
    phase: Phase,
    child: Option<Child>,
    lifeline: Option<ChildStdin>,
    /// The sign-in page the CLI printed or passed to `$BROWSER`, once seen.
    page: Option<String>,
    /// Optional one-time device code for device-code CLIs (Copilot/Kimi).
    user_code: Option<String>,
    /// Keeps the `BROWSER=` capture script & URL file alive for the attempt.
    #[cfg(unix)]
    browser: Option<BrowserInterceptor>,
}

impl HeadlessLogin {
    fn phase(&self) -> Phase {
        self.inner.lock().map(|inner| inner.phase).unwrap_or(Phase::Failed)
    }

    fn page(&self) -> Option<String> {
        #[cfg(unix)]
        let mut inner = self.inner.lock().ok()?;
        #[cfg(not(unix))]
        let inner = self.inner.lock().ok()?;
        #[cfg(unix)]
        if inner.page.is_none() {
            if let Some(captured) = inner.browser.as_ref().and_then(BrowserInterceptor::read_url) {
                if allowed_auth_page(self.cli, &captured) {
                    inner.page = Some(captured);
                }
            }
        }
        inner.page.clone()
    }

    fn user_code(&self) -> Option<String> {
        self.inner.lock().ok().and_then(|inner| inner.user_code.clone())
    }

    fn shutdown(&self) {
        let mut inner = match self.inner.lock() {
            Ok(inner) => inner,
            Err(poisoned) => poisoned.into_inner(),
        };
        if inner.phase == Phase::Waiting {
            inner.phase = Phase::Cancelled;
        }
        inner.lifeline = None;
        if let Some(mut child) = inner.child.take() {
            crate::process_safety::retire_child_with_grace(
                &mut child,
                crate::process_safety::EXIT_GRACE,
                crate::process_safety::TERM_GRACE,
            );
        }
        #[cfg(unix)]
        {
            inner.browser = None;
        }
    }
}

impl Drop for HeadlessLogin {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Where Claude Code keeps its credentials for a login attempt.
enum ClaudeTarget<'a> {
    /// An added account's own `CLAUDE_CONFIG_DIR`.
    AccountDir(&'a Path),
    /// The user's local login (`local`): uses `config_dir` only if custom
    /// `$CLAUDE_CONFIG_DIR` is active; otherwise leaves `CLAUDE_CONFIG_DIR`
    /// unset so Claude writes to `~/.claude.json` and the unsuffixed Keychain
    /// entry. `work_dir` is the cwd and optional `home` overrides `HOME` in tests.
    Local {
        config_dir: Option<&'a Path>,
        work_dir: &'a Path,
        home: Option<&'a Path>,
    },
}

fn claude_command(program: &Path, config_dir: Option<&Path>, home: Option<&Path>, path_env: &str, args: &[&str]) -> Command {
    let mut command = crate::binpath::command_for(program);
    command.args(args).env("PATH", path_env).env("NO_COLOR", "1");
    if let Some(dir) = config_dir {
        command.env("CLAUDE_CONFIG_DIR", dir);
    } else {
        command.env_remove("CLAUDE_CONFIG_DIR");
    }
    if let Some(home) = home {
        command.env("HOME", home);
    }
    for name in CLAUDE_UNSET {
        command.env_remove(name);
    }
    command
}

fn start_claude(program: &Path, target: ClaudeTarget<'_>, path_env: &str, copy_only: bool) -> Result<HeadlessLogin> {
    let (config_dir, work_dir, home) = match target {
        ClaudeTarget::AccountDir(dir) => (Some(dir), dir, None),
        ClaudeTarget::Local { config_dir, work_dir, home } => (config_dir, work_dir, home),
    };
    let template = claude_command(program, config_dir, home, path_env, &[]);
    start_headless_cli(LoginCli::Claude, program, LoginCli::Claude.login_args(), work_dir, Some(&template), path_env, copy_only)
}

fn start_headless_cli(
    cli: LoginCli,
    program: &Path,
    args: &[&str],
    work_dir: &Path,
    env_template: Option<&Command>,
    path_env: &str,
    copy_only: bool,
) -> Result<HeadlessLogin> {
    use std::io::{BufRead, BufReader};

    #[cfg(unix)]
    let browser = BrowserInterceptor::new(copy_only).ok();

    #[cfg(unix)]
    let (mut child, lifeline) = {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", crate::codex_device_login::WATCHDOG, &format!("{}-login", cli.id())])
            .arg(program)
            .args(args);
        if let Some(template) = env_template {
            for (name, value) in template.get_envs() {
                match value {
                    Some(value) => command.env(name, value),
                    None => command.env_remove(name),
                };
            }
        } else {
            command.env("PATH", path_env).env("NO_COLOR", "1");
        }
        if let Some(ref interceptor) = browser {
            command.env("BROWSER", interceptor.script_path());
        }
        command
            .current_dir(work_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::process_safety::isolate(&mut command);
        let mut child = command
            .spawn()
            .with_context(|| format!("{} sign-in could not start", cli.label()))?;
        let lifeline = child.stdin.take();
        (child, lifeline)
    };
    // No watchdog shell on Windows: the CLI runs in a job that ends with this process.
    #[cfg(windows)]
    let (mut child, lifeline) = {
        let _ = copy_only;
        let mut command = crate::binpath::command_for(program);
        command.args(args);
        if let Some(template) = env_template {
            for (name, value) in template.get_envs() {
                match value {
                    Some(value) => command.env(name, value),
                    None => command.env_remove(name),
                };
            }
        } else {
            command.env("PATH", path_env).env("NO_COLOR", "1");
        }
        command
            .current_dir(work_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = crate::win::process::spawn_tied(&mut command, windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .with_context(|| format!("{} sign-in could not start", cli.label()))?;
        (child, None::<std::process::ChildStdin>)
    };

    let stdout = child.stdout.take().with_context(|| format!("{} sign-in could not start", cli.label()))?;
    let stderr = child.stderr.take();
    let inner = Arc::new(Mutex::new(HeadlessInner {
        phase: Phase::Waiting,
        child: Some(child),
        lifeline,
        page: None,
        user_code: None,
        #[cfg(unix)]
        browser,
    }));

    let spawn_reader = |stream: Box<dyn std::io::Read + Send>, reading: Arc<Mutex<HeadlessInner>>| {
        std::thread::spawn(move || {
            // Read only for the sign-in page address (and optional device code); nothing else is kept or logged.
            let mut reader = BufReader::new(stream);
            loop {
                let mut line = zeroize::Zeroizing::new(String::new());
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let page = page_in_for(cli, &line);
                        let code = if matches!(cli, LoginCli::Copilot | LoginCli::Kimi) {
                            device_code_in(&line)
                        } else {
                            None
                        };
                        if page.is_some() || code.is_some() {
                            if let Ok(mut inner) = reading.lock() {
                                if let Some(page) = page {
                                    inner.page.get_or_insert(page);
                                }
                                if let Some(code) = code {
                                    inner.user_code.get_or_insert(code);
                                }
                            }
                        }
                    }
                }
            }
        });
    };
    spawn_reader(Box::new(stdout), inner.clone());
    if let Some(stderr) = stderr {
        spawn_reader(Box::new(stderr), inner.clone());
    }

    let watched = inner.clone();
    let started = Instant::now();
    std::thread::spawn(move || loop {
        {
            let Ok(mut inner) = watched.lock() else { return };
            #[cfg(unix)]
            if inner.page.is_none() {
                if let Some(captured) = inner.browser.as_ref().and_then(BrowserInterceptor::read_url) {
                    if allowed_auth_page(cli, &captured) {
                        inner.page = Some(captured);
                    }
                }
            }
            if inner.child.is_none() {
                return;
            }
            if started.elapsed() > LOGIN_LIFETIME {
                inner.lifeline = None;
                if let Some(mut child) = inner.child.take() {
                    crate::process_safety::retire_child_with_grace(
                        &mut child,
                        crate::process_safety::EXIT_GRACE,
                        crate::process_safety::TERM_GRACE,
                    );
                }
                if inner.phase == Phase::Waiting {
                    inner.phase = Phase::Expired;
                }
                return;
            }
            let Some(child) = inner.child.as_mut() else { return };
            match child.try_wait() {
                Ok(Some(status)) => {
                    inner.child = None;
                    inner.lifeline = None;
                    if inner.phase == Phase::Waiting {
                        inner.phase = if status.success() { Phase::SignedIn } else { Phase::Failed };
                    }
                    return;
                }
                Ok(None) => {}
                Err(_) => {
                    inner.phase = Phase::Failed;
                    return;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    });

    Ok(HeadlessLogin {
        #[cfg(unix)]
        cli,
        inner,
    })
}

enum Running {
    Headless(HeadlessLogin),
    Codex(crate::codex_device_login::DeviceLogin),
}

impl Running {
    fn phase(&self) -> Phase {
        use crate::codex_device_login::Phase as Device;
        match self {
            Self::Headless(login) => login.phase(),
            Self::Codex(login) => match login.phase() {
                Device::Waiting => Phase::Waiting,
                Device::SignedIn => Phase::SignedIn,
                Device::Expired => Phase::Expired,
                Device::Cancelled => Phase::Cancelled,
                Device::Failed => Phase::Failed,
            },
        }
    }

    fn shutdown(&self) {
        match self {
            Self::Headless(login) => login.shutdown(),
            Self::Codex(login) => login.shutdown(),
        }
    }
}

struct Attempt {
    id: String,
    /// The `$TERMINALX_HOME` it signs in under.
    root: PathBuf,
    cli: LoginCli,
    account_id: String,
    again: bool,
    /// The device code's page (Codex), or the page the CLI printed / sent to `$BROWSER`.
    page: Option<String>,
    running: Running,
}

/// The open sign-ins, at most one per CLI.
static ATTEMPTS: Mutex<Vec<Attempt>> = Mutex::new(Vec::new());

fn attempts() -> std::sync::MutexGuard<'static, Vec<Attempt>> {
    ATTEMPTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Start the agent's own sign-in: into a new account's directory (`again`
/// `None`), or into listed account `again`'s (including built-in `local`).
/// A sign-in of the same agent that is still open is canceled first.
pub(crate) fn start_in(
    store: &Store<'_>,
    agent: Agent,
    again: Option<&str>,
    programs: &Programs,
    person: Option<&claude_dir::Person>,
    sign_out: &dyn SignOut,
) -> Result<Started> {
    start_in_with_options(store, agent, again, programs, person, sign_out, false)
}

pub(crate) fn start_in_with_options(
    store: &Store<'_>,
    agent: Agent,
    again: Option<&str>,
    programs: &Programs,
    person: Option<&claude_dir::Person>,
    sign_out: &dyn SignOut,
    copy_only: bool,
) -> Result<Started> {
    let cli = LoginCli::from_agent(agent);
    let program = programs.program(agent)?.to_path_buf();
    if agent == Agent::Codex {
        ensure!(
            crate::codex_device_login::trusted_program(&program),
            "{}",
            crate::platform_profile::localize("The codex on this Mac could be replaced by another account, so TerminalX does not run it.")
        );
    }
    // One at a time per CLI: a new start abandons the open one.
    cancel_open_for(store, cli, sign_out);

    let is_local = again == Some(super::LOCAL);
    let (account_id, dir) = match again {
        Some(id) if id == super::LOCAL => {
            let local_dir = match agent {
                Agent::Claude => {
                    let dir = match person {
                        Some(person) => person.dir.clone(),
                        None => claude_dir::Person::current()?.dir,
                    };
                    std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
                    dir
                }
                Agent::Codex => {
                    let dir = crate::harness::codex::home::user_root().context("no Codex home directory")?;
                    super::create_private(&dir)?;
                    dir
                }
            };
            (super::LOCAL.to_string(), local_dir)
        }
        Some(id) => {
            let entry = store.entry(agent)?;
            ensure!(
                matches!(super::login_of(&entry, id), super::Login::Subscription { .. }),
                "Only a subscription account signs in again here."
            );
            // Made again if it was deleted outside the app.
            (id.to_string(), make_dir(store, agent, id, person)?)
        }
        None => {
            let id = super::new_id();
            (id.clone(), make_dir(store, agent, &id, person)?)
        }
    };
    let undo = |error: anyhow::Error| {
        if again.is_none() {
            discard(store, agent, &account_id, sign_out);
        }
        error
    };
    let attempt_id = format!("account-login-{}", uuid::Uuid::new_v4());
    let (running, flow, page, user_code, expires) = match agent {
        Agent::Claude => {
            let target = if is_local {
                // Keep `CLAUDE_CONFIG_DIR` unset when using standard `~/.claude`
                // so Claude writes to the unsuffixed macOS Keychain item, while
                // honoring an explicit `$CLAUDE_CONFIG_DIR` or test home.
                match person {
                    Some(person) if person.claude_json.parent() == Some(person.dir.as_path()) => {
                        ClaudeTarget::Local { config_dir: Some(&person.dir), work_dir: &person.dir, home: None }
                    }
                    Some(person) => {
                        let home = person.claude_json.parent();
                        let same_home = home == dirs::home_dir().as_deref();
                        ClaudeTarget::Local {
                            config_dir: None,
                            work_dir: &person.dir,
                            home: (!same_home).then_some(home).flatten(),
                        }
                    }
                    None => ClaudeTarget::Local { config_dir: None, work_dir: &dir, home: None },
                }
            } else {
                ClaudeTarget::AccountDir(&dir)
            };
            let login = start_claude(&program, target, &programs.path_env, copy_only).map_err(undo)?;
            // The page is printed or passed to `$BROWSER` as sign-in begins; wait a moment for it.
            let deadline = Instant::now() + INITIAL_PAGE_WAIT;
            while login.page().is_none() && login.phase() == Phase::Waiting && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            let page = login.page();
            (Running::Headless(login), Flow::Browser, page, None, LOGIN_LIFETIME.as_secs())
        }
        Agent::Codex => {
            let path = crate::codex_device_login::trusted_path(&programs.path_env);
            if !crate::codex_device_login::runs_trusted(&program, &path) {
                return Err(undo(anyhow::anyhow!(
                    "{}",
                    crate::platform_profile::localize("The codex on this Mac could be replaced by another account, so TerminalX does not run it.")
                )));
            }
            let parent = crate::codex_device_login::homes_parent()
                .map_err(|error| undo(anyhow::anyhow!("TerminalX could not make a private folder for the Codex sign-in, so it did not begin: {error}")))?;
            let (login, code) = crate::codex_device_login::start_into(&program, &programs.codex_args, &path, &parent, &dir).map_err(|error| {
                undo(anyhow::anyhow!(match error {
                    crate::codex_device_login::DeviceLoginError::CliMissing => {
                        crate::platform_profile::localize_static("Codex is not installed on this Mac. Install it in Settings → Agents first.")
                    }
                    crate::codex_device_login::DeviceLoginError::CliUntrusted => {
                        crate::platform_profile::localize_static("The codex on this Mac could be replaced by another account, so TerminalX does not run it.")
                    }
                    crate::codex_device_login::DeviceLoginError::Unavailable => "Codex could not begin a sign-in. Check the connection and try again.",
                }))
            })?;
            let page = code.verification_url.clone();
            (
                Running::Codex(login),
                Flow::DeviceCode,
                Some(page),
                Some(code.user_code.to_string()),
                crate::codex_device_login::CODE_LIFETIME.as_secs(),
            )
        }
    };
    let started = Started {
        attempt_id: attempt_id.clone(),
        agent: agent.id(),
        account_id: account_id.clone(),
        again: again.is_some(),
        flow,
        verification_url: page.clone(),
        user_code,
        expires_in_seconds: expires,
    };
    attempts().push(Attempt {
        id: attempt_id,
        root: store.root.clone(),
        cli,
        account_id,
        again: again.is_some(),
        page,
        running,
    });
    Ok(started)
}

/// Start a headless sign-in for any of the 6 supported CLIs (Claude, Codex,
/// Gemini, OpenCode, Copilot, Kimi). Claude and Codex support both `local` and
/// added subscription accounts; the other 4 CLIs sign in against `local`.
pub(crate) fn start_cli_in(
    store: &Store<'_>,
    cli: LoginCli,
    account_id: &str,
    programs: &Programs,
    person: Option<&claude_dir::Person>,
    sign_out: &dyn SignOut,
    copy_only: bool,
) -> Result<Started> {
    if let Some(agent) = cli.account_agent() {
        return start_in_with_options(store, agent, Some(account_id), programs, person, sign_out, copy_only);
    }
    ensure!(account_id == super::LOCAL, "{} only supports signing in to its local account.", cli.label());
    let program = programs.program_for(cli)?.to_path_buf();
    cancel_open_for(store, cli, sign_out);
    let work_dir = dirs::home_dir().unwrap_or_else(|| store.root.clone());
    let login = start_headless_cli(cli, &program, cli.login_args(), &work_dir, None, &programs.path_env, copy_only)?;
    let deadline = Instant::now() + INITIAL_PAGE_WAIT;
    while login.page().is_none() && login.user_code().is_none() && login.phase() == Phase::Waiting && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    let page = login.page();
    let user_code = login.user_code();
    let flow = if user_code.is_some() { Flow::DeviceCode } else { Flow::Browser };
    let attempt_id = format!("account-login-{}", uuid::Uuid::new_v4());
    let started = Started {
        attempt_id: attempt_id.clone(),
        agent: cli.id(),
        account_id: super::LOCAL.to_string(),
        again: true,
        flow,
        verification_url: page.clone(),
        user_code,
        expires_in_seconds: LOGIN_LIFETIME.as_secs(),
    };
    attempts().push(Attempt {
        id: attempt_id,
        root: store.root.clone(),
        cli,
        account_id: super::LOCAL.to_string(),
        again: true,
        page,
        running: Running::Headless(login),
    });
    Ok(started)
}

fn cancel_open_for(store: &Store<'_>, cli: LoginCli, sign_out: &dyn SignOut) {
    let open: Vec<Attempt> = {
        let mut all = attempts();
        let (theirs, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut *all)
            .into_iter()
            .partition(|attempt| attempt.cli == cli && attempt.root == store.root);
        *all = rest;
        theirs
    };
    for attempt in open {
        abandon(store, attempt, sign_out);
    }
}

/// Stop an open sign-in and, for a new account, take back its directory.
fn abandon(store: &Store<'_>, attempt: Attempt, sign_out: &dyn SignOut) {
    attempt.running.shutdown();
    if !attempt.again {
        if let Some(agent) = attempt.cli.account_agent() {
            discard(store, agent, &attempt.account_id, sign_out);
        }
    }
}

fn local_cli_account(cli: LoginCli, identity: Option<&Identity>) -> super::Account {
    super::Account {
        id: super::LOCAL.into(),
        agent: cli.id(),
        kind: super::Kind::Subscription,
        label: crate::platform_profile::localize("This Mac's login"),
        email: identity.and_then(|id| id.email.clone()),
        plan: identity.and_then(|id| id.plan.clone()),
        organization: identity.and_then(|id| id.organization.clone()),
        local: true,
        is_default: true,
        missing: false,
        added_at: None,
    }
}

/// Where sign-in `attempt_id` is; once the agent's login has ended, what it
/// became (see [`complete`]). `local` is who This Mac's own login is.
pub(crate) fn finish_in(store: &Store<'_>, attempt_id: &str, local: impl FnOnce(Agent) -> Identity, sign_out: &dyn SignOut) -> Result<Finished> {
    let attempt = {
        let mut all = attempts();
        let at = all
            .iter()
            .position(|attempt| attempt.id == attempt_id && attempt.root == store.root)
            .context("That sign-in is no longer open.")?;
        if all[at].running.phase() == Phase::Waiting {
            return Ok(Finished::Waiting);
        }
        all.remove(at)
    };
    let phase = attempt.running.phase();
    let finished = match phase {
        Phase::SignedIn => match attempt.cli.account_agent() {
            Some(agent) if attempt.account_id == super::LOCAL && attempt.again => {
                let identity = local(agent);
                let mut account = super::account_in(store, agent, super::LOCAL)?
                    .unwrap_or_else(|| local_cli_account(attempt.cli, Some(&identity)));
                if identity.email.is_some() {
                    account.email = identity.email;
                }
                if identity.plan.is_some() {
                    account.plan = identity.plan;
                }
                if identity.organization.is_some() {
                    account.organization = identity.organization;
                }
                Ok(Finished::SignedInAgain { account })
            }
            Some(agent) => complete(store, agent, &attempt.account_id, attempt.again, &local(agent), sign_out),
            None => Ok(Finished::SignedInAgain { account: local_cli_account(attempt.cli, None) }),
        },
        Phase::Expired => Ok(Finished::Expired),
        Phase::Cancelled => Ok(Finished::Cancelled),
        Phase::Failed | Phase::Waiting => Ok(Finished::Failed {
            message: format!("{} did not finish signing in. Try again.", attempt.cli.label()),
        }),
    };
    if phase != Phase::SignedIn && !attempt.again {
        if let Some(agent) = attempt.cli.account_agent() {
            discard(store, agent, &attempt.account_id, sign_out);
        }
    }
    finished
}

/// Cancel sign-in `attempt_id`: its CLI is stopped, and a new account's
/// directory taken back.
pub(crate) fn cancel_in(store: &Store<'_>, attempt_id: &str, sign_out: &dyn SignOut) -> Result<()> {
    let attempt = {
        let mut all = attempts();
        let Some(at) = all.iter().position(|attempt| attempt.id == attempt_id && attempt.root == store.root) else {
            return Ok(());
        };
        all.remove(at)
    };
    abandon(store, attempt, sign_out);
    Ok(())
}

/// The page of open sign-in `attempt_id`, checked again here.
pub(crate) fn page_of(attempt_id: &str) -> Result<String> {
    let found = attempts().iter().find(|attempt| attempt.id == attempt_id).and_then(|attempt| {
        let page = match &attempt.running {
            Running::Headless(login) => login.page().or_else(|| attempt.page.clone()),
            Running::Codex(_) => attempt.page.clone(),
        };
        page.map(|url| (attempt.cli, url))
    });
    let (cli, page) = found.context("This sign-in has no page to open; the browser opened it already.")?;
    ensure!(
        allowed_auth_page(cli, &page) || crate::codex_device_login::verification_page(&page),
        "That is not a sign-in page."
    );
    Ok(page)
}

/// Accounts whose sign-in is open now, so a sweep leaves their directories.
pub(crate) fn in_use() -> Vec<String> {
    attempts().iter().map(|attempt| attempt.account_id.clone()).collect()
}

/// The app is quitting: every open sign-in's CLI is retired cleanly before this
/// returns. Their directories are swept at the next start.
pub fn shutdown_all() {
    let open = std::mem::take(&mut *attempts());
    for attempt in open {
        attempt.running.shutdown();
    }
}

// ------------------------------------------------------------- signing out

/// The agents' own logout, on this Mac.
pub struct Cli {
    pub programs: Programs,
}

impl SignOut for Cli {
    fn logout(&self, agent: Agent, dir: &Path) -> Result<()> {
        let program = self.programs.program(agent)?;
        let mut command = match agent {
            Agent::Claude => claude_command(program, Some(dir), None, &self.programs.path_env, &["auth", "logout"]),
            Agent::Codex => {
                let mut command = crate::binpath::command_for(program);
                command
                    .args(["logout", "-c", "cli_auth_credentials_store=\"file\""])
                    .env_clear()
                    .env("PATH", crate::codex_device_login::trusted_path(&self.programs.path_env))
                    .env("CODEX_HOME", dir);
                if let Some(home) = dirs::home_dir() {
                    #[cfg(windows)]
                    command.env("USERPROFILE", &home);
                    command.env("HOME", home);
                }
                #[cfg(windows)]
                for name in crate::codex_device_login::WINDOWS_ENV {
                    if let Some(value) = std::env::var_os(name) {
                        command.env(name, value);
                    }
                }
                command
            }
        };
        command.current_dir(dir).stdin(Stdio::null());
        let ended = crate::git::capture_within(command, LOGOUT_TIMEOUT)
            .map(|output| output.status.success())
            .unwrap_or(false);
        // Signed out already counts: what matters is that no login is left.
        let left = match agent {
            Agent::Claude => crate::agent_local_login::identity_in("claude", dir).signed_in(),
            Agent::Codex => crate::codex_device_login::signed_in_at(dir),
        };
        if ended || !left {
            return Ok(());
        }
        bail!("{} did not sign out", agent.label())
    }

    fn forget_item(&self, service: &str) -> Result<()> {
        forget_claude_item(service)
    }
}

/// Delete Claude Code's Keychain item `service` for this user. Only an
/// account directory's own item: never the person's `Claude Code-credentials`.
#[cfg(target_os = "macos")]
fn forget_claude_item(service: &str) -> Result<()> {
    if crate::keychain::is_ephemeral_dev_store() {
        return Ok(());
    }
    let suffix = service.strip_prefix("Claude Code-credentials-").unwrap_or("");
    ensure!(suffix.len() == 8 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit()), "not an account's Keychain item");
    let account = std::env::var("USER").context("no user name")?;
    let mut command = Command::new("/usr/bin/security");
    command.args(["delete-generic-password", "-s", service, "-a", &account]).stdin(Stdio::null());
    let output = crate::git::capture_within(command, Duration::from_secs(20)).context("the Keychain did not answer")?;
    // 44: there is no such item, which is what was wanted.
    ensure!(
        output.status.success() || output.status.code() == Some(44),
        "the account's Keychain item could not be deleted"
    );
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn forget_claude_item(_service: &str) -> Result<()> {
    Ok(())
}
