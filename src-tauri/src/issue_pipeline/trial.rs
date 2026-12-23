//! Trial: a run does everything it would do with automatic merge on, stops at
//! *Ready to merge*, and records what automatic merge would have done there.
//!
//! [`in_trial`] alone says whether a run is in Trial. Nothing else looks at
//! `trial` to decide that: a run whose record is still there may have left.

use chrono::{DateTime, Timelike};
use serde::{Deserialize, Deserializer, Serialize};

use super::gate::{protected_phrase, same_commit, StopReason};
use super::Pipeline;

/// Why automatic merge cannot be turned on, and why an agent's merge is refused.
pub const RUN_HELD: &str = "This run is in Trial. Leave Trial first.";
pub const PROJECT_HELD: &str = "This project is in Trial. Leave Trial first.";

/// The newest decisions kept per run.
pub const DECISION_LIMIT: usize = 20;

pub const MERGE: &str = "merge";
pub const WAIT: &str = "wait";
pub const MERGED: &str = "merged";
pub const MERGED_AFTER_CHANGES: &str = "mergedAfterChanges";
pub const CLOSED: &str = "closed";

/// A run's record of its Trial. It outlives the Trial: a person leaving sets
/// `left_at`, and what became of each decision is still filled in after that.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trial {
    #[serde(default, deserialize_with = "readable")]
    pub decisions: Vec<Decision>,
    /// When a person left Trial. Kept as it was read, whatever it is: every
    /// pipeline is in one file, which one bad value must not make unreadable,
    /// and only [`in_trial`] judges it.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub left_at: Option<serde_json::Value>,
}

/// What automatic merge would have done with one commit. Plain strings, so a
/// value a newer build writes is kept and not an error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub commit: String,
    pub at: String,
    /// [`MERGE`] or [`WAIT`].
    pub would: String,
    /// Why it would have waited for a person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    /// What became of the pull request: [`MERGED`] at this commit,
    /// [`MERGED_AFTER_CHANGES`] at another, or [`CLOSED`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reason {
    /// The stop reason's own `kind`.
    pub kind: String,
    /// A full sentence to show.
    pub text: String,
}

impl Reason {
    pub fn of(reason: &StopReason) -> Self {
        let kind = serde_json::to_value(reason).ok().and_then(|value| value["kind"].as_str().map(str::to_owned)).unwrap_or_default();
        let text = match reason {
            // What it changes comes first: a card has room for little more.
            StopReason::ProtectedCategory { hits } => {
                let phrase = protected_phrase(hits);
                let mut chars = phrase.chars();
                format!("{}{}.", chars.next().map(|first| first.to_uppercase().to_string()).unwrap_or_default(), chars.as_str())
            }
            other => other.describe(),
        };
        Self { kind, text }
    }
}

fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<serde_json::Value>, D::Error> {
    serde_json::Value::deserialize(d).map(Some)
}

/// The decisions that can be read: a bad one costs itself, not the file.
fn readable<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<Decision>, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::Array(items) => items.into_iter().filter_map(|item| serde_json::from_value(item).ok()).collect(),
        _ => Vec::new(),
    })
}

/// A run's `trial`: none for a missing one or `null`. Anything that is there
/// and is no record still holds the run in Trial.
pub(super) fn record<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Trial>, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::Null => None,
        value => Some(serde_json::from_value(value).unwrap_or_default()),
    })
}

/// Whether a run is in Trial: it has a record, and no time a person left it
/// at that can be read as RFC 3339 with a zone. Anything unreadable counts as
/// still in Trial, so a bad value never lets a run merge. `inTrial` in
/// `packages/portable/src` is its twin, and both are checked against
/// `pipelineInTrialCases.json`.
pub fn in_trial(pipeline: &Pipeline) -> bool {
    pipeline.trial.as_ref().is_some_and(|trial| !trial.left_at.as_ref().and_then(serde_json::Value::as_str).is_some_and(is_time))
}

/// Stricter than chrono alone, which also takes a space for the `T` and a leap second.
fn is_time(text: &str) -> bool {
    matches!(text.as_bytes().get(10), Some(b'T' | b't')) && DateTime::parse_from_rfc3339(text).is_ok_and(|at| at.nanosecond() < 1_000_000_000)
}

impl Trial {
    /// Put the run back in Trial, with the decisions it already has.
    pub(super) fn rejoin(&mut self) {
        self.left_at = None;
    }

    /// Record what automatic merge would do with `commit` now. The same
    /// answer as the newest one is that answer still standing, not a new one.
    pub(super) fn decide(&mut self, commit: &str, at: String, wait: Option<Reason>) {
        // The pull request is open: an ending from before it was reopened is none.
        for decision in &mut self.decisions { decision.outcome = None; }
        let would = if wait.is_some() { WAIT } else { MERGE };
        if self.decisions.last().is_some_and(|last| last.commit == commit && last.would == would && last.reason == wait) {
            return;
        }
        self.decisions.push(Decision { commit: commit.into(), at, would: would.into(), reason: wait, outcome: None });
        let over = self.decisions.len().saturating_sub(DECISION_LIMIT);
        self.decisions.drain(..over);
    }

    /// The pull request ended: merged at `commit`, or closed for `None`. One
    /// that was closed and then reopened may still be merged.
    pub(super) fn ended(&mut self, commit: Option<&str>) {
        for decision in &mut self.decisions {
            let outcome = match commit {
                Some(commit) if same_commit(commit, &decision.commit) => MERGED,
                Some(_) => MERGED_AFTER_CHANGES,
                None => CLOSED,
            };
            decision.outcome = Some(outcome.into());
        }
    }

    /// A step's copy of the record, brought up to date with the stored one:
    /// whether the run is in Trial is a person's switch, written at once, and
    /// the decisions are the step's. Nothing is decided any more once a
    /// person has left.
    pub(super) fn merge(stored: &Pipeline, working: Option<Trial>) -> Option<Trial> {
        let kept = stored.trial.as_ref()?;
        let mut decisions = working.map_or_else(|| kept.decisions.clone(), |working| working.decisions);
        if !in_trial(stored) {
            decisions.retain(|decision| kept.decisions.iter().any(|known| known.commit == decision.commit && known.at == decision.at));
        }
        Some(Trial { decisions, left_at: kept.left_at.clone() })
    }
}
