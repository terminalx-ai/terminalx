//! `fs/1` on the runtime (PRO-24): the workspace's files, served to attached
//! clients over the relay (docs/CLOUD-FILES.md).
//!
//! Paths are workspace-relative and resolved here, never by the client:
//! lexically (no root, drive or `..`), then through symlinks, and a path
//! that resolves outside the workspace is `path_forbidden`. A symlink that
//! leaves the workspace is listed as a link that escapes and never followed.
//!
//! Every response fits the relay's 1 MiB frame, double base64 included:
//! - reads and writes move in parts of at most [`PART_BYTES`]; a file is
//!   read part by part under one `version`, and a large write is staged
//!   part by part outside the workspace, then committed at once;
//! - search results and listings are capped, and say so.
//!
//! Writes are optimistic: `expectedEtag` must match the file's content hash,
//! so an edit made meanwhile (by an agent, or another device) is a
//! `conflict` for the client to resolve, never silently overwritten.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::machine::WorktreeRegistration;
use super::protocol::{valid_client_request_id, RpcError};

/// Raw bytes per read or write part. Base64 in the JSON answer, sealed and
/// base64 again for the relay, keeps a part well under its 1 MiB frame.
pub const PART_BYTES: usize = 384 * 1024;
/// Largest editor file read or written remotely, in parts.
pub const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
/// Media reads stream to disk; retain a finite transfer ceiling independent of editor buffers.
const MAX_MEDIA_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_LIST_ENTRIES: usize = 5000;
/// Serialized entries per `fs.list` answer; a frame must cross the relay.
const LIST_RESPONSE_BYTES: usize = 384 * 1024;
/// Changed paths per `fs.changed`; a larger burst is `overflow: true`,
/// which tells the client to re-read what it shows.
const MAX_CHANGED_PATHS: usize = 1000;
const CHANGED_PATHS_BYTES: usize = 128 * 1024;
/// Files up to this size carry an `etag` in `fs.stat` and `fs.list`-free
/// reads; larger ones are hashed only when read from the start.
const STAT_ETAG_BYTES: u64 = 4 * 1024 * 1024;
const SNIFF_BYTES: usize = 8192;
const DEFAULT_SEARCH_RESULTS: usize = 200;
const MAX_SEARCH_RESULTS: usize = 1000;
/// Serialized hits per `fs.search` answer, before it reports `capped`.
const SEARCH_RESPONSE_BYTES: usize = 384 * 1024;
/// Matches kept per hit; a minified line can hold thousands.
const MAX_MATCHES_PER_HIT: usize = 32;
const MAX_UPLOADS_PER_DEVICE: usize = 4;
const UPLOAD_TTL: Duration = Duration::from_secs(10 * 60);
/// Concurrent `fs.watch` subscriptions per connection.
pub const MAX_WATCHES_PER_PEER: usize = 8;

/// A large write in progress: parts appended to a file outside the workspace.
struct Upload {
    file: PathBuf,
    received: u64,
    touched: Instant,
}

pub struct WorkspaceFiles {
    root: PathBuf,
    machine_project: bool,
    /// A machine project's linked checkouts. An external path is authorized
    /// only while its Git registration still points to that checkout.
    worktrees: RwLock<Vec<WorktreeRegistration>>,
    /// Staged uploads live here, outside the workspace, so a half-sent file
    /// is never seen by the tree, Git or an agent.
    staging: PathBuf,
    uploads: Mutex<HashMap<(String, String), Upload>>,
    /// Searches in flight by (connection, searchId), to cancel.
    searches: Mutex<HashMap<(u64, String), Arc<AtomicBool>>>,
}

impl Drop for WorkspaceFiles {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.staging);
    }
}

impl WorkspaceFiles {
    /// `root` is canonical.
    pub fn new(root: PathBuf) -> Self {
        let staging = std::env::temp_dir().join(format!("terminalx-uploads-{}", uuid::Uuid::new_v4().simple()));
        Self { root, machine_project: false, worktrees: RwLock::new(Vec::new()), staging, uploads: Mutex::new(HashMap::new()), searches: Mutex::new(HashMap::new()) }
    }

    pub(super) fn for_machine_project(root: PathBuf) -> Self {
        let mut files = Self::new(root);
        files.machine_project = true;
        files
    }

    /// The folder every relative path is resolved in.
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(super) fn set_worktrees(&self, worktrees: Vec<WorktreeRegistration>) {
        *self.worktrees.write().unwrap() = worktrees;
    }

    pub(super) fn worktrees_snapshot(&self) -> Vec<WorktreeRegistration> {
        self.worktrees.read().unwrap().clone()
    }

    pub fn containing_worktree(&self, path: &Path) -> Option<PathBuf> {
        self.worktrees.read().unwrap().iter()
            .filter(|worktree| path.starts_with(&worktree.path) && worktree.is_current())
            .max_by_key(|worktree| worktree.path.as_os_str().len())
            .map(|worktree| worktree.path.clone())
    }

    /// The folder `path` is inside: the root, or one of the outside
    /// worktrees. Compared by components, so `/a/bc` is not inside `/a/b`.
    fn base(&self, path: &Path) -> Option<PathBuf> {
        if path.starts_with(&self.root) {
            return Some(self.root.clone());
        }
        self.containing_worktree(path)
    }

    /// Whether `path` (canonical) is inside the root or an outside worktree.
    pub fn contains(&self, path: &Path) -> bool {
        self.base(path).is_some()
    }

    fn is_base(&self, path: &Path) -> bool {
        path == self.root || self.containing_worktree(path).as_deref() == Some(path)
    }

