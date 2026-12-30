//! A session started from an issue, carried through to a merge.
//!
//! Five stages, each visible on the issue page:
//!
//! 1. **Work.** The session the issue page (or the CLI) started, as before.
//! 2. **Pull request.** When the author reports the work done and checked,
//!    TerminalX pushes the branch and opens a pull request that links and
//!    closes the issue; a Linear issue moves to its team's review state.
//! 3. **Review.** A second session that did not write the code reads the pull
//!    request's head commit and answers with a verdict and findings.
//! 4. **Address.** Findings go back to the author; it fixes, TerminalX pushes,
//!    the reviewer reads the new head. At most `max_rounds` reviews.
//! 5. **Merge.** By default the pipeline stops at *Ready to merge*. With the
//!    issue's switch on, TerminalX merges if [`gate::decide`] says every
//!    condition holds for the pull request's current head. A run in
//!    [`trial`] stops there too, and records what the switch would have done.
//!
//! A merge is the end of it, unless the branch goes on: new commits with
//! another open pull request are carried by the same run, from the review on.
//!
//! The pipeline never acts on what a session seems to mean. The author says
//! "done" in a status block and the reviewer gives its verdict in a review
//! block ([`verdict`]); a reply without one is asked for it once and then left
//! to a person. A verdict counts for one commit only, and the merge is pinned
//! to that commit.
//!
//! [`engine`] is the state machine. It reaches the world through
//! [`engine::Host`], so the same code runs in the app, in a cloud
//! workspace's runtime, and under test. Where it runs is where the
//! workspace is: the desktop backend for a project on this computer
//! ([`desktop`]), the workspace's runtime for a cloud one ([`runtime`]). A
//! cloud workspace never merges by itself: it stops at *Ready to merge*, and
//! a person merges from the issue page with their own `gh`, pinned the same
//! way. One that carries a ticket for an automation that has verified results
//! merged asks the server to do it instead ([`ticket`]).

pub mod admission;
pub mod auto_pr;
pub mod awake;
pub mod carry;
pub mod categories;
pub mod ci_fix;
pub mod ci_fix_prompt;
pub mod cloud_merge;
#[cfg(feature = "desktop")]
pub mod desktop;
pub mod engine;
#[cfg(test)]
mod engine_tests;
pub mod gate;
pub mod host;
pub mod locks;
pub mod prompts;
pub mod runtime;
pub mod store;
pub mod ticket;
pub mod trial;
pub mod verdict;

use serde::{Deserialize, Serialize};

use crate::store::index::IssueRef;
pub use gate::StopReason;
pub use trial::in_trial;
pub use verdict::Verdict;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Reproduce,
    Plan,
    Work,
    PullRequest,
    Review,
    Address,
    Resolve,
    Merge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// A session or TerminalX is doing this stage's work.
    Working,
    /// Nothing to do but wait for GitHub: checks running, a merge queued.
    Waiting,
    /// Reviewed, green and mergeable; a person merges it.
    ReadyToMerge,
    /// Stopped for the reason in `reason`.
    NeedsYou,
    Merged,
    /// A person stopped it.
    Stopped,
    /// Question issue answered directly without creating a branch or pull request.
    Answered,
}

/// What kind of issue intake triage classified this run as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IssueKind {
    Bug,
    Feature,
    Question,
}

/// Structured reproduction recorded by the author before editing production code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReproductionRecord {
    pub repro_location: String,
    pub repro_summary: String,
    #[serde(default)]
    pub repro_output: String,
}

/// Structured short feature plan submitted for human approval before branching or editing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeaturePlan {
    pub plan_steps: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plan_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<String>,
}

