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

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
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

/// Where an agent publishes what its update installs. A package manager's
/// update installs the very package and tag compared here ([`plan`]).
fn source(harness: &str, installed: &str, by: &By) -> Option<Source> {
    source_on(harness, installed, by, harness == "claude" && claude_is_on_stable(by))
}

fn source_on(harness: &str, installed: &str, by: &By, stable: bool) -> Option<Source> {
    if let By::Package { package, .. } = by {
        return Some(Source::Npm(package, if stable { "stable" } else { "latest" }));
    }
    match harness {
        "cursor" => Some(Source::AcpRegistry("cursor")),
        "antigravity" => Some(Source::Antigravity),
        "goose" => Some(Source::Github("aaif-goose/goose")),
        // Its own updater stays on the major version it is.
        "opencode" if core(installed).is_some_and(|version| version[0] >= 2) => Some(Source::Npm("@opencode/cli", "latest")),
        // Before 2.0.0 it is another program, which Kimi Code replaces.
        "kimi" if core(installed).is_none_or(|version| version[0] < 2) => None,
        _ => Some(Source::Npm(npm_packages(harness).first()?, if stable { "stable" } else { "latest" })),
    }
}

/// The npm packages each agent's vendor publishes, the usual one first.
/// Checked one by one: see the module's first rule.
fn npm_packages(harness: &str) -> &'static [&'static str] {
    match harness {
        "claude" => &["@anthropic-ai/claude-code"],
        "codex" => &["@openai/codex"],
        // Version 1 and version 2 are two packages.
        "opencode" => &["opencode-ai", "@opencode/cli"],
        "gemini" => &["@google/gemini-cli"],
        "copilot" => &["@github/copilot"],
        "grok" => &["@xai-official/grok"],
        "pi" => &["@earendil-works/pi-coding-agent"],
        "omp" => &["@oh-my-pi/pi-coding-agent"],
        "kimi" => &["@moonshot-ai/kimi-code"],
        "kilo" => &["@kilocode/cli"],
        "qwen" => &["@qwen-code/qwen-code"],
        "droid" => &["@factory/cli"],
        "auggie" => &["@augmentcode/auggie"],
        "cline" => &["cline"],
        "mimo" => &["@mimo-ai/cli"],
        "codebuddy" => &["@tencent-ai/codebuddy-code"],
        _ => &[],
    }
}

/// Claude Code updates along the channel its settings name, and Homebrew's
/// plain `claude-code` cask follows the stable one.
fn claude_is_on_stable(by: &By) -> bool {
    if let By::Homebrew { keg, .. } = by {
        return keg == "claude-code";
    }
    dirs::home_dir()
        .and_then(|home| std::fs::read(home.join(".claude/settings.json")).ok())
        .is_some_and(|settings| follows_stable(&settings))
}

