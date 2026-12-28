//! Live preview of a page for the browser pane: `Page.startScreencast`
//! frames streamed over binary Tauri IPC channels (with legacy `browser_frame`
//! event fallback when no channel is attached), while navigation, loading, and
//! console events keep the pane's chrome current without blocking frames.
//!
//! Architecture (Phases 1–3):
//! - Full-duplex multiplexed CDP (`PageConnection` / `PageHandle`): concurrent
//!   startup pipelining, non-blocking `Page.captureScreenshot` settles,
//!   non-blocking `Page.getNavigationHistory` / `document.title`, and
//!   fire-and-forget input & frame ACKs with zero head-of-line blocking.
//! - Hybrid motion + lossless still strategy: live motion runs as crisp
//!   full-resolution JPEG (`quality: 92` in PNG mode, `config.quality` in JPEG
//!   mode), and whenever motion settles (140 ms quiet timer, first frame, load
//!   finished, or resize/reconfigure), a non-blocking generation-guarded
//!   `Page.captureScreenshot` delivers a native-DPR lossless PNG (for `"png"`
//!   mode) or HiDPI JPEG (for `"jpeg"` mode on Retina displays).
//! - Pre-decode raw-base64 deduplication skips identical frames before base64
//!   decoding and immediately ACKs Chromium.
//! - End-to-end ACK backpressure (`MAX_IN_FLIGHT_FRAMES = 2`) with a
//!   latest-wins `pending` slot and 250 ms safety timeout keeps latency flat
//!   without ever wedging Chromium.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

use super::cdp::{connect_target_id, list_page_targets, resolve_target_id, PageConnection, PageHandle};
use super::{BrowserError, BrowserResult, BrowserRuntime, CONSOLE_ENTRY_EVENT, FRAME_EVENT, PAGE_STATE_EVENT, SCREENCAST_STATE_EVENT};

/// Ceiling on screencast frame dimensions in device pixels, aligned with the
/// frontend's `MAX_FRAME_SIDE` on both axes.
const MAX_WIDTH: u32 = 3840;
const MAX_HEIGHT: u32 = 3840;
const DEFAULT_JPEG_QUALITY: u8 = 94;
const LIVE_MOTION_JPEG_QUALITY: u8 = 75;
const HIDPI_REFRESH_DELAY: Duration = Duration::from_millis(140);
const LIVE_CALL_TIMEOUT: Duration = Duration::from_secs(15);
const NETWORK_REQUEST_CAP: usize = 512;
const NETWORK_REQUEST_EVICT_BATCH: usize = 128;
const RECONNECT_BACKOFFS: [Duration; 2] = [Duration::from_millis(300), Duration::from_millis(800)];
const CONSOLE_INFO_FLUSH_INTERVAL: Duration = Duration::from_millis(100);
const CONSOLE_INFO_MAX_BATCH: usize = 20;
const VISUAL_HOOK_MOTION_INTERVAL: Duration = Duration::from_millis(500);

/// Maximum unacknowledged binary frames in flight to the WebView per page.
pub(crate) const MAX_IN_FLIGHT_FRAMES: usize = 2;
/// Safety timeout so a hidden/slow/detached tab can never wedge the stream.
pub(crate) const ACK_SAFETY_TIMEOUT: Duration = Duration::from_millis(250);

// ---------------------------------------------------------------------------
// Shared 16-byte binary wire contract (matches `frontend-stream` byte-for-byte)
// ---------------------------------------------------------------------------

