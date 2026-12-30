//! GitHub-verified commits via the GraphQL `createCommitOnBranch` mutation.
//!
//! Cloud workspaces and unattended runs can publish commits signed by GitHub's
//! web-flow key without provisioning GPG or SSH signing keys into ephemeral
//! sandboxes. Changes are computed locally from Git, checked against path,
//! file-type, binary, and size guards, and submitted as an atomic fast-forward
//! mutation pinned to `expectedHeadOid`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;
use zeroize::Zeroizing;

/// Default per-file raw byte limit before base64 encoding (10 MiB).
pub const DEFAULT_MAX_FILE_BYTES: usize = 10 * 1024 * 1024;
/// Default combined raw byte limit across all additions in a single commit (25 MiB).
pub const DEFAULT_MAX_TOTAL_BYTES: usize = 25 * 1024 * 1024;
/// Default maximum total changed files (additions + deletions) in one commit.
pub const DEFAULT_MAX_FILES: usize = 500;
/// Default per-file raw byte limit for binary blobs when binary files are allowed (2 MiB).
pub const DEFAULT_MAX_BINARY_FILE_BYTES: usize = 2 * 1024 * 1024;
/// Number of leading bytes scanned for a NUL byte to match Git's binary heuristic.
const BINARY_SNIFF_LEN: usize = 8000;

/// GraphQL mutation that creates a GitHub-signed commit on an existing branch.
pub const CREATE_COMMIT_ON_BRANCH_MUTATION: &str = "\
mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) { \
  createCommitOnBranch(input: $input) { \
    commit { \
      oid \
      url \
    } \
  } \
}";

/// Opt-in push options for unattended and cloud workflows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PushOptions {
    /// Publish commits through GitHub's GraphQL `createCommitOnBranch` API so
    /// GitHub signs and verifies them without local GPG or SSH keys.
    /// Defaults to `false` for safe incremental rollout.
    pub sign_via_github_api: bool,
}

/// Safety and payload-size limits enforced before building a GraphQL commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommitLimits {
    pub max_file_bytes: usize,
    pub max_total_bytes: usize,
    pub max_files: usize,
    pub reject_binary: bool,
    pub max_binary_file_bytes: Option<usize>,
}

impl Default for CommitLimits {
    fn default() -> Self {
        Self {
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_total_bytes: DEFAULT_MAX_TOTAL_BYTES,
            max_files: DEFAULT_MAX_FILES,
            reject_binary: false,
            max_binary_file_bytes: Some(DEFAULT_MAX_BINARY_FILE_BYTES),
        }
    }
}

