//! Low-CPU, low-memory adaptive screencast engine for iOS & Android Simulators.
//!
//! Performance optimizations over naive polling or continuous H.264 pipelines:
//! 1. Single reference-counted capture task per `(platform, device_id)`.
//! 2. Adaptive FPS:
//!    - Active interaction burst (`180ms`, ~5.5 FPS) for 2.5s after any input/action.
//!    - Normal changing UI (`420ms`, ~2.4 FPS).
//!    - Idle static screen backoff (`1100ms`, ~0.9 FPS) after 3 identical frames.
//! 3. Fast 64-bit FNV-1a raw-byte frame deduplication: when nothing changed on
//!    screen, base64 encoding and Tauri IPC emission are skipped completely.
//! 4. Single-slot latest-frame cache (no growing frame buffers) + immediate
//!    shutdown & temp-file cleanup when no frontend subscriber is visible.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use tokio::sync::{watch, Notify};

use super::devices::{capture_android_stream_frame, capture_frame, sanitize_filename};
use super::ios_native::{capture_ios_jpeg, NativeCapture};
use super::{
    device_key, Platform, SimulatorError, SimulatorFramePayload, SimulatorResult, SimulatorRuntime,
    SimulatorStatePayload, FRAME_EVENT, STATE_EVENT,
};

// Native iOS IOSurface polling uses `IOSurfaceGetSeed()` (~100ns when static, ~2.5ms when changed),
// enabling silky ~35–40 FPS during animation and ~0% CPU at rest.
const IOS_NATIVE_ACTIVE_INTERVAL: Duration = Duration::from_millis(25);
const IOS_NATIVE_NORMAL_INTERVAL: Duration = Duration::from_millis(50);
const IOS_NATIVE_IDLE_INTERVAL: Duration = Duration::from_millis(140);

// CLI fallback intervals (when native CoreSimulator frameworks aren't present).
const IOS_CLI_ACTIVE_INTERVAL: Duration = Duration::from_millis(180);
const IOS_CLI_NORMAL_INTERVAL: Duration = Duration::from_millis(420);

// Direct ADB TCP framebuffer + GPU Metal JPEG downscale (~28 KB frames).
const ANDROID_ACTIVE_INTERVAL: Duration = Duration::from_millis(30);
const ANDROID_NORMAL_INTERVAL: Duration = Duration::from_millis(140);
const ANDROID_IDLE_INTERVAL: Duration = Duration::from_millis(450);

const ACTIVE_BURST_WINDOW: Duration = Duration::from_secs(3);
const IDLE_AFTER_UNCHANGED: u32 = 8;

struct StreamEntry {
    generation: u64,
    stop_tx: watch::Sender<bool>,
    bump: Arc<Notify>,
    last_activity: Arc<Mutex<Instant>>,
    last_frame: Arc<Mutex<Option<SimulatorFramePayload>>>,
}

#[derive(Default)]
pub struct SimulatorStreams {
    active: Mutex<HashMap<String, StreamEntry>>,
    generations: AtomicU64,
}

