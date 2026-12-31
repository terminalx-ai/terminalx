//! Session PR identities, independent of the session index and checkout lifetime.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Scope {
    Local { cwd: String },
    Cloud { workspace: String, repo: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Association {
    pub url: String,
    pub number: u64,
    pub head: String,
    pub scope: Scope,
    /// Chosen by hand with "Link pull request…" (PRO-294), rather than
    /// recorded from this session's own creation. Only such a link can be
    /// unlinked; it does not make the PR this session's branch PR.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub linked: bool,
}

/// A canonical URL is both repository identity and PR identity (numbers alone aren't).
pub fn identity(raw: &str) -> Result<String> {
    let url = url::Url::parse(raw)?;
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    if url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some()
        || parts.len() != 4 || parts[2] != "pull" || parts[3].parse::<u64>().ok().filter(|n| *n > 0).is_none()
        || parts[..2].iter().any(|s| s.is_empty()) || url.query().is_some() || url.fragment().is_some() {
        bail!("Expected an HTTPS pull request URL (owner/repository/pull/number)");
    }
    Ok(format!("{}/{}/{}/pull/{}", url.origin().ascii_serialization(), parts[0].to_ascii_lowercase(), parts[1].to_ascii_lowercase(), parts[3].parse::<u64>()?))
}

/// The canonical form of a GitLab merge request URL
/// (`group/(subgroup/)*project/-/merge_requests/number`), for a project whose
/// merge requests are on GitLab only: [`identity`] accepts GitHub's alone.
pub fn gitlab_identity(raw: &str) -> Result<String> {
    let url = url::Url::parse(raw)?;
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    merge_request_identity(&url, &parts).ok_or_else(|| anyhow::anyhow!("Invalid merge request URL"))
}

fn merge_request_identity(url: &url::Url, parts: &[&str]) -> Option<String> {
    let [project @ .., "-", "merge_requests", number] = parts else { return None; };
    let number = Some(*number).filter(|n| n.bytes().all(|b| b.is_ascii_digit()))?.parse::<u64>().ok().filter(|n| *n > 0)?;
    if url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some()
        || project.len() < 2 || project.iter().any(|s| s.is_empty() || *s == "-") || url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let project: Vec<_> = project.iter().map(|s| s.to_ascii_lowercase()).collect();
    Some(format!("{}/{}/-/merge_requests/{number}", url.origin().ascii_serialization(), project.join("/")))
}

type Associations = BTreeMap<String, BTreeMap<String, Association>>;
type Withdrawals = BTreeMap<String, BTreeSet<String>>;

const MAX_CACHED_PATHS: usize = 64;

/// `FileStamp`-validated in-process cache for small JSON stores so repeated
/// refreshes avoid re-reading and re-parsing unchanged files on disk while
/// immediately invalidating on external edits, replacements, or deletions.
struct JsonFileCache<T> {
    entries: Mutex<HashMap<PathBuf, (crate::store::FileStamp, Arc<T>)>>,
}

impl<T> JsonFileCache<T> {
    fn new() -> Self {
        Self { entries: Mutex::new(HashMap::new()) }
    }

    fn read_cached(&self, path: &Path) -> Result<Option<Arc<T>>>
    where
        T: serde::de::DeserializeOwned,
    {
        let Some(stamp) = crate::store::file_stamp(path)? else {
            self.invalidate(path);
            return Ok(None);
        };
        {
            let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((cached_stamp, cached)) = entries.get(path) {
                if *cached_stamp == stamp {
                    return Ok(Some(Arc::clone(cached)));
                }
            }
        }
        let parsed: Option<T> = match crate::store::read_json(path) {
            Ok(value) => value,
            Err(error) => {
                self.invalidate(path);
                return Err(error);
            }
        };
        let Some(value) = parsed else {
            self.invalidate(path);
            return Ok(None);
        };
        let arc = Arc::new(value);
        if crate::store::file_stamp(path).ok().flatten() == Some(stamp) {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if entries.len() >= MAX_CACHED_PATHS && !entries.contains_key(path) {
                entries.clear();
            }
            entries.insert(path.to_path_buf(), (stamp, Arc::clone(&arc)));
        }
        Ok(Some(arc))
    }

    fn store_written(&self, path: &Path, value: Arc<T>) {
        match crate::store::file_stamp(path) {
            Ok(Some(stamp)) => {
                let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
                if entries.len() >= MAX_CACHED_PATHS && !entries.contains_key(path) {
                    entries.clear();
                }
                entries.insert(path.to_path_buf(), (stamp, value));
            }
            Ok(None) | Err(_) => self.invalidate(path),
        }
    }

    fn invalidate(&self, path: &Path) {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).remove(path);
    }
}

static ASSOCIATIONS_CACHE: LazyLock<JsonFileCache<Associations>> = LazyLock::new(JsonFileCache::new);
static JOURNAL_INDEX_CACHE: LazyLock<JsonFileCache<JournalIndex>> = LazyLock::new(JsonFileCache::new);

fn withdrawals_path(path: &Path) -> std::path::PathBuf {
    path.with_file_name("session-pr-withdrawals.json")
}

fn admission_path(path: &Path) -> std::path::PathBuf {
    path.with_extension("admission.lock")
}

fn transaction<T>(path: &Path, change: impl FnOnce() -> Result<T>) -> Result<T> {
    // The desktop and local runtime share this cache. Protect the registry and
    // its checkpoints with one stable OS lock, including explicit PR recordings.
    crate::store::transaction::run_with_readers(
        &path.with_extension("lock"),
        &admission_path(path),
        Duration::from_secs(30),
        change,
    )
}

/// Shared OS lock for read-only queries so concurrent readers do not serialize.
fn read_transaction<T>(path: &Path, read: impl FnOnce() -> Result<T>) -> Result<T> {
    let _lock = crate::store::transaction::read_lock(
        &path.with_extension("lock"),
        &admission_path(path),
        Duration::from_secs(30),
    )?;
    read()
}

fn update(path: &Path, session: &str, additions: Vec<Association>) -> Result<Vec<Association>> {
    update_with(path, session, additions, identity)
}

/// `canonical` names what an addition's URL must be: [`identity`] for GitHub,
/// [`gitlab_identity`] for a GitLab project.
fn update_with(path: &Path, session: &str, additions: Vec<Association>, canonical: fn(&str) -> Result<String>) -> Result<Vec<Association>> {
    if session.is_empty() { bail!("A session is required to associate a pull request"); }
    transaction(path, || {
        let mut all = ASSOCIATIONS_CACHE.read_cached(path)?.unwrap_or_else(|| Arc::new(Associations::new()));
        if !additions.is_empty() && needs_merge(&all, session, &additions, canonical)? {
            let changed = merge(Arc::make_mut(&mut all), session, additions, canonical)?;
            if changed {
                crate::store::write_json(path, &*all)?;
                ASSOCIATIONS_CACHE.store_written(path, Arc::clone(&all));
            }
        }
        Ok(all.get(session).into_iter().flat_map(|entries| entries.values().cloned()).collect())
    })
}

