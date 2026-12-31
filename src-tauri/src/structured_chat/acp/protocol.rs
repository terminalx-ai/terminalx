//! Pure, unit-testable JSON-RPC 2.0 ACP v1/v2 state machine parameterized by
//! an [`AcpDialect`].
//!
//! Lifecycle:
//! `Initialize (v2 -> v1 fallback)` -> optional `Authenticate` ->
//! `SessionResume` (if resuming & supported, fallback `SessionLoad`, fallback `SessionNew`) ->
//! `SetConfigOption` (model / thinking_level / mode) ->
//! `Prompt` (with concurrent mid-turn steering when supported) ->
//! `PostSettleReactive` (when `reactive_wakeups` is enabled).

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::structured_chat::acp::dialect::{
    build_runtime_request, encode_request_response, extract_thinking_config,
    is_ask_question_tool, parse_tool_ask_questions, AcpDialect, DialectNotification,
    DialectRequest, PermissionDisposition, SessionLossDisposition,
};
use crate::structured_chat::acp::dialects::dialect_for;
use crate::structured_chat::provider::{
    looks_like_auth_error, DiscoveredModel, PromptImage, ProviderKind, StructuredEvent,
    StructuredSessionConfig, StructuredTurnStatus, StructuredUsage, ToolCallStatus,
};
use crate::structured_chat::runtime_request::{RuntimeQuestionItem, RuntimeRequestResolution};

/// Request ID prefix used for synthetic question cards surfaced when an ACP
/// server (such as `agy acp 1.5.x`) pauses an `ask_question` tool in
/// `status: "pending"` without sending an `elicitation/create` request.
pub const TOOL_ASK_REQUEST_PREFIX: &str = "tool-ask:";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingToolQuestion {
    call_id: String,
    request_id: String,
    questions: Vec<RuntimeQuestionItem>,
}

/// Output from [`AcpProtocol::parse_frame`].
#[derive(Debug, Default)]
pub struct AcpParseOutput {
    pub events: Vec<StructuredEvent>,
    pub outbound_frames: Vec<Value>,
    /// When a Portfolio Manager prompt is emitted in `outbound_frames`, the
    /// `(session_id, tab_id)` that must still be authorized before writing `session/prompt`.
    pub portfolio_guard_target: Option<(String, String)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum OpenAttempt {
    Resume,
    Load,
    New,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct QueuedPrompt {
    text: String,
    images: Vec<PromptImage>,
    #[serde(default)]
    portfolio_manager_target: Option<(String, String)>,
}

/// Serializable state snapshot of [`AcpProtocol`] carried across `exec()` handover.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpProtocolSnapshot {
    pub session_key: String,
    pub session_id: Option<String>,
    pub next_id: u64,
    pub pending_init_id: Option<u64>,
    pub pending_auth_id: Option<u64>,
    pending_open_id: Option<(u64, OpenAttempt)>,
    pub pending_config_ids: VecDeque<u64>,
    pub pending_prompt_id: Option<u64>,
    in_flight_prompts: VecDeque<(u64, QueuedPrompt)>,
    queued_prompts: VecDeque<QueuedPrompt>,
    pub pending_requests: HashMap<String, (Value, DialectRequest)>,
    pending_tool_question: Option<PendingToolQuestion>,
    pub ask_tool_call_ids: HashSet<String>,
    pub cancel_retry_attempted: bool,
    pub session_rebuild_attempted: bool,
    pub suppress_cancelled_turn_end: bool,
    pub initialized: bool,
    pub session_opened: bool,
    pub init_result: Value,
    pub supports_load_session: bool,
    pub supports_resume_session: bool,
    pub supports_additional_directories: bool,
    pub supports_image_prompt: bool,
    pub advertised_modes: Vec<String>,
    pub active_native_mode: Option<String>,
    pub model_config_id: String,
    pub thinking_config_id: String,
    pub discovered_models: Vec<DiscoveredModel>,
    pub last_assistant_text: String,
    pub last_usage_flushed_text: Option<String>,
    pub text_block_seq: u64,
    pub active_text_block_id: Option<String>,
    pub committed_assistant_text_in_turn: bool,
    pub had_tool_call_in_turn: bool,
    pub turn_usage: Option<StructuredUsage>,
}

/// Pure JSON-RPC 2.0 ACP v1/v2 protocol machine.
pub struct AcpProtocol {
    session_key: String,
    config: StructuredSessionConfig,
    dialect: Arc<dyn AcpDialect>,
    session_id: Option<String>,
    next_id: u64,
    pending_init_id: Option<u64>,
    pending_auth_id: Option<u64>,
    pending_open_id: Option<(u64, OpenAttempt)>,
    pending_config_ids: VecDeque<u64>,
    pending_prompt_id: Option<u64>,
    in_flight_prompts: VecDeque<(u64, QueuedPrompt)>,
    queued_prompts: VecDeque<QueuedPrompt>,
    /// By the app's ids, each with the agent's own.
    pending_requests: HashMap<String, (Value, DialectRequest)>,
    /// Not handed over: after that the agent counts on, and what is open keeps its id.
    pub(super) ask_ids: crate::harness::ask_ids::AskIds,
    pending_tool_question: Option<PendingToolQuestion>,
    ask_tool_call_ids: HashSet<String>,
    cancel_retry_attempted: bool,
    session_rebuild_attempted: bool,
    suppress_cancelled_turn_end: bool,
    initialized: bool,
    session_opened: bool,
    init_result: Value,
    supports_load_session: bool,
    supports_resume_session: bool,
    supports_additional_directories: bool,
    supports_image_prompt: bool,
    advertised_modes: Vec<String>,
    active_native_mode: Option<String>,
    model_config_id: String,
    thinking_config_id: String,
    discovered_models: Vec<DiscoveredModel>,
    last_assistant_text: String,
    last_usage_flushed_text: Option<String>,
    text_block_seq: u64,
    active_text_block_id: Option<String>,
    committed_assistant_text_in_turn: bool,
    had_tool_call_in_turn: bool,
    turn_usage: Option<StructuredUsage>,
}

impl AcpProtocol {
    pub fn new(config: &StructuredSessionConfig) -> Self {
        let dialect = dialect_for(&config.provider);
        Self {
            session_key: format!("{}:{}", config.session_id, config.tab_id),
            config: config.clone(),
            dialect,
            session_id: config.provider_session_id.clone(),
            next_id: 1,
            pending_init_id: None,
            pending_auth_id: None,
            pending_open_id: None,
            pending_config_ids: VecDeque::new(),
            pending_prompt_id: None,
            in_flight_prompts: VecDeque::new(),
            queued_prompts: VecDeque::new(),
            pending_requests: HashMap::new(),
            ask_ids: crate::harness::ask_ids::AskIds::fresh(),
            pending_tool_question: None,
            ask_tool_call_ids: HashSet::new(),
            cancel_retry_attempted: false,
            session_rebuild_attempted: false,
            suppress_cancelled_turn_end: false,
            initialized: false,
            session_opened: false,
            init_result: Value::Null,
            supports_load_session: false,
            supports_resume_session: false,
            supports_additional_directories: false,
            supports_image_prompt: false,
            advertised_modes: Vec::new(),
            active_native_mode: None,
            model_config_id: "model".to_string(),
            thinking_config_id: "thinking_level".to_string(),
            discovered_models: Vec::new(),
            last_assistant_text: String::new(),
            last_usage_flushed_text: None,
            text_block_seq: 0,
            active_text_block_id: None,
            committed_assistant_text_in_turn: false,
            had_tool_call_in_turn: false,
            turn_usage: None,
        }
    }

