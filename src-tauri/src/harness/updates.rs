//! New releases of the agents' own CLIs: which installed ones are behind, and
//! updating them from the app.
//!
//! Three rules hold this together:
//!
//! - **A release is read from where the agent publishes it.** The names in the
//!   registry's `packages` recognise a running process and are no release
//!   source: on npm `goose`, `fx` and `kimi-cli` are other people's programs.
//!   An agent without a source here ([`source`]) is never said to be behind.
//! - **What installed a CLI updates it** ([`installed_by`]). An npm install
//!   updated with the agent's own installer, or the other way round, leaves
//!   two copies, and which one a tab runs then depends on the PATH.
//! - **The version decides, not the exit code.** Homebrew ends well when it
//!   has nothing newer, and an updater can write a copy the PATH does not
//!   find. An update is done when the program a new tab runs says so.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::Value;

/// An installed agent and its latest release.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRelease {
    pub harness: String,
    pub name: String,
    pub installed: String,
    pub latest: String,
    pub behind: bool,
    /// How it is updated from here. `None` when it is not behind, or when only
    /// the person can tell how it was installed.
    pub offer: Option<Offer>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub action: Action,
    /// The command as a person would type it.
    pub command: String,
    /// "npm", "Homebrew", …; `None` for the agent's own installer.
    pub installed_with: Option<String>,
    /// The update replaces files a running agent still reads, so it waits
    /// until no tab is working.
    pub in_place: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    /// TerminalX runs it.
    Run,
    /// It runs in a terminal the person watches: it may ask something.
    Terminal,
}

/// How an update ended.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub ok: bool,
    /// What the program a new tab runs says now.
    pub version: Option<String>,
    /// Why it did not work, in a sentence.
    pub reason: Option<String>,
    /// The end of what the updater printed.
    pub output: String,
}

// ---------------------------------------------------------------- releases

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    /// A package's `latest` (or another tag) on npm.
    Npm(&'static str, &'static str),
    /// The latest GitHub release of `owner/repo`, tagged `v1.2.3`.
    Github(&'static str),
    /// An agent's entry in the Agent Client Protocol registry.
    AcpRegistry(&'static str),
    /// The manifest Antigravity's own updater reads.
    Antigravity,
}

/// Where an agent publishes what its updater installs. `installed` matters to
/// the two that publish in more than one line.
fn source(harness: &str, installed: &str, by: &By) -> Option<Source> {
    let npm = |package| Some(Source::Npm(package, "latest"));
    match harness {
        "claude" => Some(Source::Npm("@anthropic-ai/claude-code", if claude_is_on_stable(by) { "stable" } else { "latest" })),
        "opencode" if core(installed).is_some_and(|version| version[0] >= 2) => npm("@opencode/cli"),
        "cursor" => Some(Source::AcpRegistry("cursor")),
        "antigravity" => Some(Source::Antigravity),
        "goose" => Some(Source::Github("aaif-goose/goose")),
        // Before 2.0.0 it is another program, which Kimi Code replaces.
        "kimi" if core(installed).is_none_or(|version| version[0] < 2) => None,
        _ => npm(npm_name(harness)?),
    }
}

/// The npm package each agent's vendor publishes. Checked one by one: see the
/// module's first rule.
fn npm_name(harness: &str) -> Option<&'static str> {
    Some(match harness {
        "claude" => "@anthropic-ai/claude-code",
        "codex" => "@openai/codex",
        "opencode" => "opencode-ai",
        "gemini" => "@google/gemini-cli",
        "copilot" => "@github/copilot",
        "grok" => "@xai-official/grok",
        "pi" => "@earendil-works/pi-coding-agent",
        "omp" => "@oh-my-pi/pi-coding-agent",
        "kimi" => "@moonshot-ai/kimi-code",
        "kilo" => "@kilocode/cli",
        "qwen" => "@qwen-code/qwen-code",
        "droid" => "@factory/cli",
        "auggie" => "@augmentcode/auggie",
        "cline" => "cline",
        "mimo" => "@mimo-ai/cli",
        "codebuddy" => "@tencent-ai/codebuddy-code",
        _ => return None,
    })
}

/// Claude Code updates along the channel its settings name, and Homebrew's
/// plain `claude-code` cask follows the stable one.
fn claude_is_on_stable(by: &By) -> bool {
    if let By::Homebrew { keg, .. } = by {
        return keg == "claude-code";
    }
    dirs::home_dir()
        .and_then(|home| std::fs::read(home.join(".claude/settings.json")).ok())
        .and_then(|text| serde_json::from_slice::<Value>(&text).ok())
        .is_some_and(|settings| settings["autoUpdatesChannel"] == "stable")
}

