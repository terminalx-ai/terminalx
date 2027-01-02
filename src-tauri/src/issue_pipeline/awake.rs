//! When this cloud workspace slept, so that a wait counts only the time it was awake.
//!
//! A workspace carrying a ticket is suspended while it waits: for checks, or
//! for a person who may answer tomorrow. The waits of a pipeline are kept as
//! the time they began. Read against the clock after a night asleep, every
//! one of them has run out, and the pipeline would give up on checks nobody
//! had looked at yet. So the sleeps are kept here, and whoever asks how long
//! something has waited is told the time less the sleeps in it.
//!
//! The times stored with a pipeline are left as they are. Moving them forward
//! on waking would be undone by a step that was under way when the machine
//! was suspended, and writes back the copy it holds.
//!
//! A sleep shows in one of three ways. A machine that was stopped starts a new
//! process, which finds the last sign of life the old one wrote. One that was
//! suspended with its memory carries on in the same process, where the wall
//! clock has moved and the monotonic one has not. Where only its processes
//! were frozen both clocks went on: a runtime that was told of the stop knows
//! it by the thread that watches, which comes back from a short pause far too
//! late.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};

use crate::clock::{self, ActiveInstant};

/// Missing time below this is a slow machine or a corrected clock.
const SLEPT_AFTER: TimeDelta = TimeDelta::seconds(30);
/// The same while this runtime holds still for a stop it was told of. The
/// machine may be woken at once, and nothing goes on until that is noticed.
const STOPPED_AFTER: TimeDelta = TimeDelta::seconds(2);
/// How often the sign of life is written: what a stopped machine's sleep may
/// be counted too long by.
const WRITE_EVERY: Duration = Duration::from_secs(10);
/// The newest sleeps kept. A wait older than all of them has long been a person's.
const KEPT: usize = 512;

/// Asleep from one moment to another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sleep {
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Log {
    #[serde(default)]
    sleeps: Vec<Sleep>,
}

#[derive(Serialize, Deserialize)]
struct Sign {
    at: DateTime<Utc>,
}

struct Beat {
    /// Signs of life are written, for the process after this one.
    signs: bool,
    wall: DateTime<Utc>,
    ran: ActiveInstant,
    written: ActiveInstant,
}

/// Whether this runtime holds still because the workspace is about to stop.
pub type Holding = Arc<dyn Fn() -> bool + Send + Sync>;

static BEAT: Mutex<Option<Beat>> = Mutex::new(None);
static HOLDING: Mutex<Option<Holding>> = Mutex::new(None);
static WAKES: AtomicU64 = AtomicU64::new(0);

fn log_path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join("issue-pipelines-sleeps.json"))
}

fn sign_path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join("issue-pipelines-awake.json"))
}

/// The sleep in the time from `before` to `now`, of which the machine is
/// known to have run for `ran`, if more than `least` is missing.
fn gap(before: DateTime<Utc>, now: DateTime<Utc>, ran: Duration, least: TimeDelta) -> Option<Sleep> {
    let missing = (now - before) - TimeDelta::from_std(ran).ok()?;
    (missing > least).then(|| Sleep { from: now - missing, to: now })
}

fn holding() -> bool {
    let holding = HOLDING.lock().unwrap_or_else(|error| error.into_inner()).clone();
    holding.is_some_and(|holding| holding())
}

fn read() -> Vec<Sleep> {
    log_path().and_then(|path| crate::store::read_json::<Log>(&path)).ok().flatten().unwrap_or_default().sleeps
}

/// Remember a sleep. One that cannot be written is only logged: the waits
/// then count it, and end sooner with a person, never with a merge.
pub(crate) fn record(sleep: Sleep) {
    let mut sleeps = read();
    sleeps.push(sleep);
    let over = sleeps.len().saturating_sub(KEPT);
    sleeps.drain(..over);
    if let Err(error) = log_path().and_then(|path| crate::store::write_json(&path, &Log { sleeps })) {
        log::warn!("record that the workspace slept: {error:#}");
    }
}

fn sign(at: DateTime<Utc>) {
    if let Err(error) = sign_path().and_then(|path| crate::store::write_json_nosync(&path, &Sign { at })) {
        log::warn!("record that the workspace is awake: {error:#}");
    }
}

/// Begin to watch, once, before any pipeline is looked at. Counts the time
/// since the last process of this workspace gave a sign of life as a sleep.
pub fn begin(holding: Holding) {
    *HOLDING.lock().unwrap_or_else(|error| error.into_inner()) = Some(holding);
    let clock::Moment { wall, ran } = clock::now();
    let now = DateTime::from(wall);
    let last = sign_path().and_then(|path| crate::store::read_json::<Sign>(&path)).ok().flatten();
    if let Some(sleep) = last.and_then(|last| gap(last.at, now, Duration::ZERO, SLEPT_AFTER)) {
        woke(sleep);
    }
    sign(now);
    *BEAT.lock().unwrap_or_else(|error| error.into_inner()) = Some(Beat { signs: true, wall: now, ran, written: ran });
}