    /// Export protocol state for in-place runtime handover.
    pub fn snapshot(&self) -> AcpProtocolSnapshot {
        AcpProtocolSnapshot {
            session_key: self.session_key.clone(),
            session_id: self.session_id.clone(),
            next_id: self.next_id,
            pending_init_id: self.pending_init_id,
            pending_auth_id: self.pending_auth_id,
            pending_open_id: self.pending_open_id,
            pending_config_ids: self.pending_config_ids.clone(),
            pending_prompt_id: self.pending_prompt_id,
            in_flight_prompts: self.in_flight_prompts.clone(),
            queued_prompts: self.queued_prompts.clone(),
            pending_requests: self.pending_requests.clone(),
            pending_tool_question: self.pending_tool_question.clone(),
            ask_tool_call_ids: self.ask_tool_call_ids.clone(),
            cancel_retry_attempted: self.cancel_retry_attempted,
            session_rebuild_attempted: self.session_rebuild_attempted,
            suppress_cancelled_turn_end: self.suppress_cancelled_turn_end,
            initialized: self.initialized,
            session_opened: self.session_opened,
            init_result: self.init_result.clone(),
            supports_load_session: self.supports_load_session,
            supports_resume_session: self.supports_resume_session,
            supports_additional_directories: self.supports_additional_directories,
            supports_image_prompt: self.supports_image_prompt,
            advertised_modes: self.advertised_modes.clone(),
            active_native_mode: self.active_native_mode.clone(),
            model_config_id: self.model_config_id.clone(),
            thinking_config_id: self.thinking_config_id.clone(),
            discovered_models: self.discovered_models.clone(),
            last_assistant_text: self.last_assistant_text.clone(),
            last_usage_flushed_text: self.last_usage_flushed_text.clone(),
            text_block_seq: self.text_block_seq,
            active_text_block_id: self.active_text_block_id.clone(),
            committed_assistant_text_in_turn: self.committed_assistant_text_in_turn,
            had_tool_call_in_turn: self.had_tool_call_in_turn,
            turn_usage: self.turn_usage.clone(),
        }
    }

    /// Restore protocol state from a handover snapshot.
    pub fn from_snapshot(
        config: &StructuredSessionConfig,
        snap: AcpProtocolSnapshot,
    ) -> Self {
        let dialect = dialect_for(&config.provider);
        Self {
            session_key: snap.session_key,
            config: config.clone(),
            dialect,
            session_id: snap.session_id,
            next_id: snap.next_id,
            pending_init_id: snap.pending_init_id,
            pending_auth_id: snap.pending_auth_id,
            pending_open_id: snap.pending_open_id,
            pending_config_ids: snap.pending_config_ids,
            pending_prompt_id: snap.pending_prompt_id,
            in_flight_prompts: snap.in_flight_prompts,
            queued_prompts: snap.queued_prompts,
            pending_requests: snap.pending_requests,
            ask_ids: crate::harness::ask_ids::AskIds::fresh(),
            pending_tool_question: snap.pending_tool_question,
            ask_tool_call_ids: snap.ask_tool_call_ids,
            cancel_retry_attempted: snap.cancel_retry_attempted,
            session_rebuild_attempted: snap.session_rebuild_attempted,
            suppress_cancelled_turn_end: snap.suppress_cancelled_turn_end,
            initialized: snap.initialized,
            session_opened: snap.session_opened,
            init_result: snap.init_result,
            supports_load_session: snap.supports_load_session,
            supports_resume_session: snap.supports_resume_session,
            supports_additional_directories: snap.supports_additional_directories,
            supports_image_prompt: snap.supports_image_prompt,
            advertised_modes: snap.advertised_modes,
            active_native_mode: snap.active_native_mode,
            model_config_id: snap.model_config_id,
            thinking_config_id: snap.thinking_config_id,
            discovered_models: snap.discovered_models,
            last_assistant_text: snap.last_assistant_text,
            last_usage_flushed_text: snap.last_usage_flushed_text,
            text_block_seq: snap.text_block_seq,
            active_text_block_id: snap.active_text_block_id,
            committed_assistant_text_in_turn: snap.committed_assistant_text_in_turn,
            had_tool_call_in_turn: snap.had_tool_call_in_turn,
            turn_usage: snap.turn_usage,
        }
    }

    fn ensure_text_block_id(&mut self) -> String {
        if let Some(id) = &self.active_text_block_id {
            return id.clone();
        }
        self.text_block_seq += 1;
        let id = format!("acp-m{}", self.text_block_seq);
        self.active_text_block_id = Some(id.clone());
        id
    }

    fn reset_turn_text_state(&mut self) {
        self.last_assistant_text.clear();
        self.last_usage_flushed_text = None;
        self.active_text_block_id = None;
        self.committed_assistant_text_in_turn = false;
        self.had_tool_call_in_turn = false;
        self.ask_tool_call_ids.clear();
    }

    fn clear_pending_tool_question(&mut self, reason: &str, out: &mut AcpParseOutput) {
        if let Some(q) = self.pending_tool_question.take() {
            out.events.push(StructuredEvent::RuntimeRequestResolved {
                request_id: q.request_id,
                reason: Some(reason.to_string()),
            });
        }
    }

    /// Surface a synthetic interactive question card when an ACP server (such as
    /// `agy acp 1.5.x`) pauses an `ask_question` tool in `status: "pending"`
    /// without sending an `elicitation/create` or `session/request_permission`
    /// request.
    fn maybe_surface_pending_tool_question(
        &mut self,
        call_id: &str,
        update: &Value,
        now_ms: u64,
        out: &mut AcpParseOutput,
    ) {
        if !self.pending_requests.is_empty()
            || self
                .pending_tool_question
                .as_ref()
                .is_some_and(|q| q.call_id == call_id)
        {
            return;
        }
        let known_ask_call = self.ask_tool_call_ids.contains(call_id);
        let Some((title, questions)) = parse_tool_ask_questions(update, known_ask_call) else {
            return;
        };
        // Resolve any earlier synthetic card before replacing it so no stale
        // entry is stranded in the session's pending map.
        self.clear_pending_tool_question("Superseded", out);
        self.flush_pending_assistant_text(out);
        let request_id = format!("{TOOL_ASK_REQUEST_PREFIX}{call_id}");
        let dialect_req = DialectRequest::Questions {
            title,
            questions: questions.clone(),
            interaction_option_ids: Vec::new(),
            is_elicitation_form: false,
            folded_other_fields: Vec::new(),
        };
        let mut runtime_req = build_runtime_request(
            request_id.clone(),
            self.session_key.clone(),
            self.session_id
                .clone()
                .unwrap_or_else(|| self.session_key.clone()),
            &dialect_req,
            now_ms,
        );
        runtime_req.tool_use_id = Some(call_id.to_string());
        self.pending_tool_question = Some(PendingToolQuestion {
            call_id: call_id.to_string(),
            request_id,
            questions,
        });
        out.events.push(StructuredEvent::RuntimeRequest {
            request: runtime_req,
        });
    }

    /// Cancel an active turn paused on a synthetic `ask_question` and enqueue a
    /// follow-up prompt so it is delivered immediately once the server
    /// acknowledges the cancel (or immediately if idle).
    fn cancel_paused_turn_and_queue(
        &mut self,
        prompt: Option<QueuedPrompt>,
        front: bool,
        out: &mut AcpParseOutput,
    ) {
        let cancel_sent = if let Some(cancel) = self.build_cancel() {
            out.outbound_frames.push(cancel);
            true
        } else {
            false
        };
        if let Some(p) = prompt {
            if front {
                self.queued_prompts.push_front(p);
            } else {
                self.queued_prompts.push_back(p);
            }
            if cancel_sent && !self.in_flight_prompts.is_empty() {
                self.suppress_cancelled_turn_end = true;
            } else {
                self.flush_queued_prompt(out);
            }
        }
    }

    /// Clear a lost/expired provider session and open a fresh `session/new` once to
    /// automatically retry `prompt`. Returns `true` when the rebuild was initiated.
    fn try_rebuild_session_for_prompt(
        &mut self,
        prompt: QueuedPrompt,
        out: &mut AcpParseOutput,
    ) -> bool {
        if self.session_rebuild_attempted || !self.initialized || self.pending_open_id.is_some() {
            return false;
        }
        self.session_id = None;
        self.session_opened = false;
        self.pending_config_ids.clear();
        self.session_rebuild_attempted = true;
        self.reset_turn_text_state();
        self.queued_prompts.push_front(prompt);
        out.outbound_frames
            .push(self.build_open_attempt(OpenAttempt::New, None));
        true
    }

    /// Commit any accumulated mid-turn assistant narration as a persisted
    /// `AssistantMessage` before emitting an interleaving tool call or ask so
    /// pre-tool updates stay chronologically separated from post-tool replies.
    fn flush_pending_assistant_text(&mut self, out: &mut AcpParseOutput) -> bool {
        self.flush_assistant_text_inner(out, false)
    }

