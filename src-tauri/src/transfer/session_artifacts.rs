//! Optional Claude JSONL transcripts, Codex rollout transcripts, and TerminalX
//! hidden checkpoint packaging & safe restoration for workspace transfers.
//!
//! Security guarantees:
//! - **Secret scrubbing**: removes API keys, OAuth/Bearer tokens, cloud tokens,
//!   PEM private keys, and inline credential assignments before packaging AND
//!   again on restore as defense-in-depth.
//! - **Zero path traversal**: every packaged and restored relative path is
//!   strictly validated to reject `..`, leading `/` or `\`, drive prefixes,
//!   control characters, NUL bytes, `.git` segments, and symlinks.
//! - **Cryptographic integrity**: every entry records a SHA-256 `entry_digest`
//!   verified on restore.

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{anyhow, bail, ensure, Context, Result};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::fingerprint::WorkingTreeFingerprint;

/// Maximum uncompressed byte budget across all packaged session artifacts (16 MiB).
pub const MAX_SESSION_ARTIFACTS_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum number of individual artifact files allowed in one session bundle.
pub const MAX_SESSION_ARTIFACT_ENTRIES: usize = 256;
/// Replacement marker inserted whenever a secret pattern is scrubbed.
pub const REDACTED_SECRET_MARKER: &str = "[REDACTED:secret]";
/// Current manifest format version.
pub const SESSION_ARTIFACTS_VERSION: u32 = 1;

/// Category of session artifact carried alongside a workspace transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionArtifactKind {
    ClaudeTranscript,
    CodexRollout,
    HiddenCheckpoint,
}

impl SessionArtifactKind {
    fn folder_prefix(self) -> &'static str {
        match self {
            Self::ClaudeTranscript => "claude-transcripts",
            Self::CodexRollout => "codex-rollouts",
            Self::HiddenCheckpoint => "hidden-checkpoints",
        }
    }
}

/// Manifest entry describing one scrubbed session artifact file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionArtifactEntry {
    pub kind: SessionArtifactKind,
    pub relative_path: String,
    pub entry_digest: String,
    pub byte_len: u64,
    pub scrubbed_secret_count: usize,
}

/// Summary manifest embedded in transfer metadata and archive envelopes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionArtifactsManifest {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_tree_fingerprint: Option<WorkingTreeFingerprint>,
    pub entries: Vec<SessionArtifactEntry>,
}

/// Input paths specifying which optional session artifacts to collect.
#[derive(Debug, Clone, Default)]
pub struct SessionArtifactSources {
    pub claude_transcripts: Vec<PathBuf>,
    pub codex_rollouts: Vec<PathBuf>,
    pub hidden_checkpoints: Vec<PathBuf>,
    pub source_tree_fingerprint: Option<WorkingTreeFingerprint>,
}

/// Scrubbed in-memory session artifact payload ready to be archived.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagedArtifactItem {
    pub entry: SessionArtifactEntry,
    pub content: String,
}

/// Self-contained gzip-serializable package of scrubbed session artifacts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionArtifactPackage {
    pub manifest: SessionArtifactsManifest,
    pub items: Vec<PackagedArtifactItem>,
}

/// Outcome of restoring a packaged session artifact archive into a target root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoredArtifactsReport {
    pub restored_paths: Vec<PathBuf>,
    pub total_scrubbed_secrets: usize,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Token & private-key patterns that can appear inside any string leaf or plain text.
fn token_secret_patterns() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            // PEM private keys (single- or multi-line)
            r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
            // Anthropic API keys
            r"\bsk-ant-[A-Za-z0-9_\-]{16,}\b",
            // OpenAI project/service/user API keys
            r"\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_\-]{20,}\b",
            // GitHub PATs & OAuth/app tokens
            r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b",
            r"\bgithub_pat_[A-Za-z0-9_]{20,}\b",
            // AWS access key IDs
            r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
            // Linear API keys
            r"\blin_api_[A-Za-z0-9]{16,}\b",
            // Slack tokens
            r"\bxox[baprs]-[A-Za-z0-9\-]{10,}\b",
            // HTTP Authorization Bearer tokens
            r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]{16,}=*",
        ]
        .into_iter()
        .map(|pat| Regex::new(pat).expect("valid static secret regex"))
        .collect()
    })
}

