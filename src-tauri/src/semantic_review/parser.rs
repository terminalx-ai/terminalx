//! Unified git diff parser producing structured files, hunks, line anchors,
//! and extracted symbol headers for semantic review analysis.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use anyhow::{bail, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Maximum unified diff byte length accepted by the parser (16 MiB).
pub const MAX_DIFF_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_line: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub id: String,
    pub file_path: String,
    pub header: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_header: Option<String>,
    pub symbols: Vec<String>,
    pub additions: usize,
    pub deletions: usize,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: FileChangeStatus,
    pub is_binary: bool,
    pub additions: usize,
    pub deletions: usize,
    pub symbols: Vec<String>,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Default)]
struct PendingFile {
    old_path: Option<String>,
    new_path: Option<String>,
    status: Option<FileChangeStatus>,
    is_binary: bool,
    hunks: Vec<PendingHunk>,
}

#[derive(Debug)]
struct PendingHunk {
    header: String,
    old_start: u32,
    old_count: u32,
    new_start: u32,
    new_count: u32,
    section_header: Option<String>,
    lines: Vec<DiffLine>,
    cur_old: u32,
    cur_new: u32,
    old_remaining: u32,
    new_remaining: u32,
}

/// Parse unified git diff text into structured [`DiffFile`] entries, rejecting
/// inputs larger than [`MAX_DIFF_BYTES`] upfront without silent truncation.
pub fn try_parse_unified_diff(raw_diff: &str) -> Result<Vec<DiffFile>> {
    if raw_diff.len() > MAX_DIFF_BYTES {
        bail!("Diff exceeds maximum supported size ({MAX_DIFF_BYTES} bytes).");
    }
    Ok(parse_unified_diff(raw_diff))
}

