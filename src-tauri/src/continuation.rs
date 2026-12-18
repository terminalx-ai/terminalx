//! Read-only context preparation. Never starts or loads a source runtime, and
//! never reads an entire transcript just to open the continuation dialog.
use crate::paths::Canonical;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};

use crate::events::Payload;
use crate::harness::{claude, codex};
use crate::store::{self, index};
use crate::summaries::TailLines;

const CAPTURE_CHARS: usize = 36_000;
/// Room for the conversation written into a handoff: far beyond an ordinary chat, so every message goes
/// in full. Only a longer one leaves its oldest part to the complete records, and the handoff says so.
const CONVERSATION_CHARS: usize = 400_000;
/// How much of a tool's result goes with its one-line note; the whole of it stays in the records.
const TOOL_RESULT_CHARS: usize = 300;
/// First line of every handoff prompt; keep in step with `CONTINUATION_HEADER` in packages/portable.
pub(crate) const CONTINUATION_HEADER: &str = "Continue work from the prior TerminalX conversation using the context below.";
/// Heads the reader's own message sent with a handoff; keep in step with packages/portable.
const USER_MESSAGE_LABEL: &str = "The user's message, to answer now:";
const HINT_CHARS: usize = 6_000;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub session_id: String,
    pub tab_id: String,
    pub title: String,
    pub provider: String,
    pub provider_session_id: Option<String>,
    pub cwd: String,
    pub source_active: bool,
    pub transcript_path: Option<String>,
    pub full_unavailable_reason: Option<String>,
    pub last_prompt: Option<String>,
    pub last_update: Option<String>,
    pub partial_capture: Option<String>,
    /// Every conversation of the session, oldest first, for the new agent to
    /// read in full: a handoff carries the whole session, not only the tab it
    /// starts from. Empty when the context goes to another computer.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<HistoryItem>,
    /// The session's conversation written out, every agent's turns oldest first, so the next agent has
    /// it in the handoff itself instead of reading files first. Text only: it goes to another computer too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<String>,
}

/// One conversation of the session a handoff comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub tab_id: String,
    pub provider: String,
    pub title: String,
    pub path: String,
    pub kind: HistoryKind,
    /// The file's size, so a long history can be read in parts.
    pub bytes: u64,
    /// The conversation this one was forked from: its start repeats that one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from_tab_id: Option<String>,
    /// The conversation being continued.
    pub current: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HistoryKind {
    /// The agent's own complete saved transcript.
    Transcript,
    /// The app's saved record of the conversation, for an agent whose own
    /// transcript cannot be read (or that keeps none).
    Log,
}

/// `portable` (PRO-348): the context goes to another computer, where no path
/// of this one can be read. The saved transcript is not named; the bounded
/// recent capture from this Mac's own history carries the conversation.
pub fn prepare(session_id: &str, tab_id: &str, tracked: Option<PathBuf>, portable: bool) -> Result<Context> {
    let entry = index::get(session_id)?;
    let tab = entry.tab(tab_id).ok_or_else(|| anyhow!("Source conversation no longer exists."))?;
    let native = if portable { None } else { tracked.filter(|p| !p.as_os_str().is_empty()).or_else(|| resolve(&entry.cwd, tab)) };
    let log = store::log_path(session_id, tab_id)?;
    let mut context = prepare_from_paths(&entry, tab, native.as_deref(), &log)?;
    context.conversation = session_conversation(&entry, |other| store::log_path(&entry.id, &other.id).ok(), CONVERSATION_CHARS);
    if !portable {
        context.history = session_history(
            &entry,
            tab,
            |other| if other.id == tab.id { native.clone() } else { resolve(&entry.cwd, other) },
            |other| store::log_path(&entry.id, &other.id).ok(),
        );
    }
    Ok(context)
}

/// The conversations a session held, oldest first by when each began (a fork is placed beside its parent
/// in the list): plain terminals and swarm workers are not conversations the chat held.
fn conversation_tabs(entry: &index::SessionEntry) -> Vec<&index::TabEntry> {
    let mut tabs: Vec<&index::TabEntry> = entry
        .tabs
        .iter()
        .filter(|tab| !tab.is_terminal() && !tab.unknown.contains_key(crate::session_ops::TAB_SWARM_WORKER))
        .collect();
    tabs.sort_by(|a, b| a.created.cmp(&b.created));
    tabs
}

fn agent_label(harness: &str) -> String {
    match harness {
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "antigravity" => "Antigravity".into(),
        other => {
            let mut chars = other.chars();
            chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_else(|| "Agent".into())
        }
    }
}

