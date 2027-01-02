//! Codex's own rollout, read as it is written.
//!
//! Codex appends one JSON record per event to
//! `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`, interactive or
//! not. A PTY-first tab has no wire protocol to read, so this file **is** the
//! conversation.
//!
//! Each record is `{"timestamp", "ordinal", "type", "payload"}` and there are
//! two kinds worth knowing apart:
//!
//! - **`event_msg`** is the stream the TUI itself draws from: typed items
//!   (`UserMessage`, `AgentMessage`, `CommandExecution`, `FileChange`,
//!   `Reasoning`…) plus turn and usage bookkeeping. This is the conversation.
//! - **`response_item`** is the model's input tape: the same messages again,
//!   but also the developer prompts, the environment context, the encrypted
//!   reasoning blobs and the `exec` wrapper Codex builds around every shell
//!   command. Drawing it would show the reader the harness rather than the
//!   conversation. Only the structured update_plan call is read from it,
//!   since the terminal has no app-server plan notification. A plan made
//!   inside an `exec` script is not one: it comes by its hook
//!   (`plan::from_hook`).
//!
//! `session_meta` and `world_state` are configuration snapshots and carry
//! nothing the transcript view draws. Two more are not drawn either, but say
//! which model and reasoning effort the conversation is on, and that is how
//! a change made in the terminal reaches the chat (#404):
//!
//! - **`turn_context`** is written as each turn starts, with the `model` and
//!   `effort` that turn runs on;
//! - **`thread_settings_applied`** (an `event_msg`) is written the moment the
//!   reader confirms the TUI's `/model` picker, with `model` and
//!   `reasoning_effort`. A conversation that has no rollout yet — nothing
//!   has been sent — has nowhere to write it, and the first `turn_context`
//!   says the same thing a moment after the first prompt.
//!
//! Both also say what the conversation may do without asking (#417): the
//! `approval_policy`, and the sandbox — by name in `turn_context`
//! (`sandbox_policy.type`), as a `permission_profile` in
//! `thread_settings_applied`, which the TUI's `/permissions` writes the
//! moment a preset is confirmed.
//!
//! Shapes were captured from codex-cli 0.152.0 and 0.153.4 through a PTY,
//! and goal snapshots from 0.164.0 through an isolated app-server thread.
//! The fixtures retain the records used to verify these contracts.

use serde_json::Value;

use crate::events::{BlockRef, EditKind, FileEdit, Goal, ImageRef, Payload, ToolResult, ToolType, Usage};
use crate::harness::settings::{Signal, Stance};
use crate::harness::tui::TurnMark;

fn block(id: &str) -> BlockRef {
    BlockRef { message_id: id.to_string(), index: 0 }
}

/// The text of an item's `content` array. Codex capitalises the variant in
/// the item stream (`Text`) and lower-cases it on the wire (`text`,
/// `input_text`, `output_text`); all of them are prose.
fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| match p["type"].as_str().unwrap_or("") {
                "Text" | "text" | "input_text" | "output_text" => p["text"].as_str().map(String::from),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// A `Reasoning` item's prose. The summary is what the reader is meant to
/// see; `raw_content` is only present when the model was asked for it.
fn reasoning_text(item: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    for key in ["summary_text", "raw_content"] {
        for p in item[key].as_array().into_iter().flatten() {
            let t = p.as_str().map(String::from).or_else(|| p["text"].as_str().map(String::from)).unwrap_or_default();
            if !t.is_empty() {
                parts.push(t);
            }
        }
    }
    parts.join("\n")
}

/// The command a `CommandExecution` ran. Codex records the argv it handed the
/// shell (`["/bin/zsh", "-lc", "…"]`); the last element is the command the
/// reader meant.
fn command_of(item: &Value) -> String {
    let argv = item["command"].as_array();
    match argv {
        Some(a) if a.len() > 1 => a.last().and_then(|c| c.as_str()).unwrap_or_default().to_string(),
        Some(a) => a.iter().filter_map(|c| c.as_str()).collect::<Vec<_>>().join(" "),
        None => item["command"].as_str().unwrap_or_default().to_string(),
    }
}

fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("")
}

/// `file:///a/b` as Codex writes an item's cwd, back to a path.
fn plain_path(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    Some(s.strip_prefix("file://").unwrap_or(s).to_string())
}

/// One rollout record as payloads. Unknown records yield nothing.
///
/// `skip` is the tail's list of records already logged under another id; it
/// is a Claude fork's problem and Codex has no equivalent, since a Codex
/// conversation is only ever appended to.
/// The "2/5" of a reconnect notice: the attempt and how many there are.
fn retry_count(message: &str) -> Option<(u32, u32)> {
    message.split(|c: char| !c.is_ascii_digit() && c != '/').find_map(|word| {
        let (attempt, max) = word.split_once('/')?;
        Some((attempt.parse().ok()?, max.parse().ok()?))
    })
}

pub fn decode_line(line: &str, skip: &std::collections::HashSet<String>, out: &mut Vec<Payload>) {
    decode_marked(line, skip, out);
}

/// [`decode_line`], and what the record says about the turn, for the session
/// watcher, from the one parse of the record. The same `task_complete` the
/// decoder leaves to the hooks is, when the hooks have gone quiet, the
/// evidence that the turn is over rather than stalled.
pub fn decode_marked(line: &str, skip: &std::collections::HashSet<String>, out: &mut Vec<Payload>) -> Option<TurnMark> {
    let v = serde_json::from_str::<Value>(line).ok()?;
    decode_value(&v, skip, out)
}

