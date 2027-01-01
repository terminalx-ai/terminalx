//! Dialect-driven structured ACP v1/v2 stdio driver & launch registry.
//!
//! Supports Google Antigravity (`agy acp` — Gemini 4 Neon, Carbon, Argon, 3.8
//! Flash & plan Claude/GPT models), OpenCode 1.x/2.x (OpenRouter & 235+
//! providers), Cursor, Grok Build, Gemini CLI, GitHub Copilot, Kiro, Hermes,
//! Goose, Cline, Devin, omp, Kimi, Kilo, Qwen, Droid, Auggie, MiMo, CodeBuddy,
//! dsh, fx, and any spec-compliant ACP Registry or local custom ACP command.

pub mod dialect;
pub mod dialects;
pub mod discovery;
pub mod protocol;

use std::path::PathBuf;
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use serde_json::Value;

pub use dialect::{AcpDialect, AcpLaunchSpec, PermissionDisposition, SessionLossDisposition};
pub use dialects::{dialect_for, launch_spec_for};
pub use discovery::{cached_models, discover_acp_models, invalidate_cache, read_for_pickers};
pub use protocol::{AcpParseOutput, AcpProtocol, AcpProtocolSnapshot, TOOL_ASK_REQUEST_PREFIX};

use crate::structured_chat::provider::{
    apply_custom_route_env, apply_login_path, OllamaOverrideConfig, ProviderCapabilities,
    ProviderKind, StdioChild, StructuredEvent, StructuredProvider, StructuredSessionConfig,
};
use crate::structured_chat::runtime_request::RuntimeRequestResolution;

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

/// Resolve an ACP provider's binary path, checking explicit override, `binpath`,
/// and the dialect's well-known home install directories (e.g. `~/.local/bin`,
/// `~/.grok/bin`, `~/.opencode/bin`, `~/.hermes/hermes-agent/venv/bin`).
pub fn resolve_provider_binary(
    provider: &ProviderKind,
    override_binary: Option<&PathBuf>,
) -> Option<PathBuf> {
    if let Some(path) = override_binary {
        return Some(path.clone());
    }
    let spec = launch_spec_for(provider);
    let name = if matches!(provider, ProviderKind::Acp(_)) {
        provider.default_binary()
    } else {
        spec.default_binary
    };
    if let Some(found) = crate::binpath::resolve(name) {
        return Some(found);
    }
    if let Some(home) = dirs::home_dir() {
        for rel in spec.home_install_dirs {
            let candidate = home.join(rel).join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
            #[cfg(windows)]
            {
                let exe = home.join(rel).join(format!("{name}.exe"));
                if exe.is_file() {
                    return Some(exe);
                }
            }
        }
    }
    None
}

/// Build the structured stdio command for any ACP provider (or Pi fallback)
/// using its registered [`AcpDialect`], injecting env scrubbing, Ollama
/// overrides, and custom gateway/OpenRouter routes cleanly.
pub fn build_acp_command(config: &StructuredSessionConfig) -> Command {
    let dialect = dialect_for(&config.provider);
    let binary = resolve_provider_binary(&config.provider, config.binary.as_ref())
        .unwrap_or_else(|| PathBuf::from(config.provider.default_binary()));
    let mut cmd = crate::binpath::command_for(&binary);
    cmd.current_dir(&config.cwd);

    // Dialect env scrubbing runs first so explicit config.env / routes can layer on top.
    dialect.configure_env(&mut cmd, config);

    if config.provider == ProviderKind::Pi {
        for arg in &config.extra_args {
            cmd.arg(arg);
        }
        cmd.args(["--mode", "rpc"]);
        if let Some(model) = config.model.as_deref().filter(|m| !m.is_empty()) {
            cmd.args(["--model", model]);
        }
    } else if config.provider == ProviderKind::Antigravity {
        // `agy` uses Go flag parsing where subcommand flags must follow `acp`.
        for arg in dialect.build_args(config) {
            cmd.arg(arg);
        }
        for arg in &config.extra_args {
            cmd.arg(arg);
        }
    } else {
        for arg in &config.extra_args {
            cmd.arg(arg);
        }
        for arg in dialect.build_args(config) {
            cmd.arg(arg);
        }
    }

    crate::structured_chat::provider::apply_config_env(&mut cmd, &config.env);
    apply_login_path(&mut cmd, &binary, &config.env);
    if let Some(ollama) = &config.ollama {
        apply_ollama_env(&mut cmd, ollama);
    }
    if let Some(route) = &config.custom_route {
        apply_custom_route_env(&mut cmd, &config.provider, route);
    }
    cmd
}