/// Inline env/config assignment patterns that preserve surrounding quotes and
/// delimiters (`"`, `'`, `,`, `;`, `}`, `)`, whitespace) without corrupting syntax.
fn assignment_secret_patterns() -> &'static [(Regex, bool)] {
    static PATTERNS: OnceLock<Vec<(Regex, bool)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let key_group = r"[A-Z0-9_]*(?:API_KEY|APIKEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|AUTHORIZATION|COOKIE|CREDENTIAL|BEARER)";
        vec![
            // Embedded JSON double-quoted key/value snippet: "password": "value"
            // Handles escaped characters (`\"`, `\\`) so embedded quotes cannot leak a secret suffix.
            (
                Regex::new(&format!(r#"(?i)("{key_group}"\s*:\s*")((?:\\.|[^"\\\r\n])+)(")"#))
                    .expect("valid embedded json secret regex"),
                true,
            ),
            // Escaped JSON key/value snippet inside stringified logs: \"password\":\"value\"
            (
                Regex::new(&format!(r#"(?i)(\\"{key_group}\\"\s*:\s*\\")((?:\\\\.|[^"\\\r\n])+)(\\")"#))
                    .expect("valid escaped json secret regex"),
                true,
            ),
            // Double-quoted assignment: KEY="value" -> KEY="[REDACTED:secret]"
            (
                Regex::new(&format!(r#"(?i)(\b{key_group}\s*[:=]\s*")((?:\\.|[^"\\\r\n])+)(")"#))
                    .expect("valid double-quoted assignment regex"),
                true,
            ),
            // Single-quoted assignment: KEY='value' -> KEY='[REDACTED:secret]'
            (
                Regex::new(&format!(r"(?i)(\b{key_group}\s*[:=]\s*')([^'\r\n]+)(')"))
                    .expect("valid single-quoted assignment regex"),
                true,
            ),
            // Unquoted assignment: KEY=value -> KEY=[REDACTED:secret] (stops before delimiters,
            // captures full `[REDACTED:secret]...` spoofs including extra `]` before secret text
            // while keeping outer closing `]` brackets intact)
            (
                Regex::new(&format!(
                    r#"(?i)(\b{key_group}\s*[:=]\s*)((?:\[REDACTED:secret\](?:\]*[^\s"',;}}{{)\]][^\s"',;}}{{)]*)?|[^\s"',;}}{{)\]][^\s"',;}}{{)]{{2,}}[^\s"',;}}{{)\]]))"#,
                ))
                .expect("valid unquoted assignment regex"),
                false,
            ),
        ]
    })
}

fn split_identifier_words(key: &str) -> Vec<String> {
    let chars: Vec<char> = key.chars().collect();
    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();

    for (idx, &ch) in chars.iter().enumerate() {
        if !ch.is_ascii_alphanumeric() {
            if !current.is_empty() {
                words.push(std::mem::take(&mut current));
            }
            continue;
        }
        let prev = idx.checked_sub(1).and_then(|i| chars.get(i).copied());
        let next = chars.get(idx + 1).copied();
        let camel_boundary = ch.is_ascii_uppercase()
            && !current.is_empty()
            && (prev.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit())
                || (prev.is_some_and(|p| p.is_ascii_uppercase())
                    && next.is_some_and(|n| n.is_ascii_lowercase())));
        if camel_boundary {
            words.push(std::mem::take(&mut current));
        }
        current.push(ch.to_ascii_lowercase());
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

fn is_sensitive_json_key(key: &str) -> bool {
    let words = split_identifier_words(key);
    if words.is_empty() {
        return false;
    }

    // Exempt benign usage/accounting counters such as `token_count` or `token_usage`.
    let last = words.last().map(String::as_str).unwrap_or("");
    let is_metric_suffix = matches!(
        last,
        "count" | "usage" | "limit" | "budget" | "length" | "size"
    );

    for (idx, word) in words.iter().enumerate() {
        let w = word.as_str();
        if matches!(
            w,
            "password"
                | "passwd"
                | "passphrase"
                | "secret"
                | "secrets"
                | "authorization"
                | "bearer"
                | "cookie"
                | "cookies"
                | "credential"
                | "credentials"
                | "apikey"
                | "privatekey"
                | "secretkey"
                | "accesskey"
                | "signingkey"
                | "sshkey"
                | "authtoken"
                | "accesstoken"
                | "refreshtoken"
                | "clientsecret"
                | "jwt"
        ) {
            return !is_metric_suffix;
        }
        if w == "token" && !is_metric_suffix {
            return true;
        }
        if w == "key" && idx > 0 {
            let prev = words[idx - 1].as_str();
            if matches!(
                prev,
                "api" | "private" | "secret" | "access" | "signing" | "ssh" | "auth"
                    | "encryption" | "master"
            ) {
                return !is_metric_suffix;
            }
        }
    }
    false
}

const MAX_NESTED_JSON_SCRUB_DEPTH: usize = 6;

fn scrub_string_leaf(raw: &str) -> (String, usize) {
    scrub_string_leaf_depth(raw, 0)
}

fn scrub_string_leaf_depth(raw: &str, depth: usize) -> (String, usize) {
    // If the string leaf itself is a serialized JSON document (common in tool
    // stdout/response transcript fields), recursively scrub its JSON tree first.
    if depth < MAX_NESTED_JSON_SCRUB_DEPTH {
        let trimmed = raw.trim();
        if (trimmed.starts_with('{') && trimmed.ends_with('}'))
            || (trimmed.starts_with('[') && trimmed.ends_with(']'))
        {
            if let Ok(mut nested) = serde_json::from_str::<Value>(trimmed) {
                let nested_count = scrub_json_value_depth(&mut nested, depth + 1);
                if nested_count > 0 {
                    if let Ok(encoded) = serde_json::to_string(&nested) {
                        return (encoded, nested_count);
                    }
                }
            }
        }
    }

    let mut current = raw.to_string();
    let mut total_count = 0usize;

    for regex in token_secret_patterns() {
        let mut count = 0usize;
        let replaced = regex.replace_all(&current, |_caps: &Captures<'_>| {
            count += 1;
            REDACTED_SECRET_MARKER
        });
        if count > 0 {
            total_count += count;
            current = replaced.into_owned();
        }
    }

    for (regex, has_closing_quote) in assignment_secret_patterns() {
        let mut count = 0usize;
        let replaced = regex.replace_all(&current, |caps: &Captures<'_>| {
            let value = &caps[2];
            if value == REDACTED_SECRET_MARKER {
                return caps[0].to_string();
            }
            count += 1;
            if *has_closing_quote {
                format!("{}{}{}", &caps[1], REDACTED_SECRET_MARKER, &caps[3])
            } else {
                format!("{}{}", &caps[1], REDACTED_SECRET_MARKER)
            }
        });
        if count > 0 {
            total_count += count;
            current = replaced.into_owned();
        }
    }

    (current, total_count)
}

fn redact_all_sensitive_leaves(value: &mut Value) -> usize {
    match value {
        Value::String(s) => {
            if s.is_empty() || s == REDACTED_SECRET_MARKER {
                0
            } else {
                *s = REDACTED_SECRET_MARKER.to_string();
                1
            }
        }
        Value::Number(_) => {
            *value = Value::String(REDACTED_SECRET_MARKER.to_string());
            1
        }
        Value::Array(items) => items.iter_mut().map(redact_all_sensitive_leaves).sum(),
        Value::Object(map) => map.values_mut().map(redact_all_sensitive_leaves).sum(),
        Value::Null | Value::Bool(_) => 0,
    }
}

fn scrub_json_value(value: &mut Value) -> usize {
    scrub_json_value_depth(value, 0)
}

fn scrub_json_value_depth(value: &mut Value, depth: usize) -> usize {
    match value {
        Value::Object(map) => {
            let mut count = 0usize;
            for (key, val) in map.iter_mut() {
                if is_sensitive_json_key(key) {
                    count += redact_all_sensitive_leaves(val);
                } else {
                    count += scrub_json_value_depth(val, depth);
                }
            }
            count
        }
        Value::Array(items) => items
            .iter_mut()
            .map(|item| scrub_json_value_depth(item, depth))
            .sum(),
        Value::String(s) => {
            if s.is_empty() || s == REDACTED_SECRET_MARKER {
                return 0;
            }
            let (scrubbed, n) = scrub_string_leaf_depth(s, depth);
            if n > 0 {
                *s = scrubbed;
            }
            n
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => 0,
    }
}

/// Scrub well-known credentials, API tokens, PEM keys, sensitive JSON fields,
/// and inline secret assignments from transcript or checkpoint text while
/// strictly preserving valid JSON / JSONL structure.
///
/// Returns `(scrubbed_text, replacement_count)`.
pub fn scrub_transcript_secrets(raw: &str) -> (String, usize) {
    // Handle standalone JSON documents (including pretty-printed multi-line JSON
    // such as TerminalX checkpoint files) as a single structured JSON tree.
    let trimmed_start = raw.trim_start();
    if trimmed_start.starts_with('{') || trimmed_start.starts_with('[') {
        if let Ok(mut parsed) = serde_json::from_str::<Value>(raw) {
            let count = scrub_json_value(&mut parsed);
            if let Ok(mut encoded) = serde_json::to_string(&parsed) {
                if serde_json::from_str::<Value>(&encoded).is_ok() {
                    if raw.ends_with("\r\n") {
                        encoded.push_str("\r\n");
                    } else if raw.ends_with('\n') {
                        encoded.push('\n');
                    }
                    return (encoded, count);
                }
            }
        }
    }

    // Otherwise process line-by-line: parse each JSONL line with `serde_json`,
    // recursively redact sensitive keys and string leaves, re-serialize and
    // validate valid JSON before emitting. Non-JSON runs are scrubbed together
    // so multi-line PEM blocks and quoted/unquoted assignments are safely
    // redacted without consuming surrounding delimiters.
    let mut output = String::with_capacity(raw.len());
    let mut non_json_run = String::new();
    let mut total_count = 0usize;

    for segment in raw.split_inclusive('\n') {
        let (line, ending) = if let Some(stripped) = segment.strip_suffix("\r\n") {
            (stripped, "\r\n")
        } else if let Some(stripped) = segment.strip_suffix('\n') {
            (stripped, "\n")
        } else {
            (segment, "")
        };

        let trimmed = line.trim();
        if !trimmed.is_empty() && (trimmed.starts_with('{') || trimmed.starts_with('[')) {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(trimmed) {
                if !non_json_run.is_empty() {
                    let (scrubbed_plain, n) = scrub_string_leaf(&non_json_run);
                    output.push_str(&scrubbed_plain);
                    total_count += n;
                    non_json_run.clear();
                }
                let n = scrub_json_value(&mut parsed);
                if let Ok(serialized) = serde_json::to_string(&parsed) {
                    if serde_json::from_str::<Value>(&serialized).is_ok() {
                        total_count += n;
                        output.push_str(&serialized);
                        output.push_str(ending);
                        continue;
                    }
                }
            }
        }

        non_json_run.push_str(segment);
    }

    if !non_json_run.is_empty() {
        let (scrubbed_plain, n) = scrub_string_leaf(&non_json_run);
        output.push_str(&scrubbed_plain);
        total_count += n;
    }

    (output, total_count)
}

/// Strictly validate a relative artifact path, rejecting traversal (`..`),
/// absolute paths, backslashes, NUL/control characters, and `.git` segments.
pub fn validate_safe_artifact_rel_path(raw: &str) -> Result<String> {
    ensure!(!raw.is_empty(), "Artifact relative path cannot be empty.");
    ensure!(
        !raw.contains('\0') && !raw.chars().any(char::is_control),
        "Artifact relative path contains forbidden control characters."
    );
    ensure!(
        !raw.starts_with('/') && !raw.starts_with('\\') && !raw.contains('\\'),
        "Artifact relative path must be POSIX-relative without backslashes: {raw}"
    );
    let mut parts: Vec<String> = Vec::new();
    for comp in Path::new(raw).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg
                    .to_str()
                    .ok_or_else(|| anyhow!("Artifact path segment is not valid UTF-8."))?;
                ensure!(
                    !s.is_empty() && s != "." && s != ".." && !s.eq_ignore_ascii_case(".git"),
                    "Artifact path contains disallowed segment: {s}"
                );
                parts.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                bail!("Artifact path escapes destination root: {raw}");
            }
        }
    }
    ensure!(!parts.is_empty(), "Artifact path has no normal components.");
    Ok(parts.join("/"))
}

