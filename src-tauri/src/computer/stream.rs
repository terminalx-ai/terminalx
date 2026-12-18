//! Cross-platform live screen frame streaming abstraction, perceptual/byte-block
//! diff gating, bounded ring buffering, and adaptive FPS control.
//!
//! Platform capture adapters (macOS `SCStream`, Windows DXGI Desktop Duplication,
//! Linux X11 MIT-SHM / PipeWire Portal, or polling script fallbacks) feed JPEG
//! keyframes into [`FrameRingBuffer`] or implement [`LiveFrameSource`]. Static
//! desktop frames are dropped before reaching any cloud or local VLM backend.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// Default ring buffer capacity (number of retained keyframes).
pub const DEFAULT_FRAME_RING_CAPACITY: usize = 16;
/// Default number of evenly distributed byte blocks sampled for frame diffing.
pub const DEFAULT_DIFF_SAMPLE_BLOCKS: usize = 64;
/// Default normalized diff threshold `[0.0, 1.0]` below which frames are considered static.
pub const DEFAULT_MIN_DIFF_THRESHOLD: f32 = 0.04;
/// Default idle target frame rate (1 FPS when desktop is static).
pub const DEFAULT_IDLE_FPS: f32 = 1.0;
/// Default active target frame rate (3–5 FPS during motion).
pub const DEFAULT_ACTIVE_FPS: f32 = 3.5;
/// Default burst target frame rate right after high motion or an agent action.
pub const DEFAULT_BURST_FPS: f32 = 5.0;
/// Default diff score that promotes the adaptive FPS controller to active mode.
pub const DEFAULT_MOTION_THRESHOLD: f32 = 0.06;
/// Default diff score that promotes the adaptive FPS controller to burst mode.
pub const DEFAULT_HIGH_MOTION_THRESHOLD: f32 = 0.25;
/// Default cooldown duration (ms) before stepping down from active/burst to idle FPS.
pub const DEFAULT_FPS_COOLDOWN_MS: u64 = 2_500;
/// Default intermediate step-down interval (ms) from burst to active FPS.
pub const DEFAULT_FPS_STEP_DOWN_MS: u64 = 1_000;

/// Target capture scope for a live screen stream.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FrameStreamScope {
    /// Privacy default: capture only the active/selected application window.
    #[default]
    ActiveWindow,
    /// Full display capture (requires explicit user toggle in the HUD).
    FullDisplay,
}

/// Configuration passed to [`LiveFrameSource::start`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStartConfig {
    pub scope: FrameStreamScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_window_id: Option<String>,
    /// Target maximum long edge in pixels (e.g. 1280).
    pub max_long_edge_px: u32,
    /// JPEG compression quality in `1..=100`.
    pub jpeg_quality: u8,
    /// Requested starting frame rate in FPS.
    pub initial_fps: f32,
    /// Whether TerminalX's own HUD/overlay windows must be excluded from capture.
    pub exclude_own_hud: bool,
}

impl Default for StreamStartConfig {
    fn default() -> Self {
        Self {
            scope: FrameStreamScope::ActiveWindow,
            target_window_id: None,
            max_long_edge_px: 1280,
            jpeg_quality: 80,
            initial_fps: DEFAULT_IDLE_FPS,
            exclude_own_hud: true,
        }
    }
}

/// Platform capability flags advertised by a [`LiveFrameSource`] implementation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveStreamCapabilities {
    pub live_stream: bool,
    pub capture_exclusion: bool,
    pub active_window_capture: bool,
    pub max_fps: f32,
    pub backend_name: String,
    pub platform: String,
}

impl Default for LiveStreamCapabilities {
    fn default() -> Self {
        Self {
            live_stream: true,
            capture_exclusion: false,
            active_window_capture: true,
            max_fps: DEFAULT_BURST_FPS,
            backend_name: "generic".to_string(),
            platform: std::env::consts::OS.to_string(),
        }
    }
}

/// A single captured desktop/window JPEG keyframe paired with optional window
/// identity and incremental accessibility tree summary.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedFrame {
    pub seq: u64,
    pub timestamp_ms: u64,
    pub width: u32,
    pub height: u32,
    pub jpeg_bytes: Vec<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ax_summary: Option<String>,
}

impl CapturedFrame {
    /// Returns the encoded JPEG payload size in bytes.
    pub fn size_bytes(&self) -> usize {
        self.jpeg_bytes.len()
    }

    /// Returns true if the frame carries no JPEG bytes or has zero dimensions.
    pub fn is_empty(&self) -> bool {
        self.jpeg_bytes.is_empty() || self.width == 0 || self.height == 0
    }
}

/// Cross-platform interface implemented by OS screen-stream providers
/// (macOS `SCStream`, Windows DXGI, Linux X11/PipeWire, or in-memory/test bridges).
pub trait LiveFrameSource: Send + Sync {
    /// Starts capturing frames under the requested configuration.
    fn start(&mut self, config: StreamStartConfig) -> Result<(), String>;

