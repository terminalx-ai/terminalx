//! Finding agent binaries.
//!
//! A bundled `.app` launched from Finder inherits launchd's `PATH`
//! (`/usr/bin:/bin:/usr/sbin:/sbin`), which holds none of the tools a developer
//! installs. Resolution escalates by cost: the inherited PATH, then the usual
//! install directories, then `$SHELL -lc 'command -v <name>'` — `-l` matters,
//! because zsh reads `.zshrc` only without it and misses `PATH` exported from
//! `.zprofile`. A hit is cached for the life of the process; a miss is looked
//! for again, in the directories only, once it is a moment old, so a CLI
//! installed while the app or runtime runs is found without a restart (#496).

use std::collections::HashMap;
use std::path::PathBuf;
#[cfg(unix)]
use std::path::Path;
#[cfg(unix)]
use std::process::Command;
#[cfg(unix)]
use std::sync::{Arc, RwLock};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How long a miss is believed before the directories are looked through
/// again. Every agent check resolves every CLI, so this bounds the cost.
const MISS_RECHECK: Duration = Duration::from_secs(2);

/// How long `$SHELL -lc` may take to report `PATH` before falling back to the
/// inherited `PATH` and [`known_dirs`]. A heavy `.zshrc` (nvm, conda) finishes
/// within a second or two; a hung or interactive startup script must never
/// wedge app boot.
#[cfg(unix)]
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(4);

/// How long a freshly read login-shell `PATH` is treated as current by
/// [`refresh_login_path`] when `force` is `false`. Prevents back-to-back
/// `$SHELL -lc` spawns right after [`warm_async`] or another recent read.
/// Explicit Re-check passes `force = true` to bypass this window.
#[cfg(unix)]
const LOGIN_PATH_FRESHNESS: Duration = Duration::from_secs(15);

/// Non-duplicate-prone binaries pre-resolved by [`warm_async`] in one pass:
/// `git` plus the remaining built-in harness CLIs so boot `list_harnesses`
/// hits the warm cache without scanning PATH directories on the IPC call.
const WARM_SINGLE_BINARIES: &[&str] = &[
    "git",
    "opencode",
    "cursor-agent",
    "pi",
    "omp",
    "grok",
    "gemini",
    "copilot",
    "kiro-cli",
    "hermes",
    "goose",
    "cline",
    "devin",
    "kimi",
    "kilo",
    "qwen",
    "droid",
    "auggie",
    "mimo",
    "codebuddy",
    "dsh",
    "fx",
];

#[derive(Clone)]
enum Lookup {
    Found(PathBuf),
    /// Not found, as of this instant.
    Missing(Instant),
}

fn cache() -> &'static Mutex<HashMap<String, Lookup>> {
    static C: OnceLock<Mutex<HashMap<String, Lookup>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn home() -> Option<PathBuf> {
    dirs::home_dir()
}

/// Directories where CLIs commonly land, in priority order.
pub fn known_dirs() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(h) = home() {
        for rel in [
            ".local/bin",
            ".claude/local",
            ".local/share/claude",
            ".bun/bin",
            ".npm-global/bin",
            ".cargo/bin",
            ".opencode/bin",
            ".grok/bin",
            ".pi/bin",
            "n/bin",
            ".volta/bin",
            ".fnm/aliases/default/bin",
        ] {
            v.push(h.join(rel));
        }
        // nvm keeps one bin dir per node version; take them all, newest first.
        let nvm = h.join(".nvm/versions/node");
        if let Ok(rd) = std::fs::read_dir(&nvm) {
            let mut vers: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            // By number: as text, v9 would come before v24 and v18.8 before v18.20.
            vers.sort_by_key(|dir| std::cmp::Reverse(dir.file_name().and_then(|name| release_numbers(name.to_string_lossy().trim_start_matches('v')))));
            v.extend(vers.into_iter().map(|dir| dir.join("bin")));
        }
    }
    #[cfg(unix)]
    for p in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/snap/bin"] {
        v.push(PathBuf::from(p));
    }
    #[cfg(windows)]
    v.extend(windows_dirs());
    for extra in &crate::store::settings::load_arc().extra_bin_dirs {
        v.push(PathBuf::from(extra));
    }
    v
}

/// `2.1.358` → `[2, 1, 358]`. `None` for anything that is not a plain release:
/// a pre-release is never preferred over what the person's PATH has.
fn release_numbers(version: &str) -> Option<Vec<u64>> {
    version.split('.').map(|part| part.parse().ok()).collect()
}

/// The agents people commonly have installed more than once: an npm copy left
/// under an old Node beside the vendor's own installer, say.
#[cfg(unix)]
const OFTEN_INSTALLED_TWICE: &[&str] = &["claude", "codex", "agy"];

/// How long each install may take to say its version.
#[cfg(unix)]
const INSTALL_VERSION_TIMEOUT: Duration = Duration::from_secs(4);

/// The install of an agent to run, when there are several. The directories
/// are searched in our order, not in the order of the person's interactive
/// shell, so the first hit can be a copy they stopped using long ago: their
/// terminal runs the current one while the app lists last season's models.
/// The newest release wins. The first hit stays when it does not say a plain
/// version (a wrapper or a development build), and on a tie.
#[cfg(unix)]
fn newest_install(installs: Vec<PathBuf>, version_of: impl Fn(&Path) -> Option<String> + Sync) -> Option<PathBuf> {
    if installs.len() < 2 {
        return installs.into_iter().next();
    }
    let versions: Vec<Option<Vec<u64>>> = std::thread::scope(|scope| {
        let version_of = &version_of;
        let asked: Vec<_> = installs.iter().map(|path| scope.spawn(move || version_of(path).as_deref().and_then(release_numbers))).collect();
        asked.into_iter().map(|answer| answer.join().ok().flatten()).collect()
    });
    let mut best = 0;
    if versions[0].is_some() {
        for (at, version) in versions.iter().enumerate() {
            if *version > versions[best] {
                best = at;
            }
        }
    }
    installs.into_iter().nth(best)
}

/// Every install of `name` in `dirs`, in their order. Two names for one file
/// count once. A relative directory is passed over: it is read against the
/// current folder, where a project could put a program that says it is newer.
#[cfg(unix)]
fn installs_in(name: &str, dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen = std::collections::HashSet::new();
    dirs.iter()
        .map(|dir| dir.join(name))
        .filter(|path| path.is_absolute() && is_executable(path) && seen.insert(path.canonicalize().unwrap_or_else(|_| path.clone())))
        .collect()
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

static PRIORITY_DIR: OnceLock<String> = OnceLock::new();

/// One reading of the login-shell `PATH`: the joined string handed to child
/// processes and its pre-split directories, so [`scan`] never re-splits it.
#[cfg(unix)]
struct LoginPath {
    joined: String,
    dirs: Vec<PathBuf>,
    /// When the shell read began: a Re-check requested later needs a newer read.
    read_at: Instant,
}

/// The current [`LoginPath`]. Read on first use and kept, so normal lookups
/// never spawn a shell; [`refresh_login_path`] replaces it when the person
/// asks for a Re-check, so a directory added to their shell `PATH` after
/// launch is searched without a restart.
#[cfg(unix)]
static LOGIN_PATH: RwLock<Option<Arc<LoginPath>>> = RwLock::new(None);
/// Serializes login-shell reads so a burst of first uses or Re-checks runs
/// one `$SHELL -lc`, not one per caller.
#[cfg(unix)]
static LOGIN_PATH_READ: Mutex<()> = Mutex::new(());
/// Test-only stand-in for `$SHELL`, so a test can change what the login shell
/// reports without touching the process environment other tests share.
#[cfg(all(unix, test))]
static TEST_LOGIN_SHELL: Mutex<Option<PathBuf>> = Mutex::new(None);
/// Test-only override for [`LOGIN_SHELL_TIMEOUT`], so timeout tests do not
/// have to wait several seconds.
#[cfg(all(unix, test))]
static TEST_LOGIN_SHELL_TIMEOUT: Mutex<Option<Duration>> = Mutex::new(None);
static WARM_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Single-flight gate for cold per-binary probes so concurrent boot callers
/// (`warm_async`, model pre-warm, and `list_harnesses`) share one directory
/// scan and `--version` probe per binary instead of duplicating subprocesses.
struct InFlight {
    active: Mutex<std::collections::HashSet<String>>,
    ready: std::sync::Condvar,
}

fn in_flight() -> &'static InFlight {
    static F: OnceLock<InFlight> = OnceLock::new();
    F.get_or_init(|| InFlight {
        active: Mutex::new(std::collections::HashSet::new()),
        ready: std::sync::Condvar::new(),
    })
}

/// Pre-warm [`login_path`] and pre-resolve frequently used CLI binaries on a
/// background thread so the first session creation or agent boot never blocks
/// waiting for a cold login shell (`$SHELL -lc`).
pub fn warm_async() {
    if WARM_STARTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("tx-binpath-warm".into())
        .spawn(warm_sync);
}

