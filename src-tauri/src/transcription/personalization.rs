//! Offline, opt-in dictation personalization. Independently implemented after
//! studying Juno's context and correction design; no Juno code or data copied.
//! Raw dictations and contextual text are deliberately never persisted here.
use anyhow::{bail, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

static LOCK: Mutex<()> = Mutex::new(());
static FILLERS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:umm+|uhh+|um|uh)\b[, ]*").unwrap());
static CLOCK_RETAKE_RE: LazyLock<Regex> = LazyLock::new(|| {
    let time = r"(?:(?:0?[1-9]|1[0-2])(?::[0-5][0-9])?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:am|pm)";
    Regex::new(&format!(r"(?i)\b{time}[,.]?\s+scratch that\s+({time})\b")).unwrap()
});
static FILE_EXT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b([A-Za-z][A-Za-z0-9_-]*) dot (tsx|ts|jsx|js|rs|py|json|md|toml|yaml|yml|html|css)\b",
    )
    .unwrap()
});
static NUMBER_WORD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bnumber (zero|one|two|three|four|five|six|seven|eight|nine|ten)\b").unwrap()
});
static CODE_CASE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(snake|camel|pascal|kebab) case ([a-z]+(?: [a-z]+){0,7}) end case\b")
        .unwrap()
});
static AT_FILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bat file ([a-zA-Z0-9_./-]+\.[a-zA-Z]+)\b").unwrap());
static NORMALIZE_PAIRS: LazyLock<Vec<(String, String)>> = LazyLock::new(|| {
    [
        ("open parenthesis", "("),
        ("close parenthesis", ")"),
        ("double equals", "=="),
        ("arrow operator", "=>"),
    ]
    .into_iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect()
});
const MAX_ENTRIES: usize = 1000;
const MAX_TERMS: usize = 64;
const MAX_PROMPT_BYTES: usize = 200;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    pub context: bool,
    pub project: bool,
    pub project_symbols: bool,
    pub session: bool,
    pub terminal: bool,
    pub composer: bool,
    pub remote_context: bool,
    pub dictionary: bool,
    pub replacements: bool,
    pub snippets: bool,
    pub learn: bool,
    pub guards: bool,
    pub noise_guard: bool,
    pub identifier_repair: bool,
    pub retakes: bool,
    pub normalize: bool,
    pub code: bool,
    pub fillers: bool,
    pub hex_bridge: bool,
    pub language: Option<String>,
    pub sensitive_targets: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Vocabulary,
    Replacement,
    Snippet,
    Learned,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    pub id: String,
    pub kind: Kind,
    #[serde(default)]
    pub heard: String,
    pub written: String,
    #[serde(default)]
    pub sounds_like: Vec<String>,
    #[serde(default)]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Personalization {
    #[serde(default)]
    pub revision: u64,
    pub options: Options,
    pub entries: Vec<Entry>,
}

/// Deliberately rejects whole input on a secret marker, before tokenization.
/// This is defense in depth: callers must never read ignored-file contents.
pub fn is_sensitive(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.contains("token=") || compact.contains("token:") {
        return true;
    }
    // Keep token-prefix literals NUL-separated in a single .rodata string so
    // ThinLTO string packing cannot abut "sk-" against adjacent prefixes into
    // a 32+ character run that trips the release secret scanner.
    const SENSITIVE_FRAGMENTS: &str = "\
        .env\0private key\0password\0passphrase\0passcode\0one-time-code\0one time code\0\
        passwd\0api_key\0apikey\0api-key\0access_token\0secret\0bearer \0sk-\0ghp_\0\
        github_pat_\0xoxb-\0xoxp-\0akia\0authorization:\0token=\0token:\0eyj\0://";
    if SENSITIVE_FRAGMENTS.split('\0').any(|s| lower.contains(s)) {
        return true;
    }
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '=' && c != '/')
        .any(|word| {
            let digits = word.chars().filter(char::is_ascii_digit).count();
            let longest = word
                .split(|c: char| !c.is_ascii_digit())
                .map(str::len)
                .max()
                .unwrap_or(0);
            longest >= 6
                || (word.len() >= 24 && digits >= 3)
                || (word.len() >= 40 && !word.contains('_') && !word.contains('/'))
        })
}

