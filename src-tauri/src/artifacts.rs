//! Local-first session artifacts (`$TERMINALX_HOME/artifacts/<session>/`, PRO-245).
//!
//! Agents publish HTML pages (and users can drop HTML, images, or PDFs) into
//! a per-session local folder with automatic version numbering (`v1`, `v2`, …)
//! whenever the same title/slug is republished. Artifacts are removed
//! automatically when their workspace or session is deleted.

use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use anyhow::{anyhow, ensure, Context, Result};
use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::control::ControlError;
use crate::events::{Payload, ToolResult, ToolType};
use crate::session::SessionManager;
use crate::sink::EventSink;
use crate::store::index;

/// Tauri event emitted whenever a session's local artifacts change.
pub const CHANGED_EVENT: &str = "artifacts_changed";

/// Structured tool call name written to the calling tab's transcript so chat
/// renders the `'Artifact published'` card immediately.
pub const PUBLISH_TOOL_NAME: &str = "terminalx.artifact.publish";

const ARTIFACTS_DIR: &str = "artifacts";
const MANIFEST_FILE: &str = "manifest.json";
pub(crate) const MAX_ARTIFACT_BYTES: usize = 25 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactKind {
    Html,
    Image,
    Video,
    Pdf,
    Markdown,
    Text,
    Excalidraw,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersion {
    pub version: u32,
    pub filename: String,
    pub path: String,
    pub size_bytes: u64,
    pub content_type: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tab_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRecord {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub session_id: String,
    pub kind: ArtifactKind,
    pub content_type: String,
    pub latest_version: u32,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tab_title: Option<String>,
    pub versions: Vec<ArtifactVersion>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactContent {
    pub slug: String,
    pub title: String,
    pub version: u32,
    pub kind: ArtifactKind,
    pub content_type: String,
    pub path: String,
    pub size_bytes: u64,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    #[serde(default)]
    artifacts: Vec<ArtifactRecord>,
}

fn lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= 128
        && session_id != "."
        && session_id != ".."
        && !session_id.contains(['/', '\\', '\0'])
}

/// Normalize a title or filename stem into a filesystem-safe slug.
pub fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "artifact".to_string()
    } else {
        trimmed
    }
}

/// Classify a filename's extension into an [`ArtifactKind`] and MIME content type.
pub fn classify_filename(name: &str) -> Option<(ArtifactKind, &'static str, &'static str)> {
    let ext = Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())?;
    match ext.as_str() {
        "html" | "htm" => Some((ArtifactKind::Html, "text/html", "html")),
        "png" => Some((ArtifactKind::Image, "image/png", "png")),
        "jpg" | "jpeg" => Some((ArtifactKind::Image, "image/jpeg", "jpg")),
        "gif" => Some((ArtifactKind::Image, "image/gif", "gif")),
        "webp" => Some((ArtifactKind::Image, "image/webp", "webp")),
        "svg" => Some((ArtifactKind::Image, "image/svg+xml", "svg")),
        "mp4" => Some((ArtifactKind::Video, "video/mp4", "mp4")),
        "m4v" => Some((ArtifactKind::Video, "video/mp4", "m4v")),
        "mov" => Some((ArtifactKind::Video, "video/quicktime", "mov")),
        "webm" => Some((ArtifactKind::Video, "video/webm", "webm")),
        "pdf" => Some((ArtifactKind::Pdf, "application/pdf", "pdf")),
        "md" | "markdown" => Some((ArtifactKind::Markdown, "text/markdown", "md")),
        "txt" | "text" => Some((ArtifactKind::Text, "text/plain", "txt")),
        "excalidraw" => Some((
            ArtifactKind::Excalidraw,
            "application/vnd.excalidraw+json",
            "excalidraw",
        )),
        _ => None,
    }
}

/// Root folder for a session's local artifacts: `<home>/artifacts/<session_id>`.
pub fn session_dir_in(home: &Path, session_id: &str) -> Result<PathBuf> {
    ensure!(valid_session_id(session_id), "Invalid session id.");
    Ok(home.join(ARTIFACTS_DIR).join(session_id))
}