    /// Stops capturing frames and releases platform capture resources.
    fn stop(&mut self) -> Result<(), String>;

    /// Returns the most recently accepted keyframe, if any.
    fn latest_frame(&self) -> Option<CapturedFrame>;

    /// Reports platform-specific streaming and capture-exclusion capabilities.
    fn capabilities(&self) -> LiveStreamCapabilities;
}

// ---------------------------------------------------------------------------
// FrameDiffGate: Perceptual / Byte-Block Diff Gating
// ---------------------------------------------------------------------------

/// Configuration for [`FrameDiffGate`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameDiffConfig {
    /// Minimum normalized diff score `[0.0, 1.0]` required to accept a frame.
    pub min_diff_threshold: f32,
    /// Optional keepalive interval (ms); forces a keyframe through even when static.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keepalive_interval_ms: Option<u64>,
    /// Whether a change in `ax_summary` passes the gate even when bytes look static.
    pub pass_on_ax_change: bool,
    /// Number of evenly distributed byte blocks sampled per frame.
    pub sample_blocks: usize,
}

impl Default for FrameDiffConfig {
    fn default() -> Self {
        Self {
            min_diff_threshold: DEFAULT_MIN_DIFF_THRESHOLD,
            keepalive_interval_ms: None,
            pass_on_ax_change: true,
            sample_blocks: DEFAULT_DIFF_SAMPLE_BLOCKS,
        }
    }
}

/// Why a frame was accepted or dropped by [`FrameDiffGate`] / [`FrameRingBuffer`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FrameGateReason {
    FirstFrame,
    VisualChange,
    DimensionsChanged,
    WindowChanged,
    AxSummaryChanged,
    KeepaliveInterval,
    Forced,
    StaticDropped,
    RateLimited,
    EmptyDropped,
}

/// Outcome of evaluating a frame against [`FrameDiffGate`].
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffDecision {
    pub accepted: bool,
    pub diff_score: f32,
    pub reason: FrameGateReason,
}

/// Compact multi-block fingerprint of a [`CapturedFrame`] used for fast O(N) diffing.
#[derive(Clone, Debug, PartialEq, Eq)]
struct FrameFingerprint {
    width: u32,
    height: u32,
    byte_len: usize,
    exact_hash: u64,
    window_id_hash: u64,
    ax_summary_hash: u64,
    /// Per-block `(mean_byte, mix_hash)` signatures across `sample_blocks` strata.
    blocks: Vec<(u8, u32)>,
}

impl FrameFingerprint {
    fn compute(frame: &CapturedFrame, sample_blocks: usize) -> Self {
        let num_blocks = sample_blocks.max(1);
        let bytes = &frame.jpeg_bytes;
        let exact_hash = fnv1a_64(bytes);
        let window_id_hash = frame
            .window_id
            .as_deref()
            .map(|s| fnv1a_64(s.as_bytes()))
            .unwrap_or(0);
        let ax_summary_hash = frame
            .ax_summary
            .as_deref()
            .map(|s| fnv1a_64(s.as_bytes()))
            .unwrap_or(0);

        let mut blocks = Vec::with_capacity(num_blocks);
        if bytes.is_empty() {
            blocks.resize(num_blocks, (0, 0));
        } else {
            let len = bytes.len();
            for i in 0..num_blocks {
                let start = (i * len) / num_blocks;
                let end = (((i + 1) * len) / num_blocks).max(start + 1).min(len);
                let slice = &bytes[start..end];
                let mut sum: u64 = 0;
                let mut mix: u32 = 0x811c_9dc5;
                for &b in slice {
                    sum += b as u64;
                    mix ^= b as u32;
                    mix = mix.wrapping_mul(0x0100_0193);
                }
                let mean = (sum / (slice.len() as u64)) as u8;
                blocks.push((mean, mix));
            }
        }

        Self {
            width: frame.width,
            height: frame.height,
            byte_len: bytes.len(),
            exact_hash,
            window_id_hash,
            ax_summary_hash,
            blocks,
        }
    }

