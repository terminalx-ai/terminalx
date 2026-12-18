//! Live Dive Runtime Controller: bridges Terminal X's UI, Dive Bar HUD,
//! Desktop Overlay, `ComputerService`, `LiveComputerSession` (Gemini Live /
//! OpenAI Realtime / air-gapped Local Ollama), native frame streaming, optional
//! 16 kHz mono microphone capture (`cpal`), OS keychain secrets, and the global
//! panic shortcut.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc as std_mpsc, Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
use tokio::sync::mpsc as tokio_mpsc;

use crate::computer::policy::{ActionClassification, ActionRiskClass, ComputerExecutionMode, ConfirmVerdict};
use crate::computer::realtime::{
    build_backend, BoxFuture, ComputerActionExecutor, ComputerActionRequest, ComputerActionResult,
    LiveComputerSession, LiveSessionEvent, RealtimeConfig, RealtimeEvent,
    RealtimeMultimodalBackend, RealtimeProviderKind, SessionHandle,
};
use crate::computer::stream::FrameRingBuffer;
use crate::computer::ComputerService;
use crate::computer_hud::{
    HudActivityState, HudCaptureScope, HudExecutionMode, PendingConfirmationPayload,
};
use crate::keychain::{Keychain, SecretStore};
use crate::store::settings::{
    self, LiveDiveCaptureScope, LiveDiveExecutionMode, LiveDiveProvider,
    LiveDiveSettings as PersistedLiveDiveSettings,
};
use crate::voice_duplex::{VadConfig, DEFAULT_VOICE_SAMPLE_RATE_HZ};

/// Tauri event emitted whenever [`LiveDiveStatus`] changes.
pub const STATUS_EVENT: &str = "live_dive_status";

/// Tauri event emitted when the realtime model calls `delegate_to_session`.
pub const DELEGATE_TO_SESSION_EVENT: &str = "live_dive_delegate_to_session";

const LIVE_DIVE_KEYCHAIN_SERVICE: &str = "com.terminalx.next.live-dive";
const FRAME_POLL_NATIVE_MS: u64 = 350;
const CONFIRM_WAIT_TIMEOUT: Duration = Duration::from_secs(120);

/// Wire representation of Live Dive settings returned by `live_dive_settings`
/// and `live_dive_update_settings`. Never includes raw API keys.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveDiveSettings {
    pub provider: LiveDiveProvider,
    pub model: String,
    pub endpoint_url: Option<String>,
    pub default_mode: LiveDiveExecutionMode,
    pub default_scope: LiveDiveCaptureScope,
    pub auto_show_hud_on_agent_use: bool,
    pub panic_shortcut: String,
    pub has_api_key: bool,
}

fn deserialize_optional_nullable_string<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    let normalized = raw.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    });
    Ok(Some(normalized))
}

/// Partial update accepted by `live_dive_update_settings`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveDiveSettingsPatch {
    pub provider: Option<LiveDiveProvider>,
    pub model: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_nullable_string")]
    pub endpoint_url: Option<Option<String>>,
    pub default_mode: Option<LiveDiveExecutionMode>,
    pub default_scope: Option<LiveDiveCaptureScope>,
    pub auto_show_hud_on_agent_use: Option<bool>,
    pub panic_shortcut: Option<String>,
    pub api_key: Option<String>,
}

/// Optional per-launch overrides passed to `live_dive_start`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveDiveStartOptions {
    pub provider: Option<LiveDiveProvider>,
    pub model: Option<String>,
    pub mode: Option<LiveDiveExecutionMode>,
    pub scope: Option<LiveDiveCaptureScope>,
    pub initial_prompt: Option<String>,
    pub open_hud: Option<bool>,
}

/// Wire lifecycle state in [`LiveDiveStatus`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveDiveState {
    #[default]
    Idle,
    Listening,
    Watching,
    Driving,
    PausedTakeover,
    AwaitingConfirm,
    Error,
}

/// Complete Live Dive runtime status returned by lifecycle commands and emitted
/// on `"live_dive_status"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveDiveStatus {
    pub running: bool,
    pub state: LiveDiveState,
    pub provider: LiveDiveProvider,
    pub mode: LiveDiveExecutionMode,
    pub scope: LiveDiveCaptureScope,
    pub mic_active: bool,
    pub active_app: Option<String>,
    pub last_transcript: Option<String>,
    pub last_error: Option<String>,
    pub frame_count: u64,
    pub hud_visible: bool,
}

impl Default for LiveDiveStatus {
    fn default() -> Self {
        let persisted = settings::load().live_dive;
        Self {
            running: false,
            state: LiveDiveState::Idle,
            provider: persisted.provider,
            mode: persisted.default_mode,
            scope: persisted.default_scope,
            mic_active: false,
            active_app: None,
            last_transcript: None,
            last_error: None,
            frame_count: 0,
            hud_visible: false,
        }
    }
}

// ---------------------------------------------------------------- conversions

pub fn to_realtime_provider(provider: LiveDiveProvider) -> RealtimeProviderKind {
    match provider {
        LiveDiveProvider::GeminiLive => RealtimeProviderKind::GeminiLive,
        LiveDiveProvider::OpenaiRealtime => RealtimeProviderKind::OpenAiRealtime,
        LiveDiveProvider::LocalOllama => RealtimeProviderKind::LocalOllama,
    }
}

pub fn to_policy_mode(mode: LiveDiveExecutionMode) -> ComputerExecutionMode {
    match mode {
        LiveDiveExecutionMode::DryRun => ComputerExecutionMode::DryRun,
        LiveDiveExecutionMode::Guide => ComputerExecutionMode::Guide,
        LiveDiveExecutionMode::Background => ComputerExecutionMode::Background,
        LiveDiveExecutionMode::Drive => ComputerExecutionMode::Drive,
    }
}

pub fn from_policy_mode(mode: ComputerExecutionMode) -> LiveDiveExecutionMode {
    match mode {
        ComputerExecutionMode::DryRun => LiveDiveExecutionMode::DryRun,
        ComputerExecutionMode::Guide => LiveDiveExecutionMode::Guide,
        ComputerExecutionMode::Background => LiveDiveExecutionMode::Background,
        ComputerExecutionMode::Drive => LiveDiveExecutionMode::Drive,
    }
}

pub fn to_hud_mode(mode: LiveDiveExecutionMode) -> HudExecutionMode {
    match mode {
        LiveDiveExecutionMode::DryRun => HudExecutionMode::DryRun,
        LiveDiveExecutionMode::Guide => HudExecutionMode::Guide,
        LiveDiveExecutionMode::Background => HudExecutionMode::Background,
        LiveDiveExecutionMode::Drive => HudExecutionMode::Drive,
    }
}

pub fn from_hud_mode(mode: HudExecutionMode) -> LiveDiveExecutionMode {
    match mode {
        HudExecutionMode::DryRun => LiveDiveExecutionMode::DryRun,
        HudExecutionMode::Guide => LiveDiveExecutionMode::Guide,
        HudExecutionMode::Background => LiveDiveExecutionMode::Background,
        HudExecutionMode::Drive => LiveDiveExecutionMode::Drive,
    }
}

pub fn to_hud_scope(scope: LiveDiveCaptureScope) -> HudCaptureScope {
    match scope {
        LiveDiveCaptureScope::ActiveWindow => HudCaptureScope::ActiveWindow,
        LiveDiveCaptureScope::FullDisplay => HudCaptureScope::FullDisplay,
    }
}

pub fn from_hud_scope(scope: HudCaptureScope) -> LiveDiveCaptureScope {
    match scope {
        HudCaptureScope::ActiveWindow => LiveDiveCaptureScope::ActiveWindow,
        HudCaptureScope::FullDisplay => LiveDiveCaptureScope::FullDisplay,
    }
}

fn to_hud_activity(state: LiveDiveState) -> HudActivityState {
    match state {
        LiveDiveState::Idle | LiveDiveState::Error => HudActivityState::Idle,
        LiveDiveState::Listening => HudActivityState::Listening,
        LiveDiveState::Watching => HudActivityState::Watching,
        LiveDiveState::Driving => HudActivityState::Driving,
        LiveDiveState::PausedTakeover => HudActivityState::PausedTakeover,
        LiveDiveState::AwaitingConfirm => HudActivityState::AwaitingConfirm,
    }
}

fn keychain_account(provider: LiveDiveProvider) -> &'static str {
    match provider {
        LiveDiveProvider::GeminiLive => "gemini-live",
        LiveDiveProvider::OpenaiRealtime => "openai-realtime",
        LiveDiveProvider::LocalOllama => "local-ollama",
    }
}