pub fn validate(data: &Personalization) -> Result<()> {
    if data.entries.len() > MAX_ENTRIES {
        bail!("At most {MAX_ENTRIES} personalization entries are allowed");
    }
    if let Some(language) = &data.options.language {
        if language.is_empty()
            || language.len() > 12
            || !language
                .chars()
                .all(|c| c.is_ascii_alphabetic() || c == '-')
        {
            bail!("Invalid language code");
        }
    }
    if data.options.sensitive_targets.len() > 100
        || data.options.sensitive_targets.iter().any(|s| {
            s.is_empty() || s.len() > 200 || (uuid::Uuid::parse_str(s).is_err() && is_sensitive(s))
        })
    {
        bail!("Invalid sensitive target list");
    }
    let mut ids = HashSet::new();
    for entry in &data.entries {
        if entry.id.is_empty()
            || entry.id.len() > 100
            || (uuid::Uuid::parse_str(&entry.id).is_err() && is_sensitive(&entry.id))
            || !ids.insert(&entry.id)
        {
            bail!("Entry IDs must be unique and bounded");
        }
        if entry.written.trim().is_empty()
            || (entry.kind != Kind::Vocabulary && entry.heard.trim().is_empty())
        {
            bail!("Entry text must not be empty");
        }
        if entry.sounds_like.len() > 10 {
            bail!("At most 10 pronunciation spellings are allowed");
        }
        let limit = if entry.kind == Kind::Snippet {
            4096
        } else {
            120
        };
        if entry.written.len() > limit
            || entry.heard.len() > 120
            || entry
                .sounds_like
                .iter()
                .any(|s| s.trim().is_empty() || s.len() > 120)
            || entry.project.as_ref().is_some_and(|p| {
                p.is_empty()
                    || p.len() > 512
                    || (uuid::Uuid::parse_str(p).is_err() && is_sensitive(p))
            })
        {
            bail!("Entry exceeds its size limit");
        }
        if std::iter::once(&entry.written)
            .chain(std::iter::once(&entry.heard))
            .chain(entry.sounds_like.iter())
            .any(|s| is_sensitive(s) || s.chars().any(|c| c.is_control() && c != '\n' && c != '\t'))
        {
            bail!("Potential secret or unsafe text cannot be stored");
        }
    }
    Ok(())
}

pub fn load() -> Result<Personalization> {
    let path = crate::store::root()?.join("transcription-personalization.json");
    load_path(&path)
}
fn load_path(path: &std::path::Path) -> Result<Personalization> {
    if std::fs::metadata(path).is_ok_and(|m| m.len() > 5_000_000) {
        bail!("Personalization file exceeds size limit");
    }
    let data = crate::store::read_json(path)?.unwrap_or_default();
    validate(&data)?;
    Ok(data)
}
fn save_unlocked(data: &Personalization) -> Result<()> {
    save_path(
        &crate::store::root()?.join("transcription-personalization.json"),
        data,
    )
}
fn save_path(path: &std::path::Path, data: &Personalization) -> Result<()> {
    validate(data)?;
    crate::store::write_json(path, data)
}
fn next_revision(revision: u64) -> Result<u64> {
    revision
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("Personalization revision exhausted"))
}
/// Reject stale whole-document edits instead of losing concurrently learned rows.
pub fn save_revision(data: &Personalization) -> Result<Personalization> {
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    save_revision_path(
        &crate::store::root()?.join("transcription-personalization.json"),
        data,
    )
}
fn save_revision_path(path: &std::path::Path, data: &Personalization) -> Result<Personalization> {
    let current = load_path(path)?;
    if data.revision != current.revision {
        bail!(
            "Personalization changed since this page loaded. Reload settings and retry your edit."
        );
    }
    let mut updated = data.clone();
    updated.revision = next_revision(current.revision)?;
    save_path(path, &updated)?;
    Ok(updated)
}
pub fn reset() -> Result<()> {
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let current = load()?;
    save_unlocked(&Personalization {
        revision: next_revision(current.revision)?,
        ..Default::default()
    })
}
fn scoped(entry: &Entry, project: Option<&str>) -> bool {
    entry.project.is_none() || entry.project.as_deref() == project
}

/// Ranked explicit vocabulary first, then identifier-like contextual words.
/// Input context is ephemeral, source-gated by the caller and capped here.
pub fn compile(data: &Personalization, project: Option<&str>, context: &[String]) -> Vec<String> {
    let mut candidates = Vec::new();
    for entry in &data.entries {
        if scoped(entry, project)
            && ((data.options.dictionary && entry.kind == Kind::Vocabulary)
                || (data.options.learn && entry.kind == Kind::Learned))
        {
            candidates.push((100_u8, entry.written.clone()));
        }
    }
    if data.options.context {
        for source in context.iter().take(128) {
            if source.len() > 16384 || is_sensitive(source) {
                continue;
            }
            for term in source
                .split(|c: char| !c.is_alphanumeric() && !"_./-@".contains(c))
                .take(512)
            {
                let proper = term.chars().skip(1).any(char::is_uppercase);
                let identifier = term.contains(['_', '/', '.']) || term.starts_with('@');
                if (proper || identifier)
                    && (3..=80).contains(&term.len())
                    && term.chars().any(char::is_alphabetic)
                {
                    candidates.push((if identifier { 80 } else { 50 }, term.to_string()));
                }
            }
        }
    }
    candidates.sort_by_key(|a| std::cmp::Reverse(a.0));
    let mut seen = HashSet::new();
    let mut bytes = 0;
    candidates
        .into_iter()
        .filter_map(|(_, term)| {
            if is_sensitive(&term)
                || term.len() > 120
                || !seen.insert(term.to_lowercase())
                || bytes + term.len() + 2 > MAX_PROMPT_BYTES
            {
                return None;
            }
            bytes += term.len() + 2;
            Some(term)
        })
        .take(MAX_TERMS)
        .collect()
}

