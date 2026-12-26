//! Lossless native transcript copies for conversation reset. Display decoders
//! deliberately skip unknown records; this writer must instead fail closed
//! wherever a record could change what the agent reads.
use anyhow::{bail, ensure, Context, Result};
use serde_json::Value;

use crate::events::{AgentEvent, Payload, TurnStatus};

pub struct Anchor<'a> {
    pub timestamp: &'a str,
    pub text: &'a str,
    pub message_id: Option<&'a str>,
}

/// Anchor information for tolerant conversation rewind: prefers the last
/// retained assistant text, and can also cut right before the first dropped
/// user prompt (covering tool-only or aborted turns).
pub struct ResetAnchor<'a> {
    pub assistant: Option<Anchor<'a>>,
    pub next_user_text: Option<&'a str>,
}

pub fn anchor_for_retained<'a>(retained: &'a [AgentEvent], dropped: &'a [AgentEvent]) -> ResetAnchor<'a> {
    let mut assistant = None;
    for event in retained.iter().rev().filter(|e| e.subagent.is_none()) {
        match &event.payload {
            Payload::AssistantText { text, block } if !text.is_empty() => {
                assistant = Some(Anchor {
                    timestamp: event.message_ts.as_deref().unwrap_or(&event.ts),
                    text,
                    message_id: block.as_ref().map(|b| b.message_id.as_str()),
                });
                break;
            }
            Payload::TurnStarted { .. } | Payload::UserMessage { .. } => break,
            _ => {}
        }
    }
    let next_user_text = dropped.iter().filter(|e| e.subagent.is_none()).find_map(|event| match &event.payload {
        Payload::UserMessage { text, .. } if !text.trim().is_empty() => Some(text.as_str()),
        _ => None,
    });
    ResetAnchor { assistant, next_user_text }
}

pub fn anchor(events: &[AgentEvent], end_seq: u64) -> Result<(usize, Anchor<'_>)> {
    let end = events.iter().position(|e| e.seq == end_seq && e.subagent.is_none()
        && matches!(e.payload, Payload::TurnCompleted { status: TurnStatus::Ok, .. }))
        .context("Choose a successfully completed turn to reset to.")?;
    for event in events[..end].iter().rev().filter(|e| e.subagent.is_none()) {
        match &event.payload {
            Payload::AssistantText { text, block } => return Ok((end, Anchor {
                timestamp: event.message_ts.as_deref().unwrap_or(&event.ts), text,
                message_id: block.as_ref().map(|b| b.message_id.as_str()),
            })),
            Payload::TurnStarted { .. } | Payload::TurnCompleted { .. } => break,
            _ => {}
        }
    }
    bail!("This turn has no recorded answer that can be matched to the agent's transcript.")
}