fn env_api_key(provider: LiveDiveProvider) -> Option<String> {
    let vars: &[&str] = match provider {
        LiveDiveProvider::GeminiLive => &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        LiveDiveProvider::OpenaiRealtime => &["OPENAI_API_KEY"],
        LiveDiveProvider::LocalOllama => &[],
    };
    for name in vars {
        if let Ok(value) = std::env::var(name) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

// ------------------------------------------------------------ action executor

/// Implements [`ComputerActionExecutor`] by delegating realtime model tool calls
/// into [`ComputerService`], the Dive Bar HUD Confirm Pill, the Desktop Overlay,
/// and Terminal X coding session handoffs.
pub struct LiveDiveActionExecutor {
    computer: Arc<ComputerService>,
    status: Arc<Mutex<LiveDiveStatus>>,
    app: Arc<Mutex<Option<AppHandle>>>,
}

impl LiveDiveActionExecutor {
    pub fn new(
        computer: Arc<ComputerService>,
        status: Arc<Mutex<LiveDiveStatus>>,
        app: Arc<Mutex<Option<AppHandle>>>,
    ) -> Self {
        Self {
            computer,
            status,
            app,
        }
    }

    fn emit_status_snapshot(&self) {
        let snap = self.status.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(app) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
            let _ = app.emit(STATUS_EVENT, &snap);
        }
    }

    fn set_state(&self, state: LiveDiveState, active_app: Option<String>) {
        {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.state = state;
            if active_app.is_some() {
                st.active_app = active_app;
            }
        }
        self.emit_status_snapshot();
    }

    fn fallback_app(&self, provided: Option<String>) -> Option<String> {
        provided
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.status
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .active_app
                    .clone()
            })
    }

    async fn run_computer_call(&self, method: String, params: Value) -> ComputerActionResult {
        let computer = Arc::clone(&self.computer);
        let req_id = format!("live-{}", uuid::Uuid::new_v4().simple());
        match tokio::task::spawn_blocking(move || computer.call(&method, params, &req_id)).await {
            Ok(Ok(output)) => ComputerActionResult::success(output),
            Ok(Err(err)) => ComputerActionResult {
                ok: false,
                output: json!({
                    "ok": false,
                    "code": err.code,
                    "error": err.message,
                    "details": err.details,
                }),
                error: Some(err.to_string()),
            },
            Err(join_err) => ComputerActionResult::failure(format!("executor task failed: {join_err}")),
        }
    }
}

impl ComputerActionExecutor for LiveDiveActionExecutor {
    fn execute(&self, action: ComputerActionRequest) -> BoxFuture<'_, ComputerActionResult> {
        Box::pin(async move {
            match action {
                ComputerActionRequest::Click {
                    x,
                    y,
                    button,
                    click_count,
                    element_index,
                    app,
                    reason,
                } => {
                    let target_app = self.fallback_app(app);
                    self.set_state(LiveDiveState::Driving, target_app.clone());
                    let mut map = serde_json::Map::new();
                    if let Some(a) = target_app {
                        map.insert("app".into(), json!(a));
                    }
                    if let Some(idx) = element_index {
                        map.insert("elementIndex".into(), json!(idx));
                    } else if let (Some(cx), Some(cy)) = (x, y) {
                        map.insert("x".into(), json!(cx));
                        map.insert("y".into(), json!(cy));
                    }
                    if let Some(btn) = button {
                        map.insert("mouseButton".into(), json!(btn));
                    }
                    if let Some(count) = click_count {
                        map.insert("clickCount".into(), json!(count));
                    }
                    if let Some(r) = reason {
                        map.insert("targetLabel".into(), json!(r));
                    }
                    let result = self.run_computer_call("click".into(), Value::Object(map)).await;
                    if !self.computer.killswitch().is_halted() {
                        self.set_state(LiveDiveState::Watching, None);
                    }
                    result
                }
                ComputerActionRequest::TypeText {
                    text,
                    submit,
                    element_index,
                    app,
                    reason,
                } => {
                    let target_app = self.fallback_app(app);
                    self.set_state(LiveDiveState::Driving, target_app.clone());
                    let mut map = serde_json::Map::new();
                    if let Some(a) = target_app.clone() {
                        map.insert("app".into(), json!(a));
                    }
                    map.insert("text".into(), json!(text));
                    if let Some(idx) = element_index {
                        map.insert("elementIndex".into(), json!(idx));
                    }
                    if let Some(r) = reason {
                        map.insert("targetLabel".into(), json!(r));
                    }
                    let mut result = self.run_computer_call("typeText".into(), Value::Object(map)).await;
                    if result.ok && submit {
                        let mut key_map = serde_json::Map::new();
                        if let Some(a) = target_app {
                            key_map.insert("app".into(), json!(a));
                        }
                        key_map.insert("key".into(), json!("Return"));
                        let key_res = self
                            .run_computer_call("pressKey".into(), Value::Object(key_map))
                            .await;
                        if !key_res.ok {
                            result = key_res;
                        }
                    }
                    if !self.computer.killswitch().is_halted() {
                        self.set_state(LiveDiveState::Watching, None);
                    }
                    result
                }
                ComputerActionRequest::Annotate {
                    kind,
                    x,
                    y,
                    width,
                    height,
                    label,
                    ttl_ms,
                } => {
                    let is_clear = kind.eq_ignore_ascii_case("clear");
                    let params = if is_clear {
                        json!({ "clear": true, "annotations": [] })
                    } else {
                        let mut ann = serde_json::Map::new();
                        ann.insert("kind".into(), json!(kind));
                        if let Some(vx) = x {
                            ann.insert("x".into(), json!(vx));
                        }
                        if let Some(vy) = y {
                            ann.insert("y".into(), json!(vy));
                        }
                        if let Some(w) = width {
                            ann.insert("width".into(), json!(w));
                        }
                        if let Some(h) = height {
                            ann.insert("height".into(), json!(h));
                        }
                        if let Some(l) = label {
                            ann.insert("label".into(), json!(l));
                        }
                        if let Some(ttl) = ttl_ms {
                            ann.insert("ttlMs".into(), json!(ttl));
                        }
                        json!({
                            "clear": false,
                            "annotations": [Value::Object(ann)],
                        })
                    };
                    self.run_computer_call("annotate".into(), params).await
                }
                ComputerActionRequest::Scroll {
                    delta_x,
                    delta_y,
                    x,
                    y,
                    app,
                } => {
                    let target_app = self.fallback_app(app);
                    self.set_state(LiveDiveState::Driving, target_app.clone());
                    let direction = if delta_y.abs() >= delta_x.abs() {
                        if delta_y >= 0.0 { "down" } else { "up" }
                    } else if delta_x >= 0.0 {
                        "right"
                    } else {
                        "left"
                    };
                    let pages = (delta_y.abs().max(delta_x.abs()) / 300.0).clamp(0.25, 10.0);
                    let mut map = serde_json::Map::new();
                    if let Some(a) = target_app {
                        map.insert("app".into(), json!(a));
                    }
                    map.insert("direction".into(), json!(direction));
                    map.insert("pages".into(), json!(pages));
                    map.insert("x".into(), json!(x.unwrap_or(100.0).max(0.0)));
                    map.insert("y".into(), json!(y.unwrap_or(100.0).max(0.0)));
                    let result = self.run_computer_call("scroll".into(), Value::Object(map)).await;
                    if !self.computer.killswitch().is_halted() {
                        self.set_state(LiveDiveState::Watching, None);
                    }
                    result
                }
                ComputerActionRequest::AskConfirm {
                    action_summary,
                    risk_reason,
                    target_app,
                } => {
                    let app_name = self.fallback_app(target_app);
                    let confirm_params = json!({
                        "app": app_name,
                        "summary": action_summary,
                        "riskReason": risk_reason,
                    });
                    let classification = ActionClassification {
                        risk: ActionRiskClass::Destructive,
                        reason: risk_reason.clone(),
                        matched_rule: Some("realtime_ask_confirm".into()),
                    };
                    let fingerprint =
                        crate::computer::policy::action_fingerprint("askConfirm", &confirm_params);
                    let pending = self.computer.confirm_gate().create_pending(
                        "askConfirm",
                        &confirm_params,
                        &classification,
                        fingerprint,
                    );
                    let confirm_id = pending.confirm_id.clone();

                    self.set_state(LiveDiveState::AwaitingConfirm, app_name.clone());

                    if let Some(app_handle) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
                        let hud_pending = PendingConfirmationPayload {
                            confirm_id: confirm_id.clone(),
                            summary: action_summary.clone(),
                            risk_reason: risk_reason.clone(),
                            crop_data_url: None,
                            action_label: Some("confirm".into()),
                            target_app: app_name.clone(),
                        };
                        let mut next = crate::computer_hud::global_state().snapshot();
                        next.state = HudActivityState::AwaitingConfirm;
                        next.active_app = app_name.clone().or(next.active_app);
                        next.status_message = Some(action_summary.clone());
                        next.pending_confirmation = Some(hud_pending);
                        let handle_clone = app_handle.clone();
                        let _ = app_handle.run_on_main_thread(move || {
                            let _ = crate::computer_hud::update_status(&handle_clone, next);
                        });
                    }

                    let gate = self.computer.confirm_gate().clone();
                    let wait_id = confirm_id.clone();
                    let verdict = tokio::task::spawn_blocking(move || {
                        gate.wait_for_resolution(&wait_id, CONFIRM_WAIT_TIMEOUT)
                    })
                    .await
                    .unwrap_or(ConfirmVerdict::Cancelled);

                    if !self.computer.killswitch().is_halted() {
                        self.set_state(LiveDiveState::Watching, None);
                    }

                    let approved = verdict == ConfirmVerdict::ApprovedOnce;
                    ComputerActionResult::success(json!({
                        "confirmId": confirm_id,
                        "approved": approved,
                        "verdict": verdict,
                    }))
                }
                ComputerActionRequest::DelegateToSession {
                    session_id,
                    task,
                    repro_summary,
                    attach_latest_frame,
                    ax_context,
                    latest_frame_seq,
                } => {
                    let payload = json!({
                        "sessionId": session_id,
                        "task": task,
                        "reproSummary": repro_summary,
                        "attachLatestFrame": attach_latest_frame,
                        "axContext": ax_context,
                        "latestFrameSeq": latest_frame_seq,
                        "timestampMs": crate::computer_overlay::now_epoch_ms(),
                    });
                    if let Some(app_handle) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
                        let _ = app_handle.emit(DELEGATE_TO_SESSION_EVENT, &payload);
                    }
                    ComputerActionResult::success(json!({
                        "delegated": true,
                        "event": DELEGATE_TO_SESSION_EVENT,
                        "payload": payload,
                    }))
                }
                ComputerActionRequest::Custom { name, args } => {
                    let norm = name.trim().to_ascii_lowercase();
                    match norm.as_str() {
                        "press_key" | "presskey" => {
                            let mut params = args.clone();
                            if let Some(obj) = params.as_object_mut() {
                                if !obj.contains_key("app") {
                                    if let Some(a) = self.fallback_app(None) {
                                        obj.insert("app".into(), json!(a));
                                    }
                                }
                            }
                            self.set_state(LiveDiveState::Driving, None);
                            let res = self.run_computer_call("pressKey".into(), params).await;
                            if !self.computer.killswitch().is_halted() {
                                self.set_state(LiveDiveState::Watching, None);
                            }
                            res
                        }
                        "hotkey" => {
                            let mut params = args.clone();
                            if let Some(obj) = params.as_object_mut() {
                                if !obj.contains_key("app") {
                                    if let Some(a) = self.fallback_app(None) {
                                        obj.insert("app".into(), json!(a));
                                    }
                                }
                            }
                            self.set_state(LiveDiveState::Driving, None);
                            let res = self.run_computer_call("hotkey".into(), params).await;
                            if !self.computer.killswitch().is_halted() {
                                self.set_state(LiveDiveState::Watching, None);
                            }
                            res
                        }
                        "drag" => {
                            let mut params = args.clone();
                            if let Some(obj) = params.as_object_mut() {
                                if !obj.contains_key("app") {
                                    if let Some(a) = self.fallback_app(None) {
                                        obj.insert("app".into(), json!(a));
                                    }
                                }
                            }
                            self.set_state(LiveDiveState::Driving, None);
                            let res = self.run_computer_call("drag".into(), params).await;
                            if !self.computer.killswitch().is_halted() {
                                self.set_state(LiveDiveState::Watching, None);
                            }
                            res
                        }
                        _ => ComputerActionResult::failure(format!(
                            "unsupported live computer tool '{name}'"
                        )),
                    }
                }
            }
        })
    }
}