/// Classify an issue from its labels first, then its title when labels do not specify a kind.
pub fn infer_issue_kind(title: &str, labels: &[String]) -> Option<IssueKind> {
    for label in labels {
        let normalized = label.trim().to_ascii_lowercase();
        if matches!(normalized.as_str(), "bug" | "defect" | "regression" | "crash" | "fix") {
            return Some(IssueKind::Bug);
        }
        if matches!(normalized.as_str(), "feature" | "enhancement" | "feat" | "proposal" | "rfc") {
            return Some(IssueKind::Feature);
        }
        if matches!(normalized.as_str(), "question" | "support" | "help" | "help wanted" | "q&a") {
            return Some(IssueKind::Question);
        }
    }
    let lowered = title.trim().to_ascii_lowercase();
    if lowered.starts_with("bug:") || lowered.starts_with("[bug]") || lowered.starts_with("fix:") {
        return Some(IssueKind::Bug);
    }
    if lowered.starts_with("feat:") || lowered.starts_with("feature:") || lowered.starts_with("[feature]") {
        return Some(IssueKind::Feature);
    }
    if lowered.ends_with('?') || lowered.starts_with("question:") || lowered.starts_with("[question]") {
        return Some(IssueKind::Question);
    }
    None
}

/// One conversation: a session and the tab in it the pipeline talks to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRef {
    pub session_id: String,
    pub tab_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrLink {
    pub number: u64,
    pub url: String,
    /// The branch it merges into.
    pub base: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MergedBy {
    /// The switch was on and every condition held.
    Pipeline,
    /// A person pressed Merge on the issue page.
    Person,
    /// Merged somewhere else: GitHub, the PR panel, another tool.
    Elsewhere,
}

/// A merge GitHub took and has not made yet (a merge queue).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeRequest {
    pub commit: String,
    pub by: MergedBy,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeRecord {
    pub commit: String,
    pub at: String,
    pub by: MergedBy,
}

/// One line of the record on the issue page.
/// Attribution only: a CLI's reported session grants no person-only authority.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SwitchActor {
    Person,
    SelfUi { session_id: Option<String>, tab_id: Option<String> },
    Cli { session_id: Option<String>, tab_id: Option<String> },
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub at: String,
    pub stage: Stage,
    /// `started`, `authorPending`, `workDone`, `pullRequest`, `tracker`, `reviewRequested`,
    /// `reviewPending`, `reviewAgain` (a review set aside because the branch
    /// moved during it, asked again in the same round), `verdict`, `findingsPosted`, `findingsSent`, `pushed`,
    /// `followUp` (an issue for the small findings a merge left open),
    /// `reminder`, `waiting`, `readyToMerge`, `needsYou`, `answered`, `merged`,
    /// `stopped`, `resumed`, `participantsReleased`, `lateReply`, `autoMerge`, `resolveConflicts`, `projectSettings`,
    /// `resolutionRequested`, `resolutionPending` (a resolver waiting on work
    /// it left running), `resolved`, `resolutionStopped`, `mergeAborted`
    /// (a resolver's unfinished merge undone), `mergeLeft` (one left as it
    /// is, and why), `nextPullRequest` (a merged run going on with another
    /// pull request of its branch), `note`.
    pub kind: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<SwitchActor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pipeline {
    pub id: String,
    pub project_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<IssueRef>,
    /// The branch the pull request is opened from: the one the author's
    /// session was on when the pipeline started. Nothing is pushed from any other.
    pub branch: String,
    pub author: SessionRef,
    /// An independent conversation, possibly in the author's session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer: Option<SessionRef>,
    /// "Merge automatically when the review is addressed", for this issue.
    /// Never on in a cloud workspace.
    #[serde(default)]
    pub auto_merge: bool,
    /// What automatic merge would have done, for a run that is or was in
    /// Trial. Only [`in_trial`] says which of the two.
    #[serde(default, deserialize_with = "trial::record", skip_serializing_if = "Option::is_none")]
    pub trial: Option<trial::Trial>,
    #[serde(default)]
    pub resolve_conflicts: bool,
    /// "Fix failed checks", for this run. In a cloud workspace only on for a
    /// ticket, inside its review rounds.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fix_checks: bool,
    /// Started because automation is on by default in the chat box, not for a
    /// piece of work. A turn that ends is then a reply and nothing more, the
    /// run stops for nobody and nothing looks at it. It ends when the author
    /// reports work done that the branch did not have when the run started,
    /// or when someone asks for the run itself; from there it is any other
    /// run. Only ever cleared (`store::commit`), and never set past
    /// [`Stage::Work`].
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub standby: bool,
    /// The commit the branch was at when a run on standby started: what was
    /// there before is nobody's finished work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standby_from: Option<String>,
    /// This run was asked for, and its author finished without a commit, so it
    /// waits on standby since ([`Self::rest_empty`]). Unlike one that is only
    /// on by default it goes ahead with the switches it was started with, and
    /// a default that is off since does not hold it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub came_up_empty: bool,
    /// The tabs that have the instructions of a run on standby. One whose
    /// reply shows that it does not (they were lost with a message, a
    /// `/clear` or a restart) is taken out, and the next message a person
    /// sends it carries them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub told: Vec<String>,
    /// The fixes this pull request's failed checks have had.
    #[serde(default, deserialize_with = "ci_fix::record", skip_serializing_if = "Option::is_none")]
    pub ci_fix: Option<ci_fix::CiFix>,
    #[serde(default)]
    pub resolutions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver: Option<SessionRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,
    /// Pinned inputs retained for an explicit restart after ownership was released.
    /// This is history, not a checkout reservation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted_resolution: Option<Resolution>,
    /// A restarted merge may contain manual edits and must not be aborted automatically.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub preserve_resolution_edits: bool,
    /// TerminalX chose the author itself, because the tab the pipeline had
    /// was gone (#1014). A guess, not a choice: `pipelines start <tab>
    /// --adopt-pr` may still hand the pipeline to the tab the work is in.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub author_followed: bool,
    /// Run by a cloud workspace's runtime, which stops at *Ready to merge*:
    /// the merge is a person's, made from their computer with their own `gh`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cloud: bool,
    /// The ticket of a cloud automation this workspace was started for. A
    /// field of its own, not another state: a build that does not know it
    /// shows a cloud workspace's pipeline, which a person merges.
    #[serde(default, deserialize_with = "ticket::record", skip_serializing_if = "Option::is_none")]
    pub ticket_run: Option<ticket::TicketRun>,
    /// How often in a row a restart of this computer's runtime cut off a turn
    /// that was then taken up again. A cloud ticket counts its own
    /// ([`ticket::TicketRun::continued`]).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub continued: u32,
    /// The issue's text as the session was started with it, for the
    /// reviewer, where the tracker cannot be read again (a cloud workspace
    /// has no Linear key, and its GitHub token no access to issues).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_body: Option<String>,
    /// What the automation that started this asks for, for the reviewer: as
    /// its owner wrote it, its `{{placeholders}}` not filled in, so that no
    /// word of the issue's is taken for the owner's. Kept from the start,
    /// since the automation may be edited meanwhile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    #[serde(default)]
    pub stopped: bool,
    pub stage: Stage,
    pub state: State,
    /// Why it is at *Ready to merge* or *Needs you*.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<StopReason>,
    /// What it is doing or waiting for, in a line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// The stop a person answered the author out of (#725). The author is at
    /// work on that answer, and the end of its turn settles the pipeline
    /// again; a turn that settles nothing leaves it stopped for this once more.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered: Option<StopReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<PrLink>,
    /// Reviews asked for so far.
    #[serde(default)]
    pub round: u32,
    pub max_rounds: u32,
    /// The commit the reviewer was last asked to read, and when.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_requested_at: Option<String>,
    /// While the reviewer reads only what merges of the base changed at
    /// `review_commit`: the commit whose passing verdict that check would
    /// carry forward. Such a check is not a review round (#947).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_check: Option<String>,
    /// When the reviewer first said its checks for this review were still
    /// running. Its verdict is waited for until [`engine::REVIEW_CHECKS_MINUTES`]
    /// after this, and then asked for once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_pending_since: Option<String>,
    /// Reviews in a row whose verdict was set aside because the branch moved
    /// while the reviewer read it (#1018). Each is asked again in the same
    /// round; after [`engine::MOVED_REVIEW_TRIES`] it is a person's.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub moved_reviews: u32,
    /// The branch moved during a review and is waited on until it holds
    /// still, before the reviewer reads it again (#1018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_wait: Option<HeadWait>,
    /// The last review whose findings reached the author.
    #[serde(default)]
    pub findings_sent_round: u32,
    /// The passed review whose small findings went to the author before the
    /// merge. Once for a pull request: what is open after that waits for
    /// `follow_up`.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub mended_round: u32,
    /// Somebody wrote to the author, answered or stopped it while it looked at
    /// them. Its silence then no longer sends the reviewed commit on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub person_spoke: bool,
    /// The issue opened for the small findings the merge left open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_up: Option<FollowUp>,
    /// The reviewer's last verdict, with the findings still open at its commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<Verdict>,
    /// Known local-check failures, pinned to commits. Only a passing author
    /// report for the same commit clears one; review and CI cannot certify it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed_local_checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_check: Option<LocalCheck>,
    /// Which Apps check nothing here, as asked for the newest head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet_apps: Option<AskedQuietApps>,
    /// Since when the merge of a commit has lost the race with other ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_moved: Option<BaseMoved>,
    #[serde(default)]
    pub checking_locally: bool,
    /// The areas of the reviewed diff that called for a security pass.
    #[serde(default)]
    pub security_areas: Vec<String>,
    /// The author's own summary, for the pull request's description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// A session was already asked once for the block its reply lacked.
    #[serde(default)]
    pub reminded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_since: Option<String>,
    /// The checks the merge stage is waiting on or stopped on, or that passed
    /// at *Ready to merge*, as it last read them (#881). Absent at any other
    /// stop, or when they could not be read: `note` then says it in words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<PipelineChecks>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_requested: Option<MergeRequest>,
    /// A commit GitHub refused to merge: it is not asked again of its own accord.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_refused: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged: Option<MergeRecord>,
    /// The pull requests of this branch that were merged before `pr`, the
    /// oldest first. Everything else in the record is about `pr`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub earlier: Vec<EarlierPullRequest>,
    /// A person continued the merged run's session with everything switched
    /// off: it goes on with another pull request only when it is asked to.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rests: bool,
    /// Conversations told that the pipeline ended while they were in a turn.
    /// Each one's agent is stopped when that turn ends.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub releasing: Vec<SessionRef>,
    /// Intake triage classification for this issue, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_kind: Option<IssueKind>,
    /// Structured reproduction captured before editing production code for a bug issue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reproduction: Option<ReproductionRecord>,
    /// Structured feature plan submitted for human approval before branching or editing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<FeaturePlan>,
    /// Summary recorded when a question issue is answered directly without a branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_summary: Option<String>,
    /// Run answers a question directly without opening a branch or pull request.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_branch: bool,
    #[serde(default)]
    pub events: Vec<Event>,
    pub created: String,
    pub modified: String,
}

/// A pull request this run carried to its merge before its branch went on
/// with another one: what is worth reading of it later. Nothing here decides
/// anything about the one the run is on now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierPullRequest {
    pub pr: PrLink,
    pub merged: MergeRecord,
    /// How many reviews it took, and the last one's verdict.
    #[serde(default)]
    pub rounds: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<Verdict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_up: Option<FollowUp>,
    /// What automatic merge would have done with it, for a run in Trial.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trial_decisions: Vec<trial::Decision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowUp {
    /// `#12`, or `ENG-12`.
    pub identifier: String,
    pub url: String,
    /// How many findings it lists.
    pub findings: u32,
}

