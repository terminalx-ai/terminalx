//! Phase 4 (PRO-642 & PRO-643) Phone RPC handlers:
//! - Full-Duplex Voice Mode & Read Aloud TTS (`voiceDuplex: 1`)
//! - Stats & Host Resources (`statsResources: 1`)
//! - Forwarded Ports / Preview URLs & Read-Only Visual Snapshots (`previewsSnapshots: 1`)
//!
//! Security & transport invariants:
//! - Every request struct enforces `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! - Responses use `camelCase`.
//! - `voice.sendAudioChunk` strictly bounds decoded PCM16 frames to <= 128 KiB (`131_072` bytes).
//! - `voice.ttsSynthesize` & `visual.snapshot` strictly bound inline payloads to <= 512 KiB (`524_288` bytes).
//! - `status.resources` NEVER leaks raw host paths (`cwd`, `projectPath`), env vars, or raw OS PIDs —
//!   every tracked process gets an opaque `processId` handle (`txp_<base64url>`).
//! - `status.killProcess` strictly refuses any unknown, untracked, or raw numeric PID and ONLY
//!   terminates TerminalX-tracked agent/terminal/action/setup processes verified live on the runtime.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use anyhow::{bail, Result};
use base64::{engine::general_purpose, Engine as _};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::local_runtime::mobile::Grant;
use crate::remote::port_listeners;
use crate::remote::protocol::RpcError;
use crate::session::SessionManager;
use crate::stats::{StatsUsageSnapshot, StatsUsageStore};
use crate::status::resources::{KillRule, ProcSample, ResourceSnapshot};
use crate::status::usage::UsageSnapshot;
use crate::store::{self, activity, index, projects};
use crate::voice_duplex::{
    self, SpeechFormatOptions, VadConfig, VadEndpointDetector, VadEvent, VadPhase,
    DEFAULT_VOICE_SAMPLE_RATE_HZ,
};

use super::phase3_bots::decode_runtime_err;
use super::rpc::{no_params, parse_params, MobileConnection, MobileRuntime, PhoneRpcError};

/// Maximum decoded PCM16 audio bytes accepted per `voice.sendAudioChunk` call (128 KiB).
pub(crate) const MAX_VOICE_CHUNK_BYTES: usize = 128 * 1024;
const MAX_VOICE_CHUNK_BASE64_CHARS: usize = (MAX_VOICE_CHUNK_BYTES / 3 + 2) * 4;
/// Maximum buffered PCM16 samples retained per active duplex voice session (~60s at 16 kHz).
const MAX_BUFFERED_VOICE_SAMPLES: usize = 16_000 * 60;
/// Maximum text length accepted by `voice.ttsSynthesize` (16 KiB).
const MAX_TTS_TEXT_BYTES: usize = 16 * 1024;
/// Maximum inline payload for TTS audio and visual snapshots (512 KiB for 1 MiB Relay limit).
pub(crate) const MAX_INLINE_MEDIA_BYTES: usize = 512 * 1024;
const MAX_VISUAL_CACHE_ENTRIES: usize = 16;

const PROCESS_HANDLE_PREFIX: &str = "txp_";
const RPC_TAG_PREFIX: &str = "__phone_rpc_err__:";

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn tag_err(code: &'static str, msg: impl Into<String>) -> anyhow::Error {
    anyhow::anyhow!("{RPC_TAG_PREFIX}{code}:{}", msg.into())
}

fn sanitize_text(raw: &str) -> String {
    let mut out = raw.to_string();
    if let Some(home) = dirs::home_dir() {
        let home_str = home.to_string_lossy();
        if !home_str.is_empty() {
            out = out.replace(home_str.as_ref(), "~");
        }
    }
    if let Ok(root) = store::root() {
        let root_str = root.to_string_lossy();
        if !root_str.is_empty() {
            out = out.replace(root_str.as_ref(), "<terminalx>");
        }
    }
    out
}

fn bytes_to_mb(bytes: Option<u64>) -> Option<f64> {
    bytes.map(|b| ((b as f64) / (1024.0 * 1024.0) * 10.0).round() / 10.0)
}

fn safe_basename(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "workspace".into();
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        Path::new(trimmed)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("workspace")
            .to_string()
    } else {
        trimmed.to_string()
    }
}

// ---------------------------------------------------------------------------
// Opaque Process Handle Encoding (STRICT TerminalX-only kill invariant)
// ---------------------------------------------------------------------------

/// Encode a TerminalX-tracked pane id into an opaque phone-safe process handle.
pub(crate) fn encode_process_handle(pane_id: &str) -> String {
    format!(
        "{PROCESS_HANDLE_PREFIX}{}",
        general_purpose::URL_SAFE_NO_PAD.encode(pane_id.as_bytes())
    )
}

/// Decode an opaque phone process handle back to a pane id.
/// Rejects raw numeric PIDs, arbitrary strings, or malformed handles before
/// any process inspection occurs.
pub(crate) fn decode_process_handle(handle: &str) -> Option<String> {
    let encoded = handle.strip_prefix(PROCESS_HANDLE_PREFIX)?;
    if encoded.is_empty() || encoded.len() > 512 {
        return None;
    }
    let bytes = general_purpose::URL_SAFE_NO_PAD.decode(encoded).ok()?;
    let pane_id = String::from_utf8(bytes).ok()?;
    if pane_id.is_empty() || pane_id.chars().any(char::is_control) {
        return None;
    }
    Some(pane_id)
}

// ---------------------------------------------------------------------------
// 1. Full-Duplex Voice Mode & Read Aloud TTS (`voiceDuplex: 1`, PRO-642)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum VoiceState {
    Idle,
    Listening,
    Processing,
    Speaking,
    Interrupted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum VadMode {
    HandsFree,
    PushToTalk,
}

struct ActiveVoiceSession {
    voice_session_id: String,
    session_id: String,
    tab_id: Option<String>,
    state: VoiceState,
    sample_rate_hz: u32,
    vad_mode: VadMode,
    barge_in_enabled: bool,
    vad: VadEndpointDetector,
    pcm_samples: Vec<i16>,
    started_at: Instant,
    last_seq: Option<u64>,
    last_transcript: Option<String>,
}