// -------------------------------------------------------------- mic capture

struct MicCaptureHandle {
    stop_tx: std_mpsc::Sender<()>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl MicCaptureHandle {
    fn stop(&mut self) {
        let _ = self.stop_tx.send(());
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for MicCaptureHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Start optional 16 kHz mono signed-16-bit PCM microphone capture on a dedicated
/// thread using `cpal`, streaming chunks to `audio_tx`. Returns `Err` cleanly if
/// no microphone is available or audio permissions are denied.
fn start_mic_capture(
    audio_tx: tokio_mpsc::UnboundedSender<LiveLoopCommand>,
) -> Result<MicCaptureHandle, String> {
    let (stop_tx, stop_rx) = std_mpsc::channel::<()>();
    let (ready_tx, ready_rx) = std_mpsc::channel::<Result<(), String>>();

    let thread = std::thread::Builder::new()
        .name("live-dive-mic".into())
        .spawn(move || {
            run_mic_capture_thread(audio_tx, stop_rx, ready_tx);
        })
        .map_err(|e| format!("failed to spawn microphone thread: {e}"))?;

    match ready_rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(())) => Ok(MicCaptureHandle {
            stop_tx,
            thread: Some(thread),
        }),
        Ok(Err(msg)) => {
            let _ = thread.join();
            Err(msg)
        }
        Err(_) => {
            let _ = stop_tx.send(());
            Err("microphone initialization timed out".to_string())
        }
    }
}

fn run_mic_capture_thread(
    audio_tx: tokio_mpsc::UnboundedSender<LiveLoopCommand>,
    stop_rx: std_mpsc::Receiver<()>,
    ready_tx: std_mpsc::Sender<Result<(), String>>,
) {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, SampleFormat, SizedSample};

    let host = cpal::default_host();
    let Some(device) = host.default_input_device() else {
        let _ = ready_tx.send(Err("No microphone input device is available.".into()));
        return;
    };
    let config = match device.default_input_config() {
        Ok(cfg) => cfg,
        Err(err) => {
            let _ = ready_tx.send(Err(format!(
                "Microphone could not be opened ({err}). Check OS Microphone permissions."
            )));
            return;
        }
    };
    let sample_rate = config.sample_rate();
    let channels = config.channels() as usize;
    let format = config.sample_format();
    if sample_rate == 0 || channels == 0 {
        let _ = ready_tx.send(Err("Microphone reported an invalid audio format.".into()));
        return;
    }

    let (pcm_tx, pcm_rx) = std_mpsc::sync_channel::<Vec<f32>>(64);
    let stream_config: cpal::StreamConfig = config.into();