    /// Commit completed model-step assistant text on `usage_update` (for
    /// dialects like Antigravity whose background tasks can hold
    /// `session/prompt` open after the reply finishes) while keeping the text
    /// available for `TurnCompleted.final_text` if no further tool or text
    /// follows in this turn.
    fn flush_pending_assistant_text_for_usage(&mut self, out: &mut AcpParseOutput) -> bool {
        self.flush_assistant_text_inner(out, true)
    }

    fn flush_assistant_text_inner(&mut self, out: &mut AcpParseOutput, keep_for_final: bool) -> bool {
        if !keep_for_final {
            self.last_usage_flushed_text = None;
        }
        let text = std::mem::take(&mut self.last_assistant_text);
        if text.trim().is_empty() {
            return false;
        }
        let block_id = self.active_text_block_id.take();
        self.committed_assistant_text_in_turn = true;
        if keep_for_final {
            self.last_usage_flushed_text = Some(text.clone());
        }
        out.events
            .push(StructuredEvent::AssistantMessage { text, block_id });
        true
    }

    pub fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
    }

    /// True once `initialize` and `session/new` (or resume/load) completed and
    /// at least one `session/prompt` request is actively in flight.
    pub fn has_confirmed_turn(&self) -> bool {
        self.initialized
            && self.session_opened
            && (self.pending_prompt_id.is_some() || !self.in_flight_prompts.is_empty())
    }

    /// ACP ends a turn only by answering its `session/prompt`. What the agent
    /// does with none in flight, as when a background worker reports back, has
    /// no end of its own.
    pub fn owes_no_turn_end(&self) -> bool {
        self.initialized
            && self.session_opened
            && self.pending_prompt_id.is_none()
            && self.in_flight_prompts.is_empty()
            && self.queued_prompts.is_empty()
            && self.pending_requests.is_empty()
            && self.pending_tool_question.is_none()
    }

    pub fn discovered_models(&self) -> &[DiscoveredModel] {
        &self.discovered_models
    }

    pub fn dialect(&self) -> &Arc<dyn AcpDialect> {
        &self.dialect
    }

    pub fn permission_mode(&self) -> Option<&str> {
        self.config.permission_mode.as_deref()
    }

    /// Update the active permission mode live without restarting the child.
    ///
    /// Immediately updates `config.permission_mode` so inbound
    /// `session/request_permission` checks reflect the new policy right away,
    /// and returns a `session/set_mode` JSON-RPC request if the session is
    /// already open and the dialect maps this mode to a different native ACP mode.
    pub fn set_permission_mode(&mut self, mode: &str) -> Option<Value> {
        self.config.permission_mode = Some(mode.to_string());
        if !self.session_opened || self.session_id.is_none() || mode.trim().is_empty() {
            return None;
        }
        let native_mode = self
            .dialect
            .map_permission_mode(mode, &self.advertised_modes)?;
        if self.active_native_mode.as_deref() == Some(native_mode.as_str()) {
            return None;
        }
        self.active_native_mode = Some(native_mode.clone());
        self.build_set_mode(&native_mode)
    }

    /// Update the active model live without restarting the child.
    ///
    /// Updates `config.model` so future session opens/rebuilds carry it, and
    /// returns a `session/set_config_option` JSON-RPC request if the session is
    /// already open and `model` is a concrete model ID.
    pub fn set_model(&mut self, model: &str) -> Option<Value> {
        let trimmed = model.trim();
        if trimmed.is_empty() || trimmed == "default" {
            self.config.model = None;
            return None;
        }
        self.config.model = Some(trimmed.to_string());
        if !self.session_opened || self.session_id.is_none() {
            return None;
        }
        let config_id = self.model_config_id.clone();
        self.build_set_config_option(&config_id, trimmed)
    }

    /// Update the active reasoning effort / thinking level live without
    /// restarting the child.
    ///
    /// Updates `config.effort` so future session opens/rebuilds carry it, and
    /// returns a `session/set_config_option` JSON-RPC request if the session is
    /// already open and `effort` is a non-empty level.
    pub fn set_effort(&mut self, effort: Option<&str>) -> Option<Value> {
        let trimmed = effort.map(str::trim).filter(|e| !e.is_empty());
        self.config.effort = trimmed.map(str::to_owned);
        let value = trimmed?;
        if !self.session_opened || self.session_id.is_none() {
            return None;
        }
        let config_id = self.thinking_config_id.clone();
        self.build_set_config_option(&config_id, value)
    }