/// Host-side manager for active phone full-duplex voice sessions.
#[derive(Default)]
pub(crate) struct VoiceSessionManager {
    active: Mutex<Option<ActiveVoiceSession>>,
}

impl VoiceSessionManager {
    pub(crate) fn new() -> Self {
        Self::default()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceStatusParams {
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceStartParams {
    session_id: String,
    #[serde(default)]
    tab_id: Option<String>,
    #[serde(default)]
    sample_rate_hz: Option<u32>,
    #[serde(default)]
    barge_in_enabled: Option<bool>,
    #[serde(default)]
    vad_mode: Option<VadMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceStopParams {
    #[serde(default)]
    voice_session_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    flush: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceInterruptParams {
    #[serde(default)]
    voice_session_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceSendAudioChunkParams {
    voice_session_id: String,
    seq: u64,
    pcm16_base64: String,
    #[serde(default)]
    sample_rate_hz: Option<u32>,
    #[serde(default)]
    is_final: Option<bool>,
    #[serde(default)]
    agent_speaking: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceTtsSynthesizeParams {
    text: String,
    #[serde(default)]
    voice_id: Option<String>,
    #[serde(default)]
    rate: Option<f32>,
    #[serde(default)]
    max_chunk_chars: Option<usize>,
    #[serde(default)]
    prefer_audio: Option<bool>,
}

fn vad_phase_label(phase: VadPhase) -> &'static str {
    match phase {
        VadPhase::Idle => "silence",
        VadPhase::Confirming => "onset",
        VadPhase::Speaking => "speaking",
        VadPhase::Hangover => "hangover",
    }
}

fn try_transcribe_buffered_pcm(samples: &[i16], sample_rate_hz: u32) -> Option<String> {
    if samples.is_empty() {
        return None;
    }
    let models_root = voice_duplex::default_voice_models_root();
    let catalog = voice_duplex::default_voice_model_catalog();
    let readiness = voice_duplex::inspect_voice_runtime(&models_root, &catalog, None, None);
    if !readiness.local_onnx_ready {
        return None;
    }
    let wav = voice_duplex::encode_wav_pcm16_mono(samples, sample_rate_hz);
    let outcome = voice_duplex::process_voice_utterance_audio(
        &models_root,
        &catalog,
        &wav,
        sample_rate_hz,
        false,
        None,
    )
    .ok()?;
    let text = outcome.transcript?.trim().to_string();
    (!text.is_empty()).then_some(text)
}

pub(crate) fn voice_status(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: VoiceStatusParams = parse_params(params)?;
    let catalog = voice_duplex::default_voice_model_catalog();
    let models_root = voice_duplex::default_voice_models_root();
    let readiness = voice_duplex::inspect_voice_models(&models_root, &catalog, None);

    let mut stt_engines: Vec<String> = Vec::new();
    #[cfg(target_os = "macos")]
    stt_engines.push("apple".into());
    for entry in &catalog {
        if entry.kind == voice_duplex::VoiceModelKind::SttOffline {
            stt_engines.push(entry.id.clone());
        }
    }
    let mut tts_engines: Vec<String> = vec!["speech_chunks".into(), "device_tts".into()];
    for entry in &catalog {
        if entry.kind == voice_duplex::VoiceModelKind::Tts {
            tts_engines.push(entry.id.clone());
        }
    }

    let guard = runtime
        .voice()
        .active
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let matching = guard.as_ref().filter(|s| {
        params
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .is_none_or(|id| s.session_id == id)
    });

    Ok(json!({
        "available": true,
        "active": matching.is_some(),
        "state": matching.map(|s| s.state).unwrap_or(VoiceState::Idle),
        "voiceSessionId": matching.map(|s| s.voice_session_id.clone()),
        "sessionId": matching.map(|s| s.session_id.clone()),
        "tabId": matching.and_then(|s| s.tab_id.clone()),
        "sampleRateHz": matching.map(|s| s.sample_rate_hz).unwrap_or(DEFAULT_VOICE_SAMPLE_RATE_HZ),
        "maxChunkBytes": MAX_VOICE_CHUNK_BYTES,
        // Pure-Rust energy/probability VAD is always ready on host; neural ONNX augments when installed.
        "vadReady": true,
        "sttReady": readiness.stt_ready,
        "ttsReady": readiness.tts_ready,
        "supportedSampleRates": [16000u32, 24000u32, 48000u32],
        "sttEngines": stt_engines,
        "ttsEngines": tts_engines,
    }))
}

pub(crate) fn voice_start(
    runtime: &MobileRuntime,
    connection: &MobileConnection,
    params: Value,
) -> Result<Value> {
    let params: VoiceStartParams = parse_params(params)?;
    let session_id = params.session_id.trim();
    if session_id.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId is required")));
    }
    index::get(session_id).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(session_id);

    let sample_rate_hz = params.sample_rate_hz.unwrap_or(DEFAULT_VOICE_SAMPLE_RATE_HZ);
    if !matches!(sample_rate_hz, 8000 | 16000 | 24000 | 44100 | 48000) {
        return Err(rpc_err(RpcError::invalid(
            "sampleRateHz must be one of 8000, 16000, 24000, 44100, or 48000",
        )));
    }
    let vad_mode = params.vad_mode.unwrap_or(VadMode::HandsFree);
    let barge_in_enabled = params.barge_in_enabled.unwrap_or(true);
    let voice_session_id = Uuid::new_v4().to_string();

    let vad = VadEndpointDetector::new(VadConfig {
        sample_rate_hz,
        ..VadConfig::default()
    });

    let tab_id = params
        .tab_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut guard = runtime
        .voice()
        .active
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *guard = Some(ActiveVoiceSession {
        voice_session_id: voice_session_id.clone(),
        session_id: session_id.to_string(),
        tab_id: tab_id.clone(),
        state: VoiceState::Listening,
        sample_rate_hz,
        vad_mode,
        barge_in_enabled,
        vad,
        pcm_samples: Vec::new(),
        started_at: Instant::now(),
        last_seq: None,
        last_transcript: None,
    });

    Ok(json!({
        "voiceSessionId": voice_session_id,
        "sessionId": session_id,
        "tabId": tab_id,
        "state": VoiceState::Listening,
        "sampleRateHz": sample_rate_hz,
        "vadMode": vad_mode,
        "bargeInEnabled": barge_in_enabled,
        "maxChunkBytes": MAX_VOICE_CHUNK_BYTES,
    }))
}

pub(crate) fn voice_stop(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: VoiceStopParams = parse_params(params)?;
    let flush = params.flush.unwrap_or(false);

    let taken = {
        let mut guard = runtime
            .voice()
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let matches = guard.as_ref().is_some_and(|s| {
            params
                .voice_session_id
                .as_deref()
                .is_none_or(|id| s.voice_session_id == id)
                && params
                    .session_id
                    .as_deref()
                    .is_none_or(|id| s.session_id == id)
        });
        if matches {
            guard.take()
        } else {
            None
        }
    };

    let Some(mut session) = taken else {
        return Ok(json!({
            "stopped": false,
            "voiceSessionId": params.voice_session_id,
            "state": VoiceState::Idle,
            "finalTranscript": Value::Null,
            "durationMs": 0u64,
        }));
    };

    let duration_ms = session.started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
    let final_transcript = if flush {
        let _ = session.vad.flush();
        try_transcribe_buffered_pcm(&session.pcm_samples, session.sample_rate_hz)
            .or(session.last_transcript)
    } else {
        session.last_transcript
    };

    Ok(json!({
        "stopped": true,
        "voiceSessionId": session.voice_session_id,
        "state": VoiceState::Idle,
        "finalTranscript": final_transcript,
        "durationMs": duration_ms,
    }))
}

pub(crate) fn voice_interrupt(
    runtime: &MobileRuntime,
    connection: &MobileConnection,
    params: Value,
) -> Result<Value> {
    let params: VoiceInterruptParams = parse_params(params)?;
    let _reason = params.reason.as_deref();

    let (voice_session_id, target_tab) = {
        let mut guard = runtime
            .voice()
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.as_mut() else {
            return Ok(json!({
                "interrupted": false,
                "voiceSessionId": params.voice_session_id,
                "state": VoiceState::Interrupted,
            }));
        };
        if let Some(vid) = params.voice_session_id.as_deref() {
            if session.voice_session_id != vid {
                return Err(rpc_err(RpcError::not_found("voice session not found")));
            }
        }
        if let Some(sid) = params.session_id.as_deref() {
            if session.session_id != sid {
                return Err(rpc_err(RpcError::not_found("voice session not found")));
            }
        }
        session.vad.set_agent_speaking(false);
        session.vad.reset();
        session.state = VoiceState::Interrupted;
        let target = session
            .tab_id
            .as_ref()
            .map(|tab| (session.session_id.clone(), tab.clone()));
        (session.voice_session_id.clone(), target)
    };

    // Best-effort barge-in interrupt of an active agent turn if bound to a tab.
    if let Some((sid, tid)) = target_tab {
        let _ = connection.call("interrupt", json!({ "sessionId": sid, "tabId": tid }));
    }

    Ok(json!({
        "interrupted": true,
        "voiceSessionId": voice_session_id,
        "state": VoiceState::Interrupted,
    }))
}

pub(crate) fn voice_send_audio_chunk(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: VoiceSendAudioChunkParams = parse_params(params)?;
    let vid = params.voice_session_id.trim();
    if vid.is_empty() {
        return Err(rpc_err(RpcError::invalid("voiceSessionId is required")));
    }
    let trimmed_b64 = params.pcm16_base64.trim();
    if trimmed_b64.len() > MAX_VOICE_CHUNK_BASE64_CHARS {
        return Err(rpc_err(RpcError::new(
            "too_large",
            format!("Audio chunk exceeds the {} byte limit.", MAX_VOICE_CHUNK_BYTES),
        )));
    }
    let decoded = general_purpose::STANDARD
        .decode(trimmed_b64)
        .map_err(|_| rpc_err(RpcError::invalid("pcm16Base64 is not valid base64")))?;
    if decoded.len() > MAX_VOICE_CHUNK_BYTES {
        return Err(rpc_err(RpcError::new(
            "too_large",
            format!("Audio chunk exceeds the {} byte limit.", MAX_VOICE_CHUNK_BYTES),
        )));
    }
    if decoded.len() % 2 != 0 {
        return Err(rpc_err(RpcError::invalid(
            "PCM16 audio chunk byte length must be even",
        )));
    }

    let samples = voice_duplex::pcm16le_bytes_to_samples(&decoded);
    let rms = voice_duplex::pcm16_rms(&samples);
    let is_final = params.is_final.unwrap_or(false);

    let (
        state,
        vad_phase,
        speech_active,
        barge_in_detected,
        utterance_ended,
        transcribe_payload,
    ) = {
        let mut guard = runtime
            .voice()
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.as_mut() else {
            return Err(rpc_err(RpcError::not_found("no active voice session")));
        };
        if session.voice_session_id != vid {
            return Err(rpc_err(RpcError::not_found("voice session not found")));
        }
        if let Some(rate) = params.sample_rate_hz {
            if rate != session.sample_rate_hz {
                return Err(rpc_err(RpcError::invalid(
                    "chunk sampleRateHz does not match active voice session",
                )));
            }
        }
        if let Some(last) = session.last_seq {
            if params.seq <= last {
                return Err(rpc_err(RpcError::invalid(
                    "audio chunk seq must be strictly increasing",
                )));
            }
        }
        session.last_seq = Some(params.seq);

        if let Some(agent_speaking) = params.agent_speaking {
            session
                .vad
                .set_agent_speaking(agent_speaking && session.barge_in_enabled);
            if agent_speaking && session.state == VoiceState::Listening {
                session.state = VoiceState::Speaking;
            }
        }

        // Bound retained audio ring to prevent unbounded host memory usage.
        let room = MAX_BUFFERED_VOICE_SAMPLES.saturating_sub(session.pcm_samples.len());
        if samples.len() <= room {
            session.pcm_samples.extend_from_slice(&samples);
        } else if !samples.is_empty() {
            let overflow = samples.len().saturating_sub(room);
            let drain = overflow.min(session.pcm_samples.len());
            session.pcm_samples.drain(..drain);
            let take = samples.len().min(MAX_BUFFERED_VOICE_SAMPLES);
            session
                .pcm_samples
                .extend_from_slice(&samples[samples.len() - take..]);
        }

        let mut events = session.vad.process_pcm16(&samples, None);
        if is_final {
            events.extend(session.vad.flush());
        }

        let barge_in = events
            .iter()
            .any(|e| matches!(e, VadEvent::BargeInDetected { .. }));
        let auto_ended = session.vad_mode == VadMode::HandsFree
            && events
                .iter()
                .any(|e| matches!(e, VadEvent::UtteranceEnded { accepted: true, .. }));
        let ended = is_final || auto_ended;

        if barge_in {
            session.vad.set_agent_speaking(false);
            session.state = VoiceState::Interrupted;
        } else if ended {
            session.state = VoiceState::Processing;
        } else if session.state == VoiceState::Interrupted {
            session.state = VoiceState::Listening;
        }

        let phase = session.vad.phase();
        let active = matches!(
            phase,
            VadPhase::Confirming | VadPhase::Speaking | VadPhase::Hangover
        );
        let payload = if ended && !session.pcm_samples.is_empty() {
            let buf = std::mem::take(&mut session.pcm_samples);
            Some((buf, session.sample_rate_hz))
        } else {
            None
        };

        (session.state, phase, active, barge_in, ended, payload)
    };

    let transcript = transcribe_payload
        .and_then(|(buf, rate)| try_transcribe_buffered_pcm(&buf, rate));
    if let Some(ref text) = transcript {
        let mut guard = runtime
            .voice()
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(session) = guard.as_mut().filter(|s| s.voice_session_id == vid) {
            session.last_transcript = Some(text.clone());
            session.state = VoiceState::Listening;
        }
    }

    Ok(json!({
        "voiceSessionId": vid,
        "seq": params.seq,
        "acceptedBytes": decoded.len(),
        "state": state,
        "vadPhase": vad_phase_label(vad_phase),
        "speechActive": speech_active,
        "bargeInDetected": barge_in_detected,
        "utteranceEnded": utterance_ended,
        "rms": rms,
        "transcript": transcript,
    }))
}

pub(crate) fn voice_tts_synthesize(params: Value) -> Result<Value> {
    let params: VoiceTtsSynthesizeParams = parse_params(params)?;
    let _voice_id = params.voice_id.as_deref();
    let _prefer_audio = params.prefer_audio.unwrap_or(false);
    let trimmed = params.text.trim();
    if trimmed.is_empty() {
        return Err(rpc_err(RpcError::invalid("text is required")));
    }
    if trimmed.len() > MAX_TTS_TEXT_BYTES {
        return Err(rpc_err(RpcError::new(
            "too_large",
            format!("TTS text exceeds the {} byte limit.", MAX_TTS_TEXT_BYTES),
        )));
    }

    let rate = params.rate.unwrap_or(1.0).clamp(0.5, 2.0);
    let mut opts = SpeechFormatOptions::default();
    if let Some(max_chunk) = params.max_chunk_chars {
        opts.max_chunk_chars = max_chunk.clamp(40, 600);
    }

    let formatted = voice_duplex::format_for_speech(trimmed, &opts);
    // Estimate speaking cadence (~155 words/minute at 1.0x rate, ~387 ms/word).
    let ms_per_word = (387.0 / (rate as f64)).round().max(150.0);
    let mut cursor_ms: u64 = 0;
    let mut chunks: Vec<Value> = Vec::with_capacity(formatted.chunks.len());
    for (idx, chunk_text) in formatted.chunks.iter().enumerate() {
        let words = chunk_text.split_whitespace().count().max(1) as f64;
        let duration_ms = ((words * ms_per_word) as u64).max(350);
        chunks.push(json!({
            "index": idx,
            "text": chunk_text,
            "startMs": cursor_ms,
            "durationMs": duration_ms,
        }));
        cursor_ms = cursor_ms.saturating_add(duration_ms);
    }

    Ok(json!({
        "engine": "speech_chunks",
        "fallbackMode": "device_tts",
        "spokenText": formatted.spoken_text,
        "truncated": formatted.truncated,
        "totalEstimatedDurationMs": cursor_ms,
        "chunks": chunks,
        "audioMime": Value::Null,
        "audioBase64": Value::Null,
        "inlineLimitBytes": MAX_INLINE_MEDIA_BYTES,
    }))
}

// ---------------------------------------------------------------------------
// 2. Stats & Host Resources (`statsResources: 1`, PRO-643)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatsUsageParams {
    #[serde(default)]
    days: Option<u32>,
    #[serde(default)]
    refresh: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusQuotasParams {
    #[serde(default)]
    refresh: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusKillProcessParams {
    process_id: String,
    #[serde(default)]
    confirmed: Option<bool>,
}

fn sanitize_stats_snapshot(snapshot: StatsUsageSnapshot, max_days: Option<u32>) -> Value {
    let mut daily = snapshot.daily;
    if let Some(days) = max_days {
        let cap = (days as usize).clamp(1, 365);
        if daily.len() > cap {
            daily = daily.split_off(daily.len() - cap);
        }
    }
    let providers: Vec<Value> = snapshot
        .providers
        .into_iter()
        .map(|p| {
            json!({
                "id": p.id,
                "label": p.label,
                "enabled": p.enabled,
                "hasData": p.has_data,
                "lastModel": p.last_model,
                "lastProject": p.last_project.as_deref().map(safe_basename),
                "totalTokens": p.total_tokens,
                "sessions": p.sessions,
                "activityCount": p.activity_count,
                "activityLabel": p.activity_label,
                "estimatedCostUsd": p.estimated_cost_usd,
                "hasPartialCost": p.has_partial_cost,
                "unpricedModels": p.unpriced_models,
            })
        })
        .collect();

    json!({
        "totalTokens": snapshot.total_tokens,
        "estimatedCostUsd": snapshot.estimated_cost_usd,
        "hasPartialCost": snapshot.has_partial_cost,
        "activeDays": snapshot.active_days,
        "cacheShare": snapshot.cache_share,
        "newInputTokens": snapshot.new_input_tokens,
        "outputTokens": snapshot.output_tokens,
        "cacheTokens": snapshot.cache_tokens,
        "reasoningTokens": snapshot.reasoning_tokens,
        "rangeStart": snapshot.range_start,
        "rangeEnd": snapshot.range_end,
        "updatedAt": snapshot.updated_at,
        "app": snapshot.app,
        "daily": daily,
        "providers": providers,
    })
}

pub(crate) fn stats_usage(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: StatsUsageParams = parse_params(params)?;
    let store: &Arc<StatsUsageStore> = runtime.stats_store();
    let read_activity = || {
        store::root()
            .ok()
            .and_then(|root| activity::saved_summary(&root).ok().flatten())
            .or_else(|| activity::summary().ok())
            .ok_or_else(|| anyhow::anyhow!("activity summary unavailable"))
    };

    let state = store
        .read(read_activity)
        .map_err(|err| rpc_err(RpcError::internal(sanitize_text(&err.to_string()))))?;

    if params.refresh.unwrap_or(false) {
        let _ = store.refresh(&state.scope, state.generation, read_activity);
    }

    if let Some(snapshot) = state.snapshot {
        return Ok(sanitize_stats_snapshot(snapshot, params.days));
    }

    let app = state.activity.unwrap_or_default();
    let today = Utc::now().format("%Y-%m-%d").to_string();
    Ok(json!({
        "totalTokens": 0u64,
        "estimatedCostUsd": Value::Null,
        "hasPartialCost": false,
        "activeDays": 0usize,
        "cacheShare": Value::Null,
        "newInputTokens": 0u64,
        "outputTokens": 0u64,
        "cacheTokens": 0u64,
        "reasoningTokens": 0u64,
        "rangeStart": today,
        "rangeEnd": today,
        "updatedAt": Utc::now().timestamp_millis(),
        "app": app,
        "daily": [],
        "providers": [],
    }))
}

fn sanitize_usage_quotas(snapshot: UsageSnapshot) -> Value {
    let accounts: Vec<Value> = snapshot
        .accounts
        .into_iter()
        .map(|acct| {
            json!({
                "agent": acct.agent,
                "accountId": acct.usage.account_id,
                "label": acct.usage.label,
                "windows": acct.usage.windows,
                "error": acct.usage.error.as_deref().map(sanitize_text),
                "unavailable": acct.usage.unavailable,
            })
        })
        .collect();
    json!({
        "revision": snapshot.revision,
        "windows": snapshot.windows,
        "accounts": accounts,
        "codex": snapshot.codex,
        "claude": {
            "lastSuccessAt": snapshot.claude.last_success_at,
            "lastUpdatedAt": snapshot.claude.last_updated_at,
            "retryAt": snapshot.claude.retry_at,
            "error": snapshot.claude.error.as_deref().map(sanitize_text),
        },
        "codexRefresh": {
            "lastSuccessAt": snapshot.codex_refresh.last_success_at,
            "retryAt": snapshot.codex_refresh.retry_at,
            "error": snapshot.codex_refresh.error.as_deref().map(sanitize_text),
        },
    })
}

pub(crate) fn status_quotas(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: StatusQuotasParams = parse_params(params)?;
    let refresh = params.refresh.unwrap_or(false) && !crate::data_privacy::enabled();
    connection
        .call(
            "statsResources",
            json!({ "operation": "quotas", "refresh": refresh }),
        )
        .map_err(decode_runtime_err)
}

fn sanitize_proc_sample(proc: &ProcSample) -> Value {
    let project_id = proc
        .project_path
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(projects::public_id);
    let project_name = proc
        .project_name
        .clone()
        .or_else(|| proc.project_path.as_deref().map(safe_basename));
    let label = if !proc.tab_title.trim().is_empty() {
        proc.tab_title.clone()
    } else if let Some(ref title) = proc.session_title {
        title.clone()
    } else {
        proc.kind.clone()
    };
    let kill_rule = match proc.kill_rule {
        KillRule::None => "none",
        KillRule::Idle => "idle",
        KillRule::Confirm => "confirm",
        KillRule::Stop => "stop",
    };
    json!({
        "processId": encode_process_handle(&proc.pane_id),
        "kind": proc.kind,
        "label": label,
        "sessionId": proc.session_id,
        "sessionTitle": proc.session_title,
        "tabId": proc.tab_id,
        "projectId": project_id,
        "projectName": project_name,
        "harness": proc.harness,
        "orphaned": proc.orphaned,
        "cpuPercent": proc.cpu_percent,
        "memoryMb": bytes_to_mb(proc.rss_bytes),
        "childCount": proc.child_count,
        "killRule": kill_rule,
    })
}

/// `cpu` is how busy the whole computer is, 0 to 1, or none where it could not be measured. `totalCpuPercent` is another
/// figure: what TerminalX and its agents use, in percent of one core.
fn sanitize_resource_snapshot(snapshot: &ResourceSnapshot, cpu: Option<f64>) -> Value {
    let processes: Vec<Value> = snapshot
        .processes
        .iter()
        .map(sanitize_proc_sample)
        .collect();
    json!({
        "sampledAt": snapshot.sampled_at,
        "totalCpuPercent": snapshot.total_cpu_percent,
        "totalMemoryMb": bytes_to_mb(snapshot.total_rss_bytes),
        "host": {
            "totalMemoryMb": bytes_to_mb(snapshot.host.total_bytes),
            "availableMemoryMb": bytes_to_mb(snapshot.host.available_bytes),
            "cores": snapshot.host.cores,
            "cpuPercent": cpu.map(|share| (share * 1000.0).round() / 10.0),
        },
        "app": {
            "mainCpuPercent": snapshot.app.main_cpu_percent,
            "mainMemoryMb": bytes_to_mb(snapshot.app.main_rss_bytes),
            "webviewCpuPercent": snapshot.app.webview_cpu_percent,
            "webviewMemoryMb": bytes_to_mb(snapshot.app.webview_rss_bytes),
            "webviewProcessCount": snapshot.app.webview_process_count,
        },
        "processes": processes,
    })
}

pub(crate) fn status_resources(connection: &MobileConnection, params: Value) -> Result<Value> {
    no_params(&params)?;
    connection
        .call("statsResources", json!({ "operation": "resources" }))
        .map_err(decode_runtime_err)
}

pub(crate) fn status_kill_process(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: StatusKillProcessParams = parse_params(params)?;
    let handle = params.process_id.trim();
    if handle.is_empty() {
        return Err(rpc_err(RpcError::invalid("processId is required")));
    }
    // Fail fast before crossing to runtime: reject raw OS PIDs or forged non-handle IDs.
    if decode_process_handle(handle).is_none() {
        return Err(rpc_err(RpcError::forbidden(
            "Refused: only TerminalX-tracked processes may be stopped from mobile.",
        )));
    }
    connection
        .call(
            "statsResources",
            json!({
                "operation": "killProcess",
                "processId": handle,
                "confirmed": params.confirmed.unwrap_or(false),
            }),
        )
        .map_err(decode_runtime_err)
}

// ---------------------------------------------------------------------------
// 3. Forwarded Ports & Read-Only Visual Snapshots (`previewsSnapshots: 1`)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortsListParams {
    #[serde(default)]
    session_id: Option<String>,
}

fn expand_preview_url(template: &str, ports: &[u16]) -> String {
    let mut out = template.to_string();
    if let Some(first) = ports.first() {
        out = out.replace("$TERMINALX_PORT", &first.to_string());
        out = out.replace("${TERMINALX_PORT}", &first.to_string());
    }
    for (idx, port) in ports.iter().enumerate() {
        out = out.replace(&format!("$TERMINALX_PORT_{idx}"), &port.to_string());
        out = out.replace(&format!("${{TERMINALX_PORT_{idx}}}"), &port.to_string());
    }
    out
}

fn parse_port_from_url(raw: &str) -> Option<u16> {
    url::Url::parse(raw).ok().and_then(|u| u.port_or_known_default())
}

pub(crate) fn ports_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: PortsListParams = parse_params(params)?;
    let filter_sid = params
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let stored = index::stored().ok();
    let sessions: Vec<&index::SessionEntry> = if let Some(sid) = filter_sid {
        let Some(entry) = stored.as_ref().and_then(|all| all.by_id(sid)) else {
            return Err(rpc_err(RpcError::not_found("session not found")));
        };
        connection.remember_active_session(sid);
        vec![entry]
    } else {
        stored
            .as_ref()
            .map(|all| all.iter().filter(|s| !s.archived).collect())
            .unwrap_or_default()
    };

    // Map each workspace port block to its owning session.
    let mut port_to_session: HashMap<u16, String> = HashMap::new();
    let mut session_blocks: HashMap<String, Vec<u16>> = HashMap::new();
    let mut cwd_to_session: Vec<(String, String)> = Vec::new();
    for s in &sessions {
        if !s.cwd.is_empty() {
            cwd_to_session.push((s.cwd.clone(), s.id.clone()));
            if let Ok(block) = index::workspace_ports::ports(&s.cwd) {
                for &p in &block {
                    port_to_session.entry(p).or_insert_with(|| s.id.clone());
                }
                session_blocks.insert(s.id.clone(), block);
            }
        }
    }

    let mut rows: Vec<Value> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    // 1. Live loopback TCP listeners on this host (NEVER returning raw `cwd`!).
    if let Some(listeners) = port_listeners::listening(std::process::id()) {
        for listener in listeners {
            let proc_name = listener.process.as_ref().map(|p| p.name.clone());
            let proc_cwd = listener.process.as_ref().and_then(|p| p.cwd.as_deref());
            let matched_sid = port_to_session
                .get(&listener.port)
                .cloned()
                .or_else(|| {
                    proc_cwd.and_then(|cwd| {
                        cwd_to_session
                            .iter()
                            .find(|(s_cwd, _)| cwd.starts_with(s_cwd.as_str()))
                            .map(|(_, sid)| sid.clone())
                    })
                });
            if filter_sid.is_some() && matched_sid.as_deref() != filter_sid {
                continue;
            }
            let key = format!("listening:{}", listener.port);
            if !seen_keys.insert(key.clone()) {
                continue;
            }
            let label = proc_name
                .clone()
                .unwrap_or_else(|| format!("Port {}", listener.port));
            rows.push(json!({
                "id": format!("port:{}", listener.port),
                "port": listener.port,
                "localPort": listener.port,
                "protocol": "http",
                "url": format!("http://127.0.0.1:{}", listener.port),
                "label": label,
                "source": "listening",
                "sessionId": matched_sid,
                "state": "listening",
                "processName": proc_name,
            }));
        }
    }

    // 2. Configured project Preview URLs (with TERMINALX_PORT substitution).
    if let Ok((all_projects, _)) = projects::list() {
        let canonical = |p: &Path| crate::paths::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        for s in &sessions {
            let proj_canon = canonical(Path::new(&s.project_path));
            let Some(proj) = all_projects
                .iter()
                .find(|p| canonical(Path::new(&p.path)) == proj_canon)
            else {
                continue;
            };
            let block = session_blocks.get(&s.id).map(Vec::as_slice).unwrap_or(&[]);
            for preview in &proj.preview_urls {
                let expanded = expand_preview_url(&preview.url, block);
                let parsed_port = parse_port_from_url(&expanded).unwrap_or(0);
                let key = format!("preview:{}:{}", s.id, preview.id);
                if !seen_keys.insert(key) {
                    continue;
                }
                rows.push(json!({
                    "id": format!("preview:{}:{}", s.id, preview.id),
                    "port": parsed_port,
                    "localPort": parsed_port,
                    "protocol": "http",
                    "url": expanded,
                    "label": preview.name,
                    "source": "preview_url",
                    "sessionId": s.id,
                    "state": "assigned",
                    "processName": Value::Null,
                }));
            }
        }
    }

    // 3. Assigned workspace primary port if nothing is listening yet for a requested session.
    if let Some(sid) = filter_sid {
        if let Some(block) = session_blocks.get(sid) {
            if let Some(&primary) = block.first() {
                if !seen_keys.contains(&format!("listening:{primary}")) {
                    rows.push(json!({
                        "id": format!("block:{primary}"),
                        "port": primary,
                        "localPort": primary,
                        "protocol": "http",
                        "url": format!("http://127.0.0.1:{primary}"),
                        "label": "Workspace port",
                        "source": "workspace_block",
                        "sessionId": sid,
                        "state": "assigned",
                        "processName": Value::Null,
                    }));
                }
            }
        }
    }

    Ok(json!({
        "sessionId": filter_sid,
        "ports": rows,
    }))
}

// ---------------------------------------------------------------------------
// Read-Only Remote Visual Snapshots (`visual.snapshot`, PRO-643)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VisualSource {
    Browser,
    Simulator,
    LocalVm,
}

#[derive(Clone, Debug)]
pub(crate) struct CachedVisualFrame {
    pub(crate) source: VisualSource,
    pub(crate) target_id: String,
    pub(crate) label: String,
    pub(crate) mime_type: String,
    pub(crate) width: Option<u32>,
    pub(crate) height: Option<u32>,
    pub(crate) data_base64: String,
    pub(crate) raw_size_bytes: usize,
    pub(crate) captured_at: String,
}

/// Optional desktop hook to capture a fresh read-only frame on demand when
/// no screencast frame is cached yet.
pub(crate) trait VisualSnapshotProvider: Send + Sync {
    fn capture(
        &self,
        source: Option<VisualSource>,
        target_id: Option<&str>,
        session_id: Option<&str>,
    ) -> Result<Option<CachedVisualFrame>>;
    fn list_targets(&self) -> Vec<(VisualSource, String, String)>;
}

/// Bounded single-slot-per-target latest-frame cache fed by `browser_frame`
/// and `simulator_frame` events on the host `EventSink`.
#[derive(Default)]
pub(crate) struct VisualFrameCache {
    frames: Mutex<BTreeMap<(VisualSource, String), CachedVisualFrame>>,
}

impl VisualFrameCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn put(&self, frame: CachedVisualFrame) {
        let mut map = self.frames.lock().unwrap_or_else(|e| e.into_inner());
        let key = (frame.source, frame.target_id.clone());
        if !map.contains_key(&key) && map.len() >= MAX_VISUAL_CACHE_ENTRIES {
            if let Some(oldest_key) = map
                .iter()
                .min_by(|a, b| a.1.captured_at.cmp(&b.1.captured_at))
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
        }
        map.insert(key, frame);
    }

    /// Ingest a desktop `browser_frame` JSON payload (`{ pageId, data, width, height }`).
    pub(crate) fn ingest_browser_frame_payload(&self, payload: &str) {
        let Ok(v) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        let Some(page_id) = v.get("pageId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return;
        };
        let Some(data) = v.get("data").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return;
        };
        let raw_size = (data.len() / 4) * 3;
        self.put(CachedVisualFrame {
            source: VisualSource::Browser,
            target_id: page_id.to_string(),
            label: format!("Browser {page_id}"),
            mime_type: "image/jpeg".into(),
            width: v.get("width").and_then(Value::as_u64).map(|n| n as u32),
            height: v.get("height").and_then(Value::as_u64).map(|n| n as u32),
            data_base64: data.to_string(),
            raw_size_bytes: raw_size,
            captured_at: Utc::now().to_rfc3339(),
        });
    }

    /// Ingest a desktop `simulator_frame` JSON payload (`{ deviceKey, platform, deviceId, mime, data, width, height }`).
    pub(crate) fn ingest_simulator_frame_payload(&self, payload: &str) {
        let Ok(v) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        let Some(device_key) = v.get("deviceKey").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return;
        };
        let Some(data) = v.get("data").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return;
        };
        let mime = v
            .get("mime")
            .and_then(Value::as_str)
            .filter(|m| matches!(*m, "image/jpeg" | "image/png"))
            .unwrap_or("image/jpeg")
            .to_string();
        let raw_size = (data.len() / 4) * 3;
        self.put(CachedVisualFrame {
            source: VisualSource::Simulator,
            target_id: device_key.to_string(),
            label: format!("Simulator {device_key}"),
            mime_type: mime,
            width: v.get("width").and_then(Value::as_u64).map(|n| n as u32),
            height: v.get("height").and_then(Value::as_u64).map(|n| n as u32),
            data_base64: data.to_string(),
            raw_size_bytes: raw_size,
            captured_at: Utc::now().to_rfc3339(),
        });
    }

    fn pick(&self, source: Option<VisualSource>, target_id: Option<&str>) -> Option<CachedVisualFrame> {
        let map = self.frames.lock().unwrap_or_else(|e| e.into_inner());
        if let (Some(src), Some(tid)) = (source, target_id) {
            return map.get(&(src, tid.to_string())).cloned();
        }
        map.values()
            .filter(|f| source.is_none_or(|s| f.source == s))
            .filter(|f| target_id.is_none_or(|tid| f.target_id == tid))
            .max_by(|a, b| a.captured_at.cmp(&b.captured_at))
            .cloned()
    }

    fn targets(&self) -> Vec<(VisualSource, String, String, bool)> {
        let map = self.frames.lock().unwrap_or_else(|e| e.into_inner());
        map.values()
            .map(|f| (f.source, f.target_id.clone(), f.label.clone(), true))
            .collect()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VisualSnapshotParams {
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    target_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    max_width: Option<u32>,
}

fn parse_visual_source(raw: Option<&str>) -> Result<Option<VisualSource>> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("auto") => Ok(None),
        Some("browser") => Ok(Some(VisualSource::Browser)),
        Some("simulator") => Ok(Some(VisualSource::Simulator)),
        Some("local_vm") => Ok(Some(VisualSource::LocalVm)),
        Some(_) => Err(rpc_err(RpcError::invalid(
            "source must be \"auto\", \"browser\", \"simulator\", or \"local_vm\"",
        ))),
    }
}

