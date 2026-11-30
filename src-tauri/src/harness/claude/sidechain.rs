//! Claude Code sidechain / sub-agent transcript reader and tailer (PRO-227).
//!
//! Claude Code writes a sub-agent's messages either:
//! 1. To `<session-dir>/subagents/agent-<id>.jsonl` (or `<session-dir>/agent-<id>.jsonl`
//!    / `<project-dir>/agent-<id>.jsonl`), linked to the parent `Task` / `Agent`
//!    `tool_use` call id via `toolUseResult.agentId`, `parentToolUseID`, or the
//!    initiating prompt; or
//! 2. Inline in the main `<session-id>.jsonl` as records with `isSidechain: true`
//!    carrying `parentToolUseID` / `agentId`.
//!
//! When a sidechain file exists with an unknown or unparseable layout, this
//! returns `available: false` (`unavailable_reason: Some("Transcript unavailable")`)
//! so the chat shows `"Transcript unavailable"` instead of crashing or guessing.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::events::ToolType;

/// Maximum bytes read from a single sidechain transcript file (4 MiB).
const MAX_SIDECHAIN_BYTES: usize = 4 * 1024 * 1024;
/// Maximum raw JSONL lines returned for the Raw view.
const MAX_RAW_LINES: usize = 400;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum SidechainStep {
    ToolCall {
        call_id: String,
        name: String,
        tool_type: ToolType,
        title: String,
        input: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(default)]
        is_error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<String>,
    },
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<String>,
    },
    Reasoning {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SidechainTranscript {
    pub available: bool,
    pub call_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub tool_count: usize,
    pub steps: Vec<SidechainStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_answer: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub raw_lines: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

impl SidechainTranscript {
    pub fn unavailable(call_id: &str) -> Self {
        Self {
            available: false,
            call_id: call_id.to_string(),
            agent_id: None,
            model: None,
            duration_ms: None,
            tool_count: 0,
            steps: Vec::new(),
            final_answer: None,
            raw_lines: Vec::new(),
            unavailable_reason: Some("Transcript unavailable".into()),
        }
    }
}

/// Byte-offset incremental tailer for a Claude sidechain JSONL file.
pub struct SidechainTailer {
    path: PathBuf,
    offset: u64,
    carry: Vec<u8>,
    lines: Vec<String>,
}

impl SidechainTailer {
    pub fn new(path: PathBuf) -> Self {
        Self { path, offset: 0, carry: Vec::new(), lines: Vec::new() }
    }

    /// Read any complete new JSONL lines appended since the previous poll.
    pub fn poll_lines(&mut self) -> Vec<String> {
        let Ok(mut file) = std::fs::File::open(&self.path) else {
            return Vec::new();
        };
        let Ok(meta) = file.metadata() else {
            return Vec::new();
        };
        let len = meta.len();
        if len < self.offset {
            self.offset = 0;
            self.carry.clear();
            self.lines.clear();
        }
        if len == self.offset {
            return Vec::new();
        }
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return Vec::new();
        }
        let to_read = (len - self.offset).min(MAX_SIDECHAIN_BYTES as u64) as usize;
        let mut buf = vec![0u8; to_read];
        let Ok(n) = file.read(&mut buf) else {
            return Vec::new();
        };
        buf.truncate(n);
        self.offset += n as u64;
        self.carry.extend_from_slice(&buf);

        let mut new_lines = Vec::new();
        let mut start = 0usize;
        while let Some(rel) = self.carry[start..].iter().position(|&b| b == b'\n') {
            let end = start + rel;
            let line = String::from_utf8_lossy(&self.carry[start..end])
                .trim_end_matches('\r')
                .to_string();
            start = end + 1;
            if !line.trim().is_empty() {
                new_lines.push(line);
            }
        }
        if start > 0 {
            self.carry.drain(..start);
        }
        self.lines.extend(new_lines.iter().cloned());
        new_lines
    }

    /// Poll for newly appended bytes and return all accumulated lines so far.
    pub fn all_lines(&mut self) -> &[String] {
        let _ = self.poll_lines();
        &self.lines
    }
}

/// Process-wide cache of incremental tailers keyed by sidechain file path so repeated
/// polls while a sub-agent is working read only newly appended bytes.
fn tailer_cache() -> &'static Mutex<HashMap<PathBuf, SidechainTailer>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, SidechainTailer>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn tail_lines_cached(path: &Path) -> Option<Vec<String>> {
    if !std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file()) {
        return None;
    }
    let mut cache = tailer_cache().lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= 128 && !cache.contains_key(path) {
        cache.clear();
    }
    let tailer = cache
        .entry(path.to_path_buf())
        .or_insert_with(|| SidechainTailer::new(path.to_path_buf()));
    Some(tailer.all_lines().to_vec())
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| if p["type"] == "text" { p["text"].as_str().map(String::from) } else { None })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn parse_ts_ms(ts: Option<&str>) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts?).ok().map(|dt| dt.timestamp_millis())
}

