//! Persistent Claude `stream-json` NDJSON stdio driver.
//!
//! Launches Claude Code in structured bidirectional NDJSON mode:
//! `--input-format stream-json --output-format stream-json --verbose
//!  --include-partial-messages --permission-prompt-tool stdio`
//! with `DISABLE_AUTOUPDATER=1` and non-interactive defaults so Chat sessions
//! never spawn a PTY, never poll JSONL transcripts, and never stall on CLI
//! update banners or folder-trust TUI prompts.
//!
//! Portions of the Claude `stream-json` frame parser and control protocol are
//! adapted from MonoCode (MIT License) and Orca (MIT License).

use std::collections::HashMap;
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::structured_chat::provider::{
    apply_custom_route_env, apply_login_path, is_accept_edits_permission_mode,
    is_bypass_permission_mode, is_plan_permission_mode, looks_like_auth_error,
    resolve_command_binary, snapshot_remainder, ProviderCapabilities, ProviderKind, StdioChild,
    StructuredEvent, StructuredProvider, StructuredSessionConfig, StructuredTurnStatus,
    StructuredUsage, ToolCallStatus,
};
use crate::structured_chat::runtime_request::{
    ResponseCapability, RuntimeQuestionItem, RuntimeQuestionOption, RuntimeRequest,
    RuntimeRequestKind, RuntimeRequestResolution, RuntimeRequestStatus,
};

/// Consecutive 401/auth retry attempts before tripping the retry-loop breaker.
pub const CLAUDE_AUTH_RETRY_BREAKER_THRESHOLD: u32 = 3;

/// Return `true` when `tool_name` is one of TerminalX's built-in swarm coordination
/// MCP tools (`mcp__terminalx__manage_swarm`, `post_message`, `read_board`, `swarm_wait`).
///
/// These tools are already authenticated and scoped by the tab's capability token and
/// bounded by host policy, so auto-allowing them prevents autonomous coordinator/worker
/// tabs from deadlocking on interactive approval prompts.
pub fn is_builtin_swarm_mcp_tool(tool_name: &str) -> bool {
    let prefix = format!("mcp__{}__", crate::mcp_server::SERVER_NAME);
    tool_name
        .strip_prefix(&prefix)
        .is_some_and(|tool| crate::mcp_server::SWARM_TOOL_NAMES.contains(&tool))
}

/// Build the non-interactive `claude` command line for structured `stream-json`
/// stdio operation.
pub fn build_claude_command(config: &StructuredSessionConfig) -> Command {
    build_claude_command_inner(config, false)
}

/// Build the non-interactive `claude -p` command line used for standby
/// pre-warming before the first prompt of a new chat arrives.
pub fn build_claude_prewarm_command(config: &StructuredSessionConfig) -> Command {
    build_claude_command_inner(config, true)
}

fn build_claude_command_inner(config: &StructuredSessionConfig, print_flag: bool) -> Command {
    let binary = resolve_command_binary(config.binary.as_ref(), config.provider.default_binary());
    let mut cmd = crate::binpath::command_for(&binary);
    cmd.current_dir(&config.cwd);

    for arg in &config.extra_args {
        cmd.arg(arg);
    }

    if print_flag {
        cmd.arg("-p");
    }

    cmd.args([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
    ]);

    if let Some(mode) = config.permission_mode.as_deref() {
        let mapped = map_claude_permission_mode(mode);
        cmd.args(["--permission-mode", mapped]);
        if mapped == "bypassPermissions" {
            cmd.arg("--allow-dangerously-skip-permissions");
        }
    }

    if let Some(model) = config.model.as_deref().filter(|m| !m.trim().is_empty()) {
        cmd.args(["--model", model]);
    }
    if let Some(effort) = config.effort.as_deref().filter(|e| !e.trim().is_empty()) {
        cmd.args(["--effort", effort]);
    }
    if !print_flag {
        match (
            config
                .fork_from
                .as_deref()
                .filter(|id| !id.trim().is_empty()),
            config
                .provider_session_id
                .as_deref()
                .filter(|id| !id.trim().is_empty()),
        ) {
            (Some(parent), Some(session_id)) => {
                cmd.args(["--resume", parent, "--fork-session", "--session-id", session_id]);
            }
            (Some(parent), None) => {
                cmd.args(["--resume", parent, "--fork-session"]);
            }
            (None, Some(session_id)) => {
                cmd.args(["--resume", session_id]);
            }
            (None, None) => {}
        }
    }

    // Prevent interactive auto-updater prompts and non-essential telemetry.
    cmd.env("DISABLE_AUTOUPDATER", "1");
    cmd.env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    cmd.env("CLAUDE_CODE_ENTRYPOINT", "terminalx");

    crate::structured_chat::provider::apply_config_env(&mut cmd, &config.env);
    apply_login_path(&mut cmd, &binary, &config.env);
    if let Some(route) = &config.custom_route {
        apply_custom_route_env(&mut cmd, &ProviderKind::Claude, route);
    }
    cmd
}

pub(crate) fn map_claude_permission_mode(mode: &str) -> &str {
    let trimmed = mode.trim();
    if is_bypass_permission_mode(trimmed) {
        return "bypassPermissions";
    }
    if is_accept_edits_permission_mode(trimmed) {
        return "acceptEdits";
    }
    if is_plan_permission_mode(trimmed) {
        return "plan";
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "manual" | "ask" | "default" => "default",
        "auto" => "acceptEdits",
        "dontask" | "dont_ask" | "dont-ask" => "dontAsk",
        _ => trimmed,
    }
}

/// Build an outbound NDJSON user prompt frame for Claude `stream-json`.
pub fn build_user_message_frame(prompt: &str) -> Value {
    build_user_message_frame_with_images(prompt, &[])
}

/// Build an outbound NDJSON user prompt frame with optional base64 image blocks
/// for Claude `stream-json`.
pub fn build_user_message_frame_with_images(
    prompt: &str,
    images: &[crate::structured_chat::provider::PromptImage],
) -> Value {
    if images.is_empty() {
        return json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": prompt,
            }
        });
    }
    let mut blocks: Vec<Value> = Vec::with_capacity(images.len() + 1);
    for img in images {
        blocks.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": img.media_type,
                "data": img.data,
            }
        }));
    }
    if !prompt.trim().is_empty() {
        blocks.push(json!({
            "type": "text",
            "text": prompt,
        }));
    }
    json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": blocks,
        }
    })
}

/// Build a `control_response` frame answering a `can_use_tool` or
/// `AskUserQuestion` `control_request`.
pub fn build_control_response(
    request_id: &str,
    original_input: &Value,
    permission_suggestions: Option<&Value>,
    resolution: &RuntimeRequestResolution,
) -> Value {
    let response = match resolution {
        RuntimeRequestResolution::AllowOnce => json!({
            "behavior": "allow",
            "updatedInput": original_input,
        }),
        RuntimeRequestResolution::AllowSession => {
            let mut body = json!({
                "behavior": "allow",
                "updatedInput": original_input,
            });
            if let Some(suggestions) = permission_suggestions {
                body["updatedPermissions"] = suggestions.clone();
            }
            body
        }
        RuntimeRequestResolution::Deny { message } => json!({
            "behavior": "deny",
            "message": message.as_deref().unwrap_or("Denied by the user"),
        }),
        RuntimeRequestResolution::Answers { answers } => {
            let mut updated = if original_input.is_object() {
                original_input.clone()
            } else {
                json!({})
            };
            updated["answers"] = serde_json::to_value(answers).unwrap_or_else(|_| json!({}));
            json!({
                "behavior": "allow",
                "updatedInput": updated,
            })
        }
    };

    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": response,
        }
    })
}

/// Build an immediate error `control_response` for unsupported control subtypes
/// so Claude never hangs waiting for a reply.
pub fn build_unsupported_control_response(request_id: &str, subtype: &str) -> Value {
    json!({
        "type": "control_response",
        "response": {
            "subtype": "error",
            "request_id": request_id,
            "error": format!("Unsupported control_request subtype: {subtype}"),
        }
    })
}

/// Build a structured turn-interrupt `control_request` frame.
pub fn build_interrupt_control_request(request_id: &str) -> Value {
    json!({
        "type": "control_request",
        "request_id": request_id,
        "request": {
            "subtype": "interrupt",
        }
    })
}

/// Build a live `set_permission_mode` `control_request` frame for Claude `stream-json`.
pub fn build_set_permission_mode_control_request(request_id: &str, mode: &str) -> Value {
    json!({
        "type": "control_request",
        "request_id": request_id,
        "request": {
            "subtype": "set_permission_mode",
            "mode": map_claude_permission_mode(mode),
        }
    })
}

/// Stored metadata for an open Claude `control_request` awaiting user input.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingClaudeControl {
    pub request_id: String,
    pub tool_name: String,
    pub input: Value,
    pub permission_suggestions: Option<Value>,
}

/// Serializable state snapshot of [`ClaudeStreamParser`] carried across Unix
/// `exec()` handover.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeParserSnapshot {
    pub session_key: String,
    pub provider_session_id: Option<String>,
    pub permission_mode: Option<String>,
    pub message_index: usize,
    pub emitted_text: HashMap<String, String>,
    pub streaming_tools: HashMap<u64, (String, String, String)>,
    pub pending_controls: HashMap<String, PendingClaudeControl>,
    pub auth_retry_attempts: u32,
    pub begun_current_turn: bool,
    pub interrupt_requested: bool,
    pub failure_reported: bool,
    pub prompts_in_flight: u32,
}

/// Result of parsing a single Claude NDJSON stdout line.
#[derive(Debug, Default)]
pub struct ClaudeParseOutput {
    pub events: Vec<StructuredEvent>,
    /// Immediate outbound NDJSON frames that must be written back to Claude's
    /// stdin (e.g. error reply for unknown `control_request` subtype).
    pub immediate_responses: Vec<Value>,
    /// True if the 401 retry-loop breaker tripped and the active turn should be
    /// cancelled immediately.
    pub should_abort_turn: bool,
}