fn follows_stable(settings: &[u8]) -> bool {
    serde_json::from_slice::<Value>(settings).is_ok_and(|settings| settings["autoUpdatesChannel"] == "stable")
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
    /// The agent's own installer.
    Itself,
    /// `package`, installed globally by `manager`, whose home or prefix is `root`.
    Package { manager: Manager, root: PathBuf, package: &'static str },
    Homebrew { keg: String, cask: bool },
    /// A copy of the person's own, the system's package manager, a version
    /// manager: only they know how it is updated.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Manager {
    Npm,
    Bun,
    Pnpm,
    Volta,
}

/// Where the agents' own installers put them, under the home directory: a
/// folder of theirs, or one program (with no `/` at the end) in a folder
/// everybody writes to. Read from the installers. A file anywhere else is not
/// taken for the agent's own: version managers' shims lie under home too.
fn own_places(harness: &str) -> &'static [&'static str] {
    match harness {
        "claude" => &[".local/share/claude/", ".local/bin/claude.exe"],
        "codex" => &[".codex/packages/", "AppData/Local/Programs/OpenAI/Codex/"],
        "opencode" => &[".opencode/bin/"],
        "antigravity" => &[".local/bin/agy", "AppData/Local/agy/bin/"],
        "cursor" => &[".local/share/cursor-agent/"],
        "grok" => &[".grok/bin/", ".grok/downloads/"],
        "kilo" => &[".kilo/bin/"],
        "copilot" => &[".local/bin/copilot"],
        "goose" => &[".local/bin/goose"],
        "omp" => &[".local/bin/omp"],
        _ => &[],
    }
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

/// Read who installed `program` from where the file behind it is.
fn installed_by(harness: &str, program: &Path, home: &Path) -> By {
    let real = std::fs::canonicalize(program).unwrap_or_else(|_| program.to_path_buf());
    let path = slashes(&real);
    for (folder, cask) in [("/Cellar/", false), ("/Caskroom/", true)] {
        if let Some(keg) = path.split_once(folder).and_then(|(_, rest)| rest.split('/').next()) {
            return if kegs(harness).contains(&keg) { By::Homebrew { keg: keg.into(), cask } } else { By::Unknown };
        }
    }
    let packages = npm_packages(harness);
    // Volta starts everything through one program and keeps the packages apart.
    if let Some(root) = path.strip_suffix("/bin/volta-shim").or_else(|| path.strip_suffix("/bin/volta-shim.exe")) {
        let installed = packages.iter().find(|package| Path::new(root).join("tools/image/packages").join(package).is_dir());
        return installed.map_or(By::Unknown, |package| By::Package { manager: Manager::Volta, root: root.into(), package });
    }
    let launched = launched_by_script(&real);
    let path = launched.as_deref().unwrap_or(&path);
    for package in packages {
        if let Some((before, _)) = path.split_once(&format!("/node_modules/{package}/")) {
            return package_of(before, package);
        }
    }
    // On Windows npm puts a script beside its `node_modules`, named in a way only `cmd` can read.
    if cfg!(windows) {
        if let Some(folder) = program.parent() {
            if let Some(package) = packages.iter().find(|package| folder.join("node_modules").join(package).is_dir()) {
                return By::Package { manager: Manager::Npm, root: folder.into(), package };
            }
        }
    }
    let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.into());
    let Some(under) = path.strip_prefix(&slashes(&home)).and_then(|rest| rest.strip_prefix('/')) else { return By::Unknown };
    // In a shared folder a script is somebody's wrapper: these agents install a binary there.
    let own = own_places(harness).iter().any(|place| if place.ends_with('/') { under.starts_with(place) } else { under == *place && !is_script(&real) });
    if own { By::Itself } else { By::Unknown }
}

/// Which package manager keeps `package` in `<before>/node_modules`.
fn package_of(before: &str, package: &'static str) -> By {
    let found = |manager, root: &str| By::Package { manager, root: root.into(), package };
    if let Some(root) = before.strip_suffix("/install/global") {
        return found(Manager::Bun, root);
    }
    // `<home>/global/5/node_modules`, or the package's own folder in its `.pnpm`.
    if let Some((root, rest)) = before.split_once("/global/") {
        if rest.contains("/.pnpm/") || root.ends_with("/pnpm") {
            return found(Manager::Pnpm, root);
        }
    }
    match before.strip_suffix("/lib") {
        // mise's own npm backend, one folder for each version: mise updates it.
        Some(prefix) if !prefix.contains("/mise/installs/npm-") => found(Manager::Npm, prefix),
        _ => By::Unknown,
    }
}

/// The path with `/` between its parts, on Windows too and without the `\\?\`
/// a canonical path starts with there.
fn slashes(path: &Path) -> String {
    let path = path.to_string_lossy();
    path.strip_prefix(r"\\?\").unwrap_or(&path).replace('\\', "/")
}

fn is_script(file: &Path) -> bool {
    use std::io::Read;
    let mut start = [0; 2];
    std::fs::File::open(file).and_then(|mut file| file.read_exact(&mut start)).is_ok() && &start == b"#!"
}

/// The file a package manager's launcher script starts. pnpm writes a script
/// instead of a link: `exec node "$basedir/global/5/…/bin/codex.js" "$@"`, and
/// for Windows the same with `%~dp0`. `None` for any other file.
fn launched_by_script(file: &Path) -> Option<String> {
    let small = std::fs::metadata(file).is_ok_and(|meta| meta.len() <= 16 * 1024);
    if !small || !(is_script(file) || file.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("cmd"))) {
        return None;
    }
    let text = std::fs::read_to_string(file).ok()?.replace('\\', "/");
    let target = text.split('"').filter_map(|word| word.strip_prefix("$basedir/").or_else(|| word.strip_prefix("%~dp0/"))).find(|word| word.contains("/node_modules/"))?;
    Some(format!("{}/{target}", slashes(file.parent()?)))
}

