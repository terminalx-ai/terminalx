//! Everything under `~/.raccoon`.
//!
//! Two kinds of file with two kinds of write:
//! - per-tab event logs (`sessions/<session>/<tab>.jsonl`) are append-only and
//!   have one writer, so `O_APPEND` alone keeps them consistent;
//! - shared JSON (`index.json`, `projects.json`, `settings.json`) is rewritten
//!   whole under a process-wide lock and lands via write-temp + rename.

pub mod automations;
pub mod cloud_pins;
pub mod bots;
pub mod activity;
pub mod message_activity;
pub mod index;
pub mod conversation_titles;
pub mod projects;
pub mod review_comments;
pub mod quick;
pub mod settings;
pub mod snippets;
pub mod workstreams;
pub mod environment;
pub mod configuration;
mod config_files;
pub mod unsaved;
pub(crate) mod managed_configuration;
// Dormant transactional journal primitive; no live event publisher uses it.
#[allow(dead_code)]
pub(crate) mod batch_journal;
pub(crate) mod transaction;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use anyhow::{Context, Result};

const WRITE_LOCK_STRIPES: usize = 64;
static WRITE_LOCKS: [Mutex<()>; WRITE_LOCK_STRIPES] = [const { Mutex::new(()) }; WRITE_LOCK_STRIPES];

pub(crate) fn write_lock_for(path: &Path) -> &'static Mutex<()> {
    use std::hash::{Hash, Hasher};
    // Key by the staging path stem so files sharing `<stem>.tmp.<pid>` serialize
    // on the same stripe while unrelated store files write concurrently.
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.with_extension("").hash(&mut hasher);
    &WRITE_LOCKS[(hasher.finish() as usize) % WRITE_LOCK_STRIPES]
}

/// Lightweight metadata fingerprint for cache invalidation without reading file contents.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

impl FileStamp {
    pub(crate) fn len(&self) -> u64 {
        self.len
    }

    pub(crate) fn modified(&self) -> Option<std::time::SystemTime> {
        self.modified
    }

    pub(crate) fn from_metadata(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            FileStamp {
                len: meta.len(),
                modified: meta.modified().ok(),
                ino: meta.ino(),
                ctime: meta.ctime(),
                ctime_nsec: meta.ctime_nsec(),
            }
        }
        #[cfg(not(unix))]
        {
            FileStamp {
                len: meta.len(),
                modified: meta.modified().ok(),
            }
        }
    }
}

pub(crate) fn file_stamp(path: &Path) -> std::io::Result<Option<FileStamp>> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(FileStamp::from_metadata(&meta))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// `~/.raccoon`, created on first use with owner-only permissions so the
/// transcripts and the orchestration socket in it are private to this user.
pub fn root() -> Result<PathBuf> {
    let root = match state_home_env() {
        Some(p) => PathBuf::from(p),
        None => {
            #[cfg(test)]
            anyhow::bail!(
                "refusing to use a live TerminalX data directory in tests; call crate::store::temp_home() or set an isolated TERMINALX_HOME"
            );
            #[cfg(not(test))]
            {
                dirs::home_dir().context("no home directory")?.join(".raccoon")
            }
        }
    };
    #[cfg(windows)]
    harden_root(&root)?;
    ensure_dir(root)
}

/// On Windows a new home is created owner-only, as `ensure_dir` makes one
/// `0o700` on Unix. An existing home, which may be a folder the person chose,
/// is only checked, never changed: one another account owns or can open is
/// refused, with how to fix it, before anything is stored in it.
#[cfg(windows)]
fn harden_root(root: &Path) -> Result<()> {
    static CHECKED: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());
    let mut checked = CHECKED.lock().unwrap_or_else(|e| e.into_inner());
    if checked.iter().any(|done| done == root) {
        return Ok(());
    }
    if root.exists() {
        if let Err(error) = crate::win::security::verify_private(root) {
            anyhow::bail!(
                "{} is not private to this Windows account ({error}). TerminalX keeps credentials and transcripts there, so it was left unchanged and not used. Make it private, for example with `icacls \"{}\" /inheritance:r /grant:r \"%USERNAME%\":(OI)(CI)F`, or choose another folder.",
                root.display(), root.display()
            );
        }
    } else {
        crate::win::fs::create_private_dir_all(root).with_context(|| format!("create {}", root.display()))?;
    }
    checked.push(root.to_owned());
    Ok(())
}


/// Resolve the state directory. TERMINALX_HOME is canonical; RACCOON_HOME is
/// accepted during migration when the canonical variable is unset.
///
/// Under `cfg(test)`, a live TerminalX data directory (such as `~/.raccoon`,
/// `~/.terminalx/data`, or an inherited `TERMINALX_HOME` belonging to a parent
/// TerminalX runtime whose hook/control socket lives inside it) is ignored so
/// unit tests run inside a TerminalX agent session can never mutate live state.
pub fn state_home_env() -> Option<String> {
    let value = std::env::var("TERMINALX_HOME")
        .ok()
        .or_else(|| std::env::var("RACCOON_HOME").ok())?;
    #[cfg(test)]
    if is_protected_live_home_in_test(Path::new(&value)) {
        return None;
    }
    Some(value)
}

#[cfg(test)]
static INHERITED_CONTROL_SOCKETS: LazyLock<Vec<PathBuf>> = LazyLock::new(|| {
    [crate::hooks::CONTROL_SOCKET_ENV, crate::hooks::SOCKET_ENV]
        .into_iter()
        .filter_map(std::env::var_os)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .collect()
});

#[cfg(test)]
fn normalize_lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
fn same_path_or_canonical(a: &Path, b: &Path) -> bool {
    if normalize_lexical(a) == normalize_lexical(b) {
        return true;
    }
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(ca), Ok(cb)) if ca == cb)
}

#[cfg(test)]
fn dir_contains_path(dir: &Path, child: &Path) -> bool {
    let lex_dir = normalize_lexical(dir);
    let lex_child = normalize_lexical(child);
    if lex_child.starts_with(&lex_dir) {
        return true;
    }
    if let Ok(canon_dir) = fs::canonicalize(dir) {
        if let Ok(canon_child) = fs::canonicalize(child) {
            return canon_child.starts_with(&canon_dir);
        }
        if let Some(parent) = child.parent() {
            if let Ok(canon_parent) = fs::canonicalize(parent) {
                return canon_parent.starts_with(&canon_dir);
            }
        }
    }
    false
}

#[cfg(test)]
fn windows_pipe_prefix_for(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(path.to_string_lossy().to_lowercase().as_bytes());
    format!(r"\\.\pipe\terminalx-{:x}", digest)
}

#[cfg(test)]
fn socket_matches_windows_pipe(candidate: &Path, socket: &Path) -> bool {
    let socket_str = socket.to_string_lossy().to_lowercase();
    if !socket_str.starts_with(r"\\.\pipe\terminalx-") {
        return false;
    }
    let matches_prefix = |prefix: String| {
        socket_str == prefix
            || socket_str
                .strip_prefix(&prefix)
                .is_some_and(|rest| rest.starts_with('-'))
    };
    if let Ok(canon) = crate::paths::Canonical::canonical(candidate) {
        if matches_prefix(windows_pipe_prefix_for(&canon)) {
            return true;
        }
    }
    matches_prefix(windows_pipe_prefix_for(&normalize_lexical(candidate)))
        || matches_prefix(windows_pipe_prefix_for(candidate))
}

