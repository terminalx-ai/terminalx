//! Detection, drift inspection, and opt-in `npx skills` synchronization for
//! repository `skills-lock.json` files.
//!
//! This module only inspects external skill directories (`.agents/skills`,
//! `.claude/skills`, `~/.agents/skills`, `~/.claude/skills`) and never touches
//! TerminalX's embedded binary skills (`cli.rs`, `skills/`, `installation.rs`).
//! Synchronization is strictly opt-in: it never executes automatically on
//! untrusted repositories.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::agent_configs::Homes;
use crate::store::configuration::{DEFAULT_SKILLS_SYNC_SUBCOMMAND, SKILLS_SYNC_SUBCOMMANDS};

const LOCKFILE_NAME: &str = "skills-lock.json";
const MAX_LOCKFILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_HASH_FILES: usize = 512;
const MAX_HASH_TOTAL_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SYNC_OUTPUT_BYTES: usize = 64 * 1024;
const SYNC_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillSyncState {
    Synced,
    Missing,
    Drifted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InstalledSkillScope {
    Repo,
    Personal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedSkillEntry {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub computed_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillLockEntryStatus {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub computed_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub status: SkillSyncState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_scope: Option<InstalledSkillScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsLockStatus {
    pub project_path: String,
    pub lockfile_exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lockfile_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lockfile_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parse_error: Option<String>,
    pub skills: Vec<SkillLockEntryStatus>,
    pub total: usize,
    pub synced_count: usize,
    pub missing_count: usize,
    pub drifted_count: usize,
    pub auto_sync_enabled: bool,
    pub trust_required: bool,
    pub recommended_subcommand: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsSyncResult {
    pub ok: bool,
    pub subcommand: String,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub status: SkillsLockStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedLockfile {
    version: Option<String>,
    skills: Vec<LockedSkillEntry>,
}

fn canonical_within(candidate: &Path, root: &Path) -> Result<PathBuf> {
    let canonical_root = crate::paths::canonicalize(root)
        .with_context(|| format!("resolve {}", root.display()))?;
    let canonical = crate::paths::canonicalize(candidate)
        .with_context(|| format!("resolve {}", candidate.display()))?;
    if !canonical.starts_with(&canonical_root) {
        bail!("{} escapes root {}", candidate.display(), root.display());
    }
    Ok(canonical)
}

fn read_capped(path: &Path, limit: u64) -> Result<String> {
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        bail!("{} is not a regular file", path.display());
    }
    if meta.len() > limit {
        bail!("{} exceeds {} byte limit", path.display(), limit);
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        bail!("{} exceeds {} byte limit", path.display(), limit);
    }
    String::from_utf8(bytes).with_context(|| format!("{} is not valid UTF-8", path.display()))
}

fn is_safe_skill_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
        && !name.chars().any(|c| c.is_control())
}

fn string_field(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(val) = obj.get(*key) {
            if let Some(s) = val.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            } else if let Some(n) = val.as_u64() {
                return Some(n.to_string());
            }
        }
    }
    None
}

fn parse_entry(name: String, value: &Value) -> Option<LockedSkillEntry> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    let obj = value.as_object()?;
    Some(LockedSkillEntry {
        name: trimmed,
        source: string_field(obj, &["source", "repo", "repository", "url"]),
        source_type: string_field(obj, &["sourceType", "source_type", "type"]),
        computed_hash: string_field(obj, &["computedHash", "computed_hash", "hash", "integrity"]),
        version: string_field(obj, &["version", "ref", "commit"]),
        path: string_field(obj, &["path", "skillPath", "subpath"]),
    })
}

fn parse_lockfile_str(raw: &str) -> Result<ParsedLockfile> {
    let value: Value =
        serde_json::from_str(raw).context("skills-lock.json is not valid JSON")?;

    if let Some(array) = value.as_array() {
        let mut skills = Vec::new();
        for item in array {
            let Some(obj) = item.as_object() else { continue };
            let Some(name) = string_field(obj, &["name", "skill", "id", "slug"]) else { continue };
            if let Some(entry) = parse_entry(name, item) {
                skills.push(entry);
            }
        }
        skills.sort_by_key(|a| a.name.to_lowercase());
        return Ok(ParsedLockfile { version: None, skills });
    }

    let obj = value
        .as_object()
        .context("skills-lock.json must be a JSON object or array")?;
    let version = string_field(obj, &["version", "lockfileVersion"]);

    let Some(skills_val) = obj.get("skills") else {
        return Ok(ParsedLockfile {
            version,
            skills: Vec::new(),
        });
    };

    let mut skills = Vec::new();
    match skills_val {
        Value::Object(map) => {
            for (name, item) in map {
                if let Some(entry) = parse_entry(name.clone(), item) {
                    skills.push(entry);
                } else if let Some(src) = item.as_str() {
                    let trimmed = name.trim();
                    if !trimmed.is_empty() {
                        skills.push(LockedSkillEntry {
                            name: trimmed.to_string(),
                            source: Some(src.to_string()),
                            source_type: None,
                            computed_hash: None,
                            version: None,
                            path: None,
                        });
                    }
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                let Some(item_obj) = item.as_object() else { continue };
                let Some(name) = string_field(item_obj, &["name", "skill", "id", "slug"]) else {
                    continue;
                };
                if let Some(entry) = parse_entry(name, item) {
                    skills.push(entry);
                }
            }
        }
        _ => bail!("skills-lock.json `skills` field must be an object or array"),
    }

    skills.sort_by_key(|a| a.name.to_lowercase());
    Ok(ParsedLockfile { version, skills })
}

fn normalize_hash(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("sha256-"))
        .unwrap_or(&trimmed)
        .to_string()
}

/// Deterministic SHA-256 hash of a skill directory matching `npx skills`'s
/// `computeSkillFolderHash` convention: sorted POSIX relative paths + file bytes,
/// skipping `.git` and `node_modules` and respecting symlink containment.
pub fn compute_skill_folder_hash(dir: &Path) -> Result<String> {
    let canonical_root = crate::paths::canonicalize(dir)
        .with_context(|| format!("resolve skill dir {}", dir.display()))?;
    let mut files: BTreeMap<String, PathBuf> = BTreeMap::new();
    collect_skill_files(&canonical_root, &canonical_root, &mut files)?;

    let mut hasher = Sha256::new();
    let mut total_bytes: u64 = 0;
    for (rel, path) in files {
        let meta = fs::metadata(&path)?;
        total_bytes = total_bytes.saturating_add(meta.len());
        if total_bytes > MAX_HASH_TOTAL_BYTES {
            bail!("skill directory exceeds {} byte hash cap", MAX_HASH_TOTAL_BYTES);
        }
        hasher.update(rel.as_bytes());
        let bytes = fs::read(&path).with_context(|| format!("read {}", path.display()))?;
        hasher.update(&bytes);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn compute_skill_md_hash(dir: &Path) -> Option<String> {
    let skill_md = canonical_within(&dir.join("SKILL.md"), dir).ok()?;
    let file = File::open(&skill_md).ok()?;
    if file.metadata().ok()?.len() > crate::skills::SKILL_FILE_LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(crate::skills::SKILL_FILE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > crate::skills::SKILL_FILE_LIMIT {
        return None;
    }
    Some(format!("{:x}", Sha256::digest(&bytes)))
}

fn collect_skill_files(
    root: &Path,
    current: &Path,
    out: &mut BTreeMap<String, PathBuf>,
) -> Result<()> {
    let entries = fs::read_dir(current).with_context(|| format!("read {}", current.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == ".git" || name_str == "node_modules" {
            continue;
        }
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else { continue };
        if file_type.is_symlink() && canonical_within(&path, root).is_err() {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else { continue };
        if meta.is_dir() {
            if !file_type.is_symlink() {
                collect_skill_files(root, &path, out)?;
            }
        } else if meta.is_file() {
            if out.len() >= MAX_HASH_FILES {
                bail!("skill directory exceeds {} file hash cap", MAX_HASH_FILES);
            }
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.insert(rel, path);
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct InstalledSkillMatch {
    scope: InstalledSkillScope,
    dir: PathBuf,
    declared_version: Option<String>,
}

fn frontmatter_version(skill_md: &Path) -> Option<String> {
    let text = read_capped(skill_md, crate::skills::SKILL_FILE_LIMIT)
        .ok()?
        .replace("\r\n", "\n");
    let rest = text.strip_prefix("---\n")?;
    let end = rest.find("\n---\n")?;
    let yaml: serde_yaml::Value = serde_yaml::from_str(&rest[..end]).ok()?;
    yaml.get("version")
        .and_then(|v| v.as_str().map(str::to_owned).or_else(|| v.as_u64().map(|n| n.to_string())))
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            yaml.get("metadata")
                .and_then(|m| m.get("version"))
                .and_then(|v| v.as_str().map(str::to_owned))
                .filter(|v| !v.trim().is_empty())
        })
}

fn find_skill_in_root(
    root: &Path,
    skill_name: &str,
    scope: InstalledSkillScope,
    enforce_containment: bool,
) -> Option<InstalledSkillMatch> {
    if !root.is_dir() || !is_safe_skill_name(skill_name) {
        return None;
    }

    // Fast path: direct directory name match.
    let direct = root.join(skill_name);
    if let Some(found) = validate_installed_skill_dir(&direct, root, scope, enforce_containment) {
        return Some(found);
    }

    // Fallback: match case-insensitively on directory name or declared SKILL.md frontmatter name.
    let needle = skill_name.to_ascii_lowercase();
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path();
        let dir_matches = entry
            .file_name()
            .to_string_lossy()
            .to_ascii_lowercase()
            == needle;
        let Some(found) = validate_installed_skill_dir(&candidate, root, scope, enforce_containment) else {
            continue;
        };
        if dir_matches {
            return Some(found);
        }
        let skill_md = found.dir.join("SKILL.md");
        if let Ok((declared_name, _)) = crate::skills::declared(&skill_md) {
            if declared_name.to_ascii_lowercase() == needle {
                return Some(found);
            }
        }
    }
    None
}

fn validate_installed_skill_dir(
    candidate: &Path,
    root: &Path,
    scope: InstalledSkillScope,
    enforce_containment: bool,
) -> Option<InstalledSkillMatch> {
    if !candidate.is_dir() {
        return None;
    }
    let canonical_dir = if enforce_containment {
        let canonical = canonical_within(candidate, root).ok()?;
        let canonical_root = crate::paths::canonicalize(root).ok()?;
        if canonical == canonical_root {
            return None;
        }
        canonical
    } else {
        crate::paths::canonicalize(candidate).ok()?
    };
    let skill_md = canonical_within(&canonical_dir.join("SKILL.md"), &canonical_dir).ok()?;
    if !skill_md.is_file() {
        return None;
    }
    let declared_version = frontmatter_version(&skill_md);
    Some(InstalledSkillMatch {
        scope,
        dir: canonical_dir,
        declared_version,
    })
}

fn find_installed_skill(
    project: &Path,
    homes: Option<&Homes>,
    skill_name: &str,
) -> Option<InstalledSkillMatch> {
    let repo_roots = [
        project.join(".agents/skills"),
        project.join(".claude/skills"),
    ];
    for root in &repo_roots {
        if let Some(found) = find_skill_in_root(root, skill_name, InstalledSkillScope::Repo, true) {
            return Some(found);
        }
    }
    if let Some(homes) = homes {
        let personal_roots = [
            homes.home.join(".agents/skills"),
            homes.claude_dir.join("skills"),
        ];
        for root in &personal_roots {
            if let Some(found) =
                find_skill_in_root(root, skill_name, InstalledSkillScope::Personal, false)
            {
                return Some(found);
            }
        }
    }
    None
}

fn evaluate_entry(
    project: &Path,
    homes: Option<&Homes>,
    entry: LockedSkillEntry,
) -> SkillLockEntryStatus {
    let Some(installed) = find_installed_skill(project, homes, &entry.name) else {
        return SkillLockEntryStatus {
            name: entry.name,
            source: entry.source,
            source_type: entry.source_type,
            computed_hash: entry.computed_hash,
            installed_hash: None,
            version: entry.version,
            path: entry.path,
            status: SkillSyncState::Missing,
            installed_scope: None,
            installed_path: None,
            reason: Some("Not installed in .agents/skills, .claude/skills, ~/.agents/skills, or your own Claude skills folder".into()),
        };
    };

    let installed_path = Some(installed.dir.to_string_lossy().into_owned());
    let folder_hash = compute_skill_folder_hash(&installed.dir).ok();
    let skill_md_hash = compute_skill_md_hash(&installed.dir);

    let (status, reason) = if let Some(expected_raw) = entry.computed_hash.as_deref() {
        let expected = normalize_hash(expected_raw);
        let matches_folder = folder_hash
            .as_deref()
            .is_some_and(|h| normalize_hash(h) == expected);
        let matches_md = skill_md_hash
            .as_deref()
            .is_some_and(|h| normalize_hash(h) == expected);
        if matches_folder || matches_md {
            (SkillSyncState::Synced, None)
        } else {
            (
                SkillSyncState::Drifted,
                Some("Installed skill contents differ from computedHash in skills-lock.json".into()),
            )
        }
    } else if let (Some(expected_ver), Some(actual_ver)) =
        (entry.version.as_deref(), installed.declared_version.as_deref())
    {
        if expected_ver.trim() == actual_ver.trim() {
            (SkillSyncState::Synced, None)
        } else {
            (
                SkillSyncState::Drifted,
                Some(format!(
                    "Installed version ({actual_ver}) differs from lockfile version ({expected_ver})"
                )),
            )
        }
    } else {
        (SkillSyncState::Synced, None)
    };

    SkillLockEntryStatus {
        name: entry.name,
        source: entry.source,
        source_type: entry.source_type,
        computed_hash: entry.computed_hash,
        installed_hash: folder_hash.or(skill_md_hash),
        version: entry.version,
        path: entry.path,
        status,
        installed_scope: Some(installed.scope),
        installed_path,
        reason,
    }
}

/// Inspect `skills-lock.json` in `project` against installed repo/personal skills
/// using explicit homes (for deterministic tests).
pub(crate) fn inspect_with_homes(project: &Path, homes: Option<&Homes>) -> SkillsLockStatus {
    let project_str = project.to_string_lossy().into_owned();
    let (auto_sync_enabled, trust_required, recommended_subcommand) =
        read_repo_sync_policy(project);

    let candidate = project.join(LOCKFILE_NAME);
    if fs::symlink_metadata(&candidate).is_err() {
        return SkillsLockStatus {
            project_path: project_str,
            lockfile_exists: false,
            lockfile_path: None,
            lockfile_version: None,
            parse_error: None,
            skills: Vec::new(),
            total: 0,
            synced_count: 0,
            missing_count: 0,
            drifted_count: 0,
            auto_sync_enabled,
            trust_required,
            recommended_subcommand,
        };
    }

    let lockfile = match canonical_within(&candidate, project) {
        Ok(path) => path,
        Err(err) => {
            return SkillsLockStatus {
                project_path: project_str,
                lockfile_exists: true,
                lockfile_path: Some(candidate.to_string_lossy().into_owned()),
                lockfile_version: None,
                parse_error: Some(format!("Refused skills-lock.json: {err}")),
                skills: Vec::new(),
                total: 0,
                synced_count: 0,
                missing_count: 0,
                drifted_count: 0,
                auto_sync_enabled,
                trust_required,
                recommended_subcommand,
            };
        }
    };

    let lockfile_path = Some(lockfile.to_string_lossy().into_owned());
    let raw = match read_capped(&lockfile, MAX_LOCKFILE_BYTES) {
        Ok(raw) => raw,
        Err(err) => {
            return SkillsLockStatus {
                project_path: project_str,
                lockfile_exists: true,
                lockfile_path,
                lockfile_version: None,
                parse_error: Some(err.to_string()),
                skills: Vec::new(),
                total: 0,
                synced_count: 0,
                missing_count: 0,
                drifted_count: 0,
                auto_sync_enabled,
                trust_required,
                recommended_subcommand,
            };
        }
    };

    let parsed = match parse_lockfile_str(&raw) {
        Ok(parsed) => parsed,
        Err(err) => {
            return SkillsLockStatus {
                project_path: project_str,
                lockfile_exists: true,
                lockfile_path,
                lockfile_version: None,
                parse_error: Some(err.to_string()),
                skills: Vec::new(),
                total: 0,
                synced_count: 0,
                missing_count: 0,
                drifted_count: 0,
                auto_sync_enabled,
                trust_required,
                recommended_subcommand,
            };
        }
    };

    let skills: Vec<SkillLockEntryStatus> = parsed
        .skills
        .into_iter()
        .map(|entry| evaluate_entry(project, homes, entry))
        .collect();

    let total = skills.len();
    let synced_count = skills
        .iter()
        .filter(|s| s.status == SkillSyncState::Synced)
        .count();
    let missing_count = skills
        .iter()
        .filter(|s| s.status == SkillSyncState::Missing)
        .count();
    let drifted_count = skills
        .iter()
        .filter(|s| s.status == SkillSyncState::Drifted)
        .count();

    SkillsLockStatus {
        project_path: project_str,
        lockfile_exists: true,
        lockfile_path,
        lockfile_version: parsed.version,
        parse_error: None,
        skills,
        total,
        synced_count,
        missing_count,
        drifted_count,
        auto_sync_enabled,
        trust_required,
        recommended_subcommand,
    }
}

fn read_repo_sync_policy(project: &Path) -> (bool, bool, String) {
    let default_sub = DEFAULT_SKILLS_SYNC_SUBCOMMAND.to_string();
    let Some(project_str) = project.to_str() else {
        return (false, false, default_sub);
    };
    let Ok(resolved) = crate::store::configuration::resolve(Some(project_str)) else {
        return (false, false, default_sub);
    };
    let trust_required = resolved.trust.as_ref().is_some_and(|t| {
        t.required && t.keys.iter().any(|k| k == crate::store::configuration::SKILLS_SYNC)
    });
    match resolved.skills_sync() {
        Ok(Some(cfg)) => (cfg.auto_sync_on_worktree_create, false, cfg.subcommand),
        Ok(None) => (false, false, default_sub),
        Err(_) => (false, trust_required, default_sub),
    }
}

/// Inspect `skills-lock.json` status for `project`.
pub fn inspect(project: &Path) -> SkillsLockStatus {
    let homes = Homes::current().ok();
    inspect_with_homes(project, homes.as_ref())
}

/// Validate that `subcommand` is one of the safe allowlisted `npx skills` subcommands.
pub fn validate_subcommand(subcommand: Option<&str>) -> Result<&'static str> {
    let candidate = subcommand
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_SKILLS_SYNC_SUBCOMMAND);
    SKILLS_SYNC_SUBCOMMANDS
        .iter()
        .copied()
        .find(|allowed| *allowed == candidate)
        .ok_or_else(|| {
            anyhow!(
                "Unsupported npx skills subcommand {:?}. Allowed: {}",
                candidate,
                SKILLS_SYNC_SUBCOMMANDS.join(", ")
            )
        })
}

fn truncate_output(bytes: &[u8]) -> String {
    let slice = if bytes.len() > MAX_SYNC_OUTPUT_BYTES {
        &bytes[..MAX_SYNC_OUTPUT_BYTES]
    } else {
        bytes
    };
    let mut text = String::from_utf8_lossy(slice).into_owned();
    if bytes.len() > MAX_SYNC_OUTPUT_BYTES {
        text.push_str("\n… (output truncated)");
    }
    text
}

fn drain_capped_pipe<R: Read + Send + 'static>(
    pipe: Option<R>,
    cap: usize,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let Some(mut reader) = pipe else {
            return Vec::new();
        };
        let mut captured = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if captured.len() < cap {
                        let take = (cap - captured.len()).min(n);
                        captured.extend_from_slice(&buf[..take]);
                    }
                    // Continue draining remaining bytes to EOF so the child never
                    // deadlocks on a full OS pipe buffer.
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        captured
    })
}

fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    label: &str,
) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>)> {
    let mut child = cmd
        .spawn()
        .with_context(|| format!("failed to start `{label}`"))?;

    let cap = MAX_SYNC_OUTPUT_BYTES + 1;
    let stdout_handle = drain_capped_pipe(child.stdout.take(), cap);
    let stderr_handle = drain_capped_pipe(child.stderr.take(), cap);

    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            bail!("`{label}` timed out after {} seconds", timeout.as_secs());
        }
        std::thread::sleep(Duration::from_millis(25));
    };

    let stdout_bytes = stdout_handle.join().unwrap_or_default();
    let stderr_bytes = stderr_handle.join().unwrap_or_default();
    Ok((status, stdout_bytes, stderr_bytes))
}