/// How long an answer about a release is kept.
const LATEST_FOR: Duration = Duration::from_secs(60 * 60);
static LATEST: Mutex<Vec<(Source, Instant, String)>> = Mutex::new(Vec::new());

/// The latest release, or `None` when it cannot be told: offline, data
/// privacy mode, or an answer that is no version. `fresh` asks again.
fn latest(source: Source, fresh: bool) -> Option<String> {
    if !fresh {
        let kept = LATEST.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, _, version)) = kept.iter().find(|(of, at, _)| *of == source && at.elapsed() < LATEST_FOR) {
            return Some(version.clone());
        }
    }
    let version = match source {
        Source::Npm(package, tag) => release_version(&ask(&format!("https://registry.npmjs.org/{}/{tag}", package.replace('/', "%2f")))?["version"]),
        Source::Github(repo) => release_version(&Value::from(ask(&format!("https://api.github.com/repos/{repo}/releases/latest"))?["tag_name"].as_str()?.strip_prefix('v')?)),
        Source::AcpRegistry(id) => ask("https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json")?["agents"].as_array()?.iter().find(|agent| agent["id"] == id).and_then(|agent| release_version(&agent["version"])),
        Source::Antigravity => release_version(&ask(&format!("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{}.json", antigravity_build()?))?["version"]),
    }?;
    // A failed lookup is asked again next time rather than kept.
    let mut kept = LATEST.lock().unwrap_or_else(|e| e.into_inner());
    kept.retain(|(of, _, _)| *of != source);
    kept.push((source, Instant::now(), version.clone()));
    Some(version)
}

fn ask(url: &str) -> Option<Value> {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    let agent = AGENT.get_or_init(|| crate::data_privacy::http_agent().timeout(Duration::from_secs(10)).user_agent("TerminalX").build());
    agent.get(url).call().ok()?.into_json().ok()
}

/// Which build of Antigravity runs here, as its manifests are named.
fn antigravity_build() -> Option<String> {
    let system = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "windows",
        "linux" => "linux",
        _ => return None,
    };
    let cpu = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        _ => return None,
    };
    Some(format!("{system}_{cpu}{}", if cfg!(target_env = "musl") { "_musl" } else { "" }))
}

/// A version from outside, when it looks like one.
fn release_version(value: &Value) -> Option<String> {
    let version = value.as_str()?;
    (version.len() <= 40 && core(version).is_some() && version.chars().all(|c| c.is_ascii_alphanumeric() || ".-_+".contains(c))).then(|| version.to_owned())
}

/// `1.2.3` of a version. Not `semver`: Cursor counts by date, `2026.01.05`.
fn core(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.split(['-', '+']).next()?.split('.').map(|part| part.parse().ok());
    let core = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(core)
}

/// Whether `installed` is older than `latest`; versions that cannot be
/// compared are not. What follows Cursor's date is a build's hash, not a
/// preview of that day.
fn is_behind(harness: &str, installed: &str, latest: &str) -> bool {
    if harness == "cursor" {
        return matches!((core(installed), core(latest)), (Some(have), Some(want)) if have < want);
    }
    matches!((semver::Version::parse(installed), semver::Version::parse(latest)), (Ok(have), Ok(want)) if have.cmp_precedence(&want).is_lt())
}

// ---------------------------------------------------------------- installs

/// What put a CLI where it is.
#[derive(Debug, Clone, PartialEq, Eq)]
enum By {
    /// The agent's own installer, in the person's home.
    Itself,
    /// `npm install -g`, into this prefix.
    Npm { prefix: PathBuf },
    Bun,
    Pnpm,
    Volta,
    Homebrew { keg: String, cask: bool },
    /// A copy of the person's own, the system's package manager, another
    /// version manager: only they know how it is updated.
    Unknown,
}

/// Homebrew's names for the agents it has. Another keg in the path is a tool
/// that runs the agent (a version manager's shim), not the agent.
fn kegs(harness: &str) -> &'static [&'static str] {
    match harness {
        "claude" => &["claude-code", "claude-code@latest"],
        "codex" => &["codex"],
        "opencode" => &["opencode"],
        "gemini" => &["gemini-cli"],
        "copilot" => &["copilot-cli"],
        "goose" => &["block-goose-cli"],
        "kimi" => &["kimi-code"],
        "qwen" => &["qwen-code"],
        _ => &[],
    }
}