    /// Computes a normalized `[0.0, 1.0]` perceptual/byte-block difference score against `other`.
    fn diff_score(&self, other: &Self) -> f32 {
        if self.exact_hash == other.exact_hash
            && self.byte_len == other.byte_len
            && self.width == other.width
            && self.height == other.height
        {
            return 0.0;
        }
        if self.width != other.width || self.height != other.height {
            return 1.0;
        }

        let count = self.blocks.len().min(other.blocks.len()).max(1);
        let mut changed_blocks = 0usize;
        let mut mean_delta_sum = 0.0f64;

        for (&(m1, h1), &(m2, h2)) in self.blocks.iter().zip(other.blocks.iter()) {
            let delta = (m1 as i32 - m2 as i32).unsigned_abs() as f64 / 255.0;
            mean_delta_sum += delta;
            if h1 != h2 {
                changed_blocks += 1;
            }
        }

        let changed_ratio = (changed_blocks as f64) / (count as f64);
        let mean_delta = mean_delta_sum / (count as f64);
        let max_len = self.byte_len.max(other.byte_len).max(1) as f64;
        let len_delta = (self.byte_len.abs_diff(other.byte_len) as f64) / max_len;

        // Weighted blend: block-change coverage dominates, modulated by mean intensity
        // shift and payload size delta (JPEG entropy change).
        let score = (0.55 * changed_ratio) + (0.25 * mean_delta) + (0.20 * len_delta);
        score.clamp(0.0, 1.0) as f32
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Stateful frame diff gate that suppresses redundant static desktop frames.
#[derive(Clone, Debug)]
pub struct FrameDiffGate {
    config: FrameDiffConfig,
    last_accepted: Option<FrameFingerprint>,
    last_accepted_ts_ms: Option<u64>,
}

impl FrameDiffGate {
    pub fn new(config: FrameDiffConfig) -> Self {
        Self {
            config,
            last_accepted: None,
            last_accepted_ts_ms: None,
        }
    }

    pub fn config(&self) -> &FrameDiffConfig {
        &self.config
    }

    /// Resets the gate so the next non-empty frame is treated as a fresh keyframe.
    pub fn reset(&mut self) {
        self.last_accepted = None;
        self.last_accepted_ts_ms = None;
    }

    /// Evaluates whether `frame` has changed enough to pass the gate.
    /// When accepted, records the frame as the new baseline.
    pub fn evaluate(&mut self, frame: &CapturedFrame) -> DiffDecision {
        if frame.is_empty() {
            return DiffDecision {
                accepted: false,
                diff_score: 0.0,
                reason: FrameGateReason::EmptyDropped,
            };
        }

        let fp = FrameFingerprint::compute(frame, self.config.sample_blocks);

        let Some(prev) = &self.last_accepted else {
            self.last_accepted = Some(fp);
            self.last_accepted_ts_ms = Some(frame.timestamp_ms);
            return DiffDecision {
                accepted: true,
                diff_score: 1.0,
                reason: FrameGateReason::FirstFrame,
            };
        };

        if fp.width != prev.width || fp.height != prev.height {
            self.last_accepted = Some(fp);
            self.last_accepted_ts_ms = Some(frame.timestamp_ms);
            return DiffDecision {
                accepted: true,
                diff_score: 1.0,
                reason: FrameGateReason::DimensionsChanged,
            };
        }

        if fp.window_id_hash != prev.window_id_hash {
            self.last_accepted = Some(fp);
            self.last_accepted_ts_ms = Some(frame.timestamp_ms);
            return DiffDecision {
                accepted: true,
                diff_score: 1.0,
                reason: FrameGateReason::WindowChanged,
            };
        }

        let diff_score = fp.diff_score(prev);
        if diff_score >= self.config.min_diff_threshold {
            self.last_accepted = Some(fp);
            self.last_accepted_ts_ms = Some(frame.timestamp_ms);
            return DiffDecision {
                accepted: true,
                diff_score,
                reason: FrameGateReason::VisualChange,
            };
        }

        if self.config.pass_on_ax_change && fp.ax_summary_hash != prev.ax_summary_hash {
            self.last_accepted = Some(fp);
            self.last_accepted_ts_ms = Some(frame.timestamp_ms);
            return DiffDecision {
                accepted: true,
                diff_score: diff_score.max(self.config.min_diff_threshold),
                reason: FrameGateReason::AxSummaryChanged,
            };
        }

        if let (Some(interval_ms), Some(last_ts)) =
            (self.config.keepalive_interval_ms, self.last_accepted_ts_ms)
        {
            if interval_ms > 0 && frame.timestamp_ms.saturating_sub(last_ts) >= interval_ms {
                self.last_accepted = Some(fp);
                self.last_accepted_ts_ms = Some(frame.timestamp_ms);
                return DiffDecision {
                    accepted: true,
                    diff_score,
                    reason: FrameGateReason::KeepaliveInterval,
                };
            }
        }

        DiffDecision {
            accepted: false,
            diff_score,
            reason: FrameGateReason::StaticDropped,
        }
    }

    /// Unconditionally records `frame` as the latest accepted baseline.
    pub fn record_forced(&mut self, frame: &CapturedFrame) {
        if frame.is_empty() {
            return;
        }
        self.last_accepted = Some(FrameFingerprint::compute(frame, self.config.sample_blocks));
        self.last_accepted_ts_ms = Some(frame.timestamp_ms);
    }
}

// ---------------------------------------------------------------------------
// AdaptiveFpsController: 1 FPS Idle -> 3–5 FPS Active Motion
// ---------------------------------------------------------------------------

/// Configuration for [`AdaptiveFpsController`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdaptiveFpsConfig {
    /// Target FPS when the desktop is idle/static (default: 1.0).
    pub idle_fps: f32,
    /// Target FPS during active desktop motion (default: 3.5).
    pub active_fps: f32,
    /// Target FPS immediately after high motion or an agent action (default: 5.0).
    pub burst_fps: f32,
    /// Diff score threshold that promotes idle -> active FPS.
    pub motion_threshold: f32,
    /// Diff score threshold that promotes active/idle -> burst FPS.
    pub high_motion_threshold: f32,
    /// Idle duration (ms) after last motion before returning to `idle_fps`.
    pub cooldown_ms: u64,
    /// Duration (ms) after burst before stepping down to `active_fps`.
    pub step_down_interval_ms: u64,
}

impl Default for AdaptiveFpsConfig {
    fn default() -> Self {
        Self {
            idle_fps: DEFAULT_IDLE_FPS,
            active_fps: DEFAULT_ACTIVE_FPS,
            burst_fps: DEFAULT_BURST_FPS,
            motion_threshold: DEFAULT_MOTION_THRESHOLD,
            high_motion_threshold: DEFAULT_HIGH_MOTION_THRESHOLD,
            cooldown_ms: DEFAULT_FPS_COOLDOWN_MS,
            step_down_interval_ms: DEFAULT_FPS_STEP_DOWN_MS,
        }
    }
}

/// Adapts capture/streaming cadence between `idle_fps` (~1 FPS) and
/// `active_fps`/`burst_fps` (3–5 FPS) based on visual diff scores and actions.
#[derive(Clone, Debug)]
pub struct AdaptiveFpsController {
    config: AdaptiveFpsConfig,
    current_fps: f32,
    last_motion_ms: Option<u64>,
    last_burst_ms: Option<u64>,
    last_emitted_ms: Option<u64>,
}

impl AdaptiveFpsController {
    pub fn new(config: AdaptiveFpsConfig) -> Self {
        let idle = sanitize_fps(config.idle_fps, DEFAULT_IDLE_FPS);
        Self {
            config,
            current_fps: idle,
            last_motion_ms: None,
            last_burst_ms: None,
            last_emitted_ms: None,
        }
    }

