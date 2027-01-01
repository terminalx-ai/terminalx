//! Host HID typing-quiet gate for background Computer Use.
//!
//! Before injecting synthetic keyboard or pointer events into a desktop app,
//! TerminalX checks how recently the human user physically typed or interacted
//! with mouse/pointer HID devices. If the user is actively typing (idle time
//! below the quiet threshold, default `750 ms`), TerminalX waits up to a
//! bounded grace window (default `2500 ms`) for input to settle, and aborts
//! with `user_actively_typing` if the user keeps typing—guaranteeing background
//! agents never corrupt human keystrokes.

use std::sync::Arc;
use std::time::{Duration, Instant};

use super::{ActionMethod, ComputerError};

/// Error code returned when the host user remained active across the grace window.
pub const USER_ACTIVELY_TYPING_CODE: &str = "user_actively_typing";
/// Default minimum idle duration since the last physical HID event (`750 ms`).
pub const DEFAULT_QUIET_THRESHOLD: Duration = Duration::from_millis(750);
/// Default maximum grace window to wait for user typing to pause (`2500 ms`).
pub const DEFAULT_GRACE_WINDOW: Duration = Duration::from_millis(2500);
/// Default poll interval while waiting inside the grace window.
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Abstract probe reporting how long ago the human user last generated a
/// physical keyboard or pointer HID event.
///
/// Abstracted behind a trait for deterministic unit tests and clean
/// cross-platform compilation on macOS, Linux, and Windows.
pub trait HidIdleProbe: Send + Sync {
    /// Time elapsed since the most recent physical keyboard or pointer input,
    /// or `None` when the host platform does not expose HID idle telemetry.
    fn idle_duration(&self) -> Option<Duration>;
}

/// Configuration for [`HidTypingGate`].
#[derive(Debug, Clone)]
pub struct HidGateConfig {
    pub quiet_threshold: Duration,
    pub grace_window: Duration,
    pub poll_interval: Duration,
    pub enabled: bool,
}

impl Default for HidGateConfig {
    fn default() -> Self {
        Self {
            quiet_threshold: DEFAULT_QUIET_THRESHOLD,
            grace_window: DEFAULT_GRACE_WINDOW,
            poll_interval: DEFAULT_POLL_INTERVAL,
            enabled: true,
        }
    }
}

/// Diagnostic report returned when the typing-quiet gate lets an action proceed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HidGateReport {
    pub waited_ms: u64,
    pub observed_idle_ms: Option<u64>,
}

/// Whether `method` injects keyboard or pointer HID events and must pass the
/// typing-quiet gate before dispatch.
pub fn is_hid_injecting_action(method: ActionMethod) -> bool {
    matches!(
        method,
        ActionMethod::Click
            | ActionMethod::Scroll
            | ActionMethod::Drag
            | ActionMethod::TypeText
            | ActionMethod::PressKey
            | ActionMethod::Hotkey
            | ActionMethod::PasteText
    )
}

/// Platform-native HID idle probe.
///
/// On macOS, queries CoreGraphics `CGEventSourceSecondsSinceLastEventType`
/// against `kCGEventSourceStateHIDSystemState` (physical hardware HID events,
/// ignoring synthetic events posted by background automation) across
/// `kCGEventKeyDown`, `kCGEventMouseMoved`, `kCGEventLeftMouseDown`,
/// `kCGEventLeftMouseDragged`, `kCGEventRightMouseDown`,
/// `kCGEventRightMouseDragged`, `kCGEventOtherMouseDown`,
/// `kCGEventOtherMouseDragged`, and `kCGEventScrollWheel`.
/// On Linux and Windows, returns `None` (no-op fallback).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemHidIdleProbe;

#[cfg(target_os = "macos")]
mod macos_cg {
    use std::time::Duration;

    /// `kCGEventSourceStateHIDSystemState` (`CGEventTypes.h`): physical HID state.
    const CG_EVENT_SOURCE_STATE_HID_SYSTEM: i32 = 1;
    /// `kCGEventLeftMouseDown` (`CGEventTypes.h`).
    const CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
    /// `kCGEventRightMouseDown` (`CGEventTypes.h`).
    const CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
    /// `kCGEventMouseMoved` (`CGEventTypes.h`).
    const CG_EVENT_MOUSE_MOVED: u32 = 5;
    /// `kCGEventLeftMouseDragged` (`CGEventTypes.h`).
    const CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
    /// `kCGEventRightMouseDragged` (`CGEventTypes.h`).
    const CG_EVENT_RIGHT_MOUSE_DRAGGED: u32 = 7;
    /// `kCGEventKeyDown` (`CGEventTypes.h`).
    const CG_EVENT_KEY_DOWN: u32 = 10;
    /// `kCGEventScrollWheel` (`CGEventTypes.h`).
    const CG_EVENT_SCROLL_WHEEL: u32 = 22;
    /// `kCGEventOtherMouseDown` (`CGEventTypes.h`).
    const CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
    /// `kCGEventOtherMouseDragged` (`CGEventTypes.h`).
    const CG_EVENT_OTHER_MOUSE_DRAGGED: u32 = 27;