    fn build<T>(
        device: &cpal::Device,
        cfg: &cpal::StreamConfig,
        channels: usize,
        tx: std_mpsc::SyncSender<Vec<f32>>,
    ) -> Result<cpal::Stream, cpal::BuildStreamError>
    where
        T: SizedSample,
        f32: FromSample<T>,
    {
        device.build_input_stream(
            cfg,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                if channels == 0 || data.is_empty() {
                    return;
                }
                let frames = data.len() / channels;
                let mut mono = Vec::with_capacity(frames);
                for frame in data.chunks_exact(channels) {
                    let mut sum = 0.0f32;
                    for &sample in frame {
                        sum += f32::from_sample_(sample);
                    }
                    mono.push(sum / channels as f32);
                }
                let _ = tx.try_send(mono);
            },
            |err| log::warn!("live dive microphone stream error: {err}"),
            None,
        )
    }

    let stream_result = match format {
        SampleFormat::F32 => build::<f32>(&device, &stream_config, channels, pcm_tx),
        SampleFormat::F64 => build::<f64>(&device, &stream_config, channels, pcm_tx),
        SampleFormat::I16 => build::<i16>(&device, &stream_config, channels, pcm_tx),
        SampleFormat::I32 => build::<i32>(&device, &stream_config, channels, pcm_tx),
        SampleFormat::U16 => build::<u16>(&device, &stream_config, channels, pcm_tx),
        other => {
            let _ = ready_tx.send(Err(format!("Unsupported microphone sample format: {other}")));
            return;
        }
    };

    let stream = match stream_result {
        Ok(s) => s,
        Err(err) => {
            let _ = ready_tx.send(Err(format!("Failed to build microphone input stream: {err}")));
            return;
        }
    };

    if let Err(err) = stream.play() {
        let _ = ready_tx.send(Err(format!("Failed to start microphone input stream: {err}")));
        return;
    }

    let _ = ready_tx.send(Ok(()));

    let ratio = sample_rate as f64 / DEFAULT_VOICE_SAMPLE_RATE_HZ as f64;
    let mut phase = 0.0f64;
    let mut out_bytes = Vec::<u8>::with_capacity(1280);

    loop {
        if stop_rx.try_recv().is_ok() {
            break;
        }
        match pcm_rx.recv_timeout(Duration::from_millis(25)) {
            Ok(mono) => {
                if mono.is_empty() {
                    continue;
                }
                if sample_rate == DEFAULT_VOICE_SAMPLE_RATE_HZ {
                    for s in mono {
                        let clamped = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
                        out_bytes.extend_from_slice(&clamped.to_le_bytes());
                    }
                } else {
                    let len = mono.len() as f64;
                    while phase < len {
                        let idx = phase as usize;
                        let frac = (phase - idx as f64) as f32;
                        let s0 = mono[idx];
                        let s1 = mono.get(idx + 1).copied().unwrap_or(s0);
                        let sample = s0 + (s1 - s0) * frac;
                        let clamped = (sample.clamp(-1.0, 1.0) * 32767.0) as i16;
                        out_bytes.extend_from_slice(&clamped.to_le_bytes());
                        phase += ratio;
                    }
                    phase -= len;
                }
                // Flush ~40 ms chunks (640 samples = 1280 bytes at 16 kHz PCM16).
                if out_bytes.len() >= 1280 {
                    let chunk = std::mem::take(&mut out_bytes);
                    if audio_tx.send(LiveLoopCommand::PushAudio(chunk)).is_err() {
                        break;
                    }
                }
            }
            Err(std_mpsc::RecvTimeoutError::Timeout) => {}
            Err(std_mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    drop(stream);
}

// ------------------------------------------------------------ live controller

enum LiveLoopCommand {
    SendText(String),
    PushAudio(Vec<u8>),
    SetScope(LiveDiveCaptureScope),
    Stop(String),
}

struct ActiveSession {
    session_id: u64,
    handle: SessionHandle,
    cmd_tx: tokio_mpsc::UnboundedSender<LiveLoopCommand>,
    task: tokio::task::JoinHandle<()>,
}

pub type BackendFactory =
    Arc<dyn Fn(RealtimeProviderKind) -> Box<dyn RealtimeMultimodalBackend> + Send + Sync>;

/// App-wide controller supervising Live Dive settings, secrets, realtime
/// multimodal sessions, frame streaming, optional microphone input, and global
/// panic shortcut registration.
pub struct LiveDiveController {
    computer: Arc<ComputerService>,
    secrets: Arc<dyn SecretStore>,
    memory_keys: Arc<Mutex<HashMap<LiveDiveProvider, String>>>,
    backend_factory: BackendFactory,
    status: Arc<Mutex<LiveDiveStatus>>,
    app: Arc<Mutex<Option<AppHandle>>>,
    active: Arc<Mutex<Option<ActiveSession>>>,
    next_session_id: AtomicU64,
    mic: Arc<Mutex<Option<MicCaptureHandle>>>,
    panic_shortcut: Mutex<Option<Shortcut>>,
    allow_mic_hardware: AtomicBool,
}

impl LiveDiveController {
    pub fn new(computer: Arc<ComputerService>) -> Self {
        Self::with_dependencies(computer, Arc::new(Keychain), Arc::new(build_backend), true)
    }

    pub(crate) fn with_dependencies(
        computer: Arc<ComputerService>,
        secrets: Arc<dyn SecretStore>,
        backend_factory: BackendFactory,
        allow_mic_hardware: bool,
    ) -> Self {
        let controller = Self {
            computer: Arc::clone(&computer),
            secrets,
            memory_keys: Arc::new(Mutex::new(HashMap::new())),
            backend_factory,
            status: Arc::new(Mutex::new(LiveDiveStatus::default())),
            app: Arc::new(Mutex::new(None)),
            active: Arc::new(Mutex::new(None)),
            next_session_id: AtomicU64::new(1),
            mic: Arc::new(Mutex::new(None)),
            panic_shortcut: Mutex::new(None),
            allow_mic_hardware: AtomicBool::new(allow_mic_hardware),
        };

        // Wire lock-free killswitch cancellation so physical user takeover or
        // Esc×2 immediately aborts any active LiveComputerSession too.
        let active_ref = Arc::clone(&controller.active);
        let status_ref = Arc::clone(&controller.status);
        let app_ref = Arc::clone(&controller.app);
        let mic_ref = Arc::clone(&controller.mic);
        computer.killswitch().register_cancel_callback(move |trigger| {
            let handle_to_abort = {
                let guard = active_ref.lock().unwrap_or_else(|p| p.into_inner());
                guard.as_ref().map(|s| (s.handle.clone(), s.cmd_tx.clone()))
            };
            if let Some((session_handle, cmd_tx)) = handle_to_abort {
                session_handle.abort();
                let _ = cmd_tx.send(LiveLoopCommand::Stop(trigger.reason.clone()));
            }
            // Stop mic capture off-callback so killswitch never blocks on thread join.
            if let Ok(mut mic_guard) = mic_ref.try_lock() {
                if let Some(mut handle) = mic_guard.take() {
                    let _ = std::thread::Builder::new()
                        .name("live-dive-mic-stop".into())
                        .spawn(move || handle.stop());
                }
            }
            let snap = {
                let mut st = status_ref.lock().unwrap_or_else(|p| p.into_inner());
                st.running = false;
                st.mic_active = false;
                st.state = LiveDiveState::PausedTakeover;
                st.last_error = Some(trigger.reason.clone());
                st.clone()
            };
            if let Some(app) = app_ref.lock().unwrap_or_else(|p| p.into_inner()).clone() {
                let _ = app.emit(STATUS_EVENT, &snap);
            }
        });

        controller
    }

    pub fn attach_app_handle(&self, app: AppHandle) {
        *self.app.lock().unwrap_or_else(|p| p.into_inner()) = Some(app);
    }

    /// Register (or re-register) the configured global panic shortcut.
    pub fn register_panic_shortcut(&self, app: &AppHandle) {
        let binding = settings::load().live_dive.panic_shortcut;
        let trimmed = binding.trim();
        let mut slot = self.panic_shortcut.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(old) = slot.take() {
            let _ = app.global_shortcut().unregister(old);
        }
        if trimmed.is_empty() {
            return;
        }
        let accel = match crate::floating::accelerator(trimmed) {
            Ok(a) => a,
            Err(err) => {
                log::warn!("live dive panic shortcut '{trimmed}' is invalid: {err}");
                return;
            }
        };
        let shortcut = match accel.parse::<Shortcut>() {
            Ok(s) => s,
            Err(err) => {
                log::warn!("live dive panic shortcut '{accel}' could not be parsed: {err}");
                return;
            }
        };
        match app.global_shortcut().register(shortcut) {
            Ok(()) => {
                *slot = Some(shortcut);
                log::info!("registered Live Dive global panic shortcut: {trimmed} ({accel})");
            }
            Err(err) => {
                log::warn!("could not register Live Dive panic shortcut '{trimmed}': {err}");
            }
        }
    }

    /// True if `shortcut` matches the currently registered Live Dive panic shortcut.
    pub fn is_panic_shortcut(&self, shortcut: &Shortcut) -> bool {
        self.panic_shortcut
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            == Some(shortcut)
    }

    /// Lock-free immediate stop triggered from the global panic shortcut or HUD stop button.
    pub fn stop_from_panic(&self, app: &AppHandle, reason: &str) {
        self.stop_session_nonblocking(reason);
        crate::computer_overlay::clear(app);
        let snap = self.status_snapshot();
        let _ = app.emit(STATUS_EVENT, &snap);
    }

    // -------------------------------------------------------------- secrets

    fn resolve_api_key(&self, provider: LiveDiveProvider) -> Option<String> {
        if let Some(cached) = self
            .memory_keys
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&provider)
            .cloned()
        {
            if !cached.trim().is_empty() {
                return Some(cached);
            }
        }
        if let Ok(Some(bytes)) = self
            .secrets
            .get(LIVE_DIVE_KEYCHAIN_SERVICE, keychain_account(provider))
        {
            if let Ok(text) = String::from_utf8(bytes) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
        env_api_key(provider)
    }

    fn store_api_key(&self, provider: LiveDiveProvider, api_key: &str) {
        let trimmed = api_key.trim();
        let mut mem = self.memory_keys.lock().unwrap_or_else(|p| p.into_inner());
        if trimmed.is_empty() {
            mem.remove(&provider);
            let _ = self
                .secrets
                .delete(LIVE_DIVE_KEYCHAIN_SERVICE, keychain_account(provider));
        } else {
            mem.insert(provider, trimmed.to_string());
            if let Err(err) = self.secrets.set(
                LIVE_DIVE_KEYCHAIN_SERVICE,
                keychain_account(provider),
                trimmed.as_bytes(),
            ) {
                log::warn!(
                    "could not persist Live Dive API key in OS keychain (kept in memory): {err}"
                );
            }
        }
    }

    fn persisted_to_wire(&self, persisted: &PersistedLiveDiveSettings) -> LiveDiveSettings {
        LiveDiveSettings {
            provider: persisted.provider,
            model: persisted.model.clone(),
            endpoint_url: persisted.endpoint_url.clone(),
            default_mode: persisted.default_mode,
            default_scope: persisted.default_scope,
            auto_show_hud_on_agent_use: persisted.auto_show_hud_on_agent_use,
            panic_shortcut: persisted.panic_shortcut.clone(),
            has_api_key: self.resolve_api_key(persisted.provider).is_some(),
        }
    }

    /// Load current Live Dive settings (with computed `hasApiKey`).
    /// Call off the main thread because it may read the OS keychain.
    pub fn load_settings(&self) -> LiveDiveSettings {
        let persisted = settings::load().live_dive;
        self.persisted_to_wire(&persisted)
    }

    /// Apply a partial settings update, saving non-secret fields to `settings.json`
    /// and routing `apiKey` exclusively through the OS keychain / memory store.
    pub fn update_settings(
        &self,
        patch: LiveDiveSettingsPatch,
        app: Option<&AppHandle>,
    ) -> Result<LiveDiveSettings, String> {
        let mut all = settings::load();
        let previous_shortcut = all.live_dive.panic_shortcut.clone();

        if let Some(provider) = patch.provider {
            let provider_changed = all.live_dive.provider != provider;
            all.live_dive.provider = provider;
            if provider_changed && patch.model.is_none() {
                all.live_dive.model = provider.default_model().to_string();
            }
        }
        if let Some(model) = patch.model {
            let trimmed = model.trim();
            if !trimmed.is_empty() {
                all.live_dive.model = trimmed.to_string();
            }
        }
        if let Some(endpoint_url) = patch.endpoint_url {
            all.live_dive.endpoint_url = endpoint_url;
        }
        if let Some(mode) = patch.default_mode {
            all.live_dive.default_mode = mode;
        }
        if let Some(scope) = patch.default_scope {
            all.live_dive.default_scope = scope;
        }
        if let Some(auto_show) = patch.auto_show_hud_on_agent_use {
            all.live_dive.auto_show_hud_on_agent_use = auto_show;
        }
        if let Some(shortcut) = patch.panic_shortcut {
            let trimmed = shortcut.trim().to_lowercase();
            if !trimmed.is_empty() {
                crate::floating::accelerator(&trimmed)?;
            }
            all.live_dive.panic_shortcut = trimmed;
        }

        // Store or clear API key ONLY in keychain / memory store, NEVER in settings.json.
        if let Some(api_key) = patch.api_key {
            self.store_api_key(all.live_dive.provider, &api_key);
        }

        settings::save(&all).map_err(|err| format!("failed to save Live Dive settings: {err:#}"))?;

        if all.live_dive.panic_shortcut != previous_shortcut {
            if let Some(app_handle) = app {
                self.register_panic_shortcut(app_handle);
            }
        }

        // Reflect non-running defaults in status snapshot.
        {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            if !st.running {
                st.provider = all.live_dive.provider;
                st.mode = all.live_dive.default_mode;
                st.scope = all.live_dive.default_scope;
            }
        }

        Ok(self.persisted_to_wire(&all.live_dive))
    }

    // -------------------------------------------------------------- status

    pub fn status_snapshot(&self) -> LiveDiveStatus {
        let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(app) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
            st.hud_visible = app
                .get_webview_window(crate::computer_hud::LABEL)
                .is_some_and(|w| w.is_visible().unwrap_or(false));
        }
        st
    }

    fn emit_status(&self, status: &LiveDiveStatus) {
        if let Some(app) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
            let _ = app.emit(STATUS_EVENT, status);
        }
    }

    fn sync_hud_from_status(&self, status: &LiveDiveStatus, status_message: Option<String>) {
        let Some(app) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() else {
            return;
        };
        let mut next = crate::computer_hud::global_state().snapshot();
        next.state = to_hud_activity(status.state);
        next.mode = to_hud_mode(status.mode);
        next.scope = to_hud_scope(status.scope);
        next.mic_active = status.mic_active;
        if status.active_app.is_some() {
            next.active_app = status.active_app.clone();
        }
        if status_message.is_some() {
            next.status_message = status_message;
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = crate::computer_hud::update_status(&handle, next);
        });
    }

    pub fn note_hud_mode_changed(&self, mode: HudExecutionMode) {
        let live_mode = from_hud_mode(mode);
        let snap = {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.mode = live_mode;
            st.clone()
        };
        self.emit_status(&snap);
    }

    pub fn note_hud_scope_changed(&self, scope: HudCaptureScope) {
        let live_scope = from_hud_scope(scope);
        let snap = {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.scope = live_scope;
            st.clone()
        };
        if let Some(cmd_tx) = self
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|a| a.cmd_tx.clone())
        {
            let _ = cmd_tx.send(LiveLoopCommand::SetScope(live_scope));
        }
        self.emit_status(&snap);
    }

    // ------------------------------------------------------------ lifecycle

    /// Start a Live Dive session with the saved settings plus optional overrides.
    pub async fn start(&self, options: Option<LiveDiveStartOptions>) -> Result<LiveDiveStatus, String> {
        let opts = options.unwrap_or_default();

        // Cleanly stop any prior session before launching a fresh one.
        if self.active.lock().unwrap_or_else(|p| p.into_inner()).is_some() {
            let _ = self.stop(Some("Restarting Live Dive session".into())).await;
        }

        let persisted = settings::load().live_dive;
        let provider = opts.provider.unwrap_or(persisted.provider);
        let model = opts
            .model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| {
                if opts.provider.is_some_and(|p| p != persisted.provider) {
                    provider.default_model().to_string()
                } else if persisted.model.trim().is_empty() {
                    provider.default_model().to_string()
                } else {
                    persisted.model.clone()
                }
            });
        let mode = opts.mode.unwrap_or(persisted.default_mode);
        let scope = opts.scope.unwrap_or(persisted.default_scope);
        let open_hud = opts.open_hud.unwrap_or(true);
        let endpoint_url = persisted.endpoint_url.clone();

        let api_key = self.resolve_api_key(provider);

        let rt_provider = to_realtime_provider(provider);
        let mut config = RealtimeConfig::for_provider(rt_provider);
        config.model = model;
        config.api_key = api_key;
        config.endpoint_url = endpoint_url;

        // Reset killswitch and configure ComputerService execution mode.
        self.computer.reset_killswitch();
        self.computer.set_execution_mode(to_policy_mode(mode));
        {
            let computer = Arc::clone(&self.computer);
            let policy_mode = to_policy_mode(mode);
            let _ = tokio::task::spawn_blocking(move || computer.set_provider_mode(policy_mode, true))
                .await;
        }

        // Show capture-excluded HUD + overlay unless caller opted out.
        if open_hud {
            if let Some(app) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let _ = crate::computer_hud::show(&handle);
                    let _ = crate::computer_overlay::show(&handle);
                });
            }
        }

        let backend = (self.backend_factory)(rt_provider);
        let frames = Arc::new(FrameRingBuffer::with_defaults());
        let executor = Arc::new(LiveDiveActionExecutor::new(
            Arc::clone(&self.computer),
            Arc::clone(&self.status),
            Arc::clone(&self.app),
        ));
        let mut session = LiveComputerSession::new(backend, frames, executor, VadConfig::default());

        // Connect before claiming running=true so invalid credentials / unreachable
        // endpoints surface an immediate error in status.
        if let Err(err) = session.connect(&config).await {
            let msg = err.to_string();
            let failed_status = {
                let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
                st.running = false;
                st.state = LiveDiveState::Error;
                st.provider = provider;
                st.mode = mode;
                st.scope = scope;
                st.mic_active = false;
                st.last_error = Some(msg.clone());
                st.hud_visible = open_hud;
                st.clone()
            };
            self.emit_status(&failed_status);
            self.sync_hud_from_status(&failed_status, Some(msg.clone()));
            return Err(msg);
        }

        let session_id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let session_handle = session.handle();
        let (cmd_tx, cmd_rx) = tokio_mpsc::unbounded_channel::<LiveLoopCommand>();

        let started_status = {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.running = true;
            st.state = LiveDiveState::Watching;
            st.provider = provider;
            st.mode = mode;
            st.scope = scope;
            st.mic_active = false;
            st.last_error = None;
            st.frame_count = 0;
            st.hud_visible = open_hud;
            st.clone()
        };
        self.emit_status(&started_status);
        self.sync_hud_from_status(&started_status, Some(format!("Live Dive active ({})", provider.as_str())));

        if let Some(prompt) = opts
            .initial_prompt
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
        {
            let _ = cmd_tx.send(LiveLoopCommand::SendText(prompt));
        }

        let computer = Arc::clone(&self.computer);
        let status_arc = Arc::clone(&self.status);
        let app_arc = Arc::clone(&self.app);
        let active_arc = Arc::clone(&self.active);
        let mic_arc = Arc::clone(&self.mic);

        let task = tokio::spawn(async move {
            run_supervised_session(
                session_id,
                session,
                cmd_rx,
                computer,
                status_arc,
                app_arc,
                active_arc,
                mic_arc,
                scope,
            )
            .await;
        });

        *self.active.lock().unwrap_or_else(|p| p.into_inner()) = Some(ActiveSession {
            session_id,
            handle: session_handle,
            cmd_tx,
            task,
        });

        Ok(self.status_snapshot())
    }

    fn stop_session_nonblocking(&self, reason: &str) {
        let taken = self.active.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(active) = taken {
            active.handle.abort();
            let _ = active.cmd_tx.send(LiveLoopCommand::Stop(reason.to_string()));
        }
        if let Some(mut mic) = self.mic.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = std::thread::Builder::new()
                .name("live-dive-mic-stop".into())
                .spawn(move || mic.stop());
        }
        let next_state = if self.computer.killswitch().is_aborted() {
            LiveDiveState::PausedTakeover
        } else {
            LiveDiveState::Idle
        };
        let snap = {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.running = false;
            st.mic_active = false;
            st.state = next_state;
            st.clone()
        };
        self.emit_status(&snap);
    }

    /// Gracefully stop the active Live Dive session, native stream, and mic capture.
    pub async fn stop(&self, reason: Option<String>) -> LiveDiveStatus {
        let stop_reason = reason
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| "Stopped by user".to_string());

        let taken = self.active.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(active) = taken {
            active.handle.abort();
            let _ = active.cmd_tx.send(LiveLoopCommand::Stop(stop_reason.clone()));
            let _ = tokio::time::timeout(Duration::from_secs(2), active.task).await;
        }

        let existing_mic = self.mic.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(mut mic) = existing_mic {
            let _ = tokio::task::spawn_blocking(move || mic.stop()).await;
        }

        let computer = Arc::clone(&self.computer);
        let _ = tokio::task::spawn_blocking(move || computer.stop_stream()).await;

        let next_state = if self.computer.killswitch().is_aborted() {
            LiveDiveState::PausedTakeover
        } else {
            LiveDiveState::Idle
        };
        let snap = {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.running = false;
            st.mic_active = false;
            st.state = next_state;
            st.clone()
        };
        if let Some(app) = self.app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                crate::computer_overlay::clear(&handle);
            });
        }
        self.emit_status(&snap);
        self.sync_hud_from_status(&snap, Some(stop_reason));
        self.status_snapshot()
    }

    /// Send a user text instruction to the active Live Dive session.
    pub async fn send_text(&self, text: String) -> Result<LiveDiveStatus, String> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err("Text command cannot be empty.".into());
        }
        let cmd_tx = self
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|a| a.cmd_tx.clone())
            .ok_or_else(|| "Live Dive session is not running. Start Live Dive first.".to_string())?;

        cmd_tx
            .send(LiveLoopCommand::SendText(trimmed.to_string()))
            .map_err(|_| "Live Dive session loop has ended.".to_string())?;

        let snap = {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.last_transcript = Some(trimmed.to_string());
            st.clone()
        };
        self.emit_status(&snap);
        Ok(self.status_snapshot())
    }

    /// Forward a quick command submitted from the Dive Bar HUD: sends to the
    /// running Live Dive session, or starts a new session with `text` as the
    /// initial prompt when idle.
    pub async fn handle_hud_command(
        &self,
        text: String,
        mode: HudExecutionMode,
        scope: HudCaptureScope,
    ) -> Result<LiveDiveStatus, String> {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return Err("Command text cannot be empty.".into());
        }
        let is_running = self.active.lock().unwrap_or_else(|p| p.into_inner()).is_some();
        if is_running {
            self.send_text(trimmed).await
        } else {
            self.start(Some(LiveDiveStartOptions {
                mode: Some(from_hud_mode(mode)),
                scope: Some(from_hud_scope(scope)),
                initial_prompt: Some(trimmed),
                open_hud: Some(true),
                ..Default::default()
            }))
            .await
        }
    }

    /// Toggle 16 kHz mono microphone streaming on or off. Gracefully falls back
    /// with a descriptive `lastError` when no microphone hardware is available.
    pub async fn set_mic(&self, active: bool) -> Result<LiveDiveStatus, String> {
        if !active {
            let existing_mic = self.mic.lock().unwrap_or_else(|p| p.into_inner()).take();
            if let Some(mut mic) = existing_mic {
                let _ = tokio::task::spawn_blocking(move || mic.stop()).await;
            }
            let snap = {
                let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
                st.mic_active = false;
                if st.running && st.state == LiveDiveState::Listening {
                    st.state = LiveDiveState::Watching;
                }
                st.clone()
            };
            self.emit_status(&snap);
            self.sync_hud_from_status(&snap, None);
            return Ok(self.status_snapshot());
        }

        let cmd_tx = self
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|a| a.cmd_tx.clone());

        if let Some(tx) = cmd_tx {
            if self.allow_mic_hardware.load(Ordering::Acquire) {
                let capture_res = tokio::task::spawn_blocking(move || start_mic_capture(tx))
                    .await
                    .map_err(|e| format!("microphone task failed: {e}"))?;
                match capture_res {
                    Ok(handle) => {
                        *self.mic.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
                    }
                    Err(err) => {
                        log::warn!("live dive microphone unavailable, continuing without mic: {err}");
                        let snap = {
                            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
                            st.mic_active = false;
                            st.last_error = Some(err.clone());
                            st.clone()
                        };
                        self.emit_status(&snap);
                        self.sync_hud_from_status(&snap, Some(err));
                        return Ok(self.status_snapshot());
                    }
                }
            }
        }

        let snap = {
            let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
            st.mic_active = true;
            if st.running && matches!(st.state, LiveDiveState::Watching | LiveDiveState::Idle) {
                st.state = LiveDiveState::Listening;
            }
            st.clone()
        };
        self.emit_status(&snap);
        self.sync_hud_from_status(&snap, None);
        Ok(self.status_snapshot())
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_supervised_session(
    session_id: u64,
    mut session: LiveComputerSession,
    mut cmd_rx: tokio_mpsc::UnboundedReceiver<LiveLoopCommand>,
    computer: Arc<ComputerService>,
    status: Arc<Mutex<LiveDiveStatus>>,
    app: Arc<Mutex<Option<AppHandle>>>,
    active: Arc<Mutex<Option<ActiveSession>>>,
    mic: Arc<Mutex<Option<MicCaptureHandle>>>,
    initial_scope: LiveDiveCaptureScope,
) {
    let mut current_scope = initial_scope;
    let mut native_stream_supported = {
        let comp = Arc::clone(&computer);
        let scope_str = current_scope.as_str().to_string();
        tokio::task::spawn_blocking(move || comp.start_stream(json!({ "scope": scope_str })))
            .await
            .ok()
            .and_then(|r| r.ok())
            .is_some()
    };

    let mut last_seq: Option<u64> = None;
    let mut frame_tick = tokio::time::interval(Duration::from_millis(FRAME_POLL_NATIVE_MS));
    frame_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let emit = |st: &LiveDiveStatus| {
        if let Some(handle) = app.lock().unwrap_or_else(|p| p.into_inner()).clone() {
            let _ = handle.emit(STATUS_EVENT, st);
        }
    };

    let mut terminal_error: Option<String> = None;
    let mut ended_by_takeover = false;

    loop {
        if session.is_aborted() || computer.killswitch().is_aborted() {
            ended_by_takeover = true;
            break;
        }

        tokio::select! {
            biased;
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(LiveLoopCommand::SendText(text)) => {
                        if let Err(err) = session.send_user_text(&text).await {
                            terminal_error = Some(err.to_string());
                            break;
                        }
                    }
                    Some(LiveLoopCommand::PushAudio(pcm)) => {
                        if let Err(err) = session.push_mic_pcm16(&pcm, None).await {
                            log::debug!("push_mic_pcm16 error: {err}");
                        }
                    }
                    Some(LiveLoopCommand::SetScope(new_scope)) => {
                        if new_scope != current_scope {
                            current_scope = new_scope;
                            let comp = Arc::clone(&computer);
                            let scope_str = new_scope.as_str().to_string();
                            native_stream_supported = tokio::task::spawn_blocking(move || {
                                let _ = comp.stop_stream();
                                comp.start_stream(json!({ "scope": scope_str }))
                            })
                            .await
                            .ok()
                            .and_then(|r| r.ok())
                            .is_some();
                        }
                    }
                    Some(LiveLoopCommand::Stop(reason)) => {
                        log::debug!("live dive session stopping: {reason}");
                        let _ = session.abort().await;
                        break;
                    }
                    None => {
                        let _ = session.abort().await;
                        break;
                    }
                }
            }
            _ = frame_tick.tick() => {
                if native_stream_supported {
                    let comp = Arc::clone(&computer);
                    let after = last_seq;
                    match tokio::task::spawn_blocking(move || comp.latest_stream_frame(after)).await {
                        Ok(Ok(Some(frame))) => {
                            last_seq = Some(frame.seq);
                            let app_name = frame.app_name.clone();
                            match session.push_video_frame(frame).await {
                                Ok(outcome) if outcome.accepted => {
                                    let snap = {
                                        let mut st = status.lock().unwrap_or_else(|p| p.into_inner());
                                        st.frame_count = st.frame_count.saturating_add(1);
                                        if app_name.is_some() {
                                            st.active_app = app_name;
                                        }
                                        st.clone()
                                    };
                                    emit(&snap);
                                }
                                Ok(_) => {}
                                Err(err) => {
                                    log::debug!("push_video_frame error: {err}");
                                }
                            }
                        }
                        Ok(Ok(None)) => {}
                        Ok(Err(err)) if err.code == "unsupported_capability" => {
                            native_stream_supported = false;
                        }
                        Ok(Err(err)) => {
                            log::debug!("latest_stream_frame error: {err}");
                        }
                        Err(_) => {}
                    }
                }
            }
            step = session.step_once() => {
                match step {
                    Ok(Some(LiveSessionEvent::Realtime(RealtimeEvent::TranscriptDelta { text, .. }))) => {
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            let snap = {
                                let mut st = status.lock().unwrap_or_else(|p| p.into_inner());
                                st.last_transcript = Some(trimmed.to_string());
                                st.clone()
                            };
                            emit(&snap);
                        }
                    }
                    Ok(Some(LiveSessionEvent::Realtime(RealtimeEvent::Error { message, recoverable, .. }))) => {
                        let snap = {
                            let mut st = status.lock().unwrap_or_else(|p| p.into_inner());
                            st.last_error = Some(message.clone());
                            if !recoverable {
                                st.state = LiveDiveState::Error;
                            }
                            st.clone()
                        };
                        emit(&snap);
                        if !recoverable {
                            terminal_error = Some(message);
                            break;
                        }
                    }
                    Ok(Some(LiveSessionEvent::BargeInTriggered { .. })) => {
                        let snap = {
                            let mut st = status.lock().unwrap_or_else(|p| p.into_inner());
                            st.state = LiveDiveState::Listening;
                            st.clone()
                        };
                        emit(&snap);
                    }
                    Ok(Some(LiveSessionEvent::ToolExecuted { .. })) => {
                        if !computer.killswitch().is_halted() {
                            let snap = {
                                let mut st = status.lock().unwrap_or_else(|p| p.into_inner());
                                st.state = if st.mic_active {
                                    LiveDiveState::Listening
                                } else {
                                    LiveDiveState::Watching
                                };
                                st.clone()
                            };
                            emit(&snap);
                        }
                    }
                    Ok(Some(LiveSessionEvent::Aborted)) => {
                        ended_by_takeover = computer.killswitch().is_aborted();
                        break;
                    }
                    Ok(Some(LiveSessionEvent::Realtime(_))) => {}
                    Ok(None) => {
                        break;
                    }
                    Err(err) => {
                        terminal_error = Some(err.to_string());
                        break;
                    }
                }
            }
        }
    }

    let _ = session.disconnect().await;

    // Cleanup stream & mic capture.
    let existing_mic = mic.lock().unwrap_or_else(|p| p.into_inner()).take();
    if let Some(mut handle) = existing_mic {
        let _ = tokio::task::spawn_blocking(move || handle.stop()).await;
    }
    let comp_stop = Arc::clone(&computer);
    let _ = tokio::task::spawn_blocking(move || comp_stop.stop_stream()).await;

    // Clear active slot only if this exact session is still registered.
    {
        let mut active_guard = active.lock().unwrap_or_else(|p| p.into_inner());
        if active_guard
            .as_ref()
            .is_some_and(|a| a.session_id == session_id)
        {
            let _ = active_guard.take();
        }
    }

    let final_snap = {
        let mut st = status.lock().unwrap_or_else(|p| p.into_inner());
        st.running = false;
        st.mic_active = false;
        if let Some(err) = terminal_error {
            st.state = LiveDiveState::Error;
            st.last_error = Some(err);
        } else if ended_by_takeover || computer.killswitch().is_aborted() {
            st.state = LiveDiveState::PausedTakeover;
        } else {
            st.state = LiveDiveState::Idle;
        }
        st.clone()
    };
    emit(&final_snap);
}