/// Live ACP stdio driver implementing [`StructuredProvider`].
pub struct AcpStdioDriver {
    provider: ProviderKind,
    child: StdioChild,
    protocol: Arc<Mutex<AcpProtocol>>,
    on_event: Arc<dyn Fn(StructuredEvent) + Send + Sync>,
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
        let cmd = build_acp_command(config);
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
                config.provider.as_str(),
            )?;
        let protocol = Arc::new(Mutex::new(AcpProtocol::new(config)));
        let alive = Arc::new(AtomicBool::new(true));
        let on_event = Arc::new(on_event);
        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));

        let proto_reader = Arc::clone(&protocol);
        let alive_exit = Arc::clone(&alive);
        let on_event_reader = Arc::clone(&on_event);
        let stdin_reader = Arc::clone(&stdin_slot);

        let child = StdioChild::spawn_paused_with_guard(
            &mut cmd,
            sandbox_guard,
            move |line| {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    return;
                };
                let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                let parsed = {
                    let mut p = proto_reader.lock().unwrap_or_else(|e| e.into_inner());
                    p.parse_frame(&value, now_ms)
                };
                let mut events = parsed.events;
                if !parsed.outbound_frames.is_empty() {
                    if let Some(stdin) = stdin_reader
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        for frame in parsed.outbound_frames {
                            let is_prompt = frame.get("method").and_then(Value::as_str) == Some("session/prompt");
                            if is_prompt {
                                let write_res = if let Some((ref pm_session, ref pm_tab)) = parsed.portfolio_guard_target {
                                    stdin.write_json_guarded(&frame, Some((pm_session, pm_tab)))
                                } else {
                                    stdin.write_json_cancellable(&frame)
                                };
                                if let Err(err) = write_res {
                                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                                        proto_reader.lock().unwrap_or_else(|e| e.into_inner()).discard_in_flight_prompt(id);
                                    }
                                    events.push(StructuredEvent::TurnCompleted {
                                        turn_id: None,
                                        status: crate::structured_chat::provider::StructuredTurnStatus::Interrupted,
                                        final_text: Some(err.to_string()),
                                        usage: None,
                                    });
                                }
                                continue;
                            }
                            let _ = stdin.write_json(&frame);
                        }
                    }
                }
                for ev in events {
                    on_event_reader(ev);
                }
            },
            move |code, stderr| {
                alive_exit.store(false, Ordering::SeqCst);
                on_exit(code, stderr);
            },
        )?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());
        child.resume_io();

        let init = protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_initialize();
        child.stdin.write_json(&init)?;

        Ok(Self {
            provider: config.provider.clone(),
            child,
            protocol,
            on_event,
            alive,
        })
    }

    /// Re-attach to a live ACP stdio child whose pipes survived Unix `exec()` handover.
    #[cfg(unix)]
    pub fn adopt<F, E>(
        config: &StructuredSessionConfig,
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: AcpProtocolSnapshot,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let driver = Self::adopt_paused(config, pipes, snapshot, on_event, on_exit)?;
        driver.child.resume_io();
        Ok(driver)
    }

    /// Re-attach to a live ACP stdio child behind a closed I/O gate. Call
    /// [`StructuredProvider::resume_adopted`] once the session and pending
    /// requests are registered.
    #[cfg(unix)]
    pub fn adopt_paused<F, E>(
        config: &StructuredSessionConfig,
        pipes: crate::structured_chat::provider::AdoptedStdioPipes,
        snapshot: AcpProtocolSnapshot,
        on_event: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: Fn(StructuredEvent) + Send + Sync + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let protocol = Arc::new(Mutex::new(AcpProtocol::from_snapshot(config, snapshot)));
        let alive = Arc::new(AtomicBool::new(true));
        let on_event = Arc::new(on_event);
        let stdin_slot: Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
            Arc::new(Mutex::new(None));

        let proto_reader = Arc::clone(&protocol);
        let alive_exit = Arc::clone(&alive);
        let on_event_reader = Arc::clone(&on_event);
        let stdin_reader = Arc::clone(&stdin_slot);

        let child = StdioChild::adopt_paused(
            pipes,
            move |line| {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    return;
                };
                let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
                let parsed = {
                    let mut p = proto_reader.lock().unwrap_or_else(|e| e.into_inner());
                    p.parse_frame(&value, now_ms)
                };
                let mut events = parsed.events;
                if !parsed.outbound_frames.is_empty() {
                    if let Some(stdin) = stdin_reader
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        for frame in parsed.outbound_frames {
                            let is_prompt = frame.get("method").and_then(Value::as_str) == Some("session/prompt");
                            if is_prompt {
                                let write_res = if let Some((ref pm_session, ref pm_tab)) = parsed.portfolio_guard_target {
                                    stdin.write_json_guarded(&frame, Some((pm_session, pm_tab)))
                                } else {
                                    stdin.write_json_cancellable(&frame)
                                };
                                if let Err(err) = write_res {
                                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                                        proto_reader.lock().unwrap_or_else(|e| e.into_inner()).discard_in_flight_prompt(id);
                                    }
                                    events.push(StructuredEvent::TurnCompleted {
                                        turn_id: None,
                                        status: crate::structured_chat::provider::StructuredTurnStatus::Interrupted,
                                        final_text: Some(err.to_string()),
                                        usage: None,
                                    });
                                }
                                continue;
                            }
                            let _ = stdin.write_json(&frame);
                        }
                    }
                }
                for ev in events {
                    on_event_reader(ev);
                }
            },
            move |code, stderr| {
                alive_exit.store(false, Ordering::SeqCst);
                on_exit(code, stderr);
            },
        )?;

        *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());

        Ok(Self {
            provider: config.provider.clone(),
            child,
            protocol,
            on_event,
            alive,
        })
    }

    pub fn capabilities_static(provider: &ProviderKind) -> ProviderCapabilities {
        let spec = launch_spec_for(provider);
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
            structured_questions: spec.supports_elicitation_forms,
            structured_cancel: true,
            pooled_server: false,
            ollama_override: spec.supports_ollama_override,
            uses_pty: false,
            supports_steering: spec.prompt_steers,
            supports_thinking_levels: spec.supports_thinking_levels,
            supports_elicitation_forms: spec.supports_elicitation_forms,
            supports_subagents: spec.supports_subagents,
            supports_reactive_wakeups: spec.reactive_wakeups,
            supports_dynamic_models: true,
            supports_openrouter: spec.supports_openrouter,
        }
    }
    fn dispatch_events_async(&self, events: Vec<StructuredEvent>) {
        if events.is_empty() {
            return;
        }
        // Dispatch off the calling thread so callers holding a `TabRuntime`
        // mutex (such as `interrupt`, `answer_permission`, or `respond_request`
        // fallback) can never self-deadlock when `on_event` re-enters session
        // state, and only run after wire writes succeed.
        let on_event = Arc::clone(&self.on_event);
        std::thread::spawn(move || {
            for ev in events {
                on_event(ev);
            }
        });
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
        self.send_prompt_with_images(prompt, &[])
    }

    fn send_prompt_with_images(
        &self,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> anyhow::Result<()> {
        let out = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_prompt_output(prompt, images);
        for frame in out.outbound_frames {
            let is_prompt = frame.get("method").and_then(Value::as_str) == Some("session/prompt");
            if is_prompt {
                if let Err(err) = self.child.stdin.write_json_cancellable(&frame) {
                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                        self.protocol
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .discard_in_flight_prompt(id);
                    }
                    return Err(err.into());
                }
            } else {
                self.child.stdin.write_json(&frame)?;
            }
        }
        self.dispatch_events_async(out.events);
        Ok(())
    }

    fn send_portfolio_manager_prompt_with_images(
        &self,
        session_id: &str,
        tab_id: &str,
        prompt: &str,
        images: &[crate::structured_chat::provider::PromptImage],
    ) -> anyhow::Result<()> {
        // Verify before queueing or building any `session/prompt` frame.
        crate::store::workstreams::verify_live_portfolio_manager_tab(session_id, tab_id)?;
        let out = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .build_prompt_output_guarded(
                prompt,
                images,
                Some((session_id.to_string(), tab_id.to_string())),
            );
        for frame in out.outbound_frames {
            let is_prompt = frame.get("method").and_then(Value::as_str) == Some("session/prompt");
            if is_prompt {
                if let Err(err) = self
                    .child
                    .stdin
                    .write_json_guarded(&frame, Some((session_id, tab_id)))
                {
                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                        self.protocol
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .discard_in_flight_prompt(id);
                    }
                    return Err(err.into());
                }
            } else {
                self.child.stdin.write_json(&frame)?;
            }
        }
        self.dispatch_events_async(out.events);
        Ok(())
    }

    fn respond_request(
        &self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()> {
        let mut out = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .respond_request_output(request_id, resolution);
        for frame in out.outbound_frames {
            let is_prompt = frame.get("method").and_then(Value::as_str) == Some("session/prompt");
            if is_prompt {
                let write_res = if let Some((ref pm_session, ref pm_tab)) = out.portfolio_guard_target {
                    self.child
                        .stdin
                        .write_json_guarded(&frame, Some((pm_session, pm_tab)))
                } else {
                    self.child.stdin.write_json_cancellable(&frame)
                };
                if let Err(err) = write_res {
                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                        self.protocol.lock().unwrap_or_else(|e| e.into_inner()).discard_in_flight_prompt(id);
                    }
                    out.events.push(StructuredEvent::TurnCompleted {
                        turn_id: None,
                        status: crate::structured_chat::provider::StructuredTurnStatus::Interrupted,
                        final_text: Some(err.to_string()),
                        usage: None,
                    });
                }
                continue;
            }
            self.child.stdin.write_json(&frame)?;
        }
        self.dispatch_events_async(out.events);
        Ok(())
    }

    fn cancel_pending_writes(&self) {
        self.child.stdin.close();
    }

    fn set_lent_grant(&self, grant: Option<(String, String)>) {
        self.child.stdin.set_lent_grant(grant);
    }

    fn cancel_turn(&self) -> anyhow::Result<bool> {
        let out = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cancel_turn_output();
        let mut sent_cancel = false;
        for frame in out.outbound_frames {
            let is_cancel = frame["method"].as_str() == Some("session/cancel");
            if is_cancel {
                self.child.stdin.write_json(&frame)?;
                sent_cancel = true;
            } else {
                let _ = self.child.stdin.write_json(&frame);
            }
        }
        self.dispatch_events_async(out.events);
        if sent_cancel {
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
        let maybe_frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_permission_mode(mode);
        if let Some(frame) = maybe_frame {
            self.child.stdin.write_json(&frame)?;
        }
        Ok(())
    }

    fn set_model(&self, model: &str) -> anyhow::Result<()> {
        let maybe_frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_model(model);
        if let Some(frame) = maybe_frame {
            self.child.stdin.write_json(&frame)?;
        }
        Ok(())
    }

    fn set_effort(&self, effort: Option<&str>) -> anyhow::Result<()> {
        let maybe_frame = self
            .protocol
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_effort(effort);
        if let Some(frame) = maybe_frame {
            self.child.stdin.write_json(&frame)?;
        }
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

    fn end_idle_turn(&self) -> bool {
        let idle = self.is_alive()
            && self.protocol.lock().unwrap_or_else(|e| e.into_inner()).owes_no_turn_end();
        if idle {
            self.dispatch_events_async(vec![StructuredEvent::TurnCompleted {
                turn_id: None,
                status: crate::structured_chat::provider::StructuredTurnStatus::Completed,
                final_text: None,
                usage: None,
            }]);
        }
        idle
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
        Ok(crate::structured_chat::handover::FrozenProviderDriver::Acp {
            pipes,
            protocol: Box::new(protocol),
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
    use crate::structured_chat::provider::{CustomRouteConfig, StructuredTurnStatus, SubagentState};
    use crate::structured_chat::runtime_request::RuntimeRequestKind;
    use serde_json::json;
    use std::collections::{BTreeMap, HashMap};
    use std::path::PathBuf;

    fn sample_cfg(provider: ProviderKind) -> StructuredSessionConfig {
        StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider,
            cwd: PathBuf::from("/tmp/repo"),
            binary: None,
            model: Some("gemini-4-neon".into()),
            effort: Some("high".into()),
            permission_mode: Some("default".into()),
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
    fn ollama_base_url_normalizes_cleanly() {
        assert_eq!(
            normalize_ollama_openai_base_url("127.0.0.1:11434"),
            "http://127.0.0.1:11434/v1"
        );
        assert_eq!(
            normalize_ollama_openai_base_url("http://localhost:11434/"),
            "http://localhost:11434/v1"
        );
        assert_eq!(
            normalize_ollama_openai_base_url("https://ollama.lan/v1"),
            "https://ollama.lan/v1"
        );
    }

    #[test]
    fn antigravity_command_disables_auto_update_and_isolates_secondary_account() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.account_key = "work-google".into();
        cfg.auth_method = Some("oauth-personal".into());
        let cmd = build_acp_command(&cfg);
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, vec!["acp"]);
        let envs: HashMap<String, Option<String>> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            envs.get("AGY_CLI_DISABLE_AUTO_UPDATE").and_then(|v| v.as_deref()),
            Some("true")
        );
        assert_eq!(
            envs.get("AGY_ACP_FORCE_FILE_STORAGE").and_then(|v| v.as_deref()),
            Some("1")
        );
        assert_eq!(
            envs.get("SSH_CONNECTION").and_then(|v| v.as_deref()),
            Some("127.0.0.1 0 127.0.0.1 0")
        );
        assert!(envs.get("GEMINI_HOME").and_then(|v| v.as_deref()).is_some());
        // Ambient GEMINI_API_KEY was scrubbed (removed -> Some(None)).
        assert_eq!(envs.get("GEMINI_API_KEY"), Some(&None));
    }

    #[test]
    fn antigravity_command_places_extra_args_after_acp_subcommand() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.extra_args = vec![
            "--gemini-dir".into(),
            "/tmp/isolated-agy".into(),
            "--include-default-customizations=false".into(),
        ];
        let cmd = build_acp_command(&cfg);
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            vec![
                "acp",
                "--gemini-dir",
                "/tmp/isolated-agy",
                "--include-default-customizations=false",
            ]
        );
    }

    #[test]
    fn antigravity_protocol_discovers_gemini_4_neon_and_collapses_efforts() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.system_prompt_append = Some("Always cite file paths.".into());
        let mut proto = AcpProtocol::new(&cfg);

        let init = proto.build_initialize();
        assert_eq!(init["params"]["protocolVersion"], 2);
        assert_eq!(init["params"]["clientCapabilities"]["fs"]["writeTextFile"], false);
        assert!(init["params"]["clientCapabilities"]["elicitation"]["form"].is_object());

        // Queue prompt before handshake completes.
        assert!(proto.build_prompt("Explain Neon").is_none());

        // 1. Initialize response -> triggers `authenticate` for oauth-personal.
        let r1 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 2,
                    "agentInfo": { "name": "antigravity-acp", "version": "1.5.22" },
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": { "resume": {} },
                        "_meta": { "antigravity": { "systemPrompt": { "append": true } } }
                    },
                    "authMethods": [
                        { "id": "oauth-personal", "name": "Google" },
                        { "id": "gemini-api-key", "name": "API Key" }
                    ]
                }
            }),
            100,
        );
        assert_eq!(r1.outbound_frames.len(), 1);
        assert_eq!(r1.outbound_frames[0]["method"], "authenticate");
        assert_eq!(r1.outbound_frames[0]["params"]["methodId"], "oauth-personal");

        // 2. Authenticate response -> triggers `session/new` with systemPrompt append.
        let r2 = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": 2, "result": {} }), 101);
        assert_eq!(r2.outbound_frames.len(), 1);
        assert_eq!(r2.outbound_frames[0]["method"], "session/new");
        assert_eq!(
            r2.outbound_frames[0]["params"]["_meta"]["antigravity"]["systemPrompt"]["append"],
            "Always cite file paths."
        );

        // 3. session/new response with Gemini 4 Neon + Carbon + gateway colon variants + thought_level.
        let r3 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "result": {
                    "sessionId": "agy-ses-99",
                    "modes": { "availableModes": [{ "id": "default" }, { "id": "auto" }] },
                    "configOptions": [
                        {
                            "id": "model",
                            "category": "model",
                            "type": "select",
                            "currentValue": "gemini-4-neon",
                            "options": [
                                { "value": "gemini-4-neon", "name": "Gemini 4 Neon" },
                                { "value": "gemini-4-carbon", "name": "Gemini 4 Carbon" },
                                { "value": "custom-gw:low", "name": "Custom GW (Low)" },
                                { "value": "custom-gw:high", "name": "Custom GW (High)" }
                            ]
                        },
                        {
                            "id": "thinking_level",
                            "category": "thought_level",
                            "type": "select",
                            "currentValue": "high",
                            "options": [
                                { "value": "low", "name": "Low" },
                                { "value": "medium", "name": "Medium" },
                                { "value": "high", "name": "High" }
                            ]
                        }
                    ]
                }
            }),
            102,
        );
        let cfg_ev = r3
            .events
            .iter()
            .find_map(|e| match e {
                StructuredEvent::ConfigOptionsUpdated { models, thinking_levels, .. } => {
                    Some((models.clone(), thinking_levels.clone()))
                }
                _ => None,
            })
            .expect("expected ConfigOptionsUpdated");
        assert!(cfg_ev.0.iter().any(|m| m.id == "gemini-4-neon" && m.is_default));
        let gw = cfg_ev.0.iter().find(|m| m.id == "custom-gw").expect("collapsed colon family");
        assert_eq!(gw.label, "Custom GW");
        assert_eq!(gw.efforts, vec!["low", "high"]);
        assert_eq!(cfg_ev.1, vec!["low", "medium", "high"]);
    }

    /// The agent numbers its requests anew in each process, and the chat remembers every one that was answered.
    #[test]
    fn a_request_of_a_new_agent_is_not_the_answered_one_with_its_number() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.permission_mode = Some("manual".into());
        let frame = json!({
            "jsonrpc": "2.0", "id": 0, "method": "session/request_permission",
            "params": { "toolCall": { "toolCallId": "c", "kind": "execute", "title": "Run make" }, "options": [{ "optionId": "yes", "name": "Allow once", "kind": "allow_once" }] }
        });
        let ids = [(); 2].map(|()| {
            let mut proto = AcpProtocol::new(&cfg);
            let asked = proto.parse_frame(&frame, 1).events.into_iter().find_map(|event| match event {
                StructuredEvent::RuntimeRequest { request } => Some(request.request_id),
                _ => None,
            }).expect("a card");
            // Handed over to the next runtime, it is still answered by its id, under the agent's number.
            let mut proto = AcpProtocol::from_snapshot(&cfg, proto.snapshot());
            assert_eq!(proto.build_permission_response(&asked, &RuntimeRequestResolution::AllowOnce).unwrap()["id"], 0);
            asked
        });
        assert_ne!(ids[0], ids[1]);
    }

    #[test]
    fn antigravity_never_auto_approves_interaction_questions_and_parses_elicitation_forms() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.permission_mode = Some("full-access".into());
        let mut proto = AcpProtocol::new(&cfg);

        // Even in full-access, `interaction_*` MUST prompt the user.
        let r_q = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": "req-q",
                "method": "session/request_permission",
                "params": {
                    "toolCall": { "toolCallId": "interaction_42", "title": "Choose deploy target" },
                    "options": [
                        { "optionId": "opt_staging", "name": "Staging" },
                        { "optionId": "opt_prod", "name": "Production" }
                    ]
                }
            }),
            200,
        );
        assert!(r_q.outbound_frames.is_empty(), "must not auto-approve interaction_*");
        assert!(matches!(
            &r_q.events[0],
            StructuredEvent::RuntimeRequest { request } if request.kind == RuntimeRequestKind::Question
        ));

        let mut ans = HashMap::new();
        ans.insert("interaction_42".into(), "Staging".into());
        let reply = proto
            .build_permission_response(&proto.ask_ids.of(&json!("req-q")), &RuntimeRequestResolution::Answers { answers: ans })
            .unwrap();
        assert_eq!(reply["result"]["outcome"]["optionId"], "opt_staging");

        // Elicitation form with numeric q1/q2/q10 sort & q1_other folding.
        let r_form = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": "req-form",
                "method": "elicitation/create",
                "params": {
                    "mode": "form",
                    "message": "The agent has 2 questions.",
                    "requestedSchema": {
                        "properties": {
                            "q10": { "type": "string", "title": "Tenth?", "enum": ["Yes", "No"] },
                            "q1": { "type": "string", "title": "First?", "enum": ["A", "B"] },
                            "q1_other": { "type": "string", "title": "Other" }
                        }
                    }
                }
            }),
            201,
        );
        match &r_form.events[0] {
            StructuredEvent::RuntimeRequest { request } => {
                assert_eq!(request.questions.len(), 2);
                assert_eq!(request.questions[0].id, "q1");
                assert!(request.questions[0].free_text);
                assert_eq!(request.questions[1].id, "q10");
            }
            other => panic!("expected Question request, got {other:?}"),
        }
    }

    #[test]
    fn antigravity_normalizes_tools_maps_subagents_and_recovers_poisoned_session() {
        let mut proto = AcpProtocol::new(&sample_cfg(ProviderKind::Antigravity));
        // Relayed subagent tool call `<uuid>:<call-id>` is filtered out.
        let r_relayed = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "11111111-2222-3333-4444-555555555555:call_9",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "ls" }
                    }
                }
            }),
            300,
        );
        assert!(r_relayed.events.is_empty());

        // Normal command tool normalizes PascalCase CommandLine/Cwd.
        let r_tool = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call_1",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "cargo test", "Cwd": "/tmp" }
                    }
                }
            }),
            301,
        );
        match &r_tool.events[0] {
            StructuredEvent::ToolUse { name, input, .. } => {
                assert_eq!(name, "execute");
                assert_eq!(input["command"], "cargo test");
                assert_eq!(input["cwd"], "/tmp");
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }

        // Subagent child update maps to SubagentUpdate.
        let r_sub = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "antigravity/session/child_update",
                "params": {
                    "rootSessionId": "root-1",
                    "childSessionId": "child-7",
                    "label": "Codebase Researcher",
                    "type": "status",
                    "state": "working",
                    "tokens": 1200
                }
            }),
            302,
        );
        assert!(matches!(
            &r_sub.events[0],
            StructuredEvent::SubagentUpdate { child_id, state: SubagentState::Working, tokens: Some(1200), .. } if child_id == "child-7"
        ));

        // Retry notice is suppressed from TokenDelta and emitted as RetryNotice.
        let r_retry = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "⚠ Model produced invalid output." }
                    }
                }
            }),
            303,
        );
        assert!(matches!(&r_retry.events[0], StructuredEvent::RetryNotice { .. }));
    }

    #[test]
    fn custom_route_and_tier1_dialects_build_expected_commands() {
        let mut grok_cfg = sample_cfg(ProviderKind::Grok);
        grok_cfg.permission_mode = Some("full-access".into());
        let grok_cmd = build_acp_command(&grok_cfg);
        let grok_args: Vec<String> = grok_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(grok_args.contains(&"agent".to_string()));
        assert!(grok_args.contains(&"--always-approve".to_string()));
        assert_eq!(grok_args.last().map(String::as_str), Some("stdio"));

        let mut oc_cfg = sample_cfg(ProviderKind::OpenCode);
        oc_cfg.custom_route = Some(CustomRouteConfig {
            provider_id: Some("openrouter".into()),
            base_url: Some("https://openrouter.ai/api/v1".into()),
            api_key: Some("sk-or-test".into()),
            model: None,
        });
        let oc_cmd = build_acp_command(&oc_cfg);
        let envs: HashMap<String, String> = oc_cmd
            .get_envs()
            .filter_map(|(k, v)| {
                Some((
                    k.to_string_lossy().into_owned(),
                    v?.to_string_lossy().into_owned(),
                ))
            })
            .collect();
        assert_eq!(envs.get("OPENCODE_CLIENT").map(String::as_str), Some("acp"));
        assert_eq!(envs.get("OPENROUTER_API_KEY").map(String::as_str), Some("sk-or-test"));
        assert_eq!(
            envs.get("OPENAI_BASE_URL").map(String::as_str),
            Some("https://openrouter.ai/api/v1")
        );
    }

    #[test]
    fn antigravity_bypass_mode_auto_approves_all_variants_and_still_asks_questions() {
        let bypass_variants = [
            "bypassPermissions",
            "bypasspermissions",
            "bypass",
            "bypass_permissions",
            "bypass-permissions",
            "full-access",
            "full_access",
            "full",
            "yolo",
        ];
        for mode in bypass_variants {
            let mut cfg = sample_cfg(ProviderKind::Antigravity);
            cfg.permission_mode = Some(mode.into());
            let mut proto = AcpProtocol::new(&cfg);

            // Command, edit, and MCP tool approvals must all auto-approve with zero UI prompts.
            for (req_id, kind, title) in [
                ("req-exec", "execute", "Run cargo test"),
                ("req-edit", "edit", "Edit src/main.rs"),
                ("req-mcp", "other", "Call MCP tool"),
            ] {
                let res = proto.parse_frame(
                    &json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "method": "session/request_permission",
                        "params": {
                            "toolCall": {
                                "toolCallId": format!("call-{req_id}"),
                                "kind": kind,
                                "title": title,
                                "rawInput": { "command": "cargo test" }
                            },
                            "options": [
                                { "optionId": "allow_once_id", "name": "Allow once", "kind": "allow_once" },
                                { "optionId": "allow_always_id", "name": "Allow always", "kind": "allow_always" },
                                { "optionId": "reject_once_id", "name": "Reject", "kind": "reject_once" }
                            ]
                        }
                    }),
                    400,
                );
                assert!(
                    res.events.is_empty(),
                    "mode {mode} must auto-approve {kind} with zero UI prompts"
                );
                assert_eq!(res.outbound_frames.len(), 1);
                assert_eq!(res.outbound_frames[0]["id"], req_id);
                assert_eq!(
                    res.outbound_frames[0]["result"]["outcome"]["outcome"],
                    "selected"
                );
                assert_eq!(
                    res.outbound_frames[0]["result"]["outcome"]["optionId"],
                    "allow_once_id"
                );
            }

            // `interaction_*` user questions must STILL prompt even in bypass mode.
            let q_res = proto.parse_frame(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "req-interaction",
                    "method": "session/request_permission",
                    "params": {
                        "toolCall": { "toolCallId": "interaction_99", "title": "Pick environment" },
                        "options": [
                            { "optionId": "opt_dev", "name": "Dev" },
                            { "optionId": "opt_prod", "name": "Prod" }
                        ]
                    }
                }),
                401,
            );
            assert!(
                q_res.outbound_frames.is_empty(),
                "mode {mode} must never auto-approve interaction_* questions"
            );
            assert!(matches!(
                q_res.events.first(),
                Some(StructuredEvent::RuntimeRequest { request })
                    if request.kind == RuntimeRequestKind::Question
            ));

            // `elicitation/create` user-question forms must STILL prompt even in bypass mode.
            let form_res = proto.parse_frame(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "req-elicit",
                    "method": "elicitation/create",
                    "params": {
                        "mode": "form",
                        "message": "Provide a name",
                        "requestedSchema": {
                            "properties": {
                                "q1": { "type": "string", "title": "Project name" }
                            }
                        }
                    }
                }),
                402,
            );
            assert!(
                form_res.outbound_frames.is_empty(),
                "mode {mode} must never auto-approve elicitation/create forms"
            );
            assert!(matches!(
                form_res.events.first(),
                Some(StructuredEvent::RuntimeRequest { request })
                    if request.kind == RuntimeRequestKind::Question
            ));
        }

        // Accept-edits variants auto-approve edits/reads/writes/searches, but still ask for execute.
        for mode in [
            "acceptEdits",
            "acceptedits",
            "accept-edits",
            "accept_edits",
            "auto-accept-edits",
            "auto_edit",
        ] {
            let mut cfg = sample_cfg(ProviderKind::Antigravity);
            cfg.permission_mode = Some(mode.into());
            let mut proto = AcpProtocol::new(&cfg);

            let edit_res = proto.parse_frame(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "e1",
                    "method": "session/request_permission",
                    "params": {
                        "toolCall": { "toolCallId": "tc-edit", "kind": "edit", "title": "Edit file" },
                        "options": [{ "optionId": "allow_1", "kind": "allow_once" }]
                    }
                }),
                410,
            );
            assert!(edit_res.events.is_empty(), "mode {mode} must auto-approve edit");
            assert_eq!(edit_res.outbound_frames.len(), 1);

            let exec_res = proto.parse_frame(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "x1",
                    "method": "session/request_permission",
                    "params": {
                        "toolCall": { "toolCallId": "tc-exec", "kind": "execute", "title": "Run shell" },
                        "options": [{ "optionId": "allow_1", "kind": "allow_once" }]
                    }
                }),
                411,
            );
            assert!(exec_res.outbound_frames.is_empty(), "mode {mode} must ask for execute");
            assert!(matches!(
                exec_res.events.first(),
                Some(StructuredEvent::RuntimeRequest { request })
                    if request.kind == RuntimeRequestKind::Approval
            ));
        }
    }

    #[test]
    fn antigravity_live_mid_session_permission_mode_toggle() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.permission_mode = Some("manual".into());
        let mut proto = AcpProtocol::new(&cfg);
        let _ = proto.build_initialize();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 2,
                    "agentInfo": { "name": "antigravity-acp", "version": "1.5.17" },
                    "agentCapabilities": {},
                    "authMethods": []
                }
            }),
            500,
        );
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": {
                    "sessionId": "agy-live-1",
                    "modes": {
                        "currentModeId": "default",
                        "availableModes": [{ "id": "default" }, { "id": "auto" }]
                    }
                }
            }),
            501,
        );

        let perm_frame = |req_id: &str| {
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "session/request_permission",
                "params": {
                    "toolCall": { "toolCallId": format!("call-{req_id}"), "kind": "execute", "title": "Run ls" },
                    "options": [
                        { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                        { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                    ]
                }
            })
        };

        // 1. Starts in manual -> prompts user.
        let r_manual = proto.parse_frame(&perm_frame("p1"), 502);
        assert!(r_manual.outbound_frames.is_empty());
        assert_eq!(r_manual.events.len(), 1);

        // 2. Toggle Bypass ON mid-session -> maps to advertised `auto`/`turbo` mode
        //    and immediately auto-approves subsequent tool calls!
        let set_bypass = proto.set_permission_mode("bypassPermissions");
        if let Some(frame) = set_bypass {
            assert_eq!(frame["method"], "session/set_mode");
            assert!(
                matches!(frame["params"]["modeId"].as_str(), Some("auto" | "turbo")),
                "expected auto or turbo mode for bypassPermissions, got {frame}"
            );
        }
        assert_eq!(proto.permission_mode(), Some("bypassPermissions"));
        let r_bypass = proto.parse_frame(&perm_frame("p2"), 503);
        assert!(r_bypass.events.is_empty(), "bypass toggle ON must auto-approve with zero prompts");
        assert_eq!(r_bypass.outbound_frames.len(), 1);
        assert_eq!(r_bypass.outbound_frames[0]["result"]["outcome"]["optionId"], "allow_once");

        // 3. `interaction_*` question still asks while Bypass is ON.
        let r_question = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": "q-live",
                "method": "session/request_permission",
                "params": {
                    "toolCall": { "toolCallId": "interaction_live", "title": "Continue?" },
                    "options": [{ "optionId": "yes", "name": "Yes" }]
                }
            }),
            504,
        );
        assert!(r_question.outbound_frames.is_empty());
        assert!(matches!(
            r_question.events.first(),
            Some(StructuredEvent::RuntimeRequest { request })
                if request.kind == RuntimeRequestKind::Question
        ));

        // 4. Toggle Bypass OFF mid-session -> switches native mode back to `default` and prompts user again!
        let set_manual = proto.set_permission_mode("manual");
        if let Some(frame) = set_manual {
            assert_eq!(frame["method"], "session/set_mode");
            assert_eq!(frame["params"]["modeId"], "default");
        }
        let r_off = proto.parse_frame(&perm_frame("p3"), 505);
        assert!(r_off.outbound_frames.is_empty(), "bypass toggle OFF must prompt again");
        assert_eq!(r_off.events.len(), 1);
    }

    #[test]
    fn permission_option_selection_handles_allow_always_allow_once_and_missing_kind() {
        use crate::structured_chat::acp::dialect::{
            encode_request_response, find_permission_option_id, DialectRequest,
        };

        // 1. Standard options: AllowOnce prefers allow_once, AllowSession prefers allow_always.
        let standard = vec![
            json!({ "optionId": "opt_reject", "name": "Reject", "kind": "reject_once" }),
            json!({ "optionId": "opt_always", "name": "Allow always", "kind": "allow_always" }),
            json!({ "optionId": "opt_once", "name": "Allow once", "kind": "allow_once" }),
        ];
        assert_eq!(
            find_permission_option_id(&standard, &["allow_once", "allow", "allow_always"]).as_deref(),
            Some("opt_once")
        );
        assert_eq!(
            find_permission_option_id(&standard, &["allow_always", "allow_once", "allow"]).as_deref(),
            Some("opt_always")
        );

        // 2. Only `allow_always` offered -> AllowOnce cleanly falls back to allow_always.
        let only_always = vec![
            json!({ "optionId": "opt_always", "name": "Always allow", "kind": "ALLOW_ALWAYS" }),
            json!({ "optionId": "opt_reject", "name": "Deny", "kind": "reject_once" }),
        ];
        assert_eq!(
            find_permission_option_id(&only_always, &["allow_once", "allow", "allow_always"])
                .as_deref(),
            Some("opt_always")
        );

        // 3. Missing `kind` completely -> falls back to first non-reject/non-deny option!
        let missing_kind = vec![
            json!({ "optionId": "deny_btn", "name": "Deny" }),
            json!({ "optionId": "cancel_btn", "name": "Cancel" }),
            json!({ "optionId": "proceed_btn", "name": "Proceed" }),
        ];
        assert_eq!(
            find_permission_option_id(&missing_kind, &["allow_once", "allow", "allow_always"])
                .as_deref(),
            Some("proceed_btn")
        );

        // 4. Reject-only options -> NEVER picks a reject option when allowing.
        let reject_only = vec![
            json!({ "optionId": "r1", "name": "Reject once", "kind": "reject_once" }),
            json!({ "optionId": "r2", "name": "Deny", "kind": "deny" }),
        ];
        assert_eq!(
            find_permission_option_id(&reject_only, &["allow_once", "allow", "allow_always"]),
            None
        );

        // 5. Encoded JSON-RPC response uses chosen optionId cleanly.
        let req = DialectRequest::Approval {
            title: "Allow Bash?".into(),
            tool_name: "Bash".into(),
            tool_use_id: Some("call-1".into()),
            input: json!({}),
            options: missing_kind,
            allow_always_warning: None,
        };
        let encoded = encode_request_response(json!("req-7"), &req, &RuntimeRequestResolution::AllowOnce);
        assert_eq!(encoded["result"]["outcome"]["outcome"], "selected");
        assert_eq!(encoded["result"]["outcome"]["optionId"], "proceed_btn");
    }

    #[test]
    fn other_acp_dialects_handle_bypass_permissions_and_live_mode_mapping() {
        // Generic / Gemini / OpenCode dialects use default AcpDialect permission hooks.
        for provider in [
            ProviderKind::Gemini,
            ProviderKind::OpenCode,
            ProviderKind::Cursor,
            ProviderKind::Acp("custom-acp".into()),
        ] {
            let mut cfg = sample_cfg(provider.clone());
            cfg.permission_mode = Some("bypassPermissions".into());
            let mut proto = AcpProtocol::new(&cfg);
            let _ = proto.build_initialize();
            let _ = proto.parse_frame(
                &json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": { "protocolVersion": 2, "agentCapabilities": {}, "authMethods": [] }
                }),
                600,
            );
            // Server advertises `default` and `yolo`: `bypassPermissions` maps to `yolo`!
            let open_out = proto.parse_frame(
                &json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "result": {
                        "sessionId": "ses-1",
                        "modes": {
                            "currentModeId": "default",
                            "availableModes": [{ "id": "default" }, { "id": "yolo" }, { "id": "plan" }]
                        }
                    }
                }),
                601,
            );
            assert!(
                open_out.outbound_frames.iter().any(|f| {
                    f["method"] == "session/set_mode" && f["params"]["modeId"] == "yolo"
                }),
                "provider {:?} should map bypassPermissions onto advertised yolo mode",
                provider
            );

            // Permission request auto-approves cleanly with zero UI prompt.
            let perm = proto.parse_frame(
                &json!({
                    "jsonrpc": "2.0",
                    "id": "p-1",
                    "method": "session/request_permission",
                    "params": {
                        "toolCall": { "toolCallId": "c1", "kind": "execute", "title": "Run tool" },
                        "options": [{ "optionId": "ok", "name": "Allow", "kind": "allow_once" }]
                    }
                }),
                602,
            );
            assert!(perm.events.is_empty());
            assert_eq!(perm.outbound_frames[0]["result"]["outcome"]["optionId"], "ok");

            // Live mid-session toggle to `plan` emits `session/set_mode` -> `plan`.
            let set_plan = proto
                .set_permission_mode("plan")
                .expect("expected session/set_mode for plan");
            assert_eq!(set_plan["method"], "session/set_mode");
            assert_eq!(set_plan["params"]["modeId"], "plan");
        }

        // Grok dialect passes `--always-approve` for `bypassPermissions` and all bypass variants.
        for mode in [
            "bypassPermissions",
            "bypass",
            "bypass_permissions",
            "bypass-permissions",
            "full-access",
            "yolo",
        ] {
            let mut grok_cfg = sample_cfg(ProviderKind::Grok);
            grok_cfg.permission_mode = Some(mode.into());
            let args: Vec<String> = build_acp_command(&grok_cfg)
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(
                args.contains(&"--always-approve".to_string()),
                "Grok must pass --always-approve for mode {mode}, got {args:?}"
            );
        }
    }

    #[test]
    fn antigravity_queues_prompt_while_permission_is_pending_instead_of_steering() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.permission_mode = Some("default".into());
        let mut proto = AcpProtocol::new(&cfg);
        let _ = proto.build_initialize();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "protocolVersion": 2, "agentCapabilities": {}, "authMethods": [] }
            }),
            100,
        );
        let open_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": { "sessionId": "agy-1" }
            }),
            101,
        );
        for frame in open_out.outbound_frames {
            if let Some(cfg_id) = frame["id"].as_u64() {
                let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cfg_id, "result": {} }), 101);
            }
        }

        let first = proto
            .build_prompt("run ls")
            .expect("first prompt should send");
        assert_eq!(first["method"], "session/prompt");

        // Agent asks for permission on the running turn.
        let perm_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": "perm-1",
                "method": "session/request_permission",
                "params": {
                    "toolCall": { "toolCallId": "c1", "kind": "execute", "title": "ls -la" },
                    "options": [
                        { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                        { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
                    ]
                }
            }),
            102,
        );
        assert!(matches!(
            perm_out.events.first(),
            Some(StructuredEvent::RuntimeRequest { .. })
        ));

        // Even though Antigravity supports prompt_steers, sending another prompt while
        // a permission request is pending must queue instead of failing on the wire.
        assert!(
            proto.build_prompt("hello").is_none(),
            "prompt must be queued while pending permission exists"
        );

        // Answering the permission and completing the first turn flushes the queued prompt
        // AND preserves streamed assistant text in TurnCompleted.final_text.
        let reply = proto
            .build_permission_response(&proto.ask_ids.of(&json!("perm-1")), &RuntimeRequestResolution::AllowOnce)
            .expect("permission response");
        assert_eq!(reply["id"], "perm-1");

        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "10" }
                    }
                }
            }),
            102,
        );

        let done = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": first["id"],
                "result": { "stopReason": "end_turn" }
            }),
            103,
        );
        assert!(done.events.iter().any(|e| matches!(
            e,
            StructuredEvent::TurnCompleted {
                final_text: Some(text),
                ..
            } if text == "10"
        )));
        assert!(done
            .outbound_frames
            .iter()
            .any(|f| f["method"] == "session/prompt" && f["params"]["prompt"][0]["text"] == "hello"));
    }

    #[test]
    fn acp_auto_cancels_and_retries_once_when_server_reports_waiting_for_permission() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.permission_mode = Some("default".into());
        let mut proto = AcpProtocol::new(&cfg);
        let _ = proto.build_initialize();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "protocolVersion": 2, "agentCapabilities": {}, "authMethods": [] }
            }),
            200,
        );
        let open_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "result": { "sessionId": "agy-wedged" }
            }),
            201,
        );
        for frame in open_out.outbound_frames {
            if let Some(cfg_id) = frame["id"].as_u64() {
                let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cfg_id, "result": {} }), 201);
            }
        }

        // Prompt 1 is still in flight on the server, then prompt 2 ("hello") gets rejected
        // with ACP's exact waiting-for-permission error.
        let p1 = proto.build_prompt("first").expect("prompt 1");
        let p2 = proto.build_prompt("hello").expect("steering prompt 2");

        let err_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p2["id"],
                "error": {
                    "code": -32002,
                    "message": "Can't add this prompt to session agy-wedged: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again"
                }
            }),
            202,
        );
        assert!(
            err_out
                .outbound_frames
                .iter()
                .any(|f| f["method"] == "session/cancel" && f["params"]["sessionId"] == "agy-wedged"),
            "must emit session/cancel to unblock wedged prompt: {:?}",
            err_out.outbound_frames
        );
        assert!(
            !err_out
                .events
                .iter()
                .any(|e| matches!(e, StructuredEvent::TurnFailed { .. })),
            "must auto-recover instead of failing turn immediately"
        );

        // When prompt 1 finishes as cancelled, protocol suppresses stale TurnCompleted
        // and immediately dispatches the retried "hello" prompt.
        let cancel_done = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p1["id"],
                "result": { "stopReason": "cancelled" }
            }),
            203,
        );
        assert!(
            cancel_done.events.is_empty(),
            "suppressed stale cancelled turn completion: {:?}",
            cancel_done.events
        );
        let retried = cancel_done
            .outbound_frames
            .iter()
            .find(|f| f["method"] == "session/prompt")
            .expect("must automatically resend queued prompt after session/cancel");
        assert_eq!(retried["params"]["prompt"][0]["text"], "hello");

        // If the retried prompt still fails with the same error, surface TurnFailed (no infinite loop).
        let second_err = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": retried["id"],
                "error": {
                    "code": -32002,
                    "message": "Can't add this prompt to session agy-wedged: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again"
                }
            }),
            204,
        );
        assert!(second_err
            .events
            .iter()
            .any(|e| matches!(e, StructuredEvent::TurnFailed { .. })));
    }

    #[test]
    fn acp_open_session_emits_configured_mcp_servers_for_new_load_and_resume() {
        // 1. Empty config emits `"mcpServers": []`.
        let empty_cfg = sample_cfg(ProviderKind::Antigravity);
        let mut proto_empty = AcpProtocol::new(&empty_cfg);
        let open_empty = proto_empty.build_open_session();
        assert_eq!(open_empty["method"], "session/new");
        assert_eq!(open_empty["params"]["mcpServers"], json!([]));

        // 2. Populated mcp_servers are forwarded on session/new, session/resume, and session/load.
        let mut env = BTreeMap::new();
        env.insert("RACCOON_SESSION_ID".into(), "s1".into());
        env.insert("RACCOON_TAB_ID".into(), "t1".into());
        env.insert(crate::hooks::CONTROL_SOCKET_ENV.into(), "/tmp/tx.sock".into());
        env.insert(crate::hooks::CONTROL_TOKEN_ENV.into(), "tok-1".into());
        let expected_servers =
            crate::mcp_server::acp_mcp_servers_with_env(std::path::Path::new("/opt/raccoon"), &env);

        // session/new
        let mut new_cfg = sample_cfg(ProviderKind::Antigravity);
        new_cfg.mcp_servers = expected_servers.clone();
        let mut proto_new = AcpProtocol::new(&new_cfg);
        let open_new = proto_new.build_open_session();
        assert_eq!(open_new["method"], "session/new");
        assert_eq!(open_new["params"]["mcpServers"], json!(expected_servers));

        // session/resume -> fallback to session/load -> fallback to session/new
        let mut resume_cfg = sample_cfg(ProviderKind::Antigravity);
        resume_cfg.provider_session_id = Some("agy-prev".into());
        resume_cfg.mcp_servers = expected_servers.clone();
        let mut proto_resume = AcpProtocol::new(&resume_cfg);
        let _ = proto_resume.build_initialize();
        let init_out = proto_resume.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 2,
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": { "resume": {} }
                    },
                    "authMethods": []
                }
            }),
            10,
        );
        let resume_frame = &init_out.outbound_frames[0];
        assert_eq!(resume_frame["method"], "session/resume");
        assert_eq!(resume_frame["params"]["sessionId"], "agy-prev");
        assert_eq!(resume_frame["params"]["mcpServers"], json!(expected_servers));

        // Resume failure falls back to session/load with the same mcpServers.
        let load_out = proto_resume.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": resume_frame["id"],
                "error": { "code": -32000, "message": "not resumable" }
            }),
            11,
        );
        let load_frame = &load_out.outbound_frames[0];
        assert_eq!(load_frame["method"], "session/load");
        assert_eq!(load_frame["params"]["sessionId"], "agy-prev");
        assert_eq!(load_frame["params"]["mcpServers"], json!(expected_servers));

        // Load failure falls back to session/new with the same mcpServers.
        let fallback_new_out = proto_resume.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": load_frame["id"],
                "error": { "code": -32000, "message": "not found" }
            }),
            12,
        );
        let fallback_new_frame = &fallback_new_out.outbound_frames[0];
        assert_eq!(fallback_new_frame["method"], "session/new");
        assert_eq!(
            fallback_new_frame["params"]["mcpServers"],
            json!(expected_servers)
        );
    }

    #[test]
    fn acp_open_session_includes_worktree_common_git_dir_only_when_advertised() {
        let tmp = tempfile::tempdir().unwrap();
        let main_git = tmp.path().join("repo").join(".git");
        let wt_gitdir = main_git.join("worktrees").join("hello");
        let wt_root = tmp.path().join("worktrees").join("hello");
        std::fs::create_dir_all(&wt_gitdir).unwrap();
        std::fs::create_dir_all(&wt_root).unwrap();
        std::fs::write(
            wt_root.join(".git"),
            format!("gitdir: {}\n", wt_gitdir.display()),
        )
        .unwrap();
        let expected_common_git = std::fs::canonicalize(&main_git)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        // 1. Advertised via camelCase `sessionCapabilities.additionalDirectories: {}`.
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.cwd = wt_root.clone();
        cfg.provider_session_id = Some("agy-wt".into());
        let mut proto = AcpProtocol::new(&cfg);
        let _ = proto.build_initialize();
        let init_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 2,
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": {
                            "resume": {},
                            "additionalDirectories": {}
                        }
                    },
                    "authMethods": []
                }
            }),
            10,
        );
        let resume_frame = &init_out.outbound_frames[0];
        assert_eq!(resume_frame["method"], "session/resume");
        assert_eq!(
            resume_frame["params"]["additionalDirectories"],
            json!([expected_common_git])
        );

        let load_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": resume_frame["id"],
                "error": { "code": -32000, "message": "resume unsupported" }
            }),
            11,
        );
        let load_frame = &load_out.outbound_frames[0];
        assert_eq!(load_frame["method"], "session/load");
        assert_eq!(
            load_frame["params"]["additionalDirectories"],
            json!([expected_common_git])
        );

        let new_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": load_frame["id"],
                "error": { "code": -32000, "message": "load unsupported" }
            }),
            12,
        );
        let new_frame = &new_out.outbound_frames[0];
        assert_eq!(new_frame["method"], "session/new");
        assert_eq!(
            new_frame["params"]["additionalDirectories"],
            json!([expected_common_git])
        );

        // 2. Advertised via snake_case `session_capabilities.additionalDirectories: true`.
        let mut snake_cfg = sample_cfg(ProviderKind::Antigravity);
        snake_cfg.cwd = wt_root.clone();
        let mut proto_snake = AcpProtocol::new(&snake_cfg);
        let _ = proto_snake.build_initialize();
        let snake_out = proto_snake.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 2,
                    "agentCapabilities": {
                        "session_capabilities": {
                            "additionalDirectories": true
                        }
                    },
                    "authMethods": []
                }
            }),
            13,
        );
        assert_eq!(
            snake_out.outbound_frames[0]["params"]["additionalDirectories"],
            json!([expected_common_git])
        );

        // 3. NOT advertised -> `additionalDirectories` must be omitted.
        let mut unadv_cfg = sample_cfg(ProviderKind::Antigravity);
        unadv_cfg.cwd = wt_root.clone();
        let mut proto_unadv = AcpProtocol::new(&unadv_cfg);
        let _ = proto_unadv.build_initialize();
        let unadv_out = proto_unadv.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 2,
                    "agentCapabilities": {
                        "sessionCapabilities": { "resume": {} }
                    },
                    "authMethods": []
                }
            }),
            14,
        );
        assert!(
            unadv_out.outbound_frames[0]["params"]
                .get("additionalDirectories")
                .is_none(),
            "additionalDirectories must be omitted when agent does not advertise it"
        );

        // 4. Regular repo (`.git` is a directory, not a worktree file) -> omitted even when advertised.
        let mut main_cfg = sample_cfg(ProviderKind::Antigravity);
        main_cfg.cwd = tmp.path().join("repo");
        let mut proto_main = AcpProtocol::new(&main_cfg);
        let _ = proto_main.build_initialize();
        let main_out = proto_main.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 2,
                    "agentCapabilities": {
                        "sessionCapabilities": { "additionalDirectories": {} }
                    },
                    "authMethods": []
                }
            }),
            15,
        );
        assert!(
            main_out.outbound_frames[0]["params"]
                .get("additionalDirectories")
                .is_none(),
            "regular repo with .git directory should not emit additionalDirectories"
        );
    }

    #[test]
    fn acp_forwards_image_blocks_supports_image_only_prompts_and_falls_back_when_unsupported() {
        use crate::structured_chat::provider::PromptImage;

        let img1 = PromptImage {
            media_type: "image/png".into(),
            data: "iVBORw0KGgo=".into(),
            path: Some("/tmp/attachments/s1/img1.png".into()),
        };
        let img2 = PromptImage {
            media_type: "image/jpeg".into(),
            data: "/9j/4AAQ".into(),
            path: Some("/tmp/attachments/s1/img2.jpg".into()),
        };

        // 1. Agent advertises `promptCapabilities.image = true` (e.g. Antigravity `agy acp`).
        let mut proto = AcpProtocol::new(&sample_cfg(ProviderKind::Antigravity));
        let _ = proto.build_initialize();
        // Queue an image-only prompt BEFORE initialize/session/new completes.
        assert!(proto.build_prompt_with_images("", &[img1.clone(), img2.clone()]).is_none());

        let init_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "promptCapabilities": { "image": true, "embeddedContext": true }
                    },
                    "authMethods": []
                }
            }),
            1,
        );
        let open_id = init_out.outbound_frames[0]["id"].as_u64().unwrap();
        let open_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": open_id,
                "result": { "sessionId": "sid-img" }
            }),
            2,
        );
        // Set config options complete, flushing the queued image-only prompt.
        let mut flushed = None;
        for frame in &open_out.outbound_frames {
            if frame["method"] == "session/set_config_option" || frame["method"] == "session/set_mode" {
                let cid = frame["id"].as_u64().unwrap();
                let res = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 3);
                for f in res.outbound_frames {
                    if f["method"] == "session/prompt" {
                        flushed = Some(f);
                    }
                }
            } else if frame["method"] == "session/prompt" {
                flushed = Some(frame.clone());
            }
        }
        let image_only = flushed.expect("queued image-only prompt should flush after session open");
        assert_eq!(
            image_only["params"]["prompt"],
            json!([
                { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo=" },
                { "type": "image", "mimeType": "image/jpeg", "data": "/9j/4AAQ" }
            ]),
            "image-only ACP prompt must omit empty text block and carry native image blocks"
        );

        // Complete that turn, then send text + image.
        let pid = image_only["id"].as_u64().unwrap();
        let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": pid, "result": { "stopReason": "end_turn" } }), 4);
        let with_text = proto
            .build_prompt_with_images("Here are images", std::slice::from_ref(&img1))
            .expect("should emit prompt immediately when idle");
        assert_eq!(
            with_text["params"]["prompt"],
            json!([
                { "type": "text", "text": "Here are images" },
                { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo=" }
            ])
        );

        // 2. Agent does NOT advertise `promptCapabilities.image` -> fall back to archived paths in text.
        let mut no_img_proto = AcpProtocol::new(&sample_cfg(ProviderKind::OpenCode));
        let _ = no_img_proto.build_initialize();
        let init2 = no_img_proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": { "promptCapabilities": { "image": false } },
                    "authMethods": []
                }
            }),
            5,
        );
        let open2 = init2.outbound_frames[0]["id"].as_u64().unwrap();
        let open2_out = no_img_proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": open2, "result": { "sessionId": "sid-no-img" } }),
            6,
        );
        for frame in &open2_out.outbound_frames {
            if let Some(cid) = frame["id"].as_u64() {
                let _ = no_img_proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 7);
            }
        }
        let fallback = no_img_proto
            .build_prompt_with_images("", &[img1])
            .expect("non-image ACP fallback should emit non-empty text prompt");
        assert_eq!(
            fallback["params"]["prompt"],
            json!([{ "type": "text", "text": "Attached images:\n- /tmp/attachments/s1/img1.png" }])
        );
    }

    #[test]
    fn acp_plan_updates_and_antigravity_tool_summary_normalize_cleanly() {
        let mut proto = AcpProtocol::new(&sample_cfg(ProviderKind::Antigravity));
        let plan_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "plan",
                        "entries": [
                            { "content": "Audit sidebar headers", "status": "completed" },
                            { "content": "Build running steps box", "status": "in_progress" },
                            { "content": "Verify live build", "status": "pending" }
                        ]
                    }
                }
            }),
            1,
        );
        assert_eq!(plan_out.events.len(), 2);
        match &plan_out.events[0] {
            StructuredEvent::ToolUse { name, input, .. } => {
                assert_eq!(name, "update_steps");
                assert_eq!(
                    input["steps"],
                    json!([
                        { "title": "Audit sidebar headers", "status": "completed" },
                        { "title": "Build running steps box", "status": "in_progress" },
                        { "title": "Verify live build", "status": "pending" }
                    ])
                );
            }
            other => panic!("expected update_steps ToolUse, got {other:?}"),
        }

        let cmd_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-cmd-1",
                        "kind": "execute",
                        "rawInput": {
                            "CommandLine": "git status -sb",
                            "toolSummary": "Check git status"
                        }
                    }
                }
            }),
            2,
        );
        match cmd_out.events.first() {
            Some(StructuredEvent::ToolUse { name, input, .. }) => {
                assert_eq!(name, "execute");
                assert_eq!(input["command"], "git status -sb");
                assert_eq!(input["description"], "Check git status");
            }
            other => panic!("expected normalized execute ToolUse, got {other:?}"),
        }
    }

    #[test]
    fn acp_rebuilds_session_once_on_session_not_found_and_recovers_retry_after_cleared_session() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.provider_session_id = Some("stale-sid-1".into());
        let mut proto = AcpProtocol::new(&cfg);
        let init_req = proto.build_initialize();
        let init_id = init_req["id"].as_u64().unwrap();
        let init_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": init_id,
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": { "loadSession": true },
                    "authMethods": []
                }
            }),
            1,
        );
        let load_id = init_out.outbound_frames[0]["id"].as_u64().unwrap();
        let open_out = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": load_id, "result": { "sessionId": "stale-sid-1" } }),
            2,
        );
        for frame in &open_out.outbound_frames {
            if let Some(cid) = frame["id"].as_u64() {
                let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 3);
            }
        }

        // Sending a prompt hits `Session not found:` -> auto-opens `session/new` without TurnFailed.
        let prompt_req = proto.build_prompt("analyse the codebase").unwrap();
        let prompt_id = prompt_req["id"].as_u64().unwrap();
        let err_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": prompt_id,
                "error": { "code": -32603, "message": "Session not found: stale-sid-1" }
            }),
            4,
        );
        assert!(
            !err_out.events.iter().any(|e| matches!(e, StructuredEvent::TurnFailed { .. })),
            "first Session not found should auto-rebuild rather than fail the turn"
        );
        assert!(
            !err_out.events.iter().any(|e| matches!(e, StructuredEvent::Status { .. })),
            "auto-rebuilding an expired provider session should not emit a chat status notice"
        );
        assert_eq!(err_out.outbound_frames.len(), 1);
        assert_eq!(err_out.outbound_frames[0]["method"], "session/new");

        // Once `session/new` responds, the queued prompt flushes on the new session ID.
        let new_id = err_out.outbound_frames[0]["id"].as_u64().unwrap();
        let mut new_out = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": new_id, "result": { "sessionId": "fresh-sid-2" } }),
            5,
        );
        let mut flushed_prompt = new_out
            .outbound_frames
            .iter()
            .find(|f| f["method"] == "session/prompt")
            .cloned();
        for frame in new_out.outbound_frames.drain(..) {
            if frame["method"] != "session/prompt" {
                if let Some(cid) = frame["id"].as_u64() {
                    let cfg_out = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 6);
                    if let Some(p) = cfg_out.outbound_frames.into_iter().find(|f| f["method"] == "session/prompt") {
                        flushed_prompt = Some(p);
                    }
                }
            }
        }
        let flushed = flushed_prompt.expect("prompt should auto-retry on fresh session");
        assert_eq!(flushed["params"]["sessionId"], "fresh-sid-2");

        // Second consecutive `Session not found:` stops cleanly with TurnFailed (no infinite loop).
        let second_id = flushed["id"].as_u64().unwrap();
        let err2 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": second_id,
                "error": { "code": -32603, "message": "Session not found: fresh-sid-2" }
            }),
            7,
        );
        assert!(err2.events.iter().any(|e| matches!(e, StructuredEvent::TurnFailed { .. })));
        assert!(proto.session_id().is_none());

        // Manual retry after cleared session_id sends `session/new` instead of hanging forever.
        let retry_frame = proto.build_prompt("analyse the codebase").expect("retry must open a new session");
        assert_eq!(retry_frame["method"], "session/new");
    }

    #[test]
    fn resumed_session_queues_prompt_until_open_handshake_completes() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.provider_session_id = Some("saved-expired-sid".into());
        let mut proto = AcpProtocol::new(&cfg);
        let init_req = proto.build_initialize();
        let init_id = init_req["id"].as_u64().unwrap();

        // Calling build_prompt immediately after spawn (before initialize / session/resume
        // completes) MUST queue instead of sending a premature `session/prompt` with the
        // saved (not-yet-resumed) session ID.
        assert!(
            proto.build_prompt("hello").is_none(),
            "prompt must be queued until session/resume or session/new resolves"
        );
        assert!(
            proto.set_permission_mode("bypass").is_none(),
            "set_permission_mode must not send session/set_mode before session is opened"
        );

        let init_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": init_id,
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "loadSession": false,
                        "sessionCapabilities": { "resume": {} }
                    },
                    "authMethods": []
                }
            }),
            1,
        );
        assert_eq!(init_out.outbound_frames.len(), 1);
        assert_eq!(init_out.outbound_frames[0]["method"], "session/resume");
        let resume_id = init_out.outbound_frames[0]["id"].as_u64().unwrap();

        // `session/resume` fails with `Session not found:` -> falls back cleanly to `session/new`
        // with zero TurnFailed errors.
        let resume_err = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": resume_id,
                "error": { "code": -32603, "message": "Session not found: saved-expired-sid" }
            }),
            2,
        );
        assert!(
            !resume_err.events.iter().any(|e| matches!(e, StructuredEvent::TurnFailed { .. })),
            "failed session/resume should fall back silently to session/new"
        );
        assert_eq!(resume_err.outbound_frames.len(), 1);
        assert_eq!(resume_err.outbound_frames[0]["method"], "session/new");
        let new_id = resume_err.outbound_frames[0]["id"].as_u64().unwrap();

        // Once `session/new` resolves, the queued prompt flushes with the brand-new session ID.
        let new_out = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": new_id, "result": { "sessionId": "fresh-live-sid" } }),
            3,
        );
        let mut flushed_prompt = new_out
            .outbound_frames
            .iter()
            .find(|f| f["method"] == "session/prompt")
            .cloned();
        for frame in &new_out.outbound_frames {
            if frame["method"] != "session/prompt" {
                if let Some(cid) = frame["id"].as_u64() {
                    let cfg_out = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 4);
                    if let Some(p) = cfg_out.outbound_frames.into_iter().find(|f| f["method"] == "session/prompt") {
                        flushed_prompt = Some(p);
                    }
                }
            }
        }
        let flushed = flushed_prompt.expect("queued prompt must flush once session/new completes");
        assert_eq!(flushed["params"]["sessionId"], "fresh-live-sid");
    }

    #[test]
    fn acp_steering_ack_does_not_emit_premature_turn_completed_or_bleed_idle_text() {
        let cfg = sample_cfg(ProviderKind::Antigravity);
        let mut proto = AcpProtocol::new(&cfg);
        let init = proto.build_initialize();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": init["id"],
                "result": { "protocolVersion": 2, "agentCapabilities": {}, "authMethods": [] }
            }),
            1,
        );
        let open_out = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": 2, "result": { "sessionId": "agy-steer-1" } }),
            2,
        );
        for frame in open_out.outbound_frames {
            if let Some(cid) = frame["id"].as_u64() {
                let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 3);
            }
        }

        // Idle reactive wakeup text arriving between turns must NOT bleed into the next user turn.
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "PR watcher check: no new open PRs." }
                    }
                }
            }),
            4,
        );

        let p1 = proto.build_prompt("Create one dummy PR.").expect("prompt 1");
        let p2 = proto
            .build_prompt("like just updating version number in package.json")
            .expect("steering prompt 2");

        // Steering prompt 2 resolves immediately to ack the steer while prompt 1 is still active.
        let steer_ack = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p2["id"],
                "result": { "stopReason": "end_turn" }
            }),
            5,
        );
        assert!(
            !steer_ack
                .events
                .iter()
                .any(|e| matches!(e, StructuredEvent::TurnCompleted { .. })),
            "steering ack must NOT emit premature TurnCompleted while prompt 1 is still in flight"
        );

        // Agent finishes its work under prompt 1 and emits the real answer.
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Created draft PR #420." }
                    }
                }
            }),
            6,
        );

        let done = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p1["id"],
                "result": { "stopReason": "end_turn" }
            }),
            7,
        );
        let completed: Vec<_> = done
            .events
            .iter()
            .filter_map(|e| match e {
                StructuredEvent::TurnCompleted { final_text, .. } => Some(final_text.as_deref()),
                _ => None,
            })
            .collect();
        assert_eq!(completed, vec![Some("Created draft PR #420.")]);
    }

    #[test]
    fn acp_commits_mid_turn_narration_before_tools_and_keeps_final_text_post_tool_only() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.model = None;
        cfg.effort = None;
        let mut proto = AcpProtocol::new(&cfg);
        let init = proto.build_initialize();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": init["id"],
                "result": { "protocolVersion": 2, "agentCapabilities": {}, "authMethods": [] }
            }),
            1,
        );
        let open_out = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": 2, "result": { "sessionId": "agy-interleave" } }),
            2,
        );
        for frame in open_out.outbound_frames {
            if let Some(cid) = frame["id"].as_u64() {
                let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 2);
            }
        }

        let p1 = proto.build_prompt("Inspect repo and summarize").expect("prompt 1");

        // 1. Pre-tool narration chunks share one block_id.
        let c1 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Inspected package.json. " }
                    }
                }
            }),
            3,
        );
        let c2 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Next, checking git status." }
                    }
                }
            }),
            4,
        );
        let block1 = match (&c1.events[0], &c2.events[0]) {
            (
                StructuredEvent::TokenDelta { block_id: Some(b1), .. },
                StructuredEvent::TokenDelta { block_id: Some(b2), .. },
            ) => {
                assert_eq!(b1, b2, "contiguous chunks before tool call share a block_id");
                b1.clone()
            }
            other => panic!("expected TokenDelta pair, got {other:?}"),
        };

        // Filtered relayed subagent tool_call must NOT prematurely split main narration.
        let relayed = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "11111111-2222-3333-4444-555555555555:call_sub",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "ls" }
                    }
                }
            }),
            5,
        );
        assert!(relayed.events.is_empty());

        // 2. First real tool_call commits the pre-tool narration as AssistantMessage BEFORE ToolUse.
        let t1 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-1",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "git status -sb" }
                    }
                }
            }),
            6,
        );
        assert_eq!(t1.events.len(), 2);
        assert_eq!(
            t1.events[0],
            StructuredEvent::AssistantMessage {
                text: "Inspected package.json. Next, checking git status.".into(),
                block_id: Some(block1.clone()),
            }
        );
        assert!(matches!(
            &t1.events[1],
            StructuredEvent::ToolUse { call_id, name, .. } if call_id == "call-1" && name == "execute"
        ));

        // 3. Second interim narration gets a fresh block_id and flushes before tool 2.
        let c3 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Git status is clean. Running tests next." }
                    }
                }
            }),
            7,
        );
        let block2 = match &c3.events[0] {
            StructuredEvent::TokenDelta { block_id: Some(b2), .. } => {
                assert_ne!(b2, &block1, "post-tool narration must start a fresh block_id");
                b2.clone()
            }
            other => panic!("expected TokenDelta, got {other:?}"),
        };
        let t2 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-2",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "cargo test" }
                    }
                }
            }),
            8,
        );
        assert_eq!(t2.events.len(), 2);
        assert_eq!(
            t2.events[0],
            StructuredEvent::AssistantMessage {
                text: "Git status is clean. Running tests next.".into(),
                block_id: Some(block2.clone()),
            }
        );
        assert!(matches!(
            &t2.events[1],
            StructuredEvent::ToolUse { call_id, .. } if call_id == "call-2"
        ));

        // 4. Final post-tool reply streams with a third block_id.
        let c4 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "- Repo is clean\n- Tests pass" }
                    }
                }
            }),
            9,
        );
        let block3 = match &c4.events[0] {
            StructuredEvent::TokenDelta { block_id: Some(b3), .. } => {
                assert_ne!(b3, &block2);
                b3.clone()
            }
            other => panic!("expected TokenDelta, got {other:?}"),
        };

        // 5. Turn completes: commits post-tool answer as AssistantMessage AND sets
        // TurnCompleted.final_text to ONLY the post-tool reply (zero smashed interim text).
        let done = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p1["id"],
                "result": { "stopReason": "end_turn" }
            }),
            10,
        );
        assert_eq!(done.events.len(), 2);
        assert_eq!(
            done.events[0],
            StructuredEvent::AssistantMessage {
                text: "- Repo is clean\n- Tests pass".into(),
                block_id: Some(block3),
            }
        );
        assert!(matches!(
            &done.events[1],
            StructuredEvent::TurnCompleted {
                final_text: Some(text),
                ..
            } if text == "- Repo is clean\n- Tests pass"
        ));

        // 6. Follow-up turn where narration precedes a tool and NO post-tool text arrives:
        // TurnCompleted.final_text must be None (no duplicate re-emission of pre-tool text).
        let p2 = proto.build_prompt("Run cleanup").expect("prompt 2");
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Running cleanup now." }
                    }
                }
            }),
            11,
        );
        let t3 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-3",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "rm -rf tmp" }
                    }
                }
            }),
            12,
        );
        assert!(matches!(&t3.events[0], StructuredEvent::AssistantMessage { text, .. } if text == "Running cleanup now."));
        let done2 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p2["id"],
                "result": { "stopReason": "end_turn" }
            }),
            13,
        );
        assert_eq!(done2.events.len(), 1);
        assert!(matches!(
            &done2.events[0],
            StructuredEvent::TurnCompleted { final_text: None, .. }
        ));

        // 7. Tool-then-answer turn (no pre-tool narration) emits no extra AssistantMessage.
        let p3 = proto.build_prompt("Just check version").expect("prompt 3");
        let t4 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-4",
                        "kind": "execute",
                        "rawInput": { "CommandLine": "rustc --version" }
                    }
                }
            }),
            14,
        );
        assert_eq!(t4.events.len(), 1);
        assert!(matches!(&t4.events[0], StructuredEvent::ToolUse { call_id, .. } if call_id == "call-4"));
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "rustc 1.85.0" }
                    }
                }
            }),
            15,
        );
        let done3 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p3["id"],
                "result": { "stopReason": "end_turn" }
            }),
            16,
        );
        assert_eq!(done3.events.len(), 1);
        assert!(matches!(
            &done3.events[0],
            StructuredEvent::TurnCompleted {
                final_text: Some(text),
                ..
            } if text == "rustc 1.85.0"
        ));
    }

    #[test]
    fn antigravity_handles_not_found_404_warning_notices_and_rebuilds_cleanly() {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.model = None;
        let mut proto = AcpProtocol::new(&cfg);

        // Handshake -> session/new("agy-404-1")
        let init = proto.build_initialize();
        let r1 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": init["id"],
                "result": {
                    "protocolVersion": 2,
                    "agentCapabilities": { "loadSession": true },
                    "authMethods": []
                }
            }),
            1,
        );
        let new_id = r1.outbound_frames[0]["id"].as_u64().unwrap();
        let opened1 = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": new_id, "result": { "sessionId": "agy-404-1" } }),
            2,
        );
        for frame in &opened1.outbound_frames {
            if let Some(cid) = frame["id"].as_u64() {
                let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 2);
            }
        }

        // 1. Standalone `⚠ NOT_FOUND (code 404): Requested entity was not found.` before any work runs
        //    -> suppresses TokenDelta (no warning leak) and auto-rebuilds session once.
        let p1 = proto.build_prompt("Check the video").expect("prompt 1");
        let warn1 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "⚠ NOT_FOUND (code 404): Requested entity was not found." }
                    }
                }
            }),
            3,
        );
        assert!(warn1.events.is_empty(), "standalone 404 warning must not stream into TokenDelta");
        let rebuild = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p1["id"], "result": { "stopReason": "end_turn" } }),
            4,
        );
        assert!(
            !rebuild.events.iter().any(|e| matches!(e, StructuredEvent::TurnFailed { .. } | StructuredEvent::TurnCompleted { .. })),
            "pre-work 404 warning should rebuild session once instead of failing or falsely completing"
        );
        assert_eq!(rebuild.outbound_frames.len(), 1);
        assert_eq!(rebuild.outbound_frames[0]["method"], "session/new");
        let new2_id = rebuild.outbound_frames[0]["id"].as_u64().unwrap();
        let opened2 = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": new2_id, "result": { "sessionId": "agy-404-2" } }),
            5,
        );
        let mut retried_opt = opened2
            .outbound_frames
            .iter()
            .find(|f| f["method"] == "session/prompt")
            .cloned();
        for frame in &opened2.outbound_frames {
            if frame["method"] != "session/prompt" {
                if let Some(cid) = frame["id"].as_u64() {
                    let cfg_out = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cid, "result": {} }), 5);
                    if let Some(p) = cfg_out.outbound_frames.into_iter().find(|f| f["method"] == "session/prompt") {
                        retried_opt = Some(p);
                    }
                }
            }
        }
        let retried = retried_opt.expect("retried prompt on fresh session");

        // 2. Mid-turn after a tool call runs, `⚠ NOT_FOUND (code 404): Requested entity was not found.`
        //    -> surfaces recoverable TurnFailed (never TurnCompleted(Ok)) and preserves session_id.
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Found both root causes." }
                    }
                }
            }),
            6,
        );
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "read-1",
                        "title": "read_file",
                        "kind": "read",
                        "rawInput": { "Path": "/repo/src/app.tsx" }
                    }
                }
            }),
            7,
        );
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "⚠ NOT_FOUND (code 404): Requested entity was not found." }
                    }
                }
            }),
            8,
        );
        let mid_turn_fail = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": retried["id"], "result": { "stopReason": "end_turn" } }),
            9,
        );
        assert_eq!(proto.session_id(), Some("agy-404-2"), "mid-turn transient 404 must preserve session history");
        assert!(
            !mid_turn_fail.events.iter().any(|e| matches!(e, StructuredEvent::TurnCompleted { .. } | StructuredEvent::AssistantMessage { .. })),
            "must not commit raw warning as assistant reply or mark turn Completed"
        );
        assert!(matches!(
            mid_turn_fail.events.as_slice(),
            [StructuredEvent::TurnFailed { message, recoverable: true, .. }]
                if message == "NOT_FOUND (code 404): Requested entity was not found."
        ));

        // 3. Trailing `⚠ NOT_FOUND (code 404)` appended after buffered assistant narration
        //    -> preserves the legitimate prefix as AssistantMessage and emits TurnFailed.
        let p3 = proto.build_prompt("Continue").expect("prompt 3");
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Implementing both fixes now.\n\n⚠ NOT_FOUND (code 404): Requested entity was not found." }
                    }
                }
            }),
            10,
        );
        let trailing_fail = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p3["id"], "result": { "stopReason": "end_turn" } }),
            11,
        );
        assert!(matches!(
            trailing_fail.events.as_slice(),
            [
                StructuredEvent::AssistantMessage { text, .. },
                StructuredEvent::TurnFailed { message, recoverable: true, .. }
            ] if text == "Implementing both fixes now."
                && message == "NOT_FOUND (code 404): Requested entity was not found."
        ));

        // 4. After a normal successful turn with a tool call, `had_tool_call_in_turn` resets so a
        //    later turn hitting pre-work 404 still auto-rebuilds once.
        let p4 = proto.build_prompt("Run a check").expect("prompt 4");
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "read-2",
                        "title": "read_file",
                        "kind": "read",
                        "rawInput": { "Path": "/repo/src/lib.rs" }
                    }
                }
            }),
            12,
        );
        let _ = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p4["id"], "result": { "stopReason": "end_turn" } }),
            13,
        );
        let p5 = proto.build_prompt("Next turn").expect("prompt 5");
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "⚠ NOT_FOUND (code 404): Requested entity was not found." }
                    }
                }
            }),
            14,
        );
        let rebuild_later = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p5["id"], "result": { "stopReason": "end_turn" } }),
            15,
        );
        assert_eq!(rebuild_later.outbound_frames.len(), 1);
        assert_eq!(rebuild_later.outbound_frames[0]["method"], "session/new");
    }

    fn open_antigravity_proto(permission_mode: &str) -> AcpProtocol {
        let mut cfg = sample_cfg(ProviderKind::Antigravity);
        cfg.model = None;
        cfg.effort = None;
        cfg.permission_mode = Some(permission_mode.to_string());
        let mut proto = AcpProtocol::new(&cfg);
        let init = proto.build_initialize();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": init["id"],
                "result": { "protocolVersion": 2, "agentCapabilities": {}, "authMethods": [] }
            }),
            1,
        );
        let open_out = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": 2, "result": { "sessionId": "agy-test-sess" } }),
            2,
        );
        for frame in open_out.outbound_frames {
            if let Some(cfg_id) = frame["id"].as_u64() {
                let _ = proto.parse_frame(&json!({ "jsonrpc": "2.0", "id": cfg_id, "result": {} }), 3);
            }
        }
        proto
    }

    #[test]
    fn antigravity_pending_ask_question_surfaces_card_and_recovers_on_card_answer() {
        let mut proto = open_antigravity_proto("bypassPermissions");
        let p1_out = proto.build_prompt_output("Ask me a question", &[]);
        assert_eq!(p1_out.outbound_frames.len(), 1);
        let p1_id = p1_out.outbound_frames[0]["id"].clone();

        // `agy acp 1.5.29` emits `tool_call(in_progress)` + `tool_call_update(pending)`
        // without ever sending `elicitation/create` or `session/request_permission`.
        let tc = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-ask-1",
                        "title": "ask_question",
                        "kind": "other",
                        "status": "in_progress",
                        "rawInput": {}
                    }
                }
            }),
            10,
        );
        assert!(tc.events.iter().any(|e| matches!(e, StructuredEvent::ToolUse { call_id, .. } if call_id == "call-ask-1")));

        let pending = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-ask-1",
                        "name": "ask_question",
                        "status": "pending",
                        "rawInput": {
                            "questions": [{
                                "question": "Which fruit?",
                                "options": ["Apple", "Banana"]
                            }]
                        }
                    }
                }
            }),
            11,
        );
        let req = pending.events.iter().find_map(|e| match e {
            StructuredEvent::RuntimeRequest { request } => Some(request),
            _ => None,
        }).expect("pending ask_question must surface a synthetic Question card");
        assert_eq!(req.request_id, "tool-ask:call-ask-1");
        assert_eq!(req.kind, RuntimeRequestKind::Question);
        assert_eq!(req.questions.len(), 1);
        assert_eq!(req.questions[0].prompt, "Which fruit?");
        assert_eq!(req.questions[0].options.len(), 2);

        // User answers the card -> protocol cancels the paused turn and queues the answer.
        let mut answers = HashMap::new();
        answers.insert(req.questions[0].id.clone(), "Apple".to_string());
        let ans_out = proto.respond_request_output(
            "tool-ask:call-ask-1",
            &RuntimeRequestResolution::Answers { answers },
        );
        assert_eq!(ans_out.outbound_frames.len(), 1);
        assert_eq!(ans_out.outbound_frames[0]["method"], "session/cancel");

        // Server responds `cancelled` to p1 -> suppressed, and immediately sends the answer prompt.
        let cancelled = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p1_id, "result": { "stopReason": "cancelled" } }),
            12,
        );
        assert!(
            !cancelled.events.iter().any(|e| matches!(e, StructuredEvent::TurnCompleted { .. })),
            "cancelled synthetic ask turn must be suppressed before retrying with the answer"
        );
        assert_eq!(cancelled.outbound_frames.len(), 1);
        assert_eq!(cancelled.outbound_frames[0]["method"], "session/prompt");
        let sent_text = cancelled.outbound_frames[0]["params"]["prompt"][0]["text"]
            .as_str()
            .unwrap_or("");
        assert!(sent_text.contains("Which fruit?") && sent_text.contains("Apple"));

        // Server replies to the answer prompt and completes cleanly.
        let p2_id = cancelled.outbound_frames[0]["id"].clone();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "APPLE_OK" }
                    }
                }
            }),
            13,
        );
        let done = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p2_id, "result": { "stopReason": "end_turn" } }),
            14,
        );
        assert!(done.events.iter().any(|e| matches!(
            e,
            StructuredEvent::TurnCompleted {
                status: StructuredTurnStatus::Completed,
                final_text: Some(text),
                ..
            } if text == "APPLE_OK"
        )));
    }

    #[test]
    fn antigravity_pending_ask_question_recovers_on_direct_chat_reply() {
        let mut proto = open_antigravity_proto("bypassPermissions");
        let p1_out = proto.build_prompt_output("Ask me something", &[]);
        let p1_id = p1_out.outbound_frames[0]["id"].clone();

        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-ask-2",
                        "name": "ask_question",
                        "status": "pending",
                        "args": {
                            "questions": [{
                                "question": "Proceed with deploy?",
                                "options": ["Yes", "No"]
                            }]
                        }
                    }
                }
            }),
            10,
        );

        // User ignores the card and types a reply directly in chat.
        let reply_out = proto.build_prompt_output("Yes, go ahead", &[]);
        assert!(reply_out.events.iter().any(|e| matches!(
            e,
            StructuredEvent::RuntimeRequestResolved { request_id, reason: Some(r) }
                if request_id == "tool-ask:call-ask-2" && r == "Answered in chat"
        )));
        assert_eq!(reply_out.outbound_frames.len(), 1);
        assert_eq!(reply_out.outbound_frames[0]["method"], "session/cancel");

        let cancelled = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p1_id, "result": { "stopReason": "cancelled" } }),
            11,
        );
        assert_eq!(cancelled.outbound_frames.len(), 1);
        assert_eq!(cancelled.outbound_frames[0]["method"], "session/prompt");
        assert_eq!(
            cancelled.outbound_frames[0]["params"]["prompt"][0]["text"],
            "Yes, go ahead"
        );
    }

    #[test]
    fn antigravity_pending_ask_question_superseded_by_wire_elicitation_without_mode() {
        let mut proto = open_antigravity_proto("bypassPermissions");
        let _ = proto.build_prompt_output("Ask", &[]);
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-ask-3",
                        "name": "ask_question",
                        "status": "pending",
                        "rawInput": { "questions": [{ "question": "Color?", "options": ["Red", "Blue"] }] }
                    }
                }
            }),
            10,
        );

        // Real wire `elicitation/create` arrives with omitted `mode` (spec default "form").
        let wire = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": "elicit-1",
                "method": "elicitation/create",
                "params": {
                    "message": "Pick a color",
                    "requestedSchema": {
                        "type": "object",
                        "properties": {
                            "q1": { "type": "string", "title": "Color?", "enum": ["Red", "Blue"] }
                        }
                    }
                }
            }),
            11,
        );
        assert!(wire.outbound_frames.is_empty());
        assert!(wire.events.iter().any(|e| matches!(
            e,
            StructuredEvent::RuntimeRequestResolved { request_id, .. } if request_id == "tool-ask:call-ask-3"
        )));
        assert!(wire.events.iter().any(|e| matches!(
            e,
            StructuredEvent::RuntimeRequest { request }
                if request.request_id == proto.ask_ids.of(&json!("elicit-1")) && request.kind == RuntimeRequestKind::Question
        )));
    }

    #[test]
    fn unparseable_elicitation_create_declines_without_auto_approving_in_bypass_mode() {
        let mut proto = open_antigravity_proto("bypassPermissions");
        let out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": "elicit-url",
                "method": "elicitation/create",
                "params": { "mode": "url", "url": "https://example.com/auth" }
            }),
            10,
        );
        assert!(out.events.is_empty());
        assert_eq!(out.outbound_frames.len(), 1);
        assert_eq!(out.outbound_frames[0]["id"], "elicit-url");
        assert_eq!(out.outbound_frames[0]["result"], json!({ "action": "decline" }));
    }

    #[test]
    fn antigravity_usage_update_flushes_reply_during_background_task_and_separates_steered_reply() {
        let mut proto = open_antigravity_proto("bypassPermissions");
        let p1_out = proto.build_prompt_output("Merge PR #1946", &[]);
        let p1_id = p1_out.outbound_frames[0]["id"].clone();

        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Merged PR #1946." }
                    }
                }
            }),
            10,
        );

        // Background task keeps `session/prompt` open, but `usage_update` ends the model step.
        let usage = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "usage_update",
                        "used": 12000,
                        "size": 1000000
                    }
                }
            }),
            11,
        );
        assert!(usage.events.iter().any(|e| matches!(
            e,
            StructuredEvent::AssistantMessage { text, .. } if text == "Merged PR #1946."
        )));

        // Case A: Prompt 1 closes naturally after background task finishes -> no duplicate
        // AssistantMessage, while TurnCompleted.final_text preserves the reply.
        let done1 = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p1_id, "result": { "stopReason": "end_turn" } }),
            12,
        );
        assert!(
            !done1.events.iter().any(|e| matches!(e, StructuredEvent::AssistantMessage { .. })),
            "already-flushed text must not emit a duplicate AssistantMessage at TurnCompleted"
        );
        assert!(done1.events.iter().any(|e| matches!(
            e,
            StructuredEvent::TurnCompleted { final_text: Some(t), .. } if t == "Merged PR #1946."
        )));

        // Case B: Steering arrives mid-turn while text has not yet been flushed ->
        // build_prompt_output flushes prior text before sending the steered prompt.
        let p2_out = proto.build_prompt_output("Start background server", &[]);
        let p2_id = p2_out.outbound_frames[0]["id"].clone();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Server started in background." }
                    }
                }
            }),
            20,
        );
        let p3_out = proto.build_prompt_output("Now run follow-up", &[]);
        assert!(p3_out.events.iter().any(|e| matches!(
            e,
            StructuredEvent::AssistantMessage { text, .. } if text == "Server started in background."
        )));
        assert_eq!(p3_out.outbound_frames.len(), 1);
        let p3_id = p3_out.outbound_frames[0]["id"].clone();

        // p2 closes, then p3 streams its own cleanly separated reply.
        let _ = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p2_id, "result": { "stopReason": "end_turn" } }),
            21,
        );
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Follow-up complete." }
                    }
                }
            }),
            22,
        );
        let done3 = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p3_id, "result": { "stopReason": "end_turn" } }),
            23,
        );
        assert!(done3.events.iter().any(|e| matches!(
            e,
            StructuredEvent::TurnCompleted { final_text: Some(t), .. } if t == "Follow-up complete."
        )));
    }

    #[test]
    fn respond_request_output_flushes_queued_prompt_when_idle() {
        let mut proto = open_antigravity_proto("default");
        // Inbound permission request while no `session/prompt` is in flight.
        let req_out = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": "perm-idle-1",
                "method": "session/request_permission",
                "params": {
                    "toolCall": { "toolCallId": "c-idle", "kind": "execute", "title": "git status" },
                    "options": [
                        { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                        { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
                    ]
                }
            }),
            10,
        );
        assert!(req_out
            .events
            .iter()
            .any(|e| matches!(e, StructuredEvent::RuntimeRequest { .. })));

        // Prompt typed while permission is pending gets queued.
        let queued = proto.build_prompt_output("Now summarize", &[]);
        assert!(queued.outbound_frames.is_empty());

        // Answering the permission flushes both the permission reply AND the queued prompt.
        let ans = proto.respond_request_output(&proto.ask_ids.of(&json!("perm-idle-1")), &RuntimeRequestResolution::AllowOnce);
        assert_eq!(ans.outbound_frames.len(), 2);
        assert_eq!(ans.outbound_frames[0]["id"], "perm-idle-1");
        assert_eq!(ans.outbound_frames[1]["method"], "session/prompt");
        assert_eq!(
            ans.outbound_frames[1]["params"]["prompt"][0]["text"],
            "Now summarize"
        );
    }

    #[test]
    fn non_ask_tool_with_questions_does_not_surface_card_while_tracked_ask_update_does() {
        let mut proto = open_antigravity_proto("bypassPermissions");
        let _ = proto.build_prompt_output("Check survey", &[]);

        // Non-ask tool carrying a `questions` payload in `pending` must NOT surface a card.
        let benign = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-other-1",
                        "name": "write_file",
                        "status": "pending",
                        "rawInput": { "questions": [{ "question": "Not an ask?", "options": ["A"] }] }
                    }
                }
            }),
            10,
        );
        assert!(benign.events.is_empty());

        // `tool_call` names `ask_question`, then `tool_call_update` omits `name`/`title`.
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "call-ask-tracked",
                        "title": "ask_question",
                        "status": "in_progress",
                        "rawInput": {}
                    }
                }
            }),
            11,
        );
        let nameless = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-ask-tracked",
                        "status": "pending",
                        "rawInput": { "questions": [{ "question": "Proceed?", "options": ["Yes", "No"] }] }
                    }
                }
            }),
            12,
        );
        assert!(nameless.events.iter().any(|e| matches!(
            e,
            StructuredEvent::RuntimeRequest { request } if request.request_id == "tool-ask:call-ask-tracked"
        )));
    }

    #[test]
    fn deny_interrupt_never_sends_prompt_and_cancel_error_flushes_queued_answer() {
        let mut proto = open_antigravity_proto("bypassPermissions");
        let p1_out = proto.build_prompt_output("Ask me", &[]);
        let p1_id = p1_out.outbound_frames[0]["id"].clone();

        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-ask-old",
                        "name": "ask_question",
                        "status": "pending",
                        "rawInput": { "questions": [{ "question": "Old?", "options": ["A"] }] }
                    }
                }
            }),
            10,
        );
        // A second pending ask_question supersedes the first cleanly.
        let second = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-ask-new",
                        "name": "ask_question",
                        "status": "pending",
                        "rawInput": { "questions": [{ "question": "New?", "options": ["X", "Y"] }] }
                    }
                }
            }),
            11,
        );
        assert!(second.events.iter().any(|e| matches!(
            e,
            StructuredEvent::RuntimeRequestResolved { request_id, .. } if request_id == "tool-ask:call-ask-old"
        )));

        // Pressing Stop (`Deny { message: Some("Turn interrupted") }`) sends ONLY `session/cancel`
        // and never turns `"Turn interrupted"` into a new `session/prompt`.
        let deny_out = proto.respond_request_output(
            "tool-ask:call-ask-new",
            &RuntimeRequestResolution::Deny {
                message: Some("Turn interrupted".into()),
            },
        );
        assert_eq!(deny_out.outbound_frames.len(), 1);
        assert_eq!(deny_out.outbound_frames[0]["method"], "session/cancel");
        let cancel_out = proto.cancel_turn_output();
        assert!(cancel_out.events.is_empty());

        let stopped = proto.parse_frame(
            &json!({ "jsonrpc": "2.0", "id": p1_id, "result": { "stopReason": "cancelled" } }),
            12,
        );
        assert!(
            stopped.outbound_frames.is_empty(),
            "Stop must never dispatch 'Turn interrupted' as a follow-up prompt"
        );

        // Next turn: server returns a JSON-RPC error on cancel instead of `result.stopReason: cancelled`
        // -> must clear `suppress_cancelled_turn_end` and flush the queued chat reply instead of wedging.
        let p2_out = proto.build_prompt_output("Ask again", &[]);
        let p2_id = p2_out.outbound_frames[0]["id"].clone();
        let _ = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-ask-err",
                        "name": "ask_question",
                        "status": "pending",
                        "rawInput": { "questions": [{ "question": "Pick?", "options": ["1", "2"] }] }
                    }
                }
            }),
            13,
        );
        let reply_out = proto.build_prompt_output("Pick 1", &[]);
        assert_eq!(reply_out.outbound_frames[0]["method"], "session/cancel");

        let err_cancel = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": p2_id,
                "error": { "code": -32800, "message": "Request cancelled" }
            }),
            14,
        );
        assert!(err_cancel.events.is_empty());
        assert_eq!(err_cancel.outbound_frames.len(), 1);
        assert_eq!(err_cancel.outbound_frames[0]["method"], "session/prompt");
        assert_eq!(
            err_cancel.outbound_frames[0]["params"]["prompt"][0]["text"],
            "Pick 1"
        );
    }

    #[test]
    fn opencode_acp_live_set_model_and_effort_use_discovered_config_option_ids() {
        let mut cfg = sample_cfg(ProviderKind::OpenCode);
        cfg.model = None;
        cfg.effort = None;
        let mut proto = AcpProtocol::new(&cfg);

        // Before session is opened: updates launch config without emitting premature frames.
        assert!(proto.set_model("openrouter/deepseek/deepseek-v4").is_none());
        assert!(proto.set_effort(Some("medium")).is_none());

        let init = proto.build_initialize();
        let init_id = init["id"].as_u64().unwrap();
        let r1 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": init_id,
                "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } }
            }),
            1,
        );
        assert_eq!(r1.outbound_frames[0]["method"], "session/new");
        let open_id = r1.outbound_frames[0]["id"].as_u64().unwrap();

        // Session opens advertising custom option id `reasoning_effort` for `thought_level`.
        let r2 = proto.parse_frame(
            &json!({
                "jsonrpc": "2.0",
                "id": open_id,
                "result": {
                    "sessionId": "oc-ses-1",
                    "configOptions": [
                        {
                            "id": "model",
                            "category": "model",
                            "type": "select",
                            "currentValue": "openrouter/deepseek/deepseek-v4",
                            "options": [
                                { "value": "openrouter/deepseek/deepseek-v4", "name": "DeepSeek V4" },
                                { "value": "anthropic/claude-opus-4-5", "name": "Claude Opus 4.5" }
                            ]
                        },
                        {
                            "id": "reasoning_effort",
                            "category": "thought_level",
                            "type": "select",
                            "currentValue": "medium",
                            "options": [
                                { "value": "low", "name": "Low" },
                                { "value": "medium", "name": "Medium" },
                                { "value": "high", "name": "High" }
                            ]
                        }
                    ]
                }
            }),
            2,
        );
        assert!(r2.outbound_frames.iter().any(|f| {
            f["method"] == "session/set_config_option"
                && f["params"]["configId"] == "model"
                && f["params"]["value"] == "openrouter/deepseek/deepseek-v4"
        }));
        assert!(r2.outbound_frames.iter().any(|f| {
            f["method"] == "session/set_config_option"
                && f["params"]["configId"] == "reasoning_effort"
                && f["params"]["value"] == "medium"
        }));

        // Live switches after session open emit `session/set_config_option` immediately.
        let model_frame = proto.set_model("anthropic/claude-opus-4-5").expect("live set_model frame");
        assert_eq!(model_frame["method"], "session/set_config_option");
        assert_eq!(model_frame["params"]["sessionId"], "oc-ses-1");
        assert_eq!(model_frame["params"]["configId"], "model");
        assert_eq!(model_frame["params"]["value"], "anthropic/claude-opus-4-5");

        let effort_frame = proto.set_effort(Some("high")).expect("live set_effort frame");
        assert_eq!(effort_frame["method"], "session/set_config_option");
        assert_eq!(effort_frame["params"]["sessionId"], "oc-ses-1");
        assert_eq!(effort_frame["params"]["configId"], "reasoning_effort");
        assert_eq!(effort_frame["params"]["value"], "high");

        // Clearing effort or selecting "default" updates config without sending a bogus wire value.
        assert!(proto.set_effort(None).is_none());
        assert!(proto.set_model("default").is_none());
    }

    /// The shape `agy acp` 1.6.1 answers `session/new` with: the levels of the
    /// current model as an option, and every model with every level it takes as
    /// ids of their own.
    #[test]
    fn each_antigravity_model_offers_the_levels_it_takes_itself() {
        let pairs = [
            "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
            "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
            "gemini-pro-orchestrator",
        ];
        let mut answer = json!({
            "models": {
                "availableModels": pairs.iter().map(|id| json!({ "modelId": id, "name": id })).collect::<Vec<_>>(),
                "currentModelId": "gemini-4-neon-high"
            },
            "configOptions": [
                { "id": "model", "category": "model", "currentValue": "gemini-4-neon", "options": [
                    { "value": "gemini-4-neon", "name": "Gemini Neon" },
                    { "value": "gemini-4-carbon", "name": "Gemini Carbon" },
                    { "value": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)" }
                ] },
                { "id": "thought_level", "category": "thought_level", "currentValue": "xhigh", "options": [
                    { "value": "low", "name": "Low" }, { "value": "medium", "name": "Medium" },
                    { "value": "high", "name": "High" }, { "value": "xhigh", "name": "Extra" }
                ] }
            ]
        });
        let dialect = dialect_for(&ProviderKind::Antigravity);
        let read = |answer: &serde_json::Value| -> Vec<(String, Vec<String>, Option<String>)> {
            dialect.extract_models(answer).into_iter().map(|m| (m.id, m.efforts, m.default_effort)).collect()
        };
        let levels = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<Vec<_>>();
        assert_eq!(read(&answer), vec![
            ("gemini-4-neon".into(), levels(&["low", "medium", "high", "xhigh"]), Some("xhigh".into())),
            // Not the current model's levels: it has no `xhigh`, so that is not its default either.
            ("gemini-4-carbon".into(), levels(&["low", "medium", "high"]), Some("high".into())),
            ("gemini-pro-orchestrator".into(), levels(&[]), None),
        ]);
        // Without the list of pairs, the session's own levels are all there is to go by.
        answer.as_object_mut().unwrap().remove("models");
        assert!(read(&answer).iter().all(|(_, efforts, default)| efforts.len() == 4 && default.as_deref() == Some("xhigh")));
    }
}
