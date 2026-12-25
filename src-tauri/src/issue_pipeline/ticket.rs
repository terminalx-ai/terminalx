//! A pipeline that carries a ticket a cloud automation gave this workspace.
//!
//! It is a cloud workspace's pipeline like any other, with three differences:
//! its settings come with the ticket, the server is told how it stands (and
//! suspends the workspace while nothing happens in it), and it may ask the
//! server to merge a verified result. The workspace never merges by itself:
//! its GitHub token could, and the review ran on the same machine as the work.
//!
//! Only the shapes and the decisions that need nothing but a pipeline are
//! here. The steps are `engine::ticket_steps`; what talks to the server is
//! `cloud_agents::ticket`.

use std::time::Duration;

use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Deserializer, Serialize};

use super::gate::{same_commit, StopReason};
use super::verdict::{Decision, ReviewChecks, SecurityPass};
use super::{awake, ci_fix, Pipeline, Stage, State};
use crate::github::PrSnapshot;
use crate::store::projects::{FixChecks, IssuePipelineSettings};

/// The longest text the server takes in a note, and the longest of its own shown.
const NOTE: usize = 300;
/// How long GitHub may take to say whether a branch merges. It takes seconds
/// when it works, and no check that finishes would wake a suspended workspace for it.
/// But it begins anew with every merge into the base, and one ticket of a full
/// queue may lose to the others again and again: they are given time to get through.
pub const MERGEABILITY_MINUTES: u32 = 30;

/// What a person reads after that: true of silence and of a lost race alike.
pub fn not_let_through() -> String {
    format!("GitHub has not let the merge through for {MERGEABILITY_MINUTES} minutes.")
}

pub const FOR_CHECKS: &str = "checks";
pub const FOR_MERGEABILITY: &str = "mergeability";
/// The automation is paused, or at a limit: the server suspends the workspace.
pub const FOR_AUTOMATION: &str = "automation";
/// This runtime's own: the server saw a conflict before this workspace did.
pub const FOR_CONFLICT: &str = "conflict";
/// This runtime's own: the server gave no answer it can use.
pub const FOR_SERVER: &str = "server";

/// What a ticket brings to its pipeline. Every field may be missing, so a
/// record an older or newer build wrote still reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TicketRun {
    /// The server's name for the run.
    pub run_id: String,
    /// The automation has a verified result merged, by the server. Off, it
    /// stops at *Ready to merge* for a person.
    pub verified: bool,
    pub merge_method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_check_command: Option<String>,
    /// The command's result stands in where GitHub ran no check at all.
    pub accept_local_checks: bool,
    pub protected_paths: Vec<String>,
    /// The ticket reached the author. Until then nothing here goes on by
    /// itself after a restart: the author would not know what to do.
    pub begun: bool,
    /// The pull request's head as last read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<Head>,
    /// The commit the server was asked to merge, until its answer is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_asked: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_wait: Option<MergeWait>,
    /// Since when GitHub has not said whether the branch merges. Its limit is
    /// short, so it is not counted from when the checks began.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mergeability_since: Option<DateTime<Utc>>,
    /// The server leaves this commit to a person. It is not asked again about
    /// it until somebody presses *Check again*.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_person: Option<MergePerson>,
    /// How often in a row a turn cut off by a sleep was taken up again.
    #[serde(skip_serializing_if = "super::is_zero")]
    pub continued: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Head {
    pub sha: String,
    pub branch: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeWait {
    pub commit: String,
    /// `checks`, `mergeability`, `automation`, `conflict` or `server`. Text, so that a
    /// newer server's word is kept and is no error.
    pub what: String,
    /// The server is not asked again before this.
    pub until: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MergePerson {
    pub commit: String,
    pub reason: String,
    pub text: String,
}

/// A pipeline's `ticketRun`. All pipelines are in one file, which one record
/// nobody can read must not make unreadable. Without it the pipeline is a
/// cloud workspace's like any other, which stops for a person.
pub(super) fn record<'de, D: Deserializer<'de>>(d: D) -> Result<Option<TicketRun>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value::<Option<TicketRun>>(value).ok().flatten().filter(|ticket| !ticket.run_id.is_empty()))
}

impl TicketRun {
    /// The project's settings as this ticket has them. What the automation
    /// says goes ahead of the project; what the project keeps for a person stays so.
    pub fn settings(&self, mut project: IssuePipelineSettings, max_rounds: u32) -> IssuePipelineSettings {
        if matches!(self.merge_method.as_str(), "merge" | "squash" | "rebase") {
            project.merge_method = self.merge_method.clone();
        }
        project.local_check_command = self.local_check_command.clone();
        // Local checks stand in for GitHub's only where there are none, never beside a failed one.
        project.local_checks_only = false;
        let accepts = self.accept_local_checks && self.local_check_command.is_some();
        if self.verified {
            // The server counts every check and protects these whatever the project says.
            project.allow_no_ci = accepts;
            project.ignored_checks.clear();
            project.protected.migrations = true;
            project.protected.deploy = true;
            project.protected.security = true;
        } else {
            project.allow_no_ci |= accepts;
        }
        project.protected.paths.extend(self.protected_paths.iter().cloned());
        // Nobody is there to send a failed check back to the author. A fix's
        // review is one of the ticket's rounds, so its rounds bound both.
        let fix = project.fix_checks.take().unwrap_or_default();
        project.fix_checks = Some(FixChecks { enabled: true, max_rounds, ..fix });
        project
    }
}