/// Decode an already-parsed rollout JSON value without re-deserializing the line.
pub fn decode_value(v: &Value, _skip: &std::collections::HashSet<String>, out: &mut Vec<Payload>) -> Option<TurnMark> {
    match v["type"].as_str() {
        Some("event_msg") => {}
        Some("response_item") => {
            let call = &v["payload"];
            if call["type"] == "function_call" && call["name"] == "update_plan" {
                let id = call["call_id"].as_str()?;
                let input = serde_json::from_str::<Value>(call["arguments"].as_str()?).ok()?;
                let events = super::plan::snapshot(&input, format!("codex-plan-{id}"))?;
                out.extend(events.iter().flat_map(crate::structured_chat::structured_event_to_payloads));
            }
            return None;
        }
        Some("turn_context") => {
            let context = &v["payload"];
            report_settings(context["model"].as_str(), context["effort"].as_str(), out);
            report_stance(context["approval_policy"].as_str(), context["sandbox_policy"]["type"].as_str(), out);
            return None;
        }
        _ => return None,
    }
    let mark = match v["payload"]["type"].as_str().unwrap_or("") {
        "task_started" => Some(TurnMark::Opened),
        "task_complete" => Some(TurnMark::Ended),
        "turn_aborted" => Some(TurnMark::Aborted),
        _ => None,
    };
    decode_event(&v["payload"], out);
    mark
}

/// The mark alone.
#[cfg(test)]
fn turn_mark(line: &str) -> Option<TurnMark> {
    decode_marked(line, &Default::default(), &mut Vec::new())
}

/// The model and effort a record says the conversation is on.
fn report_settings(model: Option<&str>, effort: Option<&str>, out: &mut Vec<Payload>) {
    if let Some(signal) = Signal::current(model, effort) {
        out.push(Payload::ProviderSettings { signal });
    }
}

/// The approval policy and sandbox a record says the conversation is under
/// (#417). Both or nothing: half a stance is not one.
fn report_stance(approval: Option<&str>, sandbox: Option<&str>, out: &mut Vec<Payload>) {
    if let (Some(approval), Some(sandbox)) = (approval, sandbox) {
        let stance = Stance::Sandboxed { approval: approval.into(), sandbox: sandbox.into() };
        out.push(Payload::ProviderSettings { signal: Signal::Permissions { stance } });
    }
}

/// The sandbox a `permission_profile` comes down to. `thread_settings_applied`
/// carries the profile and not the sandbox's name (0.153.4): no profile at
/// all is no sandbox, and a managed one is the workspace sandbox if it may
/// write anywhere and the read-only one if it may not. Any other shape is
/// left to the next `turn_context`, which names the sandbox outright.
fn profile_sandbox(profile: &Value) -> Option<&'static str> {
    match profile["type"].as_str()? {
        "disabled" => Some(crate::harness::codex::NO_SANDBOX),
        "managed" => {
            let entries = profile["file_system"]["entries"].as_array()?;
            Some(if entries.iter().any(|entry| entry["access"] == "write") { "workspace-write" } else { "read-only" })
        }
        _ => None,
    }
}

fn decode_event(p: &Value, out: &mut Vec<Payload>) {
    match p["type"].as_str().unwrap_or("") {
        // Captured from 0.164.0. These are snapshots, not token deltas; a
        // turn ending or failing says nothing about the goal's lifecycle.
        "thread_goal_updated" => {
            if let Ok(goal) = serde_json::from_value::<Goal>(p["goal"].clone()) {
                if !goal.objective.trim().is_empty() && goal.token_budget != Some(0) {
                    out.push(Payload::GoalUpdated { goal });
                }
            }
        }
        "thread_goal_cleared" => out.push(Payload::GoalCleared),
        "task_started" => out.push(Payload::ModelRequestStarted),
        "thread_settings_applied" => {
            let settings = &p["thread_settings"];
            report_settings(settings["model"].as_str(), settings["reasoning_effort"].as_str(), out);
            report_stance(settings["approval_policy"].as_str(), profile_sandbox(&settings["permission_profile"]), out);
        }
        // `task_complete` and `turn_aborted` say the turn ended, and so do the
        // `Stop` and `Interrupt` hooks — with the same reply and moments
        // apart. Two closers is one too many: the second lands as a turn with
        // no prompt in front of it and draws the reply again under a second
        // "worked for" line. The hooks are the authority (they are what closes
        // a Claude turn too, and they carry the same `last_assistant_message`),
        // so these records only carry the tail forward to them.
        //
        // But a turn Codex gave up on calls no `Stop` hook, and 0.180 writes
        // its reason nowhere else than in `task_complete`. Left out, a lost
        // connection or a limit reads as a turn that ended well.
        "task_complete" => {
            if let Some(message) = p["error"]["message"].as_str().filter(|message| !message.trim().is_empty()) {
                out.push(Payload::Error { message: message.to_string(), fatal: false, detail: None });
            }
        }
        "turn_aborted" => {}
        "token_count" => {
            let info = &p["info"];
            // `last` is what the next request will carry, which is occupancy;
            // `total` is cumulative over the turn and would over-report it
            // several times.
            let last = &info["last_token_usage"];
            if last.is_object() || info["total_token_usage"].is_object() {
                out.push(Payload::UsageUpdate(Usage {
                    input_tokens: last["input_tokens"].as_u64(),
                    output_tokens: last["output_tokens"].as_u64(),
                    context_used: last["total_tokens"].as_u64(),
                    context_max: info["model_context_window"].as_u64(),
                    cost_usd: None,
                    model: None,
                    ..Default::default()
                }));
            }
        }
        "context_compacted" => out.push(Payload::ContextCompacted { pre_tokens: None, post_tokens: None }),
        "stream_error" | "error" => {
            let message = p["message"].as_str().or_else(|| p["error"]["message"].as_str()).unwrap_or("Codex reported an error");
            // A `stream_error` is Codex reconnecting, "Reconnecting... 2/5":
            // a failure only once the attempts are spent.
            match p["type"].as_str().filter(|kind| *kind == "stream_error").and_then(|_| retry_count(message)) {
                Some((attempt, max_retries)) => out.push(Payload::ApiRetry { attempt, max_retries, reason: Some(message.to_string()) }),
                None => out.push(Payload::Error { message: message.to_string(), fatal: false, detail: None }),
            }
        }
        "item_completed" => decode_item(&p["item"], out),
        _ => {}
    }
}