/// The arguments of the updater of an agent its own installer installed.
fn own_updater(harness: &str, installed: &str) -> Option<&'static [&'static str]> {
    Some(match harness {
        // Before it, `codex update` was a prompt.
        "codex" if core(installed).is_none_or(|version| version < [0, 126, 0]) => return None,
        "claude" | "codex" | "copilot" | "cursor" | "antigravity" | "grok" | "goose" | "omp" => &["update"],
        "opencode" | "kilo" => &["upgrade"],
        _ => return None,
    })
}

/// One way to update one install.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Plan {
    action: Action,
    /// The program and its arguments.
    words: Vec<String>,
    /// What a package manager needs to find its own folders when no shell set it.
    env: Vec<(&'static str, PathBuf)>,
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
    plan_on(harness, program, installed, by, harness == "claude" && claude_is_on_stable(by))
}

fn plan_on(harness: &str, program: &Path, installed: &str, by: &By, stable: bool) -> Option<Plan> {
    let tool = |name: &str| crate::binpath::resolve(name).map(|path| path.to_string_lossy().into_owned());
    Some(match by {
        By::Itself => {
            let mut words = vec![program.to_string_lossy().into_owned()];
            words.extend(own_updater(harness, installed)?.iter().map(|word| word.to_string()));
            Plan { action: Action::Run, words, env: Vec::new(), installed_with: None, in_place: false }
        }
        By::Package { manager, root, package } => {
            // What was compared is what is installed: the same package, the same tag.
            let Source::Npm(_, tag) = source_on(harness, installed, by, stable)? else { return None };
            let wanted = format!("{package}@{tag}");
            let (name, words, env) = match manager {
                Manager::Npm => return npm_plan(root, wanted),
                Manager::Bun => ("Bun", vec![tool("bun")?, "add".into(), "-g".into(), wanted], ("BUN_INSTALL", root.clone())),
                Manager::Pnpm => ("pnpm", vec![tool("pnpm")?, "add".into(), "-g".into(), wanted], ("PNPM_HOME", root.clone())),
                Manager::Volta => ("Volta", vec![tool("volta")?, "install".into(), wanted], ("VOLTA_HOME", root.clone())),
            };
            Plan { action: Action::Run, words, env: vec![env], installed_with: Some(name), in_place: true }
        }
        By::Homebrew { keg, cask } => {
            let mut words = vec![tool("brew")?, "upgrade".into()];
            if *cask {
                words.push("--cask".into());
            }
            words.push(keg.clone());
            Plan { action: Action::Terminal, words, env: Vec::new(), installed_with: Some("Homebrew"), in_place: false }
        }
        By::Unknown => return None,
    })
}