/// Whether a program was chosen for `bin` in Settings. It is used as it is: no other install is looked for, or run to
/// hear its version.
fn is_chosen(bin: &str) -> bool {
    crate::harness::executables::chosen_for_binary(bin).is_some()
}

#[cfg(unix)]
fn warm_sync() {
    let login = current_login_path();
    let existing_dirs: Vec<PathBuf> = login
        .dirs
        .iter()
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .cloned()
        .collect();
    let extra_dirs: Vec<PathBuf> = crate::store::settings::load_arc()
        .extra_bin_dirs
        .iter()
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .collect();
    let now = Instant::now();
    std::thread::scope(|scope| {
        for &bin in OFTEN_INSTALLED_TWICE.iter().filter(|bin| !is_chosen(bin)) {
            let existing_dirs = &existing_dirs;
            let extra_dirs = &extra_dirs;
            scope.spawn(move || {
                let _ = resolve_at_with(bin, now, || {
                    resolve_uncached_in(bin, existing_dirs, extra_dirs)
                });
            });
        }
        for &bin in WARM_SINGLE_BINARIES.iter().filter(|bin| !is_chosen(bin)) {
            let _ = resolve_at_with(bin, now, || {
                resolve_uncached_in(bin, &existing_dirs, &extra_dirs)
            });
        }
    });
}

#[cfg(windows)]
fn warm_sync() {
    let path = login_path();
    let search = std::ffi::OsStr::new(&path);
    let now = Instant::now();
    for &bin in ["claude", "codex", "agy"].iter().chain(WARM_SINGLE_BINARIES.iter()).filter(|bin| !is_chosen(bin)) {
        let _ = resolve_at_with(bin, now, || resolve_in(bin, search));
    }
}

/// Concurrently resolve any uncached binaries in [`OFTEN_INSTALLED_TWICE`] so
/// multiple `--version` probes run in parallel rather than serially. Returns
/// immediately without spawning threads when all entries are already warm.
#[cfg(unix)]
pub(crate) fn warm_duplicate_candidates() {
    let now = Instant::now();
    let wanted: Vec<&'static str> = OFTEN_INSTALLED_TWICE.iter().copied().filter(|bin| !is_chosen(bin)).collect();
    let pending: Vec<&'static str> = {
        let guard = cache().lock().unwrap_or_else(|e| e.into_inner());
        wanted
            .into_iter()
            .filter(|&bin| {
                let warm = match guard.get(bin) {
                    Some(Lookup::Found(_)) => true,
                    Some(Lookup::Missing(at)) => now.saturating_duration_since(*at) < MISS_RECHECK,
                    None => false,
                };
                !warm
            })
            .collect()
    };
    if pending.len() < 2 {
        return;
    }
    let login = current_login_path();
    let existing_dirs: Vec<PathBuf> = login
        .dirs
        .iter()
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .cloned()
        .collect();
    let extra_dirs: Vec<PathBuf> = crate::store::settings::load_arc()
        .extra_bin_dirs
        .iter()
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .collect();
    std::thread::scope(|scope| {
        for bin in pending {
            let existing_dirs = &existing_dirs;
            let extra_dirs = &extra_dirs;
            scope.spawn(move || {
                let _ = resolve_at_with(bin, now, || {
                    resolve_uncached_in(bin, existing_dirs, extra_dirs)
                });
            });
        }
    });
}

#[cfg(windows)]
pub(crate) fn warm_duplicate_candidates() {}

/// Put `dir` before every other directory in [`login_path`], so a shim in it
/// (the cloud workspace's `gh`, see `cloud_github`) wins over the real
/// binary. Only takes effect before `login_path` is first read; returns
/// whether it did.
pub fn set_priority_dir(dir: &std::path::Path) -> bool {
    !login_path_was_read() && PRIORITY_DIR.set(dir.to_string_lossy().into_owned()).is_ok()
}

/// The directory [`set_priority_dir`] put first, if any.
pub fn priority_dir() -> Option<&'static std::path::Path> {
    PRIORITY_DIR.get().map(std::path::Path::new)
}

#[cfg(unix)]
fn login_path_was_read() -> bool {
    LOGIN_PATH.read().unwrap_or_else(|e| e.into_inner()).is_some()
}

#[cfg(windows)]
fn login_path_was_read() -> bool {
    false
}

/// The user's login-shell `PATH`, read once and kept until a Re-check
/// ([`refresh_login_path`]). Everything the app spawns gets this so agents can
/// find `git`, `gh`, `node` and each other.
#[cfg(unix)]
pub fn login_path() -> String {
    current_login_path().joined.clone()
}

#[cfg(unix)]
fn current_login_path() -> Arc<LoginPath> {
    if let Some(current) = LOGIN_PATH.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return Arc::clone(current);
    }
    let _reading = LOGIN_PATH_READ.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(current) = LOGIN_PATH.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return Arc::clone(current);
    }
    let fresh = Arc::new(read_login_path());
    *LOGIN_PATH.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&fresh));
    fresh
}

/// Read the login shell's `PATH` again and replace the kept one.
///
/// When `force` is `false`, a reading younger than [`LOGIN_PATH_FRESHNESS`] is
/// reused so callers right after [`warm_async`] never spawn a duplicate
/// `$SHELL -lc`. When `force` is `true` (explicit user-triggered Re-check),
/// the freshness window is bypassed so a directory just added to shell startup
/// files is found without waiting. Concurrent callers share one read in either
/// mode.
#[cfg(unix)]
pub fn refresh_login_path(force: bool) {
    let requested = Instant::now();
    if !force
        && LOGIN_PATH
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|current| requested.saturating_duration_since(current.read_at) < LOGIN_PATH_FRESHNESS)
    {
        return;
    }
    let _reading = LOGIN_PATH_READ.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(current) = LOGIN_PATH.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let fresh = if force {
            current.read_at >= requested
        } else {
            requested.saturating_duration_since(current.read_at) < LOGIN_PATH_FRESHNESS
        };
        if fresh {
            return;
        }
    }
    let fresh = Arc::new(read_login_path());
    *LOGIN_PATH.write().unwrap_or_else(|e| e.into_inner()) = Some(fresh);
}

/// Windows builds its `PATH` fresh on every [`login_path`] call, so there is
/// nothing kept to refresh.
#[cfg(windows)]
pub fn refresh_login_path(_force: bool) {}

#[cfg(unix)]
fn login_shell() -> String {
    #[cfg(test)]
    if let Some(shell) = TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return shell.to_string_lossy().into_owned();
    }
    std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into())
}

#[cfg(unix)]
fn login_shell_timeout() -> Duration {
    #[cfg(test)]
    if let Some(timeout) = *TEST_LOGIN_SHELL_TIMEOUT.lock().unwrap_or_else(|e| e.into_inner()) {
        return timeout;
    }
    LOGIN_SHELL_TIMEOUT
}

#[cfg(unix)]
fn read_login_path() -> LoginPath {
    let started = Instant::now();
    let inherited = std::env::var("PATH").unwrap_or_default();
    let shell = login_shell();
    let timeout = login_shell_timeout();
    let mut command = Command::new(&shell);
    command.args(["-lc", "printf %s \"$PATH\""]);
    let from_shell = match crate::git::capture_within(command, timeout) {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
        Ok(_) => String::new(),
        Err(error) => {
            if error.kind() == std::io::ErrorKind::TimedOut {
                log::warn!(
                    "login shell {shell:?} timed out after {} ms reading PATH; falling back to inherited PATH and known directories",
                    timeout.as_millis()
                );
            }
            String::new()
        }
    };
    let mut seen = std::collections::HashSet::new();
    let mut parts: Vec<String> = Vec::new();
    let priority = PRIORITY_DIR.get().cloned();
    for dir in priority
        .into_iter()
        .chain(known_dirs().iter().map(|p| p.to_string_lossy().into_owned()))
        .chain(from_shell.split(':').map(String::from))
        .chain(inherited.split(':').map(String::from))
    {
        if dir.is_empty() || !seen.insert(dir.clone()) {
            continue;
        }
        parts.push(dir);
    }
    let dirs = parts.iter().map(PathBuf::from).collect();
    LoginPath { joined: parts.join(":"), dirs, read_at: started }
}

/// Absolute path of `name`, if it can be found. An agent CLI the person
/// chose a program for in Settings (PRO-157, `harness::executables`) is that
/// program, read fresh every time so a change applies to the next tab;
/// one that is gone is `None`, not the PATH's. Anything else: a hit is
/// cached; a miss is re-checked once it is [`MISS_RECHECK`] old, by the
/// cheap directory scan only, since the login shell already said no.
pub fn resolve(name: &str) -> Option<PathBuf> {
    if let Some(chosen) = crate::harness::executables::chosen_for_binary(name) {
        return chosen;
    }
    resolve_at(name, Instant::now())
}