    pub fn config(&self) -> &AdaptiveFpsConfig {
        &self.config
    }

    pub fn current_fps(&self) -> f32 {
        self.current_fps
    }

    /// Minimum spacing in milliseconds between emitted frames at the current FPS.
    pub fn target_interval_ms(&self) -> u64 {
        let fps = sanitize_fps(self.current_fps, DEFAULT_IDLE_FPS);
        ((1_000.0 / fps).round() as u64).max(1)
    }

    /// Returns `true` if emitting a frame at `now_ms` respects the current FPS ceiling.
    pub fn should_emit_at(&self, now_ms: u64) -> bool {
        let Some(last) = self.last_emitted_ms else {
            return true;
        };
        now_ms.saturating_sub(last) >= self.target_interval_ms()
    }

    /// Immediately boosts cadence to `burst_fps` (e.g. right after dispatching a click/type).
    pub fn notify_action_dispatched(&mut self, now_ms: u64) {
        let burst = sanitize_fps(self.config.burst_fps, DEFAULT_BURST_FPS);
        self.current_fps = burst;
        self.last_motion_ms = Some(now_ms);
        self.last_burst_ms = Some(now_ms);
    }

    /// Updates target FPS given a frame observation at `now_ms`.
    pub fn record_observation(&mut self, now_ms: u64, diff_score: f32, emitted: bool) {
        let idle = sanitize_fps(self.config.idle_fps, DEFAULT_IDLE_FPS);
        let active = sanitize_fps(self.config.active_fps, DEFAULT_ACTIVE_FPS).max(idle);
        let burst = sanitize_fps(self.config.burst_fps, DEFAULT_BURST_FPS).max(active);

        if diff_score >= self.config.high_motion_threshold {
            self.current_fps = burst;
            self.last_motion_ms = Some(now_ms);
            self.last_burst_ms = Some(now_ms);
        } else if diff_score >= self.config.motion_threshold {
            self.last_motion_ms = Some(now_ms);
            // Stay in burst if still inside burst hold window; otherwise use active FPS.
            let in_burst = self
                .last_burst_ms
                .is_some_and(|t| now_ms.saturating_sub(t) < self.config.step_down_interval_ms);
            self.current_fps = if in_burst { burst } else { active };
        } else {
            self.decay_at(now_ms, idle, active, burst);
        }

        if emitted {
            self.last_emitted_ms = Some(now_ms);
        }
    }