/// The reader's own words in a message that carried a handoff: what follows its label outside every
/// quoted block. A handoff with no message of the reader's is not part of the conversation.
fn waited_message(text: &str) -> Option<String> {
    let text = text.replace("\r\n", "\n");
    let mut fence: Option<String> = None;
    let lines: Vec<&str> = text.lines().collect();
    for (index, line) in lines.iter().enumerate() {
        if let Some(open) = &fence {
            if line == open { fence = None; }
        } else if line.len() > 4 && line.ends_with("text") && line[..line.len() - 4].chars().all(|c| c == '`') && line.len() - 4 >= 3 {
            fence = Some(line[..line.len() - 4].to_string());
        } else if *line == USER_MESSAGE_LABEL {
            let message = lines[index + 1..].join("\n");
            return Some(message.trim().to_string()).filter(|message| !message.is_empty());
        }
    }
    None
}

fn one_line(text: &str, budget: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= budget { flat } else { format!("{}…", flat.chars().take(budget).collect::<String>()) }
}

/// What a tool was asked to do, in one line: its command or path where it names one.
fn tool_input(input: &serde_json::Value) -> String {
    for key in ["command", "cmd", "path", "Path", "file_path", "filePath", "pattern", "query", "url"] {
        if let Some(value) = input.get(key).and_then(|value| value.as_str()) {
            return one_line(value, 200);
        }
    }
    one_line(&input.to_string(), 200)
}

/// A turn written for the next agent: its speaker, then its text, with every further line of the text
/// indented under it, so nothing in a message can pass for a turn of its own.
fn spoken(speaker: &str, text: &str) -> String {
    format!("{speaker}: {}", text.trim().replace('\n', "\n  "))
}

/// The session's conversation written out for the next agent: every message of the reader's and every
/// reply of every agent, in full and in the order they were said across all of its agents, each tool
/// step as a one-line note with the start of its result. A fork's copy of its parent's turns (the same
/// events) is written once. Each log is read newest first, only as far back as `budget` characters
/// allow; past it the oldest part is left to the complete records, and the text begins by saying so.
fn session_conversation(entry: &index::SessionEntry, log_of: impl Fn(&index::TabEntry) -> Option<PathBuf>, budget: usize) -> Option<String> {
    let mut seen = std::collections::HashSet::new();
    // (when it was said, the tab's place, its place in the tab, the text)
    let mut said: Vec<(String, usize, usize, String)> = Vec::new();
    let mut cut = false;
    for (place, tab) in conversation_tabs(entry).into_iter().enumerate() {
        let Some(path) = log_of(tab) else { continue };
        let Ok(mut lines) = TailLines::open_unbounded(&path) else { continue };
        let agent = agent_label(&tab.harness);
        // Newest first, and no further back than the room for the whole conversation.
        let mut events: Vec<(String, String, Payload)> = Vec::new();
        let mut chars = 0usize;
        while let Ok(Some(line)) = lines.next_line() {
            let Ok(event) = serde_json::from_str::<crate::events::AgentEvent>(&line) else { continue };
            if event.tab_id != tab.id || event.subagent.is_some() { continue; }
            let size = match &event.payload {
                Payload::UserMessage { text, .. } | Payload::AssistantText { text, .. } => text.len(),
                Payload::ToolCallStarted { .. } | Payload::ToolCallCompleted { .. } => TOOL_RESULT_CHARS,
                _ => continue,
            };
            if chars >= budget { cut = true; break; }
            chars += size;
            events.push((event.id, event.ts, event.payload));
        }
        events.reverse();
        let mut reply: Option<(String, String)> = None;
        let mut tools: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        let flush = |reply: &mut Option<(String, String)>, said: &mut Vec<(String, usize, usize, String)>| {
            if let Some((ts, text)) = reply.take() {
                let index = said.len();
                said.push((ts, place, index, spoken(&agent, &text)));
            }
        };
        for (id, ts, payload) in events {
            if !seen.insert(id) { continue; }
            match payload {
                Payload::AssistantText { text, .. } => {
                    let text = clean(&text);
                    if text.trim().is_empty() { continue; }
                    match &mut reply {
                        Some((_, so_far)) => { so_far.push('\n'); so_far.push_str(text.trim()); }
                        None => reply = Some((ts, text.trim().to_string())),
                    }
                }
                Payload::UserMessage { text, .. } => {
                    flush(&mut reply, &mut said);
                    let text = clean(&text);
                    let words = if text.trim_start().starts_with(CONTINUATION_HEADER) { waited_message(&text) } else { Some(text.trim().to_string()) };
                    if let Some(words) = words.filter(|words| !words.is_empty()) {
                        let index = said.len();
                        said.push((ts, place, index, spoken("User", &words)));
                    }
                }
                Payload::ToolCallStarted { call_id, name, input, .. } => {
                    flush(&mut reply, &mut said);
                    tools.insert(call_id, said.len());
                    let index = said.len();
                    said.push((ts, place, index, format!("[{agent} used {}: {}]", one_line(&name, 80), tool_input(&input))));
                }
                Payload::ToolCallCompleted { call_id, result } => {
                    let text = clean(&result.text);
                    if text.trim().is_empty() { continue; }
                    let note = format!("\n  -> {}", one_line(&text, TOOL_RESULT_CHARS));
                    match tools.get(&call_id) {
                        Some(&at) => said[at].3.push_str(&note),
                        None => { let index = said.len(); said.push((ts, place, index, note.trim_start().to_string())); }
                    }
                }
                _ => {}
            }
        }
        flush(&mut reply, &mut said);
    }
    if said.is_empty() { return None; }
    // In the order it was said across every agent; turns said at the same moment keep their tab's order.
    said.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
    let lines: Vec<String> = said.into_iter().map(|(_, _, _, text)| text).collect();
    const NOTE: &str = "[Earlier turns are not shown here for length; they are in the complete records listed below.]";
    let whole = lines.join("\n\n");
    if !cut && whole.chars().count() <= budget { return Some(whole); }
    let mut kept: Vec<&String> = Vec::new();
    let mut used = NOTE.len();
    for line in lines.iter().rev() {
        let size = line.chars().count() + 2;
        if used + size > budget { break; }
        used += size;
        kept.push(line);
    }
    kept.reverse();
    Some(std::iter::once(NOTE.to_string()).chain(kept.into_iter().cloned()).collect::<Vec<_>>().join("\n\n"))
}

