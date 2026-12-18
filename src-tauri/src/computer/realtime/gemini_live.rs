//! Gemini Live (`BidiGenerateContent`) bidirectional WebSocket client and wire codec.
//!
//! Pure JSON wire encoding/decoding lives in [`GeminiLiveCodec`] so every protocol
//! frame can be unit-tested deterministically without touching external networks.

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
    to_gemini_function_declarations, BoxFuture, RealtimeConfig, RealtimeError, RealtimeEvent,
    RealtimeMultimodalBackend, RealtimeProviderKind, TranscriptRole,
    DEFAULT_OUTPUT_SAMPLE_RATE_HZ,
};

/// Default Gemini Live multimodal model resource identifier.
pub const DEFAULT_GEMINI_LIVE_MODEL: &str = "models/gemini-2.5-flash-native-audio-preview";
/// Default Gemini Live `BidiGenerateContent` WebSocket endpoint.
pub const DEFAULT_GEMINI_LIVE_WS_URL: &str =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Pure wire-protocol encoder/decoder for Gemini Live `BidiGenerateContent`.
pub struct GeminiLiveCodec;

impl GeminiLiveCodec {
    /// Resolves the target WebSocket URL from `config.endpoint_url` or the default Gemini endpoint.
    pub fn build_ws_url(config: &RealtimeConfig) -> Result<String, RealtimeError> {
        let raw = config
            .endpoint_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_GEMINI_LIVE_WS_URL);
        let parsed = url::Url::parse(raw)
            .map_err(|err| RealtimeError::InvalidConfig(format!("invalid Gemini Live URL: {err}")))?;
        if !matches!(parsed.scheme(), "ws" | "wss") {
            return Err(RealtimeError::InvalidConfig(format!(
                "Gemini Live endpoint must use ws:// or wss://, got `{}`",
                parsed.scheme()
            )));
        }
        Ok(parsed.to_string())
    }

    /// Normalizes a Gemini model ID so it starts with `models/`.
    pub fn normalize_model_name(model: &str) -> String {
        let trimmed = model.trim();
        if trimmed.is_empty() {
            DEFAULT_GEMINI_LIVE_MODEL.to_string()
        } else if trimmed.starts_with("models/") {
            trimmed.to_string()
        } else {
            format!("models/{trimmed}")
        }
    }

    /// Encodes the initial `setup` handshake message with system prompt and tool declarations.
    pub fn encode_setup(config: &RealtimeConfig) -> Value {
        let mut generation_config = json!({
            "responseModalities": ["AUDIO"]
        });
        if let Some(voice) = config
            .voice
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            generation_config["speechConfig"] = json!({
                "voiceConfig": {
                    "prebuiltVoiceConfig": {
                        "voiceName": voice
                    }
                }
            });
        }

        let mut setup = json!({
            "model": Self::normalize_model_name(&config.model),
            "generationConfig": generation_config,
        });

        let prompt = config.system_prompt.trim();
        if !prompt.is_empty() {
            setup["systemInstruction"] = json!({
                "parts": [{ "text": prompt }]
            });
        }

        if !config.tools.is_empty() {
            setup["tools"] = json!([{
                "functionDeclarations": to_gemini_function_declarations(&config.tools)
            }]);
        }

        json!({ "setup": setup })
    }

    /// Encodes a 16-bit little-endian mono PCM audio chunk (`realtimeInput.mediaChunks`).
    pub fn encode_audio_chunk(pcm16_le: &[u8], sample_rate_hz: u32) -> Value {
        let rate = if sample_rate_hz == 0 { 16_000 } else { sample_rate_hz };
        json!({
            "realtimeInput": {
                "mediaChunks": [{
                    "mimeType": format!("audio/pcm;rate={rate}"),
                    "data": BASE64_STANDARD.encode(pcm16_le),
                }]
            }
        })
    }

    /// Encodes a JPEG screen keyframe (`realtimeInput.mediaChunks`).
    pub fn encode_video_frame(frame: &CapturedFrame) -> Value {
        json!({
            "realtimeInput": {
                "mediaChunks": [{
                    "mimeType": "image/jpeg",
                    "data": BASE64_STANDARD.encode(&frame.jpeg_bytes),
                }]
            }
        })
    }

    /// Encodes an explicit user text turn (`clientContent`).
    pub fn encode_text_turn(text: &str) -> Value {
        json!({
            "clientContent": {
                "turns": [{
                    "role": "user",
                    "parts": [{ "text": text }]
                }],
                "turnComplete": true
            }
        })
    }

    /// Encodes a `toolResponse` frame for a single function call.
    pub fn encode_tool_response(call_id: &str, name: &str, response: Value) -> Value {
        json!({
            "toolResponse": {
                "functionResponses": [{
                    "id": call_id,
                    "name": name,
                    "response": response,
                }]
            }
        })
    }

    /// Encodes a client-initiated barge-in interruption signal (`realtimeInput.activityStart`).
    pub fn encode_barge_in() -> Value {
        json!({
            "realtimeInput": {
                "activityStart": {}
            }
        })
    }

    /// Parses a sample rate from a MIME type such as `audio/pcm;rate=24000`.
    pub fn parse_pcm_sample_rate(mime_type: &str) -> u32 {
        for part in mime_type.split(';').skip(1) {
            let trimmed = part.trim();
            if let Some(raw_rate) = trimmed.strip_prefix("rate=") {
                if let Ok(rate) = raw_rate.trim().parse::<u32>() {
                    if rate > 0 {
                        return rate;
                    }
                }
            }
        }
        DEFAULT_OUTPUT_SAMPLE_RATE_HZ
    }

    /// Decodes a single Gemini Live server JSON payload into zero or more [`RealtimeEvent`]s.
    pub fn decode_server_message(raw_json: &str) -> Result<Vec<RealtimeEvent>, RealtimeError> {
        let value: Value = serde_json::from_str(raw_json).map_err(|err| {
            RealtimeError::Protocol(format!("invalid Gemini Live JSON frame: {err}"))
        })?;
        Self::decode_server_value(&value)
    }

    /// Decodes a parsed Gemini Live JSON [`Value`] into structured [`RealtimeEvent`]s.
    pub fn decode_server_value(value: &Value) -> Result<Vec<RealtimeEvent>, RealtimeError> {
        let mut events = Vec::new();

        if let Some(err_obj) = value.get("error") {
            let code = err_obj
                .get("status")
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| {
                    err_obj
                        .get("code")
                        .and_then(Value::as_i64)
                        .map(|n| n.to_string())
                })
                .unwrap_or_else(|| "gemini_error".to_string());
            let message = err_obj
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown Gemini Live error")
                .to_string();
            events.push(RealtimeEvent::Error {
                code,
                message,
                recoverable: false,
            });
            return Ok(events);
        }

        if let Some(server_content) = value.get("serverContent") {
            if server_content
                .get("interrupted")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                events.push(RealtimeEvent::BargeInDetected);
            }

            if let Some(text) = server_content
                .get("inputTranscription")
                .and_then(|t| t.get("text"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                events.push(RealtimeEvent::TranscriptDelta {
                    text: text.to_string(),
                    is_final: true,
                    role: TranscriptRole::User,
                });
            }

            if let Some(text) = server_content
                .get("outputTranscription")
                .and_then(|t| t.get("text"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                events.push(RealtimeEvent::TranscriptDelta {
                    text: text.to_string(),
                    is_final: false,
                    role: TranscriptRole::Assistant,
                });
            }

            if let Some(parts) = server_content
                .get("modelTurn")
                .and_then(|m| m.get("parts"))
                .and_then(Value::as_array)
            {
                for part in parts {
                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            events.push(RealtimeEvent::TranscriptDelta {
                                text: text.to_string(),
                                is_final: false,
                                role: TranscriptRole::Assistant,
                            });
                        }
                    }
                    if let Some(inline) = part.get("inlineData") {
                        let mime = inline
                            .get("mimeType")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if mime.to_ascii_lowercase().starts_with("audio/pcm") {
                            if let Some(data_b64) = inline.get("data").and_then(Value::as_str) {
                                let pcm16_le = BASE64_STANDARD.decode(data_b64).map_err(|err| {
                                    RealtimeError::Protocol(format!(
                                        "invalid base64 audio in Gemini Live inlineData: {err}"
                                    ))
                                })?;
                                events.push(RealtimeEvent::AudioOutPcm {
                                    pcm16_le,
                                    sample_rate_hz: Self::parse_pcm_sample_rate(mime),
                                });
                            }
                        }
                    }
                }
            }

            if server_content
                .get("turnComplete")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                events.push(RealtimeEvent::TurnComplete);
            }
        }

        if let Some(function_calls) = value
            .get("toolCall")
            .and_then(|tc| tc.get("functionCalls"))
            .and_then(Value::as_array)
        {
            for (idx, fc) in function_calls.iter().enumerate() {
                let name = fc
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        RealtimeError::Protocol(
                            "Gemini Live toolCall.functionCalls entry missing `name`".into(),
                        )
                    })?
                    .to_string();
                let call_id = fc
                    .get("id")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| format!("gemini-call-{idx}"));
                let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                events.push(RealtimeEvent::ToolCall {
                    call_id,
                    name,
                    args,
                });
            }
        }

        if value.get("toolCallCancellation").is_some() {
            events.push(RealtimeEvent::BargeInDetected);
        }

        Ok(events)
    }
}