fn read_manifest(dir: &Path) -> Result<Manifest> {
    let path = dir.join(MANIFEST_FILE);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("read artifacts manifest"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Manifest::default()),
        Err(err) => Err(err).context("read artifacts manifest"),
    }
}

fn write_manifest(dir: &Path, manifest: &Manifest) -> Result<()> {
    fs::create_dir_all(dir)?;
    let bytes = serde_json::to_vec_pretty(manifest)?;
    crate::store::write_atomic(&dir.join(MANIFEST_FILE), &bytes)
}

/// Publish bytes into `<home>/artifacts/<session_id>/<slug>/v<N>/<filename>`.
#[allow(clippy::too_many_arguments)]
pub fn publish_bytes_in(
    home: &Path,
    session_id: &str,
    filename: &str,
    bytes: &[u8],
    title: Option<&str>,
    slug_override: Option<&str>,
    source_tab_id: Option<&str>,
    source_tab_title: Option<&str>,
    original_path: Option<&str>,
) -> Result<ArtifactRecord> {
    ensure!(valid_session_id(session_id), "Invalid session id.");
    ensure!(
        bytes.len() <= MAX_ARTIFACT_BYTES,
        "Artifact exceeds the 25 MiB local limit."
    );
    let clean_name = Path::new(filename)
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .ok_or_else(|| anyhow!("Artifact filename is required."))?;
    let (kind, content_type, ext) = classify_filename(clean_name).ok_or_else(|| {
        anyhow!("Unsupported artifact type. Publish HTML, images (PNG/JPG/GIF/WebP/SVG), videos (MP4/M4V/MOV/WebM), PDF, Markdown, Excalidraw, or text.")
    })?;

    let derived_title = title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            Path::new(clean_name)
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| clean_name.to_string())
        });
    let slug = slug_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(slugify)
        .unwrap_or_else(|| slugify(&derived_title));

    let _guard = lock();
    let dir = session_dir_in(home, session_id)?;
    let mut manifest = read_manifest(&dir)?;
    let now = Utc::now().to_rfc3339();

    let next_version = manifest
        .artifacts
        .iter()
        .find(|a| a.slug == slug)
        .map(|a| a.latest_version.saturating_add(1))
        .unwrap_or(1);

    let stored_filename = format!("{slug}.v{next_version}.{ext}");
    let version_dir = dir.join(&slug).join(format!("v{next_version}"));
    fs::create_dir_all(&version_dir)?;
    let stored_path = version_dir.join(&stored_filename);
    crate::store::write_atomic(&stored_path, bytes)?;

    let version_entry = ArtifactVersion {
        version: next_version,
        filename: stored_filename,
        path: stored_path.to_string_lossy().into_owned(),
        size_bytes: bytes.len() as u64,
        content_type: content_type.to_string(),
        created_at: now.clone(),
        source_tab_id: source_tab_id.map(String::from),
        source_tab_title: source_tab_title.map(String::from),
        original_path: original_path.map(String::from),
    };

    let record = if let Some(existing) = manifest.artifacts.iter_mut().find(|a| a.slug == slug) {
        existing.title = derived_title;
        existing.kind = kind;
        existing.content_type = content_type.to_string();
        existing.latest_version = next_version;
        existing.updated_at = now;
        existing.source_tab_id = source_tab_id.map(String::from).or(existing.source_tab_id.clone());
        existing.source_tab_title = source_tab_title.map(String::from).or(existing.source_tab_title.clone());
        existing.versions.insert(0, version_entry);
        existing.clone()
    } else {
        let rec = ArtifactRecord {
            id: slug.clone(),
            slug: slug.clone(),
            title: derived_title,
            session_id: session_id.to_string(),
            kind,
            content_type: content_type.to_string(),
            latest_version: next_version,
            updated_at: now,
            source_tab_id: source_tab_id.map(String::from),
            source_tab_title: source_tab_title.map(String::from),
            versions: vec![version_entry],
        };
        manifest.artifacts.insert(0, rec.clone());
        rec
    };

    // Keep newest updated artifacts first.
    manifest
        .artifacts
        .sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.slug.cmp(&b.slug)));
    write_manifest(&dir, &manifest)?;
    Ok(record)
}

