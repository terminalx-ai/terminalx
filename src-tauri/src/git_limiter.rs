//! 3-lane Git process concurrency and start-rate limiter.
//!
//! Separates Git subprocess work into three priority lanes so background
//! status/diff polling and asynchronous checkpoint captures never starve
//! interactive user Git operations:
//!
//! 1. [`GitLane::Interactive`] — user-initiated Git operations (commit, push,
//!    checkout, undo/reset, diff open). Gets strict priority and reserved slots.
//! 2. [`GitLane::BackgroundPoll`] — background workspace status/diff polls.
//! 3. [`GitLane::Checkpoint`] — asynchronous post-turn checkpoint captures.
//!
//! Adapted and modified in pure Rust for TerminalX from Paseo's 3-lane Git
//! process scheduler architecture (`getpaseo/paseo`, Apache-2.0; see
//! THIRD-PARTY-NOTICES.md).

use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Priority lane for a Git subprocess invocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum GitLane {
    /// Highest priority: interactive user-initiated Git actions.
    Interactive = 0,
    /// Middle priority: background status/diff polls and workspace refreshes.
    BackgroundPoll = 1,
    /// Lowest priority: asynchronous turn checkpoint snapshots and retention.
    Checkpoint = 2,
}

/// Concurrency and start-rate limits for [`GitLimiter`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GitLimiterPolicy {
    /// Maximum number of concurrent Git operations across all lanes.
    pub max_concurrency: usize,
    /// Maximum number of Git operations started within any 1-second sliding window.
    pub max_starts_per_sec: usize,
    /// Concurrency slots reserved exclusively for [`GitLane::Interactive`] so
    /// background polls and checkpoints can never saturate the pool.
    pub reserved_interactive_slots: usize,
}

impl Default for GitLimiterPolicy {
    fn default() -> Self {
        Self {
            max_concurrency: 8,
            max_starts_per_sec: 64,
            reserved_interactive_slots: 2,
        }
    }
}

/// Point-in-time snapshot of limiter activity and contention.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GitLimiterStats {
    pub active: usize,
    pub active_interactive: usize,
    pub active_background: usize,
    pub active_checkpoint: usize,
    pub waiting_interactive: usize,
    pub waiting_background: usize,
    pub waiting_checkpoint: usize,
    pub total_acquired: u64,
    pub max_observed_concurrency: usize,
}

struct State {
    active: usize,
    active_by_lane: [usize; 3],
    waiters: [VecDeque<u64>; 3],
    next_ticket: u64,
    recent_starts: VecDeque<Instant>,
    total_acquired: u64,
    max_observed_concurrency: usize,
}

impl State {
    fn new() -> Self {
        Self {
            active: 0,
            active_by_lane: [0; 3],
            waiters: [VecDeque::new(), VecDeque::new(), VecDeque::new()],
            next_ticket: 0,
            recent_starts: VecDeque::new(),
            total_acquired: 0,
            max_observed_concurrency: 0,
        }
    }

    fn prune_starts(&mut self, now: Instant) {
        let cutoff = now.checked_sub(Duration::from_secs(1));
        while let Some(&front) = self.recent_starts.front() {
            if cutoff.is_some_and(|c| front <= c) {
                self.recent_starts.pop_front();
            } else {
                break;
            }
        }
    }

    fn has_higher_priority_waiter(&self, lane: GitLane) -> bool {
        let idx = lane as usize;
        (0..idx).any(|higher| !self.waiters[higher].is_empty())
    }

    fn is_head_of_lane(&self, lane: GitLane, ticket: u64) -> bool {
        self.waiters[lane as usize].front().copied() == Some(ticket)
    }

    fn remove_ticket(&mut self, lane: GitLane, ticket: u64) {
        let q = &mut self.waiters[lane as usize];
        if q.front().copied() == Some(ticket) {
            q.pop_front();
        } else if let Some(pos) = q.iter().position(|&t| t == ticket) {
            q.remove(pos);
        }
    }
}

/// Thread-safe 3-lane concurrency and start-rate limiter for Git commands.
pub struct GitLimiter {
    policy: GitLimiterPolicy,
    state: Mutex<State>,
    ready: Condvar,
}

/// RAII permit held for the duration of one Git operation.
pub struct GitPermit<'a> {
    limiter: &'a GitLimiter,
    lane: GitLane,
}

