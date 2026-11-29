//! Local prompt snippets stored under `$TERMINALX_HOME/snippets` (PRO-238).
//!
//! Each snippet lives as its own JSON file (`<id>.json`) inside
//! `$TERMINALX_HOME/snippets/` so snippets are durable, easy to inspect on
//! disk, and updated atomically without a shared lock contention.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, ensure, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::store;

/// Maximum prompt body length matching the snippet editor counter (10,000 chars).
pub const MAX_SNIPPET_BODY_CHARS: usize = 10_000;
/// Maximum snippet display name length.
pub const MAX_SNIPPET_NAME_CHARS: usize = 80;
/// Maximum snippet keyword length.
pub const MAX_SNIPPET_KEYWORD_CHARS: usize = 40;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptSnippetRecord {
    pub id: String,
    pub name: String,
    pub keyword: String,
    pub body: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptSnippetInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub keyword: String,
    pub body: String,
}

/// Sanitize a snippet keyword to lowercase ASCII letters, digits, and hyphens.
pub fn normalize_keyword(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.trim().trim_start_matches([';', '/']).chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= MAX_SNIPPET_KEYWORD_CHARS {
            break;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn validate_id(id: &str) -> Result<String> {
    let trimmed = id.trim();
    ensure!(
        !trimmed.is_empty()
            && trimmed.len() <= 80
            && trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
        "Invalid snippet id."
    );
    Ok(trimmed.to_owned())
}

pub fn snippets_dir() -> Result<PathBuf> {
    store::ensure_dir(store::root()?.join("snippets"))
}

pub fn list_in(dir: &Path) -> Result<Vec<PromptSnippetRecord>> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut records = Vec::new();
    for entry in fs::read_dir(dir).with_context(|| format!("read {}", dir.display()))? {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(record) = serde_json::from_str::<PromptSnippetRecord>(&raw) else {
            continue;
        };
        records.push(record);
    }
    records.sort_by(|a, b| {
        a.keyword
            .cmp(&b.keyword)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(records)
}

pub fn list() -> Result<Vec<PromptSnippetRecord>> {
    list_in(&snippets_dir()?)
}

pub fn save_in(dir: &Path, input: PromptSnippetInput) -> Result<PromptSnippetRecord> {
    store::ensure_dir(dir.to_path_buf())?;
    let name = input.name.trim();
    let keyword_source = if input.keyword.trim().is_empty() { name } else { input.keyword.trim() };
    let keyword = normalize_keyword(keyword_source);
    ensure!(!keyword.is_empty(), "Give the snippet a keyword.");
    let display_name = if name.is_empty() { keyword.as_str() } else { name };
    let display_name: String = display_name.chars().take(MAX_SNIPPET_NAME_CHARS).collect();
    let body_trimmed = input.body.trim();
    ensure!(!body_trimmed.is_empty(), "Snippet prompt cannot be empty.");
    ensure!(
        body_trimmed.chars().count() <= MAX_SNIPPET_BODY_CHARS,
        "Snippet prompt cannot exceed {MAX_SNIPPET_BODY_CHARS} characters."
    );

    let existing = list_in(dir)?;
    let requested_id = match input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_id(raw)?),
        None => None,
    };

    // Keep keywords unique: if another snippet already owns this keyword, replace its file.
    let mut created_at = None;
    let id = if let Some(id) = requested_id {
        if let Some(prev) = existing.iter().find(|r| r.id == id) {
            created_at = Some(prev.created_at.clone());
        }
        for duplicate in existing.iter().filter(|r| r.keyword == keyword && r.id != id) {
            let _ = fs::remove_file(dir.join(format!("{}.json", duplicate.id)));
        }
        id
    } else if let Some(duplicate) = existing.iter().find(|r| r.keyword == keyword) {
        created_at = Some(duplicate.created_at.clone());
        duplicate.id.clone()
    } else {
        Uuid::new_v4().to_string()
    };

    let now = Utc::now().to_rfc3339();
    let record = PromptSnippetRecord {
        id: id.clone(),
        name: display_name,
        keyword,
        body: body_trimmed.to_owned(),
        created_at: created_at.unwrap_or_else(|| now.clone()),
        updated_at: now,
    };

    let path = dir.join(format!("{id}.json"));
    let json = serde_json::to_string_pretty(&record).context("serialize snippet")?;
    store::write_atomic(&path, format!("{json}\n").as_bytes())?;
    Ok(record)
}

pub fn save(input: PromptSnippetInput) -> Result<PromptSnippetRecord> {
    save_in(&snippets_dir()?, input)
}

pub fn delete_in(dir: &Path, id: &str) -> Result<()> {
    let valid = validate_id(id)?;
    let path = dir.join(format!("{valid}.json"));
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(anyhow!(err)).with_context(|| format!("remove {}", path.display())),
    }
}

pub fn delete(id: &str) -> Result<()> {
    delete_in(&snippets_dir()?, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_keywords_and_strips_prefixes() {
        assert_eq!(normalize_keyword(";Review PR!"), "review-pr");
        assert_eq!(normalize_keyword("/write_tests"), "write-tests");
        assert_eq!(normalize_keyword("  --- "), "");
    }

    #[test]
    fn saves_lists_updates_and_deletes_under_snippets_dir() {
        let dir = tempfile::tempdir().unwrap();
        let saved = save_in(
            dir.path(),
            PromptSnippetInput {
                id: None,
                name: "Review diff".into(),
                keyword: ";review".into(),
                body: "Review the diff and list bugs.".into(),
            },
        )
        .unwrap();
        assert_eq!(saved.keyword, "review");
        assert_eq!(saved.name, "Review diff");
        assert!(dir.path().join(format!("{}.json", saved.id)).exists());

        let listed = list_in(dir.path()).unwrap();
        assert_eq!(listed, vec![saved.clone()]);

        // Updating by id preserves created_at and updates name/keyword/body.
        let updated = save_in(
            dir.path(),
            PromptSnippetInput {
                id: Some(saved.id.clone()),
                name: "Review PR".into(),
                keyword: "review-pr".into(),
                body: "Review the PR thoroughly.".into(),
            },
        )
        .unwrap();
        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.created_at, saved.created_at);
        assert_eq!(updated.keyword, "review-pr");
        assert_eq!(list_in(dir.path()).unwrap().len(), 1);

        delete_in(dir.path(), &saved.id).unwrap();
        assert!(list_in(dir.path()).unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_ids_and_oversized_bodies() {
        let dir = tempfile::tempdir().unwrap();
        assert!(delete_in(dir.path(), "../escape").is_err());
        assert!(save_in(
            dir.path(),
            PromptSnippetInput {
                id: Some("../bad".into()),
                name: "Test".into(),
                keyword: "test".into(),
                body: "Hello".into(),
            }
        )
        .is_err());
        assert!(save_in(
            dir.path(),
            PromptSnippetInput {
                id: None,
                name: "Huge".into(),
                keyword: "huge".into(),
                body: "x".repeat(MAX_SNIPPET_BODY_CHARS + 1),
            }
        )
        .is_err());
    }
}