/// Read who installed `program` from where the file behind it is. `chosen` is
/// a program the person picked in Settings: one that is no known install is
/// theirs to update.
fn installed_by(harness: &str, program: &Path, home: &Path, chosen: bool) -> By {
    let real = std::fs::canonicalize(program).unwrap_or_else(|_| program.to_path_buf());
    let path = real.to_string_lossy().replace('\\', "/");
    for (folder, cask) in [("/Cellar/", false), ("/Caskroom/", true)] {
        if let Some(keg) = path.split_once(folder).and_then(|(_, rest)| rest.split('/').next()) {
            return if kegs(harness).contains(&keg) { By::Homebrew { keg: keg.into(), cask } } else { By::Unknown };
        }
    }
    if path.contains("/.volta/") {
        return if npm_name(harness).is_some() { By::Volta } else { By::Unknown };
    }
    let package = npm_name(harness).map(|name| format!("/node_modules/{name}/"));
    if let Some(at) = package.as_deref().and_then(|package| path.find(package)) {
        let root = &path[..at];
        return if root.contains("/.bun/install/global") {
            By::Bun
        } else if root.contains("/pnpm/") {
            By::Pnpm
        } else if let Some(prefix) = root.strip_suffix("/lib").filter(|prefix| !prefix.contains("/mise/installs/npm-")) {
            By::Npm { prefix: prefix.into() }
        } else {
            By::Unknown
        };
    }
    // On Windows npm puts a script beside its `node_modules`, and no link leads into it.
    if cfg!(windows) {
        if let (Some(folder), Some(name)) = (program.parent(), npm_name(harness)) {
            if folder.join("node_modules").join(name).is_dir() {
                return By::Npm { prefix: folder.into() };
            }
        }
    }
    if path.contains("/node_modules/") || chosen || !real.starts_with(std::fs::canonicalize(home).unwrap_or_else(|_| home.into())) {
        return By::Unknown;
    }
    By::Itself
}

/// The arguments of an agent's own updater. `None` for one that has none, or
/// reads the word as a prompt (Gemini CLI, and Qwen Code before 0.20).
fn own_updater(harness: &str, installed: &str) -> Option<&'static [&'static str]> {
    let since = |version: [u64; 3]| core(installed).is_some_and(|have| have >= version);
    Some(match harness {
        "claude" | "copilot" | "cursor" | "antigravity" | "grok" | "goose" | "omp" | "codebuddy" => &["update"],
        "codex" if since([0, 126, 0]) => &["update"],
        "qwen" if since([0, 20, 0]) => &["update"],
        "opencode" | "kilo" | "mimo" => &["upgrade"],
        "kimi" => &["update", "--yes"],
        "pi" => &["update", "--self"],
        _ => return None,
    })
}

/// One way to update one install.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Plan {
    action: Action,
    /// The program and its arguments.
    words: Vec<String>,
    installed_with: Option<&'static str>,
    in_place: bool,
}

impl Plan {
    fn offer(&self) -> Offer {
        let shown = self.words.iter().enumerate().map(|(index, word)| if index == 0 { stem(word) } else { word.clone() });
        Offer { action: self.action, command: shown.collect::<Vec<_>>().join(" "), installed_with: self.installed_with.map(Into::into), in_place: self.in_place }
    }
}

/// A program's name as it is typed.
fn stem(program: &str) -> String {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    name.strip_suffix(".cmd").or_else(|| name.strip_suffix(".exe")).unwrap_or(name).to_owned()
}

fn plan(harness: &str, program: &Path, installed: &str, by: &By) -> Option<Plan> {
    let words = |words: &[&str]| words.iter().map(|word| word.to_string()).collect::<Vec<_>>();
    let package = npm_name(harness).map(|name| if harness == "opencode" && core(installed).is_some_and(|version| version[0] >= 2) { "@opencode/cli" } else { name });
    let tool = |name: &str| crate::binpath::resolve(name).map(|path| path.to_string_lossy().into_owned());
    Some(match by {
        By::Itself => {
            let mut line = vec![program.to_string_lossy().into_owned()];
            line.extend(words(own_updater(harness, installed)?));
            Plan { action: Action::Run, words: line, installed_with: None, in_place: false }
        }
        By::Npm { prefix } => {
            // The npm beside this install, not whichever Node version is first on the PATH.
            let beside = if cfg!(windows) { prefix.join("npm.cmd") } else { prefix.join("bin/npm") };
            let npm = if beside.exists() { beside.to_string_lossy().into_owned() } else { tool("npm")? };
            let line = vec![npm, "install".into(), "-g".into(), "--prefix".into(), prefix.to_string_lossy().into_owned(), format!("{}@latest", package?)];
            let folder = if cfg!(windows) { prefix.join("node_modules") } else { prefix.join("lib/node_modules") };
            if writable(&folder) {
                Plan { action: Action::Run, words: line, installed_with: Some("npm"), in_place: true }
            } else if cfg!(unix) {
                // Owned by root: only `sudo` can write it, and it asks for a password.
                Plan { action: Action::Terminal, words: std::iter::once("sudo".to_string()).chain(line).collect(), installed_with: Some("npm"), in_place: true }
            } else {
                return None;
            }
        }
        By::Bun => Plan { action: Action::Run, words: vec![tool("bun")?, "add".into(), "-g".into(), format!("{}@latest", package?)], installed_with: Some("Bun"), in_place: true },
        By::Pnpm => Plan { action: Action::Run, words: vec![tool("pnpm")?, "add".into(), "-g".into(), format!("{}@latest", package?)], installed_with: Some("pnpm"), in_place: true },
        By::Volta => Plan { action: Action::Run, words: vec![tool("volta")?, "install".into(), format!("{}@latest", package?)], installed_with: Some("Volta"), in_place: true },
        By::Homebrew { keg, cask } => {
            let mut line = vec![tool("brew")?, "upgrade".into()];
            if *cask {
                line.push("--cask".into());
            }
            line.push(keg.clone());
            Plan { action: Action::Terminal, words: line, installed_with: Some("Homebrew"), in_place: false }
        }
        By::Unknown => return None,
    })
}

