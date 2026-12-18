//! 100% air-gapped local Ollama VLM backend for Live Computer Use.
//!
//! Security & Privacy Invariant:
//! By default (`config.allow_non_loopback_local == false`), every endpoint URL is
//! strictly validated to resolve to a loopback host (`127.0.0.1` / `127.x.x.x`,
//! `localhost`, or `[::1]`) with HTTP redirects disabled (`redirects(0)`), ensuring
//! zero cloud egress when operating in local-only mode.
//!
//! Spoken assistant text is sanitized and sentence-chunked through
//! [`crate::voice_duplex::format_for_speech`] before being emitted as
//! [`RealtimeEvent::TranscriptDelta`] chunks for local TTS playback.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};

use crate::computer::stream::CapturedFrame;
use crate::voice_duplex::{format_for_speech, SpeechFormatOptions};

use super::{
    to_ollama_tools, BoxFuture, RealtimeConfig, RealtimeError, RealtimeEvent,
    RealtimeMultimodalBackend, RealtimeProviderKind, RealtimeToolDeclaration, TranscriptRole,
};

/// Default local loopback Ollama chat endpoint.
pub const DEFAULT_LOCAL_OLLAMA_URL: &str = "http://127.0.0.1:11434/api/chat";
/// Default local vision-language model tag.
pub const DEFAULT_LOCAL_OLLAMA_MODEL: &str = "qwen2.5vl:7b";
/// Maximum non-system conversation messages retained in memory.
const MAX_HISTORY_MESSAGES: usize = 24;

/// Strictly validates that `raw_url` targets a loopback host (`127.0.0.0/8`,
/// `localhost`, or `[::1]`) over `http://` or `https://` with no embedded credentials.
///
/// Unless `allow_non_loopback` is explicitly set to `true`, any external domain,
/// LAN IP, wildcard bind (`0.0.0.0`), or non-HTTP scheme is rejected with
/// [`RealtimeError::LoopbackPolicyViolation`].
pub fn validate_loopback_ollama_url(
    raw_url: &str,
    allow_non_loopback: bool,
) -> Result<url::Url, RealtimeError> {
    let trimmed = raw_url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|err| {
        RealtimeError::InvalidConfig(format!("invalid local Ollama endpoint URL: {err}"))
    })?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(RealtimeError::LoopbackPolicyViolation(format!(
            "local Ollama endpoint scheme `{}` is disallowed; only http:// or https:// is permitted",
            parsed.scheme()
        )));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(RealtimeError::LoopbackPolicyViolation(
            "local Ollama endpoint URL must not contain embedded credentials".into(),
        ));
    }

    let is_loopback = match parsed.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => {
            return Err(RealtimeError::InvalidConfig(
                "local Ollama endpoint URL must include a host".into(),
            ));
        }
    };

    if !is_loopback && !allow_non_loopback {
        let host_display = parsed.host_str().unwrap_or("<missing>");
        return Err(RealtimeError::LoopbackPolicyViolation(format!(
            "local-only privacy invariant rejected non-loopback Ollama host `{host_display}`; only 127.0.0.1, localhost, or [::1] is allowed"
        )));
    }

    Ok(parsed)
}

/// Normalized chat message stored in [`LocalOllamaBackend`] conversation history.
#[derive(Clone, Debug, PartialEq)]
pub struct OllamaChatMessage {
    pub role: String,
    pub content: String,
    pub images_b64: Vec<String>,
    pub tool_name: Option<String>,
}

/// Decoded output of a single local Ollama `/api/chat` response.
#[derive(Clone, Debug, PartialEq)]
pub struct ParsedOllamaTurn {
    pub raw_content: String,
    pub spoken_chunks: Vec<String>,
    pub tool_calls: Vec<(String, String, Value)>,
    pub events: Vec<RealtimeEvent>,
}

/// Pure request encoder and response/tool-call parser for Ollama `/api/chat`.
pub struct LocalOllamaCodec;