#[cfg(test)]
fn unix_long_path_socket_fallback(candidate: &Path, socket: &Path) -> bool {
    // Match `hooks::own_socket_path`'s Unix temp-dir fallback: when
    // `<candidate>/run/hooks-<suffix>.sock` exceeds `sun_path`, the live
    // runtime listens at `<temp>/terminalx-<suffix>-<rand>/hooks.sock`.
    if socket.file_name().and_then(|name| name.to_str()) != Some("hooks.sock") {
        return false;
    }
    let Some(dir_name) = socket
        .parent()
        .and_then(|parent| parent.file_name())
        .and_then(|name| name.to_str())
    else {
        return false;
    };
    let Some(rest) = dir_name.strip_prefix("terminalx-") else {
        return false;
    };
    let Some((suffix, rand)) = rest.rsplit_once('-') else {
        return false;
    };
    if suffix.is_empty()
        || rand.is_empty()
        || !suffix.bytes().all(|b| b.is_ascii_digit() || b == b'-')
    {
        return false;
    }
    const SUN_PATH: usize = if cfg!(any(target_os = "linux", target_os = "android")) {
        108
    } else {
        104
    };
    let socket_name = format!("hooks-{suffix}.sock");
    let lexical_len = normalize_lexical(candidate)
        .join("run")
        .join(&socket_name)
        .to_string_lossy()
        .len();
    let canonical_len = fs::canonicalize(candidate)
        .ok()
        .map(|canon| {
            canon
                .join("run")
                .join(&socket_name)
                .to_string_lossy()
                .len()
        })
        .unwrap_or(0);
    lexical_len >= SUN_PATH || canonical_len >= SUN_PATH
}

#[cfg(test)]
fn is_protected_live_home(
    candidate: &Path,
    user_home: Option<&Path>,
    inherited_sockets: &[PathBuf],
) -> bool {
    if candidate.to_string_lossy().trim().is_empty() {
        return true;
    }
    if let Some(home) = user_home {
        for protected in [
            home.join(".raccoon"),
            home.join(".terminalx"),
            home.join(".terminalx").join("data"),
        ] {
            if same_path_or_canonical(candidate, &protected) {
                return true;
            }
        }
    }
    inherited_sockets.iter().any(|socket| {
        dir_contains_path(candidate, socket)
            || socket_matches_windows_pipe(candidate, socket)
            || unix_long_path_socket_fallback(candidate, socket)
    })
}

#[cfg(test)]
fn is_protected_live_home_in_test(candidate: &Path) -> bool {
    let home = dirs::home_dir();
    is_protected_live_home(candidate, home.as_deref(), &INHERITED_CONTROL_SOCKETS)
}

pub fn ensure_dir(p: PathBuf) -> Result<PathBuf> {
    if !p.exists() {
        fs::create_dir_all(&p).with_context(|| format!("create {}", p.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&p, fs::Permissions::from_mode(0o700))
                .with_context(|| format!("set 0o700 permissions on {}", p.display()))?;
        }
    }
    Ok(p)
}

pub fn sessions_dir() -> Result<PathBuf> {
    ensure_dir(root()?.join("sessions"))
}

pub fn session_dir(session_id: &str) -> Result<PathBuf> {
    ensure_dir(sessions_dir()?.join(session_id))
}

pub fn attachments_dir(session_id: &str) -> Result<PathBuf> {
    ensure_dir(root()?.join("attachments").join(session_id))
}

pub fn log_path(session_id: &str, tab_id: &str) -> Result<PathBuf> {
    session_dir(session_id)?;
    log_path_in(&root()?, session_id, tab_id)
}

/// Derive a tab's event log path directly from an already-loaded [`index::TabEntry`]
/// without re-reading or re-parsing `sessions/index.json` (P-60).
pub fn log_path_for_tab(root: &Path, session_id: &str, tab: &index::TabEntry) -> Result<PathBuf> {
    let name = match tab.unknown.get("resetLogId") {
        None | Some(serde_json::Value::Null) => format!("{}.jsonl", tab.id),
        Some(serde_json::Value::String(id)) if uuid::Uuid::parse_str(id).is_ok() => {
            format!("{}.reset-{id}.jsonl", tab.id)
        }
        Some(_) => anyhow::bail!("Invalid reset log id."),
    };
    Ok(root.join("sessions").join(session_id).join(name))
}

#[derive(Clone, PartialEq, Eq)]
enum ResetLogEntry {
    Valid(String),
    Invalid,
}

struct CachedLogPaths {
    stamp: Option<FileStamp>,
    entries: HashMap<(String, String), ResetLogEntry>,
    last_used: u64,
}

#[derive(Default)]
struct LogPathCache {
    tick: u64,
    by_index: HashMap<PathBuf, CachedLogPaths>,
}

const MAX_LOG_PATH_CACHE_ROOTS: usize = 16;
static LOG_PATH_CACHE: LazyLock<Mutex<LogPathCache>> = LazyLock::new(Default::default);

#[cfg(test)]
thread_local! {
    pub(crate) static TEST_LOG_PATH_PARSES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

fn invalidate_log_path_cache(path: &Path) {
    if path.file_name().is_some_and(|name| name == "index.json") {
        LOG_PATH_CACHE.lock().unwrap_or_else(|e| e.into_inner()).by_index.remove(path);
    }
}

fn classify_reset_log_value(val: Option<&serde_json::Value>) -> Option<ResetLogEntry> {
    match val {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(id)) if uuid::Uuid::parse_str(id).is_ok() => {
            Some(ResetLogEntry::Valid(id.clone()))
        }
        Some(_) => Some(ResetLogEntry::Invalid),
    }
}

/// Advance a warm `LOG_PATH_CACHE` entry's stamp after an index write that left
/// every tab's `resetLogId` untouched, avoiding a disk re-read and JSON re-parse
/// on the next `log_path_in` call. Evicts the entry if stamps disagree.
pub(crate) fn refresh_log_path_cache_stamp(
    index_path: &Path,
    prev_stamp: Option<FileStamp>,
    post_stamp: Option<FileStamp>,
) {
    let mut cache = LOG_PATH_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    match (prev_stamp, post_stamp) {
        (Some(prev), Some(post)) => {
            if let Some(entry) = cache.by_index.get_mut(index_path) {
                if entry.stamp == Some(prev) {
                    entry.stamp = Some(post);
                    return;
                }
                if entry.stamp == Some(post) {
                    return;
                }
            }
            cache.by_index.remove(index_path);
        }
        _ => {
            cache.by_index.remove(index_path);
        }
    }
}

/// Refresh an existing `LOG_PATH_CACHE` entry directly from an already-in-memory
/// index snapshot after writing `sessions/index.json` so `log_path_in` never
/// re-reads and re-parses the file just written by this process.
pub(crate) fn sync_log_path_cache_from_index(
    index_path: &Path,
    post_stamp: Option<FileStamp>,
    sessions: &[index::SessionEntry],
    closed_tabs: &[index::ClosedTab],
) {
    let mut cache = LOG_PATH_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let Some(stamp) = post_stamp else {
        cache.by_index.remove(index_path);
        return;
    };
    if !cache.by_index.contains_key(index_path) {
        return;
    }
    let mut entries = HashMap::new();
    // Active tabs take precedence over closed tabs, matching `parse_reset_log_entries`.
    for session in sessions {
        for tab in &session.tabs {
            if let Some(entry) = classify_reset_log_value(tab.unknown.get("resetLogId")) {
                entries.entry((session.id.clone(), tab.id.clone())).or_insert(entry);
            }
        }
    }
    for closed in closed_tabs {
        if let Some(entry) = classify_reset_log_value(closed.tab.unknown.get("resetLogId")) {
            entries.entry((closed.session_id.clone(), closed.tab.id.clone())).or_insert(entry);
        }
    }
    cache.tick = cache.tick.wrapping_add(1);
    let tick = cache.tick;
    cache.by_index.insert(
        index_path.to_path_buf(),
        CachedLogPaths {
            stamp: Some(stamp),
            entries,
            last_used: tick,
        },
    );
}