    /// Advances cooldown decay without a new motion event.
    pub fn tick(&mut self, now_ms: u64) {
        let idle = sanitize_fps(self.config.idle_fps, DEFAULT_IDLE_FPS);
        let active = sanitize_fps(self.config.active_fps, DEFAULT_ACTIVE_FPS).max(idle);
        let burst = sanitize_fps(self.config.burst_fps, DEFAULT_BURST_FPS).max(active);
        self.decay_at(now_ms, idle, active, burst);
    }

    /// Resets controller back to idle cadence.
    pub fn reset(&mut self) {
        self.current_fps = sanitize_fps(self.config.idle_fps, DEFAULT_IDLE_FPS);
        self.last_motion_ms = None;
        self.last_burst_ms = None;
        self.last_emitted_ms = None;
    }

    fn decay_at(&mut self, now_ms: u64, idle: f32, active: f32, burst: f32) {
        let Some(last_motion) = self.last_motion_ms else {
            self.current_fps = idle;
            return;
        };
        let elapsed_since_motion = now_ms.saturating_sub(last_motion);
        if elapsed_since_motion >= self.config.cooldown_ms {
            self.current_fps = idle;
            self.last_burst_ms = None;
        } else if let Some(last_burst) = self.last_burst_ms {
            if now_ms.saturating_sub(last_burst) >= self.config.step_down_interval_ms {
                self.current_fps = active;
            } else {
                self.current_fps = burst;
            }
        } else {
            self.current_fps = active;
        }
    }
}

fn sanitize_fps(fps: f32, fallback: f32) -> f32 {
    if fps.is_finite() && fps > 0.0 {
        fps.clamp(0.1, 60.0)
    } else {
        fallback
    }
}

// ---------------------------------------------------------------------------
// FrameRingBuffer: Thread-Safe Bounded Keyframe Buffer with Diff + FPS Gating
// ---------------------------------------------------------------------------

/// Result of attempting to push a frame into [`FrameRingBuffer`].
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FramePushOutcome {
    pub accepted: bool,
    pub seq: u64,
    pub diff_score: f32,
    pub reason: FrameGateReason,
    pub target_fps: f32,
}

/// Runtime telemetry snapshot for [`FrameRingBuffer`].
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameBufferStats {
    pub total_pushed: u64,
    pub total_accepted: u64,
    pub total_dropped_static: u64,
    pub total_dropped_rate_limit: u64,
    pub total_evicted: u64,
    pub current_len: usize,
    pub capacity: usize,
    pub current_fps: f32,
    pub last_diff_score: f32,
}

struct FrameRingInner {
    capacity: usize,
    frames: VecDeque<CapturedFrame>,
    gate: FrameDiffGate,
    fps: AdaptiveFpsController,
    stats: FrameBufferStats,
}

/// Thread-safe bounded ring buffer combining [`FrameDiffGate`] and
/// [`AdaptiveFpsController`] so downstream realtime drivers only transmit
/// meaningful, rate-shaped keyframes.
pub struct FrameRingBuffer {
    inner: Mutex<FrameRingInner>,
}

impl FrameRingBuffer {
    pub fn new(
        capacity: usize,
        diff_config: FrameDiffConfig,
        fps_config: AdaptiveFpsConfig,
    ) -> Self {
        let cap = capacity.max(1);
        let fps = AdaptiveFpsController::new(fps_config);
        let initial_fps = fps.current_fps();
        Self {
            inner: Mutex::new(FrameRingInner {
                capacity: cap,
                frames: VecDeque::with_capacity(cap),
                gate: FrameDiffGate::new(diff_config),
                fps,
                stats: FrameBufferStats {
                    capacity: cap,
                    current_fps: initial_fps,
                    ..Default::default()
                },
            }),
        }
    }

    pub fn with_defaults() -> Self {
        Self::new(
            DEFAULT_FRAME_RING_CAPACITY,
            FrameDiffConfig::default(),
            AdaptiveFpsConfig::default(),
        )
    }