    /// Recursive removal and directory renames can take a checkout with
    /// them. Discover current roots so newly registered checkouts are also
    /// protected, even when the lookup cache predates their registration.
    fn protect_directory(&self, path: &Path) -> Result<(), RpcError> {
        if !self.machine_project {
            return Ok(());
        }
        let project_roots = super::machine::registered()?.into_iter().map(|project| {
            crate::paths::canonicalize(&project.path).unwrap_or_else(|_| PathBuf::from(project.path))
        });
        let contains_checkout = std::iter::once(self.root.clone())
            .chain(project_roots.filter(|root| root != &self.root))
            .any(|root| root.starts_with(path) || super::machine::registered_worktree_paths(&root).any(|worktree| worktree.starts_with(path)));
        if contains_checkout {
            return Err(RpcError::new("path_forbidden", "the directory contains a protected project or worktree"));
        }
        Ok(())
    }

    // ---- paths -----------------------------------------------------------

    /// A workspace-relative path, lexically: no root, drive or `..`. An
    /// absolute one only names a file in an outside worktree.
    pub fn lexical(&self, relative: &str) -> Result<PathBuf, RpcError> {
        if relative.len() > 4096 || relative.contains('\0') {
            return Err(RpcError::new("path_forbidden", "invalid path"));
        }
        let mut clean = PathBuf::new();
        let mut absolute = false;
        for (index, component) in Path::new(relative).components().enumerate() {
            match component {
                Component::Normal(part) => clean.push(part),
                Component::CurDir => {}
                // On Windows an absolute path is a drive (`C:`) and then its root.
                Component::Prefix(_) if index == 0 && Path::new(relative).is_absolute() => clean.push(component),
                Component::RootDir if index == 0 || (index == 1 && matches!(clean.components().next(), Some(Component::Prefix(_)))) => {
                    absolute = true;
                    clean.push(Component::RootDir);
                }
                _ => return Err(RpcError::new("path_forbidden", "paths are workspace-relative and may not leave it")),
            }
        }
        if absolute {
            // Lexically inside one of the project's own worktrees, or nothing.
            return match self.base(&clean) {
                Some(base) if base != self.root => Ok(clean),
                _ => Err(RpcError::new("path_forbidden", "paths are workspace-relative and may not leave it")),
            };
        }
        Ok(self.root.join(clean))
    }

    /// An existing path, resolved through symlinks, still inside the workspace.
    pub fn existing_path(&self, relative: &str) -> Result<PathBuf, RpcError> {
        let path = self.lexical(relative)?;
        let resolved = crate::paths::canonicalize(&path).map_err(|_| RpcError::not_found("no such path"))?;
        if self.base(&resolved).is_none() {
            return Err(RpcError::new("path_forbidden", "the path resolves outside the workspace"));
        }
        Ok(resolved)
    }

    /// A directory entry itself, not what it may link to: its parent must
    /// resolve inside the workspace.
    fn entry_path(&self, relative: &str) -> Result<PathBuf, RpcError> {
        let path = self.lexical(relative)?;
        if path == self.root {
            return Err(RpcError::new("path_forbidden", "the workspace root cannot be replaced"));
        }
        let parent = path.parent().ok_or_else(|| RpcError::new("path_forbidden", "invalid path"))?;
        let parent = crate::paths::canonicalize(parent).map_err(|_| RpcError::not_found("the parent directory does not exist"))?;
        if self.base(&parent).is_none() {
            return Err(RpcError::new("path_forbidden", "the path resolves outside the workspace"));
        }
        let entry = parent.join(path.file_name().expect("a normal component"));
        if self.is_base(&entry) {
            return Err(RpcError::new("path_forbidden", "the workspace root cannot be replaced"));
        }
        Ok(entry)
    }