/// Publish an existing file on disk (from UI drop or picker) into the session's local artifacts.
#[allow(clippy::too_many_arguments)]
pub fn publish_file_in(
    home: &Path,
    session_id: &str,
    source_path: &Path,
    title: Option<&str>,
    slug_override: Option<&str>,
    source_tab_id: Option<&str>,
    source_tab_title: Option<&str>,
    original_path: Option<&str>,
) -> Result<ArtifactRecord> {
    let file = fs::File::open(source_path)
        .with_context(|| format!("Could not open {}.", source_path.display()))?;
    ensure!(
        file.metadata()?.is_file(),
        "Publish a file, not a folder."
    );
    let mut bytes = Vec::new();
    file.take(MAX_ARTIFACT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .with_context(|| format!("Could not read {}.", source_path.display()))?;
    ensure!(
        bytes.len() <= MAX_ARTIFACT_BYTES,
        "Artifact exceeds the 25 MiB local limit."
    );
    let filename = source_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| anyhow!("Artifact path has no filename."))?;
    publish_bytes_in(
        home,
        session_id,
        filename,
        &bytes,
        title,
        slug_override,
        source_tab_id,
        source_tab_title,
        original_path,
    )
}

/// List local artifacts for a session, newest first.
pub fn list_in(home: &Path, session_id: &str) -> Result<Vec<ArtifactRecord>> {
    let _guard = lock();
    let dir = session_dir_in(home, session_id)?;
    let mut manifest = read_manifest(&dir)?;
    manifest
        .artifacts
        .sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.slug.cmp(&b.slug)));
    Ok(manifest.artifacts)
}

/// Resolve a stored artifact version's metadata and path.
pub fn find_version_in(
    home: &Path,
    session_id: &str,
    slug: &str,
    version: Option<u32>,
) -> Result<(ArtifactRecord, ArtifactVersion)> {
    let _guard = lock();
    let dir = session_dir_in(home, session_id)?;
    let manifest = read_manifest(&dir)?;
    let artifact = manifest
        .artifacts
        .into_iter()
        .find(|a| a.slug == slug || a.id == slug)
        .ok_or_else(|| anyhow!("Artifact {slug} not found."))?;
    let wanted = version.unwrap_or(artifact.latest_version);
    let ver = artifact
        .versions
        .iter()
        .find(|v| v.version == wanted)
        .cloned()
        .ok_or_else(|| anyhow!("Version v{wanted} of {slug} not found."))?;
    Ok((artifact, ver))
}

/// Read the content of a stored local artifact version for sandboxed rendering.
pub fn read_content_in(
    home: &Path,
    session_id: &str,
    slug: &str,
    version: Option<u32>,
) -> Result<ArtifactContent> {
    let (artifact, ver) = find_version_in(home, session_id, slug, version)?;
    let bytes = fs::read(&ver.path).with_context(|| format!("read artifact {}", ver.path))?;
    let is_text = matches!(
        artifact.kind,
        ArtifactKind::Html | ArtifactKind::Markdown | ArtifactKind::Text | ArtifactKind::Excalidraw
    ) || ver.content_type == "image/svg+xml";
    let (text, data_base64) = if is_text {
        (Some(String::from_utf8_lossy(&bytes).into_owned()), None)
    } else {
        (None, Some(base64::engine::general_purpose::STANDARD.encode(&bytes)))
    };
    Ok(ArtifactContent {
        slug: artifact.slug,
        title: artifact.title,
        version: ver.version,
        kind: artifact.kind,
        content_type: ver.content_type,
        path: ver.path,
        size_bytes: ver.size_bytes,
        created_at: ver.created_at,
        text,
        data_base64,
    })
}

