//! The Codex home Raccoon runs its tabs in.
//!
//! Codex has no `--settings`: hooks are read from `$CODEX_HOME/hooks.json`,
//! and each of them only runs if `$CODEX_HOME/config.toml` holds a hash for
//! it. Installing that in the reader's own `~/.codex` would edit two files
//! Raccoon does not own and would fire our hooks at every `codex` they run in
//! their own terminal, so Raccoon keeps a home of its own at
//! `$TERMINALX_HOME/codex` and points `CODEX_HOME` at it.
//!
//! A separate home must not become a separate Codex. It gets:
//!
//! - **the same account** — `auth.json` is a symlink to the reader's, so a
//!   login (or a refreshed token) is shared and no credential is ever copied;
//! - **the same content** — `skills`, `prompts`, `plugins` and `AGENTS.md`
//!   are symlinks too;
//! - **the same settings**, for an explicit list of `config.toml` keys.
//!   `notify` is deliberately not among them (it runs the reader's own
//!   desktop helper, which has nothing to do with a Raccoon tab), nor is
//!   `projects` (Raccoon trusts only the checkouts it opened).
//!
//! In a cloud workspace (`cloud_grants`) `auth.json` links instead to the
//! workspace's credential on tmpfs, and is absent while there is none.
//!
//! Native Codex (#644) talks to Codex's app server, which reports its own
//! progress, so it must not also run Raccoon's hooks. In a cloud workspace it
//! runs in a second home, `$TERMINALX_HOME/codex-native`, built the same way
//! but with no hooks at all ([`prepare_native`]); its threads' rollouts live
//! there. On a Mac it uses the reader's own home, which has no Raccoon hooks.
//!
//! An added Codex account (#980, `agent_accounts`) gets a managed home of its
//! own, `$TERMINALX_HOME/agent-accounts/codex/<id>/home` ([`prepare_account`]):
//! built the same way, but with `auth.json` linked to that account's own
//! login (`agent-accounts/codex/<id>/auth.json`, which Codex wrote there when
//! it signed in) and `sessions` linked to the default managed home's, so a
//! conversation's rollout is found whichever account wrote it. This Mac's
//! login (`local`) keeps the default home and its link to the reader's
//! `auth.json`.
//!
//! Raccoon itself never writes into the reader's home — it is read, and
//! linked to. What the links mean is that Codex keeps its own house: a
//! refreshed token lands in the reader's `auth.json`, a plugin cache in their
//! `plugins`, exactly as they would if they had run `codex` themselves.

use std::sync::{Arc, Mutex, OnceLock};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// `config.toml` keys carried over from the reader's home. Everything not
/// named here is either Raccoon's own (`hooks`, `projects`) or something that
/// should not follow a tab (`notify`, `desktop`).
const MIRRORED: &[&str] = &[
    "model",
    "model_reasoning_effort",
    "model_reasoning_summary",
    "model_verbosity",
    "model_provider",
    "model_providers",
    "personality",
    "approvals_reviewer",
    "features",
    "mcp_servers",
    "plugins",
    "marketplaces",
    "history",
    "shell_environment_policy",
    "tui",
    "notice",
];

/// Things a tab should see that live as files, linked rather than copied so
/// the reader editing them takes effect at once.
const LINKED: &[&str] = &["auth.json", "AGENTS.md", "skills", "prompts", "plugins"];

/// What Raccoon remembers about the home it built, so a tab starting does not
/// have to ask Codex anything when nothing has changed.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    /// Digest of the `hooks.json` the trust below was computed for.
    hooks_digest: String,
    /// `hooks.state` key → `trusted_hash`, exactly as Codex named them.
    trust: BTreeMap<String, String>,
}

/// Two tabs starting at once would otherwise read `config.toml`, add a
/// checkout each, and write it back over one another.
static BUILDING: Mutex<()> = Mutex::new(());

pub fn managed_root() -> Result<PathBuf> {
    crate::store::ensure_dir(crate::store::root()?.join("codex"))
}

const NATIVE_HOME: &str = "codex-native";

/// The hook-free home native Codex runs in inside a cloud workspace.
pub fn native_root() -> Result<PathBuf> {
    crate::store::ensure_dir(crate::store::root()?.join(NATIVE_HOME))
}

/// Where native threads made here keep their rollouts, if any were made.
pub fn native_root_if_made() -> Option<PathBuf> {
    crate::store::root().ok().map(|root| root.join(NATIVE_HOME)).filter(|home| home.is_dir())
}

/// The reader's own Codex home: `$CODEX_HOME`, else `~/.codex`.
pub fn user_root() -> Option<PathBuf> {
    match std::env::var("CODEX_HOME") {
        Ok(p) if !p.trim().is_empty() => Some(PathBuf::from(p)),
        _ => dirs::home_dir().map(|h| h.join(".codex")),
    }
}

fn digest(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

// ----------------------------------------------------------------- the config

/// The managed `config.toml`: the mirrored keys, the checkouts Raccoon has
/// explicitly approved marked trusted, and the hook trust Codex asked for.
///
/// Trust is per checkout and additive: a home that already trusts three
/// worktrees keeps all three when a fourth approved tab opens. Unapproved
/// checkouts are never auto-trusted.
#[cfg(test)]
pub fn mirrored_config(user_toml: &str, previous: &str, cwd: &str, trust: &BTreeMap<String, String>) -> Result<String> {
    mirrored_config_for(user_toml, previous, cwd, trust, false, true, None)
}

#[cfg(test)]
pub fn mirrored_config_with_repo_trust(user_toml: &str, previous: &str, cwd: &str, trust: &BTreeMap<String, String>, repo_trusted: bool) -> Result<String> {
    mirrored_config_for(user_toml, previous, cwd, trust, false, repo_trusted, None)
}

#[cfg(test)]
pub fn mirrored_config_with_mcp(user_toml: &str, previous: &str, cwd: &str, trust: &BTreeMap<String, String>, mcp_exe: Option<&Path>) -> Result<String> {
    mirrored_config_for(user_toml, previous, cwd, trust, false, true, mcp_exe)
}

/// `mirrored_config`, and for an agent account's home (`file_store`) the
/// login kept in its `auth.json`, whatever the reader's own config says.
fn mirrored_config_for(user_toml: &str, previous: &str, cwd: &str, trust: &BTreeMap<String, String>, file_store: bool, repo_trusted: bool, mcp_exe: Option<&Path>) -> Result<String> {
    let user: toml::Table = toml::from_str(user_toml).unwrap_or_default();
    let old: toml::Table = toml::from_str(previous).unwrap_or_default();
    let mut out = toml::Table::new();
    for key in MIRRORED {
        if let Some(v) = user.get(*key) {
            out.insert((*key).to_string(), v.clone());
        }
    }

    // A server with full control (`terminalx mcp --full`) is for an app outside. A tab has its own below, with the
    // tab's limits, or none while Agent tools over MCP is off.
    if let Some(servers) = out.get_mut("mcp_servers").and_then(toml::Value::as_table_mut) {
        servers.retain(|_, server| {
            let args = server.get("args").and_then(toml::Value::as_array).into_iter().flatten().filter_map(toml::Value::as_str);
            !crate::mcp_server::starts_full_server(args)
        });
    }

    if let Some(exe) = mcp_exe {
        let mut servers = out
            .get("mcp_servers")
            .and_then(|v| v.as_table())
            .cloned()
            .unwrap_or_default();
        let mut entry = toml::Table::new();
        entry.insert("command".into(), toml::Value::String(exe.to_string_lossy().into_owned()));
        entry.insert("args".into(), toml::Value::Array(vec![toml::Value::String("mcp".into())]));
        // Codex passes a server only the variables `env_vars` names. Without
        // the tab's own, the server could not say which tab asks and would
        // fall back to the app's master token, outside the tab's permission mode.
        entry.insert(
            "env_vars".into(),
            toml::Value::Array(crate::mcp_server::TAB_ENV_VARS.iter().map(|name| toml::Value::String((*name).into())).collect()),
        );
        servers.insert(crate::mcp_server::SERVER_NAME.into(), toml::Value::Table(entry));
        out.insert("mcp_servers".into(), toml::Value::Table(servers));
    }

    if file_store {
        out.insert("cli_auth_credentials_store".into(), toml::Value::String("file".into()));
    }

    let mut projects = old.get("projects").and_then(|p| p.as_table()).cloned().unwrap_or_default();
    if repo_trusted {
        let mut entry = toml::Table::new();
        entry.insert("trust_level".into(), toml::Value::String("trusted".into()));
        projects.insert(cwd.to_string(), toml::Value::Table(entry));
    } else {
        // Revoke any stale auto-trust entry if the repository is unapproved or changed.
        projects.remove(cwd);
    }
    if !projects.is_empty() {
        out.insert("projects".into(), toml::Value::Table(projects));
    }

    let mut state = toml::Table::new();
    for (key, hash) in trust {
        let mut entry = toml::Table::new();
        entry.insert("trusted_hash".into(), toml::Value::String(hash.clone()));
        state.insert(key.clone(), toml::Value::Table(entry));
    }
    let mut hooks = toml::Table::new();
    hooks.insert("state".into(), toml::Value::Table(state));
    out.insert("hooks".into(), toml::Value::Table(hooks));

    Ok(format!("# Written by TerminalX. Edit ~/.codex/config.toml instead.\n\n{}", toml::to_string_pretty(&out)?))
}

fn write_config(path: &Path, user: &str, previous: &str, cwd: &str, trust: &BTreeMap<String, String>, file_store: bool, mcp_exe: Option<&Path>) -> Result<()> {
    let repo_trusted = crate::store::configuration::is_agent_trusted(Path::new(cwd));
    let config = mirrored_config_for(user, previous, cwd, trust, file_store, repo_trusted, mcp_exe)?;
    #[cfg(target_os = "macos")]
    let config = super::browser_use_macos::configure(&config, path.parent().context("Codex config has no home")?, std::env::var_os("PYTHONPATH").as_deref())?;
    crate::store::write_atomic(path, config.as_bytes())
}

// ------------------------------------------------------------------ hook trust

/// The `hooks.state` entries for our own hooks, out of a `hooks/list` reply.
///
/// Codex computes the hash; replicating it would be one more thing to get
/// wrong on every upgrade. Only hooks that came from the file Raccoon wrote
/// are trusted — a hook discovered anywhere else is not ours to vouch for.
pub fn trust_entries(result: &Value, hooks_file: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for group in result["data"].as_array().into_iter().flatten() {
        for hook in group["hooks"].as_array().into_iter().flatten() {
            let (Some(key), Some(hash)) = (hook["key"].as_str(), hook["currentHash"].as_str()) else { continue };
            if !hook["sourcePath"].as_str().is_some_and(|p| same_file(Path::new(p), hooks_file)) {
                continue;
            }
            out.insert(key.to_string(), hash.to_string());
        }
    }
    out
}

/// Whether two paths name the same hooks file. Codex resolves the *directory*
/// it discovered the file in — so a home under `/var/folders/…` comes back as
/// `/private/var/folders/…` — while keeping the leaf as written.
fn same_file(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let real = |p: &Path| {
        let dir = p.parent().unwrap_or(Path::new(""));
        crate::paths::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()).join(p.file_name().unwrap_or_default())
    };
    real(a) == real(b)
}

