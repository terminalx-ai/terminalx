//! Project-wide shared memory across all agents and sessions on one project.
//!
//! Stored under `$TERMINALX_HOME/project-memory/<project-hash>/`:
//! - `project.json`: canonical project path metadata
//! - `entries.jsonl`: structured shared memory entries (atomic rewrites)
//! - `MEMORY.md`: human-readable markdown projection kept in sync on every write
//!
//! Every agent running on the project (Claude Code, Codex, OpenCode / Ollama
//! local models, Antigravity, Gemini CLI, custom ACP agents) accesses the same
//! shared memory through TerminalX's built-in MCP tools (`memory_read`,
//! `memory_search`, `memory_write`, `memory_delete`) and can also see pinned
//! facts during automatic cross-agent failover handoffs.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::paths::Canonical;

pub const EVENT_UPDATED: &str = "project_memory_updated";
const MEMORY_ROOT_DIR: &str = "project-memory";
const ENTRIES_FILE: &str = "entries.jsonl";
const MARKDOWN_FILE: &str = "MEMORY.md";
const META_FILE: &str = "project.json";

const MAX_ENTRIES_PER_PROJECT: usize = 500;
const MAX_TITLE_CHARS: usize = 200;
const MAX_TOPIC_CHARS: usize = 48;
const MAX_CONTENT_CHARS: usize = 8_000;
const MAX_TAGS: usize = 12;
const MAX_TAG_CHARS: usize = 32;
const DEFAULT_TOPIC: &str = "general";

fn store_lock() -> &'static Mutex<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    &LOCK
}