/// [`resolve`] without the person's choice: what the PATH and the usual
/// install directories have. "Use system default" in Settings shows it.
pub fn resolve_system(name: &str) -> Option<PathBuf> {
    resolve_at(name, Instant::now())
}

/// A program TerminalX runs on a command's behalf, from a fixed list of
/// directories only: [`known_dirs`] then the system ones (PRO-330). Unlike
/// [`resolve`] it trusts nothing a shell said: not its `command -v`, not a
/// hit cached from one, and not the login shell's `PATH`, which the user's
/// startup files set. A name only those know is None, and the command asks.
#[cfg(unix)]
pub fn find(name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        return None;
    }
    known_dirs()
        .into_iter()
        .chain(["/usr/sbin", "/sbin"].map(PathBuf::from))
        .map(|dir| dir.join(name))
        .find(|path| path.is_absolute() && is_executable(path))
}

/// [`find`] on Windows: the same rule, from [`trusted_dirs`] only. Never the
/// PATH, a hit cached from it, or the current folder, any of which a
/// workspace or a shell's startup can reach.
#[cfg(windows)]
pub fn find(name: &str) -> Option<PathBuf> {
    find_in(name, &trusted_dirs())
}

/// The folders a program TerminalX runs on a command's behalf may come from
/// on Windows: [`known_dirs`], then the system's, then where Git for Windows,
/// WinGet, Scoop and Chocolatey put the programs they install.
#[cfg(windows)]
fn trusted_dirs() -> Vec<PathBuf> {
    let var = |name: &str| std::env::var_os(name).map(PathBuf::from);
    let mut dirs = known_dirs();
    dirs.push(system32_dir());
    // The folders `posix_sh` looks for Git in: `<base>\Git` or `<base>\Programs\Git`.
    for base in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"].into_iter().filter_map(var) {
        for git in [base.join("Git"), base.join("Programs").join("Git")] {
            dirs.push(git.join("cmd"));
            dirs.push(git.join("usr").join("bin"));
        }
    }
    dirs.extend(var("LOCALAPPDATA").map(|local| local.join("Microsoft").join("WinGet").join("Links")));
    dirs.extend(home().map(|home| home.join("scoop").join("shims")));
    dirs.extend(var("ProgramData").map(|data| data.join("chocolatey").join("bin")));
    dirs
}

/// The program `name` names in `dirs`, the first folder first. Only an `.exe`
/// or `.com` is a program here: a `.cmd` or `.bat` runs through `cmd.exe`,
/// which reads its arguments as its own syntax. A name holding a path, a
/// drive or a folder separator is not a program name, so it is never found.
#[cfg(windows)]
fn find_in(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if name.is_empty() || name.contains(['/', '\\', ':']) || name == "." || name == ".." {
        return None;
    }
    let runnable = |file: &str| std::path::Path::new(file).extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("com"));
    let files: Vec<String> = if runnable(name) { vec![name.to_string()] } else { vec![format!("{name}.exe"), format!("{name}.com")] };
    dirs.iter()
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| files.iter().map(move |file| dir.join(file)))
        .find(|path| path.is_file())
}

/// One of Windows' own programs (`cmd`, `clip`, `taskkill`, `powershell`),
/// from the system's System32 and its Windows PowerShell folder only. Never
/// [`known_dirs`] or any folder a user or a package manager can write to,
/// where a program of the same name would otherwise win.
#[cfg(windows)]
pub fn system_tool(name: &str) -> Option<PathBuf> {
    system_tool_in(name, &windows_dir())
}

/// The Windows folder as the system reports it (`GetSystemWindowsDirectoryW`),
/// never the `SystemRoot` variable, which whatever started the app can set.
#[cfg(windows)]
pub fn windows_dir() -> PathBuf {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
    let fallback = || PathBuf::from(r"C:\Windows");
    let mut buffer = vec![0u16; 260];
    loop {
        let capacity = u32::try_from(buffer.len()).unwrap_or(u32::MAX);
        // SAFETY: `buffer` is writable for `capacity` UTF-16 units.
        let written = unsafe { GetSystemWindowsDirectoryW(buffer.as_mut_ptr(), capacity) } as usize;
        if written == 0 {
            return fallback();
        }
        // Too small: `written` is the size needed, its terminating null included.
        if written >= buffer.len() {
            if written > 32_768 {
                return fallback();
            }
            buffer.resize(written, 0);
            continue;
        }
        buffer.truncate(written);
        let dir = PathBuf::from(std::ffi::OsString::from_wide(&buffer));
        return if dir.is_absolute() { dir } else { fallback() };
    }
}

/// The system's System32 folder ([`windows_dir`]).
#[cfg(windows)]
pub fn system32_dir() -> PathBuf {
    windows_dir().join("System32")
}

#[cfg(windows)]
fn system_tool_in(name: &str, root: &std::path::Path) -> Option<PathBuf> {
    let system32 = root.join("System32");
    let powershell = system32.join("WindowsPowerShell").join("v1.0");
    find_in(name, &[system32, powershell])
}

fn resolve_at(name: &str, now: Instant) -> Option<PathBuf> {
    resolve_at_with(name, now, || resolve_uncached(name))
}

fn resolve_at_with(name: &str, now: Instant, probe: impl FnOnce() -> Option<PathBuf>) -> Option<PathBuf> {
    let mut probe = Some(probe);
    loop {
        {
            let guard = cache().lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(name) {
                Some(Lookup::Found(path)) => return Some(path.clone()),
                Some(Lookup::Missing(at)) if now.saturating_duration_since(*at) < MISS_RECHECK => return None,
                _ => {}
            }
        }
        let inflight = in_flight();
        let mut active = inflight.active.lock().unwrap_or_else(|e| e.into_inner());
        if active.contains(name) {
            let _active = inflight.ready.wait(active).unwrap_or_else(|e| e.into_inner());
            continue;
        }
        {
            let guard = cache().lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(name) {
                Some(Lookup::Found(path)) => return Some(path.clone()),
                Some(Lookup::Missing(at)) if now.saturating_duration_since(*at) < MISS_RECHECK => return None,
                _ => {}
            }
        }
        active.insert(name.to_string());
        drop(active);

        struct FlightGuard<'a>(&'a str);
        impl Drop for FlightGuard<'_> {
            fn drop(&mut self) {
                let inflight = in_flight();
                inflight.active.lock().unwrap_or_else(|e| e.into_inner()).remove(self.0);
                inflight.ready.notify_all();
            }
        }
        let _flight = FlightGuard(name);

        let found = probe.take().expect("probe runs once")();
        let entry = found.clone().map_or(Lookup::Missing(now), Lookup::Found);
        cache().lock().unwrap_or_else(|e| e.into_inner()).insert(name.to_string(), entry);
        return found;
    }
}


/// Availability is user-controlled and can change while the app is open.
/// Settings' Re-check clears prior hits and misses before probing again.
pub fn invalidate() {
    cache().lock().unwrap().clear();
}

/// Drop a single binary's cached lookup without evicting unrelated binaries
/// (such as `git` or other harnesses).
pub fn invalidate_binary(name: &str) {
    cache().lock().unwrap().remove(name);
}

/// Refresh availability without wiping healthy cached hits: reads the login
/// shell's `PATH` again (so directories added after launch are searched),
/// clears cached misses so newly installed CLIs are picked up on the next
/// scan, and drops any previously found entry whose file disappeared on disk.
/// Runs a login shell: call it off the async runtime.
pub fn recheck_missing() {
    refresh_login_path(true);
    let mut guard = cache().lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_name, lookup| match lookup {
        // Another install may be the newest by now.
        #[cfg(unix)]
        Lookup::Found(_) if OFTEN_INSTALLED_TWICE.contains(&_name.as_str()) => false,
        Lookup::Found(path) => {
            #[cfg(unix)]
            {
                is_executable(path)
            }
            #[cfg(not(unix))]
            {
                path.is_file()
            }
        }
        Lookup::Missing(_) => false,
    });
}

#[cfg(unix)]
fn scan_dirs(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter()
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| is_executable(p))
}

#[cfg(unix)]
fn is_safe_command_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.contains('/')
        && !name.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Resolve `name` by scanning the kept login-shell `PATH` and known install
/// directories. Since [`login_path`] already queried `$SHELL -lc` and kept
/// every directory on the user's login `PATH`, a miss never spawns an
/// additional login shell per absent CLI ([`recheck_missing`] reads it again).
///
/// An agent found more than once is asked for its version, see [`newest_install`].
#[cfg(unix)]
fn resolve_uncached(name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_executable(&p).then_some(p);
    }
    if !is_safe_command_name(name) {
        return None;
    }
    let login = current_login_path();
    let settings = crate::store::settings::load_arc();
    let extra_dirs: Vec<PathBuf> = settings
        .extra_bin_dirs
        .iter()
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .collect();
    resolve_uncached_in(name, &login.dirs, &extra_dirs)
}