    fn update_config_option_ids(&mut self, cfg_opts: &[Value]) {
        if let Some(id) = cfg_opts
            .iter()
            .find(|o| o["category"].as_str() == Some("model"))
            .and_then(|o| o["id"].as_str())
            .filter(|s| !s.is_empty())
        {
            self.model_config_id = id.to_string();
        }
        if let Some(id) = cfg_opts
            .iter()
            .find(|o| o["category"].as_str() == Some("thought_level"))
            .and_then(|o| o["id"].as_str())
            .filter(|s| !s.is_empty())
        {
            self.thinking_config_id = id.to_string();
        }
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    /// Build the ACP `initialize` handshake request.
    pub fn build_initialize(&mut self) -> Value {
        let id = self.alloc_id();
        self.pending_init_id = Some(id);
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": self.dialect.protocol_version(),
                "clientInfo": {
                    "name": "terminalx",
                    "title": "TerminalX",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "clientCapabilities": self.dialect.client_capabilities(),
            }
        })
    }

    fn build_authenticate(&mut self, method_id: &str) -> Value {
        let id = self.alloc_id();
        self.pending_auth_id = Some(id);
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "authenticate",
            "params": {
                "methodId": method_id,
            }
        })
    }

    /// Build `session/resume`, `session/load`, or `session/new` according to
    /// saved `session_id`, dialect preference, and agent capabilities.
    pub fn build_open_session(&mut self) -> Value {
        let spec = self.dialect.launch_spec();
        if let Some(sid) = self
            .session_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        {
            if spec.prefer_resume && self.supports_resume_session {
                return self.build_open_attempt(OpenAttempt::Resume, Some(&sid));
            }
            if self.supports_load_session {
                return self.build_open_attempt(OpenAttempt::Load, Some(&sid));
            }
        }
        self.build_open_attempt(OpenAttempt::New, None)
    }

    fn build_open_attempt(&mut self, attempt: OpenAttempt, sid: Option<&str>) -> Value {
        let id = self.alloc_id();
        self.pending_open_id = Some((id, attempt));
        self.session_opened = false;
        let cwd = self.config.cwd.to_string_lossy().into_owned();
        let meta = self.dialect.session_meta(&self.init_result, &self.config);
        let mut params = match (attempt, sid) {
            (OpenAttempt::Resume, Some(s)) => json!({
                "sessionId": s,
                "cwd": cwd,
                "mcpServers": self.config.mcp_servers,
            }),
            (OpenAttempt::Load, Some(s)) => json!({
                "sessionId": s,
                "cwd": cwd,
                "mcpServers": self.config.mcp_servers,
            }),
            _ => json!({
                "cwd": cwd,
                "mcpServers": self.config.mcp_servers,
            }),
        };
        if self.supports_additional_directories {
            if let Some(common_git_dir) = resolve_worktree_common_git_dir(&self.config.cwd) {
                params["additionalDirectories"] = json!([common_git_dir.to_string_lossy()]);
            }
        }
        if let Some(m) = meta {
            params["_meta"] = m;
        }
        let method = match attempt {
            OpenAttempt::Resume => "session/resume",
            OpenAttempt::Load => "session/load",
            OpenAttempt::New => "session/new",
        };
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        })
    }

    fn build_set_config_option(&mut self, config_id: &str, value: &str) -> Option<Value> {
        let sid = self.session_id.clone()?;
        let id = self.alloc_id();
        self.pending_config_ids.push_back(id);
        Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/set_config_option",
            "params": {
                "sessionId": sid,
                "configId": config_id,
                "value": value,
            }
        }))
    }

    fn build_set_mode(&mut self, mode_id: &str) -> Option<Value> {
        let sid = self.session_id.clone()?;
        let id = self.alloc_id();
        self.pending_config_ids.push_back(id);
        Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/set_mode",
            "params": {
                "sessionId": sid,
                "modeId": mode_id,
            }
        }))
    }

    /// Build a `session/prompt` request (or queue until handshake/config settles).
    /// When a prompt is already active and the dialect supports concurrent steering
    /// (e.g. `agy acp >= 1.5.0`), sends the concurrent `session/prompt` immediately
    /// unless a permission or question request is awaiting an answer.
    pub fn build_prompt(&mut self, prompt: &str) -> Option<Value> {
        self.build_prompt_with_images(prompt, &[])
    }

    /// Build a `session/prompt` request with optional image attachments.
    pub fn build_prompt_with_images(
        &mut self,
        prompt: &str,
        images: &[PromptImage],
    ) -> Option<Value> {
        self.build_prompt_output(prompt, images)
            .outbound_frames
            .into_iter()
            .next()
    }

    /// Full output variant of [`Self::build_prompt_with_images`] that also
    /// emits any structured events needed before sending (for example, flushing
    /// prior streamed assistant text before steering or resolving a synthetic
    /// pending `ask_question` tool by cancelling and re-prompting).
    pub fn build_prompt_output(
        &mut self,
        prompt: &str,
        images: &[PromptImage],
    ) -> AcpParseOutput {
        self.build_prompt_output_guarded(prompt, images, None)
    }

    /// Variant of [`Self::build_prompt_output`] that tags the prompt (whether
    /// sent immediately or queued behind handshake/config/pending requests)
    /// with a Portfolio Manager session id that must be re-verified right
    /// before writing `session/prompt` to stdin.
    pub fn build_prompt_output_guarded(
        &mut self,
        prompt: &str,
        images: &[PromptImage],
        portfolio_manager_target: Option<(String, String)>,
    ) -> AcpParseOutput {
        let mut out = AcpParseOutput::default();
        let queued = QueuedPrompt {
            text: prompt.to_string(),
            images: images.to_vec(),
            portfolio_manager_target,
        };
        if let Some(q) = self.pending_tool_question.take() {
            out.events.push(StructuredEvent::RuntimeRequestResolved {
                request_id: q.request_id,
                reason: Some("Answered in chat".into()),
            });
            self.cancel_paused_turn_and_queue(Some(queued), false, &mut out);
            return out;
        }
        if let Some(frame) = self.build_prompt_inner(queued, true, &mut out) {
            out.outbound_frames.push(frame);
        }
        out
    }

    fn build_prompt_inner(
        &mut self,
        prompt: QueuedPrompt,
        reset_cancel_retry: bool,
        out: &mut AcpParseOutput,
    ) -> Option<Value> {
        // Never send `session/prompt` before `initialize` -> `authenticate` ->
        // `session/resume` / `session/load` / `session/new` has actually opened
        // a live session on the ACP server (even when `session_id` is pre-seeded
        // with a saved `provider_session_id` for resumption).
        if !self.initialized
            || !self.session_opened
            || self.pending_init_id.is_some()
            || self.pending_auth_id.is_some()
            || self.pending_open_id.is_some()
        {
            self.queued_prompts.push_back(prompt);
            if self.initialized
                && self.pending_init_id.is_none()
                && self.pending_auth_id.is_none()
                && self.pending_open_id.is_none()
                && !self.session_opened
            {
                if reset_cancel_retry {
                    self.cancel_retry_attempted = false;
                    self.session_rebuild_attempted = false;
                }
                return Some(self.build_open_session());
            }
            return None;
        }
        let Some(sid) = self.session_id.clone() else {
            self.queued_prompts.push_back(prompt);
            if reset_cancel_retry {
                self.cancel_retry_attempted = false;
                self.session_rebuild_attempted = false;
            }
            return Some(self.build_open_attempt(OpenAttempt::New, None));
        };
        if !self.pending_config_ids.is_empty() {
            self.queued_prompts.push_back(prompt);
            return None;
        }
        // ACP rejects concurrent `session/prompt` while waiting for a permission
        // or question answer, or while awaiting a cancel turn-end before retrying.
        if !self.pending_requests.is_empty()
            || self.pending_tool_question.is_some()
            || self.suppress_cancelled_turn_end
        {
            self.queued_prompts.push_back(prompt);
            return None;
        }
        if self.pending_prompt_id.is_some() && !self.dialect.launch_spec().prompt_steers {
            self.queued_prompts.push_back(prompt);
            return None;
        }
        let is_fresh_turn = self.in_flight_prompts.is_empty();
        if !is_fresh_turn {
            // Flush any buffered assistant text from the prior step before
            // steering so it stays cleanly separated from the steered reply.
            self.flush_pending_assistant_text(out);
        }
        let id = self.alloc_id();
        self.pending_prompt_id = Some(id);
        let blocks = build_acp_prompt_blocks(&prompt.text, &prompt.images, self.supports_image_prompt);
        out.portfolio_guard_target = prompt.portfolio_manager_target.clone();
        self.in_flight_prompts.push_back((id, prompt));
        if reset_cancel_retry {
            self.cancel_retry_attempted = false;
            self.session_rebuild_attempted = false;
        }
        if is_fresh_turn {
            self.reset_turn_text_state();
            self.turn_usage = None;
        }
        Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": sid,
                "prompt": blocks,
            }
        }))
    }

    /// Build a clean structured cancellation notification (`session/cancel`),
    /// also cancelling any pending permission/elicitation requests cleanly.
    pub fn build_cancel(&mut self) -> Option<Value> {
        let sid = self.session_id.as_deref()?;
        Some(json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": sid },
        }))
    }

    /// Build cancel replies for any open pending requests when cancelling a turn
    /// (required by Antigravity & Devin so the child does not stay blocked).
    pub fn drain_cancelled_requests(&mut self) -> Vec<Value> {
        self.pending_requests
            .drain()
            .map(|(_, (wire_id, req))| {
                encode_request_response(
                    wire_id,
                    &req,
                    &RuntimeRequestResolution::Deny {
                        message: Some("Cancelled by user".into()),
                    },
                )
            })
            .collect()
    }

    /// Full output variant of cancelling the active turn: denies any wire
    /// requests, clears any synthetic pending `ask_question` state and queued
    /// retries, and emits `session/cancel`.
    ///
    /// Note: emits no `StructuredEvent` because `SessionManager::interrupt` /
    /// `StructuredChatManager::cancel_turn` already drain pending UI/store
    /// requests while holding the tab mutex.
    pub fn cancel_turn_output(&mut self) -> AcpParseOutput {
        let mut out = AcpParseOutput::default();
        self.suppress_cancelled_turn_end = false;
        self.pending_tool_question = None;
        self.queued_prompts.clear();
        out.outbound_frames
            .extend(self.drain_cancelled_requests());
        if let Some(cancel) = self.build_cancel() {
            out.outbound_frames.push(cancel);
        }
        out
    }

    /// Build the JSON-RPC response for a pending approval, `interaction_*`
    /// question, or `elicitation/create` form.
    pub fn build_permission_response(
        &mut self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> Option<Value> {
        let (wire_id, req) = self.pending_requests.remove(request_id)?;
        Some(encode_request_response(wire_id, &req, resolution))
    }

    /// Full output variant of responding to a pending request.
    ///
    /// - For a synthetic `tool-ask:` question surfaced from an un-elicited
    ///   `ask_question` tool pause, cancels the deadlocked turn and (when the
    ///   user supplied answers/approval rather than dismissing or cancelling)
    ///   submits the formatted answer as the next `session/prompt`.
    /// - For a wire `session/request_permission` or `elicitation/create`
    ///   request, emits the JSON-RPC reply and flushes any queued prompt if no
    ///   turn is currently in flight.
    pub fn respond_request_output(
        &mut self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> AcpParseOutput {
        let mut out = AcpParseOutput::default();
        if self
            .pending_tool_question
            .as_ref()
            .is_some_and(|q| q.request_id == request_id)
        {
            if let Some(q) = self.pending_tool_question.take() {
                let prompt = format_tool_question_answer(&q.questions, resolution).map(|text| {
                    QueuedPrompt {
                        text,
                        images: Vec::new(),
                        portfolio_manager_target: None,
                    }
                });
                self.cancel_paused_turn_and_queue(prompt, true, &mut out);
            }
            return out;
        }
        if let Some(frame) = self.build_permission_response(request_id, resolution) {
            out.outbound_frames.push(frame);
            if self.pending_requests.is_empty() {
                self.flush_queued_prompt(&mut out);
            }
        }
        out
    }

    fn flush_queued_prompt(&mut self, out: &mut AcpParseOutput) {
        if self.session_opened
            && self.pending_open_id.is_none()
            && self.pending_config_ids.is_empty()
            && self.pending_prompt_id.is_none()
            && self.pending_requests.is_empty()
            && self.pending_tool_question.is_none()
            && !self.suppress_cancelled_turn_end
        {
            if let Some(prompt) = self.queued_prompts.pop_front() {
                if let Some(frame) = self.build_prompt_inner(prompt, false, out) {
                    out.outbound_frames.push(frame);
                }
            }
        }
    }

    pub(crate) fn discard_in_flight_prompt(&mut self, id: u64) {
        let _ = self.take_in_flight_prompt(id);
    }

    fn take_in_flight_prompt(&mut self, id: u64) -> Option<QueuedPrompt> {
        let pos = self.in_flight_prompts.iter().position(|(pid, _)| *pid == id)?;
        let (_, prompt) = self.in_flight_prompts.remove(pos)?;
        self.pending_prompt_id = self.in_flight_prompts.back().map(|(pid, _)| *pid);
        Some(prompt)
    }

    /// Parse one decoded JSON frame from stdout.
    pub fn parse_frame(&mut self, v: &Value, now_ms: u64) -> AcpParseOutput {
        let mut out = AcpParseOutput::default();

        // 1. JSON-RPC error responses
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let code = err["code"].as_i64().unwrap_or(-32603);
            let msg = err["message"]
                .as_str()
                .unwrap_or("ACP request failed")
                .to_string();
            let data = err.get("data");
            let id = v["id"].as_u64();

            // Fallback chain on `session/resume` -> `session/load` -> `session/new`
            if let Some((open_id, attempt)) = self.pending_open_id {
                if id == Some(open_id) {
                    self.pending_open_id = None;
                    match attempt {
                        OpenAttempt::Resume if self.supports_load_session => {
                            if let Some(sid) = self.session_id.clone() {
                                out.outbound_frames
                                    .push(self.build_open_attempt(OpenAttempt::Load, Some(&sid)));
                                return out;
                            }
                        }
                        OpenAttempt::Resume | OpenAttempt::Load => {
                            self.session_id = None;
                            out.outbound_frames
                                .push(self.build_open_attempt(OpenAttempt::New, None));
                            return out;
                        }
                        OpenAttempt::New => {}
                    }
                }
            }

            // Config option failures are non-fatal: continue flushing any queued prompt.
            if let Some(req_id) = id {
                if let Some(pos) = self.pending_config_ids.iter().position(|x| *x == req_id) {
                    self.pending_config_ids.remove(pos);
                    out.events.push(StructuredEvent::Status {
                        text: format!("Skipped unsupported provider option: {msg}"),
                    });
                    self.flush_queued_prompt(&mut out);
                    return out;
                }
            }

            let mut failed_prompt = id.and_then(|req_id| self.take_in_flight_prompt(req_id));
            if failed_prompt.is_none() && id.is_some() && id == self.pending_prompt_id {
                self.pending_prompt_id = None;
            }
            if id.is_some() && id == self.pending_auth_id {
                self.pending_auth_id = None;
            }

            // If an ACP server rejects `session/prompt` because an earlier turn is still
            // parked on an unanswered permission/question (e.g. a lapsed card or stale
            // remote state), cancel the stale prompt once and automatically retry.
            if looks_like_waiting_for_permission_error(&msg) && !self.cancel_retry_attempted {
                if let Some(prompt_text) = failed_prompt.take() {
                    self.cancel_retry_attempted = true;
                    self.queued_prompts.push_front(prompt_text);
                    out.outbound_frames
                        .extend(self.drain_cancelled_requests());
                    if let Some(cancel) = self.build_cancel() {
                        out.outbound_frames.push(cancel);
                    }
                    out.events.push(StructuredEvent::Status {
                        text: "Cancelled stale approval request and retrying prompt…".into(),
                    });
                    if self.in_flight_prompts.is_empty() {
                        self.flush_queued_prompt(&mut out);
                    } else {
                        self.suppress_cancelled_turn_end = true;
                    }
                    return out;
                }
            }

            // Check for poisoned / lost session (e.g. `Session not found:` or `Corrupted thought signature`).
            if self.dialect.classify_session_loss(code, &msg, data)
                == SessionLossDisposition::RebuildSession
            {
                if let Some(prompt_text) = failed_prompt.take() {
                    if self.try_rebuild_session_for_prompt(prompt_text, &mut out) {
                        log::info!("ACP session expired on provider; starting a fresh session and retrying");
                        return out;
                    }
                }
                self.session_id = None;
                self.session_opened = false;
                self.pending_config_ids.clear();
            }

            if self.in_flight_prompts.is_empty() {
                if self.suppress_cancelled_turn_end {
                    self.suppress_cancelled_turn_end = false;
                    self.clear_pending_tool_question("Cancelled", &mut out);
                    self.reset_turn_text_state();
                    self.flush_queued_prompt(&mut out);
                    return out;
                }
                self.clear_pending_tool_question("Turn failed", &mut out);
                self.reset_turn_text_state();
            }

            if code == -32000 || looks_like_auth_error(&msg) {
                out.events.push(StructuredEvent::AuthRequired {
                    provider: self.config.provider.as_str().to_string(),
                    message: msg,
                    retry_attempts: 1,
                });
            } else {
                out.events.push(StructuredEvent::TurnFailed {
                    turn_id: None,
                    message: msg,
                    recoverable: true,
                });
            }
            return out;
        }

        // 2. JSON-RPC result responses
        if let Some(id) = v["id"].as_u64() {
            if let Some(result) = v.get("result") {
                if v.get("method").is_none() {
                    if Some(id) == self.pending_init_id {
                        self.pending_init_id = None;
                        self.initialized = true;
                        self.init_result = result.clone();
                        self.supports_load_session = result["agentCapabilities"]["loadSession"]
                            .as_bool()
                            .unwrap_or(false);
                        self.supports_resume_session = result["agentCapabilities"]
                            ["sessionCapabilities"]["resume"]
                            .is_object()
                            || result["agentCapabilities"]["sessionCapabilities"]["resume"]
                                .as_bool()
                                .unwrap_or(false);
                        let add_dirs_camel = &result["agentCapabilities"]["sessionCapabilities"]
                            ["additionalDirectories"];
                        let add_dirs_snake = &result["agentCapabilities"]["session_capabilities"]
                            ["additionalDirectories"];
                        self.supports_additional_directories = add_dirs_camel.is_object()
                            || add_dirs_camel.as_bool().unwrap_or(false)
                            || add_dirs_snake.is_object()
                            || add_dirs_snake.as_bool().unwrap_or(false);
                        self.supports_image_prompt = result["agentCapabilities"]
                            ["promptCapabilities"]["image"]
                            .as_bool()
                            .or_else(|| {
                                result["agentCapabilities"]["prompt_capabilities"]["image"]
                                    .as_bool()
                            })
                            .unwrap_or(false);

                        if let Some(compat_warning) = self
                            .dialect
                            .check_version_compatibility(result["agentInfo"]["version"].as_str())
                        {
                            out.events.push(StructuredEvent::Status {
                                text: compat_warning,
                            });
                        }

                        let advertised_auth: Vec<String> = result["authMethods"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|m| m["id"].as_str().map(str::to_owned))
                            .collect();

                        if let Some(auth_id) =
                            self.dialect.select_auth_method(&advertised_auth, &self.config)
                        {
                            out.outbound_frames.push(self.build_authenticate(&auth_id));
                        } else {
                            out.outbound_frames.push(self.build_open_session());
                        }
                        return out;
                    }

                    if Some(id) == self.pending_auth_id {
                        self.pending_auth_id = None;
                        out.outbound_frames.push(self.build_open_session());
                        return out;
                    }

                    if let Some((open_id, _)) = self.pending_open_id {
                        if id == open_id {
                            self.pending_open_id = None;
                            self.session_opened = true;
                            if let Some(sid) = result["sessionId"].as_str() {
                                self.session_id = Some(sid.to_string());
                            }
                            self.advertised_modes = result["modes"]["availableModes"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(|m| m["id"].as_str().map(str::to_owned))
                                .collect();
                            self.active_native_mode = result["modes"]["currentModeId"]
                                .as_str()
                                .map(str::to_owned);

                            let models = self.dialect.extract_models(result);
                            let cfg_opts = result["configOptions"]
                                .as_array()
                                .map(Vec::as_slice)
                                .unwrap_or(&[]);
                            self.update_config_option_ids(cfg_opts);
                            let (thinking_levels, current_thinking) =
                                extract_thinking_config(cfg_opts);
                            let current_model = models
                                .iter()
                                .find(|m| m.is_default)
                                .map(|m| m.id.clone());
                            self.discovered_models = models.clone();

                            if !models.is_empty()
                                || !thinking_levels.is_empty()
                                || !self.advertised_modes.is_empty()
                            {
                                out.events.push(StructuredEvent::ConfigOptionsUpdated {
                                    models,
                                    current_model: current_model.clone(),
                                    thinking_levels,
                                    current_thinking,
                                    modes: self.advertised_modes.clone(),
                                });
                            }

                            out.events.push(StructuredEvent::TurnStarted {
                                turn_id: None,
                                provider_session_id: self.session_id.clone(),
                                model: self.config.model.clone().or(current_model),
                            });

                            // Apply desired model, effort/thinking level, and permission mode.
                            if let Some(model) = self
                                .config
                                .model
                                .clone()
                                .filter(|m| !m.trim().is_empty() && m != "default")
                            {
                                let model_id = self.model_config_id.clone();
                                if let Some(frame) = self.build_set_config_option(&model_id, &model) {
                                    out.outbound_frames.push(frame);
                                }
                            }
                            if let Some(effort) = self
                                .config
                                .effort
                                .clone()
                                .filter(|e| !e.trim().is_empty())
                            {
                                let thought_id = self.thinking_config_id.clone();
                                if let Some(frame) =
                                    self.build_set_config_option(&thought_id, &effort)
                                {
                                    out.outbound_frames.push(frame);
                                }
                            }
                            if let Some(desired_mode) = self
                                .config
                                .permission_mode
                                .clone()
                                .filter(|m| !m.trim().is_empty())
                            {
                                if let Some(native_mode) = self
                                    .dialect
                                    .map_permission_mode(&desired_mode, &self.advertised_modes)
                                {
                                    if self.active_native_mode.as_deref()
                                        != Some(native_mode.as_str())
                                    {
                                        self.active_native_mode = Some(native_mode.clone());
                                        if let Some(frame) = self.build_set_mode(&native_mode) {
                                            out.outbound_frames.push(frame);
                                        }
                                    }
                                }
                            }

                            self.flush_queued_prompt(&mut out);
                            return out;
                        }
                    }

                    if let Some(pos) = self.pending_config_ids.iter().position(|x| *x == id) {
                        self.pending_config_ids.remove(pos);
                        if result.get("configOptions").is_some() {
                            let models = self.dialect.extract_models(result);
                            let cfg_opts = result["configOptions"]
                                .as_array()
                                .map(Vec::as_slice)
                                .unwrap_or(&[]);
                            self.update_config_option_ids(cfg_opts);
                            let (thinking_levels, current_thinking) =
                                extract_thinking_config(cfg_opts);
                            let current_model = models
                                .iter()
                                .find(|m| m.is_default)
                                .map(|m| m.id.clone());
                            if !models.is_empty() {
                                self.discovered_models = models.clone();
                            }
                            out.events.push(StructuredEvent::ConfigOptionsUpdated {
                                models,
                                current_model,
                                thinking_levels,
                                current_thinking,
                                modes: self.advertised_modes.clone(),
                            });
                        }
                        self.flush_queued_prompt(&mut out);
                        return out;
                    }

                    let completed_prompt_payload = self.take_in_flight_prompt(id);
                    let completed_prompt = completed_prompt_payload.is_some()
                        || Some(id) == self.pending_prompt_id;
                    if completed_prompt {
                        if Some(id) == self.pending_prompt_id {
                            self.pending_prompt_id = None;
                        }
                        if !self.in_flight_prompts.is_empty() {
                            // Concurrent mid-turn steering acknowledgement: this `session/prompt`
                            // resolved while another prompt for the active turn is still in
                            // flight on the ACP server. Keep the turn open (Working) until the
                            // final in-flight prompt finishes.
                            return out;
                        }
                        if self.suppress_cancelled_turn_end && self.pending_prompt_id.is_none() {
                            self.suppress_cancelled_turn_end = false;
                            self.clear_pending_tool_question("Cancelled", &mut out);
                            self.reset_turn_text_state();
                            self.flush_queued_prompt(&mut out);
                            return out;
                        }
                        self.clear_pending_tool_question("Turn completed", &mut out);
                        self.cancel_retry_attempted = false;
                        let stop_reason = result["stopReason"].as_str().unwrap_or("end_turn");
                        if let Some(failure_msg) = self
                            .dialect
                            .detect_turn_failure_notice(&self.last_assistant_text, stop_reason)
                        {
                            let prefix_before_warning = strip_trailing_warning_line(&self.last_assistant_text);
                            let no_work_committed = !self.had_tool_call_in_turn
                                && !self.committed_assistant_text_in_turn
                                && prefix_before_warning.is_empty();
                            if no_work_committed
                                && self.dialect.classify_session_loss(0, &failure_msg, None)
                                    == SessionLossDisposition::RebuildSession
                            {
                                if let Some(prompt_text) = completed_prompt_payload {
                                    if self.try_rebuild_session_for_prompt(prompt_text, &mut out) {
                                        log::info!("ACP turn returned session-loss warning before work began; starting a fresh session and retrying");
                                        return out;
                                    }
                                }
                            }
                            if !prefix_before_warning.is_empty() {
                                let block_id = self.active_text_block_id.take();
                                out.events.push(StructuredEvent::AssistantMessage {
                                    text: prefix_before_warning,
                                    block_id,
                                });
                            }
                            if failure_msg.contains("Corrupted thought signature")
                                || failure_msg.contains("Failed to rebuild agent:")
                            {
                                self.session_id = None;
                            }
                            self.session_rebuild_attempted = false;
                            self.reset_turn_text_state();
                            out.events.push(StructuredEvent::TurnFailed {
                                turn_id: None,
                                message: failure_msg,
                                recoverable: true,
                            });
                        } else {
                            self.session_rebuild_attempted = false;
                            let status = if matches!(
                                stop_reason,
                                "cancelled" | "canceled" | "interrupted"
                            ) {
                                StructuredTurnStatus::Interrupted
                            } else {
                                StructuredTurnStatus::Completed
                            };
                            let fresh_final = {
                                let text = std::mem::take(&mut self.last_assistant_text);
                                (!text.trim().is_empty()).then_some(text)
                            };
                            let final_block_id = self.active_text_block_id.take();
                            let had_committed_text =
                                std::mem::take(&mut self.committed_assistant_text_in_turn);
                            let usage_flushed = self.last_usage_flushed_text.take();
                            self.had_tool_call_in_turn = false;
                            if had_committed_text {
                                if let Some(ref text) = fresh_final {
                                    out.events.push(StructuredEvent::AssistantMessage {
                                        text: text.clone(),
                                        block_id: final_block_id,
                                    });
                                }
                            }
                            let final_text = fresh_final.or(usage_flushed);
                            out.events.push(StructuredEvent::TurnCompleted {
                                turn_id: None,
                                status,
                                final_text,
                                usage: self.turn_usage.take(),
                            });
                        }
                        self.flush_queued_prompt(&mut out);
                        return out;
                    }
                }
            }
        }

        // 3. Notifications & provider-to-client requests
        let method = v["method"].as_str().unwrap_or("");
        let params = &v["params"];

        // Check dialect custom notification mapping first (e.g. antigravity/session/child_update).
        if v.get("id").is_none() {
            if let Some(mapped) = self.dialect.map_notification(method, params) {
                match mapped {
                    DialectNotification::Ignore => return out,
                    DialectNotification::Events(events) => {
                        out.events.extend(events);
                        return out;
                    }
                }
            }
        }

        match method {
            "session/update" => {
                let mut update = params["update"].clone();
                match update["sessionUpdate"].as_str().unwrap_or("") {
                    "agent_message_chunk" => {
                        if let Some(text) = update["content"]["text"]
                            .as_str()
                            .filter(|t| !t.is_empty())
                        {
                            if let Some(cause) = self.dialect.detect_retry_notice(text) {
                                out.events.push(StructuredEvent::RetryNotice { cause });
                            } else if self.dialect.is_standalone_failure_warning(text) {
                                // Buffer for `detect_turn_failure_notice` at `end_turn` without
                                // streaming raw `⚠ ...` warning text into the chat bubble.
                                if !self.in_flight_prompts.is_empty() {
                                    if !self.last_assistant_text.is_empty()
                                        && !self.last_assistant_text.ends_with('\n')
                                    {
                                        self.last_assistant_text.push('\n');
                                    }
                                    self.last_assistant_text.push_str(text);
                                }
                            } else {
                                let block_id = if !self.in_flight_prompts.is_empty() {
                                    self.last_assistant_text.push_str(text);
                                    Some(self.ensure_text_block_id())
                                } else {
                                    None
                                };
                                out.events.push(StructuredEvent::TokenDelta {
                                    text: text.to_string(),
                                    block_id,
                                });
                            }
                        }
                    }
                    "agent_thought_chunk" => {
                        if let Some(text) = update["content"]["text"]
                            .as_str()
                            .filter(|t| !t.is_empty())
                        {
                            out.events.push(StructuredEvent::ThinkingDelta {
                                text: text.to_string(),
                                block_id: None,
                            });
                        }
                    }
                    "tool_call" => {
                        self.dialect.normalize_tool_update(&mut update);
                        let call_id = update["toolCallId"].as_str().unwrap_or("").to_string();
                        let raw_input =
                            update.get("rawInput").cloned().unwrap_or_else(|| json!({}));
                        if !self.dialect.include_tool_call(&call_id, &raw_input) {
                            return out;
                        }
                        self.flush_pending_assistant_text(&mut out);
                        self.had_tool_call_in_turn = true;
                        let name = if update["kind"].as_str() == Some("execute") {
                            "execute".to_string()
                        } else {
                            update["title"]
                                .as_str()
                                .or_else(|| update["kind"].as_str())
                                .unwrap_or("Tool")
                                .to_string()
                        };
                        if is_ask_question_tool(&update) && !call_id.is_empty() {
                            self.ask_tool_call_ids.insert(call_id.clone());
                        }
                        out.events.push(StructuredEvent::ToolUse {
                            call_id: call_id.clone(),
                            name,
                            input: raw_input,
                            status: ToolCallStatus::Running,
                        });
                        if update["status"].as_str() == Some("pending") {
                            self.maybe_surface_pending_tool_question(
                                &call_id,
                                &update,
                                now_ms,
                                &mut out,
                            );
                        }
                    }
                    "tool_call_update" => {
                        self.dialect.normalize_tool_update(&mut update);
                        let call_id = update["toolCallId"].as_str().unwrap_or("").to_string();
                        let raw_input =
                            update.get("rawInput").cloned().unwrap_or_else(|| json!({}));
                        if !self.dialect.include_tool_call(&call_id, &raw_input) {
                            return out;
                        }
                        let status = update["status"].as_str().unwrap_or("");
                        if status == "pending" {
                            self.maybe_surface_pending_tool_question(
                                &call_id,
                                &update,
                                now_ms,
                                &mut out,
                            );
                        } else if matches!(status, "completed" | "failed" | "error") {
                            self.ask_tool_call_ids.remove(&call_id);
                            if self
                                .pending_tool_question
                                .as_ref()
                                .is_some_and(|q| q.call_id == call_id)
                            {
                                self.clear_pending_tool_question("Resolved", &mut out);
                            }
                            let exit_code = update["rawOutput"]["exitCode"]
                                .as_i64()
                                .and_then(|c| i32::try_from(c).ok());
                            let output = update["rawOutput"]["stdout"]
                                .as_str()
                                .or_else(|| update["rawOutput"].as_str())
                                .map(str::to_owned)
                                .unwrap_or_else(|| {
                                    update["content"]
                                        .as_array()
                                        .into_iter()
                                        .flatten()
                                        .filter_map(|c| c["content"]["text"].as_str())
                                        .collect::<Vec<_>>()
                                        .join("\n")
                                });
                            out.events.push(StructuredEvent::ToolResult {
                                call_id,
                                output,
                                is_error: status != "completed",
                                exit_code,
                            });
                        }
                    }
                    "plan" => {
                        let entries = update["entries"]
                            .as_array()
                            .or_else(|| update["steps"].as_array());
                        if let Some(entries) = entries {
                            let steps: Vec<Value> = entries
                                .iter()
                                .filter_map(|entry| {
                                    let title = entry["content"]
                                        .as_str()
                                        .or_else(|| entry["title"].as_str())
                                        .or_else(|| entry["step"].as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())?;
                                    let status = entry["status"].as_str().unwrap_or("pending");
                                    Some(json!({ "title": title, "status": status }))
                                })
                                .collect();
                            if !steps.is_empty() {
                                self.flush_pending_assistant_text(&mut out);
                                self.had_tool_call_in_turn = true;
                                let call_id = format!("acp-plan-{}", self.alloc_id());
                                out.events.push(StructuredEvent::ToolUse {
                                    call_id: call_id.clone(),
                                    name: "update_steps".to_string(),
                                    input: json!({ "steps": steps }),
                                    status: ToolCallStatus::Completed,
                                });
                                out.events.push(StructuredEvent::ToolResult {
                                    call_id,
                                    output: String::new(),
                                    is_error: false,
                                    exit_code: None,
                                });
                            }
                        }
                    }
                    "available_commands_update" => {
                        let commands: Vec<String> = update["availableCommands"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|c| c["name"].as_str().map(str::to_owned))
                            .collect();
                        if !commands.is_empty() {
                            out.events
                                .push(StructuredEvent::SlashCommandsUpdated { commands });
                        }
                    }
                    "config_option_update" => {
                        let models = self.dialect.extract_models(&update);
                        let cfg_opts = update["configOptions"]
                            .as_array()
                            .map(Vec::as_slice)
                            .unwrap_or(&[]);
                        self.update_config_option_ids(cfg_opts);
                        let (thinking_levels, current_thinking) = extract_thinking_config(cfg_opts);
                        let current_model =
                            models.iter().find(|m| m.is_default).map(|m| m.id.clone());
                        if !models.is_empty() {
                            self.discovered_models = models.clone();
                        }
                        out.events.push(StructuredEvent::ConfigOptionsUpdated {
                            models,
                            current_model,
                            thinking_levels,
                            current_thinking,
                            modes: self.advertised_modes.clone(),
                        });
                    }
                    "current_mode_update" => {
                        if let Some(mode_id) = update["currentModeId"].as_str() {
                            self.active_native_mode = Some(mode_id.to_string());
                        }
                    }
                    "usage_update" => {
                        let usage = StructuredUsage {
                            input_tokens: update["inputTokens"]
                                .as_u64()
                                .or_else(|| update["usage"]["inputTokens"].as_u64()),
                            output_tokens: update["outputTokens"]
                                .as_u64()
                                .or_else(|| update["usage"]["outputTokens"].as_u64()),
                            cache_read_tokens: update["cacheReadTokens"]
                                .as_u64()
                                .or_else(|| update["usage"]["cacheReadTokens"].as_u64()),
                            cache_write_tokens: update["cacheWriteTokens"]
                                .as_u64()
                                .or_else(|| update["usage"]["cacheWriteTokens"].as_u64()),
                            context_used: update["used"]
                                .as_u64()
                                .or_else(|| update["contextUsed"].as_u64()),
                            context_window: update["size"]
                                .as_u64()
                                .or_else(|| update["contextWindow"].as_u64()),
                            cost_usd: update["cost"]["amount"].as_f64(),
                        };
                        self.turn_usage = Some(usage);
                        if self.dialect.launch_spec().usage_ends_model_step
                            && !self.in_flight_prompts.is_empty()
                            && !self.last_assistant_text.trim().is_empty()
                            && self
                                .dialect
                                .detect_turn_failure_notice(&self.last_assistant_text, "end_turn")
                                .is_none()
                        {
                            self.flush_pending_assistant_text_for_usage(&mut out);
                        }
                    }
                    _ => {}
                }
            }
            "session/request_permission" | "elicitation/create" if v.get("id").is_some() => {
                let wire_id = v["id"].clone();
                let req_id = self.ask_ids.of(&wire_id);

                let dialect_req = match self.dialect.classify_request(method, params) {
                    Some(req) => req,
                    None if method == "elicitation/create" => {
                        // Never fall back to a permission Approval for an
                        // unparseable `elicitation/create` (which would
                        // auto-approve with a mismatched permission schema in
                        // bypass mode). Decline cleanly per MCP/ACP spec.
                        out.outbound_frames.push(json!({
                            "jsonrpc": "2.0",
                            "id": wire_id,
                            "result": { "action": "decline" },
                        }));
                        return out;
                    }
                    None => {
                        let options = params["options"].as_array().cloned().unwrap_or_default();
                        let tool_name = params["toolCall"]["title"]
                            .as_str()
                            .or_else(|| params["toolCall"]["kind"].as_str())
                            .unwrap_or("tool action")
                            .to_string();
                        DialectRequest::Approval {
                            title: format!("Allow {tool_name}?"),
                            tool_name,
                            tool_use_id: params["toolCall"]["toolCallId"].as_str().map(str::to_owned),
                            input: params["toolCall"]
                                .get("rawInput")
                                .cloned()
                                .unwrap_or_else(|| json!({})),
                            options,
                            allow_always_warning: None,
                        }
                    }
                };

                // Apply client-side auto-approval policy for non-question approvals.
                if matches!(dialect_req, DialectRequest::Approval { .. }) {
                    let desired_mode = self
                        .config
                        .permission_mode
                        .as_deref()
                        .unwrap_or("default");
                    match self
                        .dialect
                        .permission_auto_disposition(desired_mode, params)
                    {
                        PermissionDisposition::AllowOnce => {
                            out.outbound_frames.push(encode_request_response(
                                wire_id,
                                &dialect_req,
                                &RuntimeRequestResolution::AllowOnce,
                            ));
                            return out;
                        }
                        PermissionDisposition::AllowAlways => {
                            out.outbound_frames.push(encode_request_response(
                                wire_id,
                                &dialect_req,
                                &RuntimeRequestResolution::AllowSession,
                            ));
                            return out;
                        }
                        PermissionDisposition::Deny => {
                            out.outbound_frames.push(encode_request_response(
                                wire_id,
                                &dialect_req,
                                &RuntimeRequestResolution::Deny {
                                    message: Some("Denied by permission policy".into()),
                                },
                            ));
                            return out;
                        }
                        PermissionDisposition::Ask => {}
                    }
                }

                // A real wire elicitation/permission supersedes any synthetic
                // `tool-ask:` card we surfaced from `tool_call_update(pending)`.
                self.clear_pending_tool_question("Superseded", &mut out);
                self.flush_pending_assistant_text(&mut out);
                let runtime_req = build_runtime_request(
                    req_id.clone(),
                    self.session_key.clone(),
                    self.session_id
                        .clone()
                        .unwrap_or_else(|| self.session_key.clone()),
                    &dialect_req,
                    now_ms,
                );
                self.pending_requests.insert(req_id, (wire_id, dialect_req));
                out.events.push(StructuredEvent::RuntimeRequest {
                    request: runtime_req,
                });
            }
            m if v.get("id").is_some() && !m.is_empty() => {
                out.outbound_frames.push(json!({
                    "jsonrpc": "2.0",
                    "id": v["id"],
                    "error": {
                        "code": -32601,
                        "message": format!("Unsupported ACP client method: {m}"),
                    }
                }));
            }
            _ => {}
        }

        out
    }

    pub fn provider_kind(&self) -> &ProviderKind {
        &self.config.provider
    }
}

/// Format a user's resolution to a synthetic `tool-ask:` question as a clean
/// follow-up prompt sent after cancelling the paused `ask_question` tool.
/// Returns `None` when the user simply dismissed/cancelled with no message.
fn format_tool_question_answer(
    questions: &[RuntimeQuestionItem],
    resolution: &RuntimeRequestResolution,
) -> Option<String> {
    match resolution {
        RuntimeRequestResolution::Answers { answers } => {
            if questions.is_empty() {
                let mut pairs: Vec<(&String, &String)> = answers.iter().collect();
                pairs.sort_by_key(|(k, _)| *k);
                let body = pairs
                    .into_iter()
                    .filter(|(_, v)| !v.trim().is_empty())
                    .map(|(k, v)| format!("- {k}: {}", v.trim()))
                    .collect::<Vec<_>>()
                    .join("\n");
                return (!body.is_empty()).then(|| format!("Answers to your question:\n{body}"));
            }
            let mut lines = Vec::new();
            for q in questions {
                let answer = answers
                    .get(&q.id)
                    .or_else(|| answers.get(&q.prompt))
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("(no answer)");
                lines.push(format!("Q: {}\nA: {}", q.prompt, answer));
            }
            Some(format!(
                "Here are my answers to your question:\n\n{}",
                lines.join("\n\n")
            ))
        }
        RuntimeRequestResolution::AllowOnce | RuntimeRequestResolution::AllowSession => {
            Some("Proceed with your recommended option.".to_string())
        }
        // Any explicit cancel/dismiss/interrupt (`Deny`) only cancels the
        // paused `ask_question` turn and never submits a synthetic user prompt.
        RuntimeRequestResolution::Deny { .. } => None,
    }
}

fn looks_like_waiting_for_permission_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("waiting for a permission")
        || (lower.contains("permission or question") && lower.contains("session/cancel"))
}