/// How long a pipeline has waited since `since`: for a ticket, the time its
/// workspace was awake. Every other pipeline is measured as it always was.
pub fn waited(pipeline: &Pipeline, since: DateTime<Utc>, now: DateTime<Utc>) -> TimeDelta {
    if pipeline.ticket_run.is_some() { awake::elapsed(since, now) } else { now - since }
}

/// Whether a ticket's workspace slept at any time since `since`.
pub fn slept_since(pipeline: &Pipeline, since: DateTime<Utc>, now: DateTime<Utc>) -> bool {
    waited(pipeline, since, now) < now - since
}

/// Whether a ticket waits for nothing but checks on GitHub. Its workspace may
/// sleep through that: one that finishes wakes it.
pub fn waits_on_checks(pipeline: &Pipeline) -> bool {
    let Some(ticket) = &pipeline.ticket_run else { return false };
    if pipeline.state != State::Waiting || pipeline.stage != Stage::Merge {
        return false;
    }
    if let Some(wait) = &ticket.merge_wait {
        return wait.what == FOR_CHECKS;
    }
    pipeline.checks.as_ref().is_some_and(|checks| checks.since.is_some() && checks.until.is_none())
        || pipeline.ci_fix.as_ref().is_some_and(|fix| fix.is(ci_fix::RERUN) || fix.is(ci_fix::SETTLING))
}

/// Whether a ticket is only asking the server again about a commit it was told
/// to wait for checks with. Most often the answer is the same.
pub fn asks_again(pipeline: &Pipeline) -> bool {
    let Some(ticket) = &pipeline.ticket_run else { return false };
    pipeline.state == State::Working
        && pipeline.stage == Stage::Merge
        && ticket.merge_asked.as_ref().zip(ticket.merge_wait.as_ref()).is_some_and(|(asked, wait)| wait.what == FOR_CHECKS && same_commit(asked, &wait.commit))
}

/// Whether a ticket waits for something its workspace may sleep through: the
/// checks, or an automation that is paused or at a limit. The server knows of
/// both and wakes it. Counted as work, the second would keep the machine on
/// for as long as a pause lets a turn finish, with nothing to finish.
pub fn may_sleep(pipeline: &Pipeline) -> bool {
    waits_on_checks(pipeline)
        || pipeline.state == State::Waiting
            && pipeline.stage == Stage::Merge
            && pipeline.ticket_run.as_ref().and_then(|ticket| ticket.merge_wait.as_ref()).is_some_and(|wait| wait.what == FOR_AUTOMATION)
}

/// Cut to what the server takes, which counts characters as JavaScript does.
/// One line of plain text: a note is shown in a list, and for a control
/// character in it (the colours of a failed test run) the server refuses the
/// whole report, hears nothing more, and stops the workspace as silent.
pub fn short_text(text: &str) -> String {
    let text = crate::background_tasks::strip_ansi(text);
    let text: String = text.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.encode_utf16().count() <= NOTE {
        return text;
    }
    let mut left = NOTE - 1;
    let kept: String = text.chars().take_while(|ch| { let fits = ch.len_utf16() <= left; left = left.saturating_sub(ch.len_utf16()); fits }).collect();
    format!("{}…", kept.trim_end())
}

fn full_sha(commit: &str) -> bool {
    commit.len() == 40 && commit.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

// ---- what the server is told ------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub v: u8,
    pub run_id: String,
    /// Only grows: the server drops one that arrives after a newer one.
    pub seq: u64,
    pub pipeline: StatusPipeline,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr: Option<StatusPr>,
    pub needs: Needs,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusPipeline {
    pub id: String,
    pub stage: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_kind: Option<String>,
    pub round: u32,
    pub max_rounds: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_commit: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusPr {
    pub number: u64,
    pub url: String,
    pub head_sha: String,
    pub head_branch: String,
}

/// What a ticket waits for, and so whether its workspace has to be awake.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Needs {
    /// It is at work.
    Nothing,
    Person,
    Checks,
    /// It has ended.
    Over,
}

/// `in_step`: a step is under way (a push, a pull request being opened, a
/// merge being asked for). The workspace is not said to have nothing to do
/// before that is done, whatever the pipeline says meanwhile.
pub fn needs(pipeline: &Pipeline, in_step: bool) -> Needs {
    let over = pipeline.stopped || matches!(pipeline.state, State::Merged | State::Stopped) || matches!((pipeline.state, &pipeline.reason), (State::NeedsYou, Some(StopReason::PullRequestClosed)));
    if in_step {
        Needs::Nothing
    } else if over {
        Needs::Over
    } else if matches!(pipeline.state, State::ReadyToMerge | State::NeedsYou) {
        Needs::Person
    } else if waits_on_checks(pipeline) {
        Needs::Checks
    } else {
        Needs::Nothing
    }
}

/// A plain word of the engine's as it is stored: `readyToMerge`, `checksFailed`.
fn word<T: Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(word)) => word,
        Ok(serde_json::Value::Object(fields)) => fields.get("kind").and_then(serde_json::Value::as_str).unwrap_or_default().to_string(),
        _ => String::new(),
    }
}