/// Run an explicit opt-in `npx --yes skills <subcommand>` sync in `project`.
/// Never invokes a shell; executes `npx` directly with allowlisted arguments.
pub fn run_sync(project: &Path, subcommand: Option<&str>) -> Result<SkillsSyncResult> {
    let canonical_project = crate::paths::canonicalize(project)
        .with_context(|| format!("project path does not exist: {}", project.display()))?;
    if !canonical_project.is_dir() {
        bail!("project path is not a directory: {}", project.display());
    }
    let lockfile = canonical_within(&canonical_project.join(LOCKFILE_NAME), &canonical_project)
        .context("skills-lock.json not found in project root")?;
    let raw = read_capped(&lockfile, MAX_LOCKFILE_BYTES)?;
    let _ = parse_lockfile_str(&raw)?;

    let sub = validate_subcommand(subcommand)?;
    let npx = crate::binpath::resolve("npx")
        .ok_or_else(|| anyhow!("`npx` was not found on PATH. Install Node.js to sync skills."))?;

    let mut cmd = crate::binpath::command_for(&npx);
    cmd.current_dir(&canonical_project)
        .args(["--yes", "skills", sub])
        .env("PATH", crate::binpath::login_path())
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let label = format!("npx --yes skills {sub}");
    let (status, stdout_bytes, stderr_bytes) =
        run_command_with_timeout(&mut cmd, SYNC_TIMEOUT, &label)?;

    // Refresh skills discovery cache after sync so newly installed skills show up.
    let _ = crate::skills::discover(canonical_project.to_str(), true);
    let updated_status = inspect(&canonical_project);

    Ok(SkillsSyncResult {
        ok: status.success(),
        subcommand: sub.to_string(),
        command: label,
        exit_code: status.code(),
        stdout: truncate_output(&stdout_bytes),
        stderr: truncate_output(&stderr_bytes),
        status: updated_status,
    })
}