fn safe_leaf_name(path: &Path, fallback_index: usize) -> Result<String> {
    let raw = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("artifact.jsonl");
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .take(120)
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(".git") {
        Ok(format!("artifact-{fallback_index}.jsonl"))
    } else {
        Ok(trimmed.to_string())
    }
}

/// Discover Claude JSONL transcripts, Codex rollout transcripts, and TerminalX
/// hidden checkpoint files for sessions belonging to `cwd` (optionally narrowed
/// to a single `session_id`).
pub fn discover_session_artifact_sources(
    cwd: &Path,
    session_id: Option<&str>,
    source_tree_fingerprint: Option<WorkingTreeFingerprint>,
) -> SessionArtifactSources {
    let cwd_canon = crate::paths::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut claude_seen: BTreeSet<PathBuf> = BTreeSet::new();
    let mut codex_seen: BTreeSet<PathBuf> = BTreeSet::new();
    let mut checkpoint_seen: BTreeSet<PathBuf> = BTreeSet::new();

    let stored = crate::store::index::stored().ok();
    for session in stored.as_deref().unwrap_or(&[]) {
        if let Some(wanted_id) = session_id {
            if session.id != wanted_id {
                continue;
            }
        } else {
            let sess_cwd = crate::paths::canonicalize(&session.cwd)
                .unwrap_or_else(|_| PathBuf::from(&session.cwd));
            let sess_proj = crate::paths::canonicalize(&session.project_path)
                .unwrap_or_else(|_| PathBuf::from(&session.project_path));
            if sess_cwd != cwd_canon && sess_proj != cwd_canon {
                continue;
            }
        }

        for tab in &session.tabs {
            let Some(id) = tab.provider_session_id.as_deref() else {
                continue;
            };
            if id.is_empty() || id.contains(['/', '\\']) || id == "." || id == ".." {
                continue;
            }
            match tab.harness.as_str() {
                "claude" => {
                    if let Some(path) = crate::agent_data::locate_claude(tab, &session.cwd, id) {
                        if fs::symlink_metadata(&path)
                            .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
                        {
                            claude_seen.insert(path);
                        }
                    }
                }
                "codex" => {
                    let found = crate::agent_data::codex_account_home_of(tab)
                        .and_then(|home| crate::harness::codex::home::find_rollout(&home, id))
                        .or_else(|| {
                            crate::harness::codex::home::managed_root()
                                .ok()
                                .and_then(|home| crate::harness::codex::home::find_rollout(&home, id))
                        })
                        .or_else(|| {
                            crate::harness::codex::home::user_root()
                                .and_then(|home| crate::harness::codex::home::find_rollout(&home, id))
                        });
                    if let Some(path) = found {
                        if fs::symlink_metadata(&path)
                            .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
                        {
                            codex_seen.insert(path);
                        }
                    }
                }
                _ => {}
            }
        }

        if let Ok(sess_dir) = crate::store::session_dir(&session.id) {
            if let Ok(entries) = fs::read_dir(&sess_dir) {
                for entry in entries.filter_map(Result::ok) {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with("checkpoints-") && name.ends_with(".json") {
                        let path = entry.path();
                        if fs::symlink_metadata(&path)
                            .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
                        {
                            checkpoint_seen.insert(path);
                        }
                    }
                }
            }
        }
    }

    SessionArtifactSources {
        claude_transcripts: claude_seen.into_iter().collect(),
        codex_rollouts: codex_seen.into_iter().collect(),
        hidden_checkpoints: checkpoint_seen.into_iter().collect(),
        source_tree_fingerprint,
    }
}

