//! Live preview of a page for the browser pane: `Page.startScreencast`
//! frames streamed as Tauri events, with navigation and loading events keeping
//! the page's url, title and history state current while the stream runs.
//!
//! The preview is also driven: the reader's clicks, scrolls and keys reach
//! the page as `Input.*` commands over the same DevTools connection, so the
//! reader and the agent work in the one page. The view also sets the page's
//! viewport and device pixel ratio before starting the stream, so initial
//! frames match the pane without a stale 800×600 flash.
//!
//! On HiDPI displays (`deviceScaleFactor > 1`), Chromium's headless
//! `Page.startScreencast` captures at 1× DIP (`view_size`) rather than
//! `view_size * dpr`. While scrolling/animating, screencast frames keep motion
//! responsive; once the page settles (`HIDPI_REFRESH_DELAY`), a single
//! `Page.captureScreenshot({ fromSurface: true })` delivers a true native-DPR
//! frame with crisp text and 1px hairlines.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

use super::cdp::{connect_target_id, list_page_targets, resolve_target_id, PageConnection};
use super::{BrowserError, BrowserResult, BrowserRuntime, CONSOLE_ENTRY_EVENT, FRAME_EVENT, PAGE_STATE_EVENT, SCREENCAST_STATE_EVENT};

/// Ceiling on screencast frame dimensions in device pixels, aligned with the
/// frontend's `MAX_FRAME_SIDE` on both axes.
const MAX_WIDTH: u32 = 3840;
const MAX_HEIGHT: u32 = 3840;
const DEFAULT_JPEG_QUALITY: u8 = 94;
const HIDPI_REFRESH_DELAY: Duration = Duration::from_millis(120);
const LIVE_CALL_TIMEOUT: Duration = Duration::from_secs(15);
const NETWORK_REQUEST_CAP: usize = 512;
const NETWORK_REQUEST_EVICT_BATCH: usize = 128;
const RECONNECT_BACKOFFS: [Duration; 2] = [Duration::from_millis(300), Duration::from_millis(800)];

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScreencastViewport {
    pub width: u32,
    pub height: u32,
    pub device_scale_factor: f64,
    #[serde(default)]
    pub mobile: bool,
    #[serde(default)]
    pub screen_width: Option<u32>,
    #[serde(default)]
    pub screen_height: Option<u32>,
}