/// Parse unified git diff text into structured [`DiffFile`] entries.
pub fn parse_unified_diff(raw_diff: &str) -> Vec<DiffFile> {
    if raw_diff.trim().is_empty() {
        return Vec::new();
    }

    let mut files: Vec<PendingFile> = Vec::new();
    let mut current: Option<PendingFile> = None;

    for raw_line in raw_diff.lines() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);

        let in_active_hunk = current
            .as_ref()
            .and_then(|file| file.hunks.last())
            .is_some_and(|hunk| hunk.old_remaining > 0 || hunk.new_remaining > 0);

        // While inside an active hunk (remaining old or new line counts > 0),
        // treat `-`, `+`, ` `, blank context, and `\ No newline` lines strictly
        // as hunk content so deleted `-- ` (e.g. SQL comments) or added `++ `
        // (e.g. C++ prefix increment) are never misinterpreted as file headers.
        if in_active_hunk {
            if let Some(hunk) = current.as_mut().and_then(|file| file.hunks.last_mut()) {
                if line.starts_with("\\ No newline at end of file") {
                    continue;
                }
                if let Some(content) = line.strip_prefix('+') {
                    let line_no = hunk.cur_new;
                    hunk.cur_new = hunk.cur_new.saturating_add(1);
                    hunk.new_remaining = hunk.new_remaining.saturating_sub(1);
                    hunk.lines.push(DiffLine {
                        kind: DiffLineKind::Added,
                        content: content.to_string(),
                        old_line: None,
                        new_line: Some(line_no),
                    });
                    continue;
                }
                if let Some(content) = line.strip_prefix('-') {
                    let line_no = hunk.cur_old;
                    hunk.cur_old = hunk.cur_old.saturating_add(1);
                    hunk.old_remaining = hunk.old_remaining.saturating_sub(1);
                    hunk.lines.push(DiffLine {
                        kind: DiffLineKind::Removed,
                        content: content.to_string(),
                        old_line: Some(line_no),
                        new_line: None,
                    });
                    continue;
                }
                if let Some(content) = line.strip_prefix(' ') {
                    let old_no = hunk.cur_old;
                    let new_no = hunk.cur_new;
                    hunk.cur_old = hunk.cur_old.saturating_add(1);
                    hunk.cur_new = hunk.cur_new.saturating_add(1);
                    hunk.old_remaining = hunk.old_remaining.saturating_sub(1);
                    hunk.new_remaining = hunk.new_remaining.saturating_sub(1);
                    hunk.lines.push(DiffLine {
                        kind: DiffLineKind::Context,
                        content: content.to_string(),
                        old_line: Some(old_no),
                        new_line: Some(new_no),
                    });
                    continue;
                }
                if line.is_empty() {
                    // Some diff producers omit the leading space on blank context lines.
                    let old_no = hunk.cur_old;
                    let new_no = hunk.cur_new;
                    hunk.cur_old = hunk.cur_old.saturating_add(1);
                    hunk.cur_new = hunk.cur_new.saturating_add(1);
                    hunk.old_remaining = hunk.old_remaining.saturating_sub(1);
                    hunk.new_remaining = hunk.new_remaining.saturating_sub(1);
                    hunk.lines.push(DiffLine {
                        kind: DiffLineKind::Context,
                        content: String::new(),
                        old_line: Some(old_no),
                        new_line: Some(new_no),
                    });
                    continue;
                }
                // A non-hunk-prefixed line (such as `diff --git` or `@@ ` after an
                // under-filled hunk) closes the active hunk so headers parse cleanly.
                hunk.old_remaining = 0;
                hunk.new_remaining = 0;
            }
        }

        if let Some((a_path, b_path)) = parse_diff_git_header(line) {
            if let Some(prev) = current.take() {
                files.push(prev);
            }
            current = Some(PendingFile {
                old_path: Some(a_path),
                new_path: Some(b_path),
                status: None,
                is_binary: false,
                hunks: Vec::new(),
            });
            continue;
        }

        // Handle plain unified diffs that start with `--- ` without a `diff --git` line.
        if let Some(rest) = line.strip_prefix("--- ") {
            let needs_new_file = match current.as_ref() {
                None => true,
                Some(file) => !file.hunks.is_empty(),
            };
            if needs_new_file {
                if let Some(prev) = current.take() {
                    files.push(prev);
                }
                current = Some(PendingFile::default());
            }
            if let Some(file) = current.as_mut() {
                let parsed = parse_plus_minus_path(rest);
                if parsed == "/dev/null" {
                    file.status = Some(FileChangeStatus::Added);
                    file.old_path = None;
                } else {
                    file.old_path = Some(parsed);
                }
            }
            continue;
        }

        let Some(file) = current.as_mut() else {
            continue;
        };

        if let Some(rest) = line.strip_prefix("+++ ") {
            let parsed = parse_plus_minus_path(rest);
            if parsed == "/dev/null" {
                file.status = Some(FileChangeStatus::Deleted);
                file.new_path = None;
            } else {
                file.new_path = Some(parsed);
            }
            continue;
        }

        if file.hunks.is_empty() {
            if line.starts_with("new file mode ") {
                file.status = Some(FileChangeStatus::Added);
                continue;
            }
            if line.starts_with("deleted file mode ") {
                file.status = Some(FileChangeStatus::Deleted);
                continue;
            }
            if let Some(from) = line.strip_prefix("rename from ") {
                file.status = Some(FileChangeStatus::Renamed);
                file.old_path = Some(unquote_git_path(from));
                continue;
            }
            if let Some(to) = line.strip_prefix("rename to ") {
                file.status = Some(FileChangeStatus::Renamed);
                file.new_path = Some(unquote_git_path(to));
                continue;
            }
            if let Some(from) = line.strip_prefix("copy from ") {
                file.status = Some(FileChangeStatus::Copied);
                file.old_path = Some(unquote_git_path(from));
                continue;
            }
            if let Some(to) = line.strip_prefix("copy to ") {
                file.status = Some(FileChangeStatus::Copied);
                file.new_path = Some(unquote_git_path(to));
                continue;
            }
            if (line.starts_with("Binary files ") && line.ends_with(" differ"))
                || line == "GIT binary patch"
            {
                file.is_binary = true;
                continue;
            }
        }

        if line.starts_with("@@ ") {
            if let Some(hunk) = parse_hunk_header(line) {
                file.hunks.push(hunk);
                continue;
            }
        }

        let Some(hunk) = file.hunks.last_mut() else {
            continue;
        };

        if line.starts_with("\\ No newline at end of file") {
            continue;
        }

        if let Some(content) = line.strip_prefix('+') {
            let line_no = hunk.cur_new;
            hunk.cur_new = hunk.cur_new.saturating_add(1);
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Added,
                content: content.to_string(),
                old_line: None,
                new_line: Some(line_no),
            });
        } else if let Some(content) = line.strip_prefix('-') {
            let line_no = hunk.cur_old;
            hunk.cur_old = hunk.cur_old.saturating_add(1);
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Removed,
                content: content.to_string(),
                old_line: Some(line_no),
                new_line: None,
            });
        } else if let Some(content) = line.strip_prefix(' ') {
            let old_no = hunk.cur_old;
            let new_no = hunk.cur_new;
            hunk.cur_old = hunk.cur_old.saturating_add(1);
            hunk.cur_new = hunk.cur_new.saturating_add(1);
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Context,
                content: content.to_string(),
                old_line: Some(old_no),
                new_line: Some(new_no),
            });
        } else if line.is_empty() {
            // Some diff producers omit the leading space on blank context lines.
            let old_no = hunk.cur_old;
            let new_no = hunk.cur_new;
            hunk.cur_old = hunk.cur_old.saturating_add(1);
            hunk.cur_new = hunk.cur_new.saturating_add(1);
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Context,
                content: String::new(),
                old_line: Some(old_no),
                new_line: Some(new_no),
            });
        }
    }

    if let Some(last) = current {
        files.push(last);
    }

    files
        .into_iter()
        .enumerate()
        .filter_map(|(file_idx, pending)| finalize_file(file_idx, pending))
        .collect()
}