// ------------------------------------------------------------ Tauri commands

#[tauri::command]
pub async fn live_dive_settings(
    state: tauri::State<'_, crate::AppState>,
) -> Result<LiveDiveSettings, String> {
    let controller = Arc::clone(&state.live_dive);
    tokio::task::spawn_blocking(move || controller.load_settings())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn live_dive_update_settings(
    app: AppHandle,
    state: tauri::State<'_, crate::AppState>,
    patch: LiveDiveSettingsPatch,
) -> Result<LiveDiveSettings, String> {
    let controller = Arc::clone(&state.live_dive);
    tokio::task::spawn_blocking(move || controller.update_settings(patch, Some(&app)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn live_dive_start(
    state: tauri::State<'_, crate::AppState>,
    options: Option<LiveDiveStartOptions>,
) -> Result<LiveDiveStatus, String> {
    state.live_dive.start(options).await
}

#[tauri::command]
pub async fn live_dive_stop(
    state: tauri::State<'_, crate::AppState>,
    reason: Option<String>,
) -> Result<LiveDiveStatus, String> {
    Ok(state.live_dive.stop(reason).await)
}

#[tauri::command]
pub async fn live_dive_status(
    state: tauri::State<'_, crate::AppState>,
) -> Result<LiveDiveStatus, String> {
    Ok(state.live_dive.status_snapshot())
}

#[tauri::command]
pub async fn live_dive_send_text(
    state: tauri::State<'_, crate::AppState>,
    text: String,
) -> Result<LiveDiveStatus, String> {
    state.live_dive.send_text(text).await
}

#[tauri::command]
pub async fn live_dive_set_mic(
    state: tauri::State<'_, crate::AppState>,
    active: bool,
) -> Result<LiveDiveStatus, String> {
    state.live_dive.set_mic(active).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use tokio::sync::Notify;

    use crate::computer::realtime::{RealtimeError, TranscriptRole};
    use crate::computer::{ActionMethod, ComputerError, ComputerProvider};
    use crate::keychain::testing::MemorySecrets;

    struct RecordingProvider {
        calls: Arc<Mutex<Vec<(String, Value)>>>,
        stream_started: Arc<AtomicBool>,
        abort_called: Arc<AtomicBool>,
    }

    impl RecordingProvider {
        fn new() -> (Self, Arc<Mutex<Vec<(String, Value)>>>, Arc<AtomicBool>, Arc<AtomicBool>) {
            let calls = Arc::new(Mutex::new(Vec::new()));
            let stream_started = Arc::new(AtomicBool::new(false));
            let abort_called = Arc::new(AtomicBool::new(false));
            (
                Self {
                    calls: Arc::clone(&calls),
                    stream_started: Arc::clone(&stream_started),
                    abort_called: Arc::clone(&abort_called),
                },
                calls,
                stream_started,
                abort_called,
            )
        }
    }

    impl ComputerProvider for RecordingProvider {
        fn capabilities(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "supports": { "safety": {} } }))
        }
        fn list_apps(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "apps": [{ "name": "Safari" }] }))
        }
        fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(json!({ "windows": [] }))
        }
        fn snapshot(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(json!({ "app": { "name": "Safari" }, "elements": [] }))
        }
        fn action(&mut self, method: ActionMethod, params: Value) -> Result<Value, ComputerError> {
            self.calls.lock().unwrap().push((method.wire().into(), params));
            Ok(json!({
                "action": { "path": "accessibility", "verification": { "state": "verified" } }
            }))
        }
        fn start_stream(&mut self, _params: Value) -> Result<Value, ComputerError> {
            self.stream_started.store(true, Ordering::SeqCst);
            Ok(json!({ "running": true }))
        }
        fn stop_stream(&mut self) -> Result<Value, ComputerError> {
            self.stream_started.store(false, Ordering::SeqCst);
            Ok(json!({ "running": false }))
        }
        fn latest_frame(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(json!({ "available": false, "streamRunning": true }))
        }
        fn abort_provider(&mut self, _params: Value) -> Result<Value, ComputerError> {
            self.abort_called.store(true, Ordering::SeqCst);
            Ok(json!({ "aborted": true }))
        }
        fn set_mode(&mut self, params: Value) -> Result<Value, ComputerError> {
            self.calls.lock().unwrap().push(("setMode".into(), params));
            Ok(json!({ "mode": "drive" }))
        }
        fn stream_status(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "running": self.stream_started.load(Ordering::SeqCst) }))
        }
        fn shutdown(&mut self) {}
    }

    #[derive(Default)]
    struct MockRealtimeState {
        connected_models: Vec<String>,
        sent_texts: Vec<String>,
        tool_results: Vec<(String, String, Value)>,
        incoming: VecDeque<RealtimeEvent>,
        disconnected: bool,
    }

    struct MockRealtimeBackend {
        kind: RealtimeProviderKind,
        state: Arc<Mutex<MockRealtimeState>>,
        wake: Arc<Notify>,
    }

    impl RealtimeMultimodalBackend for MockRealtimeBackend {
        fn provider_kind(&self) -> RealtimeProviderKind {
            self.kind
        }
        fn connect<'a>(&'a mut self, config: &'a RealtimeConfig) -> BoxFuture<'a, Result<(), RealtimeError>> {
            let model = config.model.clone();
            Box::pin(async move {
                self.state.lock().unwrap().connected_models.push(model);
                Ok(())
            })
        }
        fn send_audio_pcm16<'a>(&'a mut self, _pcm16_le: &'a [u8], _sample_rate_hz: u32) -> BoxFuture<'a, Result<(), RealtimeError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_video_frame<'a>(&'a mut self, _frame: &'a crate::computer::stream::CapturedFrame) -> BoxFuture<'a, Result<(), RealtimeError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_text<'a>(&'a mut self, text: &'a str) -> BoxFuture<'a, Result<(), RealtimeError>> {
            let owned = text.to_string();
            Box::pin(async move {
                self.state.lock().unwrap().sent_texts.push(owned);
                Ok(())
            })
        }
        fn send_tool_result<'a>(&'a mut self, call_id: &'a str, name: &'a str, result: Value) -> BoxFuture<'a, Result<(), RealtimeError>> {
            let cid = call_id.to_string();
            let nm = name.to_string();
            Box::pin(async move {
                self.state.lock().unwrap().tool_results.push((cid, nm, result));
                Ok(())
            })
        }
        fn interrupt_barge_in(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
            Box::pin(async { Ok(()) })
        }
        fn next_event(&mut self) -> BoxFuture<'_, Result<Option<RealtimeEvent>, RealtimeError>> {
            Box::pin(async move {
                loop {
                    if let Some(ev) = self.state.lock().unwrap().incoming.pop_front() {
                        return Ok(Some(ev));
                    }
                    self.wake.notified().await;
                }
            })
        }
        fn disconnect(&mut self) -> BoxFuture<'_, Result<(), RealtimeError>> {
            Box::pin(async move {
                self.state.lock().unwrap().disconnected = true;
                Ok(())
            })
        }
    }

    #[test]
    fn wire_contract_json_shapes_match_exact_frontend_contract() {
        let settings = LiveDiveSettings {
            provider: LiveDiveProvider::OpenaiRealtime,
            model: "gpt-4o-realtime-preview".into(),
            endpoint_url: None,
            default_mode: LiveDiveExecutionMode::DryRun,
            default_scope: LiveDiveCaptureScope::FullDisplay,
            auto_show_hud_on_agent_use: true,
            panic_shortcut: "mod+shift+escape".into(),
            has_api_key: true,
        };
        let j = serde_json::to_value(&settings).unwrap();
        assert_eq!(j["provider"], "openaiRealtime");
        assert_eq!(j["model"], "gpt-4o-realtime-preview");
        assert_eq!(j["defaultMode"], "dryRun");
        assert_eq!(j["defaultScope"], "fullDisplay");
        assert_eq!(j["autoShowHudOnAgentUse"], true);
        assert_eq!(j["panicShortcut"], "mod+shift+escape");
        assert_eq!(j["hasApiKey"], true);

        let status = LiveDiveStatus {
            running: true,
            state: LiveDiveState::PausedTakeover,
            provider: LiveDiveProvider::GeminiLive,
            mode: LiveDiveExecutionMode::Drive,
            scope: LiveDiveCaptureScope::ActiveWindow,
            mic_active: true,
            active_app: Some("Safari".into()),
            last_transcript: Some("Clicking submit".into()),
            last_error: None,
            frame_count: 12,
            hud_visible: true,
        };
        let sj = serde_json::to_value(&status).unwrap();
        assert_eq!(sj["running"], true);
        assert_eq!(sj["state"], "paused_takeover");
        assert_eq!(sj["provider"], "geminiLive");
        assert_eq!(sj["mode"], "drive");
        assert_eq!(sj["scope"], "activeWindow");
        assert_eq!(sj["micActive"], true);
        assert_eq!(sj["activeApp"], "Safari");
        assert_eq!(sj["lastTranscript"], "Clicking submit");
        assert_eq!(sj["frameCount"], 12);
        assert_eq!(sj["hudVisible"], true);

        assert_eq!(serde_json::to_value(LiveDiveState::AwaitingConfirm).unwrap(), "awaiting_confirm");
        assert_eq!(serde_json::to_value(LiveDiveProvider::LocalOllama).unwrap(), "localOllama");
    }

    #[test]
    fn settings_update_never_writes_plaintext_api_key_to_settings_json() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let (provider, _, _, _) = RecordingProvider::new();
        let computer = Arc::new(ComputerService::with_test_provider(
            Box::new(provider),
            dir.path().to_path_buf(),
        ));
        let secrets = Arc::new(MemorySecrets::default());
        let controller = LiveDiveController::with_dependencies(
            computer,
            secrets.clone(),
            Arc::new(build_backend),
            false,
        );

        let updated = controller
            .update_settings(
                LiveDiveSettingsPatch {
                    provider: Some(LiveDiveProvider::OpenaiRealtime),
                    model: Some("gpt-4o-realtime-preview".into()),
                    endpoint_url: Some(Some("wss://api.openai.com/v1/realtime".into())),
                    default_mode: Some(LiveDiveExecutionMode::Drive),
                    default_scope: Some(LiveDiveCaptureScope::FullDisplay),
                    auto_show_hud_on_agent_use: Some(false),
                    panic_shortcut: Some("mod+shift+escape".into()),
                    api_key: Some("sk-super-secret-live-dive-key-123".into()),
                },
                None,
            )
            .unwrap();

        assert_eq!(updated.provider, LiveDiveProvider::OpenaiRealtime);
        assert_eq!(updated.default_mode, LiveDiveExecutionMode::Drive);
        assert_eq!(updated.default_scope, LiveDiveCaptureScope::FullDisplay);
        assert!(!updated.auto_show_hud_on_agent_use);
        assert!(updated.has_api_key);

        // Keychain received the secret, and settings.json MUST NOT contain it.
        assert_eq!(
            secrets.stored(LIVE_DIVE_KEYCHAIN_SERVICE, "openai-realtime").as_deref(),
            Some(b"sk-super-secret-live-dive-key-123".as_slice())
        );
        let raw_settings = std::fs::read_to_string(crate::store::root().unwrap().join("settings.json")).unwrap();
        assert!(
            !raw_settings.contains("sk-super-secret-live-dive-key-123"),
            "API key leaked into settings.json: {raw_settings}"
        );
    }

    #[tokio::test]
    async fn live_controller_lifecycle_dispatches_text_tools_mic_and_stop() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let (provider, calls, stream_started, _abort_called) = RecordingProvider::new();
        let computer = Arc::new(ComputerService::with_test_provider(
            Box::new(provider),
            dir.path().to_path_buf(),
        ));
        let secrets = Arc::new(MemorySecrets::default());
        let mock_state = Arc::new(Mutex::new(MockRealtimeState::default()));
        let wake = Arc::new(Notify::new());

        let factory_state = Arc::clone(&mock_state);
        let factory_wake = Arc::clone(&wake);
        let factory: BackendFactory = Arc::new(move |kind| {
            Box::new(MockRealtimeBackend {
                kind,
                state: Arc::clone(&factory_state),
                wake: Arc::clone(&factory_wake),
            })
        });

        let controller = LiveDiveController::with_dependencies(
            Arc::clone(&computer),
            secrets,
            factory,
            false,
        );

        let started = controller
            .start(Some(LiveDiveStartOptions {
                provider: Some(LiveDiveProvider::LocalOllama),
                model: Some("qwen2.5vl:7b".into()),
                mode: Some(LiveDiveExecutionMode::Drive),
                scope: Some(LiveDiveCaptureScope::ActiveWindow),
                initial_prompt: Some("Watch Safari".into()),
                open_hud: Some(false),
            }))
            .await
            .unwrap();
        assert!(started.running);
        assert_eq!(started.state, LiveDiveState::Watching);
        assert_eq!(started.provider, LiveDiveProvider::LocalOllama);
        assert_eq!(computer.execution_mode(), ComputerExecutionMode::Drive);

        // Send follow-up text and toggle mic.
        let after_text = controller.send_text("Click button 2".into()).await.unwrap();
        assert_eq!(after_text.last_transcript.as_deref(), Some("Click button 2"));

        let after_mic = controller.set_mic(true).await.unwrap();
        assert!(after_mic.mic_active);
        assert_eq!(after_mic.state, LiveDiveState::Listening);

        // Inject a model tool call and transcript event.
        {
            let mut st = mock_state.lock().unwrap();
            st.incoming.push_back(RealtimeEvent::ToolCall {
                call_id: "tc-1".into(),
                name: "click".into(),
                args: json!({ "app": "Safari", "element_index": 2 }),
            });
            st.incoming.push_back(RealtimeEvent::TranscriptDelta {
                text: "Clicked element 2".into(),
                is_final: true,
                role: TranscriptRole::Assistant,
            });
        }
        wake.notify_waiters();

        // Wait briefly for the supervised loop to dispatch the tool and return its result.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            if !mock_state.lock().unwrap().tool_results.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mock_state.lock().unwrap().tool_results.len(), 1);
        assert_eq!(mock_state.lock().unwrap().tool_results[0].0, "tc-1");
        assert_eq!(mock_state.lock().unwrap().tool_results[0].2["ok"], true);
        assert!(calls.lock().unwrap().iter().any(|(m, _)| m == "click"));

        // Stop cleanly.
        let stopped = controller.stop(Some("Test finished".into())).await;
        assert!(!stopped.running);
        assert!(!stopped.mic_active);
        assert_eq!(stopped.state, LiveDiveState::Idle);
        assert!(!stream_started.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn action_executor_dispatches_click_type_scroll_annotate_hotkey_and_delegate() {
        let dir = tempfile::tempdir().unwrap();
        let (provider, calls, _, _) = RecordingProvider::new();
        let computer = Arc::new(ComputerService::with_test_provider(
            Box::new(provider),
            dir.path().to_path_buf(),
        ));
        let status = Arc::new(Mutex::new(LiveDiveStatus {
            active_app: Some("Safari".into()),
            ..LiveDiveStatus::default()
        }));
        let executor = LiveDiveActionExecutor::new(
            Arc::clone(&computer),
            status,
            Arc::new(Mutex::new(None)),
        );

        let click_res = executor
            .execute(ComputerActionRequest::Click {
                x: Some(120.0),
                y: Some(240.0),
                button: Some("left".into()),
                click_count: Some(1),
                element_index: None,
                app: None,
                reason: Some("Open menu".into()),
            })
            .await;
        assert!(click_res.ok, "{click_res:?}");

        let type_res = executor
            .execute(ComputerActionRequest::TypeText {
                text: "hello".into(),
                submit: true,
                element_index: None,
                app: None,
                reason: None,
            })
            .await;
        assert!(type_res.ok, "{type_res:?}");

        let scroll_res = executor
            .execute(ComputerActionRequest::Scroll {
                delta_x: 0.0,
                delta_y: 300.0,
                x: Some(100.0),
                y: Some(100.0),
                app: None,
            })
            .await;
        assert!(scroll_res.ok, "{scroll_res:?}");

        let ann_res = executor
            .execute(ComputerActionRequest::Annotate {
                kind: "highlight".into(),
                x: Some(10.0),
                y: Some(20.0),
                width: Some(80.0),
                height: Some(30.0),
                label: Some("Look here".into()),
                ttl_ms: Some(3000),
            })
            .await;
        assert!(ann_res.ok, "{ann_res:?}");
        assert_eq!(computer.latest_annotations().len(), 1);

        let hk_res = executor
            .execute(ComputerActionRequest::Custom {
                name: "hotkey".into(),
                args: json!({ "key": "CmdOrCtrl+K" }),
            })
            .await;
        assert!(hk_res.ok, "{hk_res:?}");

        let del_res = executor
            .execute(ComputerActionRequest::DelegateToSession {
                session_id: Some("sess-1".into()),
                task: "Fix checkout button alignment".into(),
                repro_summary: Some("Button clipped at 1280px".into()),
                attach_latest_frame: true,
                ax_context: Some("AXButton Checkout".into()),
                latest_frame_seq: Some(4),
            })
            .await;
        assert!(del_res.ok, "{del_res:?}");
        assert_eq!(del_res.output["delegated"], true);

        let recorded_methods: Vec<String> = calls.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert_eq!(recorded_methods, vec!["click", "typeText", "pressKey", "scroll", "hotkey"]);
    }

    #[tokio::test]
    async fn ask_confirm_waits_for_privileged_ui_resolution_and_killswitch_aborts_live_session() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let (provider, _, _, abort_called) = RecordingProvider::new();
        let computer = Arc::new(ComputerService::with_test_provider(
            Box::new(provider),
            dir.path().to_path_buf(),
        ));
        let status = Arc::new(Mutex::new(LiveDiveStatus::default()));
        let executor = Arc::new(LiveDiveActionExecutor::new(
            Arc::clone(&computer),
            Arc::clone(&status),
            Arc::new(Mutex::new(None)),
        ));

        // 1. `ask_confirm` pauses until privileged UI resolves it.
        let exec_clone = Arc::clone(&executor);
        let confirm_task = tokio::spawn(async move {
            exec_clone
                .execute(ComputerActionRequest::AskConfirm {
                    action_summary: "Delete archive.zip".into(),
                    risk_reason: "Permanent file deletion".into(),
                    target_app: Some("Finder".into()),
                })
                .await
        });

        let confirm_id = loop {
            let pending = computer.pending_confirmations();
            if let Some(first) = pending.first() {
                break first.confirm_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert_eq!(status.lock().unwrap().state, LiveDiveState::AwaitingConfirm);

        computer
            .resolve_confirmation_from_privileged_ui(&confirm_id, true)
            .unwrap();
        let res = confirm_task.await.unwrap();
        assert!(res.ok);
        assert_eq!(res.output["approved"], true);

        // 2. Physical user takeover immediately aborts an active Live Dive session and forwards abort to provider.
        let secrets = Arc::new(MemorySecrets::default());
        let mock_state = Arc::new(Mutex::new(MockRealtimeState::default()));
        let wake = Arc::new(Notify::new());
        let f_state = Arc::clone(&mock_state);
        let f_wake = Arc::clone(&wake);
        let controller = LiveDiveController::with_dependencies(
            Arc::clone(&computer),
            secrets,
            Arc::new(move |kind| {
                Box::new(MockRealtimeBackend {
                    kind,
                    state: Arc::clone(&f_state),
                    wake: Arc::clone(&f_wake),
                })
            }),
            false,
        );
        controller
            .start(Some(LiveDiveStartOptions {
                provider: Some(LiveDiveProvider::LocalOllama),
                open_hud: Some(false),
                ..Default::default()
            }))
            .await
            .unwrap();

        computer.trigger_user_takeover("Physical mouse moved 42pt");
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if !controller.status_snapshot().running && abort_called.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let after_takeover = controller.status_snapshot();
        assert!(!after_takeover.running);
        assert_eq!(after_takeover.state, LiveDiveState::PausedTakeover);
        assert!(abort_called.load(Ordering::SeqCst));
    }
}