impl LocalOllamaCodec {
    /// Formats optional frame metadata (app, window, AX summary) to accompany a user turn.
    pub fn format_frame_context(frame: &CapturedFrame) -> String {
        let mut parts = vec![format!(
            "frame #{} ({}x{})",
            frame.seq, frame.width, frame.height
        )];
        if let Some(app) = frame.app_name.as_deref().filter(|s| !s.trim().is_empty()) {
            parts.push(format!("app={app}"));
        }
        if let Some(win) = frame.window_id.as_deref().filter(|s| !s.trim().is_empty()) {
            parts.push(format!("window={win}"));
        }
        if let Some(ax) = frame.ax_summary.as_deref().filter(|s| !s.trim().is_empty()) {
            parts.push(format!("ax={ax}"));
        }
        format!("[Screen: {}]", parts.join(" | "))
    }

    /// Encodes a non-streaming Ollama `/api/chat` request payload with optional
    /// base64 JPEG frame images and canonical tool declarations.
    pub fn encode_chat_request(
        model: &str,
        system_prompt: &str,
        history: &[OllamaChatMessage],
        tools: &[RealtimeToolDeclaration],
    ) -> Value {
        let mut messages = Vec::with_capacity(history.len() + 1);
        let prompt = system_prompt.trim();
        if !prompt.is_empty() {
            messages.push(json!({
                "role": "system",
                "content": prompt,
            }));
        }

        for msg in history {
            let mut obj = json!({
                "role": msg.role,
                "content": msg.content,
            });
            if !msg.images_b64.is_empty() {
                obj["images"] = json!(msg.images_b64);
            }
            if let Some(tool_name) = msg.tool_name.as_deref() {
                obj["tool_name"] = json!(tool_name);
            }
            messages.push(obj);
        }

        let mut payload = json!({
            "model": model,
            "stream": false,
            "messages": messages,
        });

        if !tools.is_empty() {
            payload["tools"] = json!(to_ollama_tools(tools));
        }

        payload
    }

    /// Parses an Ollama `/api/chat` JSON response, extracting both native
    /// `message.tool_calls` and structured JSON tool-call blocks inside `message.content`,
    /// then formatting any spoken text through [`format_for_speech`].
    pub fn parse_chat_response(
        raw_json: &str,
        call_seq_start: u64,
        speech_options: &SpeechFormatOptions,
    ) -> Result<ParsedOllamaTurn, RealtimeError> {
        let value: Value = serde_json::from_str(raw_json).map_err(|err| {
            RealtimeError::Protocol(format!("invalid Ollama /api/chat JSON response: {err}"))
        })?;

        if let Some(err_msg) = value.get("error").and_then(Value::as_str) {
            return Ok(ParsedOllamaTurn {
                raw_content: String::new(),
                spoken_chunks: Vec::new(),
                tool_calls: Vec::new(),
                events: vec![RealtimeEvent::Error {
                    code: "ollama_error".into(),
                    message: err_msg.to_string(),
                    recoverable: true,
                }],
            });
        }

        let message = value.get("message").ok_or_else(|| {
            RealtimeError::Protocol("Ollama /api/chat response missing `message` field".into())
        })?;

        let raw_content = message
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let mut tool_calls: Vec<(String, String, Value)> = Vec::new();
        let mut next_call_idx = call_seq_start;

        // 1. Native Ollama `message.tool_calls` array.
        if let Some(native_calls) = message.get("tool_calls").and_then(Value::as_array) {
            for entry in native_calls {
                if let Some((call_id, name, args)) =
                    parse_tool_call_entry(entry, &mut next_call_idx)
                {
                    tool_calls.push((call_id, name, args));
                }
            }
        }

        // 2. Fallback: extract structured JSON tool calls embedded in `message.content`
        // when the local VLM emits JSON instead of native `tool_calls`.
        let mut speech_source = raw_content.clone();
        if tool_calls.is_empty() {
            let (extracted, remainder) =
                extract_inline_json_tool_calls(&raw_content, &mut next_call_idx);
            if !extracted.is_empty() {
                tool_calls.extend(extracted);
                speech_source = remainder;
            }
        }

        let formatted = format_for_speech(&speech_source, speech_options);

        let mut events = Vec::new();
        for (call_id, name, args) in &tool_calls {
            events.push(RealtimeEvent::ToolCall {
                call_id: call_id.clone(),
                name: name.clone(),
                args: args.clone(),
            });
        }

        let chunk_count = formatted.chunks.len();
        for (idx, chunk) in formatted.chunks.iter().enumerate() {
            events.push(RealtimeEvent::TranscriptDelta {
                text: chunk.clone(),
                is_final: idx + 1 == chunk_count,
                role: TranscriptRole::Assistant,
            });
        }

        events.push(RealtimeEvent::TurnComplete);

        Ok(ParsedOllamaTurn {
            raw_content,
            spoken_chunks: formatted.chunks,
            tool_calls,
            events,
        })
    }
}