    /// A path to write through: a symlink there must point inside the workspace.
    fn new_path(&self, relative: &str) -> Result<PathBuf, RpcError> {
        let path = self.entry_path(relative)?;
        if std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return self.existing_path(relative);
        }
        Ok(path)
    }

    /// How a client names `path`: relative to the root, or, in an outside
    /// worktree, absolute.
    pub fn relative(&self, path: &Path) -> String {
        match path.strip_prefix(&self.root) {
            // Workspace paths go to a client with `/` whatever this computer
            // spells them with: it may be another system.
            Ok(inside) => inside.components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"),
            // An outside worktree by its absolute path, as this computer names it.
            Err(_) => path.to_string_lossy().into_owned(),
        }
    }

    /// Whether a changed path may be named to a client: none of its existing
    /// ancestors below the root is a symlink that leaves the workspace (a
    /// recursive watcher may have followed one).
    pub fn visible(&self, path: &Path) -> bool {
        let Some(base) = self.base(path) else { return false };
        let Ok(relative) = path.strip_prefix(&base) else { return false };
        let mut at = base.clone();
        for component in relative.components() {
            let Component::Normal(part) = component else { return false };
            at.push(part);
            match std::fs::symlink_metadata(&at) {
                Ok(meta) if meta.file_type().is_symlink() => match crate::paths::canonicalize(&at) {
                    Ok(target) if self.base(&target).is_some() => {}
                    // Dangling or outside: the link itself may be named, nothing under it.
                    _ => return at == path,
                },
                Ok(_) => {}
                // Deleted meanwhile; what is left of the path was checked.
                Err(_) => return true,
            }
        }
        true
    }

    // ---- reads -----------------------------------------------------------

    /// One level of a directory, by name, at most [`MAX_LIST_ENTRIES`] and
    /// [`LIST_RESPONSE_BYTES`] (`truncated`). Entry paths extend the path
    /// asked for, not where a symlinked directory resolves, so a link to an
    /// ancestor is just another level. A symlink is described by what it
    /// points at when that is inside the workspace, and as an escaping link
    /// otherwise.
    pub fn list(&self, params: &Value) -> Result<Value, RpcError> {
        let requested = params.get("path").and_then(Value::as_str).unwrap_or("");
        let dir = self.existing_path(requested)?;
        if !dir.is_dir() {
            return Err(RpcError::invalid("not a directory"));
        }
        let base = self.relative(&self.lexical(requested)?);
        let mut names: Vec<std::fs::DirEntry> = std::fs::read_dir(&dir).map_err(RpcError::internal)?.filter_map(Result::ok).collect();
        names.sort_by_key(|entry| entry.file_name());
        let mut truncated = names.len() > MAX_LIST_ENTRIES;
        let mut budget = LIST_RESPONSE_BYTES;
        let mut entries = Vec::new();
        for entry in names.into_iter().take(MAX_LIST_ENTRIES) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = if base.is_empty() { name.clone() } else { format!("{base}/{name}") };
            let Ok(own) = entry.metadata() else { continue };
            let mut described = if own.file_type().is_symlink() {
                let mut link = match crate::paths::canonicalize(entry.path()).ok().filter(|target| self.base(target).is_some()) {
                    Some(target) => match std::fs::metadata(&target) {
                        Ok(meta) => stat_json(&name, &meta),
                        Err(_) => continue,
                    },
                    // Outside the workspace, or dangling: named, never followed.
                    None => json!({ "name": name, "kind": "symlink", "size": 0, "modifiedMs": null, "escapes": true }),
                };
                link["symlink"] = json!(true);
                link
            } else {
                stat_json(&name, &own)
            };
            described["path"] = json!(path);
            if described["kind"] == "file" {
                described["mediaType"] = json!(media_mime(&entry.path()));
            }
            // Its separator too.
            let size = described.to_string().len() + 1;
            if size > budget {
                truncated = true;
                break;
            }
            budget -= size;
            entries.push(described);
        }
        Ok(json!({ "path": base, "entries": entries, "truncated": truncated }))
    }

    pub fn stat(&self, params: &Value) -> Result<Value, RpcError> {
        let path = self.existing_path(required_str(params, "path")?)?;
        let meta = std::fs::metadata(&path).map_err(RpcError::internal)?;
        let mut stat = stat_json(&self.relative(&path), &meta);
        if meta.is_file() {
            stat["version"] = json!(version_of(&meta));
            stat["mediaType"] = json!(media_mime(&path));
            let asked = params.get("etag").and_then(Value::as_bool) == Some(true);
            if meta.len() <= STAT_ETAG_BYTES || (asked && meta.len() <= MAX_FILE_BYTES) {
                stat["etag"] = json!(hash_file(&path).map_err(RpcError::internal)?);
            }
        }
        Ok(stat)
    }

    /// One part of a file: `offset` and `length` (at most [`PART_BYTES`]).
    /// The first part carries the content `etag` and whether the file looks
    /// binary; every part carries `version`, and a later part asked with the
    /// first one's `version` is `conflict` if the file changed in between.
    /// A small UTF-8 file comes back whole as `text`, anything else as `dataB64`.
    /// `mediaRange: true` reads bounded audio/video ranges without a content etag or
    /// whole-file hash. It preserves path authorization and revision checks, and
    /// allows files up to MAX_MEDIA_BYTES without changing editor read/write limits.
    pub fn read(&self, params: &Value) -> Result<Value, RpcError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Params {
            path: String,
            #[serde(default)]
            offset: u64,
            length: Option<usize>,
            version: Option<String>,
            #[serde(default)]
            media_range: bool,
        }
        let p: Params = parse(params)?;
        let path = self.existing_path(&p.path)?;
        let meta = std::fs::metadata(&path).map_err(RpcError::internal)?;
        if !meta.is_file() {
            return Err(RpcError::invalid("not a file"));
        }
        let size = meta.len();
        if p.media_range && !media_mime(&path).is_some_and(|mime| mime.starts_with("video/") || mime.starts_with("audio/")) {
            return Err(RpcError::invalid("mediaRange requires a supported audio or video file"));
        }
        let limit = if p.media_range { MAX_MEDIA_BYTES } else { MAX_FILE_BYTES };
        if size > limit {
            return Err(RpcError::new("too_large", format!("files over {limit} bytes cannot be read in this mode")));
        }
        if p.offset > size {
            return Err(RpcError::invalid("offset is past the end of the file"));
        }
        let version = version_of(&meta);
        if p.version.as_deref().is_some_and(|expected| expected != version) {
            return Err(RpcError::new("conflict", "the file changed while it was being read"));
        }
        let length = p.length.unwrap_or(PART_BYTES).clamp(1, PART_BYTES);
        let mut file = std::fs::File::open(&path).map_err(RpcError::internal)?;
        file.seek(SeekFrom::Start(p.offset)).map_err(RpcError::internal)?;
        let mut bytes = Vec::with_capacity(length.min(size as usize));
        file.take(length as u64).read_to_end(&mut bytes).map_err(RpcError::internal)?;
        let etag = if p.offset == 0 && !p.media_range {
            Some(if bytes.len() as u64 == size { etag(&bytes) } else { hash_file(&path).map_err(RpcError::internal)? })
        } else {
            None
        };
        // Written to while this part was read: the part may mix versions.
        if std::fs::metadata(&path).map(|after| version_of(&after)).ok().as_deref() != Some(version.as_str()) {
            return Err(RpcError::new("conflict", "the file changed while it was being read"));
        }
        let eof = p.offset + bytes.len() as u64 >= size;
        let mut out = json!({
            "path": self.relative(&path),
            "size": size,
            "version": version,
            "offset": p.offset,
            "eof": eof,
            "mediaType": media_mime(&path),
        });
        if let Some(etag) = etag {
            out["etag"] = json!(etag);
            out["binary"] = json!(looks_binary(&bytes));
        }
        if p.offset == 0 && eof && !looks_binary(&bytes) {
            match String::from_utf8(bytes) {
                Ok(text) => out["text"] = json!(text),
                Err(error) => out["dataB64"] = json!(STANDARD.encode(error.as_bytes())),
            }
        } else {
            out["dataB64"] = json!(STANDARD.encode(&bytes));
        }
        Ok(out)
    }

    // ---- writes ----------------------------------------------------------

    /// Stage one part of a large write: `uploadId`, `offset` (the bytes
    /// received so far; 0 starts over) and `dataB64`. Committed by `fs.write`.
    pub fn write_part(&self, device: &str, params: &Value) -> Result<Value, RpcError> {
        let upload_id = required_str(params, "uploadId")?;
        if !valid_client_request_id(upload_id) {
            return Err(RpcError::invalid("uploadId is 8-128 letters, digits, '-' or '_'"));
        }
        let offset = params.get("offset").and_then(Value::as_u64).ok_or_else(|| RpcError::invalid("offset is required"))?;
        let data = STANDARD.decode(required_str(params, "dataB64")?).map_err(|_| RpcError::invalid("dataB64 is not base64"))?;
        if data.len() > PART_BYTES {
            return Err(RpcError::new("too_large", format!("a part is at most {PART_BYTES} bytes")));
        }
        let now = Instant::now();
        let mut uploads = self.uploads.lock().unwrap();
        uploads.retain(|_, upload| {
            let live = now.duration_since(upload.touched) < UPLOAD_TTL;
            if !live {
                let _ = std::fs::remove_file(&upload.file);
            }
            live
        });
        let key = (device.to_string(), upload_id.to_string());
        if offset == 0 {
            if let Some(previous) = uploads.remove(&key) {
                let _ = std::fs::remove_file(previous.file);
            }
            if uploads.keys().filter(|(owner, _)| owner == device).count() >= MAX_UPLOADS_PER_DEVICE {
                return Err(RpcError::new("backpressure", "too many uploads in progress; finish or restart one"));
            }
            create_private_dir(&self.staging).map_err(RpcError::internal)?;
            let file = self.staging.join(uuid::Uuid::new_v4().simple().to_string());
            uploads.insert(key.clone(), Upload { file, received: 0, touched: now });
        }
        let upload = uploads.get_mut(&key).ok_or_else(|| RpcError::not_found("no such upload; start again at offset 0"))?;
        if offset != upload.received {
            return Err(RpcError::invalid(format!("expected the part at offset {}", upload.received)));
        }
        if upload.received + data.len() as u64 > MAX_FILE_BYTES {
            let upload = uploads.remove(&key).unwrap();
            let _ = std::fs::remove_file(upload.file);
            return Err(RpcError::new("too_large", format!("files over {MAX_FILE_BYTES} bytes cannot be written remotely")));
        }
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&upload.file).map_err(RpcError::internal)?;
        file.write_all(&data).map_err(RpcError::internal)?;
        upload.received += data.len() as u64;
        upload.touched = now;
        Ok(json!({ "uploadId": upload_id, "received": upload.received }))
    }

    /// Replace a file at once: from `text` or `dataB64` (one part), or from
    /// the staged `uploadId` of exactly `size` bytes. `expectedEtag`: a
    /// string must match the current content, null means the file must not
    /// exist yet, absent writes unconditionally. The file's permissions are kept.
    pub fn write(&self, device: &str, params: &Value) -> Result<Value, RpcError> {
        let path = self.new_path(required_str(params, "path")?)?;
        let inline = match (params.get("text").and_then(Value::as_str), params.get("dataB64").and_then(Value::as_str), params.get("uploadId")) {
            (Some(text), None, None) => Some(text.as_bytes().to_vec()),
            (None, Some(data), None) => Some(STANDARD.decode(data).map_err(|_| RpcError::invalid("dataB64 is not base64"))?),
            (None, None, Some(_)) => None,
            _ => return Err(RpcError::invalid("pass exactly one of text, dataB64 or uploadId")),
        };
        if inline.as_ref().is_some_and(|bytes| bytes.len() > PART_BYTES) {
            return Err(RpcError::new("too_large", format!("send files over {PART_BYTES} bytes in parts with fs.writePart")));
        }
        // A staged upload is used up by this commit whatever its outcome, so
        // a refused save never holds an upload slot or its disk space.
        let staged = match inline {
            Some(_) => None,
            None => {
                let upload_id = required_str(params, "uploadId")?;
                let size = params.get("size").and_then(Value::as_u64).ok_or_else(|| RpcError::invalid("size is required with uploadId"))?;
                let key = (device.to_string(), upload_id.to_string());
                let upload = self.uploads.lock().unwrap().remove(&key).ok_or_else(|| RpcError::not_found("no such upload"))?;
                let staged = Staged(upload.file.clone());
                if upload.received != size {
                    return Err(RpcError::invalid(format!("the upload has {} bytes, not {size}", upload.received)));
                }
                Some((staged, size))
            }
        };
        if let Some(expected) = params.get("expectedEtag") {
            let current = match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_dir() => return Err(RpcError::invalid("the path is a directory")),
                // Never read remotely, so no etag of it was ever handed out.
                Ok(meta) if meta.len() > MAX_FILE_BYTES => Some(String::new()),
                Ok(_) => Some(hash_file(&path).map_err(RpcError::internal)?),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(RpcError::internal(error)),
            };
            if expected.as_str().map(str::to_string) != current {
                return Err(RpcError::new("conflict", "the file changed since it was read"));
            }
        }
        if path.is_dir() {
            return Err(RpcError::invalid("the path is a directory"));
        }
        let temporary = path.with_file_name(format!(
            ".{}.terminalx-{}",
            path.file_name().unwrap().to_string_lossy(),
            uuid::Uuid::new_v4().simple()
        ));
        let (tag, size) = match inline {
            Some(bytes) => {
                std::fs::write(&temporary, &bytes).map_err(RpcError::internal)?;
                (etag(&bytes), bytes.len() as u64)
            }
            None => {
                let (staged, size) = staged.expect("an upload when not inline");
                std::fs::copy(&staged.0, &temporary).map_err(RpcError::internal)?;
                (hash_file(&temporary).map_err(RpcError::internal)?, size)
            }
        };
        if let Ok(meta) = std::fs::metadata(&path) {
            let _ = std::fs::set_permissions(&temporary, meta.permissions());
        }
        if let Err(error) = std::fs::rename(&temporary, &path) {
            let _ = std::fs::remove_file(&temporary);
            return Err(RpcError::internal(error));
        }
        let version = std::fs::metadata(&path).map(|meta| version_of(&meta)).ok();
        Ok(json!({ "path": self.relative(&path), "etag": tag, "size": size, "version": version }))
    }

    pub fn rename(&self, params: &Value) -> Result<Value, RpcError> {
        let from = self.entry_path(required_str(params, "from")?)?;
        let to = self.entry_path(required_str(params, "to")?)?;
        let meta = std::fs::symlink_metadata(&from).map_err(|_| RpcError::not_found("no such path"))?;
        if meta.is_dir() {
            self.protect_directory(&from)?;
        }
        if std::fs::symlink_metadata(&to).is_ok() {
            return Err(RpcError::new("conflict", "the destination exists"));
        }
        std::fs::rename(&from, &to).map_err(RpcError::internal)?;
        Ok(json!({ "from": self.relative(&from), "to": self.relative(&to) }))
    }

    pub fn delete(&self, params: &Value) -> Result<Value, RpcError> {
        let relative = required_str(params, "path")?;
        // Delete the link itself, never what it points at.
        let path = self.entry_path(relative)?;
        let meta = std::fs::symlink_metadata(&path).map_err(|_| RpcError::not_found("no such path"))?;
        if meta.is_dir() {
            self.protect_directory(&path)?;
            if params.get("recursive").and_then(Value::as_bool) == Some(true) {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_dir(&path)
            }
        } else {
            std::fs::remove_file(&path)
        }
        .map_err(RpcError::internal)?;
        Ok(json!({ "path": self.relative(&path) }))
    }

    pub fn mkdir(&self, params: &Value) -> Result<Value, RpcError> {
        let path = self.new_path(required_str(params, "path")?)?;
        match std::fs::create_dir(&path) {
            Ok(()) => Ok(json!({ "path": self.relative(&path), "created": true })),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && path.is_dir() => {
                Ok(json!({ "path": self.relative(&path), "created": false }))
            }
            Err(error) => Err(RpcError::internal(error)),
        }
    }

    // ---- search ----------------------------------------------------------

    /// Grep the tree under `path` (the whole workspace by default): literal
    /// or `regex`, `caseSensitive` or not, `wholeWord` or not, ignored and
    /// binary files skipped, symlinks never followed. At most `maxResults` hits and a bounded
    /// answer (`capped`); `fs.cancel` with the same `searchId` stops it
    /// early (`cancelled`), as does a new search under the same id.
    pub fn search(&self, peer: u64, params: &Value) -> Result<Value, RpcError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Params {
            search_id: String,
            query: String,
            #[serde(default)]
            regex: bool,
            #[serde(default)]
            case_sensitive: bool,
            #[serde(default)]
            whole_word: bool,
            #[serde(default)]
            path: String,
            max_results: Option<usize>,
        }
        let p: Params = parse(params)?;
        if !valid_client_request_id(&p.search_id) {
            return Err(RpcError::invalid("searchId is 8-128 letters, digits, '-' or '_'"));
        }
        if p.query.len() > 1000 {
            return Err(RpcError::invalid("the query is too long"));
        }
        let base = self.existing_path(&p.path)?;
        if !base.is_dir() {
            return Err(RpcError::invalid("search a directory"));
        }
        let limit = p.max_results.unwrap_or(DEFAULT_SEARCH_RESULTS).clamp(1, MAX_SEARCH_RESULTS);
        let flag = Arc::new(AtomicBool::new(false));
        let key = (peer, p.search_id.clone());
        if let Some(previous) = self.searches.lock().unwrap().insert(key.clone(), flag.clone()) {
            previous.store(true, Ordering::Relaxed);
        }
        // Hits are named relative to the folder searched in; one in an outside
        // worktree is named absolutely, as every path there is.
        let within = self.base(&base).ok_or_else(|| RpcError::new("path_forbidden", "the path resolves outside the workspace"))?;
        let result = crate::files::search_text_under(&within, &base, &p.query, p.regex, p.case_sensitive, p.whole_word, limit, None, &flag);
        {
            let mut searches = self.searches.lock().unwrap();
            if searches.get(&key).is_some_and(|current| Arc::ptr_eq(current, &flag)) {
                searches.remove(&key);
            }
        }
        let (found, cancelled) = result.map_err(|error| RpcError::invalid(format!("{error:#}")))?;
        let mut capped = found.capped;
        let mut budget = SEARCH_RESPONSE_BYTES;
        let mut hits = Vec::with_capacity(found.hits.len());
        let mut files = std::collections::HashSet::new();
        for mut hit in found.hits {
            if within != self.root {
                hit.path = within.join(&hit.path).to_string_lossy().into_owned();
            }
            let shown = hit.text.chars().count() as u32;
            hit.matches.retain(|(start, _)| *start < shown);
            hit.matches.truncate(MAX_MATCHES_PER_HIT);
            for (_, end) in &mut hit.matches {
                *end = (*end).min(shown);
            }
            let value = serde_json::to_value(&hit).map_err(RpcError::internal)?;
            let size = value.to_string().len();
            if size > budget {
                capped = true;
                break;
            }
            budget -= size;
            files.insert(hit.path.clone());
            hits.push(value);
        }
        let files = if capped { files.len() } else { found.files };
        Ok(json!({ "searchId": p.search_id, "hits": hits, "files": files, "capped": capped, "cancelled": cancelled }))
    }

    /// Stop a search this connection started.
    pub fn cancel(&self, peer: u64, params: &Value) -> Result<Value, RpcError> {
        let search_id = required_str(params, "searchId")?;
        let flag = self.searches.lock().unwrap().get(&(peer, search_id.to_string())).cloned();
        if let Some(flag) = &flag {
            flag.store(true, Ordering::Relaxed);
        }
        Ok(json!({ "cancelled": flag.is_some() }))
    }

    /// A connection closed: stop its searches and drop its uploads.
    pub fn disconnect(&self, peer: u64) {
        for (_, flag) in self.searches.lock().unwrap().iter().filter(|((owner, _), _)| *owner == peer) {
            flag.store(true, Ordering::Relaxed);
        }
    }

    // ---- watch -----------------------------------------------------------

    /// A recursive watcher on `path` that reports changed workspace-relative
    /// paths, `.git` and anything reached through an escaping link left out;
    /// None for a burst too large to name (an install, a checkout).
    pub fn watcher(
        self: &Arc<Self>,
        relative: &str,
        on_change: impl Fn(Option<Vec<String>>) + Send + 'static,
    ) -> Result<(Box<dyn Send>, String), RpcError> {
        use crate::file_changes::Changes;
        use notify_debouncer_mini::{new_debouncer_opt, notify::RecursiveMode, Config, DebounceEventResult};
        let path = self.existing_path(relative)?;
        let files = Arc::downgrade(self);
        let mut debouncer = new_debouncer_opt::<_, Changes>(Config::default().with_timeout(Duration::from_millis(250)), move |result: DebounceEventResult| {
            let (Ok(events), Some(files)) = (result, files.upgrade()) else { return };
            match files.collect_changed_paths(events.iter().map(|event| event.path.as_path())) {
                ChangedBatch::Empty => {}
                ChangedBatch::Overflow => on_change(None),
                ChangedBatch::Paths(paths) => on_change(Some(paths)),
            }
        })
        .map_err(RpcError::internal)?;
        debouncer.watcher().watch(&path, RecursiveMode::Recursive).map_err(RpcError::internal)?;
        Ok((Box::new(debouncer), self.relative(&path)))
    }

    /// Filter, confine, deduplicate, and bound one debounced batch of watcher
    /// event paths. Lexical checks (root prefix, `.git/`, staging names, and
    /// raw-path deduplication) run before any `symlink_metadata` or
    /// `canonicalize` syscalls, ancestor directory checks are memoized across
    /// the batch, and iteration short-circuits as soon as [`MAX_CHANGED_PATHS`]
    /// or [`CHANGED_PATHS_BYTES`] is exceeded.
    fn collect_changed_paths<'a>(&self, event_paths: impl IntoIterator<Item = &'a Path>) -> ChangedBatch {
        let mut seen_raw: HashSet<&'a std::ffi::OsStr> = HashSet::new();
        let mut seen_rel: HashSet<String> = HashSet::new();
        let mut ancestor_ok: HashMap<PathBuf, bool> = HashMap::new();
        let mut worktrees: Option<Vec<PathBuf>> = None;
        let mut paths = Vec::new();
        let mut bytes = 0usize;

        for path in event_paths {
            let (is_root, base, inner) = if let Ok(inner) = path.strip_prefix(&self.root) {
                (true, std::borrow::Cow::Borrowed(self.root.as_path()), inner)
            } else {
                let valid = worktrees.get_or_insert_with(|| {
                    self.worktrees
                        .read()
                        .unwrap()
                        .iter()
                        .filter(|worktree| worktree.is_current())
                        .map(|worktree| worktree.path.clone())
                        .collect()
                });
                let Some(worktree) = valid
                    .iter()
                    .filter(|worktree| path.starts_with(worktree))
                    .max_by_key(|worktree| worktree.as_os_str().len())
                    .cloned()
                else {
                    continue;
                };
                let Ok(inner) = path.strip_prefix(&worktree) else { continue };
                (false, std::borrow::Cow::Owned(worktree), inner)
            };

            if is_root && inner.as_os_str().is_empty() {
                continue;
            }
            if inner.starts_with(".git") {
                continue;
            }
            if path.file_name().is_some_and(|name| is_staging_file_name(&name.to_string_lossy())) {
                continue;
            }
            if !seen_raw.insert(path.as_os_str()) {
                continue;
            }
            if !self.visible_in_batch(base.as_ref(), inner, path, &mut ancestor_ok, &mut worktrees) {
                continue;
            }
            let relative = self.relative(path);
            if relative.is_empty() || is_staging_name(&relative) {
                continue;
            }
            if !seen_rel.insert(relative.clone()) {
                continue;
            }
            bytes += relative.len() + 4;
            paths.push(relative);
            if paths.len() > MAX_CHANGED_PATHS || bytes > CHANGED_PATHS_BYTES {
                return ChangedBatch::Overflow;
            }
        }

        if paths.is_empty() {
            return ChangedBatch::Empty;
        }
        paths.sort();
        ChangedBatch::Paths(paths)
    }

    /// Batch-memoized equivalent of [`Self::visible`] when `base` and `inner`
    /// are already stripped. Every component of `inner` must be normal, and no
    /// strict ancestor below `base` may be a dangling or escaping symlink.
    fn visible_in_batch(
        &self,
        base: &Path,
        inner: &Path,
        path: &Path,
        ancestor_ok: &mut HashMap<PathBuf, bool>,
        worktrees: &mut Option<Vec<PathBuf>>,
    ) -> bool {
        // Fast path: if the immediate parent directory was already checked in
        // this batch and the leaf is a normal file name, skip component walking.
        if let (Some(parent), Some(_)) = (path.parent(), path.file_name()) {
            if let Some(&allowed) = ancestor_ok.get(parent) {
                return allowed;
            }
        }
        let mut components = inner.components().peekable();
        let mut at = PathBuf::new();
        while let Some(component) = components.next() {
            let Component::Normal(part) = component else { return false };
            // The final component itself may always be named (even if it is a
            // dangling or escaping symlink); only strict ancestors are traversed.
            if components.peek().is_none() {
                return true;
            }
            if at.as_os_str().is_empty() {
                at.push(base);
            }
            at.push(part);
            if let Some(&allowed) = ancestor_ok.get(&at) {
                if !allowed {
                    return false;
                }
                continue;
            }
            match std::fs::symlink_metadata(&at) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    let allowed = crate::paths::canonicalize(&at).is_ok_and(|target| {
                        target.starts_with(&self.root)
                            || worktrees
                                .get_or_insert_with(|| {
                                    self.worktrees
                                        .read()
                                        .unwrap()
                                        .iter()
                                        .filter(|worktree| worktree.is_current())
                                        .map(|worktree| worktree.path.clone())
                                        .collect()
                                })
                                .iter()
                                .any(|worktree| target.starts_with(worktree))
                    });
                    ancestor_ok.insert(at.clone(), allowed);
                    if !allowed {
                        return false;
                    }
                }
                Ok(_) => {
                    ancestor_ok.insert(at.clone(), true);
                }
                // Deleted meanwhile; all existing ancestors above this were valid,
                // matching `Self::visible`, while still rejecting non-normal parts.
                Err(_) => return components.all(|rest| matches!(rest, Component::Normal(_))),
            }
        }
        true
    }
}