/// Delete a single artifact (all versions) from a session.
pub fn delete_in(home: &Path, session_id: &str, slug: &str) -> Result<bool> {
    let _guard = lock();
    let dir = session_dir_in(home, session_id)?;
    let mut manifest = read_manifest(&dir)?;
    let before = manifest.artifacts.len();
    manifest.artifacts.retain(|a| a.slug != slug && a.id != slug);
    let removed = manifest.artifacts.len() < before;
    if removed {
        let slug_dir = dir.join(slug);
        if slug_dir.exists() {
            let _ = fs::remove_dir_all(&slug_dir);
        }
        write_manifest(&dir, &manifest)?;
    }
    Ok(removed)
}

/// Remove all local artifacts belonging to `session_id` (called when a session or
/// workspace is deleted).
pub fn remove_for_session_in(home: &Path, session_id: &str) -> Result<()> {
    if !valid_session_id(session_id) {
        return Ok(());
    }
    let _guard = lock();
    let dir = home.join(ARTIFACTS_DIR).join(session_id);
    if dir.exists() {
        fs::remove_dir_all(&dir).with_context(|| format!("remove artifacts dir {}", dir.display()))?;
    }
    Ok(())
}

// ------------------------------------------------------------------ default-home wrappers

pub fn list(session_id: &str) -> Result<Vec<ArtifactRecord>> {
    list_in(&crate::store::root()?, session_id)
}

pub fn read_content(session_id: &str, slug: &str, version: Option<u32>) -> Result<ArtifactContent> {
    read_content_in(&crate::store::root()?, session_id, slug, version)
}

pub fn find_version(session_id: &str, slug: &str, version: Option<u32>) -> Result<(ArtifactRecord, ArtifactVersion)> {
    find_version_in(&crate::store::root()?, session_id, slug, version)
}

pub fn publish_file(
    session_id: &str,
    source_path: &Path,
    title: Option<&str>,
    source_tab_id: Option<&str>,
    source_tab_title: Option<&str>,
) -> Result<ArtifactRecord> {
    publish_file_in(
        &crate::store::root()?,
        session_id,
        source_path,
        title,
        None,
        source_tab_id,
        source_tab_title,
        source_path.file_name().and_then(|n| n.to_str()),
    )
}

pub fn publish_bytes(
    session_id: &str,
    filename: &str,
    bytes: &[u8],
    title: Option<&str>,
    source_tab_id: Option<&str>,
    source_tab_title: Option<&str>,
) -> Result<ArtifactRecord> {
    publish_bytes_in(
        &crate::store::root()?,
        session_id,
        filename,
        bytes,
        title,
        None,
        source_tab_id,
        source_tab_title,
        Some(filename),
    )
}

pub fn delete(session_id: &str, slug: &str) -> Result<bool> {
    delete_in(&crate::store::root()?, session_id, slug)
}

pub fn remove_for_session(session_id: &str) -> Result<()> {
    let Ok(home) = crate::store::root() else {
        return Ok(());
    };
    remove_for_session_in(&home, session_id)
}

// ------------------------------------------------------------------ control API handler

/// Whether an `artifacts.publish` control request explicitly targets Team Artifacts
/// (PRO-158) rather than local session artifacts (PRO-245).
pub fn is_team_publish(params: &Value) -> bool {
    params.get("org").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
        || params.get("template").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
        || params.get("newVersion").and_then(Value::as_bool) == Some(true)
        || params.get("note").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
}

fn secret_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let trimmed_leading = lower.trim_start_matches('.');
    let stem = trimmed_leading.split('.').next().unwrap_or_default();
    ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"].iter().any(|k| stem.starts_with(k))
        || matches!(trimmed_leading, "auth.json" | "credentials.json")
        || [
            "secret", "credential", "password", "passwd", "private-key", "private_key",
            "privatekey", "api-key", "api_key", "apikey", "token",
        ]
        .iter()
        .any(|w| stem.contains(w) || trimmed_leading.contains(w))
        || [".env", ".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".kdbx", ".npmrc", ".netrc", ".pgpass"]
            .iter()
            .any(|ending| lower.ends_with(ending) || lower.contains(&format!("{ending}.")))
}