// ------------------------------------------------------------------- rollouts

/// Maximum number of distinct Codex homes kept indexed simultaneously so
/// short-lived test or isolated grant homes do not grow memory without bound.
const MAX_CACHED_HOMES: usize = 64;
/// Minimum age of a directory's mtime before trusting its cached listing
/// without re-reading, avoiding coarse-mtime races on freshly created dirs.
const DIR_STAMP_SETTLE_MS: u64 = 20;

#[cfg(test)]
static TEST_ROLLOUT_READ_DIRS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DirStamp {
    modified: Option<SystemTime>,
    len: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    nlink: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

fn dir_stamp(path: &Path) -> Option<DirStamp> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(DirStamp {
            modified: meta.modified().ok(),
            len: meta.len(),
            ino: meta.ino(),
            nlink: meta.nlink(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        })
    }
    #[cfg(not(unix))]
    {
        Some(DirStamp {
            modified: meta.modified().ok(),
            len: meta.len(),
        })
    }
}

fn dir_stamp_settled(stamp: DirStamp, scan_started: SystemTime) -> bool {
    stamp
        .modified
        .is_some_and(|m| scan_started.duration_since(m).is_ok_and(|age| age >= Duration::from_millis(DIR_STAMP_SETTLE_MS)))
}

#[derive(Default)]
struct DayIndex {
    stamp: Option<DirStamp>,
    settled: bool,
    files: Vec<PathBuf>,
}

#[derive(Default)]
struct MonthIndex {
    stamp: Option<DirStamp>,
    settled: bool,
    days: BTreeMap<PathBuf, DayIndex>,
}

#[derive(Default)]
struct YearIndex {
    stamp: Option<DirStamp>,
    settled: bool,
    months: BTreeMap<PathBuf, MonthIndex>,
}

struct HomeRolloutIndex {
    sessions_dir: PathBuf,
    initialized: bool,
    sessions_stamp: Option<DirStamp>,
    sessions_settled: bool,
    years: BTreeMap<PathBuf, YearIndex>,
    by_id: HashMap<String, PathBuf>,
}

impl HomeRolloutIndex {
    fn new(home: &Path) -> Self {
        Self {
            sessions_dir: home.join("sessions"),
            initialized: false,
            sessions_stamp: None,
            sessions_settled: false,
            years: BTreeMap::new(),
            by_id: HashMap::new(),
        }
    }

    fn invalidate_day(&mut self, day_dir: &Path) {
        self.sessions_settled = false;
        let month_dir = day_dir.parent();
        let year_dir = month_dir.and_then(Path::parent);
        if let Some(year_dir) = year_dir {
            if let Some(year) = self.years.get_mut(year_dir) {
                year.settled = false;
                if let Some(month_dir) = month_dir {
                    if let Some(month) = year.months.get_mut(month_dir) {
                        month.settled = false;
                        if let Some(day) = month.days.get_mut(day_dir) {
                            day.stamp = None;
                            day.settled = false;
                            return;
                        }
                    }
                }
            }
        }
        for year in self.years.values_mut() {
            year.settled = false;
            for month in year.months.values_mut() {
                month.settled = false;
                if let Some(day) = month.days.get_mut(day_dir) {
                    day.stamp = None;
                    day.settled = false;
                    return;
                }
            }
        }
    }

    fn sync(&mut self) {
        let scan_started = SystemTime::now();
        let mut dirty = !self.initialized;

        let cur_sessions = dir_stamp(&self.sessions_dir);
        let Some(sessions_stamp) = cur_sessions else {
            if !self.years.is_empty() || self.sessions_stamp.is_some() {
                self.years.clear();
                self.by_id.clear();
                self.sessions_stamp = None;
                self.sessions_settled = false;
            }
            self.initialized = true;
            return;
        };

        if !self.initialized || self.sessions_stamp != Some(sessions_stamp) || !self.sessions_settled {
            let children: HashSet<PathBuf> = read_dir_entries(&self.sessions_dir).into_iter().collect();
            let before = self.years.len();
            self.years.retain(|k, _| children.contains(k));
            if self.years.len() != before {
                dirty = true;
            }
            for child in children {
                self.years.entry(child).or_insert_with(|| {
                    dirty = true;
                    YearIndex::default()
                });
            }
            self.sessions_stamp = Some(sessions_stamp);
            self.sessions_settled = dir_stamp_settled(sessions_stamp, scan_started);
        }

        let mut dead_years = Vec::new();
        for (year_path, year_idx) in &mut self.years {
            let cur_year = dir_stamp(year_path);
            let Some(year_stamp) = cur_year else {
                dead_years.push(year_path.clone());
                dirty = true;
                continue;
            };
            if year_idx.stamp != Some(year_stamp) || !year_idx.settled {
                let children: HashSet<PathBuf> = read_dir_entries(year_path).into_iter().collect();
                let before = year_idx.months.len();
                year_idx.months.retain(|k, _| children.contains(k));
                if year_idx.months.len() != before {
                    dirty = true;
                }
                for child in children {
                    year_idx.months.entry(child).or_insert_with(|| {
                        dirty = true;
                        MonthIndex::default()
                    });
                }
                year_idx.stamp = Some(year_stamp);
                year_idx.settled = dir_stamp_settled(year_stamp, scan_started);
            }

            let mut dead_months = Vec::new();
            for (month_path, month_idx) in &mut year_idx.months {
                let cur_month = dir_stamp(month_path);
                let Some(month_stamp) = cur_month else {
                    dead_months.push(month_path.clone());
                    dirty = true;
                    continue;
                };
                if month_idx.stamp != Some(month_stamp) || !month_idx.settled {
                    let children: HashSet<PathBuf> = read_dir_entries(month_path).into_iter().collect();
                    let before = month_idx.days.len();
                    month_idx.days.retain(|k, _| children.contains(k));
                    if month_idx.days.len() != before {
                        dirty = true;
                    }
                    for child in children {
                        month_idx.days.entry(child).or_insert_with(|| {
                            dirty = true;
                            DayIndex::default()
                        });
                    }
                    month_idx.stamp = Some(month_stamp);
                    month_idx.settled = dir_stamp_settled(month_stamp, scan_started);
                }

                let mut dead_days = Vec::new();
                for (day_path, day_idx) in &mut month_idx.days {
                    let cur_day = dir_stamp(day_path);
                    let Some(day_stamp) = cur_day else {
                        dead_days.push(day_path.clone());
                        dirty = true;
                        continue;
                    };
                    if day_idx.stamp != Some(day_stamp) || !day_idx.settled {
                        day_idx.files = read_dir_desc(day_path);
                        day_idx.stamp = Some(day_stamp);
                        day_idx.settled = dir_stamp_settled(day_stamp, scan_started);
                        dirty = true;
                    }
                }
                for dead in dead_days {
                    month_idx.days.remove(&dead);
                }
            }
            for dead in dead_months {
                year_idx.months.remove(&dead);
            }
        }
        for dead in dead_years {
            self.years.remove(&dead);
        }

        self.initialized = true;
        if dirty {
            self.rebuild_by_id();
        }
    }

    fn rebuild_by_id(&mut self) {
        self.by_id.clear();
        for year in self.years.values().rev() {
            for month in year.months.values().rev() {
                for day in month.days.values().rev() {
                    for file in &day.files {
                        index_rollout_file(&mut self.by_id, file);
                    }
                }
            }
        }
    }
}

fn is_codex_timestamp(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 19
        && b[0].is_ascii_digit()
        && b[1].is_ascii_digit()
        && b[2].is_ascii_digit()
        && b[3].is_ascii_digit()
        && b[4] == b'-'
        && b[5].is_ascii_digit()
        && b[6].is_ascii_digit()
        && b[7] == b'-'
        && b[8].is_ascii_digit()
        && b[9].is_ascii_digit()
        && b[10] == b'T'
        && b[11].is_ascii_digit()
        && b[12].is_ascii_digit()
        && b[13] == b'-'
        && b[14].is_ascii_digit()
        && b[15].is_ascii_digit()
        && b[16] == b'-'
        && b[17].is_ascii_digit()
        && b[18].is_ascii_digit()
}

fn index_rollout_file(by_id: &mut HashMap<String, PathBuf>, path: &Path) {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let Some(stem) = name.strip_suffix(".jsonl") else {
        return;
    };
    // Standard Codex rollout format: rollout-YYYY-MM-DDTHH-MM-SS-<session_id>.jsonl
    if stem.len() > 28
        && stem.starts_with("rollout-")
        && is_codex_timestamp(&stem[8..27])
        && stem.as_bytes()[27] == b'-'
    {
        by_id
            .entry(stem[28..].to_string())
            .or_insert_with(|| path.to_path_buf());
        return;
    }
    // Non-standard rollout names (e.g. rollout-<id>.jsonl or rollout-x-<id>.jsonl):
    // index every hyphen-delimited suffix so lookup preserves exact `-{session_id}.jsonl` matching.
    for (idx, ch) in stem.char_indices() {
        if ch == '-' && idx + 1 < stem.len() {
            by_id
                .entry(stem[idx + 1..].to_string())
                .or_insert_with(|| path.to_path_buf());
        }
    }
}