pub(crate) fn visual_snapshot(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: VisualSnapshotParams = parse_params(params)?;
    let _max_width = params.max_width;
    let source = parse_visual_source(params.source.as_deref())?;
    let target_id = params
        .target_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let session_id = params
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut targets = runtime.visual_frames().targets();
    let mut frame = runtime.visual_frames().pick(source, target_id);

    if let Some(provider) = runtime.visual_snapshot_provider() {
        for (src, tid, label) in provider.list_targets() {
            if !targets.iter().any(|(s, t, _, _)| *s == src && t == &tid) {
                targets.push((src, tid, label, false));
            }
        }
        if frame.is_none() {
            if let Ok(Some(captured)) = provider.capture(source, target_id, session_id) {
                runtime.visual_frames().put(captured.clone());
                frame = Some(captured);
            }
        }
    }

    let available_targets: Vec<Value> = targets
        .into_iter()
        .map(|(src, tid, label, has_frame)| {
            json!({
                "source": src,
                "targetId": tid,
                "label": label,
                "hasFrame": has_frame,
            })
        })
        .collect();

    let Some(frame) = frame else {
        return Ok(json!({
            "available": false,
            "source": source,
            "targetId": target_id,
            "label": Value::Null,
            "mimeType": Value::Null,
            "width": Value::Null,
            "height": Value::Null,
            "sizeBytes": 0usize,
            "capturedAt": Value::Null,
            "truncated": false,
            "inlineLimitBytes": MAX_INLINE_MEDIA_BYTES,
            "dataBase64": Value::Null,
            "availableTargets": available_targets,
            "reason": "No active desktop browser, simulator, or local VM visual frame is available.",
        }));
    };

    // Enforce strict <= 512 KiB Relay frame ceiling on base64 payload.
    let (truncated, data_base64) = if frame.data_base64.len() > MAX_INLINE_MEDIA_BYTES {
        (true, None)
    } else {
        (false, Some(frame.data_base64))
    };

    Ok(json!({
        "available": true,
        "source": frame.source,
        "targetId": frame.target_id,
        "label": frame.label,
        "mimeType": frame.mime_type,
        "width": frame.width,
        "height": frame.height,
        "sizeBytes": frame.raw_size_bytes,
        "capturedAt": frame.captured_at,
        "truncated": truncated,
        "inlineLimitBytes": MAX_INLINE_MEDIA_BYTES,
        "dataBase64": data_base64,
        "availableTargets": available_targets,
        "reason": if truncated {
            Some("Snapshot exceeds the 512 KiB mobile relay limit.")
        } else {
            None
        },
    }))
}

