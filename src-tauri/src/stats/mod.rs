//! Local app statistics and transcript-backed token analytics.
//!
//! The scanner never contacts a provider. It walks the histories the installed
//! CLIs already own and keeps a compact projection under `TERMINALX_HOME`, keyed
//! by path, mtime and size so unchanged multi-gigabyte histories cost only a
//! metadata read on later visits.

mod followed;
pub(crate) mod pricing;
#[cfg(test)]
mod reconciliation;
mod saved;
pub use saved::{StatsUsageState, StatsUsageStore};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use chrono::{DateTime, Days, Local};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const CACHE_SCHEMA: u32 = 4;
const CACHE_FILE: &str = "stats-usage-cache.json";
const OVERVIEW_DAYS: u64 = 30;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsUsageSnapshot {
    pub app: AppStats,
    pub total_tokens: u64,
    pub estimated_cost_usd: Option<f64>,
    pub has_partial_cost: bool,
    pub active_days: usize,
    pub cache_share: Option<f64>,
    pub new_input_tokens: u64,
    pub output_tokens: u64,
    pub cache_tokens: u64,
    pub reasoning_tokens: u64,
    pub daily: Vec<UsageDay>,
    pub providers: Vec<ProviderUsage>,
    pub updated_at: i64,
    #[serde(default)]
    pub discovery_warnings: Vec<String>,
    pub range_start: String,
    pub range_end: String,
}

