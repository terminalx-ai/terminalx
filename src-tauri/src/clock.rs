//! The time, and how much of it the computer was awake.
//!
//! A sleep shows as real time that went by while a second clock stood still.
//! `Instant` stands still on macOS and Linux only: on Windows it goes on in a
//! sleep, so whoever compares it with the real time there never sees one.
//! Whoever wants to know of a sleep takes [`now`] twice.

use std::time::{Duration, SystemTime};
#[cfg(not(windows))]
use std::time::Instant;

/// Monotonic clock for durations that excludes OS suspend/sleep time on
/// Windows (`QueryUnbiasedInterruptTime`), matching Linux `CLOCK_MONOTONIC` and
/// macOS `mach_absolute_time` (which already pause during OS sleep).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ActiveInstant {
    #[cfg(windows)]
    ticks_100ns: u64,
    #[cfg(not(windows))]
    inner: Instant,
}

impl ActiveInstant {
    pub fn now() -> Self {
        #[cfg(windows)]
        {
            #[link(name = "kernel32")]
            extern "system" {
                fn QueryUnbiasedInterruptTime(unbiased_time: *mut u64) -> i32;
            }
            let mut ticks_100ns: u64 = 0;
            // SAFETY: `QueryUnbiasedInterruptTime` writes one `u64` to the valid
            // out-pointer; available on all Windows 7+ systems.
            let ok = unsafe { QueryUnbiasedInterruptTime(&mut ticks_100ns) };
            debug_assert_ne!(ok, 0, "QueryUnbiasedInterruptTime failed");
            // It counts from boot. A test puts a turn back by more than a build
            // machine has been up, so theirs has been up for a day already.
            #[cfg(test)]
            let ticks_100ns = ticks_100ns + 24 * 60 * 60 * 10_000_000;
            Self { ticks_100ns }
        }
        #[cfg(not(windows))]
        {
            Self { inner: Instant::now() }
        }
    }

    pub fn elapsed(&self) -> Duration {
        Self::now().saturating_duration_since(*self)
    }

    pub fn saturating_duration_since(&self, earlier: Self) -> Duration {
        #[cfg(windows)]
        {
            let diff_100ns = self.ticks_100ns.saturating_sub(earlier.ticks_100ns);
            Duration::from_nanos(diff_100ns.saturating_mul(100))
        }
        #[cfg(not(windows))]
        {
            self.inner.saturating_duration_since(earlier.inner)
        }
    }

    pub fn checked_sub(&self, duration: Duration) -> Option<Self> {
        #[cfg(windows)]
        {
            let sub_100ns = u64::try_from(duration.as_nanos() / 100).ok()?;
            self.ticks_100ns.checked_sub(sub_100ns).map(|ticks_100ns| Self { ticks_100ns })
        }
        #[cfg(not(windows))]
        {
            self.inner.checked_sub(duration).map(|inner| Self { inner })
        }
    }

    #[cfg(test)]
    fn plus(self, duration: Duration) -> Self {
        #[cfg(windows)]
        {
            Self { ticks_100ns: self.ticks_100ns + u64::try_from(duration.as_nanos() / 100).unwrap() }
        }
        #[cfg(not(windows))]
        {
            Self { inner: self.inner + duration }
        }
    }

    #[cfg(all(windows, test))]
    pub(crate) fn from_ticks_100ns(ticks_100ns: u64) -> Self {
        Self { ticks_100ns }
    }
}

impl std::ops::Sub<Duration> for ActiveInstant {
    type Output = Self;

    fn sub(self, rhs: Duration) -> Self::Output {
        self.checked_sub(rhs).expect("overflow when subtracting duration from ActiveInstant")
    }
}

/// A moment, by the real time and by the clock that stands still in a sleep.
#[derive(Debug, Clone, Copy)]
pub struct Moment {
    pub wall: SystemTime,
    pub ran: ActiveInstant,
}

pub fn now() -> Moment {
    let wall = SystemTime::now();
    #[cfg(test)]
    let wall = wall + PRETENDED.with(std::cell::Cell::get);
    Moment { wall, ran: ActiveInstant::now() }
}

impl Moment {
    /// The real time since `earlier`. Zero for a clock that was set back.
    pub fn wall_since(&self, earlier: &Self) -> Duration {
        self.wall.duration_since(earlier.wall).unwrap_or_default()
    }

    /// How long the computer was awake since `earlier`.
    pub fn ran_since(&self, earlier: &Self) -> Duration {
        self.ran.saturating_duration_since(earlier.ran)
    }

    /// How long it slept since `earlier`. A clock set forwards looks the same.
    #[cfg_attr(not(feature = "desktop"), allow(dead_code))]
    pub fn asleep_since(&self, earlier: &Self) -> Duration {
        self.wall_since(earlier).saturating_sub(self.ran_since(earlier))
    }

    /// This moment after the computer `ran` and then was `asleep` for so long.
    #[cfg(test)]
    pub fn later(&self, ran: Duration, asleep: Duration) -> Self {
        Self { wall: self.wall + ran + asleep, ran: self.ran.plus(ran) }
    }
}

#[cfg(test)]
thread_local! {
    static PRETENDED: std::cell::Cell<Duration> = const { std::cell::Cell::new(Duration::ZERO) };
}

/// For what this thread asks while it holds the answer, the computer has slept for so long.
#[cfg(test)]
#[must_use]
pub fn pretend_sleep(duration: Duration) -> Pretended {
    PRETENDED.with(|slept| slept.set(duration));
    Pretended
}

#[cfg(test)]
pub struct Pretended;

#[cfg(test)]
impl Drop for Pretended {
    fn drop(&mut self) {
        PRETENDED.with(|slept| slept.set(Duration::ZERO));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sleep_is_the_real_time_the_computer_did_not_run() {
        let before = now();
        let (minute, hour) = (Duration::from_secs(60), Duration::from_secs(3_600));
        assert_eq!(before.later(minute, Duration::ZERO).asleep_since(&before), Duration::ZERO);
        let after = before.later(minute, hour);
        assert_eq!((after.wall_since(&before), after.ran_since(&before), after.asleep_since(&before)), (minute + hour, minute, hour));
        // A clock set back.
        let mut back = before.later(minute, Duration::ZERO);
        back.wall -= hour;
        assert_eq!(back.asleep_since(&before), Duration::ZERO);

        let _asleep = pretend_sleep(hour);
        let slept = now().asleep_since(&before);
        assert!(slept >= hour - Duration::from_secs(1) && slept <= hour + Duration::from_secs(1), "{slept:?}");
    }
}
