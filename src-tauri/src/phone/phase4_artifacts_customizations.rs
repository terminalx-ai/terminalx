//! Phase 4 (PRO-641) Phone RPC handlers: Local & Team Artifacts (`artifacts: 1`)
//! and Customizations — Skills, Plugins & MCP Servers (`customizations: 1`).
//!
//! Security & transport invariants:
//! - Every request struct enforces `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! - Responses use `camelCase`.
//! - Inline artifact payloads are strictly capped at 512 KiB (`524_288` bytes)
//!   so replies fit cleanly inside the 1 MiB Relay frame ceiling.
//! - NEVER leak raw host absolute paths (`dirPath`, `skillFilePath`, `installPath`,
//!   `cwd`, `originalPath`, full filesystem `path`), env var values, API keys,
//!   OAuth tokens, Bearer tokens, or header secret values.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead as _, BufReader, Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::Result;
use base64::{engine::general_purpose, Engine as _};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::artifacts::{self, ArtifactKind, ArtifactRecord, ArtifactVersion};
use crate::marketplace_plugins;
use crate::mcp::{McpServerInfo, McpServerState};
use crate::remote::protocol::RpcError;
use crate::skills::{self, DiscoveredSkill, SkillSource};
use crate::store::{self, index, projects};

use super::rpc::{
    allowed_agent_media_roots, canonical_session_root, collect_log_path_hints_from_json,
    is_forbidden_external_document_path, is_forbidden_external_media_path,
    is_raster_or_video_path, is_strictly_relative_path, is_windows_drive_path,
    normalize_media_path_input, parse_params, resolve_session_relative_media_path,
    session_tab_roots, strip_prefix_cross_platform, MobileConnection, MobileRuntime,
    PhoneRpcError, RelativeMediaResolution,
};

/// Maximum inline payload size (UTF-8 text or base64 binary) returned over Relay.
pub(crate) const INLINE_ARTIFACT_LIMIT_BYTES: usize = 512 * 1024;
/// Raw binary byte ceiling whose base64 expansion stays within `INLINE_ARTIFACT_LIMIT_BYTES`.
const BINARY_RAW_LIMIT_BYTES: usize = (INLINE_ARTIFACT_LIMIT_BYTES / 4) * 3;
/// Target raw chunk size when streaming binary artifacts across multiple RPC replies
/// (multiple of 3 so non-final base64 chunks carry no `=` padding).
const ARTIFACT_BINARY_CHUNK_TARGET_BYTES: usize = (1024 * 1024 / 3) * 3;
/// Target raw chunk size when streaming UTF-8 text artifacts across multiple RPC replies.
const ARTIFACT_TEXT_CHUNK_TARGET_BYTES: usize = 512 * 1024;
/// Maximum number of conversation media/document items returned in `artifacts.list`.
const CHAT_ARTIFACT_ITEMS_LIMIT: usize = 200;
/// Maximum number of characters kept in a sanitized chat artifact snippet.
const CHAT_SNIPPET_MAX_CHARS: usize = 120;
/// Prefix for opaque chat media preview tokens (`chat-media:<tab_id>:<seq>:<index>`).
pub(crate) const CHAT_MEDIA_TOKEN_PREFIX: &str = "chat-media:";
/// Strict CSP header metadata for sandboxed HTML artifact preview on mobile.
const HTML_SANDBOX_CSP: &str =
    "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:;";
/// Soft context token budget ceiling displayed by the Customizations budget meter.
const CONTEXT_TOKEN_BUDGET_LIMIT: u64 = 20_000;

const CUSTOMIZATIONS_TOGGLES_FILE: &str = "customizations-disabled.json";
const TEAM_ARTIFACTS_CACHE_FILE: &str = "team-artifacts-cache.json";

static TOGGLES_LOCK: Mutex<()> = Mutex::new(());

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn sanitize_label(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "local".into();
    }
    if trimmed.starts_with("~/") || trimmed.starts_with('.') {
        return trimmed.to_string();
    }
    if trimmed.starts_with('/') || trimmed.contains(":\\") {
        return Path::new(trimmed)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("local")
            .to_string();
    }
    trimmed.to_string()
}

/// Sanitize an MCP server target for display:
/// - HTTP(S) URLs retain only scheme + host (+ port) + path (never userinfo/query/fragment).
/// - Commands retain only the executable basename (never absolute host paths or secret CLI args).
pub(crate) fn sanitize_mcp_target(raw: &str) -> (String, &'static str) {
    let trimmed = raw.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        if let Ok(parsed) = url::Url::parse(trimmed) {
            let host = parsed.host_str().unwrap_or("remote");
            let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            let path = parsed.path();
            let clean_path = if path == "/" { "" } else { path };
            return (format!("{}://{host}{port}{clean_path}", parsed.scheme()), "http");
        }
        return ("https://<redacted>".into(), "http");
    }
    let first = trimmed.split_whitespace().next().unwrap_or("stdio");
    let bin = Path::new(first)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("stdio");
    (bin.to_string(), "stdio")
}

/// Strip any host path segments from error strings returned to mobile.
fn sanitize_error_text(raw: &str) -> String {
    let mut out = raw.trim().to_string();
    if let Some(home) = dirs::home_dir() {
        let home_str = home.to_string_lossy();
        if !home_str.is_empty() {
            out = out.replace(home_str.as_ref(), "~");
        }
    }
    if let Ok(root) = store::root() {
        let root_str = root.to_string_lossy();
        if !root_str.is_empty() {
            out = out.replace(root_str.as_ref(), "<terminalx>");
        }
    }
    if out.len() > 300 {
        let mut end = 300;
        while !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
        out.push('…');
    }
    out
}

fn estimate_tokens(chars: usize) -> u64 {
    (chars as u64).div_ceil(4)
}

// ---------------------------------------------------------------------------
// Local Session Artifacts (`artifacts: 1`)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactsListParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactsGetParams {
    session_id: String,
    slug: String,
    #[serde(default)]
    version: Option<u32>,
    #[serde(default)]
    chunked: Option<bool>,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    max_bytes: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneArtifactVersion {
    version: u32,
    filename: String,
    relative_path: String,
    size_bytes: u64,
    content_type: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_tab_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_tab_title: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneArtifactRecord {
    id: String,
    slug: String,
    title: String,
    session_id: String,
    kind: ArtifactKind,
    content_type: String,
    latest_version: u32,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_tab_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_tab_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_sender: Option<String>,
    versions: Vec<PhoneArtifactVersion>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneChatArtifactItem {
    id: String,
    filename: String,
    title: String,
    kind: String,
    content_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    size_bytes: Option<u64>,
    sender: String,
    tab_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tab_title: Option<String>,
    seq: u64,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    snippet: Option<String>,
    preview_path: String,
}

#[derive(Clone, Debug)]
struct PublishSourceMeta {
    version: u32,
    seq: u64,
    tab_id: String,
    tab_title: Option<String>,
}

#[derive(Clone, Debug)]
struct RawChatMediaRef {
    raw_path: String,
    normalized_path: String,
    filename: String,
    title: String,
    kind: &'static str,
    content_type: String,
    sender: &'static str,
    snippet_source: Option<String>,
}

fn relative_artifact_path(slug: &str, ver: &ArtifactVersion) -> String {
    let clean_name = Path::new(&ver.filename)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("artifact");
    format!("{slug}/v{}/{clean_name}", ver.version)
}

fn path_basename(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return None;
    }
    let last = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
    if last.is_empty() || last == "." || last == ".." {
        None
    } else {
        Some(last.to_string())
    }
}

fn looks_like_raw_path(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.starts_with('/')
        || trimmed.starts_with("~/")
        || trimmed.starts_with("~\\")
        || trimmed.starts_with("file://")
        || is_windows_drive_path(trimmed)
        || trimmed.contains(":\\")
        || trimmed.contains(":/")
        || trimmed.starts_with("\\\\")
}

/// Classify a filename into a chat artifact `(kind, mime)` pair.
fn classify_chat_artifact_filename(filename: &str) -> Option<(&'static str, String)> {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(("image", "image/png".into())),
        "apng" => Some(("image", "image/apng".into())),
        "jpg" | "jpeg" | "jfif" => Some(("image", "image/jpeg".into())),
        "gif" => Some(("image", "image/gif".into())),
        "webp" => Some(("image", "image/webp".into())),
        "avif" => Some(("image", "image/avif".into())),
        "bmp" => Some(("image", "image/bmp".into())),
        "ico" => Some(("image", "image/vnd.microsoft.icon".into())),
        "tif" | "tiff" => Some(("image", "image/tiff".into())),
        "heic" => Some(("image", "image/heic".into())),
        "heif" => Some(("image", "image/heif".into())),
        "svg" => Some(("image", "image/svg+xml".into())),
        "mp4" | "m4v" => Some(("video", "video/mp4".into())),
        "mov" => Some(("video", "video/quicktime".into())),
        "webm" => Some(("video", "video/webm".into())),
        "pdf" => Some(("pdf", "application/pdf".into())),
        "html" | "htm" => Some(("html", "text/html".into())),
        "md" | "markdown" => Some(("markdown", "text/markdown".into())),
        "txt" | "text" => Some(("text", "text/plain".into())),
        "json" => Some(("document", "application/json".into())),
        "csv" => Some(("document", "text/csv".into())),
        "docx" => Some((
            "document",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document".into(),
        )),
        "pptx" => Some((
            "document",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation".into(),
        )),
        "xlsx" => Some((
            "document",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into(),
        )),
        "rtf" => Some(("document", "application/rtf".into())),
        "excalidraw" => Some(("document", "application/vnd.excalidraw+json".into())),
        _ => None,
    }
}

fn has_traversal_segment(raw: &str) -> bool {
    raw.split(['/', '\\']).any(|seg| seg == "..")
}