pub const BINARY_FRAME_MAGIC: u8 = 0x54; // 'T'
pub const BINARY_FRAME_VERSION: u8 = 1;
pub const BINARY_FORMAT_JPEG: u8 = 1;
pub const BINARY_FORMAT_PNG: u8 = 2;
pub const BINARY_FLAG_LIVE: u8 = 0x00;
pub const BINARY_FLAG_HIDPI_STILL: u8 = 0x01;
pub const BINARY_HEADER_LEN: usize = 16;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FrameMetadata {
    pub width: f64,
    pub height: f64,
    pub page_scale_factor: f64,
    pub offset_top: f64,
    pub scroll_offset_x: f64,
    pub scroll_offset_y: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedBinaryFrame {
    pub format: u8,
    pub flags: u8,
    pub seq: u32,
    pub metadata: FrameMetadata,
    pub image_bytes: Vec<u8>,
}

pub fn format_code_for(format: &str) -> u8 {
    if format.eq_ignore_ascii_case("png") {
        BINARY_FORMAT_PNG
    } else {
        BINARY_FORMAT_JPEG
    }
}

/// Encode a screencast frame into the shared 16-byte little-endian binary wire
/// packet: header (16B) + UTF-8 JSON metadata + raw JPEG/PNG bytes.
pub fn encode_binary_frame(
    format: u8,
    flags: u8,
    seq: u32,
    meta: &FrameMetadata,
    image_bytes: &[u8],
) -> Vec<u8> {
    let meta_json = serde_json::to_vec(meta).unwrap_or_else(|_| b"{}".to_vec());
    let meta_len = meta_json.len() as u32;
    let mut packet = Vec::with_capacity(BINARY_HEADER_LEN + meta_json.len() + image_bytes.len());
    packet.push(BINARY_FRAME_MAGIC);
    packet.push(BINARY_FRAME_VERSION);
    packet.push(format);
    packet.push(flags);
    packet.extend_from_slice(&seq.to_le_bytes());
    packet.extend_from_slice(&meta_len.to_le_bytes());
    packet.extend_from_slice(&0u32.to_le_bytes());
    packet.extend_from_slice(&meta_json);
    packet.extend_from_slice(image_bytes);
    packet
}

/// Decode a 16-byte little-endian binary wire packet.
pub fn decode_binary_frame(packet: &[u8]) -> Result<DecodedBinaryFrame, String> {
    if packet.len() < BINARY_HEADER_LEN {
        return Err(format!("binary frame too short: {} bytes", packet.len()));
    }
    if packet[0] != BINARY_FRAME_MAGIC {
        return Err(format!("invalid binary frame magic: 0x{:02x}", packet[0]));
    }
    if packet[1] != BINARY_FRAME_VERSION {
        return Err(format!("unsupported binary frame version: {}", packet[1]));
    }
    let format = packet[2];
    if format != BINARY_FORMAT_JPEG && format != BINARY_FORMAT_PNG {
        return Err(format!("unknown binary frame format: {format}"));
    }
    let flags = packet[3];
    let seq = u32::from_le_bytes([packet[4], packet[5], packet[6], packet[7]]);
    let meta_len = u32::from_le_bytes([packet[8], packet[9], packet[10], packet[11]]) as usize;
    let meta_end = BINARY_HEADER_LEN
        .checked_add(meta_len)
        .ok_or_else(|| "metadata length overflow".to_string())?;
    if packet.len() < meta_end {
        return Err(format!("binary frame truncated: expected at least {meta_end} bytes, got {}", packet.len()));
    }
    let metadata: FrameMetadata = serde_json::from_slice(&packet[BINARY_HEADER_LEN..meta_end])
        .map_err(|e| format!("invalid frame metadata JSON: {e}"))?;
    let image_bytes = packet[meta_end..].to_vec();
    Ok(DecodedBinaryFrame { format, flags, seq, metadata, image_bytes })
}

// ---------------------------------------------------------------------------
// Config & Event Payloads
// ---------------------------------------------------------------------------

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
    pub start_offset_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_headers: Option<HashMap<String, String>>,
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

/// Binary packet sink for an attached WebView channel (or test receiver).
/// Returns `false` when the receiver has closed.
pub type BinaryFrameSink = Arc<dyn Fn(Vec<u8>) -> bool + Send + Sync>;

#[derive(Debug, Clone)]
pub(crate) enum ChannelNotice {
    Ack { seq: u32 },
    Detached,
}

struct Subscriber {
    sink: BinaryFrameSink,
    last_acked_seq: u32,
}

#[derive(Default)]
struct PageChannelState {
    subscribers: HashMap<String, Subscriber>,
    latest_packet: Option<Vec<u8>>,
    listener: Option<(u64, mpsc::UnboundedSender<ChannelNotice>)>,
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
    /// Attached binary Tauri Channel receivers and cached latest frame per page.
    channels: Mutex<HashMap<String, PageChannelState>>,
}

impl Screencasts {
    pub fn is_live(&self, page_id: &str) -> bool {
        self.stops.lock().unwrap_or_else(|e| e.into_inner()).contains_key(page_id)
    }

    pub fn frame_count(&self, page_id: &str) -> u64 {
        self.frames.lock().unwrap_or_else(|e| e.into_inner()).get(page_id).copied().unwrap_or(0)
    }

    /// Attach a binary frame receiver for `page_id` keyed by `token`.
    /// Immediately replays the cached latest binary packet (if any) so
    /// remounted views paint on frame 0.
    pub fn attach_channel(&self, page_id: &str, token: &str, sink: BinaryFrameSink) {
        let cached = {
            let mut channels = self.channels.lock().unwrap_or_else(|e| e.into_inner());
            let entry = channels.entry(page_id.to_string()).or_default();
            entry.subscribers.insert(token.to_string(), Subscriber { sink: sink.clone(), last_acked_seq: 0 });
            entry.latest_packet.clone()
        };
        if let Some(packet) = cached {
            if !sink(packet) {
                self.detach_channel(page_id, token);
            }
        }
    }

    /// Record client receipt/decode of `seq` for end-to-end backpressure credit release.
    pub fn ack_channel(&self, page_id: &str, token: &str, seq: u32) {
        let listener = {
            let mut channels = self.channels.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = channels.get_mut(page_id) else { return };
            if let Some(sub) = entry.subscribers.get_mut(token) {
                if seq > sub.last_acked_seq {
                    sub.last_acked_seq = seq;
                }
            }
            entry.listener.as_ref().map(|(_, tx)| tx.clone())
        };
        if let Some(tx) = listener {
            let _ = tx.send(ChannelNotice::Ack { seq });
        }
    }

    /// Remove the binary channel subscription for `(page_id, token)`.
    pub fn detach_channel(&self, page_id: &str, token: &str) {
        let listener = {
            let mut channels = self.channels.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = channels.get_mut(page_id) else { return };
            entry.subscribers.remove(token);
            let listener = entry.listener.as_ref().map(|(_, tx)| tx.clone());
            if entry.subscribers.is_empty() && entry.listener.is_none() {
                channels.remove(page_id);
            }
            listener
        };
        if let Some(tx) = listener {
            let _ = tx.send(ChannelNotice::Detached);
        }
    }

    pub(crate) fn has_binary_channels(&self, page_id: &str) -> bool {
        self.channels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(page_id)
            .is_some_and(|entry| !entry.subscribers.is_empty())
    }

    /// Store `packet` as the page's cached latest frame and send it to all
    /// attached binary channel subscribers. Prunes any closed subscribers.
    /// Returns `true` if at least one subscriber accepted the frame.
    pub(crate) fn broadcast_binary_frame(&self, page_id: &str, packet: Vec<u8>) -> bool {
        let targets: Vec<(String, BinaryFrameSink)> = {
            let mut channels = self.channels.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = channels.get_mut(page_id) else { return false };
            entry.latest_packet = Some(packet.clone());
            entry
                .subscribers
                .iter()
                .map(|(tok, sub)| (tok.clone(), sub.sink.clone()))
                .collect()
        };
        if targets.is_empty() {
            return false;
        }
        let mut delivered = false;
        let mut dead = Vec::new();
        let last_idx = targets.len() - 1;
        let mut packet = Some(packet);
        for (idx, (token, sink)) in targets.into_iter().enumerate() {
            let bytes = if idx == last_idx {
                packet.take().unwrap()
            } else {
                packet.as_ref().unwrap().clone()
            };
            if sink(bytes) {
                delivered = true;
            } else {
                dead.push(token);
            }
        }
        if !dead.is_empty() {
            let mut channels = self.channels.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = channels.get_mut(page_id) {
                for token in dead {
                    entry.subscribers.remove(&token);
                }
            }
        }
        delivered
    }

    fn register_channel_listener(
        &self,
        page_id: &str,
        generation: u64,
        tx: mpsc::UnboundedSender<ChannelNotice>,
    ) {
        let mut channels = self.channels.lock().unwrap_or_else(|e| e.into_inner());
        let entry = channels.entry(page_id.to_string()).or_default();
        entry.listener = Some((generation, tx));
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

    /// Start streaming a page with default settings (lossless PNG at rest, no initial viewport override).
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
        let (channel_tx, mut channel_rx) = mpsc::unbounded_channel();
        let generation = self.generations.fetch_add(1, Ordering::Relaxed) + 1;
        if let Some((_, old_stop)) = self.stops.lock().unwrap_or_else(|e| e.into_inner()).insert(page_id.to_string(), (generation, stop_tx)) {
            let _ = old_stop.send(true);
        }
        self.inputs.lock().unwrap_or_else(|e| e.into_inner()).insert(page_id.to_string(), (generation, input_tx));
        self.register_channel_listener(page_id, generation, channel_tx);
        let page_id = page_id.to_string();
        let owner = rt.clone();
        tauri::async_runtime::spawn(async move {
            let outcome = stream_with_reconnect(&owner, &page_id, port, &cdp_target_id, config, &mut stop_rx, &mut input_rx, &mut channel_rx).await;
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
        let mut channels = self.channels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = channels.get_mut(page_id) {
            if entry.listener.as_ref().is_some_and(|(owner, _)| *owner == generation) {
                entry.listener = None;
            }
        }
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
        if channels.get(page_id).is_some_and(|entry| entry.subscribers.is_empty()) {
            channels.remove(page_id);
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
        self.channels.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TrackedNetworkRequest {
    pub method: String,
    pub url: String,
    pub started_ms: u64,
    pub resource_type: Option<String>,
    pub request_headers: Option<HashMap<String, String>>,
}

// ---------------------------------------------------------------------------
// Pre-decode Raw-Base64 Frame Deduplication
// ---------------------------------------------------------------------------

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn meta_bits(m: &FrameMetadata) -> [u64; 6] {
    [
        m.width.to_bits(),
        m.height.to_bits(),
        m.page_scale_factor.to_bits(),
        m.offset_top.to_bits(),
        m.scroll_offset_x.to_bits(),
        m.scroll_offset_y.to_bits(),
    ]
}

#[derive(Debug, Default)]
pub(crate) struct FrameDedup {
    last_len: usize,
    last_hash: u64,
    last_data: String,
    last_meta: Option<[u64; 6]>,
}

impl FrameDedup {
    /// Returns `true` when raw base64 payload + frame metadata are identical to
    /// the last emitted live frame (allowing us to skip base64 decode & emit).
    pub(crate) fn check_and_update(&mut self, data_b64: &str, meta: &FrameMetadata) -> bool {
        let bits = meta_bits(meta);
        let len = data_b64.len();
        let hash = fnv1a_64(data_b64.as_bytes());
        if self.last_meta == Some(bits)
            && self.last_len == len
            && self.last_hash == hash
            && self.last_data == data_b64
        {
            return true;
        }
        self.last_len = len;
        self.last_hash = hash;
        self.last_data.clear();
        self.last_data.push_str(data_b64);
        self.last_meta = Some(bits);
        false
    }

    pub(crate) fn reset(&mut self) {
        self.last_len = 0;
        self.last_hash = 0;
        self.last_data.clear();
        self.last_meta = None;
    }
}

// ---------------------------------------------------------------------------
// End-to-End ACK Backpressure + Latest-Wins Pending Slot
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct QueuedFrame {
    pub(crate) format: String,
    pub(crate) flags: u8,
    pub(crate) metadata: FrameMetadata,
    pub(crate) data_b64: String,
    pub(crate) cdp_session_id: Option<Value>,
}

#[derive(Debug)]
pub(crate) struct DispatchDecision {
    pub(crate) to_send: Option<(u32, QueuedFrame)>,
    pub(crate) cdp_acks: Vec<Value>,
    #[allow(dead_code)]
    pub(crate) superseded: bool,
}

impl DispatchDecision {
    fn empty() -> Self {
        Self { to_send: None, cdp_acks: Vec::new(), superseded: false }
    }
}

struct InFlightEntry {
    seq: u32,
    sent_at: tokio::time::Instant,
}

pub(crate) struct FramePacer {
    next_seq: u32,
    in_flight: VecDeque<InFlightEntry>,
    pending: Option<QueuedFrame>,
}

impl FramePacer {
    pub(crate) fn new() -> Self {
        Self {
            next_seq: 0,
            in_flight: VecDeque::new(),
            pending: None,
        }
    }

    fn alloc_seq(&mut self) -> u32 {
        self.next_seq = self.next_seq.wrapping_add(1);
        if self.next_seq == 0 {
            self.next_seq = 1;
        }
        self.next_seq
    }

    /// Submit a newly arrived frame. Always releases Chromium's CDP ACK
    /// immediately so Chrome's 60 FPS capture loop never stalls waiting on the
    /// WebView; dispatches immediately while `in_flight < MAX_IN_FLIGHT_FRAMES`,
    /// otherwise overwrites the single latest-wins `pending` slot so the next
    /// client ACK drains the freshest frame with zero sawtooth lag.
    pub(crate) fn submit(&mut self, mut frame: QueuedFrame, now: tokio::time::Instant) -> DispatchDecision {
        let cdp_acks: Vec<Value> = frame.cdp_session_id.take().into_iter().collect();
        if self.in_flight.len() < MAX_IN_FLIGHT_FRAMES {
            let seq = self.alloc_seq();
            self.in_flight.push_back(InFlightEntry { seq, sent_at: now });
            DispatchDecision {
                to_send: Some((seq, frame)),
                cdp_acks,
                superseded: false,
            }
        } else {
            let superseded = self.pending.replace(frame).is_some();
            DispatchDecision {
                to_send: None,
                cdp_acks,
                superseded,
            }
        }
    }

    /// Release in-flight credits up to `acked_seq` and drain `pending` if a
    /// slot opened.
    pub(crate) fn on_ack(&mut self, acked_seq: u32, now: tokio::time::Instant) -> DispatchDecision {
        while let Some(front) = self.in_flight.front() {
            if acked_seq.wrapping_sub(front.seq) < (u32::MAX / 2) {
                self.in_flight.pop_front();
            } else {
                break;
            }
        }
        self.try_drain_pending(now)
    }

    /// Expire any in-flight frames older than `ACK_SAFETY_TIMEOUT` so a
    /// slow/hidden tab can never wedge the stream.
    pub(crate) fn on_timeout(&mut self, now: tokio::time::Instant) -> DispatchDecision {
        while let Some(front) = self.in_flight.front() {
            if now.saturating_duration_since(front.sent_at) >= ACK_SAFETY_TIMEOUT {
                self.in_flight.pop_front();
            } else {
                break;
            }
        }
        self.try_drain_pending(now)
    }

    fn try_drain_pending(&mut self, now: tokio::time::Instant) -> DispatchDecision {
        if self.in_flight.len() < MAX_IN_FLIGHT_FRAMES {
            if let Some(frame) = self.pending.take() {
                let seq = self.alloc_seq();
                self.in_flight.push_back(InFlightEntry { seq, sent_at: now });
                let cdp_acks = frame.cdp_session_id.clone().into_iter().collect();
                return DispatchDecision {
                    to_send: Some((seq, frame)),
                    cdp_acks,
                    superseded: false,
                };
            }
        }
        DispatchDecision::empty()
    }

    pub(crate) fn drop_in_flight(&mut self, seq: u32) {
        self.in_flight.retain(|entry| entry.seq != seq);
    }

    pub(crate) fn next_timeout(&self) -> Option<tokio::time::Instant> {
        self.in_flight.front().map(|entry| entry.sent_at + ACK_SAFETY_TIMEOUT)
    }

    pub(crate) fn clear_and_release_acks(&mut self) -> Vec<Value> {
        self.in_flight.clear();
        self.pending
            .take()
            .and_then(|frame| frame.cdp_session_id)
            .into_iter()
            .collect()
    }

    pub(crate) fn in_flight_len(&self) -> usize {
        self.in_flight.len()
    }

    pub(crate) fn has_pending(&self) -> bool {
        self.pending.is_some()
    }
}

// ---------------------------------------------------------------------------
// Console Info Batcher
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ConsoleBatcher {
    pending_info: VecDeque<ConsoleEntryPayload>,
    flush_at: Option<tokio::time::Instant>,
}

impl ConsoleBatcher {
    fn push(&mut self, rt: &BrowserRuntime, entry: ConsoleEntryPayload) {
        if entry.level == "error" || entry.level == "warning" {
            rt.emit(CONSOLE_ENTRY_EVENT, entry);
            return;
        }
        if self.pending_info.len() >= CONSOLE_INFO_MAX_BATCH {
            self.pending_info.pop_front();
        }
        self.pending_info.push_back(entry);
        if self.flush_at.is_none() {
            self.flush_at = Some(tokio::time::Instant::now() + CONSOLE_INFO_FLUSH_INTERVAL);
        }
    }

    fn flush(&mut self, rt: &BrowserRuntime) {
        self.flush_at = None;
        while let Some(entry) = self.pending_info.pop_front() {
            rt.emit(CONSOLE_ENTRY_EVENT, entry);
        }
    }
}

// ---------------------------------------------------------------------------
// Stream State & Hybrid Settle Helpers
// ---------------------------------------------------------------------------

enum SettleResult {
    Frame {
        generation: u64,
        format: String,
        data: String,
        metadata: FrameMetadata,
    },
    Ended {
        generation: u64,
    },
    Fatal(String),
}

/// Whether the page is loading, shared with the tasks that tell the window. Such a task first asks the page for its
/// history, and the page may finish loading meanwhile: what was true when the task began would then arrive last and stay.
#[derive(Clone, Default)]
struct PageLoading(Arc<Mutex<bool>>);

impl PageLoading {
    fn set(&self, loading: bool) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = loading;
    }

    /// Hands `send` what is true now. It cannot change until `send` returns, so an older state is never sent after a newer one.
    fn tell(&self, send: impl FnOnce(bool)) {
        send(*self.0.lock().unwrap_or_else(|e| e.into_inner()));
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
    loading: PageLoading,
    hidpi_refresh_at: Option<tokio::time::Instant>,
    network_requests: HashMap<String, TrackedNetworkRequest>,
    network_request_order: VecDeque<String>,
    stream_started_ms: u64,
    frame_generation: Arc<AtomicU64>,
    last_settle_generation: Option<u64>,
    first_frame_seen: bool,
    last_input_at: Option<tokio::time::Instant>,
    dedup: FrameDedup,
    last_visual_hook_at: Option<tokio::time::Instant>,
    last_target_reconcile_at: Option<tokio::time::Instant>,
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
            loading: PageLoading::default(),
            hidpi_refresh_at: None,
            network_requests: HashMap::new(),
            network_request_order: VecDeque::new(),
            stream_started_ms: now_ms(),
            frame_generation: Arc::new(AtomicU64::new(0)),
            last_settle_generation: None,
            first_frame_seen: false,
            last_input_at: None,
            dedup: FrameDedup::default(),
            last_visual_hook_at: None,
            last_target_reconcile_at: None,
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

    fn metadata(&self) -> FrameMetadata {
        FrameMetadata {
            width: self.css_width,
            height: self.css_height,
            page_scale_factor: self.page_scale_factor,
            offset_top: self.offset_top,
            scroll_offset_x: self.scroll_offset_x,
            scroll_offset_y: self.scroll_offset_y,
        }
    }

    /// Whether a settled `Page.captureScreenshot` still is needed when motion stops:
    /// - `"png"` mode ("PNG (Crisp)"): ALWAYS settle to lossless native-DPR PNG
    ///   (because live motion streams as JPEG for responsiveness).
    /// - `"jpeg"` mode ("JPEG (Fast)"): settle on Retina (`dpr > 1.05`) for crisp HiDPI JPEG.
    fn needs_settle_capture(&self) -> bool {
        self.format == "png" || self.device_scale_factor > 1.05
    }

    fn arm_hidpi_refresh(&mut self) {
        if self.needs_settle_capture() {
            self.hidpi_refresh_at = Some(tokio::time::Instant::now() + HIDPI_REFRESH_DELAY);
        }
    }

    fn bump_generation(&mut self) -> u64 {
        self.frame_generation.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Cancel any in-flight settle capture and re-arm the quiet timer when a
    /// non-duplicate live screencast frame arrives (regardless of whether
    /// Chrome updated `metadata.scrollOffsetY` yet).
    fn on_live_frame_for_settle(&mut self) {
        self.bump_generation();
        self.last_settle_generation = None;
        if self.needs_settle_capture() {
            self.arm_hidpi_refresh();
        } else {
            self.hidpi_refresh_at = None;
        }
    }

    /// Cancel any in-flight settle capture and defer the next settle while
    /// wheel, click/drag, or keyboard input is active.
    fn record_active_input(&mut self, now: tokio::time::Instant) {
        self.last_input_at = Some(now);
        self.bump_generation();
        self.last_settle_generation = None;
        self.arm_hidpi_refresh();
    }

    fn is_input_active(&self, now: tokio::time::Instant) -> bool {
        self.last_input_at
            .is_some_and(|t| now.saturating_duration_since(t) < HIDPI_REFRESH_DELAY)
    }

    fn live_jpeg_quality(&self) -> u8 {
        if self.format == "png" {
            LIVE_MOTION_JPEG_QUALITY
        } else {
            self.quality
        }
    }

    fn screencast_start_params(&self) -> Value {
        json!({
            "format": "jpeg",
            "quality": self.live_jpeg_quality(),
            "maxWidth": MAX_WIDTH,
            "maxHeight": MAX_HEIGHT,
            "everyNthFrame": 1,
        })
    }

    fn restart_screencast_nonblocking(&self, connection: &PageConnection) -> Result<(), String> {
        if let Err(err) = connection.send_fire_and_forget("Page.stopScreencast", json!({})) {
            if is_connection_fatal(&err) {
                return Err(err);
            }
        }
        if let Err(err) = connection.send_fire_and_forget("Page.startScreencast", self.screencast_start_params()) {
            if is_connection_fatal(&err) {
                return Err(err);
            }
        }
        Ok(())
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
            self.dedup.reset();
            self.bump_generation();
            self.arm_hidpi_refresh();
        } else if method == "Emulation.clearDeviceMetricsOverride" {
            self.device_scale_factor = 1.0;
            self.dedup.reset();
            self.bump_generation();
            if self.needs_settle_capture() {
                self.arm_hidpi_refresh();
            } else {
                self.hidpi_refresh_at = None;
            }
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
#[cfg(test)]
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
#[cfg(test)]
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

/// Capture a settled HiDPI still (`Page.captureScreenshot`) guarded by
/// `frame_generation`. Returns `Ok(None)` if any newer live frame incremented
/// `frame_generation` while the screenshot was in flight.
pub(crate) async fn capture_settle_if_fresh(
    handle: &PageHandle,
    frame_generation: &AtomicU64,
    expected_generation: u64,
    format: &str,
    quality: u8,
) -> Result<Option<String>, String> {
    let mut params = json!({
        "format": format,
        "fromSurface": true,
    });
    if format == "jpeg" {
        params["quality"] = json!(quality);
    }
    let reply = handle.call("Page.captureScreenshot", params).await?;
    if frame_generation.load(Ordering::Acquire) != expected_generation {
        return Ok(None);
    }
    Ok(reply
        .get("data")
        .and_then(Value::as_str)
        .filter(|d| !d.is_empty())
        .map(str::to_string))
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

const MAX_CAPTURED_HEADERS: usize = 16;

fn sanitize_headers(raw: Option<&Value>) -> Option<HashMap<String, String>> {
    let obj = raw?.as_object()?;
    let mut out = HashMap::new();
    for (k, v) in obj {
        if out.len() >= MAX_CAPTURED_HEADERS {
            break;
        }
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "cookie" | "set-cookie" | "authorization" | "proxy-authorization"
        ) {
            continue;
        }
        let val_str = match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let truncated: String = val_str.chars().take(256).collect();
        out.insert(k.clone(), truncated);
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Parse CDP console, exception, log, and network failure events into a
/// normalized `ConsoleEntryPayload` for the `browser_console_entry` event.
pub(crate) fn parse_console_entry(
    page_id: &str,
    method: &str,
    params: &Value,
    network_requests: &HashMap<String, TrackedNetworkRequest>,
    stream_started_ms: u64,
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
                start_offset_ms: None,
                resource_type: None,
                request_headers: None,
                response_headers: None,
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
                start_offset_ms: None,
                resource_type: None,
                request_headers: None,
                response_headers: None,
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
                start_offset_ms: None,
                resource_type: None,
                request_headers: None,
                response_headers: None,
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
            let start_offset_ms = tracked.map(|t| t.started_ms.saturating_sub(stream_started_ms));
            let request_headers = tracked.and_then(|t| t.request_headers.clone());
            let response_headers = sanitize_headers(response.get("headers"));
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
                start_offset_ms,
                resource_type,
                request_headers,
                response_headers,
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
            let start_offset_ms = tracked.map(|t| t.started_ms.saturating_sub(stream_started_ms));
            let request_headers = tracked.and_then(|t| t.request_headers.clone());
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
                start_offset_ms,
                resource_type,
                request_headers,
                response_headers: None,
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
#[cfg(test)]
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

#[allow(clippy::too_many_arguments)]
async fn stream_with_reconnect(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    port: u16,
    cdp_target_id: &str,
    config: ScreencastConfig,
    stop: &mut watch::Receiver<bool>,
    inputs: &mut mpsc::UnboundedReceiver<StreamCommand>,
    channel_rx: &mut mpsc::UnboundedReceiver<ChannelNotice>,
) -> Result<(), String> {
    let mut attempt = 0usize;
    loop {
        match stream(rt, page_id, port, cdp_target_id, config.clone(), stop, inputs, channel_rx).await {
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

fn ack_cdp_frames(connection: &PageConnection, session_ids: Vec<Value>) -> Result<(), String> {
    for session_id in session_ids {
        if let Err(err) = connection.send_fire_and_forget("Page.screencastFrameAck", json!({"sessionId": session_id})) {
            if is_connection_fatal(&err) {
                return Err(err);
            }
        }
    }
    Ok(())
}

fn dispatch_binary_decision(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    connection: &PageConnection,
    state: &mut StreamState,
    pacer: &mut FramePacer,
    decision: DispatchDecision,
    now: tokio::time::Instant,
) -> Result<(), String> {
    ack_cdp_frames(connection, decision.cdp_acks)?;
    if let Some((seq, frame)) = decision.to_send {
        match general_purpose::STANDARD.decode(frame.data_b64.as_bytes()) {
            Ok(raw_bytes) => {
                let format_code = format_code_for(&frame.format);
                let packet = encode_binary_frame(format_code, frame.flags, seq, &frame.metadata, &raw_bytes);
                let delivered = rt.screencasts.broadcast_binary_frame(page_id, packet);
                if delivered {
                    rt.screencasts.count_frame(page_id);
                    let is_still = (frame.flags & BINARY_FLAG_HIDPI_STILL) != 0;
                    if rt.has_visual_frame_hook() {
                        let should_notify = is_still
                            || state
                                .last_visual_hook_at
                                .is_none_or(|t| now.saturating_duration_since(t) >= VISUAL_HOOK_MOTION_INTERVAL);
                        if should_notify {
                            state.last_visual_hook_at = Some(now);
                            rt.notify_visual_frame(
                                page_id,
                                &frame.format,
                                &frame.data_b64,
                                frame.metadata.width,
                                frame.metadata.height,
                            );
                        }
                    }
                } else {
                    pacer.drop_in_flight(seq);
                }
            }
            Err(err) => {
                log::debug!("browser screencast {page_id}: invalid base64 frame skipped: {err}");
                pacer.drop_in_flight(seq);
            }
        }
    }
    Ok(())
}

fn spawn_settle_capture(
    connection: &PageConnection,
    state: &mut StreamState,
    settle_tx: &mpsc::UnboundedSender<SettleResult>,
) {
    if !state.needs_settle_capture() || state.css_width <= 0.0 || state.css_height <= 0.0 {
        return;
    }
    let expected_gen = state.frame_generation.load(Ordering::Acquire);
    if state.last_settle_generation == Some(expected_gen) {
        return;
    }
    state.last_settle_generation = Some(expected_gen);
    let handle = connection.handle();
    let gen_arc = state.frame_generation.clone();
    let capture_format = state.format.clone();
    let capture_quality = state.quality;
    let metadata = state.metadata();
    let tx = settle_tx.clone();
    tokio::spawn(async move {
        match capture_settle_if_fresh(&handle, &gen_arc, expected_gen, &capture_format, capture_quality).await {
            Ok(Some(data)) => {
                let _ = tx.send(SettleResult::Frame {
                    generation: expected_gen,
                    format: capture_format,
                    data,
                    metadata,
                });
            }
            Ok(None) => {
                let _ = tx.send(SettleResult::Ended { generation: expected_gen });
            }
            Err(err) if is_connection_fatal(&err) => {
                let _ = tx.send(SettleResult::Fatal(err));
            }
            Err(_) => {
                let _ = tx.send(SettleResult::Ended { generation: expected_gen });
            }
        }
    });
}

fn spawn_emit_page_state(
    rt: Arc<BrowserRuntime>,
    page_id: String,
    handle: PageHandle,
    loading: PageLoading,
    error: Option<String>,
) {
    tokio::spawn(async move {
        let (can_go_back, can_go_forward) = match handle.call("Page.getNavigationHistory", json!({})).await {
            Ok(hist) => {
                let idx = hist.get("currentIndex").and_then(Value::as_i64).unwrap_or(0);
                let len = hist.get("entries").and_then(Value::as_array).map(|a| a.len() as i64).unwrap_or(0);
                (idx > 0, idx + 1 < len)
            }
            Err(_) => (false, false),
        };
        loading.tell(|loading| {
            rt.emit(
                PAGE_STATE_EVENT,
                PageStatePayload {
                    page_id,
                    loading,
                    can_go_back,
                    can_go_forward,
                    error,
                },
            );
        });
    });
}

/// Brings the page's title (and its address, when given) and what the window knows of it up to date.
fn spawn_navigation_sync(
    rt: Arc<BrowserRuntime>,
    page_id: String,
    handle: PageHandle,
    url: Option<String>,
    loading: PageLoading,
) {
    tokio::spawn(async move {
        let (title_res, hist_res) = tokio::join!(
            handle.evaluate("document.title"),
            handle.call("Page.getNavigationHistory", json!({})),
        );
        let title = title_res
            .ok()
            .and_then(|v| v.as_str().map(String::from));
        if rt.pages.update_location(&page_id, url.as_deref(), title.as_deref()).unwrap_or(false) {
            rt.announce_pages();
        }
        let (can_go_back, can_go_forward) = match hist_res {
            Ok(hist) => {
                let idx = hist.get("currentIndex").and_then(Value::as_i64).unwrap_or(0);
                let len = hist.get("entries").and_then(Value::as_array).map(|a| a.len() as i64).unwrap_or(0);
                (idx > 0, idx + 1 < len)
            }
            Err(_) => (false, false),
        };
        loading.tell(|loading| {
            rt.emit(
                PAGE_STATE_EVENT,
                PageStatePayload {
                    page_id,
                    loading,
                    can_go_back,
                    can_go_forward,
                    error: None,
                },
            );
        });
    });
}

fn schedule_target_reconcile(rt: &Arc<BrowserRuntime>, page_id: &str, state: &mut StreamState) {
    let now = tokio::time::Instant::now();
    if state
        .last_target_reconcile_at
        .is_some_and(|t| now.saturating_duration_since(t) < Duration::from_millis(200))
    {
        return;
    }
    state.last_target_reconcile_at = Some(now);
    let rt_clone = rt.clone();
    let page_id_owned = page_id.to_string();
    tokio::spawn(async move {
        // Reconcile twice: once at +150ms (after Chrome registers the new target in
        // agent-browser) and once at +900ms (for redirect titles / self-closed popups).
        for delay_ms in [150u64, 750u64] {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let rt_step = rt_clone.clone();
            let pid = page_id_owned.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                if let Some(page) = rt_step.pages.get(&pid) {
                    if let Ok(session) = rt_step.session_for(&page.profile_id) {
                        let _ = rt_step.reconcile_session(&session, page.workspace_path.as_deref());
                    }
                }
            })
            .await;
        }
    });
}

#[allow(clippy::too_many_arguments)]
async fn stream(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    port: u16,
    cdp_target_id: &str,
    config: ScreencastConfig,
    stop: &mut watch::Receiver<bool>,
    inputs: &mut mpsc::UnboundedReceiver<StreamCommand>,
    channel_rx: &mut mpsc::UnboundedReceiver<ChannelNotice>,
) -> Result<(), String> {
    let (_found, mut connection) = connect_target_id(port, cdp_target_id).await?;
    let mut state = StreamState::from_config(&config);
    let mut pacer = FramePacer::new();
    let mut console_batcher = ConsoleBatcher::default();
    let (settle_tx, mut settle_rx) = mpsc::unbounded_channel::<SettleResult>();

    // Startup pipelining: send all setup CDP commands concurrently in 1 RTT
    // before `Page.startScreencast`.
    let vp_params = config.viewport.as_ref().map(|vp| vp.to_cdp_params());
    let vp_mobile = config.viewport.as_ref().is_some_and(|vp| vp.mobile);
    let (page_enable, _, _, _, _, frame_tree, _, _, _) = tokio::join!(
        connection.call("Page.enable", json!({})),
        connection.call("Target.setDiscoverTargets", json!({"discover": true})),
        connection.call("Runtime.enable", json!({})),
        connection.call("Log.enable", json!({})),
        connection.call("Network.enable", json!({})),
        connection.call("Page.getFrameTree", json!({})),
        connection.call("Emulation.setFocusEmulationEnabled", json!({"enabled": true})),
        async {
            if let Some(params) = vp_params {
                let _ = connection.call("Emulation.setDeviceMetricsOverride", params).await;
            }
        },
        async {
            if vp_mobile {
                let _ = connection.call("Emulation.setTouchEmulationEnabled", json!({"enabled": true})).await;
            }
        },
    );
    page_enable?;
    if let Ok(tree) = frame_tree {
        state.main_frame_id = tree
            .get("frameTree")
            .and_then(|ft| ft.get("frame"))
            .and_then(|f| f.get("id"))
            .and_then(Value::as_str)
            .map(String::from);
    }

    connection.call("Page.startScreencast", state.screencast_start_params()).await?;
    rt.emit(SCREENCAST_STATE_EVENT, StatePayload { page_id: page_id.to_string(), state: "live", message: None });
    spawn_emit_page_state(rt.clone(), page_id.to_string(), connection.handle(), state.loading.clone(), None);
    if state.needs_settle_capture() && state.css_width > 0.0 && state.css_height > 0.0 {
        state.arm_hidpi_refresh();
    }

    loop {
        let hidpi_sleep = async {
            match state.hidpi_refresh_at {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        let ack_timeout_sleep = async {
            match pacer.next_timeout() {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        let console_flush_sleep = async {
            match console_batcher.flush_at {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    console_batcher.flush(rt);
                    let _ = connection.send_fire_and_forget("Page.stopScreencast", json!({}));
                    return Ok(());
                }
            }
            Some(cmd) = inputs.recv() => {
                handle_command(rt, page_id, &connection, &mut state, cmd, inputs, &settle_tx).await?;
            }
            Some(notice) = channel_rx.recv() => {
                let now = tokio::time::Instant::now();
                match notice {
                    ChannelNotice::Ack { seq } => {
                        let decision = pacer.on_ack(seq, now);
                        dispatch_binary_decision(rt, page_id, &connection, &mut state, &mut pacer, decision, now)?;
                    }
                    ChannelNotice::Detached => {
                        if !rt.screencasts.has_binary_channels(page_id) {
                            let held = pacer.clear_and_release_acks();
                            ack_cdp_frames(&connection, held)?;
                        }
                    }
                }
            }
            _ = ack_timeout_sleep => {
                let now = tokio::time::Instant::now();
                let decision = pacer.on_timeout(now);
                dispatch_binary_decision(rt, page_id, &connection, &mut state, &mut pacer, decision, now)?;
            }
            Some(settle_res) = settle_rx.recv() => {
                match settle_res {
                    SettleResult::Fatal(err) => return Err(err),
                    SettleResult::Ended { generation } => {
                        if state.last_settle_generation == Some(generation) {
                            state.last_settle_generation = None;
                        }
                    }
                    SettleResult::Frame { generation, format, data, metadata } => {
                        let now = tokio::time::Instant::now();
                        let stale_gen = state.frame_generation.load(Ordering::Acquire) != generation;
                        let active_motion =
                            state.is_input_active(now) || pacer.in_flight_len() > 0 || pacer.has_pending();
                        if stale_gen || active_motion {
                            if state.last_settle_generation == Some(generation) {
                                state.last_settle_generation = None;
                            }
                            if !stale_gen && active_motion {
                                state.arm_hidpi_refresh();
                            }
                            continue;
                        }
                        if rt.screencasts.has_binary_channels(page_id) {
                            let decision = pacer.submit(
                                QueuedFrame {
                                    format,
                                    flags: BINARY_FLAG_HIDPI_STILL,
                                    metadata,
                                    data_b64: data,
                                    cdp_session_id: None,
                                },
                                now,
                            );
                            dispatch_binary_decision(rt, page_id, &connection, &mut state, &mut pacer, decision, now)?;
                        } else {
                            rt.screencasts.count_frame(page_id);
                            rt.emit(
                                FRAME_EVENT,
                                FramePayload {
                                    page_id: page_id.to_string(),
                                    data,
                                    format,
                                    width: metadata.width,
                                    height: metadata.height,
                                    page_scale_factor: metadata.page_scale_factor,
                                    offset_top: metadata.offset_top,
                                    scroll_offset_x: metadata.scroll_offset_x,
                                    scroll_offset_y: metadata.scroll_offset_y,
                                },
                            );
                        }
                    }
                }
            }
            _ = hidpi_sleep => {
                let now = tokio::time::Instant::now();
                if let Some(last_input) = state.last_input_at {
                    if now.saturating_duration_since(last_input) < HIDPI_REFRESH_DELAY {
                        state.hidpi_refresh_at = Some(last_input + HIDPI_REFRESH_DELAY);
                        continue;
                    }
                }
                state.hidpi_refresh_at = None;
                spawn_settle_capture(&connection, &mut state, &settle_tx);
            }
            _ = console_flush_sleep => {
                console_batcher.flush(rt);
            }
            event = connection.next_event() => {
                let Some((method, params)) = event else {
                    console_batcher.flush(rt);
                    return Err("DevTools connection closed.".into());
                };
                handle_event(rt, page_id, &connection, &mut state, &mut pacer, &mut console_batcher, &settle_tx, &method, params)?;
            }
        }
    }
}

async fn handle_command(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    connection: &PageConnection,
    state: &mut StreamState,
    first: StreamCommand,
    inputs: &mut mpsc::UnboundedReceiver<StreamCommand>,
    settle_tx: &mpsc::UnboundedSender<SettleResult>,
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
                    flush_inputs(connection, state, std::mem::take(&mut input_batch))?;
                }
                let format_changed = state.format != next_cfg.format || state.quality != next_cfg.quality;
                state.format = next_cfg.format;
                state.quality = next_cfg.quality;
                state.dedup.reset();
                state.bump_generation();
                state.last_settle_generation = None;
                if let Some(vp) = &next_cfg.viewport {
                    let cdp_params = vp.to_cdp_params();
                    state.track_emulation_params("Emulation.setDeviceMetricsOverride", &cdp_params);
                    let _ = connection.send_fire_and_forget("Emulation.setDeviceMetricsOverride", cdp_params);
                    let _ = connection.send_fire_and_forget("Emulation.setTouchEmulationEnabled", json!({"enabled": vp.mobile}));
                }
                if format_changed {
                    state.restart_screencast_nonblocking(connection)?;
                }
                if state.needs_settle_capture() {
                    state.arm_hidpi_refresh();
                } else if format_changed {
                    spawn_settle_capture(connection, state, settle_tx);
                }
                rt.emit(SCREENCAST_STATE_EVENT, StatePayload { page_id: page_id.to_string(), state: "live", message: None });
            }
            StreamCommand::Call { method, params, reply } => {
                if !input_batch.is_empty() {
                    flush_inputs(connection, state, std::mem::take(&mut input_batch))?;
                }
                let handle = connection.handle();
                tokio::spawn(async move {
                    let result = handle.call(&method, params).await;
                    let _ = reply.send(result);
                });
            }
        }
    }
    if !input_batch.is_empty() {
        flush_inputs(connection, state, input_batch)?;
    }
    Ok(())
}

fn is_active_gesture_input(method: &str, params: &Value) -> bool {
    match method {
        "Input.dispatchKeyEvent" | "Input.insertText" => true,
        "Input.dispatchMouseEvent" => {
            let ev_type = params.get("type").and_then(Value::as_str).unwrap_or("");
            let buttons = params.get("buttons").and_then(Value::as_u64).unwrap_or(0);
            ev_type != "mouseMoved" || buttons != 0
        }
        _ => false,
    }
}

fn flush_inputs(
    connection: &PageConnection,
    state: &mut StreamState,
    events: Vec<(String, Value)>,
) -> Result<(), String> {
    let mut had_user_input = false;
    let mut had_active_input = false;
    for (method, params) in coalesce_input_events(events) {
        if method.starts_with("Input.") {
            had_user_input = true;
        }
        state.track_emulation_params(&method, &params);
        if is_active_gesture_input(&method, &params) {
            had_active_input = true;
        }
        // Fire-and-forget preserves exact FIFO ordering on the WebSocket writer
        // without blocking between sequential input events.
        if let Err(err) = connection.send_fire_and_forget(&method, params) {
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
    if had_active_input {
        state.record_active_input(tokio::time::Instant::now());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn handle_event(
    rt: &Arc<BrowserRuntime>,
    page_id: &str,
    connection: &PageConnection,
    state: &mut StreamState,
    pacer: &mut FramePacer,
    console_batcher: &mut ConsoleBatcher,
    settle_tx: &mpsc::UnboundedSender<SettleResult>,
    method: &str,
    params: Value,
) -> Result<(), String> {
    match method {
        "Page.screencastFrame" => {
            if let Some((session, payload)) = parse_frame_payload(page_id, "jpeg", &params) {
                if payload.width > 0.0 && payload.height > 0.0 {
                    state.css_width = payload.width;
                    state.css_height = payload.height;
                }
                state.page_scale_factor = payload.page_scale_factor;
                state.offset_top = payload.offset_top;
                state.scroll_offset_x = payload.scroll_offset_x;
                state.scroll_offset_y = payload.scroll_offset_y;

                let metadata = FrameMetadata {
                    width: payload.width,
                    height: payload.height,
                    page_scale_factor: payload.page_scale_factor,
                    offset_top: payload.offset_top,
                    scroll_offset_x: payload.scroll_offset_x,
                    scroll_offset_y: payload.scroll_offset_y,
                };

                // Pre-decode raw-base64 duplicate skip: avoid base64 decode &
                // IPC completely while immediately ACKing Chromium.
                if state.dedup.check_and_update(&payload.data, &metadata) {
                    ack_cdp_frames(connection, vec![session])?;
                    return Ok(());
                }

                let now = tokio::time::Instant::now();
                if !state.first_frame_seen && state.css_width > 0.0 && state.css_height > 0.0 {
                    state.first_frame_seen = true;
                    state.bump_generation();
                    state.last_settle_generation = None;
                    state.hidpi_refresh_at = None;
                    spawn_settle_capture(connection, state, settle_tx);
                } else {
                    state.on_live_frame_for_settle();
                }

                if rt.screencasts.has_binary_channels(page_id) {
                    let decision = pacer.submit(
                        QueuedFrame {
                            format: "jpeg".to_string(),
                            flags: BINARY_FLAG_LIVE,
                            metadata,
                            data_b64: payload.data,
                            cdp_session_id: Some(session),
                        },
                        now,
                    );
                    dispatch_binary_decision(rt, page_id, connection, state, pacer, decision, now)?;
                } else {
                    rt.screencasts.count_frame(page_id);
                    rt.emit(FRAME_EVENT, payload);
                    ack_cdp_frames(connection, vec![session])?;
                }
            }
        }
        "Page.frameStartedLoading" => {
            let frame_id = params.get("frameId").and_then(Value::as_str);
            if state.main_frame_id.is_none() || frame_id == state.main_frame_id.as_deref() {
                state.loading.set(true);
                spawn_emit_page_state(rt.clone(), page_id.to_string(), connection.handle(), state.loading.clone(), None);
            }
        }
        "Page.frameStoppedLoading" | "Page.loadEventFired" => {
            let frame_id = params.get("frameId").and_then(Value::as_str);
            if method == "Page.loadEventFired" || state.main_frame_id.is_none() || frame_id == state.main_frame_id.as_deref() {
                state.loading.set(false);
                // The title too: when the navigation was reported, the page had not been read as far as its title.
                spawn_navigation_sync(rt.clone(), page_id.to_string(), connection.handle(), None, state.loading.clone());
                state.last_settle_generation = None;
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
                state.dedup.reset();
                state.bump_generation();
                state.last_settle_generation = None;
                spawn_navigation_sync(rt.clone(), page_id.to_string(), connection.handle(), url, state.loading.clone());
            }
        }
        "Page.navigatedWithinDocument" => {
            let frame_id = params.get("frameId").and_then(Value::as_str);
            if state.main_frame_id.is_none() || frame_id == state.main_frame_id.as_deref() {
                let url = params.get("url").and_then(Value::as_str).map(String::from);
                state.dedup.reset();
                state.bump_generation();
                state.last_settle_generation = None;
                spawn_navigation_sync(rt.clone(), page_id.to_string(), connection.handle(), url, state.loading.clone());
            }
        }
        "Page.windowOpen" => {
            schedule_target_reconcile(rt, page_id, state);
        }
        "Target.targetCreated" => {
            let is_page = params
                .get("targetInfo")
                .and_then(|ti| ti.get("type"))
                .and_then(Value::as_str)
                == Some("page");
            if is_page {
                schedule_target_reconcile(rt, page_id, state);
            }
        }
        "Target.targetDestroyed" => {
            schedule_target_reconcile(rt, page_id, state);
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
                let request_headers = sanitize_headers(req.get("headers"));
                state.track_network_request(
                    req_id,
                    TrackedNetworkRequest {
                        method: req_method,
                        url: req_url,
                        started_ms: now_ms(),
                        resource_type,
                        request_headers,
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
            if let Some(entry) = parse_console_entry(page_id, method, &params, &state.network_requests, state.stream_started_ms) {
                console_batcher.push(rt, entry);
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
    fn a_page_that_loaded_while_its_history_was_read_is_not_told_as_loading() {
        let loading = PageLoading::default();
        let mut told = Vec::new();
        // The page starts, and a task sets out to say so. It is slow: the page has loaded before it speaks.
        loading.set(true);
        let slow = loading.clone();
        loading.set(false);
        loading.tell(|now| told.push(now));
        slow.tell(|now| told.push(now));
        assert_eq!(told, [false, false], "the late task must not bring the loading bar back");
    }

    #[test]
    fn what_is_told_cannot_change_while_it_is_sent() {
        let loading = PageLoading::default();
        loading.set(true);
        let other = loading.clone();
        let (tried, seen) = std::sync::mpsc::channel();
        let mut finish = None;
        loading.tell(|now| {
            assert!(now);
            finish = Some(std::thread::spawn(move || {
                other.set(false);
                tried.send(()).unwrap();
            }));
            assert!(seen.recv_timeout(Duration::from_millis(50)).is_err(), "it changed before it was sent");
        });
        finish.unwrap().join().unwrap();
        loading.tell(|now| assert!(!now));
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
        let entry = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &err_params, &reqs, 0).unwrap();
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
        let warn = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &warn_params, &reqs, 0).unwrap();
        assert_eq!(warn.level, "warning");
        assert_eq!(warn.text, "Deprecated API");

        let info_params = json!({
            "type": "log",
            "args": [{ "type": "boolean", "value": true }, { "type": "undefined" }]
        });
        let info = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &info_params, &reqs, 0).unwrap();
        assert_eq!(info.level, "info");
        assert_eq!(info.text, "true undefined");

        let assert_params = json!({ "type": "assert", "args": [] });
        let assert_entry = parse_console_entry("bp-1", "Runtime.consoleAPICalled", &assert_params, &reqs, 0).unwrap();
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
        let entry = parse_console_entry("bp-2", "Runtime.exceptionThrown", &params, &reqs, 0).unwrap();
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
        let stream_started = started.saturating_sub(100);
        reqs.insert(
            "req-404".into(),
            TrackedNetworkRequest {
                method: "GET".into(),
                url: "https://api.test/missing".into(),
                started_ms: started,
                resource_type: Some("Fetch".into()),
                request_headers: Some(HashMap::from([("accept".into(), "application/json".into())])),
            },
        );
        reqs.insert(
            "req-500".into(),
            TrackedNetworkRequest {
                method: "POST".into(),
                url: "https://api.test/submit".into(),
                started_ms: started,
                resource_type: Some("XHR".into()),
                request_headers: None,
            },
        );

        let ok_params = json!({
            "requestId": "req-200",
            "response": { "url": "https://api.test/ok", "status": 200, "statusText": "OK" }
        });
        assert_eq!(parse_console_entry("bp-1", "Network.responseReceived", &ok_params, &reqs, stream_started), None);

        let warn_params = json!({
            "requestId": "req-404",
            "type": "Fetch",
            "response": {
                "url": "https://api.test/missing",
                "status": 404,
                "statusText": "Not Found",
                "headers": {
                    "content-type": "application/json",
                    "set-cookie": "secret=1"
                }
            }
        });
        let warn = parse_console_entry("bp-1", "Network.responseReceived", &warn_params, &reqs, stream_started).unwrap();
        assert_eq!(warn.kind, "network");
        assert_eq!(warn.level, "warning");
        assert_eq!(warn.status, Some(404));
        assert_eq!(warn.method.as_deref(), Some("GET"));
        assert_eq!(warn.url.as_deref(), Some("https://api.test/missing"));
        assert_eq!(warn.resource_type.as_deref(), Some("Fetch"));
        assert!(warn.duration_ms.is_some());
        assert_eq!(warn.start_offset_ms, Some(100));
        assert_eq!(
            warn.request_headers.as_ref().and_then(|h| h.get("accept")).map(String::as_str),
            Some("application/json")
        );
        assert_eq!(
            warn.response_headers.as_ref().and_then(|h| h.get("content-type")).map(String::as_str),
            Some("application/json")
        );
        assert!(!warn.response_headers.as_ref().unwrap().contains_key("set-cookie"));
        assert_eq!(warn.error_text, None);
        assert!(warn.text.contains("404"));

        let err_params = json!({
            "requestId": "req-500",
            "response": { "url": "https://api.test/submit", "status": 503, "statusText": "Service Unavailable" }
        });
        let err = parse_console_entry("bp-1", "Network.responseReceived", &err_params, &reqs, stream_started).unwrap();
        assert_eq!(err.kind, "network");
        assert_eq!(err.level, "error");
        assert_eq!(err.status, Some(503));
        assert_eq!(err.method.as_deref(), Some("POST"));
        assert_eq!(err.resource_type.as_deref(), Some("XHR"));

        let fail_params = json!({
            "requestId": "req-500",
            "errorText": "net::ERR_CONNECTION_REFUSED"
        });
        let fail = parse_console_entry("bp-1", "Network.loadingFailed", &fail_params, &reqs, stream_started).unwrap();
        assert_eq!(fail.kind, "network");
        assert_eq!(fail.level, "error");
        assert_eq!(fail.url.as_deref(), Some("https://api.test/submit"));
        assert_eq!(fail.method.as_deref(), Some("POST"));
        assert_eq!(fail.error_text.as_deref(), Some("net::ERR_CONNECTION_REFUSED"));
        assert_eq!(fail.resource_type.as_deref(), Some("XHR"));
        assert!(fail.duration_ms.is_some());
        assert_eq!(fail.start_offset_ms, Some(100));
        assert!(fail.text.contains("net::ERR_CONNECTION_REFUSED"));

        let canceled_params = json!({
            "requestId": "req-500",
            "canceled": true,
            "errorText": "net::ERR_ABORTED"
        });
        assert_eq!(
            parse_console_entry("bp-1", "Network.loadingFailed", &canceled_params, &reqs, stream_started),
            None,
            "canceled navigation/abort requests must not flood the console drawer"
        );
    }

    #[test]
    fn sanitize_headers_redacts_secrets_and_caps_at_16() {
        let mut raw = serde_json::Map::new();
        raw.insert("Cookie".into(), json!("session=secret"));
        raw.insert("Authorization".into(), json!("Bearer secret"));
        for i in 0..24 {
            raw.insert(format!("x-hdr-{i}"), json!(format!("val-{i}")));
        }
        let sanitized = sanitize_headers(Some(&Value::Object(raw))).unwrap();
        assert_eq!(sanitized.len(), 16);
        assert!(!sanitized.contains_key("Cookie"));
        assert!(!sanitized.contains_key("Authorization"));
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
                    request_headers: None,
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

    #[test]
    fn binary_frame_header_round_trip_matches_wire_contract() {
        let meta = FrameMetadata {
            width: 1280.5,
            height: 720.0,
            page_scale_factor: 1.5,
            offset_top: 10.25,
            scroll_offset_x: 4.0,
            scroll_offset_y: 312.75,
        };
        let raw_png = b"\x89PNG\r\n\x1a\nfake-png-body";
        let packet = encode_binary_frame(BINARY_FORMAT_PNG, BINARY_FLAG_HIDPI_STILL, 7, &meta, raw_png);

        // Verify exact 16-byte little-endian header layout.
        assert_eq!(packet[0], 0x54, "byte 0 must be magic 'T'");
        assert_eq!(packet[1], 1, "byte 1 must be version 1");
        assert_eq!(packet[2], 2, "byte 2 must be format 2 (png)");
        assert_eq!(packet[3], 0x01, "byte 3 must have HiDPI settle flag set");
        assert_eq!(u32::from_le_bytes([packet[4], packet[5], packet[6], packet[7]]), 7);
        let meta_len = u32::from_le_bytes([packet[8], packet[9], packet[10], packet[11]]) as usize;
        assert_eq!(u32::from_le_bytes([packet[12], packet[13], packet[14], packet[15]]), 0, "reserved must be 0");

        let meta_json_str = std::str::from_utf8(&packet[16..16 + meta_len]).unwrap();
        let meta_val: Value = serde_json::from_str(meta_json_str).unwrap();
        assert_eq!(meta_val["width"], 1280.5);
        assert_eq!(meta_val["height"], 720.0);
        assert_eq!(meta_val["pageScaleFactor"], 1.5);
        assert_eq!(meta_val["offsetTop"], 10.25);
        assert_eq!(meta_val["scrollOffsetX"], 4.0);
        assert_eq!(meta_val["scrollOffsetY"], 312.75);
        assert_eq!(&packet[16 + meta_len..], raw_png);

        let decoded = decode_binary_frame(&packet).unwrap();
        assert_eq!(decoded.format, BINARY_FORMAT_PNG);
        assert_eq!(decoded.flags, BINARY_FLAG_HIDPI_STILL);
        assert_eq!(decoded.seq, 7);
        assert_eq!(decoded.metadata, meta);
        assert_eq!(decoded.image_bytes, raw_png);

        // Live JPEG motion frame check.
        let jpeg_packet = encode_binary_frame(BINARY_FORMAT_JPEG, BINARY_FLAG_LIVE, 1, &meta, b"\xff\xd8\xff");
        let decoded_jpeg = decode_binary_frame(&jpeg_packet).unwrap();
        assert_eq!(decoded_jpeg.format, BINARY_FORMAT_JPEG);
        assert_eq!(decoded_jpeg.flags, BINARY_FLAG_LIVE);
        assert_eq!(decoded_jpeg.seq, 1);
        assert_eq!(decoded_jpeg.image_bytes, b"\xff\xd8\xff");
    }

    #[test]
    fn pre_decode_frame_dedup_skips_identical_frames_and_detects_changes() {
        let mut dedup = FrameDedup::default();
        let meta = FrameMetadata {
            width: 800.0,
            height: 600.0,
            page_scale_factor: 1.0,
            offset_top: 0.0,
            scroll_offset_x: 0.0,
            scroll_offset_y: 120.0,
        };
        assert!(!dedup.check_and_update("AAAA", &meta), "first frame is never a duplicate");
        assert!(dedup.check_and_update("AAAA", &meta), "identical base64 + metadata must skip");

        // Scroll change invalidates dedup even if pixels match.
        let mut scrolled = meta;
        scrolled.scroll_offset_y = 140.0;
        assert!(!dedup.check_and_update("AAAA", &scrolled), "scroll change must not be deduplicated");
        assert!(dedup.check_and_update("AAAA", &scrolled));

        // Pixel change of identical length invalidates dedup.
        assert!(!dedup.check_and_update("AAAB", &scrolled), "different base64 bytes must not be deduplicated");

        // Reset clears remembered frame.
        dedup.reset();
        assert!(!dedup.check_and_update("AAAB", &scrolled), "after reset, same frame emits again");
    }

    #[test]
    fn backpressure_pacer_supersedes_pending_slot_and_releases_cdp_acks() {
        let mut pacer = FramePacer::new();
        let t0 = tokio::time::Instant::now();
        let mk = |id: u64, data: &str| QueuedFrame {
            format: "jpeg".into(),
            flags: BINARY_FLAG_LIVE,
            metadata: FrameMetadata {
                width: 800.0,
                height: 600.0,
                page_scale_factor: 1.0,
                offset_top: 0.0,
                scroll_offset_x: 0.0,
                scroll_offset_y: 0.0,
            },
            data_b64: data.into(),
            cdp_session_id: Some(json!(id)),
        };

        // Frames 1 and 2 dispatch immediately (MAX_IN_FLIGHT_FRAMES = 2).
        let d1 = pacer.submit(mk(101, "f1"), t0);
        assert_eq!(d1.to_send.as_ref().map(|(seq, f)| (*seq, f.data_b64.as_str())), Some((1, "f1")));
        assert_eq!(d1.cdp_acks, vec![json!(101)]);
        assert!(!d1.superseded);

        let d2 = pacer.submit(mk(102, "f2"), t0);
        assert_eq!(d2.to_send.as_ref().map(|(seq, f)| (*seq, f.data_b64.as_str())), Some((2, "f2")));
        assert_eq!(d2.cdp_acks, vec![json!(102)]);
        assert_eq!(pacer.in_flight_len(), 2);

        // Frame 3 arrives while 2 frames are in flight -> parks in pending and ACKs Chromium 103 immediately so capture never stalls.
        let d3 = pacer.submit(mk(103, "f3"), t0);
        assert!(d3.to_send.is_none());
        assert_eq!(d3.cdp_acks, vec![json!(103)], "Chromium must be ACKed immediately so fresh frames keep arriving");
        assert!(!d3.superseded);
        assert!(pacer.has_pending());

        // Frame 4 arrives before client ACKs -> supersedes Frame 3 in the single latest-wins pending slot and ACKs Chromium 104 immediately.
        let d4 = pacer.submit(mk(104, "f4"), t0);
        assert!(d4.to_send.is_none());
        assert_eq!(d4.cdp_acks, vec![json!(104)]);
        assert!(d4.superseded);

        // Client ACKs seq=1 -> Frame 4 (freshest) drains from pending as seq=3 (CDP ACK already sent).
        let d_ack = pacer.on_ack(1, t0 + Duration::from_millis(10));
        assert_eq!(d_ack.to_send.as_ref().map(|(seq, f)| (*seq, f.data_b64.as_str())), Some((3, "f4")));
        assert!(d_ack.cdp_acks.is_empty());
        assert_eq!(pacer.in_flight_len(), 2);
        assert!(!pacer.has_pending());

        // Frame 5 parks in pending (ACKing 105 immediately); safety timeout (250ms) frees wedged in-flight slots and drains Frame 5.
        let d5 = pacer.submit(mk(105, "f5"), t0 + Duration::from_millis(20));
        assert!(d5.to_send.is_none());
        assert_eq!(d5.cdp_acks, vec![json!(105)]);
        let d_to = pacer.on_timeout(t0 + ACK_SAFETY_TIMEOUT);
        assert_eq!(d_to.to_send.as_ref().map(|(seq, f)| (*seq, f.data_b64.as_str())), Some((4, "f5")));
        assert!(d_to.cdp_acks.is_empty());
    }

    #[test]
    fn binary_channel_attach_replays_cached_frame_immediately() {
        let casts = Screencasts::default();
        let meta = FrameMetadata {
            width: 640.0,
            height: 480.0,
            page_scale_factor: 1.0,
            offset_top: 0.0,
            scroll_offset_x: 0.0,
            scroll_offset_y: 0.0,
        };
        let received_a: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let rec_a = received_a.clone();
        casts.attach_channel(
            "bp-1",
            "tok-a",
            Arc::new(move |pkt| {
                rec_a.lock().unwrap().push(pkt);
                true
            }),
        );
        assert!(casts.has_binary_channels("bp-1"));
        let packet = encode_binary_frame(BINARY_FORMAT_PNG, BINARY_FLAG_HIDPI_STILL, 1, &meta, b"png-data");
        assert!(casts.broadcast_binary_frame("bp-1", packet.clone()));
        assert_eq!(received_a.lock().unwrap().len(), 1);

        // Second view remounts/attaches -> immediately receives cached frame!
        let received_b: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let rec_b = received_b.clone();
        casts.attach_channel(
            "bp-1",
            "tok-b",
            Arc::new(move |pkt| {
                rec_b.lock().unwrap().push(pkt);
                true
            }),
        );
        assert_eq!(received_b.lock().unwrap().len(), 1);
        assert_eq!(received_b.lock().unwrap()[0], packet);

        casts.detach_channel("bp-1", "tok-a");
        casts.detach_channel("bp-1", "tok-b");
        assert!(!casts.has_binary_channels("bp-1"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn generation_guarded_settle_capture_discards_stale_png_on_newer_live_frame() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                if req["method"].as_str() == Some("Page.captureScreenshot") {
                    // Simulate slow screenshot capture while a live frame arrives.
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    let reply = json!({ "id": id, "result": { "data": "iVBORw0KGgo=" } });
                    ws.send(Message::Text(reply.to_string().into())).await.unwrap();
                }
            }
        });

        let conn = PageConnection::connect(&format!("ws://{addr}/devtools/page/test")).await.unwrap();
        let handle = conn.handle();
        let generation = Arc::new(AtomicU64::new(5));

        // Case 1: No newer live frame arrives -> settle PNG is accepted.
        let fresh = capture_settle_if_fresh(&handle, &generation, 5, "png", 94).await.unwrap();
        assert_eq!(fresh.as_deref(), Some("iVBORw0KGgo="));

        // Case 2: A newer live frame increments generation while captureScreenshot is in flight -> discarded!
        let gen_bump = generation.clone();
        let bump_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(15)).await;
            gen_bump.fetch_add(1, Ordering::AcqRel);
        });
        let stale = capture_settle_if_fresh(&handle, &generation, 5, "png", 94).await.unwrap();
        bump_task.await.unwrap();
        assert_eq!(stale, None, "stale settle PNG must be discarded when a newer live frame arrived");

        drop(conn);
        let _ = server.await;
    }

    #[test]
    fn screencast_start_params_always_uses_full_resolution_and_high_quality() {
        let png_state = StreamState::from_config(&ScreencastConfig::default());
        let png_params = png_state.screencast_start_params();
        assert_eq!(png_params["format"], "jpeg");
        assert_eq!(png_params["maxWidth"], MAX_WIDTH);
        assert_eq!(png_params["maxHeight"], MAX_HEIGHT);
        assert_eq!(png_params["everyNthFrame"], 1);
        assert!(
            png_params["quality"].as_u64().unwrap() >= 75,
            "PNG-mode live motion quality must stay >= 75, got {}",
            png_params["quality"]
        );

        let jpeg_cfg = ScreencastConfig::new(
            Some(ScreencastViewport {
                width: 800,
                height: 600,
                device_scale_factor: 2.0,
                mobile: false,
                screen_width: None,
                screen_height: None,
            }),
            Some("jpeg".into()),
            Some(94),
        );
        let jpeg_state = StreamState::from_config(&jpeg_cfg);
        let jpeg_params = jpeg_state.screencast_start_params();
        assert_eq!(jpeg_params["format"], "jpeg");
        assert_eq!(jpeg_params["quality"], 94);
        assert_eq!(jpeg_params["maxWidth"], MAX_WIDTH);
        assert_eq!(jpeg_params["maxHeight"], MAX_HEIGHT);
    }

    #[test]
    fn live_frames_and_active_input_always_cancel_settles_and_rearm_timer() {
        let mut state = StreamState::from_config(&ScreencastConfig::default());
        state.css_width = 800.0;
        state.css_height = 600.0;
        state.scroll_offset_y = 120.0;

        // Simulate an in-flight settle capture at generation 1.
        let g1 = state.bump_generation();
        state.last_settle_generation = Some(g1);
        state.hidpi_refresh_at = None;

        // A non-duplicate live frame with UNCHANGED scrollOffsetY MUST still
        // bump frame_generation, clear last_settle_generation, and re-arm hidpi_refresh_at.
        state.on_live_frame_for_settle();
        let g2 = state.frame_generation.load(Ordering::Acquire);
        assert!(g2 > g1, "any non-duplicate live frame must cancel in-flight settle");
        assert_eq!(state.last_settle_generation, None);
        assert!(state.hidpi_refresh_at.is_some());

        // Wheel / drag / key input MUST cancel settles, record last_input_at, and re-arm timer.
        assert!(is_active_gesture_input("Input.dispatchMouseEvent", &json!({"type": "mouseWheel", "deltaY": 120})));
        assert!(is_active_gesture_input("Input.dispatchMouseEvent", &json!({"type": "mousePressed", "x": 10, "y": 10})));
        assert!(is_active_gesture_input("Input.dispatchMouseEvent", &json!({"type": "mouseMoved", "buttons": 1})));
        assert!(is_active_gesture_input("Input.dispatchKeyEvent", &json!({"type": "keyDown", "key": "PageDown"})));
        assert!(is_active_gesture_input("Input.insertText", &json!({"text": "a"})));
        assert!(!is_active_gesture_input("Input.dispatchMouseEvent", &json!({"type": "mouseMoved", "buttons": 0})));

        state.last_settle_generation = Some(g2);
        state.hidpi_refresh_at = None;
        let t0 = tokio::time::Instant::now();
        state.record_active_input(t0);
        let g3 = state.frame_generation.load(Ordering::Acquire);
        assert!(g3 > g2, "active wheel/pointer/key input must bump frame_generation");
        assert_eq!(state.last_settle_generation, None);
        assert!(state.hidpi_refresh_at.is_some());
        assert!(state.is_input_active(t0 + Duration::from_millis(50)));
        assert!(!state.is_input_active(t0 + HIDPI_REFRESH_DELAY));
    }
}
