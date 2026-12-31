//! Pure-Rust Codex Cloud driver implementing [`StructuredProvider`].
//!
//! Drives the official `codex` CLI (`codex exec --cloud --json -` for the first
//! turn and `codex exec resume --cloud --json <thread_id> -` for follow-ups),
//! writing prompts over stdin so message text never appears in process
//! arguments and sending `SIGINT` on cancel so Codex forwards interruption to
//! its cloud run cleanly.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use anyhow::{bail, Context};
use serde_json::{json, Value};

use crate::structured_chat::provider::{
    apply_config_env, apply_login_path, resolve_command_binary, PromptImage, ProviderCapabilities,
    ProviderKind, StructuredEvent, StructuredProvider, StructuredSessionConfig,
    StructuredTurnStatus, ToolCallStatus,
};
use crate::structured_chat::runtime_request::RuntimeRequestResolution;
use crate::structured_chat::vendor_cloud::store::{
    with_stopped_start_context, VendorCloudThread, VendorCloudThreadStore,
};
use crate::structured_chat::vendor_cloud::{
    strip_codex_non_subscription_env, tail_chars, VendorCloudErrorKind,
};

const STDERR_TAIL_CHARS: usize = 2_000;

/// Parsed event from one JSONL line emitted by `codex exec --cloud --json`.
#[derive(Debug, Clone, PartialEq)]
pub enum CodexCloudEvent {
    ThreadStarted { thread_id: String },
    TurnStarted,
    AgentMessage { id: String, text: String },
    ToolItem { id: String, name: String, input: Value, output: Option<String>, is_error: bool },
    TurnCompleted,
    Failed { message: String },
}

/// Parse one stdout line from `codex exec --json`.
///
/// Non-JSON progress text and informational events that TerminalX does not
/// render return `None`.
pub fn parse_codex_cloud_event(line: &str) -> Option<CodexCloudEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let event: Value = serde_json::from_str(trimmed).ok()?;
    let kind = event.get("type")?.as_str()?;
    match kind {
        "thread.started" => {
            let thread_id = event.get("thread_id")?.as_str()?.trim();
            if thread_id.is_empty() {
                None
            } else {
                Some(CodexCloudEvent::ThreadStarted {
                    thread_id: thread_id.to_string(),
                })
            }
        }
        "turn.started" => Some(CodexCloudEvent::TurnStarted),
        "turn.completed" => Some(CodexCloudEvent::TurnCompleted),
        "turn.failed" | "error" => {
            let message = event
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| {
                    event
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("")
                .to_string();
            Some(CodexCloudEvent::Failed { message })
        }
        "item.completed" => {
            let item = event.get("item")?;
            let item_type = item.get("type")?.as_str()?;
            let id = item.get("id")?.as_str()?.to_string();
            match item_type {
                "agent_message" => {
                    let text = item.get("text")?.as_str()?.to_string();
                    Some(CodexCloudEvent::AgentMessage { id, text })
                }
                "command_execution" => {
                    let command = item
                        .get("command")
                        .and_then(Value::as_str)
                        .unwrap_or("shell");
                    let output = item
                        .get("aggregated_output")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let exit_code = item.get("exit_code").and_then(Value::as_i64);
                    let is_error = exit_code.is_some_and(|c| c != 0)
                        || item.get("status").and_then(Value::as_str) == Some("failed");
                    Some(CodexCloudEvent::ToolItem {
                        id,
                        name: "Bash".to_string(),
                        input: json!({ "command": command }),
                        output,
                        is_error,
                    })
                }
                _ => None,
            }
        }
        _ => None,
    }
}

