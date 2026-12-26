//! When a suspended cloud workspace should wake for a bot (PRO-482).
//!
//! A bot that lives on a cloud workspace keeps its duties on the workspace's
//! own scheduler (`automations`), which runs only while the workspace does.
//! The workspace is suspended once it has been idle for its idle-suspend
//! time, so it would sleep through a duty's time. The runtime therefore tells
//! the API the soonest time one of its bots' duties is due
//! (`POST /v1/cloud-workspace-bootstrap/wake-at`, terminalx-saas PRO-482):
//! the API resumes a suspended workspace at that time, and the scheduler,
//! which takes a due run within the duty's grace, runs it. `null` clears it.
//!
//! The time is read again every [`EVERY`] and sent only when it changed, or
//! once more after a failed send. An API that does not have the endpoint yet
//! (an older terminalx-saas) is asked again only after [`UNSERVED_RETRY`], not
//! every minute. Such an API also refuses the 2-minute idle window the window
//! asks for at a move, so the workspace keeps its own window there. A duty woken by an event (GitHub, Linear,
//! another bot) is read when the workspace next runs: the API cannot see such
//! an event while nothing in the workspace runs.
//!
//! A workspace that carries a ticket for an automation asks for no wake. It
//! sleeps until its checks finish or a person comes, within limits the
//! automation has for it, and an agent that sets up a bot in there must not
//! wake it past them. The server refuses such a wake as well.

use std::time::Duration;

use chrono::{DateTime, Utc};

/// How often the soonest wake is read again.
pub const EVERY: Duration = Duration::from_secs(60);
/// A wake is asked for this much before the duty's time, so the workspace is
/// up when it is due (a resume takes tens of seconds).
pub const LEAD: chrono::TimeDelta = chrono::TimeDelta::seconds(90);

/// The time to ask the API to wake the workspace at: the soonest next run of
/// a duty that is on, of a bot that lives here and is not paused, less
/// [`LEAD`]. `None` with Bots off or nothing due.
pub fn next_wake(now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if !crate::bots::enabled() {
        return None;
    }
    let bots = crate::store::bots::list().ok()?;
    let working = |id: &str| bots.iter().any(|bot| bot.id == id && bot.paused.is_none() && bot.runs_on.here());
    let automations = crate::store::automations::list().ok()?;
    automations
        .iter()
        .filter(|automation| automation.enabled)
        .filter(|automation| crate::bots::duties::owner(automation).is_some_and(|owner| working(&owner.id)))
        .filter_map(|automation| DateTime::parse_from_rfc3339(&automation.next_run_at).ok())
        .map(|at| at.with_timezone(&Utc) - LEAD)
        .min()
        // A time already past asks for no wake: the workspace is running now.
        .filter(|at| *at > now)
}

/// The body the API takes.
pub fn report(at: Option<DateTime<Utc>>) -> serde_json::Value {
    serde_json::json!({ "v": 1, "at": at.map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)) })
}

/// How long an API without the endpoint is left before it is asked again.
pub const UNSERVED_RETRY: Duration = Duration::from_secs(60 * 60);

/// How a send went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sent {
    Taken,
    Failed,
    /// The API has no such endpoint, or takes no wake from this workspace.
    Unserved,
}

/// How a send that failed is taken, from how the error is told. An answer
/// that would be the same a minute later is not asked for every minute.
pub fn failure(described: &str) -> Sent {
    let refused = ["HTTP 403", "HTTP 404", "HTTP 409", "HTTP 422"].iter().any(|status| described.ends_with(status));
    if refused { Sent::Unserved } else { Sent::Failed }
}

/// Whether this workspace carries a ticket, or did: it was made for that one
/// ticket, and is not a bot's home afterwards.
fn carries_ticket() -> bool {
    crate::issue_pipeline::store::list().is_ok_and(|pipelines| pipelines.iter().any(|pipeline| pipeline.ticket_run.is_some()))
}

/// What was last sent, so an unchanged time is not sent again.
#[derive(Default)]
pub struct Reporter {
    sent: Option<Option<DateTime<Utc>>>,
    unserved_until: Option<std::time::Instant>,
}

impl Reporter {
    /// The report to send now, if the wake changed since the last one sent.
    pub fn due(&self, wake: Option<DateTime<Utc>>) -> Option<serde_json::Value> {
        self.due_at(wake, std::time::Instant::now())
    }

    /// The same in a workspace that carries a ticket: nothing is asked for,
    /// and only a wake it asked for before the ticket came is taken back.
    pub fn due_with_ticket(&self) -> Option<serde_json::Value> {
        if matches!(self.sent, Some(Some(_))) { self.due(None) } else { None }
    }

    fn due_at(&self, wake: Option<DateTime<Utc>>, now: std::time::Instant) -> Option<serde_json::Value> {
        if self.unserved_until.is_some_and(|until| now < until) {
            return None;
        }
        (self.sent != Some(wake)).then(|| report(wake))
    }