pub(crate) fn is_secret_filename(name: &str) -> bool {
    secret_name(name)
}

/// Open a file inside `cwd` for agent CLI publishing: refuses symlinks on any
/// path component, hidden files/folders, secret filenames, and paths outside `cwd`.
fn open_workspace_file(cwd: &Path, path: &Path) -> Result<(PathBuf, fs::File), ControlError> {
    let folder = crate::paths::canonicalize(cwd)
        .map_err(|_| ControlError::invalid("The session folder could not be resolved."))?;
    let name = path
        .file_name()
        .ok_or_else(|| ControlError::invalid("Publish a file, not a folder."))?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let parent = crate::paths::canonicalize(parent)
        .map_err(|_| ControlError::invalid(format!("Could not find {}.", path.display())))?;
    let candidate = parent.join(name);
    let Ok(inside) = candidate.strip_prefix(&folder) else {
        return Err(ControlError::new(
            "artifact_path_outside",
            "Only files inside this session's folder can be published.",
            None::<String>,
        ));
    };
    for part in inside.components() {
        let Component::Normal(part) = part else {
            return Err(ControlError::new(
                "artifact_path_outside",
                "Only files inside this session's folder can be published.",
                None::<String>,
            ));
        };
        if part.to_string_lossy().starts_with('.') {
            return Err(ControlError::new(
                "artifact_path_refused",
                "Hidden files and folders cannot be published.",
                None::<String>,
            ));
        }
    }
    let fname = inside
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if secret_name(&fname) {
        return Err(ControlError::new(
            "artifact_path_refused",
            format!("{fname} looks like a secret file and cannot be published."),
            None::<String>,
        ));
    }
    let file = crate::workspace_file::open(&folder, &candidate).map_err(|err| {
        #[cfg(unix)]
        if err.raw_os_error() == Some(libc::ELOOP) {
            return ControlError::new("artifact_path_refused", "A symlink cannot be published directly.", None::<String>);
        }
        if err.kind() == std::io::ErrorKind::NotFound {
            return ControlError::invalid(format!("Could not find {}.", path.display()));
        }
        let msg = err.to_string();
        if msg.contains("symbolic link") || msg.contains("symlink") {
            ControlError::new("artifact_path_refused", "A symlink cannot be published directly.", None::<String>)
        } else {
            ControlError::invalid(format!("Could not read {}: {err}", path.display()))
        }
    })?;
    if !file.metadata().map(|m| m.is_file()).unwrap_or(false) {
        return Err(ControlError::invalid("Publish a file, not a folder."));
    }
    Ok((inside.to_path_buf(), file))
}

fn caller_value<'a>(params: &'a Value, field: &str) -> Option<&'a str> {
    params
        .get("provedCaller")
        .and_then(|c| c.get(field))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            params
                .get("caller")
                .and_then(|c| c.get(field))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
}