impl Drop for GitPermit<'_> {
    fn drop(&mut self) {
        let mut state = self.limiter.state.lock().unwrap_or_else(|e| e.into_inner());
        state.active = state.active.saturating_sub(1);
        let idx = self.lane as usize;
        state.active_by_lane[idx] = state.active_by_lane[idx].saturating_sub(1);
        self.limiter.ready.notify_all();
    }
}

impl GitLimiter {
    /// Create a new limiter with the given policy (clamping invalid zeroes to 1).
    pub fn new(mut policy: GitLimiterPolicy) -> Self {
        policy.max_concurrency = policy.max_concurrency.max(1);
        policy.max_starts_per_sec = policy.max_starts_per_sec.max(1);
        if policy.max_concurrency <= 1 {
            policy.reserved_interactive_slots = 0;
        } else {
            policy.reserved_interactive_slots =
                policy.reserved_interactive_slots.min(policy.max_concurrency - 1);
        }
        Self {
            policy,
            state: Mutex::new(State::new()),
            ready: Condvar::new(),
        }
    }

    /// The effective policy this limiter enforces.
    #[allow(dead_code)]
    pub fn policy(&self) -> GitLimiterPolicy {
        self.policy
    }

    /// Maximum total concurrent slots a given lane is permitted to enter.
    fn concurrency_cap_for(&self, lane: GitLane) -> usize {
        match lane {
            GitLane::Interactive => self.policy.max_concurrency,
            GitLane::BackgroundPoll | GitLane::Checkpoint => {
                self.policy.max_concurrency.saturating_sub(self.policy.reserved_interactive_slots).max(1)
            }
        }
    }

    /// Acquire a permit in `lane`, blocking until concurrency, lane priority,
    /// and start-rate limits allow the operation to start.
    pub fn acquire(&self, lane: GitLane) -> GitPermit<'_> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let ticket = state.next_ticket;
        state.next_ticket = state.next_ticket.wrapping_add(1);
        state.waiters[lane as usize].push_back(ticket);

        let cap = self.concurrency_cap_for(lane);
        loop {
            let now = Instant::now();
            state.prune_starts(now);

            let can_take_slot = state.active < cap
                && state.is_head_of_lane(lane, ticket)
                && !state.has_higher_priority_waiter(lane);

            if can_take_slot {
                if state.recent_starts.len() < self.policy.max_starts_per_sec {
                    state.remove_ticket(lane, ticket);
                    state.active += 1;
                    state.active_by_lane[lane as usize] += 1;
                    state.recent_starts.push_back(now);
                    state.total_acquired = state.total_acquired.saturating_add(1);
                    if state.active > state.max_observed_concurrency {
                        state.max_observed_concurrency = state.active;
                    }
                    // Notify remaining waiters in case another slot is free.
                    self.ready.notify_all();
                    return GitPermit { limiter: self, lane };
                }

                // Rate-limited: sleep until the oldest start leaves the 1s window
                // or another waiter/slot event arrives.
                let wait = state
                    .recent_starts
                    .front()
                    .and_then(|&oldest| {
                        (oldest + Duration::from_secs(1)).checked_duration_since(now)
                    })
                    .unwrap_or(Duration::from_millis(1));
                let (guard, _) = self
                    .ready
                    .wait_timeout(state, wait.max(Duration::from_millis(1)))
                    .unwrap_or_else(|e| e.into_inner());
                state = guard;
                continue;
            }

            state = self.ready.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Try to acquire a permit immediately without blocking.
    #[allow(dead_code)]
    pub fn try_acquire(&self, lane: GitLane) -> Option<GitPermit<'_>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        state.prune_starts(now);
        let cap = self.concurrency_cap_for(lane);
        if state.active >= cap
            || !state.waiters[lane as usize].is_empty()
            || state.has_higher_priority_waiter(lane)
            || state.recent_starts.len() >= self.policy.max_starts_per_sec
        {
            return None;
        }
        state.active += 1;
        state.active_by_lane[lane as usize] += 1;
        state.recent_starts.push_back(now);
        state.total_acquired = state.total_acquired.saturating_add(1);
        if state.active > state.max_observed_concurrency {
            state.max_observed_concurrency = state.active;
        }
        Some(GitPermit { limiter: self, lane })
    }

    /// Execute `f` while holding a permit in `lane`.
    #[allow(dead_code)]
    pub fn run<T>(&self, lane: GitLane, f: impl FnOnce() -> T) -> T {
        let _permit = self.acquire(lane);
        f()
    }