fn word_boundary(c: Option<char>) -> bool {
    c.is_none_or(|c| !c.is_alphanumeric() && c != '_')
}
/// One pass against original text: inserted snippets never trigger replacements.
fn replace_entries(text: &str, pairs: &[(String, String)]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let found = pairs.iter().find(|(heard, _)| {
            let end = i + heard.len();
            text.get(i..end)
                .is_some_and(|s| s.eq_ignore_ascii_case(heard))
                && word_boundary(text[..i].chars().next_back())
                && word_boundary(text.get(end..).and_then(|s| s.chars().next()))
        });
        if let Some((heard, written)) = found {
            out.push_str(written);
            i += heard.len();
        } else {
            let c = text[i..].chars().next().unwrap();
            out.push(c);
            i += c.len_utf8();
        }
    }
    out
}

#[allow(dead_code)]
pub fn process(
    raw: &str,
    data: &Personalization,
    project: Option<&str>,
    terms: &[String],
) -> String {
    process_with_repair(raw, data, project, terms, terms)
}

/// Full deterministic post-ASR processing pass. `prompt_terms` feeds Whisper's
/// prompt-echo guard, while `repair_terms` feeds the opt-in conservative
/// identifier/filename repair pass (which also benefits streaming models that
/// expose no native vocabulary bias prompt).
pub fn process_with_repair(
    raw: &str,
    data: &Personalization,
    project: Option<&str>,
    prompt_terms: &[String],
    repair_terms: &[String],
) -> String {
    if raw.len() > 65536 {
        return raw.to_string();
    }
    let mut text = raw.to_string();
    if data.options.guards {
        // Only exact, long prompt echoes. Never blacklist common spoken phrases
        // without a runtime no-speech signal (the runtime does not expose one).
        let prompt = prompt_terms.join(", ");
        if prompt_terms.len() >= 3 && prompt.len() >= 40 {
            if text.trim() == prompt {
                return String::new();
            }
            if let Some(rest) = text.strip_prefix(&(prompt + ". ")) {
                text = rest.to_string();
            }
        }
    }
    if data.options.guards {
        text = collapse_loop(&text);
    }
    if data.options.retakes {
        text = retake(&text);
    }
    if data.options.normalize {
        text = normalize(&text);
    }
    if data.options.code {
        text = code(&text);
    }
    if data.options.fillers {
        // Only isolated hesitation tokens, not ordinary words such as "like".
        text = FILLERS_RE.replace_all(&text, "").into_owned();
    }
    let mut pairs = Vec::new();
    // Project entries take precedence over global entries at equal length.
    let mut entries: Vec<_> = data.entries.iter().filter(|e| scoped(e, project)).collect();
    entries.sort_by_key(|e| e.project.is_none());
    for e in entries {
        let enabled = match e.kind {
            Kind::Vocabulary => data.options.dictionary,
            Kind::Replacement => data.options.replacements,
            Kind::Snippet => data.options.snippets,
            Kind::Learned => data.options.learn,
        };
        if !enabled || is_sensitive(&e.written) {
            continue;
        }
        if !e.heard.is_empty() {
            pairs.push((e.heard.clone(), e.written.clone()));
        }
        if e.kind == Kind::Vocabulary {
            pairs.push((e.written.clone(), e.written.clone()));
            for alias in &e.sounds_like {
                pairs.push((alias.clone(), e.written.clone()));
            }
        }
    }
    pairs.sort_by_key(|(heard, _)| std::cmp::Reverse(heard.len()));
    let mut out = replace_entries(&text, &pairs);
    if data.options.identifier_repair && !repair_terms.is_empty() {
        out = repair_identifiers(&out, repair_terms);
    }
    out
}

/// Split a code symbol or filename stem into lowercase spoken word tokens
/// (e.g. `SessionManager` -> `["session", "manager"]`, `skills-lock` -> `["skills", "lock"]`).
pub(crate) fn split_identifier_tokens(ident: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    for part in ident.split(|c: char| !c.is_ascii_alphanumeric()) {
        if part.is_empty() {
            continue;
        }
        let chars: Vec<char> = part.chars().collect();
        let mut start = 0;
        for i in 1..chars.len() {
            let prev = chars[i - 1];
            let curr = chars[i];
            let next = chars.get(i + 1).copied();
            let boundary = (prev.is_ascii_lowercase() && curr.is_ascii_uppercase())
                || (prev.is_ascii_uppercase()
                    && curr.is_ascii_uppercase()
                    && next.is_some_and(|n| n.is_ascii_lowercase()))
                || (prev.is_ascii_alphabetic() && curr.is_ascii_digit())
                || (prev.is_ascii_digit() && curr.is_ascii_alphabetic());
            if boundary {
                tokens.push(chars[start..i].iter().collect::<String>().to_ascii_lowercase());
                start = i;
            }
        }
        tokens.push(chars[start..].iter().collect::<String>().to_ascii_lowercase());
    }
    tokens
}

