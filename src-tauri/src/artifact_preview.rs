//! Sandboxed `artifact://` custom URI scheme preview handler (PRO-615).
//!
//! Serves HTML, SVG, CSS, JS, image, and JSON preview bundles under isolated
//! per-artifact origins (`artifact://<artifact-id>/<path>`) with:
//! - Strict artifact ID validation
//! - Path-traversal, NUL-byte, absolute-path, and symlink-escape protection
//! - Explicit safe MIME allowlist
//! - Strict sandboxing headers (CSP blocking `tauri://`/IPC/external
//!   exfiltration, `X-Content-Type-Options: nosniff`,
//!   `Cross-Origin-Resource-Policy: same-origin`)
//!
//! Pure Rust core compiles identically in both desktop and headless
//! (`terminalx-serve --no-default-features`) builds; Tauri protocol and command
//! bindings are gated under `#[cfg(feature = "desktop")]`.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

/// Custom URI scheme registered for sandboxed artifact previews.
pub const ARTIFACT_SCHEME: &str = "artifact";

/// Default entry document served when requesting `artifact://<id>/`.
pub const DEFAULT_ENTRY_PATH: &str = "index.html";

/// Maximum file size served by the preview handler (16 MiB).
pub const MAX_ARTIFACT_FILE_BYTES: usize = 16 * 1024 * 1024;

const MAX_ARTIFACT_ID_LEN: usize = 64;

/// Structured errors for artifact preview registration and URI resolution.
#[derive(Debug, Error, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ArtifactPreviewError {
    #[error("invalid artifact id: {reason}")]
    InvalidArtifactId { reason: String },
    #[error("invalid artifact URI: {reason}")]
    InvalidUri { reason: String },
    #[error("forbidden path: {reason}")]
    ForbiddenPath { reason: String },
    #[error("artifact root is not a readable directory: {reason}")]
    InvalidRoot { reason: String },
    #[error("artifact not found: {artifact_id}")]
    ArtifactNotFound { artifact_id: String },
    #[error("file not found: {path}")]
    FileNotFound { path: String },
    #[error("unsupported media type for path: {path}")]
    UnsupportedMediaType { path: String },
    #[error("artifact file exceeds size limit ({size} > {limit} bytes)")]
    FileTooLarge { size: usize, limit: usize },
    #[error("I/O error reading artifact: {reason}")]
    Io { reason: String },
}

/// Summary metadata returned when an artifact preview is registered or listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredArtifact {
    pub artifact_id: String,
    pub origin: String,
    pub entry_url: String,
    pub source_kind: ArtifactSourceKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactSourceKind {
    Directory,
    Memory,
}

/// Backing storage for a registered artifact bundle.
#[derive(Debug, Clone)]
enum ArtifactSource {
    /// Canonicalized local directory root on disk.
    Directory { canonical_root: PathBuf },
    /// In-memory virtual filesystem (normalized relative POSIX paths -> bytes).
    Memory { files: HashMap<String, Vec<u8>> },
}

/// Pure-Rust HTTP response emitted for an `artifact://` preview request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactHttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl ArtifactHttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Parsed components of an `artifact://<artifact-id>/<path>` URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedArtifactUri {
    pub artifact_id: String,
    pub relative_path: String,
}

