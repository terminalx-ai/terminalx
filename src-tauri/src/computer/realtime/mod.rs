//! Direct Realtime Voice + Vision Multimodal Driver for Live Computer Use.
//!
//! Provides a provider-agnostic streaming interface ([`RealtimeMultimodalBackend`])
//! backed by three first-class BYOM runtimes:
//! - [`gemini_live::GeminiLiveBackend`] — Gemini Live `BidiGenerateContent` WebSocket
//! - [`openai_realtime::OpenAiRealtimeBackend`] — OpenAI Realtime WebSocket
//! - [`local_ollama::LocalOllamaBackend`] — 100% air-gapped loopback-only Ollama VLM
//!
//! [`LiveComputerSession`] orchestrates [`VadEndpointDetector`] (from
//! [`crate::voice_duplex`]), [`FrameRingBuffer`] (from [`crate::computer::stream`]),
//! the active [`RealtimeMultimodalBackend`], and an injectable
//! [`ComputerActionExecutor`], with lock-free instant barge-in and emergency
//! `abort()` cancellation.

pub mod gemini_live;
pub mod local_ollama;
pub mod openai_realtime;

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::computer::stream::{CapturedFrame, FramePushOutcome, FrameRingBuffer};
use crate::voice_duplex::{
    pcm16le_bytes_to_samples, VadConfig, VadEndpointDetector, VadEvent,
    DEFAULT_VOICE_SAMPLE_RATE_HZ,
};

/// Object-safe boxed future alias used by [`RealtimeMultimodalBackend`] and
/// [`ComputerActionExecutor`] so concrete providers can be swapped at runtime
/// without extra proc-macro crate dependencies.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Default output audio sample rate (24 kHz mono PCM16, shared by Gemini Live and OpenAI Realtime).
pub const DEFAULT_OUTPUT_SAMPLE_RATE_HZ: u32 = 24_000;
/// Default connection timeout in milliseconds.
pub const DEFAULT_REALTIME_CONNECT_TIMEOUT_MS: u64 = 15_000;
/// Default request timeout in milliseconds.
pub const DEFAULT_REALTIME_REQUEST_TIMEOUT_MS: u64 = 30_000;

/// Default system prompt guiding realtime computer-use sessions.
pub const DEFAULT_REALTIME_SYSTEM_PROMPT: &str = "\
You are TerminalX Live Dive, a real-time multimodal desktop assistant watching the user's screen and speaking with them in full-duplex voice.\n\
Prefer concise spoken replies (1-2 sentences). Use `annotate` when guiding the user visually, \
use `click`, `type_text`, and `scroll` to operate UI when driving, always call `ask_confirm` \
before any destructive or irreversible action, and call `delegate_to_session` to hand off code \
fixes or repository work to a TerminalX coding agent with visual reproduction context.";

/// Supported realtime multimodal backend providers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RealtimeProviderKind {
    GeminiLive,
    OpenAiRealtime,
    LocalOllama,
}

/// Speaker role for transcript delta events.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TranscriptRole {
    User,
    Assistant,
}

/// Structured events streamed back from a [`RealtimeMultimodalBackend`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RealtimeEvent {
    TranscriptDelta {
        text: String,
        is_final: bool,
        role: TranscriptRole,
    },
    AudioOutPcm {
        pcm16_le: Vec<u8>,
        sample_rate_hz: u32,
    },
    ToolCall {
        call_id: String,
        name: String,
        args: Value,
    },
    BargeInDetected,
    TurnComplete,
    Error {
        code: String,
        message: String,
        recoverable: bool,
    },
}

/// Errors returned by [`RealtimeMultimodalBackend`] and [`LiveComputerSession`].
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum RealtimeError {
    #[error("realtime backend is not connected")]
    NotConnected,
    #[error("invalid realtime configuration: {0}")]
    InvalidConfig(String),
    #[error("loopback privacy policy violation: {0}")]
    LoopbackPolicyViolation(String),
    #[error("realtime transport error: {0}")]
    Transport(String),
    #[error("realtime protocol error: {0}")]
    Protocol(String),
    #[error("live computer session aborted")]
    Aborted,
    #[error("tool execution error: {0}")]
    ToolExecution(String),
}

/// Canonical JSON-Schema tool declaration shared across all realtime backends.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeToolDeclaration {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

/// Configuration for connecting a [`RealtimeMultimodalBackend`].
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeConfig {
    pub provider: RealtimeProviderKind,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    pub system_prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<String>,
    pub input_sample_rate_hz: u32,
    pub output_sample_rate_hz: u32,
    pub tools: Vec<RealtimeToolDeclaration>,
    /// Strictly `false` by default so [`RealtimeProviderKind::LocalOllama`]
    /// refuses any non-loopback endpoint (air-gapped privacy invariant).
    #[serde(default)]
    pub allow_non_loopback_local: bool,
    pub connect_timeout_ms: u64,
    pub request_timeout_ms: u64,
}

impl fmt::Debug for RealtimeConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RealtimeConfig")
            .field("provider", &self.provider)
            .field("model", &self.model)
            .field(
                "api_key",
                &self.api_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("endpoint_url", &self.endpoint_url)
            .field("voice", &self.voice)
            .field("input_sample_rate_hz", &self.input_sample_rate_hz)
            .field("output_sample_rate_hz", &self.output_sample_rate_hz)
            .field("tools_count", &self.tools.len())
            .field("allow_non_loopback_local", &self.allow_non_loopback_local)
            .field("connect_timeout_ms", &self.connect_timeout_ms)
            .field("request_timeout_ms", &self.request_timeout_ms)
            .finish()
    }
}