impl Status {
    /// How `pipeline` stands. `seq` is left at zero for whoever sends it.
    pub fn of(pipeline: &Pipeline, in_step: bool) -> Option<Self> {
        let ticket = pipeline.ticket_run.as_ref()?;
        // Without a full commit the server could match no check to it.
        let head = ticket.head.as_ref().filter(|head| full_sha(&head.sha) && !head.branch.is_empty());
        Some(Self {
            v: 1,
            run_id: ticket.run_id.clone(),
            seq: 0,
            pipeline: StatusPipeline {
                id: pipeline.id.clone(),
                stage: word(&pipeline.stage),
                state: word(&pipeline.state),
                note: pipeline.note.as_deref().map(short_text).filter(|note| !note.is_empty()),
                reason_kind: pipeline.reason.as_ref().map(word).filter(|kind| !kind.is_empty()),
                round: pipeline.round,
                max_rounds: pipeline.max_rounds,
                review_commit: pipeline.review_commit.clone().filter(|commit| full_sha(commit)),
            },
            pr: pipeline.pr.as_ref().zip(head).map(|(link, head)| StatusPr { number: link.number, url: link.url.clone(), head_sha: head.sha.clone(), head_branch: head.branch.clone() }),
            needs: needs(pipeline, in_step),
        })
    }
}

// ---- asking for the merge ---------------------------------------------------

/// A request to merge one reviewed commit. Only [`MergeAsk::of`] makes one,
/// so what the gate refuses cannot be asked for by another path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeAsk {
    v: u8,
    run_id: String,
    pr: u64,
    head_sha: String,
    review: AskedReview,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_check: Option<AskedLocalCheck>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct AskedReview {
    commit: String,
    decision: &'static str,
    open_findings: usize,
    security_pass: &'static str,
    checks: &'static str,
    rounds: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct AskedLocalCheck {
    commit: String,
    command: String,
    passed: bool,
}

impl MergeAsk {
    /// The request for the head `pr` is at, or why there can be none: every
    /// line of it is read from the review of exactly that commit.
    pub fn of(pipeline: &Pipeline, pr: &PrSnapshot) -> Result<Self, &'static str> {
        let ticket = pipeline.ticket_run.as_ref().ok_or("this is not a ticket's pipeline")?;
        if !ticket.verified {
            return Err("this automation leaves the merge to a person");
        }
        if !full_sha(&pr.head_sha) {
            return Err("GitHub did not name the commit in full");
        }
        let verdict = pipeline.verdict.as_ref().ok_or("the pull request has not been reviewed")?;
        if !same_commit(&verdict.commit, &pr.head_sha) {
            return Err("the review is of another commit");
        }
        // Counted as the gate counts them: a finding below medium blocks nothing.
        let open_findings = verdict.blocking().count();
        if verdict.decision != Decision::Merge || open_findings != 0 {
            return Err("the review asks for changes");
        }
        let security_pass = match verdict.security_pass {
            SecurityPass::Clean => "clean",
            SecurityPass::NotNeeded if pipeline.security_areas.is_empty() => "not_needed",
            SecurityPass::NotNeeded => return Err("the change calls for a security pass and none was reported"),
            SecurityPass::Flagged => return Err("the security pass flagged the change"),
        };
        let checks = match verdict.checks {
            Some(ReviewChecks::Passed) => "passed",
            Some(ReviewChecks::NotRun) | None => "not_run",
            Some(ReviewChecks::Failed) => return Err("the reviewer's checks failed"),
        };
        let local_check = pipeline
            .local_check
            .as_ref()
            .filter(|check| same_commit(&check.head, &pr.head_sha) && ticket.local_check_command.as_deref() == Some(check.command.as_str()))
            .map(|check| AskedLocalCheck { commit: pr.head_sha.clone(), command: check.command.clone(), passed: true });
        Ok(Self {
            v: 1,
            run_id: ticket.run_id.clone(),
            pr: pr.number,
            head_sha: pr.head_sha.clone(),
            review: AskedReview { commit: pr.head_sha.clone(), decision: "merge", open_findings, security_pass, checks, rounds: pipeline.round.min(99) },
            local_check,
        })
    }

    #[cfg(test)]
    pub(crate) fn head_sha(&self) -> &str {
        &self.head_sha
    }
}

/// What the server made of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeAnswer {
    Merged,
    Wait { what: String, retry_after: Duration },
    Person { reason: String, text: String },
    /// The run is over on the server: the pipeline stops.
    Settled(String),
}