fn read_regular_file_no_follow(path: &Path) -> Result<String> {
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .with_context(|| format!("open session artifact {}", path.display()))?
    };
    #[cfg(not(unix))]
    let file = File::open(path)
        .with_context(|| format!("open session artifact {}", path.display()))?;

    let meta = file
        .metadata()
        .with_context(|| format!("stat session artifact {}", path.display()))?;
    ensure!(
        meta.is_file(),
        "Refusing to package non-regular session artifact: {}",
        path.display()
    );
    ensure!(
        meta.len() <= MAX_SESSION_ARTIFACTS_BYTES,
        "Session artifact exceeds size budget: {}",
        path.display()
    );

    let mut content = String::new();
    file.take(MAX_SESSION_ARTIFACTS_BYTES.saturating_add(1))
        .read_to_string(&mut content)
        .with_context(|| format!("read session artifact {}", path.display()))?;
    ensure!(
        (content.len() as u64) <= MAX_SESSION_ARTIFACTS_BYTES,
        "Session artifact exceeds size budget: {}",
        path.display()
    );
    Ok(content)
}

/// Collect, scrub, and hash optional Claude JSONL transcripts, Codex rollout
/// transcripts, and TerminalX hidden checkpoints.
pub fn collect_session_artifacts(
    sources: &SessionArtifactSources,
) -> Result<SessionArtifactPackage> {
    let mut items = Vec::new();
    let mut manifest_entries = Vec::new();
    let mut seen_rel: BTreeSet<String> = BTreeSet::new();
    let mut total_bytes = 0u64;

    let groups: [(SessionArtifactKind, &[PathBuf]); 3] = [
        (SessionArtifactKind::ClaudeTranscript, &sources.claude_transcripts),
        (SessionArtifactKind::CodexRollout, &sources.codex_rollouts),
        (SessionArtifactKind::HiddenCheckpoint, &sources.hidden_checkpoints),
    ];

    for (kind, paths) in groups {
        for (idx, path) in paths.iter().enumerate() {
            ensure!(
                items.len() < MAX_SESSION_ARTIFACT_ENTRIES,
                "Session artifact bundle exceeds maximum entry count ({MAX_SESSION_ARTIFACT_ENTRIES})."
            );
            let meta = fs::symlink_metadata(path)
                .with_context(|| format!("inspect session artifact {}", path.display()))?;
            ensure!(
                !meta.file_type().is_symlink() && meta.is_file(),
                "Refusing to package non-regular or symlinked session artifact: {}",
                path.display()
            );
            ensure!(
                meta.len() <= MAX_SESSION_ARTIFACTS_BYTES,
                "Session artifact exceeds size budget: {}",
                path.display()
            );

            let raw_content = read_regular_file_no_follow(path)?;
            let (scrubbed, scrubbed_secret_count) = scrub_transcript_secrets(&raw_content);
            let byte_len = scrubbed.len() as u64;
            total_bytes = total_bytes.saturating_add(byte_len);
            ensure!(
                total_bytes <= MAX_SESSION_ARTIFACTS_BYTES,
                "Combined session artifacts exceed 16 MiB size budget."
            );

            let leaf = safe_leaf_name(path, idx)?;
            let mut candidate_rel = format!("{}/{leaf}", kind.folder_prefix());
            if !seen_rel.insert(candidate_rel.clone()) {
                candidate_rel = format!("{}/{idx}-{leaf}", kind.folder_prefix());
                seen_rel.insert(candidate_rel.clone());
            }
            let relative_path = validate_safe_artifact_rel_path(&candidate_rel)?;
            let entry_digest = sha256_hex(scrubbed.as_bytes());
            let entry = SessionArtifactEntry {
                kind,
                relative_path,
                entry_digest,
                byte_len,
                scrubbed_secret_count,
            };
            manifest_entries.push(entry.clone());
            items.push(PackagedArtifactItem {
                entry,
                content: scrubbed,
            });
        }
    }

    Ok(SessionArtifactPackage {
        manifest: SessionArtifactsManifest {
            version: SESSION_ARTIFACTS_VERSION,
            source_tree_fingerprint: sources.source_tree_fingerprint.clone(),
            entries: manifest_entries,
        },
        items,
    })
}