/// Incremental JSON object depth tracker so `input_json_delta` chunks only
/// invoke `serde_json::from_str` when a complete top-level object closes.
#[derive(Debug, Clone, Default)]
struct StreamingToolJson {
    call_id: String,
    name: String,
    partial: String,
    depth: i32,
    in_string: bool,
    escaped: bool,
    saw_open: bool,
}

impl StreamingToolJson {
    fn new(call_id: String, name: String) -> Self {
        Self {
            call_id,
            name,
            partial: String::new(),
            depth: 0,
            in_string: false,
            escaped: false,
            saw_open: false,
        }
    }

    fn from_partial(call_id: String, name: String, partial: String) -> Self {
        let mut tracker = Self::new(call_id, name);
        tracker.push_delta(&partial);
        tracker
    }

    /// Append `delta` and return true when the accumulated JSON buffer could
    /// now be a complete top-level object (avoiding O(N^2) partial re-parses).
    fn push_delta(&mut self, delta: &str) -> bool {
        if delta.is_empty() {
            return self.saw_open && self.depth == 0 && !self.in_string;
        }
        self.partial.push_str(delta);
        for &b in delta.as_bytes() {
            if self.in_string {
                if self.escaped {
                    self.escaped = false;
                } else if b == b'\\' {
                    self.escaped = true;
                } else if b == b'"' {
                    self.in_string = false;
                }
                continue;
            }
            match b {
                b'"' => self.in_string = true,
                b'{' | b'[' => {
                    self.saw_open = true;
                    self.depth += 1;
                }
                b'}' | b']' => {
                    self.depth -= 1;
                }
                _ => {}
            }
        }
        self.saw_open && self.depth == 0 && !self.in_string
    }
}

/// Pure, unit-testable state machine for Claude Code's `stream-json` NDJSON
/// stdout protocol.
pub struct ClaudeStreamParser {
    session_key: String,
    provider_session_id: Option<String>,
    permission_mode: Option<String>,
    message_index: usize,
    emitted_text: HashMap<String, String>,
    streaming_tools: HashMap<u64, StreamingToolJson>,
    pending_controls: HashMap<String, PendingClaudeControl>,
    auth_retry_attempts: u32,
    begun_current_turn: bool,
    /// Set when the host sent an interrupt for the current turn. An error
    /// `result` that follows is the interrupt landing, not a real failure.
    interrupt_requested: bool,
    /// The current turn already ended as failed (signed out, or an error). The CLI
    /// says so more than once (an assistant error, then an error `result`), and
    /// each further report would close the same turn again as a second card.
    failure_reported: bool,
    /// Prompts sent whose `result` frame has not arrived yet. A follow-up can be
    /// sent before a stopped turn's result lands, so this is a count, not a flag.
    prompts_in_flight: u32,
}

impl ClaudeStreamParser {
    pub fn new(session_key: impl Into<String>) -> Self {
        Self::with_permission_mode(session_key, None)
    }

    pub fn with_permission_mode(
        session_key: impl Into<String>,
        permission_mode: Option<String>,
    ) -> Self {
        Self {
            session_key: session_key.into(),
            provider_session_id: None,
            permission_mode,
            message_index: 0,
            emitted_text: HashMap::new(),
            streaming_tools: HashMap::new(),
            pending_controls: HashMap::new(),
            auth_retry_attempts: 0,
            begun_current_turn: false,
            interrupt_requested: false,
            failure_reported: false,
            prompts_in_flight: 0,
        }
    }

    pub fn set_permission_mode(&mut self, mode: &str) {
        self.permission_mode = Some(mode.to_string());
    }

    pub fn permission_mode(&self) -> Option<&str> {
        self.permission_mode.as_deref()
    }

    pub fn provider_session_id(&self) -> Option<&str> {
        self.provider_session_id.as_deref()
    }

    /// True once Claude has acknowledged the session (`system/init` or any
    /// frame with `session_id`) and a prompt/turn is currently in flight.
    pub fn has_confirmed_turn(&self) -> bool {
        self.provider_session_id.is_some()
            && (self.prompts_in_flight > 0 || self.begun_current_turn)
    }

    pub fn take_pending_control(&mut self, request_id: &str) -> Option<PendingClaudeControl> {
        self.pending_controls.remove(request_id)
    }

    pub fn reset_for_new_turn(&mut self) {
        self.auth_retry_attempts = 0;
        self.begun_current_turn = false;
        self.interrupt_requested = false;
        self.failure_reported = false;
        self.streaming_tools.clear();
        // Prior turns are already committed; retaining their text would grow unboundedly across long sessions.
        self.emitted_text.clear();
    }

    /// Record that the host asked the provider to interrupt the current turn.
    /// A Stop with nothing in flight (idle, or just after the last result landed)
    /// is ignored so it cannot relabel the next turn's real error as stopped. A
    /// turn the provider started on its own still counts once it streams.
    pub fn mark_interrupt_requested(&mut self) {
        if self.prompts_in_flight > 0 || self.begun_current_turn {
            self.interrupt_requested = true;
        }
    }

    /// Prepare for a prompt the host is about to send. Returns `true` when this
    /// prompt opened a new in-flight turn slot (so a failed stdin write must
    /// call [`Self::abandon_prompt`]), or `false` when it is steering an
    /// already-active healthy turn that will still settle with one `result`.
    ///
    /// A Stop or already-reported failure waiting for its trailing `result`
    /// survives a follow-up sent right after it, and that follow-up opens its
    /// own slot. When steering an active healthy turn, keep its in-flight
    /// streaming tool state and `begun_current_turn` intact without leaking
    /// `prompts_in_flight`.
    pub fn begin_prompt(&mut self) -> bool {
        let interrupt_pending = self.interrupt_requested;
        // A turn that already failed, whose error `result` has not landed yet:
        // that result still belongs to it, not to the prompt sent now.
        let failure_pending = self.failure_reported && self.prompts_in_flight > 0;
        let steering_active_turn =
            self.prompts_in_flight > 0 && !interrupt_pending && !failure_pending;
        if steering_active_turn {
            return false;
        }
        self.reset_for_new_turn();
        self.interrupt_requested = interrupt_pending;
        self.failure_reported = failure_pending;
        self.prompts_in_flight = self.prompts_in_flight.saturating_add(1);
        true
    }

    /// Undo [`Self::begin_prompt`] for a prompt that never reached the provider
    /// (the stdin write failed), so it cannot keep Stop armed while idle.
    pub fn abandon_prompt(&mut self) {
        self.prompts_in_flight = self.prompts_in_flight.saturating_sub(1);
        if self.prompts_in_flight == 0 {
            self.interrupt_requested = false;
        }
    }

    /// The provider process ended: no prompt can still produce a `result`.
    pub fn process_exited(&mut self) {
        self.reset_for_new_turn();
        self.prompts_in_flight = 0;
    }

    pub fn interrupt_requested(&self) -> bool {
        self.interrupt_requested
    }

    /// Export parser state for in-place runtime handover.
    pub fn snapshot(&self) -> ClaudeParserSnapshot {
        ClaudeParserSnapshot {
            session_key: self.session_key.clone(),
            provider_session_id: self.provider_session_id.clone(),
            permission_mode: self.permission_mode.clone(),
            message_index: self.message_index,
            emitted_text: self.emitted_text.clone(),
            streaming_tools: self
                .streaming_tools
                .iter()
                .map(|(&idx, tool)| (idx, (tool.call_id.clone(), tool.name.clone(), tool.partial.clone())))
                .collect(),
            pending_controls: self.pending_controls.clone(),
            auth_retry_attempts: self.auth_retry_attempts,
            begun_current_turn: self.begun_current_turn,
            interrupt_requested: self.interrupt_requested,
            failure_reported: self.failure_reported,
            prompts_in_flight: self.prompts_in_flight,
        }
    }

    /// Restore parser state from a handover snapshot.
    pub fn from_snapshot(snap: ClaudeParserSnapshot) -> Self {
        Self {
            session_key: snap.session_key,
            provider_session_id: snap.provider_session_id,
            permission_mode: snap.permission_mode,
            message_index: snap.message_index,
            emitted_text: snap.emitted_text,
            streaming_tools: snap
                .streaming_tools
                .into_iter()
                .map(|(idx, (call_id, name, partial))| (idx, StreamingToolJson::from_partial(call_id, name, partial)))
                .collect(),
            pending_controls: snap.pending_controls,
            auth_retry_attempts: snap.auth_retry_attempts,
            begun_current_turn: snap.begun_current_turn,
            interrupt_requested: snap.interrupt_requested,
            failure_reported: snap.failure_reported,
            prompts_in_flight: snap.prompts_in_flight,
        }
    }