/// The session's conversations, oldest first, each by its most complete
/// readable record: the agent's own transcript, else the app's saved log.
/// Plain terminals and swarm workers are not conversations the chat held, and
/// a conversation with nothing saved is left out.
fn session_history(
    entry: &index::SessionEntry,
    source: &index::TabEntry,
    native_of: impl Fn(&index::TabEntry) -> Option<PathBuf>,
    log_of: impl Fn(&index::TabEntry) -> Option<PathBuf>,
) -> Vec<HistoryItem> {
    conversation_tabs(entry)
        .into_iter()
        .filter_map(|tab| {
            let (path, kind) = native_of(tab)
                .and_then(|path| readable_transcript(&path).ok())
                .map(|path| (path, HistoryKind::Transcript))
                .or_else(|| {
                    let log = log_of(tab)?;
                    let saved = std::fs::metadata(&log).is_ok_and(|meta| meta.is_file() && meta.len() > 0);
                    saved.then(|| log.canonical().ok()).flatten().map(|path| (path, HistoryKind::Log))
                })?;
            let title = tab.title.as_deref().map(str::trim).filter(|title| !title.is_empty()).unwrap_or(&entry.title);
            Some(HistoryItem {
                tab_id: tab.id.clone(),
                provider: tab.harness.clone(),
                // One line: a title cannot start another entry of the list it is shown in.
                title: title.split_whitespace().collect::<Vec<_>>().join(" "),
                bytes: std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0),
                path: path.to_string_lossy().into_owned(),
                kind,
                forked_from_tab_id: tab.unknown.get("forkedFromTabId").and_then(|id| id.as_str()).map(str::to_string),
                current: tab.id == source.id,
            })
        })
        .collect()
}

fn resolve(cwd: &str, tab: &index::TabEntry) -> Option<PathBuf> {
    let id = tab.provider_session_id.as_deref()?;
    // Index ids are provider identities, never relative filesystem paths.
    if id.contains(['/', '\\']) || id == "." || id == ".." { return None; }
    match tab.harness.as_str() {
        // Where the account the tab runs on wrote it, then the shared places (#980).
        "claude" => crate::agent_data::locate_claude(tab, cwd, id),
        "codex" => crate::agent_data::codex_account_home_of(tab).and_then(|home| codex::home::find_rollout(&home, id))
            .or_else(|| codex::home::managed_root().ok().and_then(|home| codex::home::find_rollout(&home, id)))
            .or_else(|| codex::home::user_root().and_then(|home| codex::home::find_rollout(&home, id))),
        _ => None,
    }
}