impl RealtimeConfig {
    /// Builds a default configuration for the selected provider with canonical
    /// computer-use + `delegate_to_session` tool declarations preloaded.
    pub fn for_provider(provider: RealtimeProviderKind) -> Self {
        let (model, voice) = match provider {
            RealtimeProviderKind::GeminiLive => (
                gemini_live::DEFAULT_GEMINI_LIVE_MODEL.to_string(),
                Some("Aoede".to_string()),
            ),
            RealtimeProviderKind::OpenAiRealtime => (
                openai_realtime::DEFAULT_OPENAI_REALTIME_MODEL.to_string(),
                Some("alloy".to_string()),
            ),
            RealtimeProviderKind::LocalOllama => {
                (local_ollama::DEFAULT_LOCAL_OLLAMA_MODEL.to_string(), None)
            }
        };
        Self {
            provider,
            model,
            api_key: None,
            endpoint_url: None,
            system_prompt: DEFAULT_REALTIME_SYSTEM_PROMPT.to_string(),
            voice,
            input_sample_rate_hz: DEFAULT_VOICE_SAMPLE_RATE_HZ,
            output_sample_rate_hz: DEFAULT_OUTPUT_SAMPLE_RATE_HZ,
            tools: canonical_computer_use_tools(),
            allow_non_loopback_local: false,
            connect_timeout_ms: DEFAULT_REALTIME_CONNECT_TIMEOUT_MS,
            request_timeout_ms: DEFAULT_REALTIME_REQUEST_TIMEOUT_MS,
        }
    }
}

// ---------------------------------------------------------------------------
// Canonical Computer-Use + `delegate_to_session` Tool Schema Builder
// ---------------------------------------------------------------------------

/// Builds the canonical set of computer-use and session-delegation tool
/// declarations shared by Gemini Live, OpenAI Realtime, and Local Ollama.
pub fn canonical_computer_use_tools() -> Vec<RealtimeToolDeclaration> {
    vec![
        RealtimeToolDeclaration {
            name: "click".to_string(),
            description: "Click a UI target either by semantic Set-of-Mark/AX element index or screen coordinates.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "x": { "type": "number", "description": "Horizontal coordinate in display/window space." },
                    "y": { "type": "number", "description": "Vertical coordinate in display/window space." },
                    "button": { "type": "string", "enum": ["left", "right", "middle"], "description": "Mouse button to click." },
                    "click_count": { "type": "integer", "minimum": 1, "maximum": 3, "description": "1 for single click, 2 for double click." },
                    "element_index": { "type": "integer", "minimum": 0, "description": "Optional Set-of-Mark or AX element index for background-safe semantic press." },
                    "app": { "type": "string", "description": "Optional target application name or window selector." },
                    "reason": { "type": "string", "description": "Short human-readable explanation of why this click is needed." }
                }
            }),
        },
        RealtimeToolDeclaration {
            name: "type_text".to_string(),
            description: "Type text into the focused input or a specified accessibility element.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "Text to type or set on the target field." },
                    "submit": { "type": "boolean", "description": "Whether to press Enter/Return after typing." },
                    "element_index": { "type": "integer", "minimum": 0, "description": "Optional Set-of-Mark or AX element index." },
                    "app": { "type": "string", "description": "Optional target application selector." },
                    "reason": { "type": "string", "description": "Short explanation of the text input." }
                },
                "required": ["text"]
            }),
        },
        RealtimeToolDeclaration {
            name: "annotate".to_string(),
            description: "Draw a capture-excluded visual callout (highlight box, arrow, or numbered badge) on the desktop HUD without sending OS input.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["highlight", "arrow", "badge", "clear"], "description": "Visual overlay marker kind." },
                    "x": { "type": "number", "description": "Anchor X coordinate." },
                    "y": { "type": "number", "description": "Anchor Y coordinate." },
                    "width": { "type": "number", "description": "Optional highlight width." },
                    "height": { "type": "number", "description": "Optional highlight height." },
                    "label": { "type": "string", "description": "Short instruction label shown next to the marker." },
                    "ttl_ms": { "type": "integer", "minimum": 200, "maximum": 30000, "description": "Auto-expiry time in milliseconds." }
                },
                "required": ["kind"]
            }),
        },
        RealtimeToolDeclaration {
            name: "scroll".to_string(),
            description: "Scroll the active or specified window by pixel/line deltas.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "delta_x": { "type": "number", "description": "Horizontal scroll delta (positive right, negative left)." },
                    "delta_y": { "type": "number", "description": "Vertical scroll delta (positive down, negative up)." },
                    "x": { "type": "number", "description": "Optional anchor X coordinate." },
                    "y": { "type": "number", "description": "Optional anchor Y coordinate." },
                    "app": { "type": "string", "description": "Optional target application selector." }
                },
                "required": ["delta_y"]
            }),
        },
        RealtimeToolDeclaration {
            name: "ask_confirm".to_string(),
            description: "Pause execution and show the non-bypassable local HUD Confirm Pill before any destructive, financial, external-communication, or sensitive action.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action_summary": { "type": "string", "description": "Clear summary of the pending action." },
                    "risk_reason": { "type": "string", "description": "Why explicit user approval is required." },
                    "target_app": { "type": "string", "description": "Application affected by the pending action." }
                },
                "required": ["action_summary", "risk_reason"]
            }),
        },
        RealtimeToolDeclaration {
            name: "delegate_to_session".to_string(),
            description: "Hand off a coding task or visual bug reproduction (with optional latest screenshot frame and AX context) to an active TerminalX coding agent session.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "string", "description": "Optional target TerminalX coding session ID; omits to target the active workspace session." },
                    "task": { "type": "string", "description": "Actionable engineering instruction for the coding agent." },
                    "repro_summary": { "type": "string", "description": "Observed visual symptoms and reproduction steps from the live screen." },
                    "attach_latest_frame": { "type": "boolean", "description": "Whether to attach the latest buffered desktop keyframe." },
                    "ax_context": { "type": "string", "description": "Optional accessibility / DOM context captured from the target window." }
                },
                "required": ["task"]
            }),
        },
    ]
}