#[cfg(unix)]
fn resolve_uncached_in(name: &str, dirs: &[PathBuf], extra_dirs: &[PathBuf]) -> Option<PathBuf> {
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_executable(&p).then_some(p);
    }
    if !is_safe_command_name(name) {
        return None;
    }
    if !OFTEN_INSTALLED_TWICE.contains(&name) {
        return scan_dirs(name, dirs).or_else(|| scan_dirs(name, extra_dirs));
    }
    if let Some(dir) = priority_dir() {
        let prioritized = dir.join(name);
        if prioritized.is_absolute() && is_executable(&prioritized) && dirs.iter().any(|d| d == dir) {
            return Some(prioritized);
        }
    }
    let installs = installs_in(name, dirs);
    if installs.is_empty() {
        return scan_dirs(name, extra_dirs);
    }
    if installs.len() == 1 {
        return installs.into_iter().next();
    }
    let first = installs[0].clone();
    newest_install(installs, |path| {
        crate::harness::executables::version_within(path, INSTALL_VERSION_TIMEOUT)
    })
    .or(Some(first))
}

#[cfg(windows)]
pub fn login_path() -> String {
    let inherited = std::env::var_os("PATH").unwrap_or_default();
    let priority = PRIORITY_DIR.get().map(PathBuf::from);
    // The PATH as Windows has it now, after the inherited one: an installer that added itself to PATH
    // (winget, Git for Windows, an agent’s own) while the app runs is found without a restart.
    let paths = priority.into_iter().chain(known_dirs()).chain(std::env::split_paths(&inherited)).chain(windows_registry::current_path());
    std::env::join_paths(paths).unwrap_or(inherited).to_string_lossy().into_owned()
}

#[cfg(windows)]
fn resolve_uncached(name: &str) -> Option<PathBuf> {
    resolve_in(name, std::ffi::OsStr::new(&login_path()))
}

/// [`resolve_uncached`] over `search`, a PATH. Never the current folder: a
/// relative name with a folder in it (`bin\tool`) is not looked up, and an
/// empty or relative PATH entry (`.`, `node_modules\.bin`) is dropped, since
/// either is read against the app's current folder, which a workspace can
/// put programs in.
#[cfg(windows)]
fn resolve_in(name: &str, search: &std::ffi::OsStr) -> Option<PathBuf> {
    let named = std::path::Path::new(name);
    if !named.is_absolute() && (name.contains(['/', '\\']) || named.has_root() || name.contains(':')) {
        return None;
    }
    let dirs = std::env::join_paths(std::env::split_paths(search).filter(|dir| dir.is_absolute())).ok()?;
    let mut found = which::which_in_all(name, Some(dirs), std::env::current_dir().ok()?).ok()?;
    if std::path::Path::new(name).extension().is_some() {
        return found.next();
    }
    // npm puts an extensionless shell script beside its `.cmd`: Windows cannot start it.
    found.find(|path| windows_can_start(path))
}

/// Whether Windows itself can start `path`, by its extension.
#[cfg(windows)]
fn windows_can_start(path: &std::path::Path) -> bool {
    path.extension().is_some_and(|ext| ["exe", "com", "cmd", "bat"].iter().any(|known| ext.eq_ignore_ascii_case(known)))
}

/// Tells cmd to look a plain program name up on the PATH only.
#[cfg(windows)]
pub(crate) const PROGRAMS_FROM_PATH_ONLY: &str = "NoDefaultCurrentDirectoryInExePath";

/// Whether `program` is a batch file, which Windows hands to cmd.
#[cfg(windows)]
pub(crate) fn is_batch(program: &std::path::Path) -> bool {
    program.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

/// A command that starts `program`, an agent's CLI or another program found by [`resolve`]. On Windows an npm
/// launcher is a batch file: what it runs is started itself, by its full path, so cmd takes no part. Any other
/// batch file looks its programs up on the PATH only. An `env_clear` on the command takes that second part away.
pub fn command_for(program: impl AsRef<std::path::Path>) -> std::process::Command {
    let program = program.as_ref();
    #[cfg(windows)]
    if is_batch(program) {
        if let Some(argv) = npm_launcher_target(program) {
            let mut command = std::process::Command::new(&argv[0]);
            command.args(&argv[1..]);
            return command;
        }
        let mut command = std::process::Command::new(program);
        command.env(PROGRAMS_FROM_PATH_ONLY, "1");
        return command;
    }
    std::process::Command::new(program)
}

/// What an npm `.cmd` launcher runs: a native `.exe`/`.com` binary named as
/// `"%dp0%\...exe" %*`, or its `node` followed by a script named as
/// `"%dp0%\...js" %*`. None for any other batch file.
#[cfg(windows)]
pub(crate) fn npm_launcher_target(launcher: &std::path::Path) -> Option<Vec<String>> {
    const LARGEST_LAUNCHER: u64 = 64 * 1024;
    if std::fs::metadata(launcher).ok()?.len() > LARGEST_LAUNCHER {
        return None;
    }
    let text = std::fs::read_to_string(launcher).ok()?;
    let (before, after_dp0) = text
        .rsplit_once("\"%dp0%\\")
        .or_else(|| text.rsplit_once("\"%~dp0\\"))?;
    let before = before.lines().last().filter(|_| !before.ends_with('\n')).unwrap_or_default().trim_end();
    let (relative, rest) = after_dp0.split_once('"')?;
    if !rest.trim_start().starts_with("%*") {
        return None;
    }
    let folder = launcher.parent()?;
    let target = folder.join(relative);
    if !target.is_file() {
        return None;
    }
    let ext = target.extension()?;
    if ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("com") {
        // Nothing else on its line starts it, or is given to it first.
        if !(before.is_empty() || before == "@" || before.ends_with('&')) {
            return None;
        }
        return Some(vec![target.to_string_lossy().into_owned()]);
    }
    let is_script = ["js", "cjs", "mjs"].iter().any(|known| ext.eq_ignore_ascii_case(known));
    if !is_script {
        return None;
    }
    // Started by node, with nothing between the two.
    let set = |value: &str| value.trim_end().trim_end_matches('"').rsplit(['\\', '/']).next().is_some_and(|name| name.eq_ignore_ascii_case("node") || name.eq_ignore_ascii_case("node.exe"));
    let by_node = if before.ends_with("\"%_prog%\"") {
        text.lines().filter_map(|line| line.split_once("_prog=")).all(|(_, value)| set(value))
    } else {
        before.split(['&', '(', '@', ' ', '\t']).next_back().is_some_and(|word| !word.is_empty() && set(word))
    };
    if !by_node {
        return None;
    }
    let beside = folder.join("node.exe");
    let node = if beside.is_file() { beside } else { resolve("node")? };
    Some(vec![node.to_string_lossy().into_owned(), target.to_string_lossy().into_owned()])
}

/// The POSIX shell a setup, archive or action script runs in on Windows:
/// Git for Windows' `sh.exe`, which every Git install has. Found from the
/// `git` on the login PATH (`<git>/cmd/git.exe` or `<git>/bin/git.exe` has
/// `<git>/bin/sh.exe`), else in the standard install folders. Never
/// `System32\bash.exe`, the WSL launcher, which runs a different machine.
#[cfg(windows)]
pub fn posix_sh() -> Option<PathBuf> {
    let from_git = resolve("git").and_then(|git| {
        let root = git.parent()?.parent()?.to_path_buf();
        Some(root.join("bin").join("sh.exe"))
    });
    let installed = ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"].into_iter()
        .filter_map(|var| std::env::var_os(var).map(PathBuf::from))
        .flat_map(|base| [base.join("Git").join("bin").join("sh.exe"), base.join("Programs").join("Git").join("bin").join("sh.exe")]);
    from_git.into_iter().chain(installed).find(|path| path.is_file() && git_sh(path))
}

/// Whether `path` is a Git for Windows `sh.exe`: beside its own Git.
#[cfg(windows)]
fn git_sh(path: &std::path::Path) -> bool {
    path.file_name().is_some_and(|name| name.eq_ignore_ascii_case("sh.exe"))
        && path.parent().and_then(std::path::Path::parent).is_some_and(|root| root.join("usr").join("bin").is_dir())
}

/// A Python 3 interpreter itself, when one is installed: on Windows a real
/// `python3` or `python`, never the Store's stub (see [`python3`]).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn python3_path() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        resolve("python3").filter(|path| !in_windows_apps(path)).or_else(|| resolve("python").filter(|path| !in_windows_apps(path)))
    }
    #[cfg(not(windows))]
    {
        resolve("python3")
    }
}