/// Handle `artifacts.publish` locally for `terminalx artifact publish <file> [--title <title>]`.
pub fn publish_control(
    manager: &SessionManager,
    sink: &dyn EventSink,
    params: Value,
) -> Result<Value, ControlError> {
    let session_id = caller_value(&params, "session").ok_or_else(|| {
        ControlError::new(
            "artifact_needs_session",
            "Could not tell which TerminalX session this command runs in.",
            Some("Run terminalx artifact publish from a TerminalX agent or terminal tab.".into()),
        )
    })?;
    let tab_id = caller_value(&params, "tab");
    let session = index::get(session_id).map_err(|_| {
        ControlError::new(
            "artifact_needs_session",
            "The calling session no longer exists.",
            None::<String>,
        )
    })?;

    let raw_path = params
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ControlError::invalid("Name the file to publish."))?;

    let candidate = Path::new(raw_path);
    let resolved = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        Path::new(&session.cwd).join(candidate)
    };
    let (inside, file) = open_workspace_file(Path::new(&session.cwd), &resolved)?;
    let mut bytes = Vec::new();
    file.take(MAX_ARTIFACT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| ControlError::invalid(format!("Could not read {}: {err}", inside.display())))?;
    if bytes.len() > MAX_ARTIFACT_BYTES {
        return Err(ControlError::new(
            "artifact_too_large",
            "The file is larger than 25 MiB.",
            None::<String>,
        ));
    }

    let filename = inside
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| ControlError::invalid("File has no valid UTF-8 filename."))?;
    let title = params
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let slug_override = params
        .get("slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let source_tab_title = tab_id.and_then(|tid| {
        session.tab(tid).map(|tab| {
            tab.title
                .clone()
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| tab.harness.clone())
        })
    });

    let home = crate::store::root().map_err(ControlError::internal)?;
    let record = publish_bytes_in(
        &home,
        &session.id,
        filename,
        &bytes,
        title,
        slug_override,
        tab_id,
        source_tab_title.as_deref(),
        Some(&inside.to_string_lossy()),
    )
    .map_err(|err| ControlError::invalid(format!("{err:#}")))?;

    let latest = record
        .versions
        .first()
        .cloned()
        .ok_or_else(|| ControlError::internal("Published artifact has no version record."))?;

    // Notify open windows immediately so the Artifacts tab updates within a second.
    sink.emit(
        CHANGED_EVENT,
        &json!({
            "sessionId": session.id,
            "artifact": record,
        }),
    );

    // Emit a structured transcript tool call so the `'Artifact published'` card
    // renders in chat immediately, independent of shell wrapping.
    if let Some(tid) = tab_id {
        let call_id = format!("artifact:{}:v{}", record.slug, latest.version);
        let input = json!({
            "sessionId": session.id,
            "slug": record.slug,
            "title": record.title,
            "version": latest.version,
            "kind": record.kind,
            "contentType": latest.content_type,
            "path": latest.path,
            "sizeBytes": latest.size_bytes,
            "createdAt": latest.created_at,
            "sourceTabTitle": source_tab_title,
        });
        let _ = manager
            .publish_external(
                &session.id,
                tid,
                Payload::ToolCallStarted {
                    call_id: call_id.clone(),
                    name: PUBLISH_TOOL_NAME.into(),
                    tool_type: ToolType::Other,
                    input,
                    title: Some(format!("Artifact published · {}", record.title)),
                },
            )
            .and_then(|_| {
                manager.publish_external(
                    &session.id,
                    tid,
                    Payload::ToolCallCompleted {
                        call_id,
                        result: ToolResult {
                            text: format!(
                                "Published {} (v{}) to Artifacts",
                                record.title, latest.version
                            ),
                            ..Default::default()
                        },
                    },
                )
            });
    }

    Ok(json!({
        "sessionId": session.id,
        "slug": record.slug,
        "title": record.title,
        "version": latest.version,
        "path": latest.path,
        "artifact": record,
        "message": format!("Published {} (v{}) to Artifacts.", record.title, latest.version),
    }))
}

