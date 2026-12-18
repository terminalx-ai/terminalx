//! OpenAI Realtime bidirectional WebSocket client and pure wire codec.
//!
//! Implements the OpenAI Realtime session protocol (`session.update`,
//! `input_audio_buffer.append`, conversation item image/text injection,
//! `response.cancel` on barge-in, function call & `function_call_output` events).

use std::collections::VecDeque;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    http::{HeaderName, HeaderValue},
    Message,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::computer::stream::CapturedFrame;

use super::{
    to_openai_realtime_tools, BoxFuture, RealtimeConfig, RealtimeError, RealtimeEvent,
    RealtimeMultimodalBackend, RealtimeProviderKind, TranscriptRole,
    DEFAULT_OUTPUT_SAMPLE_RATE_HZ,
};

/// Default OpenAI Realtime model identifier.
pub const DEFAULT_OPENAI_REALTIME_MODEL: &str = "gpt-4o-realtime-preview";
/// Default OpenAI Realtime WebSocket endpoint base URL.
pub const DEFAULT_OPENAI_REALTIME_WS_URL: &str = "wss://api.openai.com/v1/realtime";

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Pure wire-protocol encoder/decoder for the OpenAI Realtime WebSocket API.
pub struct OpenAiRealtimeCodec;

impl OpenAiRealtimeCodec {
    /// Resolves the target OpenAI Realtime WebSocket URL, appending `?model=...` when
    /// using the default endpoint or when no `model` query param is already present.
    pub fn build_ws_url(config: &RealtimeConfig) -> Result<String, RealtimeError> {
        let base = config
            .endpoint_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_OPENAI_REALTIME_WS_URL);
        let mut parsed = url::Url::parse(base).map_err(|err| {
            RealtimeError::InvalidConfig(format!("invalid OpenAI Realtime URL: {err}"))
        })?;
        if !matches!(parsed.scheme(), "ws" | "wss") {
            return Err(RealtimeError::InvalidConfig(format!(
                "OpenAI Realtime endpoint must use ws:// or wss://, got `{}`",
                parsed.scheme()
            )));
        }
        let has_model_query = parsed.query_pairs().any(|(k, _)| k == "model");
        let model = config.model.trim();
        if !has_model_query && !model.is_empty() {
            parsed.query_pairs_mut().append_pair("model", model);
        }
        Ok(parsed.to_string())
    }

    /// Encodes the `session.update` handshake frame configuring instructions, voice,
    /// PCM16 formats, server VAD, and computer-use function tools.
    pub fn encode_session_update(config: &RealtimeConfig) -> Value {
        let mut session = json!({
            "modalities": ["text", "audio"],
            "instructions": config.system_prompt,
            "input_audio_format": "pcm16",
            "output_audio_format": "pcm16",
            "turn_detection": {
                "type": "server_vad",
                "create_response": true,
                "interrupt_response": true,
            },
            "tools": to_openai_realtime_tools(&config.tools),
            "tool_choice": "auto",
        });

        if let Some(voice) = config
            .voice
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            session["voice"] = json!(voice);
        }

        json!({
            "type": "session.update",
            "session": session,
        })
    }

    /// Encodes an `input_audio_buffer.append` frame carrying base64 PCM16 audio.
    pub fn encode_audio_append(pcm16_le: &[u8]) -> Value {
        json!({
            "type": "input_audio_buffer.append",
            "audio": BASE64_STANDARD.encode(pcm16_le),
        })
    }

    /// Encodes a `conversation.item.create` message carrying a JPEG screen keyframe
    /// (plus optional app/window/AX context text).
    pub fn encode_video_frame_item(frame: &CapturedFrame) -> Value {
        let data_url = format!(
            "data:image/jpeg;base64,{}",
            BASE64_STANDARD.encode(&frame.jpeg_bytes)
        );
        let mut content = vec![json!({
            "type": "input_image",
            "image_url": data_url,
        })];

        let mut meta_parts = Vec::new();
        if let Some(app) = frame.app_name.as_deref().filter(|s| !s.trim().is_empty()) {
            meta_parts.push(format!("app={app}"));
        }
        if let Some(win) = frame.window_id.as_deref().filter(|s| !s.trim().is_empty()) {
            meta_parts.push(format!("window={win}"));
        }
        if let Some(ax) = frame.ax_summary.as_deref().filter(|s| !s.trim().is_empty()) {
            meta_parts.push(format!("ax={ax}"));
        }
        if !meta_parts.is_empty() {
            content.push(json!({
                "type": "input_text",
                "text": format!(
                    "[screen frame #{} {}x{} | {}]",
                    frame.seq,
                    frame.width,
                    frame.height,
                    meta_parts.join("; ")
                ),
            }));
        }

        json!({
            "type": "conversation.item.create",
            "item": {
                "type": "message",
                "role": "user",
                "content": content,
            }
        })
    }

    /// Encodes a `conversation.item.create` user text message.
    pub fn encode_text_item(text: &str) -> Value {
        json!({
            "type": "conversation.item.create",
            "item": {
                "type": "message",
                "role": "user",
                "content": [{
                    "type": "input_text",
                    "text": text,
                }],
            }
        })
    }

    /// Encodes a `conversation.item.create` `function_call_output` payload.
    pub fn encode_tool_result_item(call_id: &str, result: &Value) -> Value {
        let output = match result {
            Value::String(s) => s.clone(),
            other => serde_json::to_string(other).unwrap_or_else(|_| "{}".to_string()),
        };
        json!({
            "type": "conversation.item.create",
            "item": {
                "type": "function_call_output",
                "call_id": call_id,
                "output": output,
            }
        })
    }

    /// Encodes a `response.create` trigger frame.
    pub fn encode_response_create() -> Value {
        json!({ "type": "response.create" })
    }

    /// Encodes a `response.cancel` barge-in cancellation frame.
    pub fn encode_response_cancel() -> Value {
        json!({ "type": "response.cancel" })
    }

    /// Decodes a single OpenAI Realtime server event JSON string into structured [`RealtimeEvent`]s.
    pub fn decode_server_event(raw_json: &str) -> Result<Vec<RealtimeEvent>, RealtimeError> {
        let value: Value = serde_json::from_str(raw_json).map_err(|err| {
            RealtimeError::Protocol(format!("invalid OpenAI Realtime JSON frame: {err}"))
        })?;
        Self::decode_server_value(&value)
    }

    /// Decodes a parsed OpenAI Realtime server event JSON [`Value`].
    pub fn decode_server_value(value: &Value) -> Result<Vec<RealtimeEvent>, RealtimeError> {
        let event_type = value
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                RealtimeError::Protocol("OpenAI Realtime server frame missing `type`".into())
            })?;

        let mut events = Vec::new();
        match event_type {
            "response.audio.delta" => {
                if let Some(delta_b64) = value.get("delta").and_then(Value::as_str) {
                    if !delta_b64.is_empty() {
                        let pcm16_le = BASE64_STANDARD.decode(delta_b64).map_err(|err| {
                            RealtimeError::Protocol(format!(
                                "invalid base64 in OpenAI response.audio.delta: {err}"
                            ))
                        })?;
                        events.push(RealtimeEvent::AudioOutPcm {
                            pcm16_le,
                            sample_rate_hz: DEFAULT_OUTPUT_SAMPLE_RATE_HZ,
                        });
                    }
                }
            }
            "response.audio_transcript.delta" | "response.text.delta" => {
                if let Some(text) = value
                    .get("delta")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    events.push(RealtimeEvent::TranscriptDelta {
                        text: text.to_string(),
                        is_final: false,
                        role: TranscriptRole::Assistant,
                    });
                }
            }
            "response.audio_transcript.done" => {
                if let Some(text) = value
                    .get("transcript")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    events.push(RealtimeEvent::TranscriptDelta {
                        text: text.to_string(),
                        is_final: true,
                        role: TranscriptRole::Assistant,
                    });
                }
            }
            "response.text.done" => {
                if let Some(text) = value
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    events.push(RealtimeEvent::TranscriptDelta {
                        text: text.to_string(),
                        is_final: true,
                        role: TranscriptRole::Assistant,
                    });
                }
            }
            "conversation.item.input_audio_transcription.completed" => {
                if let Some(text) = value
                    .get("transcript")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    events.push(RealtimeEvent::TranscriptDelta {
                        text: text.to_string(),
                        is_final: true,
                        role: TranscriptRole::User,
                    });
                }
            }
            "input_audio_buffer.speech_started" => {
                events.push(RealtimeEvent::BargeInDetected);
            }
            "response.function_call_arguments.done" => {
                let call_id = value
                    .get("call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("openai-call")
                    .to_string();
                let name = value
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        RealtimeError::Protocol(
                            "response.function_call_arguments.done missing `name`".into(),
                        )
                    })?
                    .to_string();
                let args = match value.get("arguments") {
                    Some(Value::String(raw)) => {
                        if raw.trim().is_empty() {
                            json!({})
                        } else {
                            serde_json::from_str::<Value>(raw).map_err(|err| {
                                RealtimeError::Protocol(format!(
                                    "invalid JSON in function_call arguments for `{name}`: {err}"
                                ))
                            })?
                        }
                    }
                    Some(other) => other.clone(),
                    None => json!({}),
                };
                events.push(RealtimeEvent::ToolCall {
                    call_id,
                    name,
                    args,
                });
            }
            "response.done" => {
                let status = value
                    .get("response")
                    .and_then(|r| r.get("status"))
                    .and_then(Value::as_str);
                if status == Some("cancelled") {
                    events.push(RealtimeEvent::BargeInDetected);
                }
                events.push(RealtimeEvent::TurnComplete);
            }
            "error" => {
                let err_obj = value.get("error").unwrap_or(value);
                let code = err_obj
                    .get("code")
                    .and_then(Value::as_str)
                    .or_else(|| err_obj.get("type").and_then(Value::as_str))
                    .unwrap_or("openai_realtime_error")
                    .to_string();
                let message = err_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown OpenAI Realtime error")
                    .to_string();
                let recoverable = matches!(
                    code.as_str(),
                    "response_cancel_not_active" | "input_audio_buffer_commit_empty"
                );
                events.push(RealtimeEvent::Error {
                    code,
                    message,
                    recoverable,
                });
            }
            // Informational / lifecycle events that require no upper-layer action.
            _ => {}
        }

        Ok(events)
    }
}