fn parse_reset_log_entries(index_path: &Path) -> Result<HashMap<(String, String), ResetLogEntry>> {
    #[derive(serde::Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct MinimalIndex {
        #[serde(default)]
        sessions: Vec<MinimalSession>,
        #[serde(default)]
        closed_tabs: Vec<MinimalClosedTab>,
    }
    #[derive(serde::Deserialize)]
    struct MinimalSession {
        #[serde(default)]
        id: String,
        #[serde(default)]
        tabs: Vec<MinimalTab>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct MinimalClosedTab {
        #[serde(default)]
        session_id: String,
        tab: MinimalTab,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct MinimalTab {
        #[serde(default)]
        id: String,
        #[serde(default)]
        reset_log_id: Option<serde_json::Value>,
    }

    #[cfg(test)]
    TEST_LOG_PATH_PARSES.with(|count| count.set(count.get() + 1));

    let minimal: MinimalIndex = match read_json(index_path) {
        Ok(Some(minimal)) => minimal,
        // Missing or damaged: the list's own reader puts its last good copy back.
        _ => read_json_or_quarantine(&index::readable_at(index_path)?)?,
    };
    let mut entries = HashMap::new();
    let classify = |val: Option<serde_json::Value>| -> Option<ResetLogEntry> {
        match val {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(id)) if uuid::Uuid::parse_str(&id).is_ok() => Some(ResetLogEntry::Valid(id)),
            Some(_) => Some(ResetLogEntry::Invalid),
        }
    };
    // Active tabs take precedence over closed tabs, matching the original `.find().or_else(...)` order.
    for session in minimal.sessions {
        for tab in session.tabs {
            if let Some(entry) = classify(tab.reset_log_id) {
                entries.entry((session.id.clone(), tab.id)).or_insert(entry);
            }
        }
    }
    for closed in minimal.closed_tabs {
        if let Some(entry) = classify(closed.tab.reset_log_id) {
            entries.entry((closed.session_id, closed.tab.id)).or_insert(entry);
        }
    }
    Ok(entries)
}

/// The index selects an immutable log generation together with its provider
/// conversation. A reset never exposes half of that switch after a crash.
/// Read the raw index here: projecting message activity would recurse.
pub(crate) fn log_path_in(root: &Path, session_id: &str, tab_id: &str) -> Result<PathBuf> {
    let index_path = root.join("sessions/index.json");
    let current_stamp = file_stamp(&index_path)?;

    let cached_entry = {
        let mut cache = LOG_PATH_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let hit = cache.by_index.get(&index_path).is_some_and(|c| c.stamp == current_stamp);
        if hit {
            cache.tick = cache.tick.wrapping_add(1);
            let tick = cache.tick;
            let entry = cache.by_index.get_mut(&index_path).unwrap();
            entry.last_used = tick;
            Some(entry.entries.get(&(session_id.to_owned(), tab_id.to_owned())).cloned())
        } else {
            None
        }
    };

    let generation = match cached_entry {
        Some(entry) => entry,
        None => {
            let parsed = parse_reset_log_entries(&index_path)?;
            let result = parsed.get(&(session_id.to_owned(), tab_id.to_owned())).cloned();
            let mut cache = LOG_PATH_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            cache.tick = cache.tick.wrapping_add(1);
            let tick = cache.tick;
            if !cache.by_index.contains_key(&index_path) && cache.by_index.len() >= MAX_LOG_PATH_CACHE_ROOTS {
                if let Some(oldest) = cache.by_index.iter().min_by_key(|(_, v)| v.last_used).map(|(k, _)| k.clone()) {
                    cache.by_index.remove(&oldest);
                }
            }
            cache.by_index.insert(
                index_path,
                CachedLogPaths {
                    stamp: current_stamp,
                    entries: parsed,
                    last_used: tick,
                },
            );
            result
        }
    };

    let name = match generation {
        Some(ResetLogEntry::Valid(id)) => format!("{tab_id}.reset-{id}.jsonl"),
        None => format!("{tab_id}.jsonl"),
        Some(ResetLogEntry::Invalid) => anyhow::bail!("Invalid reset log id."),
    };
    Ok(root.join("sessions").join(session_id).join(name))
}

/// Rewrite `path` atomically. Readers never see a torn file: the temp file is
/// fully written and fsynced before the rename swaps it in.
///
/// The temp file is created owner-only rather than tightened afterwards —
/// these files hold API keys and transcripts, and a umask of 022 would
/// otherwise leave every byte world-readable for the whole write. When the
/// target already exists its mode is carried over: `~/.claude.json` is the
/// CLI's file, not ours, and a rewrite is no place to change what its owner
/// chose.
///
/// The temp file is created new, never opened through a link: in a folder
/// another program can write to (a bot's home), a file or a link planted at
/// its name is removed (the link itself, never what it points to) and the
/// create tried once more, so the write never goes through it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    write_atomic_unless(path, bytes, || false).map(|_| ())
}

/// Atomic write+rename without `fsync`/`F_FULLFSYNC`, for derived or ephemeral
/// caches that can be rebuilt on crash and must not stall on NVMe flush barriers.
pub fn write_atomic_nosync(path: &Path, bytes: &[u8]) -> Result<()> {
    write_atomic_inner(path, bytes, false, true, || false).map(|_| ())
}

/// [`write_atomic`], asking `abandon` once the new bytes are written and
/// fsynced beside `path`, right before the rename swaps them in. When it
/// says so, the temp file is removed, `path` is left untouched and
/// `Ok(false)` is returned. This narrows, but cannot close, the window in
/// which another program's write to `path` is lost: one landing after
/// `abandon` answered and before the rename is still replaced.
pub fn write_atomic_unless(path: &Path, bytes: &[u8], abandon: impl FnOnce() -> bool) -> Result<bool> {
    write_atomic_inner(path, bytes, true, true, abandon)
}

const MAX_SWEPT_STEMS: usize = 512;
static SWEPT_TEMP_STEMS: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

fn temp_path(path: &Path) -> PathBuf {
    path.with_extension(format!("tmp.{}", std::process::id()))
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return true; };
    // SAFETY: signal 0 probes whether `pid` exists without delivering a signal.
    pid > 0 && (unsafe { libc::kill(pid, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    pid > 0 && crate::win::process::is_running(pid)
}

#[cfg(not(any(unix, windows)))]
fn process_alive(_pid: u32) -> bool {
    true
}

/// Remove `<stem>.tmp.<dead_pid>` siblings left behind by a crashed or killed
/// writer. Callers hold `write_lock_for(path)` so this process's own staging
/// file cannot race, and any live PID is left untouched.
fn sweep_orphaned_temps(path: &Path) {
    let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return;
    };
    let stem = path.with_extension("");
    let Some(stem_name) = stem.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    let prefix = format!("{stem_name}.tmp.");
    let my_pid = std::process::id();
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(pid_str) = name_str.strip_prefix(&prefix) else {
            continue;
        };
        if pid_str.is_empty() || !pid_str.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if pid == my_pid || process_alive(pid) {
            continue;
        }
        let candidate = entry.path();
        if fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = fs::remove_file(&candidate);
        }
    }
}

fn sweep_orphaned_temps_once(path: &Path) {
    let stem = path.with_extension("");
    {
        let mut swept = SWEPT_TEMP_STEMS.lock().unwrap_or_else(|e| e.into_inner());
        if swept.contains(&stem) {
            return;
        }
        if swept.len() >= MAX_SWEPT_STEMS {
            swept.clear();
        }
        swept.insert(stem);
    }
    sweep_orphaned_temps(path);
}