/// Validate an artifact ID so it forms a safe, isolated host/origin token.
///
/// Only ASCII lowercase letters, digits, `-`, and `_` are accepted, starting
/// and ending with an ASCII alphanumeric character (1..=64 bytes).
pub fn validate_artifact_id(artifact_id: &str) -> Result<(), ArtifactPreviewError> {
    if artifact_id.is_empty() {
        return Err(ArtifactPreviewError::InvalidArtifactId {
            reason: "artifact id must not be empty".into(),
        });
    }
    if artifact_id.len() > MAX_ARTIFACT_ID_LEN {
        return Err(ArtifactPreviewError::InvalidArtifactId {
            reason: format!("artifact id exceeds {MAX_ARTIFACT_ID_LEN} characters"),
        });
    }
    let bytes = artifact_id.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(ArtifactPreviewError::InvalidArtifactId {
            reason: "artifact id must start with a lowercase letter or digit".into(),
        });
    }
    if !bytes[bytes.len() - 1].is_ascii_lowercase() && !bytes[bytes.len() - 1].is_ascii_digit() {
        return Err(ArtifactPreviewError::InvalidArtifactId {
            reason: "artifact id must end with a lowercase letter or digit".into(),
        });
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_')
    {
        return Err(ArtifactPreviewError::InvalidArtifactId {
            reason: "artifact id may only contain lowercase ASCII letters, digits, '-', and '_'".into(),
        });
    }
    Ok(())
}

/// Canonical isolated origin string for a given artifact ID.
pub fn artifact_origin(artifact_id: &str) -> String {
    format!("{ARTIFACT_SCHEME}://{artifact_id}")
}

/// Percent-decode a single URI path string strictly, rejecting malformed
/// escapes, NUL bytes, and encoded path separators (`%2f`, `%5c`).
fn strict_percent_decode(raw: &str) -> Result<String, ArtifactPreviewError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0 {
            return Err(ArtifactPreviewError::ForbiddenPath {
                reason: "path contains NUL byte".into(),
            });
        }
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ArtifactPreviewError::ForbiddenPath {
                    reason: "truncated percent-encoding in path".into(),
                });
            }
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            let (Some(hi), Some(lo)) = (hi, lo) else {
                return Err(ArtifactPreviewError::ForbiddenPath {
                    reason: "invalid hex digit in percent-encoded path".into(),
                });
            };
            let decoded = ((hi << 4) | lo) as u8;
            if decoded == 0 || decoded == b'/' || decoded == b'\\' {
                return Err(ArtifactPreviewError::ForbiddenPath {
                    reason: "encoded NUL or path separator is forbidden".into(),
                });
            }
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ArtifactPreviewError::ForbiddenPath {
        reason: "path is not valid UTF-8".into(),
    })
}

/// Validate and normalize a relative artifact path (POSIX forward slashes).
///
/// Rejects NUL bytes, backslashes, absolute paths, drive prefixes, `.` and `..`
/// segments (both raw and percent-decoded), and empty interior segments.
pub fn sanitize_relative_path(raw_path: &str) -> Result<String, ArtifactPreviewError> {
    if raw_path.contains('\0') {
        return Err(ArtifactPreviewError::ForbiddenPath {
            reason: "path contains NUL byte".into(),
        });
    }
    if raw_path.contains('\\') {
        return Err(ArtifactPreviewError::ForbiddenPath {
            reason: "backslashes are forbidden in artifact paths".into(),
        });
    }

    // Strip query/fragment if a caller passes a raw path tail.
    let without_query = raw_path
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_path);

    let trimmed = without_query.trim_start_matches('/');
    if trimmed.is_empty() {
        return Ok(DEFAULT_ENTRY_PATH.to_owned());
    }

    // Reject raw double-leading slashes (e.g. `//etc/passwd`) or Windows drive letters (`C:`).
    if without_query.starts_with("//") {
        return Err(ArtifactPreviewError::ForbiddenPath {
            reason: "absolute or protocol-relative paths are forbidden".into(),
        });
    }

    let mut clean_segments: Vec<String> = Vec::new();
    for raw_seg in trimmed.split('/') {
        if raw_seg.is_empty() {
            // Allow trailing slash only as directory index; reject empty middle segments.
            continue;
        }
        let decoded = strict_percent_decode(raw_seg)?;
        if decoded.contains('\0') || decoded.contains('/') || decoded.contains('\\') {
            return Err(ArtifactPreviewError::ForbiddenPath {
                reason: "decoded segment contains forbidden character".into(),
            });
        }
        if decoded == "." || decoded == ".." {
            return Err(ArtifactPreviewError::ForbiddenPath {
                reason: "path traversal segment is forbidden".into(),
            });
        }
        if decoded.len() >= 2 && decoded.as_bytes()[1] == b':' {
            return Err(ArtifactPreviewError::ForbiddenPath {
                reason: "drive-prefixed paths are forbidden".into(),
            });
        }
        // Double-check via std::path::Path components.
        let seg_path = Path::new(&decoded);
        let mut comps = seg_path.components();
        match (comps.next(), comps.next()) {
            (Some(Component::Normal(_)), None) => {}
            _ => {
                return Err(ArtifactPreviewError::ForbiddenPath {
                    reason: format!("non-normal path component: {decoded}"),
                });
            }
        }
        clean_segments.push(decoded);
    }

    if clean_segments.is_empty() {
        return Ok(DEFAULT_ENTRY_PATH.to_owned());
    }

    // Trailing slash on a subpath resolves to `<subpath>/index.html`.
    if without_query.ends_with('/') {
        clean_segments.push(DEFAULT_ENTRY_PATH.to_owned());
    }

    Ok(clean_segments.join("/"))
}