/// Whether `path` is in a `WindowsApps` folder, where the Store's stubs are.
#[cfg(windows)]
fn in_windows_apps(path: &std::path::Path) -> bool {
    path.components().any(|part| part.as_os_str().eq_ignore_ascii_case("WindowsApps"))
}

/// Make a test's stand-in POSIX script runnable as a program, and say what
/// to run: the script itself, or on Windows a `.cmd` starting it with `sh`.
#[cfg(test)]
pub(crate) fn runnable_for_tests(script: impl AsRef<std::path::Path>) -> PathBuf {
    let script = script.as_ref();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(script, std::fs::Permissions::from_mode(0o755)).unwrap();
        script.to_path_buf()
    }
    #[cfg(windows)]
    {
        let launcher = script.with_extension("cmd");
        let sh = posix_sh().expect("Git for Windows' sh");
        let name = script.file_name().unwrap().to_string_lossy();
        std::fs::write(&launcher, format!("@\"{}\" \"%~dp0{name}\" %*\r\n", sh.display())).unwrap();
        launcher
    }
}

/// A command that runs Python 3, its own leading arguments included.
///
/// On Windows `python3` is often only the Microsoft Store's installer stub
/// (under `WindowsApps`), which opens the Store instead of running a script:
/// a real `python3`, then `python`, then the `py -3` launcher is used.
pub fn python3() -> std::process::Command {
    #[cfg(windows)]
    {
        if let Some(path) = python3_path() {
            return std::process::Command::new(path);
        }
        if let Some(launcher) = resolve("py").filter(|path| !in_windows_apps(path)) {
            let mut command = std::process::Command::new(launcher);
            command.arg("-3");
            return command;
        }
        std::process::Command::new("python")
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new(resolve("python3").unwrap_or_else(|| "python3".into()))
    }
}

/// Where Windows installers put the programs TerminalX looks for, beyond the
/// home folders [`known_dirs`] lists for every system: Codex's own installer,
/// npm's global folder, winget's links, the GitHub CLI and Git for Windows.
#[cfg(windows)]
fn windows_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        dirs.push(local.join(r"Programs\OpenAI\Codex\bin"));
        dirs.push(local.join(r"Microsoft\WinGet\Links"));
    }
    if let Some(roaming) = std::env::var_os("APPDATA").map(PathBuf::from) {
        dirs.push(roaming.join("npm"));
    }
    for programs in ["ProgramFiles", "ProgramW6432"].iter().filter_map(std::env::var_os).map(PathBuf::from) {
        dirs.push(programs.join("GitHub CLI"));
        dirs.push(programs.join(r"Git\cmd"));
    }
    dirs.dedup();
    dirs
}

/// `PATH` as Windows keeps it now, the user's and then the system's: the
/// process's own is the one it started with, and an installer that adds
/// itself to `PATH` changes only these.
#[cfg(windows)]
mod windows_registry {
    use std::path::PathBuf;
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ};

    pub fn current_path() -> Vec<PathBuf> {
        let user = read(HKEY_CURRENT_USER, "Environment");
        let system = read(HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
        user.into_iter().chain(system).flat_map(|value| std::env::split_paths(&value).collect::<Vec<_>>()).filter(|dir| !dir.as_os_str().is_empty()).collect()
    }

    /// The `Path` value under `key`, its `%NAME%` parts expanded; `None` when there is none.
    fn read(root: HKEY, key: &str) -> Option<String> {
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let (key, name) = (wide(key), wide("Path"));
        let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
        let mut bytes = 0u32;
        // SAFETY: the key and name are NUL-terminated; the first call only asks for the size.
        let sized = unsafe { RegGetValueW(root, key.as_ptr(), name.as_ptr(), flags, std::ptr::null_mut(), std::ptr::null_mut(), &mut bytes) };
        if sized != 0 || bytes == 0 {
            return None;
        }
        let mut buffer = vec![0u16; (bytes as usize).div_ceil(2)];
        // SAFETY: `buffer` holds `bytes` bytes, the size the first call gave.
        let read = unsafe { RegGetValueW(root, key.as_ptr(), name.as_ptr(), flags, std::ptr::null_mut(), buffer.as_mut_ptr().cast(), &mut bytes) };
        if read != 0 {
            return None;
        }
        let end = buffer.iter().position(|&unit| unit == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..end]))
    }
}

/// What a script that needs [`posix_sh`] says when there is none.
#[cfg(windows)]
pub const POSIX_SH_MISSING: &str = "Scripts run in a POSIX shell, and on Windows that is Git for Windows' sh.exe, which was not found. Install Git for Windows (https://git-scm.com/download/win) and run this again.";

#[cfg(test)]
mod tests {
    use super::*;

    /// PRO-330: what TerminalX runs for an approved command comes from fixed
    /// directories, never a path or a shell's answer.
    #[cfg(unix)]
    #[test]
    fn find_uses_fixed_directories_only() {
        let sh = find("sh").expect("sh is in a system directory");
        assert!(sh.is_absolute());
        let fixed: Vec<PathBuf> = known_dirs().into_iter().chain(["/usr/sbin", "/sbin"].map(PathBuf::from)).collect();
        assert!(fixed.iter().any(|dir| sh.parent() == Some(dir.as_path())), "{sh:?}");
        assert_eq!(find("/bin/sh"), None, "a path is not a program name");
        assert_eq!(find("terminalx-no-such-program"), None);
    }

    /// PRO-330 on Windows: the system's own programs are found in System32.
    #[cfg(windows)]
    #[test]
    fn find_on_windows_takes_system_programs_from_system32() {
        let cmd = find("cmd").expect("cmd.exe is in System32");
        assert!(cmd.is_absolute());
        assert!(cmd.parent().is_some_and(|dir| dir.to_string_lossy().to_ascii_lowercase().ends_with("system32")), "{cmd:?}");
    }