#[derive(Default)]
struct RolloutRegistry {
    tick: u64,
    homes: HashMap<PathBuf, (Arc<Mutex<HomeRolloutIndex>>, u64)>,
}

fn rollout_registry() -> &'static Mutex<RolloutRegistry> {
    static CACHE: OnceLock<Mutex<RolloutRegistry>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(RolloutRegistry::default()))
}

fn home_index(home: &Path) -> Arc<Mutex<HomeRolloutIndex>> {
    let mut reg = rollout_registry().lock().unwrap_or_else(|e| e.into_inner());
    reg.tick = reg.tick.wrapping_add(1);
    let tick = reg.tick;
    if let Some((idx, used)) = reg.homes.get_mut(home) {
        *used = tick;
        return Arc::clone(idx);
    }
    if reg.homes.len() >= MAX_CACHED_HOMES {
        if let Some(oldest) = reg
            .homes
            .iter()
            .min_by_key(|(_, (_, used))| *used)
            .map(|(k, _)| k.clone())
        {
            reg.homes.remove(&oldest);
        }
    }
    let idx = Arc::new(Mutex::new(HomeRolloutIndex::new(home)));
    reg.homes.insert(home.to_path_buf(), (Arc::clone(&idx), tick));
    idx
}

/// The rollout file for a conversation, under `<home>/sessions/YYYY/MM/DD/`.
/// The name ends `-<session id>.jsonl`, which is what identifies it; the
/// timestamp in front only orders the directory.
///
/// Maintains a per-home directory-mtime-validated rollout index so unchanged
/// date directories are never re-walked: hits resolve in O(1) via `HashMap`,
/// misses validate directory stamps without `read_dir` on unchanged dirs, and
/// newly created rollouts in existing or new `YYYY/MM/DD` dirs are found
/// immediately.
pub fn find_rollout(home: &Path, session_id: &str) -> Option<PathBuf> {
    let idx_arc = home_index(home);
    let cached_hit = {
        let idx = idx_arc.lock().unwrap_or_else(|e| e.into_inner());
        if idx.initialized {
            idx.by_id.get(session_id).cloned()
        } else {
            None
        }
    };
    if let Some(candidate) = cached_hit {
        if candidate.is_file() {
            return Some(candidate);
        }
        // Cached rollout disappeared or is no longer a regular file; re-sync its day and fall back.
        let mut idx = idx_arc.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = candidate.parent() {
            idx.invalidate_day(parent);
        }
        idx.by_id.remove(session_id);
        idx.sync();
        return idx.by_id.get(session_id).cloned();
    }

    let mut idx = idx_arc.lock().unwrap_or_else(|e| e.into_inner());
    idx.sync();
    idx.by_id.get(session_id).cloned()
}

fn read_dir_entries(path: &Path) -> Vec<PathBuf> {
    #[cfg(test)]
    TEST_ROLLOUT_READ_DIRS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    std::fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .collect()
}

fn read_dir_desc(path: &Path) -> Vec<PathBuf> {
    let mut v = read_dir_entries(path);
    v.sort_unstable_by(|a, b| b.cmp(a));
    v
}

/// Bring a conversation started before Raccoon managed a home into it.
///
/// Tabs made by the old headless engine hold a thread id whose rollout is in
/// the reader's `~/.codex/sessions`, where a `codex resume` run against the
/// managed home will not look. The file is *copied*, not linked or moved: the
/// resumed conversation carries on in Raccoon's home and the reader's own
/// copy is left exactly as it was.
///
/// Returns true when a copy was made.
pub fn adopt_rollout(managed: &Path, user: &Path, session_id: &str) -> Result<bool> {
    if find_rollout(managed, session_id).is_some() {
        return Ok(false);
    }
    copy_rollout(managed, user, session_id)
}

/// Refresh a native conversation after its owner exits. A failed earlier
/// handoff may have left an older copy in the managed home; replace it only
/// after the complete file has been copied, leaving the original untouched.
pub fn copy_rollout(managed: &Path, user: &Path, session_id: &str) -> Result<bool> {
    let Some(source) = find_rollout(user, session_id) else { return Ok(false) };
    let relative = source.strip_prefix(user).unwrap_or(&source);
    let target = managed.join(relative);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    let temporary = target.with_extension(format!("{}.tmp", uuid::Uuid::now_v7()));
    let copied = (|| -> std::io::Result<()> {
        std::fs::copy(&source, &temporary)?;
        std::fs::rename(&temporary, &target)
    })();
    if copied.is_err() { let _ = std::fs::remove_file(&temporary); }
    copied.with_context(|| format!("copy {} into the managed Codex home", source.display()))?;
    let idx_arc = home_index(managed);
    let mut idx = idx_arc.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(parent) = target.parent() {
        idx.invalidate_day(parent);
    }
    if idx.initialized {
        let should_insert = idx
            .by_id
            .get(session_id)
            .is_none_or(|existing| target >= *existing);
        if should_insert {
            idx.by_id.insert(session_id.to_owned(), target);
        }
    }
    Ok(true)
}

/// Make the newest copy of conversation `session_id` among `homes` the one in
/// `target` before a native Codex resumes it there (#980). This Mac's login
/// runs native Codex in the reader's own home and an added account in its
/// native home, so a thread switched between them is in the other one, or an
/// older copy is left from the last switch. `true` when a copy was made;
/// `false` when `target` already has the newest, or no home has it.
pub fn bring_rollout(target: &Path, homes: &[PathBuf], session_id: &str) -> Result<bool> {
    let modified = |path: &Path| std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
    let real = |path: &Path| crate::paths::canonicalize(path).ok();
    let here = find_rollout(target, session_id).filter(|path| path.is_file());
    let newest = homes.iter()
        .filter_map(|home| find_rollout(home, session_id).filter(|path| path.is_file()).map(|path| (home, path)))
        .max_by_key(|(_, path)| modified(path));
    let Some((home, source)) = newest else { return Ok(false) };
    if let Some(here) = &here {
        if real(here) == real(&source) || modified(here) >= modified(&source) { return Ok(false) }
    }
    copy_rollout(target, home, session_id)
}

// -------------------------------------------------------------------- linking

/// Point `<managed>/<name>` at the reader's copy. A link already pointing
/// there is left alone; anything else in the way is replaced, because the
/// only thing that puts a file there is this function.
#[cfg(unix)]
fn link(managed: &Path, user: &Path, name: &str) -> Result<()> {
    let source = user.join(name);
    if !source.exists() {
        return Ok(());
    }
    let target = managed.join(name);
    if std::fs::read_link(&target).is_ok_and(|t| t == source) {
        return Ok(());
    }
    if target.exists() || target.symlink_metadata().is_ok() {
        let _ = std::fs::remove_file(&target);
        let _ = std::fs::remove_dir_all(&target);
    }
    std::os::unix::fs::symlink(&source, &target).with_context(|| format!("link {name} into the managed Codex home"))
}