/// Outcome of filtering and bounding one debounced batch of watcher events.
#[derive(Debug, PartialEq, Eq)]
enum ChangedBatch {
    Empty,
    Paths(Vec<String>),
    Overflow,
}

fn is_staging_file_name(name: &str) -> bool {
    name.starts_with('.') && name.contains(".terminalx-")
}

/// The temporary a write renames into place.
fn is_staging_name(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(is_staging_file_name)
}

/// Removes the staged file however the commit ends.
struct Staged(PathBuf);

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn create_private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

fn parse<T: serde::de::DeserializeOwned>(params: &Value) -> Result<T, RpcError> {
    serde_json::from_value(params.clone()).map_err(|error| RpcError::invalid(error.to_string()))
}

fn required_str<'a>(params: &'a Value, name: &str) -> Result<&'a str, RpcError> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| RpcError::invalid(format!("{name} is required")))
}

pub fn etag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest[..16].iter().map(|byte| format!("{byte:02x}")).collect()
}

/// [`etag`] of a file, streamed.
fn hash_file(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize()[..16].iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Cheap identity of a file's current state: size, modification time and
/// inode (a write through rename changes it). Not a content hash; it only
/// tells parts of one read apart from a file rewritten in between.
pub(super) fn version_of(meta: &std::fs::Metadata) -> String {
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let (inode, changed) = {
        use std::os::unix::fs::MetadataExt;
        (meta.ino(), meta.ctime_nsec() as u64 ^ (meta.ctime() as u64).rotate_left(32))
    };
    #[cfg(not(unix))]
    let (inode, changed) = (0u64, 0u64);
    format!("{:x}-{modified:x}-{inode:x}-{changed:x}", meta.len())
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(SNIFF_BYTES).any(|&byte| byte == 0)
}

fn media_mime(path: &Path) -> Option<&'static str> {
    crate::media_types::media_type(path).map(|media| media.mime.as_str())
}