fn is_common_prose_word(word: &str) -> bool {
    matches!(
        word,
        "a" | "an" | "and" | "are" | "as" | "at" | "be" | "by" | "can" | "do" | "for" | "from"
            | "get" | "go" | "has" | "have" | "if" | "in" | "into" | "is" | "it" | "let" | "make"
            | "may" | "more" | "new" | "no" | "not" | "now" | "of" | "off" | "on" | "one" | "only"
            | "open" | "or" | "out" | "run" | "see" | "set" | "show" | "some" | "start" | "stop"
            | "take" | "that" | "the" | "then" | "this" | "to" | "try" | "two" | "up" | "use"
            | "very" | "was" | "we" | "what" | "when" | "will" | "with" | "you" | "your" | "all"
            | "any" | "but" | "each" | "end" | "add" | "check" | "fix" | "file" | "files"
            | "list" | "test" | "tests" | "work" | "code" | "data" | "text" | "time" | "name"
            | "line" | "mode" | "type" | "view" | "page" | "item" | "user" | "path" | "next"
            | "last" | "first" | "main" | "home" | "back" | "down" | "left" | "right" | "here"
            | "there" | "just" | "like" | "also" | "need" | "want" | "good" | "best" | "should"
            | "would" | "could" | "about" | "after" | "before" | "other" | "where" | "which"
            | "while" | "value" | "state" | "error" | "index" | "default" | "read" | "write"
            | "send" | "load" | "save" | "build" | "close" | "clear" | "reset" | "update"
    )
}

fn is_safe_repair_tokens(tokens: &[String]) -> bool {
    if !(2..=6).contains(&tokens.len()) {
        return false;
    }
    let total_len: usize = tokens.iter().map(String::len).sum();
    if total_len < 8 {
        return false;
    }
    let has_substantial_word = tokens.iter().any(|t| t.len() >= 5) || (tokens.len() >= 3 && total_len >= 10);
    if !has_substantial_word {
        return false;
    }
    // Never rewrite phrases built entirely from common English prose words.
    tokens.iter().any(|t| !is_common_prose_word(t))
}

fn edit_distance_is_one(a: &str, b: &str) -> bool {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let diff = a.len().abs_diff(b.len());
    if diff > 1 {
        return false;
    }
    if a.len() == b.len() {
        let mut mismatches = 0;
        for (x, y) in a.iter().zip(&b) {
            if x != y {
                mismatches += 1;
                if mismatches > 1 {
                    return false;
                }
            }
        }
        return mismatches == 1;
    }
    let (shorter, longer) = if a.len() < b.len() { (&a, &b) } else { (&b, &a) };
    let (mut i, mut j, mut skipped) = (0, 0, false);
    while i < shorter.len() && j < longer.len() {
        if shorter[i] == longer[j] {
            i += 1;
            j += 1;
        } else if !skipped {
            skipped = true;
            j += 1;
        } else {
            return false;
        }
    }
    true
}

#[derive(Clone)]
struct RepairEntry {
    tokens: Vec<String>,
    replacement: String,
    priority: u8,
    allow_fuzzy: bool,
}

fn insert_repair_candidate(
    map: &mut std::collections::HashMap<Vec<String>, Option<RepairEntry>>,
    tokens: Vec<String>,
    replacement: String,
    priority: u8,
    allow_fuzzy: bool,
) {
    if tokens.is_empty() || replacement.is_empty() {
        return;
    }
    match map.get_mut(&tokens) {
        None => {
            map.insert(
                tokens.clone(),
                Some(RepairEntry { tokens, replacement, priority, allow_fuzzy }),
            );
        }
        Some(slot) => {
            let Some(existing) = slot.as_ref() else {
                return;
            };
            if existing.replacement == replacement {
                if priority > existing.priority {
                    *slot = Some(RepairEntry { tokens, replacement, priority, allow_fuzzy });
                }
            } else if priority > existing.priority {
                *slot = Some(RepairEntry { tokens, replacement, priority, allow_fuzzy });
            } else if priority == existing.priority {
                // Ambiguous mapping at equal priority: refuse to guess.
                *slot = None;
            }
        }
    }
}