// ---------------------------------------------------------------------------
// Runtime Owner Entrypoint (`local_runtime::mobile::execute` -> `"statsResources"`)
// ---------------------------------------------------------------------------

pub(crate) fn runtime_execute(
    manager: &SessionManager,
    grant: &Grant,
    params: &Value,
) -> Result<Value> {
    let op = params
        .get("operation")
        .and_then(Value::as_str)
        .ok_or_else(|| tag_err("invalid", "operation is required"))?;

    match op {
        "quotas" => {
            let refresh = params
                .get("refresh")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let snapshot = if refresh && !crate::data_privacy::enabled() {
                manager.refresh_usage(true)
            } else {
                manager.usage_snapshot()
            };
            Ok(sanitize_usage_quotas(snapshot))
        }
        "resources" => {
            let snapshot = manager
                .resource_sample()
                .map_err(|err| tag_err("internal", sanitize_text(&err.to_string())))?;
            Ok(sanitize_resource_snapshot(&snapshot, crate::cloud_resources::processor_use()))
        }
        "killProcess" => {
            grant.driver()?;
            let handle = params
                .get("processId")
                .and_then(Value::as_str)
                .ok_or_else(|| tag_err("invalid", "processId is required"))?;
            let confirmed = params
                .get("confirmed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let Some(pane_id) = decode_process_handle(handle) else {
                return Err(tag_err(
                    "forbidden",
                    "Refused: only TerminalX-tracked processes may be stopped from mobile.",
                ));
            };
            // STRICT SECURITY INVARIANT: verify the decoded pane_id is actively tracked by TerminalX's
            // resource registry before ever attempting to kill it. Never kill arbitrary/unknown PIDs!
            let snapshot = manager
                .resource_sample()
                .map_err(|err| tag_err("internal", sanitize_text(&err.to_string())))?;
            if !snapshot.processes.iter().any(|p| p.pane_id == pane_id) {
                return Err(tag_err(
                    "not_found",
                    "That process is not a tracked TerminalX process or is no longer running.",
                ));
            }
            let result = manager
                .resource_kill(&pane_id, confirmed)
                .map_err(|err| tag_err("invalid", sanitize_text(&err.to_string())))?;
            Ok(json!({
                "processId": handle,
                "killed": result.killed,
                "confirmation": result.confirmation,
            }))
        }
        other => bail!("Unsupported statsResources operation: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_phone_is_told_how_busy_the_whole_computer_is_beside_what_terminalx_uses() {
        let snapshot = ResourceSnapshot { total_cpu_percent: Some(140.0), ..ResourceSnapshot::default() };
        let told = sanitize_resource_snapshot(&snapshot, Some(0.4237));
        assert_eq!(told["host"]["cpuPercent"], json!(42.4));
        // The older figure keeps its meaning for the phones that read it.
        assert_eq!(told["totalCpuPercent"], json!(140.0));
        // Not measured is said as such, never as an idle computer.
        assert_eq!(sanitize_resource_snapshot(&snapshot, None)["host"]["cpuPercent"], Value::Null);
    }
}