    /// Evaluates diff gating and adaptive FPS pacing before buffering `frame`.
    pub fn push(&self, frame: CapturedFrame) -> FramePushOutcome {
        let mut inner = self.inner.lock();
        inner.stats.total_pushed = inner.stats.total_pushed.saturating_add(1);
        let seq = frame.seq;
        let ts = frame.timestamp_ms;

        if frame.is_empty() {
            inner.stats.total_dropped_static = inner.stats.total_dropped_static.saturating_add(1);
            inner.fps.tick(ts);
            inner.stats.current_fps = inner.fps.current_fps();
            return FramePushOutcome {
                accepted: false,
                seq,
                diff_score: 0.0,
                reason: FrameGateReason::EmptyDropped,
                target_fps: inner.fps.current_fps(),
            };
        }

        // Rate-limit check BEFORE mutating the diff baseline, except allow the very
        // first frame immediately.
        let is_first = inner.frames.is_empty() && inner.stats.total_accepted == 0;
        if !is_first && !inner.fps.should_emit_at(ts) {
            inner.stats.total_dropped_rate_limit =
                inner.stats.total_dropped_rate_limit.saturating_add(1);
            return FramePushOutcome {
                accepted: false,
                seq,
                diff_score: inner.stats.last_diff_score,
                reason: FrameGateReason::RateLimited,
                target_fps: inner.fps.current_fps(),
            };
        }

        let decision = inner.gate.evaluate(&frame);
        inner.stats.last_diff_score = decision.diff_score;

        if !decision.accepted {
            inner.stats.total_dropped_static = inner.stats.total_dropped_static.saturating_add(1);
            inner.fps.record_observation(ts, decision.diff_score, false);
            inner.stats.current_fps = inner.fps.current_fps();
            return FramePushOutcome {
                accepted: false,
                seq,
                diff_score: decision.diff_score,
                reason: decision.reason,
                target_fps: inner.fps.current_fps(),
            };
        }

        inner.fps.record_observation(ts, decision.diff_score, true);
        if inner.frames.len() >= inner.capacity {
            inner.frames.pop_front();
            inner.stats.total_evicted = inner.stats.total_evicted.saturating_add(1);
        }
        inner.frames.push_back(frame);
        inner.stats.total_accepted = inner.stats.total_accepted.saturating_add(1);
        inner.stats.current_len = inner.frames.len();
        inner.stats.current_fps = inner.fps.current_fps();

        FramePushOutcome {
            accepted: true,
            seq,
            diff_score: decision.diff_score,
            reason: decision.reason,
            target_fps: inner.fps.current_fps(),
        }
    }

    /// Forces a keyframe into the ring buffer (bypassing diff/rate gates), e.g. for
    /// immediate post-action verification or explicit user snapshot requests.
    pub fn push_force(&self, frame: CapturedFrame) -> FramePushOutcome {
        let mut inner = self.inner.lock();
        inner.stats.total_pushed = inner.stats.total_pushed.saturating_add(1);
        let seq = frame.seq;
        let ts = frame.timestamp_ms;

        if frame.is_empty() {
            return FramePushOutcome {
                accepted: false,
                seq,
                diff_score: 0.0,
                reason: FrameGateReason::EmptyDropped,
                target_fps: inner.fps.current_fps(),
            };
        }

        inner.gate.record_forced(&frame);
        inner.fps.record_observation(ts, 1.0, true);
        if inner.frames.len() >= inner.capacity {
            inner.frames.pop_front();
            inner.stats.total_evicted = inner.stats.total_evicted.saturating_add(1);
        }
        inner.frames.push_back(frame);
        inner.stats.total_accepted = inner.stats.total_accepted.saturating_add(1);
        inner.stats.current_len = inner.frames.len();
        inner.stats.current_fps = inner.fps.current_fps();
        inner.stats.last_diff_score = 1.0;

        FramePushOutcome {
            accepted: true,
            seq,
            diff_score: 1.0,
            reason: FrameGateReason::Forced,
            target_fps: inner.fps.current_fps(),
        }
    }

    /// Signals that an agent desktop action was dispatched, boosting adaptive FPS.
    pub fn notify_action(&self, now_ms: u64) {
        let mut inner = self.inner.lock();
        inner.fps.notify_action_dispatched(now_ms);
        inner.stats.current_fps = inner.fps.current_fps();
    }

    /// Returns the latest buffered frame, if any.
    pub fn latest(&self) -> Option<CapturedFrame> {
        self.inner.lock().frames.back().cloned()
    }

    /// Returns all buffered frames whose `seq` is strictly greater than `after_seq`.
    pub fn since_seq(&self, after_seq: u64) -> Vec<CapturedFrame> {
        self.inner
            .lock()
            .frames
            .iter()
            .filter(|f| f.seq > after_seq)
            .cloned()
            .collect()
    }

    /// Returns a snapshot of all retained frames in chronological order.
    pub fn snapshot_frames(&self) -> Vec<CapturedFrame> {
        self.inner.lock().frames.iter().cloned().collect()
    }

    /// Returns current ring buffer and gating statistics.
    pub fn stats(&self) -> FrameBufferStats {
        self.inner.lock().stats.clone()
    }

    /// Clears buffered frames and resets diff/FPS state.
    pub fn clear(&self) {
        let mut inner = self.inner.lock();
        inner.frames.clear();
        inner.gate.reset();
        inner.fps.reset();
        inner.stats.current_len = 0;
        inner.stats.current_fps = inner.fps.current_fps();
    }
}

/// Push-based [`LiveFrameSource`] backed by a shared [`FrameRingBuffer`].
/// Platform capture workers (e.g. macOS `SCStream` receiver or test harnesses)
/// push captured frames into the ring buffer while consumers poll `latest_frame`.
pub struct PushFrameSource {
    ring: Arc<FrameRingBuffer>,
    capabilities: LiveStreamCapabilities,
    running: AtomicBool,
    active_config: Mutex<Option<StreamStartConfig>>,
}

impl PushFrameSource {
    pub fn new(ring: Arc<FrameRingBuffer>, capabilities: LiveStreamCapabilities) -> Self {
        Self {
            ring,
            capabilities,
            running: AtomicBool::new(false),
            active_config: Mutex::new(None),
        }
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Acquire)
    }

