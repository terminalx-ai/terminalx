//! Which GitHub account a project is connected to.
//!
//! A reader with more than one GitHub account tells them apart by folder:
//! an SSH key per folder (through `Match exec` blocks or host aliases), and
//! a commit identity per folder (`includeIf`). So the account a project is
//! connected to is the one its pushes land as, which only the folder itself
//! can say: GitHub greets the key by its account name (`Hi name!`) when asked
//! from inside the folder. The `gh` CLI's active account is the fallback,
//! for a folder that reaches GitHub over HTTPS or has no remote yet; it is
//! what `gh` commands run as, wherever they run.
//!
//! Asking GitHub is a network round trip, so answers are kept for a while.

use std::collections::{BTreeSet, HashMap};
use std::hash::Hash;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubIdentity {
    /// The account's login, when it could be found.
    pub login: Option<String>,
    /// Where the login came from: `ssh` (the key this folder authenticates
    /// with; its pushes land as this account) or `gh` (the CLI's active account).
    pub source: Option<String>,
    /// The email commits made in this folder carry.
    pub email: Option<String>,
    /// The origin remote as `owner/name`, when it is on GitHub.
    pub repo: Option<String>,
    /// Where the origin remote is hosted: `github`, `gitlab` or `other`;
    /// `None` for a project with no remote yet, which lives on this computer only.
    pub remote_host: Option<String>,
}

/// How long an answer stands before GitHub is asked again.
const KEEP: Duration = Duration::from_secs(10 * 60);
/// How long an offline or failed network probe stands before retrying automatically.
const NEGATIVE_KEEP: Duration = Duration::from_secs(30);
/// How long one SSH greeting may take before it is given up on.
const SSH_PATIENCE: Duration = Duration::from_secs(8);
/// Largest config file read directly before falling back to `git` or `ssh -G`.
const MAX_DIRECT_CONFIG_BYTES: u64 = 256 * 1024;

static KNOWN: Mutex<Option<HashMap<PathBuf, (Instant, GithubIdentity)>>> = Mutex::new(None);
static ACCOUNT_KNOWN: Mutex<Option<(Instant, AccountGithubIdentity)>> = Mutex::new(None);
static SSH_GREETING_CACHE: OnceLock<SingleflightCache<SshCacheKey, String>> = OnceLock::new();
static GH_LOGIN_CACHE: OnceLock<SingleflightCache<GhCacheKey, String>> = OnceLock::new();
static CONFIGURED_GH_HOSTS_CACHE: Mutex<Option<(ConfiguredGhHostsKey, BTreeSet<String>)>> = Mutex::new(None);
static GLOBAL_GIT_CONFIG_CACHE: Mutex<Option<(GlobalGitConfigKey, GlobalGitConfigSummary)>> = Mutex::new(None);
static CUSTOM_REMOTES_CACHE: Mutex<Option<(Option<FileStamp>, Vec<CustomRemoteProject>)>> = Mutex::new(None);

fn ssh_greeting_cache() -> &'static SingleflightCache<SshCacheKey, String> {
    SSH_GREETING_CACHE.get_or_init(SingleflightCache::new)
}

fn gh_login_cache() -> &'static SingleflightCache<GhCacheKey, String> {
    GH_LOGIN_CACHE.get_or_init(SingleflightCache::new)
}

/// Coalesces concurrent lookups for the same key into a single in-flight probe
/// and caches positive and negative answers with separate TTLs.
struct SingleflightCache<K, V> {
    entries: Mutex<HashMap<K, CacheEntry<V>>>,
    in_flight: Mutex<HashMap<K, Arc<Flight<V>>>>,
}

struct CacheEntry<V> {
    at: Instant,
    value: Option<V>,
}

struct Flight<V> {
    state: Mutex<FlightState<V>>,
    done: Condvar,
}

enum FlightState<V> {
    Running,
    Finished(Option<V>),
}

