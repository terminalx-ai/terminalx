//! Lock-free emergency killswitch, double-Escape tap detector (400ms window),
//! physical user-takeover trigger, and out-of-band in-flight cancellation.
//!
//! All hot-path state checks (`is_aborted`, `is_paused`, `is_halted`, `epoch`)
//! are backed purely by `Arc<AtomicBool>` / `Arc<AtomicU64>` and NEVER touch
//! `ComputerService`'s provider mutex, ensuring abort latency stays well under
//! 15 ms even while a slow provider call is blocked.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// Maximum interval between two `Escape` taps to trigger an emergency abort.
pub const DOUBLE_ESC_WINDOW: Duration = Duration::from_millis(400);

/// Why the killswitch was engaged.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KillswitchTriggerKind {
    DoubleEscape,
    UserTakeover,
    ManualAbort,
    ManualPause,
}

/// Snapshot of a single abort/takeover/pause event delivered to cancel callbacks
/// and subscribers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillswitchTrigger {
    pub kind: KillswitchTriggerKind,
    pub reason: String,
    pub epoch: u64,
    pub timestamp_ms: u64,
}

/// Observable killswitch state exposed in status/HUD payloads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillswitchStatus {
    pub aborted: bool,
    pub paused: bool,
    pub halted: bool,
    pub epoch: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_trigger: Option<KillswitchTrigger>,
}

/// Handle returned by [`Killswitch::register_cancel_callback`] for later removal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CancelRegistrationId(u64);

type CancelCallback = Arc<dyn Fn(&KillswitchTrigger) + Send + Sync>;

struct CallbackRegistry {
    next_id: u64,
    callbacks: HashMap<u64, CancelCallback>,
    channels: Vec<mpsc::Sender<KillswitchTrigger>>,
}

/// Lock-free emergency killswitch shared across `ComputerService`, HUD controls,
/// global shortcuts, and native takeover monitors.
#[derive(Clone)]
pub struct Killswitch {
    aborted: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    epoch: Arc<AtomicU64>,
    /// Monotonic origin for lock-free double-Esc timing (stored in microseconds; 0 = none).
    clock_origin: Instant,
    last_esc_us: Arc<AtomicU64>,
    esc_window: Duration,
    last_trigger: Arc<Mutex<Option<KillswitchTrigger>>>,
    registry: Arc<Mutex<CallbackRegistry>>,
}

impl Default for Killswitch {
    fn default() -> Self {
        Self::new()
    }
}

impl Killswitch {
    pub fn new() -> Self {
        Self::with_escape_window(DOUBLE_ESC_WINDOW)
    }

    pub fn with_escape_window(esc_window: Duration) -> Self {
        Self {
            aborted: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            epoch: Arc::new(AtomicU64::new(0)),
            clock_origin: Instant::now(),
            last_esc_us: Arc::new(AtomicU64::new(0)),
            esc_window,
            last_trigger: Arc::new(Mutex::new(None)),
            registry: Arc::new(Mutex::new(CallbackRegistry {
                next_id: 1,
                callbacks: HashMap::new(),
                channels: Vec::new(),
            })),
        }
    }

    /// Direct reference to the lock-free `aborted` atomic flag.
    pub fn aborted_flag(&self) -> Arc<AtomicBool> {
        self.aborted.clone()
    }

    /// Direct reference to the lock-free `paused` atomic flag.
    pub fn paused_flag(&self) -> Arc<AtomicBool> {
        self.paused.clone()
    }