/// Conservative post-ASR identifier and filename repair using project filenames
/// and harvested code symbols. Matches spoken spaced/lowercase variants (such
/// as `"session manager"` -> `"SessionManager"` or `"skills lock"` ->
/// `"skills-lock.json"`) without rewriting ordinary English prose.
pub fn repair_identifiers(text: &str, candidates: &[String]) -> String {
    if text.is_empty() || text.len() > 65536 || candidates.is_empty() {
        return text.to_string();
    }
    let mut exact_map: std::collections::HashMap<Vec<String>, Option<RepairEntry>> =
        std::collections::HashMap::new();
    let mut joined_map: std::collections::HashMap<String, Option<(u8, String)>> =
        std::collections::HashMap::new();

    for cand in candidates.iter().take(256) {
        let cand = cand.trim();
        if cand.len() < 4 || cand.len() > 120 || is_sensitive(cand) {
            continue;
        }
        let path = std::path::Path::new(cand);
        let basename = path.file_name().and_then(|s| s.to_str()).unwrap_or(cand);
        let has_file_ext = path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| (1..=8).contains(&ext.len()) && ext.chars().all(|c| c.is_ascii_alphanumeric()));

        if has_file_ext {
            let ext = path.extension().and_then(|s| s.to_str()).unwrap().to_ascii_lowercase();
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let stem_tokens = split_identifier_tokens(stem);
            if !stem_tokens.is_empty() && stem_tokens.len() <= 5 {
                let mut with_ext = stem_tokens.clone();
                with_ext.push(ext.clone());
                insert_repair_candidate(&mut exact_map, with_ext, basename.to_string(), 3, false);

                let mut with_dot_ext = stem_tokens.clone();
                with_dot_ext.push("dot".into());
                with_dot_ext.push(ext);
                insert_repair_candidate(&mut exact_map, with_dot_ext, basename.to_string(), 3, false);

                // Bare stem matching requires a distinctive multi-token filename stem
                // (e.g. "skills-lock.json" -> ["skills", "lock"]), never bare single words
                // like "dictation" -> "Dictation.tsx".
                if is_safe_repair_tokens(&stem_tokens) {
                    insert_repair_candidate(&mut exact_map, stem_tokens.clone(), basename.to_string(), 1, true);
                    let joined = stem_tokens.concat();
                    if joined.len() >= 8 {
                        match joined_map.get_mut(&joined) {
                            None => { joined_map.insert(joined, Some((1, basename.to_string()))); }
                            Some(Some((p, existing))) if *existing != basename => {
                                if 1 > *p { *p = 1; *existing = basename.to_string(); }
                                else if *p == 1 { joined_map.insert(joined, None); }
                            }
                            _ => {}
                        }
                    }
                }
            }
        } else {
            let tokens = split_identifier_tokens(cand);
            if is_safe_repair_tokens(&tokens) {
                insert_repair_candidate(&mut exact_map, tokens.clone(), cand.to_string(), 2, true);
                let joined = tokens.concat();
                if joined.len() >= 8 {
                    match joined_map.get_mut(&joined) {
                        None => { joined_map.insert(joined, Some((2, cand.to_string()))); }
                        Some(slot) => match slot.as_ref() {
                            Some((_, existing)) if existing == cand => {}
                            Some((p, _)) if 2 > *p => { *slot = Some((2, cand.to_string())); }
                            Some((p, _)) if *p == 2 => { *slot = None; }
                            _ => {}
                        },
                    }
                }
            } else if tokens.len() == 1
                && cand.len() >= 6
                && cand.chars().skip(1).any(char::is_uppercase)
                && !is_common_prose_word(&tokens[0])
            {
                // Distinctive single-token mixed-case identifier such as "TerminalX".
                insert_repair_candidate(&mut exact_map, tokens, cand.to_string(), 2, false);
            }
        }
    }

    let fuzzy_entries: Vec<RepairEntry> = exact_map
        .values()
        .flatten()
        .filter(|e| e.allow_fuzzy && e.tokens.len() >= 2)
        .cloned()
        .collect();

    if exact_map.is_empty() && joined_map.is_empty() {
        return text.to_string();
    }

    // Extract word spans while keeping surrounding punctuation and whitespace intact.
    struct WordSpan<'a> {
        start: usize,
        end: usize,
        raw: &'a str,
        lower: String,
    }
    let mut words = Vec::new();
    let bytes = text.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() {
        while pos < bytes.len() && text[pos..].chars().next().is_some_and(char::is_whitespace) {
            pos += text[pos..].chars().next().unwrap().len_utf8();
        }
        if pos >= bytes.len() {
            break;
        }
        let token_start = pos;
        while pos < bytes.len() && text[pos..].chars().next().is_some_and(|c| !c.is_whitespace()) {
            pos += text[pos..].chars().next().unwrap().len_utf8();
        }
        let chunk = &text[token_start..pos];
        let lead = chunk.len() - chunk.trim_start_matches(|c: char| !c.is_alphanumeric() && c != '_').len();
        let trimmed = chunk[lead..].trim_end_matches(|c: char| !c.is_alphanumeric() && c != '_');
        if !trimmed.is_empty() {
            let start = token_start + lead;
            let end = start + trimmed.len();
            words.push(WordSpan {
                start,
                end,
                raw: trimmed,
                lower: trimmed.to_ascii_lowercase(),
            });
        }
    }

    if words.is_empty() {
        return text.to_string();
    }

    let mut out = String::with_capacity(text.len() + 32);
    let mut cursor = 0;
    let mut i = 0;
    while i < words.len() {
        let mut matched: Option<(usize, String)> = None;
        let max_len = (words.len() - i).min(6);
        for len in (1..=max_len).rev() {
            // Require strictly horizontal whitespace between words (never cross punctuation or newlines).
            let contiguous = (0..len - 1).all(|k| {
                let between = &text[words[i + k].end..words[i + k + 1].start];
                !between.is_empty() && between.chars().all(|c| c == ' ' || c == '\t')
            });
            if !contiguous {
                continue;
            }
            // Skip spans that are already formatted as code identifiers/paths.
            if (0..len).any(|k| {
                let raw = words[i + k].raw;
                raw.contains(['_', '/']) || raw.contains('.') || raw.chars().skip(1).any(char::is_uppercase)
            }) {
                continue;
            }

            let window_tokens: Vec<String> = (0..len).map(|k| words[i + k].lower.clone()).collect();
            if let Some(Some(entry)) = exact_map.get(&window_tokens) {
                matched = Some((len, entry.replacement.clone()));
                break;
            }
            if len == 1 {
                if let Some(Some((_, repl))) = joined_map.get(&window_tokens[0]) {
                    matched = Some((1, repl.clone()));
                    break;
                }
            } else {
                // Conservative fuzzy match: all tokens except at most one (len >= 5, same first
                // letter, edit distance == 1, not a common prose word) must match exactly.
                let mut fuzzy_hit: Option<&RepairEntry> = None;
                let mut ambiguous = false;
                for entry in &fuzzy_entries {
                    if entry.tokens.len() != len {
                        continue;
                    }
                    let mut diff_count = 0;
                    let mut ok = true;
                    for (spoken, target) in window_tokens.iter().zip(&entry.tokens) {
                        if spoken == target {
                            continue;
                        }
                        diff_count += 1;
                        if diff_count > 1
                            || spoken.len() < 5
                            || target.len() < 5
                            || is_common_prose_word(spoken)
                            || spoken.as_bytes().first() != target.as_bytes().first()
                            || !edit_distance_is_one(spoken, target)
                        {
                            ok = false;
                            break;
                        }
                    }
                    if ok && diff_count == 1 {
                        if let Some(prev) = fuzzy_hit {
                            if prev.replacement != entry.replacement {
                                ambiguous = true;
                                break;
                            }
                        } else {
                            fuzzy_hit = Some(entry);
                        }
                    }
                }
                if !ambiguous {
                    if let Some(hit) = fuzzy_hit {
                        matched = Some((len, hit.replacement.clone()));
                        break;
                    }
                }
            }
        }

        if let Some((len, replacement)) = matched {
            out.push_str(&text[cursor..words[i].start]);
            out.push_str(&replacement);
            cursor = words[i + len - 1].end;
            i += len;
        } else {
            i += 1;
        }
    }
    out.push_str(&text[cursor..]);
    out
}