pub use crate::store::activity::Summary as AppStats;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageDay {
    pub day: String,
    pub total_tokens: u64,
    pub claude_tokens: u64,
    pub codex_tokens: u64,
    /// What the day's priced requests cost at list prices; none when none had a price, or in a snapshot kept from before.
    #[serde(default)]
    pub estimated_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    pub id: String,
    pub label: String,
    pub enabled: bool,
    pub has_data: bool,
    pub last_model: Option<String>,
    pub last_project: Option<String>,
    pub total_tokens: u64,
    pub sessions: usize,
    pub activity_count: usize,
    pub activity_label: String,
    pub estimated_cost_usd: Option<f64>,
    pub has_partial_cost: bool,
    #[serde(default)]
    pub unpriced_models: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
enum Provider {
    Claude,
    Codex,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageEvent {
    provider: Provider,
    session_id: String,
    timestamp: String,
    timestamp_ms: i64,
    day: String,
    model: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    project: String,
    event_key: Option<String>,
    new_input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    #[serde(default)]
    cache_write_hour_tokens: u64,
    #[serde(default)]
    unpriced: bool,
    cache_tokens: u64,
    reasoning_tokens: u64,
    total_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedFile {
    path: PathBuf,
    provider: Provider,
    modified_nanos: u64,
    size: u64,
    events: Vec<UsageEvent>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CodexResumeState {
    session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    current_cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    current_model: Option<String>,
    #[serde(default)]
    unpriced_tier: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_totals: Option<RawUsage>,
    #[serde(default)]
    turn_opened: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct FileCursor {
    byte_offset: u64,
    /// FNV-1a fingerprint of the first 256 bytes so a rewritten-and-grown file
    /// falls back to a full re-parse instead of assuming pure append (P-26).
    #[serde(default)]
    prefix_hash: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex: Option<CodexResumeState>,
}

/// Compact daily rollup for usage events older than the 30-day overview window,
/// keeping `stats-usage-cache.json` bounded instead of growing forever (P-26).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DailyRollup {
    day: String,
    provider: Provider,
    new_input_tokens: u64,
    output_tokens: u64,
    cache_tokens: u64,
    reasoning_tokens: u64,
    total_tokens: u64,
    activity_count: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScanCache {
    schema_version: u32,
    files: Vec<CachedFile>,
    #[serde(default)]
    scope_paths: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    file_cursors: BTreeMap<String, FileCursor>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    archived_daily: Vec<DailyRollup>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    archived_session_cwds: Vec<(Provider, String, String)>,
}

impl Default for ScanCache {
    fn default() -> Self {
        Self {
            schema_version: CACHE_SCHEMA,
            files: Vec::new(),
            scope_paths: Vec::new(),
            file_cursors: BTreeMap::new(),
            archived_daily: Vec::new(),
            archived_session_cwds: Vec::new(),
        }
    }
}

/// Build a candidate; the lifecycle publishes it only after durable persistence.
fn scan_snapshot(store_root: &Path) -> Result<StatsUsageSnapshot> {
    scan_snapshot_with(
        store_root,
        || discover_sources(store_root),
        // Activity is attached separately; a competing owner must not block tokens.
        || Ok((AppStats::default(), usage_scope()?)),
    )
}

fn cursor_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Keep 32 days of per-event detail (30-day overview + 2-day local timezone
/// rollover buffer) and roll older events into compact daily aggregates (P-26).
fn rollup_cutoff(reference: DateTime<Local>) -> String {
    reference
        .date_naive()
        .checked_sub_days(Days::new(OVERVIEW_DAYS + 1))
        .unwrap_or_else(|| reference.date_naive())
        .format("%Y-%m-%d")
        .to_string()
}

fn rollup_old_events(
    files: &mut [CachedFile],
    archived_daily: &mut Vec<DailyRollup>,
    archived_session_cwds: &mut Vec<(Provider, String, String)>,
    retain_cutoff: &str,
) -> bool {
    let mut daily_map: BTreeMap<(String, Provider), DailyRollup> = archived_daily
        .drain(..)
        .map(|entry| ((entry.day.clone(), entry.provider), entry))
        .collect();
    let mut cwd_set: HashSet<(Provider, String, String)> =
        archived_session_cwds.drain(..).collect();
    let mut rolled_any = false;
    let mut seen_old = HashSet::<(Provider, String)>::new();

    for file in files.iter_mut() {
        let before = file.events.len();
        let mut kept = Vec::with_capacity(before);
        for event in file.events.drain(..) {
            if event.day.as_str() < retain_cutoff {
                rolled_any = true;
                if let Some(cwd) = event.cwd.as_ref() {
                    cwd_set.insert((event.provider, event.session_id.clone(), cwd.clone()));
                }
                if seen_old.insert((event.provider, projection_key(&event))) {
                    let entry = daily_map
                        .entry((event.day.clone(), event.provider))
                        .or_insert_with(|| DailyRollup {
                            day: event.day.clone(),
                            provider: event.provider,
                            new_input_tokens: 0,
                            output_tokens: 0,
                            cache_tokens: 0,
                            reasoning_tokens: 0,
                            total_tokens: 0,
                            activity_count: 0,
                        });
                    entry.new_input_tokens =
                        entry.new_input_tokens.saturating_add(event.new_input_tokens);
                    entry.output_tokens = entry.output_tokens.saturating_add(event.output_tokens);
                    entry.cache_tokens = entry.cache_tokens.saturating_add(event.cache_tokens);
                    entry.reasoning_tokens =
                        entry.reasoning_tokens.saturating_add(event.reasoning_tokens);
                    entry.total_tokens = entry.total_tokens.saturating_add(event.total_tokens);
                    entry.activity_count = entry.activity_count.saturating_add(1);
                }
            } else {
                kept.push(event);
            }
        }
        file.events = kept;
    }

    *archived_daily = daily_map.into_values().collect();
    let mut cwds: Vec<_> = cwd_set.into_iter().collect();
    cwds.sort();
    *archived_session_cwds = cwds;
    rolled_any
}

fn scan_snapshot_with(
    store_root: &Path,
    sources: impl FnOnce() -> Result<Vec<(PathBuf, Provider)>>,
    inputs: impl FnOnce() -> Result<(AppStats, UsageScope)>,
) -> Result<StatsUsageSnapshot> {
    let cache_path = store_root.join(CACHE_FILE);
    let cache_existed = cache_path.exists();
    let previous = crate::store::read_json::<ScanCache>(&cache_path)
        .context("read recorded usage accounting")?
        .unwrap_or_default();
    anyhow::ensure!(
        matches!(previous.schema_version, 3 | CACHE_SCHEMA),
        "Unsupported recorded usage schema; retained accounting was not replaced"
    );

    let files = sources()?;
    let reparse = previous.schema_version != CACHE_SCHEMA;
    let mut cache_dirty = reparse || !cache_existed;
    let mut previous_cursors = previous.file_cursors;
    let mut archived_daily = previous.archived_daily;
    let mut archived_session_cwds = previous.archived_session_cwds;
    let mut previous_by_path: HashMap<PathBuf, CachedFile> = previous
        .files
        .into_iter()
        .map(|mut file| {
            // Version 3 omitted tier eligibility and cache-write duration.
            // Only reparsing a surviving record can establish its price;
            // missing files and records retained from a rewritten suffix must
            // keep this uncertainty after the cache is upgraded.
            if reparse {
                for event in &mut file.events {
                    event.unpriced = true;
                }
            }
            (file.path.clone(), file)
        })
        .collect();
    let mut current = Vec::with_capacity(files.len());
    let mut next_cursors: BTreeMap<String, FileCursor> = BTreeMap::new();
    for (path, provider) in files {
        let metadata = match fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("stat usage transcript {}", path.display()))
            }
        };
        let modified_nanos = modified_nanos(&metadata)?;
        let size = metadata.len();
        let key = cursor_key(&path);
        let prior = previous_by_path.remove(&path);
        let prior_cursor = previous_cursors.remove(&key);
        if prior.as_ref().is_some_and(|cached| {
            !reparse
                && cached.provider == provider
                && cached.modified_nanos == modified_nanos
                && cached.size == size
        }) {
            if let Some(cursor) = prior_cursor {
                next_cursors.insert(key, cursor);
            }
            current.push(prior.expect("checked above"));
            continue;
        }
        cache_dirty = true;

        // Incremental scan when the transcript grew strictly past its last
        // complete-line offset and kept the same header prefix, avoiding full
        // re-parse from byte 0 on appends while safely reparsing same-size or
        // rewritten files (P-26).
        let can_incremental = !reparse
            && prior.as_ref().is_some_and(|p| p.provider == provider)
            && prior_cursor.as_ref().is_some_and(|cursor| {
                cursor.byte_offset > 0
                    && size > cursor.byte_offset
                    && (provider == Provider::Claude || cursor.codex.is_some())
                    && file_prefix_hash(&path).ok() == Some(cursor.prefix_hash)
            });

        if can_incremental {
            let mut cached = prior.expect("checked above");
            let cursor = prior_cursor.expect("checked above");
            match parse_file_incremental(&path, provider, &mut cached.events, cursor) {
                Ok(updated_cursor) => {
                    cached.modified_nanos = modified_nanos;
                    cached.size = size;
                    next_cursors.insert(key, updated_cursor);
                    current.push(cached);
                    continue;
                }
                Err(error) => {
                    return Err(error)
                        .with_context(|| format!("scan usage transcript {}", path.display()))
                }
            }
        }

        match parse_file_with_cursor(&path, provider) {
            Ok((mut events, cursor)) => {
                // A resumed/replaced file may contain only the recent suffix.
                // Keep previously observed events without replaying copies.
                if let Some(prior) = prior.filter(|prior| prior.provider == provider) {
                    let mut seen = events
                        .iter()
                        .enumerate()
                        .map(|(index, event)| (projection_key(event), index))
                        .collect::<HashMap<_, _>>();
                    for event in prior.events {
                        let key = projection_key(&event);
                        if let Some(index) = seen.get(&key).copied() {
                            if !reparse && events[index].total_tokens < event.total_tokens {
                                events[index] = event;
                            }
                        } else {
                            seen.insert(key, events.len());
                            events.push(event);
                        }
                    }
                }
                next_cursors.insert(key, cursor);
                current.push(CachedFile {
                    path,
                    provider,
                    modified_nanos,
                    size,
                    events,
                });
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("scan usage transcript {}", path.display()))
            }
        }
    }

    // Retain only the compact accounting projection when a provider removes or
    // archives a transcript (#464). No prompt content is stored here. Discovery
    // errors above still fail the refresh; they are never treated as deletions.
    // Reappearing paths merge with their old projection; copied archives dedupe by
    // event identity during aggregation.
    current.extend(previous_by_path.into_values());
    current.sort_by(|left, right| lexical_path_cmp(&left.path, &right.path));
    let now = Local::now();
    let retain_cutoff = rollup_cutoff(now);
    if rollup_old_events(
        &mut current,
        &mut archived_daily,
        &mut archived_session_cwds,
        &retain_cutoff,
    ) {
        cache_dirty = true;
    }

    let (app, mut scope) = inputs()?;
    let prev_scope_paths = previous.scope_paths;
    scope.extend(UsageScope::from_paths(prev_scope_paths.iter().cloned()));
    let scope_paths: Vec<PathBuf> = scope
        .index
        .keys()
        .map(PathBuf::from)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    if scope_paths != prev_scope_paths {
        cache_dirty = true;
    }
    let snapshot = aggregate_with_archived(
        &current,
        &archived_session_cwds,
        app,
        &scope,
        &overview_cutoff(now),
    );
    if cache_dirty {
        let cache = ScanCache {
            schema_version: CACHE_SCHEMA,
            files: current,
            scope_paths,
            file_cursors: next_cursors,
            archived_daily,
            archived_session_cwds,
        };
        let bytes = serde_json::to_vec(&cache)?;
        crate::store::write_atomic(&cache_path, &bytes).context("write stats scan cache")?;
    }
    Ok(snapshot)
}

fn projection_key(event: &UsageEvent) -> String {
    event.event_key.clone().unwrap_or_else(|| {
        format!(
            "{}|{}|{:?}|{:?}",
            event.session_id, event.timestamp, event.model, event.cwd
        )
    })
}

fn modified_nanos(metadata: &fs::Metadata) -> Result<u64> {
    Ok(metadata
        .modified()?
        .duration_since(UNIX_EPOCH)?
        .as_nanos()
        .min(u64::MAX as u128) as u64)
}

fn discover_sources(store_root: &Path) -> Result<Vec<(PathBuf, Provider)>> {
    let home = dirs::home_dir().context("no home directory")?;
    let predecessor_root = predecessor_data_root();
    discover_sources_with_homes(
        &home,
        store_root,
        predecessor_root.as_deref(),
        std::env::var_os("CLAUDE_CONFIG_DIR")
            .map(PathBuf::from)
            .as_deref(),
        std::env::var_os("CODEX_HOME").map(PathBuf::from).as_deref(),
    )
}

#[cfg(test)]
fn discover_sources_at(
    home: &Path,
    store_root: &Path,
    predecessor_root: Option<&Path>,
) -> Result<Vec<(PathBuf, Provider)>> {
    discover_sources_with_homes(home, store_root, predecessor_root, None, None)
}

/// The set homes are read beside the standard ones, not instead of them, so older usage stays when somebody changes folder.
fn discover_sources_with_homes(
    home: &Path,
    store_root: &Path,
    predecessor_root: Option<&Path>,
    claude_home: Option<&Path>,
    codex_home: Option<&Path>,
) -> Result<Vec<(PathBuf, Provider)>> {
    let mut roots = vec![
        (home.join(".claude/projects"), Provider::Claude),
        (home.join(".claude/transcripts"), Provider::Claude),
        (home.join(".codex/sessions"), Provider::Codex),
        (store_root.join("codex/sessions"), Provider::Codex),
    ];
    if let Some(home) = claude_home {
        roots.push((home.join("projects"), Provider::Claude));
        roots.push((home.join("transcripts"), Provider::Claude));
    }
    if let Some(home) = codex_home {
        roots.push((home.join("sessions"), Provider::Codex));
    }
    add_managed_codex_roots(store_root, &mut roots)?;
    if let Some(root) = predecessor_root {
        roots.push((
            root.join("codex-runtime-home/home/sessions"),
            Provider::Codex,
        ));
        add_managed_codex_roots(root, &mut roots)?;
    }
    // Codex moves archived rollouts beside sessions; both are usage sources.
    let archives = roots
        .iter()
        .filter(|(_, provider)| *provider == Provider::Codex)
        .filter_map(|(path, provider)| {
            path.parent()
                .map(|parent| (parent.join("archived_sessions"), *provider))
        })
        .collect::<Vec<_>>();
    roots.extend(archives);
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    for (root, provider) in roots {
        discover_jsonl(&root, provider, &mut files, &mut seen)?;
    }
    files.sort_by(|left, right| lexical_path_cmp(&left.0, &right.0));
    Ok(files)
}

fn lexical_path_cmp(left: &Path, right: &Path) -> std::cmp::Ordering {
    left.to_string_lossy().cmp(&right.to_string_lossy())
}

// Only a confirmed absence is an empty source. Permission/I/O failures abort
// the entire candidate, including when a directory entry disappears mid-walk.
fn optional_directory(path: &Path) -> Result<Option<fs::ReadDir>> {
    match fs::read_dir(path) {
        Ok(entries) => Ok(Some(entries)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => {
            Err(error).with_context(|| format!("read usage directory {}", path.display()))
        }
    }
}

fn add_managed_codex_roots(root: &Path, roots: &mut Vec<(PathBuf, Provider)>) -> Result<()> {
    if let Some(accounts) = optional_directory(&root.join("codex-accounts"))? {
        for account in accounts {
            let account = account?;
            if account.file_type()?.is_dir() {
                roots.push((account.path().join("home/sessions"), Provider::Codex));
            }
        }
    }
    Ok(())
}

fn discover_jsonl(
    root: &Path,
    provider: Provider,
    out: &mut Vec<(PathBuf, Provider)>,
    seen: &mut HashSet<PathBuf>,
) -> Result<()> {
    if let Some(entries) = optional_directory(root)? {
        for entry in entries {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_dir() {
                discover_jsonl(&path, provider, out, seen)?;
            } else if kind.is_file()
                && path.extension().and_then(|extension| extension.to_str()) == Some("jsonl")
            {
                let identity = crate::paths::canonicalize(&path)?;
                if seen.insert(identity.clone()) {
                    out.push((identity, provider));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
fn parse_file(path: &Path, provider: Provider) -> Result<Vec<UsageEvent>> {
    Ok(parse_file_with_cursor(path, provider)?.0)
}

fn read_lines_from_offset(
    path: &Path,
    start_offset: u64,
    mut on_line: impl FnMut(&str),
) -> Result<u64> {
    let mut file = File::open(path)?;
    if start_offset > 0 {
        file.seek(SeekFrom::Start(start_offset))?;
    }
    let mut reader = BufReader::new(file);
    let mut offset = start_offset;
    let mut line = String::new();
    loop {
        line.clear();
        let bytes_read = reader
            .read_line(&mut line)
            .with_context(|| format!("read usage transcript {}", path.display()))?;
        if bytes_read == 0 {
            break;
        }
        let ended_with_newline = line.ends_with('\n');
        let trimmed = line.trim_end_matches(['\r', '\n']);
        on_line(trimmed);
        if ended_with_newline {
            offset = offset.saturating_add(bytes_read as u64);
        }
    }
    Ok(offset)
}

fn file_prefix_hash(path: &Path) -> Result<u64> {
    let mut file = File::open(path)?;
    let mut buf = [0u8; 256];
    let n = file.read(&mut buf)?;
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in &buf[..n] {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    Ok(hash)
}

fn parse_file_with_cursor(path: &Path, provider: Provider) -> Result<(Vec<UsageEvent>, FileCursor)> {
    let prefix_hash = file_prefix_hash(path)?;
    match provider {
        Provider::Claude => {
            let mut parser = ClaudeParser::new(path);
            let skip = HashSet::new();
            let byte_offset = read_lines_from_offset(path, 0, |line| parser.line(line, &skip))?;
            Ok((
                parser.events,
                FileCursor {
                    byte_offset,
                    prefix_hash,
                    codex: None,
                },
            ))
        }
        Provider::Codex => {
            let mut parser = CodexParser::new(path);
            let byte_offset = read_lines_from_offset(path, 0, |line| parser.line(line))?;
            let codex = Some(parser.snapshot_state());
            Ok((
                parser.events,
                FileCursor {
                    byte_offset,
                    prefix_hash,
                    codex,
                },
            ))
        }
    }
}

fn merge_claude_event(
    existing: &mut Vec<UsageEvent>,
    by_key: &mut HashMap<String, usize>,
    event: UsageEvent,
) {
    if let Some(key) = event.event_key.clone() {
        if let Some(index) = by_key.get(&key).copied() {
            let prior = &mut existing[index];
            prior.new_input_tokens = prior.new_input_tokens.max(event.new_input_tokens);
            prior.output_tokens = prior.output_tokens.max(event.output_tokens);
            prior.cache_read_tokens = prior.cache_read_tokens.max(event.cache_read_tokens);
            prior.cache_write_tokens = prior.cache_write_tokens.max(event.cache_write_tokens);
            prior.cache_write_hour_tokens = prior
                .cache_write_hour_tokens
                .max(event.cache_write_hour_tokens);
            prior.unpriced |= event.unpriced;
            prior.cache_tokens = prior
                .cache_read_tokens
                .saturating_add(prior.cache_write_tokens);
            prior.total_tokens = prior
                .new_input_tokens
                .saturating_add(prior.output_tokens)
                .saturating_add(prior.cache_tokens);
            return;
        }
        by_key.insert(key, existing.len());
    }
    existing.push(event);
}

fn parse_file_incremental(
    path: &Path,
    provider: Provider,
    existing_events: &mut Vec<UsageEvent>,
    cursor: FileCursor,
) -> Result<FileCursor> {
    match provider {
        Provider::Claude => {
            let mut parser = ClaudeParser::new(path);
            let skip = HashSet::new();
            let byte_offset =
                read_lines_from_offset(path, cursor.byte_offset, |line| parser.line(line, &skip))?;
            if !parser.events.is_empty() {
                let mut by_key: HashMap<String, usize> = existing_events
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, e)| e.event_key.clone().map(|k| (k, idx)))
                    .collect();
                for event in parser.events {
                    merge_claude_event(existing_events, &mut by_key, event);
                }
            }
            Ok(FileCursor {
                byte_offset,
                prefix_hash: cursor.prefix_hash,
                codex: None,
            })
        }
        Provider::Codex => {
            let state = cursor.codex.unwrap_or_default();
            let seen_records: HashSet<String> = existing_events
                .iter()
                .filter_map(|e| e.event_key.clone())
                .collect();
            let mut parser = CodexParser::from_state(state, seen_records);
            let byte_offset =
                read_lines_from_offset(path, cursor.byte_offset, |line| parser.line(line))?;
            let next_state = parser.snapshot_state();
            existing_events.extend(parser.events);
            Ok(FileCursor {
                byte_offset,
                prefix_hash: cursor.prefix_hash,
                codex: Some(next_state),
            })
        }
    }
}

const COST_HEAD: usize = 1024;
/// Transcripts retained in the incremental per-day cost cache; past this limit
/// the single least-recently-used entry is evicted so memory stays bounded.
const COST_CACHE_KEPT: usize = 2048;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum CostKind {
    Claude { filtered: bool },
    Codex,
}

/// What names a transcript's file on this computer: its volume and its number there. A file put in its place has
/// another. `None` where that cannot be told, and then the file is read from its beginning.
type CostFileIdentity = Option<(u64, u64)>;

fn cost_file_identity(file: &File, meta: &fs::Metadata) -> CostFileIdentity {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = file;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(windows)]
    {
        let _ = meta;
        crate::win::fs::file_id(file).ok()
    }
}

/// Captures the active local timezone rules so a timezone change invalidates
/// cached local-day cost buckets without invalidating across normal DST dates.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LocalTzFingerprint {
    tz_env: Option<std::ffi::OsString>,
    jan_offset_secs: Option<i32>,
    jul_offset_secs: Option<i32>,
}

fn local_tz_fingerprint() -> LocalTzFingerprint {
    use chrono::TimeZone;
    // Fixed winter (2026-01-01T00:00:00Z) and summer (2026-07-01T00:00:00Z) instants.
    let jan_offset_secs = Local
        .timestamp_opt(1_767_225_600, 0)
        .single()
        .map(|dt| dt.offset().local_minus_utc());
    let jul_offset_secs = Local
        .timestamp_opt(1_782_864_000, 0)
        .single()
        .map(|dt| dt.offset().local_minus_utc());
    LocalTzFingerprint {
        tz_env: std::env::var_os("TZ"),
        jan_offset_secs,
        jul_offset_secs,
    }
}

#[derive(Debug, Clone)]
enum CostParserState {
    Claude {
        parser: ClaudeParser,
        skip: HashSet<String>,
    },
    Codex(CodexParser),
}

#[derive(Debug, Clone)]
struct FollowedCost {
    /// Bytes of complete `\n`-terminated lines committed to `state` and `cost_by_day`.
    offset: u64,
    /// First `head_len` bytes observed on the file, to detect in-place rewrites.
    head: [u8; COST_HEAD],
    head_len: usize,
    file_id: CostFileIdentity,
    tz: LocalTzFingerprint,
    cost_by_day: BTreeMap<String, f64>,
    last_used: u64,
    state: CostParserState,
}

#[derive(Default)]
struct CostCache {
    tick: u64,
    entries: HashMap<(PathBuf, CostKind), FollowedCost>,
}

static COST_CACHE: Mutex<Option<CostCache>> = Mutex::new(None);

fn feed_cost_line(entry: &mut FollowedCost, line: &str, skip: &HashSet<String>) {
    match &mut entry.state {
        CostParserState::Claude { parser, .. } => {
            parser.line_cost(line, skip, &mut entry.cost_by_day);
        }
        CostParserState::Codex(parser) => {
            parser.line_cost(line, &mut entry.cost_by_day);
        }
    }
}

fn trailing_cost_delta(entry: &FollowedCost, line: &str, skip: &HashSet<String>, day: &str) -> f64 {
    match &entry.state {
        CostParserState::Claude { parser, .. } => parser.trailing_cost_delta(line, skip, day),
        CostParserState::Codex(parser) => parser.trailing_cost_delta(line, day),
    }
}

fn parse_trailing_utf8<'a>(raw: &'a [u8], path: &Path) -> Result<Option<&'a str>> {
    match std::str::from_utf8(raw) {
        Ok(text) => Ok(Some(text.trim_end_matches('\r'))),
        // Truncated multi-byte UTF-8 sequence at EOF (in-flight write): leave offset untouched.
        Err(err) if err.error_len().is_none() => Ok(None),
        Err(err) => Err(err).with_context(|| format!("read usage transcript {}", path.display())),
    }
}

fn feed_cost_bytes(
    entry: &mut FollowedCost,
    bytes: &[u8],
    skip: &HashSet<String>,
    day: &str,
    path: &Path,
) -> Result<f64> {
    let trailing = if let Some(end) = bytes.iter().rposition(|byte| *byte == b'\n') {
        for raw in bytes[..end].split(|byte| *byte == b'\n') {
            let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
            let line = std::str::from_utf8(raw)
                .with_context(|| format!("read usage transcript {}", path.display()))?;
            feed_cost_line(entry, line, skip);
        }
        entry.offset = entry.offset.saturating_add(end as u64 + 1);
        &bytes[end + 1..]
    } else {
        bytes
    };
    if trailing.is_empty() {
        return Ok(0.0);
    }
    Ok(match parse_trailing_utf8(trailing, path)? {
        Some(line) => trailing_cost_delta(entry, line, skip, day),
        None => 0.0,
    })
}

fn follow_cost(path: &Path, kind: CostKind, skip: &HashSet<String>, day: &str) -> Result<f64> {
    let key = (path.to_path_buf(), kind);
    let held = COST_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(CostCache::default)
        .entries
        .remove(&key);
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    let len = meta.len();
    let file_id = cost_file_identity(&file, &meta);
    let mut head = [0u8; COST_HEAD];
    let head_len = COST_HEAD.min(len as usize);
    if head_len > 0 {
        file.read_exact(&mut head[..head_len])?;
    }
    let tz = local_tz_fingerprint();
    let reusable = held.filter(|entry| {
        entry.offset <= len
            && file_id.is_some()
            && entry.file_id == file_id
            && entry.tz == tz
            && entry.head_len <= head_len
            && head[..entry.head_len] == entry.head[..entry.head_len]
            && match &entry.state {
                CostParserState::Claude { skip: cached_skip, .. } => cached_skip == skip,
                CostParserState::Codex(_) => true,
            }
    });
    let mut entry = match reusable {
        Some(mut entry) => {
            if entry.head_len < head_len {
                entry.head[..head_len].copy_from_slice(&head[..head_len]);
                entry.head_len = head_len;
            }
            entry
        }
        None => FollowedCost {
            offset: 0,
            head,
            head_len,
            file_id,
            tz,
            cost_by_day: BTreeMap::new(),
            last_used: 0,
            state: match kind {
                CostKind::Claude { .. } => CostParserState::Claude {
                    parser: ClaudeParser::new(path),
                    skip: skip.clone(),
                },
                CostKind::Codex => CostParserState::Codex(CodexParser::new(path)),
            },
        },
    };
    let mut trailing_delta = 0.0;
    if entry.offset < len {
        let remaining = len - entry.offset;
        if entry.offset == 0 && len <= COST_HEAD as u64 {
            trailing_delta = feed_cost_bytes(&mut entry, &head[..head_len], skip, day, path)?;
        } else {
            file.seek(SeekFrom::Start(entry.offset))?;
            let cap = (remaining as usize).clamp(4 * 1024, 64 * 1024);
            let mut reader = BufReader::with_capacity(cap, file.take(remaining));
            let mut line_buf = Vec::with_capacity((remaining as usize).min(4 * 1024));
            loop {
                line_buf.clear();
                let n = reader
                    .read_until(b'\n', &mut line_buf)
                    .with_context(|| format!("read usage transcript {}", path.display()))?;
                if n == 0 {
                    break;
                }
                if line_buf.ends_with(b"\n") {
                    let raw = line_buf.strip_suffix(b"\n").unwrap_or(&line_buf);
                    let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
                    let line = std::str::from_utf8(raw)
                        .with_context(|| format!("read usage transcript {}", path.display()))?;
                    feed_cost_line(&mut entry, line, skip);
                    entry.offset = entry.offset.saturating_add(n as u64);
                } else {
                    if let Some(line) = parse_trailing_utf8(&line_buf, path)? {
                        trailing_delta = trailing_cost_delta(&entry, line, skip, day);
                    }
                    break;
                }
            }
        }
    }
    let answer = (entry.cost_by_day.get(day).copied().unwrap_or(0.0) + trailing_delta).max(0.0);
    let mut guard = COST_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(CostCache::default);
    cache.tick = cache.tick.wrapping_add(1);
    entry.last_used = cache.tick;
    if !cache.entries.contains_key(&key) && cache.entries.len() >= COST_CACHE_KEPT {
        if let Some(oldest) = cache
            .entries
            .iter()
            .min_by_key(|(_, cached)| cached.last_used)
            .map(|(k, _)| k.clone())
        {
            cache.entries.remove(&oldest);
        }
    }
    cache.entries.insert(key, entry);
    Ok(answer)
}

#[cfg(test)]
fn cost_cache_offset(path: &Path, kind: CostKind) -> Option<u64> {
    let guard = COST_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .as_ref()?
        .entries
        .get(&(path.to_path_buf(), kind))
        .map(|entry| entry.offset)
}

/// What the requests of one Claude transcript (records in `skip` left to the
/// conversation they were forked from) cost on local `day` (`%Y-%m-%d`), at
/// Stats' prices (PRO-468: a bot's spend today). Unpriced requests count nothing.
pub(crate) fn claude_cost_on(path: &Path, skip: &HashSet<String>, day: &str) -> Result<f64> {
    follow_cost(path, CostKind::Claude { filtered: !skip.is_empty() }, skip, day)
}

/// [`claude_cost_on`] for a Codex rollout.
pub(crate) fn codex_cost_on(path: &Path, day: &str) -> Result<f64> {
    follow_cost(path, CostKind::Codex, &HashSet::new(), day)
}

#[cfg(test)]
fn cost_on(events: Vec<UsageEvent>, day: &str) -> f64 {
    events.iter().filter(|event| event.day == day).filter_map(event_cost).sum()
}

/// When local `day` (`%Y-%m-%d`) began.
pub(crate) fn day_began(day: &str) -> Option<std::time::SystemTime> {
    use chrono::TimeZone;
    let midnight = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?.and_hms_opt(0, 0, 0)?;
    Some(Local.from_local_datetime(&midnight).earliest()?.into())
}

/// Today, as Stats names a day: the local date.
pub(crate) fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

/// What one request cost at API list prices, by the same table and rules for
/// Stats and for a session's own totals. `None` when its model or service
/// tier has no price: never zero.
fn event_cost(event: &UsageEvent) -> Option<f64> {
    if event.unpriced {
        return None;
    }
    match event.provider {
        Provider::Claude => pricing::claude_request_cost(
            event.model.as_deref(),
            event.new_input_tokens,
            event.output_tokens,
            event.cache_read_tokens,
            event.cache_write_tokens,
            event.cache_write_hour_tokens,
        ),
        Provider::Codex => pricing::codex_cost(
            event.model.as_deref(),
            event
                .new_input_tokens
                .saturating_add(event.cache_read_tokens),
            event.cache_read_tokens,
            event.output_tokens,
        ),
    }
}

/// One model request from an agent's own transcript, counted as Stats counts
/// it and priced as Stats prices it (PRO-273). Input is uncached input only;
/// cache reads and writes are their own counts.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PricedRequest {
    pub timestamp_ms: i64,
    pub model: Option<String>,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cost_usd: Option<f64>,
}

fn priced_one(event: &UsageEvent) -> PricedRequest {
    PricedRequest {
        timestamp_ms: event.timestamp_ms,
        cost_usd: event_cost(event),
        model: event.model.clone(),
        input: event.new_input_tokens,
        output: event.output_tokens,
        cache_read: event.cache_read_tokens,
        cache_write: event.cache_write_tokens,
    }
}

#[cfg(test)]
fn priced(events: Vec<UsageEvent>) -> Vec<PricedRequest> {
    events
        .into_iter()
        .map(|event| PricedRequest {
            timestamp_ms: event.timestamp_ms,
            cost_usd: event_cost(&event),
            model: event.model,
            input: event.new_input_tokens,
            output: event.output_tokens,
            cache_read: event.cache_read_tokens,
            cache_write: event.cache_write_tokens,
        })
        .collect()
}

// A tab's own transcripts, read on from where the last read stopped.
pub(crate) use followed::{
    claude_requests, claude_requests_since, claude_uuids, codex_requests, codex_requests_since,
};
#[cfg(test)]
pub(crate) use followed::offset as followed_offset;

/// A rollout read whole, as Stats reads it, to check a followed read by.
#[cfg(test)]
pub(crate) fn codex_requests_whole(path: &Path) -> Result<Vec<PricedRequest>> {
    parse_codex(path).map(priced)
}

/// Claude's usage records, one transcript line at a time: whole files for
/// Stats, and the lines appended since the last read for a tab's totals
/// (`followed`). Streamed content blocks of one request are one event.
#[derive(Debug, Clone, Default)]
pub(crate) struct ClaudeParser {
    fallback_session: String,
    events: Vec<UsageEvent>,
    by_key: HashMap<String, usize>,
}

fn merge_claude_fields(prior: &mut UsageEvent, event: &UsageEvent) {
    prior.new_input_tokens = prior.new_input_tokens.max(event.new_input_tokens);
    prior.output_tokens = prior.output_tokens.max(event.output_tokens);
    prior.cache_read_tokens = prior.cache_read_tokens.max(event.cache_read_tokens);
    prior.cache_write_tokens = prior.cache_write_tokens.max(event.cache_write_tokens);
    prior.cache_write_hour_tokens = prior
        .cache_write_hour_tokens
        .max(event.cache_write_hour_tokens);
    prior.unpriced |= event.unpriced;
    prior.cache_tokens = prior
        .cache_read_tokens
        .saturating_add(prior.cache_write_tokens);
    prior.total_tokens = prior
        .new_input_tokens
        .saturating_add(prior.output_tokens)
        .saturating_add(prior.cache_tokens);
}

fn adjust_day_cost(
    costs: &mut BTreeMap<String, f64>,
    day: &str,
    old_cost: Option<f64>,
    new_cost: Option<f64>,
) {
    let delta = new_cost.unwrap_or(0.0) - old_cost.unwrap_or(0.0);
    if delta == 0.0 {
        return;
    }
    let entry = costs.entry(day.to_string()).or_default();
    *entry += delta;
    if *entry < 0.0 {
        *entry = 0.0;
    }
}

impl ClaudeParser {
    fn new(path: &Path) -> Self {
        let fallback_session = path.file_stem().and_then(|name| name.to_str()).unwrap_or("unknown").to_string();
        Self { fallback_session, ..Default::default() }
    }

    fn parse_line(&self, line: &str, skip: &HashSet<String>) -> Option<UsageEvent> {
        if !line.contains("assistant") || !line.contains("usage") {
            return None;
        }
        let record = serde_json::from_str::<Value>(line).ok()?;
        if record.get("type").and_then(Value::as_str) != Some("assistant") {
            return None;
        }
        if record["uuid"].as_str().is_some_and(|uuid| skip.contains(uuid)) {
            return None;
        }
        let timestamp = record.get("timestamp").and_then(Value::as_str)?;
        let (timestamp_ms, day) = time_parts(timestamp)?;
        let usage = &record["message"]["usage"];
        let input = number(&usage["input_tokens"]);
        let output = number(&usage["output_tokens"]);
        let cache_read = number(&usage["cache_read_input_tokens"]);
        let cache_write = number(&usage["cache_creation_input_tokens"]);
        if input
            .saturating_add(output)
            .saturating_add(cache_read)
            .saturating_add(cache_write)
            == 0
        {
            return None;
        }
        let session_id = record
            .get("sessionId")
            .or_else(|| record.get("session_id"))
            .and_then(Value::as_str)
            .unwrap_or(self.fallback_session.as_str())
            .to_string();
        let model = record["message"]["model"].as_str().map(str::to_string);
        let cwd = record.get("cwd").and_then(Value::as_str);
        let message_id = record["message"]["id"]
            .as_str()
            .filter(|value| !value.trim().is_empty());
        let request_id = record
            .get("requestId")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty());
        let uuid = record
            .get("uuid")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty());
        let event_key = match (message_id, request_id, uuid) {
            (Some(message), Some(request), _) => Some(format!("{message}:{request}")),
            (Some(message), None, _) => Some(format!("msg:{message}")),
            (None, _, Some(uuid)) => Some(format!("uuid:{uuid}")),
            _ => None,
        };
        Some(UsageEvent {
            provider: Provider::Claude,
            session_id,
            timestamp: timestamp.to_string(),
            timestamp_ms,
            day,
            model,
            cwd: cwd.map(str::to_string),
            project: project_label(cwd),
            event_key,
            new_input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
            cache_write_hour_tokens: number(&usage["cache_creation"]["ephemeral_1h_input_tokens"])
                .min(cache_write),
            unpriced: nonstandard_tier(usage)
                || nonstandard_tier(&record["message"])
                || nonstandard_tier(&record)
                || (usage["cache_creation"].is_object()
                    && number(&usage["cache_creation"]["ephemeral_5m_input_tokens"])
                        .saturating_add(number(
                            &usage["cache_creation"]["ephemeral_1h_input_tokens"],
                        ))
                        != cache_write),
            cache_tokens: cache_read.saturating_add(cache_write),
            reasoning_tokens: 0,
            total_tokens: input
                .saturating_add(output)
                .saturating_add(cache_read)
                .saturating_add(cache_write),
        })
    }

    fn push_event(
        &mut self,
        mut event: UsageEvent,
        cost_by_day: Option<&mut BTreeMap<String, f64>>,
        compact: bool,
    ) {
        if let Some(key) = event.event_key.clone() {
            if let Some(index) = self.by_key.get(&key).copied() {
                let prior = &mut self.events[index];
                let old_cost = cost_by_day.as_ref().and_then(|_| event_cost(prior));
                merge_claude_fields(prior, &event);
                if let Some(costs) = cost_by_day {
                    let new_cost = event_cost(prior);
                    adjust_day_cost(costs, &prior.day, old_cost, new_cost);
                }
                return;
            }
            self.by_key.insert(key, self.events.len());
            if let Some(costs) = cost_by_day {
                if let Some(cost) = event_cost(&event) {
                    *costs.entry(event.day.clone()).or_default() += cost;
                }
            }
            if compact {
                // Fields never consulted by dedup or `event_cost`.
                event.session_id = String::new();
                event.timestamp = String::new();
                event.cwd = None;
                event.project = String::new();
                event.event_key = None;
            }
            self.events.push(event);
            return;
        }
        if let Some(costs) = cost_by_day {
            if let Some(cost) = event_cost(&event) {
                *costs.entry(event.day.clone()).or_default() += cost;
            }
        }
        if !compact {
            self.events.push(event);
        }
    }

    /// Take one line. Records whose uuid is in `skip` are left out.
    fn line(&mut self, line: &str, skip: &HashSet<String>) {
        if let Some(event) = self.parse_line(line, skip) {
            self.push_event(event, None, false);
        }
    }

    /// Take one line and update `priced_out` incrementally, keeping it aligned
    /// with `self.events` when streamed content blocks merge into an earlier request.
    fn line_into_priced(
        &mut self,
        line: &str,
        skip: &HashSet<String>,
        priced_out: &mut Vec<PricedRequest>,
    ) {
        let Some(event) = self.parse_line(line, skip) else {
            return;
        };
        if let Some(key) = event.event_key.clone() {
            if let Some(index) = self.by_key.get(&key).copied() {
                let prior = &mut self.events[index];
                merge_claude_fields(prior, &event);
                priced_out[index] = priced_one(prior);
                return;
            }
            self.by_key.insert(key, self.events.len());
            priced_out.push(priced_one(&event));
            self.events.push(event);
            return;
        }
        priced_out.push(priced_one(&event));
        self.events.push(event);
    }

    /// Take one line and update `cost_by_day` incrementally while keeping only
    /// fields needed for deduplication and pricing.
    fn line_cost(&mut self, line: &str, skip: &HashSet<String>, cost_by_day: &mut BTreeMap<String, f64>) {
        if let Some(event) = self.parse_line(line, skip) {
            self.push_event(event, Some(cost_by_day), true);
        }
    }

    /// Cost delta of an uncommitted trailing line (no `\n` yet) for `day`,
    /// evaluated without mutating parser state.
    fn trailing_cost_delta(&self, line: &str, skip: &HashSet<String>, day: &str) -> f64 {
        let Some(event) = self.parse_line(line, skip) else {
            return 0.0;
        };
        if let Some(key) = event.event_key.as_ref() {
            if let Some(index) = self.by_key.get(key).copied() {
                let prior = &self.events[index];
                if prior.day != day {
                    return 0.0;
                }
                let mut merged = prior.clone();
                merge_claude_fields(&mut merged, &event);
                return event_cost(&merged).unwrap_or(0.0) - event_cost(prior).unwrap_or(0.0);
            }
        }
        if event.day == day {
            event_cost(&event).unwrap_or(0.0)
        } else {
            0.0
        }
    }
}