    /// The PATH search never reads the current folder, through a
    /// relative name or a relative PATH entry.
    #[cfg(windows)]
    #[test]
    fn resolve_on_windows_never_searches_the_current_folder() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("tool.exe"), b"").unwrap();
        let search = |entries: &[&std::path::Path]| std::env::join_paths(entries).unwrap();
        assert_eq!(resolve_in("tool", &search(&[&bin])), Some(bin.join("tool.exe")), "an absolute PATH entry is searched");
        assert_eq!(resolve_in("tool", &search(&[std::path::Path::new("."), std::path::Path::new("bin")])), None, "relative entries are dropped");
        assert_eq!(resolve_in(r"bin\tool.exe", &search(&[&bin])), None, "a relative name with a folder is not looked up");
        assert_eq!(resolve_in(r".\tool.exe", &search(&[&bin])), None);
        assert_eq!(resolve_in("C:tool.exe", &search(&[&bin])), None, "nor a drive-relative one");
        // The same folder spelled relative to the current one: still never read.
        let here = std::env::current_dir().unwrap();
        let bin_real = crate::paths::canonicalize(&bin).unwrap();
        if here.components().next() == bin_real.components().next() {
            let mut relative = PathBuf::new();
            for _ in here.components().skip(1) {
                relative.push("..");
            }
            relative.extend(bin_real.components().skip(1));
            assert!(relative.join("tool.exe").is_file(), "{relative:?} reaches the program from the current folder");
            assert_eq!(resolve_in("tool", &search(&[&relative])), None, "a PATH entry relative to the current folder is dropped");
            assert_eq!(resolve_in(relative.join("tool.exe").to_str().unwrap(), &search(&[&bin])), None, "a name relative to the current folder is not looked up");
        }
        let absolute = bin.join("tool.exe");
        assert_eq!(resolve_in(absolute.to_str().unwrap(), &search(&[&bin])), Some(absolute.clone()), "an absolute program path still resolves");
    }

    /// Windows' own programs come from System32 only, never a folder a
    /// user or a package manager can put a program of the same name in.
    #[cfg(windows)]
    #[test]
    fn system_tools_come_only_from_system32() {
        let root = tempfile::tempdir().unwrap();
        let system32 = root.path().join("System32");
        let powershell = system32.join("WindowsPowerShell").join("v1.0");
        std::fs::create_dir_all(&powershell).unwrap();
        std::fs::write(system32.join("cmd.exe"), b"").unwrap();
        std::fs::write(powershell.join("powershell.exe"), b"").unwrap();
        assert_eq!(system_tool_in("cmd", root.path()), Some(system32.join("cmd.exe")));
        assert_eq!(system_tool_in("powershell", root.path()), Some(powershell.join("powershell.exe")));
        assert_eq!(system_tool_in("taskkill", root.path()), None, "no other folder is searched");
        assert_eq!(system_tool_in(r"..\cmd", root.path()), None);
        let cmd = system_tool("cmd").expect("cmd.exe is in System32");
        assert!(cmd.parent().is_some_and(|dir| dir.to_string_lossy().to_ascii_lowercase().ends_with("system32")), "{cmd:?}");
    }

    /// System32 is where the system says it is: a `SystemRoot` set by
    /// whatever started the app does not move it. The check runs in a child
    /// test process, so no other test sees the changed variable.
    #[cfg(windows)]
    #[test]
    fn system_tools_ignore_a_system_root_set_in_the_environment() {
        const PLANTED: &str = "TERMINALX_TEST_PLANTED_SYSTEM_ROOT";
        if let Some(planted) = std::env::var_os(PLANTED).map(PathBuf::from) {
            let cmd = system_tool("cmd").expect("cmd.exe is in System32");
            assert!(!cmd.starts_with(&planted), "{cmd:?} came from the planted SystemRoot");
            std::fs::write(planted.join("checked"), b"").unwrap();
            return;
        }
        let planted = tempfile::tempdir().unwrap();
        let system32 = planted.path().join("System32");
        std::fs::create_dir_all(&system32).unwrap();
        std::fs::write(system32.join("cmd.exe"), b"").unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "binpath::tests::system_tools_ignore_a_system_root_set_in_the_environment", "--test-threads=1"])
            .env(PLANTED, planted.path())
            .env("SystemRoot", planted.path())
            .status()
            .unwrap();
        assert!(status.success(), "{status:?}");
        assert!(planted.path().join("checked").is_file(), "the child ran the check");
    }

    #[cfg(windows)]
    #[test]
    fn find_on_windows_runs_only_an_exe_from_the_folders_it_is_given() {
        let trusted = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::fs::write(trusted.path().join("tool.exe"), b"").unwrap();
        std::fs::write(trusted.path().join("shim.cmd"), b"@echo off\r\n").unwrap();
        std::fs::write(elsewhere.path().join("onpath.exe"), b"").unwrap();
        let dirs = [trusted.path().to_path_buf()];
        assert_eq!(find_in("tool", &dirs), Some(trusted.path().join("tool.exe")));
        assert_eq!(find_in("tool.exe", &dirs), Some(trusted.path().join("tool.exe")));
        assert_eq!(find_in("shim", &dirs), None, "a .cmd beside nothing else is not run");
        assert_eq!(find_in("shim.cmd", &dirs), None, "nor when it is named");
        assert_eq!(find_in("onpath", &dirs), None, "a program only in another folder, as on PATH, is not found");
    }

    #[cfg(windows)]
    #[test]
    fn find_on_windows_refuses_a_name_that_is_a_path() {
        let trusted = tempfile::tempdir().unwrap();
        std::fs::create_dir(trusted.path().join("sub")).unwrap();
        std::fs::write(trusted.path().join("sub").join("tool.exe"), b"").unwrap();
        let dirs = [trusted.path().to_path_buf()];
        for name in [r"sub\tool", "sub/tool", r"C:\Windows\System32\cmd.exe", "C:cmd", "..", ""] {
            assert_eq!(find_in(name, &dirs), None, "{name:?} is not a program name");
        }
        assert_eq!(find_in("tool", &[PathBuf::from("relative")]), None, "a relative folder is never searched");
    }

    #[test]
    fn resolves_git_and_misses_nonsense() {
        assert!(resolve("git").is_some());
        assert!(resolve("definitely-not-a-binary-raccoon").is_none());
        #[cfg(unix)]
        assert!(login_path().contains("/usr/bin"));
    }

    #[cfg(unix)]
    static TEST_CACHE_LOCK: Mutex<()> = Mutex::new(());

    /// #496: a CLI installed after a miss is found once the miss has aged,
    /// with no restart and no Re-check.
    #[cfg(unix)]
    #[test]
    fn a_cli_installed_after_a_miss_is_found_once_the_miss_has_aged() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("late-cli");
        let name = cli.to_str().unwrap();
        let start = Instant::now();
        assert_eq!(resolve_at(name, start), None);
        std::fs::write(&cli, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        // A fresh miss is believed, so a burst of checks costs one scan.
        assert_eq!(resolve_at(name, start + MISS_RECHECK / 2), None);
        assert_eq!(resolve_at(name, start + MISS_RECHECK), Some(cli));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_uncached_rejects_shell_injection_and_metacharacters() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("pwned");
        let payload = format!("nonexistent;touch {}", marker.display());
        assert_eq!(resolve_uncached(&payload), None);
        assert_eq!(resolve_uncached("nonexistent$(id)"), None);
        assert_eq!(resolve_uncached("-v"), None);
        assert!(!marker.exists(), "shell injection payload must never execute");
    }

    #[cfg(unix)]
    #[test]
    fn warm_login_path_and_resolve_complete_in_microseconds_without_shell_per_miss() {
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // Warm once.
        let path = login_path();
        assert!(!path.is_empty());
        assert!(resolve("git").is_some());

        // 100 warm calls to login_path() and resolve("git") must stay in microsecond territory.
        let t0 = Instant::now();
        for _ in 0..100 {
            let p = login_path();
            assert!(!p.is_empty());
            assert!(resolve("git").is_some());
        }
        let warm_elapsed = t0.elapsed();
        assert!(
            warm_elapsed < Duration::from_millis(50),
            "100 warm login_path+resolve calls took {warm_elapsed:?}, expected microseconds per call"
        );

        // Resolving 20 absent binaries must never spawn a login shell per miss.
        let t_miss = Instant::now();
        for i in 0..20 {
            let missing = format!("tx-definitely-missing-cli-{i}");
            assert_eq!(resolve_uncached(&missing), None);
        }
        let miss_elapsed = t_miss.elapsed();
        assert!(
            miss_elapsed < Duration::from_millis(200),
            "20 absent binary scans took {miss_elapsed:?}, must not spawn login shells per miss"
        );
    }

    #[cfg(unix)]
    #[test]
    fn recheck_missing_preserves_valid_hits_and_discovers_late_cli() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("recheck-late-cli");
        let name = cli.to_str().unwrap();

        assert_eq!(resolve(name), None);
        // Install CLI after the miss was cached.
        std::fs::write(&cli, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

        // Still cached as missing until recheck_missing() clears misses.
        assert_eq!(resolve(name), None);
        recheck_missing();
        assert_eq!(resolve(name), Some(cli.clone()));

        // Valid hit stays cached; removing the binary causes recheck_missing() to evict it.
        std::fs::remove_file(&cli).unwrap();
        recheck_missing();
        assert_eq!(resolve(name), None);
    }

    /// Restores the real login shell and PATH reading when a test that swapped
    /// in a fake shell ends, even by panicking.
    #[cfg(unix)]
    struct RealLoginShell;

    #[cfg(unix)]
    impl Drop for RealLoginShell {
        fn drop(&mut self) {
            *TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()) = None;
            *TEST_LOGIN_SHELL_TIMEOUT.lock().unwrap_or_else(|e| e.into_inner()) = None;
            recheck_missing();
        }
    }

    /// Settings' Re-check finds a CLI that lives in a directory the person
    /// added to their login shell's PATH after the app read it.
    #[cfg(unix)]
    #[test]
    fn recheck_missing_reads_login_path_again_and_finds_cli_in_new_dir() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let reported = dir.path().join("login-path.txt");
        let shell = dir.path().join("fake-login-shell");
        std::fs::write(&shell, format!("#!/bin/sh\ncat '{}'\n", reported.display())).unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        let old_dir = dir.path().join("old-bin");
        let new_dir = dir.path().join("added-later-bin");
        std::fs::create_dir(&old_dir).unwrap();
        std::fs::create_dir(&new_dir).unwrap();
        let cli_name = "tx-recheck-path-refresh-cli";
        let cli = new_dir.join(cli_name);
        std::fs::write(&cli, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();

        std::fs::write(&reported, old_dir.to_string_lossy().as_bytes()).unwrap();
        *TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()) = Some(shell.clone());
        let _restore = RealLoginShell;
        recheck_missing();
        assert!(login_path().split(':').any(|d| Path::new(d) == old_dir));
        assert!(!login_path().split(':').any(|d| Path::new(d) == new_dir));
        assert_eq!(resolve_system(cli_name), None);

        // The person adds a directory to their shell PATH while the app runs.
        let both = format!("{}:{}", old_dir.display(), new_dir.display());
        std::fs::write(&reported, both.as_bytes()).unwrap();
        // Normal lookups keep the fast path: no shell, still the old PATH.
        assert_eq!(resolve_system(cli_name), None);
        assert!(!login_path().split(':').any(|d| Path::new(d) == new_dir));

        // Re-check reads the login shell again and finds the CLI.
        recheck_missing();
        assert!(login_path().split(':').any(|d| Path::new(d) == new_dir));
        assert_eq!(resolve_system(cli_name), Some(cli));
    }

    /// A copy of Claude Code left under an old Node was found before the one
    /// the person's terminal runs: its list ended a release early.
    #[cfg(unix)]
    #[test]
    fn the_newest_of_several_installs_is_run() {
        let newest = |installs: &[(&str, Option<&str>)]| {
            let versions: HashMap<PathBuf, Option<String>> = installs.iter().map(|(path, version)| (PathBuf::from(path), version.map(String::from))).collect();
            newest_install(installs.iter().map(|(path, _)| PathBuf::from(path)).collect(), |path| versions[path].clone())
                .map(|path| path.display().to_string())
        };
        assert_eq!(newest(&[("/old/claude", Some("1.0.89")), ("/new/claude", Some("2.1.358"))]).as_deref(), Some("/new/claude"));
        // By number, not as text.
        assert_eq!(newest(&[("/a/claude", Some("2.1.99")), ("/b/claude", Some("2.1.358"))]).as_deref(), Some("/b/claude"));
        // A tie, a pre-release and an install that does not answer all leave the first one.
        assert_eq!(newest(&[("/a/codex", Some("0.180.0")), ("/b/codex", Some("0.180.0"))]).as_deref(), Some("/a/codex"));
        assert_eq!(newest(&[("/a/codex", Some("0.180.0")), ("/b/codex", Some("0.181.0-alpha.3"))]).as_deref(), Some("/a/codex"));
        assert_eq!(newest(&[("/a/claude", Some("2.1.0")), ("/b/claude", None)]).as_deref(), Some("/a/claude"));
        // A first hit without a plain version may be a wrapper the person made: it is kept.
        assert_eq!(newest(&[("/wrapper/claude", None), ("/b/claude", Some("2.1.358"))]).as_deref(), Some("/wrapper/claude"));
        assert_eq!(newest(&[]), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_an_install_already_found_is_not_another_install() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let dirs = ["real", "linked", "empty"].map(|name| dir.path().join(name));
        for dir in &dirs {
            std::fs::create_dir(dir).unwrap();
        }
        let cli = dirs[0].join("claude");
        std::fs::write(&cli, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&cli, dirs[1].join("claude")).unwrap();
        assert_eq!(installs_in("claude", &dirs), vec![cli]);
    }

    /// `./node_modules/.bin` on the PATH names a folder of whatever project the app was started in.
    #[cfg(unix)]
    #[test]
    fn an_install_in_a_relative_directory_is_never_a_candidate() {
        use std::os::unix::fs::PermissionsExt;
        // Under the current folder, so that the relative name does lead to it.
        let here = std::env::current_dir().unwrap();
        let dir = tempfile::tempdir_in(&here).unwrap();
        let cli = dir.path().join("claude");
        std::fs::write(&cli, "#!/bin/sh\necho 99.0.0\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let relative = dir.path().strip_prefix(&here).unwrap().to_path_buf();
        assert!(is_executable(&relative.join("claude")));
        assert!(installs_in("claude", std::slice::from_ref(&relative)).is_empty());
        assert_eq!(installs_in("claude", &[relative, dir.path().to_path_buf()]), vec![cli]);
    }

    #[test]
    fn versions_are_compared_as_numbers() {
        assert!(release_numbers("24.20.0") > release_numbers("9.11.2"));
        assert!(release_numbers("18.20.5") > release_numbers("18.8.0"));
        assert_eq!(release_numbers("2.1.0-beta"), None);
        assert_eq!(release_numbers(""), None);
    }

    /// The freshness window on [`refresh_login_path`] prevents back-to-back
    /// `$SHELL -lc` spawns right after [`warm_sync`], while explicit
    /// `refresh_login_path(true)` still forces a fresh shell read.
    #[cfg(unix)]
    #[test]
    fn refresh_login_path_freshness_window_prevents_duplicate_shell_spawn_after_warm() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _restore = RealLoginShell;
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir(&bin_dir).unwrap();
        let counter = dir.path().join("shell-count");
        std::fs::write(&counter, "").unwrap();
        let shell = dir.path().join("counting-shell");
        std::fs::write(
            &shell,
            format!("#!/bin/sh\necho 1 >> '{}'\nprintf '%s' '{}'\n", counter.display(), bin_dir.display()),
        )
        .unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();

        *TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()) = Some(shell);
        *LOGIN_PATH.write().unwrap_or_else(|e| e.into_inner()) = None;
        invalidate();

        warm_sync();
        assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 1);

        // Immediate sequential and concurrent refreshes within LOGIN_PATH_FRESHNESS
        // must reuse the warm LoginPath without spawning another shell.
        refresh_login_path(false);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| refresh_login_path(false));
            }
        });
        assert_eq!(
            std::fs::read_to_string(&counter).unwrap().lines().count(),
            1,
            "freshness window must suppress duplicate login-shell spawns right after warm"
        );

        // Explicit forced refresh bypasses the freshness window.
        refresh_login_path(true);
        assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 2);
    }

    /// A hung login shell (for example a broken `.zshrc` or `sleep 30`) must
    /// time out cleanly, kill its process group without leaving zombies, and
    /// fall back to the inherited PATH and [`known_dirs`].
    #[cfg(unix)]
    #[test]
    fn hung_login_shell_times_out_cleanly_and_falls_back_to_inherited_path() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _restore = RealLoginShell;
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let shell = dir.path().join("hung-shell");
        std::fs::write(
            &shell,
            format!("#!/bin/sh\nsleep 30 &\necho $! > '{}'\nwait\n", pid_file.display()),
        )
        .unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();

        *TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()) = Some(shell);
        *TEST_LOGIN_SHELL_TIMEOUT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Duration::from_millis(250));
        *LOGIN_PATH.write().unwrap_or_else(|e| e.into_inner()) = None;
        invalidate();

        let started = Instant::now();
        let path = login_path();
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(2),
            "hung login shell took {elapsed:?}, expected bounded timeout around 250ms"
        );
        assert!(path.contains("/usr/bin"), "fallback PATH should keep inherited/known dirs: {path}");
        assert!(resolve("git").is_some(), "fallback PATH should still resolve git");

        // Verify the grandchild `sleep 30` was terminated along with the shell's process group.
        if let Ok(pid_text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_text.trim().parse::<libc::pid_t>() {
                // Give the kernel a brief moment to complete SIGKILL teardown.
                std::thread::sleep(Duration::from_millis(50));
                // SAFETY: signal 0 only probes whether the process still exists.
                let alive = unsafe { libc::kill(pid, 0) } == 0;
                assert!(!alive, "grandchild sleep process {pid} survived login shell timeout");
            }
        }
    }

    /// Explicit [`recheck_missing`] discovers a newly installed binary in a
    /// PATH directory immediately without waiting for `MISS_RECHECK`.
    #[cfg(unix)]
    #[test]
    fn recheck_missing_discovers_newly_installed_binary_in_path_immediately() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _restore = RealLoginShell;
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("fresh-bin");
        std::fs::create_dir(&bin_dir).unwrap();
        let shell = dir.path().join("fake-shell");
        std::fs::write(&shell, format!("#!/bin/sh\nprintf '%s' '{}'\n", bin_dir.display())).unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();

        *TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()) = Some(shell);
        *LOGIN_PATH.write().unwrap_or_else(|e| e.into_inner()) = None;
        invalidate();

        let cli_name = "tx-brand-new-installed-cli";
        assert_eq!(resolve_system(cli_name), None);

        let cli_path = bin_dir.join(cli_name);
        std::fs::write(&cli_path, "#!/bin/sh\necho 1.0.0\n").unwrap();
        std::fs::set_permissions(&cli_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        // Still cached as missing within MISS_RECHECK until explicit refresh.
        assert_eq!(resolve_system(cli_name), None);
        recheck_missing();
        assert_eq!(resolve_system(cli_name), Some(cli_path));
    }

    /// A program chosen in Settings is used as it is, so the other installs of that agent are not run for their version.
    #[cfg(unix)]
    #[test]
    fn warming_up_runs_no_other_install_of_an_agent_whose_program_was_chosen() {
        use std::os::unix::fs::PermissionsExt;
        let _home = crate::store::temp_home();
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _restore = RealLoginShell;
        let dir = tempfile::tempdir().unwrap();
        let script = |path: PathBuf, text: String| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, format!("#!/bin/sh\n{text}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let (d1, d2, ran) = (dir.path().join("d1"), dir.path().join("d2"), dir.path().join("ran"));
        for bin in OFTEN_INSTALLED_TWICE {
            for folder in [&d1, &d2] { script(folder.join(bin), format!("echo {bin} >> '{}'\necho 1.0.0", ran.display())); }
        }
        let shell = script(dir.path().join("shell"), format!("printf '%s:%s' '{}' '{}'", d1.display(), d2.display()));
        let chosen = script(dir.path().join("own/claude"), "echo 1.0.0".into());
        let mut settings = crate::store::settings::load();
        settings.agents.executables.insert("claude".into(), chosen.to_string_lossy().into_owned());
        crate::store::settings::save(&settings).unwrap();
        *TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()) = Some(shell);
        for warm in [warm_sync, warm_duplicate_candidates] {
            *LOGIN_PATH.write().unwrap_or_else(|e| e.into_inner()) = None;
            invalidate();
            let _ = std::fs::remove_file(&ran);
            warm();
            let ran = std::fs::read_to_string(&ran).unwrap_or_default();
            assert!(ran.contains("codex") && !ran.contains("claude"), "{ran}");
        }
        assert_eq!(resolve("claude"), Some(chosen));
    }

    /// Every built-in harness binary in the catalog is covered by [`warm_sync`]
    /// so boot `list_harnesses` hits the warm cache without scanning PATH dirs.
    #[cfg(unix)]
    #[test]
    fn warm_sync_warms_all_catalog_binaries_and_probes_duplicates_concurrently() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _restore = RealLoginShell;
        let dir = tempfile::tempdir().unwrap();
        let d1 = dir.path().join("d1");
        let d2 = dir.path().join("d2");
        std::fs::create_dir(&d1).unwrap();
        std::fs::create_dir(&d2).unwrap();
        let counter = dir.path().join("shell-count");
        std::fs::write(&counter, "").unwrap();
        let shell = dir.path().join("fake-shell");
        std::fs::write(
            &shell,
            format!(
                "#!/bin/sh\necho 1 >> '{}'\nprintf '%s:%s' '{}' '{}'\n",
                counter.display(),
                d1.display(),
                d2.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();

        for bin in OFTEN_INSTALLED_TWICE {
            let p1 = d1.join(bin);
            let p2 = d2.join(bin);
            std::fs::write(&p1, "#!/bin/sh\nsleep 0.15\necho 1.0.0\n").unwrap();
            std::fs::set_permissions(&p1, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::write(&p2, "#!/bin/sh\nsleep 0.15\necho 99.0.0\n").unwrap();
            std::fs::set_permissions(&p2, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        *TEST_LOGIN_SHELL.lock().unwrap_or_else(|e| e.into_inner()) = Some(shell);
        *LOGIN_PATH.write().unwrap_or_else(|e| e.into_inner()) = None;
        invalidate();

        warm_sync();

        let t_offered = Instant::now();
        let offered = crate::harness::offered();
        let offered_elapsed = t_offered.elapsed();
        assert!(!offered.is_empty());
        assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 1);
        assert!(
            offered_elapsed < Duration::from_millis(50),
            "warm harness::offered() took {offered_elapsed:?}, expected cache hit"
        );
        for bin in OFTEN_INSTALLED_TWICE {
            let found = resolve_system(bin).expect("duplicate test binary should resolve");
            assert!(
                found == d2.join(bin) || found.starts_with(known_dirs()[0].parent().unwrap_or(Path::new("/"))),
                "expected newest install for {bin}, got {found:?}"
            );
        }
        // Every built-in harness binary should be cached (Found or Missing) by warm_sync.
        let cached = cache().lock().unwrap_or_else(|e| e.into_inner());
        for info in offered {
            if !info.id.starts_with("acp:") {
                assert!(
                    cached.contains_key(&info.binary),
                    "binary {} (harness {}) was not warmed by warm_sync",
                    info.binary,
                    info.id
                );
            }
        }
    }
}

#[cfg(all(test, windows))]
mod command_for_tests {
    use super::{command_for, PROGRAMS_FROM_PATH_ONLY};
    use std::path::Path;

    /// A folder with a program called `helper` that says which folder it came from.
    fn helper_in(dir: &Path, says: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("helper.cmd"), format!("@echo {says}\r\n")).unwrap();
    }

    fn said(command: &mut std::process::Command, cwd: &Path) -> String {
        let output = command.current_dir(cwd).output().unwrap();
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    #[test]
    fn an_npm_launcher_is_started_as_the_program_it_names() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("node_modules").join("cli").join("bin.js");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(&script, b"").unwrap();
        let node = dir.path().join("node.exe");
        std::fs::write(&node, b"").unwrap();
        let launcher = dir.path().join("cli.cmd");
        std::fs::write(&launcher, "@ECHO off\r\nSET \"_prog=node\"\r\n\"%_prog%\"  \"%dp0%\\node_modules\\cli\\bin.js\" %*\r\n").unwrap();
        let mut command = command_for(&launcher);
        command.arg("--version");
        assert_eq!(command.get_program(), node.as_os_str());
        assert_eq!(command.get_args().collect::<Vec<_>>(), [script.as_os_str(), "--version".as_ref()]);
    }

    #[test]
    fn a_launcher_that_starts_its_script_another_way_is_started_itself() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("cli.js"), b"").unwrap();
        std::fs::write(dir.path().join("cli.exe"), b"").unwrap();
        std::fs::write(dir.path().join("node.exe"), b"").unwrap();
        let launcher = dir.path().join("cli.cmd");
        let reads = |lines: &str| {
            std::fs::write(&launcher, lines).unwrap();
            super::npm_launcher_target(&launcher).is_some()
        };
        for lines in [
            "SET \"_prog=%dp0%\\node.exe\"\r\nSET \"_prog=node\"\r\n\"%_prog%\"  \"%dp0%\\cli.js\" %*\r\n",
            "@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\cli.js\" %*\r\n) ELSE (\r\n  node  \"%~dp0\\cli.js\" %*\r\n)\r\n",
            "\"%dp0%\\cli.exe\"   %*\r\n",
            "title %COMSPEC% & \"%dp0%\\cli.exe\" %*\r\n",
        ] {
            assert!(reads(lines), "{lines}");
        }
        for lines in [
            "SET \"_prog=bun\"\r\n\"%_prog%\"  \"%dp0%\\cli.js\" %*\r\n",
            "SET \"_prog=node\"\r\n\"%_prog%\" --no-warnings \"%dp0%\\cli.js\" %*\r\n",
            "node --no-warnings \"%~dp0\\cli.js\" %*\r\n",
            "wrapper \"%~dp0\\cli.exe\" %*\r\n",
        ] {
            assert!(!reads(lines), "{lines}");
        }
    }

    #[test]
    fn any_other_launcher_finds_its_programs_on_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let (tools, work) = (dir.path().join("tools"), dir.path().join("work"));
        helper_in(&tools, "from the path");
        helper_in(&work, "from the working folder");
        let launcher = tools.join("cli.cmd");
        std::fs::write(&launcher, "@helper %*\r\n").unwrap();
        let path = std::env::join_paths(std::iter::once(tools.clone()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
        assert_eq!(said(command_for(&launcher).env("PATH", path), &work), "from the path");
    }

    #[test]
    fn a_program_is_started_as_it_is() {
        let command = command_for(r"C:\Tools\cli.exe");
        assert_eq!(command.get_program(), r"C:\Tools\cli.exe");
        assert!(command.get_envs().all(|(name, _)| name != PROGRAMS_FROM_PATH_ONLY));
    }
}