/// The checks on a pull request's head while its merge waits on them, or
/// after one failed or they ran out of time: what the issue page lists under
/// the Merge stage. Read in the same pass as the merge decision, with no
/// request of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineChecks {
    /// The commit they ran on.
    pub commit: String,
    /// Every check GitHub reported on it, as it reported them. A required
    /// check not reported yet is listed as `expected`.
    pub checks: Vec<crate::github::PrCheck>,
    /// The names the merge waits on (see [`gate::gating_names`]). The rest
    /// are optional: they never hold a merge.
    pub required: Vec<String>,
    /// When the wait on them began, and when it ended: absent while it goes on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
    /// How long it waits before stopping for a person ([`engine::CHECKS_WAIT_MINUTES`]).
    pub limit_minutes: u32,
}

/// A review set aside because the branch moved while the reviewer read it
/// (#1018): the pipeline reviews the new head once it has held still for
/// [`engine::HEAD_STILL_MINUTES`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadWait {
    /// The commit the set-aside review was of.
    pub reviewed: String,
    /// The checkout's head as last seen, and since when it has stayed there.
    pub head: String,
    pub still_since: String,
    /// When the wait began. It ends with a person after [`engine::HEAD_WAIT_MINUTES`].
    pub since: String,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseMoved {
    pub commit: String,
    pub since: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskedQuietApps {
    pub head: String,
    pub at: String,
    /// `None`: GitHub gave no answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apps: Option<crate::github::QuietApps>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCheck {
    pub head: String,
    pub command: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LaunchOptions {
    pub auto_merge: bool,
    pub resolve_conflicts: bool,
    /// Start in Trial. Left out, the project decides for a new run, and a run
    /// that is there already stays as it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trial: Option<bool>,
    /// Fix failed checks. Left out, as `trial` is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix_checks: Option<bool>,
    /// On by default rather than asked for; see [`Pipeline::standby`].
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub standby: bool,
    /// Optional intake triage classification passed when starting from an issue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_kind: Option<IssueKind>,
}

impl LaunchOptions {
    /// Whether anything is switched on: a launch with everything off starts no
    /// run. Fixing checks starts none by itself: it needs a run's pull request.
    pub fn automates(&self) -> bool {
        self.auto_merge || self.resolve_conflicts || self.trial == Some(true)
    }
}

/// What a launch says about a run's switches. `None` leaves one to the project.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Switches {
    pub auto_merge: Option<bool>,
    pub resolve_conflicts: Option<bool>,
    pub trial: Option<bool>,
    pub fix_checks: Option<bool>,
    /// See [`Pipeline::standby`].
    pub standby: bool,
    /// Optional intake triage classification passed when starting from an issue.
    pub issue_kind: Option<IssueKind>,
}

/// One verified push destination. Store a digest rather than a URL that may
/// contain credentials; a changed destination invalidates the resolution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolutionTarget {
    pub remote: String,
    pub repository: Option<String>,
    pub url_hash: String,
}