#[cfg(test)]
fn parse_claude(path: &Path, skip: &HashSet<String>) -> Result<Vec<UsageEvent>> {
    let file = File::open(path)?;
    let mut parser = ClaudeParser::new(path);
    for line in BufReader::new(file).lines() {
        let line = line.with_context(|| format!("read usage transcript {}", path.display()))?;
        parser.line(&line, skip);
    }
    Ok(parser.events)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RawUsage {
    pub input: u64,
    pub cached_input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub total: u64,
}

pub(crate) fn raw_usage(value: &Value) -> Option<RawUsage> {
    let record = value.as_object()?;
    let input = number(record.get("input_tokens").unwrap_or(&Value::Null));
    let cached_input = number(
        record
            .get("cached_input_tokens")
            .or_else(|| record.get("cache_read_input_tokens"))
            .unwrap_or(&Value::Null),
    );
    let output = number(record.get("output_tokens").unwrap_or(&Value::Null));
    let reasoning = number(
        record
            .get("reasoning_output_tokens")
            .unwrap_or(&Value::Null),
    );
    let total = number(record.get("total_tokens").unwrap_or(&Value::Null));
    Some(RawUsage {
        input,
        cached_input,
        output,
        reasoning,
        total: if total > 0 {
            total
        } else {
            input.saturating_add(output)
        },
    })
}

fn subtract(current: RawUsage, previous: RawUsage) -> RawUsage {
    RawUsage {
        input: current.input.saturating_sub(previous.input),
        cached_input: current.cached_input.saturating_sub(previous.cached_input),
        output: current.output.saturating_sub(previous.output),
        reasoning: current.reasoning.saturating_sub(previous.reasoning),
        total: current.total.saturating_sub(previous.total),
    }
}

fn add(left: RawUsage, right: RawUsage) -> RawUsage {
    RawUsage {
        input: left.input.saturating_add(right.input),
        cached_input: left.cached_input.saturating_add(right.cached_input),
        output: left.output.saturating_add(right.output),
        reasoning: left.reasoning.saturating_add(right.reasoning),
        total: left.total.saturating_add(right.total),
    }
}

pub(crate) fn same_counts(left: RawUsage, right: RawUsage) -> bool {
    left.input == right.input
        && left.cached_input == right.cached_input
        && left.output == right.output
        && left.reasoning == right.reasoning
}

fn monotonic(current: RawUsage, previous: RawUsage) -> bool {
    current.input >= previous.input
        && current.cached_input >= previous.cached_input
        && current.output >= previous.output
        && current.reasoning >= previous.reasoning
}

pub(crate) enum Delta {
    Event(RawUsage, Option<RawUsage>),
}

pub(crate) fn codex_delta(
    total: Option<RawUsage>,
    last: Option<RawUsage>,
    previous: Option<RawUsage>,
) -> Option<Delta> {
    match (total, last, previous) {
        (Some(total), Some(last), Some(previous)) => {
            if same_counts(total, previous) {
                None
            } else if monotonic(total, previous) {
                Some(Delta::Event(subtract(total, previous), Some(total)))
            } else {
                Some(Delta::Event(last, Some(total)))
            }
        }
        (Some(total), Some(last), None) => Some(Delta::Event(last, Some(total))),
        (Some(total), None, Some(previous)) if same_counts(total, previous) => None,
        (Some(total), None, Some(previous)) if !monotonic(total, previous) => {
            Some(Delta::Event(total, Some(total)))
        }
        (Some(total), None, Some(previous)) => {
            Some(Delta::Event(subtract(total, previous), Some(total)))
        }
        (Some(total), None, None) => Some(Delta::Event(total, Some(total))),
        (None, Some(last), Some(previous)) => Some(Delta::Event(last, Some(add(previous, last)))),
        (None, Some(last), None) => Some(Delta::Event(last, None)),
        (None, None, _) => None,
    }
}

fn extract_model(value: &Value) -> Option<String> {
    value
        .get("model")
        .or_else(|| value.get("model_name"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| value.get("info").and_then(extract_model))
        .or_else(|| value.get("metadata").and_then(extract_model))
}

fn usage_tuple(usage: Option<RawUsage>) -> String {
    usage
        .map(|usage| {
            format!(
                "{},{},{},{},{}",
                usage.input, usage.cached_input, usage.output, usage.reasoning, usage.total
            )
        })
        .unwrap_or_default()
}

/// Codex's usage records, one rollout line at a time (see [`ClaudeParser`]).
#[derive(Debug, Clone, Default)]
pub(crate) struct CodexParser {
    session_id: String,
    session_cwd: Option<String>,
    current_cwd: Option<String>,
    current_model: Option<String>,
    unpriced_tier: bool,
    previous_totals: Option<RawUsage>,
    /// A turn just opened. Codex may start its cumulative counter again for
    /// a turn, and a restarted total that is still above the last turn's
    /// would read as a small increase and lose a whole request; so the
    /// turn's first new total is measured by its own `last`, as the turn
    /// mapper does (`harness::metrics`). A turn often opens by repeating the
    /// last turn's total, which is no request at all and stays skipped.
    turn_opened: bool,
    seen_records: HashSet<String>,
    events: Vec<UsageEvent>,
}

impl CodexParser {
    fn new(path: &Path) -> Self {
        let session_id = path.file_stem().and_then(|name| name.to_str()).unwrap_or("unknown").to_string();
        Self { session_id, ..Default::default() }
    }

    fn from_state(state: CodexResumeState, seen_records: HashSet<String>) -> Self {
        Self {
            session_id: state.session_id,
            session_cwd: state.session_cwd,
            current_cwd: state.current_cwd,
            current_model: state.current_model,
            unpriced_tier: state.unpriced_tier,
            previous_totals: state.previous_totals,
            turn_opened: state.turn_opened,
            seen_records,
            events: Vec::new(),
        }
    }

    fn snapshot_state(&self) -> CodexResumeState {
        CodexResumeState {
            session_id: self.session_id.clone(),
            session_cwd: self.session_cwd.clone(),
            current_cwd: self.current_cwd.clone(),
            current_model: self.current_model.clone(),
            unpriced_tier: self.unpriced_tier,
            previous_totals: self.previous_totals,
            turn_opened: self.turn_opened,
        }
    }

    fn preview_token_count(
        &self,
        record: &Value,
        payload: &Value,
    ) -> Option<(String, Option<RawUsage>, Option<UsageEvent>)> {
        let timestamp = record.get("timestamp").and_then(Value::as_str)?;
        let (timestamp_ms, day) = time_parts(timestamp)?;
        let info = payload.get("info").and_then(Value::as_object)?;
        let total = info.get("total_token_usage").and_then(raw_usage);
        let last = info.get("last_token_usage").and_then(raw_usage);
        let event_key = format!("{}|{}|{}", timestamp, usage_tuple(total), usage_tuple(last));
        // Replayed records must not rewind the cumulative baseline.
        if self.seen_records.contains(&event_key) {
            return None;
        }
        let repeated = total
            .zip(self.previous_totals)
            .is_some_and(|(total, previous)| same_counts(total, previous));
        let base_totals = if self.turn_opened && last.is_some() && total.is_some() && !repeated {
            None
        } else {
            self.previous_totals
        };
        let Some(resolved) = codex_delta(total, last, base_totals) else {
            return Some((event_key, base_totals, None));
        };
        let Delta::Event(mut delta, next) = resolved;
        delta.cached_input = delta.cached_input.min(delta.input);
        if delta.input == 0
            && delta.cached_input == 0
            && delta.output == 0
            && delta.reasoning == 0
            && delta.total == 0
        {
            // A zero-valued reset still advances the cumulative baseline.
            return Some((event_key, next, None));
        }
        let model = extract_model(payload).or_else(|| self.current_model.clone());
        let cwd = self.current_cwd.clone().or_else(|| self.session_cwd.clone());
        let project = project_label(cwd.as_deref());
        let event = UsageEvent {
            provider: Provider::Codex,
            session_id: self.session_id.clone(),
            timestamp: timestamp.to_string(),
            timestamp_ms,
            day,
            model,
            cwd,
            project,
            event_key: Some(event_key.clone()),
            new_input_tokens: delta.input.saturating_sub(delta.cached_input),
            output_tokens: delta.output,
            cache_read_tokens: delta.cached_input,
            cache_write_tokens: 0,
            cache_write_hour_tokens: 0,
            unpriced: self.unpriced_tier
                || nonstandard_tier(payload)
                || nonstandard_tier(&payload["info"])
                || last.is_none_or(|last| !same_counts(last, delta))
                || number(&payload["info"]["last_token_usage"]["cache_creation_input_tokens"]) > 0
                || number(&payload["info"]["last_token_usage"]["cache_write_tokens"]) > 0,
            cache_tokens: delta.cached_input,
            reasoning_tokens: delta.reasoning,
            total_tokens: delta.input.saturating_add(delta.output),
        };
        Some((event_key, next, Some(event)))
    }

    fn line_inner(
        &mut self,
        line: &str,
        cost_by_day: Option<&mut BTreeMap<String, f64>>,
        priced_out: Option<&mut Vec<PricedRequest>>,
        compact: bool,
    ) {
        let interesting = line.contains("session_meta")
            || line.contains("turn_context")
            || line.contains("token_count");
        if !interesting {
            return;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let payload = &record["payload"];
        match record.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                if let Some(id) = payload
                    .get("id")
                    .or_else(|| payload.get("session_id"))
                    .and_then(Value::as_str)
                {
                    self.session_id = id.to_string();
                }
                self.session_cwd = payload
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if self.current_cwd.is_none() {
                    self.current_cwd.clone_from(&self.session_cwd);
                }
            }
            Some("turn_context") => {
                self.turn_opened = true;
                self.unpriced_tier = nonstandard_tier(payload);
                if let Some(cwd) = payload.get("cwd").and_then(Value::as_str) {
                    self.current_cwd = Some(cwd.to_string());
                }
                if let Some(model) = extract_model(payload) {
                    self.current_model = Some(model);
                }
            }
            Some("event_msg")
                if payload.get("type").and_then(Value::as_str) == Some("token_count") =>
            {
                let Some((event_key, next_totals, event)) =
                    self.preview_token_count(&record, payload)
                else {
                    return;
                };
                self.seen_records.insert(event_key);
                self.turn_opened = false;
                self.previous_totals = next_totals;
                if let Some(event) = event {
                    if let Some(costs) = cost_by_day {
                        if let Some(cost) = event_cost(&event) {
                            *costs.entry(event.day.clone()).or_default() += cost;
                        }
                    }
                    if let Some(out) = priced_out {
                        out.push(priced_one(&event));
                    }
                    if !compact {
                        self.events.push(event);
                    }
                }
            }
            _ => {}
        }
    }

    fn line(&mut self, line: &str) {
        self.line_inner(line, None, None, false);
    }

    fn line_cost(&mut self, line: &str, cost_by_day: &mut BTreeMap<String, f64>) {
        self.line_inner(line, Some(cost_by_day), None, true);
    }

    fn line_into_priced(&mut self, line: &str, priced_out: &mut Vec<PricedRequest>) {
        self.line_inner(line, None, Some(priced_out), true);
    }

    fn trailing_cost_delta(&self, line: &str, day: &str) -> f64 {
        if !line.contains("token_count") {
            return 0.0;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            return 0.0;
        };
        let payload = &record["payload"];
        if record.get("type").and_then(Value::as_str) != Some("event_msg")
            || payload.get("type").and_then(Value::as_str) != Some("token_count")
        {
            return 0.0;
        }
        let Some((_, _, Some(event))) = self.preview_token_count(&record, payload) else {
            return 0.0;
        };
        if event.day == day {
            event_cost(&event).unwrap_or(0.0)
        } else {
            0.0
        }
    }
}

#[cfg(test)]
fn parse_codex(path: &Path) -> Result<Vec<UsageEvent>> {
    let file = File::open(path)?;
    let mut parser = CodexParser::new(path);
    for line in BufReader::new(file).lines() {
        let line = line.with_context(|| format!("read usage transcript {}", path.display()))?;
        parser.line(&line);
    }
    Ok(parser.events)
}

// Unknown/fast/flex tiers must not silently receive standard prices.
pub(crate) fn nonstandard_tier(value: &Value) -> bool {
    value
        .get("service_tier")
        .and_then(Value::as_str)
        .is_some_and(|tier| !matches!(tier, "default" | "standard" | "auto"))
        || value
            .get("speed")
            .and_then(Value::as_str)
            .is_some_and(|speed| speed != "standard")
}

fn number(value: &Value) -> u64 {
    value
        .as_u64()
        .or_else(|| value.as_i64().and_then(|number| number.try_into().ok()))
        .or_else(|| {
            value
                .as_f64()
                .filter(|number| number.is_finite() && *number >= 0.0)
                .map(|number| number as u64)
        })
        .or_else(|| value.as_str().and_then(|number| number.parse().ok()))
        .unwrap_or(0)
}

fn time_parts(timestamp: &str) -> Option<(i64, String)> {
    let parsed = DateTime::parse_from_rfc3339(timestamp).ok()?;
    let local = parsed.with_timezone(&Local);
    Some((
        parsed.timestamp_millis(),
        local.format("%Y-%m-%d").to_string(),
    ))
}

fn project_label(cwd: Option<&str>) -> String {
    let Some(cwd) = cwd else {
        return "Unknown location".into();
    };
    let parts: Vec<_> = cwd
        .replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect();
    match parts.as_slice() {
        [] => cwd.to_string(),
        [only] => only.clone(),
        _ => parts[parts.len() - 2..].join("/"),
    }
}

/// Pre-indexed scope path table (`normalized_path -> canonical_identity`) so
/// matching each event's `cwd` is O(path_depth) instead of O(roots) (P-26).
#[derive(Debug, Default)]
struct UsageScope {
    index: HashMap<String, String>,
    warnings: Vec<String>,
}

impl UsageScope {
    fn from_paths(paths: impl IntoIterator<Item = PathBuf>) -> Self {
        let mut index = HashMap::new();
        for path in paths {
            let raw = normalize_path(&path.to_string_lossy());
            if raw.is_empty() {
                continue;
            }
            let canonical = crate::paths::canonicalize(&path)
                .map(|path| normalize_path(&path.to_string_lossy()))
                .unwrap_or_else(|_| raw.clone());
            index.insert(raw, canonical.clone());
            index.insert(canonical.clone(), canonical);
        }
        Self {
            index,
            warnings: Vec::new(),
        }
    }

    fn extend(&mut self, other: UsageScope) {
        self.index.extend(other.index);
        self.warnings.extend(other.warnings);
    }

    fn contains(&self, cwd: Option<&str>) -> bool {
        self.attribution(cwd).is_some()
    }

    fn attribution(&self, cwd: Option<&str>) -> Option<&str> {
        let cwd = cwd?;
        let normalized = normalize_path(cwd);
        let mut probe = normalized.as_str();
        loop {
            if let Some(identity) = self.index.get(probe) {
                return Some(identity.as_str());
            }
            match probe.rfind('/') {
                Some(0) if probe != "/" => probe = "/",
                Some(pos) if pos > 0 => probe = &probe[..pos],
                _ => return None,
            }
        }
    }
}

fn normalize_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    if normalized.is_empty() && (path.starts_with('/') || path.starts_with('\\')) {
        "/".into()
    } else {
        normalized.to_string()
    }
}

