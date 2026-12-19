//! Project context and instruction document recognition (`DESIGN.md`,
//! `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`).
//!
//! Discovery is case-preserving on disk, enforces strict symlink containment
//! inside the project root, and bounds every file read so large or malicious
//! files cannot impact startup or UI rendering.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

/// Largest context document read for title/preview extraction (512 KiB).
const MAX_CONTEXT_FILE_BYTES: u64 = 512 * 1024;
/// Maximum prefix read from a file when extracting title and preview (16 KiB).
const PREVIEW_READ_BYTES: u64 = 16 * 1024;
const MAX_TITLE_CHARS: usize = 100;
const MAX_PREVIEW_CHARS: usize = 160;
const MAX_NOTE_PATH_BYTES: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContextFileKind {
    Design,
    Claude,
    Agents,
    Gemini,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContextFile {
    pub path: String,
    pub relative_path: String,
    pub filename: String,
    pub kind: ContextFileKind,
    pub exists: bool,
    pub byte_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}

fn canonical_within(candidate: &Path, canonical_root: &Path) -> Result<PathBuf> {
    let canonical = crate::paths::canonicalize(candidate)
        .with_context(|| format!("resolve {}", candidate.display()))?;
    if !canonical.starts_with(canonical_root) {
        bail!(
            "{} escapes root {}",
            candidate.display(),
            canonical_root.display()
        );
    }
    Ok(canonical)
}

fn classify_root_filename(lower_name: &str) -> Option<ContextFileKind> {
    match lower_name {
        "design.md" => Some(ContextFileKind::Design),
        "claude.md" => Some(ContextFileKind::Claude),
        "agents.md" => Some(ContextFileKind::Agents),
        "gemini.md" => Some(ContextFileKind::Gemini),
        _ => None,
    }
}

fn truncate_line(text: &str, max_chars: usize) -> Option<String> {
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        return None;
    }
    if normalized.chars().count() <= max_chars {
        return Some(normalized);
    }
    let cut: String = normalized.chars().take(max_chars.saturating_sub(1)).collect();
    Some(format!("{}…", cut.trim_end()))
}

fn extract_title_and_preview(text: &str) -> (Option<String>, Option<String>) {
    let normalized = text.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.lines().map(str::trim).collect();
    let mut index = 0;

    // Skip YAML frontmatter if present.
    if lines.first() == Some(&"---") {
        if let Some(end) = lines.iter().skip(1).position(|line| *line == "---") {
            index = end + 2;
        }
    }

    let is_rule = |line: &str| {
        line.len() >= 3
            && (line.chars().all(|c| c == '=')
                || line.chars().all(|c| c == '-')
                || line.chars().all(|c| c == '*'))
    };

    let mut title: Option<String> = None;
    let mut preview: Option<String> = None;

    while index < lines.len() && (title.is_none() || preview.is_none()) {
        let line = lines[index];
        index += 1;

        if let Some(fence) = ["```", "~~~"].into_iter().find(|f| line.starts_with(f)) {
            index += lines[index..]
                .iter()
                .position(|l| l.starts_with(fence))
                .map_or(lines.len() - index, |end| end + 1);
            continue;
        }

        if line.is_empty() || is_rule(line) {
            continue;
        }

        if line.starts_with('#') {
            if title.is_none() {
                let heading = line.trim_start_matches('#').trim().trim_end_matches('#').trim();
                title = truncate_line(heading, MAX_TITLE_CHARS);
            }
            continue;
        }

        // Setext heading: line followed by === or ---
        if lines
            .get(index)
            .is_some_and(|next| is_rule(next) && !next.starts_with('*'))
        {
            if title.is_none() {
                title = truncate_line(line, MAX_TITLE_CHARS);
            }
            index += 1;
            continue;
        }

        if line.starts_with("[![") || line.starts_with("![") || line.starts_with('<') {
            continue;
        }

        if preview.is_none() {
            let cleaned = line.trim_start_matches(['>', '-', '*', '+']).trim();
            preview = truncate_line(cleaned, MAX_PREVIEW_CHARS);
        }
    }

    (title, preview)
}