fn write_atomic_inner(
    path: &Path,
    bytes: &[u8],
    sync: bool,
    invalidate_log_cache: bool,
    abandon: impl FnOnce() -> bool,
) -> Result<bool> {
    let _guard = write_lock_for(path).lock().unwrap_or_else(|e| e.into_inner());
    sweep_orphaned_temps_once(path);
    let tmp = temp_path(path);
    let written = (|| -> Result<()> {
        let mut f = match create_private(&tmp, mode_of(path)) {
            Err(error) if matches!(fs::symlink_metadata(&tmp), Ok(meta) if !meta.is_dir()) => {
                fs::remove_file(&tmp).with_context(|| format!("create {}: {error}", tmp.display()))?;
                create_private(&tmp, mode_of(path))
            }
            created => created,
        }
        .with_context(|| format!("create {}", tmp.display()))?;
        f.write_all(bytes)?;
        f.flush()?;
        if sync {
            f.sync_all()?;
        }
        Ok(())
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&tmp);
        if error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| matches!(e.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded))
        {
            SWEPT_TEMP_STEMS.lock().unwrap_or_else(|e| e.into_inner()).remove(&path.with_extension(""));
        }
        return Err(error);
    }
    if abandon() {
        let _ = fs::remove_file(&tmp);
        return Ok(false);
    }
    if let Err(error) = replace_with_retry(&tmp, path, sync).with_context(|| format!("rename into {}", path.display())) {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    #[cfg(unix)]
    if sync {
        sync_parent_dir(path);
    }
    if invalidate_log_cache {
        invalidate_log_path_cache(path);
    }
    Ok(true)
}

#[cfg(unix)]
fn is_ignorable_dir_sync_error(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    matches!(
        error.raw_os_error(),
        Some(libc::EINVAL | libc::ENOTSUP | libc::ENOSYS | libc::EBADF | libc::EROFS)
    )
}

#[cfg(unix)]
fn sync_parent_dir(path: &Path) {
    let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return;
    };
    if let Err(error) = fs::File::open(parent).and_then(|dir| dir.sync_all()) {
        if is_ignorable_dir_sync_error(&error) {
            log::debug!("ignoring non-fatal parent directory sync error for {}: {error}", parent.display());
        } else {
            log::warn!("failed to sync parent directory {}: {error}", parent.display());
        }
    }
}

#[cfg(windows)]
fn is_transient_rename_error(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

#[cfg(windows)]
fn move_file_replace(from: &Path, to: &Path, write_through: bool) -> std::io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from_w = crate::win::security::wide_path(from);
    let to_w = crate::win::security::wide_path(to);
    // SAFETY: `from_w` and `to_w` are NUL-terminated UTF-16 strings alive for the call.
    if unsafe {
        MoveFileExW(
            from_w.as_ptr(),
            to_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | if write_through { MOVEFILE_WRITE_THROUGH } else { 0 },
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Rename `from` onto `to`, retrying briefly on Windows when a transient
/// sharing/access lock (e.g. Defender, indexer, or a concurrent reader) holds `to`.
pub(crate) fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    replace_with_retry(from, to, true)
}

/// [`rename_with_retry`]. Where Windows can wait until the disk holds the new name, it does so only with `durable`: a
/// file written without a sync gains nothing from that wait, and its writer may hold up a message to an agent.
#[cfg_attr(not(windows), allow(unused_variables))]
fn replace_with_retry(from: &Path, to: &Path, durable: bool) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        const DELAYS_MS: [u64; 7] = [5, 10, 20, 40, 60, 80, 100];
        let mut attempt = 0usize;
        loop {
            match move_file_replace(from, to, durable) {
                Ok(()) => return Ok(()),
                Err(error)
                    if attempt < DELAYS_MS.len()
                        && is_transient_rename_error(&error)
                        && !to.is_dir() =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(DELAYS_MS[attempt]));
                    attempt += 1;
                }
                Err(error) => return Err(error),
            }
        }
    }
    #[cfg(not(windows))]
    {
        fs::rename(from, to)
    }
}

/// The mode `path` already has, if it is there to have one.
#[cfg(unix)]
fn mode_of(path: &Path) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    fs::metadata(path).ok().map(|m| m.mode() & 0o7777)
}

#[cfg(not(unix))]
fn mode_of(_path: &Path) -> Option<u32> {
    None
}

#[cfg(unix)]
fn create_private(path: &Path, keep: Option<u32>) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(keep.unwrap_or(0o600)).open(path)
}

#[cfg(not(unix))]
fn create_private(path: &Path, _keep: Option<u32>) -> std::io::Result<fs::File> {
    // Created new, as on Unix, and owner-only.
    crate::win::fs::create_new_private(path)
}

pub fn write_json<T: serde::Serialize>(path: &Path, value: &T) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(value)?;
    write_atomic(path, &bytes)
}

/// Write pre-serialized bytes atomically, optionally letting the caller manage
/// `LOG_PATH_CACHE` synchronization for `sessions/index.json`.
pub(crate) fn write_atomic_bytes(path: &Path, bytes: &[u8], invalidate_log_cache: bool) -> Result<()> {
    write_atomic_inner(path, bytes, true, invalidate_log_cache, || false).map(|_| ())
}

pub fn write_json_nosync<T: serde::Serialize>(path: &Path, value: &T) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(value)?;
    write_atomic_nosync(path, &bytes)
}

/// Read a JSON file; a missing file is `None`, a broken one is an error the
/// caller decides about (an index that fails to parse must not be rewritten
/// empty over the top of real data).
pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::read(path) {
        Ok(bytes) if bytes.is_empty() => Ok(None),
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display()))?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

static QUARANTINE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn corrupt_backup_path(path: &Path) -> PathBuf {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("state.json");
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let candidate = parent.join(format!("{file_name}.corrupt.{ts}.bak"));
    if !candidate.exists() {
        return candidate;
    }
    loop {
        let seq = QUARANTINE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let next = parent.join(format!("{file_name}.corrupt.{ts}.{seq}.bak"));
        if !next.exists() {
            return next;
        }
    }
}

/// Copy a corrupt local state file to a `.corrupt.<ts>.bak` sibling and leave
/// it where it is, for a caller that writes a new one over it: if that fails,
/// the corrupt file still says that something was lost.
pub fn copy_corrupt_file(path: &Path) -> Result<PathBuf> {
    let backup = corrupt_backup_path(path);
    if let Err(error) = fs::copy(path, &backup) {
        let _ = fs::remove_file(&backup);
        return Err(error).with_context(|| format!("keep a copy of the corrupt {}", path.display()));
    }
    Ok(backup)
}

/// Move a corrupt local state file aside to a timestamped `.corrupt.<ts>.bak`
/// sibling so user data is never silently deleted and startup can recover cleanly.
pub fn quarantine_corrupt_file(path: &Path, reason: &str) -> Option<PathBuf> {
    if fs::symlink_metadata(path).is_err() {
        return None;
    }
    let backup = corrupt_backup_path(path);
    match rename_with_retry(path, &backup) {
        Ok(()) => {
            log::warn!(
                "quarantined corrupt state file path={} backup={} error={}",
                path.display(),
                backup.display(),
                reason
            );
            Some(backup)
        }
        Err(rename_err) => match fs::copy(path, &backup) {
            Ok(_) => {
                log::warn!(
                    "copied corrupt state file to backup after rename failure path={} backup={} rename_error={} error={}",
                    path.display(),
                    backup.display(),
                    rename_err,
                    reason
                );
                Some(backup)
            }
            Err(copy_err) => {
                log::warn!(
                    "failed to quarantine corrupt state file path={} rename_error={} copy_error={} error={}",
                    path.display(),
                    rename_err,
                    copy_err,
                    reason
                );
                None
            }
        },
    }
}

/// Read a JSON file, quarantining it if it is 0-byte, NUL-filled, truncated,
/// or otherwise malformed so a single corrupt file never blocks startup.
pub fn read_json_opt_or_quarantine<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    Ok(read_json_bytes_or_quarantine(path)?.map(|(value, _)| value))
}