fn decode_item(item: &Value, out: &mut Vec<Payload>) {
    let id = item["id"].as_str().unwrap_or_default().to_string();
    match item["type"].as_str().unwrap_or("") {
        // Codex 0.153.4 persists this completed item in paginated rollouts;
        // only legacy rollouts persist `context_compacted` (#644). The item
        // confirms completion, carries no token counts and is not a turn.
        "ContextCompaction" => out.push(Payload::ContextCompacted { pre_tokens: None, post_tokens: None }),
        "UserMessage" => {
            let text = text_of(&item["content"]);
            if !text.is_empty() {
                // Attached files' paths follow the typed text (PRO-290).
                let (text, files) = crate::attachments::split_block(&text);
                out.push(Payload::UserMessage { author: None, bot: None, text, images: Vec::new(), files, baseline: None, queued: false, cwd: None });
            }
        }
        "AgentMessage" => {
            let text = text_of(&item["content"]);
            if !text.is_empty() {
                out.push(Payload::AssistantText { block: Some(block(&id)), text });
            }
        }
        "Reasoning" => {
            let text = reasoning_text(item);
            if !text.is_empty() {
                out.push(Payload::Reasoning { block: Some(block(&id)), text });
            }
        }
        "CommandExecution" => {
            let command = command_of(item);
            out.push(Payload::ToolCallStarted {
                call_id: id.clone(),
                name: "shell".into(),
                tool_type: ToolType::Shell,
                input: serde_json::json!({"command": command, "cwd": plain_path(&item["cwd"])}),
                title: Some(format!("shell {}", first_line(&command))),
            });
            let status = item["status"].as_str().unwrap_or("completed");
            let exit_code = item["exit_code"].as_i64().map(|c| c as i32);
            let is_error = status != "completed" || exit_code.is_some_and(|c| c != 0);
            let text = item["aggregated_output"]
                .as_str()
                .or_else(|| item["formatted_output"].as_str())
                .map(String::from)
                .unwrap_or_else(|| if is_error { format!("Command {status}") } else { String::new() });
            out.push(Payload::ToolCallCompleted { call_id: id, result: ToolResult { text, is_error, exit_code, ..Default::default() } });
        }
        "FileChange" => {
            let edits = file_edits(&item["changes"]);
            let paths: Vec<&str> = edits.iter().map(|e| e.path.as_str()).collect();
            out.push(Payload::ToolCallStarted {
                call_id: id.clone(),
                name: "apply_patch".into(),
                tool_type: ToolType::FileEdit,
                input: serde_json::json!({"paths": paths}),
                title: Some(match paths.as_slice() {
                    [one] => format!("apply_patch {one}"),
                    many => format!("apply_patch {} files", many.len()),
                }),
            });
            if !edits.is_empty() {
                out.push(Payload::FileEdits { call_id: Some(id.clone()), edits });
            }
            let failed = item["status"].as_str().unwrap_or("completed") != "completed";
            let text = item["stderr"].as_str().filter(|s| !s.is_empty()).or_else(|| item["stdout"].as_str()).unwrap_or_default().to_string();
            out.push(Payload::ToolCallCompleted { call_id: id, result: ToolResult { text, is_error: failed, ..Default::default() } });
        }
        "McpToolCall" => {
            let name = format!("mcp__{}__{}", item["server"].as_str().unwrap_or("mcp"), item["tool"].as_str().unwrap_or("call"));
            out.push(Payload::ToolCallStarted {
                call_id: id.clone(),
                name: name.clone(),
                tool_type: ToolType::Mcp,
                input: item["arguments"].clone(),
                title: Some(name),
            });
            let failed = item["status"].as_str().unwrap_or("completed") != "completed";
            out.push(Payload::ToolCallCompleted {
                call_id: id,
                result: ToolResult { text: text_of(&item["result"]), is_error: failed, ..Default::default() },
            });
        }
        "WebSearch" => {
            let query = item["query"].as_str().unwrap_or_default().to_string();
            out.push(Payload::ToolCallStarted {
                call_id: id.clone(),
                name: "web_search".into(),
                tool_type: ToolType::Web,
                input: serde_json::json!({"query": query}),
                title: Some(format!("web_search {query}")),
            });
            out.push(Payload::ToolCallCompleted { call_id: id, result: ToolResult::default() });
        }
        // A picture the image generator made, saved as a file the chat can draw.
        "Extension" if item["kind"].as_str() == Some("image_gen.generation") => {
            let prompt = item["revisedPrompt"].as_str().unwrap_or_default().to_string();
            out.push(Payload::ToolCallStarted {
                call_id: id.clone(),
                name: "image_gen".into(),
                tool_type: ToolType::Other,
                input: serde_json::json!({"prompt": prompt}),
                title: Some(format!("image_gen {}", first_line(&prompt))),
            });
            let saved = item["savedPath"].as_str().filter(|p| !p.is_empty());
            let failure = item["failure"].as_str().filter(|f| !f.is_empty()).map(String::from);
            let failed = failure.is_some() || item["status"].as_str().unwrap_or("completed") != "completed" || saved.is_none();
            let images = saved
                .map(|path| ImageRef { url: path.to_string(), media_type: crate::media_types::media_type(std::path::Path::new(path)).map(|m| m.mime.clone()), name: std::path::Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()) })
                .into_iter()
                .collect();
            let text = if failed { failure.unwrap_or_else(|| "The image was not made".into()) } else { saved.unwrap_or_default().to_string() };
            out.push(Payload::ToolCallCompleted { call_id: id, result: ToolResult { text, is_error: failed, images, ..Default::default() } });
        }
        "Error" => out.push(Payload::Error { message: item["message"].as_str().unwrap_or("Codex reported an error").to_string(), fatal: false, detail: None }),
        _ => {}
    }
}

