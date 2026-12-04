//! Structured ACP stdio driver for OpenCode, Gemini, Pi, and generic ACP
//! agents — with first-class Ollama local endpoint override (`OLLAMA_HOST` and
//! normalized OpenAI-compatible `OPENAI_BASE_URL` env injection).
//!
//! Portions adapted from MonoCode `provider/acp.rs` (MIT License) and Orca ACP
//! launch registry (MIT License).

use std::collections::HashMap;
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use serde_json::{json, Value};

use crate::structured_chat::provider::{
    looks_like_auth_error, OllamaOverrideConfig, ProviderCapabilities, ProviderKind, StdioChild,
    StructuredEvent, StructuredProvider, StructuredSessionConfig, StructuredTurnStatus,
    ToolCallStatus,
};
use crate::structured_chat::runtime_request::{
    ResponseCapability, RuntimeRequest, RuntimeRequestKind, RuntimeRequestResolution,
    RuntimeRequestStatus,
};

/// Normalize an Ollama host URL into an OpenAI-compatible `/v1` base URL.
pub fn normalize_ollama_openai_base_url(host: &str) -> String {
    let trimmed = host.trim().trim_end_matches('/');
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    if with_scheme.ends_with("/v1") {
        with_scheme
    } else {
        format!("{with_scheme}/v1")
    }
}

/// Apply local Ollama / OpenAI-compatible environment variables to a command.
pub fn apply_ollama_env(command: &mut Command, ollama: &OllamaOverrideConfig) {
    let host = ollama.host.trim();
    if host.is_empty() {
        return;
    }
    let openai_base = normalize_ollama_openai_base_url(host);
    let api_key = ollama
        .api_key
        .as_deref()
        .filter(|k| !k.trim().is_empty())
        .unwrap_or("ollama");

    command.env("OLLAMA_HOST", host);
    command.env("OLLAMA_API_BASE", host);
    command.env("OPENAI_BASE_URL", &openai_base);
    command.env("OPENAI_API_BASE", &openai_base);
    command.env("OPENAI_API_KEY", api_key);
    if let Some(model) = ollama.model.as_deref().filter(|m| !m.trim().is_empty()) {
        command.env("OLLAMA_MODEL", model);
    }
}

/// Build the structured stdio command for OpenCode, Gemini, Pi, or another ACP
/// agent, injecting Ollama overrides when configured.
pub fn build_acp_command(config: &StructuredSessionConfig) -> Command {
    let binary = config
        .binary
        .clone()
        .unwrap_or_else(|| config.provider.default_binary().into());
    let mut cmd = Command::new(binary);
    cmd.current_dir(&config.cwd);

    for arg in &config.extra_args {
        cmd.arg(arg);
    }

    match &config.provider {
        ProviderKind::Pi => {
            cmd.args(["--mode", "rpc"]);
            if let Some(model) = config.model.as_deref().filter(|m| !m.is_empty()) {
                cmd.args(["--model", model]);
            }
        }
        ProviderKind::Gemini => {
            cmd.arg("--experimental-acp");
            if let Some(model) = config.model.as_deref().filter(|m| !m.is_empty()) {
                cmd.args(["--model", model]);
            }
        }
        ProviderKind::OpenCode => {
            cmd.arg("acp");
            if let Some(model) = config.model.as_deref().filter(|m| !m.is_empty()) {
                cmd.args(["--model", model]);
            }
        }
        ProviderKind::Acp(_) => {
            cmd.arg("acp");
        }
        ProviderKind::Claude | ProviderKind::Codex => {
            cmd.arg("acp");
        }
    }

    for (k, v) in &config.env {
        cmd.env(k, v);
    }
    if let Some(ollama) = &config.ollama {
        apply_ollama_env(&mut cmd, ollama);
    }
    cmd
}