/// Converts canonical tool declarations to Gemini Live `functionDeclarations` format.
pub fn to_gemini_function_declarations(tools: &[RealtimeToolDeclaration]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters,
            })
        })
        .collect()
}

/// Converts canonical tool declarations to OpenAI Realtime `session.tools` format.
pub fn to_openai_realtime_tools(tools: &[RealtimeToolDeclaration]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters,
            })
        })
        .collect()
}

/// Converts canonical tool declarations to Ollama `/api/chat` OpenAI-compatible `tools` format.
pub fn to_ollama_tools(tools: &[RealtimeToolDeclaration]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.parameters,
                }
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Provider-Agnostic RealtimeMultimodalBackend Async Trait
// ---------------------------------------------------------------------------

/// Provider-agnostic bidirectional voice+vision streaming backend.
pub trait RealtimeMultimodalBackend: Send {
    /// Identifies which provider implementation backs this instance.
    fn provider_kind(&self) -> RealtimeProviderKind;

    /// Connects and performs the protocol setup/session handshake.
    fn connect<'a>(&'a mut self, config: &'a RealtimeConfig) -> BoxFuture<'a, Result<(), RealtimeError>>;

    /// Streams a chunk of little-endian signed 16-bit mono PCM audio to the model.
    fn send_audio_pcm16<'a>(
        &'a mut self,
        pcm16_le: &'a [u8],
        sample_rate_hz: u32,
    ) -> BoxFuture<'a, Result<(), RealtimeError>>;

    /// Streams a JPEG keyframe (plus optional window/AX metadata) to the model.
    fn send_video_frame<'a>(
        &'a mut self,
        frame: &'a CapturedFrame,
    ) -> BoxFuture<'a, Result<(), RealtimeError>>;

    /// Sends a user text turn to the model.
    fn send_text<'a>(&'a mut self, text: &'a str) -> BoxFuture<'a, Result<(), RealtimeError>>;

    /// Sends the structured JSON result of a previously requested tool call back to the model.
    fn send_tool_result<'a>(
        &'a mut self,
        call_id: &'a str,
        name: &'a str,
        result: Value,
    ) -> BoxFuture<'a, Result<(), RealtimeError>>;

    /// Signals an immediate barge-in interruption so the model cancels any in-flight speech/turn.
    fn interrupt_barge_in(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>>;

    /// Awaits the next structured event from the backend (`Ok(None)` indicates clean EOF/close).
    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<RealtimeEvent>, RealtimeError>>;

    /// Gracefully closes the underlying transport.
    fn disconnect(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>>;
}

/// Instantiates the concrete [`RealtimeMultimodalBackend`] for `kind`.
pub fn build_backend(kind: RealtimeProviderKind) -> Box<dyn RealtimeMultimodalBackend> {
    match kind {
        RealtimeProviderKind::GeminiLive => Box::new(gemini_live::GeminiLiveBackend::new()),
        RealtimeProviderKind::OpenAiRealtime => {
            Box::new(openai_realtime::OpenAiRealtimeBackend::new())
        }
        RealtimeProviderKind::LocalOllama => Box::new(local_ollama::LocalOllamaBackend::new()),
    }
}

// ---------------------------------------------------------------------------
// Injectable ComputerActionExecutor Trait & Typed Requests
// ---------------------------------------------------------------------------

/// Typed computer-use or session-delegation action decoded from a model tool call.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ComputerActionRequest {
    Click {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        x: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        y: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        button: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        click_count: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        element_index: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    TypeText {
        text: String,
        submit: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        element_index: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Annotate {
        kind: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        x: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        y: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        width: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        height: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
    },
    Scroll {
        delta_x: f64,
        delta_y: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        x: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        y: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app: Option<String>,
    },
    AskConfirm {
        action_summary: String,
        risk_reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_app: Option<String>,
    },
    DelegateToSession {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repro_summary: Option<String>,
        attach_latest_frame: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ax_context: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        latest_frame_seq: Option<u64>,
    },
    Custom {
        name: String,
        args: Value,
    },
}

impl ComputerActionRequest {
    /// Parses a model tool invocation into a strongly typed [`ComputerActionRequest`].
    pub fn from_tool_call(
        name: &str,
        args: &Value,
        latest_frame: Option<&CapturedFrame>,
    ) -> Result<Self, String> {
        let obj = args.as_object();
        let get_str = |k: &str| {
            obj.and_then(|m| m.get(k))
                .and_then(Value::as_str)
                .map(String::from)
        };
        let get_f64 = |k: &str| obj.and_then(|m| m.get(k)).and_then(Value::as_f64);
        let get_u64 = |k: &str| obj.and_then(|m| m.get(k)).and_then(Value::as_u64);
        let get_bool = |k: &str| obj.and_then(|m| m.get(k)).and_then(Value::as_bool);

        match name {
            "click" => Ok(Self::Click {
                x: get_f64("x"),
                y: get_f64("y"),
                button: get_str("button"),
                click_count: get_u64("click_count").and_then(|v| u8::try_from(v).ok()),
                element_index: get_u64("element_index").and_then(|v| u32::try_from(v).ok()),
                app: get_str("app"),
                reason: get_str("reason"),
            }),
            "type_text" => {
                let text = get_str("text")
                    .ok_or_else(|| "type_text requires string field `text`".to_string())?;
                Ok(Self::TypeText {
                    text,
                    submit: get_bool("submit").unwrap_or(false),
                    element_index: get_u64("element_index").and_then(|v| u32::try_from(v).ok()),
                    app: get_str("app"),
                    reason: get_str("reason"),
                })
            }
            "annotate" => {
                let kind = get_str("kind")
                    .ok_or_else(|| "annotate requires string field `kind`".to_string())?;
                Ok(Self::Annotate {
                    kind,
                    x: get_f64("x"),
                    y: get_f64("y"),
                    width: get_f64("width"),
                    height: get_f64("height"),
                    label: get_str("label"),
                    ttl_ms: get_u64("ttl_ms"),
                })
            }
            "scroll" => {
                let delta_y = get_f64("delta_y")
                    .ok_or_else(|| "scroll requires numeric field `delta_y`".to_string())?;
                Ok(Self::Scroll {
                    delta_x: get_f64("delta_x").unwrap_or(0.0),
                    delta_y,
                    x: get_f64("x"),
                    y: get_f64("y"),
                    app: get_str("app"),
                })
            }
            "ask_confirm" => {
                let action_summary = get_str("action_summary")
                    .ok_or_else(|| "ask_confirm requires string field `action_summary`".to_string())?;
                let risk_reason = get_str("risk_reason")
                    .ok_or_else(|| "ask_confirm requires string field `risk_reason`".to_string())?;
                Ok(Self::AskConfirm {
                    action_summary,
                    risk_reason,
                    target_app: get_str("target_app"),
                })
            }
            "delegate_to_session" => {
                let task = get_str("task")
                    .ok_or_else(|| "delegate_to_session requires string field `task`".to_string())?;
                let attach_latest_frame = get_bool("attach_latest_frame").unwrap_or(true);
                let ax_context = get_str("ax_context")
                    .or_else(|| latest_frame.and_then(|f| f.ax_summary.clone()));
                Ok(Self::DelegateToSession {
                    session_id: get_str("session_id"),
                    task,
                    repro_summary: get_str("repro_summary"),
                    attach_latest_frame,
                    ax_context,
                    latest_frame_seq: if attach_latest_frame {
                        latest_frame.map(|f| f.seq)
                    } else {
                        None
                    },
                })
            }
            other => Ok(Self::Custom {
                name: other.to_string(),
                args: args.clone(),
            }),
        }
    }
}

/// Structured result returned by [`ComputerActionExecutor::execute`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerActionResult {
    pub ok: bool,
    pub output: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ComputerActionResult {
    pub fn success(output: Value) -> Self {
        Self {
            ok: true,
            output,
            error: None,
        }
    }

    pub fn failure(message: impl Into<String>) -> Self {
        let msg = message.into();
        Self {
            ok: false,
            output: json!({ "ok": false, "error": msg }),
            error: Some(msg),
        }
    }

    pub fn into_tool_payload(self) -> Value {
        if self.ok {
            json!({ "ok": true, "result": self.output })
        } else {
            json!({ "ok": false, "error": self.error.unwrap_or_else(|| "action failed".into()), "result": self.output })
        }
    }
}

/// Injectable execution surface connecting realtime model tool calls to
/// TerminalX's policy engine, desktop input/HUD overlay, and coding-session bridge.
pub trait ComputerActionExecutor: Send + Sync {
    fn execute(&self, action: ComputerActionRequest) -> BoxFuture<'_, ComputerActionResult>;
}

// ---------------------------------------------------------------------------
// LiveComputerSession Orchestrator
// ---------------------------------------------------------------------------

/// High-level lifecycle state of a [`LiveComputerSession`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveSessionState {
    Disconnected,
    Ready,
    Listening,
    Speaking,
    ExecutingTool,
    Aborted,
}

/// Output event surfaced by [`LiveComputerSession::step_once`] to the UI/audio player.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum LiveSessionEvent {
    Realtime(RealtimeEvent),
    ToolExecuted {
        call_id: String,
        name: String,
        result: ComputerActionResult,
    },
    BargeInTriggered {
        generation: u64,
    },
    Aborted,
}