    /// Snapshot current active, queued, and cumulative statistics.
    #[allow(dead_code)]
    pub fn stats(&self) -> GitLimiterStats {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        GitLimiterStats {
            active: state.active,
            active_interactive: state.active_by_lane[GitLane::Interactive as usize],
            active_background: state.active_by_lane[GitLane::BackgroundPoll as usize],
            active_checkpoint: state.active_by_lane[GitLane::Checkpoint as usize],
            waiting_interactive: state.waiters[GitLane::Interactive as usize].len(),
            waiting_background: state.waiters[GitLane::BackgroundPoll as usize].len(),
            waiting_checkpoint: state.waiters[GitLane::Checkpoint as usize].len(),
            total_acquired: state.total_acquired,
            max_observed_concurrency: state.max_observed_concurrency,
        }
    }
}

thread_local! {
    static CURRENT_LANE: Cell<GitLane> = const { Cell::new(GitLane::Interactive) };
}

struct LaneReset {
    previous: GitLane,
}

impl Drop for LaneReset {
    fn drop(&mut self) {
        CURRENT_LANE.with(|cell| cell.set(self.previous));
    }
}

/// Run `f` with `lane` as the ambient thread-local Git lane. Restores the
/// previous lane on return or unwind.
pub fn with_lane<T>(lane: GitLane, f: impl FnOnce() -> T) -> T {
    let previous = CURRENT_LANE.with(|cell| cell.replace(lane));
    let _reset = LaneReset { previous };
    f()
}

/// The ambient lane for the current thread (defaults to [`GitLane::Interactive`]).
pub fn current_lane() -> GitLane {
    CURRENT_LANE.with(Cell::get)
}

/// Process-wide 3-lane Git limiter singleton.
pub fn global() -> &'static GitLimiter {
    static GLOBAL: OnceLock<GitLimiter> = OnceLock::new();
    GLOBAL.get_or_init(|| GitLimiter::new(GitLimiterPolicy::default()))
}

/// Acquire a permit from the global limiter in the specified `lane`.
#[allow(dead_code)]
pub fn acquire(lane: GitLane) -> GitPermit<'static> {
    global().acquire(lane)
}

/// A place in the global limiter, held while one Git command (or one pair of
/// them piped together) runs.
pub struct CurrentPermit {
    _permit: GitPermit<'static>,
}

/// Acquire a permit from the global limiter in the thread's ambient lane.
///
/// Prepare the command first and hold the permit only while it runs: a thread
/// that waits here with a permit in its hands could wait for itself. Every
/// test that runs Git checks that no thread does.
pub fn acquire_current() -> CurrentPermit {
    #[cfg(test)]
    PLACES.with(|places| {
        let (taken, held) = places.get();
        assert!(!held, "this thread waits for a place in the Git limit while it holds one");
        places.set((taken + 1, true));
    });
    CurrentPermit { _permit: global().acquire(current_lane()) }
}

#[cfg(test)]
impl Drop for CurrentPermit {
    fn drop(&mut self) {
        PLACES.with(|places| places.set((places.get().0, false)));
    }
}

#[cfg(test)]
thread_local! {
    /// How many places this thread has taken, and whether it holds one now.
    static PLACES: Cell<(u64, bool)> = const { Cell::new((0, false)) };
}