/// Collapse only a whole-utterance exact loop, at least four repetitions of
/// six words. Short intentional repetitions remain intact.
fn collapse_loop(text: &str) -> String {
    let words: Vec<_> = text.split_whitespace().collect();
    if words.len() < 24 {
        return text.to_string();
    }
    for period in 6..=words.len() / 4 {
        if words.len().is_multiple_of(period)
            && words.chunks(period).all(|chunk| chunk == &words[..period])
        {
            return words[..period].join(" ");
        }
    }
    text.to_string()
}

fn retake(text: &str) -> String {
    // A clock time replacing a clock time has an explicit, bounded slot.
    // Requiring am/pm on both sides avoids interpreting ordinary prose as a
    // numeric correction. Do not touch multiple markers in one utterance.
    if text.to_ascii_lowercase().matches("scratch that").count() == 1
        && CLOCK_RETAKE_RE.is_match(text)
    {
        return CLOCK_RETAKE_RE.replace(text, "$1").into_owned();
    }
    // Require an exact marker and a single changed slot in a repeated phrase.
    let lower = text.to_ascii_lowercase();
    let Some(index) = lower.find(" scratch that ") else {
        return text.to_string();
    };
    if lower[index + 14..].contains("scratch that") {
        return text.to_string();
    }
    let before = text[..index].trim_end_matches(['.', ',', ';']).trim();
    let after = text[index + 14..].trim();
    let a: Vec<_> = before.split_whitespace().collect();
    let b: Vec<_> = after.split_whitespace().collect();
    if (2..=12).contains(&a.len())
        && a.len() == b.len()
        && a[0].eq_ignore_ascii_case(b[0])
        && a.iter()
            .zip(&b)
            .filter(|(x, y)| !x.eq_ignore_ascii_case(y))
            .count()
            == 1
    {
        return after.to_string();
    }
    text.to_string()
}
fn normalize(text: &str) -> String {
    let mut text = FILE_EXT_RE.replace_all(text, "$1.$2").into_owned();
    text = replace_entries(&text, &NORMALIZE_PAIRS);
    NUMBER_WORD_RE
        .replace_all(&text, |c: &regex::Captures<'_>| {
            [
                "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
                "ten",
            ]
            .iter()
            .position(|n| n.eq_ignore_ascii_case(&c[1]))
            .unwrap()
            .to_string()
        })
        .into_owned()
}
fn code(text: &str) -> String {
    // Explicit closing marker avoids guessing how much prose is an identifier.
    let out = CODE_CASE_RE.replace_all(text, |c: &regex::Captures<'_>| {
        let words: Vec<_> = c[2]
            .split_whitespace()
            .map(str::to_ascii_lowercase)
            .collect();
        match c[1].to_ascii_lowercase().as_str() {
            "snake" => words.join("_"),
            "kebab" => words.join("-"),
            style => words
                .iter()
                .enumerate()
                .map(|(i, w)| {
                    if style == "pascal" || i > 0 {
                        format!("{}{}", w[..1].to_ascii_uppercase(), &w[1..])
                    } else {
                        w.clone()
                    }
                })
                .collect(),
        }
    });
    AT_FILE_RE.replace_all(&out, "@$1").into_owned()
}