fn is_forbidden_chat_candidate_path(session: &index::SessionEntry, normalized: &str) -> bool {
    if normalized.is_empty()
        || normalized.contains('\0')
        || normalized.contains('*')
        || normalized.contains('?')
        || has_traversal_segment(normalized)
        || normalized.starts_with("\\\\")
        || normalized.starts_with("//")
    {
        return true;
    }
    let Some(filename) = path_basename(normalized) else {
        return true;
    };
    if artifacts::is_secret_filename(&filename) {
        return true;
    }

    let slash_lower = normalized.replace('\\', "/").to_ascii_lowercase();
    for sensitive in [
        "/.ssh/",
        "/.aws/",
        "/.gnupg/",
        "/.kube/",
        "/.config/gh/",
        "/library/keychains/",
    ] {
        if slash_lower.contains(sensitive)
            || slash_lower.starts_with(&sensitive[1..])
            || slash_lower.starts_with(&format!("~{sensitive}"))
        {
            return true;
        }
    }
    // Never surface documents/configs from agent home config dirs (`~/.claude`, `~/.codex`).
    let is_raster_or_video = classify_chat_artifact_filename(&filename)
        .is_some_and(|(kind, mime)| (kind == "image" && mime != "image/svg+xml") || kind == "video");
    if !is_raster_or_video {
        for agent_cfg in ["/.claude/", "/.codex/"] {
            if slash_lower.contains(agent_cfg)
                || slash_lower.starts_with(&agent_cfg[1..])
                || slash_lower.starts_with(&format!("~{agent_cfg}"))
            {
                return true;
            }
        }
    }
    for sys_prefix in ["/etc/", "/private/etc/", "/var/db/", "/system/"] {
        if slash_lower.starts_with(sys_prefix) || slash_lower == sys_prefix.trim_end_matches('/') {
            return true;
        }
    }
    if is_windows_drive_path(&slash_lower) {
        let after_drive = &slash_lower[2..];
        for win_sys in ["/windows/", "/programdata/", "/program files/", "/program files (x86)/"] {
            if after_drive.starts_with(win_sys) {
                return true;
            }
        }
    }

    // Reject paths inside store::root() unless they belong to THIS session's attachments folder.
    if let Ok(store_root) = store::root() {
        let store_roots = {
            let mut v = vec![store_root.clone()];
            if let Ok(c) = crate::paths::canonicalize(&store_root) {
                let c_buf = c.to_path_buf();
                if c_buf != store_root {
                    v.push(c_buf);
                }
            }
            v
        };
        let in_store = store_roots.iter().any(|root| {
            let root_s = root.to_string_lossy();
            strip_prefix_cross_platform(normalized, &root_s).is_some()
                || Path::new(normalized).starts_with(root)
        });
        if in_store {
            let in_session_attachments = store::attachments_dir(&session.id)
                .ok()
                .is_some_and(|att| {
                    let att_s = att.to_string_lossy();
                    let in_raw = strip_prefix_cross_platform(normalized, &att_s).is_some()
                        || Path::new(normalized).starts_with(&att);
                    let in_canon = crate::paths::canonicalize(&att).ok().is_some_and(|c| {
                        let cs = c.to_string_lossy();
                        strip_prefix_cross_platform(normalized, &cs).is_some()
                            || Path::new(normalized).starts_with(&c)
                    });
                    in_raw || in_canon
                });
            if !in_session_attachments {
                return true;
            }
        }
    }

    false
}

fn redact_single_path_like_segment(core: &str) -> Option<String> {
    let core_lower = core.to_ascii_lowercase();
    let is_path_like = core_lower.starts_with("file://")
        || is_windows_drive_path(core)
        || core.starts_with("\\\\")
        || (core.starts_with('/') && core.len() > 1 && core[1..].contains('/'))
        || core.starts_with("~/")
        || core.starts_with("~\\");
    if !is_path_like {
        return None;
    }
    let normalized = normalize_media_path_input(core).unwrap_or_else(|| core.to_string());
    let slash_lower = normalized.replace('\\', "/").to_ascii_lowercase();
    let sensitive = [
        "/.ssh/",
        "/.aws/",
        "/.gnupg/",
        "/.kube/",
        "/.config/gh/",
        "/library/keychains/",
        "/etc/",
        "/private/etc/",
        "/var/db/",
        "/system/",
    ]
    .iter()
    .any(|s| slash_lower.contains(s))
        || path_basename(&normalized).is_some_and(|name| artifacts::is_secret_filename(&name));
    if sensitive {
        Some("<redacted>".into())
    } else {
        Some(path_basename(&normalized).unwrap_or_else(|| "file".into()))
    }
}

/// Strip host directory prefixes and raw absolute paths from text sent to mobile.
fn redact_host_paths(raw: &str, session: &index::SessionEntry) -> String {
    let mut out = raw.to_string();

    // First replace known exact roots (workspace, project, store, home) in both raw and canonical form.
    let mut exact_roots: Vec<String> = Vec::new();
    for candidate in [&session.cwd, &session.project_path] {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() {
            exact_roots.push(trimmed.to_string());
            if let Ok(canon) = crate::paths::canonicalize(Path::new(trimmed)) {
                exact_roots.push(canon.to_string_lossy().into_owned());
            }
        }
    }
    if let Ok(root) = store::root() {
        exact_roots.push(root.to_string_lossy().into_owned());
        if let Ok(canon) = crate::paths::canonicalize(&root) {
            exact_roots.push(canon.to_string_lossy().into_owned());
        }
    }
    if let Some(home) = dirs::home_dir() {
        exact_roots.push(home.to_string_lossy().into_owned());
        if let Ok(canon) = crate::paths::canonicalize(&home) {
            exact_roots.push(canon.to_string_lossy().into_owned());
        }
    }
    // Sort longest-first so nested roots replace before parent prefixes.
    exact_roots.sort_by_key(|a| std::cmp::Reverse(a.len()));
    exact_roots.dedup();
    for root in &exact_roots {
        if root.len() >= 2 {
            let trimmed = root.trim_end_matches(['/', '\\']);
            if !trimmed.is_empty() {
                out = out.replace(&format!("{trimmed}/"), "");
                out = out.replace(&format!("{trimmed}\\"), "");
                out = out.replace(trimmed, "<path>");
            }
        }
    }

    // Next scan every delimited chunk (handling markdown links like `](file:///...)`, inline code,
    // and `key=value` flags like `--input=/Volumes/Private/report.pdf` or `url=file:///...`)
    // and scrub any remaining file://, Unix absolute (/a/b), or Windows drive (C:\a\b) paths.
    let mut result = String::with_capacity(out.len());
    let mut chunk_start = 0usize;
    let is_sep = |c: char| {
        c.is_whitespace() || matches!(c, '`' | '\'' | '"' | '(' | ')' | '[' | ']' | '<' | '>' | '{' | '}' | '=')
    };
    let redact_chunk = |seg: &str, buf: &mut String| {
        let (prefix, core, suffix) = split_token_delimiters(seg);
        if let Some(replaced) = redact_single_path_like_segment(core) {
            buf.push_str(prefix);
            buf.push_str(&replaced);
            buf.push_str(suffix);
            return;
        }
        // Also handle non-`=` prefixed embedded `file://` URLs (e.g. `src:file:///...`).
        let core_lower = core.to_ascii_lowercase();
        if let Some(file_pos) = core_lower.find("file://") {
            if file_pos > 0 {
                if let Some(replaced) = redact_single_path_like_segment(&core[file_pos..]) {
                    buf.push_str(prefix);
                    buf.push_str(&core[..file_pos]);
                    buf.push_str(&replaced);
                    buf.push_str(suffix);
                    return;
                }
            }
        }
        buf.push_str(seg);
    };
    for (idx, ch) in out.char_indices() {
        if is_sep(ch) {
            if idx > chunk_start {
                redact_chunk(&out[chunk_start..idx], &mut result);
            }
            result.push(ch);
            chunk_start = idx + ch.len_utf8();
        }
    }
    if chunk_start < out.len() {
        redact_chunk(&out[chunk_start..], &mut result);
    }
    result
}

fn split_token_delimiters(token: &str) -> (&str, &str, &str) {
    let lead_trim = |c: char| matches!(c, '`' | '\'' | '"' | '(' | '[' | '<' | '{');
    let trail_trim = |c: char| matches!(c, '`' | '\'' | '"' | ')' | ']' | '>' | '}' | '.' | ',' | ';' | ':' | '!' | '?');
    let start = token
        .find(|c: char| !lead_trim(c))
        .unwrap_or(token.len());
    let rest = &token[start..];
    let end_rel = rest
        .rfind(|c: char| !trail_trim(c))
        .map(|idx| idx + rest[idx..].chars().next().map_or(0, char::len_utf8))
        .unwrap_or(0);
    (&token[..start], &rest[..end_rel], &rest[end_rel..])
}

fn build_chat_snippet(raw_text: &str, session: &index::SessionEntry) -> Option<String> {
    let cleaned = redact_host_paths(raw_text, session);
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let char_count = collapsed.chars().count();
    if char_count <= CHAT_SNIPPET_MAX_CHARS {
        Some(collapsed)
    } else {
        let mut truncated: String = collapsed.chars().take(CHAT_SNIPPET_MAX_CHARS - 1).collect();
        truncated.push('…');
        Some(truncated)
    }
}

