//! Dedicated pure-Rust Pi (`pi --mode rpc`) NDJSON structured stdio driver.
//!
//! Supports OpenRouter, Anthropic, OpenAI, Google, Bedrock, and local Ollama
//! models via Pi's lightweight RPC protocol with real-time token/thinking/tool
//! streaming, mid-turn steering (`steer`), model/thinking switching, and clean
//! structured `abort`.
//!
//! Adapted from MonoCode `crates/monocode-core/src/provider/pi.rs` (MIT).

use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::structured_chat::acp::apply_ollama_env;
use crate::structured_chat::provider::{
    apply_custom_route_env, apply_login_path, looks_like_auth_error, resolve_command_binary,
    DiscoveredModel, ProviderCapabilities, ProviderKind, StdioChild, StructuredEvent,
    StructuredProvider, StructuredSessionConfig, StructuredTurnStatus, StructuredUsage,
    ToolCallStatus,
};
use crate::structured_chat::runtime_request::RuntimeRequestResolution;

/// Build the `pi --mode rpc` command with model, thinking, Ollama, and
/// OpenRouter / custom route environment variables.
pub fn build_pi_command(config: &StructuredSessionConfig) -> Command {
    let binary = resolve_command_binary(config.binary.as_ref(), "pi");
    let mut cmd = crate::binpath::command_for(&binary);
    cmd.current_dir(&config.cwd);
    for arg in &config.extra_args {
        cmd.arg(arg);
    }
    cmd.args(["--mode", "rpc"]);
    if let Some(model) = config.model.as_deref().filter(|m| !m.trim().is_empty()) {
        cmd.args(["--model", model]);
    }
    if let Some(effort) = config.effort.as_deref().filter(|e| !e.trim().is_empty()) {
        cmd.args(["--thinking", effort]);
    }
    if config.permission_mode.as_deref() == Some("plan") {
        // Enforce read-only tool allowlist when running Pi in plan / read-only Sidekick mode.
        cmd.args(["--tools", "read,grep,find,ls"]);
        cmd.env("PI_PERMISSION_MODE", "plan");
    }
    cmd.env("PI_NO_PTY", "1");
    crate::structured_chat::provider::apply_config_env(&mut cmd, &config.env);
    apply_login_path(&mut cmd, &binary, &config.env);
    if let Some(key) = config.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
        cmd.env("OPENROUTER_API_KEY", key.trim());
    }
    if let Some(ollama) = &config.ollama {
        apply_ollama_env(&mut cmd, ollama);
    }
    if let Some(route) = &config.custom_route {
        apply_custom_route_env(&mut cmd, &ProviderKind::Pi, route);
    }
    cmd
}

/// Serializable state snapshot of [`PiProtocol`] carried across Unix `exec()` handover.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiProtocolSnapshot {
    pub session_id: Option<String>,
    pub turn_active: bool,
    pub discovered_models: Vec<DiscoveredModel>,
}

/// Pure, unit-testable Pi RPC NDJSON protocol machine.
pub struct PiProtocol {
    session_id: Option<String>,
    turn_active: bool,
    discovered_models: Vec<DiscoveredModel>,
}

impl PiProtocol {
    pub fn new(config: &StructuredSessionConfig) -> Self {
        Self {
            session_id: config.provider_session_id.clone(),
            turn_active: false,
            discovered_models: Vec::new(),
        }
    }

    pub fn snapshot(&self) -> PiProtocolSnapshot {
        PiProtocolSnapshot {
            session_id: self.session_id.clone(),
            turn_active: self.turn_active,
            discovered_models: self.discovered_models.clone(),
        }
    }

    pub fn from_snapshot(snap: PiProtocolSnapshot) -> Self {
        Self {
            session_id: snap.session_id,
            turn_active: snap.turn_active,
            discovered_models: snap.discovered_models,
        }
    }