    pub fn active_config(&self) -> Option<StreamStartConfig> {
        self.active_config.lock().clone()
    }

    pub fn ring(&self) -> &Arc<FrameRingBuffer> {
        &self.ring
    }

    /// Pushes a frame from the capture producer if the stream is currently running.
    pub fn ingest_frame(&self, frame: CapturedFrame) -> Option<FramePushOutcome> {
        if !self.is_running() {
            return None;
        }
        Some(self.ring.push(frame))
    }
}

impl LiveFrameSource for PushFrameSource {
    fn start(&mut self, config: StreamStartConfig) -> Result<(), String> {
        *self.active_config.lock() = Some(config);
        self.running.store(true, Ordering::Release);
        Ok(())
    }

    fn stop(&mut self) -> Result<(), String> {
        self.running.store(false, Ordering::Release);
        Ok(())
    }

    fn latest_frame(&self) -> Option<CapturedFrame> {
        self.ring.latest()
    }

    fn capabilities(&self) -> LiveStreamCapabilities {
        self.capabilities.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_frame(seq: u64, ts_ms: u64, fill: u8, len: usize) -> CapturedFrame {
        let mut bytes = vec![fill; len];
        // Include standard JPEG SOI/EOI markers so payloads look realistic.
        if len >= 4 {
            bytes[0] = 0xFF;
            bytes[1] = 0xD8;
            bytes[len - 2] = 0xFF;
            bytes[len - 1] = 0xD9;
        }
        CapturedFrame {
            seq,
            timestamp_ms: ts_ms,
            width: 1280,
            height: 720,
            jpeg_bytes: bytes,
            window_id: Some("win-1".into()),
            app_name: Some("Chrome".into()),
            ax_summary: Some("AXWindow: Docs".into()),
        }
    }

    #[test]
    fn diff_gate_drops_identical_static_frames_and_passes_visual_changes() {
        let mut gate = FrameDiffGate::new(FrameDiffConfig::default());

        let f1 = synthetic_frame(1, 0, 0x20, 4096);
        let d1 = gate.evaluate(&f1);
        assert!(d1.accepted);
        assert_eq!(d1.reason, FrameGateReason::FirstFrame);

        // Identical frame should be dropped with diff_score == 0.0.
        let f2 = synthetic_frame(2, 500, 0x20, 4096);
        let d2 = gate.evaluate(&f2);
        assert!(!d2.accepted);
        assert_eq!(d2.reason, FrameGateReason::StaticDropped);
        assert_eq!(d2.diff_score, 0.0);

        // Distinct visual frame should pass.
        let f3 = synthetic_frame(3, 1_000, 0xA5, 4300);
        let d3 = gate.evaluate(&f3);
        assert!(d3.accepted);
        assert_eq!(d3.reason, FrameGateReason::VisualChange);
        assert!(d3.diff_score > 0.5);
    }

    #[test]
    fn diff_gate_passes_on_window_dimension_ax_and_keepalive_changes() {
        let mut gate = FrameDiffGate::new(FrameDiffConfig {
            keepalive_interval_ms: Some(5_000),
            ..Default::default()
        });

        let base = synthetic_frame(1, 0, 0x33, 2048);
        assert!(gate.evaluate(&base).accepted);

        // Same pixels, changed AX summary -> passes.
        let mut ax_changed = base.clone();
        ax_changed.seq = 2;
        ax_changed.timestamp_ms = 1_000;
        ax_changed.ax_summary = Some("AXWindow: Submit Dialog".into());
        let d_ax = gate.evaluate(&ax_changed);
        assert!(d_ax.accepted);
        assert_eq!(d_ax.reason, FrameGateReason::AxSummaryChanged);

        // Same pixels and AX, changed window_id -> passes.
        let mut win_changed = ax_changed.clone();
        win_changed.seq = 3;
        win_changed.timestamp_ms = 2_000;
        win_changed.window_id = Some("win-2".into());
        let d_win = gate.evaluate(&win_changed);
        assert!(d_win.accepted);
        assert_eq!(d_win.reason, FrameGateReason::WindowChanged);

        // Same everything, elapsed >= keepalive_interval_ms -> passes.
        let mut keepalive = win_changed.clone();
        keepalive.seq = 4;
        keepalive.timestamp_ms = 7_500;
        let d_ka = gate.evaluate(&keepalive);
        assert!(d_ka.accepted);
        assert_eq!(d_ka.reason, FrameGateReason::KeepaliveInterval);
    }

    #[test]
    fn adaptive_fps_ramps_from_idle_to_active_and_burst_then_cools_down() {
        let mut ctrl = AdaptiveFpsController::new(AdaptiveFpsConfig {
            idle_fps: 1.0,
            active_fps: 3.5,
            burst_fps: 5.0,
            motion_threshold: 0.06,
            high_motion_threshold: 0.25,
            cooldown_ms: 2_500,
            step_down_interval_ms: 1_000,
        });

        assert_eq!(ctrl.current_fps(), 1.0);
        assert_eq!(ctrl.target_interval_ms(), 1_000);

        // Moderate motion -> 3.5 FPS.
        ctrl.record_observation(1_000, 0.12, true);
        assert_eq!(ctrl.current_fps(), 3.5);
        assert!(!ctrl.should_emit_at(1_100));
        assert!(ctrl.should_emit_at(1_300));

        // High motion -> 5.0 FPS (200 ms interval).
        ctrl.record_observation(1_300, 0.40, true);
        assert_eq!(ctrl.current_fps(), 5.0);
        assert_eq!(ctrl.target_interval_ms(), 200);

        // After step_down_interval_ms (1000ms) with static frames -> steps down to active (3.5 FPS).
        ctrl.record_observation(2_400, 0.0, false);
        assert_eq!(ctrl.current_fps(), 3.5);

        // After full cooldown_ms (2500ms since 1300ms => 3800ms) -> returns to idle (1.0 FPS).
        ctrl.record_observation(3_900, 0.0, false);
        assert_eq!(ctrl.current_fps(), 1.0);

        // Action dispatch immediately boosts back to burst FPS.
        ctrl.notify_action_dispatched(4_000);
        assert_eq!(ctrl.current_fps(), 5.0);
    }

    #[test]
    fn frame_ring_buffer_gates_static_frames_enforces_rate_limit_and_evicts_oldest() {
        let ring = FrameRingBuffer::new(
            3,
            FrameDiffConfig::default(),
            AdaptiveFpsConfig {
                idle_fps: 1.0,
                active_fps: 4.0,
                burst_fps: 5.0,
                ..Default::default()
            },
        );

        // First frame always accepted (jumps to burst 5 FPS => 200ms spacing because diff=1.0).
        let o1 = ring.push(synthetic_frame(1, 0, 0x10, 2048));
        assert!(o1.accepted);
        assert_eq!(o1.target_fps, 5.0);

        // Too soon (50ms < 200ms) -> rate limited.
        let o2 = ring.push(synthetic_frame(2, 50, 0x20, 2048));
        assert!(!o2.accepted);
        assert_eq!(o2.reason, FrameGateReason::RateLimited);

        // After 250ms, identical bytes -> dropped as static.
        let o3 = ring.push(synthetic_frame(3, 250, 0x10, 2048));
        assert!(!o3.accepted);
        assert_eq!(o3.reason, FrameGateReason::StaticDropped);

        // Push 3 distinct frames spaced by 300ms -> buffer capacity 3 evicts seq 1.
        assert!(ring.push(synthetic_frame(4, 300, 0x40, 2100)).accepted);
        assert!(ring.push(synthetic_frame(5, 600, 0x70, 2200)).accepted);
        assert!(ring.push(synthetic_frame(6, 900, 0xB0, 2300)).accepted);

        let retained: Vec<u64> = ring.snapshot_frames().into_iter().map(|f| f.seq).collect();
        assert_eq!(retained, vec![4, 5, 6]);
        assert_eq!(ring.latest().unwrap().seq, 6);
        assert_eq!(
            ring.since_seq(4).into_iter().map(|f| f.seq).collect::<Vec<_>>(),
            vec![5, 6]
        );

        let stats = ring.stats();
        assert_eq!(stats.total_pushed, 6);
        assert_eq!(stats.total_accepted, 4);
        assert_eq!(stats.total_dropped_static, 1);
        assert_eq!(stats.total_dropped_rate_limit, 1);
        assert_eq!(stats.total_evicted, 1);
        assert_eq!(stats.current_len, 3);
    }

    #[test]
    fn push_frame_source_lifecycle() {
        let ring = Arc::new(FrameRingBuffer::with_defaults());
        let mut src = PushFrameSource::new(ring, LiveStreamCapabilities::default());

        assert!(!src.is_running());
        assert!(src.ingest_frame(synthetic_frame(1, 0, 0x10, 1024)).is_none());

        src.start(StreamStartConfig::default()).unwrap();
        assert!(src.is_running());
        let outcome = src.ingest_frame(synthetic_frame(2, 100, 0x10, 1024)).unwrap();
        assert!(outcome.accepted);
        assert_eq!(src.latest_frame().unwrap().seq, 2);

        src.stop().unwrap();
        assert!(!src.is_running());
        assert!(src.ingest_frame(synthetic_frame(3, 500, 0x99, 1024)).is_none());
    }
}