fn parse_tool_call_entry(
    entry: &Value,
    next_call_idx: &mut u64,
) -> Option<(String, String, Value)> {
    let func_obj = entry.get("function").unwrap_or(entry);
    let name = func_obj
        .get("name")
        .or_else(|| func_obj.get("tool"))
        .and_then(Value::as_str)?
        .trim();
    if name.is_empty() {
        return None;
    }

    let call_id = entry
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let id = format!("ollama-call-{}", *next_call_idx);
            *next_call_idx = next_call_idx.saturating_add(1);
            id
        });

    let raw_args = func_obj
        .get("arguments")
        .or_else(|| func_obj.get("args"))
        .or_else(|| func_obj.get("parameters"));

    let args = match raw_args {
        Some(Value::String(s)) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| json!({})),
        Some(other) => other.clone(),
        None => json!({}),
    };

    Some((call_id, name.to_string(), args))
}

/// Attempts to parse inline JSON tool calls from a VLM response (either a bare
/// JSON object or a fenced ```` ```json ... ``` ```` block) and returns the
/// extracted calls plus any remaining spoken text.
fn extract_inline_json_tool_calls(
    content: &str,
    next_call_idx: &mut u64,
) -> (Vec<(String, String, Value)>, String) {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return (Vec::new(), String::new());
    }

    // Case A: entire response is a single JSON object/array.
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            let calls = collect_calls_from_json(&parsed, next_call_idx);
            if !calls.is_empty() {
                let spoken = parsed
                    .get("say")
                    .or_else(|| parsed.get("spoken"))
                    .or_else(|| parsed.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                return (calls, spoken);
            }
        }
    }

    // Case B: fenced ```json ... ``` block inside natural-language text.
    if let Some(fence_start) = content.find("```") {
        let after_open = &content[fence_start + 3..];
        if let Some(newline_pos) = after_open.find('\n') {
            let body_start = fence_start + 3 + newline_pos + 1;
            if let Some(close_rel) = content[body_start..].find("```") {
                let block = content[body_start..body_start + close_rel].trim();
                if let Ok(parsed) = serde_json::from_str::<Value>(block) {
                    let calls = collect_calls_from_json(&parsed, next_call_idx);
                    if !calls.is_empty() {
                        let before = content[..fence_start].trim();
                        let after = content[body_start + close_rel + 3..].trim();
                        let remainder = match (before.is_empty(), after.is_empty()) {
                            (true, true) => String::new(),
                            (false, true) => before.to_string(),
                            (true, false) => after.to_string(),
                            (false, false) => format!("{before} {after}"),
                        };
                        return (calls, remainder);
                    }
                }
            }
        }
    }

    (Vec::new(), content.to_string())
}

fn collect_calls_from_json(
    value: &Value,
    next_call_idx: &mut u64,
) -> Vec<(String, String, Value)> {
    let mut out = Vec::new();
    if let Some(arr) = value.as_array() {
        for item in arr {
            if let Some(call) = parse_tool_call_entry(item, next_call_idx) {
                out.push(call);
            }
        }
    } else if let Some(arr) = value.get("tool_calls").and_then(Value::as_array) {
        for item in arr {
            if let Some(call) = parse_tool_call_entry(item, next_call_idx) {
                out.push(call);
            }
        }
    } else if let Some(call) = parse_tool_call_entry(value, next_call_idx) {
        out.push(call);
    }
    out
}