    /// All physical keyboard, mouse button, drag, move, and scroll wheel HID
    /// event types monitored to determine minimum host idle duration.
    pub(super) const MONITORED_CG_EVENT_TYPES: [u32; 9] = [
        CG_EVENT_KEY_DOWN,
        CG_EVENT_MOUSE_MOVED,
        CG_EVENT_LEFT_MOUSE_DOWN,
        CG_EVENT_LEFT_MOUSE_DRAGGED,
        CG_EVENT_RIGHT_MOUSE_DOWN,
        CG_EVENT_RIGHT_MOUSE_DRAGGED,
        CG_EVENT_OTHER_MOUSE_DOWN,
        CG_EVENT_OTHER_MOUSE_DRAGGED,
        CG_EVENT_SCROLL_WHEEL,
    ];

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(
            state_id: i32,
            event_type: u32,
        ) -> f64;
    }

    pub(super) fn min_idle_duration(query: impl Fn(u32) -> f64) -> Option<Duration> {
        let mut min_secs: Option<f64> = None;
        for event_type in MONITORED_CG_EVENT_TYPES {
            let secs = query(event_type);
            if secs.is_finite() && secs >= 0.0 {
                min_secs = Some(match min_secs {
                    Some(current) => current.min(secs),
                    None => secs,
                });
            }
        }
        min_secs.map(Duration::from_secs_f64)
    }

    pub(super) fn physical_idle_duration() -> Option<Duration> {
        min_idle_duration(|event_type| {
            // SAFETY: Pure CoreGraphics C query with fixed enum constants; no pointers or mutable state.
            unsafe {
                CGEventSourceSecondsSinceLastEventType(
                    CG_EVENT_SOURCE_STATE_HID_SYSTEM,
                    event_type,
                )
            }
        })
    }
}

impl HidIdleProbe for SystemHidIdleProbe {
    fn idle_duration(&self) -> Option<Duration> {
        #[cfg(target_os = "macos")]
        {
            macos_cg::physical_idle_duration()
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }
}

/// Gate that delays or aborts synthetic input when the human user is actively typing.
pub struct HidTypingGate {
    probe: Arc<dyn HidIdleProbe>,
    config: HidGateConfig,
}

impl HidTypingGate {
    pub fn system_default() -> Self {
        Self::new(Arc::new(SystemHidIdleProbe), HidGateConfig::default())
    }

    pub fn new(probe: Arc<dyn HidIdleProbe>, config: HidGateConfig) -> Self {
        Self { probe, config }
    }

    pub fn config(&self) -> &HidGateConfig {
        &self.config
    }