/// Output from [`AcpProtocol::parse_frame`].
#[derive(Debug, Default)]
pub struct AcpParseOutput {
    pub events: Vec<StructuredEvent>,
    pub outbound_frames: Vec<Value>,
}

/// Pure, unit-testable JSON-RPC 2.0 ACP (plus Pi NDJSON) protocol machine.
pub struct AcpProtocol {
    session_key: String,
    provider: ProviderKind,
    cwd: String,
    session_id: Option<String>,
    next_id: u64,
    pending_init_id: Option<u64>,
    pending_open_id: Option<u64>,
    pending_prompt_id: Option<u64>,
    queued_prompt: Option<String>,
    pending_permissions: HashMap<String, (Value, Vec<Value>)>,
    initialized: bool,
}

impl AcpProtocol {
    pub fn new(config: &StructuredSessionConfig) -> Self {
        Self {
            session_key: format!("{}:{}", config.session_id, config.tab_id),
            provider: config.provider.clone(),
            cwd: config.cwd.to_string_lossy().into_owned(),
            session_id: config.provider_session_id.clone(),
            next_id: 1,
            pending_init_id: None,
            pending_open_id: None,
            pending_prompt_id: None,
            queued_prompt: None,
            pending_permissions: HashMap::new(),
            initialized: false,
        }
    }