/// Live WebSocket backend speaking Gemini Live `BidiGenerateContent`.
pub struct GeminiLiveBackend {
    ws: Option<WsStream>,
    pending_events: VecDeque<RealtimeEvent>,
}

impl Default for GeminiLiveBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl GeminiLiveBackend {
    pub fn new() -> Self {
        Self {
            ws: None,
            pending_events: VecDeque::new(),
        }
    }

    async fn send_json(&mut self, payload: Value) -> Result<(), RealtimeError> {
        let ws = self.ws.as_mut().ok_or(RealtimeError::NotConnected)?;
        let serialized = serde_json::to_string(&payload).map_err(|err| {
            RealtimeError::Protocol(format!("failed to serialize Gemini Live payload: {err}"))
        })?;
        ws.send(Message::Text(serialized.into()))
            .await
            .map_err(|err| RealtimeError::Transport(format!("Gemini Live WS send failed: {err}")))
    }
}

impl RealtimeMultimodalBackend for GeminiLiveBackend {
    fn provider_kind(&self) -> RealtimeProviderKind {
        RealtimeProviderKind::GeminiLive
    }

    fn connect<'a>(&'a mut self, config: &'a RealtimeConfig) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            let ws_url = GeminiLiveCodec::build_ws_url(config)?;
            let mut request = ws_url.into_client_request().map_err(|err| {
                RealtimeError::InvalidConfig(format!("failed to build Gemini Live WS request: {err}"))
            })?;