/// Handle `artifacts.list` control command for the calling session.
pub fn list_control(params: Value) -> Result<Value, ControlError> {
    let session_id = params
        .get("session")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| caller_value(&params, "session"))
        .ok_or_else(|| {
            ControlError::invalid("Provide --session or run from a TerminalX session.")
        })?;
    let artifacts = list(session_id).map_err(ControlError::internal)?;
    Ok(json!({
        "sessionId": session_id,
        "artifacts": artifacts,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishes_versions_reads_and_cleans_up_local_artifacts() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();

        // Publish v1 HTML
        let v1 = publish_bytes_in(
            home,
            "sess-1",
            "report.html",
            b"<h1>Benchmark v1</h1><script>console.log(1)</script>",
            Some("Benchmark Report"),
            None,
            Some("tab-1"),
            Some("Claude Code"),
            Some("out/report.html"),
        )
        .unwrap();
        assert_eq!(v1.slug, "benchmark-report");
        assert_eq!(v1.title, "Benchmark Report");
        assert_eq!(v1.kind, ArtifactKind::Html);
        assert_eq!(v1.latest_version, 1);
        assert_eq!(v1.versions.len(), 1);
        assert!(Path::new(&v1.versions[0].path).is_file());

        // Republish same title -> bumps to v2 while preserving v1
        let v2 = publish_bytes_in(
            home,
            "sess-1",
            "report.html",
            b"<h1>Benchmark v2</h1>",
            Some("Benchmark Report"),
            None,
            Some("tab-2"),
            Some("Codex"),
            Some("out/report.html"),
        )
        .unwrap();
        assert_eq!(v2.slug, "benchmark-report");
        assert_eq!(v2.latest_version, 2);
        assert_eq!(v2.versions.len(), 2);
        assert_eq!(v2.versions[0].version, 2);
        assert_eq!(v2.versions[1].version, 1);

        // Read both v1 and v2 contents
        let c1 = read_content_in(home, "sess-1", "benchmark-report", Some(1)).unwrap();
        assert!(c1.text.as_deref().unwrap().contains("Benchmark v1"));
        assert!(c1.data_base64.is_none());

        let c2 = read_content_in(home, "sess-1", "benchmark-report", None).unwrap();
        assert_eq!(c2.version, 2);
        assert!(c2.text.as_deref().unwrap().contains("Benchmark v2"));

        // Publish binary PNG image & PDF
        let png = publish_bytes_in(
            home,
            "sess-1",
            "chart.png",
            b"\x89PNG\r\n\x1a\nfake",
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(png.kind, ArtifactKind::Image);
        let png_content = read_content_in(home, "sess-1", &png.slug, None).unwrap();
        assert!(png_content.text.is_none());
        assert!(png_content.data_base64.is_some());

        let pdf = publish_bytes_in(
            home,
            "sess-1",
            "spec.pdf",
            b"%PDF-1.7\n",
            Some("API Spec"),
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(pdf.kind, ArtifactKind::Pdf);

        let all = list_in(home, "sess-1").unwrap();
        assert_eq!(all.len(), 3);

        // Delete one artifact
        assert!(delete_in(home, "sess-1", &pdf.slug).unwrap());
        assert_eq!(list_in(home, "sess-1").unwrap().len(), 2);

        // Removing the session removes the entire artifacts/<session> directory
        let session_artifacts = session_dir_in(home, "sess-1").unwrap();
        assert!(session_artifacts.is_dir());
        remove_for_session_in(home, "sess-1").unwrap();
        assert!(!session_artifacts.exists());
        assert!(list_in(home, "sess-1").unwrap().is_empty());
    }

    #[test]
    fn workspace_file_check_rejects_outside_hidden_and_secret_paths() {
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("work");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("page.html"), "<h1>ok</h1>").unwrap();
        fs::write(work.join(".secret.html"), "<h1>no</h1>").unwrap();
        fs::write(work.join("api-token.html"), "<h1>no</h1>").unwrap();
        fs::write(dir.path().join("outside.html"), "<h1>no</h1>").unwrap();

        assert!(open_workspace_file(&work, &work.join("page.html")).is_ok());
        assert_eq!(
            open_workspace_file(&work, &work.join(".secret.html")).unwrap_err().code,
            "artifact_path_refused"
        );
        assert_eq!(
            open_workspace_file(&work, &work.join("api-token.html")).unwrap_err().code,
            "artifact_path_refused"
        );
        assert_eq!(
            open_workspace_file(&work, &dir.path().join("outside.html")).unwrap_err().code,
            "artifact_path_outside"
        );
    }

    #[test]
    fn removes_artifacts_when_session_entry_is_deleted() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        fs::create_dir_all(&root).unwrap();
        let session = crate::session_ops::create_session_entry(
            serde_json::from_value(json!({
                "projectPath": root,
                "useWorktree": false,
                "tab": { "harness": "claude" }
            }))
            .unwrap(),
        )
        .unwrap();

        let home = crate::store::root().unwrap();
        publish_bytes_in(
            &home,
            &session.id,
            "summary.html",
            b"<h1>Summary</h1>",
            Some("Summary"),
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let art_dir = session_dir_in(&home, &session.id).unwrap();
        assert!(art_dir.is_dir());

        crate::session_ops::remove_session_entries(std::slice::from_ref(&session)).unwrap();
        assert!(!art_dir.exists(), "artifacts directory must be cleaned up when session is removed");
    }

    #[test]
    fn classifies_publishes_and_reads_excalidraw_artifacts_as_text() {
        assert_eq!(
            classify_filename("architecture.excalidraw"),
            Some((
                ArtifactKind::Excalidraw,
                "application/vnd.excalidraw+json",
                "excalidraw",
            ))
        );
        assert_eq!(
            classify_filename("FLOW.EXCALIDRAW"),
            Some((
                ArtifactKind::Excalidraw,
                "application/vnd.excalidraw+json",
                "excalidraw",
            ))
        );

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let payload = br#"{"type":"excalidraw","version":2,"elements":[]}"#;
        let rec = publish_bytes_in(
            home,
            "sess-excalidraw",
            "diagram.excalidraw",
            payload,
            Some("System Diagram"),
            None,
            Some("tab-1"),
            Some("Claude Code"),
            Some("docs/diagram.excalidraw"),
        )
        .unwrap();
        assert_eq!(rec.kind, ArtifactKind::Excalidraw);
        assert_eq!(rec.content_type, "application/vnd.excalidraw+json");
        assert_eq!(rec.versions[0].filename, "system-diagram.v1.excalidraw");

        let content = read_content_in(home, "sess-excalidraw", &rec.slug, None).unwrap();
        assert_eq!(content.kind, ArtifactKind::Excalidraw);
        assert_eq!(content.content_type, "application/vnd.excalidraw+json");
        assert!(content.data_base64.is_none());
        assert_eq!(
            content.text.as_deref(),
            Some(r#"{"type":"excalidraw","version":2,"elements":[]}"#)
        );
    }

    #[test]
    fn classifies_publishes_and_reads_video_artifacts_as_binary() {
        assert_eq!(
            classify_filename("demo.mp4"),
            Some((ArtifactKind::Video, "video/mp4", "mp4"))
        );
        assert_eq!(
            classify_filename("clip.M4V"),
            Some((ArtifactKind::Video, "video/mp4", "m4v"))
        );
        assert_eq!(
            classify_filename("recording.mov"),
            Some((ArtifactKind::Video, "video/quicktime", "mov"))
        );
        assert_eq!(
            classify_filename("capture.WEBM"),
            Some((ArtifactKind::Video, "video/webm", "webm"))
        );
        assert_eq!(serde_json::to_value(ArtifactKind::Video).unwrap(), json!("video"));

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let payload = b"\x00\x00\x00\x18ftypmp42fake-video-bytes";
        let rec = publish_bytes_in(
            home,
            "sess-video",
            "june-google-e2e-simulator.mp4",
            payload,
            Some("Simulator Evidence"),
            None,
            Some("tab-1"),
            Some("Claude Code"),
            Some("out/june-google-e2e-simulator.mp4"),
        )
        .unwrap();
        assert_eq!(rec.kind, ArtifactKind::Video);
        assert_eq!(rec.content_type, "video/mp4");
        assert_eq!(rec.versions[0].filename, "simulator-evidence.v1.mp4");

        let content = read_content_in(home, "sess-video", &rec.slug, None).unwrap();
        assert_eq!(content.kind, ArtifactKind::Video);
        assert_eq!(content.content_type, "video/mp4");
        assert!(content.text.is_none());
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(content.data_base64.as_deref().unwrap())
                .unwrap(),
            payload
        );
    }
}
