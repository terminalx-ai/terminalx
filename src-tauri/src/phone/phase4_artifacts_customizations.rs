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

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::Read as _;
use std::path::Path;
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

use super::rpc::{parse_params, MobileConnection, MobileRuntime, PhoneRpcError};

/// Maximum inline payload size (UTF-8 text or base64 binary) returned over Relay.
pub(crate) const INLINE_ARTIFACT_LIMIT_BYTES: usize = 512 * 1024;
/// Raw binary byte ceiling whose base64 expansion stays within `INLINE_ARTIFACT_LIMIT_BYTES`.
const BINARY_RAW_LIMIT_BYTES: usize = (INLINE_ARTIFACT_LIMIT_BYTES / 4) * 3;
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
    ((chars as u64) + 3) / 4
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
    versions: Vec<PhoneArtifactVersion>,
}

fn relative_artifact_path(slug: &str, ver: &ArtifactVersion) -> String {
    let clean_name = Path::new(&ver.filename)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("artifact");
    format!("{slug}/v{}/{clean_name}", ver.version)
}

fn sanitize_artifact_record(record: ArtifactRecord) -> PhoneArtifactRecord {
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
    PhoneArtifactRecord {
        id: record.id,
        slug: record.slug,
        title: record.title,
        session_id: record.session_id,
        kind: record.kind,
        content_type: record.content_type,
        latest_version: record.latest_version,
        updated_at: record.updated_at,
        source_tab_id: record.source_tab_id,
        source_tab_title: record.source_tab_title,
        versions,
    }
}

pub(crate) fn artifacts_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: ArtifactsListParams = parse_params(params)?;
    let session_id = params.session_id.trim();
    if session_id.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId is required")));
    }
    index::get(session_id).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(session_id);
    let records = artifacts::list(session_id)
        .map_err(|err| rpc_err(RpcError::internal(sanitize_error_text(&err.to_string()))))?;
    let sanitized: Vec<PhoneArtifactRecord> =
        records.into_iter().map(sanitize_artifact_record).collect();
    Ok(json!({
        "sessionId": session_id,
        "artifacts": sanitized,
    }))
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
        ArtifactKind::Html | ArtifactKind::Markdown | ArtifactKind::Text
    ) || ver.content_type == "image/svg+xml";
    let read_cap = if is_text {
        INLINE_ARTIFACT_LIMIT_BYTES
    } else {
        BINARY_RAW_LIMIT_BYTES
    };

    let sandbox_csp = if artifact.kind == ArtifactKind::Html {
        Some(HTML_SANDBOX_CSP)
    } else {
        None
    };
    let rel_path = relative_artifact_path(&artifact.slug, &ver);

    let file = File::open(&ver.path)
        .map_err(|_| rpc_err(RpcError::not_found("artifact payload is missing")))?;
    let actual_size = file.metadata().map(|m| m.len()).unwrap_or(ver.size_bytes);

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
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut servers: Vec<Value> = Vec::with_capacity(snapshot.servers.len());
    for info in snapshot.servers {
        let key = info.name.clone();
        if !seen.contains_key(&key) {
            seen.insert(key, servers.len());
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