/// Learn only one bounded, whole-word substitution inside an anchored segment.
/// The caller supplies exactly the inserted segment and its edited counterpart.
pub fn correction(before: &str, after: &str) -> Option<(String, String)> {
    if before.len() > 4096 || after.len() > 4096 || is_sensitive(before) || is_sensitive(after) {
        return None;
    }
    // Recognition often supplies terminal punctuation that the edited draft
    // omits. Count lexical changes, not punctuation/case changes elsewhere.
    let clean = |s: &str| {
        s.trim_matches(|c: char| !c.is_alphanumeric() && c != '_')
            .to_string()
    };
    let a: Vec<_> = before.split_whitespace().map(clean).collect();
    let b: Vec<_> = after.split_whitespace().map(clean).collect();
    if a.len() != b.len() || a.len() < 3 {
        return None;
    }
    let differences: Vec<_> = a
        .iter()
        .zip(&b)
        .enumerate()
        .filter(|(_, (x, y))| !x.eq_ignore_ascii_case(y))
        .collect();
    if differences.len() != 1 {
        return None;
    }
    let (_, (x, y)) = differences[0];
    let (x, y) = (x.to_string(), y.to_string());
    if x.eq_ignore_ascii_case(&y)
        || !(2..=60).contains(&x.len())
        || !(2..=60).contains(&y.len())
        || !x.chars().all(|c| c.is_alphanumeric() || c == '_')
        || !y.chars().all(|c| c.is_alphanumeric() || c == '_')
        || !x.chars().any(char::is_alphabetic)
        || !y.chars().any(char::is_alphabetic)
    {
        return None;
    }
    Some((x, y))
}
pub fn learn(before: &str, after: &str, project: Option<&str>) -> Result<bool> {
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut data = load()?;
    if !data.options.learn {
        return Ok(false);
    }
    let Some((heard, written)) = correction(before, after) else {
        return Ok(false);
    };
    if data.entries.len() >= MAX_ENTRIES
        || data
            .entries
            .iter()
            .filter(|e| e.kind == Kind::Learned)
            .count()
            >= 200
        || data
            .entries
            .iter()
            .any(|e| scoped(e, project) && e.heard.eq_ignore_ascii_case(&heard))
    {
        return Ok(false);
    }
    data.entries.push(Entry {
        id: uuid::Uuid::new_v4().to_string(),
        kind: Kind::Learned,
        heard,
        written,
        sounds_like: Vec::new(),
        project: project.map(str::to_string),
    });
    data.revision = next_revision(data.revision)?;
    save_unlocked(&data)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clock_retakes_preserve_surrounding_prose_and_ambiguous_content() {
        assert_eq!(
            retake("Meet at three pm scratch that four pm"),
            "Meet at four pm"
        );
        assert_eq!(
            retake("Meet at 3pm, scratch that 4pm tomorrow"),
            "Meet at 4pm tomorrow"
        );
        assert_eq!(
            retake("Document what scratch that means"),
            "Document what scratch that means"
        );
        assert_eq!(
            retake("three scratch that four files"),
            "three scratch that four files"
        );
    }
    #[test]
    fn stale_edits_cannot_overwrite_newer_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("personalization.json");
        let initial = save_revision_path(&path, &Personalization::default()).unwrap();
        assert_eq!(initial.revision, 1);
        let mut learned = initial.clone();
        learned.entries.push(Entry {
            id: "learned".into(),
            kind: Kind::Learned,
            heard: "parcel".into(),
            written: "Parakeet".into(),
            sounds_like: vec![],
            project: None,
        });
        let saved = save_revision_path(&path, &learned).unwrap();
        assert_eq!(saved.revision, 2);
        assert!(save_revision_path(&path, &initial).is_err());
        assert_eq!(load_path(&path).unwrap().entries[0].written, "Parakeet");
        let reset = Personalization {
            revision: saved.revision,
            ..Default::default()
        };
        let reset = save_revision_path(&path, &reset).unwrap();
        assert_eq!(reset.revision, 3);
        assert!(save_revision_path(&path, &saved).is_err());
        assert!(load_path(&path).unwrap().entries.is_empty());
    }
    #[test]
    fn private_persistence_validates_before_writing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("personalization.json");
        assert!(load_path(&path).unwrap().entries.is_empty());
        let mut data = Personalization::default();
        data.options.learn = true;
        data.options.sensitive_targets = vec![uuid::Uuid::new_v4().to_string()];
        data.entries.push(Entry {
            id: uuid::Uuid::new_v4().to_string(),
            kind: Kind::Vocabulary,
            heard: String::new(),
            written: "Parakeet".into(),
            sounds_like: vec!["para keet".into()],
            project: Some(uuid::Uuid::new_v4().to_string()),
        });
        save_path(&path, &data).unwrap();
        assert_eq!(load_path(&path).unwrap().entries[0].written, "Parakeet");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        data.entries[0].sounds_like = vec!["token=private-value".into()];
        assert!(save_path(&path, &data).is_err());
        assert_eq!(
            load_path(&path).unwrap().entries[0].sounds_like,
            ["para keet"]
        );
        std::fs::write(&path, "not json").unwrap();
        assert!(load_path(&path).is_err());
    }
    #[test]
    fn all_off_is_byte_identical() {
        let data = Personalization::default();
        for raw in [
            " um fix foo dot ts ",
            "change red scratch that change blue",
            "",
            "你好 🦀",
        ] {
            assert_eq!(process(raw, &data, None, &[]), raw);
        }
    }
    #[test]
    fn secrets_never_reach_prompt_or_store() {
        let mut data = Personalization::default();
        data.options.context = true;
        for value in [
            ".env API_KEY=abc",
            "Bearer abcdef",
            "github_pat_12345",
            "account 123456789",
            "sk-abcdef",
            "AWS_SECRET_ACCESS_KEY",
            "token = private-value",
            "eyJhbGciOiJIUzI1NiJ9.payload.signature",
            "https://user:pass@example.com",
        ] {
            assert!(compile(&data, None, &[value.into()]).is_empty());
            data.entries = vec![Entry {
                id: "1".into(),
                kind: Kind::Vocabulary,
                heard: String::new(),
                written: value.into(),
                sounds_like: vec![],
                project: None,
            }];
            assert!(validate(&data).is_err());
        }
    }
    #[test]
    fn bounded_ranked_context() {
        let mut data = Personalization::default();
        data.options.context = true;
        let context: Vec<_> = (0..1000).map(|i| format!("SomeIdentifier{i}.rs")).collect();
        let terms = compile(&data, None, &context);
        assert!(terms.len() <= 64);
        assert!(terms.join(", ").len() <= 200);
    }
    #[test]
    fn replacement_is_scoped_bounded_and_nonrecursive() {
        let mut data = Personalization::default();
        data.options.replacements = true;
        data.entries = vec![
            Entry {
                id: "1".into(),
                kind: Kind::Replacement,
                heard: "cat".into(),
                written: "dog".into(),
                sounds_like: vec![],
                project: Some("p".into()),
            },
            Entry {
                id: "2".into(),
                kind: Kind::Replacement,
                heard: "dog".into(),
                written: "bird".into(),
                sounds_like: vec![],
                project: None,
            },
        ];
        assert_eq!(
            process("cat cats dog", &data, Some("p"), &[]),
            "dog cats bird"
        );
        assert_eq!(process("cat", &data, None, &[]), "cat");
    }
    #[test]
    fn loop_guard_requires_long_exact_repetitions() {
        let phrase = "please open the transcription settings panel";
        assert_eq!(collapse_loop(&[phrase; 4].join(" ")), phrase);
        assert_eq!(collapse_loop("very very very very"), "very very very very");
    }
    #[test]
    fn prompt_echo_guard_is_explicit_and_conservative() {
        let mut data = Personalization::default();
        data.options.guards = true;
        let terms = vec![
            "TranscriptionPreferences".into(),
            "personalization.rs".into(),
            "TerminalX".into(),
        ];
        assert_eq!(process(&terms.join(", "), &data, None, &terms), "");
        assert_eq!(process("thank you", &data, None, &terms), "thank you");
    }
    #[test]
    fn conservative_retakes() {
        assert_eq!(retake("change red scratch that change blue"), "change blue");
        assert_eq!(
            retake("say scratch that literally"),
            "say scratch that literally"
        );
    }
    #[test]
    fn explicit_formatting() {
        assert_eq!(normalize("open App dot ts number three"), "open App.ts 3");
        assert_eq!(code("snake case user name end case"), "user_name");
        assert_eq!(code("camel case user name"), "camel case user name");
    }
    #[test]
    fn learns_only_real_single_word_substitution() {
        assert_eq!(
            correction("Open the paraquet files.", "open the Parakeet files"),
            Some(("paraquet".into(), "Parakeet".into()))
        );
        assert_eq!(
            correction("open the parcel file", "open the Parakeet file"),
            Some(("parcel".into(), "Parakeet".into()))
        );
        for (a, b) in [
            ("open the file", "Open the file"),
            ("open the file", "open the file!"),
            ("open the file", "delete all files"),
            ("foo", "bar"),
            ("token sk-abc here", "token corrected here"),
        ] {
            assert!(correction(a, b).is_none());
        }
    }
    #[test]
    fn frontend_privacy_classification_contract() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../../src/lib/__fixtures__/dictation-privacy.json"
        )).unwrap();
        for case in cases.as_array().unwrap() {
            assert_eq!(is_sensitive(case["text"].as_str().unwrap()), case["sensitive"].as_bool().unwrap());
        }
    }

    #[test]
    fn identifier_repair_repairs_spoken_symbols_and_filenames_without_corrupting_prose() {
        let candidates = vec![
            "SessionManager".to_string(),
            "useDictationInto".to_string(),
            "skills-lock.json".to_string(),
            "src/components/chat/Dictation.tsx".to_string(),
            "open_file".to_string(),
            "run_tests".to_string(),
        ];

        assert_eq!(
            repair_identifiers("please open the session manager and check skills lock.", &candidates),
            "please open the SessionManager and check skills-lock.json."
        );
        assert_eq!(
            repair_identifiers("update dictation dot tsx and use dictation into", &candidates),
            "update Dictation.tsx and useDictationInto"
        );
        // Conservative 1-edit fuzzy match on substantial token.
        assert_eq!(
            repair_identifiers("fix session manajer quickly", &candidates),
            "fix SessionManager quickly"
        );
        // Joined single-word ASR output.
        assert_eq!(
            repair_identifiers("inspect sessionmanager now", &candidates),
            "inspect SessionManager now"
        );
        // Ordinary prose must NEVER be corrupted.
        assert_eq!(
            repair_identifiers("open file and run tests before starting dictation now", &candidates),
            "open file and run tests before starting dictation now"
        );
        // Never cross sentence punctuation.
        assert_eq!(
            repair_identifiers("check the session. manager said hello", &candidates),
            "check the session. manager said hello"
        );
        // Ambiguous equal-priority symbols refuse to guess.
        let ambiguous = vec!["SessionManager".to_string(), "session_manager".to_string()];
        assert_eq!(
            repair_identifiers("open session manager", &ambiguous),
            "open session manager"
        );
    }

}