fn finalize_file(file_idx: usize, pending: PendingFile) -> Option<DiffFile> {
    let status = match pending.status {
        Some(s) => s,
        None => {
            if pending.old_path.is_none() && pending.new_path.is_some() {
                FileChangeStatus::Added
            } else if pending.new_path.is_none() && pending.old_path.is_some() {
                FileChangeStatus::Deleted
            } else if pending.old_path.is_some()
                && pending.new_path.is_some()
                && pending.old_path != pending.new_path
            {
                FileChangeStatus::Renamed
            } else {
                FileChangeStatus::Modified
            }
        }
    };

    let path = match status {
        FileChangeStatus::Deleted => pending.old_path.clone().or(pending.new_path.clone())?,
        _ => pending.new_path.clone().or(pending.old_path.clone())?,
    };
    if path.is_empty() {
        return None;
    }

    let old_path = match status {
        FileChangeStatus::Renamed | FileChangeStatus::Copied => {
            pending.old_path.filter(|p| p != &path)
        }
        _ => None,
    };

    let mut total_additions = 0usize;
    let mut total_deletions = 0usize;
    let mut file_symbols_seen = BTreeSet::new();
    let mut file_symbols = Vec::new();
    let mut hunks = Vec::with_capacity(pending.hunks.len());

    for (hunk_idx, pending_hunk) in pending.hunks.into_iter().enumerate() {
        let mut additions = 0usize;
        let mut deletions = 0usize;
        for line in &pending_hunk.lines {
            match line.kind {
                DiffLineKind::Added => additions += 1,
                DiffLineKind::Removed => deletions += 1,
                DiffLineKind::Context => {}
            }
        }
        total_additions += additions;
        total_deletions += deletions;

        let symbols = extract_hunk_symbols(
            pending_hunk.section_header.as_deref(),
            &pending_hunk.lines,
        );
        for sym in &symbols {
            if file_symbols_seen.insert(sym.clone()) {
                file_symbols.push(sym.clone());
            }
        }

        let id = make_hunk_id(
            file_idx,
            hunk_idx,
            &path,
            pending_hunk.old_start,
            pending_hunk.new_start,
            &pending_hunk.header,
        );

        hunks.push(DiffHunk {
            id,
            file_path: path.clone(),
            header: pending_hunk.header,
            old_start: pending_hunk.old_start,
            old_count: pending_hunk.old_count,
            new_start: pending_hunk.new_start,
            new_count: pending_hunk.new_count,
            section_header: pending_hunk.section_header,
            symbols,
            additions,
            deletions,
            lines: pending_hunk.lines,
        });
    }

    Some(DiffFile {
        path,
        old_path,
        status,
        is_binary: pending.is_binary,
        additions: total_additions,
        deletions: total_deletions,
        symbols: file_symbols,
        hunks,
    })
}

fn make_hunk_id(
    file_idx: usize,
    hunk_idx: usize,
    path: &str,
    old_start: u32,
    new_start: u32,
    header: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    hasher.update(b"\0");
    hasher.update(old_start.to_le_bytes());
    hasher.update(new_start.to_le_bytes());
    hasher.update(header.as_bytes());
    let digest = hasher.finalize();
    format!(
        "hunk-{file_idx}-{hunk_idx}-{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3]
    )
}

fn parse_diff_git_header(line: &str) -> Option<(String, String)> {
    let rest = line.strip_prefix("diff --git ")?;
    let (left, right) = split_two_git_paths(rest)?;
    Some((strip_diff_prefix(&left, "a/"), strip_diff_prefix(&right, "b/")))
}

fn split_two_git_paths(rest: &str) -> Option<(String, String)> {
    let rest = rest.trim();
    if rest.starts_with('"') {
        let (first, rem) = take_quoted_token(rest)?;
        let rem = rem.trim_start();
        let second = if rem.starts_with('"') {
            take_quoted_token(rem)?.0
        } else {
            rem.to_string()
        };
        return Some((first, second));
    }

    // Look for standard ` b/` boundary first so unquoted spaces inside paths work
    // when the right path carries the standard `b/` prefix.
    if let Some(pos) = rest.find(" b/") {
        let left = rest[..pos].to_string();
        let right = rest[pos + 1..].to_string();
        return Some((left, right));
    }

    let mut parts = rest.splitn(2, ' ');
    let left = parts.next()?.to_string();
    let right = parts.next()?.trim().to_string();
    if left.is_empty() || right.is_empty() {
        return None;
    }
    Some((left, right))
}

