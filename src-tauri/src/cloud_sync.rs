//! Two-way sync for a cloud workspace's local synced folder (PRO-139, PRO-143).
//!
//! Watches `<mirror>/files/` with a short debounce, filters every path through
//! `.gitignore`, `.terminalx-mirror-ignore` and [`crate::mirror_rules`],
//! suppresses echo events produced by cloud-to-local writes, and persists
//! pending uploads in `<mirror>/upload-queue.json` so edits made offline flush
//! automatically once the workspace reconnects.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer_opt, Config, DebounceEventResult, Debouncer};
use serde::{Deserialize, Serialize};

use crate::cloud_mirror::{etag, Mirror};
use crate::file_changes::Changes;
use crate::mirror_rules::{upload_forbidden, LocalIgnore};

const QUEUE_FILE: &str = "upload-queue.json";
const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(250);
const ECHO_TTL: Duration = Duration::from_secs(5);

/// One queued local-to-cloud file operation waiting to flush over `fs/1`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SyncOp {
    Write {
        path: String,
        expected_etag: Option<String>,
        local_etag: String,
        size: u64,
        queued_at_ms: u64,
    },
    Rename {
        from: String,
        to: String,
        expected_etag: Option<String>,
        queued_at_ms: u64,
    },
    Delete {
        path: String,
        expected_etag: Option<String>,
        queued_at_ms: u64,
    },
    Mkdir {
        path: String,
        queued_at_ms: u64,
    },
}

impl SyncOp {
    pub fn primary_path(&self) -> &str {
        match self {
            SyncOp::Write { path, .. } | SyncOp::Delete { path, .. } | SyncOp::Mkdir { path, .. } => path,
            SyncOp::Rename { to, .. } => to,
        }
    }

    pub fn touches(&self, path: &str) -> bool {
        match self {
            SyncOp::Write { path: p, .. } | SyncOp::Delete { path: p, .. } | SyncOp::Mkdir { path: p, .. } => p == path,
            SyncOp::Rename { from, to, .. } => from == path || to == path,
        }
    }
}

/// Persistent debounced upload queue stored in `<mirror>/upload-queue.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadQueue {
    pub v: u8,
    #[serde(default)]
    pub ops: Vec<SyncOp>,
}