/// Live WebSocket backend implementing the OpenAI Realtime session protocol.
pub struct OpenAiRealtimeBackend {
    ws: Option<WsStream>,
    pending_events: VecDeque<RealtimeEvent>,
}

impl Default for OpenAiRealtimeBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl OpenAiRealtimeBackend {
    pub fn new() -> Self {
        Self {
            ws: None,
            pending_events: VecDeque::new(),
        }
    }

    async fn send_json(&mut self, payload: Value) -> Result<(), RealtimeError> {
        let ws = self.ws.as_mut().ok_or(RealtimeError::NotConnected)?;
        let serialized = serde_json::to_string(&payload).map_err(|err| {
            RealtimeError::Protocol(format!("failed to serialize OpenAI Realtime payload: {err}"))
        })?;
        ws.send(Message::Text(serialized.into()))
            .await
            .map_err(|err| {
                RealtimeError::Transport(format!("OpenAI Realtime WS send failed: {err}"))
            })
    }
}

impl RealtimeMultimodalBackend for OpenAiRealtimeBackend {
    fn provider_kind(&self) -> RealtimeProviderKind {
        RealtimeProviderKind::OpenAiRealtime
    }

    fn connect<'a>(&'a mut self, config: &'a RealtimeConfig) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            let ws_url = OpenAiRealtimeCodec::build_ws_url(config)?;
            let mut request = ws_url.into_client_request().map_err(|err| {
                RealtimeError::InvalidConfig(format!(
                    "failed to build OpenAI Realtime WS request: {err}"
                ))
            })?;