/// [`read_json_opt_or_quarantine`], with the bytes the value was read from.
fn read_json_bytes_or_quarantine<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<(T, Vec<u8>)>> {
    match fs::read(path) {
        Ok(bytes) if bytes.is_empty() => {
            quarantine_corrupt_file(path, "0-byte empty JSON file");
            Ok(None)
        }
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(value) => Ok(Some((value, bytes))),
            Err(error) => {
                quarantine_corrupt_file(path, &error.to_string());
                Ok(None)
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Like [`read_json_opt_or_quarantine`], falling back to `T::default()` when
/// the file is missing or was quarantined.
pub fn read_json_or_quarantine<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T> {
    Ok(read_json_opt_or_quarantine(path)?.unwrap_or_default())
}

/// Whether something could not be saved yet and is in this process alone.
pub fn has_unsaved() -> bool {
    unsaved::has_kept() || index::has_kept()
}

/// Put all of that on the disk now, or say why it cannot be done. For a
/// program about to end, or to hand over to another one.
pub fn save_unsaved() -> Result<()> {
    // Both are tried, though one of them fails.
    let chats = unsaved::save_now();
    index::save_kept().context("Sessions could not be saved")?;
    anyhow::ensure!(chats, "A chat can't be saved right now");
    Ok(())
}

/// Append one line to an event log.
pub fn append_line(path: &Path, line: &str) -> Result<()> {
    unsaved::append(path, line, false)
}

/// [`append_line`], on the disk before it returns.
pub fn append_line_durable(path: &Path, line: &str) -> Result<()> {
    unsaved::append(path, line, true)
}

/// [`append_line`] for an entry of a chat, which has happened whether it can be saved or not: kept until it can.
pub fn append_or_keep(path: &Path, line: &str) {
    unsaved::append_or_keep(path, line);
}

/// A line that could not be written whole is taken off again, and one that was cut short earlier (a full disk, a power
/// cut) is ended first: the next one glued to it would be lost with it.
fn append_raw(path: &Path, line: &str, durable: bool) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = fs::OpenOptions::new().create(true).read(true).append(true).open(path)?;
    let before = f.metadata()?.len();
    let mut bytes = Vec::with_capacity(line.len() + 2);
    if before > 0 {
        let mut last = [0u8];
        f.seek(SeekFrom::End(-1))?;
        f.read_exact(&mut last)?;
        if last != *b"\n" {
            bytes.push(b'\n');
        }
    }
    bytes.extend_from_slice(line.as_bytes());
    bytes.push(b'\n');
    let written = f.write_all(&bytes).and_then(|()| if durable { f.sync_data() } else { Ok(()) });
    if let Err(error) = written {
        // Windows does not shorten a file that is open for appending.
        drop(f);
        if let Ok(f) = fs::OpenOptions::new().write(true).open(path) {
            if f.metadata().is_ok_and(|now| now.len() <= before + bytes.len() as u64) {
                let _ = f.set_len(before);
            }
        }
        return Err(error.into());
    }
    Ok(())
}

/// Read every line of a log as `T`, skipping lines that no longer parse so one
/// event written by a newer build can't hide the whole conversation, nor one cut
/// short in the middle of a character.
pub fn read_lines<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Vec<T>> {
    let (bytes, kept) = unsaved::with(path, || fs::read(path));
    let bytes = match bytes {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.into()),
    };
    let mut out = Vec::new();
    for line in bytes.split(|byte| *byte == b'\n').chain(kept.iter().map(|line| line.as_bytes())) {
        if line.trim_ascii().is_empty() {
            continue;
        }
        match serde_json::from_slice::<T>(line) {
            Ok(v) => out.push(v),
            Err(e) => {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("log");
                log::warn!("skipping unreadable log line in {name}: {e}");
            }
        }
    }
    Ok(out)
}

/// The lines of a log as text, the first `max` bytes of it, and what waits to be saved behind it, also when nothing is. A line that was cut
/// short within a character is one that cannot be read, and not the end of the log.
pub fn log_lines(path: &Path, max: u64) -> std::io::Result<impl Iterator<Item = String>> {
    use std::io::{BufRead, Read};
    let (opened, kept) = unsaved::with(path, || {
        let file = fs::File::open(path)?;
        let len = file.metadata()?.len();
        Ok::<_, std::io::Error>((file, len))
    });
    let read: Box<dyn Read> = match opened {
        // Kept entries that are written meanwhile are not read twice.
        Ok((file, len)) => Box::new(file.take(if kept.is_empty() { max } else { max.min(len) })),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !kept.is_empty() => Box::new(std::io::empty()),
        Err(error) => return Err(error),
    };
    let lines = std::io::BufReader::new(read).split(b'\n').map_while(std::result::Result::ok);
    Ok(lines.map(|line| String::from_utf8_lossy(&line).into_owned()).chain(kept.into_iter().map(|line| line.to_string())))
}

/// The last `seq` in a log, read from the tail so a long log is not parsed whole
/// just to continue the counter: further back only while no whole line with a number is found.
pub fn last_seq(path: &Path) -> Result<u64> {
    use std::io::{Read, Seek, SeekFrom};
    #[derive(serde::Deserialize)]
    struct Numbered {
        seq: u64,
    }
    let (f, kept) = unsaved::with(path, || fs::File::open(path));
    if let Some(last) = kept.iter().rev().find_map(|line| serde_json::from_str::<Numbered>(line).ok()) {
        return Ok(last.seq);
    }
    let mut f = match f {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    let len = f.metadata()?.len();
    let mut window = 64 * 1024u64;
    let mut buf = Vec::new();
    loop {
        let from = len.saturating_sub(window);
        f.seek(SeekFrom::Start(from))?;
        buf.clear();
        f.read_to_end(&mut buf)?;
        let last = buf.split(|byte| *byte == b'\n').rev().find_map(|line| serde_json::from_slice::<Numbered>(line).ok());
        if let Some(last) = last {
            return Ok(last.seq);
        }
        if from == 0 {
            return Ok(0);
        }
        window = window.saturating_mul(8);
    }
}

/// Tests that touch `~/.raccoon` point it at a temp dir. The env var is
/// process-wide, so they also hold a lock and run one at a time.
#[cfg(test)]
pub(crate) struct TempHome {
    _dir: tempfile::TempDir,
    _guard: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
pub(crate) fn temp_home() -> TempHome {
    static LOCK: Mutex<()> = Mutex::new(());
    let guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("TERMINALX_HOME", dir.path());
    TempHome { _dir: dir, _guard: guard }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A write whose rename fails (a folder holding a file is in the way)
    /// leaves no temporary file beside it.
    #[test]
    fn a_failed_rename_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.json");
        fs::create_dir(&p).unwrap();
        fs::write(p.join("keep"), "mine").unwrap();
        let error = write_atomic(&p, b"{}").unwrap_err();
        assert!(format!("{error:#}").starts_with("rename into "), "{error:#}");
        let names: Vec<_> = fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(names, ["x.json"]);
        assert_eq!(fs::read(p.join("keep")).unwrap(), b"mine");
    }

    #[test]
    fn atomic_write_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.json");
        write_json(&p, &serde_json::json!({"a": 1})).unwrap();
        let v: Option<serde_json::Value> = read_json(&p).unwrap();
        assert_eq!(v.unwrap()["a"], 1);
        assert!(!dir.path().join("x.tmp").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_new_file_is_owner_only_from_the_moment_it_exists() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();

        // Nothing there before: ours to choose, and the choice is 0600 — not
        // 0644-then-chmod, which would publish the contents for the length of
        // the write.
        let fresh = dir.path().join("settings.json");
        write_json(&fresh, &serde_json::json!({"linearApiKey": "secret"})).unwrap();
        assert_eq!(fresh.metadata().unwrap().permissions().mode() & 0o777, 0o600);

        // Someone else's file, rewritten: their mode survives.
        let theirs = dir.path().join("claude.json");
        fs::write(&theirs, b"{}").unwrap();
        fs::set_permissions(&theirs, fs::Permissions::from_mode(0o644)).unwrap();
        write_json(&theirs, &serde_json::json!({"projects": {}})).unwrap();
        assert_eq!(theirs.metadata().unwrap().permissions().mode() & 0o777, 0o644);

        // And a file that was already tight stays tight.
        fs::set_permissions(&theirs, fs::Permissions::from_mode(0o600)).unwrap();
        write_json(&theirs, &serde_json::json!({"projects": {"a": 1}})).unwrap();
        assert_eq!(theirs.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn missing_json_is_none_and_broken_is_error() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("y.json");
        let v: Option<serde_json::Value> = read_json(&p).unwrap();
        assert!(v.is_none());
        fs::write(&p, b"{not json").unwrap();
        assert!(read_json::<serde_json::Value>(&p).is_err());
    }

    #[test]
    fn last_seq_reads_tail() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        for i in 1..=500u64 {
            append_line(&p, &format!("{{\"seq\":{i},\"pad\":\"{}\"}}", "x".repeat(300))).unwrap();
        }
        assert_eq!(last_seq(&p).unwrap(), 500);
        assert_eq!(last_seq(&dir.path().join("none")).unwrap(), 0);

        // One entry that is longer than what is read first, and special characters where that begins.
        append_line(&p, &format!("{{\"seq\":501,\"pad\":\"{}\"}}", "ü".repeat(400_000))).unwrap();
        assert_eq!(last_seq(&p).unwrap(), 501);
        for more in 0..3 {
            append_line(&p, &format!("{{\"seq\":{},\"pad\":\"{}{}\"}}", 502 + more, "x".repeat(more), "€".repeat(30_000))).unwrap();
            assert_eq!(last_seq(&p).unwrap(), 502 + more as u64);
        }
        // The last line was cut short: the one before it counts.
        fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(b"{\"seq\":505,\"pad\":\"").unwrap();
        assert_eq!(last_seq(&p).unwrap(), 504);
    }

    #[test]
    fn a_line_cut_short_costs_only_itself() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        append_line(&p, "{\"seq\":1}").unwrap();
        // The disk was full, or the power went, in the middle of a character.
        let whole = "{\"seq\":2,\"text\":\"ü".as_bytes();
        fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(&whole[..whole.len() - 1]).unwrap();
        let seqs = || read_lines::<serde_json::Value>(&p).unwrap().iter().map(|v| v["seq"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!(seqs(), [1], "the rest can still be read");
        append_line(&p, "{\"seq\":3}").unwrap();
        append_line_durable(&p, "{\"seq\":4}").unwrap();
        assert_eq!(seqs(), [1, 3, 4], "what comes after it is whole");
        assert!(!fs::read(&p).unwrap().windows(2).any(|two| two == b"\n\n"), "no empty lines in between");
        // As text, too: the cut one can't be read, and the others are there behind it.
        let lines: Vec<String> = log_lines(&p, u64::MAX).unwrap().collect();
        assert_eq!((lines.len(), lines[0].as_str(), lines[3].as_str()), (4, "{\"seq\":1}", "{\"seq\":4}"));
        assert_eq!(log_lines(&p, 10).unwrap().count(), 1, "no further than asked");
        unsaved::keep(&p, "{\"seq\":5}", true);
        assert_eq!(log_lines(&p, u64::MAX).unwrap().last().unwrap(), "{\"seq\":5}");
        // Nor is a chat empty of which nothing could be saved yet.
        let new = dir.path().join("new.jsonl");
        assert!(log_lines(&new, u64::MAX).is_err());
        unsaved::keep(&new, "{\"seq\":1}", true);
        assert_eq!(log_lines(&new, u64::MAX).unwrap().collect::<Vec<_>>(), ["{\"seq\":1}"]);
    }

    #[test]
    fn last_seq_is_found_wherever_the_window_cuts_a_character_and_behind_a_long_event() {
        let dir = tempfile::tempdir().unwrap();
        // Two bytes a letter: with one more byte before it, the window begins in the middle of one.
        for shift in ["", "x"] {
            let p = dir.path().join(format!("log{shift}.jsonl"));
            append_line(&p, &format!("{{\"seq\":1,\"pad\":\"{}\"}}", "é".repeat(80 * 1024))).unwrap();
            append_line(&p, &format!("{{\"seq\":2,\"pad\":\"{shift}\"}}")).unwrap();
            assert_eq!(last_seq(&p).unwrap(), 2);
        }
        let long = dir.path().join("long.jsonl");
        append_line(&long, "{\"seq\":6}").unwrap();
        append_line(&long, &format!("{{\"seq\":7,\"pad\":\"{}\"}}", "é".repeat(200 * 1024))).unwrap();
        assert_eq!(last_seq(&long).unwrap(), 7);
    }

    #[test]
    fn a_line_appended_after_an_unfinished_end_is_a_line_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        for (name, end) in [("zeros", &[0u8; 16][..]), ("cut", &b"{\"seq\":2,\"te"[..])] {
            let p = dir.path().join(name);
            append_line(&p, "{\"seq\":1}").unwrap();
            fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(end).unwrap();
            append_line(&p, "{\"seq\":3}").unwrap();
            append_line(&p, "{\"seq\":4}").unwrap();
            let v: Vec<serde_json::Value> = read_lines(&p).unwrap();
            assert_eq!(v.iter().map(|v| v["seq"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 3, 4], "{name}");
            // What was there is kept as it was, and no empty line is written.
            let bytes = fs::read(&p).unwrap();
            assert_eq!(bytes, [&b"{\"seq\":1}\n"[..], end, &b"\n{\"seq\":3}\n{\"seq\":4}\n"[..]].concat());
        }
    }

    #[test]
    fn one_damaged_byte_costs_its_line_and_not_the_log() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        fs::write(&p, b"{\"seq\":1}\r\n{\"seq\":2,\"text\":\"\xFF\"}\n \n{\"seq\":3}").unwrap();
        let v: Vec<serde_json::Value> = read_lines(&p).unwrap();
        assert_eq!(v.iter().map(|v| v["seq"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 3]);
    }

    #[test]
    fn unreadable_lines_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("log.jsonl");
        append_line(&p, "{\"seq\":1}").unwrap();
        append_line(&p, "garbage").unwrap();
        append_line(&p, "{\"seq\":2}").unwrap();
        let v: Vec<serde_json::Value> = read_lines(&p).unwrap();
        assert_eq!(v.len(), 2);
    }

    #[test]
    fn read_json_or_quarantine_preserves_zero_byte_nul_truncated_and_malformed_files() {
        let dir = tempfile::tempdir().unwrap();
        let cases: &[(&str, &[u8])] = &[
            ("zero.json", b""),
            ("nul.json", &[0u8; 32]),
            ("truncated.json", b"{\"lastMessageAt\":"),
            ("malformed.json", b"not json at all"),
        ];
        for (name, payload) in cases {
            let p = dir.path().join(name);
            fs::write(&p, payload).unwrap();
            let loaded: Option<serde_json::Value> = read_json_opt_or_quarantine(&p).unwrap();
            assert!(loaded.is_none(), "{name} should fall back to None");
            assert!(!p.exists(), "{name} should be moved aside to quarantine");
            let backups: Vec<_> = fs::read_dir(dir.path())
                .unwrap()
                .flatten()
                .map(|e| e.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with(&format!("{name}.corrupt.")) && n.ends_with(".bak"))
                })
                .collect();
            assert_eq!(backups.len(), 1, "expected one quarantined backup for {name}");
            assert_eq!(fs::read(&backups[0]).unwrap(), *payload, "backup for {name} must preserve exact bytes");
        }
    }

    #[test]
    fn write_atomic_overwrites_existing_file_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("state.json");
        for i in 0..20u32 {
            write_json(&p, &serde_json::json!({ "seq": i })).unwrap();
            let loaded: serde_json::Value = read_json(&p).unwrap().unwrap();
            assert_eq!(loaded["seq"], i);
        }
        let names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["state.json"]);
    }

    #[test]
    fn write_atomic_sweeps_dead_pid_temps_and_preserves_live_pid_temps() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("index.json");
        let mut exited = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--help")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let dead_pid = exited.id();
        let _ = exited.wait();

        // Direct sweep removes a dead-PID temp file while preserving the current live PID's file.
        let direct_dead = p.with_extension(format!("tmp.{dead_pid}"));
        let live_self = p.with_extension(format!("tmp.{}", std::process::id()));
        let other_stem_tmp = dir.path().join(format!("other.tmp.{dead_pid}"));
        fs::write(&direct_dead, b"partial-dead").unwrap();
        fs::write(&live_self, b"live-self").unwrap();
        fs::write(&other_stem_tmp, b"other-stem").unwrap();
        sweep_orphaned_temps(&p);
        assert!(!direct_dead.exists(), "direct sweep should remove dead-PID temp file");
        assert!(live_self.exists(), "current live process temp file must be preserved");
        assert!(other_stem_tmp.exists(), "unrelated stem temp file must not be touched");
        fs::remove_file(&live_self).unwrap();

        // First write_atomic to a path sweeps orphaned dead-PID temp files automatically while preserving live peers.
        let dead_tmp = p.with_extension(format!("tmp.{dead_pid}"));
        fs::write(&dead_tmp, b"partial-dead").unwrap();
        #[cfg(unix)]
        let live_other_tmp = {
            let live = p.with_extension(format!("tmp.{}", std::os::unix::process::parent_id()));
            fs::write(&live, b"live-parent").unwrap();
            live
        };

        write_atomic(&p, b"{\"sessions\":[]}").unwrap();

        assert!(!dead_tmp.exists(), "orphaned dead-PID temp file should be removed");
        assert!(other_stem_tmp.exists(), "unrelated stem temp file must not be touched");
        #[cfg(unix)]
        assert!(live_other_tmp.exists(), "live process temp file must be preserved");
        assert_eq!(fs::read(&p).unwrap(), b"{\"sessions\":[]}");
    }

    #[cfg(windows)]
    #[test]
    fn transient_rename_error_classifies_windows_sharing_and_access_codes() {
        assert!(is_transient_rename_error(&std::io::Error::from_raw_os_error(5)));
        assert!(is_transient_rename_error(&std::io::Error::from_raw_os_error(32)));
        assert!(is_transient_rename_error(&std::io::Error::from_raw_os_error(33)));
        assert!(is_transient_rename_error(&std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "locked",
        )));
        assert!(!is_transient_rename_error(&std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "missing",
        )));
    }

    #[test]
    fn rename_with_retry_replaces_existing_file_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("next.tmp");
        let dst = dir.path().join("target.json");
        fs::write(&dst, b"{\"version\":1}").unwrap();
        fs::write(&src, b"{\"version\":2}").unwrap();
        rename_with_retry(&src, &dst).unwrap();
        assert!(!src.exists());
        assert_eq!(fs::read(&dst).unwrap(), b"{\"version\":2}");
    }

    #[cfg(unix)]
    #[test]
    fn ignorable_dir_sync_error_classifies_non_fatal_fs_codes() {
        for code in [libc::EINVAL, libc::ENOTSUP, libc::ENOSYS, libc::EBADF, libc::EROFS] {
            assert!(is_ignorable_dir_sync_error(&std::io::Error::from_raw_os_error(code)));
        }
        assert!(is_ignorable_dir_sync_error(&std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "denied",
        )));
        assert!(!is_ignorable_dir_sync_error(&std::io::Error::from_raw_os_error(libc::EIO)));
    }

    #[test]
    fn protected_live_home_classifier_catches_default_and_inherited_runtime_homes() {
        let dir = tempfile::tempdir().unwrap();
        let fake_home = dir.path().join("home");
        let custom_live = dir.path().join("srv-terminalx-data");
        let long_live = dir.path().join("a".repeat(95)).join("live-data");
        let isolated_tmp = dir.path().join("iso");
        fs::create_dir_all(fake_home.join(".raccoon")).unwrap();
        fs::create_dir_all(fake_home.join(".terminalx/data")).unwrap();
        fs::create_dir_all(custom_live.join("run")).unwrap();
        fs::create_dir_all(long_live.join("run")).unwrap();
        fs::create_dir_all(&isolated_tmp).unwrap();

        let socket = custom_live.join("run/hooks-4242.sock");
        let sockets = vec![socket];

        assert!(is_protected_live_home(Path::new(""), Some(&fake_home), &[]));
        assert!(is_protected_live_home(&fake_home.join(".raccoon"), Some(&fake_home), &[]));
        assert!(is_protected_live_home(&fake_home.join(".raccoon/"), Some(&fake_home), &[]));
        assert!(is_protected_live_home(&fake_home.join(".terminalx/data"), Some(&fake_home), &[]));
        assert!(is_protected_live_home(&custom_live, Some(&fake_home), &sockets));
        assert!(
            !is_protected_live_home(&isolated_tmp, Some(&fake_home), &sockets),
            "an explicit test tempdir must remain usable even when parent runtime sockets are inherited"
        );

        // Windows named pipes hash the home path into `\\.\pipe\terminalx-<sha256>[-<pid>]`.
        let win_home = Path::new(r"C:\Users\Tester\CustomTerminalXData");
        let win_other = Path::new(r"C:\Temp\IsolatedTestHome");
        let shared_pipe = PathBuf::from(windows_pipe_prefix_for(win_home));
        let launch_pipe = PathBuf::from(format!("{}-4242", windows_pipe_prefix_for(win_home)));
        assert!(is_protected_live_home(win_home, Some(&fake_home), &[shared_pipe]));
        assert!(is_protected_live_home(win_home, Some(&fake_home), std::slice::from_ref(&launch_pipe)));
        assert!(
            !is_protected_live_home(win_other, Some(&fake_home), std::slice::from_ref(&launch_pipe)),
            "an isolated Windows tempdir must remain usable when a parent runtime pipe is inherited"
        );

        // Unix long-path socket fallbacks live under `<temp>/terminalx-<pid>-<rand>/hooks.sock`.
        let fallback_socket = PathBuf::from("/tmp/terminalx-4242-abc123/hooks.sock");
        assert!(is_protected_live_home(&long_live, Some(&fake_home), std::slice::from_ref(&fallback_socket)));
        assert!(
            !is_protected_live_home(&isolated_tmp, Some(&fake_home), std::slice::from_ref(&fallback_socket)),
            "a short isolated tempdir must remain usable when a long-path fallback socket is inherited"
        );
    }

    #[test]
    fn eval_store_root_refuses_live_terminalx_home_in_tests() {
        const CHILD_CASE: &str = "TERMINALX_TEST_STORE_LIVE_HOME_CASE";
        if let Ok(case) = std::env::var(CHILD_CASE) {
            match case.as_str() {
                "unset"
                | "live-socket"
                | "live-windows-pipe"
                | "live-unix-long-fallback"
                | "default-raccoon"
                | "default-terminalx-data" => {
                    assert!(
                        state_home_env().is_none(),
                        "{case}: state_home_env() must ignore protected live home"
                    );
                    assert!(
                        root().is_err(),
                        "{case}: store::root() must refuse to touch live home"
                    );
                    assert!(
                        crate::status::usage::pace::history_path().is_none(),
                        "{case}: usage pace history_path() must not resolve into live home"
                    );
                    assert!(
                        crate::agent_data::claude_projects_root().is_none(),
                        "{case}: agent_data::claude_projects_root() must not resolve into live home"
                    );
                }
                "isolated-with-parent-socket" | "isolated-with-parent-pipe" => {
                    let expected = std::env::var("TERMINALX_TEST_EXPECTED_HOME").unwrap();
                    assert_eq!(state_home_env().as_deref(), Some(expected.as_str()));
                    assert_eq!(root().unwrap(), PathBuf::from(expected));
                }
                other => panic!("unexpected eval case: {other}"),
            }
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let canary = dir.path().join("live-ssh-host-data");
        let long_canary = dir.path().join("x".repeat(95)).join("live-data");
        let isolated = dir.path().join("iso");
        fs::create_dir_all(canary.join("run")).unwrap();
        fs::create_dir_all(long_canary.join("run")).unwrap();
        fs::create_dir_all(&isolated).unwrap();
        let canary_socket = canary.join("run/hooks-12345.sock");
        fs::write(&canary_socket, b"").unwrap();
        let canary_pipe = PathBuf::from(format!(
            "{}-12345",
            windows_pipe_prefix_for(
                &crate::paths::Canonical::canonical(&canary).unwrap_or_else(|_| canary.clone())
            )
        ));
        let fallback_socket = PathBuf::from("/tmp/terminalx-12345-rand99/hooks.sock");

        // On Unix, `dirs::home_dir()` honors `HOME`, so we test against a temp
        // fake home. On Windows, `dirs::home_dir()` queries `FOLDERID_Profile`
        // and ignores `HOME`/`USERPROFILE`, so we pass `<real_home>/.raccoon`
        // without creating anything there (the guard rejects it before `ensure_dir`).
        #[cfg(unix)]
        let default_home = {
            let fake_home = dir.path().join("fake-home");
            fs::create_dir_all(fake_home.join(".raccoon")).unwrap();
            fs::create_dir_all(fake_home.join(".terminalx/data")).unwrap();
            fake_home
        };
        #[cfg(windows)]
        let default_home = dirs::home_dir().expect("Windows user profile directory");

        let exe = std::env::current_exe().unwrap();
        let run_case = |case: &str, configure: &dyn Fn(&mut std::process::Command)| {
            let mut cmd = std::process::Command::new(&exe);
            cmd.arg("--exact")
                .arg("store::tests::eval_store_root_refuses_live_terminalx_home_in_tests")
                .arg("--nocapture")
                .env(CHILD_CASE, case)
                .env_remove("TERMINALX_HOME")
                .env_remove("RACCOON_HOME")
                .env_remove(crate::hooks::CONTROL_SOCKET_ENV)
                .env_remove(crate::hooks::SOCKET_ENV);
            #[cfg(unix)]
            cmd.env("HOME", &default_home);
            configure(&mut cmd);
            let output = cmd.output().unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success(),
                "eval case '{case}' failed:\nstdout:\n{stdout}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(
                stdout.contains("1 passed;"),
                "eval case '{case}' ran 0 tests:\nstdout:\n{stdout}"
            );
        };

        run_case("unset", &|_| {});
        run_case("live-socket", &|cmd| {
            cmd.env("TERMINALX_HOME", &canary)
                .env(crate::hooks::CONTROL_SOCKET_ENV, &canary_socket)
                .env(crate::hooks::SOCKET_ENV, &canary_socket);
        });
        run_case("live-windows-pipe", &|cmd| {
            cmd.env("TERMINALX_HOME", &canary)
                .env(crate::hooks::CONTROL_SOCKET_ENV, &canary_pipe)
                .env(crate::hooks::SOCKET_ENV, &canary_pipe);
        });
        run_case("live-unix-long-fallback", &|cmd| {
            cmd.env("TERMINALX_HOME", &long_canary)
                .env(crate::hooks::CONTROL_SOCKET_ENV, &fallback_socket)
                .env(crate::hooks::SOCKET_ENV, &fallback_socket);
        });
        run_case("default-raccoon", &|cmd| {
            cmd.env("TERMINALX_HOME", default_home.join(".raccoon"));
        });
        run_case("default-terminalx-data", &|cmd| {
            cmd.env("TERMINALX_HOME", default_home.join(".terminalx/data"));
        });
        run_case("isolated-with-parent-socket", &|cmd| {
            cmd.env("TERMINALX_HOME", &isolated)
                .env("TERMINALX_TEST_EXPECTED_HOME", &isolated)
                .env(crate::hooks::CONTROL_SOCKET_ENV, &canary_socket)
                .env(crate::hooks::SOCKET_ENV, &canary_socket);
        });
        run_case("isolated-with-parent-pipe", &|cmd| {
            cmd.env("TERMINALX_HOME", &isolated)
                .env("TERMINALX_TEST_EXPECTED_HOME", &isolated)
                .env(crate::hooks::CONTROL_SOCKET_ENV, &canary_pipe)
                .env(crate::hooks::SOCKET_ENV, &canary_pipe);
        });
    }
}