/// Build the CLI arguments for starting or resuming a Codex Cloud turn.
///
/// `-` reads the prompt from stdin so message contents never appear in OS
/// process listings and require no shell quoting.
pub fn codex_cloud_args(
    thread_id: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Vec<String> {
    let mut args = Vec::with_capacity(12);
    args.push("exec".to_string());
    if thread_id.is_some() {
        args.push("resume".to_string());
    }
    args.push("--cloud".to_string());
    args.push("--json".to_string());
    if let Some(m) = model.map(str::trim).filter(|m| !m.is_empty()) {
        args.push("--model".to_string());
        args.push(m.to_string());
    }
    if let Some(e) = effort.map(str::trim).filter(|e| !e.is_empty()) {
        args.push("--effort".to_string());
        args.push(e.to_string());
    }
    if let Some(tid) = thread_id {
        args.push(tid.to_string());
    }
    args.push("-".to_string());
    args
}

/// Classify a Codex Cloud error message as busy, signed-out, or generic failure.
pub fn classify_codex_cloud_error(message: &str) -> VendorCloudErrorKind {
    let lower = message.to_ascii_lowercase();
    if lower.contains("already has an active turn") {
        return VendorCloudErrorKind::Busy;
    }
    if lower.contains("not logged in")
        || lower.contains("codex login")
        || lower.contains("401")
        || lower.contains("unauthorized")
    {
        return VendorCloudErrorKind::SignedOut;
    }
    VendorCloudErrorKind::Failed
}

struct ActiveTurn {
    pid: u32,
    stopping: Arc<AtomicBool>,
}

struct DriverState {
    thread: VendorCloudThread,
    model: Option<String>,
    effort: Option<String>,
    active: Option<ActiveTurn>,
    turn_counter: u64,
}

type EventFn = Arc<dyn Fn(StructuredEvent) + Send + Sync>;

/// Pure-Rust Codex Cloud [`StructuredProvider`] driver.
pub struct CodexCloudDriver {
    config: StructuredSessionConfig,
    binary: PathBuf,
    store: Option<VendorCloudThreadStore>,
    state: Arc<Mutex<DriverState>>,
    alive: Arc<AtomicBool>,
    on_event: EventFn,
}

impl CodexCloudDriver {
    /// Static capability description advertised by `StructuredChatEngine`.
    pub fn capabilities_static() -> ProviderCapabilities {
        ProviderCapabilities {
            provider: ProviderKind::CodexCloud.as_str().to_string(),
            transport: "codex-cloud-cli".to_string(),
            token_streaming: false,
            thinking_streaming: false,
            structured_approvals: false,
            structured_questions: false,
            structured_cancel: true,
            pooled_server: false,
            ollama_override: false,
            uses_pty: false,
            supports_steering: false,
            supports_thinking_levels: true,
            supports_elicitation_forms: false,
            supports_subagents: false,
            supports_reactive_wakeups: false,
            supports_dynamic_models: false,
            supports_openrouter: false,
        }
    }

    /// Create a Codex Cloud driver using the default TerminalX state store.
    pub fn new(
        config: StructuredSessionConfig,
        on_event: impl Fn(StructuredEvent) + Send + Sync + 'static,
    ) -> anyhow::Result<Self> {
        Self::with_store(config, VendorCloudThreadStore::default_store(), on_event)
    }

    /// Create a Codex Cloud driver backed by an explicit state store (for tests).
    pub fn with_store(
        config: StructuredSessionConfig,
        store: Option<VendorCloudThreadStore>,
        on_event: impl Fn(StructuredEvent) + Send + Sync + 'static,
    ) -> anyhow::Result<Self> {
        let binary = resolve_command_binary(config.binary.as_ref(), "codex");
        let mut thread = store
            .as_ref()
            .and_then(|s| s.read(&config.session_id, &config.tab_id).ok().flatten())
            .unwrap_or_default();
        if thread.thread_id.is_none() {
            thread.thread_id = config.provider_session_id.clone();
        }
        let state = DriverState {
            thread,
            model: config.model.clone(),
            effort: config.effort.clone(),
            active: None,
            turn_counter: 0,
        };
        Ok(Self {
            config,
            binary,
            store,
            state: Arc::new(Mutex::new(state)),
            alive: Arc::new(AtomicBool::new(true)),
            on_event: Arc::new(on_event),
        })
    }

    fn persist_thread(&self, thread: &VendorCloudThread) {
        if let Some(store) = &self.store {
            if let Err(err) = store.write(&self.config.session_id, &self.config.tab_id, thread) {
                log::warn!("persist codex cloud thread state: {err:#}");
            }
        }
    }

    fn build_command(
        &self,
        thread_id: Option<&str>,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Command {
        let mut cmd = crate::binpath::command_for(&self.binary);
        cmd.current_dir(&self.config.cwd);
        for arg in &self.config.extra_args {
            cmd.arg(arg);
        }
        cmd.args(codex_cloud_args(thread_id, model, effort));
        apply_config_env(&mut cmd, &self.config.env);
        strip_codex_non_subscription_env(&mut cmd);
        apply_login_path(&mut cmd, &self.binary, &self.config.env);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Spawn in its own session/process group so stopping TerminalX or
        // signalling our group never bypasses the graceful SIGINT handoff.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: `setsid()` is async-signal-safe and called immediately
            // between `fork` and `exec`.
            unsafe {
                cmd.pre_exec(|| {
                    let _ = libc::setsid();
                    Ok(())
                });
            }
        }
        cmd
    }
}

impl StructuredProvider for CodexCloudDriver {
    fn kind(&self) -> ProviderKind {
        ProviderKind::CodexCloud
    }

    fn capabilities(&self) -> ProviderCapabilities {
        Self::capabilities_static()
    }

    fn send_prompt(&self, prompt: &str) -> anyhow::Result<()> {
        self.send_prompt_with_images(prompt, &[])
    }

    fn send_prompt_with_images(&self, prompt: &str, images: &[PromptImage]) -> anyhow::Result<()> {
        if !images.is_empty() {
            bail!("Cloud chats can't take images yet. Remove the image and send the message again.");
        }
        if !self.alive.load(Ordering::Acquire) {
            bail!("This Codex Cloud session is closed.");
        }
        if prompt.trim().is_empty() {
            bail!("The message has no text.");
        }

        let (thread_id, model, effort, delivery_text, turn_id) = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.active.is_some() {
                bail!("A Codex Cloud turn is already running in this tab.");
            }
            st.turn_counter += 1;
            let turn_id = format!("codex-cloud-turn-{}", st.turn_counter);
            let existing_thread = st.thread.thread_id.clone();
            let delivery_text = match st.thread.stopped_start.as_deref() {
                Some(stopped) if existing_thread.is_none() => {
                    with_stopped_start_context(stopped, prompt)
                }
                _ => prompt.to_string(),
            };
            st.thread.unsettled = true;
            if existing_thread.is_none() {
                st.thread.stopped_start = Some(match st.thread.stopped_start.take() {
                    Some(prev) => format!("{prev}\n\n{prompt}"),
                    None => prompt.to_string(),
                });
            } else {
                st.thread.stopped_start = None;
            }
            let thread_snapshot = st.thread.clone();
            self.persist_thread(&thread_snapshot);
            (
                existing_thread,
                st.model.clone(),
                st.effort.clone(),
                delivery_text,
                turn_id,
            )
        };

        let mut cmd = self.build_command(
            thread_id.as_deref(),
            model.as_deref(),
            effort.as_deref(),
        );
        let mut child: Child = cmd.spawn().with_context(|| {
            format!(
                "start Codex Cloud CLI ({})",
                self.binary.display()
            )
        })?;
        let pid = child.id();
        let stopping = Arc::new(AtomicBool::new(false));
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.active = Some(ActiveTurn {
                pid,
                stopping: Arc::clone(&stopping),
            });
        }

        // Write prompt via stdin and close so `codex exec ... -` starts immediately.
        if let Some(mut stdin) = child.stdin.take() {
            let payload = delivery_text.into_bytes();
            let _ = stdin.write_all(&payload);
            let _ = stdin.flush();
            drop(stdin);
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let on_event = Arc::clone(&self.on_event);
        let state = Arc::clone(&self.state);
        let store = self.store.clone();
        let session_id = self.config.session_id.clone();
        let tab_id = self.config.tab_id.clone();
        let initial_thread_id = thread_id.clone();
        let initial_model = model.clone();

        on_event(StructuredEvent::TurnStarted {
            turn_id: Some(turn_id.clone()),
            provider_session_id: initial_thread_id.clone(),
            model: initial_model.clone(),
        });

        thread::Builder::new()
            .name(format!("codex-cloud-{pid}"))
            .spawn(move || {
                let stderr_buf = Arc::new(Mutex::new(String::new()));
                let stderr_thread = stderr.map(|mut err_pipe| {
                    let buf = Arc::clone(&stderr_buf);
                    thread::spawn(move || {
                        let mut raw = String::new();
                        let _ = err_pipe.read_to_string(&mut raw);
                        *buf.lock().unwrap_or_else(|e| e.into_inner()) =
                            tail_chars(&raw, STDERR_TAIL_CHARS);
                    })
                });

                let mut turn_started = false;
                let mut completed = false;
                let mut failure_msg = String::new();
                let mut last_text: Option<String> = None;

                if let Some(out_pipe) = stdout {
                    let reader = BufReader::new(out_pipe);
                    for line in reader.lines().map_while(Result::ok) {
                        let Some(ev) = parse_codex_cloud_event(&line) else {
                            continue;
                        };
                        match ev {
                            CodexCloudEvent::ThreadStarted { thread_id } => {
                                let snapshot = {
                                    let mut st =
                                        state.lock().unwrap_or_else(|e| e.into_inner());
                                    st.thread.thread_id = Some(thread_id.clone());
                                    st.thread.stopped_start = None;
                                    st.thread.clone()
                                };
                                if let Some(s) = &store {
                                    let _ = s.write(&session_id, &tab_id, &snapshot);
                                }
                                on_event(StructuredEvent::TurnStarted {
                                    turn_id: Some(turn_id.clone()),
                                    provider_session_id: Some(thread_id),
                                    model: initial_model.clone(),
                                });
                            }
                            CodexCloudEvent::TurnStarted => {
                                turn_started = true;
                            }
                            CodexCloudEvent::AgentMessage { id, text } => {
                                last_text = Some(text.clone());
                                on_event(StructuredEvent::AssistantMessage {
                                    text,
                                    block_id: Some(format!("{turn_id}:{id}")),
                                });
                            }
                            CodexCloudEvent::ToolItem {
                                id,
                                name,
                                input,
                                output,
                                is_error,
                            } => {
                                let call_id = format!("{turn_id}:{id}");
                                on_event(StructuredEvent::ToolUse {
                                    call_id: call_id.clone(),
                                    name,
                                    input,
                                    status: if is_error {
                                        ToolCallStatus::Failed
                                    } else {
                                        ToolCallStatus::Completed
                                    },
                                });
                                if let Some(out) = output {
                                    on_event(StructuredEvent::ToolResult {
                                        call_id,
                                        output: out,
                                        is_error,
                                        exit_code: None,
                                    });
                                }
                            }
                            CodexCloudEvent::TurnCompleted => {
                                completed = true;
                            }
                            CodexCloudEvent::Failed { message } => {
                                if !message.trim().is_empty() {
                                    failure_msg = message;
                                }
                            }
                        }
                    }
                }

                let _ = child.wait();
                if let Some(handle) = stderr_thread {
                    let _ = handle.join();
                }

                let stderr_text = stderr_buf
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .trim()
                    .to_string();

                let was_stopping = stopping.load(Ordering::Acquire);
                let persisted = {
                    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                    st.active = None;
                    if completed {
                        st.thread.unsettled = false;
                        st.thread.stopped_start = None;
                    } else if !was_stopping && st.thread.thread_id.is_none() {
                        // A failed start may be retried cleanly by the user without
                        // carrying the failed text twice.
                        st.thread.stopped_start = None;
                    }
                    st.thread.clone()
                };
                if let Some(s) = &store {
                    let _ = s.write(&session_id, &tab_id, &persisted);
                }

                if completed {
                    on_event(StructuredEvent::TurnCompleted {
                        turn_id: Some(turn_id),
                        status: StructuredTurnStatus::Completed,
                        final_text: last_text,
                        usage: None,
                    });
                    return;
                }

                let detail = if !failure_msg.is_empty() {
                    failure_msg
                } else {
                    stderr_text
                };
                let kind = classify_codex_cloud_error(&detail);

                if was_stopping && kind == VendorCloudErrorKind::Failed {
                    on_event(StructuredEvent::TurnCompleted {
                        turn_id: Some(turn_id),
                        status: StructuredTurnStatus::Interrupted,
                        final_text: last_text,
                        usage: None,
                    });
                    return;
                }

                match kind {
                    VendorCloudErrorKind::SignedOut => {
                        on_event(StructuredEvent::AuthRequired {
                            provider: ProviderKind::Codex.as_str().to_string(),
                            message: if detail.is_empty() {
                                "Codex is signed out. Run `codex login` with your ChatGPT account and try again.".to_string()
                            } else {
                                detail
                            },
                            retry_attempts: 0,
                        });
                    }
                    VendorCloudErrorKind::Busy => {
                        on_event(StructuredEvent::TurnFailed {
                            turn_id: Some(turn_id),
                            message: if detail.is_empty() {
                                "This Codex Cloud thread already has an active turn. Wait for it to finish and try again.".to_string()
                            } else {
                                detail
                            },
                            recoverable: true,
                        });
                    }
                    VendorCloudErrorKind::Failed => {
                        let message = if turn_started && detail.is_empty() {
                            "Codex stopped reporting before this turn finished. It may still be running in Codex Cloud.".to_string()
                        } else if turn_started {
                            format!(
                                "Codex stopped reporting before this turn finished. It may still be running in Codex Cloud.\n\n{detail}"
                            )
                        } else if !detail.is_empty() {
                            detail
                        } else {
                            "Codex ended without starting a cloud turn.".to_string()
                        };
                        on_event(StructuredEvent::TurnFailed {
                            turn_id: Some(turn_id),
                            message,
                            recoverable: true,
                        });
                    }
                }
            })
            .context("spawn Codex Cloud reader thread")?;

        Ok(())
    }

    fn respond_request(
        &self,
        _request_id: &str,
        _resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> anyhow::Result<bool> {
        let active_pid = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(active) = &st.active {
                active.stopping.store(true, Ordering::Release);
                Some(active.pid)
            } else {
                None
            }
        };
        if let Some(pid) = active_pid {
            #[cfg(unix)]
            {
                // Codex forwards SIGINT to the remote cloud turn before exiting;
                // SIGKILL would orphan the remote run.
                // SAFETY: `pid` is the live child PID spawned by this driver.
                unsafe {
                    libc::kill(pid as libc::pid_t, libc::SIGINT);
                }
            }
            return Ok(true);
        }
        Ok(false)
    }

    fn close(&self) -> anyhow::Result<()> {
        self.alive.store(false, Ordering::Release);
        let _ = self.cancel_turn();
        Ok(())
    }

    fn close_sync(&self, grace: Duration) -> anyhow::Result<()> {
        self.close()?;
        let deadline = std::time::Instant::now() + grace;
        while std::time::Instant::now() < deadline {
            let busy = self
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .active
                .is_some();
            if !busy {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    }

    fn set_model(&self, model: &str) -> anyhow::Result<()> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let trimmed = model.trim();
        st.model = (!trimmed.is_empty()).then(|| trimmed.to_string());
        Ok(())
    }

    fn set_effort(&self, effort: Option<&str>) -> anyhow::Result<()> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.effort = effort
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .map(str::to_string);
        Ok(())
    }

    fn provider_session_id(&self) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .thread
            .thread_id
            .clone()
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    fn child_pid(&self) -> Option<u32> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .as_ref()
            .map(|a| a.pid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::mpsc;

    #[test]
    fn codex_cloud_args_build_start_and_resume_with_optional_model_and_effort() {
        assert_eq!(
            codex_cloud_args(None, None, None),
            vec!["exec", "--cloud", "--json", "-"]
        );
        assert_eq!(
            codex_cloud_args(Some("thr_123"), Some("gpt-5.4"), Some("high")),
            vec![
                "exec", "--cloud", "--json", "--model", "gpt-5.4", "--effort", "high", "thr_123",
                "-"
            ]
            .into_iter()
            .enumerate()
            .fold(Vec::new(), |mut acc, (i, v)| {
                if i == 1 {
                    acc.push("resume".to_string());
                }
                acc.push(v.to_string());
                acc
            })
        );
    }

    #[test]
    fn codex_cloud_event_parser_extracts_thread_messages_completion_and_errors() {
        assert_eq!(
            parse_codex_cloud_event(r#"{"type":"thread.started","thread_id":"thr_abc"}"#),
            Some(CodexCloudEvent::ThreadStarted {
                thread_id: "thr_abc".to_string()
            })
        );
        assert_eq!(
            parse_codex_cloud_event(r#"{"type":"turn.started"}"#),
            Some(CodexCloudEvent::TurnStarted)
        );
        assert_eq!(
            parse_codex_cloud_event(
                r#"{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Done!"}}"#
            ),
            Some(CodexCloudEvent::AgentMessage {
                id: "m1".to_string(),
                text: "Done!".to_string()
            })
        );
        assert_eq!(
            parse_codex_cloud_event(r#"{"type":"turn.completed"}"#),
            Some(CodexCloudEvent::TurnCompleted)
        );
        assert_eq!(
            parse_codex_cloud_event(
                r#"{"type":"turn.failed","error":{"message":"already has an active turn"}}"#
            ),
            Some(CodexCloudEvent::Failed {
                message: "already has an active turn".to_string()
            })
        );
        assert_eq!(parse_codex_cloud_event("non-json progress line"), None);
    }

    #[test]
    fn codex_cloud_error_classifier_distinguishes_signed_out_busy_and_failed() {
        assert_eq!(
            classify_codex_cloud_error("Thread already has an active turn"),
            VendorCloudErrorKind::Busy
        );
        assert_eq!(
            classify_codex_cloud_error("Error: not logged in; run `codex login`"),
            VendorCloudErrorKind::SignedOut
        );
        assert_eq!(
            classify_codex_cloud_error("HTTP 401 unauthorized"),
            VendorCloudErrorKind::SignedOut
        );
        assert_eq!(
            classify_codex_cloud_error("network timeout"),
            VendorCloudErrorKind::Failed
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_cloud_driver_runs_start_and_resume_turns_against_cli_and_refuses_images() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-codex");
        let args_log = dir.path().join("args.log");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{}\"\nprompt=$(cat)\nif echo \"$*\" | grep -q 'resume'; then\n  echo '{{\"type\":\"turn.started\"}}'\n  echo '{{\"type\":\"item.completed\",\"item\":{{\"id\":\"m2\",\"type\":\"agent_message\",\"text\":\"Resumed reply\"}}}}'\n  echo '{{\"type\":\"turn.completed\"}}'\nelse\n  echo '{{\"type\":\"thread.started\",\"thread_id\":\"thr_cloud_1\"}}'\n  echo '{{\"type\":\"turn.started\"}}'\n  echo '{{\"type\":\"item.completed\",\"item\":{{\"id\":\"m1\",\"type\":\"agent_message\",\"text\":\"First reply\"}}}}'\n  echo '{{\"type\":\"turn.completed\"}}'\nfi\n",
                args_log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (tx, rx) = mpsc::channel();
        let cfg = StructuredSessionConfig {
            session_id: "sess-1".to_string(),
            tab_id: "tab-1".to_string(),
            provider: ProviderKind::CodexCloud,
            cwd: dir.path().to_path_buf(),
            binary: Some(script),
            model: Some("gpt-5.4".to_string()),
            effort: Some("high".to_string()),
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".to_string(),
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
        };
        let store = VendorCloudThreadStore::in_dir(dir.path().join("store"));
        let driver = CodexCloudDriver::with_store(cfg, Some(store.clone()), move |ev| {
            let _ = tx.send(ev);
        })
        .unwrap();

        // Images are refused before launching any cloud turn.
        let img = PromptImage {
            media_type: "image/png".to_string(),
            data: "AA==".to_string(),
            path: None,
        };
        assert!(driver.send_prompt_with_images("look", &[img]).is_err());

        // First turn creates the cloud thread and emits AssistantMessage + TurnCompleted.
        driver.send_prompt("Hello cloud").unwrap();
        let mut saw_first = false;
        let mut saw_done = false;
        for _ in 0..10 {
            let ev = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            match ev {
                StructuredEvent::AssistantMessage { text, .. } if text == "First reply" => {
                    saw_first = true;
                }
                StructuredEvent::TurnCompleted {
                    status: StructuredTurnStatus::Completed,
                    ..
                } => {
                    saw_done = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(saw_first && saw_done);
        assert_eq!(driver.provider_session_id().as_deref(), Some("thr_cloud_1"));

        // Second turn resumes the persisted cloud thread.
        driver.send_prompt("Follow up").unwrap();
        let mut saw_second = false;
        for _ in 0..10 {
            let ev = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            match ev {
                StructuredEvent::AssistantMessage { text, .. } if text == "Resumed reply" => {
                    saw_second = true;
                }
                StructuredEvent::TurnCompleted {
                    status: StructuredTurnStatus::Completed,
                    ..
                } => break,
                _ => {}
            }
        }
        assert!(saw_second);

        let recorded = std::fs::read_to_string(&args_log).unwrap();
        let lines: Vec<&str> = recorded.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], "exec --cloud --json --model gpt-5.4 --effort high -");
        assert_eq!(
            lines[1],
            "exec resume --cloud --json --model gpt-5.4 --effort high thr_cloud_1 -"
        );
    }
}