#[cfg(unix)]
fn writable(folder: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(folder.as_os_str().as_bytes()) else { return false };
    // SAFETY: a NUL-terminated path that outlives the call.
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(not(unix))]
fn writable(folder: &Path) -> bool {
    tempfile::Builder::new().prefix(".terminalx-").tempfile_in(folder).is_ok()
}

// ---------------------------------------------------------------- check

/// The program, version and way to update of an installed agent.
struct Install {
    program: PathBuf,
    version: String,
    by: By,
}

fn install_of(harness: &str) -> Option<Install> {
    let binary = super::binary_of(harness)?;
    let program = crate::binpath::resolve(binary)?;
    let chosen = super::executables::chosen_for_binary(binary).is_some();
    let version = super::readiness::installed_version(&program)?;
    let by = installed_by(harness, &program, &dirs::home_dir()?, chosen);
    Some(Install { program, version, by })
}

fn release_of(harness: &str, name: &str, fresh: bool) -> Option<AgentRelease> {
    let install = install_of(harness)?;
    let latest = latest(source(harness, &install.version, &install.by)?, fresh)?;
    let behind = is_behind(harness, &install.version, &latest);
    let offer = behind.then(|| plan(harness, &install.program, &install.version, &install.by)).flatten().map(|plan| plan.offer());
    Some(AgentRelease { harness: harness.into(), name: name.into(), installed: install.version, latest, behind, offer })
}

/// Every offered agent that is installed and whose latest release is known.
pub fn check(fresh: bool) -> Vec<AgentRelease> {
    if crate::data_privacy::enabled() {
        return Vec::new();
    }
    let agents: Vec<_> = super::offered().into_iter().filter(|agent| agent.available && !super::custom::is_custom(&agent.id)).collect();
    // Each `--version` can start a whole Node runtime: a few at a time.
    let next = std::sync::atomic::AtomicUsize::new(0);
    let found = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..4.min(agents.len()) {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let Some(agent) = agents.get(index) else { break };
                if let Some(release) = release_of(&agent.id, &agent.name, fresh) {
                    found.lock().unwrap_or_else(|e| e.into_inner()).push((index, release));
                }
            });
        }
    });
    let mut found = found.into_inner().unwrap_or_else(|e| e.into_inner());
    found.sort_by_key(|(index, _)| *index);
    found.into_iter().map(|(_, release)| release).collect()
}

// ---------------------------------------------------------------- update

/// An agent's own updater that has printed nothing for this long waits for an
/// answer nobody can give.
const QUIET: Duration = Duration::from_secs(5 * 60);
/// A package manager is silent while it downloads, and stopping it halfway
/// leaves the agent without its program. It is stopped only when it hangs.
const LONGEST: Duration = Duration::from_secs(30 * 60);
/// How much of the output is kept.
const KEPT: u64 = 16 * 1024;

/// The words a terminal runs to update `harness` (`setup::Step::Update`).
pub fn terminal_command(harness: &str) -> Result<Vec<String>> {
    crate::data_privacy::require_network()?;
    let install = install_of(harness).with_context(|| format!("{} is not installed.", super::display_name(harness)))?;
    let plan = plan(harness, &install.program, &install.version, &install.by).filter(|plan| plan.action == Action::Terminal);
    Ok(plan.with_context(|| format!("{} is not updated in a terminal.", super::display_name(harness)))?.words)
}