fn npm_plan(prefix: &Path, wanted: String) -> Option<Plan> {
    // The npm beside this install, not whichever Node version is first on the PATH.
    let beside = if cfg!(windows) { prefix.join("npm.cmd") } else { prefix.join("bin/npm") };
    let npm = if beside.exists() { beside } else { crate::binpath::resolve("npm")? };
    let words = vec![npm.to_string_lossy().into_owned(), "install".into(), "-g".into(), "--prefix".into(), prefix.to_string_lossy().into_owned(), wanted];
    let folder = if cfg!(windows) { prefix.join("node_modules") } else { prefix.join("lib/node_modules") };
    if writable(&folder) {
        return Some(Plan { action: Action::Run, words, env: Vec::new(), installed_with: Some("npm"), in_place: true });
    }
    // Owned by root: only `sudo` can write it, and it asks for a password.
    let words = std::iter::once("sudo".to_string()).chain(words).collect();
    cfg!(unix).then_some(Plan { action: Action::Terminal, words, env: Vec::new(), installed_with: Some("npm"), in_place: true })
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
    let version = super::readiness::installed_version(&program)?;
    let by = installed_by(harness, &program, &dirs::home_dir()?);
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

/// What an update set out to do.
#[derive(Clone)]
struct Attempt {
    program: PathBuf,
    before: String,
    latest: Option<String>,
    plan: Plan,
}

/// Failed updates, by agent. One can leave the agent unable to start: then
/// nothing on disk says any more how it was installed, and trying again
/// repeats the same attempt.
static FAILED: Mutex<BTreeMap<String, Attempt>> = Mutex::new(BTreeMap::new());

/// Update `harness` and read its version again. One at a time: two npm
/// installs into one prefix undo each other. `progress` hears the updater's
/// last line as it changes.
pub fn run(harness: &str, progress: impl FnMut(&str)) -> Result<Outcome> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    crate::data_privacy::require_network()?;
    let name = super::display_name(harness);
    let failed = || FAILED.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = match install_of(harness) {
        Some(install) => {
            let latest = source(harness, &install.version, &install.by).and_then(|source| latest(source, false));
            // Another window updated it, or the person did.
            if latest.as_deref().is_some_and(|latest| !is_behind(harness, &install.version, latest)) {
                failed().remove(harness);
                return Ok(Outcome { ok: true, version: Some(install.version), reason: None, output: String::new() });
            }
            let plan = plan(harness, &install.program, &install.version, &install.by).filter(|plan| plan.action == Action::Run);
            let Some(plan) = plan else { bail!("{name} cannot be updated from here.") };
            Attempt { program: install.program, before: install.version, latest, plan }
        }
        None => failed().get(harness).cloned().with_context(|| format!("{name} does not start, so its version is not known. Install it again."))?,
    };
    let ended = execute(&attempt.plan, progress)?;
    // It may have moved: what a new tab finds now is what counts.
    if let Some(binary) = super::binary_of(harness) {
        crate::binpath::invalidate_binary(binary);
    }
    super::readiness::forget_version(&attempt.program);
    // The first start of a new program can miss the deadline: the system checks it before it runs.
    let after = (0..3).find_map(|_| install_of(harness)).map(|install| install.version);
    let outcome = judge(harness, &attempt.before, after, attempt.latest.as_deref(), &ended);
    if outcome.ok {
        failed().remove(harness);
    } else {
        failed().insert(harness.to_owned(), attempt);
    }
    Ok(outcome)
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
    execute_within(&plan.words, &plan.env, quiet, LONGEST, progress)
}