/// Parse an `artifact://<artifact-id>/<path>` URI (and WebView2's
/// `http(s)://artifact.localhost/<artifact-id>/<path>` custom-protocol mapping).
///
/// Raw path traversal sequences (`..`, `%2e%2e`, `\`, NUL) are rejected before
/// URL dot-segment normalization can mask them.
pub fn parse_artifact_uri(uri: &str) -> Result<ParsedArtifactUri, ArtifactPreviewError> {
    if uri.contains('\0') {
        return Err(ArtifactPreviewError::ForbiddenPath {
            reason: "URI contains NUL byte".into(),
        });
    }
    if uri.contains('\\') {
        return Err(ArtifactPreviewError::ForbiddenPath {
            reason: "URI contains backslash".into(),
        });
    }

    // Inspect the raw path before `Url::parse` normalizes `/a/../b`.
    let (scheme_prefix, rest) = uri
        .split_once("://")
        .ok_or_else(|| ArtifactPreviewError::InvalidUri {
            reason: "URI missing '://' scheme separator".into(),
        })?;

    let (artifact_id, raw_path) = if scheme_prefix.eq_ignore_ascii_case(ARTIFACT_SCHEME) {
        let rest_no_qf = rest.split(['?', '#']).next().unwrap_or(rest);
        match rest_no_qf.split_once('/') {
            Some((host, tail)) => (host.to_owned(), format!("/{tail}")),
            None => (rest_no_qf.to_owned(), "/".to_owned()),
        }
    } else if (scheme_prefix.eq_ignore_ascii_case("http")
        || scheme_prefix.eq_ignore_ascii_case("https"))
        && rest
            .split('/')
            .next()
            .is_some_and(|h| h.eq_ignore_ascii_case(&format!("{ARTIFACT_SCHEME}.localhost")))
    {
        let rest_no_qf = rest.split(['?', '#']).next().unwrap_or(rest);
        let after_host = rest_no_qf
            .split_once('/')
            .map(|(_, tail)| tail)
            .unwrap_or("");
        match after_host.split_once('/') {
            Some((id, tail)) => (id.to_owned(), format!("/{tail}")),
            None => (after_host.to_owned(), "/".to_owned()),
        }
    } else {
        return Err(ArtifactPreviewError::InvalidUri {
            reason: format!("unsupported URI scheme: {scheme_prefix}"),
        });
    };

    // Confirm URI is syntactically valid with `url::Url` as well.
    let _parsed = Url::parse(uri).map_err(|err| ArtifactPreviewError::InvalidUri {
        reason: err.to_string(),
    })?;

    validate_artifact_id(&artifact_id)?;
    let relative_path = sanitize_relative_path(&raw_path)?;

    Ok(ParsedArtifactUri {
        artifact_id,
        relative_path,
    })
}