    pub fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
    }

    /// True once Pi has confirmed an active turn via `agent_start`.
    pub fn has_confirmed_turn(&self) -> bool {
        self.turn_active
    }

    pub fn build_prompt(&mut self, prompt: &str) -> Value {
        self.build_prompt_with_images(prompt, &[])
    }

    pub fn build_prompt_with_images(
        &mut self,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> Value {
        let kind = if self.turn_active { "steer" } else { "prompt" };
        if images.is_empty() {
            return json!({
                "type": kind,
                "message": prompt,
            });
        }
        let message = if prompt.trim().is_empty() {
            "See attached image(s)."
        } else {
            prompt
        };
        let wire_images: Vec<Value> = images
            .iter()
            .map(|img| {
                json!({
                    "type": "image",
                    "mimeType": img.media_type,
                    "data": img.data,
                })
            })
            .collect();
        json!({
            "type": kind,
            "message": message,
            "images": wire_images,
        })
    }

    pub fn build_abort(&self) -> Value {
        json!({ "type": "abort" })
    }

    pub fn build_get_models(&self) -> Value {
        json!({ "type": "get_available_models" })
    }

    pub fn parse_frame(&mut self, v: &Value) -> Vec<StructuredEvent> {
        let mut events = Vec::new();
        match v["type"].as_str().unwrap_or("") {
            "response" => {
                if v["success"] == false {
                    let msg = v["error"]
                        .as_str()
                        .unwrap_or("Pi RPC command failed")
                        .to_string();
                    if looks_like_auth_error(&msg) {
                        events.push(StructuredEvent::AuthRequired {
                            provider: "pi".into(),
                            message: msg,
                            retry_attempts: 1,
                        });
                    } else {
                        events.push(StructuredEvent::TurnFailed {
                            turn_id: None,
                            message: msg,
                            recoverable: true,
                        });
                    }
                    return events;
                }
                if v["command"].as_str() == Some("get_available_models") {
                    if let Some(arr) = v["data"]["models"].as_array() {
                        let models: Vec<DiscoveredModel> = arr
                            .iter()
                            .filter_map(|m| {
                                let id = m["id"].as_str()?.trim();
                                if id.is_empty() {
                                    return None;
                                }
                                let provider = m["provider"].as_str().unwrap_or("");
                                let full_id = if !provider.is_empty() && !id.contains('/') {
                                    format!("{provider}/{id}")
                                } else {
                                    id.to_string()
                                };
                                let label = m["name"]
                                    .as_str()
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or(id)
                                    .to_string();
                                let efforts = if m["reasoning"].as_bool().unwrap_or(false) {
                                    vec!["low".into(), "medium".into(), "high".into()]
                                } else {
                                    Vec::new()
                                };
                                Some(DiscoveredModel {
                                    id: full_id,
                                    label,
                                    description: (!provider.is_empty())
                                        .then(|| provider.to_string()),
                                    efforts,
                                    default_effort: None,
                                    is_default: false,
                                })
                            })
                            .collect();
                        if !models.is_empty() {
                            self.discovered_models = models.clone();
                            events.push(StructuredEvent::ConfigOptionsUpdated {
                                models,
                                current_model: None,
                                thinking_levels: Vec::new(),
                                current_thinking: None,
                                modes: Vec::new(),
                            });
                        }
                    }
                }
            }
            "agent_start" => {
                self.turn_active = true;
                if let Some(sid) = v["sessionId"].as_str() {
                    self.session_id = Some(sid.to_string());
                }
                events.push(StructuredEvent::TurnStarted {
                    turn_id: None,
                    provider_session_id: self.session_id.clone(),
                    model: v["model"].as_str().map(str::to_owned),
                });
            }
            "message_update" => {
                let ev = &v["assistantMessageEvent"];
                match ev["type"].as_str().unwrap_or("") {
                    "text_delta" => {
                        if let Some(delta) = ev["delta"].as_str().filter(|s| !s.is_empty()) {
                            events.push(StructuredEvent::TokenDelta {
                                text: delta.to_string(),
                                block_id: None,
                            });
                        }
                    }
                    "thinking_delta" => {
                        if let Some(delta) = ev["delta"].as_str().filter(|s| !s.is_empty()) {
                            events.push(StructuredEvent::ThinkingDelta {
                                text: delta.to_string(),
                                block_id: None,
                            });
                        }
                    }
                    _ => {}
                }
            }
            "tool_execution_start" => {
                events.push(StructuredEvent::ToolUse {
                    call_id: v["toolCallId"].as_str().unwrap_or("").to_string(),
                    name: v["toolName"].as_str().unwrap_or("Tool").to_string(),
                    input: v.get("args").cloned().unwrap_or_else(|| json!({})),
                    status: ToolCallStatus::Running,
                });
            }
            "tool_execution_update" => {
                if let Some(chunk) = v["partialResult"]["content"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|c| c["text"].as_str())
                    .filter(|s| !s.is_empty())
                {
                    events.push(StructuredEvent::CommandOutputDelta {
                        call_id: v["toolCallId"].as_str().unwrap_or("").to_string(),
                        chunk: chunk.to_string(),
                    });
                }
            }
            "tool_execution_end" => {
                let output = v["result"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| {
                        v["result"]["content"].as_array().map(|arr| {
                            arr.iter()
                                .filter_map(|c| c["text"].as_str())
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                    })
                    .unwrap_or_else(|| v["result"].to_string());
                events.push(StructuredEvent::ToolResult {
                    call_id: v["toolCallId"].as_str().unwrap_or("").to_string(),
                    output,
                    is_error: v["isError"] == true,
                    exit_code: None,
                });
            }
            "agent_end" => {
                self.turn_active = false;
                let usage = v.get("usage").map(|u| StructuredUsage {
                    input_tokens: u["input"].as_u64().or_else(|| u["inputTokens"].as_u64()),
                    output_tokens: u["output"].as_u64().or_else(|| u["outputTokens"].as_u64()),
                    cache_read_tokens: u["cacheRead"].as_u64(),
                    cache_write_tokens: u["cacheWrite"].as_u64(),
                    context_used: u["totalTokens"].as_u64(),
                    context_window: None,
                    cost_usd: u["cost"]["total"].as_f64(),
                });
                let status = if v["aborted"] == true {
                    StructuredTurnStatus::Interrupted
                } else {
                    StructuredTurnStatus::Completed
                };
                events.push(StructuredEvent::TurnCompleted {
                    turn_id: None,
                    status,
                    final_text: None,
                    usage,
                });
            }
            _ => {}
        }
        events
    }
}

/// Live Pi RPC stdio driver implementing [`StructuredProvider`].
pub struct PiRpcDriver {
    child: StdioChild,
    protocol: Arc<Mutex<PiProtocol>>,
    alive: Arc<AtomicBool>,
}

impl PiRpcDriver {
    pub fn spawn<F, E>(
        config: &StructuredSessionConfig,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let cmd = build_pi_command(config);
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
                "Pi",
            )?;
        let protocol = Arc::new(Mutex::new(PiProtocol::new(config)));
        let alive = Arc::new(AtomicBool::new(true));
        let on_event = Arc::new(on_event);
        let proto_reader = Arc::clone(&protocol);
        let alive_exit = Arc::clone(&alive);

        let child = StdioChild::spawn_with_guard(
            &mut cmd,
            sandbox_guard,
            move |line| {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    return;
                };
                let events = proto_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .parse_frame(&value);
                for ev in events {
                    on_event(ev);
                }
            },
            move |code, stderr| {
                alive_exit.store(false, Ordering::SeqCst);
                on_exit(code, stderr);
            },
        )?;

        Ok(Self {
            child,
            protocol,
            alive,
        })
    }

    /// Re-attach to a live Pi RPC child whose pipes survived Unix `exec()` handover.
    #[cfg(unix)]
    pub fn adopt<F, E>(
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: PiProtocolSnapshot,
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

    /// Re-attach to a live Pi RPC child behind a closed I/O gate. Call
    /// [`StructuredProvider::resume_adopted`] once the session is registered.
    #[cfg(unix)]
    pub fn adopt_paused<F, E>(
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: PiProtocolSnapshot,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let protocol = Arc::new(Mutex::new(PiProtocol::from_snapshot(snapshot)));
        let alive = Arc::new(AtomicBool::new(true));
        let on_event = Arc::new(on_event);
        let proto_reader = Arc::clone(&protocol);
        let alive_exit = Arc::clone(&alive);

        let child = StdioChild::adopt_paused(
            pipes,
            move |line| {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    return;
                };
                let events = proto_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .parse_frame(&value);
                for ev in events {
                    on_event(ev);
                }
            },
            move |code, stderr| {
                alive_exit.store(false, Ordering::SeqCst);
                on_exit(code, stderr);
            },
        )?;

        Ok(Self {
            child,
            protocol,
            alive,
        })
    }

    pub fn capabilities_static() -> ProviderCapabilities {
        ProviderCapabilities {
            provider: "pi".to_string(),
            transport: "pi_rpc_stdio".to_string(),
            token_streaming: true,
            thinking_streaming: true,
            structured_approvals: false,
            structured_questions: false,
            structured_cancel: true,
            pooled_server: false,
            ollama_override: true,
            uses_pty: false,
            supports_steering: true,
            supports_thinking_levels: true,
            supports_elicitation_forms: false,
            supports_subagents: false,
            supports_reactive_wakeups: false,
            supports_dynamic_models: true,
            supports_openrouter: true,
        }
    }
}