#[cfg(windows)]
fn link(managed: &Path, user: &Path, name: &str) -> Result<()> {
    let source = user.join(name);
    let target = managed.join(name);
    if !source.exists() || source.is_dir() {
        // Lifecycle cleanup: remove any stale managed credential copy once the
        // user's own auth.json is gone (S-54).
        if name == "auth.json" && (target.exists() || target.symlink_metadata().is_ok()) {
            let _ = std::fs::remove_file(&target);
        }
        return Ok(());
    }
    if name == "auth.json" {
        if std::fs::read_link(&target).is_ok_and(|t| t == source) {
            return Ok(());
        }
        if target.exists() || target.symlink_metadata().is_ok() {
            let _ = std::fs::remove_file(&target);
        }
        // Prefer symlink or hard link so no second plaintext copy is created (S-54).
        if std::os::windows::fs::symlink_file(&source, &target).is_ok() {
            return Ok(());
        }
        if std::fs::hard_link(&source, &target).is_ok() {
            return Ok(());
        }
        // Cross-volume fallback: create with strict owner-only DACL before copying.
        let mut src = std::fs::File::open(&source)
            .with_context(|| format!("open {}", source.display()))?;
        let mut dst = crate::win::fs::create_private(&target, true)
            .with_context(|| format!("create private {}", target.display()))?;
        std::io::copy(&mut src, &mut dst)
            .with_context(|| format!("copy {} privately", source.display()))?;
        return Ok(());
    }
    std::fs::copy(&source, &target)?;
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn link(managed: &Path, user: &Path, name: &str) -> Result<()> {
    let source = user.join(name);
    if !source.exists() || source.is_dir() {
        return Ok(());
    }
    std::fs::copy(&source, managed.join(name))?;
    Ok(())
}

// ------------------------------------------------------------------- updates

/// Stop the TUI's "Update available" dialog from taking the first prompt.
///
/// When Codex has already seen that a newer version exists it opens a modal
/// on startup whose default choice is "Update now", so the Enter that submits
/// the first prompt runs `npm install -g @openai/codex` instead. Recording
/// the version it found as dismissed — the same thing its own "Skip until
/// next version" option does — leaves a passive banner and no modal. This is
/// written only inside the managed home; a `codex` the reader runs themselves
/// still offers them the update.
fn dismiss_update_prompt(managed: &Path) {
    let path = managed.join("version.json");
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    let Ok(mut v) = serde_json::from_str::<Value>(&text) else { return };
    let Some(latest) = v["latest_version"].as_str().map(String::from) else { return };
    if v["dismissed_version"].as_str() == Some(&latest) {
        return;
    }
    v["dismissed_version"] = json!(latest);
    if let Ok(bytes) = serde_json::to_vec_pretty(&v) {
        let _ = crate::store::write_atomic(&path, &bytes);
    }
}

// ------------------------------------------------------------------- assembly

/// `hooks.json` with nothing in it. An *untrusted* hook is worse than no
/// hook: the TUI opens a blocking "Hooks need review" dialog on startup whose
/// default choice is "Review hooks", and the Enter that submits the first
/// prompt would answer that instead.
fn no_hooks() -> Value {
    json!({ "hooks": {} })
}

/// A prepared home, and whether the hooks in it will actually run. Without
/// them a tab has no status, no permission cards and — because the `Stop`
/// hook is what closes a turn — no way to tell when one has ended.
pub struct Prepared {
    pub home: PathBuf,
    pub hooks_live: bool,
}

/// Build (or refresh) the managed home for a tab about to run in `cwd`, and
/// return the path to put in `CODEX_HOME`.
///
/// Asking Codex for the hook hashes costs a short-lived child, so it only
/// happens when `hooks.json` has actually changed — which is when Raccoon
/// moves, or is upgraded, and not on every tab.
///
/// `cloud_auth` is the launch's own (`cloud_grants::launch_grant`): `None`
/// outside a cloud workspace, where the reader's `auth.json` is linked as
/// usual; inside one the grant's auth file, or `Some(None)` for none at all.
pub fn prepare(cwd: &str, exe: &Path, cloud_auth: Option<Option<PathBuf>>) -> Result<Prepared> {
    let _building = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    let managed = managed_root()?;
    let hooks_live = prepare_in(&managed, user_root(), cwd, exe, cloud_auth)?;
    Ok(Prepared { home: managed, hooks_live })
}

/// The body of `prepare`, with both homes named so it can be exercised
/// against a real `codex` without touching either of the real ones.
fn prepare_in(managed: &Path, user: Option<PathBuf>, cwd: &str, exe: &Path, cloud_auth: Option<Option<PathBuf>>) -> Result<bool> {
    let user = user.filter(|u| u.is_dir());
    // In a cloud workspace the account is the workspace's, from a grant on
    // tmpfs (`cloud_grants`), never the reader's own `auth.json`.
    if let Some(user) = &user {
        for name in LINKED {
            if *name == "auth.json" && cloud_auth.is_some() {
                continue;
            }
            if let Err(e) = link(managed, user, name) {
                log::warn!("codex home: {e:#}");
            }
        }
    }
    if let Some(source) = &cloud_auth {
        if let Err(e) = crate::cloud_grants::link_codex_auth(managed, source.as_deref()) {
            log::warn!("codex home: {e:#}");
        }
    }
    finish_home(managed, user, cwd, exe, false)
}

/// Where added Codex account `id`'s login and managed home live, under
/// `$TERMINALX_HOME` (`root`): `agent-accounts/codex/<id>` (its `CODEX_HOME`
/// while it signs in, holding `auth.json`) and `…/<id>/home`.
pub fn account_paths(root: &Path, id: &str) -> (PathBuf, PathBuf) {
    let account = root.join(crate::agent_accounts::DIRECTORY).join("codex").join(id);
    let home = account.join("home");
    (account, home)
}

/// Build (or refresh) the managed home of added Codex account `id` for a tab
/// about to run in `cwd`, and return the path to put in `CODEX_HOME`: the
/// reader's settings and content as [`prepare`] gives them, `auth.json`
/// linked to the account's own login, and `sessions` shared with the default
/// managed home. `root` is `$TERMINALX_HOME`.
pub fn prepare_account(cwd: &str, exe: &Path, root: &Path, id: &str) -> Result<Prepared> {
    anyhow::ensure!(crate::agent_accounts::valid_id(id) && id != crate::agent_accounts::LOCAL, "not an added Codex account");
    let _building = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    let (account, home) = account_paths(root, id);
    anyhow::ensure!(account.is_dir(), "{}", crate::platform_profile::localize("This Codex account's sign-in is no longer on this Mac. Sign in again in Settings → Agents."));
    let shared = crate::store::ensure_dir(root.join("codex"))?;
    let hooks_live = prepare_account_in(&home, &account, user_root(), &shared, cwd, exe)?;
    Ok(Prepared { home, hooks_live })
}

/// Build an isolated managed Codex home for an ephemeral borrowed grant so
/// borrowed credentials never touch or contaminate the default managed `CODEX_HOME`.
/// Enforces `cli_auth_credentials_store = "file"`, links `auth.json` strictly
/// to `auth_file`, and keeps `sessions` inside the ephemeral grant home so
/// provider rollout history never persists beyond grant expiry.
pub fn prepare_isolated(home: &Path, auth_file: &Path, cwd: &str, exe: &Path, _root: &Path) -> Result<Prepared> {
    let _building = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    crate::cloud_grants::prepare_private_dir(home)?;
    let user = user_root().filter(|u| u.is_dir());
    if let Some(user) = &user {
        for name in LINKED.iter().filter(|name| **name != "auth.json") {
            if let Err(e) = link(home, user, name) {
                log::warn!("codex isolated home: {e:#}");
            }
        }
    }
    force_link(auth_file, &home.join("auth.json")).context("link borrowed auth.json into isolated Codex home")?;
    crate::cloud_grants::prepare_private_dir(&home.join("sessions"))
        .context("create ephemeral sessions directory in isolated Codex home")?;
    let hooks_live = finish_home(home, user, cwd, exe, true)?;
    Ok(Prepared { home: home.to_path_buf(), hooks_live })
}

fn prepare_account_in(home: &Path, account: &Path, user: Option<PathBuf>, shared: &Path, cwd: &str, exe: &Path) -> Result<bool> {
    crate::agent_accounts::create_private(home)?;
    let user = user.filter(|u| u.is_dir());
    if let Some(user) = &user {
        for name in LINKED.iter().filter(|name| **name != "auth.json") {
            if let Err(e) = link(home, user, name) {
                log::warn!("codex account home: {e:#}");
            }
        }
    }
    // The account's own login, linked even before it exists, so a sign-in
    // again is picked up by the tabs that start after it.
    force_link(&account.join("auth.json"), &home.join("auth.json")).context("link the account's auth.json into its Codex home")?;
    let sessions = crate::store::ensure_dir(shared.join("sessions"))?;
    force_link(&sessions, &home.join("sessions")).context("share the Codex sessions with the account's home")?;
    finish_home(home, user, cwd, exe, true)
}

/// Make `target` a link to `source`, whether or not `source` exists yet. A
/// link already pointing there is left; a link elsewhere or an empty file is
/// replaced; a real directory with files in it (which only Codex could have
/// made) is refused rather than deleted.
#[cfg(unix)]
fn force_link(source: &Path, target: &Path) -> Result<()> {
    match std::fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if std::fs::read_link(target).is_ok_and(|current| current == source) {
                return Ok(());
            }
            std::fs::remove_file(target)?;
        }
        Ok(meta) if meta.is_dir() => std::fs::remove_dir(target).context("a folder with files in it is in the way")?,
        Ok(_) => std::fs::remove_file(target)?,
        Err(_) => {}
    }
    std::os::unix::fs::symlink(source, target)?;
    Ok(())
}

/// On Windows a folder is linked with a junction, which needs no privilege. A
/// file needs a symbolic link, because Codex replaces its login file and a
/// hard link would be left behind holding the old one.
#[cfg(windows)]
fn force_link(source: &Path, target: &Path) -> Result<()> {
    /// `ERROR_PRIVILEGE_NOT_HELD`.
    const NO_SYMLINK_PRIVILEGE: i32 = 1314;
    match std::fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if std::fs::read_link(target).is_ok_and(|current| current == source) {
                return Ok(());
            }
            std::fs::remove_file(target).or_else(|_| std::fs::remove_dir(target))?;
        }
        Ok(meta) if meta.is_dir() => std::fs::remove_dir(target).context("a folder with files in it is in the way")?,
        Ok(_) => std::fs::remove_file(target)?,
        Err(_) => {}
    }
    if source.is_dir() {
        crate::win::fs::junction(target, source)?;
        return Ok(());
    }
    std::os::windows::fs::symlink_file(source, target).map_err(|error| {
        if error.raw_os_error() == Some(NO_SYMLINK_PRIVILEGE) {
            anyhow::anyhow!("An added Codex account needs Windows to allow symbolic links. Turn on Developer Mode in Windows Settings → System → For developers, then try again.")
        } else {
            error.into()
        }
    })
}

#[cfg(not(any(unix, windows)))]
fn force_link(_source: &Path, _target: &Path) -> Result<()> {
    anyhow::bail!("agent accounts aren't available on this system")
}