/// Lock-free emergency control handle for a [`LiveComputerSession`].
/// Can be cloned and passed to a global `Esc+Esc` hotkey listener or physical
/// mouse-takeover detector so `abort()` executes immediately without waiting on
/// any session or backend mutex.
#[derive(Clone)]
pub struct SessionHandle {
    aborted: Arc<AtomicBool>,
    agent_speaking: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    abort_notify: Arc<Notify>,
}

impl SessionHandle {
    /// Immediately signals session abort and wakes any awaited `step_once()` or tool execution.
    pub fn abort(&self) {
        self.aborted.store(true, Ordering::SeqCst);
        self.agent_speaking.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.abort_notify.notify_waiters();
    }

    pub fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::Acquire)
    }

    pub fn is_agent_speaking(&self) -> bool {
        self.agent_speaking.load(Ordering::Acquire)
    }

    /// Monotonically incremented on every barge-in or abort so stale audio chunks
    /// belonging to an earlier generation can be discarded instantaneously.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }
}

/// Full-duplex voice + vision + computer-action orchestrator.
pub struct LiveComputerSession {
    backend: Box<dyn RealtimeMultimodalBackend>,
    frames: Arc<FrameRingBuffer>,
    executor: Arc<dyn ComputerActionExecutor>,
    vad: VadEndpointDetector,
    state: LiveSessionState,
    input_sample_rate_hz: u32,
    aborted: Arc<AtomicBool>,
    agent_speaking: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    abort_notify: Arc<Notify>,
}