impl StructuredProvider for PiRpcDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Pi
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
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_prompt_with_images(prompt, images);
        self.child.stdin.write_json_cancellable(&frame)?;
        Ok(())
    }

    fn send_portfolio_manager_prompt_with_images(
        &self,
        session_id: &str,
        tab_id: &str,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> anyhow::Result<()> {
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_prompt_with_images(prompt, images);
        self.child
            .stdin
            .write_json_guarded(&frame, Some((session_id, tab_id)))?;
        Ok(())
    }

    fn respond_request(
        &self,
        _request_id: &str,
        _resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()> {
        Ok(())
    }

    fn cancel_pending_writes(&self) {
        self.child.stdin.close();
    }

    fn set_lent_grant(&self, grant: Option<(String, String)>) {
        self.child.stdin.set_lent_grant(grant);
    }

    fn cancel_turn(&self) -> anyhow::Result<bool> {
        let frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_abort();
        self.child.stdin.write_json(&frame)?;
        Ok(true)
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

    fn child_pid(&self) -> Option<u32> {
        self.is_alive().then_some(self.child.pid)
    }

    fn has_confirmed_turn(&self) -> bool {
        self.protocol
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
        let protocol = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        Ok(crate::structured_chat::handover::FrozenProviderDriver::Pi { pipes, protocol })
    }

    #[cfg(unix)]
    fn thaw_after_handover(&self) {
        self.child.thaw_after_handover();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::collections::BTreeMap;

    fn pi_cfg() -> StructuredSessionConfig {
        StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider: ProviderKind::Pi,
            cwd: PathBuf::from("/tmp"),
            binary: None,
            model: Some("openrouter/deepseek/deepseek-v4".into()),
            effort: Some("high".into()),
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        }
    }

    #[test]
    fn pi_rpc_streams_tokens_thinking_tools_steering_and_models() {
        let mut proto = PiProtocol::new(&pi_cfg());
        assert_eq!(proto.build_prompt("hi")["type"], "prompt");

        let evs = proto.parse_frame(&json!({ "type": "agent_start", "sessionId": "pi-1" }));
        assert!(matches!(
            &evs[0],
            StructuredEvent::TurnStarted { provider_session_id: Some(s), .. } if s == "pi-1"
        ));
        // While active, follow-up prompt sends `steer`.
        assert_eq!(proto.build_prompt("focus on tests")["type"], "steer");

        let evs_txt = proto.parse_frame(&json!({
            "type": "message_update",
            "assistantMessageEvent": { "type": "text_delta", "delta": "Hello" }
        }));
        assert!(matches!(&evs_txt[0], StructuredEvent::TokenDelta { text, .. } if text == "Hello"));

        let evs_models = proto.parse_frame(&json!({
            "type": "response",
            "command": "get_available_models",
            "success": true,
            "data": {
                "models": [
                    { "id": "deepseek/deepseek-v4", "provider": "openrouter", "name": "DeepSeek V4", "reasoning": true }
                ]
            }
        }));
        assert!(matches!(
            &evs_models[0],
            StructuredEvent::ConfigOptionsUpdated { models, .. }
            if models.len() == 1 && models[0].id == "deepseek/deepseek-v4" && models[0].efforts.len() == 3
        ));

        let evs_end = proto.parse_frame(&json!({
            "type": "agent_end",
            "usage": { "input": 100, "output": 50 }
        }));
        assert!(matches!(
            &evs_end[0],
            StructuredEvent::TurnCompleted { status: StructuredTurnStatus::Completed, .. }
        ));
    }
}