    /// Lock-free check: true when an emergency abort or physical user takeover is active.
    #[inline]
    pub fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::Acquire)
    }

    /// Lock-free check: true when execution is paused.
    #[inline]
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }

    /// Lock-free check: true when either aborted or paused.
    #[inline]
    pub fn is_halted(&self) -> bool {
        self.is_aborted() || self.is_paused()
    }

    /// Monotonic counter incremented on every abort or takeover trigger.
    #[inline]
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    /// Current structured status snapshot.
    pub fn status(&self) -> KillswitchStatus {
        let aborted = self.is_aborted();
        let paused = self.is_paused();
        let last_trigger = self
            .last_trigger
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        KillswitchStatus {
            aborted,
            paused,
            halted: aborted || paused,
            epoch: self.epoch(),
            last_trigger,
        }
    }

    /// Record a physical `Escape` key press at `Instant::now()`.
    ///
    /// Returns `true` if this tap completed a double-`Esc` within the 400ms
    /// window and engaged the emergency killswitch.
    pub fn record_escape_tap(&self) -> bool {
        self.record_escape_tap_at(Instant::now())
    }

    /// Deterministic double-`Esc` detector at an explicit monotonic timestamp.
    pub fn record_escape_tap_at(&self, at: Instant) -> bool {
        // Reserve 0 as "no prior tap" by adding 1 microsecond.
        let now_us = at
            .saturating_duration_since(self.clock_origin)
            .as_micros()
            .min(u64::MAX as u128 - 1) as u64
            + 1;
        let window_us = self.esc_window.as_micros().min(u64::MAX as u128) as u64;

        let prev_us = self.last_esc_us.swap(now_us, Ordering::AcqRel);
        if prev_us != 0 && now_us >= prev_us && (now_us - prev_us) <= window_us {
            // Clear pending tap so a 3rd tap starts a fresh pair if reset later.
            self.last_esc_us.store(0, Ordering::Release);
            self.fire_abort(
                KillswitchTriggerKind::DoubleEscape,
                "Double-Escape emergency killswitch triggered".to_string(),
            );
            return true;
        }
        false
    }

    /// Immediately halt execution due to physical user mouse/keyboard takeover.
    /// Sets both `aborted` and `paused`, notifies all cancel hooks/channels
    /// without touching any provider mutex.
    pub fn trigger_user_takeover(&self, reason: impl Into<String>) {
        let reason = normalize_reason(reason.into(), "Physical user takeover detected");
        self.paused.store(true, Ordering::Release);
        self.fire_abort(KillswitchTriggerKind::UserTakeover, reason);
    }

    /// Immediately engage emergency abort and fire all registered cancel hooks.
    pub fn abort(&self, reason: impl Into<String>) {
        let reason = normalize_reason(reason.into(), "Emergency stop triggered");
        self.fire_abort(KillswitchTriggerKind::ManualAbort, reason);
    }

    /// Pause autonomous actions without requiring a full abort reset.
    pub fn pause(&self, reason: impl Into<String>) {
        let reason = normalize_reason(reason.into(), "Paused by user");
        self.paused.store(true, Ordering::Release);
        let trigger = KillswitchTrigger {
            kind: KillswitchTriggerKind::ManualPause,
            reason,
            epoch: self.epoch(),
            timestamp_ms: now_epoch_ms(),
        };
        *self.last_trigger.lock().unwrap_or_else(|p| p.into_inner()) = Some(trigger);
    }

    /// Resume from a pause. Does NOT clear an active emergency `aborted` flag —
    /// call [`Self::reset`] to explicitly re-arm after an abort or takeover.
    pub fn resume(&self) {
        self.paused.store(false, Ordering::Release);
    }

    /// Explicitly re-arm the killswitch, clearing both `aborted` and `paused`,
    /// the last trigger, and any pending single-Esc tap timestamp.
    pub fn reset(&self) {
        self.aborted.store(false, Ordering::Release);
        self.paused.store(false, Ordering::Release);
        self.last_esc_us.store(0, Ordering::Release);
        *self.last_trigger.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Register an out-of-band cancel callback fired immediately whenever
    /// [`Self::abort`], [`Self::trigger_user_takeover`], or double-`Esc` trips.
    pub fn register_cancel_callback(
        &self,
        callback: impl Fn(&KillswitchTrigger) + Send + Sync + 'static,
    ) -> CancelRegistrationId {
        let mut reg = self.registry.lock().unwrap_or_else(|p| p.into_inner());
        let id = reg.next_id;
        reg.next_id = reg.next_id.saturating_add(1);
        reg.callbacks.insert(id, Arc::new(callback));
        CancelRegistrationId(id)
    }

    /// Unregister a previously installed cancel callback.
    pub fn unregister_cancel_callback(&self, id: CancelRegistrationId) {
        let mut reg = self.registry.lock().unwrap_or_else(|p| p.into_inner());
        reg.callbacks.remove(&id.0);
    }

    /// Subscribe to abort/takeover notifications over a channel so in-flight
    /// workers can wake and cancel immediately.
    pub fn subscribe_cancel(&self) -> mpsc::Receiver<KillswitchTrigger> {
        let (tx, rx) = mpsc::channel();
        let mut reg = self.registry.lock().unwrap_or_else(|p| p.into_inner());
        reg.channels.push(tx);
        rx
    }

    fn fire_abort(&self, kind: KillswitchTriggerKind, reason: String) {
        // Flip the atomic abort flag FIRST so every lock-free reader sees it immediately.
        self.aborted.store(true, Ordering::Release);
        let next_epoch = self.epoch.fetch_add(1, Ordering::AcqRel) + 1;
        let trigger = KillswitchTrigger {
            kind,
            reason,
            epoch: next_epoch,
            timestamp_ms: now_epoch_ms(),
        };
        *self.last_trigger.lock().unwrap_or_else(|p| p.into_inner()) = Some(trigger.clone());

        // Snapshot callbacks and prune dead channels before invoking outside the lock.
        let callbacks: Vec<CancelCallback> = {
            let mut reg = self.registry.lock().unwrap_or_else(|p| p.into_inner());
            reg.channels.retain(|tx| tx.send(trigger.clone()).is_ok());
            reg.callbacks.values().cloned().collect()
        };

        for cb in callbacks {
            cb(&trigger);
        }
    }
}