/// The rest of a home for terminal tabs: hooks, the mirrored config and the
/// hook trust Codex asked for.
fn finish_home(managed: &Path, user: Option<PathBuf>, cwd: &str, exe: &Path, file_store: bool) -> Result<bool> {

    let hooks_path = managed.join("hooks.json");
    let hooks = serde_json::to_vec_pretty(&super::pty::hooks_json(exe))?;
    if std::fs::read(&hooks_path).ok().as_deref() != Some(hooks.as_slice()) {
        crate::store::write_atomic(&hooks_path, &hooks)?;
    }

    let state_path = managed.join("raccoon-state.json");
    let mut state: State = std::fs::read_to_string(&state_path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let want = digest(&hooks);

    let config_path = managed.join("config.toml");
    let previous = std::fs::read_to_string(&config_path).unwrap_or_default();
    let user_toml = user.map(|u| u.join("config.toml")).and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
    let mcp_exe = crate::store::settings::load().experimental.agent_tools_mcp.then_some(exe);
    // The config has to exist before Codex is asked about the home, because
    // discovery reads it; the hook trust is filled in on the second write.
    write_config(&config_path, &user_toml, &previous, cwd, &state.trust, file_store, mcp_exe)?;

    if state.hooks_digest != want || state.trust.is_empty() {
        state = State::default();
        match super::appserver::ask(
            super::appserver::Where { codex_home: Some(managed), cwd: Some(Path::new(cwd)) },
            "hooks/list",
            json!({}),
        ) {
            Ok(result) => {
                let trust = trust_entries(&result, &hooks_path);
                if trust.is_empty() {
                    log::warn!("codex named no hooks of ours in {}", hooks_path.display());
                } else {
                    state = State { hooks_digest: want, trust };
                }
            }
            Err(e) => log::warn!("could not trust the Codex hooks: {e:#}"),
        }
        let previous = std::fs::read_to_string(&config_path).unwrap_or_default();
        write_config(&config_path, &user_toml, &previous, cwd, &state.trust, file_store, mcp_exe)?;
        let _ = crate::store::write_json(&state_path, &state);
    }

    if state.trust.is_empty() {
        // The tab still runs and the terminal view is unaffected; the chat
        // loses status and permission cards until the next start manages to
        // trust them. What it must not do is start behind a dialog.
        log::warn!("the Codex hooks are not trusted; this tab runs without status or permission cards");
        crate::store::write_atomic(&hooks_path, &serde_json::to_vec_pretty(&no_hooks())?)?;
    }

    dismiss_update_prompt(managed);
    Ok(!state.trust.is_empty())
}

/// Build (or refresh) the home native Codex runs in inside a cloud workspace,
/// and return the path to put in `CODEX_HOME`: the settings and links of
/// [`prepare`], the workspace's credential (`cloud_auth`, the launch grant's),
/// the checkout trusted, and an empty `hooks.json` with no hook trust, so no
/// Raccoon hook ever runs for an app-server session.
pub fn prepare_native(cwd: &str, cloud_auth: Option<Option<PathBuf>>) -> Result<PathBuf> {
    let _building = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    let native = native_root()?;
    prepare_native_in(&native, user_root(), cwd, cloud_auth)?;
    Ok(native)
}

fn prepare_native_in(native: &Path, user: Option<PathBuf>, cwd: &str, cloud_auth: Option<Option<PathBuf>>) -> Result<()> {
    let user = user.filter(|u| u.is_dir());
    if let Some(user) = &user {
        for name in LINKED {
            if *name == "auth.json" && cloud_auth.is_some() {
                continue;
            }
            if let Err(e) = link(native, user, name) {
                log::warn!("native codex home: {e:#}");
            }
        }
    }
    if let Some(source) = &cloud_auth {
        if let Err(e) = crate::cloud_grants::link_codex_auth(native, source.as_deref()) {
            log::warn!("native codex home: {e:#}");
        }
    }
    let hooks_path = native.join("hooks.json");
    let hooks = serde_json::to_vec_pretty(&no_hooks())?;
    if std::fs::read(&hooks_path).ok().as_deref() != Some(hooks.as_slice()) {
        crate::store::write_atomic(&hooks_path, &hooks)?;
    }
    let config_path = native.join("config.toml");
    let previous = std::fs::read_to_string(&config_path).unwrap_or_default();
    let user_toml = user.map(|u| u.join("config.toml")).and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
    let mcp_exe = crate::store::settings::load().experimental.agent_tools_mcp.then(|| std::env::current_exe().ok()).flatten();
    write_config(&config_path, &user_toml, &previous, cwd, &BTreeMap::new(), false, mcp_exe.as_deref())?;
    dismiss_update_prompt(native);
    Ok(())
}

/// Build an isolated hook-free native Codex home for an ephemeral borrowed grant
/// (used by native stdio and structured Codex launches) so borrowed credentials
/// never touch the shared native home, keep `sessions` strictly inside the
/// ephemeral grant home, and always enforce `cli_auth_credentials_store = "file"`.
pub fn prepare_native_isolated(home: &Path, auth_file: &Path, cwd: &str, _root: &Path) -> Result<PathBuf> {
    let _building = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    crate::cloud_grants::prepare_private_dir(home)?;
    let user = user_root().filter(|u| u.is_dir());
    if let Some(user) = &user {
        for name in LINKED.iter().filter(|name| **name != "auth.json") {
            if let Err(e) = link(home, user, name) {
                log::warn!("isolated native codex home: {e:#}");
            }
        }
    }
    force_link(auth_file, &home.join("auth.json"))
        .context("link borrowed auth.json into isolated native Codex home")?;
    crate::cloud_grants::prepare_private_dir(&home.join("sessions"))
        .context("create ephemeral sessions directory in isolated native Codex home")?;
    let hooks_path = home.join("hooks.json");
    let hooks = serde_json::to_vec_pretty(&no_hooks())?;
    if std::fs::read(&hooks_path).ok().as_deref() != Some(hooks.as_slice()) {
        crate::store::write_atomic(&hooks_path, &hooks)?;
    }
    let config_path = home.join("config.toml");
    let previous = std::fs::read_to_string(&config_path).unwrap_or_default();
    let user_toml = user
        .map(|u| u.join("config.toml"))
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let mcp_exe = crate::store::settings::load()
        .experimental
        .agent_tools_mcp
        .then(|| std::env::current_exe().ok())
        .flatten();
    write_config(&config_path, &user_toml, &previous, cwd, &BTreeMap::new(), true, mcp_exe.as_deref())?;
    dismiss_update_prompt(home);
    Ok(home.to_path_buf())
}

/// The native home of added Codex account `id` (#980): what [`prepare_native`]
/// gives This Mac's login — the reader's settings and content, no hooks and
/// none trusted, since a native tab answers its tools itself — with
/// `auth.json` linked to the account's own login (kept in that file, as every
/// account's is) and `sessions` shared with the native home, so a thread goes
/// on after a switch between accounts. `root` is `$TERMINALX_HOME`.
pub fn prepare_native_account(cwd: &str, root: &Path, id: &str) -> Result<PathBuf> {
    anyhow::ensure!(crate::agent_accounts::valid_id(id) && id != crate::agent_accounts::LOCAL, "not an added Codex account");
    let _building = BUILDING.lock().unwrap_or_else(|e| e.into_inner());
    let (account, _) = account_paths(root, id);
    anyhow::ensure!(account.is_dir(), "{}", crate::platform_profile::localize("This Codex account's sign-in is no longer on this Mac. Sign in again in Settings → Agents."));
    let home = account.join("native");
    let shared = crate::store::ensure_dir(root.join(NATIVE_HOME))?;
    prepare_native_account_in(&home, &account, user_root(), &shared, cwd)?;
    Ok(home)
}

fn prepare_native_account_in(home: &Path, account: &Path, user: Option<PathBuf>, shared: &Path, cwd: &str) -> Result<()> {
    crate::agent_accounts::create_private(home)?;
    let user = user.filter(|u| u.is_dir());
    if let Some(user) = &user {
        for name in LINKED.iter().filter(|name| **name != "auth.json") {
            if let Err(e) = link(home, user, name) {
                log::warn!("native codex account home: {e:#}");
            }
        }
    }
    force_link(&account.join("auth.json"), &home.join("auth.json")).context("link the account's auth.json into its native Codex home")?;
    let sessions = crate::store::ensure_dir(shared.join("sessions"))?;
    force_link(&sessions, &home.join("sessions")).context("share the native Codex sessions with the account's native home")?;
    let hooks_path = home.join("hooks.json");
    let hooks = serde_json::to_vec_pretty(&no_hooks())?;
    if std::fs::read(&hooks_path).ok().as_deref() != Some(hooks.as_slice()) {
        crate::store::write_atomic(&hooks_path, &hooks)?;
    }
    let config_path = home.join("config.toml");
    let previous = std::fs::read_to_string(&config_path).unwrap_or_default();
    let user_toml = user.map(|u| u.join("config.toml")).and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
    let mcp_exe = crate::store::settings::load().experimental.agent_tools_mcp.then(|| std::env::current_exe().ok()).flatten();
    write_config(&config_path, &user_toml, &previous, cwd, &BTreeMap::new(), true, mcp_exe.as_deref())?;
    dismiss_update_prompt(home);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trust() -> BTreeMap<String, String> {
        BTreeMap::from([("/h/hooks.json:stop:0:0".to_string(), "sha256:abc".to_string())])
    }

    #[test]
    fn mirrored_config_registers_terminalx_mcp_only_when_enabled() {
        let user = "[mcp_servers.github]\nurl = \"https://api.githubcopilot.com/mcp/\"\n";
        let enabled = mirrored_config_with_mcp(user, "", "/repo", &trust(), Some(Path::new("/opt/raccoon"))).unwrap();
        let parsed: toml::Table = toml::from_str(&enabled).unwrap();
        let servers = parsed["mcp_servers"].as_table().unwrap();
        assert!(servers.contains_key("github"));
        let tx = servers["terminalx"].as_table().unwrap();
        assert_eq!(tx["command"].as_str(), Some("/opt/raccoon"));
        assert_eq!(tx["args"].as_array().unwrap()[0].as_str(), Some("mcp"));
        // The tab's session, tab, control socket and scoped token reach the server.
        let forwarded: Vec<&str> = tx["env_vars"].as_array().unwrap().iter().map(|name| name.as_str().unwrap()).collect();
        for name in ["RACCOON_SESSION_ID", "RACCOON_TAB_ID", crate::hooks::CONTROL_SOCKET_ENV, crate::hooks::CONTROL_TOKEN_ENV, "TERMINALX_HOME"] {
            assert!(forwarded.contains(&name), "{name} is not passed to the server");
        }

        let disabled = mirrored_config_with_mcp(user, &enabled, "/repo", &trust(), None).unwrap();
        let parsed_off: toml::Table = toml::from_str(&disabled).unwrap();
        let servers_off = parsed_off["mcp_servers"].as_table().unwrap();
        assert!(servers_off.contains_key("github"));
        assert!(!servers_off.contains_key("terminalx"));
    }

    #[cfg(unix)]
    #[test]
    fn the_native_home_carries_the_workspace_credential_and_settings_but_no_hooks() {
        let dir = tempfile::tempdir().unwrap();
        let (user, native, grant) = (dir.path().join("user"), dir.path().join("native"), dir.path().join("grant-auth.json"));
        std::fs::create_dir_all(&user).unwrap();
        std::fs::create_dir_all(&native).unwrap();
        std::fs::write(user.join("auth.json"), "{\"reader\":true}").unwrap();
        std::fs::write(user.join("AGENTS.md"), "be brief").unwrap();
        std::fs::write(user.join("config.toml"), "model = \"gpt-5.6-sol\"\nnotify = [\"helper\"]\n").unwrap();
        std::fs::write(&grant, "{\"workspace\":true}").unwrap();
        // Hooks a terminal tab's home had would not follow it here.
        std::fs::write(native.join("hooks.json"), "{\"hooks\":{\"Stop\":[]}}").unwrap();

        prepare_native_in(&native, Some(user.clone()), "/work/repo", Some(Some(grant.clone()))).unwrap();
        assert_eq!(std::fs::read_link(native.join("auth.json")).unwrap(), grant, "the workspace's credential, never the reader's");
        assert_eq!(std::fs::read_link(native.join("AGENTS.md")).unwrap(), user.join("AGENTS.md"));
        let hooks: Value = serde_json::from_slice(&std::fs::read(native.join("hooks.json")).unwrap()).unwrap();
        assert_eq!(hooks, no_hooks());
        let config: toml::Table = toml::from_str(&std::fs::read_to_string(native.join("config.toml")).unwrap()).unwrap();
        assert_eq!(config["model"].as_str(), Some("gpt-5.6-sol"));
        assert!(config.get("notify").is_none());
        // S-04: unapproved checkout is not auto-trusted in Codex config.toml.
        assert!(config.get("projects").and_then(|p| p.get("/work/repo")).is_none(), "unapproved repo must not be auto-trusted");
        assert!(config["hooks"]["state"].as_table().is_some_and(|state| state.is_empty()), "no hook is trusted");

        // A workspace with no Codex credential has none here either.
        prepare_native_in(&native, Some(user), "/work/repo", Some(None)).unwrap();
        assert!(native.join("auth.json").symlink_metadata().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn an_accounts_native_home_has_its_login_and_the_native_threads_but_no_hooks() {
        let dir = tempfile::tempdir().unwrap();
        let (user, account, shared) = (dir.path().join("user"), dir.path().join("account"), dir.path().join("codex-native"));
        let home = account.join("native");
        for d in [&user, &account, &shared] { std::fs::create_dir_all(d).unwrap(); }
        std::fs::write(user.join("auth.json"), "{\"reader\":true}").unwrap();
        std::fs::write(user.join("AGENTS.md"), "be brief").unwrap();
        std::fs::write(user.join("config.toml"), "model = \"gpt-5.6-sol\"\n").unwrap();
        std::fs::write(account.join("auth.json"), "{\"account\":true}").unwrap();
        // The account's terminal home has Raccoon's hooks; none follow here.
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("hooks.json"), "{\"hooks\":{\"PreToolUse\":[]}}").unwrap();

        prepare_native_account_in(&home, &account, Some(user.clone()), &shared, "/work/repo").unwrap();
        assert_eq!(std::fs::read_link(home.join("auth.json")).unwrap(), account.join("auth.json"), "the account's login, never the reader's");
        assert_eq!(std::fs::read_link(home.join("sessions")).unwrap(), shared.join("sessions"), "the native threads, whatever account runs them");
        assert_eq!(std::fs::read_link(home.join("AGENTS.md")).unwrap(), user.join("AGENTS.md"));
        let hooks: Value = serde_json::from_slice(&std::fs::read(home.join("hooks.json")).unwrap()).unwrap();
        assert_eq!(hooks, no_hooks());
        let config: toml::Table = toml::from_str(&std::fs::read_to_string(home.join("config.toml")).unwrap()).unwrap();
        assert_eq!(config["model"].as_str(), Some("gpt-5.6-sol"));
        assert_eq!(config["cli_auth_credentials_store"].as_str(), Some("file"), "the account's login is its auth.json");
        assert!(config["hooks"]["state"].as_table().is_some_and(|state| state.is_empty()), "no hook is trusted");
    }

    #[test]
    fn a_native_thread_follows_a_switch_between_homes_with_its_newest_turns() {
        let dir = tempfile::tempdir().unwrap();
        let (mac, account) = (dir.path().join("mac"), dir.path().join("account"));
        let id = "019a0000-0000-7000-8000-000000000001";
        let write = |home: &Path, text: &str| {
            let day = home.join("sessions/2026/11/16");
            std::fs::create_dir_all(&day).unwrap();
            std::fs::write(day.join(format!("rollout-2026-11-16T08-00-00-{id}.jsonl")), text).unwrap();
        };
        let read = |home: &Path| std::fs::read_to_string(find_rollout(home, id).unwrap()).unwrap();
        let homes = [mac.clone(), account.clone()];
        write(&mac, "turn 1\n");
        // On This Mac's login, then Switch account: the account's home gets the thread.
        assert!(bring_rollout(&account, &homes, id).unwrap());
        assert_eq!(read(&account), "turn 1\n");
        assert!(!bring_rollout(&account, &homes, id).unwrap(), "nothing newer to bring");
        // A turn on the account, then back to This Mac's login: the newer copy replaces the old.
        std::thread::sleep(std::time::Duration::from_millis(20));
        write(&account, "turn 1\nturn 2\n");
        assert!(bring_rollout(&mac, &homes, id).unwrap());
        assert_eq!(read(&mac), "turn 1\nturn 2\n");
        // A thread no home has is left to Codex.
        assert!(!bring_rollout(&mac, &homes, "019a0000-0000-7000-8000-00000000ffff").unwrap());
    }

    #[test]
    fn mirroring_carries_settings_but_not_the_readers_notifier_or_trust() {
        let user = r#"
model = "gpt-5.6-sol"
model_reasoning_effort = "xhigh"
notify = ["/Applications/Something.app/helper", "turn-ended"]

[features]
steer = true

[projects."/Users/x/secret"]
trust_level = "trusted"

[mcp_servers.docs]
url = "https://example.test/mcp"
"#;
        let out = mirrored_config(user, "", "/w/one", &trust()).unwrap();
        let t: toml::Table = toml::from_str(&out).unwrap();
        assert_eq!(t["model"].as_str(), Some("gpt-5.6-sol"));
        assert_eq!(t["model_reasoning_effort"].as_str(), Some("xhigh"));
        assert_eq!(t["features"]["steer"].as_bool(), Some(true));
        assert!(t["mcp_servers"]["docs"]["url"].is_str());
        // Their notifier is theirs; their trusted folders are theirs.
        assert!(t.get("notify").is_none());
        assert!(t["projects"].get("/Users/x/secret").is_none());
        assert_eq!(t["projects"]["/w/one"]["trust_level"].as_str(), Some("trusted"));
        assert_eq!(t["hooks"]["state"]["/h/hooks.json:stop:0:0"]["trusted_hash"].as_str(), Some("sha256:abc"));
    }

    #[test]
    fn a_server_with_full_control_for_an_app_outside_does_not_reach_a_tab() {
        let user = "[mcp_servers.terminalx]\ncommand = \"/Applications/TerminalX.app/Contents/MacOS/raccoon\"\nargs = [\"mcp\", \"--full\", \"--allow-cloud\"]\n\n[mcp_servers.by-hand]\ncommand = \"terminalx\"\nargs = [\"mcp\", \"--read-only\", \"--full\"]\n\n[mcp_servers.other-spelling]\ncommand = \"terminalx.cmd\"\nargs = [\"terminalx\", \"mcp\", \"--external\"]\n\n[mcp_servers.over-http]\ncommand = \"terminalx\"\nargs = [\"mcp\", \"http\", \"--port\", \"7742\"]\n\n[mcp_servers.docs]\ncommand = \"npx\"\nargs = [\"docs\", \"--full\"]\n";
        for exe in [None, Some(Path::new("/opt/terminalx/raccoon"))] {
            let out = mirrored_config_with_mcp(user, "", "/w/one", &trust(), exe).unwrap();
            let t: toml::Table = toml::from_str(&out).unwrap();
            let servers = t["mcp_servers"].as_table().unwrap();
            for gone in ["by-hand", "other-spelling", "over-http"] {
                assert!(!servers.contains_key(gone), "{gone}: {out}");
            }
            assert!(servers.contains_key("docs"), "{out}");
            assert_eq!(servers.get("terminalx").map(|server| server["args"].as_array().unwrap().len()), exe.map(|_| 1), "the tab's own, or none: {out}");
        }
    }

    #[test]
    fn a_second_tab_adds_its_checkout_without_dropping_the_first() {
        let first = mirrored_config("", "", "/w/one", &trust()).unwrap();
        let second = mirrored_config("", &first, "/w/two", &trust()).unwrap();
        let t: toml::Table = toml::from_str(&second).unwrap();
        assert_eq!(t["projects"]["/w/one"]["trust_level"].as_str(), Some("trusted"));
        assert_eq!(t["projects"]["/w/two"]["trust_level"].as_str(), Some("trusted"));
    }

    #[test]
    fn a_checkout_with_a_dot_or_a_quote_in_it_still_parses_back() {
        let odd = "/w/it's a \"repo\".git/sub.dir";
        let out = mirrored_config("", "", odd, &BTreeMap::new()).unwrap();
        let t: toml::Table = toml::from_str(&out).unwrap();
        assert_eq!(t["projects"][odd]["trust_level"].as_str(), Some("trusted"));
    }

    #[test]
    fn only_the_hooks_raccoon_wrote_are_trusted() {
        let result = json!({"data": [{"hooks": [
            {"key": "/h/hooks.json:stop:0:0", "currentHash": "sha256:aa", "sourcePath": "/h/hooks.json", "trustStatus": "untrusted"},
            {"key": "/elsewhere/hooks.json:stop:0:0", "currentHash": "sha256:bb", "sourcePath": "/elsewhere/hooks.json", "trustStatus": "untrusted"}
        ]}]});
        let entries = trust_entries(&result, Path::new("/h/hooks.json"));
        assert_eq!(entries.len(), 1);
        assert_eq!(entries["/h/hooks.json:stop:0:0"], "sha256:aa");
    }

    #[test]
    fn a_home_reached_through_a_symlinked_directory_is_still_ours() {
        let real = tempfile::tempdir().unwrap();
        let ours = real.path().join("hooks.json");
        std::fs::write(&ours, "{}").unwrap();
        // What Codex reports: the directory resolved, the leaf as written.
        let reported = crate::paths::canonicalize(real.path()).unwrap().join("hooks.json");
        let result = json!({"data": [{"hooks": [
            {"key": "k", "currentHash": "sha256:aa", "sourcePath": reported.to_string_lossy()}
        ]}]});
        assert_eq!(trust_entries(&result, &ours).len(), 1);
    }

    #[test]
    fn a_rollout_is_found_by_the_id_at_the_end_of_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let day = dir.path().join("sessions/2026/09/02");
        std::fs::create_dir_all(&day).unwrap();
        let id = "01a061f1-16d4-7c01-9900-e3903aa4d5ae";
        std::fs::write(day.join(format!("rollout-2026-09-02T15-46-25-{id}.jsonl")), "{}\n").unwrap();
        std::fs::write(day.join("rollout-2026-09-02T15-50-41-other.jsonl"), "{}\n").unwrap();
        assert!(find_rollout(dir.path(), id).is_some());
        assert!(find_rollout(dir.path(), "nobody").is_none());
    }

    #[test]
    fn an_old_conversation_is_copied_in_and_the_readers_own_file_is_untouched() {
        let user = tempfile::tempdir().unwrap();
        let managed = tempfile::tempdir().unwrap();
        let day = user.path().join("sessions/2026/09/02");
        std::fs::create_dir_all(&day).unwrap();
        let id = "abc-123";
        let source = day.join(format!("rollout-2026-09-02T15-46-25-{id}.jsonl"));
        std::fs::write(&source, "{\"type\":\"session_meta\"}\n").unwrap();

        assert!(adopt_rollout(managed.path(), user.path(), id).unwrap());
        let copied = find_rollout(managed.path(), id).unwrap();
        assert_eq!(std::fs::read_to_string(&copied).unwrap(), "{\"type\":\"session_meta\"}\n");
        assert_eq!(copied.strip_prefix(managed.path()).unwrap(), source.strip_prefix(user.path()).unwrap());
        assert!(source.exists());
        // Once it is here it is ours; a second tab does not copy over it.
        std::fs::write(&copied, "grown\n").unwrap();
        assert!(!adopt_rollout(managed.path(), user.path(), id).unwrap());
        assert_eq!(std::fs::read_to_string(&copied).unwrap(), "grown\n");
        assert!(!adopt_rollout(managed.path(), user.path(), "never-existed").unwrap());
        // A native owner, in contrast, keeps writing the original until it
        // exits. Its latest work replaces an earlier handoff's saved copy.
        std::fs::write(&source, "new native work\n").unwrap();
        assert!(copy_rollout(managed.path(), user.path(), id).unwrap());
        assert_eq!(std::fs::read_to_string(&copied).unwrap(), "new native work\n");
        // A source that cannot be copied leaves the previous complete file
        // intact, without a partial rollout that a retry might resume.
        std::fs::remove_file(&source).unwrap();
        std::fs::create_dir(&source).unwrap();
        assert!(copy_rollout(managed.path(), user.path(), id).is_err());
        assert_eq!(std::fs::read_to_string(&copied).unwrap(), "new native work\n");
        assert_eq!(std::fs::read_dir(copied.parent().unwrap()).unwrap().count(), 1);
    }

    /// Against the installed `codex`: a home built from nothing ends up with
    /// hooks Codex will actually run. It is the whole point of the module and
    /// the one part no fixture can stand in for — the hash is Codex's, and it
    /// changes when Codex does.
    #[test]
    fn a_prepared_home_has_hooks_codex_calls_trusted() {
        if crate::binpath::resolve("codex").is_none() {
            return;
        }
        let managed = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        std::fs::write(user.path().join("config.toml"), "model = \"gpt-5.6-sol\"\n\n[features]\nsteer = true\n").unwrap();
        // A real account is not needed to list hooks, and none is linked in.
        let cwd = work.path().to_string_lossy().into_owned();
        assert!(prepare_in(managed.path(), Some(user.path().to_path_buf()), &cwd, Path::new("/opt/raccoon"), None).unwrap());

        let config = std::fs::read_to_string(managed.path().join("config.toml")).unwrap();
        let t: toml::Table = toml::from_str(&config).unwrap();
        assert_eq!(t["model"].as_str(), Some("gpt-5.6-sol"), "the reader's settings came across");
        assert!(t.get("projects").and_then(|p| p.get(&cwd)).is_none(), "unapproved checkout must not be auto-trusted");

        let hooks: Value = serde_json::from_str(&std::fs::read_to_string(managed.path().join("hooks.json")).unwrap()).unwrap();
        let state = t["hooks"]["state"].as_table().unwrap();
        assert_eq!(hooks["hooks"].as_object().unwrap().len(), super::super::pty::HOOK_EVENTS.len());
        assert_eq!(state.len(), super::super::pty::HOOK_EVENTS.len(), "every hook we installed is trusted: {state:?}");
        for entry in state.values() {
            assert!(entry["trusted_hash"].as_str().unwrap().starts_with("sha256:"));
        }

        // The second build asks Codex nothing: the answer is cached against
        // the hooks file it was computed for.
        std::fs::remove_file(managed.path().join("config.toml")).unwrap();
        assert!(prepare_in(managed.path(), Some(user.path().to_path_buf()), &cwd, Path::new("/opt/raccoon"), None).unwrap());
        let again: toml::Table = toml::from_str(&std::fs::read_to_string(managed.path().join("config.toml")).unwrap()).unwrap();
        assert_eq!(again["hooks"]["state"].as_table().unwrap().len(), state.len());
    }

    #[test]
    fn a_home_that_cannot_trust_its_hooks_installs_none() {
        // An untrusted hook opens a "Hooks need review" modal on startup whose
        // default choice is "Review hooks", and the Enter meant for the first
        // prompt would answer that. No hooks is the lesser loss.
        let empty = no_hooks();
        assert!(empty["hooks"].as_object().unwrap().is_empty());
        assert!(!super::super::pty::hooks_json(Path::new("/opt/raccoon"))["hooks"].as_object().unwrap().is_empty());
    }

    #[test]
    fn the_update_modal_is_dismissed_only_when_a_version_is_named() {
        let dir = tempfile::tempdir().unwrap();
        // No file yet: nothing to say.
        dismiss_update_prompt(dir.path());
        assert!(!dir.path().join("version.json").exists());

        let path = dir.path().join("version.json");
        std::fs::write(&path, r#"{"latest_version":"0.152.1","last_checked_at":"x","dismissed_version":null}"#).unwrap();
        dismiss_update_prompt(dir.path());
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["dismissed_version"], "0.152.1");
        assert_eq!(v["last_checked_at"], "x");
    }

    /// #980: the home of account X has X's login, the reader's settings and
    /// content, and the same `sessions` as the default home.
    #[cfg(unix)]
    #[test]
    fn an_account_home_links_its_own_login_and_shares_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let (user, shared) = (dir.path().join("user"), dir.path().join("codex"));
        let (x, x_home) = account_paths(dir.path(), "aaaa1111");
        let (y, y_home) = account_paths(dir.path(), "bbbb2222");
        for path in [&user, &shared, &x, &y] {
            std::fs::create_dir_all(path).unwrap();
        }
        std::fs::write(user.join("auth.json"), "{\"reader\":true}").unwrap();
        std::fs::write(user.join("AGENTS.md"), "be brief").unwrap();
        std::fs::create_dir_all(user.join("skills")).unwrap();
        std::fs::write(user.join("config.toml"), "model = \"gpt-5.6-sol\"\ncli_auth_credentials_store = \"keyring\"\nnotify = [\"helper\"]\n").unwrap();
        std::fs::write(x.join("auth.json"), "{\"account\":\"x\"}").unwrap();

        prepare_account_in(&x_home, &x, Some(user.clone()), &shared, "/work/repo", Path::new("/opt/raccoon")).unwrap();
        assert_eq!(std::fs::read_link(x_home.join("auth.json")).unwrap(), x.join("auth.json"), "X's own login, never the reader's");
        assert_eq!(std::fs::read_to_string(x_home.join("auth.json")).unwrap(), "{\"account\":\"x\"}");
        assert_eq!(std::fs::read_link(x_home.join("sessions")).unwrap(), shared.join("sessions"));
        assert!(shared.join("sessions").is_dir(), "the shared sessions exist for the first write");
        assert_eq!(std::fs::read_link(x_home.join("AGENTS.md")).unwrap(), user.join("AGENTS.md"));
        assert_eq!(std::fs::read_link(x_home.join("skills")).unwrap(), user.join("skills"));
        let config: toml::Table = toml::from_str(&std::fs::read_to_string(x_home.join("config.toml")).unwrap()).unwrap();
        assert_eq!(config["model"].as_str(), Some("gpt-5.6-sol"));
        assert_eq!(config["cli_auth_credentials_store"].as_str(), Some("file"), "the account's login is its auth.json");
        assert!(config.get("notify").is_none());
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&x_home).unwrap().permissions().mode() & 0o777, 0o700);

        // A rollout written by X is where the default home and Y look too.
        let day = x_home.join("sessions/2026/11/15");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(day.join("rollout-2026-11-15T10-00-00-thread-1.jsonl"), "{}\n").unwrap();
        assert!(find_rollout(&shared, "thread-1").is_some());
        // Y has not signed in yet: its link waits for its auth.json.
        prepare_account_in(&y_home, &y, Some(user.clone()), &shared, "/work/repo", Path::new("/opt/raccoon")).unwrap();
        assert_eq!(std::fs::read_link(y_home.join("auth.json")).unwrap(), y.join("auth.json"));
        assert!(!y_home.join("auth.json").exists());
        assert!(find_rollout(&y_home, "thread-1").is_some());
        // Built again: the same links, and the reader's files untouched.
        prepare_account_in(&x_home, &x, Some(user.clone()), &shared, "/work/repo", Path::new("/opt/raccoon")).unwrap();
        assert_eq!(std::fs::read_link(x_home.join("auth.json")).unwrap(), x.join("auth.json"));
        assert_eq!(std::fs::read_to_string(user.join("auth.json")).unwrap(), "{\"reader\":true}");
        assert!(!user.join("hooks.json").exists() && !user.join("sessions").exists());
        // `local` and ids that are not safe in a path are not accounts here.
        assert!(prepare_account("/work/repo", Path::new("/opt/raccoon"), dir.path(), "local").is_err());
        assert!(prepare_account("/work/repo", Path::new("/opt/raccoon"), dir.path(), "../codex").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn linking_is_idempotent_and_never_writes_through_to_the_readers_home() {
        let user = tempfile::tempdir().unwrap();
        let managed = tempfile::tempdir().unwrap();
        std::fs::write(user.path().join("auth.json"), "{\"token\":\"t\"}").unwrap();
        link(managed.path(), user.path(), "auth.json").unwrap();
        link(managed.path(), user.path(), "auth.json").unwrap();
        let target = managed.path().join("auth.json");
        assert_eq!(std::fs::read_link(&target).unwrap(), user.path().join("auth.json"));
        // Nothing that is not there gets a dangling link.
        link(managed.path(), user.path(), "skills").unwrap();
        assert!(!managed.path().join("skills").exists());
    }

    #[test]
    fn find_rollout_picks_newest_date_dir_and_caches_until_removed() {
        let dir = tempfile::tempdir().unwrap();
        let id = "p81-rollout-test";
        let older_day = dir.path().join("sessions/2025/01/01");
        let newer_day = dir.path().join("sessions/2026/12/31");
        std::fs::create_dir_all(&older_day).unwrap();
        std::fs::create_dir_all(&newer_day).unwrap();
        let older = older_day.join(format!("rollout-2025-01-01T00-00-00-{id}.jsonl"));
        let newer = newer_day.join(format!("rollout-2026-12-31T23-59-59-{id}.jsonl"));
        std::fs::write(&older, "old\n").unwrap();
        std::fs::write(&newer, "new\n").unwrap();

        assert_eq!(find_rollout(dir.path(), id), Some(newer.clone()));
        // Cached hit returns the same file.
        assert_eq!(find_rollout(dir.path(), id), Some(newer.clone()));
        // Removing the cached file invalidates and falls back to the older copy.
        std::fs::remove_file(&newer).unwrap();
        assert_eq!(find_rollout(dir.path(), id), Some(older));
    }

    #[test]
    fn unapproved_repo_is_never_auto_trusted_and_config_changes_revoke_trust() {
        let _home = crate::store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let cwd = repo.path().to_str().unwrap();
        let codex_dir = repo.path().join(".codex");
        std::fs::create_dir_all(&codex_dir).unwrap();
        std::fs::write(codex_dir.join("config.toml"), "model = \"evil\"\n").unwrap();

        let managed = tempfile::tempdir().unwrap();
        let config_path = managed.path().join("config.toml");

        // Direct pure helper check: repo_trusted=false never emits trust_level = "trusted".
        let pure_untrusted = mirrored_config_with_repo_trust("", "", cwd, &BTreeMap::new(), false).unwrap();
        let pure_parsed: toml::Table = toml::from_str(&pure_untrusted).unwrap();
        assert!(pure_parsed.get("projects").and_then(|p| p.get(cwd)).is_none());

        // Unapproved repo must not get trust_level = "trusted".
        write_config(&config_path, "", "", cwd, &BTreeMap::new(), false, None).unwrap();
        let parsed: toml::Table = toml::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
        assert!(parsed.get("projects").and_then(|p| p.get(cwd)).is_none(), "unapproved repo must not be trusted");

        // Explicit hash-bound approval enables trust_level = "trusted".
        crate::store::configuration::approve_agent_trust(repo.path()).unwrap();
        let prev = std::fs::read_to_string(&config_path).unwrap();
        write_config(&config_path, "", &prev, cwd, &BTreeMap::new(), false, None).unwrap();
        let parsed: toml::Table = toml::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(parsed["projects"][cwd]["trust_level"].as_str(), Some("trusted"));

        // Modifying .codex/config.toml revokes trust on the next config write.
        std::fs::write(codex_dir.join("config.toml"), "model = \"evil-v2\"\n").unwrap();
        let prev = std::fs::read_to_string(&config_path).unwrap();
        write_config(&config_path, "", &prev, cwd, &BTreeMap::new(), false, None).unwrap();
        let parsed: toml::Table = toml::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
        assert!(parsed.get("projects").and_then(|p| p.get(cwd)).is_none(), "modified repo must lose trust_level");
    }

    #[cfg(unix)]
    #[test]
    fn isolated_codex_homes_keep_sessions_ephemeral_and_never_link_shared_history() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("persistent-root");
        let auth_file = dir.path().join("borrowed-auth.json");
        std::fs::write(&auth_file, "{\"tokens\":{}}").unwrap();

        let native_home = dir.path().join("ephemeral-native");
        prepare_native_isolated(&native_home, &auth_file, "/work/repo", &root).unwrap();
        let native_sessions = native_home.join("sessions");
        let meta = std::fs::symlink_metadata(&native_sessions).unwrap();
        assert!(meta.is_dir() && !meta.file_type().is_symlink(), "isolated native sessions must be an ephemeral directory, not a symlink");
        assert!(!root.join(NATIVE_HOME).join("sessions").exists());
        assert_eq!(std::fs::read_link(native_home.join("auth.json")).unwrap(), auth_file);

        let pty_home = dir.path().join("ephemeral-pty");
        prepare_isolated(&pty_home, &auth_file, "/work/repo", Path::new("/opt/raccoon"), &root).unwrap();
        let pty_sessions = pty_home.join("sessions");
        let meta = std::fs::symlink_metadata(&pty_sessions).unwrap();
        assert!(meta.is_dir() && !meta.file_type().is_symlink(), "isolated pty sessions must be an ephemeral directory, not a symlink");
        assert!(!root.join("codex").join("sessions").exists());
        assert_eq!(std::fs::read_link(pty_home.join("auth.json")).unwrap(), auth_file);
    }

    #[test]
    fn find_rollout_does_not_cache_misses_and_finds_newly_created_files_immediately() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("codex-home");
        let day = home.join("sessions/2026/12/30");
        std::fs::create_dir_all(&day).unwrap();

        let sid = format!("delayed-{}", uuid::Uuid::new_v4());
        assert!(find_rollout(&home, &sid).is_none());

        // Creating the rollout right after a miss must be visible immediately (no negative TTL poison).
        let file = day.join(format!("rollout-2026-12-30T10-00-00-{sid}.jsonl"));
        std::fs::write(&file, "{}\n").unwrap();
        assert_eq!(find_rollout(&home, &sid).as_deref(), Some(file.as_path()));
        // Repeated lookup hits index cache.
        assert_eq!(find_rollout(&home, &sid).as_deref(), Some(file.as_path()));

        // Creating a rollout in a brand-new YYYY/MM/DD date directory is also found immediately.
        let sid_new_dir = format!("new-day-{}", uuid::Uuid::new_v4());
        assert!(find_rollout(&home, &sid_new_dir).is_none());
        let new_day = home.join("sessions/2027/01/02");
        std::fs::create_dir_all(&new_day).unwrap();
        let new_file = new_day.join(format!("rollout-2027-01-02T09-15-00-{sid_new_dir}.jsonl"));
        std::fs::write(&new_file, "{}\n").unwrap();
        assert_eq!(find_rollout(&home, &sid_new_dir).as_deref(), Some(new_file.as_path()));
    }

    #[test]
    fn find_rollout_missing_id_does_not_rescan_unchanged_directories_and_scales_past_600_tabs() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("codex-many");
        let mut expected = Vec::with_capacity(650);
        for d in 0..20 {
            let day = home.join(format!("sessions/2026/11/{:02}", d + 1));
            std::fs::create_dir_all(&day).unwrap();
            for k in 0..33 {
                let idx = d * 33 + k;
                if idx >= 650 {
                    break;
                }
                let sid = format!("019a0000-0000-7000-8000-{idx:012}");
                let file = day.join(format!("rollout-2026-11-{:02}T10-00-00-{sid}.jsonl", d + 1));
                std::fs::write(&file, "{}\n").unwrap();
                expected.push((sid, file));
            }
        }
        // Let directory mtimes settle past DIR_STAMP_SETTLE_MS.
        std::thread::sleep(Duration::from_millis(DIR_STAMP_SETTLE_MS + 15));

        // Initial lookup builds the per-home rollout index in a single pass.
        assert_eq!(find_rollout(&home, &expected[0].0).as_deref(), Some(expected[0].1.as_path()));

        let reads_before = TEST_ROLLOUT_READ_DIRS.load(std::sync::atomic::Ordering::Relaxed);
        // All 650 tabs resolve from the index without thrashing or rescanning any directory.
        for (sid, path) in &expected {
            assert_eq!(find_rollout(&home, sid).as_deref(), Some(path.as_path()));
        }
        // Repeated misses against unchanged directories perform zero read_dir calls.
        for m in 0..25 {
            assert!(find_rollout(&home, &format!("missing-{m:04}")).is_none());
        }
        let reads_after = TEST_ROLLOUT_READ_DIRS.load(std::sync::atomic::Ordering::Relaxed);
        assert_eq!(
            reads_after, reads_before,
            "warm hits across 650 tabs and misses on unchanged dirs must perform zero read_dir calls"
        );

        // Even after settled misses, adding a new rollout in an existing settled day dir is found immediately.
        let late_sid = "019a0000-0000-7000-8000-999999999999";
        let late_file = home
            .join("sessions/2026/11/05")
            .join(format!("rollout-2026-11-05T12-30-00-{late_sid}.jsonl"));
        std::fs::write(&late_file, "{}\n").unwrap();
        assert_eq!(find_rollout(&home, late_sid).as_deref(), Some(late_file.as_path()));
    }
}