/// Opt-in worktree auto-sync listener for `workspace_setup::CREATED_EVENT`.
/// Only executes when the repository explicitly sets `skillsSync.autoSyncOnWorktreeCreate = true`
/// AND repository configuration trust has been granted by the user.
pub fn follow_creations(manager: &crate::session::SessionManager) {
    manager.sink().listen(
        crate::workspace_setup::CREATED_EVENT,
        Box::new(move |payload| {
            let Ok(entry) = serde_json::from_str::<crate::store::index::SessionEntry>(payload)
            else {
                return;
            };
            if entry.worktree_name.is_none() {
                return;
            }
            let project_path = PathBuf::from(&entry.project_path);
            let worktree_path = PathBuf::from(&entry.cwd);
            std::thread::spawn(crate::github_process::queued(move || {
                maybe_auto_sync_worktree(&project_path, &worktree_path);
            }));
        }),
    );
}

fn maybe_auto_sync_worktree(project_path: &Path, worktree_path: &Path) {
    // Strictly opt-in and fail-closed on untrusted repositories.
    let cfg = match crate::store::configuration::skills_sync(project_path) {
        Ok(Some(cfg)) if cfg.auto_sync_on_worktree_create => cfg,
        Ok(_) => return,
        Err(err) => {
            log::debug!("Skipping auto skills sync (untrusted or unavailable): {err:#}");
            return;
        }
    };

    let status = inspect(worktree_path);
    if !status.lockfile_exists || status.parse_error.is_some() {
        return;
    }
    if status.missing_count == 0 && status.drifted_count == 0 {
        return;
    }

    match run_sync(worktree_path, Some(&cfg.subcommand)) {
        Ok(result) if result.ok => {
            log::info!(
                "Auto-synced skills in worktree {} via `{}`",
                worktree_path.display(),
                result.command
            );
        }
        Ok(result) => {
            log::warn!(
                "Auto skills sync in {} exited with {:?}: {}",
                worktree_path.display(),
                result.exit_code,
                result.stderr.lines().next().unwrap_or("")
            );
        }
        Err(err) => {
            log::warn!(
                "Auto skills sync failed in {}: {err:#}",
                worktree_path.display()
            );
        }
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn skills_lock_status(project_path: String) -> Result<SkillsLockStatus, String> {
    tokio::task::spawn_blocking(move || inspect(Path::new(&project_path)))
        .await
        .map_err(|e| format!("skills lock status task failed: {e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn skills_lock_sync(
    project_path: String,
    subcommand: Option<String>,
) -> Result<SkillsSyncResult, String> {
    tokio::task::spawn_blocking(move || run_sync(Path::new(&project_path), subcommand.as_deref()))
        .await
        .map_err(|e| format!("skills lock sync task failed: {e}"))?
        .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write_skill(root: &Path, dir_name: &str, frontmatter_name: &str, body: &str) -> PathBuf {
        let dir = root.join(dir_name);
        fs::create_dir_all(&dir).unwrap();
        let content = format!(
            "---\nname: {frontmatter_name}\ndescription: Test skill {frontmatter_name}\n---\n\n{body}\n"
        );
        fs::write(dir.join("SKILL.md"), content).unwrap();
        dir
    }

    #[test]
    fn parses_object_map_lockfile_shape() {
        let raw = r#"{
            "version": 1,
            "skills": {
                "react-best-practices": {
                    "source": "vercel-labs/agent-skills",
                    "sourceType": "github",
                    "computedHash": "abc123",
                    "version": "1.2.0",
                    "path": "skills/react-best-practices"
                },
                "find-skills": {
                    "source": "vercel-labs/skills",
                    "sourceType": "github"
                }
            }
        }"#;
        let parsed = parse_lockfile_str(raw).unwrap();
        assert_eq!(parsed.version.as_deref(), Some("1"));
        assert_eq!(parsed.skills.len(), 2);
        assert_eq!(parsed.skills[0].name, "find-skills");
        assert_eq!(parsed.skills[1].name, "react-best-practices");
        assert_eq!(
            parsed.skills[1].source.as_deref(),
            Some("vercel-labs/agent-skills")
        );
        assert_eq!(parsed.skills[1].computed_hash.as_deref(), Some("abc123"));
        assert_eq!(parsed.skills[1].version.as_deref(), Some("1.2.0"));
        assert_eq!(
            parsed.skills[1].path.as_deref(),
            Some("skills/react-best-practices")
        );
    }

    #[test]
    fn parses_array_lockfile_shape() {
        let raw = r#"{
            "version": 2,
            "skills": [
                {
                    "name": "web-design-guidelines",
                    "source": "vercel-labs/agent-skills",
                    "sourceType": "github",
                    "computedHash": "deadbeef"
                }
            ]
        }"#;
        let parsed = parse_lockfile_str(raw).unwrap();
        assert_eq!(parsed.version.as_deref(), Some("2"));
        assert_eq!(parsed.skills.len(), 1);
        assert_eq!(parsed.skills[0].name, "web-design-guidelines");
        assert_eq!(parsed.skills[0].computed_hash.as_deref(), Some("deadbeef"));
    }

    #[test]
    fn classifies_synced_missing_and_drifted_skills() {
        let project = TempDir::new().unwrap();
        let home = TempDir::new().unwrap();

        // Install one skill in repo `.agents/skills` and one in personal `~/.claude/skills`.
        let synced_dir = write_skill(
            &project.path().join(".agents/skills"),
            "alpha-skill",
            "alpha-skill",
            "Original instructions",
        );
        let alpha_hash = compute_skill_folder_hash(&synced_dir).unwrap();

        let drifted_dir = write_skill(
            &home.path().join(".claude/skills"),
            "beta-skill",
            "beta-skill",
            "Modified locally",
        );
        let original_beta_hash = compute_skill_folder_hash(&drifted_dir).unwrap();
        // Now mutate beta-skill on disk so it drifts from lockfile hash.
        fs::write(
            drifted_dir.join("SKILL.md"),
            "---\nname: beta-skill\ndescription: Changed\n---\n\nDrifted content\n",
        )
        .unwrap();

        let lock = serde_json::json!({
            "version": 1,
            "skills": {
                "alpha-skill": {
                    "source": "acme/skills",
                    "sourceType": "github",
                    "computedHash": alpha_hash
                },
                "beta-skill": {
                    "source": "acme/skills",
                    "sourceType": "github",
                    "computedHash": original_beta_hash
                },
                "gamma-missing": {
                    "source": "acme/skills",
                    "sourceType": "github",
                    "computedHash": "0000000000000000"
                }
            }
        });
        fs::write(
            project.path().join("skills-lock.json"),
            serde_json::to_vec_pretty(&lock).unwrap(),
        )
        .unwrap();

        let status = inspect_with_homes(project.path(), Some(&Homes::in_home(home.path())));
        assert!(status.lockfile_exists);
        assert!(status.parse_error.is_none());
        assert_eq!(status.total, 3);
        assert_eq!(status.synced_count, 1);
        assert_eq!(status.drifted_count, 1);
        assert_eq!(status.missing_count, 1);

        let alpha = status.skills.iter().find(|s| s.name == "alpha-skill").unwrap();
        assert_eq!(alpha.status, SkillSyncState::Synced);
        assert_eq!(alpha.installed_scope, Some(InstalledSkillScope::Repo));

        let beta = status.skills.iter().find(|s| s.name == "beta-skill").unwrap();
        assert_eq!(beta.status, SkillSyncState::Drifted);
        assert_eq!(beta.installed_scope, Some(InstalledSkillScope::Personal));
        assert!(beta.reason.is_some());

        let gamma = status
            .skills
            .iter()
            .find(|s| s.name == "gamma-missing")
            .unwrap();
        assert_eq!(gamma.status, SkillSyncState::Missing);
        assert_eq!(gamma.installed_scope, None);
    }

    #[test]
    fn returns_absent_when_no_lockfile_exists() {
        let project = TempDir::new().unwrap();
        let home = TempDir::new().unwrap();
        let status = inspect_with_homes(project.path(), Some(&Homes::in_home(home.path())));
        assert!(!status.lockfile_exists);
        assert_eq!(status.total, 0);
        assert!(status.parse_error.is_none());
    }

    #[test]
    fn reports_parse_error_on_malformed_lockfile() {
        let project = TempDir::new().unwrap();
        let home = TempDir::new().unwrap();
        fs::write(project.path().join("skills-lock.json"), "{ not valid json").unwrap();
        let status = inspect_with_homes(project.path(), Some(&Homes::in_home(home.path())));
        assert!(status.lockfile_exists);
        assert!(status.parse_error.is_some());
        assert_eq!(status.total, 0);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_lockfile_escaping_project_root() {
        use std::os::unix::fs::symlink;
        let project = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.json");
        fs::write(&secret, r#"{"skills":{"leaked":{"source":"x"}}}"#).unwrap();
        symlink(&secret, project.path().join("skills-lock.json")).unwrap();

        let status = inspect_with_homes(project.path(), None);
        assert!(status.lockfile_exists);
        assert!(status.parse_error.is_some());
        assert_eq!(status.total, 0);
    }

    #[test]
    fn validates_allowed_npx_subcommands_strictly() {
        assert_eq!(
            validate_subcommand(None).unwrap(),
            DEFAULT_SKILLS_SYNC_SUBCOMMAND
        );
        assert_eq!(
            validate_subcommand(Some("experimental_install")).unwrap(),
            "experimental_install"
        );
        assert_eq!(validate_subcommand(Some("install")).unwrap(), "install");
        assert!(validate_subcommand(Some("install; rm -rf /")).is_err());
        assert!(validate_subcommand(Some("--help")).is_err());
        assert!(validate_subcommand(Some("exec")).is_err());
    }

    #[test]
    fn a_locked_skill_is_looked_for_in_the_claude_folder_that_is_set() {
        let project = TempDir::new().unwrap();
        let dir = TempDir::new().unwrap();
        let claude = dir.path().join("claude-work");
        write_skill(&claude.join("skills"), "alpha-skill", "alpha-skill", "In the folder that is set");
        let lock = serde_json::json!({ "version": 1, "skills": { "alpha-skill": { "source": "external/example", "sourceType": "github" } } });
        fs::write(project.path().join("skills-lock.json"), serde_json::to_vec(&lock).unwrap()).unwrap();
        let homes = Homes::at(dir.path().join("home"), Some(claude), None, dir.path().join("backups"));
        assert_eq!(inspect_with_homes(project.path(), Some(&homes)).missing_count, 0);
    }

    #[test]
    fn does_not_classify_terminalx_embedded_skills_as_installed() {
        // Even if a lockfile declares a skill name matching an embedded CLI skill,
        // inspect_with_homes must only look in .agents/skills, .claude/skills, ~/.agents/skills, ~/.claude/skills.
        let project = TempDir::new().unwrap();
        let home = TempDir::new().unwrap();
        let lock = serde_json::json!({
            "version": 1,
            "skills": {
                "terminalx-cli": {
                    "source": "external/example",
                    "sourceType": "github"
                }
            }
        });
        fs::write(
            project.path().join("skills-lock.json"),
            serde_json::to_vec(&lock).unwrap(),
        )
        .unwrap();
        let status = inspect_with_homes(project.path(), Some(&Homes::in_home(home.path())));
        assert_eq!(status.missing_count, 1);
        assert_eq!(status.skills[0].status, SkillSyncState::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn drains_large_stdout_and_stderr_without_deadlocking() {
        // Emit >128 KiB to both stdout and stderr (well past OS pipe buffers and
        // MAX_SYNC_OUTPUT_BYTES) to confirm concurrent draining prevents deadlock
        // and truncates output cleanly.
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            "head -c 131072 /dev/zero | tr '\\0' 'A'; head -c 131072 /dev/zero | tr '\\0' 'B' >&2",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let (status, stdout_bytes, stderr_bytes) =
            run_command_with_timeout(&mut cmd, Duration::from_secs(10), "large-output-test")
                .expect("command with >128 KiB stdout/stderr must complete without deadlock");

        assert!(status.success());
        assert_eq!(stdout_bytes.len(), MAX_SYNC_OUTPUT_BYTES + 1);
        assert_eq!(stderr_bytes.len(), MAX_SYNC_OUTPUT_BYTES + 1);
        let stdout_text = truncate_output(&stdout_bytes);
        let stderr_text = truncate_output(&stderr_bytes);
        assert!(stdout_text.ends_with("(output truncated)"));
        assert!(stderr_text.ends_with("(output truncated)"));
    }
}