/// If `cwd/.git` is a regular file containing `gitdir: <path>` pointing to a
/// linked worktree (`<repo>/.git/worktrees/<name>`), resolve and return the
/// canonical common `.git` directory (`<repo>/.git`) so ACP servers with
/// directory sandboxes can access git metadata outside the worktree root.
pub(crate) fn resolve_worktree_common_git_dir(cwd: &Path) -> Option<PathBuf> {
    let dot_git = cwd.join(".git");
    if !std::fs::metadata(&dot_git).ok()?.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let link = text
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let raw_gitdir = Path::new(link);
    let gitdir = if raw_gitdir.is_absolute() {
        raw_gitdir.to_path_buf()
    } else {
        cwd.join(raw_gitdir)
    };

    let candidate = std::fs::read_to_string(gitdir.join("commondir"))
        .ok()
        .and_then(|raw| {
            let trimmed = raw.trim();
            (!trimmed.is_empty()).then(|| {
                let p = Path::new(trimmed);
                if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    gitdir.join(p)
                }
            })
        })
        .or_else(|| {
            gitdir
                .parent()
                .filter(|parent| parent.file_name() == Some(OsStr::new("worktrees")))
                .and_then(Path::parent)
                .map(Path::to_path_buf)
        })?;

    let canonical = std::fs::canonicalize(&candidate).ok()?;
    canonical.is_dir().then_some(canonical)
}