    pub fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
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
                "protocolVersion": 1,
                "clientInfo": {
                    "name": "terminalx",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false,
                }
            }
        })
    }

    /// Build `session/load` (if resuming) or `session/new`.
    pub fn build_open_session(&mut self) -> Value {
        let id = self.alloc_id();
        self.pending_open_id = Some(id);
        if let Some(sid) = self.session_id.as_deref().filter(|s| !s.is_empty()) {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/load",
                "params": {
                    "sessionId": sid,
                    "cwd": self.cwd,
                    "mcpServers": [],
                }
            })
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/new",
                "params": {
                    "cwd": self.cwd,
                    "mcpServers": [],
                }
            })
        }
    }

    /// Build a `session/prompt` request (or queue until handshake finishes).
    pub fn build_prompt(&mut self, prompt: &str) -> Option<Value> {
        if self.provider == ProviderKind::Pi {
            return Some(json!({
                "type": "prompt",
                "message": prompt,
            }));
        }
        let Some(sid) = self.session_id.clone() else {
            self.queued_prompt = Some(prompt.to_string());
            return None;
        };
        let id = self.alloc_id();
        self.pending_prompt_id = Some(id);
        Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": sid,
                "prompt": [{ "type": "text", "text": prompt }],
            }
        }))
    }

    /// Build a clean structured cancellation notification (`session/cancel` or
    /// Pi `abort`).
    pub fn build_cancel(&mut self) -> Option<Value> {
        if self.provider == ProviderKind::Pi {
            return Some(json!({ "type": "abort" }));
        }
        let sid = self.session_id.as_deref()?;
        Some(json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": sid },
        }))
    }

    /// Build the JSON-RPC response for a pending `session/request_permission`.
    pub fn build_permission_response(
        &mut self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> Option<Value> {
        let (wire_id, options) = self.pending_permissions.remove(request_id)?;
        let outcome = match resolution {
            RuntimeRequestResolution::AllowOnce => {
                let opt_id = find_option_id(&options, &["allow_once", "allow", "allow_always"]);
                match opt_id {
                    Some(id) => json!({ "outcome": "selected", "optionId": id }),
                    None => json!({ "outcome": "cancelled" }),
                }
            }
            RuntimeRequestResolution::AllowSession => {
                let opt_id = find_option_id(&options, &["allow_always", "allow_once", "allow"]);
                match opt_id {
                    Some(id) => json!({ "outcome": "selected", "optionId": id }),
                    None => json!({ "outcome": "cancelled" }),
                }
            }
            RuntimeRequestResolution::Deny { .. } | RuntimeRequestResolution::Answers { .. } => {
                if let Some(id) = find_option_id(&options, &["reject_once", "reject_always", "deny"])
                {
                    json!({ "outcome": "selected", "optionId": id })
                } else {
                    json!({ "outcome": "cancelled" })
                }
            }
        };
        Some(json!({
            "jsonrpc": "2.0",
            "id": wire_id,
            "result": { "outcome": outcome },
        }))
    }

    /// Parse one decoded JSON frame from stdout.
    pub fn parse_frame(&mut self, v: &Value, now_ms: u64) -> AcpParseOutput {
        if self.provider == ProviderKind::Pi && v.get("jsonrpc").is_none() {
            return self.parse_pi_frame(v, now_ms);
        }

        let mut out = AcpParseOutput::default();

        // 1. JSON-RPC error responses
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let msg = err["message"]
                .as_str()
                .unwrap_or("ACP request failed")
                .to_string();
            let id = v["id"].as_u64();
            if id.is_some() && id == self.pending_open_id && self.session_id.is_some() {
                // Failed to load previous ACP session; start a fresh session cleanly.
                self.session_id = None;
                out.outbound_frames.push(self.build_open_session());
                return out;
            }
            if looks_like_auth_error(&msg) {
                out.events.push(StructuredEvent::AuthRequired {
                    provider: self.provider.as_str().to_string(),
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
            if v.get("result").is_some() && v.get("method").is_none() {
                if Some(id) == self.pending_init_id {
                    self.pending_init_id = None;
                    self.initialized = true;
                    out.outbound_frames.push(self.build_open_session());
                    return out;
                }
                if Some(id) == self.pending_open_id {
                    self.pending_open_id = None;
                    if let Some(sid) = v["result"]["sessionId"].as_str() {
                        self.session_id = Some(sid.to_string());
                    }
                    out.events.push(StructuredEvent::TurnStarted {
                        turn_id: None,
                        provider_session_id: self.session_id.clone(),
                        model: None,
                    });
                    if let Some(prompt) = self.queued_prompt.take() {
                        if let Some(frame) = self.build_prompt(&prompt) {
                            out.outbound_frames.push(frame);
                        }
                    }
                    return out;
                }
                if Some(id) == self.pending_prompt_id {
                    self.pending_prompt_id = None;
                    let stop_reason = v["result"]["stopReason"].as_str().unwrap_or("end_turn");
                    let status = if matches!(stop_reason, "cancelled" | "canceled" | "interrupted")
                    {
                        StructuredTurnStatus::Interrupted
                    } else {
                        StructuredTurnStatus::Completed
                    };
                    out.events.push(StructuredEvent::TurnCompleted {
                        turn_id: None,
                        status,
                        final_text: None,
                        usage: None,
                    });
                    return out;
                }
            }
        }

        // 3. Notifications and provider-to-client requests
        let method = v["method"].as_str().unwrap_or("");
        let params = &v["params"];
        match method {
            "session/update" => {
                let update = &params["update"];
                match update["sessionUpdate"].as_str().unwrap_or("") {
                    "agent_message_chunk" => {
                        if let Some(text) = update["content"]["text"]
                            .as_str()
                            .filter(|t| !t.is_empty())
                        {
                            out.events.push(StructuredEvent::TokenDelta {
                                text: text.to_string(),
                                block_id: None,
                            });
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
                        let call_id = update["toolCallId"].as_str().unwrap_or("").to_string();
                        let name = update["title"]
                            .as_str()
                            .or_else(|| update["kind"].as_str())
                            .unwrap_or("Tool")
                            .to_string();
                        out.events.push(StructuredEvent::ToolUse {
                            call_id,
                            name,
                            input: update.get("rawInput").cloned().unwrap_or_else(|| json!({})),
                            status: ToolCallStatus::Running,
                        });
                    }
                    "tool_call_update" => {
                        let call_id = update["toolCallId"].as_str().unwrap_or("").to_string();
                        let status = update["status"].as_str().unwrap_or("");
                        if matches!(status, "completed" | "failed" | "error") {
                            let output = update["rawOutput"]
                                .as_str()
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
                                exit_code: None,
                            });
                        }
                    }
                    _ => {}
                }
            }
            "session/request_permission" if v.get("id").is_some() => {
                let wire_id = v["id"].clone();
                let req_id = wire_id
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| wire_id.to_string());
                let options = params["options"].as_array().cloned().unwrap_or_default();
                let tool_title = params["toolCall"]["title"]
                    .as_str()
                    .unwrap_or("tool action")
                    .to_string();
                let can_session =
                    find_option_id(&options, &["allow_always"]).is_some();
                self.pending_permissions
                    .insert(req_id.clone(), (wire_id, options));
                out.events.push(StructuredEvent::RuntimeRequest {
                    request: RuntimeRequest {
                        request_id: req_id,
                        session_key: self.session_key.clone(),
                        kind: RuntimeRequestKind::Approval,
                        status: RuntimeRequestStatus::Pending,
                        capability: ResponseCapability::Live {
                            provider_session_id: self
                                .session_id
                                .clone()
                                .unwrap_or_else(|| self.session_key.clone()),
                        },
                        title: format!("Allow {tool_title}?"),
                        tool_name: Some(tool_title),
                        tool_use_id: params["toolCall"]["toolCallId"].as_str().map(str::to_owned),
                        input: params["toolCall"]
                            .get("rawInput")
                            .cloned()
                            .unwrap_or_else(|| json!({})),
                        questions: Vec::new(),
                        can_allow_session: can_session,
                        created_at_ms: now_ms,
                        resolved_at_ms: None,
                        cancel_reason: None,
                    },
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

    fn parse_pi_frame(&mut self, v: &Value, _now_ms: u64) -> AcpParseOutput {
        let mut out = AcpParseOutput::default();
        match v["type"].as_str().unwrap_or("") {
            "agent_start" => {
                out.events.push(StructuredEvent::TurnStarted {
                    turn_id: None,
                    provider_session_id: self.session_id.clone(),
                    model: None,
                });
            }
            "message_update" => {
                let ev = &v["assistantMessageEvent"];
                match ev["type"].as_str().unwrap_or("") {
                    "text_delta" => {
                        if let Some(delta) = ev["delta"].as_str().filter(|s| !s.is_empty()) {
                            out.events.push(StructuredEvent::TokenDelta {
                                text: delta.to_string(),
                                block_id: None,
                            });
                        }
                    }
                    "thinking_delta" => {
                        if let Some(delta) = ev["delta"].as_str().filter(|s| !s.is_empty()) {
                            out.events.push(StructuredEvent::ThinkingDelta {
                                text: delta.to_string(),
                                block_id: None,
                            });
                        }
                    }
                    _ => {}
                }
            }
            "tool_execution_start" => {
                out.events.push(StructuredEvent::ToolUse {
                    call_id: v["toolCallId"].as_str().unwrap_or("").to_string(),
                    name: v["toolName"].as_str().unwrap_or("Tool").to_string(),
                    input: v.get("args").cloned().unwrap_or_else(|| json!({})),
                    status: ToolCallStatus::Running,
                });
            }
            "tool_execution_end" => {
                out.events.push(StructuredEvent::ToolResult {
                    call_id: v["toolCallId"].as_str().unwrap_or("").to_string(),
                    output: v["result"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| v["result"].to_string()),
                    is_error: v["isError"] == true,
                    exit_code: None,
                });
            }
            "agent_end" => {
                out.events.push(StructuredEvent::TurnCompleted {
                    turn_id: None,
                    status: StructuredTurnStatus::Completed,
                    final_text: None,
                    usage: None,
                });
            }
            _ => {}
        }
        out
    }
}

fn find_option_id(options: &[Value], preferred_kinds: &[&str]) -> Option<String> {
    for kind in preferred_kinds {
        if let Some(id) = options
            .iter()
            .find(|o| o["kind"].as_str() == Some(*kind))
            .and_then(|o| o["optionId"].as_str())
        {
            return Some(id.to_string());
        }
    }
    None
}

/// Live ACP stdio driver implementing [`StructuredProvider`].
pub struct AcpStdioDriver {
    provider: ProviderKind,
    child: StdioChild,
    protocol: Arc<Mutex<AcpProtocol>>,
    alive: Arc<AtomicBool>,
}

impl AcpStdioDriver {
    pub fn spawn<F, E>(
        config: &StructuredSessionConfig,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let protocol = Arc::new(Mutex::new(AcpProtocol::new(config)));
        let alive = Arc::new(AtomicBool::new(true));
        let on_event = Arc::new(on_event);
        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));

        let mut cmd = build_acp_command(config);
        let proto_reader = Arc::clone(&protocol);
        let alive_exit = Arc::clone(&alive);
        let on_event_reader = Arc::clone(&on_event);
        let stdin_reader = Arc::clone(&stdin_slot);

        let child = StdioChild::spawn(
            &mut cmd,
            move |line| {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    return;
                };
                let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                let parsed = {
                    let mut p = proto_reader.lock().unwrap_or_else(|e| e.into_inner());
                    p.parse_frame(&value, now_ms)
                };
                if !parsed.outbound_frames.is_empty() {
                    if let Some(stdin) = stdin_reader
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        for frame in parsed.outbound_frames {
                            let _ = stdin.write_json(&frame);
                        }
                    }
                }
                for ev in parsed.events {
                    on_event_reader(ev);
                }
            },
            move |code, stderr| {
                alive_exit.store(false, Ordering::SeqCst);
                on_exit(code, stderr);
            },
        )?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());

        if config.provider != ProviderKind::Pi {
            let init = protocol
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .build_initialize();
            child.stdin.write_json(&init)?;
        }

        Ok(Self {
            provider: config.provider.clone(),
            child,
            protocol,
            alive,
        })
    }

    pub fn capabilities_static(provider: &ProviderKind) -> ProviderCapabilities {
        ProviderCapabilities {
            provider: provider.as_str().to_string(),
            transport: if *provider == ProviderKind::Pi {
                "pi_rpc_stdio".to_string()
            } else {
                "acp_jsonrpc_stdio".to_string()
            },
            token_streaming: true,
            thinking_streaming: true,
            structured_approvals: true,
            structured_questions: false,
            structured_cancel: true,
            pooled_server: false,
            ollama_override: true,
            uses_pty: false,
        }
    }
}