pub fn stat_json(name: &str, meta: &std::fs::Metadata) -> Value {
    let kind = if meta.is_dir() {
        "directory"
    } else if meta.is_file() {
        "file"
    } else {
        "other"
    };
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as u64);
    json!({ "name": name, "kind": kind, "size": meta.len(), "modifiedMs": modified })
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;

#[cfg(test)]
mod watcher_batch_tests {
    use super::*;

    fn reference_batch(files: &WorkspaceFiles, events: &[PathBuf]) -> ChangedBatch {
        let mut paths: Vec<String> = events
            .iter()
            .filter(|path| files.visible(path))
            .filter_map(|path| {
                let base = files.base(path)?;
                let inner = path.strip_prefix(&base).ok()?;
                (!inner.starts_with(".git")).then(|| files.relative(path))
            })
            .filter(|path| !path.is_empty() && !is_staging_name(path))
            .collect();
        paths.sort();
        paths.dedup();
        if paths.is_empty() {
            return ChangedBatch::Empty;
        }
        let bytes: usize = paths.iter().map(|path| path.len() + 4).sum();
        if paths.len() > MAX_CHANGED_PATHS || bytes > CHANGED_PATHS_BYTES {
            ChangedBatch::Overflow
        } else {
            ChangedBatch::Paths(paths)
        }
    }