fn needs_merge(all: &Associations, session: &str, additions: &[Association], canonical: fn(&str) -> Result<String>) -> Result<bool> {
    let saved = all.get(session);
    for entry in additions {
        let url = canonical(&entry.url)?;
        if url.rsplit('/').next().and_then(|n| n.parse::<u64>().ok()) != Some(entry.number) {
            bail!("Pull request number does not match its URL");
        }
        match saved.and_then(|rows| rows.get(&url)) {
            None => return Ok(true),
            Some(existing) => {
                if matches!((&existing.scope, &entry.scope),
                    (Scope::Cloud { workspace: old, repo: old_repo }, Scope::Cloud { workspace, repo })
                    if old == workspace && !repo.is_empty() && old_repo != repo)
                {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

fn merge(all: &mut Associations, session: &str, additions: Vec<Association>, canonical: fn(&str) -> Result<String>) -> Result<bool> {
    let saved = all.entry(session.to_string()).or_default();
    let mut changed = false;
    for mut entry in additions {
        entry.url = canonical(&entry.url)?;
        if entry.url.rsplit('/').next().and_then(|n| n.parse::<u64>().ok()) != Some(entry.number) {
            bail!("Pull request number does not match its URL");
        }
        // Keep the original transport locator: pipeline migration may name the
        // project root whereas the panel already knows the live workspace.
        match saved.entry(entry.url.clone()) {
            std::collections::btree_map::Entry::Vacant(slot) => { slot.insert(entry); changed = true; }
            std::collections::btree_map::Entry::Occupied(mut slot) => {
                // The runtime can resolve a previously unavailable or moved
                // repository. Refresh only a locator within the same workspace.
                if matches!((&slot.get().scope, &entry.scope),
                    (Scope::Cloud { workspace: old, repo: old_repo }, Scope::Cloud { workspace, repo })
                    if old == workspace && !repo.is_empty() && old_repo != repo) {
                    slot.get_mut().scope = entry.scope;
                    changed = true;
                }
            }
        }
    }
    Ok(changed)
}

pub fn record_local(session: &str, cwd: &Path, url: &str, head: &str) -> Result<()> {
    update(&registry()?, session, vec![local_association(cwd, url, head)?])?;
    Ok(())
}

/// [`record_local`] for a merge request created in a GitLab project.
pub fn record_local_gitlab(session: &str, cwd: &Path, url: &str, head: &str) -> Result<()> {
    update_with(&registry()?, session, vec![gitlab_association(cwd, url, head)?], gitlab_identity)?;
    Ok(())
}

fn gitlab_association(cwd: &Path, url: &str, head: &str) -> Result<Association> {
    let url = gitlab_identity(url)?;
    let number = url.rsplit('/').next().unwrap().parse()?;
    Ok(Association { url, number, head: head.into(), scope: Scope::Local { cwd: cwd.to_string_lossy().into_owned() }, linked: false })
}

/// Older desktops use Create to attach a PR they find already open. Preserve
/// that convenience as a removable link and respect any recorded withdrawal.
pub fn reconcile_existing(session: &str, cwd: &Path, url: &str, head: &str) -> Result<bool> {
    let mut entry = local_association(cwd, url, head)?;
    entry.linked = true;
    let path = registry()?;
    transaction(&path, || {
        let mut all = ASSOCIATIONS_CACHE.read_cached(&path)?.unwrap_or_else(|| Arc::new(Associations::new()));
        if all.get(session).is_some_and(|rows| rows.contains_key(&entry.url)) {
            return Ok(true);
        }
        let live = live_sessions()?;
        if assigned_elsewhere(&all, session, &entry.url, &|id| live.contains(id)) {
            return Ok(false);
        }
        let withdrawals: Withdrawals = crate::store::read_json(&withdrawals_path(&path))?.unwrap_or_default();
        if withdrawals.get(session).is_some_and(|urls| urls.contains(&entry.url)) {
            return Ok(false);
        }
        if merge(Arc::make_mut(&mut all), session, vec![entry], identity)? {
            crate::store::write_json(&path, &*all)?;
            ASSOCIATIONS_CACHE.store_written(&path, all);
        }
        Ok(true)
    })
}

fn local_association(cwd: &Path, url: &str, head: &str) -> Result<Association> {
    let url = identity(url)?;
    let number = url.rsplit('/').next().unwrap().parse()?;
    Ok(Association {
        url, number, head: head.into(), scope: Scope::Local { cwd: cwd.to_string_lossy().into_owned() }, linked: false,
    })
}

/// Link a pull request verified in the session's checkout.
pub fn link_local(session: &str, cwd: &Path, url: &str, head: &str) -> Result<()> {
    link(session, local_association(cwd, url, head)?)?;
    Ok(())
}

/// The normalized journal is written even with no panel mounted. Recover only
/// successful creation tool calls, never PR links in prose, reviews or reads.
/// Reading it here also repairs associations after a crash or an older version.
type CreationCalls = BTreeSet<(String, Option<String>, String)>;

fn observe(calls: &mut CreationCalls, event: crate::events::AgentEvent, session: &str, cwd: &str) -> Option<Association> {
    use crate::events::{Payload, ToolType};
    if event.session_id != session { return None; }
    let key = |id: &str| (event.tab_id.clone(), event.subagent.as_ref().map(|s| s.id.clone()), id.to_string());
    match event.payload {
        Payload::ToolCallStarted { call_id, tool_type, input, .. } => {
            // Harnesses can reuse call ids after an interrupted conversation.
            calls.remove(&key(&call_id));
            let command = input.get("cmd").or_else(|| input.get("command")).and_then(|v| v.as_str()).unwrap_or_default();
            if tool_type == ToolType::Shell && creates_pr(command) { calls.insert(key(&call_id)); }
        }
        Payload::ToolCallCompleted { call_id, result } if calls.remove(&key(&call_id)) && !result.is_error && result.exit_code.is_none_or(|code| code == 0) => {
            // Only a successful creation's standalone URL is ownership evidence.
            let urls: BTreeSet<_> = result.text.lines().filter_map(|line| identity(line.trim()).ok()).collect();
            if urls.len() == 1 {
                let url = urls.into_iter().next().unwrap();
                return Some(Association { number: url.rsplit('/').next().unwrap().parse().unwrap(), url, head: String::new(), scope: Scope::Local { cwd: cwd.into() }, linked: false });
            }
        }
        _ => {}
    }
    None
}

#[cfg(test)]
fn creation_evidence(events: impl IntoIterator<Item = crate::events::AgentEvent>, session: &str, cwd: &str) -> Vec<Association> {
    let mut calls = CreationCalls::new();
    events.into_iter().filter_map(|event| observe(&mut calls, event, session, cwd)).collect()
}

/// Recognize a shell command, not quoted documentation or an echo of one.
/// Once the executable and subcommand are known, its arguments (including
/// body heredocs and substitutions) cannot change that creation evidence.
fn creates_pr(command: &str) -> bool {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut escaped = false;
    let matches = |words: &[String]| words.len() >= 3 && words[0].rsplit('/').next() == Some("gh") && words[1] == "pr" && words[2] == "create";
    let mut chars = command.chars().chain(std::iter::once(';')).peekable();
    while let Some(c) = chars.next() {
        if escaped { word.push(c); escaped = false; continue; }
        if c == '\\' && quote != Some('\'') { escaped = true; continue; }
        if let Some(q) = quote {
            if c == q { quote = None; } else { word.push(c); }
            continue;
        }
        if c == '\'' || c == '"' { quote = Some(c); continue; }
        // Do not mistake a heredoc's contents or nested shell text for a
        // top-level command. A real gh prefix has already returned above.
        if c == '`' || (c == '$' && chars.peek() == Some(&'(')) || (c == '<' && chars.peek() == Some(&'<')) { return false; }
        if c == '#' && word.is_empty() {
            for next in chars.by_ref() { if next == '\n' { break; } }
            words.clear();
            continue;
        }
        if c.is_whitespace() || matches!(c, ';' | '&' | '|') {
            if !word.is_empty() { words.push(std::mem::take(&mut word)); }
            if matches(&words) { return true; }
            if matches!(c, ';' | '&' | '|' | '\n') {
                words.clear();
            }
        } else { word.push(c); }
    }
    false
}

/// Persist scan positions and in-flight creation calls, including across restarts.
/// Journals are append-only. A replacement/truncation starts a new stream while
/// previously recorded ownership survives journal pruning.
#[derive(Default, Clone, Serialize, Deserialize)]
struct JournalCursor {
    offset: u64,
    #[serde(default)]
    observed_len: u64,
    file_id: String,
    calls: CreationCalls,
}
type JournalIndex = BTreeMap<String, BTreeMap<String, JournalCursor>>;

fn file_id(metadata: &std::fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}", metadata.dev(), metadata.ino())
    }
    #[cfg(not(unix))]
    { format!("{:?}", metadata.created().ok()) }
}

fn journal_unchanged(path: &Path, cursor: &JournalCursor) -> Result<bool> {
    let metadata = std::fs::metadata(path)?;
    let id = file_id(&metadata);
    Ok(cursor.file_id == id
        && cursor.offset <= metadata.len()
        && cursor.observed_len <= metadata.len()
        && (cursor.offset == metadata.len() || cursor.observed_len == metadata.len()))
}

fn read_new_events(path: &Path, cursor: &mut JournalCursor, session: &str, cwd: &str, found: &mut Vec<Association>) -> Result<(u64, bool)> {
    let metadata = std::fs::metadata(path)?;
    let id = file_id(&metadata);
    let mut dirty = false;
    if cursor.file_id != id || cursor.offset > metadata.len() || cursor.observed_len > metadata.len() {
        *cursor = JournalCursor { file_id: id, ..Default::default() };
        dirty = true;
    }
    // Even a torn final record is read only once until more bytes arrive.
    if cursor.offset == metadata.len() || cursor.observed_len == metadata.len() { return Ok((0, dirty)); }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(cursor.offset))?;
    // Bound the snapshot even while a writer keeps appending. Incomplete JSON
    // stays unconsumed; a complete last event survives a crash before its newline.
    let mut reader = BufReader::new(file.take(metadata.len() - cursor.offset));
    let mut line = Vec::new();
    let mut bytes = 0;
    loop {
        line.clear();
        let count = reader.read_until(b'\n', &mut line)?;
        bytes += count as u64;
        if count == 0 { break; }
        let terminated = line.last() == Some(&b'\n');
        let event = serde_json::from_slice(&line);
        if !terminated && event.is_err() { break; }
        cursor.offset += count as u64;
        dirty = true;
        if let Ok(event) = event {
            found.extend(observe(&mut cursor.calls, event, session, cwd));
        }
        if !terminated { break; }
    }
    if cursor.observed_len != metadata.len() {
        cursor.observed_len = metadata.len();
        dirty = true;
    }
    Ok((bytes, dirty))
}

/// One batch loads each small registry once. Only journal suffixes that have
/// arrived since the durable checkpoint are read; an unchanged refresh reads
/// zero transcript bytes. The first read backfills older app versions once.
fn refresh(
    root: &Path, sessions: &[String],
    load_cwds: impl FnOnce() -> Result<BTreeMap<String, String>>,
    load_pipelines: impl FnOnce() -> Result<Vec<crate::issue_pipeline::Pipeline>>,
    additions: BTreeMap<String, Vec<Association>>,
) -> Result<(BTreeMap<String, Vec<Association>>, u64)> {
    let path = root.join("session-pr-associations.json");
    let local = sessions.iter().any(|session| !remote_session(session));
    if !local && additions.is_empty() {
        return read_transaction(&path, || {
            for session in sessions {
                if session.is_empty() { bail!("A session is required to associate a pull request"); }
            }
            let all = ASSOCIATIONS_CACHE.read_cached(&path)?;
            let rows = sessions.iter().map(|id| {
                let entries = all.as_deref()
                    .and_then(|map| map.get(id))
                    .into_iter()
                    .flat_map(|entries| entries.values().cloned())
                    .collect();
                (id.clone(), entries)
            }).collect();
            Ok((rows, 0))
        });
    }
    transaction(&path, || refresh_locked(root, sessions, load_cwds, load_pipelines, additions))
}

/// A session that runs elsewhere (a cloud workspace's, or a paired machine's,
/// docs/MACHINES.md decision 8): it has no transcript or pipeline on this
/// computer to find pull requests in, only what its runtime associated.
fn remote_session(session: &str) -> bool {
    session.starts_with("cloud:") || session.starts_with("machine:")
}

fn refresh_locked(
    root: &Path, sessions: &[String],
    load_cwds: impl FnOnce() -> Result<BTreeMap<String, String>>,
    load_pipelines: impl FnOnce() -> Result<Vec<crate::issue_pipeline::Pipeline>>,
    additions: BTreeMap<String, Vec<Association>>,
) -> Result<(BTreeMap<String, Vec<Association>>, u64)> {
    let path = root.join("session-pr-associations.json");
    let index_path = root.join("session-pr-journal-index-v1.json");
    let mut all = ASSOCIATIONS_CACHE.read_cached(&path)?.unwrap_or_else(|| Arc::new(Associations::new()));
    let local = sessions.iter().any(|session| !remote_session(session));
    let mut index = if local {
        JOURNAL_INDEX_CACHE.read_cached(&index_path)?.unwrap_or_else(|| Arc::new(JournalIndex::new()))
    } else {
        Arc::new(JournalIndex::new())
    };
    let mut index_dirty = false;
    // As before, missing/unreadable session metadata only prevents journal
    // discovery. It must not hide ownership retained in the separate cache.
    let cwds = if local { load_cwds().unwrap_or_default() } else { BTreeMap::new() };
    let mut pipeline_rows: BTreeMap<String, Vec<Association>> = BTreeMap::new();
    if local {
        // Parse the pipelines file once per refresh, not once per session.
        let requested: BTreeSet<_> = sessions.iter().collect();
        for pipeline in load_pipelines()?.into_iter().filter(|pipeline| requested.contains(&pipeline.author.session_id)) {
            let urls = pipeline.pr.iter().map(|pr| pr.url.as_str()).chain(
                pipeline.events.iter().filter(|event| event.kind == "pullRequest").filter_map(|event| event.url.as_deref()),
            );
            for url in urls {
                let canonical = identity(url)?;
                let number = canonical.rsplit('/').next().unwrap().parse()?;
                pipeline_rows.entry(pipeline.author.session_id.clone()).or_default().push(Association {
                    url: canonical, number, head: pipeline.branch.clone(),
                    scope: Scope::Local { cwd: pipeline.project_path.clone() }, linked: false,
                });
            }
        }
    }
    let mut changed = false;
    let mut bytes = 0;
    for session in sessions.iter().collect::<BTreeSet<_>>() {
        if session.is_empty() { bail!("A session is required to associate a pull request"); }
        // Preserve the caller's live locator ahead of historical backfill,
        // matching the single-session API's original precedence.
        let mut found: Vec<_> = additions.get(session).into_iter().flatten().cloned().collect();
        if !remote_session(session) {
            if let Some(cwd) = cwds.get(session) {
                let dir = root.join("sessions").join(session);
                if dir.is_dir() {
                    for entry in std::fs::read_dir(dir)? {
                        let entry = entry?;
                        let path = entry.path();
                        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") { continue; }
                        let file_name = entry.file_name().to_string_lossy().into_owned();
                        let unchanged = index
                            .get(session)
                            .and_then(|cursors| cursors.get(&file_name))
                            .map(|cursor| journal_unchanged(&path, cursor))
                            .transpose()?
                            .unwrap_or(false);
                        if !unchanged {
                            let session_cursors = Arc::make_mut(&mut index).entry(session.clone()).or_default();
                            let existed = session_cursors.contains_key(&file_name);
                            let cursor = session_cursors.entry(file_name).or_default();
                            let (read_bytes, cursor_dirty) = read_new_events(&path, cursor, session, cwd, &mut found)?;
                            bytes += read_bytes;
                            index_dirty |= !existed || cursor_dirty;
                        }
                    }
                }
            }
            found.extend(pipeline_rows.remove(session).unwrap_or_default());
        }
        if !found.is_empty() && needs_merge(&all, session, &found, identity)? {
            changed |= merge(Arc::make_mut(&mut all), session, found, identity)?;
        }
    }
    // Write identities before advancing checkpoints: a crash can repeat evidence,
    // but can never skip a creation that has not yet been saved.
    if changed {
        crate::store::write_json(&path, &*all)?;
        ASSOCIATIONS_CACHE.store_written(&path, Arc::clone(&all));
    }
    if index_dirty {
        crate::store::write_json(&index_path, &*index)?;
        JOURNAL_INDEX_CACHE.store_written(&index_path, index);
    }
    let rows = sessions.iter().map(|id| (id.clone(), all.get(id).into_iter().flat_map(|entries| entries.values().cloned()).collect())).collect();
    Ok((rows, bytes))
}

/// Prune specific deleted local session IDs from associations, journal cursors,
/// and withdrawals.
pub(crate) fn prune_sessions(deleted: &[String]) -> Result<usize> {
    if deleted.is_empty() { return Ok(0); }
    let root = crate::store::root()?;
    let path = root.join("session-pr-associations.json");
    let index_path = root.join("session-pr-journal-index-v1.json");
    let w_path = withdrawals_path(&path);
    let drop_set: BTreeSet<&str> = deleted.iter().map(String::as_str).filter(|id| !remote_session(id)).collect();
    if drop_set.is_empty() { return Ok(0); }
    transaction(&path, || {
        let mut pruned = 0usize;
        if let Some(all) = ASSOCIATIONS_CACHE.read_cached(&path)? {
            if all.keys().any(|id| drop_set.contains(id.as_str())) {
                let mut next = (*all).clone();
                let before = next.len();
                next.retain(|id, _| !drop_set.contains(id.as_str()));
                let removed = before - next.len();
                if removed > 0 {
                    let next = Arc::new(next);
                    crate::store::write_json(&path, &*next)?;
                    ASSOCIATIONS_CACHE.store_written(&path, next);
                    pruned += removed;
                }
            }
        }
        if let Some(index) = JOURNAL_INDEX_CACHE.read_cached(&index_path)? {
            if index.keys().any(|id| drop_set.contains(id.as_str())) {
                let mut next = (*index).clone();
                let before = next.len();
                next.retain(|id, _| !drop_set.contains(id.as_str()));
                let removed = before - next.len();
                if removed > 0 {
                    let next = Arc::new(next);
                    crate::store::write_json(&index_path, &*next)?;
                    JOURNAL_INDEX_CACHE.store_written(&index_path, next);
                    pruned += removed;
                }
            }
        }
        if let Some(mut withdrawals) = crate::store::read_json::<Withdrawals>(&w_path)? {
            let before = withdrawals.len();
            withdrawals.retain(|id, _| !drop_set.contains(id.as_str()));
            let removed = before - withdrawals.len();
            if removed > 0 { crate::store::write_json(&w_path, &withdrawals)?; pruned += removed; }
        }
        Ok(pruned)
    })
}

/// Prune entries for deleted local sessions across associations, journal cursors,
/// and withdrawals so the JSON stores do not grow monotonically. Remote sessions
/// (`cloud:` / `machine:`) are preserved.
#[allow(dead_code)]
pub fn prune_deleted_sessions(live: &BTreeSet<String>) -> Result<usize> {
    prune_deleted_in(&crate::store::root()?, live)
}

#[cfg_attr(not(test), allow(dead_code))]
fn prune_deleted_in(root: &Path, live: &BTreeSet<String>) -> Result<usize> {
    let path = root.join("session-pr-associations.json");
    let index_path = root.join("session-pr-journal-index-v1.json");
    let w_path = withdrawals_path(&path);
    transaction(&path, || {
        let mut pruned = 0usize;
        let keep = |id: &String| remote_session(id) || live.contains(id);

        if let Some(all) = ASSOCIATIONS_CACHE.read_cached(&path)? {
            if all.keys().any(|id| !keep(id)) {
                let mut next = (*all).clone();
                let before = next.len();
                next.retain(|id, _| keep(id));
                let removed = before - next.len();
                if removed > 0 {
                    let next = Arc::new(next);
                    crate::store::write_json(&path, &*next)?;
                    ASSOCIATIONS_CACHE.store_written(&path, next);
                    pruned += removed;
                }
            }
        }
        if let Some(index) = JOURNAL_INDEX_CACHE.read_cached(&index_path)? {
            if index.keys().any(|id| !keep(id)) {
                let mut next = (*index).clone();
                let before = next.len();
                next.retain(|id, _| keep(id));
                let removed = before - next.len();
                if removed > 0 {
                    let next = Arc::new(next);
                    crate::store::write_json(&index_path, &*next)?;
                    JOURNAL_INDEX_CACHE.store_written(&index_path, next);
                    pruned += removed;
                }
            }
        }
        if let Some(mut withdrawals) = crate::store::read_json::<Withdrawals>(&w_path)? {
            let before = withdrawals.len();
            withdrawals.retain(|id, _| keep(id));
            let removed = before - withdrawals.len();
            if removed > 0 {
                crate::store::write_json(&w_path, &withdrawals)?;
                pruned += removed;
            }
        }
        Ok(pruned)
    })
}

fn load_cwds() -> Result<BTreeMap<String, String>> {
    crate::store::index::with_cached_sessions(|_, _, _, sessions| {
        Ok(sessions.iter().map(|session| (session.id.clone(), session.cwd.clone())).collect())
    })
}

pub fn for_sessions(sessions: &[String]) -> Result<BTreeMap<String, Vec<Association>>> {
    refresh(&crate::store::root()?, sessions, load_cwds, crate::issue_pipeline::store::list, BTreeMap::new()).map(|(rows, _)| rows)
}

pub fn for_session(session: &str, additions: Vec<Association>) -> Result<Vec<Association>> {
    let (mut rows, _) = refresh(&crate::store::root()?, &[session.into()], load_cwds, crate::issue_pipeline::store::list, BTreeMap::from([(session.into(), additions)]))?;
    Ok(rows.remove(session).unwrap_or_default())
}

/// The sessions, other than `session`, that already show each of `urls`: by
/// a link or by having opened it. Sessions that no longer exist are left out
/// (`live`), so a deleted session does not hold a pull request forever.
fn others_with(all: &Associations, session: &str, urls: &BTreeSet<String>, live: &dyn Fn(&str) -> bool) -> BTreeMap<String, Vec<String>> {
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (other, entries) in all {
        if other == session || !live(other) { continue; }
        for url in entries.keys().filter(|url| urls.contains(*url)) {
            found.entry(url.clone()).or_default().push(other.clone());
        }
    }
    found
}

fn assigned_elsewhere(all: &Associations, session: &str, url: &str, live: &dyn Fn(&str) -> bool) -> bool {
    all.iter().any(|(other, entries)| other != session && live(other) && entries.contains_key(url))
}

fn link_in<F: Fn(&str) -> bool>(path: &Path, session: &str, mut entry: Association, load_live: impl FnOnce() -> Result<F>) -> Result<Vec<Association>> {
    if session.is_empty() { bail!("A session is required to link a pull request"); }
    entry.url = identity(&entry.url)?;
    if entry.url.rsplit('/').next().and_then(|n| n.parse::<u64>().ok()) != Some(entry.number) {
        bail!("Pull request number does not match its URL");
    }
    if !matches!(entry.scope, Scope::Local { .. }) { bail!("{}", crate::platform_profile::localize("Only a session on this Mac can link a pull request")); }
    entry.linked = true;
    transaction(path, || {
        let mut all = ASSOCIATIONS_CACHE.read_cached(path)?.unwrap_or_else(|| Arc::new(Associations::new()));
        // One session shows a pull request at a time; the dialog says which
        // rows are taken, and this refuses a race between two windows.
        if assigned_elsewhere(&all, session, &entry.url, &load_live()?) {
            bail!("#{} is linked to another session", entry.number);
        }
        // Already this session's own (it opened it): nothing to add.
        if !all.get(session).is_some_and(|saved| saved.contains_key(&entry.url)) {
            let saved = Arc::make_mut(&mut all).entry(session.to_string()).or_default();
            saved.insert(entry.url.clone(), entry);
            crate::store::write_json(path, &*all)?;
            ASSOCIATIONS_CACHE.store_written(path, Arc::clone(&all));
        }
        Ok(all.get(session).into_iter().flat_map(|entries| entries.values().cloned()).collect())
    })
}

fn unlink_in(path: &Path, session: &str, url: &str) -> Result<Vec<Association>> {
    let url = identity(url)?;
    transaction(path, || {
        let mut all = ASSOCIATIONS_CACHE.read_cached(path)?.unwrap_or_else(|| Arc::new(Associations::new()));
        let Some(existing) = all.get(session) else { return Ok(vec![]) };
        match existing.get(&url) {
            None => {}
            Some(entry) if !entry.linked => bail!("This session opened #{}; only a linked pull request can be unlinked", entry.number),
            Some(_) => {
                // The registry lock also guards reconciliation. Persist the
                // withdrawal first so a crash cannot leave an unmarked removal.
                let withdrawals = withdrawals_path(path);
                let mut withdrawn: Withdrawals = crate::store::read_json(&withdrawals)?.unwrap_or_default();
                if withdrawn.entry(session.into()).or_default().insert(url.clone()) {
                    crate::store::write_json(&withdrawals, &withdrawn)?;
                }
                let map = Arc::make_mut(&mut all);
                if let Some(entries) = map.get_mut(session) {
                    entries.remove(&url);
                    if entries.is_empty() { map.remove(session); }
                }
                crate::store::write_json(path, &*all)?;
                ASSOCIATIONS_CACHE.store_written(path, Arc::clone(&all));
            }
        }
        Ok(all.get(session).into_iter().flat_map(|entries| entries.values().cloned()).collect())
    })
}

fn live_sessions() -> Result<BTreeSet<String>> {
    crate::store::index::with_cached_sessions(|_, _, _, sessions| {
        Ok(sessions.iter().map(|session| session.id.clone()).collect())
    })
}

fn registry() -> Result<std::path::PathBuf> {
    Ok(crate::store::root()?.join("session-pr-associations.json"))
}

/// Show `entry` in `session`'s pull request section, whichever branch it is on.
pub fn link(session: &str, entry: Association) -> Result<Vec<Association>> {
    link_in(&registry()?, session, entry, || {
        let live = live_sessions()?;
        Ok(move |id: &str| live.contains(id))
    })
}

/// Remove a link made with [`link`]; a PR the session opened stays.
pub fn unlink(session: &str, url: &str) -> Result<Vec<Association>> {
    unlink_in(&registry()?, session, url)
}

/// For each of `urls`, the other existing sessions that show it.
pub fn linked_elsewhere(session: &str, urls: &[String]) -> Result<BTreeMap<String, Vec<String>>> {
    let path = registry()?;
    let urls: BTreeSet<String> = urls.iter().filter_map(|url| identity(url).ok()).collect();
    let live = live_sessions()?;
    read_transaction(&path, || {
        let all = ASSOCIATIONS_CACHE.read_cached(&path)?.unwrap_or_else(|| Arc::new(Associations::new()));
        Ok(others_with(&all, session, &urls, &|id| live.contains(id)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(repo: &str, number: u64, head: &str) -> Association {
        Association { url: format!("https://github.com/acme/{repo}/pull/{number}"), number, head: head.into(), scope: Scope::Local { cwd: "/fixture".into() }, linked: false }
    }

    fn journal_event(session: &str, payload: serde_json::Value) -> String {
        serde_json::json!({ "id": "event", "sessionId": session, "tabId": "tab", "harness": "codex", "seq": 1, "ts": "", "payload": payload }).to_string()
    }
    fn start(session: &str) -> String {
        journal_event(session, serde_json::json!({ "type": "tool_call_started", "callId": "create", "name": "exec_command", "toolType": "shell", "input": { "cmd": "gh pr create" } }))
    }
    fn completed(session: &str, number: u64) -> String {
        journal_event(session, serde_json::json!({ "type": "tool_call_completed", "callId": "create", "result": { "text": format!("https://github.com/acme/api/pull/{number}"), "isError": false, "exitCode": 0 } }))
    }

    #[test]
    fn refresh_holds_an_os_transaction_lock_until_registry_and_checkpoint_are_saved() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        let folder = dir.path().join("sessions/one");
        std::fs::create_dir_all(&folder).unwrap();
        crate::store::append_line(&folder.join("tab.jsonl"), &start("one")).unwrap();
        let check_lock = || {
            // An independent descriptor uses the same OS exclusion as another
            // desktop/runtime process; a process-local mutex cannot satisfy it.
            let competing = File::open(path.with_extension("lock")).unwrap();
            assert!(matches!(competing.try_lock(), Err(std::fs::TryLockError::WouldBlock)));
        };
        refresh(dir.path(), &["one".into()],
            || { check_lock(); Ok(BTreeMap::from([("one".into(), "/fixture".into())])) },
            || { check_lock(); Ok(vec![]) },
            BTreeMap::from([("one".into(), vec![entry("api", 1, "first")])])).unwrap();
        assert!(dir.path().join("session-pr-journal-index-v1.json").is_file());
        // Explicit recordings use the same transaction and preserve the batch.
        update(&path, "two", vec![entry("api", 2, "second")]).unwrap();
        let saved: Associations = crate::store::read_json(&path).unwrap().unwrap();
        assert_eq!(saved["one"].len(), 1);
        assert_eq!(saved["two"].len(), 1);
    }

    #[test]
    fn refresh_reads_no_old_transcripts_and_parses_pipelines_once_for_the_batch() {
        use std::cell::Cell;
        let dir = tempfile::tempdir().unwrap();
        let sessions = vec!["one".to_string(), "two".to_string()];
        let pipeline_reads = Cell::new(0);
        let read = || refresh(dir.path(), &sessions,
            || Ok(sessions.iter().map(|id| (id.clone(), "/fixture".into())).collect()),
            || { pipeline_reads.set(pipeline_reads.get() + 1); Ok(vec![]) }, BTreeMap::new()).unwrap();
        for session in &sessions {
            let folder = dir.path().join("sessions").join(session);
            std::fs::create_dir_all(&folder).unwrap();
            crate::store::append_line(&folder.join("tab.jsonl"), &start(session)).unwrap();
        }
        let (_, first_bytes) = read();
        assert!(first_bytes > 0);
        assert_eq!(pipeline_reads.get(), 1);
        // Every call reloads checkpoints from disk, just like reopening the app.
        let (_, bytes) = read();
        assert_eq!(bytes, 0, "refresh must not reopen or parse unchanged journals");
        assert_eq!(pipeline_reads.get(), 2, "one pipeline read per batch, not per session");
        let line = completed("one", 12);
        let journal = dir.path().join("sessions/one/tab.jsonl");
        crate::store::append_line(&journal, &line).unwrap();
        let (rows, bytes) = read();
        assert_eq!(bytes, line.len() as u64 + 1, "only new events are read");
        assert_eq!(rows["one"][0].number, 12, "creation calls survive across refreshes/restarts");
        assert!(rows["two"].is_empty());
        assert_eq!(read().1, 0);
        std::fs::remove_file(journal).unwrap();
        assert_eq!(read().0["one"][0].number, 12, "ownership survives journal pruning");
    }

    #[test]
    fn partial_records_and_replaced_journals_do_not_lose_creation_evidence() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("tab.jsonl");
        crate::store::append_line(&journal, &start("one")).unwrap();
        let mut cursor = JournalCursor::default();
        let mut found = vec![];
        read_new_events(&journal, &mut cursor, "one", "/fixture", &mut found).unwrap();
        let offset = cursor.offset;
        let completion = completed("one", 2);
        let mut writer = std::fs::OpenOptions::new().append(true).open(&journal).unwrap();
        let split = completion.len() / 2;
        writer.write_all(&completion.as_bytes()[..split]).unwrap();
        read_new_events(&journal, &mut cursor, "one", "/fixture", &mut found).unwrap();
        assert_eq!(cursor.offset, offset);
        assert!(found.is_empty());
        assert_eq!(read_new_events(&journal, &mut cursor, "one", "/fixture", &mut found).unwrap().0, 0);
        writer.write_all(&completion.as_bytes()[split..]).unwrap();
        writer.write_all(b"\n").unwrap();
        read_new_events(&journal, &mut cursor, "one", "/fixture", &mut found).unwrap();
        assert_eq!(found[0].number, 2);
        // Windows replaces no file that is open, and the app opens a journal
        // only for the line it adds.
        drop(writer);
        crate::store::write_atomic(&journal, format!("{}\n{}", start("one"), completed("one", 3)).as_bytes()).unwrap();
        read_new_events(&journal, &mut cursor, "one", "/fixture", &mut found).unwrap();
        assert_eq!(found[1].number, 3);
        assert_eq!(read_new_events(&journal, &mut cursor, "one", "/fixture", &mut found).unwrap().0, 0);
    }

    #[test]
    fn a_reused_call_id_cannot_turn_a_read_into_creation_evidence() {
        let events = [start("one"), journal_event("one", serde_json::json!({ "type": "tool_call_started", "callId": "create", "name": "exec_command", "toolType": "shell", "input": { "cmd": "gh pr view 2" } })), completed("one", 2)];
        assert!(creation_evidence(events.iter().map(|line| serde_json::from_str(line).unwrap()), "one", "/fixture").is_empty());
    }

    #[test]
    fn a_cloud_only_batch_uses_the_cache_without_local_journals_or_pipelines() {
        let dir = tempfile::tempdir().unwrap();
        let id = "cloud:org:workspace:session".to_string();
        update(&dir.path().join("session-pr-associations.json"), &id, vec![entry("api", 2, "feature")]).unwrap();
        std::fs::write(dir.path().join("session-pr-journal-index-v1.json"), "unreadable local checkpoints").unwrap();
        let (rows, bytes) = refresh(dir.path(), std::slice::from_ref(&id), || panic!("no local sessions"), || panic!("no local pipelines"), BTreeMap::new()).unwrap();
        assert_eq!(rows[&id][0].number, 2);
        assert_eq!(bytes, 0);
    }

    #[test]
    fn cached_ownership_survives_an_unreadable_session_index() {
        let dir = tempfile::tempdir().unwrap();
        update(&dir.path().join("session-pr-associations.json"), "one", vec![entry("api", 2, "feature")]).unwrap();
        let (rows, bytes) = refresh(dir.path(), &["one".into()], || Err(anyhow::anyhow!("unreadable index")), || Ok(vec![]), BTreeMap::new()).unwrap();
        assert_eq!(rows["one"][0].number, 2);
        assert_eq!(bytes, 0);
    }

    #[test]
    fn an_explicit_live_locator_takes_precedence_over_journal_backfill() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("sessions/one");
        std::fs::create_dir_all(&folder).unwrap();
        crate::store::append_line(&folder.join("tab.jsonl"), &start("one")).unwrap();
        crate::store::append_line(&folder.join("tab.jsonl"), &completed("one", 2)).unwrap();
        let mut reference = entry("api", 2, "live-branch");
        reference.scope = Scope::Local { cwd: "/live-worktree".into() };
        let (rows, _) = refresh(dir.path(), &["one".into()], || Ok(BTreeMap::from([("one".into(), "/old-worktree".into())])), || Ok(vec![]), BTreeMap::from([("one".into(), vec![reference])])).unwrap();
        assert_eq!(rows["one"][0].head, "live-branch");
        assert!(matches!(&rows["one"][0].scope, Scope::Local { cwd } if cwd == "/live-worktree"));
    }

    #[test]
    fn cloud_cache_refreshes_its_resolved_repository_locator() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("associations.json");
        let session = "cloud:org:workspace:author";
        let mut reference = entry("a", 1, "topic");
        reference.scope = Scope::Cloud { workspace: "cloud:org:workspace".into(), repo: String::new() };
        update(&path, session, vec![reference.clone()]).unwrap();
        reference.scope = Scope::Cloud { workspace: "cloud:org:workspace".into(), repo: "libs/a".into() };
        update(&path, session, vec![reference]).unwrap();
        let saved = update(&path, session, vec![]).unwrap();
        assert!(matches!(&saved[0].scope, Scope::Cloud { repo, .. } if repo == "libs/a"));
    }

    #[test]
    fn recovers_creation_from_durable_tools_without_branch_or_panel_state() {
        use crate::events::{AgentEvent, Payload, ToolResult, ToolType};
        let event = |session: &str, payload| AgentEvent { id: "event".into(), session_id: session.into(), tab_id: "tab".into(), harness: "codex".into(), seq: 1, ts: String::new(), message_ts: None, prompt_request_id: None, subagent: None, payload };
        let call = |id: &str, command: &str| Payload::ToolCallStarted { call_id: id.into(), name: "exec_command".into(), tool_type: ToolType::Shell, input: serde_json::json!({ "cmd": command }), title: None };
        let result = |id: &str, text: &str, is_error| Payload::ToolCallCompleted { call_id: id.into(), result: ToolResult { text: text.into(), is_error, exit_code: Some(if is_error { 1 } else { 0 }), ..Default::default() } };
        let url = "https://github.com/acme/widgets/pull/2";
        let events = vec![
            event("author", call("create", "cd /fixture && gh pr create --head followup --body-file - <<'EOF'\nUse `code`.\nEOF")),
            event("author", result("create", url, false)),
            event("author", call("read", "gh pr view 99")),
            event("author", result("read", "https://github.com/acme/widgets/pull/99", false)),
            event("author", call("failed", "gh pr create")),
            event("author", result("failed", "https://github.com/acme/widgets/pull/98", true)),
            event("other", call("other", "gh pr create")),
            event("other", result("other", "https://github.com/acme/widgets/pull/97", false)),
            event("author", Payload::AssistantText { block: None, text: "Review https://github.com/acme/widgets/pull/96".into() }),
        ];
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("tab.jsonl");
        for e in &events { crate::store::append_line(&journal, &serde_json::to_string(e).unwrap()).unwrap(); }
        let recovered = creation_evidence(crate::store::read_lines::<AgentEvent>(&journal).unwrap(), "author", "/different-checkout");
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].url, url);
        let registry = dir.path().join("associations.json");
        update(&registry, "author", recovered).unwrap();
        std::fs::remove_file(journal).unwrap();
        assert_eq!(update(&registry, "author", vec![]).unwrap()[0].url, url);
        assert!(update(&registry, "other", vec![]).unwrap().is_empty());
    }

    #[test]
    fn creation_commands_are_not_quoted_mentions_or_read_commands() {
        for command in ["gh pr create --title 'a; gh pr view 3'", "cd /repo && gh pr create", "git switch followup\ngh pr create --draft",
            "gh pr create --body-file - <<'EOF'\nUse `code` and $(literal).\nEOF",
            "gh pr create --body 'Use `code` and $(literal) and << in Markdown'",
            "gh pr create --body \"$(cat /tmp/body)\"",
            "gh pr create --body `cat /tmp/body`"] {
            assert!(creates_pr(command), "{command}");
        }
        for command in ["echo 'gh pr create'", "printf '%s' 'example; gh pr create'", "gh pr view 3", "cat <<EOF\ngh pr create\nEOF"] {
            assert!(!creates_pr(command), "{command}");
        }
    }

    #[test]
    fn retains_followups_across_reloads_without_crossing_sessions_or_repositories() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prs.json");
        update(&path, "one", vec![entry("a", 1, "initial"), entry("a", 2, "initial")]).unwrap();
        update(&path, "one", vec![entry("a", 3, "followup"), entry("b", 1, "followup")]).unwrap();
        update(&path, "two", vec![entry("c", 1, "initial")]).unwrap();
        let mut duplicate = entry("a", 1, "initial");
        duplicate.url = "https://github.com/ACME/A/pull/1/".into();
        assert_eq!(update(&path, "one", vec![duplicate]).unwrap().len(), 4);
        assert_eq!(update(&path, "one", vec![]).unwrap().len(), 4);
        assert_eq!(update(&path, "two", vec![]).unwrap().len(), 1);
    }

    #[test]
    fn concurrent_additions_are_unioned_and_invalid_updates_do_not_replace_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prs.json");
        std::thread::scope(|s| {
            for number in 1..=8 {
                let path = &path;
                s.spawn(move || update(path, "one", vec![entry("a", number, "topic")]).unwrap());
            }
        });
        assert_eq!(update(&path, "one", vec![]).unwrap().len(), 8);
        let mut invalid = entry("a", 9, "topic");
        invalid.number = 10;
        assert!(update(&path, "one", vec![invalid]).is_err());
        assert_eq!(update(&path, "one", vec![]).unwrap().len(), 8);
        for url in ["file:///a/b/pull/1", "https://github.com/a/b/issues/1", "https://user:secret@github.com/a/b/pull/1"] {
            assert!(identity(url).is_err());
        }
    }

    #[test]
    fn only_the_gitlab_identity_accepts_merge_requests_and_pull_requests_stay_as_they_were() {
        assert_eq!(identity("https://GitHub.com/Acme/API/pull/0788").unwrap(), "https://github.com/acme/api/pull/788");
        assert_eq!(identity("https://github.example.com/acme/api/pull/7/").unwrap(), "https://github.example.com/acme/api/pull/7");
        // GitHub's identity, used everywhere but a GitLab project, still refuses a merge request.
        for url in ["https://gitlab.com/Acme/API/-/merge_requests/12", "https://gitlab.example.com/acme/platform/web/api/-/merge_requests/3/"] {
            assert!(identity(url).is_err(), "{url}");
        }
        assert!(gitlab_identity("https://github.com/acme/api/pull/7").is_err());
        assert_eq!(gitlab_identity("https://gitlab.com/Acme/API/-/merge_requests/12").unwrap(), "https://gitlab.com/acme/api/-/merge_requests/12");
        assert_eq!(gitlab_identity("https://gitlab.example.com/acme/platform/web/api/-/merge_requests/3/").unwrap(), "https://gitlab.example.com/acme/platform/web/api/-/merge_requests/3");
        for url in [
            "https://gitlab.com/acme/api/merge_requests/12",
            "https://gitlab.com/acme/api/-/merge_requests/twelve",
            "https://gitlab.com/acme/api/-/merge_requests/+12",
            "https://gitlab.com/acme/api/-/merge_requests/0",
            "https://gitlab.com/acme/api/-/merge_requests/12/diffs",
            "https://gitlab.com/api/-/merge_requests/12",
            "https://gitlab.com/acme//api/-/merge_requests/12",
            "https://gitlab.com/acme/api/-/merge_requests/12?tab=diffs",
            "http://gitlab.com/acme/api/-/merge_requests/12",
            "https://user:secret@gitlab.com/acme/api/-/merge_requests/12",
            "https://github.com/acme/api/pull/7/files",
        ] {
            assert!(identity(url).is_err() && gitlab_identity(url).is_err(), "{url}");
        }
    }

    #[test]
    fn a_github_project_still_refuses_to_record_a_merge_request_and_a_gitlab_one_records_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        let mr = |url: &str| Association { url: url.into(), number: 12, head: "feature".into(), scope: Scope::Local { cwd: "/fixture".into() }, linked: false };
        assert!(update(&path, "one", vec![mr("https://gitlab.com/acme/api/-/merge_requests/12")]).is_err());
        assert!(update(&path, "one", vec![]).unwrap().is_empty());
        let saved = update_with(&path, "one", vec![mr("https://gitlab.com/Acme/API/-/merge_requests/12")], gitlab_identity).unwrap();
        assert_eq!(saved.iter().map(|row| row.url.as_str()).collect::<Vec<_>>(), ["https://gitlab.com/acme/api/-/merge_requests/12"]);
        assert!(update_with(&path, "one", vec![mr("https://github.com/acme/api/pull/12")], gitlab_identity).is_err());
        // What was recorded stays, whichever identity a later read uses.
        assert_eq!(update(&path, "one", vec![]).unwrap().len(), 1);
    }

    fn linked(number: u64, head: &str) -> Association {
        Association { url: format!("https://github.com/Acme/API/pull/{number}"), number, head: head.into(), scope: Scope::Local { cwd: "/fixture".into() }, linked: false }
    }

    #[test]
    fn a_linked_pull_request_on_another_branch_is_stored_and_survives_reloading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        let rows = link_in(&path, "one", linked(788, "raccoon/approval-cards-diff"), || Ok(|_: &str| true)).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].url, "https://github.com/acme/api/pull/788", "stored under its canonical identity");
        assert!(rows[0].linked);
        assert_eq!(rows[0].head, "raccoon/approval-cards-diff");
        // A restart reads the same file: the link is on disk, flagged as a link.
        let saved: Associations = crate::store::read_json(&path).unwrap().unwrap();
        assert!(saved["one"]["https://github.com/acme/api/pull/788"].linked);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"linked\": true") || text.contains("\"linked\":true"), "{text}");
        // And the ordinary session read (journals, pipelines) keeps it.
        let (rows, _) = refresh(dir.path(), &["one".into()], || Ok(BTreeMap::new()), || Ok(vec![]), BTreeMap::new()).unwrap();
        assert_eq!(rows["one"].len(), 1);
        assert!(rows["one"][0].linked);
    }

    #[test]
    fn a_pull_request_shown_by_another_existing_session_cannot_be_linked_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        update(&path, "creator", vec![entry("api", 783, "raccoon/session-overview")]).unwrap();
        let error = link_in(&path, "one", linked(783, "raccoon/session-overview"), || Ok(|_: &str| true)).unwrap_err();
        assert_eq!(error.to_string(), "#783 is linked to another session");
        let all: Associations = crate::store::read_json(&path).unwrap().unwrap();
        assert!(!all.contains_key("one"));
        assert_eq!(others_with(&all, "one", &BTreeSet::from(["https://github.com/acme/api/pull/783".to_string()]), &|_| true)
            ["https://github.com/acme/api/pull/783"], vec!["creator".to_string()]);
        // The creating session itself is not "another session".
        assert!(others_with(&all, "creator", &BTreeSet::from(["https://github.com/acme/api/pull/783".to_string()]), &|_| true).is_empty());
        // A session that was deleted no longer holds it.
        assert!(link_in(&path, "one", linked(783, "raccoon/session-overview"), || Ok(|id: &str| id != "creator")).is_ok());
    }

    #[test]
    fn only_a_link_can_be_unlinked_and_linking_an_own_pull_request_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        update(&path, "one", vec![entry("api", 5, "mine")]).unwrap();
        let rows = link_in(&path, "one", linked(5, "mine"), || Ok(|_: &str| true)).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].linked, "the session opened it; it stays its own");
        assert!(unlink_in(&path, "one", "https://github.com/acme/api/pull/5").unwrap_err().to_string().contains("only a linked pull request can be unlinked"));
        link_in(&path, "one", linked(9, "theirs"), || Ok(|_: &str| true)).unwrap();
        let rows = unlink_in(&path, "one", "https://github.com/ACME/api/pull/9").unwrap();
        assert_eq!(rows.iter().map(|row| row.number).collect::<Vec<_>>(), vec![5]);
        // Unlinking again, or an unknown session, is not an error.
        assert_eq!(unlink_in(&path, "one", "https://github.com/acme/api/pull/9").unwrap().len(), 1);
        assert!(unlink_in(&path, "nobody", "https://github.com/acme/api/pull/9").unwrap().is_empty());
        // Once unlinked, another session may link it.
        assert!(link_in(&path, "two", linked(9, "theirs"), || Ok(|_: &str| true)).is_ok());
    }

    #[test]
    fn a_link_needs_a_local_session_and_a_matching_pull_request_url() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        let mut cloud = linked(1, "x");
        cloud.scope = Scope::Cloud { workspace: "w".into(), repo: "acme/api".into() };
        assert!(link_in(&path, "one", cloud, || Ok(|_: &str| true)).is_err());
        let mut wrong = linked(1, "x");
        wrong.number = 2;
        assert!(link_in(&path, "one", wrong, || Ok(|_: &str| true)).is_err());
        assert!(link_in(&path, "", linked(1, "x"), || Ok(|_: &str| true)).is_err());
        assert!(!path.exists(), "nothing written for a refused link");
    }

    #[test]
    fn associations_saved_before_links_existed_still_read_as_not_linked() {
        let old = r#"{"url":"https://github.com/acme/api/pull/3","number":3,"head":"h","scope":{"kind":"local","cwd":"/x"}}"#;
        let entry: Association = serde_json::from_str(old).unwrap();
        assert!(!entry.linked);
        assert!(!serde_json::to_string(&entry).unwrap().contains("linked"), "unchanged on disk for older readers");
    }

    #[test]
    fn shared_read_lock_allows_concurrent_readers_and_prune_removes_deleted_local_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        let index_path = dir.path().join("session-pr-journal-index-v1.json");
        let w_path = withdrawals_path(&path);
        update(&path, "alive", vec![entry("api", 1, "b1")]).unwrap();
        update(&path, "deleted", vec![entry("api", 2, "b2")]).unwrap();
        update(&path, "cloud:org:ws:remote", vec![entry("api", 3, "b3")]).unwrap();
        let mut idx = JournalIndex::new();
        idx.entry("alive".into()).or_default().insert("t.jsonl".into(), JournalCursor::default());
        idx.entry("deleted".into()).or_default().insert("t.jsonl".into(), JournalCursor::default());
        crate::store::write_json(&index_path, &idx).unwrap();
        let mut withdrawals = Withdrawals::new();
        withdrawals.entry("deleted".into()).or_default().insert("https://github.com/acme/api/pull/2".into());
        crate::store::write_json(&w_path, &withdrawals).unwrap();

        // Shared read transactions can overlap without blocking each other.
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        std::thread::scope(|s| {
            for _ in 0..2 {
                let p = &path;
                let b = barrier.clone();
                s.spawn(move || {
                    read_transaction(p, || {
                        b.wait();
                        let all: Associations = crate::store::read_json(p)?.unwrap_or_default();
                        assert!(all.contains_key("alive"));
                        Ok(())
                    }).unwrap();
                });
            }
        });

        let live = BTreeSet::from(["alive".to_string()]);
        let pruned = prune_deleted_in(dir.path(), &live).unwrap();
        assert_eq!(pruned, 3, "deleted removed from associations, journal index, and withdrawals");
        let all: Associations = crate::store::read_json(&path).unwrap().unwrap();
        assert!(all.contains_key("alive"));
        assert!(!all.contains_key("deleted"));
        assert!(all.contains_key("cloud:org:ws:remote"), "remote sessions are preserved");
        let idx: JournalIndex = crate::store::read_json(&index_path).unwrap().unwrap();
        assert!(idx.contains_key("alive") && !idx.contains_key("deleted"));
        let withdrawals: Withdrawals = crate::store::read_json(&w_path).unwrap().unwrap();
        assert!(!withdrawals.contains_key("deleted"));
    }

    #[test]
    fn batched_refresh_matches_per_session_across_missing_multiple_linked_and_remote_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        update(&path, "multi", vec![entry("api", 1, "b1"), entry("api", 2, "b1")]).unwrap();
        link_in(&path, "multi", linked(3, "other"), || Ok(|_: &str| true)).unwrap();
        update(&path, "cloud:org:ws:remote", vec![entry("api", 4, "b4")]).unwrap();
        let journal_dir = dir.path().join("sessions/from-journal");
        std::fs::create_dir_all(&journal_dir).unwrap();
        crate::store::append_line(&journal_dir.join("tab.jsonl"), &start("from-journal")).unwrap();
        crate::store::append_line(&journal_dir.join("tab.jsonl"), &completed("from-journal", 5)).unwrap();

        let ids: Vec<String> = vec![
            "multi".into(),
            "missing".into(),
            "from-journal".into(),
            "cloud:org:ws:remote".into(),
        ];
        let cwds = BTreeMap::from([
            ("multi".into(), "/wt/multi".into()),
            ("from-journal".into(), "/wt/journal".into()),
        ]);

        let (batched, _) = refresh(dir.path(), &ids, || Ok(cwds.clone()), || Ok(vec![]), BTreeMap::new()).unwrap();
        for id in &ids {
            let (single, _) = refresh(dir.path(), std::slice::from_ref(id), || Ok(cwds.clone()), || Ok(vec![]), BTreeMap::new()).unwrap();
            let batch_urls: Vec<(&str, bool)> = batched[id].iter().map(|a| (a.url.as_str(), a.linked)).collect();
            let single_urls: Vec<(&str, bool)> = single[id].iter().map(|a| (a.url.as_str(), a.linked)).collect();
            assert_eq!(batch_urls, single_urls, "session {id} mismatch");
        }
        assert_eq!(batched["multi"].len(), 3);
        assert!(batched["missing"].is_empty());
        assert_eq!(batched["from-journal"].len(), 1);
        assert_eq!(batched["from-journal"][0].number, 5);
        assert_eq!(batched["cloud:org:ws:remote"].len(), 1);
    }

    #[test]
    fn file_stamp_cache_invalidates_on_external_edit_truncation_corruption_and_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session-pr-associations.json");
        update(&path, "one", vec![entry("api", 1, "b1")]).unwrap();

        // Warm the cache.
        let (rows, _) = refresh(dir.path(), &["one".into()], || Ok(BTreeMap::new()), || Ok(vec![]), BTreeMap::new()).unwrap();
        assert_eq!(rows["one"].iter().map(|a| a.number).collect::<Vec<_>>(), vec![1]);

        // External atomic replacement adding a second PR must invalidate the cache immediately.
        let mut external: Associations = crate::store::read_json(&path).unwrap().unwrap();
        let added = entry("api", 2, "b1");
        external.entry("one".into()).or_default().insert(added.url.clone(), added);
        crate::store::write_json(&path, &external).unwrap();
        let (rows, _) = refresh(dir.path(), &["one".into()], || Ok(BTreeMap::new()), || Ok(vec![]), BTreeMap::new()).unwrap();
        assert_eq!(rows["one"].iter().map(|a| a.number).collect::<Vec<_>>(), vec![1, 2]);

        // External truncation to empty JSON object clears cached results.
        crate::store::write_atomic(&path, b"{}").unwrap();
        let (rows, _) = refresh(dir.path(), &["one".into()], || Ok(BTreeMap::new()), || Ok(vec![]), BTreeMap::new()).unwrap();
        assert!(rows["one"].is_empty());

        // External corruption returns an error instead of stale cache data.
        crate::store::write_atomic(&path, b"{not-valid-json").unwrap();
        assert!(refresh(dir.path(), &["one".into()], || Ok(BTreeMap::new()), || Ok(vec![]), BTreeMap::new()).is_err());

        // Repairing the file recovers cleanly.
        crate::store::write_json(&path, &external).unwrap();
        let (rows, _) = refresh(dir.path(), &["one".into()], || Ok(BTreeMap::new()), || Ok(vec![]), BTreeMap::new()).unwrap();
        assert_eq!(rows["one"].len(), 2);

        // External deletion returns empty associations rather than stale cache data.
        std::fs::remove_file(&path).unwrap();
        let (rows, _) = refresh(dir.path(), &["one".into()], || Ok(BTreeMap::new()), || Ok(vec![]), BTreeMap::new()).unwrap();
        assert!(rows["one"].is_empty());
    }
}