impl ScreencastViewport {
    pub fn to_cdp_params(&self) -> Value {
        let width = self.width.max(1);
        let height = self.height.max(1);
        let dpr = if self.device_scale_factor.is_finite() && self.device_scale_factor > 0.0 {
            self.device_scale_factor.clamp(0.5, 4.0)
        } else {
            1.0
        };
        let screen_width = self.screen_width.unwrap_or(width).max(1);
        let screen_height = self.screen_height.unwrap_or(height).max(1);
        json!({
            "width": width,
            "height": height,
            "deviceScaleFactor": dpr,
            "mobile": self.mobile,
            "screenWidth": screen_width,
            "screenHeight": screen_height,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScreencastConfig {
    pub viewport: Option<ScreencastViewport>,
    pub format: String,
    pub quality: u8,
}

impl Default for ScreencastConfig {
    fn default() -> Self {
        Self { viewport: None, format: "png".into(), quality: DEFAULT_JPEG_QUALITY }
    }
}

impl ScreencastConfig {
    pub fn new(viewport: Option<ScreencastViewport>, format: Option<String>, quality: Option<u8>) -> Self {
        let format = match format.as_deref().map(str::trim) {
            Some(f) if f.eq_ignore_ascii_case("jpeg") || f.eq_ignore_ascii_case("jpg") => "jpeg".into(),
            _ => "png".into(),
        };
        let quality = quality.unwrap_or(DEFAULT_JPEG_QUALITY).clamp(1, 100);
        Self { viewport, format, quality }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FramePayload {
    pub page_id: String,
    /// Base64 PNG or JPEG.
    pub data: String,
    pub format: String,
    pub width: f64,
    pub height: f64,
    pub page_scale_factor: f64,
    pub offset_top: f64,
    pub scroll_offset_x: f64,
    pub scroll_offset_y: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StatePayload {
    pub page_id: String,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PageStatePayload {
    pub page_id: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleEntryPayload {
    pub page_id: String,
    pub kind: &'static str,
    pub level: &'static str,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_text: Option<String>,
    pub timestamp: u64,
}

/// The DevTools commands a browser view may send to its page: the reader's
/// input, and the viewport / emulation settings the view shows it at.
pub const VIEW_METHODS: [&str; 10] = [
    "Input.dispatchMouseEvent",
    "Input.dispatchKeyEvent",
    "Input.insertText",
    "Emulation.setDeviceMetricsOverride",
    "Emulation.clearDeviceMetricsOverride",
    "Emulation.setTouchEmulationEnabled",
    "Emulation.setFocusEmulationEnabled",
    "Emulation.setEmulatedMedia",
    "Network.emulateNetworkConditions",
    "Emulation.setCPUThrottlingRate",
];

enum StreamCommand {
    Input(Vec<(String, Value)>),
    Reconfigure(ScreencastConfig),
    Call {
        method: String,
        params: Value,
        reply: oneshot::Sender<Result<Value, String>>,
    },
}

#[derive(Default)]
pub struct Screencasts {
    /// Each live page's stream, by the generation that started it: a stream
    /// still winding down after a stop must not clear the entries of the one
    /// started after it, nor announce that the page's stream ended.
    stops: Mutex<HashMap<String, (u64, watch::Sender<bool>)>>,
    /// The reader's input and control commands for each live page.
    inputs: Mutex<HashMap<String, (u64, mpsc::UnboundedSender<StreamCommand>)>>,
    generations: AtomicU64,
    /// Frames delivered per page, for diagnostics and the live test.
    frames: Mutex<HashMap<String, u64>>,
}

impl Screencasts {
    pub fn is_live(&self, page_id: &str) -> bool {
        self.stops.lock().unwrap_or_else(|e| e.into_inner()).contains_key(page_id)
    }

    pub fn frame_count(&self, page_id: &str) -> u64 {
        self.frames.lock().unwrap_or_else(|e| e.into_inner()).get(page_id).copied().unwrap_or(0)
    }

    /// Send a view's input to a live page, in order. Only `VIEW_METHODS`
    /// pass; the page must be streaming (the reader is looking at it).
    pub fn input(&self, page_id: &str, events: Vec<(String, Value)>) -> BrowserResult<()> {
        if let Some((method, _)) = events.iter().find(|(method, _)| !VIEW_METHODS.contains(&method.as_str())) {
            return Err(BrowserError::new("browser_input_refused", format!("{method} is not a browser view command.")));
        }
        let sender = self.inputs.lock().unwrap_or_else(|e| e.into_inner()).get(page_id).map(|(_, sender)| sender.clone());
        let sender = sender.ok_or_else(|| BrowserError::new("browser_preview_not_live", "The page's preview is not live."))?;
        sender
            .send(StreamCommand::Input(events))
            .map_err(|_| BrowserError::new("browser_preview_not_live", "The page's preview has ended."))
    }

    /// Run a DevTools command directly over a live page's open CDP connection.
    pub async fn call_live(&self, page_id: &str, method: &str, params: Value) -> BrowserResult<Value> {
        let sender = self.inputs.lock().unwrap_or_else(|e| e.into_inner()).get(page_id).map(|(_, sender)| sender.clone());
        let sender = sender.ok_or_else(|| BrowserError::new("browser_preview_not_live", "The page's preview is not live."))?;
        let (reply_tx, reply_rx) = oneshot::channel();
        sender
            .send(StreamCommand::Call { method: method.to_string(), params, reply: reply_tx })
            .map_err(|_| BrowserError::new("browser_preview_not_live", "The page's preview has ended."))?;
        match tokio::time::timeout(LIVE_CALL_TIMEOUT, reply_rx).await {
            Ok(Ok(Ok(val))) => Ok(val),
            Ok(Ok(Err(e))) => Err(BrowserError::new("browser_error", e)),
            Ok(Err(_)) => Err(BrowserError::new("browser_preview_not_live", "The page's preview has ended.")),
            Err(_) => Err(BrowserError::new("browser_timeout", format!("DevTools {method} timed out."))),
        }
    }

    /// Evaluate a JS expression directly over a live page's open CDP connection.
    pub async fn eval_live(&self, page_id: &str, expression: &str) -> BrowserResult<Value> {
        let raw = self
            .call_live(page_id, "Runtime.evaluate", json!({ "expression": expression, "returnByValue": true }))
            .await?;
        let value = raw.get("result").and_then(|r| r.get("value")).cloned().unwrap_or(Value::Null);
        Ok(json!({ "result": value }))
    }

    fn count_frame(&self, page_id: &str) {
        *self.frames.lock().unwrap_or_else(|e| e.into_inner()).entry(page_id.to_string()).or_insert(0) += 1;
    }

    /// Start streaming a page with default settings (lossless PNG, no initial viewport override).
    pub fn start(&self, rt: Arc<BrowserRuntime>, page_id: &str) -> BrowserResult<()> {
        self.start_with(rt, page_id, ScreencastConfig::default())
    }

    /// Start streaming a page with an optional initial viewport and format/quality.
    /// If the page is already streaming, cleanly reconfigures it in place without dropping the stream.
    pub fn start_with(&self, rt: Arc<BrowserRuntime>, page_id: &str, config: ScreencastConfig) -> BrowserResult<()> {
        if self.is_live(page_id) {
            let sender = self.inputs.lock().unwrap_or_else(|e| e.into_inner()).get(page_id).map(|(_, sender)| sender.clone());
            if let Some(sender) = sender {
                if sender.send(StreamCommand::Reconfigure(config.clone())).is_ok() {
                    return Ok(());
                }
            }
        }
        let page = rt.pages.get(page_id).ok_or_else(|| BrowserError::new("browser_tab_not_found", format!("No browser page {page_id}.")))?;
        let target = rt.target(page)?;
        let (port, cdp_target_id) = resolve_target_id(&rt, &target)?;
        let (stop_tx, mut stop_rx) = watch::channel(false);
        let (input_tx, mut input_rx) = mpsc::unbounded_channel();
        let generation = self.generations.fetch_add(1, Ordering::Relaxed) + 1;
        if let Some((_, old_stop)) = self.stops.lock().unwrap_or_else(|e| e.into_inner()).insert(page_id.to_string(), (generation, stop_tx)) {
            let _ = old_stop.send(true);
        }
        self.inputs.lock().unwrap_or_else(|e| e.into_inner()).insert(page_id.to_string(), (generation, input_tx));
        let page_id = page_id.to_string();
        let owner = rt.clone();
        tauri::async_runtime::spawn(async move {
            let outcome = stream_with_reconnect(&owner, &page_id, port, &cdp_target_id, config, &mut stop_rx, &mut input_rx).await;
            if !owner.screencasts.retire(&page_id, generation) {
                // A newer stream has the page now; its state is the page's.
                return;
            }
            let payload = match outcome {
                Ok(()) => StatePayload { page_id: page_id.clone(), state: "ended", message: None },
                Err(message) => StatePayload { page_id: page_id.clone(), state: "error", message: Some(message) },
            };
            owner.emit(SCREENCAST_STATE_EVENT, payload);
        });
        Ok(())
    }

    pub fn stop(&self, page_id: &str) {
        let removed_gen = {
            let mut stops = self.stops.lock().unwrap_or_else(|e| e.into_inner());
            stops.remove(page_id).map(|(generation, stop)| {
                let _ = stop.send(true);
                generation
            })
        };
        if let Some(generation) = removed_gen {
            let mut inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
            if inputs.get(page_id).is_some_and(|(owner, _)| *owner == generation) {
                inputs.remove(page_id);
            }
        }
    }

    /// A stream's own clean-up: clears what it holds, unless a newer stream
    /// holds the page. Says whether the page is still this stream's to report on.
    fn retire(&self, page_id: &str, generation: u64) -> bool {
        let mut stops = self.stops.lock().unwrap_or_else(|e| e.into_inner());
        let mut inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
        if stops.get(page_id).is_some_and(|(owner, _)| *owner != generation) {
            if inputs.get(page_id).is_some_and(|(owner, _)| *owner == generation) {
                inputs.remove(page_id);
            }
            return false;
        }
        stops.remove(page_id);
        if inputs.get(page_id).is_some_and(|(owner, _)| *owner == generation) {
            inputs.remove(page_id);
        }
        self.frames.lock().unwrap_or_else(|e| e.into_inner()).remove(page_id);
        true
    }

    pub fn stop_all(&self) {
        let stops: Vec<watch::Sender<bool>> = self.stops.lock().unwrap_or_else(|e| e.into_inner()).drain().map(|(_, (_, s))| s).collect();
        self.inputs.lock().unwrap_or_else(|e| e.into_inner()).clear();
        for stop in stops {
            let _ = stop.send(true);
        }
        self.frames.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TrackedNetworkRequest {
    pub method: String,
    pub url: String,
    pub started_ms: u64,
    pub resource_type: Option<String>,
}

struct StreamState {
    format: String,
    quality: u8,
    css_width: f64,
    css_height: f64,
    device_scale_factor: f64,
    page_scale_factor: f64,
    offset_top: f64,
    scroll_offset_x: f64,
    scroll_offset_y: f64,
    main_frame_id: Option<String>,
    loading: bool,
    hidpi_refresh_at: Option<tokio::time::Instant>,
    network_requests: HashMap<String, TrackedNetworkRequest>,
    network_request_order: VecDeque<String>,
}

impl StreamState {
    fn from_config(config: &ScreencastConfig) -> Self {
        let (css_width, css_height, device_scale_factor) = match &config.viewport {
            Some(vp) => (
                vp.width.max(1) as f64,
                vp.height.max(1) as f64,
                if vp.device_scale_factor.is_finite() && vp.device_scale_factor > 0.0 {
                    vp.device_scale_factor.clamp(0.5, 4.0)
                } else {
                    1.0
                },
            ),
            None => (0.0, 0.0, 1.0),
        };
        Self {
            format: config.format.clone(),
            quality: config.quality,
            css_width,
            css_height,
            device_scale_factor,
            page_scale_factor: 1.0,
            offset_top: 0.0,
            scroll_offset_x: 0.0,
            scroll_offset_y: 0.0,
            main_frame_id: None,
            loading: false,
            hidpi_refresh_at: None,
            network_requests: HashMap::new(),
            network_request_order: VecDeque::new(),
        }
    }

    fn track_network_request(&mut self, req_id: &str, req: TrackedNetworkRequest) {
        if !self.network_requests.contains_key(req_id) {
            if self.network_requests.len() >= NETWORK_REQUEST_CAP {
                let mut evicted = 0;
                while evicted < NETWORK_REQUEST_EVICT_BATCH {
                    let Some(oldest) = self.network_request_order.pop_front() else {
                        break;
                    };
                    if self.network_requests.remove(&oldest).is_some() {
                        evicted += 1;
                    }
                }
            }
            self.network_request_order.push_back(req_id.to_string());
        }
        self.network_requests.insert(req_id.to_string(), req);
    }

    fn remove_network_request(&mut self, req_id: &str) {
        self.network_requests.remove(req_id);
        // Compact stale order entries periodically so the deque stays bounded.
        if self.network_request_order.len() > NETWORK_REQUEST_CAP * 2 {
            self.network_request_order.retain(|id| self.network_requests.contains_key(id));
        }
    }

    fn arm_hidpi_refresh(&mut self) {
        if self.device_scale_factor > 1.05 {
            self.hidpi_refresh_at = Some(tokio::time::Instant::now() + HIDPI_REFRESH_DELAY);
        }
    }

    fn screencast_start_params(&self) -> Value {
        let mut params = json!({
            "format": self.format,
            "maxWidth": MAX_WIDTH,
            "maxHeight": MAX_HEIGHT,
            "everyNthFrame": 1,
        });
        if self.format == "jpeg" {
            params["quality"] = json!(self.quality);
        }
        params
    }

    fn track_emulation_params(&mut self, method: &str, params: &Value) {
        if method == "Emulation.setDeviceMetricsOverride" {
            if let Some(w) = params.get("width").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0) {
                self.css_width = w;
            }
            if let Some(h) = params.get("height").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0) {
                self.css_height = h;
            }
            if let Some(dpr) = params.get("deviceScaleFactor").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0) {
                self.device_scale_factor = dpr.clamp(0.5, 4.0);
            }
            self.arm_hidpi_refresh();
        } else if method == "Emulation.clearDeviceMetricsOverride" {
            self.device_scale_factor = 1.0;
            self.hidpi_refresh_at = None;
        }
    }
}

/// Parse a `Page.screencastFrame` event into `(sessionId, FramePayload)`.
/// Parses all numeric metadata with `as_f64()` so JSON floats never degrade to 0.
pub(crate) fn parse_frame_payload(page_id: &str, format: &str, params: &Value) -> Option<(Value, FramePayload)> {
    let session = params.get("sessionId")?.clone();
    let metadata = params.get("metadata").unwrap_or(&Value::Null);
    let num = |key: &str, default: f64| -> f64 {
        metadata.get(key).and_then(Value::as_f64).filter(|v| v.is_finite()).unwrap_or(default)
    };
    let payload = FramePayload {
        page_id: page_id.to_string(),
        data: params.get("data").and_then(Value::as_str).unwrap_or("").to_string(),
        format: format.to_string(),
        width: num("deviceWidth", 0.0),
        height: num("deviceHeight", 0.0),
        page_scale_factor: num("pageScaleFactor", 1.0),
        offset_top: num("offsetTop", 0.0),
        scroll_offset_x: num("scrollOffsetX", 0.0),
        scroll_offset_y: num("scrollOffsetY", 0.0),
    };
    Some((session, payload))
}

/// Read `(width, height)` from a base64-encoded PNG's 24-byte IHDR header.
pub(crate) fn png_pixel_dimensions(b64: &str) -> Option<(u32, u32)> {
    // 32 base64 chars decode to 24 bytes (8-byte signature + 4 len + 4 "IHDR" + 4 w + 4 h).
    let prefix = b64.as_bytes().get(..32)?;
    let bytes = general_purpose::STANDARD.decode(prefix).ok()?;
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((width, height))
}

/// Returns `true` when a screencast frame is lower resolution than the active
/// HiDPI `deviceScaleFactor` (Chromium headless `Page.startScreencast` caps at
/// 1× DIP), so a settled `Page.captureScreenshot` refresh should sharpen it.
pub(crate) fn needs_hidpi_refresh(format: &str, data: &str, css_width: f64, dpr: f64) -> bool {
    if !dpr.is_finite() || dpr <= 1.05 || !css_width.is_finite() || css_width <= 0.0 {
        return false;
    }
    if format == "png" {
        if let Some((pw, _)) = png_pixel_dimensions(data) {
            return (pw as f64) < (css_width * dpr * 0.95);
        }
    }
    true
}

/// Coalesce redundant `Emulation.setDeviceMetricsOverride` and consecutive
/// `mouseMoved` events while preserving relative order of clicks, keys and wheels.
pub(crate) fn coalesce_input_events(events: Vec<(String, Value)>) -> Vec<(String, Value)> {
    let last_metrics_idx = events
        .iter()
        .rposition(|(method, _)| method == "Emulation.setDeviceMetricsOverride");
    let mut out: Vec<(String, Value)> = Vec::with_capacity(events.len());
    for (idx, (method, params)) in events.into_iter().enumerate() {
        if method == "Emulation.setDeviceMetricsOverride" && Some(idx) != last_metrics_idx {
            continue;
        }
        let is_mouse_move = method == "Input.dispatchMouseEvent"
            && params.get("type").and_then(Value::as_str) == Some("mouseMoved");
        if is_mouse_move {
            if let Some((prev_method, prev_params)) = out.last_mut() {
                if prev_method == "Input.dispatchMouseEvent"
                    && prev_params.get("type").and_then(Value::as_str) == Some("mouseMoved")
                {
                    *prev_params = params;
                    continue;
                }
            }
        }
        out.push((method, params));
    }
    out
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn cdp_timestamp_ms(val: Option<&Value>) -> u64 {
    if let Some(raw) = val.and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0) {
        if raw >= 1_000_000_000_000.0 {
            return raw as u64;
        }
        if raw >= 1_000_000_000.0 {
            return (raw * 1000.0) as u64;
        }
    }
    now_ms()
}

fn truncate_console_text(text: String) -> String {
    const MAX_LEN: usize = 2000;
    if text.chars().count() <= MAX_LEN {
        text
    } else {
        let mut out: String = text.chars().take(MAX_LEN).collect();
        out.push('…');
        out
    }
}

fn format_remote_object(arg: &Value) -> String {
    if let Some(v) = arg.get("value") {
        return match v {
            Value::String(s) => s.clone(),
            Value::Null => "null".into(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            other => other.to_string(),
        };
    }
    if let Some(u) = arg.get("unserializableValue").and_then(Value::as_str) {
        return u.to_string();
    }
    if let Some(desc) = arg.get("description").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        return desc.to_string();
    }
    if let Some(class_name) = arg.get("className").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        return class_name.to_string();
    }
    arg.get("type").and_then(Value::as_str).unwrap_or("undefined").to_string()
}

fn first_stack_location(stack_trace: Option<&Value>) -> (Option<String>, Option<u32>) {
    let Some(frame) = stack_trace
        .and_then(|st| st.get("callFrames"))
        .and_then(Value::as_array)
        .and_then(|frames| frames.first())
    else {
        return (None, None);
    };
    let url = frame.get("url").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
    let line = frame
        .get("lineNumber")
        .and_then(Value::as_u64)
        .map(|n| n.saturating_add(1).min(u32::MAX as u64) as u32);
    (url, line)
}

/// Parse CDP console, exception, log, and network failure events into a
/// normalized `ConsoleEntryPayload` for the `browser_console_entry` event.
pub(crate) fn parse_console_entry(
    page_id: &str,
    method: &str,
    params: &Value,
    network_requests: &HashMap<String, TrackedNetworkRequest>,
) -> Option<ConsoleEntryPayload> {
    match method {
        "Runtime.consoleAPICalled" => {
            let api_type = params.get("type").and_then(Value::as_str).unwrap_or("log");
            let level = match api_type {
                "error" | "assert" => "error",
                "warning" => "warning",
                "log" | "info" | "debug" | "trace" | "dir" | "dirxml" | "table" => "info",
                _ => return None,
            };
            let args = params.get("args").and_then(Value::as_array);
            let text = args
                .map(|list| list.iter().map(format_remote_object).collect::<Vec<_>>().join(" "))
                .unwrap_or_default();
            if text.is_empty() && api_type != "assert" {
                return None;
            }
            let text = if text.is_empty() { "Assertion failed".to_string() } else { text };
            let (url, line) = first_stack_location(params.get("stackTrace"));
            Some(ConsoleEntryPayload {
                page_id: page_id.to_string(),
                kind: "console",
                level,
                text: truncate_console_text(text),
                url,
                line,
                status: None,
                method: None,
                duration_ms: None,
                resource_type: None,
                error_text: None,
                timestamp: cdp_timestamp_ms(params.get("timestamp")),
            })
        }
        "Runtime.exceptionThrown" => {
            let details = params.get("exceptionDetails")?;
            let exception_desc = details
                .get("exception")
                .and_then(|e| {
                    e.get("description")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or_else(|| e.get("value").map(|v| match v {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        }))
                });
            let details_text = details.get("text").and_then(Value::as_str).unwrap_or("Uncaught exception");
            let text = match exception_desc {
                Some(desc) if !desc.is_empty() => desc,
                _ => details_text.to_string(),
            };
            let (stack_url, stack_line) = first_stack_location(details.get("stackTrace"));
            let url = details
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or(stack_url);
            let line = details
                .get("lineNumber")
                .and_then(Value::as_u64)
                .map(|n| n.saturating_add(1).min(u32::MAX as u64) as u32)
                .or(stack_line);
            Some(ConsoleEntryPayload {
                page_id: page_id.to_string(),
                kind: "exception",
                level: "error",
                text: truncate_console_text(text),
                url,
                line,
                status: None,
                method: None,
                duration_ms: None,
                resource_type: None,
                error_text: None,
                timestamp: cdp_timestamp_ms(params.get("timestamp")),
            })
        }
        "Log.entryAdded" => {
            let entry = params.get("entry")?;
            let text = entry.get("text").and_then(Value::as_str).unwrap_or("").trim();
            if text.is_empty() {
                return None;
            }
            let level = match entry.get("level").and_then(Value::as_str).unwrap_or("info") {
                "error" => "error",
                "warning" => "warning",
                _ => "info",
            };
            let kind = if entry.get("source").and_then(Value::as_str) == Some("network") {
                "network"
            } else {
                "console"
            };
            let url = entry.get("url").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
            let line = entry
                .get("lineNumber")
                .and_then(Value::as_u64)
                .map(|n| n.saturating_add(1).min(u32::MAX as u64) as u32);
            Some(ConsoleEntryPayload {
                page_id: page_id.to_string(),
                kind,
                level,
                text: truncate_console_text(text.to_string()),
                url,
                line,
                status: None,
                method: None,
                duration_ms: None,
                resource_type: None,
                error_text: None,
                timestamp: cdp_timestamp_ms(entry.get("timestamp")),
            })
        }
        "Network.responseReceived" => {
            let response = params.get("response")?;
            let status_u64 = response.get("status").and_then(Value::as_u64)?;
            if status_u64 < 400 {
                return None;
            }
            let status = status_u64.min(u16::MAX as u64) as u16;
            let level = if status >= 500 { "error" } else { "warning" };
            let req_id = params.get("requestId").and_then(Value::as_str);
            let tracked = req_id.and_then(|id| network_requests.get(id));
            let url = response
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| tracked.map(|t| t.url.clone()).filter(|s| !s.is_empty()));
            let req_method = tracked.map(|t| t.method.clone()).filter(|s| !s.is_empty());
            let now = now_ms();
            let duration_ms = tracked.map(|t| now.saturating_sub(t.started_ms));
            let resource_type = params
                .get("type")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| tracked.and_then(|t| t.resource_type.clone()));
            let status_text = response.get("statusText").and_then(Value::as_str).unwrap_or("").trim();
            let mut parts = Vec::new();
            if let Some(m) = &req_method {
                parts.push(m.clone());
            }
            if status_text.is_empty() {
                parts.push(format!("{status}"));
            } else {
                parts.push(format!("{status} {status_text}"));
            }
            if let Some(u) = &url {
                parts.push(u.clone());
            }
            Some(ConsoleEntryPayload {
                page_id: page_id.to_string(),
                kind: "network",
                level,
                text: truncate_console_text(parts.join(" ")),
                url,
                line: None,
                status: Some(status),
                method: req_method,
                duration_ms,
                resource_type,
                error_text: None,
                timestamp: now,
            })
        }
        "Network.loadingFailed" => {
            if params.get("canceled").and_then(Value::as_bool).unwrap_or(false) {
                return None;
            }
            let error_text = params
                .get("errorText")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("Network request failed");
            let req_id = params.get("requestId").and_then(Value::as_str);
            let tracked = req_id.and_then(|id| network_requests.get(id));
            let url = tracked.map(|t| t.url.clone()).filter(|s| !s.is_empty());
            let req_method = tracked.map(|t| t.method.clone()).filter(|s| !s.is_empty());
            let now = now_ms();
            let duration_ms = tracked.map(|t| now.saturating_sub(t.started_ms));
            let resource_type = params
                .get("type")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| tracked.and_then(|t| t.resource_type.clone()));
            let text = match (&req_method, &url) {
                (Some(m), Some(u)) => format!("{m} {u} — {error_text}"),
                (None, Some(u)) => format!("{u} — {error_text}"),
                _ => error_text.to_string(),
            };
            Some(ConsoleEntryPayload {
                page_id: page_id.to_string(),
                kind: "network",
                level: "error",
                text: truncate_console_text(text),
                url,
                line: None,
                status: None,
                method: req_method,
                duration_ms,
                resource_type,
                error_text: Some(error_text.to_string()),
                timestamp: now,
            })
        }
        _ => None,
    }
}

fn is_connection_fatal(err: &str) -> bool {
    err.contains("DevTools connection closed")
        || err.contains("DevTools send failed")
        || err.contains("DevTools read failed")
}

fn is_target_crashed(err: &str) -> bool {
    err.contains("Browser tab crashed")
}

/// Returns `true` if `backlog[since_idx..]` received a newer screencast frame
/// or navigation event while `Page.captureScreenshot` was in flight, meaning
/// the HiDPI screenshot is already stale and must not overwrite the newer frame.
pub(crate) fn has_newer_frame_or_navigation(backlog: &VecDeque<(String, Value)>, since_idx: usize) -> bool {
    backlog.iter().skip(since_idx).any(|(method, _)| {
        matches!(
            method.as_str(),
            "Page.screencastFrame"
                | "Page.frameStartedLoading"
                | "Page.frameNavigated"
                | "Page.navigatedWithinDocument"
        )
    })
}

async fn stream_with_reconnect(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    port: u16,
    cdp_target_id: &str,
    config: ScreencastConfig,
    stop: &mut watch::Receiver<bool>,
    inputs: &mut mpsc::UnboundedReceiver<StreamCommand>,
) -> Result<(), String> {
    let mut attempt = 0usize;
    loop {
        match stream(rt, page_id, port, cdp_target_id, config.clone(), stop, inputs).await {
            Ok(()) => return Ok(()),
            Err(err) => {
                if *stop.borrow() || is_target_crashed(&err) || attempt >= RECONNECT_BACKOFFS.len() {
                    return Err(err);
                }
                let delay = RECONNECT_BACKOFFS[attempt];
                attempt += 1;
                tokio::select! {
                    changed = stop.changed() => {
                        if changed.is_err() || *stop.borrow() {
                            return Ok(());
                        }
                    }
                    _ = tokio::time::sleep(delay) => {}
                }
                let target_id_owned = cdp_target_id.to_string();
                let target_alive = tokio::task::spawn_blocking(move || {
                    list_page_targets(port)
                        .map(|list| list.iter().any(|t| t.id == target_id_owned))
                        .unwrap_or(false)
                })
                .await
                .unwrap_or(false);
                if !target_alive {
                    return Err(err);
                }
                log::debug!("reconnecting screencast for {page_id} (attempt {attempt})");
            }
        }
    }
}

async fn stream(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    port: u16,
    cdp_target_id: &str,
    config: ScreencastConfig,
    stop: &mut watch::Receiver<bool>,
    inputs: &mut mpsc::UnboundedReceiver<StreamCommand>,
) -> Result<(), String> {
    let (_found, mut connection) = connect_target_id(port, cdp_target_id).await?;
    let mut state = StreamState::from_config(&config);
    // Events seen while one of our own commands waited for its reply.
    let mut backlog: VecDeque<(String, Value)> = VecDeque::new();
    call_keeping(&mut connection, "Page.enable", json!({}), &mut backlog).await?;
    // Enable console, log, and network domains on a best-effort basis so live
    // console/network errors stream to the browser pane without blocking startup.
    let _ = call_keeping(&mut connection, "Runtime.enable", json!({}), &mut backlog).await;
    let _ = call_keeping(&mut connection, "Log.enable", json!({}), &mut backlog).await;
    let _ = call_keeping(&mut connection, "Network.enable", json!({}), &mut backlog).await;
    // Capture the main frame id so loading/SPA events filter out subframes.
    if let Ok(tree) = call_keeping(&mut connection, "Page.getFrameTree", json!({}), &mut backlog).await {
        state.main_frame_id = tree
            .get("frameTree")
            .and_then(|ft| ft.get("frame"))
            .and_then(|f| f.get("id"))
            .and_then(Value::as_str)
            .map(String::from);
    }
    // The Chromium window is usually behind the app: let the page act focused
    // (caret, :focus, key events) while the reader types into the preview.
    let _ = call_keeping(&mut connection, "Emulation.setFocusEmulationEnabled", json!({"enabled": true}), &mut backlog).await;
    // Apply initial viewport BEFORE Page.startScreencast so the first frame is
    // never a stale 800×600 flash at 1× DPR.
    if let Some(vp) = &config.viewport {
        let _ = call_keeping(&mut connection, "Emulation.setDeviceMetricsOverride", vp.to_cdp_params(), &mut backlog).await;
        if vp.mobile {
            let _ = call_keeping(&mut connection, "Emulation.setTouchEmulationEnabled", json!({"enabled": true}), &mut backlog).await;
        }
    }
    call_keeping(&mut connection, "Page.startScreencast", state.screencast_start_params(), &mut backlog).await?;
    rt.emit(SCREENCAST_STATE_EVENT, StatePayload { page_id: page_id.to_string(), state: "live", message: None });
    emit_page_state(rt, page_id, &mut connection, &state, None, &mut backlog).await;
    if state.device_scale_factor > 1.05 {
        state.arm_hidpi_refresh();
    }
    loop {
        if let Some((method, params)) = backlog.pop_front() {
            handle_event(rt, page_id, &mut connection, &mut state, &method, params, &mut backlog).await?;
            continue;
        }
        let hidpi_sleep = async {
            match state.hidpi_refresh_at {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    let _ = connection.call("Page.stopScreencast", json!({}), |_, _| {}).await;
                    return Ok(());
                }
            }
            Some(cmd) = inputs.recv() => {
                handle_command(rt, page_id, &mut connection, &mut state, cmd, inputs, &mut backlog).await?;
            }
            _ = hidpi_sleep => {
                state.hidpi_refresh_at = None;
                capture_hidpi_frame(rt, page_id, &mut connection, &state, &mut backlog).await?;
            }
            event = connection.next_event() => {
                let Some((method, params)) = event else {
                    return Err("DevTools connection closed.".into());
                };
                handle_event(rt, page_id, &mut connection, &mut state, &method, params, &mut backlog).await?;
            }
        }
    }
}

async fn handle_command(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    connection: &mut PageConnection,
    state: &mut StreamState,
    first: StreamCommand,
    inputs: &mut mpsc::UnboundedReceiver<StreamCommand>,
    backlog: &mut VecDeque<(String, Value)>,
) -> Result<(), String> {
    let mut pending_cmds = VecDeque::new();
    pending_cmds.push_back(first);
    while let Ok(next) = inputs.try_recv() {
        pending_cmds.push_back(next);
    }
    let mut input_batch: Vec<(String, Value)> = Vec::new();
    while let Some(cmd) = pending_cmds.pop_front() {
        match cmd {
            StreamCommand::Input(events) => input_batch.extend(events),
            StreamCommand::Reconfigure(next_cfg) => {
                if !input_batch.is_empty() {
                    flush_inputs(connection, state, std::mem::take(&mut input_batch), backlog).await?;
                }
                let format_changed = state.format != next_cfg.format || state.quality != next_cfg.quality;
                state.format = next_cfg.format;
                state.quality = next_cfg.quality;
                if let Some(vp) = &next_cfg.viewport {
                    let cdp_params = vp.to_cdp_params();
                    state.track_emulation_params("Emulation.setDeviceMetricsOverride", &cdp_params);
                    let _ = call_keeping(connection, "Emulation.setDeviceMetricsOverride", cdp_params, backlog).await;
                    let _ = call_keeping(connection, "Emulation.setTouchEmulationEnabled", json!({"enabled": vp.mobile}), backlog).await;
                }
                if format_changed {
                    let _ = call_keeping(connection, "Page.stopScreencast", json!({}), backlog).await;
                    call_keeping(connection, "Page.startScreencast", state.screencast_start_params(), backlog).await?;
                }
                if state.device_scale_factor > 1.05 {
                    state.arm_hidpi_refresh();
                } else if format_changed {
                    capture_hidpi_frame(rt, page_id, connection, state, backlog).await?;
                }
                rt.emit(SCREENCAST_STATE_EVENT, StatePayload { page_id: page_id.to_string(), state: "live", message: None });
            }
            StreamCommand::Call { method, params, reply } => {
                if !input_batch.is_empty() {
                    flush_inputs(connection, state, std::mem::take(&mut input_batch), backlog).await?;
                }
                let result = call_keeping(connection, &method, params, backlog).await;
                let fatal = result.as_ref().err().is_some_and(|e| is_connection_fatal(e));
                let err_copy = result.as_ref().err().cloned();
                let _ = reply.send(result);
                if fatal {
                    return Err(err_copy.unwrap_or_else(|| "DevTools connection closed.".into()));
                }
            }
        }
    }
    if !input_batch.is_empty() {
        flush_inputs(connection, state, input_batch, backlog).await?;
    }
    Ok(())
}

async fn flush_inputs(
    connection: &mut PageConnection,
    state: &mut StreamState,
    events: Vec<(String, Value)>,
    backlog: &mut VecDeque<(String, Value)>,
) -> Result<(), String> {
    let mut had_user_input = false;
    for (method, params) in coalesce_input_events(events) {
        if method.starts_with("Input.") {
            had_user_input = true;
        }
        state.track_emulation_params(&method, &params);
        // A refused event (e.g. a key the page rejects) must not end the preview,
        // but a closed WebSocket must terminate the stream as an error.
        if let Err(err) = call_keeping(connection, &method, params, backlog).await {
            if is_connection_fatal(&err) {
                return Err(err);
            }
        }
    }
    // Debounce any pending HiDPI settle capture while the user is actively
    // scrolling, clicking, or typing so it never fires mid-interaction.
    if had_user_input && state.hidpi_refresh_at.is_some() {
        state.arm_hidpi_refresh();
    }
    Ok(())
}

async fn capture_hidpi_frame(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    connection: &mut PageConnection,
    state: &StreamState,
    backlog: &mut VecDeque<(String, Value)>,
) -> Result<(), String> {
    if state.loading || state.css_width <= 0.0 || state.css_height <= 0.0 {
        return Ok(());
    }
    let mut params = json!({
        "format": state.format,
        "fromSurface": true,
    });
    if state.format == "jpeg" {
        params["quality"] = json!(state.quality);
    }
    let backlog_before = backlog.len();
    match call_keeping(connection, "Page.captureScreenshot", params, backlog).await {
        Ok(reply) => {
            if has_newer_frame_or_navigation(backlog, backlog_before) {
                return Ok(());
            }
            if let Some(data) = reply.get("data").and_then(Value::as_str).filter(|d| !d.is_empty()) {
                rt.screencasts.count_frame(page_id);
                rt.emit(
                    FRAME_EVENT,
                    FramePayload {
                        page_id: page_id.to_string(),
                        data: data.to_string(),
                        format: state.format.clone(),
                        width: state.css_width,
                        height: state.css_height,
                        page_scale_factor: state.page_scale_factor,
                        offset_top: state.offset_top,
                        scroll_offset_x: state.scroll_offset_x,
                        scroll_offset_y: state.scroll_offset_y,
                    },
                );
            }
            Ok(())
        }
        Err(err) if is_connection_fatal(&err) => Err(err),
        Err(_) => Ok(()),
    }
}

async fn emit_page_state(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    connection: &mut PageConnection,
    state: &StreamState,
    error: Option<String>,
    backlog: &mut VecDeque<(String, Value)>,
) {
    let (can_go_back, can_go_forward) = match call_keeping(connection, "Page.getNavigationHistory", json!({}), backlog).await {
        Ok(hist) => {
            let idx = hist.get("currentIndex").and_then(Value::as_i64).unwrap_or(0);
            let len = hist.get("entries").and_then(Value::as_array).map(|a| a.len() as i64).unwrap_or(0);
            (idx > 0, idx + 1 < len)
        }
        Err(_) => (false, false),
    };
    rt.emit(
        PAGE_STATE_EVENT,
        PageStatePayload {
            page_id: page_id.to_string(),
            loading: state.loading,
            can_go_back,
            can_go_forward,
            error,
        },
    );
}

/// `call`, keeping the events that arrive before its reply.
async fn call_keeping(connection: &mut PageConnection, method: &str, params: Value, backlog: &mut VecDeque<(String, Value)>) -> Result<Value, String> {
    let mut seen = Vec::new();
    let result = connection.call(method, params, |name, params| seen.push((name.to_string(), params.clone()))).await;
    backlog.extend(seen);
    result
}

async fn handle_event(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    connection: &mut PageConnection,
    state: &mut StreamState,
    method: &str,
    params: Value,
    backlog: &mut VecDeque<(String, Value)>,
) -> Result<(), String> {
    match method {
        "Page.screencastFrame" => {
            if let Some((session, payload)) = parse_frame_payload(page_id, &state.format, &params) {
                if payload.width > 0.0 && payload.height > 0.0 {
                    state.css_width = payload.width;
                    state.css_height = payload.height;
                }
                state.page_scale_factor = payload.page_scale_factor;
                state.offset_top = payload.offset_top;
                state.scroll_offset_x = payload.scroll_offset_x;
                state.scroll_offset_y = payload.scroll_offset_y;
                if needs_hidpi_refresh(&state.format, &payload.data, state.css_width, state.device_scale_factor) {
                    state.arm_hidpi_refresh();
                } else {
                    state.hidpi_refresh_at = None;
                }
                rt.screencasts.count_frame(page_id);
                rt.emit(FRAME_EVENT, payload);
                if let Err(err) = call_keeping(connection, "Page.screencastFrameAck", json!({"sessionId": session}), backlog).await {
                    if is_connection_fatal(&err) {
                        return Err(err);
                    }
                }
            }
        }
        "Page.frameStartedLoading" => {
            let frame_id = params.get("frameId").and_then(Value::as_str);
            if state.main_frame_id.is_none() || frame_id == state.main_frame_id.as_deref() {
                state.loading = true;
                emit_page_state(rt, page_id, connection, state, None, backlog).await;
            }
        }
        "Page.frameStoppedLoading" | "Page.loadEventFired" => {
            let frame_id = params.get("frameId").and_then(Value::as_str);
            if method == "Page.loadEventFired" || state.main_frame_id.is_none() || frame_id == state.main_frame_id.as_deref() {
                state.loading = false;
                emit_page_state(rt, page_id, connection, state, None, backlog).await;
                state.arm_hidpi_refresh();
            }
        }
        "Page.frameNavigated" => {
            let frame = params.get("frame").cloned().unwrap_or(Value::Null);
            if frame.get("parentId").is_none() {
                if let Some(id) = frame.get("id").and_then(Value::as_str) {
                    state.main_frame_id = Some(id.to_string());
                }
                let url = frame.get("url").and_then(Value::as_str).map(String::from);
                let title = call_keeping(connection, "Runtime.evaluate", json!({"expression": "document.title", "returnByValue": true}), backlog)
                    .await
                    .ok()
                    .and_then(|r| r.get("result").and_then(|r| r.get("value")).and_then(Value::as_str).map(String::from));
                if rt.pages.update_location(page_id, url.as_deref(), title.as_deref()).unwrap_or(false) {
                    rt.announce_pages();
                }
                emit_page_state(rt, page_id, connection, state, None, backlog).await;
            }
        }
        "Page.navigatedWithinDocument" => {
            let frame_id = params.get("frameId").and_then(Value::as_str);
            if state.main_frame_id.is_none() || frame_id == state.main_frame_id.as_deref() {
                let url = params.get("url").and_then(Value::as_str).map(String::from);
                let title = call_keeping(connection, "Runtime.evaluate", json!({"expression": "document.title", "returnByValue": true}), backlog)
                    .await
                    .ok()
                    .and_then(|r| r.get("result").and_then(|r| r.get("value")).and_then(Value::as_str).map(String::from));
                if rt.pages.update_location(page_id, url.as_deref(), title.as_deref()).unwrap_or(false) {
                    rt.announce_pages();
                }
                emit_page_state(rt, page_id, connection, state, None, backlog).await;
            }
        }
        "Page.windowOpen" => {
            // Reconcile immediately off-thread so target="_blank" popups appear
            // in the tab strip without waiting for the 120s keepalive.
            let rt_clone = rt.clone();
            let page_id_owned = page_id.to_string();
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(page) = rt_clone.pages.get(&page_id_owned) {
                    if let Ok(session) = rt_clone.session_for(&page.profile_id) {
                        let _ = rt_clone.reconcile_session(&session, page.workspace_path.as_deref());
                    }
                }
            });
        }
        "Inspector.targetCrashed" => {
            return Err("Browser tab crashed.".into());
        }
        "Network.requestWillBeSent" => {
            if let Some(req_id) = params.get("requestId").and_then(Value::as_str) {
                let req = params.get("request").unwrap_or(&Value::Null);
                let req_method = req.get("method").and_then(Value::as_str).unwrap_or("GET").to_string();
                let req_url = req.get("url").and_then(Value::as_str).unwrap_or("").to_string();
                let resource_type = params
                    .get("type")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                state.track_network_request(
                    req_id,
                    TrackedNetworkRequest {
                        method: req_method,
                        url: req_url,
                        started_ms: now_ms(),
                        resource_type,
                    },
                );
            }
        }
        "Network.loadingFinished" => {
            if let Some(req_id) = params.get("requestId").and_then(Value::as_str) {
                state.remove_network_request(req_id);
            }
        }
        "Runtime.consoleAPICalled"
        | "Runtime.exceptionThrown"
        | "Log.entryAdded"
        | "Network.responseReceived"
        | "Network.loadingFailed" => {
            if let Some(entry) = parse_console_entry(page_id, method, &params, &state.network_requests) {
                rt.emit(CONSOLE_ENTRY_EVENT, entry);
            }
            if method == "Network.loadingFailed" {
                if let Some(req_id) = params.get("requestId").and_then(Value::as_str) {
                    state.remove_network_request(req_id);
                }
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hold(casts: &Screencasts, page: &str) -> u64 {
        let generation = casts.generations.fetch_add(1, Ordering::Relaxed) + 1;
        let (stop, _) = watch::channel(false);
        let (input, _) = mpsc::unbounded_channel();
        casts.stops.lock().unwrap().insert(page.into(), (generation, stop));
        casts.inputs.lock().unwrap().insert(page.into(), (generation, input));
        generation
    }

    #[test]
    fn a_stream_winding_down_leaves_the_one_started_after_it_alone() {
        let casts = Screencasts::default();
        let old = hold(&casts, "bp-1");
        casts.stop("bp-1");
        assert!(casts.inputs.lock().unwrap().get("bp-1").is_none(), "stop must clear inputs immediately");
        let new = hold(&casts, "bp-1");
        // The old stream finishes after the new one started: nothing of the new one is cleared, and it does not report.
        assert!(!casts.retire("bp-1", old));
        assert!(casts.is_live("bp-1"));
        assert_eq!(casts.inputs.lock().unwrap().get("bp-1").map(|(g, _)| *g), Some(new));
        // The new stream, stopped in turn, clears its own and reports.
        casts.count_frame("bp-1");
        assert_eq!(casts.frame_count("bp-1"), 1);
        casts.stop("bp-1");
        assert!(casts.retire("bp-1", new));
        assert!(!casts.is_live("bp-1"));
        assert!(casts.inputs.lock().unwrap().get("bp-1").is_none());
        assert_eq!(casts.frame_count("bp-1"), 0, "retire must prune frames counter");
    }

    #[test]
    fn frame_payload_parses_float_metadata_without_dropping_to_zero() {
        let params = json!({
            "sessionId": 42,
            "data": "iVBORw==",
            "metadata": {
                "deviceWidth": 399.5,
                "deviceHeight": 689.0,
                "pageScaleFactor": 1.25,
                "offsetTop": 12.5,
                "scrollOffsetX": 0.0,
                "scrollOffsetY": 240.75
            }
        });
        let (session, payload) = parse_frame_payload("bp-1", "png", &params).unwrap();
        assert_eq!(session, json!(42));
        assert_eq!(payload.format, "png");
        assert_eq!(payload.width, 399.5);
        assert_eq!(payload.height, 689.0);
        assert_eq!(payload.page_scale_factor, 1.25);
        assert_eq!(payload.offset_top, 12.5);
        assert_eq!(payload.scroll_offset_x, 0.0);
        assert_eq!(payload.scroll_offset_y, 240.75);
    }

    #[test]
    fn view_methods_include_emulation_and_input_commands() {
        for method in [
            "Input.dispatchMouseEvent",
            "Input.dispatchKeyEvent",
            "Input.insertText",
            "Emulation.setDeviceMetricsOverride",
            "Emulation.clearDeviceMetricsOverride",
            "Emulation.setTouchEmulationEnabled",
            "Emulation.setFocusEmulationEnabled",
            "Emulation.setEmulatedMedia",
            "Network.emulateNetworkConditions",
            "Emulation.setCPUThrottlingRate",
        ] {
            assert!(VIEW_METHODS.contains(&method), "missing {method}");
        }
    }

    #[test]
    fn parses_console_api_called_levels_and_args() {
        let reqs = HashMap::new();
        let err_params = json!({
            "type": "error",
            "args": [
                { "type": "string", "value": "Failed to fetch" },
                { "type": "number", "value": 500 },
                { "type": "object", "description": "TypeError: boom" }
            ],
            "stackTrace": {
                "callFrames": [{ "url": "https://app.test/main.js", "lineNumber": 41 }]
            },
            "timestamp": 1700000000123.0
        });
        let entry = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &err_params, &reqs).unwrap();
        assert_eq!(entry.page_id, "bp-1");
        assert_eq!(entry.kind, "console");
        assert_eq!(entry.level, "error");
        assert_eq!(entry.text, "Failed to fetch 500 TypeError: boom");
        assert_eq!(entry.url.as_deref(), Some("https://app.test/main.js"));
        assert_eq!(entry.line, Some(42));
        assert_eq!(entry.timestamp, 1700000000123);

        let warn_params = json!({
            "type": "warning",
            "args": [{ "type": "string", "value": "Deprecated API" }]
        });
        let warn = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &warn_params, &reqs).unwrap();
        assert_eq!(warn.level, "warning");
        assert_eq!(warn.text, "Deprecated API");

        let info_params = json!({
            "type": "log",
            "args": [{ "type": "boolean", "value": true }, { "type": "undefined" }]
        });
        let info = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &info_params, &reqs).unwrap();
        assert_eq!(info.level, "info");
        assert_eq!(info.text, "true undefined");

        let assert_params = json!({ "type": "assert", "args": [] });
        let assert_entry = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &assert_params, &reqs).unwrap();
        assert_eq!(assert_entry.level, "error");
        assert_eq!(assert_entry.text, "Assertion failed");
    }

