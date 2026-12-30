//! Recurring friction & suggested fixes logged by bots (`bot-fixes.json`).
//!
//! Kept at the store root beside `bot-suggestions`, written atomically under a
//! process lock, with secret and local-path scrubbing so private data never
//! lands in the store. Records written by a newer build stay untouched and
//! count as unreadable.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use anyhow::Result;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::items::one_line;
use super::refused;
use crate::sink::EventSink;
use crate::store::index;

/// Store file name at the TerminalX store root (`~/.raccoon/bot-fixes.json`).
pub const FILE_NAME: &str = "bot-fixes.json";
/// Event emitted to the window whenever the fixes list changes.
pub const EVENT: &str = "bot_fixes_changed";
/// Occurrences threshold that promotes a suggested fix to `needs_you`.
pub const PROMOTE_OCCURRENCES: u32 = 3;
/// Total lost minutes threshold that promotes a suggested fix to `needs_you`.
pub const PROMOTE_MINUTES: u32 = 15;

const TITLE_CHARS: usize = 200;
const SUMMARY_CHARS: usize = 400;
const PROJECT_CHARS: usize = 120;
const BOT_CHARS: usize = 80;
const PR_URL_CHARS: usize = 500;
const DIFF_MAX_BYTES: usize = 32 * 1024;
const MAX_FILES: usize = 50;
const MAX_OPEN: usize = 100;
const KEEP_CLOSED: usize = 50;

static LOCK: Mutex<()> = Mutex::new(());