fn predecessor_data_root() -> Option<PathBuf> {
    dirs::config_dir().map(|root| root.join("terminalx"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageScopeCache {
    #[serde(default)]
    daily_aggregates: Vec<UsageScopeRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageScopeRow {
    #[serde(default)]
    worktree_id: Option<String>,
}

fn project_usage_scope(projects: impl IntoIterator<Item = PathBuf>) -> UsageScope {
    let mut paths = Vec::new();
    let mut warnings = Vec::new();
    for root in projects {
        paths.push(root.clone());
        // Inspect existence separately: permission errors are not missing paths.
        let result = match root.try_exists() {
            Ok(false) => continue,
            Err(error) => Err(error.into()),
            Ok(true) => crate::git::list_worktrees(&root),
        };
        match result {
            Ok(worktrees) => {
                paths.extend(worktrees.into_iter().map(|(path, _)| PathBuf::from(path)))
            }
            // git::run fixes LC_ALL=C. Only this specific diagnostic describes
            // a valid ordinary directory, not a broken repository or I/O error.
            // It goes on with "of the parent directories", or with "parent up to
            // mount point" where the directory is on a disk of its own.
            Err(error) if error.to_string().contains("fatal: not a git repository (or any ") => {}
            Err(error) => warnings.push(format!(
                "Could not discover worktrees for {}: {error:#}",
                root.display()
            )),
        }
    }
    let mut scope = UsageScope::from_paths(paths);
    scope.warnings = warnings;
    scope
}

fn usage_scope() -> Result<UsageScope> {
    let (projects, _) = crate::store::projects::list()?;
    let mut scope = project_usage_scope(
        projects
            .into_iter()
            .map(|project| PathBuf::from(project.path)),
    );
    let mut paths = Vec::new();
    paths.extend(
        crate::store::index::stored()?
            .iter()
            .map(|session| PathBuf::from(&session.cwd)),
    );
    if let Some(root) = predecessor_data_root() {
        for name in ["terminalx-claude-usage.json", "terminalx-codex-usage.json"] {
            read_usage_scope_cache(&root.join(name), &mut paths)?;
        }
    }
    scope.extend(UsageScope::from_paths(paths));
    Ok(scope)
}

fn read_usage_scope_cache(path: &Path, paths: &mut Vec<PathBuf>) -> Result<()> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(error).with_context(|| format!("read usage scope {}", path.display()))
        }
    };
    let cache: UsageScopeCache = serde_json::from_reader(file)
        .with_context(|| format!("parse usage scope {}", path.display()))?;
    paths.extend(cache.daily_aggregates.into_iter().filter_map(|entry| {
        entry
            .worktree_id
            .and_then(|id| id.split_once("::").map(|(_, path)| PathBuf::from(path)))
    }));
    Ok(())
}

fn overview_cutoff(reference: DateTime<Local>) -> String {
    reference
        .date_naive()
        .checked_sub_days(Days::new(OVERVIEW_DAYS - 1))
        .unwrap_or_else(|| reference.date_naive())
        .format("%Y-%m-%d")
        .to_string()
}

#[derive(Default)]
struct SessionEligibility {
    last_timestamp_ms: i64,
    last_day: String,
    has_scoped_location: bool,
}

#[derive(Default)]
struct ProviderAccumulator {
    sessions: usize,
    activity_count: usize,
    new_input: u64,
    output: u64,
    cache: u64,
    reasoning: u64,
    total: u64,
    cost: f64,
    has_cost: bool,
    partial_cost: bool,
    unpriced_models: std::collections::BTreeSet<String>,
    model_tokens: BTreeMap<String, u64>,
    project_tokens: BTreeMap<String, u64>,
}

impl ProviderAccumulator {
    fn add(&mut self, event: &UsageEvent) {
        self.activity_count += 1;
        self.new_input = self.new_input.saturating_add(event.new_input_tokens);
        self.output = self.output.saturating_add(event.output_tokens);
        self.cache = self.cache.saturating_add(event.cache_tokens);
        self.reasoning = self.reasoning.saturating_add(event.reasoning_tokens);
        self.total = self.total.saturating_add(event.total_tokens);
        let model_weight = match event.provider {
            Provider::Claude => event.new_input_tokens.saturating_add(event.output_tokens),
            Provider::Codex => event.total_tokens,
        };
        let model = event.model.as_deref().unwrap_or("Unknown model");
        let model_total = self.model_tokens.entry(model.into()).or_default();
        *model_total = model_total.saturating_add(model_weight);
        let project_total = self
            .project_tokens
            .entry(event.project.clone())
            .or_default();
        *project_total = project_total.saturating_add(model_weight);
    }

    fn add_cost(&mut self, cost: Option<f64>, model: Option<&str>) {
        match cost {
            Some(cost) => {
                self.cost += cost;
                self.has_cost = true;
            }
            None => {
                self.partial_cost = true;
                self.unpriced_models
                    .insert(model.unwrap_or("Unknown model").into());
            }
        }
    }

    fn provider(self, id: &str, label: &str, activity_label: &str) -> ProviderUsage {
        ProviderUsage {
            id: id.into(),
            label: label.into(),
            enabled: true,
            has_data: self.activity_count > 0 || self.sessions > 0,
            last_model: top_key(&self.model_tokens),
            last_project: top_key(&self.project_tokens),
            total_tokens: self.total,
            sessions: self.sessions,
            activity_count: self.activity_count,
            activity_label: activity_label.into(),
            estimated_cost_usd: self.has_cost.then_some(self.cost),
            has_partial_cost: self.partial_cost,
            unpriced_models: self.unpriced_models.into_iter().collect(),
        }
    }
}

fn top_key(totals: &BTreeMap<String, u64>) -> Option<String> {
    totals
        .iter()
        .max_by_key(|(_, tokens)| *tokens)
        .map(|(key, _)| key.clone())
}

#[cfg(test)]
fn aggregate(
    files: &[CachedFile],
    app: AppStats,
    scope: &UsageScope,
    cutoff: &str,
) -> StatsUsageSnapshot {
    aggregate_with_archived(files, &[], app, scope, cutoff)
}

fn aggregate_with_archived(
    files: &[CachedFile],
    archived_session_cwds: &[(Provider, String, String)],
    app: AppStats,
    scope: &UsageScope,
    cutoff: &str,
) -> StatsUsageSnapshot {
    let range_end = chrono::NaiveDate::parse_from_str(cutoff, "%Y-%m-%d")
        .expect("overview cutoff is a calendar date")
        .checked_add_days(Days::new(OVERVIEW_DAYS - 1))
        .unwrap()
        .format("%Y-%m-%d")
        .to_string();
    let mut claude = ProviderAccumulator::default();
    let mut codex = ProviderAccumulator::default();
    let mut seen = HashMap::<(Provider, String), usize>::new();
    let mut events: Vec<&UsageEvent> = Vec::new();
    for file in files {
        for event in &file.events {
            let key = (event.provider, projection_key(event));
            if let Some(index) = seen.get(&key).copied() {
                if event.total_tokens > events[index].total_tokens {
                    events[index] = event;
                }
                continue;
            }
            seen.insert(key, events.len());
            events.push(event);
        }
    }

    let mut sessions = HashMap::<(Provider, String), SessionEligibility>::new();
    for (provider, session_id, cwd) in archived_session_cwds {
        if scope.contains(Some(cwd.as_str())) {
            sessions
                .entry((*provider, session_id.clone()))
                .or_default()
                .has_scoped_location = true;
        }
    }
    for event in &events {
        if event.day > range_end {
            continue;
        }
        let session = sessions
            .entry((event.provider, event.session_id.clone()))
            .or_default();
        session.has_scoped_location |= scope.contains(event.cwd.as_deref());
        if session.last_day.is_empty() || event.timestamp_ms > session.last_timestamp_ms {
            session.last_timestamp_ms = event.timestamp_ms;
            session.last_day.clone_from(&event.day);
        }
    }
    for ((provider, _), session) in sessions {
        if session.has_scoped_location
            && session.last_day.as_str() >= cutoff
            && session.last_day <= range_end
        {
            match provider {
                Provider::Claude => claude.sessions += 1,
                Provider::Codex => codex.sessions += 1,
            }
        }
    }

    let mut daily = BTreeMap::<String, UsageDay>::new();
    let mut new_input_tokens = 0_u64;
    let mut output_tokens = 0_u64;
    let mut cache_tokens = 0_u64;
    let mut reasoning_tokens = 0_u64;

    for event in events {
        if event.day.as_str() < cutoff || event.day > range_end {
            continue;
        }
        let Some(_) = scope.attribution(event.cwd.as_deref()) else {
            continue;
        };
        match event.provider {
            Provider::Claude => claude.add(event),
            Provider::Codex => codex.add(event),
        }
        let cost = event_cost(event);
        match event.provider {
            Provider::Claude => claude.add_cost(cost, event.model.as_deref()),
            Provider::Codex => codex.add_cost(cost, event.model.as_deref()),
        }
        new_input_tokens = new_input_tokens.saturating_add(event.new_input_tokens);
        output_tokens = output_tokens.saturating_add(event.output_tokens);
        cache_tokens = cache_tokens.saturating_add(event.cache_tokens);
        reasoning_tokens = reasoning_tokens.saturating_add(event.reasoning_tokens);
        let day = daily.entry(event.day.clone()).or_insert_with(|| UsageDay {
            day: event.day.clone(),
            ..UsageDay::default()
        });
        day.total_tokens = day.total_tokens.saturating_add(event.total_tokens);
        if let Some(cost) = cost {
            day.estimated_cost_usd = Some(day.estimated_cost_usd.unwrap_or(0.0) + cost);
        }
        match event.provider {
            Provider::Claude => {
                day.claude_tokens = day.claude_tokens.saturating_add(event.total_tokens)
            }
            Provider::Codex => {
                day.codex_tokens = day.codex_tokens.saturating_add(event.total_tokens)
            }
        }
    }

    let claude = claude.provider("claude", "Claude", "turns");
    let codex = codex.provider("codex", "Codex", "events");
    let total_tokens = claude.total_tokens.saturating_add(codex.total_tokens);
    let known_cost =
        claude.estimated_cost_usd.unwrap_or(0.0) + codex.estimated_cost_usd.unwrap_or(0.0);
    let estimated_cost_usd = (claude.estimated_cost_usd.is_some()
        || codex.estimated_cost_usd.is_some())
    .then_some(known_cost);
    let cache_denominator = new_input_tokens.saturating_add(cache_tokens);
    let active_days = daily.values().filter(|day| day.total_tokens > 0).count();
    let providers = vec![
        claude,
        codex,
        off_provider("cursor", "Cursor Agent"),
        off_provider("opencode", "OpenCode"),
    ];
    StatsUsageSnapshot {
        app,
        total_tokens,
        estimated_cost_usd,
        has_partial_cost: providers
            .iter()
            .any(|provider| provider.has_data && provider.has_partial_cost),
        active_days,
        cache_share: (cache_denominator > 0)
            .then_some(cache_tokens as f64 / cache_denominator as f64),
        new_input_tokens,
        output_tokens,
        cache_tokens,
        reasoning_tokens,
        daily: daily.into_values().collect(),
        providers,
        updated_at: now_ms(),
        discovery_warnings: scope.warnings.clone(),
        range_start: cutoff.into(),
        range_end,
    }
}

fn off_provider(id: &str, label: &str) -> ProviderUsage {
    ProviderUsage {
        id: id.into(),
        label: label.into(),
        enabled: false,
        has_data: false,
        last_model: None,
        last_project: None,
        total_tokens: 0,
        sessions: 0,
        activity_count: 0,
        activity_label: "events".into(),
        estimated_cost_usd: None,
        has_partial_cost: false,
        unpriced_models: Vec::new(),
    }
}

pub use crate::store::activity::record_pr;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn blank_tabs_are_not_agent_activity() {
        let _home = crate::store::temp_home();
        let session = serde_json::from_value(serde_json::json!({
            "id": "s", "projectPath": "/repo", "cwd": "/repo", "title": "Blank",
            "created": "2026-09-01T00:00:00Z", "modified": "2026-09-01T00:00:00Z",
            "tabs": [{"id": "t", "harness": "claude", "created": "2026-09-01T00:00:00Z"}]
        }))
        .unwrap();
        crate::store::index::save(&[session]).unwrap();
        let _writer = crate::store::activity::writer_for_test();
        let stats = crate::store::activity::summary().unwrap();
        assert_eq!(
            stats.agents_spawned, 0,
            "a retained blank tab is not a live work start"
        );
        assert_eq!(stats.tracking_since, None);
    }

    /// A bot's spend today counts only that day's requests, at Stats' prices (PRO-468).
    #[test]
    fn cost_on_counts_only_that_day() {
        let today = test_event(Provider::Codex, "s", "2026-11-20", "/repo", 1_000_000);
        let price = event_cost(&today).expect("priced");
        assert!(price > 0.0);
        let events = vec![today.clone(), today, test_event(Provider::Codex, "s", "2026-11-19", "/repo", 5_000_000)];
        assert!((cost_on(events.clone(), "2026-11-20") - 2.0 * price).abs() < 1e-9);
        assert_eq!(cost_on(events, "2026-11-18"), 0.0);
    }

    #[test]
    fn a_day_begins_at_local_midnight() {
        let began: DateTime<Local> = day_began("2026-11-20").unwrap().into();
        assert_eq!(began.format("%Y-%m-%d %H:%M:%S").to_string(), "2026-11-20 00:00:00");
        assert!(day_began("not a day").is_none());
    }

    fn test_event(
        provider: Provider,
        session_id: &str,
        day: &str,
        cwd: &str,
        total_tokens: u64,
    ) -> UsageEvent {
        UsageEvent {
            provider,
            session_id: session_id.into(),
            timestamp: format!("{day}T12:00:00Z"),
            timestamp_ms: DateTime::parse_from_rfc3339(&format!("{day}T12:00:00Z"))
                .unwrap()
                .timestamp_millis(),
            day: day.into(),
            model: Some("gpt-5.6-sol".into()),
            cwd: Some(cwd.into()),
            project: project_label(Some(cwd)),
            event_key: None,
            new_input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: total_tokens,
            cache_write_tokens: 0,
            cache_write_hour_tokens: 0,
            unpriced: false,
            cache_tokens: total_tokens,
            reasoning_tokens: 0,
            total_tokens,
        }
    }

    fn cached(events: Vec<UsageEvent>) -> CachedFile {
        CachedFile {
            path: "fixture.jsonl".into(),
            provider: events
                .first()
                .map(|event| event.provider)
                .unwrap_or(Provider::Codex),
            modified_nanos: 1,
            size: 1,
            events,
        }
    }

    #[test]
    fn terminalx_fixture_totals_match_hand_calculation() {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/stats/fixtures/parity");
        let files = [
            ("claude.jsonl", Provider::Claude),
            ("claude-fork.jsonl", Provider::Claude),
            ("codex.jsonl", Provider::Codex),
            ("codex-shell.jsonl", Provider::Codex),
        ]
        .into_iter()
        .map(|(name, provider)| {
            let path = fixtures.join(name);
            CachedFile {
                events: parse_file(&path, provider).unwrap(),
                path,
                provider,
                modified_nanos: 1,
                size: 1,
            }
        })
        .collect::<Vec<_>>();

        let reference = DateTime::parse_from_rfc3339("2026-09-03T12:00:00Z")
            .unwrap()
            .with_timezone(&Local);
        let scope = UsageScope::from_paths([PathBuf::from("/fixtures/terminalx-worktree")]);
        let snapshot = aggregate(
            &files,
            AppStats::default(),
            &scope,
            &overview_cutoff(reference),
        );

        // Claude: 2 input + 9 output + 20 cache read + 3 cache write = 34.
        // Codex: 100 input (80 cached) + 25 output = 125 total; reasoning is
        // already inside output. The old and off-worktree rows do not count.
        assert_eq!(snapshot.total_tokens, 159);
        assert_eq!(snapshot.providers[0].sessions, 1);
        assert_eq!(snapshot.providers[0].activity_count, 1);
        assert_eq!(snapshot.providers[1].sessions, 1);
        assert_eq!(snapshot.providers[1].activity_count, 1);
        assert_eq!(snapshot.active_days, 1);
        assert_eq!(snapshot.new_input_tokens, 22);
        assert_eq!(snapshot.output_tokens, 34);
        assert_eq!(snapshot.cache_tokens, 103);
        assert_eq!(snapshot.reasoning_tokens, 10);
        assert!((snapshot.estimated_cost_usd.unwrap() - 0.000_875_75).abs() < 0.000_000_01);
    }

    #[test]
    fn overview_scope_accepts_exact_and_descendant_paths_only() {
        let scope = UsageScope::from_paths([PathBuf::from("/work/repo")]);
        assert!(scope.contains(Some("/work/repo")));
        assert!(scope.contains(Some("/work/repo/feature/src")));
        assert!(!scope.contains(Some("/work/repository")));
        assert!(!scope.contains(Some("/work/other")));
    }

    #[cfg(unix)]
    #[test]
    fn canonical_path_aliases_share_one_scope_identity() {
        let dir = tempfile::tempdir().unwrap();
        let worktree = dir.path().join("worktree");
        let alias = dir.path().join("alias");
        fs::create_dir(&worktree).unwrap();
        std::os::unix::fs::symlink(&worktree, &alias).unwrap();
        let scope = UsageScope::from_paths([worktree.clone(), alias.clone()]);

        assert_eq!(
            scope.attribution(worktree.to_str()),
            scope.attribution(alias.to_str())
        );
    }

    #[test]
    fn recent_session_with_any_scoped_location_counts_once() {
        let scope = UsageScope::from_paths([PathBuf::from("/work/repo")]);
        let files = [cached(vec![
            test_event(
                Provider::Codex,
                "mixed-location",
                "2026-08-04",
                "/work/repo",
                100,
            ),
            test_event(
                Provider::Codex,
                "mixed-location",
                "2026-09-03",
                "/tmp/shell",
                200,
            ),
        ])];
        let snapshot = aggregate(&files, AppStats::default(), &scope, "2026-08-05");
        assert_eq!(snapshot.providers[1].sessions, 1);
        assert_eq!(snapshot.providers[1].activity_count, 0);
        assert_eq!(snapshot.total_tokens, 0);
    }

    #[test]
    fn pricing_thresholds_apply_to_each_request_not_daily_buckets() {
        let scope = UsageScope::from_paths([PathBuf::from("/work/repo")]);
        let files = [cached(vec![
            test_event(Provider::Codex, "one", "2026-09-03", "/work/repo", 200_000),
            test_event(
                Provider::Codex,
                "two",
                "2026-09-03",
                "/work/repo/feature",
                200_000,
            ),
        ])];
        let snapshot = aggregate(&files, AppStats::default(), &scope, "2026-08-05");
        assert!((snapshot.estimated_cost_usd.unwrap() - 0.16).abs() < 0.000_001);
    }

    #[test]
    fn a_day_says_what_it_cost_so_a_week_can_be_told_from_the_whole_range() {
        let scope = UsageScope::from_paths([PathBuf::from("/work/repo")]);
        let files = [cached(vec![
            test_event(Provider::Codex, "one", "2026-09-02", "/work/repo", 200_000),
            test_event(Provider::Codex, "two", "2026-09-03", "/work/repo", 200_000),
            test_event(Provider::Codex, "three", "2026-09-03", "/work/repo", 200_000),
        ])];
        let snapshot = aggregate(&files, AppStats::default(), &scope, "2026-08-05");
        let costs: Vec<f64> = snapshot.daily.iter().map(|day| day.estimated_cost_usd.unwrap()).collect();
        assert_eq!(costs.len(), 2);
        assert!((costs[0] - 0.08).abs() < 0.000_001 && (costs[1] - 0.16).abs() < 0.000_001, "{costs:?}");
    }

    #[test]
    fn discovers_system_shared_and_account_codex_histories() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let store = root.path().join("store");
        let predecessor = root.path().join("predecessor");
        let paths = [
            home.join(".claude/projects/project.jsonl"),
            home.join(".claude/transcripts/transcript.jsonl"),
            home.join(".codex/sessions/system.jsonl"),
            store.join("codex/sessions/shared.jsonl"),
            store.join("codex-accounts/current/home/sessions/account.jsonl"),
            predecessor.join("codex-runtime-home/home/sessions/shared.jsonl"),
            predecessor.join("codex-accounts/existing/home/sessions/account.jsonl"),
        ];
        for path in paths {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            File::create(path).unwrap();
        }

        let sources = discover_sources_at(&home, &store, Some(&predecessor)).unwrap();
        assert_eq!(sources.len(), 7);
        assert_eq!(
            sources
                .iter()
                .filter(|(_, provider)| *provider == Provider::Claude)
                .count(),
            2
        );
        assert_eq!(
            sources
                .iter()
                .filter(|(_, provider)| *provider == Provider::Codex)
                .count(),
            5
        );
    }

    #[test]
    fn transcript_paths_use_string_lexical_order() {
        let root = tempfile::tempdir().unwrap();
        let projects = root.path().join(".claude/projects");
        let parent = projects.join("session.jsonl");
        let child = projects.join("session/subagents/agent.jsonl");
        fs::create_dir_all(child.parent().unwrap()).unwrap();
        File::create(&parent).unwrap();
        File::create(&child).unwrap();

        let sources = discover_sources_at(root.path(), root.path(), None).unwrap();
        assert_eq!(sources[0].0, crate::paths::canonicalize(parent).unwrap());
        assert_eq!(sources[1].0, crate::paths::canonicalize(child).unwrap());
    }

    #[test]
    fn claude_sidechain_turns_share_the_parent_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.jsonl");
        let mut file = File::create(&path).unwrap();
        for (message, sidechain) in [("parent", false), ("child", true)] {
            writeln!(file, "{}", serde_json::json!({
                "type": "assistant", "sessionId": "shared", "timestamp": "2026-09-03T10:00:00Z",
                "cwd": "/work/repo", "isSidechain": sidechain, "agentId": "worker",
                "requestId": message, "message": { "id": message, "model": "claude-opus-5", "usage": {
                    "input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0
                }}
            })).unwrap();
        }
        let scope = UsageScope::from_paths([PathBuf::from("/work/repo")]);
        let snapshot = aggregate(
            &[CachedFile {
                events: parse_claude(&path, &HashSet::new()).unwrap(),
                path,
                provider: Provider::Claude,
                modified_nanos: 1,
                size: 1,
            }],
            AppStats::default(),
            &scope,
            "2026-08-05",
        );
        assert_eq!(snapshot.providers[0].sessions, 1);
        assert_eq!(snapshot.providers[0].activity_count, 2);
    }

    #[test]
    fn claude_repeated_stream_rows_count_the_largest_usage_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        let mut file = File::create(&path).unwrap();
        for (index, output) in [4, 9].into_iter().enumerate() {
            writeln!(file, "{}", serde_json::json!({
                "type": "assistant", "sessionId": "s1", "timestamp": format!("2026-09-0{}T10:00:00Z", index + 2), "cwd": format!("/code/raccoon/{index}"),
                "requestId": "r1", "message": { "id": "m1", "model": "claude-opus-5", "usage": {
                    "input_tokens": 2, "output_tokens": output, "cache_read_input_tokens": 20, "cache_creation_input_tokens": 3
                }}
            })).unwrap();
        }
        let events = parse_claude(&path, &HashSet::new()).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].total_tokens, 34);
        assert_eq!(events[0].day, "2026-09-02");
        assert_eq!(events[0].cwd.as_deref(), Some("/code/raccoon/0"));
    }

    #[test]
    fn a_turn_that_opens_by_repeating_the_last_total_counts_nothing_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        let reading = |at: &str, total: (u64, u64, u64), last: (u64, u64, u64)| serde_json::json!({
            "timestamp": at, "type": "event_msg", "payload": {"type": "token_count", "info": {
                "total_token_usage": {"input_tokens": total.0, "cached_input_tokens": total.1, "output_tokens": total.2},
                "last_token_usage": {"input_tokens": last.0, "cached_input_tokens": last.1, "output_tokens": last.2}}}
        }).to_string();
        let turn = serde_json::json!({"type": "turn_context", "payload": {"model": "gpt-5.6-sol"}}).to_string();
        let lines = [
            turn.clone(),
            reading("2026-11-11T10:00:00Z", (1000, 800, 50), (1000, 800, 50)),
            turn,
            // The refresh a turn opens with: the last total again, at a new time.
            reading("2026-11-11T10:05:00Z", (1000, 800, 50), (1000, 800, 50)),
            reading("2026-11-11T10:05:09Z", (2200, 1700, 90), (1200, 900, 40)),
        ];
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        let events = parse_codex(&path).unwrap();
        assert_eq!(events.len(), 2, "{events:?}");
        let sum = |field: fn(&UsageEvent) -> u64| events.iter().map(field).sum::<u64>();
        assert_eq!((sum(|e| e.new_input_tokens + e.cache_read_tokens), sum(|e| e.cache_read_tokens), sum(|e| e.output_tokens)), (2200, 1700, 90));
        assert!(events.iter().all(|e| !e.unpriced));
    }

    #[test]
    fn a_turn_whose_codex_counter_starts_again_keeps_its_first_request() {
        // Recorded: each turn's `total_token_usage` starts again, and the
        // second turn's first total (18339) is still above the first's (18282).
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/codex/fixtures/rollout.jsonl");
        let events = parse_codex(&path).unwrap();
        let sum = |field: fn(&UsageEvent) -> u64| events.iter().map(field).sum::<u64>();
        assert_eq!(events.len(), 7, "one event per request");
        assert_eq!(sum(|e| e.new_input_tokens + e.cache_read_tokens), 130_454);
        assert_eq!(sum(|e| e.cache_read_tokens), 113_536);
        assert_eq!(sum(|e| e.output_tokens), 563);
        assert!(events.iter().all(|e| !e.unpriced), "each delta is its request's own `last`");
    }

    #[test]
    fn codex_uses_last_usage_and_keeps_reasoning_inside_output_total() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        let mut file = File::create(&path).unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({"type":"session_meta","payload":{"id":"c1","cwd":"/code/raccoon"}})
        )
        .unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({"type":"turn_context","payload":{"model":"gpt-5.6-sol"}})
        )
        .unwrap();
        writeln!(file, "{}", serde_json::json!({
            "timestamp":"2026-09-03T10:00:00Z", "type":"event_msg", "payload":{"type":"token_count","info":{
                "total_token_usage":{"input_tokens":100,"cached_input_tokens":80,"output_tokens":25,"reasoning_output_tokens":10,"total_tokens":125},
                "last_token_usage":{"input_tokens":100,"cached_input_tokens":80,"output_tokens":25,"reasoning_output_tokens":10,"total_tokens":125}
            }}
        })).unwrap();
        let events = parse_codex(&path).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].new_input_tokens, 20);
        assert_eq!(events[0].cache_tokens, 80);
        assert_eq!(events[0].output_tokens, 25);
        assert_eq!(events[0].reasoning_tokens, 10);
        assert_eq!(events[0].total_tokens, 125);
    }

    #[test]
    fn copied_provider_events_are_deduplicated_across_files() {
        let event = UsageEvent {
            provider: Provider::Codex,
            session_id: "one".into(),
            timestamp: "2026-09-03T10:00:00Z".into(),
            timestamp_ms: 1,
            day: "2026-09-03".into(),
            model: Some("gpt-5.6-sol".into()),
            cwd: Some("/code/raccoon".into()),
            project: "code/raccoon".into(),
            event_key: Some("same".into()),
            new_input_tokens: 20,
            output_tokens: 5,
            cache_read_tokens: 80,
            cache_write_tokens: 0,
            cache_write_hour_tokens: 0,
            unpriced: false,
            cache_tokens: 80,
            reasoning_tokens: 2,
            total_tokens: 105,
        };
        let file = |name: &str| CachedFile {
            path: name.into(),
            provider: Provider::Codex,
            modified_nanos: 1,
            size: 1,
            events: vec![event.clone()],
        };
        let scope = UsageScope::from_paths([PathBuf::from("/code/raccoon")]);
        let snapshot = aggregate(
            &[file("a"), file("b")],
            AppStats::default(),
            &scope,
            "2026-08-05",
        );
        assert_eq!(snapshot.total_tokens, 105);
        assert_eq!(snapshot.providers[1].sessions, 1);
    }
    #[test]
    fn unchanged_projections_are_reaggregated_at_local_day_rollover() {
        let scope = UsageScope::from_paths([PathBuf::from("/work/repo")]);
        let files = [cached(vec![test_event(
            Provider::Codex,
            "boundary",
            "2026-08-05",
            "/work/repo",
            100,
        )])];
        let before = chrono::TimeZone::with_ymd_and_hms(&Local, 2026, 9, 3, 12, 0, 0)
            .single()
            .unwrap();
        let after = before + chrono::Duration::days(1);
        let first = aggregate(
            &files,
            AppStats::default(),
            &scope,
            &overview_cutoff(before),
        );
        let next = aggregate(&files, AppStats::default(), &scope, &overview_cutoff(after));
        assert_eq!(first.total_tokens, 100);
        assert_eq!(next.total_tokens, 0);
        assert_eq!(next.active_days, 0);
    }

    #[test]
    fn source_failures_are_not_confirmed_removals() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        assert!(optional_directory(&missing).unwrap().is_none());
        let blocked = dir.path().join("not-a-directory");
        fs::write(&blocked, b"blocked").unwrap();
        assert!(optional_directory(&blocked).is_err());
        let transcript = dir.path().join("invalid-utf8.jsonl");
        fs::write(&transcript, [0xff, 0xfe, b'\n']).unwrap();
        assert!(parse_claude(&transcript, &HashSet::new()).is_err());
        assert!(parse_codex(&transcript).is_err());
        assert!(scan_snapshot_with(
            dir.path(),
            || Err(anyhow::anyhow!("discovery failed")),
            || Ok((AppStats::default(), UsageScope::default()))
        )
        .is_err());
        assert!(scan_snapshot_with(
            dir.path(),
            || Ok(vec![(transcript, Provider::Claude)]),
            || Ok((AppStats::default(), UsageScope::default()))
        )
        .is_err());
        assert!(!dir.path().join(CACHE_FILE).exists());
    }

    #[test]
    fn app_read_failure_does_not_publish_a_scan_cache_and_removal_preserves_accounting() {
        let dir = tempfile::tempdir().unwrap();
        let transcript = dir.path().join("claude.jsonl");
        fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("src/stats/fixtures/parity/claude.jsonl"),
            &transcript,
        )
        .unwrap();
        let sources = || Ok(vec![(transcript.clone(), Provider::Claude)]);
        assert!(
            scan_snapshot_with(dir.path(), sources, || Err(anyhow::anyhow!(
                "app read failed"
            )))
            .is_err()
        );
        assert!(!dir.path().join(CACHE_FILE).exists());
        scan_snapshot_with(dir.path(), sources, || {
            Ok((AppStats::default(), UsageScope::default()))
        })
        .unwrap();
        let before: ScanCache = crate::store::read_json(&dir.path().join(CACHE_FILE))
            .unwrap()
            .unwrap();
        assert_eq!(before.files.len(), 1);
        fs::remove_file(transcript).unwrap();
        scan_snapshot_with(
            dir.path(),
            || Ok(vec![]),
            || Ok((AppStats::default(), UsageScope::default())),
        )
        .unwrap();
        let after: ScanCache = crate::store::read_json(&dir.path().join(CACHE_FILE))
            .unwrap()
            .unwrap();
        assert_eq!(after.files.len(), 1);
        assert_eq!(after.files[0].events.len(), before.files[0].events.len());
    }

    #[test]
    fn incremental_scan_skips_unchanged_cache_write_and_rolls_up_old_events() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("store");
        fs::create_dir(&store).unwrap();
        let transcript = dir.path().join("claude.jsonl");
        let today = Local::now().to_rfc3339();
        let old = (Local::now() - chrono::Duration::days(60)).to_rfc3339();
        let row = |ts: &str, id: &str, out: u64| {
            serde_json::json!({
                "type": "assistant",
                "sessionId": "s-inc",
                "timestamp": ts,
                "cwd": "/work/repo",
                "requestId": id,
                "message": {
                    "id": id,
                    "model": "claude-opus-5",
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": out,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0
                    }
                }
            })
            .to_string()
        };
        fs::write(&transcript, format!("{}\n{}\n", row(&old, "old-1", 5), row(&today, "r1", 20))).unwrap();
        let sources = || Ok(vec![(transcript.clone(), Provider::Claude)]);
        let inputs = || Ok((AppStats::default(), UsageScope::from_paths(["/work/repo".into()])));

        let snap1 = scan_snapshot_with(&store, sources, inputs).unwrap();
        assert_eq!(snap1.total_tokens, 30);
        let cache_path = store.join(CACHE_FILE);
        let cache1: ScanCache = crate::store::read_json(&cache_path).unwrap().unwrap();
        // Old event (>30 days) was rolled up into archived_daily, not retained in file.events.
        assert_eq!(cache1.files[0].events.len(), 1);
        assert_eq!(cache1.archived_daily.len(), 1);
        assert_eq!(cache1.archived_daily[0].total_tokens, 15);
        assert!(cache1.file_cursors[&cursor_key(&transcript)].byte_offset > 0);

        // Unchanged second scan must skip rewriting stats-usage-cache.json.
        let mtime_before = fs::metadata(&cache_path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let snap2 = scan_snapshot_with(&store, sources, inputs).unwrap();
        assert_eq!(snap2.total_tokens, 30);
        let mtime_after = fs::metadata(&cache_path).unwrap().modified().unwrap();
        assert_eq!(mtime_before, mtime_after, "unchanged scan must not rewrite cache file");

        // Appending a new line incrementally updates from byte_offset without re-reading byte 0.
        let mut f = fs::OpenOptions::new().append(true).open(&transcript).unwrap();
        writeln!(f, "{}", row(&today, "r2", 40)).unwrap();
        drop(f);
        let snap3 = scan_snapshot_with(&store, sources, inputs).unwrap();
        assert_eq!(snap3.total_tokens, 80);
    }

    fn local_rfc3339(year: i32, month: u32, day: u32, hour: u32, min: u32, sec: u32) -> String {
        use chrono::TimeZone;
        Local
            .with_ymd_and_hms(year, month, day, hour, min, sec)
            .earliest()
            .expect("valid local datetime")
            .to_rfc3339()
    }

    fn claude_row(ts: &str, uuid: &str, msg_id: &str, req_id: &str, input: u64, output: u64, tier: Option<&str>) -> String {
        let mut usage = serde_json::json!({
            "input_tokens": input,
            "output_tokens": output,
            "cache_read_input_tokens": 200,
            "cache_creation_input_tokens": 50
        });
        if let Some(tier) = tier {
            usage["service_tier"] = serde_json::json!(tier);
        }
        serde_json::json!({
            "type": "assistant",
            "uuid": uuid,
            "sessionId": "s-cost",
            "timestamp": ts,
            "cwd": "/work/repo",
            "requestId": req_id,
            "message": {
                "id": msg_id,
                "model": "claude-sonnet-4-6",
                "usage": usage
            }
        })
        .to_string()
    }

    fn assert_cost_close(actual: f64, expected: f64, label: &str) {
        assert!(
            (actual - expected).abs() < 1e-9,
            "{label}: incremental {actual:.12} != fresh {expected:.12}"
        );
    }

    #[test]
    fn claude_cost_on_matches_fresh_parse_across_appends_dedup_multiday_partial_and_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude-inc.jsonl");
        let empty = HashSet::new();
        let day1 = "2026-11-20";
        let day2 = "2026-11-21";
        let ts1_a = local_rfc3339(2026, 11, 20, 23, 50, 0);
        let ts1_b = local_rfc3339(2026, 11, 20, 23, 58, 0);
        let ts2_a = local_rfc3339(2026, 11, 21, 0, 2, 0);
        let ts2_b = local_rfc3339(2026, 11, 21, 0, 10, 0);

        let check_both_days = |skip: &HashSet<String>, label: &str| {
            for day in [day1, day2, "2026-11-19"] {
                let inc = claude_cost_on(&path, skip, day).unwrap();
                let fresh = cost_on(parse_claude(&path, skip).unwrap(), day);
                assert_cost_close(inc, fresh, &format!("{label} ({day})"));
            }
        };

        // Initial write: two requests on day1, with chunk 1 of m-dedup.
        let r1 = claude_row(&ts1_a, "u1", "m1", "req1", 1_000, 100, None);
        let r_dedup_1 = claude_row(&ts1_b, "u2", "m-dedup", "req-dedup", 2_000, 40, None);
        fs::write(&path, format!("{r1}\n{r_dedup_1}\n")).unwrap();
        check_both_days(&empty, "initial");
        assert!(claude_cost_on(&path, &empty, day1).unwrap() > 0.0);
        assert_eq!(claude_cost_on(&path, &empty, day2).unwrap(), 0.0);
        let off1 = cost_cache_offset(&path, CostKind::Claude { filtered: false }).unwrap();
        assert_eq!(off1 as usize, r1.len() + 1 + r_dedup_1.len() + 1);

        // Append duplicate chunk of m-dedup with higher output and day2 timestamp:
        // must update day1's event cost (not day2), plus add a genuine day2 event.
        let r_dedup_2 = claude_row(&ts2_a, "u3", "m-dedup", "req-dedup", 2_000, 400, None);
        let r2 = claude_row(&ts2_b, "u4", "m2", "req2", 3_000, 250, None);
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "{r_dedup_2}").unwrap();
            writeln!(f, "{r2}").unwrap();
        }
        check_both_days(&empty, "after dedup + midnight append");
        assert!(claude_cost_on(&path, &empty, day2).unwrap() > 0.0);

        // Partial trailing line written in two chunks: offset must wait until `\n`.
        let r3 = claude_row(&ts2_b, "u5", "m3", "req3", 1_500, 300, None);
        let split_at = r3.len() / 2;
        let off_before_partial = cost_cache_offset(&path, CostKind::Claude { filtered: false }).unwrap();
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(&r3.as_bytes()[..split_at]).unwrap();
        }
        check_both_days(&empty, "mid-partial-line");
        assert_eq!(cost_cache_offset(&path, CostKind::Claude { filtered: false }).unwrap(), off_before_partial, "offset must not pass partial line");

        // Finish writing the line WITHOUT trailing `\n`: still exact, offset still waits.
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(&r3.as_bytes()[split_at..]).unwrap();
        }
        check_both_days(&empty, "complete-line-without-newline");
        assert_eq!(cost_cache_offset(&path, CostKind::Claude { filtered: false }).unwrap(), off_before_partial);

        // Now append `\n`: commits once, never double-counts.
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(b"\n").unwrap();
        }
        check_both_days(&empty, "after-newline-commit");
        assert_eq!(cost_cache_offset(&path, CostKind::Claude { filtered: false }).unwrap(), off_before_partial + r3.len() as u64 + 1);

        // Dedup chunk flipping an earlier event to unpriced (`service_tier: "priority"`).
        let r_unpriced = claude_row(&ts2_b, "u6", "m3", "req3", 1_500, 300, Some("priority"));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "{r_unpriced}").unwrap();
        }
        check_both_days(&empty, "after-unpriced-dedup");

        // Skip-set filtering: filtered vs unfiltered vs changed skip set.
        let skip_u1: HashSet<String> = ["u1".to_string()].into_iter().collect();
        let skip_u1_u4: HashSet<String> = ["u1".to_string(), "u4".to_string()].into_iter().collect();
        check_both_days(&skip_u1, "skip-u1");
        check_both_days(&skip_u1_u4, "skip-u1-u4");
        check_both_days(&empty, "unfiltered-again");

        // Truncation (shorter file): must reset offset and match byte-0 parse.
        let short = format!("{r2}\n");
        fs::write(&path, &short).unwrap();
        check_both_days(&empty, "after-truncation");
        assert_eq!(cost_cache_offset(&path, CostKind::Claude { filtered: false }).unwrap(), short.len() as u64);

        // Atomic replacement via rename (same prefix, different tail, another file).
        let pad = format!("{}\n", serde_json::json!({"type": "user", "text": "x".repeat(1200)}));
        let v1 = format!("{pad}{r1}\n");
        fs::write(&path, &v1).unwrap();
        check_both_days(&empty, "before-atomic-replace");
        let tmp_path = dir.path().join("claude-inc.tmp");
        let v2 = format!("{pad}{r2}\n{r3}\n");
        fs::write(&tmp_path, &v2).unwrap();
        fs::rename(&tmp_path, &path).unwrap();
        check_both_days(&empty, "after-atomic-replace");

        // Invalid UTF-8 complete line returns Err, matching `parse_claude`.
        let bad = dir.path().join("claude-bad-utf8.jsonl");
        fs::write(&bad, [0xff, 0xfe, b'\n']).unwrap();
        assert!(claude_cost_on(&bad, &empty, day1).is_err());
    }

    #[test]
    fn codex_cost_on_matches_fresh_parse_across_appends_deltas_multiday_partial_and_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("codex-inc.jsonl");
        let day1 = "2026-11-20";
        let day2 = "2026-11-21";
        let ts1_a = local_rfc3339(2026, 11, 20, 23, 52, 0);
        let ts1_b = local_rfc3339(2026, 11, 20, 23, 59, 0);
        let ts2_a = local_rfc3339(2026, 11, 21, 0, 1, 0);
        let ts2_b = local_rfc3339(2026, 11, 21, 0, 8, 0);

        let meta = serde_json::json!({"type": "session_meta", "payload": {"id": "c-inc", "cwd": "/work/repo"}}).to_string();
        let turn = serde_json::json!({"type": "turn_context", "payload": {"model": "gpt-5.6-sol"}}).to_string();
        let reading = |at: &str, total: (u64, u64, u64), last: (u64, u64, u64)| {
            serde_json::json!({
                "timestamp": at,
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {"input_tokens": total.0, "cached_input_tokens": total.1, "output_tokens": total.2},
                        "last_token_usage": {"input_tokens": last.0, "cached_input_tokens": last.1, "output_tokens": last.2}
                    }
                }
            })
            .to_string()
        };

        let check_both_days = |label: &str| {
            for day in [day1, day2, "2026-11-19"] {
                let inc = codex_cost_on(&path, day).unwrap();
                let fresh = cost_on(parse_codex(&path).unwrap(), day);
                assert_cost_close(inc, fresh, &format!("{label} ({day})"));
            }
        };

        // Turn 1 on day1 with two monotonic cumulative readings.
        let r1 = reading(&ts1_a, (1_000, 400, 50), (1_000, 400, 50));
        let r2 = reading(&ts1_b, (2_500, 1_400, 120), (1_500, 1_000, 70));
        fs::write(&path, format!("{meta}\n{turn}\n{r1}\n{r2}\n")).unwrap();
        check_both_days("initial");
        assert!(codex_cost_on(&path, day1).unwrap() > 0.0);
        assert_eq!(codex_cost_on(&path, day2).unwrap(), 0.0);

        // Turn 2 crossing midnight: opens by repeating previous total (0 cost), then new delta, plus replayed r2.
        let r_repeat = reading(&ts2_a, (2_500, 1_400, 120), (1_500, 1_000, 70));
        let r3 = reading(&ts2_a, (4_500, 3_000, 220), (2_000, 1_600, 100));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "{turn}").unwrap();
            writeln!(f, "{r_repeat}").unwrap();
            writeln!(f, "{r3}").unwrap();
            writeln!(f, "{r2}").unwrap();
        }
        check_both_days("after-midnight-and-replay");
        assert!(codex_cost_on(&path, day2).unwrap() > 0.0);

        // Turn 3 with restarted counter split across a partial trailing line write.
        let r4 = reading(&ts2_b, (5_000, 3_500, 200), (5_000, 3_500, 200));
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "{turn}").unwrap();
        }
        check_both_days("after-turn-context");
        let off_before_partial = cost_cache_offset(&path, CostKind::Codex).unwrap();
        let split_at = r4.len() / 2;
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(&r4.as_bytes()[..split_at]).unwrap();
        }
        check_both_days("mid-partial-line");
        assert_eq!(cost_cache_offset(&path, CostKind::Codex).unwrap(), off_before_partial);

        // Finish writing r4 without `\n`, then add `\n`.
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(&r4.as_bytes()[split_at..]).unwrap();
        }
        check_both_days("complete-without-newline");
        assert_eq!(cost_cache_offset(&path, CostKind::Codex).unwrap(), off_before_partial);
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(b"\n").unwrap();
        }
        check_both_days("after-newline");
        assert_eq!(cost_cache_offset(&path, CostKind::Codex).unwrap(), off_before_partial + r4.len() as u64 + 1);

        // Truncation resets cleanly.
        fs::write(&path, format!("{meta}\n{turn}\n{r1}\n")).unwrap();
        check_both_days("after-truncation");
    }

    #[test]
    fn incremental_cost_on_does_not_reread_earlier_bytes_on_warm_or_append_calls() {
        use std::io::Seek;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("no-reread.jsonl");
        let empty = HashSet::new();
        let day = "2026-11-20";
        let ts = local_rfc3339(2026, 11, 20, 12, 0, 0);

        // Header > COST_HEAD (1024 bytes) so the first usage line sits strictly past the head check.
        let header = format!("{}\n", serde_json::json!({"type": "user", "text": "a".repeat(1500)}));
        let row1 = claude_row(&ts, "u1", "m1", "req1", 1000, 100, None);
        let initial = format!("{header}{row1}\n");
        fs::write(&path, &initial).unwrap();

        let cost1 = claude_cost_on(&path, &empty, day).unwrap();
        assert!(cost1 > 0.0);
        assert_eq!(cost_cache_offset(&path, CostKind::Claude { filtered: false }).unwrap(), initial.len() as u64);

        // Mutate bytes strictly between COST_HEAD and offset with the exact same byte length
        // (preserving inode, file length, and first 1024 bytes). If `claude_cost_on` re-read
        // from byte 0, the corrupted JSON at `header.len()` would drop `cost1` to 0.
        {
            let mut f = fs::OpenOptions::new().write(true).open(&path).unwrap();
            f.seek(SeekFrom::Start(header.len() as u64)).unwrap();
            f.write_all(&vec![b' '; row1.len()]).unwrap();
        }

        // Warm unchanged call must NOT re-read earlier bytes.
        assert_cost_close(claude_cost_on(&path, &empty, day).unwrap(), cost1, "warm no-reread");

        // Incremental append must ONLY parse the newly appended line and add its cost.
        let row2 = claude_row(&ts, "u2", "m2", "req2", 2000, 200, None);
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "{row2}").unwrap();
        }
        let expected_row2 = cost_on(
            {
                let mut p = ClaudeParser::new(&path);
                p.line(&row2, &empty);
                p.events
            },
            day,
        );
        assert_cost_close(
            claude_cost_on(&path, &empty, day).unwrap(),
            cost1 + expected_row2,
            "append no-reread",
        );
    }
}