fn same_time(a: &str, b: &str) -> bool {
    match (chrono::DateTime::parse_from_rfc3339(a), chrono::DateTime::parse_from_rfc3339(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// None copies the complete saved original for Undo. Never rewrite arbitrary
/// strings: messages, tool output and encrypted model context stay verbatim.
pub fn duplicate(harness: &str, source: &str, old_id: &str, new_id: &str, anchor: Option<&Anchor<'_>>) -> Result<String> {
    ensure!(uuid::Uuid::parse_str(old_id).is_ok() && uuid::Uuid::parse_str(new_id).is_ok(), "Invalid conversation id.");
    let mut records: Vec<Value> = source.lines().filter(|l| !l.trim().is_empty())
        .map(|line| serde_json::from_str(line).context("Unknown transcript format: invalid JSON. Nothing was copied."))
        .collect::<Result<_>>()?;
    ensure!(!records.is_empty(), "The agent's transcript is empty. Nothing was copied.");
    let end = match harness {
        "claude" => claude(&records, old_id, anchor)?,
        "codex" => codex(&records, old_id, anchor)?,
        _ => bail!("Only Claude Code and Codex CLI conversations can be copied."),
    };
    records.truncate(end);
    serialize_rewritten(harness, records, old_id, new_id)
}

/// Tolerant prefix duplication for chat rewind across `Pty`, `StructuredStdio`,
/// and `ExperimentalCodexStdio`: tolerates unknown future CLI record types and
/// matches either the retained turn's answer or the boundary strictly before
/// the first dropped user prompt (covering tool-only and aborted turns).
pub fn duplicate_for_reset(
    harness: &str,
    source: &str,
    old_id: &str,
    new_id: &str,
    anchor: Option<&ResetAnchor<'_>>,
) -> Result<String> {
    ensure!(uuid::Uuid::parse_str(old_id).is_ok() && uuid::Uuid::parse_str(new_id).is_ok(), "Invalid conversation id.");
    let mut records: Vec<Value> = source.lines().filter(|l| !l.trim().is_empty())
        .map(|line| serde_json::from_str(line).context("Invalid transcript JSON."))
        .collect::<Result<_>>()?;
    ensure!(!records.is_empty(), "The agent's transcript is empty.");
    let end = match harness {
        "claude" => claude_tolerant(&records, old_id, anchor)?,
        "codex" => codex_tolerant(&records, old_id, anchor)?,
        _ => bail!("Native transcript duplication supports Claude and Codex only."),
    };
    records.truncate(end);
    serialize_rewritten(harness, records, old_id, new_id)
}

fn serialize_rewritten(harness: &str, records: Vec<Value>, old_id: &str, new_id: &str) -> Result<String> {
    let mut out = String::new();
    let mut unknown = std::collections::BTreeSet::new();
    for mut record in records {
        if harness == "claude" {
            // Bookkeeping can name a leaf from a later branch. The CLI derives
            // the leaf from the retained messages; never carry those hints.
            // The same holds for notes of a kind nobody here knows.
            let kind = record["type"].as_str().unwrap_or("");
            if matches!(kind, "last-prompt" | "ai-title" | "custom-title" | "summary" | "session-owner" | "api-request" | "api-request-blob" | "api-request-shape" | "cost-state" | "queue-operation") { continue; }
            if !known_claude_record(kind) && !in_message_chain(&record) {
                unknown.insert(kind.chars().take(64).collect::<String>());
                continue;
            }
            if record.get("sessionId").is_some() { record["sessionId"] = new_id.into(); }
        } else {
            if record["type"] == "session_meta" {
                record["payload"]["id"] = new_id.into();
                if record["payload"].get("session_id").is_some() { record["payload"]["session_id"] = new_id.into(); }
                // A reset is an independent conversation, never a fork that
                // might load additional context from its parent.
                if let Some(p) = record["payload"].as_object_mut() { p.remove("forked_from_id"); }
            }
            for key in ["thread_id", "session_id"] {
                if record["payload"][key] == old_id { record["payload"][key] = new_id.into(); }
            }
        }
        out.push_str(&serde_json::to_string(&record)?);
        out.push('\n');
    }
    if !unknown.is_empty() {
        // Names only: this is how we hear of a kind that should be carried.
        log::info!("left Claude records of an unknown kind out of the copy {new_id}: {unknown:?}");
    }
    Ok(out)
}

fn claude_user_matches(v: &Value, expected: &str) -> bool {
    let content = &v["message"]["content"];
    if let Some(s) = content.as_str() {
        return s.trim() == expected.trim();
    }
    if let Some(parts) = content.as_array() {
        return parts.iter().any(|p| p["type"] == "text" && p["text"].as_str().is_some_and(|t| t.trim() == expected.trim()));
    }
    false
}

fn claude_tolerant(records: &[Value], id: &str, anchor: Option<&ResetAnchor<'_>>) -> Result<usize> {
    let mut strict_matched = Vec::new();
    let mut relaxed_matched = Vec::new();
    let mut next_user_matched = Vec::new();
    let mut messages = false;
    for (i, v) in records.iter().enumerate() {
        let Some(kind) = v["type"].as_str() else { continue };
        ensure!(v.get("sessionId").is_none_or(|s| s == id), "Claude transcript contains another conversation.");
        if matches!(kind, "user" | "assistant") {
            messages = true;
        }
        if let Some(ra) = anchor {
            if kind == "assistant" && v["isSidechain"] != true {
                if let Some(a) = &ra.assistant {
                    let has_text = v["message"]["content"]
                        .as_array()
                        .is_some_and(|parts| parts.iter().any(|p| p["type"] == "text" && p["text"] == a.text));
                    if has_text {
                        if same_time(v["timestamp"].as_str().unwrap_or(""), a.timestamp)
                            && v["message"]["stop_reason"] == "end_turn"
                        {
                            strict_matched.push(i + 1);
                        }
                        relaxed_matched.push(i + 1);
                    }
                }
            }
            if kind == "user" && v["isSidechain"] != true {
                if let Some(next_text) = ra.next_user_text {
                    if claude_user_matches(v, next_text) && i > 0 {
                        next_user_matched.push(i);
                    }
                }
            }
        }
    }
    ensure!(messages, "Claude transcript has no messages.");
    let Some(_) = anchor else {
        return Ok(records.len());
    };
    if strict_matched.len() == 1 {
        return Ok(strict_matched[0]);
    }
    if relaxed_matched.len() == 1 {
        return Ok(relaxed_matched[0]);
    }
    if next_user_matched.len() == 1 {
        let cut = next_user_matched[0];
        let has_retained_messages = records[..cut]
            .iter()
            .any(|r| matches!(r["type"].as_str(), Some("user" | "assistant")) && r["isSidechain"] != true);
        if has_retained_messages {
            return Ok(cut);
        }
    }
    bail!("Cannot uniquely locate this turn boundary in the Claude transcript.")
}

fn codex_user_matches(v: &Value, expected: &str) -> bool {
    let kind = v["type"].as_str().unwrap_or("");
    let p = &v["payload"];
    if kind == "event_msg" && p["type"] == "user_message" {
        return p["message"].as_str().is_some_and(|s| s.trim() == expected.trim());
    }
    if kind == "response_item" && p["type"] == "message" && p["role"] == "user" {
        if let Some(parts) = p["content"].as_array() {
            return parts.iter().any(|part| part["text"].as_str().is_some_and(|t| t.trim() == expected.trim()));
        }
    }
    false
}

fn codex_tolerant(records: &[Value], id: &str, anchor: Option<&ResetAnchor<'_>>) -> Result<usize> {
    ensure!(records[0]["type"] == "session_meta" && records[0]["payload"]["id"] == id, "Invalid Codex rollout header.");
    let Some(ra) = anchor else {
        return Ok(records.len());
    };
    let mut strict_matches = Vec::new();
    let mut relaxed_matches = Vec::new();
    let mut next_user_cuts = Vec::new();
    for (i, v) in records.iter().enumerate() {
        let kind = v["type"].as_str().unwrap_or("");
        let p = &v["payload"];
        if let Some(a) = &ra.assistant {
            if kind == "response_item"
                && p["type"] == "message"
                && p["role"] == "assistant"
                && p["content"].as_array().is_some_and(|parts| parts.iter().any(|part| part["text"] == a.text))
            {
                let turn = p["internal_chat_message_metadata_passthrough"]["turn_id"].as_str();
                let mut end = None;
                let mut relaxed_end = i + 1;
                for (j, later) in records.iter().enumerate().skip(i + 1) {
                    let lkind = later["type"].as_str().unwrap_or("");
                    let lpt = later["payload"]["type"].as_str().unwrap_or("");
                    if lkind == "event_msg" && lpt == "task_complete" && turn.is_some_and(|t| later["payload"]["turn_id"] == t) {
                        end = Some(j + 1);
                        relaxed_end = j + 1;
                        break;
                    }
                    if lkind == "event_msg" && matches!(lpt, "task_complete" | "turn_aborted") {
                        relaxed_end = j + 1;
                        break;
                    }
                    if lkind == "token_usage_record" || (lkind == "event_msg" && lpt == "token_count") {
                        relaxed_end = j + 1;
                    } else {
                        break;
                    }
                }
                if a.message_id.is_some_and(|mid| p["id"] == mid) {
                    if let Some(end) = end {
                        strict_matches.push(end);
                    }
                }
                relaxed_matches.push(relaxed_end);
            }
        }
        if let Some(next_text) = ra.next_user_text {
            if codex_user_matches(v, next_text) && i > 1 {
                // Step back over turn_context / task_started that immediately precede this user message.
                let mut cut = i;
                while cut > 1 {
                    let prev = &records[cut - 1];
                    let pkind = prev["type"].as_str().unwrap_or("");
                    let ppt = prev["payload"]["type"].as_str().unwrap_or("");
                    if pkind == "turn_context" || (pkind == "event_msg" && ppt == "task_started") {
                        cut -= 1;
                    } else {
                        break;
                    }
                }
                if !next_user_cuts.contains(&cut) {
                    next_user_cuts.push(cut);
                }
            }
        }
    }
    if strict_matches.len() == 1 {
        return Ok(strict_matches[0]);
    }
    if relaxed_matches.len() == 1 {
        return Ok(relaxed_matches[0]);
    }
    if next_user_cuts.len() == 1 {
        let cut = next_user_cuts[0];
        let has_retained_messages = records[..cut].iter().any(|r| {
            let kind = r["type"].as_str().unwrap_or("");
            let pt = r["payload"]["type"].as_str().unwrap_or("");
            (kind == "response_item" && pt == "message")
                || (kind == "event_msg" && matches!(pt, "user_message" | "agent_message"))
        });
        if has_retained_messages {
            return Ok(cut);
        }
    }
    bail!("Cannot uniquely locate this turn boundary in the Codex rollout.")
}

fn known_claude_record(kind: &str) -> bool {
    matches!(kind, "user" | "assistant" | "system" | "attachment" | "progress" | "queue-operation" | "last-prompt" | "mode" | "permission-mode" | "atis-latch" | "file-history-snapshot" | "summary" | "ai-title" | "custom-title" | "tag" | "agent-name" | "agent-color" | "session-owner" | "api-request" | "api-request-blob" | "api-request-shape" | "cost-state")
}

/// Whether a record is a link of Claude's chain of messages, or carries one.
fn in_message_chain(record: &Value) -> bool {
    ["uuid", "parentUuid", "logicalParentUuid", "message"].iter().any(|key| record.get(key).is_some())
}

fn claude(records: &[Value], id: &str, anchor: Option<&Anchor<'_>>) -> Result<usize> {
    let mut matched = Vec::new();
    let mut messages = false;
    for (i, v) in records.iter().enumerate() {
        let kind = v["type"].as_str().context("Unknown Claude transcript format: missing record type.")?;
        // Claude Code adds kinds of notes between the messages with its versions.
        // A note cannot change the conversation; an unknown link in it could.
        ensure!(known_claude_record(kind) || !in_message_chain(v),
            "Unknown Claude transcript record '{kind}'. Nothing was copied.");
        ensure!(v.get("sessionId").is_none_or(|s| s == id), "Claude transcript contains another conversation. Nothing was copied.");
        if matches!(kind, "user" | "assistant") {
            messages = true;
            ensure!(v["uuid"].as_str().is_some() && v["message"].is_object() && v["sessionId"] == id,
                "Unknown Claude message format. Nothing was copied.");
        }
        if kind == "assistant" && v["isSidechain"] != true {
            if let Some(a) = anchor {
                if same_time(v["timestamp"].as_str().unwrap_or(""), a.timestamp)
                    && v["message"]["stop_reason"] == "end_turn"
                    && v["message"]["content"].as_array().is_some_and(|parts| parts.iter().any(|p| p["type"] == "text" && p["text"] == a.text)) {
                    matched.push(i + 1);
                }
            }
        }
    }
    ensure!(messages, "Unknown Claude transcript format: no messages.");
    match anchor {
        None => Ok(records.len()),
        Some(_) => { ensure!(matched.len() == 1, "Cannot uniquely locate this turn's final answer in the Claude transcript. Nothing was copied."); Ok(matched[0]) }
    }
}

fn codex(records: &[Value], id: &str, anchor: Option<&Anchor<'_>>) -> Result<usize> {
    ensure!(records[0]["type"] == "session_meta" && records[0]["payload"]["id"] == id
        && records[0]["payload"]["cli_version"].as_str().is_some(), "Unknown Codex rollout header. Nothing was copied.");
    let mut matches = Vec::new();
    for (i, v) in records.iter().enumerate() {
        let kind = v["type"].as_str().context("Unknown Codex rollout record.")?;
        ensure!(matches!(kind, "session_meta" | "event_msg" | "response_item" | "turn_context" | "world_state" | "compacted" | "token_usage_record"), "Unknown Codex rollout record '{kind}'. Nothing was copied.");
        ensure!(v["payload"].is_object() && (i == 0 || kind != "session_meta"), "Unknown Codex rollout structure. Nothing was copied.");
        let payload_type = v["payload"]["type"].as_str().unwrap_or("");
        if kind == "event_msg" {
            ensure!(matches!(payload_type, "task_started" | "task_complete" | "turn_aborted" | "token_count" | "context_compacted"
                | "thread_settings_applied" | "stream_error" | "error" | "warning" | "item_started" | "item_completed"
                | "user_message" | "agent_message" | "agent_reasoning" | "agent_reasoning_raw_content"
                | "exec_command_begin" | "exec_command_end" | "patch_apply_begin" | "patch_apply_end"
                | "web_search_begin" | "web_search_end" | "entered_review_mode" | "exited_review_mode"
                | "collab_agent_spawn_begin" | "collab_agent_spawn_end" | "collab_agent_interaction_begin" | "collab_agent_interaction_end"
                | "collab_waiting_begin" | "collab_waiting_end" | "collab_close_begin" | "collab_close_end"
                | "collab_resume_begin" | "collab_resume_end"),
                "Unknown Codex event '{payload_type}'. Nothing was copied.");
        }
        if kind == "response_item" {
            ensure!(matches!(payload_type, "message" | "reasoning" | "function_call" | "function_call_output"
                | "custom_tool_call" | "custom_tool_call_output" | "web_search_call" | "image_generation_call"
                | "local_shell_call" | "ghost_snapshot" | "compaction" | "additional_tools"),
                "Unknown Codex model input '{payload_type}'. Nothing was copied.");
        }
        if let Some(a) = anchor {
            let p = &v["payload"];
            if kind == "response_item" && p["type"] == "message" && p["role"] == "assistant"
                && a.message_id.is_some_and(|mid| p["id"] == mid)
                && p["content"].as_array().is_some_and(|parts| parts.iter().any(|p| p["text"] == a.text)) {
                // Include the model's final answer on its input tape, then the
                // task_complete that follows. The display event alone is too early.
                let turn = p["internal_chat_message_metadata_passthrough"]["turn_id"].as_str();
                let mut end = None;
                for (j, later) in records.iter().enumerate().skip(i + 1) {
                    if later["type"] == "event_msg" && later["payload"]["type"] == "task_complete"
                        && turn.is_some_and(|t| later["payload"]["turn_id"] == t) { end = Some(j + 1); break; }
                    if later["type"] != "token_usage_record" && !(later["type"] == "event_msg" && later["payload"]["type"] == "token_count") { break; }
                }
                if let Some(end) = end { matches.push(end); }
            }
        }
    }
    match anchor {
        None => Ok(records.len()),
        Some(_) => { ensure!(matches.len() == 1, "Cannot uniquely locate this completed turn in the Codex rollout. Nothing was copied."); Ok(matches[0]) }
    }
}

#[cfg(test)]
#[path = "reset_tests.rs"]
mod tests;