/// Write a gzip-compressed [`SessionArtifactPackage`] archive to `out_path`.
pub fn write_session_artifacts_archive(
    package: &SessionArtifactPackage,
    out_path: &Path,
) -> Result<String> {
    let encoded = serde_json::to_vec(package).context("encode session artifact package")?;
    let file = File::create(out_path)
        .with_context(|| format!("create session artifact archive {}", out_path.display()))?;
    let mut gz = GzEncoder::new(file, Compression::default());
    gz.write_all(&encoded)?;
    gz.finish()?;

    let mut reader = File::open(out_path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn prepare_safe_restore_root(restore_root: &Path) -> Result<PathBuf> {
    match fs::symlink_metadata(restore_root) {
        Ok(meta) => {
            ensure!(
                !meta.file_type().is_symlink(),
                "Refusing to restore session artifacts into symlinked root: {}",
                restore_root.display()
            );
            ensure!(
                meta.is_dir(),
                "Restore root exists and is not a directory: {}",
                restore_root.display()
            );
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut existing = restore_root;
            let mut missing: Vec<std::ffi::OsString> = Vec::new();
            loop {
                match fs::symlink_metadata(existing) {
                    Ok(meta) => {
                        ensure!(
                            !meta.file_type().is_symlink(),
                            "Refusing to restore session artifacts beneath symlinked ancestor: {}",
                            existing.display()
                        );
                        ensure!(
                            meta.is_dir(),
                            "Restore ancestor exists and is not a directory: {}",
                            existing.display()
                        );
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        let name = existing.file_name().ok_or_else(|| {
                            anyhow!(
                                "Restore root has no existing parent directory: {}",
                                restore_root.display()
                            )
                        })?;
                        missing.push(name.to_os_string());
                        existing = existing.parent().ok_or_else(|| {
                            anyhow!(
                                "Restore root has no existing parent directory: {}",
                                restore_root.display()
                            )
                        })?;
                    }
                    Err(e) => {
                        return Err(e).with_context(|| {
                            format!("inspect restore ancestor {}", existing.display())
                        });
                    }
                }
            }

            let mut current = existing.to_path_buf();
            for seg in missing.into_iter().rev() {
                current.push(seg);
                fs::create_dir(&current)
                    .with_context(|| format!("create restore directory {}", current.display()))?;
                let meta = fs::symlink_metadata(&current)?;
                ensure!(
                    !meta.file_type().is_symlink() && meta.is_dir(),
                    "Restore directory became symlink or non-directory: {}",
                    current.display()
                );
            }
        }
        Err(err) => {
            return Err(err)
                .with_context(|| format!("inspect restore directory {}", restore_root.display()));
        }
    }

    let root_meta = fs::symlink_metadata(restore_root)
        .with_context(|| format!("inspect restore directory {}", restore_root.display()))?;
    ensure!(
        !root_meta.file_type().is_symlink() && root_meta.is_dir(),
        "Refusing to restore session artifacts into symlinked or non-directory root: {}",
        restore_root.display()
    );
    crate::paths::canonicalize(restore_root)
        .with_context(|| format!("canonicalize restore directory {}", restore_root.display()))
}

fn write_new_artifact_file(target: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .custom_flags(libc::O_NOFOLLOW)
            .mode(0o600)
            .open(target)
            .with_context(|| {
                format!(
                    "Refusing to overwrite existing file, symlink, or hardlink during artifact restore: {}",
                    target.display()
                )
            })?;
        file.write_all(bytes)?;
        file.flush()?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = fs::symlink_metadata(target) {
            bail!(
                "Refusing to overwrite existing {} during artifact restore: {}",
                if meta.file_type().is_symlink() {
                    "symlink"
                } else {
                    "file"
                },
                target.display()
            );
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)
            .with_context(|| {
                format!(
                    "Refusing to overwrite existing file during artifact restore: {}",
                    target.display()
                )
            })?;
        file.write_all(bytes)?;
        file.flush()?;
        Ok(())
    }
}

/// Validate a gzip-compressed [`SessionArtifactPackage`] archive in full
/// (size bounds, schema version, safe relative paths, case-collision check,
/// per-entry SHA-256 content digests, and strict equality against an optional
/// declared [`SessionArtifactsManifest`]) WITHOUT mutating the filesystem.
///
/// Callers MUST invoke this before mutating a destination workspace so malformed
/// or tampered artifact archives fail atomically before any workspace changes.
pub fn validate_session_artifacts_archive(
    archive_path: &Path,
    expected_manifest: Option<&SessionArtifactsManifest>,
) -> Result<SessionArtifactPackage> {
    let file = File::open(archive_path)
        .with_context(|| format!("open session artifact archive {}", archive_path.display()))?;
    let gz = GzDecoder::new(file);
    // Bound decompressed bytes before deserializing to prevent gzip bombs.
    let mut bounded = gz.take(MAX_SESSION_ARTIFACTS_BYTES.saturating_add(1024 * 1024));
    let mut raw = Vec::new();
    bounded.read_to_end(&mut raw)?;
    ensure!(
        (raw.len() as u64) <= MAX_SESSION_ARTIFACTS_BYTES.saturating_add(512 * 1024),
        "Session artifact archive exceeds maximum uncompressed budget."
    );

    let package: SessionArtifactPackage =
        serde_json::from_slice(&raw).context("parse session artifact archive")?;
    ensure!(
        package.manifest.version == SESSION_ARTIFACTS_VERSION,
        "Unsupported session artifact archive version: {}",
        package.manifest.version
    );
    ensure!(
        package.items.len() <= MAX_SESSION_ARTIFACT_ENTRIES,
        "Session artifact archive exceeds maximum entry count."
    );
    ensure!(
        package.manifest.entries.len() == package.items.len(),
        "Session artifact archive manifest entry count does not match packaged items."
    );

    let mut seen_rel: BTreeSet<String> = BTreeSet::new();
    let mut seen_dirs: BTreeSet<String> = BTreeSet::new();
    let mut total_bytes = 0u64;
    for (idx, item) in package.items.iter().enumerate() {
        let rel = validate_safe_artifact_rel_path(&item.entry.relative_path)?;
        let rel_lower = rel.to_ascii_lowercase();
        ensure!(
            seen_rel.insert(rel_lower.clone()),
            "Duplicate or case-colliding session artifact path: {rel}"
        );
        // Reject file-vs-directory path conflicts (e.g. `a` alongside `a/b`)
        // before any workspace mutation occurs.
        ensure!(
            !seen_dirs.contains(&rel_lower),
            "Session artifact path conflicts with an existing directory path: {rel}"
        );
        let mut prefix = String::new();
        let parts: Vec<&str> = rel_lower.split('/').collect();
        for dir_part in &parts[..parts.len().saturating_sub(1)] {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(dir_part);
            ensure!(
                !seen_rel.contains(&prefix),
                "Session artifact directory prefix conflicts with an existing file path: {rel}"
            );
            seen_dirs.insert(prefix.clone());
        }
        ensure!(
            package.manifest.entries[idx] == item.entry,
            "Session artifact archive manifest entry mismatch at index {idx}."
        );
        let actual_digest = sha256_hex(item.content.as_bytes());
        ensure!(
            actual_digest.eq_ignore_ascii_case(&item.entry.entry_digest),
            "Session artifact digest mismatch for {rel}."
        );
        ensure!(
            item.content.len() as u64 == item.entry.byte_len,
            "Session artifact byte length mismatch for {rel}."
        );
        total_bytes = total_bytes.saturating_add(item.content.len() as u64);
        ensure!(
            total_bytes <= MAX_SESSION_ARTIFACTS_BYTES,
            "Session artifact archive exceeds 16 MiB size budget."
        );
    }

    if let Some(expected) = expected_manifest {
        ensure!(
            package.manifest.version == expected.version,
            "Session artifact manifest version does not match declared manifest."
        );
        ensure!(
            package.manifest.source_tree_fingerprint == expected.source_tree_fingerprint,
            "Session artifact manifest tree fingerprint does not match declared manifest."
        );
        ensure!(
            package.manifest.entries == expected.entries,
            "Session artifact archive entries do not match declared manifest."
        );
    }

    Ok(package)
}

/// Restore a gzip-compressed [`SessionArtifactPackage`] into `restore_root`,
/// enforcing zero path traversal, symlink & hardlink refusal, non-clobbering
/// exclusive creation (`O_CREAT | O_EXCL | O_NOFOLLOW` with mode `0600`), entry
/// digest verification, size bounds, and defense-in-depth secret scrubbing.
pub fn restore_session_artifacts_archive(
    archive_path: &Path,
    restore_root: &Path,
) -> Result<RestoredArtifactsReport> {
    restore_session_artifacts_archive_checked(archive_path, restore_root, None)
}

/// Validate and restore a gzip-compressed [`SessionArtifactPackage`] into
/// `restore_root`, optionally verifying strict equality with `expected_manifest`.
pub fn restore_session_artifacts_archive_checked(
    archive_path: &Path,
    restore_root: &Path,
    expected_manifest: Option<&SessionArtifactsManifest>,
) -> Result<RestoredArtifactsReport> {
    let package = validate_session_artifacts_archive(archive_path, expected_manifest)?;

    let root_canon = prepare_safe_restore_root(restore_root)?;

    let mut restored_paths = Vec::with_capacity(package.items.len());
    let mut seen_rel: BTreeSet<String> = BTreeSet::new();
    let mut total_bytes = 0u64;
    let mut total_scrubbed_secrets = 0usize;

    for item in &package.items {
        let rel = validate_safe_artifact_rel_path(&item.entry.relative_path)?;
        ensure!(
            seen_rel.insert(rel.to_ascii_lowercase()),
            "Duplicate or case-colliding session artifact path: {rel}"
        );

        let actual_digest = sha256_hex(item.content.as_bytes());
        ensure!(
            actual_digest.eq_ignore_ascii_case(&item.entry.entry_digest),
            "Session artifact digest mismatch for {rel}."
        );

        // Defense-in-depth re-scrub on restore in case an archive came from an older peer.
        let (safe_content, extra_scrubbed) = scrub_transcript_secrets(&item.content);
        total_scrubbed_secrets += item.entry.scrubbed_secret_count + extra_scrubbed;
        total_bytes = total_bytes.saturating_add(safe_content.len() as u64);
        ensure!(
            total_bytes <= MAX_SESSION_ARTIFACTS_BYTES,
            "Restored session artifacts exceed 16 MiB size budget."
        );

        let mut target = root_canon.clone();
        let segments: Vec<&str> = rel.split('/').collect();
        for dir_seg in &segments[..segments.len().saturating_sub(1)] {
            target.push(dir_seg);
            match fs::symlink_metadata(&target) {
                Ok(meta) => {
                    ensure!(
                        !meta.file_type().is_symlink() && meta.is_dir(),
                        "Refusing to traverse symlink or non-directory while restoring artifact: {}",
                        target.display()
                    );
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    fs::create_dir(&target).with_context(|| {
                        format!("create artifact directory {}", target.display())
                    })?;
                    let created_meta = fs::symlink_metadata(&target)?;
                    ensure!(
                        !created_meta.file_type().is_symlink() && created_meta.is_dir(),
                        "Artifact directory became symlink or non-directory during restore: {}",
                        target.display()
                    );
                }
                Err(err) => return Err(err.into()),
            }
        }
        if let Some(leaf) = segments.last() {
            target.push(leaf);
        }
        if let Ok(meta) = fs::symlink_metadata(&target) {
            bail!(
                "Refusing to overwrite existing {} during artifact restore: {}",
                if meta.file_type().is_symlink() {
                    "symlink"
                } else {
                    "file or hardlink"
                },
                target.display()
            );
        }

        write_new_artifact_file(&target, safe_content.as_bytes())?;
        restored_paths.push(target);
    }

    Ok(RestoredArtifactsReport {
        restored_paths,
        total_scrubbed_secrets,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubs_api_keys_tokens_and_pem_blocks_from_transcripts() {
        let raw = r#"
{"role":"user","text":"Using sk-ant-api03-abcdef1234567890ABCDEF and ghp_0123456789abcdefghij1234567890"}
{"role":"assistant","text":"Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"}
{"env":"OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop"}
-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEA1234567890
-----END RSA PRIVATE KEY-----
"#;
        let (scrubbed, count) = scrub_transcript_secrets(raw);
        assert!(count >= 5);
        assert!(!scrubbed.contains("sk-ant-api03"));
        assert!(!scrubbed.contains("ghp_0123456789"));
        assert!(!scrubbed.contains("eyJhbGciOiJIUzI1NiIs"));
        assert!(!scrubbed.contains("sk-proj-1234567890"));
        assert!(!scrubbed.contains("MIIEpAIBAAKCAQEA"));
        assert!(scrubbed.contains(REDACTED_SECRET_MARKER));
    }

    #[test]
    fn rejects_path_traversal_and_unsafe_relative_paths() {
        for bad in [
            "",
            "/etc/passwd",
            "../escape.jsonl",
            "claude-transcripts/../../evil.jsonl",
            r"claude-transcripts\evil.jsonl",
            ".git/config",
            "claude-transcripts/bad\0name.jsonl",
        ] {
            assert!(
                validate_safe_artifact_rel_path(bad).is_err(),
                "expected path '{bad}' to be rejected"
            );
        }
        assert_eq!(
            validate_safe_artifact_rel_path("claude-transcripts/session-1.jsonl").unwrap(),
            "claude-transcripts/session-1.jsonl"
        );
    }

    #[test]
    fn collects_archives_and_restores_claude_codex_and_hidden_checkpoints_safely() {
        let tmp = tempfile::tempdir().unwrap();
        let claude_path = tmp.path().join("claude-session.jsonl");
        let codex_path = tmp.path().join("rollout-2026.jsonl");
        let ckpt_path = tmp.path().join("checkpoints-tab1.json");

        fs::write(
            &claude_path,
            "{\"type\":\"user\",\"text\":\"fix auth with lin_api_secretvalue12345678\"}\n",
        )
        .unwrap();
        fs::write(&codex_path, "{\"event\":\"rollout\",\"ok\":true}\n").unwrap();
        fs::write(&ckpt_path, "{\"turns\":[{\"seq\":1}]}\n").unwrap();

        let pkg = collect_session_artifacts(&SessionArtifactSources {
            claude_transcripts: vec![claude_path],
            codex_rollouts: vec![codex_path],
            hidden_checkpoints: vec![ckpt_path],
            source_tree_fingerprint: None,
        })
        .unwrap();

        assert_eq!(pkg.manifest.entries.len(), 3);
        assert_eq!(pkg.manifest.entries[0].kind, SessionArtifactKind::ClaudeTranscript);
        assert_eq!(pkg.manifest.entries[0].scrubbed_secret_count, 1);
        assert_eq!(pkg.manifest.entries[1].kind, SessionArtifactKind::CodexRollout);
        assert_eq!(pkg.manifest.entries[2].kind, SessionArtifactKind::HiddenCheckpoint);

        let archive_path = tmp.path().join("session-artifacts.json.gz");
        let archive_digest = write_session_artifacts_archive(&pkg, &archive_path).unwrap();
        assert_eq!(archive_digest.len(), 64);

        let restore_dir = tmp.path().join("restored");
        let report = restore_session_artifacts_archive(&archive_path, &restore_dir).unwrap();
        assert_eq!(report.restored_paths.len(), 3);
        assert_eq!(report.total_scrubbed_secrets, 1);

        let restored_claude =
            fs::read_to_string(restore_dir.join("claude-transcripts/claude-session.jsonl")).unwrap();
        assert!(!restored_claude.contains("lin_api_secretvalue"));
        assert!(restored_claude.contains(REDACTED_SECRET_MARKER));

        // Tampered archive with traversal path fails closed on restore.
        let mut tampered = pkg.clone();
        tampered.items[0].entry.relative_path = "../escape.jsonl".to_string();
        let bad_archive = tmp.path().join("tampered.json.gz");
        write_session_artifacts_archive(&tampered, &bad_archive).unwrap();
        assert!(restore_session_artifacts_archive(&bad_archive, &restore_dir).is_err());
    }

    #[test]
    fn scrubs_json_sensitive_keys_without_corrupting_jsonl_or_preserving_delimiters() {
        let jsonl = concat!(
            r#"{"password":"hunter2","api_key":"short-secret","apiKey":"another-secret","token":"tok123","secret":"s3cr3t","cookie":"sid=abc","private_key":"raw-key","headers":{"Authorization":"Basic dXNlcjpwYXNz","Bearer":"raw-bearer","Accept":"application/json"},"usage":{"input_tokens":1200,"output_tokens":450,"token_count":1650}}"#,
            "\n",
            r#"{"env":"OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop","note":"DB_PASSWORD=\"my-secret-pw\""}"#,
            "\n",
            "PLAIN_SECRET=\"keep-quotes\" AND API_KEY='keep-single' AND AUTH_TOKEN=rawvalue123; ok\n",
        );

        let (scrubbed, count) = scrub_transcript_secrets(jsonl);
        assert!(count >= 12);

        let lines: Vec<&str> = scrubbed.lines().collect();
        assert_eq!(lines.len(), 3);

        // Line 1 & Line 2 MUST remain strictly valid JSON with every sensitive key redacted.
        let line1: Value = serde_json::from_str(lines[0]).expect("line 1 must remain valid JSON");
        for key in [
            "password",
            "api_key",
            "apiKey",
            "token",
            "secret",
            "cookie",
            "private_key",
        ] {
            assert!(line1[key].as_str() == Some(REDACTED_SECRET_MARKER));
        }
        assert!(line1["headers"]["Authorization"].as_str() == Some(REDACTED_SECRET_MARKER));
        assert!(line1["headers"]["Bearer"].as_str() == Some(REDACTED_SECRET_MARKER));
        assert!(line1["headers"]["Accept"].as_str() == Some("application/json"));
        // Benign usage counters must stay intact.
        assert!(line1["usage"]["input_tokens"].as_u64() == Some(1200));
        assert!(line1["usage"]["output_tokens"].as_u64() == Some(450));
        assert!(line1["usage"]["token_count"].as_u64() == Some(1650));

        let line2: Value = serde_json::from_str(lines[1]).expect("line 2 must remain valid JSON");
        assert!(line2["env"].as_str() == Some("OPENAI_API_KEY=[REDACTED:secret]"));
        assert!(line2["note"].as_str() == Some("DB_PASSWORD=\"[REDACTED:secret]\""));

        // Non-JSON line preserves surrounding quotes and trailing semicolon delimiter.
        assert!(lines[2].contains("PLAIN_SECRET=\"[REDACTED:secret]\""));
        assert!(lines[2].contains("API_KEY='[REDACTED:secret]'"));
        assert!(lines[2].contains("AUTH_TOKEN=[REDACTED:secret]; ok"));
    }

    #[cfg(unix)]
    #[test]
    fn restore_rejects_symlink_root_intermediate_symlinks_and_existing_or_hardlinked_targets() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().unwrap();
        let src_transcript = tmp.path().join("session.jsonl");
        fs::write(&src_transcript, "{\"ok\":true}\n").unwrap();

        let pkg = collect_session_artifacts(&SessionArtifactSources {
            claude_transcripts: vec![src_transcript],
            codex_rollouts: vec![],
            hidden_checkpoints: vec![],
            source_tree_fingerprint: None,
        })
        .unwrap();
        let archive_path = tmp.path().join("artifacts.json.gz");
        write_session_artifacts_archive(&pkg, &archive_path).unwrap();

        // 1. Symlinked restore root must be rejected before writing anything.
        let real_outside = tmp.path().join("outside-target");
        fs::create_dir_all(&real_outside).unwrap();
        let symlink_root = tmp.path().join("symlink-root");
        symlink(&real_outside, &symlink_root).unwrap();
        assert!(
            restore_session_artifacts_archive(&archive_path, &symlink_root).is_err(),
            "symlinked restore root must be rejected"
        );
        assert!(!real_outside.join("claude-transcripts").exists());

        // 2. Symlinked intermediate directory inside restore root must be rejected.
        let intermediate_root = tmp.path().join("intermediate-root");
        fs::create_dir_all(&intermediate_root).unwrap();
        symlink(&real_outside, intermediate_root.join("claude-transcripts")).unwrap();
        assert!(
            restore_session_artifacts_archive(&archive_path, &intermediate_root).is_err(),
            "symlinked intermediate directory must be rejected"
        );
        assert!(!real_outside.join("session.jsonl").exists());

        // 3. Hardlinked destination file must fail closed without modifying the victim file.
        let victim = tmp.path().join("victim.txt");
        fs::write(&victim, "precious original content\n").unwrap();
        let hardlink_root = tmp.path().join("hardlink-root");
        fs::create_dir_all(hardlink_root.join("claude-transcripts")).unwrap();
        fs::hard_link(
            &victim,
            hardlink_root.join("claude-transcripts/session.jsonl"),
        )
        .unwrap();
        assert!(
            restore_session_artifacts_archive(&archive_path, &hardlink_root).is_err(),
            "hardlinked destination file must fail closed"
        );
        assert_eq!(
            fs::read_to_string(&victim).unwrap(),
            "precious original content\n"
        );
    }

    #[test]
    fn scrubs_embedded_json_secrets_inside_string_leaves_and_verifies_full_manifest() {
        let embedded = concat!(
            r#"{"role":"tool","text":"{\"password\":\"hunter2\",\"api_key\":\"my-nested-key\"}"}"#,
            "\n",
            r#"{"role":"tool","text":"stdout: {\"password\":\"inline-pw\",\"token\":\"inline-tok\"}"}"#,
            "\n",
        );
        let (scrubbed, count) = scrub_transcript_secrets(embedded);
        assert!(count >= 4);
        assert!(!scrubbed.contains("hunter2"));
        assert!(!scrubbed.contains("my-nested-key"));
        assert!(!scrubbed.contains("inline-pw"));
        assert!(!scrubbed.contains("inline-tok"));
        for line in scrubbed.lines() {
            assert!(serde_json::from_str::<Value>(line).is_ok());
        }

        // Manifest verification must reject altered entry digests/paths even with identical entry count.
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("s.jsonl");
        fs::write(&src, "{\"ok\":true}\n").unwrap();
        let pkg = collect_session_artifacts(&SessionArtifactSources {
            claude_transcripts: vec![src],
            codex_rollouts: vec![],
            hidden_checkpoints: vec![],
            source_tree_fingerprint: None,
        })
        .unwrap();
        let archive_path = tmp.path().join("ok.json.gz");
        write_session_artifacts_archive(&pkg, &archive_path).unwrap();
        assert!(validate_session_artifacts_archive(&archive_path, Some(&pkg.manifest)).is_ok());

        let mut wrong_manifest = pkg.manifest.clone();
        wrong_manifest.entries[0].entry_digest = "0".repeat(64);
        assert!(validate_session_artifacts_archive(&archive_path, Some(&wrong_manifest)).is_err());
    }

    #[test]
    fn redacts_spoofed_redacted_prefix_assignments_without_double_brackets_on_unquoted_keys() {
        // 1. Unquoted token assignment already scrubbed by token_secret_patterns must not double-close `]]`.
        let (unquoted_scrubbed, unquoted_count) =
            scrub_transcript_secrets("OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop");
        assert!(unquoted_count == 1);
        assert!(unquoted_scrubbed == "OPENAI_API_KEY=[REDACTED:secret]");
        assert!(!unquoted_scrubbed.contains("]]"));
        assert!(!unquoted_scrubbed.contains("sk-proj-"));

        // 2. Quoted values starting with a spoofed `[REDACTED:...]` prefix must NEVER bypass redaction.
        let (spoofed_fake, fake_count) =
            scrub_transcript_secrets(r#"PASSWORD="[REDACTED:fake] super-real-secret""#);
        assert!(fake_count == 1);
        assert!(spoofed_fake == r#"PASSWORD="[REDACTED:secret]""#);
        assert!(!spoofed_fake.contains("super-real-secret"));

        // 3. Even a quoted value starting with the exact marker followed by trailing secret text must be scrubbed.
        let (spoofed_exact_prefix, exact_prefix_count) =
            scrub_transcript_secrets(r#"PASSWORD="[REDACTED:secret] trailing-real-secret""#);
        assert!(exact_prefix_count == 1);
        assert!(spoofed_exact_prefix == r#"PASSWORD="[REDACTED:secret]""#);
        assert!(!spoofed_exact_prefix.contains("trailing-real-secret"));

        // 4. An already-exact redacted quoted assignment remains idempotent (0 extra replacements).
        let (already_redacted, already_count) =
            scrub_transcript_secrets(r#"PASSWORD="[REDACTED:secret]""#);
        assert!(already_count == 0);
        assert!(already_redacted == r#"PASSWORD="[REDACTED:secret]""#);

        // 5. Unquoted spoofed `[REDACTED:secret]` or `[REDACTED:fake]` prefix followed by secret text MUST be scrubbed.
        let (unquoted_spoof, unquoted_spoof_count) =
            scrub_transcript_secrets("PASSWORD=[REDACTED:secret]actual-secret");
        assert!(unquoted_spoof_count == 1);
        assert!(unquoted_spoof == "PASSWORD=[REDACTED:secret]");
        assert!(!unquoted_spoof.contains("actual-secret"));

        let (unquoted_fake_spoof, unquoted_fake_count) =
            scrub_transcript_secrets("PASSWORD=[REDACTED:fake]actual-secret");
        assert!(unquoted_fake_count == 1);
        assert!(unquoted_fake_spoof == "PASSWORD=[REDACTED:secret]");
        assert!(!unquoted_fake_spoof.contains("actual-secret"));

        let (unquoted_double_bracket_spoof, double_bracket_count) =
            scrub_transcript_secrets("PASSWORD=[REDACTED:secret]]actual-secret");
        assert!(double_bracket_count == 1);
        assert!(unquoted_double_bracket_spoof == "PASSWORD=[REDACTED:secret]");
        assert!(!unquoted_double_bracket_spoof.contains("actual-secret"));

        // 6. Outer bracketed log wrapper stays intact around already-redacted and newly-redacted unquoted assignments.
        let (bracketed_already, bracketed_already_count) =
            scrub_transcript_secrets("[PASSWORD=[REDACTED:secret]]");
        assert!(bracketed_already_count == 0);
        assert!(bracketed_already == "[PASSWORD=[REDACTED:secret]]");

        let (nested_bracketed_already, nested_bracketed_count) =
            scrub_transcript_secrets("[[PASSWORD=[REDACTED:secret]]]");
        assert!(nested_bracketed_count == 0);
        assert!(nested_bracketed_already == "[[PASSWORD=[REDACTED:secret]]]");

        let (bracketed_raw, bracketed_raw_count) =
            scrub_transcript_secrets("[AUTH_TOKEN=rawvalue123]");
        assert!(bracketed_raw_count == 1);
        assert!(bracketed_raw == "[AUTH_TOKEN=[REDACTED:secret]]");
    }
}