/// Begin to watch on a computer. It is asked only whether it slept while a
/// turn went on, in this process. What a restart cut off is known by other
/// means (`automations::taken_up`), so nothing is written every few seconds.
pub fn begin_on_a_computer() {
    let clock::Moment { wall, ran } = clock::now();
    *BEAT.lock().unwrap_or_else(|error| error.into_inner()) = Some(Beat { signs: false, wall: wall.into(), ran, written: ran });
}

/// Whether the machine slept at any time between two moments.
pub fn slept(from: DateTime<Utc>, to: DateTime<Utc>) -> bool {
    elapsed(from, to) < to - from
}

/// Notice a sleep that has just ended, and give a sign of life. Nothing
/// before [`begin`] or [`begin_on_a_computer`].
pub fn beat() {
    // Whoever beats asks: a gap that is let pass here is gone for the next.
    let least = if holding() { STOPPED_AFTER } else { SLEPT_AFTER };
    let mut last = BEAT.lock().unwrap_or_else(|error| error.into_inner());
    let Some(beat) = last.as_mut() else { return };
    let clock::Moment { wall, ran } = clock::now();
    let wall = DateTime::from(wall);
    let slept = gap(beat.wall, wall, ran.saturating_duration_since(beat.ran), least);
    (beat.wall, beat.ran) = (wall, ran);
    if beat.signs && (slept.is_some() || ran.saturating_duration_since(beat.written) >= WRITE_EVERY) {
        beat.written = ran;
        sign(wall);
    }
    if let Some(sleep) = slept {
        woke(sleep);
    }
}

/// Pause, then [`beat`], for the thread that watches.
pub fn watch(pause: Duration) {
    let (seen, before) = (wakes(), Instant::now());
    std::thread::sleep(pause);
    beat();
    if let Some(sleep) = frozen(before.elapsed(), pause, Utc::now(), holding()).filter(|_| wakes() == seen) {
        woke(sleep);
    }
}

/// The sleep of a workspace whose clocks went on while nothing in it ran, by a
/// `pause` that took this long. Only of one that was `held` still for a stop:
/// any other may just have had too much to do.
fn frozen(took: Duration, pause: Duration, now: DateTime<Utc>, held: bool) -> Option<Sleep> {
    let late = TimeDelta::from_std(took.saturating_sub(pause)).ok()?;
    (held && late > SLEPT_AFTER).then(|| Sleep { from: now - late, to: now })
}

fn woke(sleep: Sleep) {
    log::info!("the workspace slept for {} seconds", (sleep.to - sleep.from).num_seconds());
    record(sleep);
    WAKES.fetch_add(1, Ordering::SeqCst);
}

/// How many sleeps this process has noticed, for whoever has to act on one.
pub fn wakes() -> u64 {
    WAKES.load(Ordering::SeqCst)
}

/// The part of `from..to` that lies in `sleeps`.
fn asleep(sleeps: &[Sleep], from: DateTime<Utc>, to: DateTime<Utc>) -> TimeDelta {
    sleeps.iter().map(|sleep| (sleep.to.min(to) - sleep.from.max(from)).max(TimeDelta::zero())).sum()
}

/// How long the workspace was awake between two moments.
pub fn elapsed(from: DateTime<Utc>, to: DateTime<Utc>) -> TimeDelta {
    // A step may ask in the first moments after waking, ahead of the thread
    // that watches for it.
    beat();
    ((to - from) - asleep(&read(), from, to)).max(TimeDelta::zero())
}