    pub fn sent(&mut self, wake: Option<DateTime<Utc>>, outcome: Sent) {
        self.sent_at(wake, outcome, std::time::Instant::now());
    }

    fn sent_at(&mut self, wake: Option<DateTime<Utc>>, outcome: Sent, now: std::time::Instant) {
        self.unserved_until = (outcome == Sent::Unserved).then(|| now + UNSERVED_RETRY);
        if outcome == Sent::Taken {
            self.sent = Some(wake);
        }
    }
}

/// Start the thread that keeps the API told. `send` posts a report and says whether the API took it.
pub fn spawn_reporter(send: impl Fn(&serde_json::Value) -> Sent + Send + 'static) {
    std::thread::Builder::new()
        .name("cloud-wake".into())
        .spawn(move || {
            let mut reporter = Reporter::default();
            loop {
                let ticket = carries_ticket();
                let wake = if ticket { None } else { next_wake(Utc::now()) };
                let due = if ticket { reporter.due_with_ticket() } else { reporter.due(wake) };
                if let Some(body) = due {
                    reporter.sent(wake, send(&body));
                }
                std::thread::sleep(EVERY);
            }
        })
        .expect("start the cloud wake reporter");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wake_is_sent_once_until_it_changes_and_again_after_a_failure() {
        let at = DateTime::parse_from_rfc3339("2026-11-23T10:00:00Z").unwrap().with_timezone(&Utc);
        let mut reporter = Reporter::default();
        assert_eq!(reporter.due(None), Some(serde_json::json!({"v": 1, "at": null})));
        reporter.sent(None, Sent::Taken);
        assert_eq!(reporter.due(None), None);
        assert_eq!(reporter.due(Some(at)), Some(serde_json::json!({"v": 1, "at": "2026-11-23T10:00:00Z"})));
        reporter.sent(Some(at), Sent::Failed);
        assert!(reporter.due(Some(at)).is_some(), "a failed send is sent again");
        reporter.sent(Some(at), Sent::Taken);
        assert_eq!(reporter.due(Some(at)), None);
    }

    #[test]
    fn a_workspace_with_a_ticket_asks_for_no_wake_and_takes_an_earlier_one_back() {
        let _home = crate::store::temp_home();
        assert!(!carries_ticket());
        let mut stored: serde_json::Value = serde_json::from_str(include_str!("fixtures/issue_pipeline.json")).unwrap();
        crate::issue_pipeline::store::insert(&serde_json::from_value(stored.clone()).unwrap()).unwrap();
        assert!(!carries_ticket(), "a pipeline without a ticket is no reason");
        // Also once it is over: the workspace is no bot's home then either.
        stored["id"] = serde_json::json!("with-ticket");
        stored["stopped"] = serde_json::json!(true);
        stored["ticketRun"] = serde_json::json!({ "runId": "csr_1" });
        crate::issue_pipeline::store::insert(&serde_json::from_value(stored).unwrap()).unwrap();
        assert!(carries_ticket());

        let at = DateTime::parse_from_rfc3339("2026-11-23T10:00:00Z").unwrap().with_timezone(&Utc);
        let mut reporter = Reporter::default();
        assert_eq!(reporter.due_with_ticket(), None);
        reporter.sent(Some(at), Sent::Taken);
        assert_eq!(reporter.due_with_ticket(), Some(serde_json::json!({"v": 1, "at": null})));
        reporter.sent(None, Sent::Taken);
        assert_eq!(reporter.due_with_ticket(), None);
    }

    #[test]
    fn a_refusal_is_not_asked_for_again_every_minute() {
        for told in ["/v1/wake-at: HTTP 403", "/v1/wake-at: HTTP 404", "/v1/wake-at: HTTP 409", "/v1/wake-at: HTTP 422"] {
            assert_eq!(failure(told), Sent::Unserved, "{told}");
        }
        for told in ["/v1/wake-at: HTTP 503", "/v1/wake-at: HTTP 429", "connection refused", "the API rejected the runtime credential"] {
            assert_eq!(failure(told), Sent::Failed, "{told}");
        }
    }

    #[test]
    fn an_api_without_the_endpoint_is_asked_again_only_after_an_hour() {
        let now = std::time::Instant::now();
        let mut reporter = Reporter::default();
        reporter.sent_at(None, Sent::Unserved, now);
        assert_eq!(reporter.due_at(None, now + EVERY), None);
        assert_eq!(reporter.due_at(None, now + UNSERVED_RETRY - EVERY), None);
        assert!(reporter.due_at(None, now + UNSERVED_RETRY).is_some());
        reporter.sent_at(None, Sent::Taken, now + UNSERVED_RETRY);
        assert_eq!(reporter.due_at(None, now + UNSERVED_RETRY), None);
    }
}