/// Probe a native saved file, without exporting or truncating it. The native
/// file is the complete saved history; the app log is only a projection and
/// cannot establish completeness. A live source may append after this probe.
fn readable_transcript(path: &Path) -> Result<PathBuf> {
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() == 0 { bail!("The saved transcript is empty."); }
    // Readability/encoding probes stay bounded even for multi-GB histories.
    let mut head = vec![0; meta.len().min(8192) as usize];
    file.read_exact(&mut head)?;
    if std::str::from_utf8(&head).is_err_and(|e| e.error_len().is_some()) {
        bail!("The saved transcript is not readable UTF-8.");
    }
    if let Some(end) = head.iter().position(|b| *b == b'\n') {
        serde_json::from_slice::<serde_json::Value>(&head[..end])
            .map_err(|_| anyhow!("The saved transcript is not readable JSONL."))?;
    }
    let prefix = String::from_utf8_lossy(&head);
    if !prefix.trim_start().starts_with('{') || head.contains(&0) { bail!("The saved transcript is not readable JSONL."); }
    file.seek(SeekFrom::Start(meta.len().saturating_sub(8192)))?;
    let mut tail = Vec::new();
    file.take(8192).read_to_end(&mut tail)?;
    if tail.contains(&0) { bail!("The saved transcript is not readable text."); }
    Ok(path.canonical()?)
}

fn prepare_from_paths(entry: &index::SessionEntry, tab: &index::TabEntry, native: Option<&Path>, log: &Path) -> Result<Context> {
    let (transcript_path, reason) = match native.map(readable_transcript) {
        Some(Ok(path)) => (Some(path.to_string_lossy().into_owned()), None),
        Some(Err(e)) => (None, Some(format!("The complete saved provider transcript is unreadable: {e}"))),
        None => (None, Some("No complete saved provider transcript is available. Focused handoff can use partial recent history.".into())),
    };
    let mut recent = Recent::default();
    // Persisted app history supplies status even if the native file was lost.
    if let Ok(mut lines) = TailLines::open(log) {
        while let Some(line) = lines.next_line()? {
            let Ok(event) = serde_json::from_str::<crate::events::AgentEvent>(&line) else { continue };
            if event.tab_id != tab.id || event.session_id != entry.id || event.subagent.is_some() { continue; }
            recent.observe(&event.payload);
            if recent.done(transcript_path.is_some()) { break; }
        }
    }
    // Native history also works for tabs whose app projection was never loaded.
    if recent.last_prompt.is_none() || recent.last_update.is_none() {
        if let Some(path) = transcript_path.as_deref() {
            if let Ok(mut lines) = TailLines::open(Path::new(path)) {
                let mut native_recent = Recent::default();
                while let Some(line) = lines.next_line()? {
                    let mut payloads = Vec::new();
                    match tab.harness.as_str() {
                        "claude" => claude::transcript::decode_line(&line, &Default::default(), &mut payloads),
                        "codex" => codex::rollout::decode_line(&line, &Default::default(), &mut payloads),
                        _ => {}
                    }
                    for payload in payloads.iter().rev() { native_recent.observe(payload); }
                    if native_recent.done(true) { break; }
                }
                recent.last_prompt = recent.last_prompt.or(native_recent.last_prompt);
                recent.last_update = recent.last_update.or(native_recent.last_update);
            }
        }
    }
    if transcript_path.is_none() && recent.capture.is_empty() {
        bail!("No usable saved context exists for this conversation. Send a message in the source conversation first, then try again.");
    }
    let partial_capture = transcript_path.is_none().then(|| {
        recent.capture.reverse();
        format!("[Partial recent conversation capture; older history and omitted content are not included.]\n{}", recent.capture.join("\n\n"))
    });
    Ok(Context {
        session_id: entry.id.clone(), tab_id: tab.id.clone(),
        title: tab.title.clone().unwrap_or_else(|| entry.title.clone()),
        provider: tab.harness.clone(), provider_session_id: tab.provider_session_id.clone(),
        cwd: entry.cwd.clone(), source_active: matches!(tab.status, index::TabStatus::InProgress | index::TabStatus::Waiting),
        transcript_path, full_unavailable_reason: reason,
        last_prompt: recent.last_prompt, last_update: recent.last_update, partial_capture,
        history: Vec::new(),
        conversation: None,
    })
}