fn inspect_candidate(
    candidate: &Path,
    canonical_root: &Path,
    relative_path: String,
    filename: String,
    kind: ContextFileKind,
) -> Option<(PathBuf, ProjectContextFile)> {
    let canonical = canonical_within(candidate, canonical_root).ok()?;
    let meta = fs::metadata(&canonical).ok()?;
    if !meta.is_file() {
        return None;
    }
    let byte_size = meta.len();

    let (title, preview) = if byte_size <= MAX_CONTEXT_FILE_BYTES && byte_size > 0 {
        read_prefix_utf8(&canonical, PREVIEW_READ_BYTES)
            .map(|text| extract_title_and_preview(&text))
            .unwrap_or((None, None))
    } else {
        (None, None)
    };

    Some((
        canonical.clone(),
        ProjectContextFile {
            path: canonical.to_string_lossy().into_owned(),
            relative_path,
            filename,
            kind,
            exists: true,
            byte_size,
            title,
            preview,
        },
    ))
}

fn read_prefix_utf8(path: &Path, limit: u64) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(limit).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn scan_subdir_match(
    canonical_root: &Path,
    subdir_name: &str,
    target_lower: &str,
    kind: ContextFileKind,
    seen: &mut HashSet<PathBuf>,
    out: &mut Vec<ProjectContextFile>,
) {
    let subdir = canonical_root.join(subdir_name);
    let Ok(canonical_sub) = canonical_within(&subdir, canonical_root) else {
        return;
    };
    if !canonical_sub.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(&canonical_sub) else {
        return;
    };
    for entry in entries.flatten() {
        let fname = entry.file_name().to_string_lossy().into_owned();
        if fname.to_ascii_lowercase() != target_lower {
            continue;
        }
        let rel = format!("{subdir_name}/{fname}");
        if let Some((canonical, item)) =
            inspect_candidate(&entry.path(), canonical_root, rel, fname, kind)
        {
            if seen.insert(canonical) {
                out.push(item);
            }
        }
    }
}

/// Discover recognized project context/instruction documents (`DESIGN.md`,
/// `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) inside `project_path`.
///
/// Paths are case-preserving, strictly contained within `project_path`, and
/// ordered by kind priority (`design`, `claude`, `agents`, `gemini`).
pub fn discover(project_path: &Path) -> Vec<ProjectContextFile> {
    let Ok(canonical_root) = crate::paths::canonicalize(project_path) else {
        return Vec::new();
    };
    if !canonical_root.is_dir() {
        return Vec::new();
    }

    let mut seen = HashSet::new();
    let mut found = Vec::new();

    if let Ok(entries) = fs::read_dir(&canonical_root) {
        for entry in entries.flatten() {
            let fname = entry.file_name().to_string_lossy().into_owned();
            let Some(kind) = classify_root_filename(&fname.to_ascii_lowercase()) else {
                continue;
            };
            if let Some((canonical, item)) =
                inspect_candidate(&entry.path(), &canonical_root, fname.clone(), fname, kind)
            {
                if seen.insert(canonical) {
                    found.push(item);
                }
            }
        }
    }

    // Also recognize `.claude/CLAUDE.md` and `docs/DESIGN.md` when present.
    scan_subdir_match(
        &canonical_root,
        ".claude",
        "claude.md",
        ContextFileKind::Claude,
        &mut seen,
        &mut found,
    );
    scan_subdir_match(
        &canonical_root,
        "docs",
        "design.md",
        ContextFileKind::Design,
        &mut seen,
        &mut found,
    );

    found.sort_by(|a, b| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| a.relative_path.len().cmp(&b.relative_path.len()))
            .then_with(|| a.relative_path.cmp(&b.relative_path))
    });

    found
}

fn quotable_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_NOTE_PATH_BYTES
        && path.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/')
        })
}