/// A `FileChange` item's `changes`: a map of path to what happened to it,
/// with the diff already made.
fn file_edits(changes: &Value) -> Vec<FileEdit> {
    let Some(map) = changes.as_object() else { return Vec::new() };
    let mut edits: Vec<FileEdit> = map
        .iter()
        .map(|(path, change)| FileEdit {
            path: path.clone(),
            old_text: None,
            new_text: None,
            unified: change["unified_diff"].as_str().map(String::from),
            kind: match change["type"].as_str().unwrap_or("update") {
                "add" => EditKind::Create,
                "delete" => EditKind::Delete,
                _ if change["move_path"].as_str().is_some() => EditKind::Rename,
                _ => EditKind::Update,
            },
        })
        .collect();
    edits.sort_by(|a, b| a.path.cmp(&b.path));
    edits
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::tui::{Streamer, Tail};

    #[test]
    fn codex_plan_only_reads_named_plan_calls_from_the_response_tape() {
        let mut out = Vec::new();
        for name in ["exec", "update_plan"] {
            let frame = serde_json::json!({"type":"response_item","payload":{
                "type":"function_call","name":name,"call_id":"call-1",
                "arguments":r#"{"plan":[{"step":"Check","status":"in_progress"}]}"#
            }});
            decode_value(&frame, &none(), &mut out);
        }
        assert!(matches!(out.as_slice(), [
            Payload::ToolCallStarted { name, input, .. }, Payload::ToolCallCompleted { .. }
        ] if name == "update_plan" && input["plan"][0]["step"] == "Check"));
    }

    fn none() -> std::collections::HashSet<String> {
        std::collections::HashSet::new()
    }

    /// A rollout the installed CLI wrote itself, running interactively in a
    /// PTY: one turn, then two more after `codex resume` reopened the same
    /// conversation. The model's standing instructions and the environment
    /// preamble are trimmed for size, and everything that described the
    /// account or the machine that recorded it is gone: the `rate_limits`
    /// records (plan, usage, credit balance) were removed whole, the local
    /// timezone reads `UTC` and every `process_id` reads `0`. Every record,
    /// key and value the decoder actually reads is exactly as Codex wrote it.
    const FIXTURE: &str = include_str!("fixtures/rollout.jsonl");

    /// The first turn of a fresh codex-cli 0.153.2 rollout, reduced to the
    /// records the chat consumes and scrubbed of machine and account data.
    /// Codex can write this whole turn before its `SessionStart` hook names
    /// the rollout to the app.
    const FRESH_TURN: &str = concat!(
        r#"{"timestamp":"2026-09-04T10:51:57.841Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}"#,
        "\n",
        r#"{"timestamp":"2026-09-04T10:51:58.335Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"user-1","content":[{"type":"text","text":"hello","text_elements":[]}]}}}"#,
        "\n",
        r#"{"timestamp":"2026-09-04T10:52:02.055Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"assistant-1","content":[{"type":"Text","text":"ready"}],"phase":"final_answer"}}}"#,
        "\n",
        r#"{"timestamp":"2026-09-04T10:52:02.106Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1","last_agent_message":"ready"}}"#,
        "\n",
    );

    fn kinds(payloads: &[Payload]) -> Vec<&'static str> {
        payloads
            .iter()
            .map(|p| match p {
                Payload::UserMessage { .. } => "user",
                Payload::AssistantText { .. } => "text",
                Payload::Reasoning { .. } => "thinking",
                Payload::ToolCallStarted { .. } => "tool",
                Payload::ToolCallCompleted { .. } => "result",
                Payload::FileEdits { .. } => "edits",
                Payload::UsageUpdate(_) => "usage",
                Payload::ModelRequestStarted => "start",
                Payload::TurnCompleted { .. } => "end",
                Payload::ContextCompacted { .. } => "compacted",
                Payload::Error { .. } => "error",
                Payload::ProviderSettings { .. } => "settings",
                _ => "other",
            })
            .collect()
    }

    /// What is drawn: everything but the settings records, which have tests
    /// of their own.
    fn drawn(payloads: &[Payload]) -> Vec<&'static str> {
        kinds(payloads).into_iter().filter(|kind| *kind != "settings").collect()
    }

    /// Model and effort changed in codex-cli 0.153.4's own `/model` picker,
    /// between two turns: the `turn_context` and `thread_settings_applied`
    /// records of that rollout, whole. The working directory reads `/w/demo`,
    /// the timezone `UTC`, and the collaboration mode's standing instructions
    /// are trimmed; nothing else is changed.
    const SETTINGS: &str = include_str!("fixtures/settings.jsonl");

    #[test]
    fn recorded_goals_cover_every_cli_state_and_survive_log_serialization() {
        use crate::events::GoalStatus;
        let fixture = include_str!("fixtures/goals_0164.jsonl");
        let mut stream = Streamer::at(0, decode_line);
        // A tail can see any boundary, including the middle of a goal record.
        let payloads: Vec<_> = fixture.as_bytes().chunks(37).flat_map(|chunk| stream.push(chunk)).collect();
        let expected = [GoalStatus::Paused, GoalStatus::Active, GoalStatus::Paused, GoalStatus::Complete,
            GoalStatus::Blocked, GoalStatus::BudgetLimited, GoalStatus::UsageLimited];
        assert_eq!(payloads.len(), expected.len());
        for (payload, status) in payloads.iter().zip(expected) {
            let Payload::GoalUpdated { goal } = payload else { panic!("not a goal: {payload:?}") };
            assert_eq!(goal.status, status);
            assert_eq!(goal.objective, "PRO-256 isolated goal persistence probe");
            assert_eq!(goal.token_budget, Some(1000));
            assert_eq!(goal.tokens_used, 0);
            assert!(payload.is_persisted());
            assert!(!payload.is_turn_boundary());
            let json = serde_json::to_value(payload).unwrap();
            assert_eq!(json["goal"]["tokenBudget"], 1000);
            assert_eq!(serde_json::from_value::<Payload>(json).unwrap(), *payload);
        }
        for line in fixture.lines() { assert_eq!(turn_mark(line), None); }
    }

    #[test]
    fn goal_snapshots_use_their_own_counters_and_optional_budget() {
        let mut record: Value = serde_json::from_str(include_str!("fixtures/goals_0164.jsonl").lines().nth(1).unwrap()).unwrap();
        let mut out = Vec::new();
        for (budget, used) in [(serde_json::json!(1000), 1200), (Value::Null, 1500)] {
            record["payload"]["goal"]["tokenBudget"] = budget;
            record["payload"]["goal"]["tokensUsed"] = used.into();
            decode_line(&record.to_string(), &none(), &mut out);
        }
        assert!(matches!(&out[0], Payload::GoalUpdated { goal } if goal.token_budget == Some(1000) && goal.tokens_used == 1200));
        assert!(matches!(&out[1], Payload::GoalUpdated { goal } if goal.token_budget.is_none() && goal.tokens_used == 1500));
        record["payload"]["goal"].as_object_mut().unwrap().remove("tokenBudget");
        decode_line(&record.to_string(), &none(), &mut out);
        assert!(matches!(&out[2], Payload::GoalUpdated { goal } if goal.token_budget.is_none()));
    }

    #[test]
    fn malformed_or_unknown_goals_do_not_replace_the_last_reported_goal() {
        let valid: Value = serde_json::from_str(include_str!("fixtures/goals_0164.jsonl").lines().next().unwrap()).unwrap();
        for (key, value) in [("status", serde_json::json!("futureStatus")), ("objective", Value::Null),
            ("objective", serde_json::json!("  ")), ("tokensUsed", serde_json::json!(-1)),
            ("tokensUsed", Value::Null), ("tokenBudget", serde_json::json!(-1)), ("tokenBudget", serde_json::json!(0))] {
            let mut record = valid.clone();
            record["payload"]["goal"][key] = value;
            let mut out = Vec::new();
            decode_line(&record.to_string(), &none(), &mut out);
            assert!(out.is_empty(), "accepted malformed {key}");
        }
        let mut out = Vec::new();
        decode_line(r#"{"type":"event_msg","payload":{"type":"thread_goal_updated","goal":null}}"#, &none(), &mut out);
        assert!(out.is_empty());
        // Known protocol event, not persisted by 0.164.0; accept it if a CLI writes it.
        decode_line(r#"{"type":"event_msg","payload":{"type":"thread_goal_cleared"}}"#, &none(), &mut out);
        assert_eq!(out, [Payload::GoalCleared]);
    }

    fn reported(payloads: &[Payload]) -> Vec<(Option<&str>, Option<&str>)> {
        payloads
            .iter()
            .filter_map(|p| match p {
                Payload::ProviderSettings { signal: Signal::Current { model, effort } } => Some((model.as_deref(), effort.as_deref())),
                _ => None,
            })
            .collect()
    }

    /// #404. The picker writes one record when the model is chosen and one
    /// when the effort is, the moment each is confirmed; the turns either
    /// side say what they ran on.
    #[test]
    fn a_change_made_in_the_tuis_model_picker_is_reported() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(SETTINGS.as_bytes());
        assert_eq!(
            reported(&p),
            [
                // The turn before the change.
                (Some("gpt-5.6-sol"), Some("high")),
                // The picker: the model, then the effort chosen for it.
                (Some("gpt-5.6-terra"), Some("high")),
                (Some("gpt-5.6-terra"), Some("low")),
                // The next prompt, and the turn it starts.
                (Some("gpt-5.6-terra"), Some("low")),
                (Some("gpt-5.6-terra"), Some("low")),
            ]
        );
        assert!(drawn(&p).is_empty(), "and none of it is drawn");
        // They say nothing about where a turn opens or ends.
        assert!(SETTINGS.lines().all(|line| turn_mark(line).is_none()));
    }

    /// codex-cli 0.153.4 started with `-a on-request -s read-only`, then taken
    /// through the three presets of its `/permissions` with a prompt after
    /// each: the `turn_context` and `thread_settings_applied` records of that
    /// rollout, whole but for the working directory, which reads `/w/demo`.
    const PERMISSIONS: &str = include_str!("fixtures/permissions.jsonl");

    fn stances(payloads: &[Payload]) -> Vec<(&str, &str)> {
        payloads
            .iter()
            .filter_map(|p| match p {
                Payload::ProviderSettings { signal: Signal::Permissions { stance: Stance::Sandboxed { approval, sandbox } } } => Some((approval.as_str(), sandbox.as_str())),
                _ => None,
            })
            .collect()
    }

    /// #417. A preset is recorded the moment it is confirmed, twice over, and
    /// the next turn says the same by the sandbox's name.
    #[test]
    fn a_change_made_in_the_tuis_permissions_menu_is_reported() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(PERMISSIONS.as_bytes());
        assert_eq!(
            stances(&p),
            [
                // The first turn, as launched.
                ("on-request", "read-only"),
                // "Ask for approval".
                ("on-request", "workspace-write"),
                // "Approve for me": another reviewer, the same policy and sandbox.
                ("on-request", "workspace-write"),
                ("on-request", "workspace-write"),
                ("on-request", "workspace-write"),
                // "Full Access", and the turn after it.
                ("never", "danger-full-access"),
                ("never", "danger-full-access"),
                ("never", "danger-full-access"),
            ]
        );
        assert!(drawn(&p).is_empty());
        // The model/effort records of #404 report a stance as well.
        let p = Streamer::at(0, decode_line).push(SETTINGS.as_bytes());
        assert_eq!(stances(&p), [("on-request", "workspace-write")].repeat(5));
    }

    #[test]
    fn a_stance_is_reported_whole_or_not_at_all() {
        let stance_of = |record: &str| {
            let mut out = Vec::new();
            decode_line(record, &none(), &mut out);
            stances(&out).into_iter().map(|(a, s)| (a.to_string(), s.to_string())).collect::<Vec<_>>()
        };
        // A policy with no sandbox named, and a sandbox with no policy.
        assert!(stance_of(r#"{"type":"turn_context","payload":{"approval_policy":"never"}}"#).is_empty());
        assert!(stance_of(r#"{"type":"turn_context","payload":{"sandbox_policy":{"type":"read-only"}}}"#).is_empty());
        // A profile of a shape this build cannot read is left to the next turn.
        let applied = |profile: &str| format!(r#"{{"type":"event_msg","payload":{{"type":"thread_settings_applied","thread_settings":{{"approval_policy":"on-request","permission_profile":{profile}}}}}}}"#);
        assert!(stance_of(&applied(r#"{"type":"external"}"#)).is_empty());
        assert!(stance_of(&applied(r#"{"type":"managed","file_system":{"type":"unrestricted"}}"#)).is_empty());
        assert_eq!(stance_of(&applied(r#"{"type":"managed","file_system":{"entries":[{"access":"read"}]}}"#)), [("on-request".to_string(), "read-only".to_string())]);
        // A policy and sandbox this build has never heard of are still the ones in force.
        assert_eq!(
            stance_of(r#"{"type":"turn_context","payload":{"approval_policy":"untrusted","sandbox_policy":{"type":"seatbelt-strict"}}}"#),
            [("untrusted".to_string(), "seatbelt-strict".to_string())]
        );
    }

    /// The effort changes between the second and third turns of the older
    /// rollout too, written by 0.152.0.
    #[test]
    fn the_effort_of_each_turn_is_reported() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(FIXTURE.as_bytes());
        let efforts: Vec<Option<&str>> = reported(&p).into_iter().map(|(_, effort)| effort).collect();
        assert_eq!(efforts, [Some("low"), Some("low"), Some("low"), Some("medium"), Some("medium")]);
        assert!(reported(&p).iter().all(|(model, _)| *model == Some("gpt-5.6-sol")));
    }

    #[test]
    fn a_settings_record_that_names_nothing_reports_nothing() {
        let mut out = Vec::new();
        decode_line(r#"{"type":"turn_context","payload":{"turn_id":"t","model":null}}"#, &none(), &mut out);
        decode_line(r#"{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"approval_policy":"never"}}}"#, &none(), &mut out);
        assert!(out.is_empty());
        // A model with no effort named leaves the effort alone.
        decode_line(r#"{"type":"turn_context","payload":{"model":"gpt-5.2","effort":null}}"#, &none(), &mut out);
        assert_eq!(reported(&out), [(Some("gpt-5.2"), None)]);
    }

    /// The rollout read for what it says about its turns: `task_started`
    /// opens one and `task_complete` ends it, and nothing in between counts.
    #[test]
    fn marks_where_a_rollouts_turns_open_and_end() {
        let marks: Vec<TurnMark> = FIXTURE.lines().filter_map(turn_mark).collect();
        assert_eq!(marks, [TurnMark::Opened, TurnMark::Ended].repeat(3));
        let aborted = r#"{"timestamp":"2026-09-04T10:52:02.106Z","type":"event_msg","payload":{"type":"turn_aborted","turn_id":"turn-1","reason":"interrupted"}}"#;
        // An interruption ends the turn too, and says which it was.
        assert_eq!(turn_mark(aborted), Some(TurnMark::Aborted));
        assert!(TurnMark::Aborted.ends() && TurnMark::Ended.ends() && !TurnMark::Opened.ends());
    }

    #[test]
    fn decodes_three_real_turns_from_the_item_stream() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(FIXTURE.as_bytes());
        assert_eq!(
            drawn(&p),
            vec![
                // "reply with the word ok"
                "start", "user", "text", "usage",
                // `date`, then a write outside the workspace that was approved
                "start", "user", "text", "tool", "result", "usage", "tool", "result", "usage", "text", "usage",
                // an apply_patch, then a sentence about it
                "start", "user", "text", "tool", "result", "usage", "tool", "edits", "result", "usage", "text", "usage",
            ]
        );
        let p: Vec<&Payload> = p.iter().filter(|p| !matches!(p, Payload::ProviderSettings { .. })).collect();
        assert!(matches!(p[1], Payload::UserMessage { text, .. } if text == "reply with the word ok"));
        assert!(matches!(p[2], Payload::AssistantText { text, .. } if text == "ok"));
    }

    #[test]
    fn a_fresh_turn_written_before_session_start_is_projected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        let tail = Tail::unknown(decode_line);

        std::fs::write(&path, FRESH_TURN).unwrap();
        tail.retarget(&path);

        let payloads = tail.drain();
        assert_eq!(drawn(&payloads), vec!["start", "user", "text"]);
        assert!(matches!(&payloads[2], Payload::AssistantText { text, .. } if text == "ready"));
    }

    /// Three turns end in this file, and none of them closes a turn here: the
    /// `Stop` hook does that, carrying the same reply, and two closers for one
    /// turn draw the reply twice — once as itself and once as the final text
    /// of a turn that had no prompt in front of it.
    #[test]
    fn the_turn_end_records_leave_the_closing_to_the_hook() {
        assert_eq!(FIXTURE.matches(r#""type": "task_complete""#).count(), 3);
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(FIXTURE.as_bytes());
        assert!(!p.iter().any(|p| matches!(p, Payload::TurnCompleted { .. })));

        let mut out = Vec::new();
        decode_line(r#"{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"t"}}"#, &none(), &mut out);
        assert!(out.is_empty());
    }

    /// As 0.180.0 wrote it after a connection that broke for good.
    #[test]
    fn a_turn_codex_gave_up_on_says_why() {
        let gave_up = r#"{"timestamp":"2026-12-30T15:38:09.685Z","ordinal":22,"type":"event_msg","payload":{"type":"task_complete","root_turn_id":"turn-1","turn_id":"turn-1","last_agent_message":null,"error":{"message":"stream disconnected before completion: Transport error: network error: error decoding response body","codex_error_info":"other"},"started_at":1798645088,"completed_at":1798645089,"duration_ms":912}}"#;
        let mut out = Vec::new();
        assert_eq!(decode_marked(gave_up, &none(), &mut out), Some(TurnMark::Ended));
        let [Payload::Error { message, fatal: false, .. }] = &out[..] else { panic!("{out:?}") };
        assert!(message.starts_with("stream disconnected before completion"), "{message}");

        let mut out = Vec::new();
        decode_line(&gave_up.replace(r#"{"message":"stream disconnected before completion: Transport error: network error: error decoding response body","codex_error_info":"other"}"#, "null"), &none(), &mut out);
        assert!(out.is_empty(), "{out:?}");
    }

    #[test]
    fn the_same_file_in_awkward_chunks_decodes_identically() {
        let mut whole = Streamer::at(0, decode_line);
        let expected = kinds(&whole.push(FIXTURE.as_bytes()));
        assert_eq!(whole.offset(), FIXTURE.len() as u64);

        // Cuts inside a record, inside a multi-byte character, and at a
        // newline: a line that arrives in three pieces is one line.
        let mid = FIXTURE.find("Wed Sep").unwrap() + 3;
        let curly = FIXTURE.find('\u{2019}').unwrap() + 1;
        let newline = FIXTURE.find('\n').unwrap() + 1;
        let mut cuts = [newline, mid, curly];
        cuts.sort_unstable();
        let mut got = Vec::new();
        let mut split = Streamer::at(0, decode_line);
        let mut from = 0;
        for cut in cuts.into_iter().chain(std::iter::once(FIXTURE.len())) {
            got.extend(split.push(&FIXTURE.as_bytes()[from..cut]));
            from = cut;
        }
        assert_eq!(kinds(&got), expected);
        assert_eq!(split.offset(), FIXTURE.len() as u64);
    }

    #[test]
    fn a_shell_call_carries_its_command_output_and_exit_code() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(FIXTURE.as_bytes());
        let tool = p.iter().find(|p| matches!(p, Payload::ToolCallStarted { name, .. } if name == "shell")).unwrap();
        let Payload::ToolCallStarted { call_id, input, tool_type, title, .. } = tool else { panic!() };
        assert_eq!(*tool_type, ToolType::Shell);
        // The argv Codex handed the shell is `["/bin/zsh", "-lc", "date"]`;
        // the reader meant the last of those.
        assert_eq!(input["command"], "date");
        assert_eq!(input["cwd"], "/w/demo");
        assert_eq!(title.as_deref(), Some("shell date"));
        let done = p
            .iter()
            .find_map(|p| match p {
                Payload::ToolCallCompleted { call_id: c, result } if c == call_id => Some(result),
                _ => None,
            })
            .unwrap();
        assert!(done.text.contains("Wed Sep  2 15:51:33"));
        assert_eq!(done.exit_code, Some(0));
        assert!(!done.is_error);
    }

    #[test]
    fn a_generated_image_arrives_as_its_saved_file() {
        let line = r#"{"timestamp":"2026-10-30T09:43:41.664Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"Extension","kind":"image_gen.generation","id":"exec-1","status":"completed","revisedPrompt":"A man in silhouette\nwhite background","result":"iVBORw0","failure":null,"savedPath":"/home/u/.codex/generated_images/t/exec-1.png"}}}"#;
        let mut out = Vec::new();
        decode_line(line, &none(), &mut out);
        assert!(matches!(&out[0], Payload::ToolCallStarted { name, title, .. } if name == "image_gen" && title.as_deref() == Some("image_gen A man in silhouette")));
        let Payload::ToolCallCompleted { result, .. } = &out[1] else { panic!() };
        assert!(!result.is_error);
        assert_eq!(result.images.len(), 1);
        assert_eq!(result.images[0].url, "/home/u/.codex/generated_images/t/exec-1.png");
        assert_eq!(result.images[0].media_type.as_deref(), Some("image/png"));

        // One that failed says why and draws nothing.
        let failed = line.replace(r#""failure":null"#, r#""failure":"Blocked by policy""#).replace(r#""savedPath":"/home/u/.codex/generated_images/t/exec-1.png""#, r#""savedPath":null"#);
        let mut out = Vec::new();
        decode_line(&failed, &none(), &mut out);
        let Payload::ToolCallCompleted { result, .. } = &out[1] else { panic!() };
        assert!(result.is_error && result.images.is_empty());
        assert_eq!(result.text, "Blocked by policy");
    }

    #[test]
    fn an_edit_arrives_as_a_diff_against_its_own_tool_row() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(FIXTURE.as_bytes());
        let edits = p
            .iter()
            .find_map(|p| match p {
                Payload::FileEdits { call_id, edits } => Some((call_id.clone(), edits.clone())),
                _ => None,
            })
            .unwrap();
        assert_eq!(edits.1.len(), 1);
        assert_eq!(edits.1[0].path, "/w/demo/README.md");
        assert_eq!(edits.1[0].kind, EditKind::Update);
        assert_eq!(edits.1[0].unified.as_deref(), Some("@@ -1 +1 @@\n-hello\n+hello raccoon\n"));
        // The diff hangs off the apply_patch row, not off nothing.
        assert!(p.iter().any(|x| matches!(x, Payload::ToolCallStarted { call_id, name, .. } if Some(call_id) == edits.0.as_ref() && name == "apply_patch")));
    }

    #[test]
    fn occupancy_is_the_last_request_not_the_running_total() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(FIXTURE.as_bytes());
        let usages: Vec<&Usage> = p
            .iter()
            .filter_map(|p| match p {
                Payload::UsageUpdate(u) => Some(u),
                _ => None,
            })
            .collect();
        assert_eq!(usages[0].context_used, Some(18287));
        assert_eq!(usages[0].context_max, Some(258400));
        // The third reading's cumulative total is 37099; occupancy is 18640.
        assert_eq!(usages[2].context_used, Some(18640));
    }

    #[test]
    fn the_models_own_input_tape_is_never_drawn() {
        // Every `response_item` in the fixture — the developer prompts, the
        // environment context, the encrypted reasoning, the `exec` wrapper
        // Codex builds around a shell command — decodes to nothing.
        for line in FIXTURE.lines() {
            let v: Value = serde_json::from_str(line).unwrap();
            if v["type"] == "response_item" || v["type"] == "session_meta" || v["type"] == "turn_context" || v["type"] == "world_state" {
                let mut out = Vec::new();
                decode_line(line, &none(), &mut out);
                assert!(drawn(&out).is_empty(), "{} drew something", v["type"]);
            }
        }
        // And nothing anywhere leaks the wrapper or the standing instructions.
        let mut s = Streamer::at(0, decode_line);
        let text = format!("{:?}", s.push(FIXTURE.as_bytes()));
        assert!(!text.contains("tools.exec_command"));
        assert!(!text.contains("environment_context"));
    }

    #[test]
    fn compaction_completion_in_either_rollout_format_is_not_a_turn() {
        // Synthetic records from the rust-v0.153.4 protocol and rollout
        // persistence policy, not a captured provider run. These formats
        // are alternatives: paginated keeps ItemCompleted, legacy keeps
        // ContextCompacted.
        for line in [
            r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"ContextCompaction","id":"compact-1"}}}"#,
            r#"{"type":"event_msg","payload":{"type":"context_compacted"}}"#,
        ] {
            let mut out = Vec::new();
            assert!(decode_marked(line, &none(), &mut out).is_none());
            assert!(matches!(out.as_slice(), [Payload::ContextCompacted { pre_tokens: None, post_tokens: None }]));
        }
    }

    #[test]
    fn compaction_input_or_start_does_not_claim_completion() {
        let mut out = Vec::new();
        for line in [
            r#"{"type":"event_msg","payload":{"type":"item_started","item":{"type":"ContextCompaction","id":"compact-1"}}}"#,
            r#"{"type":"response_item","payload":{"type":"compaction","encrypted_content":"opaque"}}"#,
        ] {
            assert!(decode_marked(line, &none(), &mut out).is_none());
        }
        assert!(out.is_empty());
    }

    #[test]
    fn a_record_that_is_not_json_or_not_an_event_is_skipped() {
        let mut out = Vec::new();
        decode_line("not json at all", &none(), &mut out);
        decode_line(r#"{"type":"response_item","payload":{"type":"message"}}"#, &none(), &mut out);
        decode_line(r#"{"type":"event_msg","payload":{"type":"something_new"}}"#, &none(), &mut out);
        decode_line(r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"Whatever"}}}"#, &none(), &mut out);
        assert!(out.is_empty());
    }

    #[test]
    fn a_failed_command_and_a_deleted_file_still_read_correctly() {
        let mut out = Vec::new();
        decode_line(
            r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"e1","command":["/bin/zsh","-lc","false"],"cwd":"file:///w/demo","status":"failed","exit_code":1,"aggregated_output":""}}}"#,
            &none(),
            &mut out,
        );
        let Payload::ToolCallCompleted { result, .. } = &out[1] else { panic!() };
        assert!(result.is_error);
        assert_eq!(result.exit_code, Some(1));

        let mut out = Vec::new();
        decode_line(
            r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"FileChange","id":"f1","status":"completed","changes":{"/w/demo/gone.rs":{"type":"delete","unified_diff":"@@\n-x\n","move_path":null},"/w/demo/new.rs":{"type":"add","unified_diff":"@@\n+y\n","move_path":null}}}}}"#,
            &none(),
            &mut out,
        );
        let Payload::FileEdits { edits, .. } = &out[1] else { panic!() };
        assert_eq!(edits[0].kind, EditKind::Delete);
        assert_eq!(edits[1].kind, EditKind::Create);
    }
}