/// 100% local loopback-only Ollama VLM backend implementing [`RealtimeMultimodalBackend`].
pub struct LocalOllamaBackend {
    endpoint_url: Option<url::Url>,
    model: String,
    system_prompt: String,
    tools: Vec<RealtimeToolDeclaration>,
    speech_options: SpeechFormatOptions,
    connect_timeout: Duration,
    request_timeout: Duration,
    history: Vec<OllamaChatMessage>,
    latest_frame: Option<CapturedFrame>,
    pending_events: VecDeque<RealtimeEvent>,
    buffered_audio_bytes: usize,
    call_counter: u64,
    turn_generation: Arc<AtomicU64>,
}

impl Default for LocalOllamaBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalOllamaBackend {
    pub fn new() -> Self {
        Self {
            endpoint_url: None,
            model: DEFAULT_LOCAL_OLLAMA_MODEL.to_string(),
            system_prompt: String::new(),
            tools: Vec::new(),
            speech_options: SpeechFormatOptions::default(),
            connect_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(30),
            history: Vec::new(),
            latest_frame: None,
            pending_events: VecDeque::new(),
            buffered_audio_bytes: 0,
            call_counter: 1,
            turn_generation: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn with_speech_options(mut self, options: SpeechFormatOptions) -> Self {
        self.speech_options = options;
        self
    }

    /// Returns the validated endpoint URL once connected.
    pub fn validated_endpoint(&self) -> Option<&url::Url> {
        self.endpoint_url.as_ref()
    }

    /// Returns the number of PCM16 audio bytes buffered since the last turn or barge-in.
    pub fn buffered_audio_bytes(&self) -> usize {
        self.buffered_audio_bytes
    }

    fn trim_history(&mut self) {
        if self.history.len() > MAX_HISTORY_MESSAGES {
            let excess = self.history.len() - MAX_HISTORY_MESSAGES;
            self.history.drain(..excess);
        }
    }

    async fn dispatch_chat_turn(&mut self) -> Result<(), RealtimeError> {
        let url = self
            .endpoint_url
            .clone()
            .ok_or(RealtimeError::NotConnected)?;
        let payload = LocalOllamaCodec::encode_chat_request(
            &self.model,
            &self.system_prompt,
            &self.history,
            &self.tools,
        );
        let connect_timeout = self.connect_timeout;
        let request_timeout = self.request_timeout;
        let generation_at_start = self.turn_generation.load(Ordering::Acquire);

        let raw_body = tokio::task::spawn_blocking(move || -> Result<String, RealtimeError> {
            // Redirects are strictly disabled so a local endpoint cannot bounce
            // requests to an external host.
            let agent = ureq::AgentBuilder::new()
                .redirects(0)
                .timeout_connect(connect_timeout)
                .timeout_read(request_timeout)
                .build();

            let response = agent
                .post(url.as_str())
                .set("Content-Type", "application/json")
                .send_json(payload)
                .map_err(|err| {
                    RealtimeError::Transport(format!("local Ollama request failed: {err}"))
                })?;

            let status = response.status();
            if status != 200 {
                return Err(RealtimeError::Transport(format!(
                    "local Ollama returned unexpected HTTP status {status}"
                )));
            }

            response.into_string().map_err(|err| {
                RealtimeError::Transport(format!("failed reading local Ollama body: {err}"))
            })
        })
        .await
        .map_err(|err| RealtimeError::Transport(format!("Ollama worker task failed: {err}")))??;

        // Discard stale response if a barge-in or disconnect interrupted this turn.
        if self.turn_generation.load(Ordering::Acquire) != generation_at_start {
            return Ok(());
        }

        let parsed = LocalOllamaCodec::parse_chat_response(
            &raw_body,
            self.call_counter,
            &self.speech_options,
        )?;
        self.call_counter = self
            .call_counter
            .saturating_add(parsed.tool_calls.len() as u64);

        if !parsed.raw_content.trim().is_empty() {
            self.history.push(OllamaChatMessage {
                role: "assistant".into(),
                content: parsed.raw_content,
                images_b64: Vec::new(),
                tool_name: None,
            });
            self.trim_history();
        }

        self.pending_events.extend(parsed.events);
        Ok(())
    }
}

impl RealtimeMultimodalBackend for LocalOllamaBackend {
    fn provider_kind(&self) -> RealtimeProviderKind {
        RealtimeProviderKind::LocalOllama
    }

    fn connect<'a>(&'a mut self, config: &'a RealtimeConfig) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            let raw_url = config
                .endpoint_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_LOCAL_OLLAMA_URL);

            let validated =
                validate_loopback_ollama_url(raw_url, config.allow_non_loopback_local)?;

            self.endpoint_url = Some(validated);
            self.model = if config.model.trim().is_empty() {
                DEFAULT_LOCAL_OLLAMA_MODEL.to_string()
            } else {
                config.model.trim().to_string()
            };
            self.system_prompt = config.system_prompt.clone();
            self.tools = config.tools.clone();
            self.connect_timeout = Duration::from_millis(config.connect_timeout_ms.max(1_000));
            self.request_timeout = Duration::from_millis(config.request_timeout_ms.max(1_000));
            self.history.clear();
            self.pending_events.clear();
            self.buffered_audio_bytes = 0;
            Ok(())
        })
    }

    fn send_audio_pcm16<'a>(
        &'a mut self,
        pcm16_le: &'a [u8],
        _sample_rate_hz: u32,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            if self.endpoint_url.is_none() {
                return Err(RealtimeError::NotConnected);
            }
            // Local Ollama consumes text transcripts produced by local STT
            // (`voice_duplex.rs` / `transcription/engine.rs`); we track incoming
            // audio chunks without leaving the machine.
            self.buffered_audio_bytes = self.buffered_audio_bytes.saturating_add(pcm16_le.len());
            Ok(())
        })
    }

    fn send_video_frame<'a>(
        &'a mut self,
        frame: &'a CapturedFrame,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            if self.endpoint_url.is_none() {
                return Err(RealtimeError::NotConnected);
            }
            if !frame.is_empty() {
                self.latest_frame = Some(frame.clone());
            }
            Ok(())
        })
    }

    fn send_text<'a>(&'a mut self, text: &'a str) -> BoxFuture<'a, Result<(), RealtimeError>> {
        let owned_text = text.to_string();
        Box::pin(async move {
            if self.endpoint_url.is_none() {
                return Err(RealtimeError::NotConnected);
            }

            let mut images_b64 = Vec::new();
            let content = if let Some(frame) = &self.latest_frame {
                images_b64.push(BASE64_STANDARD.encode(&frame.jpeg_bytes));
                format!(
                    "{}\n{}",
                    LocalOllamaCodec::format_frame_context(frame),
                    owned_text
                )
            } else {
                owned_text
            };

            self.history.push(OllamaChatMessage {
                role: "user".into(),
                content,
                images_b64,
                tool_name: None,
            });
            self.buffered_audio_bytes = 0;
            self.trim_history();
            self.dispatch_chat_turn().await
        })
    }

    fn send_tool_result<'a>(
        &'a mut self,
        _call_id: &'a str,
        name: &'a str,
        result: Value,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        let tool_name = name.to_string();
        Box::pin(async move {
            if self.endpoint_url.is_none() {
                return Err(RealtimeError::NotConnected);
            }
            let content = serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string());
            self.history.push(OllamaChatMessage {
                role: "tool".into(),
                content,
                images_b64: Vec::new(),
                tool_name: Some(tool_name),
            });
            self.trim_history();
            self.dispatch_chat_turn().await
        })
    }

    fn interrupt_barge_in(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
        Box::pin(async move {
            self.turn_generation.fetch_add(1, Ordering::SeqCst);
            self.pending_events.clear();
            self.buffered_audio_bytes = 0;
            Ok(())
        })
    }

    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<RealtimeEvent>, RealtimeError>> {
        Box::pin(async move {
            if self.endpoint_url.is_none() {
                return Ok(None);
            }
            Ok(self.pending_events.pop_front())
        })
    }

    fn disconnect(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
        Box::pin(async move {
            self.turn_generation.fetch_add(1, Ordering::SeqCst);
            self.endpoint_url = None;
            self.pending_events.clear();
            self.history.clear();
            self.latest_frame = None;
            self.buffered_audio_bytes = 0;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn loopback_policy_accepts_loopback_and_rejects_external_hosts() {
        // Allowed loopback hosts.
        assert!(validate_loopback_ollama_url("http://127.0.0.1:11434/api/chat", false).is_ok());
        assert!(validate_loopback_ollama_url("http://localhost:11434/api/chat", false).is_ok());
        assert!(validate_loopback_ollama_url("http://[::1]:11434/api/chat", false).is_ok());
        assert!(validate_loopback_ollama_url("https://127.0.0.1:11434/api/chat", false).is_ok());

        // Rejected non-loopback / unsafe hosts.
        let rejected = [
            "http://0.0.0.0:11434/api/chat",
            "http://192.168.1.50:11434/api/chat",
            "http://10.0.0.5:11434/api/chat",
            "http://8.8.8.8:11434/api/chat",
            "https://ollama.remote.example.com/api/chat",
            "http://localhost.attacker.com:11434/api/chat",
            "http://user:pass@127.0.0.1:11434/api/chat",
            "file:///etc/passwd",
        ];
        for bad in rejected {
            let err = validate_loopback_ollama_url(bad, false).unwrap_err();
            assert!(
                matches!(err, RealtimeError::LoopbackPolicyViolation(_)),
                "expected LoopbackPolicyViolation for `{bad}`, got {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn backend_connect_refuses_non_loopback_by_default() {
        let mut cfg = RealtimeConfig::for_provider(RealtimeProviderKind::LocalOllama);
        cfg.endpoint_url = Some("https://api.example.com/api/chat".into());

        let mut backend = LocalOllamaBackend::new();
        let err = backend.connect(&cfg).await.unwrap_err();
        assert!(matches!(err, RealtimeError::LoopbackPolicyViolation(_)));
        assert!(backend.validated_endpoint().is_none());
    }

    #[test]
    fn codec_parses_native_tool_calls_inline_json_and_formats_speech() {
        let speech_opts = SpeechFormatOptions::default();

        // 1. Native Ollama `message.tool_calls` + markdown spoken text.
        let native_resp = json!({
            "model": "qwen2.5vl:7b",
            "message": {
                "role": "assistant",
                "content": "Check `src-tauri/src/computer/stream.rs` and https://example.com/docs\n```rust\nfn x() {}\n```\nClicking **Submit** now.",
                "tool_calls": [{
                    "function": {
                        "name": "click",
                        "arguments": { "x": 420, "y": 180, "reason": "Press Submit" }
                    }
                }]
            },
            "done": true
        })
        .to_string();

        let parsed = LocalOllamaCodec::parse_chat_response(&native_resp, 1, &speech_opts).unwrap();
        assert_eq!(parsed.tool_calls.len(), 1);
        assert_eq!(parsed.tool_calls[0].0, "ollama-call-1");
        assert_eq!(parsed.tool_calls[0].1, "click");
        assert_eq!(parsed.tool_calls[0].2["x"], 420);

        let spoken = parsed.spoken_chunks.join(" ");
        assert!(spoken.contains("stream.rs"));
        assert!(spoken.contains("link to example.com"));
        assert!(spoken.contains("Rust code snippet omitted."));
        assert!(spoken.contains("Clicking Submit now."));
        assert!(!spoken.contains("```"));

        // 2. Fallback fenced JSON tool call inside `message.content`.
        let fenced_resp = json!({
            "message": {
                "role": "assistant",
                "content": "Handing this bug to your coding agent.\n```json\n{\"name\":\"delegate_to_session\",\"arguments\":{\"task\":\"Fix login crash\"}}\n```"
            }
        })
        .to_string();
        let parsed_fenced =
            LocalOllamaCodec::parse_chat_response(&fenced_resp, 10, &speech_opts).unwrap();
        assert_eq!(parsed_fenced.tool_calls.len(), 1);
        assert_eq!(parsed_fenced.tool_calls[0].0, "ollama-call-10");
        assert_eq!(parsed_fenced.tool_calls[0].1, "delegate_to_session");
        assert_eq!(parsed_fenced.tool_calls[0].2["task"], "Fix login crash");
        assert_eq!(
            parsed_fenced.spoken_chunks,
            vec!["Handing this bug to your coding agent."]
        );
    }

    #[tokio::test]
    async fn loopback_http_mock_ollama_streams_frame_parses_tool_and_formats_speech() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 4096];
            let mut header_end = None;
            let mut content_len = 0usize;

            loop {
                let n = stream.read(&mut tmp).unwrap();
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&tmp[..n]);
                if header_end.is_none() {
                    if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let headers_str = String::from_utf8_lossy(&req_buf[..pos]);
                        for line in headers_str.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.eq_ignore_ascii_case("content-length") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(h_end) = header_end {
                    if req_buf.len() >= h_end + content_len {
                        break;
                    }
                }
            }

            let body_slice = &req_buf[header_end.unwrap()..header_end.unwrap() + content_len];
            let req_json: Value = serde_json::from_slice(body_slice).unwrap();
            assert_eq!(req_json["model"], "qwen2.5vl:7b");
            assert_eq!(req_json["stream"], false);
            // Verify JPEG keyframe was attached as base64 in user message `images`.
            let messages = req_json["messages"].as_array().unwrap();
            let user_msg = messages.iter().find(|m| m["role"] == "user").unwrap();
            assert_eq!(
                user_msg["images"][0],
                BASE64_STANDARD.encode([0xFFu8, 0xD8, 0x11, 0xFF, 0xD9])
            );
            assert!(user_msg["content"]
                .as_str()
                .unwrap()
                .contains("app=Chrome"));

            let resp_body = json!({
                "model": "qwen2.5vl:7b",
                "message": {
                    "role": "assistant",
                    "content": "Highlighting the **Save** button now.",
                    "tool_calls": [{
                        "function": {
                            "name": "annotate",
                            "arguments": { "kind": "highlight", "x": 100, "y": 200, "label": "Save" }
                        }
                    }]
                },
                "done": true
            })
            .to_string();

            let http_resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(http_resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let mut cfg = RealtimeConfig::for_provider(RealtimeProviderKind::LocalOllama);
        cfg.endpoint_url = Some(format!("http://127.0.0.1:{port}/api/chat"));

        let mut backend = LocalOllamaBackend::new();
        backend.connect(&cfg).await.unwrap();
        backend
            .send_video_frame(&CapturedFrame {
                seq: 5,
                timestamp_ms: 1_200,
                width: 1280,
                height: 720,
                jpeg_bytes: vec![0xFF, 0xD8, 0x11, 0xFF, 0xD9],
                window_id: Some("win-5".into()),
                app_name: Some("Chrome".into()),
                ax_summary: Some("AXButton: Save".into()),
            })
            .await
            .unwrap();
        backend.send_text("Show me where Save is").await.unwrap();

        let ev1 = backend.next_event().await.unwrap().unwrap();
        assert_eq!(
            ev1,
            RealtimeEvent::ToolCall {
                call_id: "ollama-call-1".into(),
                name: "annotate".into(),
                args: json!({ "kind": "highlight", "x": 100, "y": 200, "label": "Save" }),
            }
        );

        let ev2 = backend.next_event().await.unwrap().unwrap();
        assert_eq!(
            ev2,
            RealtimeEvent::TranscriptDelta {
                text: "Highlighting the Save button now.".into(),
                is_final: true,
                role: TranscriptRole::Assistant,
            }
        );

        let ev3 = backend.next_event().await.unwrap().unwrap();
        assert_eq!(ev3, RealtimeEvent::TurnComplete);

        backend.disconnect().await.unwrap();
        server.join().unwrap();
    }
}