impl UploadQueue {
    pub fn load(mirror_dir: &Path) -> Result<Self> {
        let path = mirror_dir.join(QUEUE_FILE);
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Self { v: 1, ops: Vec::new() }),
            Err(error) => return Err(error).context("read upload queue"),
        };
        let queue: Self = serde_json::from_slice(&bytes).context("parse upload queue")?;
        Ok(queue)
    }

    pub fn save(&self, mirror_dir: &Path) -> Result<()> {
        let path = mirror_dir.join(QUEUE_FILE);
        if self.ops.is_empty() {
            match std::fs::remove_file(&path) {
                Ok(()) => return Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(error).context("remove empty upload queue"),
            }
        }
        let mut stored = self.clone();
        stored.v = 1;
        crate::store::write_json(&path, &stored)
    }

    /// Add `op`, coalescing redundant edits to the same path while preserving
    /// the original `expected_etag` for optimistic concurrency.
    pub fn enqueue(&mut self, op: SyncOp) {
        self.v = 1;
        match op {
            SyncOp::Write { path, expected_etag, local_etag, size, queued_at_ms } => {
                // If there was an earlier Write or Delete for this path, keep its original expected_etag.
                for existing in &mut self.ops {
                    match existing {
                        SyncOp::Write { path: p, expected_etag: prev, local_etag: prev_local, size: prev_size, queued_at_ms: prev_at } if p == &path => {
                            if prev.is_none() {
                                *prev = expected_etag;
                            }
                            *prev_local = local_etag;
                            *prev_size = size;
                            *prev_at = queued_at_ms;
                            return;
                        }
                        SyncOp::Delete { path: p, expected_etag: prev, .. } if p == &path => {
                            let preserved = prev.take().or(expected_etag);
                            *existing = SyncOp::Write {
                                path,
                                expected_etag: preserved,
                                local_etag,
                                size,
                                queued_at_ms,
                            };
                            return;
                        }
                        _ => {}
                    }
                }
                self.ops.push(SyncOp::Write { path, expected_etag, local_etag, size, queued_at_ms });
            }
            SyncOp::Delete { path, expected_etag, queued_at_ms } => {
                // Deleting a newly created (never uploaded) file cancels its pending Write.
                let mut had_new_write = false;
                let mut preserved_expected = expected_etag;
                self.ops.retain(|existing| match existing {
                    SyncOp::Write { path: p, expected_etag: prev, .. } if p == &path => {
                        if prev.is_none() {
                            had_new_write = true;
                        } else if preserved_expected.is_none() {
                            preserved_expected = prev.clone();
                        }
                        false
                    }
                    SyncOp::Mkdir { path: p, .. } if p == &path => {
                        had_new_write = true;
                        false
                    }
                    SyncOp::Delete { path: p, expected_etag: prev, .. } if p == &path => {
                        if preserved_expected.is_none() {
                            preserved_expected = prev.clone();
                        }
                        false
                    }
                    _ => true,
                });
                if !had_new_write || preserved_expected.is_some() {
                    self.ops.push(SyncOp::Delete { path, expected_etag: preserved_expected, queued_at_ms });
                }
            }
            SyncOp::Rename { from, to, expected_etag, queued_at_ms } => {
                // Remove stale Delete on `from` or Write on `to` superseded by this rename.
                self.ops.retain(|existing| !matches!(existing, SyncOp::Delete { path, .. } if path == &from));
                self.ops.push(SyncOp::Rename { from, to, expected_etag, queued_at_ms });
            }
            SyncOp::Mkdir { path, queued_at_ms } => {
                if !self.ops.iter().any(|existing| matches!(existing, SyncOp::Mkdir { path: p, .. } if p == &path)) {
                    self.ops.push(SyncOp::Mkdir { path, queued_at_ms });
                }
            }
        }
    }

    pub fn remove_matching(&mut self, op: &SyncOp) -> bool {
        let before = self.ops.len();
        self.ops.retain(|item| item != op);
        self.ops.len() != before
    }

    pub fn ready_ops(&self, paused: &BTreeSet<String>) -> Vec<SyncOp> {
        self.ops
            .iter()
            .filter(|op| match op {
                SyncOp::Rename { from, to, .. } => !paused.contains(from) && !paused.contains(to),
                _ => !paused.contains(op.primary_path()),
            })
            .cloned()
            .collect()
    }
}

/// Payload read from disk for an upload, after safety & ignore checks pass.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadPayload {
    pub path: String,
    pub data_b64: String,
    pub size: u64,
    pub etag: String,
    pub expected_etag: Option<String>,
}

/// Event emitted to the frontend whenever the local watcher adds/updates queued uploads.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueueChangedEvent {
    pub organization_id: String,
    pub workspace_id: String,
    pub pending: usize,
}

#[derive(Debug, Clone)]
struct EchoEntry {
    /// `Some(etag)` for a cloud-to-local file write; `None` for a cloud-to-local delete.
    etag: Option<String>,
    expires_at: Instant,
}

#[derive(Default)]
struct EchoLedger {
    entries: HashMap<(PathBuf, String), EchoEntry>,
}

static ECHOES: LazyLock<Mutex<EchoLedger>> = LazyLock::new(Default::default);

fn canonical_root(files_root: &Path) -> PathBuf {
    crate::paths::canonicalize(files_root).unwrap_or_else(|_| files_root.to_path_buf())
}