impl LiveComputerSession {
    pub fn new(
        backend: Box<dyn RealtimeMultimodalBackend>,
        frames: Arc<FrameRingBuffer>,
        executor: Arc<dyn ComputerActionExecutor>,
        vad_config: VadConfig,
    ) -> Self {
        let input_sample_rate_hz = vad_config.sample_rate_hz;
        Self {
            backend,
            frames,
            executor,
            vad: VadEndpointDetector::new(vad_config),
            state: LiveSessionState::Disconnected,
            input_sample_rate_hz,
            aborted: Arc::new(AtomicBool::new(false)),
            agent_speaking: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(AtomicU64::new(0)),
            abort_notify: Arc::new(Notify::new()),
        }
    }

    /// Returns a lock-free [`SessionHandle`] for external killswitch / takeover integration.
    pub fn handle(&self) -> SessionHandle {
        SessionHandle {
            aborted: Arc::clone(&self.aborted),
            agent_speaking: Arc::clone(&self.agent_speaking),
            generation: Arc::clone(&self.generation),
            abort_notify: Arc::clone(&self.abort_notify),
        }
    }

    pub fn state(&self) -> LiveSessionState {
        if self.aborted.load(Ordering::Acquire) {
            LiveSessionState::Aborted
        } else {
            self.state
        }
    }

    pub fn provider_kind(&self) -> RealtimeProviderKind {
        self.backend.provider_kind()
    }