fn normalize_reason(raw: String, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_escape_triggers_within_400ms_and_ignores_stale_taps() {
        let ks = Killswitch::new();
        let t0 = ks.clock_origin + Duration::from_millis(10);

        // Single tap does not abort.
        assert!(!ks.record_escape_tap_at(t0));
        assert!(!ks.is_aborted());

        // Tap after 401ms is outside window -> does not abort, resets window start.
        let t1 = t0 + Duration::from_millis(401);
        assert!(!ks.record_escape_tap_at(t1));
        assert!(!ks.is_aborted());

        // Second tap within 250ms of t1 -> trips emergency killswitch!
        let t2 = t1 + Duration::from_millis(250);
        assert!(ks.record_escape_tap_at(t2));
        assert!(ks.is_aborted());
        assert!(ks.is_halted());
        assert_eq!(ks.epoch(), 1);
        assert_eq!(
            ks.status().last_trigger.unwrap().kind,
            KillswitchTriggerKind::DoubleEscape
        );

        // Reset clears abort and pending escape timestamp.
        ks.reset();
        assert!(!ks.is_aborted());
        assert!(!ks.is_paused());
        assert!(!ks.record_escape_tap_at(t2 + Duration::from_millis(50)));
        assert!(!ks.is_aborted());
    }

    #[test]
    fn user_takeover_sets_aborted_and_paused_and_resume_does_not_bypass_abort() {
        let ks = Killswitch::new();
        ks.trigger_user_takeover("Physical mouse moved 42pt");
        assert!(ks.is_aborted());
        assert!(ks.is_paused());
        assert!(ks.is_halted());
        let st = ks.status();
        assert_eq!(st.last_trigger.as_ref().unwrap().kind, KillswitchTriggerKind::UserTakeover);
        assert!(st.last_trigger.as_ref().unwrap().reason.contains("42pt"));

        // Plain resume clears pause, but emergency abort stays engaged until reset().
        ks.resume();
        assert!(!ks.is_paused());
        assert!(ks.is_aborted());
        assert!(ks.is_halted());

        ks.reset();
        assert!(!ks.is_aborted());
        assert!(!ks.is_halted());
    }

    #[test]
    fn pause_and_resume_cycle_works_without_tripping_abort() {
        let ks = Killswitch::new();
        ks.pause("User clicked pause");
        assert!(ks.is_paused());
        assert!(!ks.is_aborted());
        assert!(ks.is_halted());

        ks.resume();
        assert!(!ks.is_paused());
        assert!(!ks.is_halted());
    }

    #[test]
    fn cancel_callback_and_channel_abort_in_flight_work_under_15ms_without_blocking_on_provider_mutex() {
        let ks = Killswitch::new();
        let rx = ks.subscribe_cancel();
        let cb_fired = Arc::new(AtomicBool::new(false));
        let cb_flag = cb_fired.clone();
        let reg_id = ks.register_cancel_callback(move |_trigger| {
            cb_flag.store(true, Ordering::Release);
        });

        // Simulate a long-running provider call holding a separate mutex.
        let simulated_provider_mutex = Arc::new(Mutex::new(()));
        let _held_lock = simulated_provider_mutex.lock().unwrap();

        let started = Instant::now();
        ks.trigger_user_takeover("Physical click detected");
        let trigger = rx.recv_timeout(Duration::from_millis(15)).expect("cancel channel must wake <15ms");
        let elapsed = started.elapsed();

        assert!(elapsed < Duration::from_millis(15), "abort took {elapsed:?}");
        assert!(cb_fired.load(Ordering::Acquire));
        assert_eq!(trigger.kind, KillswitchTriggerKind::UserTakeover);
        assert!(ks.is_aborted());

        ks.unregister_cancel_callback(reg_id);
        ks.reset();
        cb_fired.store(false, Ordering::Release);
        ks.abort("second abort");
        assert!(!cb_fired.load(Ordering::Acquire), "unregistered callback must not fire");
    }
}