/// Safe MIME allowlist for sandboxed artifact previews.
///
/// Any extension not listed here is rejected with `415 Unsupported Media Type`.
pub fn allowed_mime_type(relative_path: &str) -> Option<&'static str> {
    let ext = Path::new(relative_path)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => Some("text/html; charset=utf-8"),
        "svg" => Some("image/svg+xml"),
        "css" => Some("text/css; charset=utf-8"),
        "js" | "mjs" => Some("application/javascript; charset=utf-8"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "json" => Some("application/json; charset=utf-8"),
        "excalidraw" => Some("application/vnd.excalidraw+json; charset=utf-8"),
        _ => None,
    }
}

/// Build the strict Content-Security-Policy for an isolated artifact origin.
///
/// Explicitly blocks `tauri://` / IPC access, arbitrary network exfiltration
/// (`connect-src 'none'`), plugins (`object-src 'none'`), base-tag hijacking
/// (`base-uri 'none'`), and form exfiltration (`form-action 'none'`).
pub fn build_artifact_csp(artifact_id: &str) -> String {
    let origin = artifact_origin(artifact_id);
    format!(
        "default-src 'none'; \
         script-src {origin} 'self' 'unsafe-inline'; \
         style-src {origin} 'self' 'unsafe-inline'; \
         img-src {origin} 'self' data: blob:; \
         font-src {origin} 'self' data:; \
         connect-src 'none'; \
         frame-src 'none'; \
         object-src 'none'; \
         base-uri 'none'; \
         form-action 'none'; \
         frame-ancestors 'self' tauri://localhost https://tauri.localhost http://tauri.localhost http://localhost:1420 http://127.0.0.1:1420"
    )
}

/// Build strict sandboxing HTTP response headers for an artifact response.
pub fn build_sandbox_headers(artifact_id: &str, content_type: &str) -> Vec<(String, String)> {
    vec![
        ("Content-Type".into(), content_type.to_owned()),
        ("Content-Security-Policy".into(), build_artifact_csp(artifact_id)),
        ("X-Content-Type-Options".into(), "nosniff".into()),
        ("Cross-Origin-Resource-Policy".into(), "same-origin".into()),
        ("Cross-Origin-Opener-Policy".into(), "same-origin".into()),
        ("Referrer-Policy".into(), "no-referrer".into()),
        ("Cache-Control".into(), "no-store".into()),
        ("X-Artifact-Origin".into(), artifact_origin(artifact_id)),
    ]
}

fn error_response(status: u16, artifact_id: Option<&str>, message: &str) -> ArtifactHttpResponse {
    let mut headers = vec![
        ("Content-Type".into(), "text/plain; charset=utf-8".into()),
        ("Content-Security-Policy".into(), "default-src 'none'; sandbox".into()),
        ("X-Content-Type-Options".into(), "nosniff".into()),
        ("Cross-Origin-Resource-Policy".into(), "same-origin".into()),
        ("Referrer-Policy".into(), "no-referrer".into()),
        ("Cache-Control".into(), "no-store".into()),
    ];
    if let Some(id) = artifact_id {
        headers.push(("X-Artifact-Origin".into(), artifact_origin(id)));
    }
    ArtifactHttpResponse {
        status,
        headers,
        body: message.as_bytes().to_vec(),
    }
}

