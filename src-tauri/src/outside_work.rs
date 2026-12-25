//! Which conversations began from text written outside the app: a ticket, a
//! pull request, an event of another service. An agent that works on such
//! text by itself gets the tools its task needs and no others, so every start
//! of its conversation asks here ([`began_outside`]).
//!
//! The mark is the tab's, set before the tab is first saved, and stays for
//! good: through a restart, a copy, and another agent or account that goes on
//! with the conversation. An Autopilot run's reviewer and resolver take their
//! author's. A part in an Autopilot run is no mark: a person's own
//! conversation has one too.

use serde::{Deserialize, Serialize};

use crate::store::index::{IssueRef, SessionEntry, TabEntry};

/// The tab entry key of the mark. Kept among the entry's unknown fields, so a
/// build that knows nothing of it carries it along unchanged.
pub(crate) const STARTED_FROM: &str = "startedFromOutside";

/// What the text was, to find it again. Never the text itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    /// `github`, `linear`, `jira`, or the kind of event.
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl Source {
    pub fn event(kind: &str) -> Self {
        Self { kind: kind.into(), identifier: None, url: None }
    }

    pub fn pull_request(number: impl std::fmt::Display, url: &str) -> Self {
        Self { kind: "github".into(), identifier: Some(format!("#{number}")), url: Some(url.into()) }
    }
}

impl From<&IssueRef> for Source {
    fn from(issue: &IssueRef) -> Self {
        Self { kind: issue.provider.clone(), identifier: Some(issue.identifier.clone()), url: Some(issue.url.clone()) }
    }
}

pub(crate) fn mark(tab: &mut TabEntry, source: &Source) {
    tab.unknown.insert(STARTED_FROM.into(), serde_json::json!(source));
}

/// `to` goes on with `from`'s work, or looks at it.
pub(crate) fn carry(from: &TabEntry, to: &mut TabEntry) {
    if let Some(mark) = from.unknown.get(STARTED_FROM) {
        to.unknown.insert(STARTED_FROM.into(), mark.clone());
    }
}

/// Whether the tab has the mark, whatever is written in it.
pub(crate) fn marked(tab: &TabEntry) -> bool {
    tab.unknown.contains_key(STARTED_FROM)
}

/// Whether the tab's conversation began from outside text. A tab without the
/// mark may be from a build that set none: it counts if a cloud workspace was
/// made for its ticket, or an automation started its session from an issue, a
/// pull request or an event, and it is the run's own tab or its reviewer's or
/// resolver's. What cannot be read counts for this start.
pub(crate) fn began_outside(entry: &SessionEntry, tab: &TabEntry) -> bool {
    use crate::automations::AutomationTrigger::{Event, Issue, JiraIssue, LinearIssue, PullRequest};
    if marked(tab) || crate::issue_pipeline::store::works_on_a_ticket(&entry.id, &tab.id) {
        return true;
    }
    let Some(automation) = &entry.automation else { return false };
    let Ok(runs) = crate::store::automations::list_runs(&automation.id) else { return true };
    let (from_outside, own) = match runs.into_iter().find(|run| run.run_id == automation.run_id) {
        // An event a bot's duty was woken by is its bot's, whose access says what it may use.
        Some(run) => (matches!(run.trigger, Issue | LinearIssue | JiraIssue | PullRequest) || run.trigger == Event && crate::bots::chat::session_bot(entry).is_none(), run.tab_id),
        // A run that is no longer kept: the issue its session was started on says it.
        None => (entry.issue.is_some() && entry.issue_work.link.is_none(), None),
    };
    let own = own.or_else(|| entry.tabs.first().map(|first| first.id.clone()));
    from_outside && (own.as_deref() == Some(tab.id.as_str()) || crate::issue_pipeline::store::takes_part(&entry.id, &tab.id))
}

#[cfg(test)]
#[path = "outside_work_tests.rs"]
mod tests;