    #[test]
    fn parses_runtime_exception_thrown() {
        let reqs = HashMap::new();
        let params = json!({
            "timestamp": 1700000000456.0,
            "exceptionDetails": {
                "text": "Uncaught",
                "url": "https://app.test/chunk.js",
                "lineNumber": 9,
                "exception": {
                    "type": "object",
                    "subtype": "error",
                    "description": "ReferenceError: foo is not defined"
                }
            }
        });
        let entry = parse_console_entry("bp-2", "Runtime.exceptionThrown", &params, &reqs).unwrap();
        assert_eq!(entry.page_id, "bp-2");
        assert_eq!(entry.kind, "exception");
        assert_eq!(entry.level, "error");
        assert_eq!(entry.text, "ReferenceError: foo is not defined");
        assert_eq!(entry.url.as_deref(), Some("https://app.test/chunk.js"));
        assert_eq!(entry.line, Some(10));
        assert_eq!(entry.timestamp, 1700000000456);
    }

    #[test]
    fn parses_network_response_received_errors_and_ignores_ok() {
        let mut reqs = HashMap::new();
        let started = now_ms().saturating_sub(25);
        reqs.insert(
            "req-404".into(),
            TrackedNetworkRequest {
                method: "GET".into(),
                url: "https://api.test/missing".into(),
                started_ms: started,
                resource_type: Some("Fetch".into()),
            },
        );
        reqs.insert(
            "req-500".into(),
            TrackedNetworkRequest {
                method: "POST".into(),
                url: "https://api.test/submit".into(),
                started_ms: started,
                resource_type: Some("XHR".into()),
            },
        );

        let ok_params = json!({
            "requestId": "req-200",
            "response": { "url": "https://api.test/ok", "status": 200, "statusText": "OK" }
        });
        assert_eq!(parse_console_entry("bp-1", "Network.responseReceived", &ok_params, &reqs), None);

        let warn_params = json!({
            "requestId": "req-404",
            "type": "Fetch",
            "response": { "url": "https://api.test/missing", "status": 404, "statusText": "Not Found" }
        });
        let warn = parse_console_entry("bp-1", "Network.responseReceived", &warn_params, &reqs).unwrap();
        assert_eq!(warn.kind, "network");
        assert_eq!(warn.level, "warning");
        assert_eq!(warn.status, Some(404));
        assert_eq!(warn.method.as_deref(), Some("GET"));
        assert_eq!(warn.url.as_deref(), Some("https://api.test/missing"));
        assert_eq!(warn.resource_type.as_deref(), Some("Fetch"));
        assert!(warn.duration_ms.is_some());
        assert_eq!(warn.error_text, None);
        assert!(warn.text.contains("404"));

        let err_params = json!({
            "requestId": "req-500",
            "response": { "url": "https://api.test/submit", "status": 503, "statusText": "Service Unavailable" }
        });
        let err = parse_console_entry("bp-1", "Network.responseReceived", &err_params, &reqs).unwrap();
        assert_eq!(err.kind, "network");
        assert_eq!(err.level, "error");
        assert_eq!(err.status, Some(503));
        assert_eq!(err.method.as_deref(), Some("POST"));
        assert_eq!(err.resource_type.as_deref(), Some("XHR"));

        let fail_params = json!({
            "requestId": "req-500",
            "errorText": "net::ERR_CONNECTION_REFUSED"
        });
        let fail = parse_console_entry("bp-1", "Network.loadingFailed", &fail_params, &reqs).unwrap();
        assert_eq!(fail.kind, "network");
        assert_eq!(fail.level, "error");
        assert_eq!(fail.url.as_deref(), Some("https://api.test/submit"));
        assert_eq!(fail.method.as_deref(), Some("POST"));
        assert_eq!(fail.error_text.as_deref(), Some("net::ERR_CONNECTION_REFUSED"));
        assert_eq!(fail.resource_type.as_deref(), Some("XHR"));
        assert!(fail.duration_ms.is_some());
        assert!(fail.text.contains("net::ERR_CONNECTION_REFUSED"));

        let canceled_params = json!({
            "requestId": "req-500",
            "canceled": true,
            "errorText": "net::ERR_ABORTED"
        });
        assert_eq!(
            parse_console_entry("bp-1", "Network.loadingFailed", &canceled_params, &reqs),
            None,
            "canceled navigation/abort requests must not flood the console drawer"
        );
    }