fn sanitize_chat_title(label: Option<&str>, filename: &str, session: &index::SessionEntry) -> String {
    let Some(raw) = label.map(str::trim).filter(|s| !s.is_empty()) else {
        return filename.to_string();
    };
    if looks_like_raw_path(raw) {
        return path_basename(raw).unwrap_or_else(|| filename.to_string());
    }
    let redacted = redact_host_paths(raw, session);
    let trimmed = redacted.trim();
    if trimmed.is_empty() || trimmed == "<path>" {
        filename.to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_web_or_non_local_href(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("javascript:")
        || lower.starts_with("data:")
        || lower.starts_with("tel:")
        || lower.starts_with('#')
}

fn extract_markdown_link_dest(inside: &str) -> Option<&str> {
    let trimmed = inside.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(after_lt) = trimmed.strip_prefix('<') {
        let end = after_lt.find('>')?;
        let dest = after_lt[..end].trim();
        return (!dest.is_empty()).then_some(dest);
    }
    // Strip optional trailing markdown title (`path "title"` or `path 'title'`).
    if let Some(ws_idx) = trimmed.find(char::is_whitespace) {
        let rest = trimmed[ws_idx..].trim_start();
        if rest.starts_with('"') || rest.starts_with('\'') || rest.starts_with('(') {
            return Some(&trimmed[..ws_idx]);
        }
    }
    Some(trimmed)
}

/// Scan chat text for local media and document references from markdown links/images,
/// inline code spans, `file://` URLs, and bare Unix/Windows/relative file paths.
fn extract_mentioned_paths_from_text(text: &str) -> Vec<(String, Option<String>)> {
    let mut found: Vec<(String, Option<String>)> = Vec::new();
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    let mut push_candidate = |raw_href: &str, label: Option<String>| -> bool {
        let cleaned = raw_href
            .trim()
            .trim_matches(['`', '\'', '"', '<', '>'])
            .trim_end_matches(['.', ',', ';', ':', '!', '?']);
        if cleaned.is_empty()
            || cleaned.contains('*')
            || cleaned.contains('?')
            || is_web_or_non_local_href(cleaned)
        {
            return false;
        }
        let Some(norm) = normalize_media_path_input(cleaned) else {
            return false;
        };
        let Some(fname) = path_basename(&norm) else {
            return false;
        };
        if classify_chat_artifact_filename(&fname).is_none() {
            return false;
        }
        found.push((cleaned.to_string(), label));
        true
    };

    while i < len {
        // 1. Markdown image `![alt](href)` or link `[label](href)`.
        if bytes[i] == b'[' || (bytes[i] == b'!' && i + 1 < len && bytes[i + 1] == b'[') {
            let bracket_start = if bytes[i] == b'!' { i + 1 } else { i };
            if let Some(close_rel) = text[bracket_start + 1..].find(']') {
                let close_idx = bracket_start + 1 + close_rel;
                let label_slice = &text[bracket_start + 1..close_idx];
                if !label_slice.contains('\n') && close_idx + 1 < len && bytes[close_idx + 1] == b'(' {
                    // Find matching `)` on the same line, supporting one level of nested parens.
                    let paren_start = close_idx + 2;
                    let mut depth = 1usize;
                    let mut j = paren_start;
                    while j < len && bytes[j] != b'\n' {
                        if bytes[j] == b'(' {
                            depth += 1;
                        } else if bytes[j] == b')' {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        j += 1;
                    }
                    if j < len && depth == 0 {
                        let inside = &text[paren_start..j];
                        if let Some(dest) = extract_markdown_link_dest(inside) {
                            let label = (!label_slice.trim().is_empty())
                                .then(|| label_slice.trim().to_string());
                            let _ = push_candidate(dest, label);
                        }
                        i = j + 1;
                        continue;
                    }
                }
            }
        }

        // 2. Inline code span `` `...` `` (single backtick, single line).
        if bytes[i] == b'`' && (i + 1 >= len || bytes[i + 1] != b'`') {
            if let Some(end_rel) = text[i + 1..].find('`') {
                let inner = &text[i + 1..i + 1 + end_rel];
                if !inner.contains('\n') {
                    // Try the whole inline code span first (handles paths with spaces).
                    let pushed_whole = !inner.contains("&&")
                        && !inner.contains('|')
                        && !inner.contains(';')
                        && push_candidate(inner, None);
                    if !pushed_whole {
                        for tok in inner.split_whitespace() {
                            let (_, core, _) = split_token_delimiters(tok);
                            let _ = push_candidate(core, None);
                        }
                    }
                    i = i + 1 + end_rel + 1;
                    continue;
                }
            }
        }

        // 3. Bare token scan.
        let ch = text[i..].chars().next().unwrap();
        if ch.is_whitespace() || matches!(ch, '`' | '\'' | '"' | '(' | ')' | '[' | ']' | '<' | '>') {
            i += ch.len_utf8();
            continue;
        }
        let tok_start = i;
        while i < len {
            let c = text[i..].chars().next().unwrap();
            if c.is_whitespace() || matches!(c, '`' | '\'' | '"' | '(' | ')' | '[' | ']' | '<' | '>') {
                break;
            }
            i += c.len_utf8();
        }
        let token = &text[tok_start..i];
        let _ = push_candidate(token, None);
    }

    found
}

/// Deterministically extract chat media/document references from a single tab log event.
/// Shared by `artifacts.list` and `resolve_chat_media_token` so token indices always match.
fn extract_event_chat_media(
    session: &index::SessionEntry,
    event: &Value,
) -> Vec<RawChatMediaRef> {
    let Some(payload) = event.get("payload") else {
        return Vec::new();
    };
    let Some(kind_tag) = payload.get("type").and_then(Value::as_str) else {
        return Vec::new();
    };

    let mut out: Vec<RawChatMediaRef> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_ref = |raw_path: &str,
                        explicit_title: Option<&str>,
                        explicit_mime: Option<&str>,
                        sender: &'static str,
                        snippet_source: Option<&str>,
                        allow_unknown_attachment: bool| {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() || is_web_or_non_local_href(trimmed) {
            return;
        }
        let Some(normalized) = normalize_media_path_input(trimmed) else {
            return;
        };
        if is_forbidden_chat_candidate_path(session, &normalized) {
            return;
        }
        let Some(filename) = path_basename(&normalized) else {
            return;
        };
        let classified = classify_chat_artifact_filename(&filename).or_else(|| {
            if !allow_unknown_attachment {
                return None;
            }
            let mime = explicit_mime
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("application/octet-stream");
            let k = if mime.starts_with("image/") {
                "image"
            } else if mime.starts_with("video/") {
                "video"
            } else if mime == "application/pdf" {
                "pdf"
            } else if mime == "text/html" {
                "html"
            } else if mime == "text/markdown" {
                "markdown"
            } else if mime == "text/plain" {
                "text"
            } else {
                "document"
            };
            Some((k, mime.to_string()))
        });
        let Some((item_kind, default_mime)) = classified else {
            return;
        };
        let dedup_key = normalized.replace('\\', "/");
        if !seen.insert(dedup_key) {
            return;
        }
        let content_type = explicit_mime
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or(default_mime);
        let title = sanitize_chat_title(explicit_title, &filename, session);
        out.push(RawChatMediaRef {
            raw_path: trimmed.to_string(),
            normalized_path: normalized,
            filename,
            title,
            kind: item_kind,
            content_type,
            sender,
            snippet_source: snippet_source
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
        });
    };

    match kind_tag {
        "user_message" => {
            let msg_text = payload.get("text").and_then(Value::as_str);
            if let Some(images) = payload.get("images").and_then(Value::as_array) {
                for img in images {
                    if let Some(url) = img.get("url").and_then(Value::as_str) {
                        let name = img.get("name").and_then(Value::as_str);
                        let mime = img.get("mediaType").and_then(Value::as_str);
                        push_ref(url, name, mime, "user", msg_text, true);
                    }
                }
            }
            if let Some(files) = payload.get("files").and_then(Value::as_array) {
                for f in files {
                    if let Some(path) = f.get("path").and_then(Value::as_str) {
                        let name = f.get("name").and_then(Value::as_str);
                        let mime = f.get("mediaType").and_then(Value::as_str);
                        push_ref(path, name, mime, "user", msg_text, true);
                    }
                }
            }
            if let Some(text) = msg_text {
                for (path, label) in extract_mentioned_paths_from_text(text) {
                    push_ref(&path, label.as_deref(), None, "user", Some(text), false);
                }
            }
        }
        "assistant_text" | "text" => {
            if let Some(text) = payload.get("text").and_then(Value::as_str) {
                for (path, label) in extract_mentioned_paths_from_text(text) {
                    push_ref(&path, label.as_deref(), None, "agent", Some(text), false);
                }
            }
        }
        "turn_completed" => {
            let final_text = payload
                .get("finalText")
                .or_else(|| payload.get("final_text"))
                .and_then(Value::as_str);
            if let Some(text) = final_text {
                for (path, label) in extract_mentioned_paths_from_text(text) {
                    push_ref(&path, label.as_deref(), None, "agent", Some(text), false);
                }
            }
        }
        "tool_call_completed" => {
            let result = payload.get("result");
            let result_text = result.and_then(|r| r.get("text")).and_then(Value::as_str);
            if let Some(images) = result
                .and_then(|r| r.get("images"))
                .and_then(Value::as_array)
            {
                for img in images {
                    if let Some(url) = img.get("url").and_then(Value::as_str) {
                        let name = img.get("name").and_then(Value::as_str);
                        let mime = img.get("mediaType").and_then(Value::as_str);
                        push_ref(url, name, mime, "agent", result_text, true);
                    }
                }
            }
        }
        _ => {}
    }

    out
}

#[derive(Clone)]
struct ResolvedChatFile {
    canonical: PathBuf,
    size_bytes: u64,
    cache_value: String,
}

struct SessionLogScan {
    publish_sources: HashMap<String, PublishSourceMeta>,
    chat_items: Vec<PhoneChatArtifactItem>,
    resolved_tokens: Vec<(String, String)>,
}

/// Precomputed roots, indexed log path hints, and per-path cache for resolving
/// chat media sizes, canonical deduplication keys, and cached preview targets during
/// a single `artifacts.list` scan.
struct ChatFileResolver {
    attachments_raw: Option<PathBuf>,
    attachments_canon: Option<PathBuf>,
    ws_root: Option<PathBuf>,
    session_cwd: String,
    tab_roots: Vec<(String, String, PathBuf)>,
    agent_roots: Vec<(PathBuf, PathBuf)>,
    log_hints: HashMap<String, Vec<(String, String)>>,
    cache: HashMap<(String, String), Option<ResolvedChatFile>>,
}

impl ChatFileResolver {
    fn new(session: &index::SessionEntry) -> Self {
        let attachments_raw = store::attachments_dir(&session.id).ok();
        let attachments_canon = attachments_raw
            .as_ref()
            .and_then(|a| crate::paths::canonicalize(a).ok())
            .map(|c| c.to_path_buf());
        let ws_root = canonical_session_root(session).ok();
        let tab_roots = session_tab_roots(session);
        let agent_roots = allowed_agent_media_roots()
            .into_iter()
            .filter_map(|r| {
                let canon = crate::paths::canonicalize(&r).ok()?.to_path_buf();
                Some((r, canon))
            })
            .collect();
        Self {
            attachments_raw,
            attachments_canon,
            ws_root,
            session_cwd: session.cwd.clone(),
            tab_roots,
            agent_roots,
            log_hints: HashMap::new(),
            cache: HashMap::new(),
        }
    }

    fn record_log_hints(&mut self, tab_id: &str, event: &Value) {
        let mut hints = Vec::new();
        collect_log_path_hints_from_json(event, &mut hints);
        for hint in hints {
            if let Some(norm) = normalize_media_path_input(&hint) {
                if let Some(basename) = path_basename(&norm) {
                    self.log_hints
                        .entry(basename.to_ascii_lowercase())
                        .or_default()
                        .push((tab_id.to_string(), hint));
                }
            }
        }
    }

    fn resolve(
        &mut self,
        session: &index::SessionEntry,
        raw_path: &str,
        normalized: &str,
        tab_id: Option<&str>,
    ) -> Option<ResolvedChatFile> {
        let key = (
            raw_path.to_string(),
            tab_id.unwrap_or("").to_string(),
        );
        if let Some(cached) = self.cache.get(&key) {
            return cached.clone();
        }
        let resolved = self.resolve_uncached(session, raw_path, normalized, tab_id);
        self.cache.insert(key, resolved.clone());
        resolved
    }

    fn resolve_uncached(
        &self,
        session: &index::SessionEntry,
        raw_path: &str,
        normalized: &str,
        tab_id: Option<&str>,
    ) -> Option<ResolvedChatFile> {
        if normalized.contains('*') || normalized.contains('?') {
            return None;
        }
        let path = Path::new(normalized);
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(artifacts::is_secret_filename)
        {
            return None;
        }

        let att_pair: Option<(PathBuf, PathBuf)> = if let Some(att_root) = &self.attachments_canon {
            let att_raw_s = self.attachments_raw.as_ref().map(|a| a.to_string_lossy().into_owned());
            let att_canon_s = att_root.to_string_lossy();
            strip_prefix_cross_platform(normalized, &att_canon_s)
                .or_else(|| att_raw_s.as_deref().and_then(|s| strip_prefix_cross_platform(normalized, s)))
                .map(|rel| (att_root.clone(), PathBuf::from(rel)))
        } else {
            None
        };

        if let Some((root, relative)) = att_pair {
            if !is_strictly_relative_path(relative.to_str().unwrap_or_default()) {
                return None;
            }
            let canonical = crate::paths::canonicalize(root.join(&relative)).ok()?;
            if !canonical.starts_with(&root) {
                return None;
            }
            let meta = std::fs::metadata(&canonical).ok()?;
            let canon_buf = canonical.to_path_buf();
            let cache_value = canon_buf.to_string_lossy().into_owned();
            return meta.is_file().then_some(ResolvedChatFile {
                canonical: canon_buf,
                size_bytes: meta.len(),
                cache_value,
            });
        }

        if path.is_absolute() || is_windows_drive_path(normalized) {
            let ws = self.ws_root.as_ref()?;
            let ws_s = ws.to_string_lossy();
            let mut require_canonical_media = false;
            let (root, relative, preserve_raw_cache) = if let Some(rel) =
                strip_prefix_cross_platform(normalized, &ws_s)
                    .or_else(|| strip_prefix_cross_platform(normalized, &self.session_cwd))
            {
                (ws.clone(), PathBuf::from(rel), false)
            } else if let Some((tab_root, rel)) = self.tab_roots.iter().find_map(|(_, raw_cwd, canon_root)| {
                let canon_s = canon_root.to_string_lossy();
                let rel = strip_prefix_cross_platform(normalized, &canon_s)
                    .or_else(|| strip_prefix_cross_platform(normalized, raw_cwd))?;
                Some((canon_root.clone(), PathBuf::from(rel)))
            }) {
                (tab_root, rel, false)
            } else if is_raster_or_video_path(path)
                && self.agent_roots.iter().any(|(raw_r, canon_r)| {
                    let rs = raw_r.to_string_lossy();
                    let cs = canon_r.to_string_lossy();
                    strip_prefix_cross_platform(normalized, &cs).is_some()
                        || strip_prefix_cross_platform(normalized, &rs).is_some()
                })
            {
                let (agent_root, rel) = self.agent_roots.iter().find_map(|(raw_r, canon_r)| {
                    let rs = raw_r.to_string_lossy();
                    let cs = canon_r.to_string_lossy();
                    let rel = strip_prefix_cross_platform(normalized, &cs)
                        .or_else(|| strip_prefix_cross_platform(normalized, &rs))?;
                    Some((canon_r.clone(), PathBuf::from(rel)))
                })?;
                require_canonical_media = true;
                (agent_root, rel, false)
            } else {
                let canon = crate::paths::canonicalize(path).ok()?;
                // Re-classify on the canonical target so a `.png` symlink pointing into
                // `~/.claude` or `~/.codex` cannot bypass document path restrictions.
                let canon_is_media = is_raster_or_video_path(&canon);
                let forbidden_ext = if canon_is_media {
                    is_forbidden_external_media_path(&canon)
                } else {
                    is_forbidden_external_document_path(&canon)
                };
                if forbidden_ext
                    || canon
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(artifacts::is_secret_filename)
                {
                    return None;
                }
                let parent = crate::paths::canonicalize(canon.parent()?).ok()?.to_path_buf();
                let name = PathBuf::from(canon.file_name()?);
                (parent, name, true)
            };

            if !is_strictly_relative_path(relative.to_str().unwrap_or_default()) {
                return None;
            }
            let canonical = crate::paths::canonicalize(root.join(&relative)).ok()?;
            if !canonical.starts_with(&root)
                || (require_canonical_media && !is_raster_or_video_path(&canonical))
                || canonical
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(artifacts::is_secret_filename)
            {
                return None;
            }
            let meta = std::fs::metadata(&canonical).ok()?;
            let canon_buf = canonical.to_path_buf();
            let cache_value = if preserve_raw_cache {
                // Preserve raw percent-encoded `file:///` spelling so warm previews match transcript logs.
                raw_path.trim().to_string()
            } else {
                canon_buf.to_string_lossy().into_owned()
            };
            return meta.is_file().then_some(ResolvedChatFile {
                canonical: canon_buf,
                size_bytes: meta.len(),
                cache_value,
            });
        }

        let ws = self.ws_root.as_ref()?;
        let rel_norm = normalized.replace('\\', "/");
        let rel = rel_norm.trim_start_matches("./");
        if !is_strictly_relative_path(rel) {
            return None;
        }
        match resolve_session_relative_media_path(
            session,
            ws,
            &self.tab_roots,
            self.attachments_raw.as_deref(),
            self.attachments_canon.as_deref(),
            &self.agent_roots,
            tab_id,
            rel,
            Some(&self.log_hints),
        ) {
            RelativeMediaResolution::Found { canonical, cache_value, .. } => {
                let meta = std::fs::metadata(&canonical).ok()?;
                meta.is_file().then_some(ResolvedChatFile {
                    canonical,
                    size_bytes: meta.len(),
                    cache_value,
                })
            }
            RelativeMediaResolution::Forbidden | RelativeMediaResolution::NotFound => None,
        }
    }
}

struct PendingChatItem {
    tab_id: String,
    tab_title: Option<String>,
    seq: u64,
    created_at: String,
    token: String,
    item: RawChatMediaRef,
}

fn parse_artifact_publish_call_id(call_id: &str) -> Option<(String, u32)> {
    let rest = call_id.strip_prefix("artifact:")?;
    let (slug, ver_part) = rest.rsplit_once(":v")?;
    if slug.is_empty() {
        return None;
    }
    let version = ver_part.parse::<u32>().ok()?;
    Some((slug.to_string(), version))
}

fn tab_display_title(tab: &index::TabEntry, session: &index::SessionEntry) -> Option<String> {
    let raw = tab
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .or_else(|| (!tab.harness.trim().is_empty()).then_some(tab.harness.as_str()))?;
    let clean = redact_host_paths(raw, session);
    let trimmed = clean.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn scan_session_logs(session: &index::SessionEntry) -> SessionLogScan {
    let mut publish_sources: HashMap<String, PublishSourceMeta> = HashMap::new();
    let mut pending_items: Vec<PendingChatItem> = Vec::new();
    let mut file_resolver = ChatFileResolver::new(session);

    for tab in &session.tabs {
        let Ok(log_path) = store::log_path(&session.id, &tab.id) else {
            continue;
        };
        let Ok(log_file) = File::open(&log_path) else {
            continue;
        };
        let reader = BufReader::new(log_file);
        let tab_title = tab_display_title(tab, session);
        // Track callId -> (slug, version) for `terminalx.artifact.publish` events in this tab.
        let mut publish_calls: HashMap<String, (String, u32)> = HashMap::new();
        // Avoid duplicating items emitted by `assistant_text` when `turn_completed.finalText` repeats them.
        let mut turn_assistant_paths: HashSet<String> = HashSet::new();

        for line in reader.lines().map_while(Result::ok) {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            file_resolver.record_log_hints(&tab.id, &event);
            let seq = event.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let created_at = event
                .get("messageTs")
                .or_else(|| event.get("ts"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let payload = event.get("payload");
            let kind_tag = payload
                .and_then(|p| p.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");

            match kind_tag {
                "turn_started" | "user_message" => {
                    turn_assistant_paths.clear();
                }
                "tool_call_started" | "tool_call" => {
                    if let Some(p) = payload {
                        let name = p.get("name").and_then(Value::as_str).unwrap_or("");
                        if name == artifacts::PUBLISH_TOOL_NAME {
                            let call_id = p.get("callId").and_then(Value::as_str).unwrap_or("");
                            let input_slug = p
                                .get("input")
                                .and_then(|v| v.get("slug"))
                                .and_then(Value::as_str)
                                .map(String::from);
                            let input_ver = p
                                .get("input")
                                .and_then(|v| v.get("version"))
                                .and_then(Value::as_u64)
                                .and_then(|v| u32::try_from(v).ok());
                            let parsed_id = parse_artifact_publish_call_id(call_id);
                            let slug = input_slug.or_else(|| parsed_id.as_ref().map(|(s, _)| s.clone()));
                            let version = input_ver
                                .or_else(|| parsed_id.map(|(_, v)| v))
                                .unwrap_or(1);
                            if let Some(slug) = slug {
                                if !call_id.is_empty() {
                                    publish_calls.insert(call_id.to_string(), (slug.clone(), version));
                                }
                                let replace = publish_sources.get(&slug).is_none_or(|prev| {
                                    version > prev.version || (version == prev.version && seq >= prev.seq)
                                });
                                if replace {
                                    publish_sources.insert(
                                        slug,
                                        PublishSourceMeta {
                                            version,
                                            seq,
                                            tab_id: tab.id.clone(),
                                            tab_title: tab_title.clone(),
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
                "tool_call_completed" => {
                    if let Some(p) = payload {
                        let call_id = p.get("callId").and_then(Value::as_str).unwrap_or("");
                        let name = p.get("name").and_then(Value::as_str).unwrap_or("");
                        // Only record a completed event's seq if we did not already anchor on tool_call_started.
                        if !publish_calls.contains_key(call_id)
                            && (name == artifacts::PUBLISH_TOOL_NAME || call_id.starts_with("artifact:"))
                        {
                            let input_slug = p
                                .get("input")
                                .and_then(|v| v.get("slug"))
                                .and_then(Value::as_str)
                                .map(String::from);
                            let input_ver = p
                                .get("input")
                                .and_then(|v| v.get("version"))
                                .and_then(Value::as_u64)
                                .and_then(|v| u32::try_from(v).ok());
                            let parsed_id = parse_artifact_publish_call_id(call_id);
                            let slug = input_slug.or_else(|| parsed_id.as_ref().map(|(s, _)| s.clone()));
                            let version = input_ver
                                .or_else(|| parsed_id.map(|(_, v)| v))
                                .unwrap_or(1);
                            if let Some(slug) = slug {
                                let replace = publish_sources.get(&slug).is_none_or(|prev| {
                                    version > prev.version || (version == prev.version && seq >= prev.seq)
                                });
                                if replace {
                                    publish_sources.insert(
                                        slug,
                                        PublishSourceMeta {
                                            version,
                                            seq,
                                            tab_id: tab.id.clone(),
                                            tab_title: tab_title.clone(),
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
                _ => {}
            }

            let extracted = extract_event_chat_media(session, &event);
            for (idx, item) in extracted.into_iter().enumerate() {
                let dedup_key = item.normalized_path.replace('\\', "/");
                if kind_tag == "assistant_text" || kind_tag == "text" {
                    turn_assistant_paths.insert(dedup_key.clone());
                } else if kind_tag == "turn_completed" && turn_assistant_paths.contains(&dedup_key) {
                    continue;
                }
                let token = format!("{CHAT_MEDIA_TOKEN_PREFIX}{}:{seq}:{idx}", tab.id);
                pending_items.push(PendingChatItem {
                    tab_id: tab.id.clone(),
                    tab_title: tab_title.clone(),
                    seq,
                    created_at: created_at.clone(),
                    token,
                    item,
                });
            }
        }
    }

    // Resolve all extracted chat references against the complete session log index,
    // tab cwds, and bounded workspace search, dropping nonexistent/unresolvable files
    // so the Artifacts tab never lists dead entries that fail with "Media file not found.".
    let mut raw_chat_items: Vec<(String, String, PhoneChatArtifactItem)> = Vec::new();
    for pending in pending_items {
        let Some(resolved) = file_resolver.resolve(
            session,
            &pending.item.raw_path,
            &pending.item.normalized_path,
            Some(&pending.tab_id),
        ) else {
            continue;
        };
        let canonical_dedup_key = resolved
            .canonical
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase();
        let snippet = pending
            .item
            .snippet_source
            .as_deref()
            .and_then(|s| build_chat_snippet(s, session));
        raw_chat_items.push((
            canonical_dedup_key,
            resolved.cache_value,
            PhoneChatArtifactItem {
                id: pending.token.clone(),
                filename: pending.item.filename,
                title: pending.item.title,
                kind: pending.item.kind.to_string(),
                content_type: pending.item.content_type,
                size_bytes: Some(resolved.size_bytes),
                sender: pending.item.sender.to_string(),
                tab_id: pending.tab_id,
                tab_title: pending.tab_title,
                seq: pending.seq,
                created_at: pending.created_at,
                snippet,
                preview_path: pending.token,
            },
        ));
    }

    // Keep newest items first, then deduplicate across the entire session by resolved
    // canonical path (so bare filenames and full `file:///` links to the same file
    // collapse into one working entry) and cap for Relay frame safety.
    raw_chat_items.sort_by(|(_, _, a), (_, _, b)| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.seq.cmp(&a.seq))
            .then_with(|| a.tab_id.cmp(&b.tab_id))
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut seen_session_paths: HashSet<String> = HashSet::new();
    let mut chat_items: Vec<PhoneChatArtifactItem> = Vec::new();
    let mut resolved_tokens: Vec<(String, String)> = Vec::new();
    for (dedup_key, cache_value, item) in raw_chat_items {
        if seen_session_paths.insert(dedup_key) {
            resolved_tokens.push((item.preview_path.clone(), cache_value));
            chat_items.push(item);
            if chat_items.len() >= CHAT_ARTIFACT_ITEMS_LIMIT {
                break;
            }
        }
    }

    SessionLogScan {
        publish_sources,
        chat_items,
        resolved_tokens,
    }
}

/// Resolve an opaque `chat-media:<tab_id>:<seq>:<index>` token back to the original
/// `(raw_path, tab_id)` recorded in the session's tab log. Callers still enforce full
/// path confinement and relative-path resolution using `tab_id`.
pub(crate) fn resolve_chat_media_token_with_tab(
    session: &index::SessionEntry,
    token: &str,
) -> Option<(String, String)> {
    let rest = token.trim().strip_prefix(CHAT_MEDIA_TOKEN_PREFIX)?;
    let (rest, index_str) = rest.rsplit_once(':')?;
    let (tab_id, seq_str) = rest.rsplit_once(':')?;
    if tab_id.is_empty() {
        return None;
    }
    // Validate `tab_id` belongs to `session` before computing any log path.
    session.tab(tab_id)?;
    let seq = seq_str.parse::<u64>().ok()?;
    let index = index_str.parse::<usize>().ok()?;

    let log_path = store::log_path(&session.id, tab_id).ok()?;
    let log_file = File::open(&log_path).ok()?;
    let seq_needle_compact = format!("\"seq\":{seq}");
    let seq_needle_spaced = format!("\"seq\": {seq}");
    for line in BufReader::new(log_file).lines().map_while(Result::ok) {
        if line.trim().is_empty()
            || (!line.contains(&seq_needle_compact) && !line.contains(&seq_needle_spaced))
        {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if event.get("seq").and_then(Value::as_u64) == Some(seq) {
            let items = extract_event_chat_media(session, &event);
            return items
                .get(index)
                .map(|item| (item.raw_path.clone(), tab_id.to_string()));
        }
    }
    None
}

fn sanitize_artifact_record(
    record: ArtifactRecord,
    source_meta: Option<&PublishSourceMeta>,
) -> PhoneArtifactRecord {
    let slug = record.slug.clone();
    let versions = record
        .versions
        .into_iter()
        .map(|ver| PhoneArtifactVersion {
            version: ver.version,
            relative_path: relative_artifact_path(&slug, &ver),
            filename: ver.filename,
            size_bytes: ver.size_bytes,
            content_type: ver.content_type,
            created_at: ver.created_at,
            source_tab_id: ver.source_tab_id,
            source_tab_title: ver.source_tab_title,
        })
        .collect();
    let source_tab_id = record
        .source_tab_id
        .or_else(|| source_meta.map(|m| m.tab_id.clone()));
    let source_tab_title = record
        .source_tab_title
        .or_else(|| source_meta.and_then(|m| m.tab_title.clone()));
    PhoneArtifactRecord {
        id: record.id,
        slug: record.slug,
        title: record.title,
        session_id: record.session_id,
        kind: record.kind,
        content_type: record.content_type,
        latest_version: record.latest_version,
        updated_at: record.updated_at,
        source_tab_id,
        source_tab_title,
        source_seq: source_meta.map(|m| m.seq),
        source_sender: source_meta.map(|_| "agent".to_string()),
        versions,
    }
}

pub(crate) fn artifacts_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: ArtifactsListParams = parse_params(params)?;
    let session_id = params.session_id.trim();
    if session_id.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId is required")));
    }
    let session =
        index::get(session_id).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(session_id);
    let records = artifacts::list(session_id)
        .map_err(|err| rpc_err(RpcError::internal(sanitize_error_text(&err.to_string()))))?;
    let SessionLogScan {
        publish_sources,
        chat_items,
        resolved_tokens,
    } = scan_session_logs(&session);
    for (token, resolved_path) in resolved_tokens {
        connection.cache_chat_media_token(session_id, &token, resolved_path);
    }
    let sanitized: Vec<PhoneArtifactRecord> = records
        .into_iter()
        .map(|rec| {
            let meta = publish_sources.get(&rec.slug);
            sanitize_artifact_record(rec, meta)
        })
        .collect();
    Ok(json!({
        "sessionId": session_id,
        "artifacts": sanitized,
        "chatItems": chat_items,
    }))
}

struct ArtifactChunk {
    bytes: Vec<u8>,
    offset: u64,
    next_offset: u64,
    has_more: bool,
}

fn read_artifact_chunk(
    file: &mut File,
    total_size: u64,
    is_text: bool,
    start: u64,
    max_bytes: Option<usize>,
    wire_limit: usize,
    envelope_overhead: usize,
) -> Result<ArtifactChunk> {
    let effective_limit = wire_limit.min(super::PAIRING_MESSAGE_BYTES_LIMIT);
    let available = effective_limit.saturating_sub(envelope_overhead.saturating_add(256));
    let raw_from_wire = if is_text {
        if available >= 2 { available / 2 } else { available }
    } else {
        (available / 4) * 3
    };
    if raw_from_wire == 0
        && (total_size > 0 || effective_limit < envelope_overhead.saturating_add(256))
    {
        return Err(rpc_err(RpcError::new(
            "too_large",
            "Active transport wire limit is too small to carry an artifact chunk.",
        )));
    }
    if start > total_size {
        return Err(rpc_err(RpcError::invalid(
            "Artifact offset exceeds file size.",
        )));
    }

    let default_target = if is_text {
        ARTIFACT_TEXT_CHUNK_TARGET_BYTES
    } else {
        ARTIFACT_BINARY_CHUNK_TARGET_BYTES
    };
    let mut read_limit = match max_bytes {
        Some(requested) => requested.max(1).min(raw_from_wire),
        None => raw_from_wire.min(default_target),
    };
    if !is_text && read_limit >= 3 {
        read_limit = (read_limit / 3) * 3;
    }
    read_limit = read_limit.max(1).min(raw_from_wire.max(1));

    file.seek(SeekFrom::Start(start))
        .map_err(|_| rpc_err(RpcError::internal("could not seek artifact payload")))?;
    let remaining = total_size.saturating_sub(start).min(read_limit as u64) as usize;
    let mut bytes = Vec::with_capacity(remaining);
    file.take(read_limit as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| rpc_err(RpcError::internal("could not read artifact payload")))?;

    // Avoid splitting a multi-byte UTF-8 codepoint across text chunk boundaries.
    if is_text && start.saturating_add(bytes.len() as u64) < total_size {
        if let Err(err) = std::str::from_utf8(&bytes) {
            if err.error_len().is_none() && err.valid_up_to() > 0 {
                bytes.truncate(err.valid_up_to());
            }
        }
    }

    let next_offset = start.saturating_add(bytes.len() as u64);
    let has_more = !bytes.is_empty() && next_offset < total_size;
    Ok(ArtifactChunk {
        bytes,
        offset: start,
        next_offset,
        has_more,
    })
}

pub(crate) fn artifacts_get(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: ArtifactsGetParams = parse_params(params)?;
    let session_id = params.session_id.trim();
    let slug = params.slug.trim();
    if session_id.is_empty() || slug.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId and slug are required")));
    }
    index::get(session_id).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(session_id);

    let (artifact, ver) = artifacts::find_version(session_id, slug, params.version)
        .map_err(|err| rpc_err(RpcError::not_found(sanitize_error_text(&err.to_string()))))?;

    let is_text = matches!(
        artifact.kind,
        ArtifactKind::Html | ArtifactKind::Markdown | ArtifactKind::Text | ArtifactKind::Excalidraw
    ) || ver.content_type == "image/svg+xml";
    let sandbox_csp = if artifact.kind == ArtifactKind::Html {
        Some(HTML_SANDBOX_CSP)
    } else {
        None
    };
    let rel_path = relative_artifact_path(&artifact.slug, &ver);

    let mut file = File::open(&ver.path)
        .map_err(|_| rpc_err(RpcError::not_found("artifact payload is missing")))?;
    let actual_size = file.metadata().map(|m| m.len()).unwrap_or(ver.size_bytes);

    let chunked_mode = params.chunked == Some(true) || params.offset.is_some();
    if chunked_mode {
        let wire_limit = connection
            .wire()
            .message_limit()
            .min(super::PAIRING_MESSAGE_BYTES_LIMIT);
        let overhead = 512
            + session_id.len()
            + artifact.id.len()
            + artifact.slug.len()
            + artifact.title.len().saturating_mul(2)
            + ver.filename.len()
            + rel_path.len()
            + ver.content_type.len()
            + sandbox_csp.map_or(0, str::len);
        let start = params.offset.unwrap_or(0);
        let mut cap = params.max_bytes;
        loop {
            let chunk = read_artifact_chunk(
                &mut file,
                actual_size,
                is_text,
                start,
                cap,
                wire_limit,
                overhead,
            )?;
            let (text, data_base64) = if is_text {
                (Some(String::from_utf8_lossy(&chunk.bytes).into_owned()), None)
            } else {
                (None, Some(general_purpose::STANDARD.encode(&chunk.bytes)))
            };
            let reply = json!({
                "sessionId": session_id,
                "id": artifact.id,
                "slug": artifact.slug,
                "title": artifact.title,
                "version": ver.version,
                "latestVersion": artifact.latest_version,
                "kind": artifact.kind,
                "contentType": ver.content_type,
                "filename": ver.filename,
                "relativePath": rel_path,
                "sizeBytes": actual_size,
                "createdAt": ver.created_at,
                "truncated": false,
                "inlineLimitBytes": INLINE_ARTIFACT_LIMIT_BYTES,
                "offset": chunk.offset,
                "nextOffset": chunk.next_offset,
                "hasMore": chunk.has_more,
                "text": text,
                "dataBase64": data_base64,
                "sandboxCsp": sandbox_csp,
            });
            let encoded_len = serde_json::to_vec(&reply)?.len();
            if encoded_len + 256 <= wire_limit {
                return Ok(reply);
            }
            // Retry with a smaller slice if heavy JSON escaping expanded a text chunk over budget.
            if is_text && chunk.bytes.len() > 1 {
                cap = Some((chunk.bytes.len() / 2).max(1));
                continue;
            }
            return Err(rpc_err(RpcError::new(
                "too_large",
                "Encoded artifact chunk exceeds the active transport wire limit.",
            )));
        }
    }

    let read_cap = if is_text {
        INLINE_ARTIFACT_LIMIT_BYTES
    } else {
        BINARY_RAW_LIMIT_BYTES
    };

    if actual_size as usize > read_cap {
        return Ok(json!({
            "sessionId": session_id,
            "id": artifact.id,
            "slug": artifact.slug,
            "title": artifact.title,
            "version": ver.version,
            "latestVersion": artifact.latest_version,
            "kind": artifact.kind,
            "contentType": ver.content_type,
            "filename": ver.filename,
            "relativePath": rel_path,
            "sizeBytes": actual_size,
            "createdAt": ver.created_at,
            "truncated": true,
            "inlineLimitBytes": INLINE_ARTIFACT_LIMIT_BYTES,
            "text": Value::Null,
            "dataBase64": Value::Null,
            "sandboxCsp": sandbox_csp,
        }));
    }

    let mut bytes = Vec::with_capacity(actual_size as usize);
    file.take((read_cap as u64) + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| rpc_err(RpcError::internal("could not read artifact payload")))?;

    if bytes.len() > read_cap {
        return Ok(json!({
            "sessionId": session_id,
            "id": artifact.id,
            "slug": artifact.slug,
            "title": artifact.title,
            "version": ver.version,
            "latestVersion": artifact.latest_version,
            "kind": artifact.kind,
            "contentType": ver.content_type,
            "filename": ver.filename,
            "relativePath": rel_path,
            "sizeBytes": bytes.len() as u64,
            "createdAt": ver.created_at,
            "truncated": true,
            "inlineLimitBytes": INLINE_ARTIFACT_LIMIT_BYTES,
            "text": Value::Null,
            "dataBase64": Value::Null,
            "sandboxCsp": sandbox_csp,
        }));
    }

    let (text, data_base64) = if is_text {
        (Some(String::from_utf8_lossy(&bytes).into_owned()), None)
    } else {
        (None, Some(general_purpose::STANDARD.encode(&bytes)))
    };

    Ok(json!({
        "sessionId": session_id,
        "id": artifact.id,
        "slug": artifact.slug,
        "title": artifact.title,
        "version": ver.version,
        "latestVersion": artifact.latest_version,
        "kind": artifact.kind,
        "contentType": ver.content_type,
        "filename": ver.filename,
        "relativePath": rel_path,
        "sizeBytes": bytes.len() as u64,
        "createdAt": ver.created_at,
        "truncated": false,
        "inlineLimitBytes": INLINE_ARTIFACT_LIMIT_BYTES,
        "text": text,
        "dataBase64": data_base64,
        "sandboxCsp": sandbox_csp,
    }))
}

// ---------------------------------------------------------------------------
// Team Artifacts (`artifacts: 1`)
// ---------------------------------------------------------------------------

/// Hook allowing desktop builds to back `teamArtifacts.*` with live
/// `CloudWorkspaceService` calls while keeping headless & test builds decoupled.
pub(crate) trait TeamArtifactProvider: Send + Sync {
    fn list(&self, org_id: Option<&str>, include_templates: bool) -> Result<Value>;
    fn get(&self, org_id: Option<&str>, artifact_id: &str, version: Option<u32>) -> Result<Value>;
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamArtifactsListParams {
    #[serde(default)]
    org_id: Option<String>,
    #[serde(default)]
    include_templates: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamArtifactsGetParams {
    #[serde(default)]
    org_id: Option<String>,
    artifact_id: String,
    #[serde(default)]
    version: Option<u32>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedTeamArtifactVersion {
    version: u32,
    #[serde(default)]
    size_bytes: u64,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    content: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedTeamArtifact {
    id: String,
    slug: String,
    title: String,
    #[serde(default)]
    org_id: String,
    #[serde(default = "default_markdown_kind")]
    kind: String,
    #[serde(default = "default_markdown_mime")]
    content_type: String,
    #[serde(default = "default_v1")]
    latest_version: u32,
    #[serde(default)]
    is_template: bool,
    #[serde(default)]
    author_name: Option<String>,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    versions: Vec<CachedTeamArtifactVersion>,
}

fn default_markdown_kind() -> String {
    "markdown".into()
}
fn default_markdown_mime() -> String {
    "text/markdown".into()
}
fn default_v1() -> u32 {
    1
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TeamArtifactsCacheFile {
    #[serde(default)]
    org_id: Option<String>,
    #[serde(default)]
    artifacts: Vec<CachedTeamArtifact>,
}

fn team_artifacts_publish_enabled() -> bool {
    if crate::data_privacy::enabled() {
        return false;
    }
    #[cfg(feature = "desktop")]
    {
        crate::team_artifact_control::enabled()
    }
    #[cfg(not(feature = "desktop"))]
    {
        store::root()
            .ok()
            .and_then(|root| store::read_json::<Value>(&root.join("team-artifacts-publish.json")).ok().flatten())
            .and_then(|v| v.get("enabled").and_then(Value::as_bool))
            .unwrap_or(false)
    }
}

fn load_team_artifacts_cache() -> Option<TeamArtifactsCacheFile> {
    let root = store::root().ok()?;
    store::read_json::<TeamArtifactsCacheFile>(&root.join(TEAM_ARTIFACTS_CACHE_FILE))
        .ok()
        .flatten()
}

fn normalize_team_kind(content_type: &str, kind: &str) -> &'static str {
    let ct = content_type.trim().to_ascii_lowercase();
    let k = kind.trim().to_ascii_lowercase();
    if ct == "text/html" || k == "html" {
        "html"
    } else if ct == "text/plain" || k == "text" {
        "text"
    } else {
        "markdown"
    }
}

pub(crate) fn team_artifacts_list(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: TeamArtifactsListParams = parse_params(params)?;
    let org_id = params.org_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let include_templates = params.include_templates.unwrap_or(true);
    let publish_enabled = team_artifacts_publish_enabled();

    if !crate::data_privacy::enabled() {
        if let Some(provider) = runtime.team_artifacts_provider() {
            if let Ok(mut result) = provider.list(org_id, include_templates) {
                if let Some(obj) = result.as_object_mut() {
                    obj.entry("publishEnabled".to_string())
                        .or_insert_with(|| json!(publish_enabled));
                }
                return Ok(result);
            }
        }
    }

    if let Some(cache) = load_team_artifacts_cache() {
        let effective_org = org_id
            .map(str::to_string)
            .or_else(|| cache.org_id.clone());
        let artifacts: Vec<Value> = cache
            .artifacts
            .into_iter()
            .filter(|a| effective_org.as_deref().is_none_or(|o| a.org_id.is_empty() || a.org_id == o))
            .filter(|a| include_templates || !a.is_template)
            .map(|a| {
                let kind = normalize_team_kind(&a.content_type, &a.kind);
                let versions: Vec<Value> = a
                    .versions
                    .into_iter()
                    .map(|v| {
                        json!({
                            "version": v.version,
                            "sizeBytes": v.size_bytes,
                            "note": v.note,
                            "createdAt": v.created_at,
                        })
                    })
                    .collect();
                json!({
                    "id": a.id,
                    "slug": a.slug,
                    "title": a.title,
                    "orgId": if a.org_id.is_empty() { effective_org.clone().unwrap_or_default() } else { a.org_id },
                    "kind": kind,
                    "contentType": a.content_type,
                    "latestVersion": a.latest_version,
                    "isTemplate": a.is_template,
                    "authorName": a.author_name,
                    "updatedAt": a.updated_at,
                    "versions": versions,
                })
            })
            .collect();
        return Ok(json!({
            "available": true,
            "publishEnabled": publish_enabled,
            "orgId": effective_org,
            "reason": Value::Null,
            "artifacts": artifacts,
        }));
    }

    let reason = if crate::data_privacy::enabled() {
        Some("Data privacy mode disables cloud team artifacts.")
    } else {
        Some("Sign in to an organization with team artifacts on this computer to browse shared team artifacts.")
    };
    Ok(json!({
        "available": false,
        "publishEnabled": publish_enabled,
        "orgId": org_id,
        "reason": reason,
        "artifacts": [],
    }))
}

pub(crate) fn team_artifacts_get(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: TeamArtifactsGetParams = parse_params(params)?;
    let org_id = params.org_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let artifact_id = params.artifact_id.trim();
    if artifact_id.is_empty() {
        return Err(rpc_err(RpcError::invalid("artifactId is required")));
    }

    if !crate::data_privacy::enabled() {
        if let Some(provider) = runtime.team_artifacts_provider() {
            if let Ok(mut result) = provider.get(org_id, artifact_id, params.version) {
                // Enforce 512 KiB Relay inline ceiling on provider responses too.
                if let Some(obj) = result.as_object_mut() {
                    let too_big = obj
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.len() > INLINE_ARTIFACT_LIMIT_BYTES);
                    if too_big {
                        obj.insert("text".into(), Value::Null);
                        obj.insert("truncated".into(), json!(true));
                    } else {
                        obj.entry("truncated".to_string()).or_insert_with(|| json!(false));
                    }
                    obj.insert("inlineLimitBytes".into(), json!(INLINE_ARTIFACT_LIMIT_BYTES));
                }
                return Ok(result);
            }
        }
    }

    let Some(cache) = load_team_artifacts_cache() else {
        return Err(rpc_err(RpcError::not_found("team artifact not found")));
    };

    let artifact = cache
        .artifacts
        .into_iter()
        .find(|a| {
            (a.id == artifact_id || a.slug == artifact_id)
                && org_id.is_none_or(|o| a.org_id.is_empty() || a.org_id == o)
        })
        .ok_or_else(|| rpc_err(RpcError::not_found("team artifact not found")))?;

    let wanted = params.version.unwrap_or(artifact.latest_version);
    let ver = artifact
        .versions
        .iter()
        .find(|v| v.version == wanted)
        .or_else(|| artifact.versions.first())
        .ok_or_else(|| rpc_err(RpcError::not_found("team artifact version not found")))?;

    let kind = normalize_team_kind(&artifact.content_type, &artifact.kind);
    let sandbox_csp = if kind == "html" {
        Some(HTML_SANDBOX_CSP)
    } else {
        None
    };

    let raw_text = ver.content.clone();
    let byte_len = raw_text
        .as_ref()
        .map(|s| s.len() as u64)
        .unwrap_or(ver.size_bytes);
    let (truncated, text) = match raw_text {
        Some(content) if content.len() > INLINE_ARTIFACT_LIMIT_BYTES => (true, None),
        other => (false, other),
    };

    Ok(json!({
        "id": artifact.id,
        "slug": artifact.slug,
        "title": artifact.title,
        "orgId": if artifact.org_id.is_empty() { org_id.unwrap_or_default().to_string() } else { artifact.org_id },
        "version": ver.version,
        "latestVersion": artifact.latest_version,
        "kind": kind,
        "contentType": artifact.content_type,
        "isTemplate": artifact.is_template,
        "sizeBytes": byte_len,
        "createdAt": ver.created_at,
        "note": ver.note,
        "truncated": truncated,
        "inlineLimitBytes": INLINE_ARTIFACT_LIMIT_BYTES,
        "text": text,
        "sandboxCsp": sandbox_csp,
    }))
}

// ---------------------------------------------------------------------------
// Customizations: Skills, Plugins & MCP Servers (`customizations: 1`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomizationsToggles {
    #[serde(default)]
    disabled_skills: BTreeSet<String>,
    #[serde(default)]
    disabled_mcp: BTreeSet<String>,
}

fn load_toggles() -> CustomizationsToggles {
    let Ok(root) = store::root() else {
        return CustomizationsToggles::default();
    };
    store::read_json::<CustomizationsToggles>(&root.join(CUSTOMIZATIONS_TOGGLES_FILE))
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn save_toggles(toggles: &CustomizationsToggles) -> Result<()> {
    let root = store::root()?;
    store::write_json(&root.join(CUSTOMIZATIONS_TOGGLES_FILE), toggles)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CustomizationsListParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    refresh: Option<bool>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum CustomizationKind {
    Skill,
    Plugin,
    Mcp,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CustomizationsSetEnabledParams {
    kind: CustomizationKind,
    id: String,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpProbeParams {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    harness: Option<String>,
    #[serde(default)]
    force_refresh: Option<bool>,
}

/// Cross-build safe reader for `$TERMINALX_HOME/mcp-servers.json`.
/// Deliberately deserializes ONLY non-secret metadata fields — NEVER `env`, NEVER Keychain items!
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredMcpFile {
    #[serde(default)]
    servers: Vec<StoredLocalMcp>,
    #[serde(default)]
    shared: BTreeMap<String, Vec<StoredSharedMcp>>,
    #[serde(default)]
    off: BTreeSet<String>,
    #[serde(default)]
    secrets: BTreeSet<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredLocalMcp {
    id: String,
    name: String,
    target: String,
    #[serde(default)]
    auth: String,
    #[serde(default)]
    agents: StoredMcpAgents,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSharedMcp {
    id: String,
    name: String,
    target: String,
    #[serde(default)]
    auth_kind: String,
    #[serde(default)]
    agents: StoredMcpAgents,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredMcpAgents {
    #[serde(default)]
    claude_code: bool,
    #[serde(default)]
    codex: bool,
}

fn load_stored_mcp_file() -> StoredMcpFile {
    let Ok(root) = store::root() else {
        return StoredMcpFile::default();
    };
    store::read_json::<StoredMcpFile>(&root.join("mcp-servers.json"))
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn normalize_auth_label(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "oauth" => "oauth",
        "bearer" => "bearer",
        "headers" => "headers",
        _ => "none",
    }
}

fn skill_id(skill: &DiscoveredSkill) -> String {
    let src = match skill.source {
        SkillSource::Personal => "personal",
        SkillSource::Repo => "repo",
        SkillSource::Plugin => "plugin",
        SkillSource::Bundled => "bundled",
    };
    format!("{src}:{}", skill.name)
}

fn resolve_optional_project_path(
    connection: &MobileConnection,
    project_id: Option<&str>,
    session_id: Option<&str>,
) -> Result<Option<String>> {
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        let project = projects::by_public_id(pid)
            .map_err(|_| rpc_err(RpcError::not_found("project not found")))?;
        return Ok(Some(project.path));
    }
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        let session = index::get(sid)
            .map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
        connection.remember_active_session(sid);
        if !session.cwd.is_empty() {
            return Ok(Some(session.cwd));
        }
        if !session.project_path.is_empty() {
            return Ok(Some(session.project_path));
        }
    }
    Ok(None)
}

fn mcp_state_to_health(state: McpServerState) -> &'static str {
    match state {
        McpServerState::Connected => "connected",
        McpServerState::Error => "degraded",
        McpServerState::NeedsAuth => "needs_auth",
        McpServerState::Pending => "pending",
        McpServerState::Disabled => "disabled",
    }
}

pub(crate) fn customizations_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: CustomizationsListParams = parse_params(params)?;
    let project_path = resolve_optional_project_path(
        connection,
        params.project_id.as_deref(),
        params.session_id.as_deref(),
    )?;
    let refresh = params.refresh.unwrap_or(false);
    let toggles = {
        let _guard = TOGGLES_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_toggles()
    };

    // 1. Skills (sanitized — NO dirPath, NO skillFilePath, NO raw roots).
    let discovered = skills::discover(project_path.as_deref(), refresh).unwrap_or_default();
    let mut skills_tokens: u64 = 0;
    let mut skill_rows: Vec<Value> = Vec::with_capacity(discovered.len());
    for skill in discovered {
        let id = skill_id(&skill);
        let enabled = !toggles.disabled_skills.contains(&id)
            && !toggles.disabled_skills.contains(&skill.name);
        let est = estimate_tokens(skill.name.len() + skill.description.len() + 120).max(40);
        if enabled {
            skills_tokens = skills_tokens.saturating_add(est);
        }
        skill_rows.push(json!({
            "id": id,
            "name": skill.name,
            "description": skill.description,
            "source": skill.source,
            "sourceLabel": sanitize_label(&skill.source_label),
            "agents": skill.agents,
            "enabled": enabled,
            "hasExecutables": skill.has_executables,
            "estimatedTokens": est,
            "updatedAt": skill.updated_at,
        }));
    }

    // 2. Marketplace & installed plugins (sanitized — NO installPath).
    let plugin_state = store::root()
        .ok()
        .and_then(|dir| marketplace_plugins::load_in(&dir).ok())
        .unwrap_or_default();
    let disabled_plugins: BTreeSet<&str> =
        plugin_state.disabled.iter().map(String::as_str).collect();
    let mut seen_plugins: BTreeSet<String> = BTreeSet::new();
    let mut plugin_rows: Vec<Value> = Vec::new();
    let mut plugins_tokens: u64 = 0;

    for plugin_id in &plugin_state.added {
        if !seen_plugins.insert(plugin_id.clone()) {
            continue;
        }
        let enabled = !disabled_plugins.contains(plugin_id.as_str());
        let est: u64 = 180;
        if enabled {
            plugins_tokens = plugins_tokens.saturating_add(est);
        }
        plugin_rows.push(json!({
            "id": plugin_id,
            "name": plugin_id,
            "source": "marketplace",
            "enabled": enabled,
            "description": Value::Null,
            "estimatedTokens": est,
        }));
    }
    for plugin_id in &plugin_state.disabled {
        if !seen_plugins.insert(plugin_id.clone()) {
            continue;
        }
        plugin_rows.push(json!({
            "id": plugin_id,
            "name": plugin_id,
            "source": "marketplace",
            "enabled": false,
            "description": Value::Null,
            "estimatedTokens": 180u64,
        }));
    }

    // 3. MCP servers (sanitized — NO secrets, NO env values, NO raw paths).
    let settings = store::settings::load();
    let stored_mcp = load_stored_mcp_file();
    let mut mcp_rows: Vec<Value> = Vec::new();
    let mut mcp_tokens: u64 = 0;

    // Built-in TerminalX MCP server.
    let builtin_enabled = settings.experimental.agent_tools_mcp;
    let builtin_tools = crate::mcp_server::tool_count(settings.experimental.agent_session_tools_mcp);
    let builtin_est = (builtin_tools as u64) * 85;
    if builtin_enabled {
        mcp_tokens = mcp_tokens.saturating_add(builtin_est);
    }
    mcp_rows.push(json!({
        "id": "builtin/terminalx",
        "name": crate::mcp_server::SERVER_NAME,
        "transport": "builtin",
        "targetDisplay": "terminalx",
        "auth": "none",
        "enabled": builtin_enabled,
        "builtIn": true,
        "sharedByOrg": Value::Null,
        "hasSecret": false,
        "agents": { "claudeCode": true, "codex": true },
        "health": if builtin_enabled { "connected" } else { "disabled" },
        "toolCount": builtin_tools,
        "estimatedTokens": builtin_est,
        "lastCheckedAt": Value::Null,
        "error": Value::Null,
    }));

    for local in stored_mcp.servers {
        let key = format!("local/{}", local.id);
        let enabled = !stored_mcp.off.contains(&key) && !toggles.disabled_mcp.contains(&key);
        let (target_display, transport) = sanitize_mcp_target(&local.target);
        let est: u64 = 450;
        if enabled {
            mcp_tokens = mcp_tokens.saturating_add(est);
        }
        mcp_rows.push(json!({
            "id": key,
            "name": local.name,
            "transport": transport,
            "targetDisplay": target_display,
            "auth": normalize_auth_label(&local.auth),
            "enabled": enabled,
            "builtIn": false,
            "sharedByOrg": Value::Null,
            "hasSecret": stored_mcp.secrets.contains(&format!("local/{}", local.id)),
            "agents": { "claudeCode": local.agents.claude_code, "codex": local.agents.codex },
            "health": if enabled { "unknown" } else { "disabled" },
            "toolCount": Value::Null,
            "estimatedTokens": est,
            "lastCheckedAt": Value::Null,
            "error": Value::Null,
        }));
    }

    for (org_id, servers) in stored_mcp.shared {
        for shared in servers {
            let key = format!("{org_id}/{}", shared.id);
            let enabled = !stored_mcp.off.contains(&key) && !toggles.disabled_mcp.contains(&key);
            let (target_display, transport) = sanitize_mcp_target(&shared.target);
            let est: u64 = 450;
            if enabled {
                mcp_tokens = mcp_tokens.saturating_add(est);
            }
            mcp_rows.push(json!({
                "id": key,
                "name": shared.name,
                "transport": transport,
                "targetDisplay": target_display,
                "auth": normalize_auth_label(&shared.auth_kind),
                "enabled": enabled,
                "builtIn": false,
                "sharedByOrg": org_id,
                "hasSecret": stored_mcp.secrets.contains(&format!("{org_id}/{}", shared.id)),
                "agents": { "claudeCode": shared.agents.claude_code, "codex": shared.agents.codex },
                "health": if enabled { "unknown" } else { "disabled" },
                "toolCount": Value::Null,
                "estimatedTokens": est,
                "lastCheckedAt": Value::Null,
                "error": Value::Null,
            }));
        }
    }

    let total_tokens = skills_tokens
        .saturating_add(plugins_tokens)
        .saturating_add(mcp_tokens);

    Ok(json!({
        "skills": skill_rows,
        "plugins": plugin_rows,
        "mcpServers": mcp_rows,
        "tokenBudget": {
            "skillsTokens": skills_tokens,
            "pluginsTokens": plugins_tokens,
            "mcpTokens": mcp_tokens,
            "totalTokens": total_tokens,
            "budgetLimitTokens": CONTEXT_TOKEN_BUDGET_LIMIT,
        },
    }))
}

pub(crate) fn customizations_set_enabled(params: Value) -> Result<Value> {
    let params: CustomizationsSetEnabledParams = parse_params(params)?;
    let id = params.id.trim();
    if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
        return Err(rpc_err(RpcError::invalid("invalid customization id")));
    }

    match params.kind {
        CustomizationKind::Skill => {
            let _guard = TOGGLES_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut toggles = load_toggles();
            if params.enabled {
                toggles.disabled_skills.remove(id);
            } else {
                toggles.disabled_skills.insert(id.to_string());
            }
            save_toggles(&toggles)
                .map_err(|err| rpc_err(RpcError::internal(sanitize_error_text(&err.to_string()))))?;
        }
        CustomizationKind::Plugin => {
            let dir = store::root()
                .map_err(|err| rpc_err(RpcError::internal(sanitize_error_text(&err.to_string()))))?;
            let mut state = marketplace_plugins::load_in(&dir).unwrap_or_default();
            if params.enabled {
                if !state.added.iter().any(|existing| existing == id) {
                    state.added.push(id.to_string());
                }
                state.disabled.retain(|existing| existing != id);
            } else if !state.disabled.iter().any(|existing| existing == id) {
                state.disabled.push(id.to_string());
            }
            marketplace_plugins::save_in(&dir, &state)
                .map_err(|err| rpc_err(RpcError::internal(sanitize_error_text(&err.to_string()))))?;
        }
        CustomizationKind::Mcp => {
            if id == "builtin/terminalx" {
                let mut settings = store::settings::load();
                settings.experimental.agent_tools_mcp = params.enabled;
                store::settings::save(&settings)
                    .map_err(|err| rpc_err(RpcError::internal(sanitize_error_text(&err.to_string()))))?;
            } else {
                #[cfg(feature = "desktop")]
                {
                    if let Ok(deps) = crate::mcp_servers::deps() {
                        // Best-effort sync for shared servers managed by mcp_servers.
                        let _ = crate::mcp_servers::set_off_in(&deps, id, !params.enabled);
                    }
                }
                let _guard = TOGGLES_LOCK.lock().unwrap_or_else(|e| e.into_inner());
                let mut toggles = load_toggles();
                if params.enabled {
                    toggles.disabled_mcp.remove(id);
                } else {
                    toggles.disabled_mcp.insert(id.to_string());
                }
                save_toggles(&toggles)
                    .map_err(|err| rpc_err(RpcError::internal(sanitize_error_text(&err.to_string()))))?;
            }
        }
    }

    Ok(json!({
        "kind": params.kind,
        "id": id,
        "enabled": params.enabled,
        "updated": true,
    }))
}

fn sanitize_probed_server(info: McpServerInfo) -> Value {
    let id = if info.built_in {
        "builtin/terminalx".to_string()
    } else {
        format!("probed/{}", info.name)
    };
    let transport = info.transport.as_deref().map(|t| {
        if t.eq_ignore_ascii_case("http") || t.eq_ignore_ascii_case("sse") || t.eq_ignore_ascii_case("streamable-http") {
            "http"
        } else if info.built_in {
            "builtin"
        } else {
            "stdio"
        }
    });
    json!({
        "id": id,
        "name": info.name,
        "health": mcp_state_to_health(info.state),
        "toolCount": info.tool_count,
        "transport": transport,
        "builtIn": info.built_in,
        "error": info.error.as_deref().map(sanitize_error_text),
    })
}

pub(crate) fn mcp_probe(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: McpProbeParams = parse_params(params)?;
    let checked_at = Utc::now().to_rfc3339();

    if let Some(id) = params.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if id == "builtin/terminalx" {
            let settings = store::settings::load();
            let enabled = settings.experimental.agent_tools_mcp;
            let tool_count =
                crate::mcp_server::tool_count(settings.experimental.agent_session_tools_mcp);
            return Ok(json!({
                "checkedAt": checked_at,
                "source": "builtin",
                "servers": [{
                    "id": "builtin/terminalx",
                    "name": crate::mcp_server::SERVER_NAME,
                    "health": if enabled { "connected" } else { "disabled" },
                    "toolCount": tool_count,
                    "transport": "builtin",
                    "builtIn": true,
                    "error": Value::Null,
                }],
                "probeError": Value::Null,
            }));
        }

        // Look up server in stored mcp-servers.json to check existence and transport.
        let stored = load_stored_mcp_file();
        let meta: Option<(String, String)> = stored
            .servers
            .iter()
            .find(|s| format!("local/{}", s.id) == id || s.id == id || s.name == id)
            .map(|s| (s.name.clone(), s.target.clone()))
            .or_else(|| {
                stored.shared.iter().find_map(|(org, list)| {
                    list.iter()
                        .find(|s| format!("{org}/{}", s.id) == id || s.id == id || s.name == id)
                        .map(|s| (s.name.clone(), s.target.clone()))
                })
            });

        let Some((name, target)) = meta else {
            return Err(rpc_err(RpcError::not_found("MCP server not found")));
        };
        let (_, transport) = sanitize_mcp_target(&target);

        #[cfg(feature = "desktop")]
        {
            if crate::data_privacy::enabled() && transport == "http" {
                return Ok(json!({
                    "checkedAt": checked_at,
                    "source": "mcp-servers",
                    "servers": [{
                        "id": id,
                        "name": name,
                        "health": "degraded",
                        "toolCount": Value::Null,
                        "transport": transport,
                        "builtIn": false,
                        "error": crate::data_privacy::MESSAGE,
                    }],
                    "probeError": crate::data_privacy::MESSAGE,
                }));
            }
            if let Ok(deps) = crate::mcp_servers::deps() {
                match crate::mcp_servers::check_with_default_http(&deps, id) {
                    Ok(status) => {
                        let (health, error) = match status {
                            crate::mcp_servers::Status::Connected => ("connected", None),
                            crate::mcp_servers::Status::NeedsSignIn => ("needs_auth", None),
                            crate::mcp_servers::Status::Off => ("disabled", None),
                            crate::mcp_servers::Status::Unreachable { detail } => {
                                ("degraded", Some(sanitize_error_text(&detail)))
                            }
                            crate::mcp_servers::Status::Exited { code } => (
                                "degraded",
                                Some(match code {
                                    Some(c) => format!("Server exited with code {c}"),
                                    None => "Server exited".into(),
                                }),
                            ),
                        };
                        return Ok(json!({
                            "checkedAt": checked_at,
                            "source": "mcp-servers",
                            "servers": [{
                                "id": id,
                                "name": name,
                                "health": health,
                                "toolCount": Value::Null,
                                "transport": transport,
                                "builtIn": false,
                                "error": error,
                            }],
                            "probeError": Value::Null,
                        }));
                    }
                    Err(err) => {
                        let msg = sanitize_error_text(&err.to_string());
                        return Ok(json!({
                            "checkedAt": checked_at,
                            "source": "mcp-servers",
                            "servers": [{
                                "id": id,
                                "name": name,
                                "health": "degraded",
                                "toolCount": Value::Null,
                                "transport": transport,
                                "builtIn": false,
                                "error": msg,
                            }],
                            "probeError": Value::Null,
                        }));
                    }
                }
            }
        }

        // Headless fallback: report configured metadata without invoking desktop Keychain probe.
        let disabled = stored.off.contains(id) || load_toggles().disabled_mcp.contains(id);
        return Ok(json!({
            "checkedAt": checked_at,
            "source": "configured",
            "servers": [{
                "id": id,
                "name": name,
                "health": if disabled { "disabled" } else { "unknown" },
                "toolCount": Value::Null,
                "transport": transport,
                "builtIn": false,
                "error": Value::Null,
            }],
            "probeError": Value::Null,
        }));
    }

    let harness = params
        .harness
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("claude");
    if !matches!(harness, "claude" | "codex") {
        return Err(rpc_err(RpcError::invalid(
            "harness must be \"claude\" or \"codex\"",
        )));
    }

    let cwd = if let Some(sid) = params.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let session = index::get(sid)
            .map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
        connection.remember_active_session(sid);
        std::path::PathBuf::from(session.cwd)
    } else {
        dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("."))
    };

    let force = params.force_refresh.unwrap_or(true);
    let snapshot = crate::mcp::status(&cwd, harness, force);
    let mut seen = HashSet::new();
    let mut servers: Vec<Value> = Vec::with_capacity(snapshot.servers.len());
    for info in snapshot.servers {
        if seen.insert(info.name.clone()) {
            servers.push(sanitize_probed_server(info));
        }
    }

    Ok(json!({
        "checkedAt": snapshot.checked_at,
        "source": snapshot.source,
        "servers": servers,
        "probeError": snapshot.probe_error.as_deref().map(sanitize_error_text),
    }))
}