fn parent_call_id(v: &Value) -> Option<&str> {
    v.get("parentToolUseID")
        .or_else(|| v.get("parentToolUseId"))
        .or_else(|| v.get("toolUseId"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
}

fn record_agent_id(v: &Value) -> Option<&str> {
    v.get("agentId")
        .or_else(|| v.get("agent_id"))
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
}

/// Parse raw JSONL lines from a Claude sidechain transcript into structured steps.
/// Returns `available: false` with `"Transcript unavailable"` when no recognized
/// Claude transcript records (`user`/`assistant` with `message`) are found.
pub fn parse_sidechain_lines(call_id: &str, agent_id_hint: Option<String>, lines: &[String]) -> SidechainTranscript {
    let mut steps: Vec<SidechainStep> = Vec::new();
    let mut tool_index: HashMap<String, usize> = HashMap::new();
    let mut agent_id = agent_id_hint;
    let mut model: Option<String> = None;
    let mut first_ms: Option<i64> = None;
    let mut last_ms: Option<i64> = None;
    let mut recognized = 0usize;
    let mut tool_count = 0usize;

    for raw in lines {
        let Ok(v) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        let Some(rec_type) = v.get("type").and_then(|t| t.as_str()) else {
            continue;
        };
        if !matches!(rec_type, "user" | "assistant" | "system" | "progress") {
            continue;
        }
        if matches!(rec_type, "user" | "assistant") && v.get("message").is_some_and(|m| m.is_object()) {
            recognized += 1;
        }
        if agent_id.is_none() {
            agent_id = record_agent_id(&v).map(String::from);
        }
        let ts_str = v.get("timestamp").and_then(|t| t.as_str());
        if let Some(ms) = parse_ts_ms(ts_str) {
            first_ms = Some(first_ms.map_or(ms, |prev| prev.min(ms)));
            last_ms = Some(last_ms.map_or(ms, |prev| prev.max(ms)));
        }

        match rec_type {
            "assistant" => {
                if let Some(m) = v["message"]["model"].as_str().filter(|s| !s.is_empty() && *s != "<synthetic>") {
                    model = Some(m.to_string());
                }
                for part in v["message"]["content"].as_array().into_iter().flatten() {
                    match part["type"].as_str().unwrap_or("") {
                        "thinking" => {
                            let text = part["thinking"].as_str().unwrap_or("").trim();
                            if !text.is_empty() {
                                steps.push(SidechainStep::Reasoning {
                                    text: text.to_string(),
                                    ts: ts_str.map(String::from),
                                });
                            }
                        }
                        "text" => {
                            let text = part["text"].as_str().unwrap_or("").trim();
                            if !text.is_empty() {
                                steps.push(SidechainStep::Text {
                                    text: text.to_string(),
                                    ts: ts_str.map(String::from),
                                });
                            }
                        }
                        "tool_use" => {
                            let name = part["name"].as_str().unwrap_or("tool").to_string();
                            let input = part["input"].clone();
                            let sub_call_id = part["id"].as_str().unwrap_or("").to_string();
                            let title = super::mapper::tool_title(&name, &input);
                            let idx = steps.len();
                            steps.push(SidechainStep::ToolCall {
                                call_id: sub_call_id.clone(),
                                tool_type: ToolType::from_tool_name(&name),
                                name,
                                title,
                                input,
                                output: None,
                                is_error: false,
                                ts: ts_str.map(String::from),
                            });
                            if !sub_call_id.is_empty() {
                                tool_index.insert(sub_call_id, idx);
                            }
                            tool_count += 1;
                        }
                        _ => {}
                    }
                }
            }
            "user" => {
                for part in v["message"]["content"].as_array().into_iter().flatten() {
                    if part["type"] == "tool_result" {
                        let sub_call_id = part["tool_use_id"].as_str().unwrap_or("");
                        if let Some(&idx) = tool_index.get(sub_call_id) {
                            if let Some(SidechainStep::ToolCall { output, is_error, .. }) = steps.get_mut(idx) {
                                let text = text_of(&part["content"]);
                                *output = Some(text);
                                *is_error = part["is_error"].as_bool().unwrap_or(false);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if recognized == 0 {
        return SidechainTranscript::unavailable(call_id);
    }

    let final_answer = steps.iter().rev().find_map(|step| match step {
        SidechainStep::Text { text, .. } if !text.trim().is_empty() => Some(text.clone()),
        _ => None,
    });
    let duration_ms = match (first_ms, last_ms) {
        (Some(start), Some(end)) if end >= start => Some((end - start) as u64),
        _ => None,
    };
    let raw_lines = lines.iter().take(MAX_RAW_LINES).cloned().collect();

    SidechainTranscript {
        available: true,
        call_id: call_id.to_string(),
        agent_id,
        model,
        duration_ms,
        tool_count,
        steps,
        final_answer,
        raw_lines,
        unavailable_reason: None,
    }
}

fn read_lines_bounded(path: &Path) -> Option<Vec<String>> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::new();
    file.by_ref().take(MAX_SIDECHAIN_BYTES as u64).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<String> = text
        .lines()
        .map(|l| l.trim_end_matches('\r'))
        .filter(|l| !l.trim().is_empty())
        .map(String::from)
        .collect();
    Some(lines)
}

fn candidate_sidechain_files(main_transcript: &Path, agent_id: &str) -> Vec<PathBuf> {
    // Reject path traversal in agent_id.
    if agent_id.is_empty() || agent_id.contains(['/', '\\', '\0']) || agent_id.starts_with('.') {
        return Vec::new();
    }
    let filename = format!("agent-{agent_id}.jsonl");
    let session_dir = main_transcript.with_extension("");
    let mut paths = vec![
        session_dir.join("subagents").join(&filename),
        session_dir.join(&filename),
    ];
    if let Some(parent) = main_transcript.parent() {
        paths.push(parent.join(&filename));
    }
    paths
}

fn discover_sidechain_files(main_transcript: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let session_dir = main_transcript.with_extension("");
    for dir in [session_dir.join("subagents"), session_dir] {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("jsonl")
                && std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_file())
            {
                found.push(path);
            }
        }
    }
    found.sort();
    found
}

fn file_matches_call(lines: &[String], call_id: &str, prompt_hint: Option<&str>) -> bool {
    let normalized_hint = prompt_hint.map(str::trim).filter(|s| !s.is_empty());
    for line in lines.iter().take(6) {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if parent_call_id(&v) == Some(call_id) {
            return true;
        }
        if let Some(hint) = normalized_hint {
            if v["type"] == "user" {
                let text = text_of(&v["message"]["content"]);
                if text.trim() == hint || (!hint.is_empty() && text.contains(hint)) {
                    return true;
                }
            }
        }
    }
    false
}

/// Locate and parse the Claude sidechain transcript associated with `call_id`.
pub fn read_sidechain_for_call(
    main_transcript: &Path,
    call_id: &str,
    prompt_hint: Option<&str>,
) -> SidechainTranscript {
    if call_id.trim().is_empty() {
        return SidechainTranscript::unavailable(call_id);
    }
    let mut linked_agent_id: Option<String> = None;
    let mut inline_sidechain: Vec<String> = Vec::new();

    if let Some(main_lines) = read_lines_bounded(main_transcript) {
        for line in &main_lines {
            // Fast prefilter: skip megabytes of unrelated tool outputs before JSON parsing.
            if !line.contains("isSidechain") && !line.contains(call_id) {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            // Check inline sidechain records belonging to this Task call.
            if v["isSidechain"].as_bool() == Some(true) {
                let matches_call = parent_call_id(&v) == Some(call_id);
                let matches_agent = linked_agent_id.as_deref().is_some()
                    && record_agent_id(&v) == linked_agent_id.as_deref();
                if matches_call || matches_agent {
                    if linked_agent_id.is_none() {
                        linked_agent_id = record_agent_id(&v).map(String::from);
                    }
                    inline_sidechain.push(line.clone());
                }
                continue;
            }
            // Check tool_result referencing call_id for toolUseResult.agentId.
            if v["type"] == "user" {
                let has_call = v["message"]["content"]
                    .as_array()
                    .is_some_and(|parts| {
                        parts.iter().any(|p| p["type"] == "tool_result" && p["tool_use_id"].as_str() == Some(call_id))
                    });
                if has_call {
                    if let Some(id) = v["toolUseResult"]["agentId"]
                        .as_str()
                        .or_else(|| v["toolUseResult"]["agent_id"].as_str())
                        .filter(|s| !s.is_empty())
                    {
                        linked_agent_id = Some(id.to_string());
                    }
                }
            }
        }
    }

    // 1. Direct lookup via linked agentId from main transcript (incrementally tailed).
    if let Some(ref agent_id) = linked_agent_id {
        for candidate in candidate_sidechain_files(main_transcript, agent_id) {
            if let Some(lines) = tail_lines_cached(&candidate) {
                return parse_sidechain_lines(call_id, Some(agent_id.clone()), &lines);
            }
        }
    }

    // 2. Scan subagent files beside main transcript (covers in-progress sub-agents before tool_result lands).
    for candidate in discover_sidechain_files(main_transcript) {
        if let Some(lines) = tail_lines_cached(&candidate) {
            if file_matches_call(&lines, call_id, prompt_hint) {
                let guessed_agent = candidate
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .and_then(|s| s.strip_prefix("agent-"))
                    .map(String::from);
                return parse_sidechain_lines(call_id, linked_agent_id.or(guessed_agent), &lines);
            }
        }
    }

    // 3. Inline sidechain records inside the main transcript.
    if !inline_sidechain.is_empty() {
        return parse_sidechain_lines(call_id, linked_agent_id, &inline_sidechain);
    }

    SidechainTranscript::unavailable(call_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_recorded_claude_subagent_sidechain_fixture_linked_to_task_call() {
        let main = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/harness/claude/fixtures/sidechain_main.jsonl");
        let parsed = read_sidechain_for_call(&main, "toolu_task_1", None);
        assert!(parsed.available, "sidechain fixture must be readable");
        assert_eq!(parsed.call_id, "toolu_task_1");
        assert_eq!(parsed.agent_id.as_deref(), Some("a7f3c2"));
        assert_eq!(parsed.model.as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!(parsed.tool_count, 2);
        assert_eq!(parsed.duration_ms, Some(64_000));
        assert_eq!(parsed.raw_lines.len(), 6);
        assert!(
            parsed
                .final_answer
                .as_deref()
                .is_some_and(|a| a.contains("src/auth/jwt.ts:42")),
            "final answer: {:?}",
            parsed.final_answer
        );

        let tool_names: Vec<&str> = parsed
            .steps
            .iter()
            .filter_map(|step| match step {
                SidechainStep::ToolCall { name, .. } => Some(name.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(tool_names, vec!["Grep", "Read"]);

        // Verify tool results attached to their tool calls.
        let grep_output = parsed.steps.iter().find_map(|step| match step {
            SidechainStep::ToolCall { name, output, .. } if name == "Grep" => output.clone(),
            _ => None,
        });
        assert!(grep_output.as_deref().is_some_and(|o| o.contains("payload.exp < Date.now()")));
    }

    #[test]
    fn returns_transcript_unavailable_for_unknown_sidechain_layout() {
        let unknown = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/harness/claude/fixtures/sidechain_unknown.jsonl");
        let lines = read_lines_bounded(&unknown).unwrap();
        let parsed = parse_sidechain_lines("toolu_unknown", None, &lines);
        assert!(!parsed.available);
        assert_eq!(parsed.unavailable_reason.as_deref(), Some("Transcript unavailable"));
        assert!(parsed.steps.is_empty());

        // Missing call id also yields Transcript unavailable.
        let main = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/harness/claude/fixtures/sidechain_main.jsonl");
        let missing = read_sidechain_for_call(&main, "toolu_missing", None);
        assert!(!missing.available);
        assert_eq!(missing.unavailable_reason.as_deref(), Some("Transcript unavailable"));
    }

    #[test]
    fn sidechain_tailer_reads_appended_chunks_incrementally() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("agent-live1.jsonl");
        std::fs::write(
            &file,
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n{\"type\":\"assistant\"",
        )
        .unwrap();

        let mut tailer = SidechainTailer::new(file.clone());
        let first = tailer.poll_lines();
        assert_eq!(first.len(), 1);

        // Complete the second line and append a third.
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(&file).unwrap();
        writeln!(f, ",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":\"done\"}}]}}}}").unwrap();
        let second = tailer.poll_lines();
        assert_eq!(second.len(), 1);
        let parsed = parse_sidechain_lines("call-live", Some("live1".into()), &[first[0].clone(), second[0].clone()]);
        assert!(parsed.available);
        assert_eq!(parsed.final_answer.as_deref(), Some("done"));
    }
}