impl StructuredProvider for AcpStdioDriver {
    fn kind(&self) -> ProviderKind {
        self.provider.clone()
    }

    fn capabilities(&self) -> ProviderCapabilities {
        Self::capabilities_static(&self.provider)
    }

    fn send_prompt(&self, prompt: &str) -> anyhow::Result<()> {
        let maybe_frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_prompt(prompt);
        if let Some(frame) = maybe_frame {
            self.child.stdin.write_json(&frame)?;
        }
        Ok(())
    }

    fn respond_request(
        &self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()> {
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_permission_response(request_id, resolution)
            .ok_or_else(|| anyhow::anyhow!("ACP permission request '{request_id}' not open"))?;
        self.child.stdin.write_json(&frame)?;
        Ok(())
    }

    fn cancel_turn(&self) -> anyhow::Result<bool> {
        if !self.is_alive() {
            return Ok(false);
        }
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_cancel();
        if let Some(frame) = frame {
            if self.child.stdin.write_json(&frame).is_ok() {
                return Ok(true);
            }
        }
        Ok(self.child.send_interrupt_signal())
    }

    fn close(&self) -> anyhow::Result<()> {
        self.alive.store(false, Ordering::SeqCst);
        self.child.retire();
        Ok(())
    }

    fn provider_session_id(&self) -> Option<String> {
        self.protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .session_id()
            .map(str::to_owned)
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && self.child.is_alive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ollama_override_injects_normalized_host_and_openai_base_url() {
        let cfg = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::OpenCode,
            cwd: "/tmp".into(),
            binary: Some("/usr/local/bin/opencode".into()),
            model: Some("qwen3:32b".into()),
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            account_key: "local".into(),
            env: Default::default(),
            extra_args: Vec::new(),
            ollama: Some(OllamaOverrideConfig {
                host: "127.0.0.1:11434/".into(),
                api_key: None,
                model: Some("qwen3:32b".into()),
            }),
        };
        let cmd = build_acp_command(&cfg);
        let envs: HashMap<String, String> = cmd
            .get_envs()
            .filter_map(|(k, v)| {
                Some((
                    k.to_string_lossy().into_owned(),
                    v?.to_string_lossy().into_owned(),
                ))
            })
            .collect();
        assert_eq!(envs.get("OLLAMA_HOST").map(String::as_str), Some("127.0.0.1:11434/"));
        assert_eq!(
            envs.get("OPENAI_BASE_URL").map(String::as_str),
            Some("http://127.0.0.1:11434/v1")
        );
        assert_eq!(envs.get("OPENAI_API_KEY").map(String::as_str), Some("ollama"));
        assert_eq!(envs.get("OLLAMA_MODEL").map(String::as_str), Some("qwen3:32b"));
    }

    #[test]
    fn acp_protocol_handshakes_streams_and_answers_permissions() {
        let cfg = StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Gemini,
            cwd: "/tmp".into(),
            binary: None,
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            account_key: "local".into(),
            env: Default::default(),
            extra_args: Vec::new(),
            ollama: None,
        };
        let mut proto = AcpProtocol::new(&cfg);
        let init = proto.build_initialize();
        assert_eq!(init["method"], "initialize");
        // Prompt queued before handshake completes.
        assert!(proto.build_prompt("Summarize README").is_none());

        let r1 = proto.parse_frame(&json!({"jsonrpc":"2.0","id":1,"result":{}}), 10);
        assert_eq!(r1.outbound_frames.len(), 1);
        assert_eq!(r1.outbound_frames[0]["method"], "session/new");

        let r2 = proto.parse_frame(
            &json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp-sess-1"}}),
            20,
        );
        assert_eq!(proto.session_id(), Some("acp-sess-1"));
        assert_eq!(r2.outbound_frames.len(), 1);
        assert_eq!(r2.outbound_frames[0]["method"], "session/prompt");

        // Stream chunks & permission request
        let r3 = proto.parse_frame(
            &json!({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi"}}}}),
            30,
        );
        assert_eq!(
            r3.events,
            vec![StructuredEvent::TokenDelta {
                text: "Hi".into(),
                block_id: None,
            }]
        );

        let r4 = proto.parse_frame(
            &json!({
                "jsonrpc":"2.0",
                "id":"perm-1",
                "method":"session/request_permission",
                "params":{
                    "toolCall":{"toolCallId":"tc-1","title":"Run tests","rawInput":{"cmd":"cargo test"}},
                    "options":[
                        {"optionId":"opt-once","kind":"allow_once"},
                        {"optionId":"opt-always","kind":"allow_always"},
                        {"optionId":"opt-deny","kind":"reject_once"}
                    ]
                }
            }),
            40,
        );
        assert!(matches!(
            r4.events.first(),
            Some(StructuredEvent::RuntimeRequest { request }) if request.can_allow_session
        ));

        let reply = proto
            .build_permission_response("perm-1", &RuntimeRequestResolution::AllowSession)
            .unwrap();
        assert_eq!(reply["result"]["outcome"]["optionId"], "opt-always");

        let cancel = proto.build_cancel().unwrap();
        assert_eq!(cancel["method"], "session/cancel");
    }
}