static HOME_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:/Users/[^/\s"'`:;,)]+|/home/[^/\s"'`:;,)]+|(?i:[A-Z]:\\Users\\[^\\\s"'`:;,)]+))"#)
        .expect("home path scrubber regex compiles")
});

static BEARER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{12,}")
        .expect("bearer scrubber regex compiles")
});

static URL_CREDS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*://)([^/\s@:]+:[^/\s@]+)@")
        .expect("url credentials scrubber regex compiles")
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotFixState {
    NeedsYou,
    Suggested,
    InReview,
    Applied,
    Dismissed,
}

impl BotFixState {
    pub fn is_open(self) -> bool {
        matches!(self, Self::NeedsYou | Self::Suggested | Self::InReview)
    }

    pub fn is_closed(self) -> bool {
        matches!(self, Self::Applied | Self::Dismissed)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotFix {
    pub id: String,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default)]
    pub bots: Vec<String>,
    pub occurrences: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minutes_lost: Option<u32>,
    pub state: BotFixState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_preview: Option<String>,
    #[serde(default)]
    pub files_changed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default)]
pub struct LogInput {
    pub title: String,
    pub summary: String,
    pub project: Option<String>,
    pub bot: Option<String>,
    pub minutes_lost: Option<u32>,
    pub diff_preview: Option<String>,
    pub files_changed: Vec<String>,
    pub pr_url: Option<String>,
    pub state: Option<BotFixState>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct File {
    #[serde(default)]
    pub revision: u64,
    /// Kept as raw JSON values so records written by a newer build survive untouched.
    #[serde(default)]
    pub fixes: Vec<Value>,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, Value>,
}

impl File {
    pub fn readable(&self) -> Vec<BotFix> {
        self.fixes.iter().filter_map(|value| serde_json::from_value(value.clone()).ok()).collect()
    }

    pub fn unreadable(&self) -> usize {
        self.fixes.len().saturating_sub(self.readable().len())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixList {
    pub revision: u64,
    pub fixes: Vec<BotFix>,
    pub unreadable: usize,
}

/// Path to `bot-fixes.json` at the store root beside `bot-suggestions`.
pub fn path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join(FILE_NAME))
}

/// Read the fixes file as it is now; empty when none exists yet.
pub fn read() -> Result<File> {
    Ok(crate::store::read_json::<File>(&path()?)?.unwrap_or_default())
}

/// List every readable fix, newest updated first, along with the unreadable count.
pub fn listing() -> Result<FixList> {
    let file = read()?;
    let unreadable = file.unreadable();
    let mut fixes = file.readable();
    fixes.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.occurrences.cmp(&a.occurrences))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(FixList { revision: file.revision, fixes, unreadable })
}

/// Scrub secrets and local user home directory paths from text before persisting.
pub fn scrub_text(text: &str) -> String {
    let mut out = text.to_owned();
    if let Some(home) = dirs::home_dir().and_then(|dir| dir.to_str().map(str::to_owned)) {
        let trimmed = home.trim_end_matches(['/', '\\']);
        if trimmed.len() > 1 {
            out = out.replace(trimmed, "~");
        }
    }
    out = HOME_PATH_RE.replace_all(&out, "~").into_owned();
    out = BEARER_RE.replace_all(&out, "Bearer [redacted]").into_owned();
    out = URL_CREDS_RE.replace_all(&out, "${1}[redacted]@").into_owned();
    for secret in super::memory::secrets_in(&out) {
        if !secret.is_empty() {
            out = out.replace(&secret, "[redacted]");
        }
    }
    out
}

fn scrub_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed == "/dev/null" || trimmed.chars().any(char::is_control) {
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    let stripped = normalized
        .strip_prefix("a/")
        .or_else(|| normalized.strip_prefix("b/"))
        .or_else(|| normalized.strip_prefix("./"))
        .unwrap_or(&normalized);
    let scrubbed = scrub_text(stripped);
    if scrubbed.is_empty() {
        None
    } else {
        Some(scrubbed)
    }
}

/// Extract scrubbed relative file paths from a unified diff preview.
pub fn extract_diff_files(diff: &str) -> Vec<String> {
    let mut files = Vec::new();
    let mut push_unique = |candidate: &str| {
        if files.len() >= MAX_FILES {
            return;
        }
        if let Some(cleaned) = scrub_path(candidate) {
            if !files.iter().any(|existing| existing == &cleaned) {
                files.push(cleaned);
            }
        }
    };
    for line in diff.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some((_, right)) = rest.split_once(" b/") {
                push_unique(right);
            }
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            let path = rest.split('\t').next().unwrap_or(rest).trim();
            if path != "/dev/null" {
                push_unique(path);
            }
        }
    }
    files
}

fn truncate_diff(diff: &str) -> Option<String> {
    let trimmed = diff.trim();
    if trimmed.is_empty() {
        return None;
    }
    let scrubbed = scrub_text(trimmed);
    if scrubbed.len() <= DIFF_MAX_BYTES {
        return Some(scrubbed);
    }
    let mut end = DIFF_MAX_BYTES;
    while end > 0 && !scrubbed.is_char_boundary(end) {
        end -= 1;
    }
    Some(format!("{}\n… (truncated)", &scrubbed[..end]))
}

fn clean_pr_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(refused("A pull request link cannot be empty."));
    }
    if trimmed.chars().count() > PR_URL_CHARS
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
    {
        return Err(refused("A pull request link must be an http:// or https:// URL."));
    }
    Ok(scrub_text(trimmed))
}

fn normalize_key(value: &str) -> String {
    let collapsed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed
        .trim_end_matches(['.', '!', '?'])
        .trim()
        .to_ascii_lowercase()
}

fn dedup_key(title: &str, project: Option<&str>) -> (String, Option<String>) {
    (
        normalize_key(title),
        project.map(normalize_key).filter(|value| !value.is_empty()),
    )
}

fn merge_files(target: &mut Vec<String>, incoming: Vec<String>) {
    for path in incoming {
        if target.len() >= MAX_FILES {
            break;
        }
        if !target.iter().any(|existing| existing == &path) {
            target.push(path);
        }
    }
}

fn trim(file: &mut File) {
    let closed: Vec<usize> = file
        .fixes
        .iter()
        .enumerate()
        .filter(|(_, value)| {
            serde_json::from_value::<BotFix>((*value).clone())
                .is_ok_and(|fix| fix.state.is_closed())
        })
        .map(|(at, _)| at)
        .collect();
    if closed.len() > KEEP_CLOSED {
        let drop_indices: Vec<usize> = closed[..closed.len() - KEEP_CLOSED].to_vec();
        let mut at = 0;
        file.fixes.retain(|_| {
            let keep = !drop_indices.contains(&at);
            at += 1;
            keep
        });
    }
}

fn change<T>(sink: Option<&dyn EventSink>, f: impl FnOnce(&mut File) -> Result<T>) -> Result<T> {
    let _lock = LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut file = read()?;
    let before = file.fixes.clone();
    let out = f(&mut file)?;
    if before != file.fixes {
        file.revision = file.revision.saturating_add(1);
        trim(&mut file);
        let file_path = path()?;
        if let Some(parent) = file_path.parent() {
            crate::store::ensure_dir(parent.to_path_buf())?;
        }
        crate::store::write_json(&file_path, &file)?;
        if let Some(sink) = sink {
            sink.emit(EVENT, &json!({"revision": file.revision}));
        }
    }
    Ok(out)
}

/// Log a recurring friction or suggested fix, deduplicating into any matching open fix.
pub fn log(sink: &dyn EventSink, input: LogInput) -> Result<BotFix> {
    if matches!(input.state, Some(BotFixState::Applied | BotFixState::Dismissed)) {
        return Err(refused("New fixes cannot be logged directly as applied or dismissed."));
    }
    let title = scrub_text(&one_line("A fix's title", &input.title, TITLE_CHARS)?);
    let summary = scrub_text(&one_line("A fix's summary", &input.summary, SUMMARY_CHARS)?);
    let project = match input.project.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(scrub_text(&one_line("A fix's project", value, PROJECT_CHARS)?)),
        None => None,
    };
    let bot = match input.bot.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(scrub_text(&one_line("A bot's name", value, BOT_CHARS)?)),
        None => None,
    };
    let pr_url = match input.pr_url.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(clean_pr_url(value)?),
        None => None,
    };
    let minutes_lost = input.minutes_lost.filter(|minutes| *minutes > 0);
    let diff_preview = input.diff_preview.as_deref().and_then(truncate_diff);
    let mut files_changed = Vec::new();
    for raw in &input.files_changed {
        if let Some(cleaned) = scrub_path(raw) {
            merge_files(&mut files_changed, vec![cleaned]);
        }
    }
    if let Some(diff) = diff_preview.as_deref() {
        merge_files(&mut files_changed, extract_diff_files(diff));
    }

    let key = dedup_key(&title, project.as_deref());
    let now = index::now();

    change(Some(sink), |file| {
        for value in &mut file.fixes {
            let Ok(mut existing) = serde_json::from_value::<BotFix>(value.clone()) else { continue };
            if existing.state.is_open() && dedup_key(&existing.title, existing.project.as_deref()) == key {
                existing.occurrences = existing.occurrences.saturating_add(1);
                if let Some(bot_name) = &bot {
                    if !existing.bots.iter().any(|known| known.eq_ignore_ascii_case(bot_name)) {
                        existing.bots.push(bot_name.clone());
                    }
                }
                if let Some(minutes) = minutes_lost {
                    existing.minutes_lost = Some(existing.minutes_lost.unwrap_or(0).saturating_add(minutes));
                }
                if let Some(diff) = diff_preview.clone() {
                    existing.diff_preview = Some(diff);
                }
                if !files_changed.is_empty() {
                    merge_files(&mut existing.files_changed, files_changed.clone());
                }
                if existing.pr_url.is_none() {
                    existing.pr_url = pr_url.clone();
                }
                if existing.state == BotFixState::Suggested
                    && (input.state == Some(BotFixState::NeedsYou)
                        || existing.occurrences >= PROMOTE_OCCURRENCES
                        || existing.minutes_lost.unwrap_or(0) >= PROMOTE_MINUTES)
                {
                    existing.state = BotFixState::NeedsYou;
                }
                existing.updated_at = now.clone();
                *value = serde_json::to_value(&existing)?;
                return Ok(existing);
            }
        }

        let open_count = file.readable().into_iter().filter(|fix| fix.state.is_open()).count();
        if open_count >= MAX_OPEN {
            return Err(refused(format!(
                "{MAX_OPEN} fixes are already open: apply or dismiss some before logging more."
            )));
        }
        let state = input.state.unwrap_or_else(|| {
            if minutes_lost.unwrap_or(0) >= PROMOTE_MINUTES {
                BotFixState::NeedsYou
            } else {
                BotFixState::Suggested
            }
        });
        let fix = BotFix {
            id: format!("fix-{}", uuid::Uuid::now_v7()),
            title,
            summary,
            project,
            bots: bot.into_iter().collect(),
            occurrences: 1,
            minutes_lost,
            state,
            diff_preview,
            files_changed,
            pr_url,
            created_at: now.clone(),
            updated_at: now,
            unknown: BTreeMap::new(),
        };
        file.fixes.push(serde_json::to_value(&fix)?);
        Ok(fix)
    })
}

/// Dismiss an open fix so it no longer asks for review.
pub fn dismiss(sink: &dyn EventSink, id: &str) -> Result<BotFix> {
    let target = id.trim();
    if target.is_empty() {
        return Err(refused("A fix id is required."));
    }
    change(Some(sink), |file| {
        let at = file
            .fixes
            .iter()
            .position(|value| value["id"].as_str() == Some(target))
            .ok_or_else(|| refused(format!("No fix has the id {target}.")))?;
        let mut fix: BotFix = serde_json::from_value(file.fixes[at].clone())
            .map_err(|_| refused("That fix was saved by a newer TerminalX and is kept as it is."))?;
        match fix.state {
            BotFixState::Applied => return Err(refused("That fix was already applied.")),
            BotFixState::Dismissed => return Err(refused("That fix was already dismissed.")),
            _ => {}
        }
        fix.state = BotFixState::Dismissed;
        fix.updated_at = index::now();
        file.fixes[at] = serde_json::to_value(&fix)?;
        Ok(fix)
    })
}

/// Move an open fix to `in_review` (opening a pull request) or mark it `applied`.
pub fn apply(sink: &dyn EventSink, id: &str, pr_url: Option<&str>, mark_applied: bool) -> Result<BotFix> {
    let target = id.trim();
    if target.is_empty() {
        return Err(refused("A fix id is required."));
    }
    let clean_url = match pr_url.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(clean_pr_url(value)?),
        None => None,
    };
    change(Some(sink), |file| {
        let at = file
            .fixes
            .iter()
            .position(|value| value["id"].as_str() == Some(target))
            .ok_or_else(|| refused(format!("No fix has the id {target}.")))?;
        let mut fix: BotFix = serde_json::from_value(file.fixes[at].clone())
            .map_err(|_| refused("That fix was saved by a newer TerminalX and is kept as it is."))?;
        match fix.state {
            BotFixState::Applied => return Err(refused("That fix was already applied.")),
            BotFixState::Dismissed => return Err(refused("That fix was already dismissed.")),
            _ => {}
        }
        if let Some(url) = clean_url {
            fix.pr_url = Some(url);
        }
        fix.state = if mark_applied {
            BotFixState::Applied
        } else {
            BotFixState::InReview
        };
        fix.updated_at = index::now();
        file.fixes[at] = serde_json::to_value(&fix)?;
        Ok(fix)
    })
}

/// Runtime operations for the desktop window (`bots_call`), or `None` for any other operation.
pub fn runtime_call(manager: &crate::session::SessionManager, operation: &str, params: &Value) -> Option<Result<Value>> {
    if !matches!(operation, "fixes" | "fixDismiss" | "fixApply") {
        return None;
    }
    Some((|| {
        super::require_enabled()?;
        match operation {
            "fixes" => Ok(serde_json::to_value(listing()?)?),
            "fixDismiss" => {
                let id = params["id"].as_str().ok_or_else(|| refused("id must be a string"))?;
                let fix = dismiss(manager.sink().as_ref(), id)?;
                Ok(json!({"fix": fix}))
            }
            "fixApply" => {
                let id = params["id"].as_str().ok_or_else(|| refused("id must be a string"))?;
                let pr_url = params["prUrl"].as_str();
                let mark_applied = params["markApplied"].as_bool().unwrap_or(false);
                let fix = apply(manager.sink().as_ref(), id, pr_url, mark_applied)?;
                Ok(json!({"fix": fix}))
            }
            _ => unreachable!(),
        }
    })())
}

#[cfg(test)]
#[path = "fixes_tests.rs"]
mod tests;