fn execute_within(words: &[String], env: &[(&'static str, PathBuf)], quiet: Duration, longest: Duration, mut progress: impl FnMut(&str)) -> Result<Ended> {
    let file = tempfile::Builder::new().prefix("terminalx-agent-update-").suffix(".log").tempfile()?;
    let (program, args) = words.split_first().context("nothing to run")?;
    let mut command = crate::binpath::command_for(program);
    command
        .args(args)
        .current_dir(dirs::home_dir().context("no home directory")?)
        .env("PATH", path_with(env))
        .envs(env.iter().map(|(name, value)| (name, value)))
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

/// The login shell's PATH, after the folders a package manager puts programs
/// in: pnpm refuses to install globally when its own is not there.
fn path_with(env: &[(&'static str, PathBuf)]) -> std::ffi::OsString {
    let login = std::ffi::OsString::from(crate::binpath::login_path());
    let own = env.iter().flat_map(|(_, root)| [root.clone(), root.join("bin")]);
    std::env::join_paths(own.chain(std::env::split_paths(&login))).unwrap_or(login)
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

    /// The launcher pnpm 10.33 writes for `pnpm add -g @openai/codex`.
    #[cfg(unix)]
    const PNPM_LAUNCHER: &str = r#"#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\,/,g')")
if [ -z "$NODE_PATH" ]; then
  export NODE_PATH="/home/me/pnpm/global/5/.pnpm/@openai+codex@0.176.0/node_modules/@openai/codex/node_modules"
fi
if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/global/5/.pnpm/@openai+codex@0.176.0/node_modules/@openai/codex/bin/codex.js" "$@"
else
  exec node  "$basedir/global/5/.pnpm/@openai+codex@0.176.0/node_modules/@openai/codex/bin/codex.js" "$@"
fi
"#;

    #[cfg(unix)]
    fn package(manager: Manager, root: PathBuf, package: &'static str) -> By {
        By::Package { manager, root, package }
    }

    #[cfg(unix)]
    #[test]
    fn the_real_file_says_who_installed_an_agent() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let home = root.join("home");
        let binary = |path: PathBuf| {
            std::fs::write(file(path.clone()), b"\x7fELF").unwrap();
            path
        };
        let link = |name: &str, target: PathBuf| {
            let link = root.join("bin").join(name);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            let _ = std::fs::remove_file(&link);
            std::os::unix::fs::symlink(target, &link).unwrap();
            link
        };
        let by = |harness: &str, target: PathBuf| installed_by(harness, &link(harness, file(target)), &home);

        let prefix = home.join(".nvm/versions/node/v24.0.0");
        assert_eq!(by("codex", prefix.join("lib/node_modules/@openai/codex/bin/codex.js")), package(Manager::Npm, prefix.clone(), "@openai/codex"));
        assert_eq!(by("opencode", prefix.join("lib/node_modules/opencode-ai/bin/opencode")), package(Manager::Npm, prefix.clone(), "opencode-ai"));
        assert_eq!(by("opencode", prefix.join("lib/node_modules/@opencode/cli/bin/opencode.exe")), package(Manager::Npm, prefix, "@opencode/cli"));
        assert_eq!(by("codex", home.join(".bun/install/global/node_modules/@openai/codex/bin/codex.js")), package(Manager::Bun, home.join(".bun"), "@openai/codex"));
        assert_eq!(by("codex", root.join("opt/Caskroom/codex/0.176.0/codex")), By::Homebrew { keg: "codex".into(), cask: true });
        assert_eq!(by("gemini", root.join("opt/Cellar/gemini-cli/0.74.0/libexec/lib/node_modules/@google/gemini-cli/gemini.js")), By::Homebrew { keg: "gemini-cli".into(), cask: false });

        // pnpm's launcher is a script, in whatever folder is its home.
        for pnpm in [home.join("Library/pnpm"), home.join("tools/packages")] {
            let launcher = file(pnpm.join("codex"));
            std::fs::write(&launcher, PNPM_LAUNCHER).unwrap();
            assert_eq!(installed_by("codex", &launcher, &home), package(Manager::Pnpm, pnpm, "@openai/codex"));
        }

        // Volta has one program for all, and the packages in folders of their own.
        let volta = home.join(".volta");
        assert_eq!(by("codex", volta.join("bin/volta-shim")), By::Unknown);
        std::fs::create_dir_all(volta.join("tools/image/packages/@openai/codex")).unwrap();
        assert_eq!(by("codex", volta.join("bin/volta-shim")), package(Manager::Volta, volta, "@openai/codex"));

        // The agents' own installers.
        for (harness, place) in [
            ("claude", ".local/share/claude/versions/2.1.341"),
            ("codex", ".codex/packages/standalone/releases/0.176.0/codex"),
            ("cursor", ".local/share/cursor-agent/versions/2026.12.10-bbb5732/cursor-agent"),
            ("opencode", ".opencode/bin/opencode"),
            ("grok", ".grok/downloads/grok-1.0.120"),
        ] {
            assert_eq!(by(harness, home.join(place)), By::Itself, "{harness}");
        }
        assert_eq!(installed_by("goose", &binary(home.join(".local/bin/goose")), &home), By::Itself);
    }

    /// Everything else under the home directory belongs to somebody, but not to the agent's installer.
    #[cfg(unix)]
    #[test]
    fn a_shim_a_wrapper_and_a_build_are_not_the_agents_own_install() {
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let by = |harness: &str, path: &str, text: &str| {
            let path = file(home.join(path));
            std::fs::write(&path, text).unwrap();
            installed_by(harness, &path, &home)
        };
        // mise links its shims to itself and keeps each version apart; asdf writes scripts.
        assert_eq!(by("codex", ".local/share/mise/bin/mise", "\x7fELF"), By::Unknown);
        assert_eq!(by("codex", ".local/share/mise/installs/codex/0.176.0/codex", "\x7fELF"), By::Unknown);
        assert_eq!(by("codex", ".local/share/mise/installs/npm-openai-codex/0.176.0/lib/node_modules/@openai/codex/bin/codex.js", "#!/usr/bin/env node"), By::Unknown);
        assert_eq!(by("codex", ".asdf/shims/codex", "#!/usr/bin/env bash\n# asdf-plugin: nodejs 24.0.0\nexec asdf exec \"codex\" \"$@\"\n"), By::Unknown);
        // A wrapper where the installer would put the program, a dependency, a build.
        assert_eq!(by("goose", ".local/bin/goose", "#!/bin/sh\nexec /opt/goose \"$@\"\n"), By::Unknown);
        assert_eq!(by("codex", "code/app/node_modules/@openai/codex/bin/codex.js", ""), By::Unknown);
        assert_eq!(by("codex", "code/app/node_modules/.pnpm/@openai+codex@0.176.0/node_modules/@openai/codex/bin/codex.js", ""), By::Unknown);
        assert_eq!(by("codex", "code/codex/target/debug/codex", "\x7fELF"), By::Unknown);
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

        let by_npm = plan("codex", program, "0.176.0", &package(Manager::Npm, prefix.clone(), "@openai/codex")).unwrap();
        assert_eq!(by_npm.words[0], npm.to_string_lossy(), "the npm beside the install");
        assert_eq!(by_npm.words[1..], ["install", "-g", "--prefix", prefix.to_str().unwrap(), "@openai/codex@latest"]);
        assert!(by_npm.in_place && by_npm.action == Action::Run);

        // OpenCode's second version is a package of its own.
        let two = plan("opencode", program, "2.6.0", &package(Manager::Npm, prefix, "@opencode/cli")).unwrap();
        assert_eq!(two.words.last().unwrap(), "@opencode/cli@latest");

        assert_eq!(plan("codex", program, "0.100.0", &By::Itself), None, "`codex update` was a prompt then");
        assert_eq!(plan("gemini", program, "0.74.0", &By::Itself), None);
        assert_eq!(plan("codex", program, "0.176.0", &By::Unknown), None);
    }

    /// Someone on Claude Code's stable channel is offered the stable release, so that is what is installed.
    #[cfg(unix)]
    #[test]
    fn the_release_that_was_offered_is_the_one_installed() {
        let dir = tempfile::tempdir().unwrap();
        file(dir.path().join("bin/npm"));
        std::fs::create_dir_all(dir.path().join("lib/node_modules")).unwrap();
        let by = package(Manager::Npm, dir.path().into(), "@anthropic-ai/claude-code");
        for (channel, tag) in [("stable", "stable"), ("latest", "latest")] {
            let settings = serde_json::json!({ "autoUpdatesChannel": channel }).to_string();
            let stable = follows_stable(settings.as_bytes());
            assert_eq!(source_on("claude", "2.1.341", &by, stable), Some(Source::Npm("@anthropic-ai/claude-code", tag)));
            let plan = plan_on("claude", Path::new("/bin/claude"), "2.1.341", &by, stable).unwrap();
            assert_eq!(plan.words.last().unwrap(), &format!("@anthropic-ai/claude-code@{tag}"));
        }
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
        let plan = plan("codex", Path::new("/usr/local/bin/codex"), "0.176.0", &package(Manager::Npm, dir.path().into(), "@openai/codex")).unwrap();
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
        let ended = execute_within(&sh("printf '\\033[32mDownloading\\033[0m\\n'; sleep 0.6; printf '10%%\\r100%%\\n'; echo oops >&2; exit 3"), &[], long, long, |line| heard.push(line.to_owned())).unwrap();
        assert!(!ended.success && ended.stopped.is_none());
        assert_eq!(ended.output, "Downloading\n100%\noops");
        assert_eq!(heard.first().map(String::as_str), Some("Downloading"));

        let started = Instant::now();
        let hung = execute_within(&sh("echo 'Continue? [y/N]'; sleep 30"), &[], Duration::from_millis(500), long, |_| {}).unwrap();
        assert!(hung.stopped.is_some() && !hung.success);
        assert!(started.elapsed() < Duration::from_secs(10));
        // Nothing answers it: a question reads the end of its input.
        assert_eq!(execute_within(&sh("read answer || echo none"), &[], long, long, |_| {}).unwrap().output, "none");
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
        let install = std::process::Command::new(npm).args(["install", "-g", "--prefix"]).arg(&prefix).arg("@google/gemini-cli@0.74.0").env("PATH", crate::binpath::login_path()).output().unwrap();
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

    /// The same with pnpm's and Bun's own global folders, as they lay them out.
    #[cfg(unix)]
    #[test]
    #[ignore = "installs a real package with pnpm and Bun"]
    fn live_pnpm_and_bun_update_what_they_installed() {
        let _home = crate::store::temp_home();
        for (manager, variable, folder) in [("pnpm", "PNPM_HOME", ""), ("bun", "BUN_INSTALL", "bin")] {
            let dir = tempfile::tempdir().unwrap();
            let root = std::fs::canonicalize(dir.path()).unwrap().join(manager);
            std::fs::create_dir_all(&root).unwrap();
            let env = [(variable, root.clone())];
            let old = std::process::Command::new(crate::binpath::resolve(manager).unwrap()).args(["add", "-g", "@openai/codex@0.176.0"]).env("PATH", path_with(&env)).env(variable, &root).output().unwrap();
            assert!(old.status.success(), "{}{}", String::from_utf8_lossy(&old.stdout), String::from_utf8_lossy(&old.stderr));
            crate::harness::executables::set("codex", root.join(folder).join("codex").to_str()).unwrap();
            let release = release_of("codex", "Codex", true).unwrap();
            println!("{release:?}");
            assert_eq!((release.installed.as_str(), release.offer.as_ref().unwrap().in_place), ("0.176.0", true));
            let outcome = run("codex", |line| println!("  {line}")).unwrap();
            println!("{outcome:?}");
            assert_eq!(outcome.version.as_deref(), Some(release.latest.as_str()));
        }
    }

    /// An update that leaves the agent unable to start can be tried again, though nothing says any more who installed it.
    #[cfg(unix)]
    #[test]
    fn a_failed_update_that_broke_the_agent_is_repeated() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let program = file(dir.path().join("codex"));
        std::fs::write(&program, "#!/bin/sh\necho 0.176.0\n").unwrap();
        crate::harness::executables::set("codex", program.to_str()).unwrap();
        std::fs::remove_file(&program).unwrap();
        FAILED.lock().unwrap().remove("codex");
        assert!(run("codex", |_| {}).unwrap_err().to_string().contains("Install it again"));

        let script = format!("printf '#!/bin/sh\\necho 99.0.0\\n' > '{0}' && chmod +x '{0}'", program.display());
        let plan = Plan { action: Action::Run, words: vec!["/bin/sh".into(), "-c".into(), script], env: Vec::new(), installed_with: Some("npm"), in_place: true };
        FAILED.lock().unwrap().insert("codex".into(), Attempt { program, before: "0.176.0".into(), latest: Some("99.0.0".into()), plan });
        let outcome = run("codex", |_| {}).unwrap();
        assert_eq!((outcome.ok, outcome.version.as_deref()), (true, Some("99.0.0")), "{outcome:?}");
        assert!(!FAILED.lock().unwrap().contains_key("codex"));
    }
}
