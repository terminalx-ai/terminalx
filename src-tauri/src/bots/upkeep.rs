//! What keeps a bot from waiting for something that will not come.
//!
//! Most of what a bot waits for is brought to it when it happens: an answer
//! is sent, a hand-off is started, a worker's report wakes the chat that asked
//! for it. Each of those can be missed: the app quit or was updated in
//! between, the bot was paused, a chat could not start, or the other agent
//! simply ended its turn. Then nothing would happen again by itself, and the
//! bot would be silent for good.
//!
//! So the automation scheduler's tick looks at what still waits, as it does
//! for check-backs. Each part is looked at where it is kept, and says there
//! what it does: the owner's messages (`items::upkeep`), hand-offs and what
//! bots sent each other (`handoffs::upkeep`), reports and started sessions
//! (`runs::upkeep`). Nothing is started for a paused bot, or for one that
//! lives elsewhere, and a tick that finds nothing writes nothing.

use chrono::{DateTime, Utc};

use crate::session::SessionManager;

/// Look at what waits, on a thread of its own: a send may start an agent, which takes seconds, and the scheduler goes
/// on meanwhile. One look at a time. In tests it is done when this returns.
pub fn tick(manager: &SessionManager, now: DateTime<Utc>) {
    if !super::enabled_cached() || !super::has_any_bots_cached() {
        return;
    }
    #[cfg(test)]
    look(manager, now);
    #[cfg(not(test))]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        static LOOKING: AtomicBool = AtomicBool::new(false);
        /// Lets the next look go, also after one that panicked.
        struct Done;
        impl Drop for Done {
            fn drop(&mut self) {
                LOOKING.store(false, Ordering::Release);
            }
        }
        if LOOKING.swap(true, Ordering::AcqRel) {
            return;
        }
        let done = Done;
        let manager = manager.clone();
        let spawned = std::thread::Builder::new().name("bot-upkeep".into()).spawn(move || {
            let _done = done;
            look(&manager, now);
        });
        if let Err(error) = spawned {
            log::warn!("look at what bots wait for: {error:#}");
        }
    }
}

/// Whether something that failed `tries` times, last at `tried`, may be tried again at `now`: a minute after the first
/// time, then twice as long each time, at most a quarter of an hour. A send starts a chat's agent, so one that cannot
/// start is not started on every tick, and a short outage does not use up every try.
pub(crate) fn may_try(tries: u32, tried: Option<&str>, now: DateTime<Utc>) -> bool {
    let wait = chrono::TimeDelta::minutes(1i64 << tries.saturating_sub(1).min(4)).min(chrono::TimeDelta::minutes(15));
    tried.and_then(|at| DateTime::parse_from_rfc3339(at).ok()).is_none_or(|at| now.signed_duration_since(at) >= wait)
}

fn look(manager: &SessionManager, now: DateTime<Utc>) {
    let bots = match crate::store::bots::list() {
        Ok(bots) => bots,
        Err(error) => return log::warn!("read the bots to look at what they wait for: {error:#}"),
    };
    let working: Vec<super::Bot> = bots.into_iter().filter(|bot| bot.paused.is_none() && bot.runs_on.here()).collect();
    if working.is_empty() {
        return;
    }
    for bot in &working {
        if bot.unknown.contains_key(super::DUTIES_MISSING) {
            super::set_up_duties(manager.sink().as_ref(), bot);
        }
        super::items::upkeep(manager, bot, now);
    }
    super::handoffs::upkeep(manager, &working, now);
    super::runs::upkeep(manager, &working, now);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_send_is_tried_again_after_a_longer_wait_each_time() {
        let now: DateTime<Utc> = "2026-11-21T12:00:00Z".parse().unwrap();
        let ago = |minutes: i64| (now - chrono::TimeDelta::minutes(minutes)).to_rfc3339();
        assert!(may_try(0, None, now), "never tried");
        for (tries, wait) in [(1, 1), (2, 2), (3, 4), (4, 8), (5, 15), (60, 15)] {
            assert!(!may_try(tries, Some(&ago(wait - 1)), now), "{tries} tries, {} minutes ago", wait - 1);
            assert!(may_try(tries, Some(&ago(wait)), now), "{tries} tries, {wait} minutes ago");
        }
        assert!(may_try(3, Some("not a time"), now), "one that cannot be read holds nothing back");
    }
}