/// Update `harness` and read its version again. One at a time: two npm
/// installs into one prefix undo each other. `progress` hears the updater's
/// last line as it changes.
pub fn run(harness: &str, progress: impl FnMut(&str)) -> Result<Outcome> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    crate::data_privacy::require_network()?;
    let name = super::display_name(harness);
    let before = install_of(harness).with_context(|| format!("{name} is not installed."))?;
    let latest = source(harness, &before.version, &before.by).and_then(|source| latest(source, false));
    // Another window updated it, or it updated itself.
    if latest.as_deref().is_some_and(|latest| !is_behind(harness, &before.version, latest)) {
        return Ok(Outcome { ok: true, version: Some(before.version), reason: None, output: String::new() });
    }
    let plan = plan(harness, &before.program, &before.version, &before.by).filter(|plan| plan.action == Action::Run);
    let Some(plan) = plan else { bail!("{name} cannot be updated from here.") };
    let ended = execute(&plan, progress)?;
    // It may have moved: what a new tab finds now is what counts.
    if let Some(binary) = super::binary_of(harness) {
        crate::binpath::invalidate_binary(binary);
    }
    super::readiness::forget_version(&before.program);
    let after = install_of(harness).map(|install| install.version);
    Ok(judge(harness, &before.version, after, latest.as_deref(), &ended))
}

struct Ended {
    success: bool,
    output: String,
    stopped: Option<&'static str>,
}

fn judge(harness: &str, before: &str, after: Option<String>, latest: Option<&str>, ended: &Ended) -> Outcome {
    let name = super::display_name(harness);
    let ok = match (&after, latest) {
        (Some(after), Some(latest)) => !is_behind(harness, after, latest),
        // No release to compare with: it must have worked, and moved on.
        (Some(after), None) => ended.success && is_behind(harness, before, after),
        (None, _) => false,
    };
    let reason = (!ok).then(|| {
        let state = match &after {
            Some(version) => format!("Still on {version}."),
            None => format!("{name} did not start after the update."),
        };
        match ended.stopped.map(str::to_owned).or_else(|| why(&ended.output, ended.success)) {
            Some(why) => format!("{state} {why}"),
            None => state,
        }
    });
    Outcome { ok, version: after, reason, output: ended.output.clone() }
}

/// What went wrong, from what the updater printed.
fn why(output: &str, success: bool) -> Option<String> {
    let lower = output.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if has(&["eacces", "eperm", "permission denied"]) {
        return Some("It has no permission to write to the folder the agent is in.".into());
    }
    if has(&["enotfound", "etimedout", "econnrefused", "econnreset", "eai_again", "could not resolve host", "network is unreachable"]) {
        return Some("The download did not go through. Check the internet connection, then try again.".into());
    }
    if has(&["enospc", "no space left"]) {
        return Some("The disk is full.".into());
    }
    if success {
        return Some("The updater found nothing newer.".into());
    }
    let lines: Vec<_> = output.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let said = lines.iter().rev().find(|line| { let line = line.to_lowercase(); line.contains("error") || line.contains("fail") }).or(lines.last())?;
    Some(said.chars().take(200).collect())
}

/// Run the updater to its end. Its output goes to a file, not a pipe: the app
/// may quit while a package manager replaces the agent's files, and a pipe
/// nobody reads would end it halfway.
fn execute(plan: &Plan, progress: impl FnMut(&str)) -> Result<Ended> {
    let quiet = if plan.installed_with.is_none() { QUIET } else { LONGEST };
    execute_within(&plan.words, quiet, LONGEST, progress)
}