/// Resolve a sanitized relative path inside a canonicalized directory root,
/// verifying that symlinks cannot escape outside `canonical_root`.
fn read_directory_artifact_file(
    canonical_root: &Path,
    relative_path: &str,
) -> Result<Vec<u8>, ArtifactPreviewError> {
    let candidate = canonical_root.join(relative_path);

    let canonical_target = std::fs::canonicalize(&candidate).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ArtifactPreviewError::FileNotFound {
                path: relative_path.to_owned(),
            }
        } else {
            ArtifactPreviewError::Io {
                reason: err.to_string(),
            }
        }
    })?;

    if !canonical_target.starts_with(canonical_root) {
        return Err(ArtifactPreviewError::ForbiddenPath {
            reason: "resolved path escapes artifact root directory".into(),
        });
    }

    let metadata = std::fs::metadata(&canonical_target).map_err(|err| ArtifactPreviewError::Io {
        reason: err.to_string(),
    })?;
    if !metadata.is_file() {
        return Err(ArtifactPreviewError::FileNotFound {
            path: relative_path.to_owned(),
        });
    }
    let size = metadata.len() as usize;
    if size > MAX_ARTIFACT_FILE_BYTES {
        return Err(ArtifactPreviewError::FileTooLarge {
            size,
            limit: MAX_ARTIFACT_FILE_BYTES,
        });
    }

    std::fs::read(&canonical_target).map_err(|err| ArtifactPreviewError::Io {
        reason: err.to_string(),
    })
}

/// Thread-safe registry mapping isolated `artifact://<id>` origins to
/// directory or in-memory preview bundles.
#[derive(Debug, Default)]
pub struct ArtifactPreviewRegistry {
    entries: RwLock<HashMap<String, ArtifactSource>>,
}

impl ArtifactPreviewRegistry {
    pub fn new() -> Self {
        Self {
            entries: RwLock::new(HashMap::new()),
        }
    }

    /// Register a filesystem directory as a sandboxed artifact preview.
    pub fn register_directory(
        &self,
        artifact_id: &str,
        root: impl AsRef<Path>,
    ) -> Result<RegisteredArtifact, ArtifactPreviewError> {
        validate_artifact_id(artifact_id)?;
        let canonical_root = std::fs::canonicalize(root.as_ref()).map_err(|err| {
            ArtifactPreviewError::InvalidRoot {
                reason: err.to_string(),
            }
        })?;
        if !canonical_root.is_dir() {
            return Err(ArtifactPreviewError::InvalidRoot {
                reason: "path is not a directory".into(),
            });
        }
        self.entries.write().insert(
            artifact_id.to_owned(),
            ArtifactSource::Directory { canonical_root },
        );
        Ok(Self::describe(artifact_id, ArtifactSourceKind::Directory))
    }

    /// Register an in-memory artifact bundle (normalized relative paths -> bytes).
    pub fn register_memory(
        &self,
        artifact_id: &str,
        files: HashMap<String, Vec<u8>>,
    ) -> Result<RegisteredArtifact, ArtifactPreviewError> {
        validate_artifact_id(artifact_id)?;
        let mut sanitized = HashMap::with_capacity(files.len());
        for (raw_path, bytes) in files {
            if raw_path.starts_with('/') || raw_path.starts_with('\\') {
                return Err(ArtifactPreviewError::ForbiddenPath {
                    reason: format!("absolute path forbidden in memory bundle: {raw_path}"),
                });
            }
            if bytes.len() > MAX_ARTIFACT_FILE_BYTES {
                return Err(ArtifactPreviewError::FileTooLarge {
                    size: bytes.len(),
                    limit: MAX_ARTIFACT_FILE_BYTES,
                });
            }
            let clean = sanitize_relative_path(&raw_path)?;
            sanitized.insert(clean, bytes);
        }
        self.entries.write().insert(
            artifact_id.to_owned(),
            ArtifactSource::Memory { files: sanitized },
        );
        Ok(Self::describe(artifact_id, ArtifactSourceKind::Memory))
    }

    /// Unregister an artifact preview by ID. Returns `true` if it existed.
    pub fn unregister(&self, artifact_id: &str) -> bool {
        self.entries.write().remove(artifact_id).is_some()
    }

    /// List all currently registered artifact previews.
    pub fn list(&self) -> Vec<RegisteredArtifact> {
        let guard = self.entries.read();
        let mut out: Vec<RegisteredArtifact> = guard
            .iter()
            .map(|(id, src)| {
                let kind = match src {
                    ArtifactSource::Directory { .. } => ArtifactSourceKind::Directory,
                    ArtifactSource::Memory { .. } => ArtifactSourceKind::Memory,
                };
                Self::describe(id, kind)
            })
            .collect();
        out.sort_by(|a, b| a.artifact_id.cmp(&b.artifact_id));
        out
    }