/// The exact inputs of a resolution. A remote writer moving the head invalidates it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    pub head: String,
    pub remote_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ResolutionTarget>,
    pub base: String,
    pub base_commit: String,
    pub return_stage: Stage,
    /// When the resolver first ended a turn without its report while work it
    /// started was still running. Its report is waited for until
    /// [`engine::RESOLVE_CHECKS_MINUTES`] after this, and then asked for once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_since: Option<String>,
}

/// The newest lines of the record kept per pipeline.
pub(crate) const EVENT_LIMIT: usize = 200;

/// The titles TerminalX gives the conversations it opens for a pipeline in
/// the author's session. They are never the author's successor (#1014).
pub(crate) const REVIEWER_TAB: &str = "Reviewer";
pub(crate) const RESOLVER_TAB: &str = "Conflict resolver";

/// Why a tab became the author in place of one that is gone (#1014).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Succession {
    /// The tab the session shows: where the person and the lead carry on.
    Active,
    /// The session's most recent agent tab, when the shown one is not one.
    Latest,
}

/// Whether this pipeline waits for a person to do something. One rule for
/// everything that counts, lists or announces it: `needsPerson` in
/// `packages/portable/src` is its twin, and both are checked against
/// `pipelineNeedsPersonCases.json`. A closed pull request is an ending, not a request.
pub fn needs_person(pipeline: &Pipeline) -> bool {
    match pipeline.state {
        State::ReadyToMerge => true,
        State::NeedsYou => !matches!(pipeline.reason, Some(StopReason::PullRequestClosed)),
        State::Working | State::Waiting | State::Merged | State::Stopped | State::Answered => false,
    }
}

