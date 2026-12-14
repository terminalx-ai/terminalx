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
use std::time::Duration;

use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

use super::cdp::{connect_target_id, resolve_target_id, PageConnection};
use super::{BrowserError, BrowserResult, BrowserRuntime, FRAME_EVENT, PAGE_STATE_EVENT, SCREENCAST_STATE_EVENT};

/// Ceiling on screencast frame dimensions in device pixels, aligned with the
/// frontend's `MAX_FRAME_SIDE` on both axes.
const MAX_WIDTH: u32 = 3840;
const MAX_HEIGHT: u32 = 3840;
const DEFAULT_JPEG_QUALITY: u8 = 94;
const HIDPI_REFRESH_DELAY: Duration = Duration::from_millis(120);
const LIVE_CALL_TIMEOUT: Duration = Duration::from_secs(15);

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

/// The DevTools commands a browser view may send to its page: the reader's
/// input, and the viewport / emulation settings the view shows it at.
pub const VIEW_METHODS: [&str; 7] = [
    "Input.dispatchMouseEvent",
    "Input.dispatchKeyEvent",
    "Input.insertText",
    "Emulation.setDeviceMetricsOverride",
    "Emulation.clearDeviceMetricsOverride",
    "Emulation.setTouchEmulationEnabled",
    "Emulation.setFocusEmulationEnabled",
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
        self.stops.lock().unwrap_or_else(|e| e.into_inner()).insert(page_id.to_string(), (generation, stop_tx));
        self.inputs.lock().unwrap_or_else(|e| e.into_inner()).insert(page_id.to_string(), (generation, input_tx));
        let page_id = page_id.to_string();
        let owner = rt.clone();
        tauri::async_runtime::spawn(async move {
            let outcome = stream(&owner, &page_id, port, &cdp_target_id, config, &mut stop_rx, &mut input_rx).await;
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

fn is_connection_fatal(err: &str) -> bool {
    err.contains("DevTools connection closed")
        || err.contains("DevTools send failed")
        || err.contains("DevTools read failed")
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
    for (method, params) in coalesce_input_events(events) {
        state.track_emulation_params(&method, &params);
        // A refused event (e.g. a key the page rejects) must not end the preview,
        // but a closed WebSocket must terminate the stream as an error.
        if let Err(err) = call_keeping(connection, &method, params, backlog).await {
            if is_connection_fatal(&err) {
                return Err(err);
            }
        }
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
    if state.css_width <= 0.0 || state.css_height <= 0.0 {
        return Ok(());
    }
    let mut params = json!({
        "format": state.format,
        "fromSurface": true,
    });
    if state.format == "jpeg" {
        params["quality"] = json!(state.quality);
    }
    match call_keeping(connection, "Page.captureScreenshot", params, backlog).await {
        Ok(reply) => {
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
        ] {
            assert!(VIEW_METHODS.contains(&method), "missing {method}");
        }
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