    #[test]
    fn network_request_map_uses_fifo_eviction_preserving_recent_inflight_requests() {
        let mut state = StreamState::from_config(&ScreencastConfig::default());
        for i in 0..(NETWORK_REQUEST_CAP + 10) {
            state.track_network_request(
                &format!("req-{i}"),
                TrackedNetworkRequest {
                    method: "GET".into(),
                    url: format!("https://example.test/{i}"),
                    started_ms: i as u64,
                    resource_type: Some("Fetch".into()),
                },
            );
        }
        assert!(state.network_requests.len() <= NETWORK_REQUEST_CAP);
        assert!(!state.network_requests.contains_key("req-0"), "oldest entries should be evicted");
        assert!(
            state.network_requests.contains_key(&format!("req-{}", NETWORK_REQUEST_CAP + 9)),
            "newest entries must be preserved"
        );
        assert!(
            state.network_requests.contains_key(&format!("req-{}", NETWORK_REQUEST_CAP - 1)),
            "recent in-flight entries before the cap must survive eviction"
        );
    }

    #[test]
    fn hidpi_staleness_guard_detects_intervening_frames_and_navigations() {
        let mut backlog = VecDeque::new();
        backlog.push_back(("Page.screencastFrame".into(), json!({})));
        let before = backlog.len();
        backlog.push_back(("Network.loadingFinished".into(), json!({})));
        assert!(!has_newer_frame_or_navigation(&backlog, before));

        backlog.push_back(("Page.screencastFrame".into(), json!({})));
        assert!(has_newer_frame_or_navigation(&backlog, before));

        let mut nav_backlog = VecDeque::new();
        nav_backlog.push_back(("Page.frameNavigated".into(), json!({})));
        assert!(has_newer_frame_or_navigation(&nav_backlog, 0));
    }