/// Where changed file contents are read from when computing `FileChanges`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitSource {
    /// Diff `expected_head_oid` against a specific Git commit or ref.
    Commit(String),
    /// Diff `expected_head_oid` against the current working tree (tracked changes
    /// plus untracked non-ignored files).
    WorkingTree,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitMessage {
    pub headline: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

impl CommitMessage {
    /// Split a standard Git commit message into a required headline and optional body.
    pub fn from_full_message(raw: &str) -> Result<Self, ApiCommitError> {
        let mut lines = raw.lines();
        let headline = lines
            .next()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .ok_or_else(|| ApiCommitError::InvalidInput("Commit message headline must not be empty.".into()))?
            .to_string();
        let rest: String = lines.collect::<Vec<_>>().join("\n");
        let trimmed_body = rest.trim_start_matches(['\r', '\n']).trim_end();
        let body = (!trimmed_body.is_empty()).then(|| trimmed_body.to_string());
        Ok(Self { headline, body })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAddition {
    pub path: String,
    /// Standard base64-encoded file contents for GitHub's `Base64String`.
    pub contents: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDeletion {
    pub path: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChanges {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additions: Vec<FileAddition>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deletions: Vec<FileDeletion>,
}

impl FileChanges {
    pub fn is_empty(&self) -> bool {
        self.additions.is_empty() && self.deletions.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedCommitRequest {
    pub host: String,
    pub repository: String,
    pub branch: String,
    pub expected_head_oid: String,
    pub message: CommitMessage,
    pub file_changes: FileChanges,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedCommit {
    pub oid: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphqlRequest {
    pub host: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportFailure {
    pub status: Option<u16>,
    pub message: String,
}

/// Transport abstraction so GraphQL commit publishing can execute via `gh`,
/// direct HTTP, or deterministic test transports without spawning subprocesses.
pub trait GraphqlTransport {
    fn execute(&self, request: &GraphqlRequest) -> Result<Value, TransportFailure>;
}

/// Production transport executing `gh api graphql --hostname <host> --input -`
/// with stdin JSON so large base64 blobs never hit CLI argument limits or leak
/// into process listings.
pub struct GhCliTransport {
    pub cwd: PathBuf,
}

impl GhCliTransport {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        Self { cwd: cwd.into() }
    }
}

impl GraphqlTransport for GhCliTransport {
    fn execute(&self, request: &GraphqlRequest) -> Result<Value, TransportFailure> {
        let mut command = super::gh().map_err(|error| TransportFailure {
            status: None,
            message: redact_secrets(&format!("{error:#}")),
        })?;
        command
            .current_dir(&self.cwd)
            .args(["api", "graphql", "--hostname", &request.host, "--input", "-"]);
        let payload_bytes = serde_json::to_vec(&request.payload).map_err(|error| TransportFailure {
            status: None,
            message: redact_secrets(&format!("Could not serialize GraphQL request: {error}")),
        })?;
        let out = crate::github_process::output_admitted(
            command,
            super::GH_TIMEOUT,
            Some(payload_bytes),
            crate::github_process::ticket(),
        )
        .map_err(|error| TransportFailure {
            status: None,
            message: redact_secrets(&format!("{error:#}")),
        })?;
        let stdout_text = String::from_utf8_lossy(&out.stdout);
        let stderr_text = String::from_utf8_lossy(&out.stderr);
        if !out.status.success() {
            // `gh api graphql` prints GraphQL JSON errors to stdout and exits 1;
            // return structured errors when present so callers get exact classification.
            if let Ok(parsed) = serde_json::from_str::<Value>(stdout_text.trim()) {
                if parsed["errors"].as_array().is_some_and(|errors| !errors.is_empty()) {
                    return Ok(parsed);
                }
            }
            let raw = if stderr_text.trim().is_empty() {
                stdout_text.trim()
            } else {
                stderr_text.trim()
            };
            let redacted = redact_secrets(raw);
            return Err(TransportFailure {
                status: extract_http_status(&redacted),
                message: if redacted.is_empty() {
                    "gh api graphql failed".into()
                } else {
                    redacted
                },
            });
        }
        serde_json::from_str::<Value>(stdout_text.trim()).map_err(|error| TransportFailure {
            status: None,
            message: redact_secrets(&format!("GitHub returned invalid GraphQL JSON: {error}")),
        })
    }
}

/// Direct HTTPS transport for environments that already hold a GitHub token in
/// memory (kept zeroized and never written into logs or errors).
pub struct HttpGraphqlTransport {
    token: Zeroizing<String>,
    endpoint_override: Option<String>,
}

impl std::fmt::Debug for HttpGraphqlTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpGraphqlTransport")
            .field("token", &"[REDACTED]")
            .field("endpoint_override", &self.endpoint_override)
            .finish()
    }
}

impl HttpGraphqlTransport {
    pub fn new(token: impl Into<String>) -> Self {
        Self {
            token: Zeroizing::new(token.into()),
            endpoint_override: None,
        }
    }

    pub fn with_endpoint(mut self, endpoint: impl Into<String>) -> Self {
        self.endpoint_override = Some(endpoint.into());
        self
    }

    fn endpoint_for(&self, host: &str) -> String {
        if let Some(override_url) = &self.endpoint_override {
            return override_url.clone();
        }
        if host.eq_ignore_ascii_case("github.com") {
            "https://api.github.com/graphql".into()
        } else {
            format!("https://{host}/api/graphql")
        }
    }

    fn scrub(&self, text: &str) -> String {
        let step1 = if !self.token.is_empty() && text.contains(self.token.as_str()) {
            text.replace(self.token.as_str(), "[REDACTED]")
        } else {
            text.to_string()
        };
        redact_secrets(&step1)
    }
}

impl GraphqlTransport for HttpGraphqlTransport {
    fn execute(&self, request: &GraphqlRequest) -> Result<Value, TransportFailure> {
        let url = self.endpoint_for(&request.host);
        let agent = crate::data_privacy::http_agent().timeout(super::GH_TIMEOUT).build();
        let response = agent
            .post(&url)
            .set("Authorization", &format!("Bearer {}", self.token.as_str()))
            .set("Accept", "application/vnd.github+json")
            .set("X-GitHub-Api-Version", "2022-11-28")
            .set("User-Agent", "TerminalX")
            .send_json(request.payload.clone());
        match response {
            Ok(resp) => resp.into_json::<Value>().map_err(|error| TransportFailure {
                status: None,
                message: self.scrub(&format!("GitHub returned invalid GraphQL JSON: {error}")),
            }),
            Err(ureq::Error::Status(code, resp)) => {
                let body = resp.into_string().unwrap_or_default();
                if let Ok(parsed) = serde_json::from_str::<Value>(body.trim()) {
                    if parsed["errors"].as_array().is_some_and(|errors| !errors.is_empty()) {
                        return Ok(parsed);
                    }
                }
                let detail = self.scrub(body.trim());
                Err(TransportFailure {
                    status: Some(code),
                    message: if detail.is_empty() {
                        format!("HTTP {code}")
                    } else {
                        detail
                    },
                })
            }
            Err(error) => Err(TransportFailure {
                status: None,
                message: self.scrub(&error.to_string()),
            }),
        }
    }
}

#[derive(Debug, Error)]
pub enum ApiCommitError {
    #[error("{0}")]
    InvalidInput(String),
    #[error("Refused unsafe path {path:?}: {reason}.")]
    UnsafePath { path: String, reason: String },
    #[error("Cannot publish {kind} at {path:?} via GitHub commit API. Use standard git push for non-regular entries.")]
    UnsupportedFileType { path: String, kind: String },
    #[error("File {path:?} is too large for GitHub commit API ({size} bytes exceeds limit of {limit} bytes).")]
    FileTooLarge { path: String, size: u64, limit: usize },
    #[error("Commit payload is too large for GitHub commit API ({total} bytes exceeds limit of {limit} bytes).")]
    TotalSizeExceeded { total: usize, limit: usize },
    #[error("Commit touches {count} files, which exceeds the GitHub commit API limit of {limit} files.")]
    TooManyFiles { count: usize, limit: usize },
    #[error("Binary file {path:?} is disallowed by the configured GitHub commit API policy.")]
    BinaryFileDisallowed { path: String },
    #[error("No file changes were found to publish.")]
    NoChanges,
    #[error("Branch head no longer matches expected commit {expected_head_oid}. Fetch and rebase or merge the latest remote commits instead of force-pushing. ({detail})")]
    NonFastForward { expected_head_oid: String, detail: String },
    #[error("GitHub rejected authentication or permissions for creating a verified commit. Ensure your token or GitHub App installation grants Contents: write access. ({detail})")]
    Unauthorized { detail: String },
    #[error("The target repository or branch was not found on GitHub. Ensure the branch exists on the remote before publishing an API-signed commit. ({detail})")]
    NotFound { detail: String },
    #[error("GitHub GraphQL error while creating commit: {detail}")]
    GraphqlError { detail: String },
    #[error("Could not reach GitHub GraphQL API: {detail}")]
    TransportError { detail: String },
    #[error("Git command failed while preparing verified commit: {detail}")]
    GitError { detail: String },
}

static RE_GITHUB_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+)\b").unwrap()
});
static RE_AUTH_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(authorization\s*[:=]\s*(?:bearer|token|basic)\s+)\S+").unwrap()
});
static RE_BEARER_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]{12,}").unwrap()
});
static RE_URL_CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(https?://[^/\s:@]+:)[^@\s/]+(@)").unwrap()
});
static RE_HTTP_STATUS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bHTTP\s+(\d{3})\b").unwrap()
});