impl SimulatorStreams {
    pub fn active_keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect();
        keys.sort();
        keys
    }

    /// Wake a running stream into active burst FPS (e.g. immediately after a tap, swipe, or URL open).
    pub fn bump_activity(&self, key: &str) {
        if let Some(entry) = self.active.lock().unwrap_or_else(|e| e.into_inner()).get(key) {
            *entry.last_activity.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
            entry.bump.notify_one();
        }
    }

    pub fn last_frame(&self, key: &str) -> Option<SimulatorFramePayload> {
        self.active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .and_then(|e| e.last_frame.lock().unwrap_or_else(|e| e.into_inner()).clone())
    }

    /// Save a screenshot instantly from the live stream's cached frame when available (0 extra CPU),
    /// otherwise fall back to a serialized one-shot capture.
    pub fn save_screenshot(
        &self,
        platform: Platform,
        device_id: &str,
        out_path: Option<&std::path::Path>,
    ) -> SimulatorResult<(std::path::PathBuf, u32, u32)> {
        let key = device_key(platform, device_id);
        if let Some(cached) = self.last_frame(&key) {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&cached.data) {
                let ext = if cached.mime == "image/png" { "png" } else { "jpg" };
                let dest = match out_path {
                    Some(p) => p.to_path_buf(),
                    None => {
                        let ts = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis())
                            .unwrap_or(0);
                        std::env::temp_dir().join(format!("terminalx-sim-{}-{ts}.{ext}", platform.as_str()))
                    }
                };
                if let Some(parent) = dest.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                std::fs::write(&dest, &bytes).map_err(|e| {
                    SimulatorError::new("simulator_io_error", format!("Failed to write {}: {e}", dest.display()))
                })?;
                return Ok((dest, cached.width, cached.height));
            }
        }
        super::devices::save_screenshot(platform, device_id, out_path)
    }

    pub fn start(&self, rt: Arc<SimulatorRuntime>, platform: Platform, device_id: &str) -> SimulatorResult<()> {
        let key = device_key(platform, device_id);
        {
            let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&key) {
                // Re-emit the cached latest frame immediately for newly mounted viewers, and bump activity.
                if let Some(frame) = existing.last_frame.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                    rt.emit(FRAME_EVENT, frame);
                }
                *existing.last_activity.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
                existing.bump.notify_one();
                return Ok(());
            }
        }

        let (stop_tx, stop_rx) = watch::channel(false);
        let bump = Arc::new(Notify::new());
        let last_activity = Arc::new(Mutex::new(Instant::now()));
        let last_frame: Arc<Mutex<Option<SimulatorFramePayload>>> = Arc::new(Mutex::new(None));
        let generation = self.generations.fetch_add(1, Ordering::Relaxed) + 1;

        {
            let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                key.clone(),
                StreamEntry {
                    generation,
                    stop_tx,
                    bump: bump.clone(),
                    last_activity: last_activity.clone(),
                    last_frame: last_frame.clone(),
                },
            );
        }

        let dev_id = device_id.to_string();
        let owner = rt.clone();
        tauri::async_runtime::spawn(async move {
            run_stream_loop(
                owner.clone(),
                platform,
                dev_id.clone(),
                key.clone(),
                stop_rx,
                bump,
                last_activity,
                last_frame,
            )
            .await;
            owner.streams.retire(&key, generation);
            owner.emit(
                STATE_EVENT,
                SimulatorStatePayload {
                    device_key: key,
                    platform,
                    device_id: dev_id,
                    state: "stopped",
                    idle: true,
                    message: None,
                },
            );
        });

        Ok(())
    }

    pub fn stop(&self, key: &str) {
        if let Some(entry) = self.active.lock().unwrap_or_else(|e| e.into_inner()).remove(key) {
            let _ = entry.stop_tx.send(true);
            entry.bump.notify_one();
        }
    }

    pub fn stop_all(&self) {
        let entries: Vec<StreamEntry> = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, e)| e)
            .collect();
        for entry in entries {
            let _ = entry.stop_tx.send(true);
            entry.bump.notify_one();
        }
    }

    fn retire(&self, key: &str, generation: u64) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if guard.get(key).is_some_and(|e| e.generation == generation) {
            guard.remove(key);
        }
    }
}

/// Fast 64-bit FNV-1a hash over raw frame bytes to detect static screens with zero decoding.
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    // Sample every byte for small/medium frames; for very large frames step by 4 for microseconds-level speed.
    let step = if bytes.len() > 200_000 { 4 } else { 1 };
    let mut i = 0;
    while i < bytes.len() {
        hash ^= bytes[i] as u64;
        hash = hash.wrapping_mul(0x100000001b3);
        i += step;
    }
    hash ^ (bytes.len() as u64)
}