            request.headers_mut().insert(
                HeaderName::from_static("openai-beta"),
                HeaderValue::from_static("realtime=v1"),
            );

            if let Some(api_key) = config
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
            {
                let auth_val =
                    HeaderValue::from_str(&format!("Bearer {api_key}")).map_err(|err| {
                        RealtimeError::InvalidConfig(format!(
                            "invalid OpenAI API key header: {err}"
                        ))
                    })?;
                request
                    .headers_mut()
                    .insert(HeaderName::from_static("authorization"), auth_val);
            }

            let timeout = Duration::from_millis(config.connect_timeout_ms.max(1_000));
            let (ws, _response) =
                tokio::time::timeout(timeout, tokio_tungstenite::connect_async(request))
                    .await
                    .map_err(|_| {
                        RealtimeError::Transport(format!(
                            "OpenAI Realtime WebSocket connect timed out after {} ms",
                            timeout.as_millis()
                        ))
                    })?
                    .map_err(|err| {
                        RealtimeError::Transport(format!(
                            "OpenAI Realtime WebSocket connect failed: {err}"
                        ))
                    })?;

            self.ws = Some(ws);
            self.pending_events.clear();

            let session_update = OpenAiRealtimeCodec::encode_session_update(config);
            self.send_json(session_update).await
        })
    }

    fn send_audio_pcm16<'a>(
        &'a mut self,
        pcm16_le: &'a [u8],
        _sample_rate_hz: u32,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            if pcm16_le.is_empty() {
                return Ok(());
            }
            let payload = OpenAiRealtimeCodec::encode_audio_append(pcm16_le);
            self.send_json(payload).await
        })
    }

    fn send_video_frame<'a>(
        &'a mut self,
        frame: &'a CapturedFrame,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            if frame.is_empty() {
                return Ok(());
            }
            let payload = OpenAiRealtimeCodec::encode_video_frame_item(frame);
            self.send_json(payload).await
        })
    }

    fn send_text<'a>(&'a mut self, text: &'a str) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            self.send_json(OpenAiRealtimeCodec::encode_text_item(text))
                .await?;
            self.send_json(OpenAiRealtimeCodec::encode_response_create())
                .await
        })
    }

    fn send_tool_result<'a>(
        &'a mut self,
        call_id: &'a str,
        _name: &'a str,
        result: Value,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            self.send_json(OpenAiRealtimeCodec::encode_tool_result_item(
                call_id, &result,
            ))
            .await?;
            self.send_json(OpenAiRealtimeCodec::encode_response_create())
                .await
        })
    }

    fn interrupt_barge_in(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
        Box::pin(async move {
            self.pending_events.clear();
            self.send_json(OpenAiRealtimeCodec::encode_response_cancel())
                .await
        })
    }

    fn next_event(&mut self) -> BoxFuture<'_, Result<Option<RealtimeEvent>, RealtimeError>> {
        Box::pin(async move {
            loop {
                if let Some(event) = self.pending_events.pop_front() {
                    return Ok(Some(event));
                }

                let ws = self.ws.as_mut().ok_or(RealtimeError::NotConnected)?;
                match ws.next().await {
                    None => {
                        self.ws = None;
                        return Ok(None);
                    }
                    Some(Ok(Message::Text(text))) => {
                        let decoded = OpenAiRealtimeCodec::decode_server_event(text.as_str())?;
                        self.pending_events.extend(decoded);
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        let text = std::str::from_utf8(&bytes).map_err(|err| {
                            RealtimeError::Protocol(format!(
                                "OpenAI Realtime binary frame was not UTF-8 JSON: {err}"
                            ))
                        })?;
                        let decoded = OpenAiRealtimeCodec::decode_server_event(text)?;
                        self.pending_events.extend(decoded);
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = ws.send(Message::Pong(payload)).await;
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) => {
                        self.ws = None;
                        return Ok(None);
                    }
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(err)) => {
                        self.ws = None;
                        return Err(RealtimeError::Transport(format!(
                            "OpenAI Realtime WS read failed: {err}"
                        )));
                    }
                }
            }
        })
    }

    fn disconnect(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
        Box::pin(async move {
            self.pending_events.clear();
            if let Some(mut ws) = self.ws.take() {
                let _ = ws.close(None).await;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn codec_encodes_session_update_audio_image_cancel_and_tool_output() {
        let mut cfg = RealtimeConfig::for_provider(RealtimeProviderKind::OpenAiRealtime);
        cfg.voice = Some("verse".into());

        let url = OpenAiRealtimeCodec::build_ws_url(&cfg).unwrap();
        assert_eq!(
            url,
            "wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview"
        );

        let update = OpenAiRealtimeCodec::encode_session_update(&cfg);
        assert_eq!(update["type"], "session.update");
        assert_eq!(update["session"]["voice"], "verse");
        assert_eq!(update["session"]["input_audio_format"], "pcm16");
        assert_eq!(update["session"]["tools"].as_array().unwrap().len(), 6);

        let audio = OpenAiRealtimeCodec::encode_audio_append(&[0xAA, 0xBB]);
        assert_eq!(audio["type"], "input_audio_buffer.append");
        assert_eq!(audio["audio"], BASE64_STANDARD.encode([0xAA, 0xBB]));

        let frame = CapturedFrame {
            seq: 3,
            timestamp_ms: 500,
            width: 1280,
            height: 720,
            jpeg_bytes: vec![0xFF, 0xD8, 0xFF, 0xD9],
            window_id: Some("w-9".into()),
            app_name: Some("Safari".into()),
            ax_summary: Some("AXTextField: Search".into()),
        };
        let img = OpenAiRealtimeCodec::encode_video_frame_item(&frame);
        assert_eq!(img["type"], "conversation.item.create");
        assert_eq!(img["item"]["content"][0]["type"], "input_image");
        assert!(img["item"]["content"][0]["image_url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/jpeg;base64,"));
        assert!(img["item"]["content"][1]["text"]
            .as_str()
            .unwrap()
            .contains("Safari"));

        let tool_out = OpenAiRealtimeCodec::encode_tool_result_item(
            "call-7",
            &json!({ "ok": true, "clicked": true }),
        );
        assert_eq!(tool_out["item"]["type"], "function_call_output");
        assert_eq!(tool_out["item"]["call_id"], "call-7");
        assert!(tool_out["item"]["output"].as_str().unwrap().contains("clicked"));

        assert_eq!(
            OpenAiRealtimeCodec::encode_response_cancel()["type"],
            "response.cancel"
        );
    }

    #[test]
    fn codec_decodes_audio_transcripts_barge_in_function_calls_and_errors() {
        // Audio delta.
        let pcm = vec![0x11u8, 0x22, 0x33, 0x44];
        let audio_ev = OpenAiRealtimeCodec::decode_server_event(
            &json!({
                "type": "response.audio.delta",
                "delta": BASE64_STANDARD.encode(&pcm),
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            audio_ev,
            vec![RealtimeEvent::AudioOutPcm {
                pcm16_le: pcm,
                sample_rate_hz: 24_000,
            }]
        );

        // Transcript delta + done.
        let t_delta = OpenAiRealtimeCodec::decode_server_event(
            r#"{"type":"response.audio_transcript.delta","delta":"Scrolling down"}"#,
        )
        .unwrap();
        assert_eq!(
            t_delta,
            vec![RealtimeEvent::TranscriptDelta {
                text: "Scrolling down".into(),
                is_final: false,
                role: TranscriptRole::Assistant,
            }]
        );

        // Barge-in via speech_started.
        let barge = OpenAiRealtimeCodec::decode_server_event(
            r#"{"type":"input_audio_buffer.speech_started"}"#,
        )
        .unwrap();
        assert_eq!(barge, vec![RealtimeEvent::BargeInDetected]);

        // Function call arguments done.
        let fn_call = OpenAiRealtimeCodec::decode_server_event(
            &json!({
                "type": "response.function_call_arguments.done",
                "call_id": "call_abc",
                "name": "scroll",
                "arguments": r#"{"delta_y": 240}"#,
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            fn_call,
            vec![RealtimeEvent::ToolCall {
                call_id: "call_abc".into(),
                name: "scroll".into(),
                args: json!({ "delta_y": 240 }),
            }]
        );

        // Cancelled response.done produces BargeInDetected + TurnComplete.
        let done_cancelled = OpenAiRealtimeCodec::decode_server_event(
            r#"{"type":"response.done","response":{"status":"cancelled"}}"#,
        )
        .unwrap();
        assert_eq!(
            done_cancelled,
            vec![RealtimeEvent::BargeInDetected, RealtimeEvent::TurnComplete]
        );

        // Recoverable cancel error.
        let err = OpenAiRealtimeCodec::decode_server_event(
            r#"{"type":"error","error":{"code":"response_cancel_not_active","message":"No active response"}}"#,
        )
        .unwrap();
        assert_eq!(
            err,
            vec![RealtimeEvent::Error {
                code: "response_cancel_not_active".into(),
                message: "No active response".into(),
                recoverable: true,
            }]
        );
    }

    #[tokio::test]
    async fn loopback_ws_round_trip_session_update_cancel_and_tool_result() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();

            // 1. Expect session.update.
            let first = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let first_json: Value = serde_json::from_str(first.as_str()).unwrap();
            assert_eq!(first_json["type"], "session.update");
            ws.send(Message::Text(r#"{"type":"session.updated"}"#.into()))
                .await
                .unwrap();

            // 2. Expect response.cancel on barge-in.
            let cancel = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let cancel_json: Value = serde_json::from_str(cancel.as_str()).unwrap();
            assert_eq!(cancel_json["type"], "response.cancel");

            // 3. Emit a function call.
            let fc = json!({
                "type": "response.function_call_arguments.done",
                "call_id": "call-oa-1",
                "name": "type_text",
                "arguments": r#"{"text":"hello","submit":true}"#,
            });
            ws.send(Message::Text(fc.to_string().into())).await.unwrap();

            // 4. Expect function_call_output + response.create.
            let out_item = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let out_json: Value = serde_json::from_str(out_item.as_str()).unwrap();
            assert_eq!(out_json["item"]["type"], "function_call_output");
            assert_eq!(out_json["item"]["call_id"], "call-oa-1");

            let resp_create = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let resp_create_json: Value = serde_json::from_str(resp_create.as_str()).unwrap();
            assert_eq!(resp_create_json["type"], "response.create");

            ws.send(Message::Text(
                r#"{"type":"response.done","response":{"status":"completed"}}"#.into(),
            ))
            .await
            .unwrap();
            let _ = ws.close(None).await;
        });

        let mut cfg = RealtimeConfig::for_provider(RealtimeProviderKind::OpenAiRealtime);
        cfg.endpoint_url = Some(format!("ws://127.0.0.1:{port}/v1/realtime"));
        cfg.api_key = Some("sk-test".into());

        let mut backend = OpenAiRealtimeBackend::new();
        backend.connect(&cfg).await.unwrap();
        backend.interrupt_barge_in().await.unwrap();

        let ev = backend.next_event().await.unwrap().unwrap();
        assert_eq!(
            ev,
            RealtimeEvent::ToolCall {
                call_id: "call-oa-1".into(),
                name: "type_text".into(),
                args: json!({ "text": "hello", "submit": true }),
            }
        );

        backend
            .send_tool_result("call-oa-1", "type_text", json!({ "ok": true }))
            .await
            .unwrap();

        let done = backend.next_event().await.unwrap().unwrap();
        assert_eq!(done, RealtimeEvent::TurnComplete);

        backend.disconnect().await.unwrap();
        server.await.unwrap();
    }
}