    #[test]
    fn watcher_batch_skips_git_staging_and_deduplicates_matching_reference() {
        let dir = tempfile::tempdir().unwrap();
        let base = crate::paths::canonicalize(dir.path()).unwrap();
        let root = base.join("ws");
        let outside = base.join("outside");
        std::fs::create_dir_all(root.join(".git/objects/ab")).unwrap();
        std::fs::create_dir_all(root.join(".github/workflows")).unwrap();
        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("src/app.ts"), "export {};\n").unwrap();
        std::fs::write(root.join(".gitignore"), "target/\n").unwrap();
        std::fs::write(root.join(".github/workflows/ci.yml"), "name: ci\n").unwrap();
        std::fs::write(outside.join("secret.txt"), "nope\n").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
            std::os::unix::fs::symlink(root.join("src"), root.join("src-link")).unwrap();
            std::os::unix::fs::symlink(root.join("missing-target"), root.join("dangling")).unwrap();
        }

        let files = WorkspaceFiles::new(root.clone());
        let mut events = vec![
            root.clone(),
            root.join(".git"),
            root.join(".git/HEAD"),
            root.join(".git/objects/ab/123456"),
            root.join(".gitignore"),
            root.join(".github/workflows/ci.yml"),
            root.join("src/.app.ts.terminalx-deadbeef"),
            root.join("src/app.ts"),
            root.join("src/app.ts"),
            root.join("src/deleted/meanwhile.txt"),
            root.join("src/../outside.txt"),
            outside.join("secret.txt"),
        ];
        // Heavy duplicates of the same file must collapse cleanly.
        for _ in 0..500 {
            events.push(root.join("src/app.ts"));
            events.push(root.join(".git/index.lock"));
        }
        #[cfg(unix)]
        {
            events.push(root.join("escape"));
            events.push(root.join("escape/secret.txt"));
            events.push(root.join("escape/deep/secret.txt"));
            events.push(root.join("src-link/app.ts"));
            events.push(root.join("dangling"));
            events.push(root.join("dangling/child.txt"));
        }

        let got = files.collect_changed_paths(events.iter().map(PathBuf::as_path));
        let expected = reference_batch(&files, &events);
        assert_eq!(got, expected);

        let ChangedBatch::Paths(paths) = got else {
            panic!("expected normal path batch, got {got:?}");
        };
        assert!(paths.iter().all(|p| !p.starts_with(".git/") && p != ".git"));
        assert!(paths.iter().all(|p| !is_staging_name(p)));
        assert!(paths.contains(&".gitignore".to_string()));
        assert!(paths.contains(&".github/workflows/ci.yml".to_string()));
        assert!(paths.contains(&"src/app.ts".to_string()));
        assert!(paths.contains(&"src/deleted/meanwhile.txt".to_string()));
        #[cfg(unix)]
        {
            assert!(paths.contains(&"escape".to_string()), "the link itself may be named");
            assert!(!paths.iter().any(|p| p.starts_with("escape/")), "nothing behind an escaping link: {paths:?}");
            assert!(paths.contains(&"src-link/app.ts".to_string()));
            assert!(paths.contains(&"dangling".to_string()));
            assert!(!paths.iter().any(|p| p.starts_with("dangling/")), "{paths:?}");
        }
    }

    #[test]
    fn watcher_batch_returns_empty_when_only_git_and_staging_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(dir.path()).unwrap();
        let files = WorkspaceFiles::new(root.clone());
        let events = [
            root.clone(),
            root.join(".git/index"),
            root.join(".git/objects/ff/001122"),
            root.join(".notes.md.terminalx-123456"),
        ];
        assert_eq!(
            files.collect_changed_paths(events.iter().map(PathBuf::as_path)),
            ChangedBatch::Empty
        );
    }

    #[test]
    fn watcher_batch_short_circuits_on_count_and_byte_overflow() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(dir.path()).unwrap();
        let files = WorkspaceFiles::new(root.clone());

        // Exactly MAX_CHANGED_PATHS stays within budget.
        let at_limit: Vec<PathBuf> = (0..MAX_CHANGED_PATHS)
            .map(|i| root.join(format!("f_{i:04}.rs")))
            .collect();
        match files.collect_changed_paths(at_limit.iter().map(PathBuf::as_path)) {
            ChangedBatch::Paths(paths) => assert_eq!(paths.len(), MAX_CHANGED_PATHS),
            other => panic!("expected Paths({MAX_CHANGED_PATHS}), got {other:?}"),
        }

        // One more path triggers overflow immediately.
        let mut over_count = at_limit;
        over_count.push(root.join("overflow.rs"));
        assert_eq!(
            files.collect_changed_paths(over_count.iter().map(PathBuf::as_path)),
            ChangedBatch::Overflow
        );

        // Fewer than MAX_CHANGED_PATHS long paths exceeding CHANGED_PATHS_BYTES triggers overflow.
        let segment = "a".repeat(200);
        let over_bytes: Vec<PathBuf> = (0..700)
            .map(|i| root.join(format!("{segment}_{i:04}.rs")))
            .collect();
        assert!(over_bytes.len() < MAX_CHANGED_PATHS);
        assert_eq!(
            files.collect_changed_paths(over_bytes.iter().map(PathBuf::as_path)),
            ChangedBatch::Overflow
        );
    }
}