fn execute_within(words: &[String], quiet: Duration, longest: Duration, mut progress: impl FnMut(&str)) -> Result<Ended> {
    let file = tempfile::Builder::new().prefix("terminalx-agent-update-").suffix(".log").tempfile()?;
    let (program, args) = words.split_first().context("nothing to run")?;
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(dirs::home_dir().context("no home directory")?)
        .env("PATH", crate::binpath::login_path())
        .env("NO_COLOR", "1")
        .env("npm_config_fund", "false")
        .env("npm_config_audit", "false")
        .env("npm_config_update_notifier", "false")
        .stdin(Stdio::null())
        // Both write through one position, or each would overwrite the other.
        .stdout(file.as_file().try_clone()?)
        .stderr(file.as_file().try_clone()?);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let mut child = command.spawn().with_context(|| format!("{} could not be started", stem(program)))?;
    let started = Instant::now();
    let mut spoke = Instant::now();
    let mut length = 0;
    let mut said = String::new();
    let mut stopped = None;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        let now = file.as_file().metadata().map(|meta| meta.len()).unwrap_or(0);
        if now != length {
            length = now;
            spoke = Instant::now();
            if let Some(line) = tail(file.path()).lines().rev().map(str::trim).find(|line| !line.is_empty()) {
                let line: String = line.chars().take(160).collect();
                if line != said {
                    progress(&line);
                    said = line;
                }
            }
        }
        if spoke.elapsed() > quiet || started.elapsed() > longest {
            stopped = Some("The updater stopped answering, so it was ended.");
            end(&mut child);
            break child.wait()?;
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    Ok(Ended { success: status.success() && stopped.is_none(), output: tail(file.path()), stopped })
}

/// End the updater and what it started.
fn end(child: &mut std::process::Child) {
    #[cfg(unix)]
    // SAFETY: a signal to the group made for this child, which has not been waited for.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
}

/// The end of the output as text: no colours, and of a line a progress bar
/// drew over itself only what it said last.
fn tail(path: &Path) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let read = || -> std::io::Result<Vec<u8>> {
        let mut file = std::fs::File::open(path)?;
        let from = file.metadata()?.len().saturating_sub(KEPT);
        file.seek(SeekFrom::Start(from))?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(bytes)
    };
    let text = crate::background_tasks::strip_ansi(&String::from_utf8_lossy(&read().unwrap_or_default()).replace("\r\n", "\n"));
    let lines: Vec<_> = text.lines().map(|line| line.trim_end_matches('\r').rsplit('\r').next().unwrap_or("").trim_end()).collect();
    lines.join("\n").trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_version_is_behind_only_a_later_release() {
        assert!(is_behind("claude", "2.1.341", "2.1.358"));
        assert!(is_behind("codex", "0.99.0", "0.180.0"));
        assert!(!is_behind("codex", "0.180.0", "0.180.0"));
        assert!(!is_behind("codex", "0.181.0-alpha.3", "0.180.0"), "a preview of a later release is ahead");
        assert!(is_behind("codex", "0.180.0-alpha.3", "0.180.0"));
        assert!(is_behind("claude", "2.3.41-beta.2", "2.3.41-beta.11"));
        assert!(!is_behind("claude", "2.3.41+build.1", "2.3.41+build.2"));
        for (installed, latest) in [("unknown", "2.1.358"), ("2.3.41oops", "2.3.42"), ("2.3.41", "3.invalid")] {
            assert!(!is_behind("claude", installed, latest), "{installed} {latest}");
        }
        // Cursor counts by date, with a build's hash after it.
        assert!(is_behind("cursor", "2026.12.10-bbb5732", "2026.12.23"));
        assert!(is_behind("cursor", "2026.09.30-bbb5732", "2026.10.02"));
        assert!(!is_behind("cursor", "2026.12.23-0a1b2c3", "2026.12.23"));
    }

    #[test]
    fn only_a_version_is_taken_from_a_release_source() {
        assert_eq!(release_version(&Value::from("2.3.41")).as_deref(), Some("2.3.41"));
        for bad in [Value::from("<script>"), Value::from(""), Value::from("1.2"), Value::from("1.2.3; rm"), Value::Null, Value::from(3)] {
            assert_eq!(release_version(&bad), None, "{bad}");
        }
    }

    /// The registry's names for these are other people's npm packages.
    #[test]
    fn an_agent_without_a_verified_source_is_never_compared() {
        for harness in ["fx", "dsh", "kiro", "hermes", "devin", "no-such-agent"] {
            assert_eq!(source(harness, "1.0.0", &By::Itself), None, "{harness}");
        }
        assert_eq!(source("goose", "1.0.0", &By::Itself), Some(Source::Github("aaif-goose/goose")));
        assert_eq!(source("grok", "1.0.0", &By::Itself), Some(Source::Npm("@xai-official/grok", "latest")));
        assert_eq!(source("kimi", "1.52.0", &By::Itself), None, "the program before Kimi Code");
        assert_eq!(source("kimi", "2.0.0", &By::Itself), Some(Source::Npm("@moonshot-ai/kimi-code", "latest")));
        assert_eq!(source("opencode", "1.19.6", &By::Itself), Some(Source::Npm("opencode-ai", "latest")));
        assert_eq!(source("opencode", "2.7.0", &By::Itself), Some(Source::Npm("@opencode/cli", "latest")));
        let cask = |keg: &str| By::Homebrew { keg: keg.into(), cask: true };
        assert_eq!(source("claude", "2.1.0", &cask("claude-code")), Some(Source::Npm("@anthropic-ai/claude-code", "stable")));
        assert_eq!(source("claude", "2.1.0", &cask("claude-code@latest")), Some(Source::Npm("@anthropic-ai/claude-code", "latest")));
    }

    #[cfg(unix)]
    fn file(path: PathBuf) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn the_real_file_says_who_installed_an_agent() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let home = root.join("home");
        let link = |name: &str, target: PathBuf| {
            let link = root.join("bin").join(name);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            let _ = std::fs::remove_file(&link);
            std::os::unix::fs::symlink(file(target), &link).unwrap();
            link
        };
        let by = |harness: &str, target: PathBuf| installed_by(harness, &link(harness, target), &home, false);

        assert_eq!(by("claude", home.join(".local/share/claude/versions/2.1.341")), By::Itself);
        let prefix = home.join(".nvm/versions/node/v24.0.0");
        assert_eq!(by("codex", prefix.join("lib/node_modules/@openai/codex/bin/codex.js")), By::Npm { prefix });
        assert_eq!(by("codex", home.join(".bun/install/global/node_modules/@openai/codex/bin/codex.js")), By::Bun);
        assert_eq!(by("codex", home.join("Library/pnpm/global/5/node_modules/@openai/codex/bin/codex.js")), By::Pnpm);
        assert_eq!(by("codex", home.join(".volta/bin/volta-shim")), By::Volta);
        assert_eq!(by("codex", root.join("opt/Caskroom/codex/0.176.0/codex")), By::Homebrew { keg: "codex".into(), cask: true });
        assert_eq!(by("gemini", root.join("opt/Cellar/gemini-cli/0.74.0/libexec/lib/node_modules/@google/gemini-cli/gemini.js")), By::Homebrew { keg: "gemini-cli".into(), cask: false });
        // A version manager's own keg, a project's dependency, the system's copy: not for us to update.
        assert_eq!(by("codex", root.join("opt/Cellar/mise/2026.12.1/bin/mise")), By::Unknown);
        assert_eq!(by("codex", home.join("code/app/node_modules/@openai/codex/bin/codex.js")), By::Unknown);
        assert_eq!(by("codex", root.join("usr/bin/codex")), By::Unknown);
        // A program the person picked themselves is a build of theirs, unless it is a known install.
        let dev = file(home.join("code/codex/target/debug/codex"));
        assert_eq!(installed_by("codex", &dev, &home, true), By::Unknown);
        let global = file(home.join(".npm-global/lib/node_modules/@openai/codex/bin/codex.js"));
        assert_eq!(installed_by("codex", &global, &home, true), By::Npm { prefix: home.join(".npm-global") });
    }

    #[cfg(unix)]
    #[test]
    fn an_install_is_updated_by_what_installed_it() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = dir.path().join("node");
        let npm = file(prefix.join("bin/npm"));
        std::fs::create_dir_all(prefix.join("lib/node_modules")).unwrap();
        let program = Path::new("/home/me/.local/bin/agent");

        let own = plan("claude", program, "2.1.341", &By::Itself).unwrap();
        assert_eq!(own.words, ["/home/me/.local/bin/agent", "update"]);
        assert_eq!(own.offer(), Offer { action: Action::Run, command: "agent update".into(), installed_with: None, in_place: false });

        let by_npm = plan("codex", program, "0.176.0", &By::Npm { prefix: prefix.clone() }).unwrap();
        assert_eq!(by_npm.words[0], npm.to_string_lossy(), "the npm beside the install");
        assert_eq!(by_npm.words[1..], ["install", "-g", "--prefix", prefix.to_str().unwrap(), "@openai/codex@latest"]);
        assert!(by_npm.in_place && by_npm.action == Action::Run);

        // Gemini CLI would answer `gemini update` as a prompt.
        assert_eq!(plan("gemini", program, "0.74.0", &By::Itself), None);
        assert_eq!(plan("qwen", program, "0.19.0", &By::Itself), None);
        assert_eq!(plan("codex", program, "0.100.0", &By::Itself), None);
        assert_eq!(plan("codex", program, "0.176.0", &By::Unknown), None);
    }

    #[cfg(unix)]
    #[test]
    fn an_npm_folder_of_another_user_is_updated_in_a_terminal() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: reads this process's user id.
        if unsafe { libc::geteuid() } == 0 {
            return; // root can write everything
        }
        let dir = tempfile::tempdir().unwrap();
        file(dir.path().join("bin/npm"));
        let modules = dir.path().join("lib/node_modules");
        std::fs::create_dir_all(&modules).unwrap();
        std::fs::set_permissions(&modules, std::fs::Permissions::from_mode(0o555)).unwrap();
        let plan = plan("codex", Path::new("/usr/local/bin/codex"), "0.176.0", &By::Npm { prefix: dir.path().into() }).unwrap();
        std::fs::set_permissions(&modules, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(plan.action, Action::Terminal);
        assert_eq!(plan.words[0], "sudo");
    }

    #[test]
    fn the_version_afterwards_decides_whether_an_update_worked() {
        let ended = |success: bool, output: &str| Ended { success, output: output.into(), stopped: None };
        let judged = |after: Option<&str>, latest: Option<&str>, ended: Ended| judge("codex", "0.176.0", after.map(Into::into), latest, &ended);

        assert!(judged(Some("0.180.0"), Some("0.180.0"), ended(false, "warning: cleanup failed")).ok, "it is there, whatever the exit code");
        let same = judged(Some("0.176.0"), Some("0.180.0"), ended(true, "Already up to date"));
        assert_eq!((same.ok, same.reason.as_deref()), (false, Some("Still on 0.176.0. The updater found nothing newer.")));
        let refused = judged(Some("0.176.0"), Some("0.180.0"), ended(false, "npm error code EACCES\nnpm error path /usr/local"));
        assert_eq!(refused.reason.as_deref(), Some("Still on 0.176.0. It has no permission to write to the folder the agent is in."));
        let other = judged(Some("0.176.0"), Some("0.180.0"), ended(false, "npm error code ETARGET\nnpm error No matching version\nA log is in ~/.npm"));
        assert_eq!(other.reason.as_deref(), Some("Still on 0.176.0. npm error No matching version"));
        assert_eq!(judged(None, Some("0.180.0"), ended(true, "")).reason.as_deref(), Some("Codex did not start after the update. The updater found nothing newer."));
        assert!(judged(Some("0.177.0"), None, ended(true, "")).ok);
        assert!(!judged(Some("0.176.0"), None, ended(true, "")).ok);
    }

    #[cfg(unix)]
    #[test]
    fn an_updater_is_followed_to_its_end_and_ended_when_it_hangs() {
        let sh = |script: &str| vec!["/bin/sh".to_string(), "-c".into(), script.into()];
        let long = Duration::from_secs(20);
        let mut heard = Vec::new();
        let ended = execute_within(&sh("printf '\\033[32mDownloading\\033[0m\\n'; sleep 0.6; printf '10%%\\r100%%\\n'; echo oops >&2; exit 3"), long, long, |line| heard.push(line.to_owned())).unwrap();
        assert!(!ended.success && ended.stopped.is_none());
        assert_eq!(ended.output, "Downloading\n100%\noops");
        assert_eq!(heard.first().map(String::as_str), Some("Downloading"));

        let started = Instant::now();
        let hung = execute_within(&sh("echo 'Continue? [y/N]'; sleep 30"), Duration::from_millis(500), long, |_| {}).unwrap();
        assert!(hung.stopped.is_some() && !hung.success);
        assert!(started.elapsed() < Duration::from_secs(10));
        // Nothing answers it: a question reads the end of its input.
        assert_eq!(execute_within(&sh("read answer || echo none"), long, long, |_| {}).unwrap().output, "none");
    }

    /// The whole way with a real package, in an npm folder of its own:
    /// `cargo test --lib harness::updates::tests::live -- --ignored --nocapture`.
    /// Needs the network and npm. The agents installed here are only read.
    #[cfg(unix)]
    #[test]
    #[ignore = "installs a real package from npm"]
    fn live_an_older_agent_is_found_and_updated() {
        for release in check(true) {
            println!("{} {} -> {} behind={} {:?}", release.harness, release.installed, release.latest, release.behind, release.offer);
        }
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let prefix = std::fs::canonicalize(dir.path()).unwrap();
        let npm = crate::binpath::resolve("npm").unwrap();
        let install = Command::new(npm).args(["install", "-g", "--prefix"]).arg(&prefix).arg("@google/gemini-cli@0.74.0").env("PATH", crate::binpath::login_path()).output().unwrap();
        assert!(install.status.success(), "{}", String::from_utf8_lossy(&install.stderr));
        crate::harness::executables::set("gemini", prefix.join("bin/gemini").to_str()).unwrap();

        let release = check(true).into_iter().find(|release| release.harness == "gemini").unwrap();
        assert_eq!((release.installed.as_str(), release.behind), ("0.74.0", true));
        assert_eq!(release.offer.as_ref().unwrap().installed_with.as_deref(), Some("npm"));
        let outcome = run("gemini", |line| println!("  {line}")).unwrap();
        println!("{outcome:?}");
        assert!(outcome.ok);
        assert_eq!(outcome.version.as_deref(), Some(release.latest.as_str()));
        assert!(!check(false).into_iter().find(|release| release.harness == "gemini").unwrap().behind);
    }
}