    /// Parse one NDJSON line from Claude stdout.
    pub fn parse_line(&mut self, line: &str, now_ms: u64) -> ClaudeParseOutput {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            return ClaudeParseOutput::default();
        };
        self.parse_value(&v, now_ms)
    }

    /// Parse one decoded JSON frame from Claude stdout.
    pub fn parse_value(&mut self, v: &Value, now_ms: u64) -> ClaudeParseOutput {
        let mut out = ClaudeParseOutput::default();

        if let Some(sid) = v["session_id"].as_str().filter(|s| !s.is_empty()) {
            self.provider_session_id = Some(sid.to_string());
        }

        let frame_type = v["type"].as_str().unwrap_or("");
        // A sub-agent's messages come between the main agent's, under the id of the call that started it. Its failure
        // is that call's result, not the turn's end.
        if let Some(parent) = v["parent_tool_use_id"].as_str().filter(|id| !id.is_empty()) {
            if matches!(frame_type, "assistant" | "user" | "stream_event") {
                out.events = subagent_events(parent, v);
                return out;
            }
        }
        match frame_type {
            "system" => {
                let subtype = v["subtype"].as_str().unwrap_or("");
                match subtype {
                    "init" | "initialized" => {
                        let model = v["model"].as_str().map(str::to_owned);
                        out.events.push(StructuredEvent::TurnStarted {
                            turn_id: None,
                            provider_session_id: self.provider_session_id.clone(),
                            model,
                        });
                    }
                    "task_started" | "task_notification" => {
                        if let Some(id) = v["task_id"].as_str().filter(|id| !id.is_empty()) {
                            let output_file = v["output_file"]
                                .as_str()
                                .or_else(|| v["outputFile"].as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned);
                            let label = v["description"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned);
                            out.events.push(StructuredEvent::BackgroundTask {
                                task_id: id.to_owned(),
                                tool_use_id: v["tool_use_id"].as_str().map(str::to_owned),
                                running: subtype == "task_started",
                                label,
                                output_file,
                            });
                        }
                    }
                    "api_retry" => {
                        let attempt = v["attempt"]
                            .as_u64()
                            .map(|n| n as u32)
                            .unwrap_or_else(|| self.auth_retry_attempts + 1);
                        let err_text = v["error"]
                            .as_str()
                            .or_else(|| v["message"].as_str())
                            .unwrap_or("API retry");
                        let status = v["status"].as_u64();
                        if status == Some(401) || looks_like_auth_error(err_text) {
                            self.auth_retry_attempts = attempt.max(self.auth_retry_attempts + 1);
                            if self.auth_retry_attempts >= CLAUDE_AUTH_RETRY_BREAKER_THRESHOLD && !self.failure_reported {
                                self.failure_reported = true;
                                out.events.push(StructuredEvent::AuthRequired {
                                    provider: "claude".to_string(),
                                    message: format!(
                                        "Claude authentication failed after {} attempts: {err_text}",
                                        self.auth_retry_attempts
                                    ),
                                    retry_attempts: self.auth_retry_attempts,
                                });
                                out.should_abort_turn = true;
                            } else {
                                out.events.push(StructuredEvent::Status {
                                    text: format!(
                                        "Claude auth retry {attempt}: {err_text}"
                                    ),
                                });
                            }
                        } else {
                            out.events.push(StructuredEvent::Status {
                                text: format!("Retrying Claude request (attempt {attempt})…"),
                            });
                        }
                    }
                    s if s.starts_with("compact") => {
                        out.events.push(StructuredEvent::Status {
                            text: "Context compacted".to_string(),
                        });
                    }
                    _ => {
                        if v["status"] == "compacting" {
                            out.events.push(StructuredEvent::Status {
                                text: "Compacting context…".to_string(),
                            });
                        }
                    }
                }
            }
            "stream_event" => {
                let ev = &v["event"];
                match ev["type"].as_str().unwrap_or("") {
                    "message_start" => {
                        self.message_index += 1;
                        self.streaming_tools.clear();
                    }
                    "content_block_start" => {
                        let block = &ev["content_block"];
                        if block["type"] == "tool_use" {
                            let idx = ev["index"].as_u64().unwrap_or(0);
                            let call_id = block["id"].as_str().unwrap_or("").to_string();
                            let name = block["name"].as_str().unwrap_or("Tool").to_string();
                            self.streaming_tools
                                .insert(idx, StreamingToolJson::new(call_id.clone(), name.clone()));
                            out.events.push(StructuredEvent::ToolUse {
                                call_id,
                                name,
                                input: block.get("input").cloned().unwrap_or_else(|| json!({})),
                                status: ToolCallStatus::Running,
                            });
                        }
                    }
                    "content_block_delta" => {
                        let delta = &ev["delta"];
                        match delta["type"].as_str().unwrap_or("") {
                            "text_delta" => {
                                if let Some(text) = delta["text"].as_str().filter(|t| !t.is_empty())
                                {
                                    let key = self.message_index.to_string();
                                    self.emitted_text.entry(key.clone()).or_default().push_str(text);
                                    self.begun_current_turn = true;
                                    out.events.push(StructuredEvent::TokenDelta {
                                        text: text.to_string(),
                                        block_id: Some(key),
                                    });
                                }
                            }
                            "thinking_delta" => {
                                if let Some(thinking) =
                                    delta["thinking"].as_str().filter(|t| !t.is_empty())
                                {
                                    out.events.push(StructuredEvent::ThinkingDelta {
                                        text: thinking.to_string(),
                                        block_id: Some(self.message_index.to_string()),
                                    });
                                }
                            }
                            "input_json_delta" => {
                                let idx = ev["index"].as_u64().unwrap_or(0);
                                if let Some(tool) = self.streaming_tools.get_mut(&idx) {
                                    let chunk = delta["partial_json"].as_str().unwrap_or("");
                                    if tool.push_delta(chunk) {
                                        if let Ok(parsed) = serde_json::from_str::<Value>(&tool.partial) {
                                            if parsed.is_object() {
                                                out.events.push(StructuredEvent::ToolUse {
                                                    call_id: tool.call_id.clone(),
                                                    name: tool.name.clone(),
                                                    input: parsed,
                                                    status: ToolCallStatus::Running,
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
            "assistant" => {
                if let Some(err) = v["error"].as_str() {
                    if std::mem::replace(&mut self.failure_reported, true) {
                        return out;
                    }
                    // The CLI's words ("Not logged in · Please run /login") say
                    // more than its error code does.
                    let said = error_message_text(v);
                    if looks_like_auth_error(err) {
                        out.events.push(StructuredEvent::AuthRequired {
                            provider: "claude".to_string(),
                            message: if said.is_empty() { err.to_string() } else { said },
                            retry_attempts: self.auth_retry_attempts.max(1),
                        });
                    } else {
                        out.events.push(StructuredEvent::TurnFailed {
                            turn_id: None,
                            message: failed_with(err, said),
                            recoverable: true,
                        });
                    }
                    return out;
                }

                let mut full_text = String::new();
                for block in v["message"]["content"].as_array().into_iter().flatten() {
                    match block["type"].as_str().unwrap_or("") {
                        "text" => {
                            if let Some(t) = block["text"].as_str() {
                                full_text.push_str(t);
                            }
                        }
                        "tool_use" => out.events.push(tool_use(block)),
                        _ => {}
                    }
                }
                if !full_text.is_empty() {
                    let key = self.message_index.to_string();
                    let already = self.emitted_text.entry(key.clone()).or_default();
                    let rem = snapshot_remainder(already, &full_text).to_string();
                    if !rem.is_empty() {
                        already.push_str(&rem);
                    }
                    self.begun_current_turn = true;
                    out.events.push(StructuredEvent::AssistantMessage {
                        text: full_text,
                        block_id: Some(key),
                    });
                }
            }
            "user" => {
                for block in v["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"] == "tool_result" {
                        out.events.push(tool_result(block));
                    }
                }
            }
            "control_request" => {
                let request_id = v["request_id"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v["request_id"].to_string());
                let req = &v["request"];
                let subtype = req["subtype"].as_str().unwrap_or("");
                if subtype == "can_use_tool" {
                    let tool_name = req["tool_name"].as_str().unwrap_or("Tool").to_string();
                    let input = req.get("input").cloned().unwrap_or_else(|| json!({}));
                    let is_question = tool_name == "AskUserQuestion";
                    let bypass_active = self
                        .permission_mode
                        .as_deref()
                        .is_some_and(is_bypass_permission_mode);
                    if is_builtin_swarm_mcp_tool(&tool_name) || (!is_question && bypass_active) {
                        out.immediate_responses.push(build_control_response(
                            &request_id,
                            &input,
                            None,
                            &RuntimeRequestResolution::AllowOnce,
                        ));
                        return out;
                    }
                    let suggestions = req.get("permission_suggestions").cloned();
                    self.pending_controls.insert(
                        request_id.clone(),
                        PendingClaudeControl {
                            request_id: request_id.clone(),
                            tool_name: tool_name.clone(),
                            input: input.clone(),
                            permission_suggestions: suggestions.clone(),
                        },
                    );
                    let questions = if is_question {
                        parse_claude_questions(&input)
                    } else {
                        Vec::new()
                    };
                    let runtime_req = RuntimeRequest {
                        request_id,
                        session_key: self.session_key.clone(),
                        kind: if is_question {
                            RuntimeRequestKind::Question
                        } else {
                            RuntimeRequestKind::Approval
                        },
                        status: RuntimeRequestStatus::Pending,
                        capability: ResponseCapability::Live {
                            provider_session_id: self
                                .provider_session_id
                                .clone()
                                .unwrap_or_else(|| self.session_key.clone()),
                        },
                        title: if is_question {
                            "Claude needs your input".to_string()
                        } else {
                            format!("Allow {tool_name}?")
                        },
                        tool_name: Some(tool_name),
                        tool_use_id: req["tool_use_id"].as_str().map(str::to_owned),
                        input,
                        questions,
                        can_allow_session: !is_question && suggestions.is_some(),
                        created_at_ms: now_ms,
                        resolved_at_ms: None,
                        cancel_reason: None,
                    };
                    out.events.push(StructuredEvent::RuntimeRequest {
                        request: runtime_req,
                    });
                } else {
                    out.immediate_responses
                        .push(build_unsupported_control_response(&request_id, subtype));
                }
            }
            "control_cancel_request" => {
                let request_id = v["request_id"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v["request_id"].to_string());
                self.pending_controls.remove(&request_id);
                out.events.push(StructuredEvent::RuntimeRequestResolved {
                    request_id,
                    reason: Some("cancelled_by_provider".to_string()),
                });
            }
            "result" => {
                // Ignore replayed empty task-notification results on resume.
                if v["origin"]["kind"] == "task-notification" && v["num_turns"] == 0 {
                    return out;
                }
                let usage = parse_claude_usage(v);
                if v["is_error"] == true && self.failure_reported {
                    // The turn already failed with this; saying it again would
                    // show a second card for the same turn.
                    log::debug!("claude error result after the turn already failed: {}", error_result_message(v));
                } else if v["is_error"] == true {
                    let message = error_result_message(v);
                    // The provider records a turn it stopped itself (for example from
                    // another client) as `terminal_reason: "aborted_*"`.
                    let aborted = v["terminal_reason"]
                        .as_str()
                        .is_some_and(|reason| reason.starts_with("aborted"));
                    if looks_like_auth_error(&message) {
                        out.events.push(StructuredEvent::AuthRequired {
                            provider: "claude".to_string(),
                            message,
                            retry_attempts: self.auth_retry_attempts.max(1),
                        });
                    } else if self.interrupt_requested || aborted {
                        // The turn was stopped; the provider reports the stop as an
                        // execution error. Show it as stopped. A stop nobody here asked
                        // for is worth a warning: it can hide a provider-side problem. The
                        // provider's text may echo what was written, so it stays at debug.
                        log::log!(
                            stop_log_level(self.interrupt_requested, aborted),
                            "claude turn interrupted (requested={}, subtype={:?}, terminal_reason={:?})",
                            self.interrupt_requested,
                            v["subtype"].as_str(),
                            v["terminal_reason"].as_str()
                        );
                        log::debug!("claude turn interrupted: {message}");
                        out.events.push(StructuredEvent::TurnCompleted {
                            turn_id: None,
                            status: StructuredTurnStatus::Interrupted,
                            final_text: None,
                            usage,
                        });
                    } else {
                        out.events.push(StructuredEvent::TurnFailed {
                            turn_id: None,
                            message,
                            recoverable: true,
                        });
                    }
                } else {
                    let result_text = v["result"].as_str().map(str::to_owned);
                    if !self.begun_current_turn {
                        if let Some(ref text) = result_text {
                            if !text.is_empty() {
                                out.events.push(StructuredEvent::TokenDelta {
                                    text: text.clone(),
                                    block_id: Some(self.message_index.to_string()),
                                });
                            }
                        }
                    }
                    let status = if v["subtype"].as_str() == Some("interrupted") {
                        StructuredTurnStatus::Interrupted
                    } else {
                        StructuredTurnStatus::Completed
                    };
                    out.events.push(StructuredEvent::TurnCompleted {
                        turn_id: None,
                        status,
                        final_text: result_text,
                        usage,
                    });
                }
                self.reset_for_new_turn();
                self.prompts_in_flight = self.prompts_in_flight.saturating_sub(1);
            }
            _ => {}
        }

        out
    }
}

/// The call a `tool_use` block of a whole message makes.
fn tool_use(block: &Value) -> StructuredEvent {
    StructuredEvent::ToolUse {
        call_id: block["id"].as_str().unwrap_or("").to_string(),
        name: block["name"].as_str().unwrap_or("Tool").to_string(),
        input: block.get("input").cloned().unwrap_or_else(|| json!({})),
        status: ToolCallStatus::Running,
    }
}

/// What a `tool_result` block says its call gave.
fn tool_result(block: &Value) -> StructuredEvent {
    let output = block["content"].as_str().map(str::to_owned).unwrap_or_else(|| {
        block["content"].as_array().into_iter().flatten().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n")
    });
    StructuredEvent::ToolResult {
        call_id: block["tool_use_id"].as_str().unwrap_or("").to_string(),
        output,
        is_error: block["is_error"] == true,
        exit_code: None,
    }
}

/// What a sub-agent's message holds for the chat: its calls and their results.
/// Its words are for the main agent, which gets them as its call's result.
fn subagent_events(parent: &str, v: &Value) -> Vec<StructuredEvent> {
    v["message"]["content"].as_array().into_iter().flatten().filter_map(|block| match block["type"].as_str() {
        Some("tool_use") => Some(tool_use(block)),
        Some("tool_result") => Some(tool_result(block)),
        _ => None,
    }).map(|event| StructuredEvent::OfSubagent { parent: parent.to_owned(), event: Box::new(event) }).collect()
}

/// How loudly a stopped turn is logged: a stop the user asked for is routine; one
/// the provider made on its own (`terminal_reason: "aborted_*"`) is a warning.
fn stop_log_level(interrupt_requested: bool, aborted: bool) -> log::Level {
    if !interrupt_requested && aborted {
        log::Level::Warn
    } else {
        log::Level::Debug
    }
}

/// The text an assistant error frame carries, trimmed; empty when it has none.
fn error_message_text(v: &Value) -> String {
    v["message"]["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

/// Why a turn failed, in the CLI's own words: its code is "server_error" for a
/// lost connection and "unknown" for a refused request. The code is said too
/// where only it names a cause that is known here.
fn failed_with(code: &str, said: String) -> String {
    use crate::recovery::RecoveryKind;
    if said.is_empty() { return code.to_string(); }
    let only_the_code = RecoveryKind::classify(&said) == RecoveryKind::Failed && RecoveryKind::classify(code) != RecoveryKind::Failed;
    if only_the_code { format!("{said} ({code})") } else { said }
}

/// What an error result says, as text a reader can follow: its `result`, or its
/// `errors` one per line rather than as a JSON array. A blank `result` says
/// nothing, so the `errors` are read instead.
fn error_result_message(v: &Value) -> String {
    if let Some(result) = v["result"].as_str().filter(|text| !text.trim().is_empty()) {
        return result.to_owned();
    }
    match v["errors"].as_array() {
        Some(errors) => {
            let lines: Vec<String> = errors
                .iter()
                .filter_map(|error| match error {
                    Value::String(text) => Some(text.trim().to_owned()),
                    Value::Null => None,
                    other => Some(other.to_string()),
                })
                .filter(|line| !line.is_empty())
                .collect();
            if lines.is_empty() {
                "The agent stopped with an error.".to_owned()
            } else {
                lines.join("\n")
            }
        }
        None if v["errors"].is_null() => "The agent stopped with an error.".to_owned(),
        None => v["errors"].to_string(),
    }
}

fn parse_claude_questions(input: &Value) -> Vec<RuntimeQuestionItem> {
    input["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(idx, q)| {
            let prompt = q["question"]
                .as_str()
                .or_else(|| q["prompt"].as_str())
                .unwrap_or("Question")
                .to_string();
            let id = q["id"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("q{}", idx + 1));
            let options = q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|o| {
                    o["label"].as_str().map(|label| RuntimeQuestionOption {
                        label: label.to_string(),
                        description: o["description"].as_str().map(str::to_owned),
                    })
                })
                .collect::<Vec<_>>();
            let free_text = options.is_empty() || q["freeText"].as_bool().unwrap_or(false);
            RuntimeQuestionItem {
                id,
                prompt,
                header: q["header"].as_str().map(str::to_owned),
                multi_select: q["multiSelect"].as_bool().unwrap_or(false),
                options,
                free_text,
                secret: q["secret"].as_bool().unwrap_or(false),
            }
        })
        .collect()
}

fn parse_claude_usage(v: &Value) -> Option<StructuredUsage> {
    let usage = v.get("usage")?;
    let input = usage["input_tokens"].as_u64();
    let output = usage["output_tokens"].as_u64();
    let cache_read = usage["cache_read_input_tokens"].as_u64();
    let cache_write = usage["cache_creation_input_tokens"].as_u64();
    let context_window = v["modelUsage"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
        .filter_map(|model| model["contextWindow"].as_u64())
        .filter(|w| *w > 0)
        .max();
    let context_used = match (input, cache_read, cache_write) {
        (None, None, None) => None,
        _ => Some(input.unwrap_or(0) + cache_read.unwrap_or(0) + cache_write.unwrap_or(0)),
    };
    let cost_usd = v["total_cost_usd"].as_f64();
    if input.is_none()
        && output.is_none()
        && cache_read.is_none()
        && cache_write.is_none()
        && cost_usd.is_none()
    {
        return None;
    }
    Some(StructuredUsage {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        context_used,
        context_window,
        cost_usd,
    })
}

/// Live persistent Claude `stream-json` stdio driver implementing
/// [`StructuredProvider`].
pub struct ClaudeStdioDriver {
    child: StdioChild,
    parser: Arc<Mutex<ClaudeStreamParser>>,
    alive: Arc<AtomicBool>,
    interrupt_seq: AtomicU64,
}

impl ClaudeStdioDriver {
    pub fn spawn<F, E>(
        config: &StructuredSessionConfig,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let cmd = build_claude_command(config);
        Self::spawn_with_command(config, cmd, on_event, on_exit)
    }

    pub fn spawn_with_command<F, E>(
        config: &StructuredSessionConfig,
        cmd: Command,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let (mut cmd, sandbox_guard) =
            crate::structured_chat::provider::wrap_command_with_os_sandbox(
                &config.cwd,
                cmd,
                "Claude",
            )?;
        let session_key = format!("{}:{}", config.session_id, config.tab_id);
        let parser = Arc::new(Mutex::new(ClaudeStreamParser::with_permission_mode(
            session_key,
            config.permission_mode.clone(),
        )));
        let alive = Arc::new(AtomicBool::new(true));
        let on_event = Arc::new(on_event);

        let parser_for_reader = Arc::clone(&parser);
        let parser_for_exit = Arc::clone(&parser);
        let alive_for_exit = Arc::clone(&alive);
        let on_event_for_reader = Arc::clone(&on_event);

        // Share stdin handle once spawned so parser can send immediate error
        // replies for unsupported control_request subtypes.
        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));
        let stdin_slot_reader = Arc::clone(&stdin_slot);

        let child = StdioChild::spawn_paused_with_guard(
            &mut cmd,
            sandbox_guard,
            move |line| {
                let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                let parsed = {
                    let mut p = parser_for_reader.lock().unwrap_or_else(|e| e.into_inner());
                    p.parse_line(&line, now_ms)
                };
                if !parsed.immediate_responses.is_empty() {
                    if let Some(stdin) = stdin_slot_reader
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        for frame in parsed.immediate_responses {
                            let _ = stdin.write_json(&frame);
                        }
                    }
                }
                if parsed.should_abort_turn {
                    if let Some(stdin) = stdin_slot_reader
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        let _ = stdin.write_json(&build_interrupt_control_request("auth-breaker"));
                    }
                }
                for ev in parsed.events {
                    on_event_for_reader(ev);
                }
            },
            move |code, stderr| {
                alive_for_exit.store(false, Ordering::SeqCst);
                parser_for_exit
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .process_exited();
                on_exit(code, stderr);
            },
        )?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());
        child.resume_io();

        Ok(Self {
            child,
            parser,
            alive,
            interrupt_seq: AtomicU64::new(1),
        })
    }

    /// Claim and attach an already-initialized standby Claude process without
    /// spawning a new child process.
    pub fn attach_standby<F, E>(
        standby: crate::structured_chat::claude_prewarm::ClaudeStandbyProcess,
        config: &StructuredSessionConfig,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let session_key = format!("{}:{}", config.session_id, config.tab_id);
        let parser = Arc::new(Mutex::new(ClaudeStreamParser::with_permission_mode(
            session_key,
            config.permission_mode.clone(),
        )));
        let on_event = Arc::new(on_event);
        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));

        let parser_for_reader = Arc::clone(&parser);
        let parser_for_exit = Arc::clone(&parser);
        let on_event_for_reader = Arc::clone(&on_event);
        let stdin_slot_reader = Arc::clone(&stdin_slot);

        let handle_line = move |line: String| {
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            let parsed = {
                let mut p = parser_for_reader.lock().unwrap_or_else(|e| e.into_inner());
                p.parse_line(&line, now_ms)
            };
            if !parsed.immediate_responses.is_empty() {
                if let Some(stdin) = stdin_slot_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                {
                    for frame in parsed.immediate_responses {
                        let _ = stdin.write_json(&frame);
                    }
                }
            }
            if parsed.should_abort_turn {
                if let Some(stdin) = stdin_slot_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                {
                    let _ = stdin.write_json(&build_interrupt_control_request("auth-breaker"));
                }
            }
            for ev in parsed.events {
                on_event_for_reader(ev);
            }
        };

        let claimed = standby.attach(handle_line, move |code, stderr| {
            parser_for_exit
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .process_exited();
            on_exit(code, stderr);
        })?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(claimed.child.stdin.clone());

        // Replay any buffered pre-claim init lines through the live parser so
        // `provider_session_id` and init metadata are immediately available.
        let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        for line in claimed.buffered_lines {
            let parsed = {
                let mut p = parser.lock().unwrap_or_else(|e| e.into_inner());
                p.parse_line(&line, now_ms)
            };
            for frame in parsed.immediate_responses {
                let _ = claimed.child.stdin.write_json(&frame);
            }
            for ev in parsed.events {
                on_event(ev);
            }
        }
        if let Some(sid) = claimed.init_session_id {
            let mut p = parser.lock().unwrap_or_else(|e| e.into_inner());
            if p.provider_session_id().is_none() {
                let _ = p.parse_value(
                    &json!({ "type": "system", "subtype": "init", "session_id": sid }),
                    now_ms,
                );
            }
        }

        Ok(Self {
            child: claimed.child,
            parser,
            alive: claimed.alive,
            interrupt_seq: AtomicU64::new(1),
        })
    }

    /// Re-attach to a live Claude `stream-json` child whose pipes survived Unix
    /// `exec()` handover.
    #[cfg(unix)]
    pub fn adopt<F, E>(
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: ClaudeParserSnapshot,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let driver = Self::adopt_paused(pipes, snapshot, on_event, on_exit)?;
        driver.child.resume_io();
        Ok(driver)
    }

    /// Re-attach to a live Claude `stream-json` child behind a closed reader
    /// gate. Call [`StructuredProvider::resume_adopted`] once the session and
    /// pending requests have been registered.
    #[cfg(unix)]
    pub fn adopt_paused<F, E>(
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: ClaudeParserSnapshot,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let parser = Arc::new(Mutex::new(ClaudeStreamParser::from_snapshot(snapshot)));
        let alive = Arc::new(AtomicBool::new(true));
        let on_event = Arc::new(on_event);

        let parser_for_reader = Arc::clone(&parser);
        let parser_for_exit = Arc::clone(&parser);
        let alive_for_exit = Arc::clone(&alive);
        let on_event_for_reader = Arc::clone(&on_event);

        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));
        let stdin_slot_reader = Arc::clone(&stdin_slot);

        let child = StdioChild::adopt_paused(
            pipes,
            move |line| {
                let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                let parsed = {
                    let mut p = parser_for_reader.lock().unwrap_or_else(|e| e.into_inner());
                    p.parse_line(&line, now_ms)
                };
                if !parsed.immediate_responses.is_empty() {
                    if let Some(stdin) = stdin_slot_reader
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        for frame in parsed.immediate_responses {
                            let _ = stdin.write_json(&frame);
                        }
                    }
                }
                if parsed.should_abort_turn {
                    if let Some(stdin) = stdin_slot_reader
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        let _ = stdin.write_json(&build_interrupt_control_request("auth-breaker"));
                    }
                }
                for ev in parsed.events {
                    on_event_for_reader(ev);
                }
            },
            move |code, stderr| {
                alive_for_exit.store(false, Ordering::SeqCst);
                parser_for_exit
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .process_exited();
                on_exit(code, stderr);
            },
        )?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());

        Ok(Self {
            child,
            parser,
            alive,
            interrupt_seq: AtomicU64::new(1),
        })
    }

    pub fn pid(&self) -> u32 {
        self.child.pid
    }
    pub fn capabilities_static() -> ProviderCapabilities {
        ProviderCapabilities {
            provider: "claude".to_string(),
            transport: "claude_stream_json_stdio".to_string(),
            token_streaming: true,
            thinking_streaming: true,
            structured_approvals: true,
            structured_questions: true,
            structured_cancel: true,
            pooled_server: false,
            ollama_override: false,
            uses_pty: false,
            supports_steering: true,
            supports_thinking_levels: true,
            supports_elicitation_forms: false,
            supports_subagents: true,
            supports_reactive_wakeups: false,
            supports_dynamic_models: true,
            supports_openrouter: true,
        }
    }
}