/// One shared memory note belonging to a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub id: String,
    pub topic: String,
    pub title: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Agent harness id (`claude`, `codex`, `opencode`, ...) or `"user"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// Input for creating or updating a shared project memory entry.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertMemoryInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub author_agent: Option<String>,
    #[serde(default)]
    pub author_model: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicCount {
    pub topic: String,
    pub count: usize,
}

/// Project shared memory snapshot returned to UI and MCP callers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemoryView {
    pub project_path: String,
    pub markdown_path: String,
    pub total_count: usize,
    pub topics: Vec<TopicCount>,
    pub entries: Vec<MemoryEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectMeta {
    project_path: String,
}

fn canonical_project_key(project_path: &str) -> String {
    let trimmed = project_path.trim();
    Path::new(trimmed)
        .canonical()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| trimmed.to_string())
}

fn project_dir(root: &Path, project_path: &str) -> PathBuf {
    let key = canonical_project_key(project_path);
    let digest = Sha256::digest(key.as_bytes());
    let slug: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
    root.join(MEMORY_ROOT_DIR).join(slug)
}

fn normalize_topic(raw: Option<&str>) -> String {
    let cleaned: String = raw
        .unwrap_or(DEFAULT_TOPIC)
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '-' })
        .collect();
    let collapsed: String = cleaned
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let trimmed: String = collapsed.chars().take(MAX_TOPIC_CHARS).collect();
    if trimmed.is_empty() {
        DEFAULT_TOPIC.to_string()
    } else {
        trimmed
    }
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in tags {
        let tag: String = raw
            .trim()
            .trim_start_matches('#')
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/' | '.'))
            .take(MAX_TAG_CHARS)
            .collect();
        if !tag.is_empty() && !out.contains(&tag) {
            out.push(tag);
            if out.len() >= MAX_TAGS {
                break;
            }
        }
    }
    out
}

fn read_entries_unlocked(dir: &Path) -> Vec<MemoryEntry> {
    let path = dir.join(ENTRIES_FILE);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| serde_json::from_str::<MemoryEntry>(line).ok())
        .collect()
}

fn sort_entries(entries: &mut [MemoryEntry]) {
    entries.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn render_markdown(project_path: &str, entries: &[MemoryEntry]) -> String {
    let mut out = String::new();
    out.push_str("# Project Shared Memory\n\n");
    out.push_str(&format!("Project: `{project_path}`\n\n"));
    if entries.is_empty() {
        out.push_str("_No shared memory entries recorded yet._\n");
        return out;
    }
    let mut by_topic: BTreeMap<&str, Vec<&MemoryEntry>> = BTreeMap::new();
    for entry in entries {
        by_topic.entry(entry.topic.as_str()).or_default().push(entry);
    }
    for (topic, group) in by_topic {
        out.push_str(&format!("## {topic}\n\n"));
        for entry in group {
            let pin = if entry.pinned { " [pinned]" } else { "" };
            let author = entry
                .author_agent
                .as_deref()
                .map(|a| format!(" ({a})"))
                .unwrap_or_default();
            out.push_str(&format!("### {}{pin}{author}\n", entry.title));
            if !entry.tags.is_empty() {
                out.push_str(&format!(
                    "Tags: {}\n",
                    entry.tags.iter().map(|t| format!("`{t}`")).collect::<Vec<_>>().join(", ")
                ));
            }
            out.push_str(&format!("Updated: {}\n\n", entry.updated_at));
            out.push_str(entry.content.trim());
            out.push_str("\n\n");
        }
    }
    out
}

fn write_entries_unlocked(dir: &Path, project_path: &str, entries: &[MemoryEntry]) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    let meta = serde_json::to_vec_pretty(&ProjectMeta {
        project_path: project_path.to_string(),
    })?;
    crate::store::write_atomic(&dir.join(META_FILE), &meta)?;

    let mut jsonl = String::new();
    for entry in entries {
        jsonl.push_str(&serde_json::to_string(entry)?);
        jsonl.push('\n');
    }
    crate::store::write_atomic(&dir.join(ENTRIES_FILE), jsonl.as_bytes())?;

    let markdown = render_markdown(project_path, entries);
    crate::store::write_atomic(&dir.join(MARKDOWN_FILE), markdown.as_bytes())?;
    Ok(())
}

fn topic_counts(entries: &[MemoryEntry]) -> Vec<TopicCount> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for entry in entries {
        *counts.entry(entry.topic.clone()).or_default() += 1;
    }
    counts
        .into_iter()
        .map(|(topic, count)| TopicCount { topic, count })
        .collect()
}

pub fn list_in(
    root: &Path,
    project_path: &str,
    topic: Option<&str>,
    tag: Option<&str>,
    pinned_only: bool,
    limit: Option<usize>,
) -> Result<ProjectMemoryView> {
    let canonical = canonical_project_key(project_path);
    ensure!(!canonical.is_empty(), "Project path is required.");
    let dir = project_dir(root, &canonical);
    let _held = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut all = read_entries_unlocked(&dir);
    sort_entries(&mut all);
    let total_count = all.len();
    let topics = topic_counts(&all);

    let topic_filter = topic
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| normalize_topic(Some(s)));
    let tag_filter = tag
        .map(|s| s.trim().trim_start_matches('#').to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let mut filtered: Vec<MemoryEntry> = all
        .into_iter()
        .filter(|e| !pinned_only || e.pinned)
        .filter(|e| topic_filter.as_deref().is_none_or(|t| e.topic == t))
        .filter(|e| tag_filter.as_deref().is_none_or(|t| e.tags.iter().any(|x| x == t)))
        .collect();
    if let Some(max) = limit {
        filtered.truncate(max);
    }

    Ok(ProjectMemoryView {
        project_path: canonical,
        markdown_path: dir.join(MARKDOWN_FILE).to_string_lossy().into_owned(),
        total_count,
        topics,
        entries: filtered,
    })
}

pub fn search_in(
    root: &Path,
    project_path: &str,
    query: &str,
    topic: Option<&str>,
    limit: Option<usize>,
) -> Result<ProjectMemoryView> {
    let canonical = canonical_project_key(project_path);
    ensure!(!canonical.is_empty(), "Project path is required.");
    let terms: Vec<String> = query
        .split_whitespace()
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    if terms.is_empty() {
        return list_in(root, &canonical, topic, None, false, limit);
    }

    let dir = project_dir(root, &canonical);
    let _held = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let all = read_entries_unlocked(&dir);
    let total_count = all.len();
    let topics = topic_counts(&all);
    let topic_filter = topic
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| normalize_topic(Some(s)));

    let mut scored: Vec<(i32, MemoryEntry)> = all
        .into_iter()
        .filter(|e| topic_filter.as_deref().is_none_or(|t| e.topic == t))
        .filter_map(|entry| {
            let title_l = entry.title.to_ascii_lowercase();
            let topic_l = entry.topic.to_ascii_lowercase();
            let content_l = entry.content.to_ascii_lowercase();
            let tags_l: Vec<String> = entry.tags.iter().map(|t| t.to_ascii_lowercase()).collect();

            let mut score = 0i32;
            for term in &terms {
                let mut matched = false;
                if title_l.contains(term) {
                    score += 6;
                    matched = true;
                }
                if topic_l.contains(term) {
                    score += 4;
                    matched = true;
                }
                if tags_l.iter().any(|t| t.contains(term)) {
                    score += 4;
                    matched = true;
                }
                if content_l.contains(term) {
                    score += 2;
                    matched = true;
                }
                if !matched {
                    return None;
                }
            }
            if entry.pinned {
                score += 2;
            }
            Some((score, entry))
        })
        .collect();

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.updated_at.cmp(&a.1.updated_at))
            .then_with(|| a.1.id.cmp(&b.1.id))
    });
    let max = limit.unwrap_or(50);
    let entries = scored.into_iter().take(max).map(|(_, e)| e).collect();

    Ok(ProjectMemoryView {
        project_path: canonical,
        markdown_path: dir.join(MARKDOWN_FILE).to_string_lossy().into_owned(),
        total_count,
        topics,
        entries,
    })
}

pub fn upsert_in(root: &Path, project_path: &str, input: UpsertMemoryInput) -> Result<MemoryEntry> {
    let canonical = canonical_project_key(project_path);
    ensure!(!canonical.is_empty(), "Project path is required.");
    let title = input.title.trim();
    ensure!(!title.is_empty(), "Memory title cannot be empty.");
    let title: String = title.chars().take(MAX_TITLE_CHARS).collect();
    let content = input.content.trim();
    ensure!(!content.is_empty(), "Memory content cannot be empty.");
    ensure!(
        content.chars().count() <= MAX_CONTENT_CHARS,
        "Memory content must be at most {MAX_CONTENT_CHARS} characters."
    );

    let topic = normalize_topic(input.topic.as_deref());
    let tags = normalize_tags(&input.tags);
    let now = crate::store::index::now();
    let dir = project_dir(root, &canonical);

    let _held = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = read_entries_unlocked(&dir);

    let existing_index = if let Some(id) = input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        entries.iter().position(|e| e.id == id)
    } else {
        // Deduplicate by exact (topic, case-insensitive title) when updating a known fact.
        entries
            .iter()
            .position(|e| e.topic == topic && e.title.eq_ignore_ascii_case(&title))
    };

    let saved = if let Some(idx) = existing_index {
        let entry = &mut entries[idx];
        entry.topic = topic;
        entry.title = title;
        entry.content = content.to_string();
        if !tags.is_empty() || input.id.is_some() {
            entry.tags = tags;
        }
        if let Some(pinned) = input.pinned {
            entry.pinned = pinned;
        }
        if let Some(author) = input.author_agent.filter(|s| !s.trim().is_empty()) {
            entry.author_agent = Some(author);
        }
        if let Some(model) = input.author_model.filter(|s| !s.trim().is_empty()) {
            entry.author_model = Some(model);
        }
        if let Some(session_id) = input.session_id.filter(|s| !s.trim().is_empty()) {
            entry.session_id = Some(session_id);
        }
        entry.updated_at = now;
        entry.clone()
    } else {
        if entries.len() >= MAX_ENTRIES_PER_PROJECT {
            // Evict oldest unpinned entry first so shared memory stays bounded.
            sort_entries(&mut entries);
            if let Some(evict_pos) = entries.iter().rposition(|e| !e.pinned) {
                entries.remove(evict_pos);
            } else {
                bail!("Project shared memory reached its limit of {MAX_ENTRIES_PER_PROJECT} pinned entries.");
            }
        }
        let created = MemoryEntry {
            id: uuid::Uuid::now_v7().to_string(),
            topic,
            title,
            content: content.to_string(),
            tags,
            author_agent: input.author_agent.filter(|s| !s.trim().is_empty()),
            author_model: input.author_model.filter(|s| !s.trim().is_empty()),
            session_id: input.session_id.filter(|s| !s.trim().is_empty()),
            pinned: input.pinned.unwrap_or(false),
            created_at: now.clone(),
            updated_at: now,
        };
        entries.push(created.clone());
        created
    };

    sort_entries(&mut entries);
    write_entries_unlocked(&dir, &canonical, &entries)?;
    Ok(saved)
}

pub fn delete_in(root: &Path, project_path: &str, id: &str) -> Result<bool> {
    let canonical = canonical_project_key(project_path);
    ensure!(!canonical.is_empty(), "Project path is required.");
    let target = id.trim();
    ensure!(!target.is_empty(), "Memory id is required.");
    let dir = project_dir(root, &canonical);

    let _held = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = read_entries_unlocked(&dir);
    let before = entries.len();
    entries.retain(|e| e.id != target);
    if entries.len() == before {
        return Ok(false);
    }
    sort_entries(&mut entries);
    write_entries_unlocked(&dir, &canonical, &entries)?;
    Ok(true)
}

/// Compact digest of pinned + recent shared project memories for failover handoffs.
pub fn render_summary_in(root: &Path, project_path: &str, max_chars: usize) -> Option<String> {
    let view = list_in(root, project_path, None, None, false, Some(20)).ok()?;
    if view.entries.is_empty() {
        return None;
    }
    let mut out = String::new();
    for entry in &view.entries {
        let pin = if entry.pinned { "[pinned] " } else { "" };
        let snippet: String = entry.content.split_whitespace().collect::<Vec<_>>().join(" ");
        let bounded = if snippet.chars().count() > 260 {
            format!("{}…", snippet.chars().take(260).collect::<String>())
        } else {
            snippet
        };
        let line = format!("- {pin}[{}] {}: {}\n", entry.topic, entry.title, bounded);
        if out.chars().count() + line.chars().count() > max_chars {
            break;
        }
        out.push_str(&line);
    }
    (!out.trim().is_empty()).then(|| out.trim_end().to_string())
}

// ------------------------------------------------------------ default root

pub fn list(
    project_path: &str,
    topic: Option<&str>,
    tag: Option<&str>,
    pinned_only: bool,
    limit: Option<usize>,
) -> Result<ProjectMemoryView> {
    list_in(&crate::store::root()?, project_path, topic, tag, pinned_only, limit)
}

pub fn search(
    project_path: &str,
    query: &str,
    topic: Option<&str>,
    limit: Option<usize>,
) -> Result<ProjectMemoryView> {
    search_in(&crate::store::root()?, project_path, query, topic, limit)
}

pub fn upsert(project_path: &str, input: UpsertMemoryInput) -> Result<MemoryEntry> {
    upsert_in(&crate::store::root()?, project_path, input)
}

pub fn delete(project_path: &str, id: &str) -> Result<bool> {
    delete_in(&crate::store::root()?, project_path, id)
}

pub fn render_summary(project_path: &str, max_chars: usize) -> Option<String> {
    let root = crate::store::root().ok()?;
    render_summary_in(&root, project_path, max_chars)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crud_dedup_search_and_markdown_sync() {
        let dir = tempfile::tempdir().unwrap();
        let project = "/workspace/terminalx";

        let first = upsert_in(
            dir.path(),
            project,
            UpsertMemoryInput {
                topic: Some("Architecture".into()),
                title: "Auth middleware".into(),
                content: "Always validate JWT signatures before checking org roles.".into(),
                tags: vec!["#Security".into(), "auth".into()],
                pinned: Some(true),
                author_agent: Some("claude".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(first.topic, "architecture");
        assert_eq!(first.tags, vec!["security", "auth"]);
        assert!(first.pinned);

        let second = upsert_in(
            dir.path(),
            project,
            UpsertMemoryInput {
                topic: Some("conventions".into()),
                title: "Test runner".into(),
                content: "Use pnpm vitest run for frontend unit tests.".into(),
                author_agent: Some("codex".into()),
                ..Default::default()
            },
        )
        .unwrap();

        // Upserting with same (topic, title) updates in place without duplicating.
        let updated = upsert_in(
            dir.path(),
            project,
            UpsertMemoryInput {
                topic: Some("architecture".into()),
                title: "auth middleware".into(),
                content: "Validate JWT and enforce org membership on every route.".into(),
                author_agent: Some("opencode".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(updated.id, first.id);
        assert!(updated.pinned);
        assert_eq!(updated.author_agent.as_deref(), Some("opencode"));

        let listed = list_in(dir.path(), project, None, None, false, None).unwrap();
        assert_eq!(listed.total_count, 2);
        // Pinned entry always sorts first.
        assert_eq!(listed.entries[0].id, first.id);
        assert_eq!(listed.entries[1].id, second.id);

        // Markdown projection stays synced on disk.
        let md = std::fs::read_to_string(&listed.markdown_path).unwrap();
        assert!(md.contains("Validate JWT and enforce org membership"));
        assert!(md.contains("Test runner"));

        // Multi-term search finds matching entry across topic/tags/content.
        let found = search_in(dir.path(), project, "jwt security", None, None).unwrap();
        assert_eq!(found.entries.len(), 1);
        assert_eq!(found.entries[0].id, first.id);

        // Digest renders pinned and recent notes.
        let digest = render_summary_in(dir.path(), project, 2_000).unwrap();
        assert!(digest.contains("[pinned] [architecture] auth middleware"));

        // Delete removes entry cleanly.
        assert!(delete_in(dir.path(), project, &second.id).unwrap());
        assert!(!delete_in(dir.path(), project, &second.id).unwrap());
        assert_eq!(list_in(dir.path(), project, None, None, false, None).unwrap().total_count, 1);
    }
}