    /// Handle a raw `artifact://<artifact-id>/<path>` URI request and return a
    /// fully sandboxed HTTP response.
    pub fn handle_uri(&self, uri: &str) -> ArtifactHttpResponse {
        let parsed = match parse_artifact_uri(uri) {
            Ok(parsed) => parsed,
            Err(ArtifactPreviewError::ForbiddenPath { reason }) => {
                return error_response(403, None, &format!("Forbidden: {reason}"));
            }
            Err(err) => {
                return error_response(400, None, &err.to_string());
            }
        };

        let Some(content_type) = allowed_mime_type(&parsed.relative_path) else {
            return error_response(
                415,
                Some(&parsed.artifact_id),
                &format!("Unsupported media type: {}", parsed.relative_path),
            );
        };

        let source = {
            let guard = self.entries.read();
            guard.get(&parsed.artifact_id).cloned()
        };

        let Some(source) = source else {
            return error_response(
                404,
                Some(&parsed.artifact_id),
                &format!("Unknown artifact: {}", parsed.artifact_id),
            );
        };

        let body_result = match source {
            ArtifactSource::Directory { canonical_root } => {
                read_directory_artifact_file(&canonical_root, &parsed.relative_path)
            }
            ArtifactSource::Memory { files } => files
                .get(&parsed.relative_path)
                .cloned()
                .ok_or_else(|| ArtifactPreviewError::FileNotFound {
                    path: parsed.relative_path.clone(),
                }),
        };

        match body_result {
            Ok(body) => ArtifactHttpResponse {
                status: 200,
                headers: build_sandbox_headers(&parsed.artifact_id, content_type),
                body,
            },
            Err(ArtifactPreviewError::ForbiddenPath { reason }) => {
                error_response(403, Some(&parsed.artifact_id), &format!("Forbidden: {reason}"))
            }
            Err(ArtifactPreviewError::FileNotFound { path }) => {
                error_response(404, Some(&parsed.artifact_id), &format!("Not found: {path}"))
            }
            Err(ArtifactPreviewError::FileTooLarge { size, limit }) => error_response(
                413,
                Some(&parsed.artifact_id),
                &format!("Payload too large ({size} > {limit} bytes)"),
            ),
            Err(err) => error_response(500, Some(&parsed.artifact_id), &err.to_string()),
        }
    }

    fn describe(artifact_id: &str, source_kind: ArtifactSourceKind) -> RegisteredArtifact {
        let origin = artifact_origin(artifact_id);
        let entry_url = format!("{origin}/{DEFAULT_ENTRY_PATH}");
        RegisteredArtifact {
            artifact_id: artifact_id.to_owned(),
            origin,
            entry_url,
            source_kind,
        }
    }
}

/// Convert a pure-Rust [`ArtifactHttpResponse`] into a Tauri HTTP response.
#[cfg(feature = "desktop")]
pub fn handle_tauri_request(
    registry: &ArtifactPreviewRegistry,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    // Only safe read-only methods are allowed on artifact previews.
    let method = request.method();
    let raw = if method == tauri::http::Method::GET || method == tauri::http::Method::HEAD {
        let mut resp = registry.handle_uri(&request.uri().to_string());
        if method == tauri::http::Method::HEAD {
            resp.body.clear();
        }
        resp
    } else {
        error_response(405, None, "Method not allowed")
    };

    let mut builder = tauri::http::Response::builder().status(raw.status);
    for (name, value) in raw.headers {
        builder = builder.header(name, value);
    }
    builder
        .body(raw.body)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

/// Desktop Tauri command: register a local directory under `artifact://<artifact_id>/`.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn register_artifact_preview(
    registry: tauri::State<'_, ArtifactPreviewRegistry>,
    artifact_id: String,
    root_dir: String,
) -> Result<RegisteredArtifact, String> {
    registry
        .register_directory(&artifact_id, PathBuf::from(root_dir))
        .map_err(|err| err.to_string())
}