impl<K: Eq + Hash + Clone, V: Clone> SingleflightCache<K, V> {
    fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashMap::new()),
        }
    }

    fn clear(&self) {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    fn get_or_probe(
        &self,
        key: K,
        refresh: bool,
        positive_ttl: Duration,
        negative_ttl: Duration,
        should_cache: impl Fn() -> bool,
        probe: impl FnOnce() -> Option<V>,
    ) -> Option<V> {
        if !refresh {
            let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = entries.get(&key) {
                let ttl = if entry.value.is_some() { positive_ttl } else { negative_ttl };
                if entry.at.elapsed() < ttl {
                    return entry.value.clone();
                }
            }
        }

        // Lock ordering is always `in_flight` -> `entries` to prevent deadlocks
        // and eliminate the race window between leader completion and new callers.
        let (flight, is_leader) = {
            let mut flights = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if !refresh {
                let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = entries.get(&key) {
                    let ttl = if entry.value.is_some() { positive_ttl } else { negative_ttl };
                    if entry.at.elapsed() < ttl {
                        return entry.value.clone();
                    }
                }
            }
            if let Some(existing) = flights.get(&key) {
                (Arc::clone(existing), false)
            } else {
                let created = Arc::new(Flight {
                    state: Mutex::new(FlightState::Running),
                    done: Condvar::new(),
                });
                flights.insert(key.clone(), Arc::clone(&created));
                (created, true)
            }
        };

        if !is_leader {
            let mut state = flight.state.lock().unwrap_or_else(|e| e.into_inner());
            while matches!(*state, FlightState::Running) {
                state = flight.done.wait(state).unwrap_or_else(|e| e.into_inner());
            }
            return match &*state {
                FlightState::Finished(val) => val.clone(),
                FlightState::Running => unreachable!(),
            };
        }

        // Guarantee waiters wake up and the in-flight slot is released even if `probe` panics.
        struct FlightGuard<'a, K: Eq + Hash, V> {
            in_flight: &'a Mutex<HashMap<K, Arc<Flight<V>>>>,
            key: K,
            flight: Arc<Flight<V>>,
            completed: bool,
        }

        impl<K: Eq + Hash, V> Drop for FlightGuard<'_, K, V> {
            fn drop(&mut self) {
                if !self.completed {
                    {
                        let mut state = self.flight.state.lock().unwrap_or_else(|e| e.into_inner());
                        *state = FlightState::Finished(None);
                    }
                    self.in_flight.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.key);
                    self.flight.done.notify_all();
                }
            }
        }

        let mut guard = FlightGuard {
            in_flight: &self.in_flight,
            key: key.clone(),
            flight: Arc::clone(&flight),
            completed: false,
        };

        let result = probe();

        {
            let mut flights = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if should_cache() {
                let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
                entries.insert(key, CacheEntry { at: Instant::now(), value: result.clone() });
            }
            flights.remove(&guard.key);
        }
        {
            let mut state = flight.state.lock().unwrap_or_else(|e| e.into_inner());
            *state = FlightState::Finished(result.clone());
        }
        guard.completed = true;
        flight.done.notify_all();
        result
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FileStamp {
    path: PathBuf,
    len: u64,
    mtime_nanos: Option<u128>,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    Some(FileStamp {
        path: path.to_path_buf(),
        len: meta.len(),
        mtime_nanos,
    })
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SshEnvFingerprint {
    ssh_bin: Option<FileStamp>,
    ssh_bin_path: PathBuf,
    home: Option<PathBuf>,
    auth_sock: Option<String>,
    user_config_hash: Option<u64>,
    user_config_stamp: Option<FileStamp>,
    system_config_stamp: Option<FileStamp>,
    may_depend_on_cwd: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SshEffectiveIdentity {
    hostname: String,
    port: String,
    user: String,
    identities_only: String,
    identity_agent: String,
    identity_files: Vec<String>,
    certificate_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum SshCacheKey {
    /// Used when `~/.ssh/config` has no `Match` or `Include` directives, so `ssh -G`
    /// and the resulting SSH greeting are identical across all repositories on `host`.
    Host {
        env: SshEnvFingerprint,
        host: String,
    },
    /// Used when `~/.ssh/config` may vary by `cwd` (for example `Match exec`): `ssh -G`
    /// runs per folder, and the network handshake is still deduplicated by effective key.
    Effective {
        env: SshEnvFingerprint,
        host: String,
        effective: SshEffectiveIdentity,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GhCacheKey {
    gh_bin: Option<FileStamp>,
    gh_bin_path: PathBuf,
    home: Option<PathBuf>,
    gh_config_dir: Option<PathBuf>,
    xdg_config_home: Option<PathBuf>,
    gh_token_hash: Option<u64>,
    github_token_hash: Option<u64>,
    hosts_stamp: Option<FileStamp>,
    config_stamp: Option<FileStamp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ConfiguredGhHostsKey {
    gh_host: Option<String>,
    config_dir: Option<PathBuf>,
    hosts_stamp: Option<FileStamp>,
    config_stamp: Option<FileStamp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GlobalGitConfigKey {
    system_stamp: Option<FileStamp>,
    xdg_stamp: Option<FileStamp>,
    home_stamp: Option<FileStamp>,
}

#[derive(Debug, Clone, Default)]
struct GlobalGitConfigSummary {
    remote_safe: bool,
    email_safe: bool,
    user_email: Option<String>,
}

#[derive(Debug, Clone)]
struct CustomRemoteProject {
    canonical_path: PathBuf,
    common_dir: Option<PathBuf>,
}

/// Summary of the GitHub identity TerminalX acts as on this computer (PRO-161, PRO-260).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountGithubIdentity {
    /// Active GitHub username TerminalX uses for local `gh`/PR operations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
    /// Where the active login came from: `"pat"` or `"gh"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// OAuth scopes reported by `gh` or the configured PAT.
    #[serde(default)]
    pub scopes: Vec<String>,
    /// Whether a GitHub personal access token is stored in the Keychain.
    pub pat_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pat_kind: Option<String>,
    /// Whether the `gh` CLI is installed on PATH.
    pub gh_installed: bool,
    /// Active account in `gh` itself (even when overridden by a PAT).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gh_login: Option<String>,
    pub hostname: String,
}

/// Drop cached GitHub identities after credentials change (e.g. PAT set/removed).
pub fn invalidate_cache() {
    if let Ok(mut known) = KNOWN.lock() {
        *known = None;
    }
    if let Ok(mut account) = ACCOUNT_KNOWN.lock() {
        *account = None;
    }
    if let Some(cache) = SSH_GREETING_CACHE.get() {
        cache.clear();
    }
    if let Some(cache) = GH_LOGIN_CACHE.get() {
        cache.clear();
    }
    if let Ok(mut hosts) = CONFIGURED_GH_HOSTS_CACHE.lock() {
        *hosts = None;
    }
    if let Ok(mut global_git) = GLOBAL_GIT_CONFIG_CACHE.lock() {
        *global_git = None;
    }
    if let Ok(mut custom_remotes) = CUSTOM_REMOTES_CACHE.lock() {
        *custom_remotes = None;
    }
}

/// The global GitHub identity TerminalX acts as on this computer: PAT when
/// configured, otherwise the `gh` CLI's active account.
pub fn account_identity(refresh: bool) -> AccountGithubIdentity {
    let _request = crate::github_process::scope();
    if !refresh {
        let known = ACCOUNT_KNOWN.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, answer)) = known.as_ref() {
            if at.elapsed() < KEEP {
                return answer.clone();
            }
        }
    }
    let pat = crate::github_pat::ensure_loaded();
    let gh_installed = crate::github::available();
    let hostname = std::env::var("GH_HOST")
        .ok()
        .filter(|h| !h.trim().is_empty())
        .unwrap_or_else(|| "github.com".into());
    let (gh_login, gh_scopes) = if gh_installed {
        gh_active_status_without_pat(&hostname)
    } else {
        (None, Vec::new())
    };
    let answer = if pat.configured {
        AccountGithubIdentity {
            login: pat.login.clone(),
            source: Some("pat".into()),
            scopes: pat.scopes.clone(),
            pat_configured: true,
            pat_kind: pat.token_kind.clone(),
            gh_installed,
            gh_login,
            hostname,
        }
    } else {
        AccountGithubIdentity {
            source: gh_login.as_ref().map(|_| "gh".into()),
            login: gh_login.clone(),
            scopes: gh_scopes,
            pat_configured: false,
            pat_kind: None,
            gh_installed,
            gh_login,
            hostname,
        }
    };
    if !crate::github_process::ticket().valid() {
        return answer;
    }
    let mut known = ACCOUNT_KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    *known = Some((Instant::now(), answer.clone()));
    answer
}

/// Local-only `owner/repo` lookup that reads `.git/config` directly when safe,
/// falling back to `git` for `insteadOf`, `include`, worktree config, or custom remotes.
pub fn github_repo_fast(cwd: &Path) -> Option<String> {
    if let Some(repo) = crate::issues::cloud_project_repo(cwd) {
        return Some(repo);
    }
    let (remote, _) = read_local_git_metadata(cwd, false);
    remote.as_deref().and_then(crate::issues::github_repo_from_url)
}

/// The account the project at `cwd` is connected to; a fresh answer when `refresh`.
pub fn identity(cwd: &Path, refresh: bool) -> GithubIdentity {
    let _request = crate::github_process::scope();
    if !refresh && crate::github_process::ticket().valid() {
        let known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, answer)) = known.as_ref().and_then(|map| map.get(cwd)) {
            let ttl = if answer.login.is_some() { KEEP } else { NEGATIVE_KEEP };
            if at.elapsed() < ttl {
                return answer.clone();
            }
        }
    }
    let answer = look_up(cwd, refresh);
    // A disabled/cancelled lookup returns local metadata, without caching a
    // missing login for ten minutes after privacy is turned off again.
    if !crate::github_process::ticket().valid() { return answer; }
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    known.get_or_insert_with(HashMap::new).insert(cwd.to_path_buf(), (Instant::now(), answer.clone()));
    answer
}

fn look_up(cwd: &Path, refresh: bool) -> GithubIdentity {
    let (remote, email) = read_local_git_metadata(cwd, true);
    let repo = remote.as_deref().and_then(crate::issues::github_repo_from_url);
    let remote_host = remote.as_deref().map(|url| remote_host_kind(url).to_string());
    // Never wait on or read cached network identities when data privacy mode
    // has disabled or revoked this request's ticket.
    if !crate::github_process::ticket().valid() {
        return GithubIdentity { login: None, source: None, email, repo, remote_host };
    }
    // Probe SSH only when origin is an explicit SSH remote on GitHub (or an
    // explicitly configured `gh` host) with a validated hostname. Never fall
    // back to contacting github.com on `file://`, HTTPS, missing, or unknown
    // remotes.
    let configured = configured_gh_hosts();
    let greeted = ssh_probe_host(remote.as_deref(), &configured)
        .and_then(|host| ssh_login_cached(cwd, &host, refresh));
    if !crate::github_process::ticket().valid() {
        return GithubIdentity { login: None, source: None, email, repo, remote_host };
    }
    match greeted {
        Some(login) => GithubIdentity { login: Some(login), source: Some("ssh".into()), email, repo, remote_host },
        None => {
            let pat = crate::github_pat::cached_status();
            if pat.configured && pat.login.is_some() {
                GithubIdentity { login: pat.login, source: Some("pat".into()), email, repo, remote_host }
            } else {
                let login = gh_active_login_cached(refresh);
                if !crate::github_process::ticket().valid() {
                    return GithubIdentity { login: None, source: None, email, repo, remote_host };
                }
                GithubIdentity { source: login.as_ref().map(|_| "gh".into()), login, email, repo, remote_host }
            }
        }
    }
}

fn gh_config_dir() -> Option<PathBuf> {
    [("GH_CONFIG_DIR", ""), ("XDG_CONFIG_HOME", "gh")]
        .into_iter()
        .find_map(|(key, suffix)| std::env::var_os(key).filter(|v| !v.is_empty()).map(|p| PathBuf::from(p).join(suffix)))
        .or_else(|| {
            #[cfg(windows)]
            if let Some(path) = std::env::var_os("AppData").filter(|v| !v.is_empty()) {
                return Some(PathBuf::from(path).join("GitHub CLI"));
            }
            dirs::home_dir().map(|home| home.join(".config/gh"))
        })
}

/// Hosts explicitly configured in `gh` (`GH_HOST`, `hosts.yml`, or legacy
/// `config.yml`). Only host names are read; tokens are ignored.
fn configured_gh_hosts() -> BTreeSet<String> {
    let gh_host = std::env::var("GH_HOST").ok();
    let config_dir = gh_config_dir();
    let key = ConfiguredGhHostsKey {
        gh_host: gh_host.clone(),
        hosts_stamp: config_dir.as_deref().and_then(|dir| file_stamp(&dir.join("hosts.yml"))),
        config_stamp: config_dir.as_deref().and_then(|dir| file_stamp(&dir.join("config.yml"))),
        config_dir: config_dir.clone(),
    };
    {
        let cached = CONFIGURED_GH_HOSTS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_key, cached_hosts)) = cached.as_ref() {
            if *cached_key == key {
                return cached_hosts.clone();
            }
        }
    }
    let mut hosts = BTreeSet::new();
    if let Some(gh_host) = gh_host {
        let host = gh_host.trim().trim_end_matches('.').to_ascii_lowercase();
        if !host.is_empty() && crate::ssh_containment::validate_hostname(&host).is_ok() {
            hosts.insert(host);
        }
    }
    if let Some(dir) = config_dir {
        hosts.extend(configured_gh_hosts_in(&dir));
    }
    let mut cached = CONFIGURED_GH_HOSTS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *cached = Some((key, hosts.clone()));
    hosts
}

fn has_git_config_env_overrides() -> bool {
    [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_CONFIG",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
    ]
    .into_iter()
    .any(|name| std::env::var_os(name).is_some())
}