impl Pipeline {
    /// Whether this pipeline has already moved past waiting on standby: once
    /// it has a pull request, resolution, local check, or helper tab, keeping
    /// `standby` set would hide its reservation from the UI and from polling.
    pub fn has_left_standby(&self) -> bool {
        self.stage != Stage::Work
            || self.pr.is_some()
            || self.resolution.is_some()
            || self.interrupted_resolution.is_some()
            || self.checking_locally
            || self.resolver.is_some()
            || self.reviewer.is_some()
            || self.resolutions > 0
    }

    /// No longer only on by default: a run like any other.
    pub fn stand_up(&mut self) {
        self.standby = false;
        self.standby_from = None;
        self.came_up_empty = false;
        self.told.clear();
    }

    /// The work a run was asked for ended without a commit: it waits for one
    /// quietly, from the commit `head`, as a run on standby does.
    pub fn rest_empty(&mut self, head: &str) {
        self.standby = true;
        self.standby_from = Some(head.to_string());
        self.came_up_empty = true;
        self.told.clear();
    }

    pub fn label(&self) -> &str {
        self.issue.as_ref().map(|issue| issue.identifier.as_str()).unwrap_or(&self.branch)
    }

    pub(crate) fn record(&mut self, at: &str, kind: &str, message: impl Into<String>) -> &mut Event {
        if self.events.len() >= EVENT_LIMIT {
            let over = self.events.len() + 1 - EVENT_LIMIT;
            self.events.drain(..over);
        }
        self.events.push(Event { at: at.to_string(), stage: self.stage, kind: kind.to_string(), message: message.into(), commit: None, url: None, session_id: None, actor: None });
        self.events.last_mut().expect("just pushed")
    }