/// Record that cloud-to-local sync just wrote `relative` with `content_etag`.
/// Watcher events for that same content within the echo window are suppressed.
pub fn note_remote_write(files_root: &Path, relative: &str, content_etag: &str) {
    let mut ledger = ECHOES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();
    ledger.entries.retain(|_, entry| entry.expires_at > now);
    ledger.entries.insert(
        (canonical_root(files_root), relative.to_string()),
        EchoEntry { etag: Some(content_etag.to_ascii_lowercase()), expires_at: now + ECHO_TTL },
    );
}

/// Record that cloud-to-local sync just deleted `relative`.
pub fn note_remote_delete(files_root: &Path, relative: &str) {
    let mut ledger = ECHOES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();
    ledger.entries.retain(|_, entry| entry.expires_at > now);
    ledger.entries.insert(
        (canonical_root(files_root), relative.to_string()),
        EchoEntry { etag: None, expires_at: now + ECHO_TTL },
    );
}

/// True if `relative` matches a recent cloud-to-local write/delete echo.
#[cfg(test)]
pub fn is_remote_echo(files_root: &Path, relative: &str, current_etag: Option<&str>) -> bool {
    is_remote_echo_with_root(&canonical_root(files_root), relative, current_etag)
}

fn is_remote_echo_with_root(canonical_files_root: &Path, relative: &str, current_etag: Option<&str>) -> bool {
    let mut ledger = ECHOES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if ledger.entries.is_empty() {
        return false;
    }
    let now = Instant::now();
    ledger.entries.retain(|_, entry| entry.expires_at > now);
    let key = (canonical_files_root.to_path_buf(), relative.to_string());
    let Some(entry) = ledger.entries.get(&key) else { return false };
    match (&entry.etag, current_etag) {
        (Some(expected), Some(actual)) => expected.eq_ignore_ascii_case(actual),
        (None, None) => true,
        _ => false,
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Convert an absolute filesystem path under `files_root` into a plain
/// workspace-relative `/`-separated path. Returns `None` if outside `files_root`,
/// at the root itself, or traversing a symlink.
fn relative_under_with_root(files_root: &Path, root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).or_else(|_| path.strip_prefix(files_root)).ok()?;
    let mut parts = Vec::new();
    let mut cursor = root.to_path_buf();
    for component in rel.components() {
        let std::path::Component::Normal(part) = component else { return None };
        let name = part.to_str()?;
        if name.is_empty() || name.contains(['\0', '\\']) {
            return None;
        }
        cursor.push(part);
        if std::fs::symlink_metadata(&cursor).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return None;
        }
        parts.push(name);
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Inspect a batch of locally changed paths and append any non-ignored,
/// non-echoed operations to `UploadQueue`. Detects renames when an owned file
/// disappears and a new file with the exact same content hash appears in the
/// same batch.
pub fn enqueue_changed_paths(mirror: &Mirror, changed_abs: &[PathBuf]) -> Result<usize> {
    if !mirror.is_enabled()? {
        return Ok(0);
    }
    let files_root = mirror.files();
    let canonical_files_root = canonical_root(&files_root);
    let ignore = LocalIgnore::load(&files_root);
    let owned = mirror.owned_signatures()?;
    let paused = mirror.paused_conflict_paths()?;
    let mut queue = UploadQueue::load(mirror.dir())?;
    let mut seen_rel = BTreeSet::new();

    for abs in changed_abs {
        if let Some(rel) = relative_under_with_root(&files_root, &canonical_files_root, abs) {
            seen_rel.insert(rel);
        }
    }

    // Collect deleted owned paths, new files, modified owned files, and new dirs.
    let mut deleted_owned: Vec<(String, String)> = Vec::new();
    let mut created_files: Vec<(String, String, u64)> = Vec::new();
    let mut modified_files: Vec<(String, String, String, u64)> = Vec::new();
    let mut created_dirs: Vec<String> = Vec::new();

    for rel in seen_rel {
        if paused.contains(&rel) {
            continue;
        }
        let full = files_root.join(&rel);
        match std::fs::symlink_metadata(&full) {
            Ok(meta) if meta.file_type().is_symlink() => continue,
            Ok(meta) if meta.is_dir() => {
                if !upload_forbidden(&rel, true, &ignore) && !owned.keys().any(|k| k.starts_with(&format!("{rel}/"))) {
                    created_dirs.push(rel);
                }
            }
            Ok(meta) if meta.is_file() => {
                if upload_forbidden(&rel, false, &ignore) {
                    continue;
                }
                if meta.len() as usize > crate::cloud_mirror::MAX_FILE_BYTES_PUB {
                    continue;
                }
                // Fast path: untouched owned file whose `(size, modified_ns)` matches
                // what the mirror last synced needs neither a read nor a SHA-256 hash.
                if let Some((_, expected_sig)) = owned.get(&rel) {
                    if crate::cloud_mirror::signature(&meta) == *expected_sig {
                        continue;
                    }
                }
                let Ok(bytes) = std::fs::read(&full) else { continue };
                let content_etag = etag(&bytes);
                if is_remote_echo_with_root(&canonical_files_root, &rel, Some(&content_etag)) {
                    continue;
                }
                if let Some((base_etag, _)) = owned.get(&rel) {
                    if base_etag.eq_ignore_ascii_case(&content_etag) {
                        // Content matches the last synced version: echo or untouched rewrite.
                        continue;
                    }
                    modified_files.push((rel, base_etag.clone(), content_etag, bytes.len() as u64));
                } else {
                    created_files.push((rel, content_etag, bytes.len() as u64));
                }
            }
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if is_remote_echo_with_root(&canonical_files_root, &rel, None) {
                    continue;
                }
                if let Some((base_etag, _)) = owned.get(&rel) {
                    if !upload_forbidden(&rel, false, &ignore) {
                        deleted_owned.push((rel, base_etag.clone()));
                    }
                } else {
                    // A newly queued file was deleted before flushing: cancel its pending Write.
                    queue.enqueue(SyncOp::Delete { path: rel, expected_etag: None, queued_at_ms: now_ms() });
                }
            }
            Err(_) => continue,
        }
    }

    let at = now_ms();
    // Match 1-to-1 renames where a deleted owned file has the exact same content hash as a new file.
    let mut matched_deleted = BTreeSet::new();
    let mut matched_created = BTreeSet::new();
    for (del_idx, (from, base_etag)) in deleted_owned.iter().enumerate() {
        if let Some((cre_idx, (to, _, _))) = created_files
            .iter()
            .enumerate()
            .find(|(idx, (_, content_etag, _))| !matched_created.contains(idx) && content_etag.eq_ignore_ascii_case(base_etag))
        {
            matched_deleted.insert(del_idx);
            matched_created.insert(cre_idx);
            queue.enqueue(SyncOp::Rename {
                from: from.clone(),
                to: to.clone(),
                expected_etag: Some(base_etag.clone()),
                queued_at_ms: at,
            });
        }
    }

    for dir in created_dirs {
        queue.enqueue(SyncOp::Mkdir { path: dir, queued_at_ms: at });
    }
    for (idx, (path, base_etag)) in deleted_owned.into_iter().enumerate() {
        if !matched_deleted.contains(&idx) {
            queue.enqueue(SyncOp::Delete { path, expected_etag: Some(base_etag), queued_at_ms: at });
        }
    }
    for (path, base_etag, local_etag, size) in modified_files {
        queue.enqueue(SyncOp::Write { path, expected_etag: Some(base_etag), local_etag, size, queued_at_ms: at });
    }
    for (idx, (path, local_etag, size)) in created_files.into_iter().enumerate() {
        if !matched_created.contains(&idx) {
            queue.enqueue(SyncOp::Write { path, expected_etag: None, local_etag, size, queued_at_ms: at });
        }
    }

    queue.save(mirror.dir())?;
    Ok(queue.ops.len())
}

/// Full local walk against `record.owned`, queueing any offline edits,
/// creations, deletions, or renames that happened while disconnected or closed.
pub fn scan_local_into_queue(mirror: &Mirror) -> Result<UploadQueue> {
    if !mirror.is_enabled()? {
        return Ok(UploadQueue { v: 1, ops: Vec::new() });
    }
    let files_root = mirror.files();
    let ignore = LocalIgnore::load(&files_root);
    let owned = mirror.owned_signatures()?;
    let mut discovered = Vec::new();
    let mut present_files = BTreeSet::new();

    if files_root.is_dir() {
        let mut frontier = vec![(files_root.clone(), String::new(), 0usize)];
        while let Some((dir, prefix, depth)) = frontier.pop() {
            if depth > 32 {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.filter_map(Result::ok) {
                let Ok(kind) = entry.file_type() else { continue };
                if kind.is_symlink() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
                if kind.is_dir() {
                    if upload_forbidden(&rel, true, &ignore) {
                        continue;
                    }
                    frontier.push((entry.path(), rel, depth + 1));
                } else if kind.is_file() {
                    if upload_forbidden(&rel, false, &ignore) {
                        continue;
                    }
                    // Skip re-statting and re-checking path components for owned files
                    // whose `(size, modified_ns)` still matches the synced signature.
                    let untouched = owned
                        .get(&rel)
                        .is_some_and(|(_, expected_sig)| {
                            entry.metadata().ok().is_some_and(|meta| {
                                crate::cloud_mirror::signature(&meta) == *expected_sig
                            })
                        });
                    present_files.insert(rel);
                    if !untouched {
                        discovered.push(entry.path());
                    }
                }
            }
        }
    }

    // Any owned file no longer present on disk is passed as a missing path so
    // `enqueue_changed_paths` detects deletions and renames uniformly.
    for path in owned.keys() {
        if !present_files.contains(path) {
            discovered.push(files_root.join(path));
        }
    }

    if !discovered.is_empty() {
        enqueue_changed_paths(mirror, &discovered)?;
    }
    UploadQueue::load(mirror.dir())
}

struct ActiveWatcher {
    _debouncer: Debouncer<Changes>,
}

/// Manages live debounced filesystem watchers for writable synced cloud workspaces.
#[derive(Default)]
pub struct SyncWatchers {
    active: Mutex<HashMap<(String, String), ActiveWatcher>>,
}

impl SyncWatchers {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start watching `files/` for `(org_id, ws_id)`. Idempotent: replaces any
    /// previous watcher for the same workspace.
    pub fn start(
        &self,
        home: PathBuf,
        org_id: &str,
        ws_id: &str,
        debounce: Option<Duration>,
        on_change: Option<Arc<dyn Fn(QueueChangedEvent) + Send + Sync>>,
    ) -> Result<()> {
        let mirror = Mirror::at(&home, org_id, ws_id)?;
        if !mirror.is_enabled()? {
            bail!("the mirror is off");
        }
        let files_root = mirror.files();
        crate::store::ensure_dir(files_root.clone())?;

        let org = org_id.to_string();
        let ws = ws_id.to_string();
        let callback_home = home.clone();
        let mut debouncer = new_debouncer_opt::<_, Changes>(Config::default().with_timeout(debounce.unwrap_or(DEFAULT_DEBOUNCE)), move |result: DebounceEventResult| {
            let Ok(events) = result else { return };
            let paths: Vec<PathBuf> = events.into_iter().map(|event| event.path).collect();
            if paths.is_empty() {
                return;
            }
            let Ok(mirror) = Mirror::at(&callback_home, &org, &ws) else { return };
            let Ok(pending) = enqueue_changed_paths(&mirror, &paths) else { return };
            if pending > 0 {
                if let Some(cb) = &on_change {
                    cb(QueueChangedEvent {
                        organization_id: org.clone(),
                        workspace_id: ws.clone(),
                        pending,
                    });
                }
            }
        })
        .context("start local sync watcher")?;

        debouncer
            .watcher()
            .watch(&files_root, RecursiveMode::Recursive)
            .with_context(|| format!("watch {}", files_root.display()))?;

        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert((org_id.to_string(), ws_id.to_string()), ActiveWatcher { _debouncer: debouncer });
        Ok(())
    }

    pub fn stop(&self, org_id: &str, ws_id: &str) {
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&(org_id.to_string(), ws_id.to_string()));
    }

    pub fn is_watching(&self, org_id: &str, ws_id: &str) -> bool {
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(&(org_id.to_string(), ws_id.to_string()))
    }
}

/// Remove the persisted queue file (called when a mirror is removed/purged).
pub fn clear_queue(mirror_dir: &Path) {
    let _ = std::fs::remove_file(mirror_dir.join(QUEUE_FILE));
}

/// Remove any queued upload operations touching `path` (e.g. when a conflict pauses it).
pub fn remove_path_from_queue(mirror_dir: &Path, path: &str) -> Result<()> {
    let mut queue = UploadQueue::load(mirror_dir)?;
    let before = queue.ops.len();
    queue.ops.retain(|op| !op.touches(path));
    if queue.ops.len() != before {
        queue.save(mirror_dir)?;
    }
    Ok(())
}

/// Snapshot of the current upload queue for a workspace.
pub fn list_queue(mirror: &Mirror) -> Result<Vec<SyncOp>> {
    let paused = mirror.paused_conflict_paths()?;
    let queue = UploadQueue::load(mirror.dir())?;
    Ok(queue.ready_ops(&paused))
}

/// Remove a completed operation from the persistent queue and record its
/// updated cloud state in `mirror.json`.
pub fn ack_op(mirror: &Mirror, op: &SyncOp, new_etag: Option<&str>, new_version: Option<&str>, size: Option<u64>) -> Result<usize> {
    match op {
        SyncOp::Write { path, .. } => {
            if let (Some(tag), Some(version)) = (new_etag, new_version) {
                mirror.record_uploaded(path, tag, version, size.unwrap_or(0))?;
            }
        }
        SyncOp::Delete { path, .. } => {
            mirror.record_deleted(path)?;
        }
        SyncOp::Rename { from, to, .. } => {
            mirror.record_renamed(from, to, new_etag, new_version)?;
        }
        SyncOp::Mkdir { .. } => {}
    }
    let mut queue = UploadQueue::load(mirror.dir())?;
    queue.remove_matching(op);
    queue.save(mirror.dir())?;
    Ok(queue.ops.len())
}

/// Read a local file for upload after checking ignore and safety rules.
pub fn read_upload_payload(mirror: &Mirror, relative: &str) -> Result<UploadPayload> {
    let ignore = LocalIgnore::load(&mirror.files());
    if upload_forbidden(relative, false, &ignore) {
        bail!("{relative} is excluded from upload");
    }
    mirror.read_for_upload(relative)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::mpsc;

    fn setup_mirror() -> (tempfile::TempDir, PathBuf, Mirror) {
        let dir = tempfile::tempdir().unwrap();
        let home = crate::paths::canonicalize(dir.path()).unwrap();
        let mirror = Mirror::at(&home, "org-1", "ws-1").unwrap();
        mirror.enable_as("acct-1").unwrap();
        (dir, home, mirror)
    }

    fn seed_remote(mirror: &Mirror, files: &[(&str, &str)]) {
        let mut entries = Vec::new();
        let mut etags = BTreeMap::new();
        for (path, content) in files {
            let bytes = content.as_bytes();
            let tag = etag(bytes);
            entries.push(crate::cloud_mirror::Entry {
                path: (*path).into(),
                size: bytes.len() as u64,
                version: format!("v1-{path}"),
                executable: false,
            });
            mirror.stage(path, bytes, bytes.len() as u64, &tag).unwrap();
            etags.insert((*path).to_string(), tag);
        }
        let manifest = crate::cloud_mirror::Manifest {
            manifest_id: "m1".into(),
            repositories: vec![],
            entries,
            truncated: false,
        };
        mirror.publish(&manifest, &etags).unwrap();
    }

    #[test]
    fn offline_queue_persists_and_coalesces_edits() {
        let (_dir, _home, mirror) = setup_mirror();
        let mut queue = UploadQueue::load(mirror.dir()).unwrap();
        assert!(queue.ops.is_empty());

        queue.enqueue(SyncOp::Write {
            path: "src/app.ts".into(),
            expected_etag: Some("etag-v1".into()),
            local_etag: "etag-v2".into(),
            size: 10,
            queued_at_ms: 1,
        });
        queue.enqueue(SyncOp::Write {
            path: "src/app.ts".into(),
            expected_etag: Some("etag-v2".into()),
            local_etag: "etag-v3".into(),
            size: 14,
            queued_at_ms: 2,
        });
        // A newly created file then deleted cancels itself out.
        queue.enqueue(SyncOp::Write {
            path: "tmp.txt".into(),
            expected_etag: None,
            local_etag: "etag-tmp".into(),
            size: 3,
            queued_at_ms: 3,
        });
        queue.enqueue(SyncOp::Delete {
            path: "tmp.txt".into(),
            expected_etag: None,
            queued_at_ms: 4,
        });
        queue.save(mirror.dir()).unwrap();

        let reloaded = UploadQueue::load(mirror.dir()).unwrap();
        assert_eq!(reloaded.ops.len(), 1);
        assert_eq!(
            reloaded.ops[0],
            SyncOp::Write {
                path: "src/app.ts".into(),
                expected_etag: Some("etag-v1".into()),
                local_etag: "etag-v3".into(),
                size: 14,
                queued_at_ms: 2,
            }
        );
    }

    #[test]
    fn echo_suppression_ignores_cloud_writes_and_deletes() {
        let (_dir, _home, mirror) = setup_mirror();
        seed_remote(&mirror, &[("a.txt", "from-cloud\n")]);

        // Publish already recorded an echo AND owns the file with the same content hash.
        let count = enqueue_changed_paths(&mirror, &[mirror.files().join("a.txt")]).unwrap();
        assert_eq!(count, 0, "cloud-to-local write must not re-upload");

        // Explicit remote delete echo suppression:
        note_remote_delete(&mirror.files(), "gone.txt");
        assert!(is_remote_echo(&mirror.files(), "gone.txt", None));
        assert!(!is_remote_echo(&mirror.files(), "gone.txt", Some("other")));

        // Editing the file locally with new content IS NOT an echo and gets queued.
        std::fs::write(mirror.files().join("a.txt"), "local-edit\n").unwrap();
        let count = enqueue_changed_paths(&mirror, &[mirror.files().join("a.txt")]).unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn ignore_rules_never_enqueue_ignored_or_secret_paths() {
        let (_dir, _home, mirror) = setup_mirror();
        seed_remote(
            &mirror,
            &[
                (".gitignore", "node_modules/\n*.log\n"),
                (".terminalx-mirror-ignore", "local-scratch/\n"),
                ("src/main.rs", "fn main() {}\n"),
            ],
        );

        std::fs::create_dir_all(mirror.files().join("node_modules/pkg")).unwrap();
        std::fs::write(mirror.files().join("node_modules/pkg/index.js"), "x").unwrap();
        std::fs::write(mirror.files().join("app.log"), "log").unwrap();
        std::fs::create_dir_all(mirror.files().join("local-scratch")).unwrap();
        std::fs::write(mirror.files().join("local-scratch/notes.md"), "scratch").unwrap();
        std::fs::write(mirror.files().join(".env"), "SECRET=1").unwrap();
        std::fs::write(mirror.files().join("src/new.rs"), "pub fn ok() {}\n").unwrap();

        let queue = scan_local_into_queue(&mirror).unwrap();
        assert_eq!(queue.ops.len(), 1);
        assert_eq!(queue.ops[0].primary_path(), "src/new.rs");
        assert!(read_upload_payload(&mirror, "app.log").is_err());
        assert!(read_upload_payload(&mirror, ".env").is_err());
        assert!(read_upload_payload(&mirror, "src/new.rs").is_ok());
    }

    #[test]
    fn scan_detects_offline_edits_deletes_and_renames() {
        let (_dir, _home, mirror) = setup_mirror();
        seed_remote(&mirror, &[("old.txt", "same-body\n"), ("del.txt", "bye\n"), ("edit.txt", "v1\n")]);

        std::fs::rename(mirror.files().join("old.txt"), mirror.files().join("moved.txt")).unwrap();
        std::fs::remove_file(mirror.files().join("del.txt")).unwrap();
        std::fs::write(mirror.files().join("edit.txt"), "v2\n").unwrap();

        let queue = scan_local_into_queue(&mirror).unwrap();
        assert!(queue.ops.iter().any(|op| matches!(op, SyncOp::Rename { from, to, .. } if from == "old.txt" && to == "moved.txt")));
        assert!(queue.ops.iter().any(|op| matches!(op, SyncOp::Delete { path, .. } if path == "del.txt")));
        assert!(queue.ops.iter().any(|op| matches!(op, SyncOp::Write { path, expected_etag: Some(_), .. } if path == "edit.txt")));
    }

    #[test]
    fn watcher_detects_local_save_within_debounce() {
        let (_dir, home, mirror) = setup_mirror();
        seed_remote(&mirror, &[("hello.txt", "initial\n")]);

        let watchers = SyncWatchers::new();
        let (tx, rx) = mpsc::channel();
        watchers
            .start(
                home.clone(),
                "org-1",
                "ws-1",
                Some(Duration::from_millis(80)),
                Some(Arc::new(move |event| {
                    let _ = tx.send(event);
                })),
            )
            .unwrap();
        assert!(watchers.is_watching("org-1", "ws-1"));

        // Give the OS watcher a brief moment to register.
        std::thread::sleep(Duration::from_millis(100));
        std::fs::write(mirror.files().join("hello.txt"), "updated locally\n").unwrap();

        let event = rx.recv_timeout(Duration::from_secs(2)).expect("watcher emits within 2s");
        assert_eq!(event.organization_id, "org-1");
        assert_eq!(event.workspace_id, "ws-1");
        assert!(event.pending >= 1);

        let ops = list_queue(&mirror).unwrap();
        assert!(ops.iter().any(|op| matches!(op, SyncOp::Write { path, expected_etag: Some(_), .. } if path == "hello.txt")));
        watchers.stop("org-1", "ws-1");
        assert!(!watchers.is_watching("org-1", "ws-1"));
    }

    #[test]
    fn scan_local_into_queue_skips_unchanged_owned_files_and_queues_edits_and_deletes() {
        let (_dir, _home, mirror) = setup_mirror();
        seed_remote(&mirror, &[("a.txt", "alpha"), ("b.txt", "bravo")]);

        // Unchanged owned files produce an empty upload queue via signature fast-path.
        let clean = scan_local_into_queue(&mirror).unwrap();
        assert!(clean.ops.is_empty());

        // Modifying one file and deleting another enqueues both changes accurately.
        std::fs::write(mirror.files().join("a.txt"), "alpha-modified").unwrap();
        std::fs::remove_file(mirror.files().join("b.txt")).unwrap();
        let dirty = scan_local_into_queue(&mirror).unwrap();
        assert!(dirty.ops.iter().any(|op| matches!(op, SyncOp::Write { path, .. } if path == "a.txt")));
        assert!(dirty.ops.iter().any(|op| matches!(op, SyncOp::Delete { path, .. } if path == "b.txt")));
    }
}