/// Concise, bounded agent prompt note when the repository contains a `DESIGN.md`
/// file. Follows the `sparse_checkout::agent_note` pattern: returns `None` when
/// no design file is present, and never interpolates untrusted markdown prose
/// directly into the system prompt.
pub fn agent_note(project_path: &Path) -> Option<String> {
    let files = discover(project_path);
    let design = files
        .into_iter()
        .find(|f| f.kind == ContextFileKind::Design && f.exists && f.byte_size > 0)?;
    let rel = if quotable_relative_path(&design.relative_path) {
        design.relative_path.as_str()
    } else {
        "DESIGN.md"
    };
    Some(format!(
        "This repository includes a design specification file at `{rel}`. \
Read and follow `{rel}` alongside `CLAUDE.md` and `AGENTS.md` when designing, building, or reviewing UI, styling, typography, spacing, colors, or component architecture."
    ))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn project_context_files(
    project_path: String,
) -> Result<Vec<ProjectContextFile>, String> {
    tokio::task::spawn_blocking(move || discover(Path::new(&project_path)))
        .await
        .map_err(|e| format!("project context discovery failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn discovers_context_files_in_priority_order_with_title_and_preview() {
        let dir = TempDir::new().unwrap();
        fs::write(
            dir.path().join("AGENTS.md"),
            "# Repo Agents\n\nFollow strict test coverage.\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("DESIGN.md"),
            "---\nowner: design-team\n---\n\n# TerminalX Design System\n\nWarm neutral surfaces with hairline borders and tabular numerals.\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("CLAUDE.md"),
            "# Claude Guide\n\nUse cargo test for Rust modules.\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("GEMINI.md"),
            "# Gemini Notes\n\nKeep prompts concise.\n",
        )
        .unwrap();

        let files = discover(dir.path());
        assert_eq!(files.len(), 4);
        assert_eq!(files[0].kind, ContextFileKind::Design);
        assert_eq!(files[0].filename, "DESIGN.md");
        assert_eq!(files[0].relative_path, "DESIGN.md");
        assert_eq!(files[0].title.as_deref(), Some("TerminalX Design System"));
        assert_eq!(
            files[0].preview.as_deref(),
            Some("Warm neutral surfaces with hairline borders and tabular numerals.")
        );
        assert!(files[0].exists);
        assert!(files[0].byte_size > 0);

        assert_eq!(files[1].kind, ContextFileKind::Claude);
        assert_eq!(files[2].kind, ContextFileKind::Agents);
        assert_eq!(files[3].kind, ContextFileKind::Gemini);
    }

    #[test]
    fn preserves_filename_case_and_discovers_docs_design_md() {
        let dir = TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        fs::write(
            dir.path().join("docs/Design.md"),
            "# Visual Spec\n\nTypography and color tokens.\n",
        )
        .unwrap();

        let files = discover(dir.path());
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].kind, ContextFileKind::Design);
        assert_eq!(files[0].filename, "Design.md");
        assert_eq!(files[0].relative_path, "docs/Design.md");

        let note = agent_note(dir.path()).expect("should produce agent note for docs/Design.md");
        assert!(note.contains("`docs/Design.md`"));
        assert!(note.contains("`CLAUDE.md`"));
        assert!(note.contains("`AGENTS.md`"));
        assert!(note.len() < 400);
    }

    #[test]
    fn agent_note_is_none_without_design_md_or_when_empty() {
        let dir = TempDir::new().unwrap();
        fs::write(dir.path().join("CLAUDE.md"), "# Claude\n").unwrap();
        assert!(agent_note(dir.path()).is_none());

        fs::write(dir.path().join("DESIGN.md"), "").unwrap();
        assert!(agent_note(dir.path()).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escaping_project_root() {
        use std::os::unix::fs::symlink;
        let project = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.md");
        fs::write(&secret, "# Secret\n\nDo not leak.\n").unwrap();
        symlink(&secret, project.path().join("DESIGN.md")).unwrap();

        let files = discover(project.path());
        assert!(files.is_empty(), "escaping symlink must not be exposed");
        assert!(agent_note(project.path()).is_none());
    }

    #[test]
    fn handles_oversized_file_without_reading_body() {
        let dir = TempDir::new().unwrap();
        let big = "a".repeat((MAX_CONTEXT_FILE_BYTES + 1024) as usize);
        fs::write(dir.path().join("DESIGN.md"), big).unwrap();

        let files = discover(dir.path());
        assert_eq!(files.len(), 1);
        assert!(files[0].byte_size > MAX_CONTEXT_FILE_BYTES);
        assert!(files[0].title.is_none());
        assert!(files[0].preview.is_none());
        // Agent note still works without reading the oversized body.
        assert!(agent_note(dir.path()).is_some());
    }
}