/// Resolve `(git_dir, common_dir)` directly from `cwd/.git` without spawning `git`.
/// Returns `None` for non-repo folders, bare repos, or subdirectories so callers fall back to `git`.
fn resolve_git_dirs(cwd: &Path) -> Option<(PathBuf, PathBuf)> {
    let dot_git = cwd.join(".git");
    let meta = std::fs::metadata(&dot_git).ok()?;
    if meta.is_dir() {
        return Some((dot_git.clone(), dot_git));
    }
    if meta.is_file() {
        let content = std::fs::read_to_string(&dot_git).ok()?;
        let raw_gitdir = content.lines().next()?.strip_prefix("gitdir:")?.trim();
        if raw_gitdir.is_empty() {
            return None;
        }
        let git_dir = {
            let p = PathBuf::from(raw_gitdir);
            if p.is_absolute() { p } else { cwd.join(p) }
        };
        let common_dir = match std::fs::read_to_string(git_dir.join("commondir")) {
            Ok(raw) => {
                let rel = raw.trim();
                if rel.is_empty() {
                    git_dir.clone()
                } else {
                    let p = PathBuf::from(rel);
                    if p.is_absolute() { p } else { git_dir.join(p) }
                }
            }
            Err(_) => git_dir.clone(),
        };
        return Some((git_dir, common_dir));
    }
    None
}

#[derive(Debug, Default)]
struct ParsedGitConfig {
    remote_origin_url: Option<String>,
    user_email: Option<String>,
    has_include: bool,
    has_url_rewrite: bool,
    has_remote_section: bool,
    has_worktree_config: bool,
}

/// Parse a Git INI config file for `[remote "origin"] url` and `[user] email`,
/// returning `None` if syntax requiring full `git` resolution (multiline escapes,
/// complex section quoting) is encountered.
fn parse_git_config(text: &str) -> Option<ParsedGitConfig> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Section {
        Other,
        RemoteOrigin,
        User,
    }

    let mut out = ParsedGitConfig::default();
    let mut section = Section::Other;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        // Multiline continuations (`\` at end of line) fall back to `git`.
        if line.ends_with('\\') {
            return None;
        }
        if line.starts_with('[') {
            let end = line.find(']')?;
            let trailing = line[end + 1..].trim();
            if !trailing.is_empty() && !trailing.starts_with('#') && !trailing.starts_with(';') {
                // Inline key=value on a section header line: let `git` handle it.
                return None;
            }
            let header = line[1..end].trim();
            let (name, subsection) = if let Some(quote_start) = header.find('"') {
                let name = header[..quote_start].trim();
                let rest = &header[quote_start + 1..];
                let quote_end = rest.rfind('"')?;
                if !rest[quote_end + 1..].trim().is_empty() {
                    return None;
                }
                let sub = &rest[..quote_end];
                if sub.contains('\\') || sub.contains('"') {
                    return None;
                }
                (name, Some(sub))
            } else if header.contains('.') {
                // Legacy `[section.subsection]` syntax: fall back to `git`.
                return None;
            } else {
                (header, None)
            };

            if name.eq_ignore_ascii_case("include") || name.eq_ignore_ascii_case("includeif") {
                out.has_include = true;
                section = Section::Other;
            } else if name.eq_ignore_ascii_case("url") {
                out.has_url_rewrite = true;
                section = Section::Other;
            } else if name.eq_ignore_ascii_case("remote") {
                out.has_remote_section = true;
                section = if subsection == Some("origin") { Section::RemoteOrigin } else { Section::Other };
            } else if name.eq_ignore_ascii_case("user") && subsection.is_none() {
                section = Section::User;
            } else {
                section = Section::Other;
            }
            continue;
        }

        let Some((raw_key, raw_val)) = line.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        if key.eq_ignore_ascii_case("insteadof") || key.eq_ignore_ascii_case("pushinsteadof") {
            out.has_url_rewrite = true;
            continue;
        }
        if key.eq_ignore_ascii_case("worktreeconfig") {
            out.has_worktree_config = true;
            continue;
        }

        match section {
            Section::RemoteOrigin if key.eq_ignore_ascii_case("url") => {
                let value = parse_git_config_value(raw_val)?;
                out.remote_origin_url = (!value.is_empty()).then_some(value);
            }
            Section::User if key.eq_ignore_ascii_case("email") => {
                let value = parse_git_config_value(raw_val)?;
                out.user_email = (!value.is_empty()).then_some(value);
            }
            _ => {}
        }
    }

    Some(out)
}

fn parse_git_config_value(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    let mut in_quotes = false;
    let mut chars = raw.trim_start().chars();
    let mut trailing_unquoted_ws = 0usize;

    while let Some(ch) = chars.next() {
        if !in_quotes && (ch == '#' || ch == ';') {
            break;
        }
        if ch == '"' {
            in_quotes = !in_quotes;
            trailing_unquoted_ws = 0;
            continue;
        }
        if ch == '\\' {
            let escaped = chars.next()?;
            match escaped {
                '\\' => out.push('\\'),
                '"' => out.push('"'),
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'b' => out.push('\u{0008}'),
                _ => return None,
            }
            trailing_unquoted_ws = 0;
            continue;
        }
        out.push(ch);
        if !in_quotes && ch.is_whitespace() {
            trailing_unquoted_ws += ch.len_utf8();
        } else {
            trailing_unquoted_ws = 0;
        }
    }
    if in_quotes {
        return None;
    }
    if trailing_unquoted_ws > 0 {
        out.truncate(out.len() - trailing_unquoted_ws);
    }
    Some(out)
}

fn global_git_config_summary() -> GlobalGitConfigSummary {
    let system_path = PathBuf::from("/etc/gitconfig");
    let xdg_path = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(|p| PathBuf::from(p).join("git/config"))
        .or_else(|| dirs::home_dir().map(|h| h.join(".config/git/config")));
    let home_path = dirs::home_dir().map(|h| h.join(".gitconfig"));

    let key = GlobalGitConfigKey {
        system_stamp: file_stamp(&system_path),
        xdg_stamp: xdg_path.as_deref().and_then(file_stamp),
        home_stamp: home_path.as_deref().and_then(file_stamp),
    };
    {
        let cached = GLOBAL_GIT_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_key, summary)) = cached.as_ref() {
            if *cached_key == key {
                return summary.clone();
            }
        }
    }

    let mut summary = GlobalGitConfigSummary {
        remote_safe: true,
        email_safe: true,
        user_email: None,
    };

    // Git applies system < XDG < home; later entries override earlier ones.
    let paths: [Option<&Path>; 3] = [
        Some(system_path.as_path()),
        xdg_path.as_deref(),
        home_path.as_deref(),
    ];
    for path in paths.into_iter().flatten() {
        let Ok(meta) = std::fs::metadata(path) else { continue };
        if !meta.is_file() {
            continue;
        }
        if meta.len() > MAX_DIRECT_CONFIG_BYTES {
            summary.remote_safe = false;
            summary.email_safe = false;
            continue;
        }
        let Ok(text) = std::fs::read_to_string(path) else {
            summary.remote_safe = false;
            summary.email_safe = false;
            continue;
        };
        let Some(parsed) = parse_git_config(&text) else {
            summary.remote_safe = false;
            summary.email_safe = false;
            continue;
        };
        if parsed.has_include {
            summary.remote_safe = false;
            summary.email_safe = false;
        }
        if parsed.has_url_rewrite || parsed.has_remote_section {
            summary.remote_safe = false;
        }
        if let Some(email) = parsed.user_email {
            summary.user_email = Some(email);
        }
    }

    let mut cached = GLOBAL_GIT_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *cached = Some((key, summary.clone()));
    summary
}

fn project_uses_custom_remote(cwd: &Path, common_dir: Option<&Path>) -> bool {
    let projects_file = crate::store::root().ok().map(|root| root.join("projects.json"));
    let stamp = projects_file.as_deref().and_then(file_stamp);
    let configured: Vec<CustomRemoteProject> = {
        let cached = CUSTOM_REMOTES_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_stamp, entries)) = cached.as_ref() {
            if *cached_stamp == stamp {
                entries.clone()
            } else {
                drop(cached);
                reload_custom_remote_projects(stamp)
            }
        } else {
            drop(cached);
            reload_custom_remote_projects(stamp)
        }
    };
    if configured.is_empty() {
        return false;
    }
    let target = crate::paths::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let target_common = common_dir.map(|dir| crate::paths::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()));
    configured.iter().any(|entry| {
        entry.canonical_path == target
            || target.starts_with(&entry.canonical_path)
            || target_common.as_ref().is_some_and(|c| entry.common_dir.as_ref() == Some(c))
    })
}