    pub fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::Acquire)
    }

    pub fn is_agent_speaking(&self) -> bool {
        self.agent_speaking.load(Ordering::Acquire)
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub fn frames(&self) -> &Arc<FrameRingBuffer> {
        &self.frames
    }

    pub fn vad(&self) -> &VadEndpointDetector {
        &self.vad
    }

    /// Connects the underlying realtime backend and transitions to [`LiveSessionState::Ready`].
    pub async fn connect(&mut self, config: &RealtimeConfig) -> Result<(), RealtimeError> {
        if self.is_aborted() {
            return Err(RealtimeError::Aborted);
        }
        self.input_sample_rate_hz = config.input_sample_rate_hz;
        self.backend.connect(config).await?;
        self.state = LiveSessionState::Ready;
        Ok(())
    }

    /// Ingests microphone PCM16 little-endian audio, runs local VAD + barge-in detection,
    /// immediately cancels agent speech if barge-in triggers, and streams audio to the backend.
    pub async fn push_mic_pcm16(
        &mut self,
        pcm16_le: &[u8],
        speech_probability: Option<f32>,
    ) -> Result<Vec<VadEvent>, RealtimeError> {
        if self.is_aborted() {
            return Err(RealtimeError::Aborted);
        }

        let samples = pcm16le_bytes_to_samples(pcm16_le);
        let vad_events = self.vad.process_pcm16(&samples, speech_probability);

        let barge_in = vad_events
            .iter()
            .any(|evt| matches!(evt, VadEvent::BargeInDetected { .. }));
        if barge_in {
            self.trigger_barge_in().await?;
        } else if vad_events
            .iter()
            .any(|evt| matches!(evt, VadEvent::SpeechStarted { .. }))
        {
            self.state = LiveSessionState::Listening;
        }

        if !pcm16_le.is_empty() {
            self.backend
                .send_audio_pcm16(pcm16_le, self.input_sample_rate_hz)
                .await?;
        }
        Ok(vad_events)
    }

    /// Passes a captured frame through [`FrameRingBuffer`] (diff-gating + adaptive FPS)
    /// and streams it to the backend only when accepted.
    pub async fn push_video_frame(
        &mut self,
        frame: CapturedFrame,
    ) -> Result<FramePushOutcome, RealtimeError> {
        if self.is_aborted() {
            return Err(RealtimeError::Aborted);
        }
        let outcome = self.frames.push(frame);
        if outcome.accepted {
            if let Some(latest) = self.frames.latest() {
                self.backend.send_video_frame(&latest).await?;
            }
        }
        Ok(outcome)
    }

    /// Sends a direct user text command into the realtime session.
    pub async fn send_user_text(&mut self, text: &str) -> Result<(), RealtimeError> {
        if self.is_aborted() {
            return Err(RealtimeError::Aborted);
        }
        if self.is_agent_speaking() {
            self.trigger_barge_in().await?;
        }
        self.backend.send_text(text).await
    }

    /// Immediately cancels active assistant speech/output and increments the audio generation.
    pub async fn trigger_barge_in(&mut self) -> Result<u64, RealtimeError> {
        if self.is_aborted() {
            return Err(RealtimeError::Aborted);
        }
        let next_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.agent_speaking.store(false, Ordering::SeqCst);
        self.vad.set_agent_speaking(false);
        self.state = LiveSessionState::Listening;
        self.backend.interrupt_barge_in().await?;
        Ok(next_gen)
    }

    /// Processes a single incoming event from the backend, automatically dispatching
    /// tool calls to [`ComputerActionExecutor`] and racing against external `abort()`.
    pub async fn step_once(&mut self) -> Result<Option<LiveSessionEvent>, RealtimeError> {
        if self.is_aborted() {
            self.state = LiveSessionState::Aborted;
            return Ok(Some(LiveSessionEvent::Aborted));
        }

        let start_gen = self.generation();
        let next = tokio::select! {
            biased;
            _ = self.abort_notify.notified() => {
                self.state = LiveSessionState::Aborted;
                return Ok(Some(LiveSessionEvent::Aborted));
            }
            res = self.backend.next_event() => res?,
        };

        if self.is_aborted() {
            self.state = LiveSessionState::Aborted;
            return Ok(Some(LiveSessionEvent::Aborted));
        }

        let Some(event) = next else {
            self.agent_speaking.store(false, Ordering::SeqCst);
            self.vad.set_agent_speaking(false);
            self.state = LiveSessionState::Disconnected;
            return Ok(None);
        };

        match event {
            RealtimeEvent::AudioOutPcm { .. } => {
                // Drop stale audio if a barge-in or abort bumped generation mid-flight.
                if self.generation() != start_gen || self.is_aborted() {
                    return Ok(Some(LiveSessionEvent::BargeInTriggered {
                        generation: self.generation(),
                    }));
                }
                self.agent_speaking.store(true, Ordering::SeqCst);
                self.vad.set_agent_speaking(true);
                self.state = LiveSessionState::Speaking;
                Ok(Some(LiveSessionEvent::Realtime(event)))
            }
            RealtimeEvent::BargeInDetected => {
                let next_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
                self.agent_speaking.store(false, Ordering::SeqCst);
                self.vad.set_agent_speaking(false);
                self.state = LiveSessionState::Listening;
                Ok(Some(LiveSessionEvent::BargeInTriggered {
                    generation: next_gen,
                }))
            }
            RealtimeEvent::TurnComplete => {
                self.agent_speaking.store(false, Ordering::SeqCst);
                self.vad.set_agent_speaking(false);
                self.state = LiveSessionState::Ready;
                Ok(Some(LiveSessionEvent::Realtime(event)))
            }
            RealtimeEvent::ToolCall {
                call_id,
                name,
                args,
            } => {
                self.state = LiveSessionState::ExecutingTool;
                let latest = self.frames.latest();
                let now_ms = latest.as_ref().map(|f| f.timestamp_ms).unwrap_or(0);
                self.frames.notify_action(now_ms);

                let result = match ComputerActionRequest::from_tool_call(
                    &name,
                    &args,
                    latest.as_ref(),
                ) {
                    Ok(request) => {
                        let exec_fut = self.executor.execute(request);
                        tokio::select! {
                            biased;
                            _ = self.abort_notify.notified() => {
                                self.state = LiveSessionState::Aborted;
                                return Ok(Some(LiveSessionEvent::Aborted));
                            }
                            res = exec_fut => res,
                        }
                    }
                    Err(err) => ComputerActionResult::failure(err),
                };

                if self.is_aborted() {
                    self.state = LiveSessionState::Aborted;
                    return Ok(Some(LiveSessionEvent::Aborted));
                }

                self.backend
                    .send_tool_result(&call_id, &name, result.clone().into_tool_payload())
                    .await?;
                self.state = LiveSessionState::Ready;
                Ok(Some(LiveSessionEvent::ToolExecuted {
                    call_id,
                    name,
                    result,
                }))
            }
            other => Ok(Some(LiveSessionEvent::Realtime(other))),
        }
    }

    /// Immediately aborts the session, cancels any in-flight backend output, and disconnects.
    pub async fn abort(&mut self) -> Result<(), RealtimeError> {
        self.handle().abort();
        self.vad.set_agent_speaking(false);
        self.vad.reset();
        self.state = LiveSessionState::Aborted;
        let _ = self.backend.interrupt_barge_in().await;
        let _ = self.backend.disconnect().await;
        Ok(())
    }

    /// Gracefully disconnects the backend without marking the session as emergency-aborted.
    pub async fn disconnect(&mut self) -> Result<(), RealtimeError> {
        self.agent_speaking.store(false, Ordering::SeqCst);
        self.vad.set_agent_speaking(false);
        self.state = LiveSessionState::Disconnected;
        self.backend.disconnect().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use parking_lot::Mutex;
    use tokio::sync::Notify as AsyncNotify;

    #[derive(Default)]
    struct MockBackendState {
        connected: bool,
        disconnected: bool,
        barge_in_count: usize,
        audio_chunks: Vec<(usize, u32)>,
        sent_frame_seqs: Vec<u64>,
        sent_texts: Vec<String>,
        tool_results: Vec<(String, String, Value)>,
        incoming: VecDeque<RealtimeEvent>,
        block_next_event: bool,
    }

    struct MockBackend {
        state: Arc<Mutex<MockBackendState>>,
        wake: Arc<AsyncNotify>,
    }

    impl MockBackend {
        fn new() -> (Self, Arc<Mutex<MockBackendState>>, Arc<AsyncNotify>) {
            let state = Arc::new(Mutex::new(MockBackendState::default()));
            let wake = Arc::new(AsyncNotify::new());
            (
                Self {
                    state: Arc::clone(&state),
                    wake: Arc::clone(&wake),
                },
                state,
                wake,
            )
        }
    }

    impl RealtimeMultimodalBackend for MockBackend {
        fn provider_kind(&self) -> RealtimeProviderKind {
            RealtimeProviderKind::GeminiLive
        }

        fn connect<'a>(
            &'a mut self,
            _config: &'a RealtimeConfig,
        ) -> BoxFuture<'a, Result<(), RealtimeError>> {
            Box::pin(async move {
                self.state.lock().connected = true;
                Ok(())
            })
        }

        fn send_audio_pcm16<'a>(
            &'a mut self,
            pcm16_le: &'a [u8],
            sample_rate_hz: u32,
        ) -> BoxFuture<'a, Result<(), RealtimeError>> {
            let len = pcm16_le.len();
            Box::pin(async move {
                self.state.lock().audio_chunks.push((len, sample_rate_hz));
                Ok(())
            })
        }

        fn send_video_frame<'a>(
            &'a mut self,
            frame: &'a CapturedFrame,
        ) -> BoxFuture<'a, Result<(), RealtimeError>> {
            let seq = frame.seq;
            Box::pin(async move {
                self.state.lock().sent_frame_seqs.push(seq);
                Ok(())
            })
        }

        fn send_text<'a>(&'a mut self, text: &'a str) -> BoxFuture<'a, Result<(), RealtimeError>> {
            let owned = text.to_string();
            Box::pin(async move {
                self.state.lock().sent_texts.push(owned);
                Ok(())
            })
        }

        fn send_tool_result<'a>(
            &'a mut self,
            call_id: &'a str,
            name: &'a str,
            result: Value,
        ) -> BoxFuture<'a, Result<(), RealtimeError>> {
            let id = call_id.to_string();
            let nm = name.to_string();
            Box::pin(async move {
                self.state.lock().tool_results.push((id, nm, result));
                Ok(())
            })
        }

        fn interrupt_barge_in(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
            Box::pin(async move {
                self.state.lock().barge_in_count += 1;
                Ok(())
            })
        }

        fn next_event(&mut self) -> BoxFuture<'_, Result<Option<RealtimeEvent>, RealtimeError>> {
            Box::pin(async move {
                loop {
                    let (item, should_block) = {
                        let mut guard = self.state.lock();
                        (guard.incoming.pop_front(), guard.block_next_event)
                    };
                    if let Some(ev) = item {
                        return Ok(Some(ev));
                    }
                    if !should_block {
                        return Ok(None);
                    }
                    self.wake.notified().await;
                }
            })
        }

        fn disconnect(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
            Box::pin(async move {
                self.state.lock().disconnected = true;
                Ok(())
            })
        }
    }

    struct RecordingExecutor {
        recorded: Arc<Mutex<Vec<ComputerActionRequest>>>,
    }

    impl RecordingExecutor {
        fn new() -> (Arc<Self>, Arc<Mutex<Vec<ComputerActionRequest>>>) {
            let recorded = Arc::new(Mutex::new(Vec::new()));
            (
                Arc::new(Self {
                    recorded: Arc::clone(&recorded),
                }),
                recorded,
            )
        }
    }

    impl ComputerActionExecutor for RecordingExecutor {
        fn execute(&self, action: ComputerActionRequest) -> BoxFuture<'_, ComputerActionResult> {
            let recorded = Arc::clone(&self.recorded);
            Box::pin(async move {
                recorded.lock().push(action);
                ComputerActionResult::success(json!({ "dispatched": true }))
            })
        }
    }

    fn loud_pcm16_bytes(num_samples: usize, amplitude: i16) -> Vec<u8> {
        let mut out = Vec::with_capacity(num_samples * 2);
        for i in 0..num_samples {
            let sample = if i % 2 == 0 { amplitude } else { -amplitude };
            out.extend_from_slice(&sample.to_le_bytes());
        }
        out
    }

    fn test_frame(seq: u64, ts_ms: u64, fill: u8) -> CapturedFrame {
        CapturedFrame {
            seq,
            timestamp_ms: ts_ms,
            width: 1280,
            height: 720,
            jpeg_bytes: vec![fill; 1024],
            window_id: Some("chrome-1".into()),
            app_name: Some("Google Chrome".into()),
            ax_summary: Some("AXButton: Submit".into()),
        }
    }

    #[test]
    fn canonical_tools_render_for_all_three_backends() {
        let tools = canonical_computer_use_tools();
        let names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "click",
                "type_text",
                "annotate",
                "scroll",
                "ask_confirm",
                "delegate_to_session"
            ]
        );

        let gemini = to_gemini_function_declarations(&tools);
        assert_eq!(gemini.len(), 6);
        assert_eq!(gemini[5]["name"], "delegate_to_session");

        let openai = to_openai_realtime_tools(&tools);
        assert_eq!(openai.len(), 6);
        assert_eq!(openai[0]["type"], "function");
        assert_eq!(openai[0]["name"], "click");

        let ollama = to_ollama_tools(&tools);
        assert_eq!(ollama.len(), 6);
        assert_eq!(ollama[5]["type"], "function");
        assert_eq!(ollama[5]["function"]["name"], "delegate_to_session");
    }

    #[test]
    fn realtime_config_debug_redacts_api_key() {
        let mut cfg = RealtimeConfig::for_provider(RealtimeProviderKind::GeminiLive);
        cfg.api_key = Some("AIzaSuperSecretKey12345".into());
        let debug_str = format!("{cfg:?}");
        assert!(!debug_str.contains("AIzaSuperSecretKey12345"));
        assert!(debug_str.contains("[REDACTED]"));
    }

    #[tokio::test]
    async fn session_barge_in_cancels_agent_speech_and_notifies_backend() {
        let (backend, bstate, _wake) = MockBackend::new();
        let (executor, _recorded) = RecordingExecutor::new();
        let frames = Arc::new(FrameRingBuffer::with_defaults());

        let mut session = LiveComputerSession::new(
            Box::new(backend),
            frames,
            executor,
            VadConfig::default(),
        );
        let cfg = RealtimeConfig::for_provider(RealtimeProviderKind::GeminiLive);
        session.connect(&cfg).await.unwrap();

        // Model starts speaking audio.
        bstate.lock().incoming.push_back(RealtimeEvent::AudioOutPcm {
            pcm16_le: vec![1, 2, 3, 4],
            sample_rate_hz: 24_000,
        });
        let ev = session.step_once().await.unwrap().unwrap();
        assert!(matches!(
            ev,
            LiveSessionEvent::Realtime(RealtimeEvent::AudioOutPcm { .. })
        ));
        assert!(session.is_agent_speaking());
        assert!(session.vad().is_agent_speaking());
        assert_eq!(session.generation(), 0);

        // User speaks loudly for >128ms (5 windows * 512 samples = 160ms at 16kHz) -> VAD barge-in!
        let pcm = loud_pcm16_bytes(512 * 5, 18_000);
        let vad_events = session.push_mic_pcm16(&pcm, Some(0.92)).await.unwrap();
        assert!(vad_events
            .iter()
            .any(|e| matches!(e, VadEvent::BargeInDetected { .. })));

        assert!(!session.is_agent_speaking());
        assert!(!session.vad().is_agent_speaking());
        assert_eq!(session.generation(), 1);
        assert_eq!(bstate.lock().barge_in_count, 1);
    }

    #[tokio::test]
    async fn session_executes_tool_calls_and_gates_static_frames() {
        let (backend, bstate, _wake) = MockBackend::new();
        let (executor, recorded) = RecordingExecutor::new();
        let frames = Arc::new(FrameRingBuffer::with_defaults());

        let mut session = LiveComputerSession::new(
            Box::new(backend),
            frames,
            executor,
            VadConfig::default(),
        );
        let cfg = RealtimeConfig::for_provider(RealtimeProviderKind::GeminiLive);
        session.connect(&cfg).await.unwrap();

        // Push initial frame -> accepted & streamed.
        let o1 = session.push_video_frame(test_frame(1, 0, 0x22)).await.unwrap();
        assert!(o1.accepted);
        // Push identical static frame after 300ms -> dropped, not sent to backend.
        let o2 = session.push_video_frame(test_frame(2, 300, 0x22)).await.unwrap();
        assert!(!o2.accepted);
        assert_eq!(bstate.lock().sent_frame_seqs, vec![1]);

        // Backend emits delegate_to_session tool call -> executor receives latest frame seq & AX summary.
        bstate.lock().incoming.push_back(RealtimeEvent::ToolCall {
            call_id: "call-42".into(),
            name: "delegate_to_session".into(),
            args: json!({
                "task": "Fix submit button handler",
                "repro_summary": "Button stays disabled after validation passes",
                "attach_latest_frame": true
            }),
        });

        let ev = session.step_once().await.unwrap().unwrap();
        match ev {
            LiveSessionEvent::ToolExecuted {
                call_id,
                name,
                result,
            } => {
                assert_eq!(call_id, "call-42");
                assert_eq!(name, "delegate_to_session");
                assert!(result.ok);
            }
            other => panic!("expected ToolExecuted, got {other:?}"),
        }

        let actions = recorded.lock();
        assert_eq!(actions.len(), 1);
        match &actions[0] {
            ComputerActionRequest::DelegateToSession {
                task,
                latest_frame_seq,
                ax_context,
                ..
            } => {
                assert_eq!(task, "Fix submit button handler");
                assert_eq!(*latest_frame_seq, Some(1));
                assert_eq!(ax_context.as_deref(), Some("AXButton: Submit"));
            }
            other => panic!("unexpected action: {other:?}"),
        }

        // Backend received the tool result back.
        let results = &bstate.lock().tool_results;
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].0, "call-42");
        assert_eq!(results[0].1, "delegate_to_session");
        assert_eq!(results[0].2["ok"], true);
    }

    #[tokio::test]
    async fn session_handle_aborts_blocked_step_immediately() {
        let (backend, bstate, _wake) = MockBackend::new();
        bstate.lock().block_next_event = true;
        let (executor, _recorded) = RecordingExecutor::new();
        let frames = Arc::new(FrameRingBuffer::with_defaults());

        let mut session = LiveComputerSession::new(
            Box::new(backend),
            frames,
            executor,
            VadConfig::default(),
        );
        let cfg = RealtimeConfig::for_provider(RealtimeProviderKind::GeminiLive);
        session.connect(&cfg).await.unwrap();

        let handle = session.handle();
        let abort_task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            handle.abort();
        });

        let ev = session.step_once().await.unwrap().unwrap();
        assert_eq!(ev, LiveSessionEvent::Aborted);
        assert_eq!(session.state(), LiveSessionState::Aborted);
        abort_task.await.unwrap();

        // Subsequent operations fail closed with Aborted.
        assert_eq!(
            session.send_user_text("hello").await.unwrap_err(),
            RealtimeError::Aborted
        );
        session.abort().await.unwrap();
        assert!(bstate.lock().disconnected);
    }
}