#[allow(clippy::too_many_arguments)]
async fn run_stream_loop(
    rt: Arc<SimulatorRuntime>,
    platform: Platform,
    device_id: String,
    key: String,
    mut stop_rx: watch::Receiver<bool>,
    bump: Arc<Notify>,
    last_activity: Arc<Mutex<Instant>>,
    last_frame: Arc<Mutex<Option<SimulatorFramePayload>>>,
) {
    let ios_tmp = std::env::temp_dir().join(format!(
        "terminalx-sim-live-{}-{}.jpg",
        std::process::id(),
        sanitize_filename(&device_id)
    ));

    rt.emit(
        STATE_EVENT,
        SimulatorStatePayload {
            device_key: key.clone(),
            platform,
            device_id: device_id.clone(),
            state: "connecting",
            idle: false,
            message: None,
        },
    );

    let mut last_hash: Option<u64> = None;
    let mut last_ios_seed: u32 = 0;
    let mut ios_used_native = false;
    let mut last_android_raw_hash: Option<u64> = None;
    let mut unchanged_streak: u32 = 0;
    let mut consecutive_errors: u32 = 0;
    let mut reported_live = false;
    let mut reported_idle = false;

    loop {
        if *stop_rx.borrow() {
            break;
        }

        enum StepOutcome {
            Frame(&'static str, Vec<u8>, u32, u32, Option<u32>, Option<u64>),
            Unchanged,
            Error(SimulatorError),
        }

        let dev_clone = device_id.clone();
        let tmp_clone = ios_tmp.clone();
        let prev_seed = last_ios_seed;
        let mut prev_android_hash = last_android_raw_hash;
        let outcome = match tokio::task::spawn_blocking(move || match platform {
            Platform::Ios => match capture_ios_jpeg(&dev_clone, 720, 0.84, prev_seed) {
                NativeCapture::Frame { bytes, width, height, seed } => {
                    (true, StepOutcome::Frame("image/jpeg", bytes, width, height, Some(seed), None))
                }
                NativeCapture::Unchanged => (true, StepOutcome::Unchanged),
                NativeCapture::Unavailable => match capture_frame(Platform::Ios, &dev_clone, &tmp_clone) {
                    Ok((mime, bytes, w, h)) => (false, StepOutcome::Frame(mime, bytes, w, h, None, None)),
                    Err(e) => (false, StepOutcome::Error(e)),
                },
            },
            Platform::Android => match capture_android_stream_frame(&dev_clone, &mut prev_android_hash) {
                Ok(Some((mime, bytes, w, h))) => {
                    (false, StepOutcome::Frame(mime, bytes, w, h, None, prev_android_hash))
                }
                Ok(None) => (false, StepOutcome::Unchanged),
                Err(e) => (false, StepOutcome::Error(e)),
            },
        })
        .await
        {
            Ok((used_native, step)) => {
                if platform == Platform::Ios {
                    ios_used_native = used_native;
                }
                step
            }
            Err(e) => StepOutcome::Error(SimulatorError::new(
                "simulator_capture_failed",
                format!("Capture task failed: {e}"),
            )),
        };

        if *stop_rx.borrow() {
            break;
        }

        match outcome {
            StepOutcome::Frame(mime, bytes, width, height, new_seed, new_android_hash) => {
                consecutive_errors = 0;
                if let Some(s) = new_seed {
                    last_ios_seed = s;
                }
                if new_android_hash.is_some() {
                    last_android_raw_hash = new_android_hash;
                }
                let changed = if new_seed.is_some() || new_android_hash.is_some() {
                    true
                } else {
                    let hash = fnv1a_64(&bytes);
                    let diff = last_hash != Some(hash);
                    if diff {
                        last_hash = Some(hash);
                    }
                    diff
                };
                if changed {
                    unchanged_streak = 0;
                    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
                    let payload = SimulatorFramePayload {
                        device_key: key.clone(),
                        platform,
                        device_id: device_id.clone(),
                        mime,
                        data,
                        width,
                        height,
                    };
                    *last_frame.lock().unwrap_or_else(|e| e.into_inner()) = Some(payload.clone());
                    rt.emit(FRAME_EVENT, payload);
                    if !reported_live || reported_idle {
                        reported_live = true;
                        reported_idle = false;
                        rt.emit(
                            STATE_EVENT,
                            SimulatorStatePayload {
                                device_key: key.clone(),
                                platform,
                                device_id: device_id.clone(),
                                state: "live",
                                idle: false,
                                message: None,
                            },
                        );
                    }
                } else {
                    unchanged_streak = unchanged_streak.saturating_add(1);
                    if unchanged_streak >= IDLE_AFTER_UNCHANGED && !reported_idle {
                        reported_idle = true;
                        rt.emit(
                            STATE_EVENT,
                            SimulatorStatePayload {
                                device_key: key.clone(),
                                platform,
                                device_id: device_id.clone(),
                                state: "live",
                                idle: true,
                                message: None,
                            },
                        );
                    }
                }
            }
            StepOutcome::Unchanged => {
                consecutive_errors = 0;
                unchanged_streak = unchanged_streak.saturating_add(1);
                if unchanged_streak >= IDLE_AFTER_UNCHANGED && !reported_idle {
                    reported_idle = true;
                    rt.emit(
                        STATE_EVENT,
                        SimulatorStatePayload {
                            device_key: key.clone(),
                            platform,
                            device_id: device_id.clone(),
                            state: "live",
                            idle: true,
                            message: None,
                        },
                    );
                }
            }
            StepOutcome::Error(err) => {
                consecutive_errors += 1;
                rt.emit(
                    STATE_EVENT,
                    SimulatorStatePayload {
                        device_key: key.clone(),
                        platform,
                        device_id: device_id.clone(),
                        state: "error",
                        idle: false,
                        message: Some(err.message),
                    },
                );
                if consecutive_errors >= 5 {
                    break;
                }
            }
        }

        let recent_activity = last_activity
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .elapsed()
            < ACTIVE_BURST_WINDOW;

        let (active_iv, normal_iv, idle_iv) = match platform {
            Platform::Ios if ios_used_native => (
                IOS_NATIVE_ACTIVE_INTERVAL,
                IOS_NATIVE_NORMAL_INTERVAL,
                IOS_NATIVE_IDLE_INTERVAL,
            ),
            Platform::Ios => (
                IOS_CLI_ACTIVE_INTERVAL,
                IOS_CLI_NORMAL_INTERVAL,
                Duration::from_millis(1000),
            ),
            Platform::Android => (
                ANDROID_ACTIVE_INTERVAL,
                ANDROID_NORMAL_INTERVAL,
                ANDROID_IDLE_INTERVAL,
            ),
        };
        let delay = if consecutive_errors > 0 {
            Duration::from_millis(1000)
        } else if recent_activity {
            active_iv
        } else if unchanged_streak >= IDLE_AFTER_UNCHANGED {
            idle_iv
        } else {
            normal_iv
        };

        tokio::select! {
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    break;
                }
            }
            _ = bump.notified() => {
                // Immediately capture next frame on interactive burst wakeup.
            }
            _ = tokio::time::sleep(delay) => {}
        }
    }

    let _ = std::fs::remove_file(&ios_tmp);
}
