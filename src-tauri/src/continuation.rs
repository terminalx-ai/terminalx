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
    let mut tabs: Vec<&index::TabEntry> = entry
        .tabs
        .iter()
        .filter(|tab| !tab.is_terminal() && !tab.unknown.contains_key(crate::session_ops::TAB_SWARM_WORKER))
        .collect();
    // Oldest first by when each began: a fork is placed beside its parent in the list.
    tabs.sort_by(|a, b| a.created.cmp(&b.created));
    tabs.into_iter()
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