/// Whether the workspace slept at any time since `from`.
pub fn slept_since(from: DateTime<Utc>) -> bool {
    let now = Utc::now();
    elapsed(from, now) < now - from
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(minute: i64) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-01T00:00:00Z").unwrap().with_timezone(&Utc) + TimeDelta::minutes(minute)
    }

    #[test]
    fn a_wait_counts_only_the_time_awake() {
        let _home = crate::store::temp_home();
        assert_eq!(elapsed(at(0), at(90)), TimeDelta::minutes(90), "nothing slept");
        record(Sleep { from: at(10), to: at(70) });
        assert_eq!(elapsed(at(0), at(90)), TimeDelta::minutes(30));
        // A wait that began before, during or after the sleep.
        assert_eq!(elapsed(at(40), at(90)), TimeDelta::minutes(20));
        assert_eq!(elapsed(at(75), at(90)), TimeDelta::minutes(15));
        // Several sleeps in one wait, and a clock set back: never less than nothing.
        record(Sleep { from: at(80), to: at(600) });
        assert_eq!(elapsed(at(0), at(610)), TimeDelta::minutes(30));
        assert_eq!(elapsed(at(20), at(5)), TimeDelta::zero());
    }

    #[test]
    fn a_sleep_is_the_time_the_machine_did_not_run() {
        // Stopped for eight hours: a new process, which ran for none of it.
        let gap = |before, now, ran| gap(before, now, ran, SLEPT_AFTER);
        assert_eq!(gap(at(0), at(480), Duration::ZERO), Some(Sleep { from: at(0), to: at(480) }));
        // Suspended with its memory: the monotonic clock says what ran.
        assert_eq!(gap(at(0), at(480), Duration::from_secs(60 * 60)), Some(Sleep { from: at(60), to: at(480) }));
        // A busy machine, a corrected clock, a clock set back.
        assert_eq!(gap(at(0), at(30), Duration::from_secs(30 * 60)), None);
        assert_eq!(gap(at(0), at(0) + TimeDelta::seconds(20), Duration::ZERO), None);
        assert_eq!(gap(at(10), at(0), Duration::from_secs(5)), None);
    }

    /// Woken 20 seconds after it was stopped, with its memory: the clocks as
    /// they stand then. How many sleeps that was, whoever looks first.
    fn after_a_short_stop(held: bool, look: impl Fn()) -> u64 {
        begin(Arc::new(move || held));
        if let Some(beat) = BEAT.lock().unwrap().as_mut() { beat.wall -= TimeDelta::seconds(20); }
        let before = wakes();
        look();
        look();
        wakes() - before
    }

    #[test]
    fn a_short_stop_is_noticed_by_a_runtime_that_was_held_still_for_it_and_by_no_other() {
        let _home = crate::store::temp_home();
        assert_eq!(after_a_short_stop(true, beat), 1);
        // A step that asks how long something waited, ahead of the watcher.
        assert_eq!(after_a_short_stop(true, || { elapsed(Utc::now() - TimeDelta::minutes(1), Utc::now()); }), 1);
        assert_eq!(after_a_short_stop(false, beat), 0, "a corrected clock is no sleep");
        // Held still, and nothing has happened yet.
        begin(Arc::new(|| true));
        let before = wakes();
        beat();
        assert_eq!(wakes(), before);
        *HOLDING.lock().unwrap() = None;
        *BEAT.lock().unwrap() = None;
    }

    /// Through the clock the app asks, on every system: a clock that goes on in a sleep would show none.
    #[test]
    fn a_computer_that_slept_in_a_turn_is_known_to_have() {
        let _home = crate::store::temp_home();
        begin_on_a_computer();
        let began = Utc::now();
        beat();
        assert!(!slept(began, Utc::now()));
        let _asleep = clock::pretend_sleep(Duration::from_secs(3_600));
        assert!(slept(began, clock::now().wall.into()));
        *BEAT.lock().unwrap() = None;
    }

    #[test]
    fn a_pause_that_took_far_too_long_was_the_stop_this_runtime_was_held_still_for() {
        let pause = Duration::from_secs(5);
        assert_eq!(frozen(Duration::from_secs(5 + 60), pause, at(10), true), Some(Sleep { from: at(9), to: at(10) }));
        assert_eq!(frozen(Duration::from_secs(5 + 60), pause, at(10), false), None, "a machine with too much to do");
        assert_eq!(frozen(Duration::from_secs(25), pause, at(10), true), None);
        assert_eq!(frozen(pause, pause, at(10), true), None);
    }

    #[test]
    fn the_log_keeps_the_newest_sleeps_and_a_damaged_one_reads_as_empty() {
        let _home = crate::store::temp_home();
        // Full already, written at once: each `record` waits for the disk.
        let sleeps = (0..KEPT as i64).map(|n| Sleep { from: at(n * 10), to: at(n * 10 + 5) }).collect();
        crate::store::write_json(&log_path().unwrap(), &Log { sleeps }).unwrap();
        let newest = Sleep { from: at(KEPT as i64 * 10), to: at(KEPT as i64 * 10 + 5) };
        record(newest.clone());
        let kept = read();
        assert_eq!((kept.len(), &kept[0].from, kept.last()), (KEPT, &at(10), Some(&newest)));
        std::fs::write(log_path().unwrap(), b"{\"sleeps\": 7}").unwrap();
        assert_eq!(elapsed(at(0), at(10)), TimeDelta::minutes(10));
    }
}