/// Build ACP `session/prompt` content blocks from prompt text and optional images.
///
/// - When the ACP server advertises `promptCapabilities.image`, emits native
///   `{ "type": "image", "mimeType", "data" }` blocks and omits empty text blocks
///   so image-only prompts succeed without triggering `Empty prompt` errors.
/// - When the server does not advertise image support, appends the archived local
///   file paths as text so the agent can inspect them directly.
fn build_acp_prompt_blocks(
    prompt: &str,
    images: &[PromptImage],
    supports_image_prompt: bool,
) -> Vec<Value> {
    if images.is_empty() {
        return vec![json!({ "type": "text", "text": prompt })];
    }
    if supports_image_prompt {
        let mut blocks = Vec::with_capacity(images.len() + 1);
        if !prompt.trim().is_empty() {
            blocks.push(json!({ "type": "text", "text": prompt }));
        }
        for img in images {
            blocks.push(json!({
                "type": "image",
                "mimeType": img.media_type,
                "data": img.data,
            }));
        }
        return blocks;
    }
    let mut lines: Vec<String> = Vec::with_capacity(images.len() + 1);
    lines.push("Attached images:".to_string());
    for img in images {
        if let Some(path) = img.path.as_deref().filter(|p| !p.is_empty()) {
            lines.push(format!("- {path}"));
        } else {
            lines.push(format!("- [attached image ({})]", img.media_type));
        }
    }
    let block = lines.join("\n");
    let combined = if prompt.trim().is_empty() {
        block
    } else {
        format!("{prompt}\n\n{block}")
    };
    vec![json!({ "type": "text", "text": combined })]
}

/// When an ACP provider appends a trailing `⚠ ...` API error line to buffered
/// assistant text, return any legitimate narration that preceded it.
fn strip_trailing_warning_line(text: &str) -> String {
    let trimmed = text.trim_end();
    if let Some(last_nl) = trimmed.rfind('\n') {
        let last_line = trimmed[last_nl + 1..].trim();
        if last_line.starts_with('⚠') {
            return trimmed[..last_nl].trim_end().to_string();
        }
    }
    if let Some(pos) = trimmed.rfind('⚠') {
        if pos > 0 {
            return trimmed[..pos].trim_end().to_string();
        }
    }
    String::new()
}