/// How many places in the global limiter this thread has taken.
#[cfg(test)]
pub(crate) fn places_for_test() -> u64 {
    PLACES.with(|places| places.get().0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    #[test]
    fn enforces_max_concurrency_across_threads() {
        let limiter = Arc::new(GitLimiter::new(GitLimiterPolicy {
            max_concurrency: 3,
            max_starts_per_sec: 1000,
            reserved_interactive_slots: 0,
        }));
        let barrier = Arc::new(Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let l = limiter.clone();
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                l.run(GitLane::Interactive, || {
                    std::thread::sleep(Duration::from_millis(15));
                });
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let stats = limiter.stats();
        assert_eq!(stats.total_acquired, 8);
        assert_eq!(stats.active, 0);
        assert!(
            stats.max_observed_concurrency <= 3,
            "observed concurrency {} exceeded cap 3",
            stats.max_observed_concurrency
        );
    }

    #[test]
    fn reserved_interactive_slots_prevent_background_starvation() {
        let limiter = GitLimiter::new(GitLimiterPolicy {
            max_concurrency: 4,
            max_starts_per_sec: 100,
            reserved_interactive_slots: 2,
        });
        // Background + checkpoint can hold at most 2 slots (4 - 2 reserved).
        let p1 = limiter.try_acquire(GitLane::Checkpoint).expect("slot 1");
        let p2 = limiter.try_acquire(GitLane::BackgroundPoll).expect("slot 2");
        assert!(
            limiter.try_acquire(GitLane::Checkpoint).is_none(),
            "checkpoint must not consume reserved interactive slots"
        );
        assert!(
            limiter.try_acquire(GitLane::BackgroundPoll).is_none(),
            "background poll must not consume reserved interactive slots"
        );
        // Interactive can still acquire both reserved slots immediately.
        let i1 = limiter.try_acquire(GitLane::Interactive).expect("interactive slot 1");
        let i2 = limiter.try_acquire(GitLane::Interactive).expect("interactive slot 2");
        assert!(limiter.try_acquire(GitLane::Interactive).is_none(), "pool now full");
        let stats = limiter.stats();
        assert_eq!(stats.active, 4);
        assert_eq!(stats.active_interactive, 2);
        assert_eq!(stats.active_background, 1);
        assert_eq!(stats.active_checkpoint, 1);
        drop((p1, p2, i1, i2));
        assert_eq!(limiter.stats().active, 0);
    }

    #[test]
    fn wakes_waiters_in_strict_lane_priority_order() {
        let limiter = Arc::new(GitLimiter::new(GitLimiterPolicy {
            max_concurrency: 1,
            max_starts_per_sec: 1000,
            reserved_interactive_slots: 0,
        }));
        let order = Arc::new(Mutex::new(Vec::<GitLane>::new()));
        let hold = limiter.acquire(GitLane::Interactive);

        let spawn_waiter = |lane: GitLane| {
            let l = limiter.clone();
            let o = order.clone();
            std::thread::spawn(move || {
                let _p = l.acquire(lane);
                o.lock().unwrap().push(lane);
            })
        };

        // Enqueue lowest priority first, then middle, then highest.
        let t_cp = spawn_waiter(GitLane::Checkpoint);
        while limiter.stats().waiting_checkpoint < 1 {
            std::thread::sleep(Duration::from_millis(1));
        }
        let t_bg = spawn_waiter(GitLane::BackgroundPoll);
        while limiter.stats().waiting_background < 1 {
            std::thread::sleep(Duration::from_millis(1));
        }
        let t_int = spawn_waiter(GitLane::Interactive);
        while limiter.stats().waiting_interactive < 1 {
            std::thread::sleep(Duration::from_millis(1));
        }

        drop(hold);
        t_int.join().unwrap();
        t_bg.join().unwrap();
        t_cp.join().unwrap();

        assert_eq!(
            *order.lock().unwrap(),
            vec![GitLane::Interactive, GitLane::BackgroundPoll, GitLane::Checkpoint]
        );
    }

    #[test]
    fn a_thread_that_holds_a_place_may_not_wait_for_another() {
        let first = acquire_current();
        assert!(std::panic::catch_unwind(|| drop(acquire_current())).is_err());
        drop(first);
        drop(acquire_current());
    }

    #[test]
    fn ambient_lane_nests_and_restores_across_panics() {
        assert_eq!(current_lane(), GitLane::Interactive);
        with_lane(GitLane::BackgroundPoll, || {
            assert_eq!(current_lane(), GitLane::BackgroundPoll);
            let res = std::panic::catch_unwind(|| {
                with_lane(GitLane::Checkpoint, || {
                    assert_eq!(current_lane(), GitLane::Checkpoint);
                    panic!("simulated failure");
                });
            });
            assert!(res.is_err());
            assert_eq!(current_lane(), GitLane::BackgroundPoll);
        });
        assert_eq!(current_lane(), GitLane::Interactive);
    }

    #[test]
    fn enforces_starts_per_second_rate_limit() {
        let limiter = GitLimiter::new(GitLimiterPolicy {
            max_concurrency: 4,
            max_starts_per_sec: 2,
            reserved_interactive_slots: 0,
        });
        let p1 = limiter.try_acquire(GitLane::Interactive).expect("first start");
        drop(p1);
        let p2 = limiter.try_acquire(GitLane::Interactive).expect("second start");
        drop(p2);
        // Third immediate start within the 1s window must be rate-limited.
        assert!(limiter.try_acquire(GitLane::Interactive).is_none());
    }
}