fn take_quoted_token(input: &str) -> Option<(String, &str)> {
    let mut chars = input.char_indices();
    let (_, first) = chars.next()?;
    if first != '"' {
        return None;
    }
    let mut out = String::new();
    let mut escaped = false;
    for (idx, ch) in chars {
        if escaped {
            match ch {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'r' => out.push('\r'),
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                other => out.push(other),
            }
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            return Some((out, &input[idx + 1..]));
        }
        out.push(ch);
    }
    None
}

fn parse_plus_minus_path(raw: &str) -> String {
    // Strip optional trailing timestamp separated by a tab.
    let without_ts = raw.split('\t').next().unwrap_or(raw).trim();
    let unquoted = unquote_git_path(without_ts);
    if unquoted == "/dev/null" {
        return unquoted;
    }
    if let Some(stripped) = unquoted.strip_prefix("a/") {
        return stripped.to_string();
    }
    if let Some(stripped) = unquoted.strip_prefix("b/") {
        return stripped.to_string();
    }
    unquoted
}

fn unquote_git_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('"') {
        if let Some((decoded, _)) = take_quoted_token(trimmed) {
            return decoded;
        }
    }
    trimmed.to_string()
}

fn strip_diff_prefix(path: &str, prefix: &str) -> String {
    path.strip_prefix(prefix).unwrap_or(path).to_string()
}

fn hunk_header_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$")
            .expect("valid hunk header regex")
    })
}

fn parse_hunk_header(line: &str) -> Option<PendingHunk> {
    let caps = hunk_header_regex().captures(line)?;
    let old_start: u32 = caps.get(1)?.as_str().parse().ok()?;
    let old_count: u32 = caps
        .get(2)
        .and_then(|m| m.as_str().parse().ok())
        .unwrap_or(1);
    let new_start: u32 = caps.get(3)?.as_str().parse().ok()?;
    let new_count: u32 = caps
        .get(4)
        .and_then(|m| m.as_str().parse().ok())
        .unwrap_or(1);
    let section_header = caps
        .get(5)
        .map(|m| m.as_str().trim())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Some(PendingHunk {
        header: line.to_string(),
        old_start,
        old_count,
        new_start,
        new_count,
        section_header,
        lines: Vec::new(),
        cur_old: if old_start == 0 { 1 } else { old_start },
        cur_new: if new_start == 0 { 1 } else { new_start },
        old_remaining: old_count,
        new_remaining: new_count,
    })
}

fn declaration_regexes() -> &'static [Regex] {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    RES.get_or_init(|| {
        [
            // Rust declarations
            r"\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|mod|type|const|static)\s+([A-Za-z_][A-Za-z0-9_]{2,})",
            r"\bimpl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]{2,})",
            // TypeScript / JavaScript declarations
            r"\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})",
            r"\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\s*(?::|=)",
            // Python declarations
            r"^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]{2,})",
            // Go declarations
            r"^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]{2,})\s*\(",
            r"^\s*type\s+([A-Za-z_][A-Za-z0-9_]{2,})\s+(?:struct|interface)\b",
            // SQL schema declarations
            r"(?i)\b(?:CREATE|ALTER)\s+(?:TABLE|VIEW|INDEX|FUNCTION)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]{2,})",
        ]
        .into_iter()
        .map(|pat| Regex::new(pat).expect("valid declaration regex"))
        .collect()
    })
}

/// Extract declared symbol names from a hunk's section header and lines.
pub fn extract_hunk_symbols(section_header: Option<&str>, lines: &[DiffLine]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut symbols = Vec::new();

    let mut push_from_text = |text: &str| {
        for re in declaration_regexes() {
            for caps in re.captures_iter(text) {
                if let Some(m) = caps.get(1) {
                    let sym = m.as_str();
                    if is_meaningful_symbol(sym) && seen.insert(sym.to_string()) {
                        symbols.push(sym.to_string());
                    }
                }
            }
        }
    };

    if let Some(header) = section_header {
        push_from_text(header);
    }

    for line in lines {
        let trimmed = line.content.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with("/*")
            || trimmed.starts_with('*')
            || trimmed.starts_with('#')
        {
            continue;
        }
        push_from_text(&line.content);
    }

    symbols
}

fn is_meaningful_symbol(sym: &str) -> bool {
    if sym.len() < 3 {
        return false;
    }
    !matches!(
        sym,
        "new"
            | "get"
            | "set"
            | "run"
            | "fmt"
            | "from"
            | "into"
            | "default"
            | "clone"
            | "drop"
            | "main"
            | "test"
            | "tests"
            | "init"
            | "self"
            | "Self"
            | "super"
            | "crate"
            | "pub"
            | "async"
            | "await"
            | "return"
            | "const"
            | "function"
            | "class"
            | "interface"
            | "type"
            | "enum"
            | "struct"
            | "trait"
            | "impl"
    )
}