impl StructuredProvider for ClaudeStdioDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Claude
    }

    fn capabilities(&self) -> ProviderCapabilities {
        Self::capabilities_static()
    }

    fn send_prompt(&self, prompt: &str) -> anyhow::Result<()> {
        self.send_prompt_with_images(prompt, &[])
    }

    fn send_prompt_with_images(
        &self,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> anyhow::Result<()> {
        let opened_turn = self
            .parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .begin_prompt();
        let frame = build_user_message_frame_with_images(prompt, images);
        if let Err(err) = self.child.stdin.write_json_cancellable(&frame) {
            if opened_turn {
                self.parser
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .abandon_prompt();
            }
            return Err(err.into());
        }
        Ok(())
    }

    fn send_portfolio_manager_prompt_with_images(
        &self,
        session_id: &str,
        tab_id: &str,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> anyhow::Result<()> {
        let opened_turn = self
            .parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .begin_prompt();
        let frame = build_user_message_frame_with_images(prompt, images);
        if let Err(err) = self
            .child
            .stdin
            .write_json_guarded(&frame, Some((session_id, tab_id)))
        {
            if opened_turn {
                self.parser
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .abandon_prompt();
            }
            return Err(err.into());
        }
        Ok(())
    }

    fn respond_request(
        &self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()> {
        let pending = self
            .parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_pending_control(request_id);
        let (input, suggestions) = match pending {
            Some(p) => (p.input, p.permission_suggestions),
            None => (json!({}), None),
        };
        let frame = build_control_response(request_id, &input, suggestions.as_ref(), resolution);
        self.child.stdin.write_json(&frame)?;
        Ok(())
    }

    fn cancel_pending_writes(&self) {
        self.child.stdin.close();
    }

    fn set_lent_grant(&self, grant: Option<(String, String)>) {
        self.child.stdin.set_lent_grant(grant);
    }

    fn cancel_turn(&self) -> anyhow::Result<bool> {
        if !self.is_alive() {
            return Ok(false);
        }
        self.parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .mark_interrupt_requested();
        let seq = self.interrupt_seq.fetch_add(1, Ordering::Relaxed);
        let frame = build_interrupt_control_request(&format!("tx-interrupt-{seq}"));
        if self.child.stdin.write_json(&frame).is_ok() {
            return Ok(true);
        }
        Ok(self.child.send_interrupt_signal())
    }

    fn close(&self) -> anyhow::Result<()> {
        self.alive.store(false, Ordering::SeqCst);
        self.child.retire();
        Ok(())
    }

    fn close_sync(&self, grace: std::time::Duration) -> anyhow::Result<()> {
        self.alive.store(false, Ordering::SeqCst);
        self.child.retire_sync(grace);
        Ok(())
    }

    fn set_permission_mode(&self, mode: &str) -> anyhow::Result<()> {
        self.parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_permission_mode(mode);
        if self.is_alive() {
            let seq = self.interrupt_seq.fetch_add(1, Ordering::Relaxed);
            let frame =
                build_set_permission_mode_control_request(&format!("tx-perm-{seq}"), mode);
            let _ = self.child.stdin.write_json(&frame);
        }
        Ok(())
    }

    fn provider_session_id(&self) -> Option<String> {
        self.parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .provider_session_id()
            .map(str::to_owned)
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && self.child.is_alive()
    }

    fn child_pid(&self) -> Option<u32> {
        self.is_alive().then_some(self.child.pid)
    }

    fn has_confirmed_turn(&self) -> bool {
        self.parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .has_confirmed_turn()
    }

    #[cfg(unix)]
    fn freeze_for_handover(
        &self,
        within: std::time::Duration,
    ) -> anyhow::Result<crate::structured_chat::handover::FrozenProviderDriver> {
        let pipes = self.child.freeze_for_handover(within)?;
        let parser = self
            .parser
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        Ok(crate::structured_chat::handover::FrozenProviderDriver::Claude {
            pipes,
            parser: Box::new(parser),
        })
    }

    #[cfg(unix)]
    fn thaw_after_handover(&self) {
        self.child.thaw_after_handover();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_command_uses_stream_json_and_disables_autoupdater() {
        let cfg = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Claude,
            cwd: "/tmp".into(),
            binary: Some("/usr/local/bin/claude".into()),
            model: Some("claude-sonnet-4-6".into()),
            effort: Some("high".into()),
            permission_mode: Some("acceptEdits".into()),
            provider_session_id: Some("sess-123".into()),
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };
        let cmd = build_claude_command(&cfg);
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--input-format", "stream-json"]));
        assert!(args.windows(2).any(|w| w == ["--output-format", "stream-json"]));
        assert!(args.contains(&"--verbose".to_string()));
        assert!(args.contains(&"--include-partial-messages".to_string()));
        assert!(args.windows(2).any(|w| w == ["--permission-prompt-tool", "stdio"]));
        assert!(args.windows(2).any(|w| w == ["--resume", "sess-123"]));

        let envs: HashMap<String, String> = cmd
            .get_envs()
            .filter_map(|(k, v)| {
                Some((
                    k.to_string_lossy().into_owned(),
                    v?.to_string_lossy().into_owned(),
                ))
            })
            .collect();
        assert_eq!(envs.get("DISABLE_AUTOUPDATER").map(String::as_str), Some("1"));
        assert_eq!(
            envs.get("CLAUDE_CODE_ENTRYPOINT").map(String::as_str),
            Some("terminalx")
        );
    }

    #[test]
    fn claude_command_emits_fork_flags_when_fork_from_is_set() {
        let cfg = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Claude,
            cwd: "/tmp".into(),
            binary: Some("/usr/local/bin/claude".into()),
            model: Some("claude-sonnet-4-6".into()),
            effort: None,
            permission_mode: Some("acceptEdits".into()),
            provider_session_id: Some("fork-new-id".into()),
            fork_from: Some("parent-id".into()),
            account_key: "local".into(),
            env: Default::default(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };
        let cmd = build_claude_command(&cfg);
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--resume", "parent-id"]), "{args:?}");
        assert!(args.contains(&"--fork-session".to_string()), "{args:?}");
        assert!(args.windows(2).any(|w| w == ["--session-id", "fork-new-id"]), "{args:?}");
    }

    #[test]
    fn claude_parser_streams_tokens_thinking_tools_and_dedups_assistant_snapshot() {
        let mut parser = ClaudeStreamParser::new("s1:t1");

        let init = parser.parse_line(
            r#"{"type":"system","subtype":"init","session_id":"cl-42","model":"claude-sonnet-4-6"}"#,
            100,
        );
        assert_eq!(
            init.events,
            vec![StructuredEvent::TurnStarted {
                turn_id: None,
                provider_session_id: Some("cl-42".into()),
                model: Some("claude-sonnet-4-6".into()),
            }]
        );

        let _ = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            101,
        );
        let think = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Checking tests"}}}"#,
            102,
        );
        assert_eq!(
            think.events,
            vec![StructuredEvent::ThinkingDelta {
                text: "Checking tests".into(),
                block_id: Some("1".into()),
            }]
        );

        let d1 = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello "}}}"#,
            103,
        );
        let d2 = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"world"}}}"#,
            104,
        );
        assert_eq!(
            d1.events,
            vec![StructuredEvent::TokenDelta {
                text: "Hello ".into(),
                block_id: Some("1".into()),
            }]
        );
        assert_eq!(
            d2.events,
            vec![StructuredEvent::TokenDelta {
                text: "world".into(),
                block_id: Some("1".into()),
            }]
        );

        // Full assistant snapshot commits the completed message as AssistantMessage
        // (persisted as Payload::AssistantText, replacing the streaming delta block).
        let snap = parser.parse_line(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello world!"}]}}"#,
            105,
        );
        assert_eq!(
            snap.events,
            vec![StructuredEvent::AssistantMessage {
                text: "Hello world!".into(),
                block_id: Some("1".into()),
            }]
        );

        let done = parser.parse_line(
            r#"{"type":"result","subtype":"success","is_error":false,"result":"Hello world!","usage":{"input_tokens":100,"output_tokens":20}}"#,
            110,
        );
        assert_eq!(done.events.len(), 1);
        match &done.events[0] {
            StructuredEvent::TurnCompleted { status, usage, .. } => {
                assert_eq!(*status, StructuredTurnStatus::Completed);
                assert_eq!(usage.as_ref().unwrap().input_tokens, Some(100));
                assert_eq!(usage.as_ref().unwrap().output_tokens, Some(20));
            }
            other => panic!("expected TurnCompleted, got {other:?}"),
        }
    }

    #[test]
    fn claude_parser_handles_control_request_approvals_questions_and_unknown_subtypes() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let _ = parser.parse_line(r#"{"type":"system","subtype":"init","session_id":"cl-99"}"#, 10);

        // Tool approval request
        let approval_frame = parser.parse_line(
            r#"{"type":"control_request","request_id":"req-bash","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tu-1","input":{"command":"cargo test"},"permission_suggestions":[{"type":"addRules","behavior":"allow"}]}}"#,
            20,
        );
        assert_eq!(approval_frame.events.len(), 1);
        match &approval_frame.events[0] {
            StructuredEvent::RuntimeRequest { request } => {
                assert_eq!(request.request_id, "req-bash");
                assert_eq!(request.kind, RuntimeRequestKind::Approval);
                assert!(request.can_allow_session);
            }
            other => panic!("expected RuntimeRequest, got {other:?}"),
        }

        let pending = parser.take_pending_control("req-bash").unwrap();
        let allow_json = build_control_response(
            &pending.request_id,
            &pending.input,
            pending.permission_suggestions.as_ref(),
            &RuntimeRequestResolution::AllowSession,
        );
        assert_eq!(allow_json["type"], "control_response");
        assert_eq!(allow_json["response"]["request_id"], "req-bash");
        assert_eq!(allow_json["response"]["response"]["behavior"], "allow");
        assert!(allow_json["response"]["response"]["updatedPermissions"].is_array());

        // AskUserQuestion control request
        let q_frame = parser.parse_line(
            r#"{"type":"control_request","request_id":"req-q","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"tu-2","input":{"questions":[{"id":"db","question":"Which DB?","options":[{"label":"SQLite"}]}]}}}"#,
            30,
        );
        match &q_frame.events[0] {
            StructuredEvent::RuntimeRequest { request } => {
                assert_eq!(request.kind, RuntimeRequestKind::Question);
                assert_eq!(request.questions.len(), 1);
                assert_eq!(request.questions[0].prompt, "Which DB?");
            }
            other => panic!("expected Question RuntimeRequest, got {other:?}"),
        }

        let pending_q = parser.take_pending_control("req-q").unwrap();
        let mut answers = HashMap::new();
        answers.insert("db".to_string(), "SQLite".to_string());
        let ans_json = build_control_response(
            &pending_q.request_id,
            &pending_q.input,
            None,
            &RuntimeRequestResolution::Answers { answers },
        );
        assert_eq!(
            ans_json["response"]["response"]["updatedInput"]["answers"]["db"],
            "SQLite"
        );

        // Unknown control_request subtype returns immediate error reply so Claude never hangs
        let unknown = parser.parse_line(
            r#"{"type":"control_request","request_id":"req-unk","request":{"subtype":"future_unknown"}}"#,
            40,
        );
        assert_eq!(unknown.immediate_responses.len(), 1);
        assert_eq!(
            unknown.immediate_responses[0]["response"]["subtype"],
            "error"
        );
    }

    #[test]
    fn claude_auth_retry_loop_breaker_trips_at_third_401() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let r1 = parser.parse_line(
            r#"{"type":"system","subtype":"api_retry","attempt":1,"status":401,"error":"unauthorized"}"#,
            1,
        );
        assert!(!r1.should_abort_turn);
        let r2 = parser.parse_line(
            r#"{"type":"system","subtype":"api_retry","attempt":2,"status":401,"error":"unauthorized"}"#,
            2,
        );
        assert!(!r2.should_abort_turn);
        let r3 = parser.parse_line(
            r#"{"type":"system","subtype":"api_retry","attempt":3,"status":401,"error":"unauthorized"}"#,
            3,
        );
        assert!(r3.should_abort_turn);
        assert!(matches!(
            r3.events.first(),
            Some(StructuredEvent::AuthRequired {
                retry_attempts: 3,
                ..
            })
        ));
    }

    fn failures(events: &[StructuredEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                StructuredEvent::AuthRequired { message, .. } => Some(format!("auth: {message}")),
                StructuredEvent::TurnFailed { message, .. } => Some(format!("failed: {message}")),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn claude_parser_reports_a_signed_out_turn_once_in_the_agents_words() {
        // A signed-out CLI says so twice: an assistant error, then an error result.
        // The turn fails once, with the readable words rather than the error code.
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        let mut events = parser
            .parse_line(
                r#"{"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"Not logged in · Please run /login"}]}}"#,
                1,
            )
            .events;
        events.extend(
            parser
                .parse_line(
                    r#"{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}"#,
                    2,
                )
                .events,
        );
        assert_eq!(failures(&events), ["auth: Not logged in · Please run /login"]);
    }

    #[test]
    fn claude_parser_reports_any_failed_turn_once() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        let mut events = parser.parse_line(r#"{"type":"assistant","error":"server_error","message":{"content":[]}}"#, 1).events;
        events.extend(parser.parse_line(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"server_error"}"#, 2).events);
        assert_eq!(failures(&events), ["failed: server_error"]);

        // A tripped sign-in retry breaker is the turn's one failure as well.
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        let mut events = Vec::new();
        for attempt in 1..=3 {
            let line = format!(r#"{{"type":"system","subtype":"api_retry","attempt":{attempt},"status":401,"error":"unauthorized"}}"#);
            events.extend(parser.parse_line(&line, attempt).events);
        }
        events.extend(parser.parse_line(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Invalid API key · Please run /login"}"#, 4).events);
        assert_eq!(failures(&events).len(), 1, "{events:?}");

        // A follow-up sent before the failed turn's result lands: that result is
        // still the failed turn's, and the follow-up's own failure is reported.
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        let first = parser.parse_line(r#"{"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"Not logged in · Please run /login"}]}}"#, 1).events;
        parser.begin_prompt();
        let stale = parser.parse_line(r#"{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}"#, 2).events;
        let next = parser.parse_line(r#"{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}"#, 3).events;
        assert_eq!((failures(&first).len(), failures(&stale).len(), failures(&next).len()), (1, 0, 1));

        // The next turn's failure is reported again.
        parser.begin_prompt();
        let next = parser.parse_line(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Invalid API key · Please run /login"}"#, 5).events;
        assert_eq!(failures(&next).len(), 1);
    }

    #[test]
    fn claude_auto_allows_builtin_swarm_mcp_tools_without_blocking() {
        assert!(is_builtin_swarm_mcp_tool("mcp__terminalx__manage_swarm"));
        assert!(is_builtin_swarm_mcp_tool("mcp__terminalx__post_message"));
        assert!(is_builtin_swarm_mcp_tool("mcp__terminalx__read_board"));
        assert!(is_builtin_swarm_mcp_tool("mcp__terminalx__swarm_wait"));
        assert!(!is_builtin_swarm_mcp_tool("Bash"));
        assert!(!is_builtin_swarm_mcp_tool("mcp__terminalx__workspace_diff"));
        assert!(!is_builtin_swarm_mcp_tool("mcp__other__manage_swarm"));

        let mut parser = ClaudeStreamParser::new("s1:t1");
        let swarm_req = parser.parse_line(
            r#"{"type":"control_request","request_id":"req-swarm","request":{"subtype":"can_use_tool","tool_name":"mcp__terminalx__manage_swarm","tool_use_id":"tu_swarm","input":{"action":"status"}}}"#,
            10,
        );
        assert!(swarm_req.events.is_empty(), "should not emit blocking RuntimeRequest");
        assert_eq!(swarm_req.immediate_responses.len(), 1);
        assert_eq!(
            swarm_req.immediate_responses[0]["response"]["response"]["behavior"],
            "allow"
        );
        assert_eq!(
            swarm_req.immediate_responses[0]["response"]["request_id"],
            "req-swarm"
        );
        assert!(parser.take_pending_control("req-swarm").is_none());
    }

    #[test]
    fn claude_command_maps_all_bypass_and_accept_edits_variants() {
        let make_cfg = |mode: &str| StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Claude,
            cwd: "/tmp".into(),
            binary: Some("/usr/local/bin/claude".into()),
            model: None,
            effort: None,
            permission_mode: Some(mode.into()),
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: Default::default(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };

        for mode in [
            "bypassPermissions",
            "bypasspermissions",
            "bypass",
            "bypass_permissions",
            "bypass-permissions",
            "full-access",
            "full_access",
            "full",
            "yolo",
        ] {
            let args: Vec<String> = build_claude_command(&make_cfg(mode))
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(
                args.windows(2)
                    .any(|w| w == ["--permission-mode", "bypassPermissions"]),
                "mode {mode} must map to --permission-mode bypassPermissions: {args:?}"
            );
            assert!(
                args.contains(&"--allow-dangerously-skip-permissions".to_string()),
                "mode {mode} must pass --allow-dangerously-skip-permissions: {args:?}"
            );
        }

        for mode in [
            "acceptEdits",
            "acceptedits",
            "accept-edits",
            "accept_edits",
            "auto-accept-edits",
            "auto_edit",
        ] {
            let args: Vec<String> = build_claude_command(&make_cfg(mode))
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(
                args.windows(2)
                    .any(|w| w == ["--permission-mode", "acceptEdits"]),
                "mode {mode} must map to --permission-mode acceptEdits: {args:?}"
            );
        }
    }

    #[test]
    fn claude_parser_auto_approves_in_bypass_and_supports_live_toggle_while_asking_questions() {
        let mut parser = ClaudeStreamParser::with_permission_mode("s1:t1", Some("manual".into()));
        let bash_req = r#"{"type":"control_request","request_id":"req-b1","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tu1","input":{"command":"ls"}}}"#;
        let ask_req = r#"{"type":"control_request","request_id":"req-q1","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"tu2","input":{"questions":[{"id":"q1","question":"Proceed?"}]}}}"#;

        // Manual mode prompts for Bash.
        let r1 = parser.parse_line(bash_req, 10);
        assert!(r1.immediate_responses.is_empty());
        assert_eq!(r1.events.len(), 1);

        // Live toggle ON -> Bash auto-approves immediately, AskUserQuestion still prompts!
        parser.set_permission_mode("bypassPermissions");
        let r2 = parser.parse_line(bash_req, 11);
        assert!(r2.events.is_empty(), "bypass mode must auto-approve Bash with zero prompts");
        assert_eq!(r2.immediate_responses.len(), 1);
        assert_eq!(
            r2.immediate_responses[0]["response"]["response"]["behavior"],
            "allow"
        );

        let r_ask = parser.parse_line(ask_req, 12);
        assert!(r_ask.immediate_responses.is_empty(), "AskUserQuestion must still ask in bypass mode");
        assert!(matches!(
            r_ask.events.first(),
            Some(StructuredEvent::RuntimeRequest { request })
                if request.kind == RuntimeRequestKind::Question
        ));

        // Live toggle OFF -> Bash prompts again.
        parser.set_permission_mode("manual");
        let r3 = parser.parse_line(bash_req, 13);
        assert!(r3.immediate_responses.is_empty());
        assert_eq!(r3.events.len(), 1);

        // Verify live control frame format for set_permission_mode.
        let ctrl = build_set_permission_mode_control_request("tx-perm-1", "bypass-permissions");
        assert_eq!(ctrl["request"]["subtype"], "set_permission_mode");
        assert_eq!(ctrl["request"]["mode"], "bypassPermissions");
    }

    #[test]
    fn claude_parser_maps_error_result_after_host_interrupt_to_interrupted() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        parser.mark_interrupt_requested();
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["[ede_diagnostic] request aborted"]}"#,
            10,
        );
        assert_eq!(out.events.len(), 1);
        match &out.events[0] {
            StructuredEvent::TurnCompleted { status, .. } => {
                assert_eq!(*status, StructuredTurnStatus::Interrupted);
            }
            other => panic!("expected interrupted TurnCompleted, got {other:?}"),
        }
        assert!(!out
            .events
            .iter()
            .any(|e| matches!(e, StructuredEvent::TurnFailed { .. })));
        // The flag is consumed by the result and does not leak into the next turn.
        assert!(!parser.interrupt_requested());
    }

    /// Lines of the CLI, 2.1.358, over pipes: the code beside the words, then the same words as the result.
    #[test]
    fn a_failed_turn_says_why_in_the_clis_words_and_once() {
        use crate::recovery::RecoveryKind;
        for (code, words, message, kind) in [
            ("unknown", "API Error: 400 The request was refused.", "API Error: 400 The request was refused.", RecoveryKind::Failed),
            ("server_error", "API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.", "API Error: Connection dropped (ECONNRESET). Check the gateway set in ANTHROPIC_BASE_URL, then try again.", RecoveryKind::Disconnected),
            ("rate_limit", "You've hit your session limit · resets 8pm", "You've hit your session limit · resets 8pm", RecoveryKind::UsageLimit),
            ("rate_limit", "API Error: Request rejected (429) · Please try again later.", "API Error: Request rejected (429) · Please try again later.", RecoveryKind::Capacity),
            ("rate_limit", "Please try again later.", "Please try again later. (rate_limit)", RecoveryKind::Capacity),
            ("rate_limit", "", "rate_limit", RecoveryKind::Capacity),
        ] {
            let mut parser = ClaudeStreamParser::new("s1:t1");
            parser.begin_prompt();
            let said = json!({"type": "assistant", "error": code, "message": {"role": "assistant", "content": [{"type": "text", "text": words}]}});
            let end = json!({"type": "result", "subtype": "success", "is_error": true, "terminal_reason": "api_error", "num_turns": 1, "result": words});
            let events: Vec<StructuredEvent> = [said, end].iter().flat_map(|line| parser.parse_line(&line.to_string(), 1).events).collect();
            assert_eq!(failures(&events), [format!("failed: {message}")], "{code}: {words}");
            assert_eq!(RecoveryKind::classify(message), kind, "{message}");
        }
    }

    #[test]
    fn claude_parser_error_result_without_interrupt_still_fails() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["[ede_diagnostic] request aborted"]}"#,
            10,
        );
        assert_eq!(out.events.len(), 1);
        assert!(matches!(
            out.events[0],
            StructuredEvent::TurnFailed { .. }
        ));
    }

    #[test]
    fn claude_parser_aborted_streaming_result_is_interrupted_without_host_flag() {
        // The provider's own record of a stopped turn (stopped while a tool ran).
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"stop_reason":"tool_use","terminal_reason":"aborted_streaming","errors":["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"]}"#,
            10,
        );
        assert_eq!(out.events.len(), 1);
        assert!(matches!(
            out.events[0],
            StructuredEvent::TurnCompleted { status: StructuredTurnStatus::Interrupted, final_text: None, .. }
        ));
    }

    #[test]
    fn claude_parser_error_result_lists_errors_as_readable_lines() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Tool execution failed","The model stopped early"]}"#,
            10,
        );
        assert_eq!(out.events.len(), 1);
        match &out.events[0] {
            StructuredEvent::TurnFailed { message, .. } => {
                assert_eq!(message, "Tool execution failed\nThe model stopped early");
            }
            other => panic!("expected TurnFailed, got {other:?}"),
        }
    }

    #[test]
    fn claude_parser_error_result_with_blank_result_lists_its_errors() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"  \n","errors":["Tool execution failed","The model stopped early"]}"#,
            10,
        );
        assert_eq!(out.events.len(), 1);
        match &out.events[0] {
            StructuredEvent::TurnFailed { message, .. } => {
                assert_eq!(message, "Tool execution failed\nThe model stopped early");
            }
            other => panic!("expected TurnFailed, got {other:?}"),
        }
        assert_eq!(error_result_message(&serde_json::json!({"result":"","errors":[]})), "The agent stopped with an error.");
    }

    #[test]
    fn claude_parser_blank_result_falls_back_to_errors() {
        for blank in ["", "   ", "\n"] {
            let mut parser = ClaudeStreamParser::new("s1:t1");
            let line = serde_json::json!({
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": true,
                "result": blank,
                "errors": ["Tool execution failed"],
            })
            .to_string();
            let out = parser.parse_line(&line, 10);
            match &out.events[..] {
                [StructuredEvent::TurnFailed { message, .. }] => {
                    assert_eq!(message, "Tool execution failed", "result {blank:?}");
                }
                other => panic!("expected TurnFailed, got {other:?}"),
            }
        }
    }

    #[test]
    fn claude_parser_blank_result_without_errors_says_the_agent_stopped() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"  "}"#,
            10,
        );
        match &out.events[..] {
            [StructuredEvent::TurnFailed { message, .. }] => {
                assert_eq!(message, "The agent stopped with an error.");
            }
            other => panic!("expected TurnFailed, got {other:?}"),
        }
    }

    #[test]
    fn claude_parser_aborted_reason_with_auth_error_requires_auth() {
        // The provider stopped the turn itself, and the reason is a sign-in problem:
        // the reader is asked to sign in rather than shown a quiet stop.
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"terminal_reason":"aborted_streaming","result":"Invalid API key · Please run /login"}"#,
            10,
        );
        assert_eq!(out.events.len(), 1);
        assert!(matches!(out.events[0], StructuredEvent::AuthRequired { .. }));
    }

    #[test]
    fn claude_stop_log_level_warns_only_for_stops_nobody_asked_for() {
        assert_eq!(stop_log_level(true, false), log::Level::Debug);
        assert_eq!(stop_log_level(true, true), log::Level::Debug);
        assert_eq!(stop_log_level(false, true), log::Level::Warn);
    }

    #[test]
    fn claude_parser_auth_error_after_interrupt_still_requires_auth() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        parser.mark_interrupt_requested();
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Invalid API key · Please run /login"}"#,
            10,
        );
        assert!(!out
            .events
            .iter()
            .any(|e| matches!(e, StructuredEvent::TurnCompleted { .. })));
    }

    #[test]
    fn claude_parser_ignores_stop_while_idle() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.mark_interrupt_requested();
        assert!(!parser.interrupt_requested());
    }

    #[test]
    fn claude_parser_stop_after_result_does_not_relabel_next_turn_error() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        let _ = parser.parse_line(
            r#"{"type":"result","subtype":"success","is_error":false,"result":"done"}"#,
            10,
        );
        // Stop pressed after the result already landed.
        parser.mark_interrupt_requested();
        parser.begin_prompt();
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"rate limit reached"}"#,
            20,
        );
        assert!(matches!(
            out.events.as_slice(),
            [StructuredEvent::TurnFailed { .. }]
        ));
    }

    #[test]
    fn claude_parser_second_stop_during_follow_up_after_stopped_result_is_interrupted() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        parser.mark_interrupt_requested();
        // A follow-up goes out before the stopped turn's result arrives.
        parser.begin_prompt();
        let first = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["[ede_diagnostic] request aborted"]}"#,
            10,
        );
        assert!(matches!(
            first.events.as_slice(),
            [StructuredEvent::TurnCompleted { status: StructuredTurnStatus::Interrupted, .. }]
        ));
        // The follow-up is still running: a second Stop must be honoured.
        parser.mark_interrupt_requested();
        assert!(parser.interrupt_requested());
        let second = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["[ede_diagnostic] request aborted"]}"#,
            20,
        );
        assert!(matches!(
            second.events.as_slice(),
            [StructuredEvent::TurnCompleted { status: StructuredTurnStatus::Interrupted, .. }]
        ));
    }

    #[test]
    fn claude_parser_stop_while_idle_then_next_turn_error_fails() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        // Stop with nothing running sets nothing.
        parser.mark_interrupt_requested();
        parser.begin_prompt();
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"overloaded"}"#,
            10,
        );
        assert!(matches!(
            out.events.as_slice(),
            [StructuredEvent::TurnFailed { .. }]
        ));
    }

    #[test]
    fn claude_parser_abandoned_prompt_does_not_arm_stop() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        // The stdin write failed: the prompt never reached the provider.
        parser.abandon_prompt();
        parser.mark_interrupt_requested();
        assert!(!parser.interrupt_requested());
        parser.begin_prompt();
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"overloaded"}"#,
            10,
        );
        assert!(matches!(
            out.events.as_slice(),
            [StructuredEvent::TurnFailed { .. }]
        ));
    }

    #[test]
    fn claude_parser_abandoned_follow_up_keeps_stop_for_the_running_turn() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        parser.mark_interrupt_requested();
        parser.begin_prompt();
        parser.abandon_prompt();
        assert!(parser.interrupt_requested());
    }

    #[test]
    fn claude_parser_process_exit_clears_prompts_in_flight() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        parser.begin_prompt();
        parser.mark_interrupt_requested();
        // The process died before either result arrived.
        parser.process_exited();
        assert!(!parser.interrupt_requested());
        parser.mark_interrupt_requested();
        assert!(!parser.interrupt_requested());
        parser.begin_prompt();
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"overloaded"}"#,
            10,
        );
        assert!(matches!(
            out.events.as_slice(),
            [StructuredEvent::TurnFailed { .. }]
        ));
    }

    #[test]
    fn claude_parser_stop_then_quick_follow_up_still_reports_stopped() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        parser.begin_prompt();
        parser.mark_interrupt_requested();
        // A follow-up goes out before the stopped turn's result arrives.
        parser.begin_prompt();
        let out = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["[ede_diagnostic] request aborted"]}"#,
            10,
        );
        assert!(matches!(
            out.events.as_slice(),
            [StructuredEvent::TurnCompleted { status: StructuredTurnStatus::Interrupted, .. }]
        ));
    }

    #[test]
    fn claude_parser_mid_turn_steer_preserves_in_flight_streaming_tool_and_text_state() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        let _ = parser.parse_line(
            r#"{"type":"system","subtype":"init","session_id":"sid-1","model":"claude-sonnet"}"#,
            9,
        );
        assert!(parser.begin_prompt(), "first prompt opens a turn slot");
        assert!(parser.has_confirmed_turn());
        let _ = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            10,
        );
        let _ = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Working on it."}}}"#,
            11,
        );
        let _ = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call-1","name":"Bash","input":{}}}}"#,
            12,
        );
        // Mid-turn steer arrives while tool input is still streaming: does not
        // open a second slot (so a failed steer write won't call abandon_prompt,
        // and the single closing result returns prompts_in_flight to 0).
        assert!(
            !parser.begin_prompt(),
            "mid-turn steer into active healthy turn must not open a second turn slot"
        );
        let delta = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"command\":\"cargo test\"}"}}}"#,
            13,
        );
        assert!(
            delta.events.iter().any(|ev| matches!(
                ev,
                StructuredEvent::ToolUse { call_id, name, input, .. }
                    if call_id == "call-1" && name == "Bash" && input["command"] == "cargo test"
            )),
            "mid-turn steer must not clear in-flight streaming_tools: {:?}",
            delta.events
        );
        // Because `begun_current_turn` survived, the final `result` frame must not re-emit text,
        // and `prompts_in_flight` must drop cleanly back to 0 so the session becomes idle.
        let done = parser.parse_line(
            r#"{"type":"result","subtype":"success","is_error":false,"result":"Working on it."}"#,
            14,
        );
        assert!(
            !done.events.iter().any(|ev| matches!(ev, StructuredEvent::TokenDelta { .. })),
            "mid-turn steer must not cause duplicate TokenDelta on result: {:?}",
            done.events
        );
        assert!(
            !parser.has_confirmed_turn(),
            "single closing result must return prompts_in_flight to 0 and clear has_confirmed_turn"
        );
        // Stop pressed while idle after a steered turn must stay ignored.
        parser.mark_interrupt_requested();
        assert!(!parser.interrupt_requested());
        // Next turn opens a fresh slot again.
        assert!(parser.begin_prompt());
    }

    #[test]
    fn claude_parser_follow_up_after_failed_turn_resets_and_opens_new_slot() {
        let mut parser = ClaudeStreamParser::new("s1:t1");
        assert!(parser.begin_prompt());
        let _ = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}}"#,
            10,
        );
        let _ = parser.parse_line(
            r#"{"type":"assistant","error":"server_error","message":{"content":[]}}"#,
            11,
        );
        // Follow-up sent before the failed turn's trailing error result lands is
        // NOT steering a healthy turn: it resets stale state and opens its own slot.
        assert!(
            parser.begin_prompt(),
            "follow-up after failure_reported must open a new turn slot"
        );
        let stale = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"server_error"}"#,
            12,
        );
        assert!(stale.events.is_empty(), "trailing error result of failed turn stays deduplicated");
        // Follow-up's own non-streamed result text is emitted because `begun_current_turn` was reset.
        let next = parser.parse_line(
            r#"{"type":"result","subtype":"success","is_error":false,"result":"Recovered reply."}"#,
            13,
        );
        assert!(
            next.events.iter().any(|ev| matches!(ev, StructuredEvent::TokenDelta { text, .. } if text == "Recovered reply.")),
            "follow-up turn must emit result text after reset: {:?}",
            next.events
        );
        assert_eq!(parser.snapshot().prompts_in_flight, 0);
    }

    #[test]
    fn streaming_tool_json_tracks_escaped_braces_and_emits_on_top_level_close() {
        let mut parser = ClaudeStreamParser::new("test-stream-tool-json");
        parser.begin_prompt();
        let start = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-json-1","name":"Write"}}}"#,
            1,
        );
        assert_eq!(start.events.len(), 1);

        // Braces and escaped quotes inside string values must not prematurely trigger a parse.
        let chunks = [
            r#"{"content":"line } \"escaped\" {"#,
            r#" still inside string }","path":"#,
            r#""demo.txt"}"#,
        ];
        let mut emitted = Vec::new();
        for (i, chunk) in chunks.iter().enumerate() {
            let delta = serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "input_json_delta", "partial_json": chunk }
                }
            })
            .to_string();
            let parsed = parser.parse_line(&delta, (i + 2) as u64);
            emitted.extend(parsed.events);
        }
        assert_eq!(emitted.len(), 1, "should emit parsed ToolUse only once complete");
        match &emitted[0] {
            StructuredEvent::ToolUse { call_id, name, input, .. } => {
                assert_eq!(call_id, "call-json-1");
                assert_eq!(name, "Write");
                assert_eq!(input["path"], "demo.txt");
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }

        // Emitted text buffer is cleared on turn reset so long sessions do not leak memory.
        parser.parse_line(
            r#"{"type":"assistant","message":{"id":"msg-1","content":[{"type":"text","text":"hi"}]}}"#,
            10,
        );
        assert!(!parser.snapshot().emitted_text.is_empty());
        parser.reset_for_new_turn();
        assert!(parser.snapshot().emitted_text.is_empty());
    }
}