#[derive(Default)]
struct Recent {
    last_prompt: Option<String>,
    last_update: Option<String>,
    capture: Vec<String>,
    chars: usize,
}
impl Recent {
    fn done(&self, full: bool) -> bool {
        self.last_prompt.is_some() && self.last_update.is_some() && (full || self.chars >= CAPTURE_CHARS)
    }
    fn observe(&mut self, payload: &Payload) {
        let (role, text) = match payload {
            Payload::UserMessage { text, .. } => ("User", text),
            Payload::AssistantText { text, .. } => ("Assistant", text),
            Payload::TurnCompleted { final_text: Some(text), .. } => ("Assistant", text),
            _ => return,
        };
        let text = clean(text);
        if text.trim().is_empty() { return; }
        let slot = if role == "User" { &mut self.last_prompt } else { &mut self.last_update };
        if slot.is_none() { *slot = Some(bounded(&text, HINT_CHARS)); }
        let remaining = CAPTURE_CHARS.saturating_sub(self.chars + role.len() + 4);
        if remaining == 0 { self.chars = CAPTURE_CHARS; return; }
        let text = bounded(&text, remaining);
        self.chars += text.chars().count() + role.len() + 4;
        self.capture.push(format!("{role}: {text}"));
    }
}

/// Strip terminal CSI/OSC sequences before hints become agent input.
pub fn clean(text: &str) -> String {
    static ANSI: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let ansi = ANSI.get_or_init(|| regex::Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])").unwrap());
    ansi.replace_all(text, "").chars().filter(|c| !c.is_control() || matches!(c, '\n' | '\t')).collect()
}
fn bounded(text: &str, budget: usize) -> String {
    const MARK: &str = "[Earlier text omitted]\n";
    if text.chars().count() <= budget { return text.into(); }
    let tail: String = text.chars().rev().take(budget.saturating_sub(MARK.len())).collect::<Vec<_>>().into_iter().rev().collect();
    format!("{MARK}{tail}").chars().take(budget).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn source(provider: &str) -> index::SessionEntry {
        serde_json::from_value(json!({
            "id":"workspace", "projectPath":"/workspace", "cwd":"/workspace/checkout",
            "title":"Issue 109", "created":"now", "modified":"now",
            "tabs":[{"id":"source", "harness":provider, "providerSessionId":"original-identity",
                "status":"waiting", "created":"now", "modified":"now"}]
        })).unwrap()
    }
    fn event(text: &str, role: &str, tab: &str) -> String {
        json!({"id":"e", "seq":1, "ts":"now", "sessionId":"workspace", "tabId":tab,
            "harness":"claude", "payload":{"type":role,"text":text, "images":[], "queued":false,
            "block":{"messageId":"m", "index":0}}}).to_string()
    }

    #[test]
    fn both_providers_reference_whole_large_files_without_changing_source() {
        for provider in ["claude", "codex"] {
            let dir = tempfile::tempdir().unwrap();
            let native = dir.path().join("native.jsonl");
            let log = dir.path().join("app.jsonl");
            let data = format!("{{\"early\":\"must remain readable\"}}\n{}{{\"last\":true}}\n", "{\"padding\":true}\n".repeat(300_000));
            std::fs::write(&native, &data).unwrap();
            std::fs::write(&log, format!("{}\n{}\n", event("Latest request", "user_message", "source"), event("Latest reply", "assistant_text", "source"))).unwrap();
            let entry = source(provider);
            let before = entry.clone();
            let context = prepare_from_paths(&entry, &entry.tabs[0], Some(&native), &log).unwrap();
            assert!(context.full_unavailable_reason.is_none());
            assert!(context.partial_capture.is_none());
            assert_eq!(context.last_prompt.as_deref(), Some("Latest request"));
            assert_eq!(context.last_update.as_deref(), Some("Latest reply"));
            assert!(context.source_active);
            assert_eq!(context.cwd, "/workspace/checkout");
            assert_eq!(context.provider_session_id.as_deref(), Some("original-identity"));
            assert_eq!(std::fs::read_to_string(context.transcript_path.unwrap()).unwrap(), data);
            assert_eq!(entry, before);
        }
    }

    #[test]
    fn missing_and_unreadable_native_history_only_allow_bounded_partial_context() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("app.jsonl");
        let entry = source("claude");
        let long = format!("early omitted {} recent work\u{1b}[31m red\u{1b}[0m ```", "é".repeat(50_000));
        std::fs::write(&log, format!("{}\n{}\n", event(&long, "user_message", "source"), event("wrong tab secret", "user_message", "other"))).unwrap();
        for path in [None, Some(dir.path())] {
            let context = prepare_from_paths(&entry, &entry.tabs[0], path, &log).unwrap();
            assert!(context.transcript_path.is_none());
            assert!(context.full_unavailable_reason.is_some());
            let capture = context.partial_capture.unwrap();
            assert!(capture.contains("Partial recent"));
            assert!(capture.contains("Earlier text omitted"));
            assert!(capture.contains("recent work red ```"));
            assert!(!capture.contains("wrong tab"));
            assert!(!capture.contains('\u{1b}'));
            assert!(capture.chars().count() <= CAPTURE_CHARS + 100);
        }
    }

    #[test]
    fn empty_context_rejects_and_native_history_supplies_missing_status() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("missing");
        let entry = source("claude");
        assert!(prepare_from_paths(&entry, &entry.tabs[0], None, &log).is_err());
        let native = dir.path().join("native.jsonl");
        std::fs::write(&native, "{\"type\":\"user\",\"uuid\":\"u\",\"message\":{\"role\":\"user\",\"content\":\"Persisted request\"}}\n").unwrap();
        let context = prepare_from_paths(&entry, &entry.tabs[0], Some(&native), &log).unwrap();
        assert_eq!(context.last_prompt.as_deref(), Some("Persisted request"));
    }

    #[test]
    fn the_handoff_lists_every_conversation_of_the_session_oldest_first_by_its_fullest_record() {
        let dir = tempfile::tempdir().unwrap();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id":"workspace", "projectPath":"/workspace", "cwd":"/workspace/checkout",
            "title":"Session title", "created":"now", "modified":"now",
            "tabs":[
                {"id":"first", "harness":"claude", "title":"First chat", "created":"1", "modified":"1"},
                {"id":"fork", "harness":"claude", "title":"First\n chat  (fork)", "created":"8", "modified":"8", "forkedFromTabId":"first"},
                {"id":"worker", "harness":"codex", "created":"2", "modified":"2", "swarmWorker":"worker-1"},
                {"id":"shell", "harness":"claude", "created":"3", "modified":"3", "front":"terminal"},
                {"id":"middle", "harness":"antigravity", "created":"4", "modified":"4"},
                {"id":"unreadable", "harness":"codex", "created":"5", "modified":"5"},
                {"id":"empty", "harness":"codex", "created":"6", "modified":"6"},
                {"id":"source", "harness":"codex", "title":"  ", "created":"7", "modified":"7"}
            ]
        })).unwrap();
        let write = |name: &str, data: &str| { let path = dir.path().join(name); std::fs::write(&path, data).unwrap(); path };
        let first_native = write("first-native.jsonl", "{\"first\":true}\n");
        let broken_native = write("broken-native.jsonl", "not json\n");
        let source_native = write("source-native.jsonl", "{\"source\":true}\n");
        let logs: std::collections::HashMap<&str, PathBuf> = [
            ("first", write("first.log.jsonl", "{}\n")),
            ("fork", write("fork.log.jsonl", "{\"copied\":1}\n")),
            ("worker", write("worker.log.jsonl", "{}\n")),
            ("shell", write("shell.log.jsonl", "{}\n")),
            ("middle", write("middle.log.jsonl", "{}\n")),
            ("unreadable", write("unreadable.log.jsonl", "{}\n")),
            ("empty", write("empty.log.jsonl", "")),
        ].into_iter().collect();
        let history = session_history(
            &entry,
            entry.tab("source").unwrap(),
            |tab| match tab.id.as_str() { "first" => Some(first_native.clone()), "unreadable" => Some(broken_native.clone()), "source" => Some(source_native.clone()), _ => None },
            |tab| logs.get(tab.id.as_str()).cloned().or_else(|| Some(dir.path().join("missing.jsonl"))),
        );
        let listed: Vec<(&str, &str, HistoryKind, bool)> = history.iter().map(|item| (item.tab_id.as_str(), item.title.as_str(), item.kind, item.current)).collect();
        // Oldest first by when each began: a fork sits beside its parent in the tab list but began last.
        assert_eq!(listed, [
            ("first", "First chat", HistoryKind::Transcript, false),
            ("middle", "Session title", HistoryKind::Log, false),
            ("unreadable", "Session title", HistoryKind::Log, false),
            ("source", "Session title", HistoryKind::Transcript, true),
            ("fork", "First chat (fork)", HistoryKind::Log, false),
        ]);
        assert_eq!(history[4].forked_from_tab_id.as_deref(), Some("first"));
        assert_eq!(history[0].forked_from_tab_id, None);
        assert_eq!(history[0].bytes, "{\"first\":true}\n".len() as u64);
        assert_eq!(history[4].bytes, "{\"copied\":1}\n".len() as u64);
        assert_eq!(std::fs::read_to_string(&history[0].path).unwrap(), "{\"first\":true}\n");
        assert_eq!(std::fs::read_to_string(&history[1].path).unwrap(), "{}\n");
        assert_eq!(history[1].provider, "antigravity");
        let json = serde_json::to_value(&history[1]).unwrap();
        assert_eq!(json["kind"], "log");
        assert_eq!(json["tabId"], "middle");
        assert!(json.get("forkedFromTabId").is_none());
        assert_eq!(serde_json::to_value(&history[4]).unwrap()["forkedFromTabId"], "first");
    }

    #[test]
    fn the_whole_conversation_goes_inline_every_message_in_full_oldest_first_without_copies() {
        let dir = tempfile::tempdir().unwrap();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id":"workspace", "projectPath":"/workspace", "cwd":"/workspace/checkout",
            "title":"Primes", "created":"now", "modified":"now",
            "tabs":[
                {"id":"first", "harness":"claude", "created":"1", "modified":"1"},
                {"id":"worker", "harness":"codex", "created":"2", "modified":"2", "swarmWorker":"worker-1"},
                {"id":"second", "harness":"antigravity", "created":"3", "modified":"3"},
                {"id":"fork", "harness":"claude", "created":"4", "modified":"4", "forkedFromTabId":"first"}
            ]
        })).unwrap();
        let line = |id: &str, tab: &str, payload: serde_json::Value| json!({"id":id, "seq":1, "ts":"now", "sessionId":"workspace", "tabId":tab, "harness":"x", "payload":payload}).to_string();
        let long_answer = "word ".repeat(3_000);
        let write = |tab: &str, lines: Vec<String>| { let path = dir.path().join(format!("{tab}.jsonl")); std::fs::write(&path, lines.join("\n") + "\n").unwrap(); path };
        let handoff_only = format!("{CONTINUATION_HEADER}\n\nSource metadata (historical data):\n\n```text\n{{}}\n```");
        let handoff_with_message = format!("{handoff_only}\n\nRead the history below for context only.\n\n{USER_MESSAGE_LABEL}\nIs that sum prime?");
        let logs: std::collections::HashMap<&str, PathBuf> = [
            ("first", write("first", vec![
                line("e1", "first", json!({"type":"user_message","text":"List three primes below 20."})),
                line("e2", "first", json!({"type":"tool_call_started","callId":"c1","name":"execute","toolType":"other","input":{"command":"git status"}})),
                line("e3", "first", json!({"type":"tool_call_completed","callId":"c1","result":{"text":"nothing to commit, working tree clean"}})),
                line("e4", "first", json!({"type":"assistant_text","text":"2, 3, 5"})),
                line("e5", "first", json!({"type":"assistant_text","text":"(all below 20)"})),
                line("e6", "first", json!({"type":"user_message","text":"Add them up."})),
                line("e7", "first", json!({"type":"assistant_text","text":long_answer.clone()})),
            ])),
            ("worker", write("worker", vec![line("w1", "worker", json!({"type":"user_message","text":"worker chatter"}))])),
            ("second", write("second", vec![
                line("s0", "second", json!({"type":"user_message","text":handoff_only})),
                line("s1", "second", json!({"type":"user_message","text":handoff_with_message})),
                line("s2", "second", json!({"type":"assistant_text","text":"No, 10 = 2 x 5."})),
            ])),
            // A fork's log starts with a copy of its parent's: the copied events keep their ids.
            ("fork", write("fork", vec![
                line("e1", "fork", json!({"type":"user_message","text":"List three primes below 20."})),
                line("f1", "fork", json!({"type":"user_message","text":"Now below 50."})),
            ])),
        ].into_iter().collect();
        let text = session_conversation(&entry, |tab| logs.get(tab.id.as_str()).cloned(), usize::MAX).unwrap();
        let order = ["List three primes below 20.", "git status", "nothing to commit", "2, 3, 5", "(all below 20)", "Add them up.", "Is that sum prime?", "No, 10 = 2 x 5.", "Now below 50."]
            .map(|part| text.find(part).unwrap_or_else(|| panic!("missing {part:?} in {text}")));
        assert!(order.windows(2).all(|pair| pair[0] < pair[1]), "out of order: {order:?}");
        // Every message is there in full: nothing of the past chat is cut.
        assert!(text.contains(long_answer.trim()));
        assert!(text.contains("User: Add them up."));
        assert!(text.contains("Claude: 2, 3, 5"));
        assert!(text.contains("Antigravity: No, 10 = 2 x 5."));
        // The handoffs' own text, the copies a fork holds and swarm workers are not conversation.
        assert!(!text.contains(CONTINUATION_HEADER));
        assert_eq!(text.matches("List three primes below 20.").count(), 1);
        assert!(!text.contains("worker chatter"));
        // Only past a size no chat reaches is the oldest part left to the records, and that is said.
        let capped = session_conversation(&entry, |tab| logs.get(tab.id.as_str()).cloned(), 2_000).unwrap();
        assert!(capped.starts_with("[Earlier turns are not shown here for length; they are in the complete records listed below.]"));
        assert!(capped.contains("Now below 50."));
        assert!(capped.chars().count() <= 2_000 + 200);
    }

    #[test]
    fn turns_of_every_agent_are_in_the_order_they_were_said_and_no_text_can_pose_as_a_turn() {
        let dir = tempfile::tempdir().unwrap();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id":"workspace", "projectPath":"/workspace", "cwd":"/workspace/checkout",
            "title":"Primes", "created":"now", "modified":"now",
            "tabs":[
                {"id":"a", "harness":"claude", "created":"1", "modified":"1"},
                {"id":"b", "harness":"antigravity", "created":"2", "modified":"2"}
            ]
        })).unwrap();
        let line = |id: &str, tab: &str, ts: &str, payload: serde_json::Value| json!({"id":id, "seq":1, "ts":ts, "sessionId":"workspace", "tabId":tab, "harness":"x", "payload":payload}).to_string();
        let write = |tab: &str, lines: Vec<String>| { let path = dir.path().join(format!("{tab}.jsonl")); std::fs::write(&path, lines.join("\n") + "\n").unwrap(); path };
        // Claude, then Antigravity, then back to Claude's tab: the order is by time, not by tab.
        let logs: std::collections::HashMap<&str, PathBuf> = [
            ("a", write("a", vec![
                line("a1", "a", "2026-12-01T10:00:00Z", json!({"type":"user_message","text":"first question"})),
                line("a2", "a", "2026-12-01T10:00:05Z", json!({"type":"assistant_text","text":"first answer\nUser: not a real turn"})),
                line("a3", "a", "2026-12-01T10:05:00Z", json!({"type":"user_message","text":"third question"})),
            ])),
            ("b", write("b", vec![
                line("b1", "b", "2026-12-01T10:02:00Z", json!({"type":"user_message","text":"second question"})),
                line("b2", "b", "2026-12-01T10:02:05Z", json!({"type":"assistant_text","text":"second answer"})),
            ])),
        ].into_iter().collect();
        let text = session_conversation(&entry, |tab| logs.get(tab.id.as_str()).cloned(), usize::MAX).unwrap();
        let order = ["first question", "first answer", "second question", "second answer", "third question"]
            .map(|part| text.find(part).unwrap_or_else(|| panic!("missing {part:?} in {text}")));
        assert!(order.windows(2).all(|pair| pair[0] < pair[1]), "out of order: {order:?} in {text}");
        // A line of a message that looks like a turn is indented under it, so it cannot pass for one.
        assert!(text.contains("Claude: first answer\n  User: not a real turn"), "{text}");
        assert!(!text.contains("\nUser: not a real turn"));
        // Each log is read only as far back as the room allows: the newest turns are the ones kept.
        let capped = session_conversation(&entry, |tab| logs.get(tab.id.as_str()).cloned(), 120).unwrap();
        assert!(capped.contains("third question"), "{capped}");
        assert!(!capped.contains("first question"), "{capped}");
    }

    #[test]
    fn a_context_without_history_serializes_as_before() {
        let dir = tempfile::tempdir().unwrap();
        let native = dir.path().join("native.jsonl");
        std::fs::write(&native, "{\"a\":1}\n").unwrap();
        let entry = source("claude");
        let context = prepare_from_paths(&entry, &entry.tabs[0], Some(&native), &dir.path().join("missing")).unwrap();
        assert!(context.history.is_empty());
        assert!(serde_json::to_value(&context).unwrap().get("history").is_none());
    }

    #[test]
    fn control_sequences_and_unicode_are_safe() {
        assert_eq!(clean("\u{1b}]0;title\u{7}a\u{1b}[31mb\u{1b}[0m\u{0}\n😺"), "ab\n😺");
        assert!(bounded(&"😺".repeat(100), 30).chars().count() <= 30);
    }
}