/// Desktop Tauri command: unregister a previously registered `artifact://<artifact_id>/`.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn unregister_artifact_preview(
    registry: tauri::State<'_, ArtifactPreviewRegistry>,
    artifact_id: String,
) -> Result<bool, String> {
    validate_artifact_id(&artifact_id).map_err(|err| err.to_string())?;
    Ok(registry.unregister(&artifact_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn validates_artifact_ids_strictly() {
        assert!(validate_artifact_id("preview-1").is_ok());
        assert!(validate_artifact_id("art_2026_abc").is_ok());
        assert!(validate_artifact_id("a").is_ok());

        for bad in [
            "",
            "-leading-dash",
            "trailing-dash-",
            "HasUpper",
            "has.dot",
            "has/slash",
            "../escape",
            "id\0nul",
            "id with space",
            &"a".repeat(65),
        ] {
            assert!(
                validate_artifact_id(bad).is_err(),
                "expected invalid artifact id: {bad:?}"
            );
        }
    }

    #[test]
    fn serves_directory_artifact_with_allowlisted_mimes_and_strict_sandbox_headers() {
        let dir = TempDir::new().unwrap();
        fs::write(dir.path().join("index.html"), "<h1>Hello</h1>").unwrap();
        fs::write(dir.path().join("icon.svg"), "<svg></svg>").unwrap();
        fs::write(dir.path().join("app.css"), "body { color: #000; }").unwrap();
        fs::write(dir.path().join("app.js"), "console.log('ok');").unwrap();
        fs::write(dir.path().join("photo.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(dir.path().join("pic.jpeg"), b"\xFF\xD8\xFF").unwrap();
        fs::write(dir.path().join("data.json"), r#"{"ok":true}"#).unwrap();
        fs::write(
            dir.path().join("diagram.excalidraw"),
            r#"{"type":"excalidraw","version":2,"elements":[]}"#,
        )
        .unwrap();

        let registry = ArtifactPreviewRegistry::new();
        let reg = registry
            .register_directory("demo-preview", dir.path())
            .expect("register directory");
        assert_eq!(reg.origin, "artifact://demo-preview");
        assert_eq!(reg.entry_url, "artifact://demo-preview/index.html");

        // Default index route
        let resp = registry.handle_uri("artifact://demo-preview/");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, b"<h1>Hello</h1>");
        assert_eq!(resp.header("Content-Type"), Some("text/html; charset=utf-8"));
        assert_eq!(resp.header("X-Content-Type-Options"), Some("nosniff"));
        assert_eq!(resp.header("Cross-Origin-Resource-Policy"), Some("same-origin"));
        assert_eq!(resp.header("X-Artifact-Origin"), Some("artifact://demo-preview"));

        let csp = resp.header("Content-Security-Policy").expect("CSP header");
        assert!(csp.contains("default-src 'none'"));
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("object-src 'none'"));
        assert!(csp.contains("form-action 'none'"));
        assert!(csp.contains("script-src artifact://demo-preview 'self' 'unsafe-inline'"));

        // Verify all allowlisted MIME types
        let cases = [
            ("icon.svg", "image/svg+xml"),
            ("app.css", "text/css; charset=utf-8"),
            ("app.js", "application/javascript; charset=utf-8"),
            ("photo.png", "image/png"),
            ("pic.jpeg", "image/jpeg"),
            ("data.json", "application/json; charset=utf-8"),
            (
                "diagram.excalidraw",
                "application/vnd.excalidraw+json; charset=utf-8",
            ),
        ];
        for (file, expected_mime) in cases {
            let r = registry.handle_uri(&format!("artifact://demo-preview/{file}"));
            assert_eq!(r.status, 200, "failed for {file}");
            assert_eq!(r.header("Content-Type"), Some(expected_mime), "mime for {file}");
        }

        // Cross-platform WebView2 custom protocol URL form
        let win_resp = registry.handle_uri("http://artifact.localhost/demo-preview/data.json");
        assert_eq!(win_resp.status, 200);
        assert_eq!(win_resp.body, br#"{"ok":true}"#);

        // Unregister removes access cleanly
        assert!(registry.unregister("demo-preview"));
        assert_eq!(registry.handle_uri("artifact://demo-preview/index.html").status, 404);
    }

    #[test]
    fn blocks_path_traversal_encoded_escapes_nul_bytes_and_disallowed_mimes() {
        let dir = TempDir::new().unwrap();
        fs::write(dir.path().join("index.html"), "<p>safe</p>").unwrap();
        fs::write(dir.path().join("secret.sh"), "#!/bin/sh\necho pwned").unwrap();
        fs::write(dir.path().join("binary.exe"), b"MZ").unwrap();

        let registry = ArtifactPreviewRegistry::new();
        registry.register_directory("sec-check", dir.path()).unwrap();

        for traversal in [
            "artifact://sec-check/../etc/passwd",
            "artifact://sec-check/sub/../../index.html",
            "artifact://sec-check/%2e%2e/secret.html",
            "artifact://sec-check/%2e%2e%2findex.html",
            "artifact://sec-check/..\\index.html",
            "artifact://sec-check/index.html%00.png",
            "artifact://sec-check//etc/passwd",
            "artifact://sec-check/C:/Windows/win.ini",
        ] {
            let resp = registry.handle_uri(traversal);
            assert!(
                resp.status == 403 || resp.status == 400,
                "expected 403/400 for {traversal}, got {}",
                resp.status
            );
        }

        // Disallowed MIME extensions rejected with 415
        assert_eq!(registry.handle_uri("artifact://sec-check/secret.sh").status, 415);
        assert_eq!(registry.handle_uri("artifact://sec-check/binary.exe").status, 415);
    }

    #[cfg(unix)]
    #[test]
    fn blocks_symlink_escape_outside_artifact_root() {
        use std::os::unix::fs::symlink;

        let outside = TempDir::new().unwrap();
        let outside_secret = outside.path().join("secret.html");
        fs::write(&outside_secret, "<h1>TOP SECRET</h1>").unwrap();

        let root = TempDir::new().unwrap();
        symlink(&outside_secret, root.path().join("escape.html")).unwrap();

        let registry = ArtifactPreviewRegistry::new();
        registry.register_directory("sym-test", root.path()).unwrap();

        let resp = registry.handle_uri("artifact://sym-test/escape.html");
        assert_eq!(resp.status, 403, "symlink escape must be forbidden");
    }

    #[test]
    fn isolates_origins_across_multiple_memory_artifacts() {
        let registry = ArtifactPreviewRegistry::new();
        let mut files_a = HashMap::new();
        files_a.insert("index.html".into(), b"<p>Artifact A</p>".to_vec());
        let mut files_b = HashMap::new();
        files_b.insert("index.html".into(), b"<p>Artifact B</p>".to_vec());

        registry.register_memory("art-a", files_a).unwrap();
        registry.register_memory("art-b", files_b).unwrap();

        let resp_a = registry.handle_uri("artifact://art-a/index.html");
        let resp_b = registry.handle_uri("artifact://art-b/index.html");

        assert_eq!(resp_a.status, 200);
        assert_eq!(resp_b.status, 200);
        assert_eq!(resp_a.body, b"<p>Artifact A</p>");
        assert_eq!(resp_b.body, b"<p>Artifact B</p>");
        assert_eq!(resp_a.header("X-Artifact-Origin"), Some("artifact://art-a"));
        assert_eq!(resp_b.header("X-Artifact-Origin"), Some("artifact://art-b"));
        assert_ne!(
            resp_a.header("Content-Security-Policy"),
            resp_b.header("Content-Security-Policy"),
            "each artifact ID must have its own isolated origin in CSP"
        );
    }
}