fn reload_custom_remote_projects(stamp: Option<FileStamp>) -> Vec<CustomRemoteProject> {
    let mut entries = Vec::new();
    if let Ok((projects, _)) = crate::store::projects::list() {
        for project in projects {
            if project.repository_settings.remote.as_deref().map(str::trim).is_some_and(|r| !r.is_empty()) {
                let path = Path::new(&project.path);
                let canonical_path = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
                let common_dir = resolve_git_dirs(&canonical_path)
                    .map(|(_, common)| crate::paths::canonicalize(&common).unwrap_or(common));
                entries.push(CustomRemoteProject { canonical_path, common_dir });
            }
        }
    }
    let mut cached = CUSTOM_REMOTES_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *cached = Some((stamp, entries.clone()));
    entries
}

/// Read `(remote_url, user_email)` directly from `.git/config` + global git config
/// when safe, falling back to `git` for any non-trivial config or repository layout.
fn read_local_git_metadata(cwd: &Path, need_email: bool) -> (Option<String>, Option<String>) {
    let mut fast_remote: Option<Option<String>> = None;
    let mut fast_email: Option<Option<String>> = if need_email { None } else { Some(None) };

    if !has_git_config_env_overrides() {
        if let Some((git_dir, common_dir)) = resolve_git_dirs(cwd) {
            let config_path = common_dir.join("config");
            let has_worktree_cfg = git_dir.join("config.worktree").exists();
            if !has_worktree_cfg {
                if let Ok(meta) = std::fs::metadata(&config_path) {
                    if meta.is_file() && meta.len() <= MAX_DIRECT_CONFIG_BYTES {
                        if let Ok(text) = std::fs::read_to_string(&config_path) {
                            if let Some(parsed) = parse_git_config(&text) {
                                if !parsed.has_include && !parsed.has_url_rewrite && !parsed.has_worktree_config {
                                    let global = global_git_config_summary();
                                    if global.remote_safe && !project_uses_custom_remote(cwd, Some(&common_dir)) {
                                        fast_remote = Some(parsed.remote_origin_url);
                                    }
                                    if need_email {
                                        if parsed.user_email.is_some() {
                                            fast_email = Some(parsed.user_email);
                                        } else if global.email_safe {
                                            fast_email = Some(global.user_email);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let remote = fast_remote.unwrap_or_else(|| crate::git::remote_url(cwd));
    let email = fast_email.unwrap_or_else(|| {
        crate::git::run(cwd, &["config", "--get", "user.email"])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    (remote, email)
}

fn configured_gh_hosts_in(config_dir: &Path) -> BTreeSet<String> {
    type Hosts = std::collections::BTreeMap<String, serde::de::IgnoredAny>;
    #[derive(Deserialize, Default)]
    struct Config { #[serde(default)] hosts: Hosts }
    let hosts: Hosts = std::fs::read(config_dir.join("hosts.yml")).ok()
        .and_then(|bytes| serde_yaml::from_slice(&bytes).ok()).unwrap_or_default();
    let hosts = if hosts.is_empty() {
        std::fs::read(config_dir.join("config.yml")).ok()
            .and_then(|bytes| serde_yaml::from_slice::<Config>(&bytes).ok()).unwrap_or_default().hosts
    } else {
        hosts
    };
    hosts.into_keys()
        .map(|host| host.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|host| crate::ssh_containment::validate_hostname(host).is_ok())
        .collect()
}

/// Whether `remote` may be probed via SSH greeting, returning the validated
/// SSH host/alias when allowed.
///
/// Multi-label `github.<other>` domains (such as `github.attacker.com`) are
/// NOT probed unless explicitly listed in `configured_gh_hosts`; only
/// `github.com`, `*.github.com` (with valid non-empty labels), single-label
/// `github` / `github-*` SSH aliases, or explicitly configured `gh` hosts are
/// permitted.
fn ssh_probe_host(remote: Option<&str>, configured_gh_hosts: &BTreeSet<String>) -> Option<String> {
    let url = remote?.trim();
    if url.is_empty() {
        return None;
    }
    let host = ssh_host(url)?;
    crate::ssh_containment::validate_hostname(&host).ok()?;
    let normalized = host.to_ascii_lowercase();
    let single_label_github_alias = !normalized.contains('.')
        && (normalized == "github"
            || normalized.strip_prefix("github").is_some_and(|suffix| suffix.starts_with('-') && suffix.len() > 1));
    let trusted_github_domain = normalized == "github.com" || normalized.ends_with(".github.com");
    let allowed = trusted_github_domain || single_label_github_alias || configured_gh_hosts.contains(&normalized);
    allowed.then_some(host)
}

/// Where a remote is hosted, by the name of its host: `github` (an SSH alias
/// such as `github-work` included), `gitlab`, or `other`.
pub fn remote_host_kind(url: &str) -> &'static str {
    match classify_remote_host(url) {
        RemoteHost::Github => "github",
        RemoteHost::Gitlab => "gitlab",
        RemoteHost::Other | RemoteHost::Unknown => "other",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteHost {
    Github,
    Gitlab,
    /// A recognized non-GitHub forge or a local path.
    Other,
    /// An opaque SSH alias or custom domain; gh may know its forge.
    Unknown,
}

pub(crate) fn classify_remote_host(url: &str) -> RemoteHost {
    let url = url.trim();
    let host = if url.contains("://") {
        let Ok(parsed) = url::Url::parse(url) else { return RemoteHost::Unknown; };
        if parsed.scheme() == "file" { return RemoteHost::Other; }
        let Some(host) = parsed.host_str() else { return RemoteHost::Unknown; };
        host.to_string()
    } else {
        let Some(host) = ssh_host(url) else { return RemoteHost::Other; };
        host
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    // Match host labels and conventional single-label SSH aliases, never a
    // substring in a username, repository path or unrelated hostname.
    let alias = |name: &str| !host.contains('.') && (host == name || host.strip_prefix(name).is_some_and(|suffix| suffix.starts_with('-') && suffix.len() > 1));
    let named = |name: &str| host.split('.').any(|label| label == name) || alias(name);
    // Non-GitHub labels take precedence, e.g. github.gitlab.example.com.
    if named("gitlab") {
        RemoteHost::Gitlab
    } else if named("bitbucket") || named("gitea") || named("gogs") || host == "codeberg.org" || host.ends_with(".codeberg.org") || host == "sr.ht" || host.ends_with(".sr.ht") {
        RemoteHost::Other
    } else if host == "github.com" || host.ends_with(".github.com") || alias("github") || (host.starts_with("github.") && !host.starts_with("github.com.")) {
        RemoteHost::Github
    } else {
        RemoteHost::Unknown
    }
}

/// The host an SSH remote is reached at: `github-work` for
/// `git@github-work:owner/name.git`, `github.com` for `ssh://git@github.com/…`.
/// `None` for anything that is not SSH.
pub fn ssh_host(url: &str) -> Option<String> {
    let url = url.trim();
    if let Some(rest) = url.strip_prefix("ssh://") {
        let authority = rest.split('/').next()?;
        let host = authority.rsplit('@').next()?.split(':').next()?;
        return (!host.is_empty()).then(|| host.to_string());
    }
    if url.contains("://") {
        return None;
    }
    // scp-like: [user@]host:path
    let (before, _) = url.split_once(':')?;
    let host = before.rsplit('@').next()?;
    (!host.is_empty() && !host.contains('/')).then(|| host.to_string())
}

/// What GitHub says to a key: `Hi name! You've successfully authenticated…`.
pub fn login_in_greeting(text: &str) -> Option<String> {
    let start = text.find("Hi ")? + 3;
    let rest = &text[start..];
    let end = rest.find('!')?;
    let login = rest[..end].trim();
    (!login.is_empty() && !login.contains(char::is_whitespace)).then(|| login.to_string())
}

/// The active account in `gh auth status`: the `account name` (or older
/// `as name`) line that an `Active account: true` line follows.
pub fn active_login_in_status(text: &str) -> Option<String> {
    let mut current: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.split("Logged in to ").nth(1) {
            let words: Vec<&str> = rest.split_whitespace().collect();
            let login = words.iter().position(|w| *w == "account" || *w == "as").and_then(|i| words.get(i + 1)).map(|w| w.trim_matches(|c: char| !c.is_alphanumeric() && c != '-').to_string());
            current = login.filter(|l| !l.is_empty());
        } else if line.contains("Active account: true") && current.is_some() {
            return current;
        }
    }
    None
}

fn ssh_config_has_match_or_include(text: &str) -> bool {
    text.lines().any(|line| {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            return false;
        }
        let keyword = trimmed
            .split(|c: char| c.is_whitespace() || c == '=')
            .next()
            .unwrap_or("");
        keyword.eq_ignore_ascii_case("match") || keyword.eq_ignore_ascii_case("include")
    })
}

fn ssh_env_fingerprint(ssh_bin: &Path) -> SshEnvFingerprint {
    let home = dirs::home_dir();
    let user_config_path = home.as_ref().map(|h| h.join(".ssh/config"));
    let (user_config_hash, user_config_stamp, may_depend_on_cwd) = match user_config_path.as_deref() {
        Some(path) => match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => {
                let stamp = file_stamp(path);
                if meta.len() > MAX_DIRECT_CONFIG_BYTES {
                    (None, stamp, true)
                } else {
                    match std::fs::read(path) {
                        Ok(bytes) => {
                            let hash = fnv1a_64(&bytes);
                            let dynamic = std::str::from_utf8(&bytes)
                                .map(ssh_config_has_match_or_include)
                                .unwrap_or(true);
                            (Some(hash), stamp, dynamic)
                        }
                        Err(_) => (None, stamp, true),
                    }
                }
            }
            _ => (None, None, false),
        },
        None => (None, None, false),
    };
    let system_config_stamp = file_stamp(Path::new("/etc/ssh/ssh_config"));
    SshEnvFingerprint {
        ssh_bin: file_stamp(ssh_bin),
        ssh_bin_path: ssh_bin.to_path_buf(),
        home,
        auth_sock: std::env::var("SSH_AUTH_SOCK").ok(),
        user_config_hash,
        user_config_stamp,
        system_config_stamp,
        may_depend_on_cwd,
    }
}

fn ssh_effective_identity(bytes: &[u8]) -> Option<SshEffectiveIdentity> {
    let text = std::str::from_utf8(bytes).ok()?;
    let mut hostname = String::new();
    let mut port = String::new();
    let mut user = String::new();
    let mut identities_only = String::new();
    let mut identity_agent = String::new();
    let mut identity_files = Vec::new();
    let mut certificate_files = Vec::new();
    for line in text.lines() {
        let Some((key, value)) = line.split_once(char::is_whitespace) else { continue };
        let value = value.trim();
        match key.to_ascii_lowercase().as_str() {
            "hostname" => hostname = value.to_string(),
            "port" => port = value.to_string(),
            "user" => user = value.to_string(),
            "identitiesonly" => identities_only = value.to_ascii_lowercase(),
            "identityagent" => identity_agent = value.to_string(),
            "identityfile" => identity_files.push(value.to_string()),
            "certificatefile" => certificate_files.push(value.to_string()),
            _ => {}
        }
    }
    Some(SshEffectiveIdentity {
        hostname,
        port,
        user,
        identities_only,
        identity_agent,
        identity_files,
        certificate_files,
    })
}

fn build_ssh_command(ssh: &Path, cwd: &Path) -> Command {
    let mut command = Command::new(ssh);
    command
        .current_dir(cwd)
        .env("PATH", crate::binpath::login_path())
        .args(crate::ssh_containment::IDENTITY_PROBE_OPTIONS);
    command
}

fn ssh_probe_effective_config(ssh: &Path, cwd: &Path, destination: &str) -> Option<Vec<u8>> {
    // Destination control options do not constrain a nested ProxyJump client.
    // Verify the effective route and read-only host-key policy before any connection.
    let mut probe = build_ssh_command(ssh, cwd);
    probe.args(["-G", "--", destination]);
    let configuration = crate::github_process::output(probe, SSH_PATIENCE, None).ok()?;
    if !configuration.status.success() {
        return None;
    }
    crate::ssh_containment::direct_identity_probe_configuration(&configuration.stdout).ok()?;
    Some(configuration.stdout)
}

fn ssh_connect_login(ssh: &Path, cwd: &Path, destination: &str) -> Option<String> {
    let mut command = build_ssh_command(ssh, cwd);
    command
        .args(crate::ssh_containment::OPTIONS)
        .args(["--", destination]);
    // GitHub closes the greeting with exit 1; it is not a success check.
    let out = crate::github_process::output(command, SSH_PATIENCE, None).ok()?;
    let mut text = String::from_utf8_lossy(&out.stderr).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stdout));
    login_in_greeting(&text)
}

fn ssh_login_cached(cwd: &Path, host: &str, refresh: bool) -> Option<String> {
    crate::ssh_containment::validate_hostname(host).ok()?;
    if !crate::github_process::ticket().valid() {
        return None;
    }
    let ssh = crate::binpath::resolve("ssh").unwrap_or_else(|| PathBuf::from("ssh"));
    let _request = crate::github_process::scope();
    let env = ssh_env_fingerprint(&ssh);
    let destination = format!("git@{host}");
    let normalized_host = host.to_ascii_lowercase();

    if !env.may_depend_on_cwd {
        let key = SshCacheKey::Host { env, host: normalized_host };
        return ssh_greeting_cache().get_or_probe(
            key,
            refresh,
            KEEP,
            NEGATIVE_KEEP,
            || crate::github_process::ticket().valid(),
            || {
                ssh_probe_effective_config(&ssh, cwd, &destination)?;
                ssh_connect_login(&ssh, cwd, &destination)
            },
        );
    }

    // When `~/.ssh/config` contains `Match` or `Include` directives, `ssh -G` may
    // select a different key per folder; inspect it in `cwd` and still deduplicate
    // the network SSH handshake by effective host/key parameters.
    let config_stdout = ssh_probe_effective_config(&ssh, cwd, &destination)?;
    let effective = ssh_effective_identity(&config_stdout)?;
    let key = SshCacheKey::Effective {
        env,
        host: normalized_host,
        effective,
    };
    ssh_greeting_cache().get_or_probe(
        key,
        refresh,
        KEEP,
        NEGATIVE_KEEP,
        || crate::github_process::ticket().valid(),
        || ssh_connect_login(&ssh, cwd, &destination),
    )
}

/// The active account's token scopes in `gh auth status` (`Token scopes: 'repo', 'read:org'`).
pub fn active_scopes_in_status(text: &str) -> Vec<String> {
    let mut active_block = false;
    let mut current_scopes = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.contains("Logged in to ") {
            if active_block && !current_scopes.is_empty() {
                return current_scopes;
            }
            active_block = false;
            current_scopes.clear();
        } else if line.contains("Active account: true") {
            active_block = true;
        } else if let Some(rest) = line.split("Token scopes:").nth(1) {
            current_scopes = rest
                .split(',')
                .map(|part| part.trim().trim_matches('\'').trim_matches('"').trim())
                .filter(|scope| !scope.is_empty())
                .map(String::from)
                .collect();
        }
    }
    if active_block { current_scopes } else { Vec::new() }
}

fn gh_active_status_without_pat(hostname: &str) -> (Option<String>, Vec<String>) {
    let Some(gh) = crate::binpath::resolve("gh") else { return (None, Vec::new()); };
    let mut command = Command::new(gh);
    command
        .env("PATH", crate::binpath::login_path())
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN")
        .args(["auth", "status", "--hostname", hostname]);
    let Ok(out) = crate::github_process::output(command, crate::github_process::TIMEOUT, None) else {
        return (None, Vec::new());
    };
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    (active_login_in_status(&text), active_scopes_in_status(&text))
}

fn gh_cache_key(gh: &Path) -> GhCacheKey {
    let config_dir = gh_config_dir();
    GhCacheKey {
        gh_bin: file_stamp(gh),
        gh_bin_path: gh.to_path_buf(),
        home: dirs::home_dir(),
        gh_config_dir: std::env::var_os("GH_CONFIG_DIR").map(PathBuf::from),
        xdg_config_home: std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from),
        gh_token_hash: std::env::var("GH_TOKEN").ok().map(|v| fnv1a_64(v.as_bytes())),
        github_token_hash: std::env::var("GITHUB_TOKEN").ok().map(|v| fnv1a_64(v.as_bytes())),
        hosts_stamp: config_dir.as_deref().and_then(|dir| file_stamp(&dir.join("hosts.yml"))),
        config_stamp: config_dir.as_deref().and_then(|dir| file_stamp(&dir.join("config.yml"))),
    }
}

fn gh_active_login_cached(refresh: bool) -> Option<String> {
    if !crate::github_process::ticket().valid() {
        return None;
    }
    let gh = crate::binpath::resolve("gh")?;
    let key = gh_cache_key(&gh);
    gh_login_cache().get_or_probe(
        key,
        refresh,
        KEEP,
        NEGATIVE_KEEP,
        || crate::github_process::ticket().valid(),
        || gh_active_login(&gh),
    )
}

fn gh_active_login(gh: &Path) -> Option<String> {
    let mut command = Command::new(gh);
    command.env("PATH", crate::binpath::login_path())
        .env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1")
        .args(["auth", "status", "--hostname", "github.com"]);
    crate::github_pat::apply_to_command(&mut command);
    let out = crate::github_process::output(command, crate::github_process::TIMEOUT, None).ok()?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    active_login_in_status(&text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_host_of_an_ssh_remote_is_its_alias_and_other_remotes_have_none() {
        assert_eq!(ssh_host("git@github-work:terminalx-ai/terminalx.git").as_deref(), Some("github-work"));
        assert_eq!(ssh_host("git@github.com:owner/name.git").as_deref(), Some("github.com"));
        assert_eq!(ssh_host("ssh://git@github.com/owner/name.git").as_deref(), Some("github.com"));
        assert_eq!(ssh_host("ssh://git@github.com:22/owner/name.git").as_deref(), Some("github.com"));
        assert_eq!(ssh_host("https://github.com/owner/name.git"), None);
        assert_eq!(ssh_host("/Users/me/bare.git"), None);
    }

    #[test]
    fn a_remote_is_placed_on_github_gitlab_or_elsewhere_by_its_host() {
        assert_eq!(remote_host_kind("git@github.com:owner/name.git"), "github");
        assert_eq!(remote_host_kind("git@github-work:terminalx-ai/terminalx.git"), "github");
        assert_eq!(remote_host_kind("https://github.com/owner/name"), "github");
        assert_eq!(remote_host_kind("git@gitlab.com:group/sub/name.git"), "gitlab");
        assert_eq!(remote_host_kind("https://gitlab.example.com/group/name.git"), "gitlab");
        assert_eq!(remote_host_kind("ssh://git@gitlab.com:2222/group/name.git"), "gitlab");
        assert_eq!(remote_host_kind("https://user@bitbucket.org/team/name.git"), "other");
        assert_eq!(remote_host_kind("/Users/me/bare.git"), "other");
    }

    #[test]
    fn host_classification_matches_labels_and_distinguishes_unknown_hosts() {
        for (remote, expected) in [
            ("https://GITHUB.COM./owner/name.git", RemoteHost::Github),
            ("git@github-work:owner/name.git", RemoteHost::Github),
            ("https://github.example.com/owner/name.git", RemoteHost::Github),
            ("https://github.com.evil.test/owner/name.git", RemoteHost::Unknown),
            ("https://notgithub.com/owner/name.git", RemoteHost::Unknown),
            ("git@mygithub:owner/name.git", RemoteHost::Unknown),
            ("https://github.com@code.example.com/owner/name.git", RemoteHost::Unknown),
            ("https://code.example.com/github.com/name.git", RemoteHost::Unknown),
            ("https://mirror-of-github.gitlab.example/owner/name.git", RemoteHost::Gitlab),
            ("https://github.gitlab.example.com/owner/name.git", RemoteHost::Gitlab),
            ("git@gitlab-work:owner/name.git", RemoteHost::Gitlab),
            ("https://user@BITBUCKET.ORG:443/owner/name.git", RemoteHost::Other),
            ("ssh://git@bitbucket.example.com:7999/owner/name.git", RemoteHost::Other),
            ("https://gitea.example.com/owner/name.git", RemoteHost::Other),
            ("https://codeberg.org/owner/name.git", RemoteHost::Other),
            ("git@git.sr.ht:~owner/name", RemoteHost::Other),
            ("file:///tmp/github.com/name.git", RemoteHost::Other),
            ("../github.com/name.git", RemoteHost::Other),
            ("git@work:owner/name.git", RemoteHost::Unknown),
        ] {
            assert_eq!(classify_remote_host(remote), expected, "{remote}");
        }
        assert_eq!(remote_host_kind("https://github.com.evil.test/owner/name.git"), "other");
        assert_eq!(remote_host_kind("https://mirror-of-github.gitlab.example/owner/name.git"), "gitlab");
    }

    #[test]
    fn the_greeting_names_the_account_and_nothing_else_does() {
        assert_eq!(login_in_greeting("Hi dalpattapaniya! You've successfully authenticated, but GitHub does not provide shell access.\n").as_deref(), Some("dalpattapaniya"));
        assert_eq!(login_in_greeting("Warning: Permanently added 'github.com' to the list of known hosts.\r\nHi trade100x! You've successfully authenticated").as_deref(), Some("trade100x"));
        assert_eq!(login_in_greeting("git@github.com: Permission denied (publickey)."), None);
        assert_eq!(login_in_greeting("ssh: connect to host github.com port 22: Operation timed out"), None);
        assert_eq!(login_in_greeting("Hi there friend! nope"), None);
    }

    #[test]
    fn the_active_gh_account_is_the_one_marked_active_whatever_the_wording() {
        let status = "github.com\n  ✓ Logged in to github.com account dalpattapaniya (keyring)\n  - Active account: true\n  - Git operations protocol: ssh\n\n  ✓ Logged in to github.com account trade100x (keyring)\n  - Active account: false\n";
        assert_eq!(active_login_in_status(status).as_deref(), Some("dalpattapaniya"));
        let second = "  ✓ Logged in to github.com account one (keyring)\n  - Active account: false\n  ✓ Logged in to github.com account two (keyring)\n  - Active account: true\n";
        assert_eq!(active_login_in_status(second).as_deref(), Some("two"));
        assert_eq!(active_login_in_status("  ✓ Logged in to github.com as older-gh (oauth_token)\n  - Active account: true\n").as_deref(), Some("older-gh"));
        assert_eq!(active_login_in_status("You are not logged into any GitHub hosts. Run gh auth login to authenticate.\n"), None);
    }

    #[test]
    fn active_scopes_are_parsed_from_gh_auth_status() {
        let status = "github.com\n  ✓ Logged in to github.com account pareshd (keyring)\n  - Active account: true\n  - Token scopes: 'repo', 'read:org', 'workflow'\n";
        assert_eq!(active_scopes_in_status(status), vec!["repo", "read:org", "workflow"]);
    }

    #[test]
    fn ssh_probe_is_gated_on_github_or_configured_gh_hosts_and_never_falls_back() {
        let empty = BTreeSet::new();
        assert_eq!(ssh_probe_host(Some("git@github.com:owner/repo.git"), &empty).as_deref(), Some("github.com"));
        assert_eq!(ssh_probe_host(Some("ssh://git@github.com/owner/repo.git"), &empty).as_deref(), Some("github.com"));
        assert_eq!(ssh_probe_host(Some("git@ssh.github.com:owner/repo.git"), &empty).as_deref(), Some("ssh.github.com"));
        assert_eq!(ssh_probe_host(Some("git@github-work:owner/repo.git"), &empty).as_deref(), Some("github-work"));
        for blocked in [
            None,
            Some(""),
            Some("file:///tmp/repo.git"),
            Some("/tmp/local-bare.git"),
            Some("../relative.git"),
            Some("https://github.com/owner/repo.git"),
            Some("http://github.com/owner/repo.git"),
            Some("git@gitlab.com:group/repo.git"),
            Some("git@bitbucket.org:team/repo.git"),
            Some("git@attacker.invalid:owner/repo.git"),
            Some("git@github.attacker.com:owner/repo.git"),
            Some("ssh://git@github.evil.example/owner/repo.git"),
            Some("git@.github.com:owner/repo.git"),
            Some("git@..github.com:owner/repo.git"),
            Some("ssh://git@169.254.169.254/owner/repo.git"),
            Some("git@-oProxyCommand=id:owner/repo.git"),
            Some("git@github.com.evil.test:owner/repo.git"),
        ] {
            assert_eq!(ssh_probe_host(blocked, &empty), None, "{blocked:?}");
        }
        let configured = BTreeSet::from(["ghe.corp.example".to_string(), "github.corp.example".to_string()]);
        assert_eq!(ssh_probe_host(Some("git@ghe.corp.example:org/repo.git"), &configured).as_deref(), Some("ghe.corp.example"));
        assert_eq!(ssh_probe_host(Some("git@github.corp.example:org/repo.git"), &configured).as_deref(), Some("github.corp.example"));
        assert_eq!(ssh_probe_host(Some("https://ghe.corp.example/org/repo.git"), &configured), None);
        assert_eq!(ssh_probe_host(Some("git@other.corp.example:org/repo.git"), &configured), None);
    }

    #[test]
    fn configured_gh_hosts_reads_only_valid_host_names() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("hosts.yml"),
            "ghe.corp.example:\n  user: dev\n  oauth_token: ignored\n-badhost:\n  user: bad\n",
        ).unwrap();
        let hosts = configured_gh_hosts_in(dir.path());
        assert!(hosts.contains("ghe.corp.example"));
        assert!(!hosts.contains("-badhost"));
    }

    #[test]
    fn singleflight_coalesces_50_concurrent_calls_into_one_probe() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Barrier};

        let cache: Arc<SingleflightCache<String, String>> = Arc::new(SingleflightCache::new());
        let probes = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(50));

        let results: Vec<Option<String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..50)
                .map(|_| {
                    let cache = Arc::clone(&cache);
                    let probes = Arc::clone(&probes);
                    let barrier = Arc::clone(&barrier);
                    scope.spawn(move || {
                        barrier.wait();
                        cache.get_or_probe(
                            "github.com".to_string(),
                            false,
                            KEEP,
                            NEGATIVE_KEEP,
                            || true,
                            || {
                                probes.fetch_add(1, Ordering::SeqCst);
                                std::thread::sleep(Duration::from_millis(40));
                                Some("octocat".to_string())
                            },
                        )
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });

        assert_eq!(probes.load(Ordering::SeqCst), 1, "50 concurrent calls for one host must invoke the probe once");
        assert!(results.iter().all(|r| r.as_deref() == Some("octocat")));
    }

    #[test]
    fn singleflight_explicit_refresh_bypasses_cached_entry_and_updates_cache() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let cache: SingleflightCache<&str, String> = SingleflightCache::new();
        let probes = AtomicUsize::new(0);

        let first = cache.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || true, || {
            probes.fetch_add(1, Ordering::SeqCst);
            Some("first-login".to_string())
        });
        assert_eq!(first.as_deref(), Some("first-login"));
        assert_eq!(probes.load(Ordering::SeqCst), 1);

        // Cached read without refresh does not re-probe.
        let cached = cache.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || true, || {
            probes.fetch_add(1, Ordering::SeqCst);
            Some("unexpected".to_string())
        });
        assert_eq!(cached.as_deref(), Some("first-login"));
        assert_eq!(probes.load(Ordering::SeqCst), 1);

        // Explicit refresh bypasses the cache and stores the new login.
        let refreshed = cache.get_or_probe("github.com", true, KEEP, NEGATIVE_KEEP, || true, || {
            probes.fetch_add(1, Ordering::SeqCst);
            Some("second-login".to_string())
        });
        assert_eq!(refreshed.as_deref(), Some("second-login"));
        assert_eq!(probes.load(Ordering::SeqCst), 2);

        // Subsequent non-refresh reads observe the refreshed value.
        let after = cache.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || true, || {
            probes.fetch_add(1, Ordering::SeqCst);
            Some("unexpected".to_string())
        });
        assert_eq!(after.as_deref(), Some("second-login"));
        assert_eq!(probes.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn singleflight_offline_error_and_panic_never_deadlock_or_poison_waiters() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Barrier};

        // 1. Offline / timeout failure returns None, wakes all waiters, and caches negative TTL.
        let cache: Arc<SingleflightCache<String, String>> = Arc::new(SingleflightCache::new());
        let probes = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(16));

        let offline_results: Vec<Option<String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..16)
                .map(|_| {
                    let cache = Arc::clone(&cache);
                    let probes = Arc::clone(&probes);
                    let barrier = Arc::clone(&barrier);
                    scope.spawn(move || {
                        barrier.wait();
                        cache.get_or_probe(
                            "github.com".to_string(),
                            false,
                            KEEP,
                            NEGATIVE_KEEP,
                            || true,
                            || {
                                probes.fetch_add(1, Ordering::SeqCst);
                                std::thread::sleep(Duration::from_millis(30));
                                None
                            },
                        )
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert_eq!(probes.load(Ordering::SeqCst), 1);
        assert!(offline_results.iter().all(Option::is_none));

        // Follow-up read within negative TTL hits the negative cache without probing again.
        let cached_miss = cache.get_or_probe(
            "github.com".to_string(),
            false,
            KEEP,
            NEGATIVE_KEEP,
            || true,
            || {
                probes.fetch_add(1, Ordering::SeqCst);
                Some("recovered".to_string())
            },
        );
        assert_eq!(cached_miss, None);
        assert_eq!(probes.load(Ordering::SeqCst), 1);

        // Explicit refresh bypasses the negative cache immediately.
        let recovered = cache.get_or_probe(
            "github.com".to_string(),
            true,
            KEEP,
            NEGATIVE_KEEP,
            || true,
            || {
                probes.fetch_add(1, Ordering::SeqCst);
                Some("recovered".to_string())
            },
        );
        assert_eq!(recovered.as_deref(), Some("recovered"));
        assert_eq!(probes.load(Ordering::SeqCst), 2);

        // 2. A panicking leader releases its flight guard so waiters wake with None and later calls succeed.
        let panic_cache: Arc<SingleflightCache<&'static str, String>> = Arc::new(SingleflightCache::new());
        let leader_started = Arc::new(Barrier::new(2));
        std::thread::scope(|scope| {
            let c1 = Arc::clone(&panic_cache);
            let b1 = Arc::clone(&leader_started);
            let leader = scope.spawn(move || {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    c1.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || true, || {
                        b1.wait();
                        std::thread::sleep(Duration::from_millis(20));
                        panic!("simulated probe panic");
                    })
                }))
            });
            leader_started.wait();
            let waiter = panic_cache.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || true, || {
                Some("should-not-run-while-leader-active".to_string())
            });
            assert_eq!(waiter, None);
            assert!(leader.join().unwrap().is_err());
        });

        let after_panic = panic_cache.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || true, || {
            Some("healthy-again".to_string())
        });
        assert_eq!(after_panic.as_deref(), Some("healthy-again"));
    }

    #[test]
    fn singleflight_skips_caching_when_should_cache_is_false() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let cache: SingleflightCache<&str, String> = SingleflightCache::new();
        let probes = AtomicUsize::new(0);

        let revoked = cache.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || false, || {
            probes.fetch_add(1, Ordering::SeqCst);
            None
        });
        assert_eq!(revoked, None);
        assert_eq!(probes.load(Ordering::SeqCst), 1);

        // Next call must probe again because the disabled/revoked answer was not cached.
        let restored = cache.get_or_probe("github.com", false, KEEP, NEGATIVE_KEEP, || true, || {
            probes.fetch_add(1, Ordering::SeqCst);
            Some("restored-user".to_string())
        });
        assert_eq!(restored.as_deref(), Some("restored-user"));
        assert_eq!(probes.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn ssh_config_match_detection_and_effective_signature_distinguish_per_folder_keys() {
        assert!(!ssh_config_has_match_or_include("# comment\nHost github.com\n  IdentityFile ~/.ssh/id_ed25519\n"));
        assert!(ssh_config_has_match_or_include("Match host github.com exec \"pwd | grep -q /work/\"\n  IdentityFile ~/.ssh/id_work\n"));
        assert!(ssh_config_has_match_or_include("Include config.d/*\nHost github.com\n  User git\n"));

        let work = ssh_effective_identity(
            b"hostname github.com\nport 22\nuser git\nidentitiesonly yes\nidentityfile ~/.ssh/id_work\n",
        ).unwrap();
        let personal = ssh_effective_identity(
            b"hostname github.com\nport 22\nuser git\nidentitiesonly yes\nidentityfile ~/.ssh/id_personal\n",
        ).unwrap();
        assert_ne!(work, personal);
    }

    #[test]
    fn direct_git_config_reads_standard_repo_and_worktree_and_detects_fallback_cases() {
        let root = tempfile::tempdir().unwrap();

        // Standard repository layout.
        let main_repo = root.path().join("main-repo");
        std::fs::create_dir_all(main_repo.join(".git/worktrees/wt1")).unwrap();
        std::fs::write(
            main_repo.join(".git/config"),
            "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = git@github.com:acme-org/app.git # inline comment\n[user]\n\temail = \"dev@example.test\"\n",
        ).unwrap();
        let (git_dir, common_dir) = resolve_git_dirs(&main_repo).unwrap();
        assert_eq!(git_dir, main_repo.join(".git"));
        assert_eq!(common_dir, main_repo.join(".git"));
        let parsed = parse_git_config(&std::fs::read_to_string(common_dir.join("config")).unwrap()).unwrap();
        assert_eq!(parsed.remote_origin_url.as_deref(), Some("git@github.com:acme-org/app.git"));
        assert_eq!(parsed.user_email.as_deref(), Some("dev@example.test"));
        assert!(!parsed.has_include && !parsed.has_url_rewrite && !parsed.has_worktree_config);

        // Linked worktree layout (`.git` file + `commondir`).
        let wt = root.path().join("linked-wt");
        std::fs::create_dir_all(&wt).unwrap();
        let wt_gitdir = main_repo.join(".git/worktrees/wt1");
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_gitdir.display())).unwrap();
        std::fs::write(wt_gitdir.join("commondir"), "../..\n").unwrap();
        let (resolved_wt_git, resolved_wt_common) = resolve_git_dirs(&wt).unwrap();
        assert_eq!(resolved_wt_git, wt_gitdir);
        assert_eq!(
            std::fs::canonicalize(&resolved_wt_common).unwrap(),
            std::fs::canonicalize(main_repo.join(".git")).unwrap(),
        );

        // `includeIf` and `insteadOf` flag fallback so `git` handles them.
        let with_include = parse_git_config("[includeIf \"gitdir:~/work/\"]\n\tpath = .gitconfig-work\n").unwrap();
        assert!(with_include.has_include);
        let with_instead = parse_git_config("[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n").unwrap();
        assert!(with_instead.has_url_rewrite);
    }

    #[cfg(unix)]
    #[test]
    #[ignore]
    fn bench_cold_boot_storm() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let bin = root.path().join("bin");
        let tx_home = root.path().join("tx-home");
        let repos_ssh_dir = root.path().join("repos-ssh");
        let repos_https_dir = root.path().join("repos-https");
        let mode_file = root.path().join("mode");
        let ssh_g_log = root.path().join("ssh_g.log");
        let ssh_conn_log = root.path().join("ssh_conn.log");
        let gh_log = root.path().join("gh.log");
        for d in [&home, &bin, &tx_home, &repos_ssh_dir, &repos_https_dir] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::env::set_var("HOME", &home);
        std::env::set_var("TERMINALX_HOME", &tx_home);
        std::fs::write(home.join(".gitconfig"), "[user]\n\tname = Bench User\n\temail = bench@example.test\n").unwrap();

        let ssh_script = format!(
            "#!/bin/sh\n\
            for arg in \"$@\"; do\n\
              if [ \"$arg\" = \"-G\" ]; then\n\
                echo 1 >> \"{}\"\n\
                printf 'hostname github.com\\nuser git\\nport 22\\nstricthostkeychecking yes\\nupdatehostkeys no\\nproxycommand none\\nproxyjump none\\nforkafterauthentication no\\npermitlocalcommand no\\n'\n\
                exit 0\n\
              fi\n\
            done\n\
            echo 1 >> \"{}\"\n\
            mode=$(cat \"{}\")\n\
            case \"$mode\" in\n\
              normal) sleep 0.25; echo \"Hi bench-user! You've successfully authenticated, but GitHub does not provide shell access.\" >&2; exit 1 ;;\n\
              slow) sleep 1.00; echo \"Hi bench-user! You've successfully authenticated, but GitHub does not provide shell access.\" >&2; exit 1 ;;\n\
              offline) sleep 0.50; echo \"ssh: connect to host github.com port 22: Network is unreachable\" >&2; exit 255 ;;\n\
            esac\n",
            ssh_g_log.display(),
            ssh_conn_log.display(),
            mode_file.display(),
        );
        let ssh_path = bin.join("ssh");
        std::fs::write(&ssh_path, ssh_script).unwrap();
        std::fs::set_permissions(&ssh_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let gh_script = format!(
            "#!/bin/sh\n\
            echo 1 >> \"{}\"\n\
            mode=$(cat \"{}\")\n\
            case \"$mode\" in\n\
              normal) sleep 0.25; printf 'github.com\\n  ✓ Logged in to github.com account bench-gh (keyring)\\n  - Active account: true\\n'; exit 0 ;;\n\
              slow) sleep 1.00; printf 'github.com\\n  ✓ Logged in to github.com account bench-gh (keyring)\\n  - Active account: true\\n'; exit 0 ;;\n\
              offline) sleep 0.50; echo 'error connecting to api.github.com' >&2; exit 1 ;;\n\
            esac\n",
            gh_log.display(),
            mode_file.display(),
        );
        let gh_path = bin.join("gh");
        std::fs::write(&gh_path, gh_script).unwrap();
        std::fs::set_permissions(&gh_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        assert!(crate::binpath::set_priority_dir(&bin));

        let mut ssh_repos = Vec::with_capacity(50);
        let mut https_repos = Vec::with_capacity(50);
        for i in 0..50 {
            let p = repos_ssh_dir.join(format!("repo-{i:02}"));
            std::fs::create_dir_all(p.join(".git/objects")).unwrap();
            std::fs::create_dir_all(p.join(".git/refs")).unwrap();
            std::fs::write(
                p.join(".git/config"),
                format!("[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote \"origin\"]\n\turl = git@github.com:acme-org/repo-{i:02}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[user]\n\temail = dev-{i:02}@example.test\n"),
            ).unwrap();
            std::fs::write(p.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
            ssh_repos.push(p);

            let h = repos_https_dir.join(format!("https-{i:02}"));
            std::fs::create_dir_all(h.join(".git/objects")).unwrap();
            std::fs::create_dir_all(h.join(".git/refs")).unwrap();
            std::fs::write(
                h.join(".git/config"),
                format!("[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote \"origin\"]\n\turl = https://github.com/acme-org/https-{i:02}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n"),
            ).unwrap();
            std::fs::write(h.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
            https_repos.push(h);
        }

        let reset_logs = || {
            let _ = std::fs::remove_file(&ssh_g_log);
            let _ = std::fs::remove_file(&ssh_conn_log);
            let _ = std::fs::remove_file(&gh_log);
        };
        let count_lines = |p: &Path| {
            std::fs::read_to_string(p).map(|s| s.lines().count()).unwrap_or(0)
        };

        let run_pool = |repos: &[PathBuf], workers: usize, work: &(dyn Fn(&Path) + Sync)| -> Duration {
            let next = Arc::new(AtomicUsize::new(0));
            let start = Instant::now();
            std::thread::scope(|s| {
                for _ in 0..workers {
                    let next = Arc::clone(&next);
                    s.spawn(move || {
                        loop {
                            let idx = next.fetch_add(1, Ordering::Relaxed);
                            if idx >= repos.len() { break; }
                            work(&repos[idx]);
                        }
                    });
                }
            });
            start.elapsed()
        };

        for (label, mode, repos, refresh) in [
            ("AFTER 5-SSH normal (250ms, cold)", "normal", &ssh_repos[..5], false),
            ("AFTER 50-SSH normal (250ms, cold)", "normal", &ssh_repos[..], false),
            ("AFTER 50-SSH slow (1000ms, cold)", "slow", &ssh_repos[..], false),
            ("AFTER 50-SSH offline (500ms fail, wave 1)", "offline", &ssh_repos[..], false),
            ("AFTER 50-HTTPS normal (250ms, cold)", "normal", &https_repos[..], false),
        ] {
            invalidate_cache();
            reset_logs();
            std::fs::write(&mode_file, mode).unwrap();
            let elapsed = run_pool(repos, 8, &|cwd| {
                let id = identity(cwd, refresh);
                assert!(id.repo.is_some());
                if mode == "offline" {
                    assert!(id.login.is_none());
                } else {
                    assert!(id.login.is_some());
                }
            });
            eprintln!(
                "{label}: {:.2} ms | ssh -G: {} | ssh conn: {} | gh: {}",
                elapsed.as_secs_f64() * 1000.0,
                count_lines(&ssh_g_log),
                count_lines(&ssh_conn_log),
                count_lines(&gh_log),
            );
            if mode == "offline" {
                // Wave 2 immediately after offline wave 1 must hit negative cache with 0 new probes.
                reset_logs();
                let wave2 = run_pool(repos, 8, &|cwd| {
                    let id = identity(cwd, false);
                    assert!(id.repo.is_some());
                    assert!(id.login.is_none());
                });
                eprintln!(
                    "AFTER 50-SSH offline (wave 2 neg-cache): {:.2} ms | ssh -G: {} | ssh conn: {} | gh: {}",
                    wave2.as_secs_f64() * 1000.0,
                    count_lines(&ssh_g_log),
                    count_lines(&ssh_conn_log),
                    count_lines(&gh_log),
                );
            }
        }

        // Warm cache re-mount (50 repos with refresh=false)
        invalidate_cache();
        std::fs::write(&mode_file, "normal").unwrap();
        let _ = run_pool(&ssh_repos, 8, &|cwd| { let _ = identity(cwd, false); });
        reset_logs();
        let warm = run_pool(&ssh_repos, 8, &|cwd| {
            let id = identity(cwd, false);
            assert_eq!(id.login.as_deref(), Some("bench-user"));
        });
        eprintln!(
            "AFTER 50-SSH warm cache re-mount: {:.2} ms | ssh -G: {} | ssh conn: {} | gh: {}",
            warm.as_secs_f64() * 1000.0,
            count_lines(&ssh_g_log),
            count_lines(&ssh_conn_log),
            count_lines(&gh_log),
        );

        // Verify explicit refresh=true and ~/.ssh/config change invalidate cleanly.
        reset_logs();
        let _ = identity(&ssh_repos[0], true);
        assert_eq!(count_lines(&ssh_conn_log), 1, "explicit refresh must re-probe SSH");
        reset_logs();
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(home.join(".ssh/config"), "Host github.com\n  User git\n").unwrap();
        let _ = identity(&ssh_repos[1], false); // KNOWN cache for ssh_repos[1] is still valid
        let ssh_repo_new = repos_ssh_dir.join("repo-fresh");
        std::fs::create_dir_all(ssh_repo_new.join(".git/objects")).unwrap();
        std::fs::create_dir_all(ssh_repo_new.join(".git/refs")).unwrap();
        std::fs::write(
            ssh_repo_new.join(".git/config"),
            "[remote \"origin\"]\n\turl = git@github.com:acme-org/repo-fresh.git\n",
        ).unwrap();
        std::fs::write(ssh_repo_new.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        let _ = identity(&ssh_repo_new, false);
        assert_eq!(count_lines(&ssh_conn_log), 1, "editing ~/.ssh/config must invalidate host SSH cache");

        // Measure AFTER github_repo_fast (what ProjectGlyph / ProjectRail now calls on cold boot!)
        for (label, repos) in [
            ("AFTER github_repo_fast 5 repos", &ssh_repos[..5]),
            ("AFTER github_repo_fast 50 repos", &ssh_repos[..]),
        ] {
            let elapsed = run_pool(repos, 8, &|cwd| {
                let r = github_repo_fast(cwd);
                assert!(r.is_some());
            });
            eprintln!("{label}: {:.2} ms", elapsed.as_secs_f64() * 1000.0);
        }
    }
}