    #[test]
    fn coalesces_rapid_viewport_overrides_and_consecutive_mouse_moves() {
        let events = vec![
            ("Emulation.setDeviceMetricsOverride".into(), json!({"width": 300, "height": 500})),
            ("Input.dispatchMouseEvent".into(), json!({"type": "mouseMoved", "x": 1, "y": 1})),
            ("Input.dispatchMouseEvent".into(), json!({"type": "mouseMoved", "x": 2, "y": 2})),
            ("Input.dispatchMouseEvent".into(), json!({"type": "mousePressed", "x": 2, "y": 2})),
            ("Emulation.setDeviceMetricsOverride".into(), json!({"width": 800, "height": 600})),
            ("Input.dispatchMouseEvent".into(), json!({"type": "mouseMoved", "x": 3, "y": 3})),
            ("Input.dispatchMouseEvent".into(), json!({"type": "mouseMoved", "x": 4, "y": 4})),
        ];
        let coalesced = coalesce_input_events(events);
        assert_eq!(coalesced.len(), 4);
        assert_eq!(coalesced[0].1["x"], 2);
        assert_eq!(coalesced[1].1["type"], "mousePressed");
        assert_eq!(coalesced[2].0, "Emulation.setDeviceMetricsOverride");
        assert_eq!(coalesced[2].1["width"], 800);
        assert_eq!(coalesced[3].1["x"], 4);
    }

    #[test]
    fn png_header_dimensions_detect_1x_vs_2x_hidpi_frames() {
        let make_png = |w: u32, h: u32| -> String {
            let mut bytes = Vec::with_capacity(24);
            bytes.extend_from_slice(b"\x89PNG\r\n\x1a\n");
            bytes.extend_from_slice(&13u32.to_be_bytes());
            bytes.extend_from_slice(b"IHDR");
            bytes.extend_from_slice(&w.to_be_bytes());
            bytes.extend_from_slice(&h.to_be_bytes());
            general_purpose::STANDARD.encode(bytes)
        };
        let low = make_png(399, 689);
        let high = make_png(798, 1378);
        assert_eq!(png_pixel_dimensions(&low), Some((399, 689)));
        assert_eq!(png_pixel_dimensions(&high), Some((798, 1378)));
        assert!(needs_hidpi_refresh("png", &low, 399.0, 2.0), "1x DIP frame on 2x display needs HiDPI refresh");
        assert!(!needs_hidpi_refresh("png", &high, 399.0, 2.0), "2x physical frame already crisp");
        assert!(!needs_hidpi_refresh("png", &low, 399.0, 1.0), "1x display needs no refresh");
    }
}