            if let Some(api_key) = config
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
            {
                let header_value = HeaderValue::from_str(api_key).map_err(|err| {
                    RealtimeError::InvalidConfig(format!("invalid Gemini API key header: {err}"))
                })?;
                request
                    .headers_mut()
                    .insert(HeaderName::from_static("x-goog-api-key"), header_value);
            }

            let timeout = Duration::from_millis(config.connect_timeout_ms.max(1_000));
            let (ws, _response) = tokio::time::timeout(timeout, tokio_tungstenite::connect_async(request))
                .await
                .map_err(|_| {
                    RealtimeError::Transport(format!(
                        "Gemini Live WebSocket connect timed out after {} ms",
                        timeout.as_millis()
                    ))
                })?
                .map_err(|err| {
                    RealtimeError::Transport(format!("Gemini Live WebSocket connect failed: {err}"))
                })?;

            self.ws = Some(ws);
            self.pending_events.clear();

            // Send initial BidiGenerateContent setup handshake.
            let setup = GeminiLiveCodec::encode_setup(config);
            self.send_json(setup).await
        })
    }

    fn send_audio_pcm16<'a>(
        &'a mut self,
        pcm16_le: &'a [u8],
        sample_rate_hz: u32,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            if pcm16_le.is_empty() {
                return Ok(());
            }
            let payload = GeminiLiveCodec::encode_audio_chunk(pcm16_le, sample_rate_hz);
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
            let payload = GeminiLiveCodec::encode_video_frame(frame);
            self.send_json(payload).await
        })
    }

    fn send_text<'a>(&'a mut self, text: &'a str) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            let payload = GeminiLiveCodec::encode_text_turn(text);
            self.send_json(payload).await
        })
    }

    fn send_tool_result<'a>(
        &'a mut self,
        call_id: &'a str,
        name: &'a str,
        result: Value,
    ) -> BoxFuture<'a, Result<(), RealtimeError>> {
        Box::pin(async move {
            let payload = GeminiLiveCodec::encode_tool_response(call_id, name, result);
            self.send_json(payload).await
        })
    }

    fn interrupt_barge_in(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
        Box::pin(async move {
            // Clear any queued output audio/transcripts from the interrupted turn.
            self.pending_events.clear();
            let payload = GeminiLiveCodec::encode_barge_in();
            self.send_json(payload).await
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
                        let decoded = GeminiLiveCodec::decode_server_message(text.as_str())?;
                        self.pending_events.extend(decoded);
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        let text = std::str::from_utf8(&bytes).map_err(|err| {
                            RealtimeError::Protocol(format!(
                                "Gemini Live binary frame was not UTF-8 JSON: {err}"
                            ))
                        })?;
                        let decoded = GeminiLiveCodec::decode_server_message(text)?;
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
                            "Gemini Live WS read failed: {err}"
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
    fn codec_encodes_setup_audio_video_text_tool_response_and_barge_in() {
        let mut cfg = RealtimeConfig::for_provider(RealtimeProviderKind::GeminiLive);
        cfg.model = "gemini-2.5-flash-native-audio-preview".into();
        cfg.voice = Some("Puck".into());

        let setup = GeminiLiveCodec::encode_setup(&cfg);
        assert_eq!(
            setup["setup"]["model"],
            "models/gemini-2.5-flash-native-audio-preview"
        );
        assert_eq!(
            setup["setup"]["generationConfig"]["speechConfig"]["voiceConfig"]["prebuiltVoiceConfig"]
                ["voiceName"],
            "Puck"
        );
        assert_eq!(
            setup["setup"]["tools"][0]["functionDeclarations"]
                .as_array()
                .unwrap()
                .len(),
            6
        );

        let audio = GeminiLiveCodec::encode_audio_chunk(&[0x01, 0x02, 0x03, 0x04], 16_000);
        assert_eq!(
            audio["realtimeInput"]["mediaChunks"][0]["mimeType"],
            "audio/pcm;rate=16000"
        );
        assert_eq!(
            audio["realtimeInput"]["mediaChunks"][0]["data"],
            BASE64_STANDARD.encode([0x01, 0x02, 0x03, 0x04])
        );

        let frame = CapturedFrame {
            seq: 7,
            timestamp_ms: 1_000,
            width: 640,
            height: 360,
            jpeg_bytes: vec![0xFF, 0xD8, 0x00, 0xFF, 0xD9],
            window_id: None,
            app_name: None,
            ax_summary: None,
        };
        let video = GeminiLiveCodec::encode_video_frame(&frame);
        assert_eq!(
            video["realtimeInput"]["mediaChunks"][0]["mimeType"],
            "image/jpeg"
        );

        let text = GeminiLiveCodec::encode_text_turn("Click the submit button");
        assert_eq!(text["clientContent"]["turnComplete"], true);
        assert_eq!(
            text["clientContent"]["turns"][0]["parts"][0]["text"],
            "Click the submit button"
        );

        let tool_resp =
            GeminiLiveCodec::encode_tool_response("fc-1", "click", json!({ "ok": true }));
        assert_eq!(tool_resp["toolResponse"]["functionResponses"][0]["id"], "fc-1");
        assert_eq!(
            tool_resp["toolResponse"]["functionResponses"][0]["name"],
            "click"
        );

        let barge = GeminiLiveCodec::encode_barge_in();
        assert!(barge["realtimeInput"]["activityStart"].is_object());
    }

    #[test]
    fn codec_decodes_audio_transcripts_barge_in_tool_calls_and_errors() {
        // setupComplete produces no events.
        assert!(GeminiLiveCodec::decode_server_message(r#"{"setupComplete":{}}"#)
            .unwrap()
            .is_empty());

        // Audio + text + turnComplete in a single server frame.
        let pcm_b64 = BASE64_STANDARD.encode([0x10u8, 0x20, 0x30, 0x40]);
        let msg = json!({
            "serverContent": {
                "modelTurn": {
                    "parts": [
                        { "text": "Clicking submit now." },
                        { "inlineData": { "mimeType": "audio/pcm;rate=24000", "data": pcm_b64 } }
                    ]
                },
                "turnComplete": true
            }
        })
        .to_string();
        let events = GeminiLiveCodec::decode_server_message(&msg).unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(
            events[0],
            RealtimeEvent::TranscriptDelta {
                text: "Clicking submit now.".into(),
                is_final: false,
                role: TranscriptRole::Assistant,
            }
        );
        assert_eq!(
            events[1],
            RealtimeEvent::AudioOutPcm {
                pcm16_le: vec![0x10, 0x20, 0x30, 0x40],
                sample_rate_hz: 24_000,
            }
        );
        assert_eq!(events[2], RealtimeEvent::TurnComplete);

        // Server-side barge-in interruption.
        let interrupted =
            GeminiLiveCodec::decode_server_message(r#"{"serverContent":{"interrupted":true}}"#)
                .unwrap();
        assert_eq!(interrupted, vec![RealtimeEvent::BargeInDetected]);

        // Tool call decoding.
        let tool_call_msg = json!({
            "toolCall": {
                "functionCalls": [
                    { "id": "c-1", "name": "click", "args": { "x": 120, "y": 340 } },
                    { "id": "c-2", "name": "annotate", "args": { "kind": "highlight" } }
                ]
            }
        })
        .to_string();
        let calls = GeminiLiveCodec::decode_server_message(&tool_call_msg).unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[0],
            RealtimeEvent::ToolCall {
                call_id: "c-1".into(),
                name: "click".into(),
                args: json!({ "x": 120, "y": 340 }),
            }
        );

        // Error frame.
        let err_events = GeminiLiveCodec::decode_server_message(
            r#"{"error":{"code":401,"status":"UNAUTHENTICATED","message":"Invalid API key"}}"#,
        )
        .unwrap();
        assert_eq!(
            err_events,
            vec![RealtimeEvent::Error {
                code: "UNAUTHENTICATED".into(),
                message: "Invalid API key".into(),
                recoverable: false,
            }]
        );
    }

    #[tokio::test]
    async fn loopback_ws_round_trip_handshake_tool_call_and_barge_in() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();

            // 1. Expect setup handshake.
            let setup_msg = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let setup_json: Value = serde_json::from_str(setup_msg.as_str()).unwrap();
            assert!(setup_json["setup"]["model"].is_string());
            ws.send(Message::Text(r#"{"setupComplete":{}}"#.into()))
                .await
                .unwrap();

            // 2. Expect audio chunk + video frame, then send a ToolCall.
            let audio_msg = ws.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(audio_msg.contains("audio/pcm;rate=16000"));
            let frame_msg = ws.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(frame_msg.contains("image/jpeg"));

            let tool_call = json!({
                "toolCall": {
                    "functionCalls": [{
                        "id": "call-99",
                        "name": "click",
                        "args": { "x": 50, "y": 60 }
                    }]
                }
            });
            ws.send(Message::Text(tool_call.to_string().into()))
                .await
                .unwrap();

            // 3. Expect toolResponse, then send interrupted barge-in.
            let resp_msg = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let resp_json: Value = serde_json::from_str(resp_msg.as_str()).unwrap();
            assert_eq!(
                resp_json["toolResponse"]["functionResponses"][0]["id"],
                "call-99"
            );

            ws.send(Message::Text(r#"{"serverContent":{"interrupted":true}}"#.into()))
                .await
                .unwrap();
            let _ = ws.close(None).await;
        });

        let mut cfg = RealtimeConfig::for_provider(RealtimeProviderKind::GeminiLive);
        cfg.endpoint_url = Some(format!("ws://127.0.0.1:{port}/bidi"));
        cfg.api_key = Some("test-key".into());

        let mut backend = GeminiLiveBackend::new();
        backend.connect(&cfg).await.unwrap();
        backend
            .send_audio_pcm16(&[0x00, 0x10, 0x00, 0x10], 16_000)
            .await
            .unwrap();
        backend
            .send_video_frame(&CapturedFrame {
                seq: 1,
                timestamp_ms: 100,
                width: 320,
                height: 240,
                jpeg_bytes: vec![0xFF, 0xD8, 0xFF, 0xD9],
                window_id: None,
                app_name: None,
                ax_summary: None,
            })
            .await
            .unwrap();

        let ev1 = backend.next_event().await.unwrap().unwrap();
        assert_eq!(
            ev1,
            RealtimeEvent::ToolCall {
                call_id: "call-99".into(),
                name: "click".into(),
                args: json!({ "x": 50, "y": 60 }),
            }
        );

        backend
            .send_tool_result("call-99", "click", json!({ "ok": true }))
            .await
            .unwrap();

        let ev2 = backend.next_event().await.unwrap().unwrap();
        assert_eq!(ev2, RealtimeEvent::BargeInDetected);

        backend.disconnect().await.unwrap();
        server.await.unwrap();
    }
}