/// Scrub any active PAT, environment GitHub token, and common credential
/// formats so no token or secret can ever leak into error messages or logs.
pub fn redact_secrets(text: &str) -> String {
    let mut scrubbed = crate::github_pat::redact(text);
    for env_key in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Ok(secret) = std::env::var(env_key) {
            let secret = secret.trim();
            if secret.len() >= 8 && scrubbed.contains(secret) {
                scrubbed = scrubbed.replace(secret, "[REDACTED]");
            }
        }
    }
    let scrubbed = RE_AUTH_HEADER.replace_all(&scrubbed, "${1}[REDACTED]");
    let scrubbed = RE_BEARER_TOKEN.replace_all(&scrubbed, "${1}[REDACTED]");
    let scrubbed = RE_URL_CREDENTIAL.replace_all(&scrubbed, "${1}[REDACTED]${2}");
    RE_GITHUB_TOKEN.replace_all(&scrubbed, "[REDACTED]").into_owned()
}

fn extract_http_status(text: &str) -> Option<u16> {
    RE_HTTP_STATUS
        .captures(text)
        .and_then(|caps| caps.get(1))
        .and_then(|digits| digits.as_str().parse::<u16>().ok())
}

fn validate_oid(label: &str, oid: &str) -> Result<String, ApiCommitError> {
    let trimmed = oid.trim();
    if trimmed.len() != 40 || !trimmed.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiCommitError::InvalidInput(format!(
            "{label} must be a 40-character hexadecimal Git commit SHA."
        )));
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn validate_git_ref(label: &str, reference: &str) -> Result<String, ApiCommitError> {
    let trimmed = reference.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(ApiCommitError::InvalidInput(format!(
            "{label} is not a valid Git ref."
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_host(host: &str) -> Result<String, ApiCommitError> {
    let trimmed = host.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains('/')
        || trimmed.contains('@')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(ApiCommitError::InvalidInput("Invalid GitHub hostname.".into()));
    }
    let parsed = url::Url::parse(&format!("https://{trimmed}"))
        .map_err(|_| ApiCommitError::InvalidInput("Invalid GitHub hostname.".into()))?;
    if parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiCommitError::InvalidInput("Invalid GitHub hostname.".into()));
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn normalize_branch(branch: &str) -> Result<String, ApiCommitError> {
    let trimmed = branch.trim();
    let stripped = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
    if stripped.is_empty()
        || stripped.starts_with('-')
        || stripped.starts_with('/')
        || stripped.ends_with('/')
        || stripped.contains("..")
        || stripped.contains("//")
        || stripped.contains('\\')
        || stripped.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(ApiCommitError::InvalidInput(format!(
            "Invalid GitHub branch name {branch:?}."
        )));
    }
    Ok(stripped.to_string())
}

/// Validate that a repository-relative path cannot traverse outside the tree
/// or target `.git` metadata.
pub fn validate_repo_path(path: &str) -> Result<(), ApiCommitError> {
    let reject = |reason: &str| ApiCommitError::UnsafePath {
        path: path.to_string(),
        reason: reason.to_string(),
    };
    if path.is_empty() {
        return Err(reject("path must not be empty"));
    }
    if path.bytes().any(|byte| byte == 0 || byte < 0x20 || byte == 0x7f) {
        return Err(reject("path contains control characters or NUL bytes"));
    }
    if path.starts_with('/') || path.starts_with('\\') {
        return Err(reject("path must be relative to the repository root"));
    }
    if path.contains('\\') {
        return Err(reject("path must use forward slashes only"));
    }
    if path.as_bytes().get(1) == Some(&b':') {
        return Err(reject("path must not include a drive prefix"));
    }
    for segment in path.split('/') {
        if segment.is_empty() {
            return Err(reject("path contains an empty segment or trailing slash"));
        }
        if segment == "." || segment == ".." {
            return Err(reject("path traversal segments are not allowed"));
        }
        if segment.eq_ignore_ascii_case(".git") {
            return Err(reject("writes inside .git metadata are not allowed"));
        }
    }
    Ok(())
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    let end = bytes.len().min(BINARY_SNIFF_LEN);
    bytes[..end].contains(&0)
}

fn git_inspect_bytes(cwd: &Path, args: &[&str]) -> Result<Vec<u8>, ApiCommitError> {
    let out = crate::git::inspect_output(cwd, args).map_err(|error| ApiCommitError::GitError {
        detail: redact_secrets(&format!("{error:#}")),
    })?;
    if !out.status.success() {
        let stderr = redact_secrets(String::from_utf8_lossy(&out.stderr).trim());
        return Err(ApiCommitError::GitError {
            detail: if stderr.is_empty() {
                format!("git {} failed", args.first().copied().unwrap_or_default())
            } else {
                stderr
            },
        });
    }
    Ok(out.stdout)
}

fn decode_git_path(raw: &[u8]) -> Result<String, ApiCommitError> {
    let text = std::str::from_utf8(raw).map_err(|_| ApiCommitError::UnsafePath {
        path: String::from_utf8_lossy(raw).into_owned(),
        reason: "path is not valid UTF-8".into(),
    })?;
    validate_repo_path(text)?;
    Ok(text.to_string())
}

fn parse_name_status_z(
    raw: &[u8],
    additions: &mut BTreeSet<String>,
    deletions: &mut BTreeSet<String>,
) -> Result<(), ApiCommitError> {
    let mut tokens = raw.split(|byte| *byte == 0);
    while let Some(status_bytes) = tokens.next() {
        if status_bytes.is_empty() {
            continue;
        }
        let status = std::str::from_utf8(status_bytes).map_err(|_| ApiCommitError::GitError {
            detail: "git diff --name-status emitted non-UTF-8 status".into(),
        })?;
        let kind = status.as_bytes().first().copied().unwrap_or_default();
        match kind {
            b'A' | b'M' | b'T' => {
                let path = decode_git_path(tokens.next().ok_or_else(|| ApiCommitError::GitError {
                    detail: "git diff --name-status omitted a changed file path".into(),
                })?)?;
                additions.insert(path);
            }
            b'D' => {
                let path = decode_git_path(tokens.next().ok_or_else(|| ApiCommitError::GitError {
                    detail: "git diff --name-status omitted a deleted file path".into(),
                })?)?;
                deletions.insert(path);
            }
            b'R' => {
                let old_path = decode_git_path(tokens.next().ok_or_else(|| ApiCommitError::GitError {
                    detail: "git diff --name-status omitted the source path of a rename".into(),
                })?)?;
                let new_path = decode_git_path(tokens.next().ok_or_else(|| ApiCommitError::GitError {
                    detail: "git diff --name-status omitted the destination path of a rename".into(),
                })?)?;
                deletions.insert(old_path);
                additions.insert(new_path);
            }
            b'C' => {
                let _src_path = decode_git_path(tokens.next().ok_or_else(|| ApiCommitError::GitError {
                    detail: "git diff --name-status omitted the source path of a copy".into(),
                })?)?;
                let dst_path = decode_git_path(tokens.next().ok_or_else(|| ApiCommitError::GitError {
                    detail: "git diff --name-status omitted the destination path of a copy".into(),
                })?)?;
                additions.insert(dst_path);
            }
            b'U' => {
                return Err(ApiCommitError::InvalidInput(
                    "Resolve unmerged conflict entries before publishing a verified commit.".into(),
                ));
            }
            _ => {
                return Err(ApiCommitError::GitError {
                    detail: format!("Unsupported git diff status {status:?}."),
                });
            }
        }
    }
    Ok(())
}

fn read_commit_blob(
    cwd: &Path,
    target_ref: &str,
    path: &str,
    limits: &CommitLimits,
) -> Result<Vec<u8>, ApiCommitError> {
    let listing = git_inspect_bytes(cwd, &["ls-tree", "-l", "-z", target_ref, "--", path])?;
    let entry = listing
        .split(|byte| *byte == 0)
        .find(|slice| !slice.is_empty())
        .ok_or_else(|| ApiCommitError::GitError {
            detail: format!("Path {path:?} was not found in target commit {target_ref}."),
        })?;
    let entry_str = std::str::from_utf8(entry).map_err(|_| ApiCommitError::GitError {
        detail: format!("git ls-tree returned non-UTF-8 metadata for {path:?}."),
    })?;
    let (meta_part, _) = entry_str.split_once('\t').ok_or_else(|| ApiCommitError::GitError {
        detail: format!("Unexpected git ls-tree output for {path:?}."),
    })?;
    let parts: Vec<&str> = meta_part.split_whitespace().collect();
    if parts.len() < 4 {
        return Err(ApiCommitError::GitError {
            detail: format!("Incomplete git ls-tree metadata for {path:?}."),
        });
    }
    let (mode, obj_type, blob_oid, size_str) = (parts[0], parts[1], parts[2], parts[3]);
    match mode {
        "120000" => {
            return Err(ApiCommitError::UnsupportedFileType {
                path: path.to_string(),
                kind: "symlink".into(),
            });
        }
        "160000" => {
            return Err(ApiCommitError::UnsupportedFileType {
                path: path.to_string(),
                kind: "submodule".into(),
            });
        }
        "100644" | "100755" if obj_type == "blob" => {}
        _ => {
            return Err(ApiCommitError::UnsupportedFileType {
                path: path.to_string(),
                kind: format!("git {obj_type} (mode {mode})"),
            });
        }
    }
    let declared_size = size_str.parse::<u64>().map_err(|_| ApiCommitError::GitError {
        detail: format!("Could not parse blob size for {path:?}."),
    })?;
    if declared_size > limits.max_file_bytes as u64 {
        return Err(ApiCommitError::FileTooLarge {
            path: path.to_string(),
            size: declared_size,
            limit: limits.max_file_bytes,
        });
    }
    let bytes = git_inspect_bytes(cwd, &["cat-file", "blob", blob_oid])?;
    enforce_blob_guards(path, &bytes, limits)?;
    Ok(bytes)
}

fn read_working_tree_file(
    cwd: &Path,
    path: &str,
    limits: &CommitLimits,
) -> Result<Vec<u8>, ApiCommitError> {
    // Walk every component from the repository root with `symlink_metadata` so
    // neither a symlinked parent directory nor a symlinked file can escape the tree.
    let mut cursor = cwd.to_path_buf();
    let segments: Vec<&str> = path.split('/').collect();
    for (index, segment) in segments.iter().enumerate() {
        cursor.push(segment);
        let meta = fs::symlink_metadata(&cursor).map_err(|error| ApiCommitError::GitError {
            detail: redact_secrets(&format!("Could not inspect {path:?}: {error}")),
        })?;
        let file_type = meta.file_type();
        if file_type.is_symlink() {
            return Err(ApiCommitError::UnsupportedFileType {
                path: path.to_string(),
                kind: "symlink".into(),
            });
        }
        let is_last = index + 1 == segments.len();
        if is_last {
            if !file_type.is_file() {
                let kind = if file_type.is_dir() { "directory or submodule" } else { "special file" };
                return Err(ApiCommitError::UnsupportedFileType {
                    path: path.to_string(),
                    kind: kind.into(),
                });
            }
            if meta.len() > limits.max_file_bytes as u64 {
                return Err(ApiCommitError::FileTooLarge {
                    path: path.to_string(),
                    size: meta.len(),
                    limit: limits.max_file_bytes,
                });
            }
        } else if !file_type.is_dir() {
            return Err(ApiCommitError::UnsupportedFileType {
                path: path.to_string(),
                kind: "non-directory parent".into(),
            });
        }
    }
    let bytes = fs::read(&cursor).map_err(|error| ApiCommitError::GitError {
        detail: redact_secrets(&format!("Could not read {path:?}: {error}")),
    })?;
    enforce_blob_guards(path, &bytes, limits)?;
    Ok(bytes)
}

fn enforce_blob_guards(path: &str, bytes: &[u8], limits: &CommitLimits) -> Result<(), ApiCommitError> {
    if bytes.len() > limits.max_file_bytes {
        return Err(ApiCommitError::FileTooLarge {
            path: path.to_string(),
            size: bytes.len() as u64,
            limit: limits.max_file_bytes,
        });
    }
    if is_binary_bytes(bytes) {
        if limits.reject_binary {
            return Err(ApiCommitError::BinaryFileDisallowed {
                path: path.to_string(),
            });
        }
        if let Some(binary_limit) = limits.max_binary_file_bytes {
            let effective = binary_limit.min(limits.max_file_bytes);
            if bytes.len() > effective {
                return Err(ApiCommitError::FileTooLarge {
                    path: path.to_string(),
                    size: bytes.len() as u64,
                    limit: effective,
                });
            }
        }
    }
    Ok(())
}

/// Compute base64-encoded file additions and file deletions between
/// `expected_head_oid` and either a commit/ref or the working tree.
pub fn collect_file_changes(
    cwd: &Path,
    expected_head_oid: &str,
    source: &CommitSource,
    limits: &CommitLimits,
) -> Result<FileChanges, ApiCommitError> {
    let base_oid = validate_oid("expected_head_oid", expected_head_oid)?;
    let mut add_paths = BTreeSet::new();
    let mut delete_paths = BTreeSet::new();

    match source {
        CommitSource::Commit(target) => {
            let target_ref = validate_git_ref("target commit", target)?;
            let diff_out = git_inspect_bytes(
                cwd,
                &["diff", "--name-status", "-z", "-M", &base_oid, &target_ref, "--"],
            )?;
            parse_name_status_z(&diff_out, &mut add_paths, &mut delete_paths)?;
        }
        CommitSource::WorkingTree => {
            let diff_out = git_inspect_bytes(
                cwd,
                &["diff", "--name-status", "-z", "-M", &base_oid, "--"],
            )?;
            parse_name_status_z(&diff_out, &mut add_paths, &mut delete_paths)?;

            let untracked_out = git_inspect_bytes(
                cwd,
                &["ls-files", "--others", "--exclude-standard", "-z"],
            )?;
            for raw_path in untracked_out.split(|byte| *byte == 0).filter(|slice| !slice.is_empty()) {
                let path = decode_git_path(raw_path)?;
                add_paths.insert(path);
            }
        }
    }

    // If a file was renamed away and a new file was created at the old path,
    // keep it only in `additions` because GitHub rejects overlapping paths.
    for path in &add_paths {
        delete_paths.remove(path);
    }

    let total_files = add_paths.len() + delete_paths.len();
    if total_files == 0 {
        return Err(ApiCommitError::NoChanges);
    }
    if total_files > limits.max_files {
        return Err(ApiCommitError::TooManyFiles {
            count: total_files,
            limit: limits.max_files,
        });
    }

    let mut total_bytes: usize = 0;
    let mut additions = Vec::with_capacity(add_paths.len());
    for path in add_paths {
        let bytes = match source {
            CommitSource::Commit(target) => {
                let target_ref = validate_git_ref("target commit", target)?;
                read_commit_blob(cwd, &target_ref, &path, limits)?
            }
            CommitSource::WorkingTree => read_working_tree_file(cwd, &path, limits)?,
        };
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > limits.max_total_bytes {
            return Err(ApiCommitError::TotalSizeExceeded {
                total: total_bytes,
                limit: limits.max_total_bytes,
            });
        }
        additions.push(FileAddition {
            path,
            contents: BASE64.encode(&bytes),
        });
    }

    let deletions = delete_paths
        .into_iter()
        .map(|path| FileDeletion { path })
        .collect();

    Ok(FileChanges { additions, deletions })
}

/// Validate all inputs and build the `createCommitOnBranch` GraphQL request payload.
pub fn build_create_commit_request(
    request: &VerifiedCommitRequest,
) -> Result<GraphqlRequest, ApiCommitError> {
    let host = validate_host(&request.host)?;
    let repository = request.repository.trim();
    if !crate::issues::is_github_repo(repository) {
        return Err(ApiCommitError::InvalidInput(format!(
            "Repository {repository:?} must be in owner/name format."
        )));
    }
    let branch_name = normalize_branch(&request.branch)?;
    let expected_head_oid = validate_oid("expected_head_oid", &request.expected_head_oid)?;

    let headline = request.message.headline.trim();
    if headline.is_empty() {
        return Err(ApiCommitError::InvalidInput(
            "Commit message headline must not be empty.".into(),
        ));
    }
    if headline.contains('\n') || headline.contains('\r') {
        return Err(ApiCommitError::InvalidInput(
            "Commit message headline must be a single line.".into(),
        ));
    }

    if request.file_changes.is_empty() {
        return Err(ApiCommitError::NoChanges);
    }

    // Defense in depth: verify every path even if `FileChanges` was built manually.
    let mut additions_map = BTreeMap::new();
    for addition in &request.file_changes.additions {
        validate_repo_path(&addition.path)?;
        additions_map.insert(addition.path.clone(), addition.contents.clone());
    }
    let mut deletion_set = BTreeSet::new();
    for deletion in &request.file_changes.deletions {
        validate_repo_path(&deletion.path)?;
        if additions_map.contains_key(&deletion.path) {
            return Err(ApiCommitError::InvalidInput(format!(
                "Path {:?} cannot appear in both additions and deletions.",
                deletion.path
            )));
        }
        deletion_set.insert(deletion.path.clone());
    }

    let mut message_obj = Map::new();
    message_obj.insert("headline".into(), Value::String(headline.to_string()));
    if let Some(body) = request
        .message
        .body
        .as_deref()
        .map(str::trim_end)
        .filter(|text| !text.is_empty())
    {
        message_obj.insert("body".into(), Value::String(body.to_string()));
    }

    let mut file_changes_obj = Map::new();
    if !additions_map.is_empty() {
        let entries: Vec<Value> = additions_map
            .into_iter()
            .map(|(path, contents)| json!({ "path": path, "contents": contents }))
            .collect();
        file_changes_obj.insert("additions".into(), Value::Array(entries));
    }
    if !deletion_set.is_empty() {
        let entries: Vec<Value> = deletion_set
            .into_iter()
            .map(|path| json!({ "path": path }))
            .collect();
        file_changes_obj.insert("deletions".into(), Value::Array(entries));
    }

    let payload = json!({
        "query": CREATE_COMMIT_ON_BRANCH_MUTATION,
        "variables": {
            "input": {
                "branch": {
                    "repositoryNameWithOwner": repository,
                    "branchName": branch_name,
                },
                "expectedHeadOid": expected_head_oid,
                "message": Value::Object(message_obj),
                "fileChanges": Value::Object(file_changes_obj),
            }
        }
    });

    Ok(GraphqlRequest { host, payload })
}

fn is_non_fast_forward_message(lower: &str) -> bool {
    [
        "expected branch to point to",
        "not a fast forward",
        "non-fast-forward",
        "expectedheadoid",
        "expected head oid",
        "ref update",
        "head oid mismatch",
        "cannot be resolved to a fast-forward",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn is_auth_message(lower: &str) -> bool {
    [
        "bad credentials",
        "requires authentication",
        "not logged into",
        "gh auth login",
        "resource not accessible by integration",
        "resource not accessible by personal access token",
        "must have push access",
        "must have write access",
        "permission denied",
        "forbidden",
        "unauthorized",
        "http 401",
        "http 403",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn is_not_found_message(lower: &str) -> bool {
    [
        "no ref found",
        "branch not found",
        "could not resolve to a repository",
        "could not resolve to a ref",
        "not found",
        "http 404",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn classify_transport_failure(failure: TransportFailure, expected_head_oid: &str) -> ApiCommitError {
    let detail = redact_secrets(&failure.message);
    let lower = detail.to_ascii_lowercase();
    if matches!(failure.status, Some(409 | 412)) || is_non_fast_forward_message(&lower) {
        return ApiCommitError::NonFastForward {
            expected_head_oid: expected_head_oid.to_string(),
            detail,
        };
    }
    if matches!(failure.status, Some(401 | 403)) || is_auth_message(&lower) {
        return ApiCommitError::Unauthorized { detail };
    }
    if failure.status == Some(404) || is_not_found_message(&lower) {
        return ApiCommitError::NotFound { detail };
    }
    ApiCommitError::TransportError { detail }
}

/// Parse GitHub's `createCommitOnBranch` GraphQL response into a `PublishedCommit`,
/// mapping conflict, authorization, and missing-ref errors cleanly.
pub fn parse_create_commit_response(
    response: &Value,
    expected_head_oid: &str,
) -> Result<PublishedCommit, ApiCommitError> {
    if let Some(errors) = response["errors"].as_array().filter(|list| !list.is_empty()) {
        let mut combined_messages = Vec::with_capacity(errors.len());
        let mut error_types = Vec::with_capacity(errors.len());
        for error in errors {
            if let Some(kind) = error["type"].as_str() {
                error_types.push(kind.to_ascii_uppercase());
            }
            let message = error["message"]
                .as_str()
                .unwrap_or("GraphQL createCommitOnBranch failed");
            combined_messages.push(redact_secrets(message));
        }
        let detail = combined_messages.join("; ");
        let lower = detail.to_ascii_lowercase();
        if is_non_fast_forward_message(&lower) {
            return Err(ApiCommitError::NonFastForward {
                expected_head_oid: expected_head_oid.to_string(),
                detail,
            });
        }
        if error_types.iter().any(|t| matches!(t.as_str(), "FORBIDDEN" | "UNAUTHORIZED"))
            || is_auth_message(&lower)
        {
            return Err(ApiCommitError::Unauthorized { detail });
        }
        if error_types.iter().any(|t| t == "NOT_FOUND") || is_not_found_message(&lower) {
            return Err(ApiCommitError::NotFound { detail });
        }
        return Err(ApiCommitError::GraphqlError { detail });
    }

    let commit = &response["data"]["createCommitOnBranch"]["commit"];
    let oid = commit["oid"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiCommitError::GraphqlError {
            detail: "GitHub response omitted createCommitOnBranch.commit.oid.".into(),
        })?;
    let url = commit["url"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiCommitError::GraphqlError {
            detail: "GitHub response omitted createCommitOnBranch.commit.url.".into(),
        })?;
    Ok(PublishedCommit {
        oid: oid.to_string(),
        url: url.to_string(),
    })
}

/// Publish a GitHub-verified commit using an injected `GraphqlTransport`.
pub fn publish_verified_commit_with(
    request: &VerifiedCommitRequest,
    transport: &dyn GraphqlTransport,
) -> Result<PublishedCommit, ApiCommitError> {
    let gql_request = build_create_commit_request(request)?;
    let expected_oid = request.expected_head_oid.trim().to_ascii_lowercase();
    let response = transport
        .execute(&gql_request)
        .map_err(|failure| classify_transport_failure(failure, &expected_oid))?;
    parse_create_commit_response(&response, &expected_oid)
}

/// Publish a GitHub-verified commit through the local `gh` CLI transport
/// (including cloud workspace `gh` shims and configured PATs).
pub fn publish_verified_commit(
    cwd: &Path,
    request: &VerifiedCommitRequest,
) -> Result<PublishedCommit, ApiCommitError> {
    let _scope = crate::github_process::scope();
    let transport = GhCliTransport::new(cwd);
    publish_verified_commit_with(request, &transport)
}

/// Verify that `commit` is a fast-forward descendant of `expected_head_oid`,
/// extract its commit message and file changes, and publish it via `transport`.
pub fn publish_local_commit_with(
    cwd: &Path,
    remote_url: &str,
    branch: &str,
    commit: &str,
    expected_head_oid: &str,
    limits: &CommitLimits,
    transport: &dyn GraphqlTransport,
) -> Result<PublishedCommit, ApiCommitError> {
    let commit_ref = validate_git_ref("commit", commit)?;
    let expected_oid = validate_oid("expected_head_oid", expected_head_oid)?;

    let repository = super::remote_repo(remote_url).ok_or_else(|| {
        ApiCommitError::InvalidInput(format!(
            "Remote URL does not name a GitHub repository: {}.",
            redact_secrets(remote_url)
        ))
    })?;
    let host = super::hostname_from_remote(remote_url).unwrap_or_else(|| "github.com".into());

    // Refuse non-fast-forward publishing before building or sending any payload.
    let ancestor = crate::git::inspect_output(
        cwd,
        &["merge-base", "--is-ancestor", &expected_oid, &commit_ref],
    )
    .map_err(|error| ApiCommitError::GitError {
        detail: redact_secrets(&format!("{error:#}")),
    })?;
    match ancestor.status.code() {
        Some(0) => {}
        Some(1) => {
            return Err(ApiCommitError::NonFastForward {
                expected_head_oid: expected_oid,
                detail: "Local commit is not a fast-forward descendant of the remote branch head."
                    .into(),
            });
        }
        _ => {
            let stderr = redact_secrets(String::from_utf8_lossy(&ancestor.stderr).trim());
            return Err(ApiCommitError::GitError {
                detail: if stderr.is_empty() {
                    "Could not verify fast-forward ancestry against expected_head_oid.".into()
                } else {
                    stderr
                },
            });
        }
    }

    let raw_message = git_inspect_bytes(cwd, &["show", "-s", "--format=%s%x00%b", &commit_ref, "--"])?;
    let raw_message_str = String::from_utf8_lossy(&raw_message);
    let (headline_raw, body_raw) = raw_message_str
        .split_once('\0')
        .unwrap_or((raw_message_str.as_ref(), ""));
    let headline = headline_raw.trim();
    if headline.is_empty() {
        return Err(ApiCommitError::InvalidInput(
            "Local commit has an empty subject line.".into(),
        ));
    }
    let body_trimmed = body_raw.trim_end();
    let message = CommitMessage {
        headline: headline.to_string(),
        body: (!body_trimmed.is_empty()).then(|| body_trimmed.to_string()),
    };

    let file_changes = collect_file_changes(
        cwd,
        &expected_oid,
        &CommitSource::Commit(commit_ref),
        limits,
    )?;

    let request = VerifiedCommitRequest {
        host,
        repository,
        branch: branch.to_string(),
        expected_head_oid: expected_oid,
        message,
        file_changes,
    };
    publish_verified_commit_with(&request, transport)
}

/// Publish a local commit as a GitHub-verified commit through the `gh` CLI transport.
pub fn publish_local_commit(
    cwd: &Path,
    remote_url: &str,
    branch: &str,
    commit: &str,
    expected_head_oid: &str,
) -> Result<PublishedCommit, ApiCommitError> {
    let _scope = crate::github_process::scope();
    let transport = GhCliTransport::new(cwd);
    publish_local_commit_with(
        cwd,
        remote_url,
        branch,
        commit,
        expected_head_oid,
        &CommitLimits::default(),
        &transport,
    )
}

#[cfg(test)]
#[path = "api_commit_tests.rs"]
mod tests;