#[cfg(test)]
mod reset_log_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn generation_pointer_is_atomic_and_survives_closing_a_tab() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        let tab = json!({"id":"t","resetLogId":id});
        let index = root.join("sessions/index.json");
        write_json(&index, &json!({"sessions":[{"id":"s","tabs":[{"id":"t"}]}]})).unwrap();
        assert_eq!(log_path_in(root, "s", "t").unwrap(), root.join("sessions/s/t.jsonl"));
        write_json(&index, &json!({"sessions":[{"id":"s","tabs":[tab]}]})).unwrap();
        let selected = log_path_in(root, "s", "t").unwrap();
        assert_eq!(selected, root.join(format!("sessions/s/t.reset-{id}.jsonl")));
        write_json(&index, &json!({"sessions":[{"id":"s","tabs":[]}],"closedTabs":[{"sessionId":"s","tab":tab}]})).unwrap();
        assert_eq!(log_path_in(root, "s", "t").unwrap(), selected);
        write_json(&index, &json!({"sessions":[{"id":"s","tabs":[{"id":"t","resetLogId":"../../outside"}]}]})).unwrap();
        assert!(log_path_in(root, "s", "t").is_err());
    }

    #[test]
    fn log_path_in_caches_parsed_index_and_invalidates_on_write() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        let index = root.join("sessions/index.json");
        let id = "22222222-2222-4222-8222-222222222222";
        write_json(&index, &json!({"sessions":[{"id":"s","tabs":[{"id":"t"}]}]})).unwrap();

        TEST_LOG_PATH_PARSES.with(|c| c.set(0));
        assert_eq!(log_path_in(root, "s", "t").unwrap(), root.join("sessions/s/t.jsonl"));
        for _ in 0..50 {
            assert_eq!(log_path_in(root, "s", "t").unwrap(), root.join("sessions/s/t.jsonl"));
        }
        assert_eq!(TEST_LOG_PATH_PARSES.with(|c| c.get()), 1, "repeated log_path_in calls must hit cache");

        write_json(&index, &json!({"sessions":[{"id":"s","tabs":[{"id":"t","resetLogId":id}]}]})).unwrap();
        assert_eq!(log_path_in(root, "s", "t").unwrap(), root.join(format!("sessions/s/t.reset-{id}.jsonl")));
        assert_eq!(TEST_LOG_PATH_PARSES.with(|c| c.get()), 2, "index write must invalidate log_path cache");
    }

    #[test]
    fn striped_locks_allow_concurrent_writes_to_distinct_paths() {
        let dir = tempfile::tempdir().unwrap();
        let p1 = dir.path().join("alpha.json");
        let p2 = dir.path().join("beta.json");
        // Verify write_atomic_nosync preserves atomicity and leaves no temp files.
        write_json_nosync(&p1, &json!({"k": 1})).unwrap();
        write_json_nosync(&p2, &json!({"k": 2})).unwrap();
        assert_eq!(read_json::<serde_json::Value>(&p1).unwrap().unwrap()["k"], 1);
        assert_eq!(read_json::<serde_json::Value>(&p2).unwrap().unwrap()["k"], 2);
        let mut names: Vec<_> = fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["alpha.json", "beta.json"]);
    }
}