    /// Block until host input has been idle for at least `quiet_threshold`, or
    /// abort with `user_actively_typing` once `grace_window` expires.
    pub fn wait_until_quiet(&self) -> Result<HidGateReport, ComputerError> {
        if !self.config.enabled {
            return Ok(HidGateReport {
                waited_ms: 0,
                observed_idle_ms: None,
            });
        }

        let started = Instant::now();
        let poll = self.config.poll_interval.max(Duration::from_millis(1));
        let mut slept = false;

        loop {
            let idle = self.probe.idle_duration();
            match idle {
                None => {
                    return Ok(HidGateReport {
                        waited_ms: if slept {
                            (started.elapsed().as_millis() as u64).max(1)
                        } else {
                            0
                        },
                        observed_idle_ms: None,
                    });
                }
                Some(duration) if duration >= self.config.quiet_threshold => {
                    return Ok(HidGateReport {
                        waited_ms: if slept {
                            (started.elapsed().as_millis() as u64).max(1)
                        } else {
                            0
                        },
                        observed_idle_ms: Some(duration.as_millis() as u64),
                    });
                }
                Some(duration) => {
                    let elapsed = started.elapsed();
                    if elapsed >= self.config.grace_window {
                        return Err(ComputerError::new(
                            USER_ACTIVELY_TYPING_CODE,
                            format!(
                                "Host user input was active {}ms ago (quiet threshold {}ms) across the {}ms grace window. Aborted synthetic input so active typing is not interrupted.",
                                duration.as_millis(),
                                self.config.quiet_threshold.as_millis(),
                                self.config.grace_window.as_millis(),
                            ),
                        ));
                    }
                    slept = true;
                    let remaining_grace = self.config.grace_window.saturating_sub(elapsed);
                    let remaining_quiet = self.config.quiet_threshold.saturating_sub(duration);
                    std::thread::sleep(poll.min(remaining_grace).min(remaining_quiet).max(Duration::from_millis(1)));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct SequenceProbe {
        samples: Vec<Option<Duration>>,
        index: AtomicUsize,
    }

    impl SequenceProbe {
        fn new(samples: Vec<Option<Duration>>) -> Self {
            Self {
                samples,
                index: AtomicUsize::new(0),
            }
        }
    }

    impl HidIdleProbe for SequenceProbe {
        fn idle_duration(&self) -> Option<Duration> {
            let i = self.index.fetch_add(1, Ordering::SeqCst);
            *self
                .samples
                .get(i)
                .unwrap_or_else(|| self.samples.last().unwrap_or(&None))
        }
    }

    #[test]
    fn proceeds_immediately_when_user_is_idle_or_probe_unavailable() {
        let gate_idle = HidTypingGate::new(
            Arc::new(SequenceProbe::new(vec![Some(Duration::from_millis(1200))])),
            HidGateConfig::default(),
        );
        let report = gate_idle.wait_until_quiet().unwrap();
        assert_eq!(report.observed_idle_ms, Some(1200));
        assert!(report.waited_ms < 100);

        let gate_none = HidTypingGate::new(
            Arc::new(SequenceProbe::new(vec![None])),
            HidGateConfig::default(),
        );
        let report = gate_none.wait_until_quiet().unwrap();
        assert_eq!(report.observed_idle_ms, None);
    }

    #[test]
    fn waits_during_grace_window_and_succeeds_once_typing_stops() {
        let probe = Arc::new(SequenceProbe::new(vec![
            Some(Duration::from_millis(100)),
            Some(Duration::from_millis(300)),
            Some(Duration::from_millis(900)),
        ]));
        let gate = HidTypingGate::new(
            probe,
            HidGateConfig {
                quiet_threshold: Duration::from_millis(750),
                grace_window: Duration::from_millis(400),
                poll_interval: Duration::from_millis(10),
                enabled: true,
            },
        );
        let report = gate.wait_until_quiet().unwrap();
        assert_eq!(report.observed_idle_ms, Some(900));
    }

    #[test]
    fn aborts_with_user_actively_typing_when_grace_window_expires() {
        let probe = Arc::new(SequenceProbe::new(vec![Some(Duration::from_millis(50))]));
        let gate = HidTypingGate::new(
            probe,
            HidGateConfig {
                quiet_threshold: Duration::from_millis(750),
                grace_window: Duration::from_millis(60),
                poll_interval: Duration::from_millis(10),
                enabled: true,
            },
        );
        let err = gate.wait_until_quiet().unwrap_err();
        assert_eq!(err.code, USER_ACTIVELY_TYPING_CODE);
        assert!(err.message.contains("quiet threshold"));
    }

    #[test]
    fn disabled_gate_bypasses_probe() {
        let probe = Arc::new(SequenceProbe::new(vec![Some(Duration::from_millis(0))]));
        let gate = HidTypingGate::new(
            probe,
            HidGateConfig {
                enabled: false,
                ..HidGateConfig::default()
            },
        );
        assert!(gate.wait_until_quiet().is_ok());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_idle_calculation_covers_drag_scroll_and_other_mouse_events() {
        let expected = [1u32, 3, 5, 6, 7, 10, 22, 25, 27];
        for event_type in expected {
            assert!(
                macos_cg::MONITORED_CG_EVENT_TYPES.contains(&event_type),
                "missing CGEventType {event_type} from macOS HID idle probe"
            );
        }

        // Ongoing scroll wheel (22) or drag (6, 7, 27) or right/other click (3, 25)
        // must pull the minimum idle time down even when keyDown (10) / mouseMoved (5) are idle.
        for active_event in [3u32, 6, 7, 22, 25, 27] {
            let idle = macos_cg::min_idle_duration(|ev| {
                if ev == active_event {
                    0.12
                } else {
                    30.0
                }
            })
            .expect("should report finite idle duration");
            assert!(
                idle < Duration::from_millis(200),
                "event type {active_event} did not reduce idle duration: {idle:?}"
            );
        }
    }
}