#[cfg(test)]
mod program_starts_tests {
    /// Agent programs, and others an npm launcher may stand for, are started by [`super::command_for`]. These files
    /// start something else by a name of the same kind: a tool of the system, a program of the app's own, or a
    /// machine's.
    const OTHERS: &[&str] = &[
        "background_tasks.rs", "binpath.rs", "browser/process.rs", "computer/desktop_script/bridge.rs", "computer/permissions.rs", "container_vm.rs",
        "forge/gitlab.rs", "github.rs", "harness/read_only.rs", "idle_agents.rs", "local_runtime/handover.rs", "local_vm/fake_helper.rs",
        "local_vm/guest_readiness.rs", "local_vm/linux_activation.rs", "local_vm/linux_install.rs", "local_vm/process.rs", "os_sandbox/bwrap.rs", "os_sandbox/mod.rs",
        "pty/supervisor.rs", "remote/cloud_desktop.rs", "serve.rs", "serve_cli/service.rs", "serve_cli/update.rs", "sidebar_activity.rs",
        "simulator/devices.rs",
    ];

    #[test]
    fn agent_programs_are_started_by_command_for() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let start = regex::Regex::new(r"Command::new\(&?(?:[a-z_]+\.)?(?:program|binary|resolved|path|launcher|gt_bin|command|agent|cli|npx|npm|pnpm|yarn|bun|node)\)").unwrap();
        let (mut folders, mut found) = (vec![root.clone()], Vec::new());
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() { folders.push(path); continue; }
                let name = path.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
                if !name.ends_with(".rs") || name.contains("test") || OTHERS.contains(&name.as_str()) { continue; }
                let text = std::fs::read_to_string(&path).unwrap();
                let code = text.split("\nmod tests {").next().unwrap();
                found.extend(code.lines().enumerate().filter(|(_, line)| start.is_match(line)).map(|(at, line)| format!("{name}:{}: {}", at + 1, line.trim())));
            }
        }
        assert!(found.is_empty(), "start these with binpath::command_for, or name the file in OTHERS:\n{}", found.join("\n"));
    }
}