    /// Whether a tab of `session` may carry this pipeline's work as its
    /// author: an agent conversation over a PTY that is not one the pipeline
    /// opened to review or resolve.
    pub(crate) fn may_author(&self, session: &crate::store::index::SessionEntry, tab: &crate::store::index::TabEntry) -> bool {
        let helper = [self.reviewer.as_ref(), self.resolver.as_ref()].into_iter().flatten().any(|who| who.session_id == session.id && who.tab_id == tab.id);
        !helper
            && !tab.is_terminal()
            && tab.transport != crate::store::index::AgentTransport::ExperimentalCodexStdio
            && !matches!(tab.title.as_deref(), Some(REVIEWER_TAB | RESOLVER_TAB))
    }

    /// The tab that carries on as the author when the author's own tab is no
    /// longer in its session, as after a restart that left the lead working
    /// in a new tab (#1014). The pipeline follows its session: the session's
    /// active tab if it may author, else its most recent tab that may.
    /// `None` while the author's tab is still there, or when no tab can be.
    pub(crate) fn successor(&self, session: &crate::store::index::SessionEntry) -> Option<(String, Succession)> {
        if session.id != self.author.session_id || session.tab(&self.author.tab_id).is_some() {
            return None;
        }
        let active = session.active_tab.as_deref().and_then(|id| session.tab(id)).filter(|tab| self.may_author(session, tab));
        match active {
            Some(tab) => Some((tab.id.clone(), Succession::Active)),
            None => session.tabs.iter().rev().find(|tab| self.may_author(session, tab)).map(|tab| (tab.id.clone(), Succession::Latest)),
        }
    }

    /// The session's part in this pipeline.
    pub fn role_of(&self, session_id: &str, tab_id: &str) -> Option<Role> {
        if self.author.session_id == session_id && self.author.tab_id == tab_id {
            return Some(Role::Author);
        }
        if self.resolver.as_ref().is_some_and(|resolver| resolver.session_id == session_id && resolver.tab_id == tab_id) { return Some(Role::Resolver); }
        self.reviewer.as_ref().filter(|reviewer| reviewer.session_id == session_id && reviewer.tab_id == tab_id).map(|_| Role::Reviewer)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Author,
    Reviewer,
    Resolver,
}

impl Role {
    pub fn label(self) -> &'static str {
        match self {
            Self::Author => "author",
            Self::Reviewer => "reviewer",
            Self::Resolver => "conflict resolver",
        }
    }
}
