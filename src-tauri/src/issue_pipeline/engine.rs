//! The pipeline's state machine.
//!
//! Three things move it: a session's turn ending, a poll of the pull request
//! while it waits, and a person on the issue page. Each runs as one step under
//! the pipeline's own lock: load, do the stage's work, commit, announce.
//!
//! A step is slow where the world is slow (a push, a `gh` call), so the two
//! switches a reader can flip are not part of it. They are written straight to
//! the store, and a step reads them again at the last moment before anything
//! it cannot take back.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};

use crate::github::{PinnedMerge, PrCheck, PrSnapshot};
use crate::store::index::{IssueRef, SessionEntry};
use crate::store::projects::{IssuePipelineSettings, SmallFindings};

use super::gate::{self, same_commit, Facts, Gate, StopReason, Wait};
use super::carry::{BaseMerges, Carry};
use super::ticket::{waited, MergeAnswer, MergeAsk};
use super::verdict::{self, AuthorReport, Decision, Finding, LocalChecks, ReviewChecks, ReviewError, SecurityPass, Verdict};
use super::{categories, in_trial, prompts, store, trial, HeadWait, MergeRecord, MergeRequest, MergedBy, Pipeline, PipelineChecks, PrLink, Role, SessionRef, Stage, State, SwitchActor, Switches};

#[path = "ci_fix_steps.rs"]
mod ci_fix_steps;
pub use ci_fix_steps::{fix_checks_now, pull_requests_being_fixed, set_fix_checks_by};

#[path = "ticket_steps.rs"]
mod ticket_steps;
#[path = "mend_steps.rs"]
mod mend_steps;
#[path = "next_pr_steps.rs"]
mod next_pr_steps;
pub use ticket_steps::{end_ticket, start_ticket, take_up, ticket_begun, ticket_woke, turn_unanswered};

/// How long checks may stay unfinished before a person is asked to look.
pub const CHECKS_WAIT_MINUTES: u32 = 60;
/// Seconds a merge is tried again for, from when it first lost the race with
/// another one. As in a cloud workspace.
const MERGE_AGAIN_FOR: i64 = 600;
/// Seconds until the Apps that check nothing are asked for again after GitHub gave no answer.
const QUIET_APPS_AGAIN: i64 = 600;
/// How long an author at work on an answer may be idle before its report is
/// taken as never coming.
const IDLE_MINUTES: i64 = 2;
/// How the note of a run begins whose author waits for work it left running.
const AUTHOR_WAITS: &str = "The author session is waiting on ";

/// Whether the author ended its turn to wait for work it left running, and the
/// run counts on that to wake it.
fn author_waits(pipeline: &Pipeline) -> bool {
    pipeline.state == State::Working && match pipeline.stage {
        Stage::Work | Stage::Address => pipeline.note.as_deref().is_some_and(|note| note.starts_with(AUTHOR_WAITS)),
        // It works on the stop a person answered, which comes back if nothing follows.
        Stage::PullRequest => pipeline.answered.is_some(),
        _ => false,
    }
}

/// Runs whose author was seen idle while its report is awaited: in which
/// turn, and since when. Only between looks; a restart settles such a run itself.
static IDLE: Mutex<BTreeMap<String, (String, DateTime<Utc>)>> = Mutex::new(BTreeMap::new());

/// For a test on the real clock: the author was seen idle `ago` earlier than
/// it was. Whether it was seen idle at all.
#[cfg(test)]
pub(super) fn idle_for_longer(id: &str, ago: chrono::TimeDelta) -> bool {
    IDLE.lock().unwrap_or_else(|error| error.into_inner()).get_mut(id).map(|seen| seen.1 -= ago).is_some()
}

/// How long a reviewer that says its own checks are still running is waited
/// for before it is asked for its verdict on what it has.
pub const REVIEW_CHECKS_MINUTES: u32 = 20;

/// How long a conflict resolver that ended its turn while work it started
/// was still running (its checks, most often) is waited for before it is
/// asked for its report (#753).
pub const RESOLVE_CHECKS_MINUTES: u32 = 30;

/// How many reviews in a row may be set aside because the branch moved while
/// the reviewer read it, each asked again in the same round, before the next
/// one is left to a person (#1018).
pub const MOVED_REVIEW_TRIES: u32 = 3;

/// How long a branch that moved during a review must hold still before the
/// reviewer is asked to read it again.
pub const HEAD_STILL_MINUTES: i64 = 2;

/// How long a branch that moved during a review is waited on to hold still
/// before a person is asked.
pub const HEAD_WAIT_MINUTES: i64 = 30;

/// How many times a pull request is read again while it still shows the head
/// from before a push.
const HEAD_CATCH_UP_TRIES: u32 = 5;

/// How often the pull requests pipelines wait on are looked at.
pub const POLL_EVERY: std::time::Duration = std::time::Duration::from_secs(30);

/// How long GitHub is left alone before it is asked again, in seconds, after an
/// answer that broke off or a gateway of its that failed. A person is asked
/// once these are used up.
const ASK_AGAIN_AFTER: [u64; 4] = [2, 6, 15, 35];

/// Whether an error is GitHub's answer breaking off, or a server of its that
/// was not there for a moment, and says nothing about what was asked. The first
/// is `gh`'s own word for an answer that ends in the middle, the second this
/// app's for an empty one.
fn answer_broke_off(error: &anyhow::Error) -> bool {
    let words = format!("{error:#}").to_ascii_lowercase();
    ["unexpected end of json input", "eof while parsing", "unexpected eof", "http 502", "http 503", "http 504", "connection reset by peer", "error connecting to"]
        .iter().any(|sign| words.contains(sign))
}

/// The step a push of the pipeline's branch is reported under.
const PUSHING_BRANCH: &str = "Pushing the branch";

/// How the reason of a stop on a held message ends, which is also how it is
/// known again when the message is sent.
const SEND_HELD: &str = "press Send now on the held message.";

/// The step a CI fix that was not pushed is reported under.
const PUSHING_CI_FIX: &str = "Pushing the CI fix";

/// The longest issue text kept with a pipeline for its reviewer.
const ISSUE_BODY_LIMIT: usize = 16 * 1024;

/// A checkout as the pipeline needs to know it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Workspace {
    pub head: String,
    pub branch: Option<String>,
    pub default_branch: Option<String>,
    /// Paths with uncommitted changes, untracked files included.
    pub dirty: Vec<String>,
    /// Commits the branch has that its base does not.
    pub ahead_of_base: u32,
    /// What a merge left in progress is merging (`MERGE_HEAD`); empty when
    /// none is.
    pub merging: Vec<String>,
}

/// What became of a request to stop a conversation's agent.
pub use crate::session::AgentStop;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Diff {
    pub paths: Vec<String>,
    pub patch: String,
}

/// How a conflict resolver ended without a word of its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolverEnd {
    pub detail: String,
    /// Its unfinished merge stays in the checkout: it goes on with it once it
    /// is signed in or restarted, or a person looks at it first.
    pub merge_kept: bool,
}

impl ResolverEnd {
    pub fn closed() -> Self {
        Self { detail: "The conflict resolver tab was closed.".into(), merge_kept: true }
    }

    /// What a warning on the resolver's tab says of it.
    ///
    /// Some are a guess about a turn that goes on, taken back when it moves:
    /// a resolver that thinks for five minutes is not stopped for it. A limit,
    /// an overload or a lost connection may be reported by an agent that gets
    /// past it, so while its turn is open they count only once they have stood
    /// for [`WARNING_STANDS`]. A connection that is really gone may never end
    /// its turn, and the checkout is not kept for it for good.
    pub(crate) fn by(warning: crate::session::Warning) -> Option<Self> {
        use crate::recovery::RecoveryKind::{Failed, SignedOut};
        if warning.kind.is_guess() { return None; }
        let merge_kept = matches!(warning.kind, SignedOut | Failed);
        if !merge_kept && warning.turn_open && warning.stood < WARNING_STANDS { return None; }
        Some(Self { detail: warning.kind.message().into(), merge_kept })
    }
}

/// How long a resolver's agent has to get past what it reported in an open turn.
pub(crate) const WARNING_STANDS: std::time::Duration = std::time::Duration::from_secs(120);

/// Everything the pipeline does to the world, and everything it reads from it.
pub trait Host: Send + Sync {
    fn now(&self) -> DateTime<Utc>;
    /// A cloud workspace's runtime: it carries a pipeline to *Ready to merge*
    /// and no further, since its GitHub token is the workspace's and not the
    /// reader's own.
    fn cloud(&self) -> bool {
        false
    }
    fn session(&self, session_id: &str) -> Result<SessionEntry>;
    /// The project's settings. An error when they cannot be read: defaults
    /// must not stand in for a project that keeps the merge for a person.
    fn settings(&self, project_path: &str) -> Result<IssuePipelineSettings>;
    /// Give GitHub a moment to catch up with a push.
    fn pause(&self) {}
    /// Wait before GitHub is asked again after an answer that broke off.
    fn pause_for(&self, _wait: std::time::Duration) {}
    /// Whether a checkout on no branch shows somebody else's work and nothing
    /// of the session's: `branch` has no commit its base does not, and no
    /// commit made here since `since` is on the commit checked out alone.
    fn only_visits(&self, _cwd: &Path, _branch: &str, _since: &str) -> Result<bool> { Ok(false) }
    /// Type a prompt into a session's tab.
    fn send(&self, to: &SessionRef, prompt: &str) -> Result<()>;
    /// Whether a conversation's agent would start signed in. A prompt typed at
    /// a sign-in screen is never read, and nothing after it would say so.
    fn signed_in(&self, _who: &SessionRef) -> Result<()> { Ok(()) }
    /// Whether a conversation's agent is in a turn, or has a prompt waiting for it.
    /// Whether the branch in `cwd` has work that is new since it was at
    /// `from`, at the time `since`.
    fn new_work(&self, _cwd: &Path, from: &str, workspace: &Workspace, _since: &str) -> Result<bool> {
        Ok(!same_commit(from, &workspace.head))
    }
    fn agent_busy(&self, who: &SessionRef) -> bool {
        self.session(&who.session_id).is_ok_and(|session| session.tab(&who.tab_id).is_some_and(|tab| matches!(tab.status, crate::store::index::TabStatus::InProgress | crate::store::index::TabStatus::Waiting)))
    }
    /// Whether a message for a conversation waits in its held queue for a person to send it.
    fn holds_message(&self, _who: &SessionRef) -> bool { false }
    /// Whether the turn a conversation is in began with a message known to be a person's.
    fn asked_by_person(&self, _who: &SessionRef) -> bool { false }
    /// Whether nobody but its automation had a hand in this pipeline of a
    /// ticket on a computer, so that it goes on by itself after a sleep.
    fn unattended(&self, _pipeline: &Pipeline) -> bool { false }
    /// Whether `commit` is on no remote branch the checkout knows of.
    fn unpushed(&self, _cwd: &Path, _commit: &str) -> bool { false }
    /// Stop a conversation's agent, and whatever it left running in the
    /// background, if it sits idle; `note` is left in its transcript. The
    /// conversation stays, and its next prompt resumes it. An agent a person
    /// started by hand in a terminal is never stopped.
    fn stop_agent(&self, _who: &SessionRef, _note: &str) -> Result<AgentStop> {
        Ok(AgentStop::NotRunning)
    }
    /// Clear unread status on a pipeline helper tab once the pipeline is done
    /// with it, so a finished Autopilot session does not stay unread after the
    /// author tab has been read.
    fn mark_read(&self, _who: &SessionRef) {}
    /// What a conversation's agent left running that will wake it for
    /// another turn: a background command, monitor or agent it has not heard
    /// back from, a wakeup, a process it left behind (#696). `None` when it
    /// left nothing, or is not running.
    fn background_work(&self, _who: &SessionRef) -> Option<String> {
        None
    }
    /// Whether a message of its team waits to wake a conversation.
    fn team_message_waits(&self, _who: &SessionRef) -> bool { false }
    /// Whether the app may write to a conversation by itself: its agent runs, or was stopped for
    /// sitting idle and is started by its next message. Not one that somebody stopped.
    fn takes_a_message(&self, _who: &SessionRef) -> bool { true }
    /// A tab's last finished turn: when it ended and its last reply. For a
    /// runtime that restarted between a turn's end and the step it started.
    fn last_reply(&self, _session: &SessionRef) -> Option<(DateTime<Utc>, String)> {
        None
    }
    /// Remove the locks a git command left in a ticket's checkout when the
    /// workspace was stopped under it, and name them ([`super::locks`]).
    fn clear_dead_locks(&self, _cwd: &Path, _branch: &str) -> Vec<String> { Vec::new() }
    /// When a tab's last turn began, if it ended on an error of its agent or
    /// of the connection. `None` for one that finished, still runs, or was
    /// stopped by somebody.
    fn broken_turn(&self, _who: &SessionRef) -> Option<DateTime<Utc>> { None }
    /// An independent tab in the author's session, for the review.
    fn open_reviewer(&self, pipeline: &Pipeline, author: &SessionEntry) -> Result<SessionRef>;
    fn workspace_idle(&self, pipeline: &Pipeline, _cwd: &Path) -> Result<bool> {
        Ok([Some(&pipeline.author), pipeline.reviewer.as_ref(), pipeline.resolver.as_ref()].into_iter().flatten().all(|who|
            self.session(&who.session_id).ok().and_then(|session| session.tab(&who.tab_id).map(|tab| tab.status))
                .map_or(pipeline.resolver.as_ref() == Some(who), |status| matches!(status, crate::store::index::TabStatus::Idle | crate::store::index::TabStatus::Completed))))
    }
    /// The base pinned for a merge into the branch, if one is due: where git
    /// finds a conflict, or wherever `required`, GitHub asking for the merge
    /// whatever git finds. `None` once the branch contains its base.
    fn resolution_needed(&self, _cwd: &Path, _branch: &str, _base: &str, _required: bool, _pr: Option<&PrSnapshot>) -> Result<Option<super::Resolution>> { Ok(None) }
    /// A terminal resolver cannot retain checkout ownership or receive reminders.
    fn resolver_failure(&self, who: &SessionRef) -> Result<Option<ResolverEnd>> {
        Ok(self.session(&who.session_id)?.tab(&who.tab_id).is_none()
            .then(ResolverEnd::closed))
    }
    fn stop_resolver(&self, who: &SessionRef) -> Result<()> { self.close_resolver(who) }
    /// Confirm the old process exited before replacing its identity or releasing ownership.
    fn close_resolver(&self, who: &SessionRef) -> Result<()> {
        match self.stop_agent(who, "The conflict resolver is being replaced.")? {
            AgentStop::Busy => bail!("The old conflict resolver is still running."),
            _ => Ok(()),
        }
    }
    /// Fetch current remote head/base and prove the head contains the base.
    fn remote_resolution_complete(&self, _cwd: &Path, _pr: &PrSnapshot) -> Result<bool> { Ok(false) }
    fn adopt_remote_head(&self, _cwd: &Path, _head: &str) -> Result<()> { bail!("Updating the checkout is unavailable on this host") }
    fn open_resolver(&self, _pipeline: &Pipeline, _author: &SessionEntry) -> Result<SessionRef> { bail!("Conflict resolution is not available on this host") }
    fn verify_resolution(&self, _cwd: &Path, _resolution: &super::Resolution, _head: &str, _branch: &str) -> Result<()> { bail!("Resolution verification is not available on this host") }
    /// What the commits from `reviewed` to `head` are, against the pull
    /// request's base as GitHub has it now ([`super::carry`]). A host that
    /// cannot tell says they are new work, and they are reviewed.
    fn base_merges(&self, _cwd: &Path, _reviewed: &str, _head: &str, _pr: &PrSnapshot) -> Result<super::carry::Carry> {
        Ok(super::carry::Carry::NewWork("this host cannot compare commits".into()))
    }
    /// `git merge --abort`, only while HEAD is `head` and the merge in
    /// progress is of `merge_head` alone.
    fn abort_merge(&self, _cwd: &Path, _head: &str, _merge_head: &str) -> Result<()> { bail!("Aborting a merge is not available on this host") }
    fn defer_local_check(&self, _pipeline_id: &str) -> bool { false }
    /// Read the failed checks on a thread of their own ([`fix_checks_now`]).
    fn defer_ci_fix(&self, _pipeline_id: &str) -> bool { false }
    /// Type a request of the run itself into its author's tab.
    fn send_fix(&self, to: &SessionRef, prompt: &str, _pipeline_id: &str) -> Result<()> { self.send(to, prompt) }
    /// Whether the turn a conversation is in, or was in last, began with that
    /// request and nothing else.
    fn turn_for(&self, _who: &SessionRef, _pipeline_id: &str) -> bool { false }
    /// Whether the branch a pull request goes into requires any check,
    /// reported yet or not.
    fn base_requires_checks(&self, _pr: &PrSnapshot) -> Result<bool> { bail!("Branch protection cannot be read on this host") }
    /// The Apps that open check suites on pull requests into `base` and put
    /// nothing in, in the repository of this one.
    fn quiet_apps(&self, _pr_url: &str, _base: &str) -> Result<crate::github::QuietApps> { bail!("Apps cannot be read on this host") }
    /// The latest try of each Actions run.
    fn run_attempts(&self, _pr_url: &str, _runs: &[u64]) -> Result<Vec<crate::github::checks::RunAttempt>> { bail!("Actions runs cannot be read on this host") }
    /// Run the failed jobs of a check's Actions run again.
    fn rerun_failed(&self, _pr_url: &str, _check_url: &str) -> Result<()> { bail!("Actions runs cannot be run again on this host") }
    /// The logs of failed Actions checks on `head_sha`. An error when any of them says nothing.
    fn failed_logs(&self, _pr_url: &str, _head_sha: &str, _checks: &[PrCheck]) -> Result<crate::github::checks::FailedLogs> { bail!("Check logs cannot be read on this host") }
    /// What the check runs of failed checks on `head_sha` found: their annotations.
    fn check_annotations(&self, _pr_url: &str, _head_sha: &str, _checks: &[PrCheck]) -> Result<crate::github::checks::CheckAnnotations> { bail!("Check annotations cannot be read on this host") }
    /// Keep a log where the session's agent can open it.
    fn save_check_log(&self, _session_id: &str, _log: &str) -> Result<PathBuf> { bail!("Check logs cannot be kept on this host") }
    /// The project's own instructions for fixing checks.
    fn fix_instructions(&self, _project_path: &str) -> Option<String> { None }
    /// The files that are not where they were between two commits, each with
    /// where git says it went, or nothing when it was deleted.
    fn gone(&self, _cwd: &Path, _from: &str, _to: &str) -> Result<Vec<(String, Option<String>)>> { bail!("Deleted files cannot be read on this host") }
    /// Independent host evidence, even when the tab/PR metadata is unchanged.
    fn startup_blocker(&self, _pipeline: &Pipeline, _new_validation: bool) -> Result<Option<String>> { Ok(None) }
    fn validation_pending(&self, _pipeline: &Pipeline) -> Result<bool> { Ok(false) }
    fn run_local_check(&self, _pipeline: &Pipeline, _cwd: &Path, _command: &str) -> Result<()> { bail!("Local check execution is unavailable on this host") }
    fn workspace(&self, cwd: &Path) -> Result<Workspace>;
    /// What this checkout calls the branch a pull request merges into.
    fn base_ref(&self, cwd: &Path, base_branch: &str) -> String;
    /// What `head` changes relative to where it left `base`.
    fn diff(&self, cwd: &Path, base: &str, head: &str) -> Result<Diff>;
    fn push(&self, cwd: &Path) -> Result<()>;
    /// Push exactly `commit` of the checkout's `branch` to `to`, whatever the
    /// checkout is at by then. Never forced.
    fn push_commit(&self, cwd: &Path, branch: &str, to: &str, commit: &str) -> Result<()>;
    fn push_resolution(&self, cwd: &Path, _resolution: &super::Resolution, _branch: &str, _head: &str) -> Result<()> { self.push(cwd) }
    /// The open pull request whose head is `branch`, if there is one.
    fn open_pull_request(&self, cwd: &Path, branch: &str) -> Result<Option<PrSnapshot>>;
    /// Open a pull request for the current branch; its number.
    fn create_pull_request(&self, cwd: &Path, title: &str, body: &str) -> Result<u64>;
    fn associate_pull_request(&self, session_id: &str, cwd: &Path, pr: &PrSnapshot) -> Result<()>;
    fn pull_request(&self, cwd: &Path, number: u64) -> Result<PrSnapshot>;
    fn edit_pull_request_body(&self, cwd: &Path, number: u64, body: &str) -> Result<()>;
    /// Comment on the pull request; the comment's URL.
    fn comment(&self, cwd: &Path, number: u64, body: &str) -> Result<String>;
    /// Merge only if the head is still `commit`.
    fn merge(&self, cwd: &Path, number: u64, method: &str, commit: &str) -> Result<PinnedMerge>;
    /// Ask the server a ticket came from to merge a verified result. The
    /// server decides, and merges with its own authority. An error is no
    /// answer: the merge may have been made or not.
    fn ask_to_merge(&self, _ask: &MergeAsk) -> Result<MergeAnswer> { bail!("There is no server to ask for a merge on this host") }
    /// The issue's text, for the reviewer. `None` when the tracker cannot be read.
    fn issue_body(&self, project_path: &str, issue: &IssueRef) -> Option<String>;
    /// Open an issue where the run's own is tracked, or in the pull request's
    /// repository. Its identifier and its address.
    fn open_issue(&self, _cwd: &Path, _pr_url: &str, _beside: Option<&IssueRef>, _title: &str, _body: &str) -> Result<(String, String)> { bail!("Issues cannot be opened on this host") }
    /// Move the issue to its tracker's review state. `Ok(None)` when the
    /// tracker has nothing to move (GitHub links the pull request by itself).
    fn move_to_review(&self, issue: &IssueRef) -> Result<Option<String>>;
    /// The pipeline was written; tell whoever shows it.
    fn changed(&self, pipeline: &Pipeline);
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Whether GitHub refused a merge because another one came first, and asks for
/// it again. `gh` puts the name of the interface before GitHub's words.
fn lost_the_race(refusal: &str) -> bool {
    let words = refusal.trim_start();
    words.strip_prefix("GraphQL: ").unwrap_or(words).starts_with("Base branch was modified")
}

/// Whether GitHub refused a merge for a conflict. The look before it saw none,
/// so another merge brought it in, and GitHub had not worked that out yet.
/// The second is `gh`'s own sentence, with its advice in the lines below.
fn met_a_conflict(refusal: &str) -> bool {
    let words = refusal.trim_start();
    words.strip_prefix("GraphQL: ").unwrap_or(words).starts_with("Pull Request has merge conflicts")
        || words.lines().next().is_some_and(|line| line.contains(" is not mergeable: the merge commit cannot be cleanly created"))
}

fn short(commit: &str) -> &str {
    &commit[..commit.len().min(10)]
}

fn list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// Steps running now, anywhere in this process.
static STEPS: AtomicUsize = AtomicUsize::new(0);
/// Those and every look at GitHub, which [`STEPS`] leaves out because looking
/// at a parked pipeline is no reason to keep a workspace awake.
static UNDER_WAY: AtomicUsize = AtomicUsize::new(0);

struct UnderWay;

impl UnderWay {
    fn start() -> Self {
        UNDER_WAY.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for UnderWay {
    fn drop(&mut self) {
        UNDER_WAY.fetch_sub(1, Ordering::SeqCst);
    }
}

/// How many steps of any kind are under way: before a workspace is stopped,
/// they are given the time to finish and write down what they did.
pub(crate) fn under_way() -> usize {
    UNDER_WAY.load(Ordering::SeqCst)
}

pub(crate) struct Running;

/// Set while the runtime is handed to its successor (#765): no step starts,
/// since a step's thread would not go over with the runtime.
static PAUSED: Mutex<bool> = Mutex::new(false);
static RESUMED: std::sync::Condvar = std::sync::Condvar::new();

impl Running {
    fn start() -> Self {
        let mut paused = PAUSED.lock().unwrap_or_else(|error| error.into_inner());
        while *paused {
            paused = RESUMED.wait(paused).unwrap_or_else(|error| error.into_inner());
        }
        STEPS.fetch_add(1, Ordering::Relaxed);
        Running
    }
}

/// Counted as a step until it is dropped, for work that is a step's before and
/// after it runs one: a handover waits for all of it.
#[must_use]
pub(crate) fn step_under_way() -> Running {
    Running::start()
}

/// How many steps are running now: a handover picks a moment when none is,
/// and a ticket's workspace is not said to be waiting while one is.
pub(crate) fn steps_running() -> usize {
    STEPS.load(Ordering::Relaxed)
}

/// No step starts until this is dropped (#765).
#[cfg(unix)]
pub(crate) struct PausedSteps(());

#[cfg(unix)]
impl Drop for PausedSteps {
    fn drop(&mut self) {
        *PAUSED.lock().unwrap_or_else(|error| error.into_inner()) = false;
        RESUMED.notify_all();
    }
}

/// Hold back every step that would start, once none is running: `None` when
/// one is still running after `within`, and then nothing is held back.
#[cfg(unix)]
pub(crate) fn pause_steps(within: std::time::Duration) -> Option<PausedSteps> {
    *PAUSED.lock().unwrap_or_else(|error| error.into_inner()) = true;
    let paused = PausedSteps(());
    let deadline = std::time::Instant::now() + within;
    while STEPS.load(Ordering::Relaxed) != 0 {
        if std::time::Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    Some(paused)
}

impl Drop for Running {
    fn drop(&mut self) {
        STEPS.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Pipelines that are doing something with nobody's turn to show for it: a
/// stage's step in flight (a push, a pull request being opened, a review
/// being started), a pull request whose checks are being waited for, a
/// reviewer's own checks that it said are still running, or work a conflict
/// resolver left running when it ended its turn. A
/// cloud workspace counts them as running turns, so it is not put to sleep
/// halfway (`cloud_activity`). A look at a pipeline parked on a person is not
/// counted: it would keep an idle workspace awake. Nor is a ticket that waits
/// for its checks: the server wakes its workspace when they finish. A wait counts for
/// [`CHECKS_WAIT_MINUTES`] from when it began and no longer, whether or not
/// GitHub could be read meanwhile; the poller then stops it for a person.
pub fn holding() -> usize {
    holding_at(Utc::now())
}

pub(crate) fn holding_at(now: DateTime<Utc>) -> usize {
    let waits = store::waits().into_iter().filter(|wait| {
        let waited = if wait.ticket { super::awake::elapsed(wait.since, now) } else { now - wait.since };
        waited.num_minutes() < i64::from(CHECKS_WAIT_MINUTES)
    }).count();
    STEPS.load(Ordering::Relaxed) + waits
}

fn step_lock(id: &str) -> Arc<Mutex<()>> {
    static LOCKS: Mutex<BTreeMap<String, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());
    LOCKS.lock().unwrap_or_else(|error| error.into_inner()).entry(id.to_string()).or_default().clone()
}

/// Held while a run takes a pull request, so that two cannot take one at once.
/// Taken after a run's own step lock, never before it.
fn pull_request_lock(url: &str) -> Arc<Mutex<()>> {
    step_lock(&format!("pull request:{}", pull_request_key(url)))
}

/// A pull request by its repository and number, however its address is written.
pub(crate) fn pull_request_key(url: &str) -> String {
    crate::pr_associations::identity(url).unwrap_or_else(|_| url.trim().trim_end_matches('/').to_ascii_lowercase())
}

/// Refuse a pull request that another unfinished run carries: two would push
/// to one branch, and each would count its own rounds. One whose session was
/// deleted has nobody to go on with it and holds nothing. Runs that share a
/// pull request already are left as they are.
fn refuse_taken(host: &dyn Host, url: &str, own: Option<&str>) -> Result<()> {
    let key = pull_request_key(url);
    for held in store::list()? {
        if Some(held.id.as_str()) == own || held.stopped || ending_of(&held).is_some() { continue; }
        let Some(link) = held.pr.as_ref().filter(|link| pull_request_key(&link.url) == key) else { continue };
        let Ok(session) = host.session(&held.author.session_id) else { continue };
        bail!("Pull request #{} is already in the Autopilot run of the session \"{}\". Go on there, or stop that run first.", link.number, session.title);
    }
    Ok(())
}

/// Who is asking for the merge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Merger {
    /// The pipeline itself: only with the switch on.
    Pipeline,
    /// A person pressed Merge on the issue page.
    Person,
    /// An authenticated CLI request: only with the switch on, which a person
    /// turned on. It never grants person-only authority.
    Agent,
}

/// How a pipeline came to an end, as far as the conversations that took part
/// in it are concerned: nothing they say is pipeline work any more.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
    Merged,
    /// The pull request was closed without merging.
    Closed,
    /// Stopped, by a person or an agent's request. The author's conversation is
    /// left alone: its work is not over, only the pipeline's part in it.
    Stopped,
    /// Question issue answered directly without creating a branch or pull request.
    Answered,
}

fn ending_at(state: State, reason: Option<&StopReason>) -> Option<Ending> {
    match (state, reason) {
        (State::Merged, _) => Some(Ending::Merged),
        (State::Stopped, _) => Some(Ending::Stopped),
        (State::Answered, _) => Some(Ending::Answered),
        (State::NeedsYou, Some(StopReason::PullRequestClosed)) => Some(Ending::Closed),
        _ => None,
    }
}

fn ending_of(pipeline: &Pipeline) -> Option<Ending> {
    ending_at(pipeline.state, pipeline.reason.as_ref())
}

/// How a pipeline came out for the issue it carries: `Some(true)` merged,
/// `Some(false)` its pull request closed without a merge, `None` while it may
/// still merge. One a person stopped may be resumed, so it has not come out.
/// One that went on with another pull request after its merge has landed its
/// issue already, whatever becomes of that one.
pub(crate) fn landed(pipeline: &Pipeline) -> Option<bool> {
    if !pipeline.earlier.is_empty() { return Some(true); }
    match ending_of(pipeline) {
        Some(Ending::Merged) => Some(true),
        Some(Ending::Closed) => Some(false),
        Some(Ending::Stopped | Ending::Answered) | None => None,
    }
}

/// Whether a pipeline no longer keeps the issue it carries from being started
/// anew: it has no pull request, and a person stopped it, its author finished
/// without a commit and it only waits for one, it is parked on a person
/// (its author asked something, or had nothing to change), or its author's
/// first turn was `cut_off`, which may leave it at work for ever. Nobody may
/// come back to it. With a pull request there, a second start would only open
/// a second one.
pub(crate) fn leaves_its_issue(pipeline: &Pipeline, cut_off: bool) -> bool {
    pipeline.pr.is_none() && (pipeline.stopped || pipeline.standby || matches!(pipeline.state, State::Stopped | State::NeedsYou | State::Answered) || (cut_off && matches!(pipeline.stage, Stage::Reproduce | Stage::Plan | Stage::Work)))
}

/// The pull request a person took over by stopping the pipeline: [`poll`] looks at it no more.
/// None once an earlier one [`landed`]: how the issue came out does not hang on this one.
pub(crate) fn left_to_a_person(pipeline: &Pipeline) -> Option<&PrLink> {
    pipeline.pr.as_ref().filter(|_| pipeline.earlier.is_empty() && (pipeline.stopped || pipeline.state == State::Stopped))
}

/// Whether a pipeline still waits on its pull request: it has not merged
/// and was not closed. One stopped is over, but the pull request it opened
/// may still be open, so it waits as long as it has one; stopped before it
/// opened one, it waits on nothing. Its sessions are not archived while it
/// waits (#718).
pub fn waits_on_pull_request(pipeline: &Pipeline) -> bool {
    match ending_of(pipeline) {
        Some(Ending::Merged | Ending::Closed | Ending::Answered) => false,
        Some(Ending::Stopped) => pipeline.pr.is_some(),
        // One only on by default has no work of its own to wait for yet.
        None => !pipeline.standby,
    }
}

/// How long after a pipeline stopped on failed checks, became ready to merge,
/// or merged, a phone is
/// still told so (#990). A pipeline announced again later, by a step that
/// changed something else, is old news; whoever sends it also drops news
/// from before it started (`PhoneNotice::at`), which it may have sent already.
pub const PHONE_NOTICE_MINUTES: i64 = 15;

/// What a paired phone is told about an issue's pull request (#990).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PhoneNoticeKind {
    ChecksFailed,
    /// Reviewed and green: a person merges it.
    ReadyToMerge,
    Merged,
}

/// A pipeline's news for a paired phone: its pull request's checks failed,
/// it is ready to merge, or it merged. `key` is the same for every announcement of the same news,
/// so whoever sends it sends it once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhoneNotice {
    pub key: String,
    pub kind: PhoneNoticeKind,
    /// The pull request as it was titled when the pipeline opened it.
    pub pull_request: String,
    /// What happened, in the pipeline's own words.
    pub detail: String,
    /// The conversation the pull request belongs to: the author's.
    pub author: SessionRef,
    /// When the pipeline recorded the news.
    pub at: DateTime<Utc>,
}

/// The news in a pipeline just announced, if it has any a phone is told:
/// it stopped because its checks failed, waits for a person to merge it, or merged, within
/// [`PHONE_NOTICE_MINUTES`] of `now`. `author_title` is the author session's
/// title, the pull request's title when the issue gave none, as
/// `open_pull_request` titles it.
pub fn phone_notice(pipeline: &Pipeline, author_title: Option<&str>, now: DateTime<Utc>) -> Option<PhoneNotice> {
    pipeline.pr.as_ref()?;
    let (kind, event_kind, detail) = match (&pipeline.state, &pipeline.reason) {
        (State::Merged, _) => (PhoneNoticeKind::Merged, "merged", None),
        (State::NeedsYou, Some(StopReason::ChecksFailed { names })) => {
            let detail = (!names.is_empty()).then(|| format!("Failed: {}.", list(names)));
            (PhoneNoticeKind::ChecksFailed, "needsYou", detail)
        }
        (State::ReadyToMerge, _) => (PhoneNoticeKind::ReadyToMerge, "readyToMerge", None),
        _ => return None,
    };
    let event = pipeline.events.iter().rev().find(|event| event.kind == event_kind)?;
    let at = DateTime::parse_from_rfc3339(&event.at).ok()?.with_timezone(&Utc);
    if now - at > chrono::TimeDelta::minutes(PHONE_NOTICE_MINUTES) {
        return None;
    }
    let title = pipeline.issue.as_ref().map(|issue| issue.title.as_str())
        .or(author_title)
        .filter(|title| !title.trim().is_empty())
        .unwrap_or(&pipeline.branch)
        .to_string();
    // Ready is news once for each reviewed commit: GitHub works out again
    // whether the branch merges each time its base moves, and the pipeline
    // waits and is ready again with nothing new to say.
    let news = match (kind, &pipeline.verdict) {
        (PhoneNoticeKind::ReadyToMerge, Some(verdict)) => verdict.commit.as_str(),
        _ => event.at.as_str(),
    };
    Some(PhoneNotice {
        key: format!("{}:{event_kind}:{news}", pipeline.id),
        kind,
        pull_request: title,
        detail: detail.unwrap_or_else(|| event.message.clone()),
        author: pipeline.author.clone(),
        at,
    })
}

/// When a conversation's turn ended, for the record: "after the merge".
fn after(ending: Ending) -> &'static str {
    match ending {
        Ending::Merged => "after the merge",
        Ending::Closed => "after the pull request was closed",
        Ending::Stopped => "after the pipeline was stopped",
        Ending::Answered => "after the question was answered",
    }
}

/// The note of a pipeline whose author a person answered.
const ANSWERED: &str = "Answered; waiting for the author session to report.";
/// The note of a pipeline whose author started another turn without a person's message.
const AUTHOR_WORKING: &str = "Working; waiting for the author session to report.";

/// Whether a person answering the author can be what a stop waits for:
/// something the author's own work settles, at a stage whose next author turn
/// is listened to. A stop on GitHub (a required review, a closed pull
/// request, branch protection), on the reviewer or on a person's decision
/// waits for someone else, and is only looked at again.
fn answerable(pipeline: &Pipeline) -> bool {
    if matches!(pipeline.stage, Stage::Review | Stage::Resolve) {
        return false;
    }
    match &pipeline.reason {
        Some(
            StopReason::AuthorNotDone { .. }
            | StopReason::BugNotReproducible { .. }
            | StopReason::LocalChecksFailed
            | StopReason::NoChangesMade
            | StopReason::UncommittedChanges { .. }
            | StopReason::NothingToReview
            | StopReason::WorkspaceMoved { .. }
            | StopReason::ChecksFailed { .. }
            | StopReason::Conflicts
            | StopReason::Behind,
        ) => true,
        Some(StopReason::SessionStopped { role, .. }) => role == Role::Author.label(),
        // A pull request that could not be opened: a refused push, GitHub unreachable.
        Some(StopReason::Failed { .. }) => pipeline.stage == Stage::PullRequest,
        _ => false,
    }
}

/// Whether the reviewer said its checks were running, and has had as long
/// as it is given, without being asked for its verdict since.
fn review_overdue(pipeline: &Pipeline, now: DateTime<Utc>) -> bool {
    pipeline.stage == Stage::Review
        && pipeline.state == State::Working
        && !pipeline.reminded
        && pipeline.review_pending_since.as_deref().and_then(|since| DateTime::parse_from_rfc3339(since).ok()).is_some_and(|since| waited(pipeline, since.with_timezone(&Utc), now).num_minutes() >= i64::from(REVIEW_CHECKS_MINUTES))
}

/// Whether a conflict resolver has waited on work it left running for as
/// long as it is given, without being asked for its report since.
fn resolution_overdue(pipeline: &Pipeline, now: DateTime<Utc>) -> bool {
    pipeline.stage == Stage::Resolve
        && pipeline.state == State::Working
        && !pipeline.reminded
        && pipeline.resolution.as_ref().and_then(|resolution| resolution.waiting_since.as_deref()).and_then(|since| DateTime::parse_from_rfc3339(since).ok()).is_some_and(|since| waited(pipeline, since.with_timezone(&Utc), now).num_minutes() >= i64::from(RESOLVE_CHECKS_MINUTES))
}

/// Whether a review was set aside because the branch moved during it, and
/// the new head is waited on to hold still (#1018).
fn waits_on_moved_head(pipeline: &Pipeline) -> bool {
    pipeline.stage == Stage::Review && pipeline.state == State::Waiting && pipeline.head_wait.is_some()
}

/// What a step that failed does about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OnError {
    /// A stage could not do its work: stop and say which part.
    NeedsYou,
    /// A look at GitHub failed: nothing changed, and the caller hears why.
    Report,
    /// A timer pass may skip a busy pipeline and retry next time.
    Background,
}

struct Step<'a> {
    host: &'a dyn Host,
    p: Pipeline,
    /// Where git and gh run: the author's checkout, or the project once that is gone.
    cwd: PathBuf,
    author: Option<SessionEntry>,
    settings: IssuePipelineSettings,
    /// Why `settings` is only the defaults, when the project's could not be read.
    settings_error: Option<String>,
    /// The part of the stage in hand, for the reason if it fails.
    doing: &'static str,
    background: bool,
    /// Only looking at GitHub: a timer pass, or the issue page being opened.
    looking: bool,
    /// The pipeline came to an end in this step: its conversations are told
    /// once the step's work is done.
    ended: Option<Ending>,
    /// The review about to be asked for is one a sleep cut off: the reviewer
    /// is given the whole request again, in the same round.
    review_cut_off: bool,
    /// The author ended its turn while waiting on background work; do not
    /// restore a prior `answered` stop in [`Self::answer_unsettled`].
    author_waiting: bool,
}

/// The project's settings, as a ticket's run has them.
fn settings_for(pipeline: &Pipeline, project: IssuePipelineSettings) -> IssuePipelineSettings {
    match &pipeline.ticket_run {
        Some(ticket) => ticket.settings(project, pipeline.max_rounds),
        None => project,
    }
}

/// Run one step on a pipeline. A stopped pipeline takes no step unless a
/// person's own action asks for one.
fn run(host: &dyn Host, id: &str, even_if_stopped: bool, on_error: OnError, action: impl FnOnce(&mut Step<'_>) -> Result<()>) -> Result<Pipeline> {
    run_with(host, id, even_if_stopped, on_error, true, action)
}

/// [`run`], where `follow` says whether a gone author tab is replaced by the
/// session's current one before the step's work (#1014). A takeover names
/// the tab itself, so it does not.
fn run_with(host: &dyn Host, id: &str, even_if_stopped: bool, on_error: OnError, follow: bool, action: impl FnOnce(&mut Step<'_>) -> Result<()>) -> Result<Pipeline> {
    let _request = crate::github_process::scope();
    // Track stage work separately from read-only requests and timer passes.
    let _running = (on_error == OnError::NeedsYou).then(Running::start);
    let _under_way = UnderWay::start();
    let lock = step_lock(id);
    let _guard = if on_error == OnError::Background {
        match lock.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return store::get(id),
        }
    } else { lock.lock().unwrap_or_else(|error| error.into_inner()) };
    let pipeline = store::get(id)?;
    if pipeline.stopped && !even_if_stopped {
        return Ok(pipeline);
    }
    let author = host.session(&pipeline.author.session_id).ok();
    let cwd = author.as_ref().map(|session| PathBuf::from(&session.cwd)).filter(|cwd| cwd.is_dir()).unwrap_or_else(|| PathBuf::from(&pipeline.project_path));
    let (settings, settings_error) = match host.settings(&pipeline.project_path) {
        Ok(settings) => (settings_for(&pipeline, settings), None),
        Err(error) => (settings_for(&pipeline, IssuePipelineSettings::default()), Some(format!("{error:#}"))),
    };
    let mut step = Step { host, p: pipeline, cwd, author, settings, settings_error, doing: "This step", background: on_error == OnError::Background, looking: on_error != OnError::NeedsYou, ended: None, review_cut_off: false, author_waiting: false };
    if follow {
        step.follow_session();
    }
    // One begun before the session was known to work on another repository's
    // code, or before its folder went to such a branch: it waits like a new one.
    // What Git cannot say now, the next step asks again, or a push does.
    let waits = step.on_code_nobody_said_yes_to().unwrap_or_else(|error| { log::warn!("issue pipeline {id}: {error:#}"); false });
    let done = if waits && !even_if_stopped { Ok(()) } else { action(&mut step) };
    if let Err(error) = done {
        match on_error {
            OnError::Report | OnError::Background => return Err(error),
            OnError::NeedsYou if step.p.standby => log::warn!("issue pipeline {id}, on standby: {error:#}"),
            OnError::NeedsYou => {
                let reason = StopReason::Failed { step: step.doing.to_string(), message: format!("{error:#}") };
                step.needs_you(reason);
            }
        }
    }
    step.save()?;
    if step.release_if_ended() {
        step.save()?;
    }
    Ok(step.p)
}

impl Step<'_> {
    fn stamp(&self) -> String {
        stamp(self.host.now())
    }

    fn record(&mut self, kind: &str, message: impl Into<String>) -> &mut super::Event {
        let at = self.stamp();
        self.p.record(&at, kind, message)
    }

    /// Write the working copy and announce it, if it differs from what is stored.
    fn save(&mut self) -> Result<()> {
        if store::commit(&mut self.p)? {
            self.host.changed(&self.p);
        }
        Ok(())
    }

    /// Where the pipeline stands now. A change of state or of reason is a
    /// line in the record; the same state reached again is not.
    fn settle(&mut self, state: State, reason: Option<StopReason>, note: impl Into<String>) {
        let note = note.into();
        let before = ending_of(&self.p);
        if let Some(ending) = ending_at(state, reason.as_ref()).filter(|ending| before != Some(*ending)) {
            self.ended = Some(ending);
        }
        if self.p.state != state || self.p.reason != reason {
            let kind = match state {
                State::Working => "note",
                State::Waiting => "waiting",
                State::ReadyToMerge => "readyToMerge",
                State::NeedsYou => "needsYou",
                State::Merged => "merged",
                State::Stopped => "stopped",
                State::Answered => "answered",
            };
            // A stage's own lines say what it started; only a stop is news here.
            if state != State::Working {
                self.record(kind, note.clone());
            }
        }
        // A person decides from here: a wait on a moving branch is over (#1018).
        if matches!(state, State::NeedsYou | State::ReadyToMerge | State::Merged | State::Answered) {
            self.p.head_wait = None;
        }
        if matches!(state, State::NeedsYou | State::ReadyToMerge | State::Merged | State::Stopped | State::Answered) {
            if let Some(fix) = self.p.ci_fix.as_mut() { fix.leave(); }
        }
        self.p.state = state;
        self.p.reason = reason;
        self.p.note = Some(note);
        // Wherever it stands now, it got there after the answer: settled.
        self.p.answered = None;
    }

    fn needs_you(&mut self, reason: StopReason) {
        if let (StopReason::PullRequestClosed, Some(trial)) = (&reason, self.p.trial.as_mut()) { trial.ended(None); }
        let note = reason.describe();
        self.settle(State::NeedsYou, Some(reason), note);
    }

    fn enter(&mut self, stage: Stage, note: impl Into<String>) {
        self.p.stage = stage;
        if stage != Stage::Work { self.p.stand_up(); }
        self.p.checks = None;
        // A stage at work is past any wait on a moving branch (#1018).
        self.p.head_wait = None;
        self.p.reminded = false;
        // At work again: a conversation told the pipeline had ended is not stopped for it now.
        self.p.releasing.clear();
        self.settle(State::Working, None, note);
    }

    /// The switches as stored this instant, not as this step loaded them.
    /// Trial beats a stored `auto_merge: true`, however that got there.
    fn switches(&self) -> (bool, bool) {
        let read = |pipeline: &Pipeline| (pipeline.auto_merge && !in_trial(pipeline), pipeline.stopped);
        store::get(&self.p.id).map_or_else(|_| read(&self.p), |stored| read(&stored))
    }

    /// Record what automatic merge would have done with `commit`, for a run
    /// in Trial that got as far as a merge. `held` is why the run stopped:
    /// only the switch being off is what Trial itself adds, so any other
    /// reason is one automatic merge would have waited for too.
    fn decide_trial(&mut self, commit: &str, held: &StopReason) {
        if !store::get(&self.p.id).map_or_else(|_| in_trial(&self.p), |stored| in_trial(&stored)) { return; }
        let wait = match (held, &self.settings_error) {
            (StopReason::AutoMergeOff, None) => None,
            (StopReason::AutoMergeOff, Some(error)) => Some(trial::Reason::of(&settings_unread(error))),
            (other, _) => Some(trial::Reason::of(other)),
        };
        let at = self.stamp();
        self.p.trial.get_or_insert_default().decide(commit, at, wait);
    }

    /// Whether a person stopped the pipeline while this step was running.
    fn halted(&mut self) -> bool {
        let (_, stopped) = self.switches();
        if stopped {
            self.settle(State::Stopped, None, "Stopped. Nothing further happens until it is resumed.");
        }
        stopped
    }

    /// Whether the run waits for a person because its folder is on another
    /// repository's code now ([`crate::outside_code::a_run_waits`]). It is
    /// stopped then as a person stops it, so that resuming it takes up the
    /// stage it was in.
    fn on_code_nobody_said_yes_to(&mut self) -> Result<bool> {
        if self.p.stopped || self.p.ticket_run.is_some() || ending_of(&self.p).is_some() { return Ok(false); }
        let Some(author) = &self.author else { return Ok(false) };
        let Some(from) = crate::outside_code::a_run_waits(author)? else { return Ok(false) };
        self.p.stopped = store::set_switches(&self.p.id, |pipeline| pipeline.stopped = true)?.stopped;
        self.settle(State::Stopped, None, crate::outside_code::why_a_run_stopped(&from));
        Ok(true)
    }

    /// Whether a push has to be left out: a person stopped the run, or its
    /// folder went to another repository's code while this step was at work.
    /// Nothing is pushed where that cannot be read.
    fn may_not_push(&mut self) -> Result<bool> {
        if self.halted() { return Ok(true); }
        self.on_code_nobody_said_yes_to().context("Whose code this folder holds could not be read, so nothing was pushed")
    }

    /// The pipeline follows its session, not one tab (#1014): when the
    /// author's tab is gone, as after a restart that left the lead working in
    /// a new tab, the session's current agent tab is the author from here on,
    /// for findings, conflict resolution and merge alike.
    fn follow_session(&mut self) {
        let Some((tab_id, why)) = self.author.as_ref().and_then(|session| self.p.successor(session)) else {
            return;
        };
        let why = match why {
            super::Succession::Active => "the tab the session is on",
            super::Succession::Latest => "the session's most recent agent tab",
        };
        let message = format!("Tab {tab_id} became the author: the author's tab {} is no longer in this session, and {tab_id} is {why}.", self.p.author.tab_id);
        self.move_author(tab_id, true, message);
    }

    fn move_author(&mut self, tab_id: String, followed: bool, message: String) {
        self.p.author.tab_id = tab_id;
        self.p.author_followed = followed;
        let session_id = self.p.author.session_id.clone();
        self.record("authorMoved", message).session_id = Some(session_id);
    }

    fn author_session(&mut self) -> Option<SessionEntry> {
        if self.author.is_none() {
            self.needs_you(StopReason::SessionStopped { role: Role::Author.label().into(), detail: "The session was deleted, so there is no workspace left to work in.".into() });
        }
        self.author.clone()
    }

    /// The author's checkout, with nothing uncommitted in it. `None` after
    /// the pipeline was stopped for the reason it is not.
    fn clean_workspace(&mut self) -> Result<Option<Workspace>> {
        self.doing = "Reading the workspace";
        if self.author_session().is_none() {
            return Ok(None);
        }
        let workspace = self.host.workspace(&self.cwd)?;
        // A session can be moved to another checkout, and a checkout to another
        // branch. Whatever is there now, only the pipeline's own branch is
        // ever pushed: never the project's default branch because a session
        // happens to sit on it.
        if workspace.branch.as_deref() != Some(self.p.branch.as_str()) {
            self.needs_you(StopReason::WorkspaceMoved { expected: self.p.branch.clone(), found: workspace.branch.clone().unwrap_or_else(|| super::gate::NO_BRANCH.into()) });
            return Ok(None);
        }
        if !workspace.dirty.is_empty() {
            self.needs_you(StopReason::UncommittedChanges { files: workspace.dirty.clone() });
            return Ok(None);
        }
        Ok(Some(workspace))
    }

    fn seconds_since(&self, at: &str) -> Option<i64> {
        DateTime::parse_from_rfc3339(at).ok().map(|at| waited(&self.p, at.with_timezone(&Utc), self.host.now()).num_seconds())
    }

    // ---- a session's turn ended ------------------------------------------

    fn author_turn(&mut self, message: &str) -> Result<()> {
        let report = verdict::author_report(message);
        if self.looked_at_small_findings(&report, message)? { return Ok(()); }
        // It moved nothing since the review passed. That it ran no checks then
        // says nothing about the reviewed commit; that they failed does.
        let not_run = !verdict::says_checks_failed(message) && self.left_as_reviewed();
        let report = match report {
            AuthorReport::Done { checks: LocalChecks::Failed, summary } if not_run => AuthorReport::Done { checks: LocalChecks::None, summary },
            report => report,
        };
        let checks = if matches!(report, AuthorReport::Pending { .. }) {
            verdict::says_checks_failed(message).then_some(LocalChecks::Failed)
        } else {
            verdict::reported_checks(message).filter(|checks| *checks != LocalChecks::Failed || !not_run).or(match &report { AuthorReport::Done { checks, .. } => Some(*checks), _ => None })
        };
        // Before a PR exists, the work stage already enforces its report.
        // Pin later results without requiring a checkout just to say "none".
        if let Some(checks) = checks.filter(|checks| self.p.pr.is_some() && *checks != LocalChecks::None) {
            let workspace = self.host.workspace(&self.cwd)?;
            let head = workspace.head;
            match checks {
                LocalChecks::Failed => {
                    if !self.p.failed_local_checks.iter().any(|failed| same_commit(failed, &head)) {
                        self.p.failed_local_checks.push(head);
                    }
                }
                LocalChecks::Passed if matches!(&report, AuthorReport::Done { .. }) && workspace.dirty.is_empty() && workspace.branch.as_deref() == Some(self.p.branch.as_str()) => self.p.failed_local_checks.retain(|failed| !same_commit(failed, &head)),
                LocalChecks::Passed | LocalChecks::None => {}
            }
        }
        if self.p.stage == Stage::Merge && self.p.state != State::Merged {
            if self.p.ci_fix.as_ref().is_some_and(|fix| fix.is(super::ci_fix::FIXING)) { return self.fix_turn_ended(report); }
            // A person sent the author the failed checks, and it says they are
            // fixed: the fix is still only in the checkout, since the author
            // is told not to push. Any other turn here only looks again.
            let fixed = matches!(self.p.answered, Some(StopReason::ChecksFailed { .. })) && matches!(&report, AuthorReport::Done { checks, .. } if *checks != LocalChecks::Failed);
            if fixed && self.sent_on_by_person() {
                let summary = match &report { AuthorReport::Done { summary, .. } => summary.clone(), _ => None };
                return self.push_sent_on(summary.as_deref());
            }
            return if fixed { self.push_ci_fix() } else { self.evaluate(Merger::Pipeline) };
        }

        // A pull request that could not be opened (uncommitted files, a
        // refused push) is tried again when the author next says it is done:
        // that is usually the turn in which it put the cause right, often
        // one a person's answer started.
        if self.p.stage == Stage::PullRequest && (self.p.state == State::NeedsYou || self.p.answered.is_some()) {
            let empty = matches!(self.p.reason.as_ref().or(self.p.answered.as_ref()), Some(StopReason::NothingToReview));
            return match report {
                AuthorReport::Done { checks, .. } if checks != LocalChecks::Failed => if self.came_up_empty()? { Ok(()) } else { self.open_pull_request() },
                AuthorReport::Pending { .. } | AuthorReport::Missing if self.host.background_work(&self.p.author).is_some() => {
                    self.author_waiting = true;
                    Ok(())
                }
                _ if empty => self.came_up_empty().map(drop),
                _ => Ok(()),
            };
        }
        // Reproduce-first bug gate: require a structured reproduction record before
        // editing production code.
        if self.p.stage == Stage::Reproduce && matches!(self.p.state, State::Working | State::NeedsYou) {
            let author_id = self.p.author.session_id.clone();
            match report {
                AuthorReport::Reproduced(repro) => {
                    let message = format!("Reproduced the bug at {}: {}.", repro.repro_location, repro.repro_summary);
                    self.p.reproduction = Some(repro.clone());
                    self.record("reproduced", message).session_id = Some(author_id);
                    self.enter(Stage::Work, "Reproduced the bug. Now changing the code.");
                    let allow_merge = prompts::allow_direct_merge_for_pipeline(&self.p, self.author.as_ref(), self.settings.require_person);
                    let prompt = prompts::reproduced_continue(&repro, allow_merge);
                    if let Err(error) = self.host.send(&self.p.author, &prompt) {
                        self.needs_you(StopReason::Failed { step: "Continuing after reproduction".into(), message: format!("{error:#}") });
                    }
                }
                AuthorReport::NotReproducible { reason } => {
                    self.needs_you(StopReason::BugNotReproducible {
                        detail: reason.unwrap_or_else(|| "The author session could not reproduce the bug.".into()),
                    });
                }
                AuthorReport::Done { .. } => {
                    self.needs_you(StopReason::BugNotReproducible {
                        detail: "The author reported done without a structured reproduction record. Reproduce the bug first or advance manually.".into(),
                    });
                }
                AuthorReport::Pending { reason } => {
                    let background = self.host.background_work(&self.p.author);
                    if let Some(what) = background.as_deref() {
                        self.author_pending(reason.as_deref(), what);
                    } else if self.host.agent_busy(&self.p.author) {
                        self.author_pending(reason.as_deref(), "its next turn");
                    } else {
                        let detail = reason.unwrap_or_else(|| "It reported pending, but nothing it started is still running.".into());
                        let otherwise = StopReason::AuthorNotDone { detail };
                        self.remind(Role::Author, prompts::author_pending_reminder(), otherwise)?;
                    }
                }
                AuthorReport::NotDone { reason } => {
                    self.needs_you(StopReason::AuthorNotDone { detail: reason.unwrap_or_else(|| "It did not say what it needs.".into()) });
                }
                AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Plan(_) => {
                    let otherwise = StopReason::AuthorNotDone { detail: "It ended its turn without reporting a reproduction.".into() };
                    self.remind(Role::Author, prompts::reproduce_reminder(), otherwise)?;
                }
            }
            return Ok(());
        }

        // Feature plan approval gate: pause in NeedsYou until a person approves or asks for changes.
        if self.p.stage == Stage::Plan && matches!(self.p.state, State::Working | State::NeedsYou) {
            let author_id = self.p.author.session_id.clone();
            match report {
                AuthorReport::Plan(plan) => {
                    let count = plan.plan_steps.len();
                    let label = if count == 1 { "step" } else { "steps" };
                    self.p.plan = Some(plan);
                    self.record("planSubmitted", format!("Submitted a plan with {count} {label} for approval.")).session_id = Some(author_id);
                    self.needs_you(StopReason::PlanApproval);
                }
                AuthorReport::Done { .. } => {
                    self.needs_you(StopReason::AuthorNotDone {
                        detail: "This feature requires plan approval before coding. Submit a terminalx-status block with status \"plan\" and planSteps first.".into(),
                    });
                }
                AuthorReport::Pending { reason } => {
                    let background = self.host.background_work(&self.p.author);
                    if let Some(what) = background.as_deref() {
                        self.author_pending(reason.as_deref(), what);
                    } else if self.host.agent_busy(&self.p.author) {
                        self.author_pending(reason.as_deref(), "its next turn");
                    } else {
                        let detail = reason.unwrap_or_else(|| "It reported pending, but nothing it started is still running.".into());
                        let otherwise = StopReason::AuthorNotDone { detail };
                        self.remind(Role::Author, prompts::author_pending_reminder(), otherwise)?;
                    }
                }
                AuthorReport::NotDone { reason } => {
                    self.needs_you(StopReason::AuthorNotDone { detail: reason.unwrap_or_else(|| "It did not say what it needs.".into()) });
                }
                AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::NotReproducible { .. } => {
                    let otherwise = StopReason::AuthorNotDone { detail: "It ended its turn without submitting a plan.".into() };
                    self.remind(Role::Author, prompts::plan_reminder(), otherwise)?;
                }
            }
            return Ok(());
        }

        // Question issues answered directly without creating a branch or pull request.
        if self.p.no_branch && self.p.stage == Stage::Work && matches!(self.p.state, State::Working | State::NeedsYou) && matches!(report, AuthorReport::Answered) {
            let summary = verdict::answer_summary(message);
            let note = summary.clone().unwrap_or_else(|| "Answered without starting a branch.".into());
            self.p.answer_summary = summary;
            self.settle(State::Answered, None, note);
            return Ok(());
        }

        // Otherwise the author is listened to while its stage is open, a stop
        // for one of its own reasons included: a person may have answered it since.
        if !matches!(self.p.stage, Stage::Work | Stage::Address) || !matches!(self.p.state, State::Working | State::NeedsYou) {
            return Ok(());
        }
        if self.standing_by(&report, message)? { return Ok(()); }
        let background = self.wakes_the_author();
        match report {
            AuthorReport::Done { checks: LocalChecks::Failed, .. } => self.needs_you(StopReason::LocalChecksFailed),
            AuthorReport::Done { checks, summary } => {
                if self.p.stage == Stage::Work {
                    if summary.is_some() {
                        self.p.summary = summary;
                    }
                    let checked = if checks == LocalChecks::None { "the project has no checks to run" } else { "its checks pass" };
                    let author = self.p.author.session_id.clone();
                    self.record("workDone", format!("The author session reports the work done; {checked}.")).session_id = Some(author);
                    if !self.came_up_empty()? { self.open_pull_request()?; }
                } else {
                    let author = self.p.author.session_id.clone();
                    self.record("workDone", "The author session reports the findings addressed.").session_id = Some(author);
                    self.push_and_review()?;
                }
            }
            // Asked something on the way: the work goes on as it was. Sent findings, it was not asked
            // but told, and nobody asks a ticket's author: no other turn would follow.
            AuthorReport::Answered if self.p.stage == Stage::Work && !self.nobody_watches() => {}
            AuthorReport::Pending { reason } => {
                if let Some(what) = background.as_deref() {
                    self.author_pending(reason.as_deref(), what);
                } else if self.host.agent_busy(&self.p.author) {
                    self.author_pending(reason.as_deref(), "its next turn");
                } else if verdict::says_checks_failed(message) {
                    self.needs_you(StopReason::LocalChecksFailed);
                } else {
                    let detail = reason.unwrap_or_else(|| "It reported pending, but nothing it started is still running.".into());
                    let otherwise = StopReason::AuthorNotDone { detail };
                    self.remind(Role::Author, prompts::author_pending_reminder(), otherwise)?;
                }
            }
            AuthorReport::NotDone { reason } | AuthorReport::NotReproducible { reason } => {
                self.needs_you(StopReason::AuthorNotDone { detail: reason.unwrap_or_else(|| "It did not say what it needs.".into()) });
            }
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) => {
                if let Some(what) = background.as_deref() {
                    self.author_pending(None, what);
                } else {
                    let otherwise = StopReason::AuthorNotDone { detail: "It ended its turn without saying whether the work is done.".into() };
                    self.remind(Role::Author, prompts::author_reminder(), otherwise)?;
                }
            }
        }
        Ok(())
    }

    /// What gives the author another turn by itself: work it left running, or a
    /// message of its team that it has not read.
    pub(super) fn wakes_the_author(&self) -> Option<String> {
        let author = &self.p.author;
        self.host.background_work(author).or_else(|| self.host.team_message_waits(author).then(|| "its next turn".into()))
    }

    /// From the poller, for one that [`author_waits`]: what it waited for can end
    /// without waking it, as a worker does that was taken off its team. It is
    /// asked for its report once, and then a person is asked.
    fn look_at_waiting_author(&mut self) -> Result<()> {
        let author = self.p.author.clone();
        // A message of its team is on its way, or tried again. One that never arrives is not waited for without end.
        let minutes = if self.host.team_message_waits(&author) { i64::from(mend_steps::QUIET_MINUTES) } else { IDLE_MINUTES };
        if self.awaited_within(minutes) || self.host.holds_message(&author) { return Ok(()); }
        if let Some(reason) = self.p.answered.take() {
            self.needs_you(reason);
            return Ok(());
        }
        let (prompt, detail) = match self.host.last_reply(&author).map(|(_, reply)| verdict::author_report(&reply)) {
            Some(AuthorReport::Pending { reason }) => (prompts::author_pending_reminder(), reason.unwrap_or_else(|| "It reported pending, but nothing it started is still running.".into())),
            _ => (prompts::author_reminder(), "It ended its turn without saying whether the work is done.".into()),
        };
        let otherwise = StopReason::AuthorNotDone { detail };
        let mending = self.mending().is_some();
        // Asked already, and all it did was wait again.
        let asked = self.p.reminded || self.p.events.iter().rev().find(|event| event.kind != "authorPending").is_some_and(|event| event.kind == "reminder");
        // One that somebody stopped is not started again by this.
        if asked || (mending && self.p.person_spoke) || !self.host.takes_a_message(&author) {
            self.needs_you(otherwise);
            return Ok(());
        }
        if self.halted() { return Ok(()); }
        self.p.reminded = true;
        self.settle(State::Working, None, "Asked the author session again for its report.");
        // Written first: the answer may come before this step ends.
        self.save()?;
        // Over small findings as this run's own: see [`Self::looked_at_small_findings`].
        let sent = if mending { self.host.send_fix(&author, &prompt, &self.p.id) } else { self.host.send(&author, &prompt) };
        if let Err(error) = sent {
            log::warn!("issue pipeline {}: ask the author session again: {error:#}", self.p.id);
            self.needs_you(otherwise);
            return Ok(());
        }
        self.record("reminder", format!("Asked the author session again: {}", otherwise.describe())).session_id = Some(author.session_id);
        Ok(())
    }

    /// The author ended its turn while work it started (background commands,
    /// subagents, or swarm workers) is still running and will wake another
    /// turn. Keep the pipeline working without reminding or asking a person.
    pub(super) fn author_pending(&mut self, reason: Option<&str>, what: &str) {
        self.p.reminded = false;
        self.author_works();
        let detail = reason.map(str::trim).filter(|text| !text.is_empty()).map(|text| text.trim_end_matches('.'));
        let note = match detail {
            Some(detail) => format!("{AUTHOR_WAITS}{what}: {detail}."),
            None => format!("{AUTHOR_WAITS}{what}."),
        };
        let same_note = self.p.state == State::Working && self.p.note.as_deref() == Some(note.as_str());
        if !same_note {
            let author = self.p.author.session_id.clone();
            self.record("authorPending", note.clone()).session_id = Some(author);
        }
        self.settle(State::Working, None, note);
    }

    /// Whether the author finished without a commit, as a session does that was
    /// asked something, looked at other people's work or found nothing to
    /// change. There is nothing to open a pull request for and nothing for a
    /// person to decide, so the run goes back to waiting, and takes up the next
    /// commit. One that nobody sits in front of stops instead: whoever started
    /// it is to hear that its ticket got no change.
    fn came_up_empty(&mut self) -> Result<bool> {
        if self.p.pr.is_some() || self.nobody_watches() || self.p.ticket_run.is_some() || self.author.is_none() { return Ok(false); }
        self.doing = "Reading the workspace";
        let workspace = self.host.workspace(&self.cwd)?;
        if !workspace.dirty.is_empty() || !workspace.merging.is_empty() { return Ok(false); }
        let empty = match workspace.branch.as_deref() {
            Some(branch) => branch == self.p.branch && workspace.ahead_of_base == 0,
            None => self.host.only_visits(&self.cwd, &self.p.branch, &self.p.created)?,
        };
        if !empty { return Ok(false); }
        let stage = std::mem::replace(&mut self.p.stage, Stage::Work);
        // It had a reviewer or a resolver: too much has happened for it to look untouched.
        if self.p.has_left_standby() || self.halted() {
            self.p.stage = stage;
            return Ok(false);
        }
        self.settle(State::Working, None, "The session finished without a commit. The pull request opens after one, when the agent says the work is done.");
        self.record("note", "The author session finished without a commit, so there is no pull request to open. A later commit is still taken up.");
        // The stage first: the switch below is refused to a run past its work.
        self.save()?;
        store::set_switches(&self.p.id, |pipeline| pipeline.rest_empty(&workspace.head))?;
        self.p.rest_empty(&workspace.head);
        Ok(true)
    }

    /// Ask GitHub, and again after a while where its answer broke off. Only for
    /// what may be asked twice. A look does not wait: it comes around again.
    fn ask_github<T>(&mut self, mut ask: impl FnMut(&mut Self) -> Result<T>) -> Result<T> {
        let mut waits = ASK_AGAIN_AFTER.iter();
        loop {
            let error = match ask(self) {
                Ok(answer) => return Ok(answer),
                Err(error) => error,
            };
            if self.looking || !answer_broke_off(&error) { return Err(error); }
            let Some(wait) = waits.next() else {
                return Err(error.context(format!("GitHub's answer broke off, and it was tried {} more times over {} seconds. Press Try again; if it goes on, GitHub's status page says whether it has a problem", ASK_AGAIN_AFTER.len(), ASK_AGAIN_AFTER.iter().sum::<u64>())));
            };
            log::info!("issue pipeline {}: GitHub's answer broke off, asked again in {wait} s", self.p.id);
            self.host.pause_for(std::time::Duration::from_secs(*wait));
            if self.switches().1 { return Err(error); }
        }
    }

    fn read_pull_request(&mut self, number: u64) -> Result<PrSnapshot> {
        self.ask_github(|step| step.host.pull_request(&step.cwd, number))
    }

    /// Whether a run that is only on by default has nothing to carry yet, so
    /// the turn that ended is the reply to a question or a step on the way:
    /// it goes on waiting, and says what for. It goes ahead once the author
    /// says the work is done and the branch has work of its own that is new
    /// since the run started ([`Host::new_work`]), or the person asked for a
    /// pull request of what was there; it is a run like any other from then on.
    fn standing_by(&mut self, report: &AuthorReport, message: &str) -> Result<bool> {
        if !self.p.standby { return Ok(false); }
        // A reply in words that does not end as the instructions ask: the author does not have them.
        // One waiting on background work has not finished its reply yet.
        let untold = *report == AuthorReport::Missing && !message.trim().is_empty() && self.host.background_work(&self.p.author).is_none();
        if untold {
            let tab = self.p.author.tab_id.clone();
            self.p.told.retain(|told| *told != tab);
        }
        let workspace = self.host.workspace(&self.cwd)?;
        let own = workspace.ahead_of_base > 0 && workspace.branch.as_deref() == Some(self.p.branch.as_str());
        let fresh = own && match self.p.standby_from.as_deref() {
            Some(from) if same_commit(from, &workspace.head) => false,
            Some(from) => self.host.new_work(&self.cwd, from, &workspace, &self.p.created)?,
            None => true,
        };
        let done = matches!(report, AuthorReport::Done { checks, .. } if *checks != LocalChecks::Failed);
        if done && own && (fresh || verdict::asks_for_pull_request(message)) {
            if let Some(off) = self.still_on() {
                self.settle(State::Working, None, off);
                return Ok(true);
            }
            self.p.stand_up();
            return Ok(false);
        }
        let note = if !workspace.dirty.is_empty() { "Changes are not committed yet. The pull request opens once they are and the agent says the work is done." }
            else if workspace.ahead_of_base == 0 { "Waiting for the first commit on this branch." }
            else if fresh { "The branch has new commits. The pull request opens when the agent says the work is done." }
            else { "The branch has commits from before. The pull request opens after the next one, or when you ask for it." };
        self.settle(State::Working, None, note);
        // It did new work and cannot know how to say so. Asked once: nobody may write here again.
        if untold && fresh && !self.p.reminded && !self.halted() {
            let author = self.p.author.clone();
            self.p.reminded = true;
            self.p.told.push(author.tab_id.clone());
            // Written first: the answer may come before this step ends.
            self.save()?;
            let brief = prompts::standby_brief_for_pipeline(&self.p, self.author.as_ref(), self.settings_error.is_some() || self.settings.require_person);
            self.host.send(&author, &brief)?;
        }
        Ok(true)
    }

    /// Whether a waiting run may go ahead, held to what the project and the
    /// session say now ([`hold_to_now`]). Why it may not, if so.
    fn still_on(&mut self) -> Option<&'static str> {
        if self.settings_error.is_some() { return Some("The project's Autopilot settings could not be read, so nothing is opened."); }
        if !self.settings.enabled { return Some("Autopilot is off for this project, so nothing is opened."); }
        // Asked for by name, it is held by what a person chose for this session and not by what is on by default.
        let author = self.author.as_ref()?;
        let on = if self.p.came_up_empty { author.auto_pr.on != Some(false) } else { super::auto_pr::launch(author, &self.settings).on };
        if !on { return Some("Auto PR is off here now, so nothing is opened."); }
        // Asked again: it may have started while this one waited.
        match carried_by_another(self.host, Some(&self.p.id), self.author.as_ref()?, &self.p.branch) {
            Ok(false) => {}
            Ok(true) => return Some("Another Autopilot run carries this branch, so nothing is opened here."),
            Err(_) => return Some("The other Autopilot runs could not be read, so nothing is opened."),
        }
        // Not written: going ahead would merge what the person has said not to.
        self.held_to_now().is_err().then_some("The run's switches could not be saved, so nothing is opened.")
    }

    /// [`hold_to_now`], for the run in hand.
    fn held_to_now(&mut self) -> Result<()> {
        if let Some(error) = &self.settings_error { bail!("The project's Autopilot settings could not be read: {error}"); }
        let Some(author) = &self.author else { return Ok(()) };
        // Switches are the store's: what is set on this copy alone would be gone with the next save.
        let held = hold_to_now(self.host, &self.p, author, &self.settings)?;
        (self.p.auto_merge, self.p.resolve_conflicts, self.p.trial) = (held.auto_merge, held.resolve_conflicts, held.trial);
        Ok(())
    }

    /// Ask a session once more for the block its reply lacked; a second
    /// reply without it is left to a person.
    fn remind(&mut self, role: Role, prompt: String, otherwise: StopReason) -> Result<()> {
        if self.p.reminded {
            self.needs_you(otherwise);
            return Ok(());
        }
        if self.halted() {
            return Ok(());
        }
        let to = match role {
            Role::Author => self.p.author.clone(),
            Role::Reviewer => self.p.reviewer.clone().context("the pipeline has no reviewer session")?,
            Role::Resolver => self.p.resolver.clone().context("the pipeline has no resolver")?,
        };
        self.doing = "Asking the session again";
        self.p.reminded = true;
        self.settle(State::Working, None, format!("Asked the {} session again for its report.", role.label()));
        // Written first: the answer may come before this step ends.
        self.save()?;
        self.host.send(&to, &prompt)?;
        self.record("reminder", format!("Asked the {} session again: {}", role.label(), otherwise.describe())).session_id = Some(to.session_id);
        Ok(())
    }

    // ---- a person answered the author ---------------------------------------

    /// A person answered an author the pipeline is stopped on, or another turn
    /// started in the author session before the merge stage: the pipeline is
    /// working again now, not when that turn ends (#725). At the merge stage
    /// (notably a failed check, whose answer authorizes pushing a CI fix), only
    /// a person's own message counts as an answer (`allow_person` is true and
    /// `asked_by_person` confirms it). Non-person turn starts (`allow_person`
    /// false) unconditionally refuse Stage::Merge and never record a person
    /// answer. Nothing else changes: the turn's end is still what decides, and
    /// if it settles nothing the stop is put back as it was.
    fn take_answer(&mut self, allow_person: bool) {
        // What CI fixing stopped on, a message to the author does not settle.
        if self.p.state != State::NeedsYou || self.fixing_stopped() || !answerable(&self.p) || !self.host.agent_busy(&self.p.author) {
            return;
        }
        let by_person = allow_person && self.host.asked_by_person(&self.p.author);
        if !by_person && self.p.stage == Stage::Merge {
            return;
        }
        let Some(reason) = self.p.reason.clone() else { return };
        self.author_works();
        let (note, kind, event) = if by_person {
            (ANSWERED, "answered", "A person answered the author session; its next report settles the pipeline.")
        } else {
            (AUTHOR_WORKING, "working", "The author session started another turn; its next report settles the pipeline.")
        };
        self.settle(State::Working, None, note);
        self.p.answered = Some(reason);
        let author = self.p.author.session_id.clone();
        self.record(kind, event).session_id = Some(author);
    }

    /// A message for `role` waits in its held queue, which nothing but a person
    /// empties. An author that was answered out of a stop goes back to it, so
    /// that sending the message answers it again: a fix for a failed check is
    /// pushed only for that answer.
    fn message_held(&mut self, role: Role, why: &str) {
        let detail = format!("{why}, so the message for it was held, not sent. Answer or clear that in the terminal, then {SEND_HELD}");
        match self.p.answered.clone().filter(|_| role == Role::Author) {
            Some(reason) => {
                let note = format!("{} {detail}", reason.describe());
                self.settle(State::NeedsYou, Some(reason), note);
            }
            None => self.needs_you(StopReason::SessionStopped { role: role.label().into(), detail }),
        }
    }

    /// What a moved branch leaves out: the author has a commit of its own that
    /// was never pushed, as a CI fix is when someone else pushes first.
    fn unpushed_note(&self, reason: &StopReason) -> Option<String> {
        let StopReason::HeadMoved { reviewed, head } = reason else { return None };
        let workspace = self.host.workspace(&self.cwd).ok()?;
        let own = workspace.branch.as_deref() == Some(self.p.branch.as_str()) && !same_commit(&workspace.head, reviewed) && !same_commit(&workspace.head, head);
        (own && self.host.unpushed(&self.cwd, &workspace.head)).then(|| format!("{} The author's fix {} is only in this session's checkout and was not pushed.", reason.describe(), short(&workspace.head)))
    }

    /// A prompt for the author: one on a ticket does not get the app's commands ([`crate::outside_work`]).
    fn to_the_author(&self, prompt: String) -> String {
        let on_a_ticket = self.p.ticket_run.is_some() || self.author.as_ref().and_then(|entry| entry.tab(&self.p.author.tab_id)).is_some_and(crate::outside_work::marked);
        if on_a_ticket { prompts::for_ticket(&prompt) } else { prompt }
    }

    /// Whether the author may still report on what it was sent, a person's
    /// answer, a CI fix or small findings: it is at work, or was not yet seen idle for as long
    /// as a report takes to come. The end of a turn is told beside the looks,
    /// on a thread of its own: a look in between would put the stop back, and
    /// the report would find nothing left to settle.
    fn answer_awaited(&self) -> bool { self.awaited_within(IDLE_MINUTES) }

    /// [`Self::answer_awaited`], for an author that may be idle for that many minutes.
    fn awaited_within(&self, minutes: i64) -> bool {
        if self.host.agent_busy(&self.p.author) || self.host.background_work(&self.p.author).is_some() {
            self.author_works();
            return true;
        }
        let now = self.host.now();
        // Each CI fix, the turn it is reminded in, and the one for small findings count from their own start.
        let turn = format!("{} {} {}", self.p.ci_fix.as_ref().and_then(|fix| fix.phase_since.as_deref()).unwrap_or_default(), self.p.reminded, self.p.mended_round);
        let mut idle = IDLE.lock().unwrap_or_else(|error| error.into_inner());
        let seen = idle.entry(self.p.id.clone()).or_insert_with(|| (turn.clone(), now));
        if seen.0 != turn { *seen = (turn, now); }
        let over = waited(&self.p, seen.1, now).num_minutes() >= minutes;
        if over { idle.remove(&self.p.id); }
        !over
    }

    /// The author was seen at work, or sent to it: idle counts from after it.
    fn author_works(&self) {
        IDLE.lock().unwrap_or_else(|error| error.into_inner()).remove(&self.p.id);
    }

    /// Whether a look leaves the run to the author for now, and only notices
    /// an end. On a CI fix it does so only while the author is at work: once
    /// that is idle, a push of somebody else's is to be seen at once, and
    /// `fix_failed_checks` waits for the report itself.
    fn look_waits(&self) -> bool {
        if !self.p.ci_fix.as_ref().is_some_and(|fix| fix.is(super::ci_fix::FIXING)) { return self.answer_awaited(); }
        let busy = self.host.agent_busy(&self.p.author) || self.host.background_work(&self.p.author).is_some();
        if busy { self.author_works(); }
        busy
    }

    /// The turn a person's answer started ended without settling anything
    /// (an author still not done with a pull request it could not open, a
    /// head the gate left as it was): stopped for the same reason again.
    fn answer_unsettled(&mut self) {
        if self.p.state != State::Working || self.author_waiting {
            return;
        }
        // Asked again for its report on a CI fix: its next turn settles it.
        if self.p.ci_fix.as_ref().is_some_and(|fix| fix.is(super::ci_fix::FIXING)) {
            return;
        }
        if let Some(reason) = self.p.answered.take() {
            self.needs_you(reason);
        }
    }

    // ---- the end, for the conversations that took part ----------------------

    /// How the pipeline ended, in a sentence for the record and the conversations.
    fn ending_why(&self, ending: Ending) -> String {
        let pr = self.p.pr.as_ref().map(|link| format!("Pull request #{}", link.number)).unwrap_or_else(|| "The pull request".into());
        match ending {
            Ending::Merged => match &self.p.merged {
                Some(merged) => format!("{pr} was merged at {}, so this pipeline is finished.", short(&merged.commit)),
                None => format!("{pr} was merged, so this pipeline is finished."),
            },
            Ending::Closed => format!("{pr} was closed without merging, so this pipeline is finished."),
            Ending::Stopped => "This pipeline was stopped.".into(),
            Ending::Answered => "The question was answered, so this pipeline is finished.".into(),
        }
    }

    /// Tell the conversations of a pipeline that ended in this step. `true`
    /// when there was an end to tell.
    fn release_if_ended(&mut self) -> bool {
        let Some(ending) = self.ended.take().filter(|ending| ending_of(&self.p) == Some(*ending)) else { return false };
        self.release(ending);
        true
    }

    /// Nothing a conversation of an ended pipeline does is pipeline work, and
    /// a background command or a watch it left behind can wake it for as long
    /// as it runs. An idle agent is stopped, with whatever it left running:
    /// a message would only be read once it woke. A reviewer or resolver
    /// still in a turn is told to wind down, and stopped when that turn ends
    /// ([`Step::late_reply`]); a resolver's unfinished merge is aborted then.
    /// One a person stopped part way through its merge is not told, and the
    /// checkout is theirs once it finishes; one that sits idle waiting on its
    /// own checks is stopped with them, and the checkout is theirs at once,
    /// its merge as it is. The author's conversation is a
    /// person's own again: it is stopped only if it sits idle, and never told
    /// anything, so a follow-up someone is having with it is not cut short. A
    /// stop leaves the author alone altogether: the work goes on, only
    /// without the pipeline.
    fn release(&mut self, ending: Ending) {
        let why = self.ending_why(ending);
        let author = (ending != Ending::Stopped).then(|| (Role::Author, self.p.author.clone()));
        let others = [self.p.reviewer.clone().map(|who| (Role::Reviewer, who)), self.p.resolver.clone().map(|who| (Role::Resolver, who))];
        let (mut stopped, mut told, mut finishing, mut left, mut failed) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let mut seen: Vec<SessionRef> = Vec::new();
        // A resolver found out of its turn still holding the checkout: the
        // end of that turn, which releases it, was never heard.
        let mut idle_resolution = None;
        for (role, who) in author.into_iter().chain(others.into_iter().flatten()) {
            if seen.contains(&who) || self.p.releasing.contains(&who) {
                continue;
            }
            seen.push(who.clone());
            let the = format!("the {}", role.label());
            match self.host.stop_agent(&who, &prompts::agent_released(&why)) {
                Ok(stop @ (AgentStop::Stopped | AgentStop::NotRunning)) => {
                    if stop == AgentStop::Stopped {
                        stopped.push(the);
                    }
                    if role != Role::Author {
                        self.host.mark_read(&who);
                    }
                    // One stopped here, waiting on its own checks (#753),
                    // has no turn left to end: after Stop too, the checkout
                    // is the person's now.
                    if role == Role::Resolver && (ending != Ending::Stopped || stop == AgentStop::Stopped) {
                        idle_resolution = self.p.resolution.take();
                    }
                }
                Ok(AgentStop::Busy) if role == Role::Author => left.push(the),
                Ok(AgentStop::Busy) => {
                    let resolving = role == Role::Resolver && self.p.resolution.is_some();
                    let notice = match (resolving, ending) {
                        // Left to finish its merge: the person who stopped the pipeline has the checkout after it.
                        (true, Ending::Stopped) => None,
                        // Its work can no longer land: it stops at once, and TerminalX undoes an unfinished merge.
                        (true, _) => Some(prompts::resolver_ended(&why)),
                        (false, _) => Some(prompts::pipeline_ended(&why)),
                    };
                    match notice.map(|notice| self.host.send(&who, &notice)) {
                        Some(Ok(())) => told.push(the),
                        Some(Err(error)) => {
                            log::warn!("issue pipeline {}: telling {the} the pipeline ended: {error:#}", self.p.id);
                            finishing.push(the);
                        }
                        None => finishing.push(the),
                    }
                    self.p.releasing.push(who);
                }
                Err(error) => failed.push(format!("{}'s agent could not be stopped: {error:#}", capitalized(&the))),
            }
        }
        let mut lines = Vec::new();
        match stopped.as_slice() {
            [] => {}
            [one] => lines.push(format!("Stopped {one}'s agent, which sat idle; its conversation can be resumed.")),
            many => lines.push(format!("Stopped the agents of {}, which sat idle; their conversations can be resumed.", list(many))),
        }
        if !told.is_empty() {
            lines.push(format!("Told {}, still in a turn, to stop what it started for the pipeline; its agent is stopped when that turn ends.", list(&told)));
        }
        if !finishing.is_empty() {
            lines.push(format!("{} is finishing a turn; its agent is stopped when it ends.", capitalized(&list(&finishing))));
        }
        if !left.is_empty() {
            lines.push(format!("Left {}'s agent running: it is in a turn.", list(&left)));
        }
        lines.extend(failed.into_iter().map(|line| format!("{}.", line.trim_end_matches('.'))));
        if !lines.is_empty() {
            self.record("participantsReleased", format!("{why} {}", lines.join(" ")));
        }
        if let Some(resolution) = idle_resolution {
            if ending == Ending::Stopped { self.p.interrupted_resolution = Some(resolution.clone()); }
            self.unfinished_merge(&resolution, ending != Ending::Stopped);
        }
    }

    /// A conversation's turn ended after its pipeline did. What it said is not
    /// used; one that was told of the end while in that turn now has its agent
    /// stopped. A resolver's turn being over releases the checkout it held,
    /// and a merge it left part way is undone, unless a person stopped the
    /// pipeline ([`Step::unfinished_merge`]).
    fn late_reply(&mut self, role: Role, who: &SessionRef, ending: Ending) -> Result<()> {
        let resolution = if role == Role::Resolver { self.p.resolution.take() } else { None };
        if ending == Ending::Stopped && resolution.is_some() { self.p.interrupted_resolution = resolution.clone(); }
        let after = after(ending);
        if self.p.releasing.contains(who) {
            let stopped = match self.host.stop_agent(who, &prompts::agent_released(&self.ending_why(ending))) {
                // A prompt is still waiting for it, most likely the notice
                // itself: the turn that takes it ends next. A resolver told
                // to stop keeps the checkout until then, so its merge is
                // undone with nobody at work in it.
                Ok(AgentStop::Busy) => {
                    if ending != Ending::Stopped {
                        self.p.resolution = resolution;
                    }
                    return Ok(());
                }
                Ok(AgentStop::Stopped) => {
                    if role != Role::Author {
                        self.host.mark_read(who);
                    }
                    " TerminalX stopped its agent.".to_string()
                }
                Ok(AgentStop::NotRunning) => {
                    if role != Role::Author {
                        self.host.mark_read(who);
                    }
                    String::new()
                }
                Err(error) => format!(" Its agent could not be stopped: {error:#}"),
            };
            self.p.releasing.retain(|releasing| releasing != who);
            self.record("lateReply", format!("The {} replied {after}; its reply was ignored.{stopped}", role.label())).session_id = Some(who.session_id.clone());
        } else if role != Role::Author {
            // The author's conversation is a person's own again once its pipeline ends.
            self.host.mark_read(who);
            let line = format!("The {} replied {after}; its reply was ignored.", role.label());
            if !self.p.events.last().is_some_and(|last| last.kind == "lateReply" && last.message == line) {
                self.record("lateReply", line).session_id = Some(who.session_id.clone());
            }
        }
        if let Some(resolution) = resolution {
            self.unfinished_merge(&resolution, ending != Ending::Stopped);
        }
        Ok(())
    }

    // ---- a reviewer whose checks are still running --------------------------

    /// The reviewer ended its turn to wait for checks it started. That is
    /// not a missing verdict, for [`REVIEW_CHECKS_MINUTES`]; after that it is
    /// asked once for its verdict on what it has, and a second miss is a person's.
    fn review_pending(&mut self, commit: &str, reason: Option<String>) -> Result<()> {
        let minutes = REVIEW_CHECKS_MINUTES;
        let ran_out = self.p.review_pending_since.as_deref().and_then(|since| self.seconds_since(since)).is_some_and(|waited| waited >= i64::from(minutes) * 60);
        if ran_out {
            return self.ask_for_overdue_verdict(commit);
        }
        // Not the missing block it may have been reminded of: the reminder is spent.
        self.p.reminded = false;
        if self.p.review_pending_since.is_none() {
            self.p.review_pending_since = Some(self.stamp());
            let what = reason.as_deref().map(|reason| format!(": {}", reason.trim_end_matches('.'))).unwrap_or_default();
            let reviewer = self.p.reviewer.as_ref().map(|reviewer| reviewer.session_id.clone());
            let event = self.record("reviewPending", format!("The reviewer is still running its checks on {}{what}. Its verdict is waited for up to {minutes} minutes.", short(commit)));
            event.commit = Some(commit.to_string());
            event.session_id = reviewer;
        }
        self.settle(State::Working, None, format!("The reviewer is running its checks on {}; its verdict is due within {minutes} minutes.", short(commit)));
        Ok(())
    }

    fn ask_for_overdue_verdict(&mut self, commit: &str) -> Result<()> {
        let minutes = REVIEW_CHECKS_MINUTES;
        let otherwise = StopReason::NoVerdict { detail: format!("Its checks were still running after {minutes} minutes, and it gave no verdict.") };
        self.remind(Role::Reviewer, prompts::reviewer_deadline(commit, minutes), otherwise)
    }

    /// From the poller: a reviewer that has said nothing since its checks'
    /// time ran out is asked for its verdict. One still at work is not
    /// interrupted; the turn it is in ends with its answer.
    fn look_at_overdue_review(&mut self) -> Result<()> {
        let reviewer = self.p.reviewer.clone().context("the pipeline has no reviewer session")?;
        if self.host.agent_busy(&reviewer) {
            return Ok(());
        }
        let commit = self.p.review_commit.clone().context("no review was asked for")?;
        // The poller only logs a step that fails, and nothing else would look
        // at this review again: a request that did not reach the reviewer is a person's.
        if let Err(error) = self.ask_for_overdue_verdict(&commit) {
            self.needs_you(StopReason::Failed { step: self.doing.to_string(), message: format!("{error:#}") });
        }
        Ok(())
    }

    fn reviewer_turn(&mut self, message: &str) -> Result<()> {
        if self.p.stage != Stage::Review || self.p.state != State::Working {
            return Ok(());
        }
        let commit = self.p.review_commit.clone().context("no review was asked for")?;
        let no_verdict = |problem: String| (prompts::reviewer_reminder(&commit, &problem), StopReason::NoVerdict { detail: capitalized(&problem) });
        let read = verdict::review(message, self.p.round, &self.stamp());
        let unusable = match &read {
            Err(ReviewError::Pending(reason)) => return self.review_pending(&commit, reason.clone()),
            Err(ReviewError::Missing) => Some(no_verdict("its reply did not end with the review block.".into())),
            Err(ReviewError::Unreadable(why)) => Some(no_verdict(format!("{why}."))),
            Ok(verdict) if !same_commit(&verdict.commit, &commit) => Some(no_verdict(format!("its verdict is for commit {} and the pull request is at {}.", verdict.commit, short(&commit)))),
            Ok(verdict) if !self.p.security_areas.is_empty() && verdict.security_pass == SecurityPass::NotNeeded => Some((
                prompts::reviewer_reminder(&commit, &format!("the change touches {} and it reports no security pass.", list(&self.p.security_areas))),
                StopReason::SecurityPassMissing { areas: self.p.security_areas.clone() },
            )),
            Ok(_) => None,
        };
        if let Some((prompt, otherwise)) = unusable {
            return self.remind(Role::Reviewer, prompt, otherwise);
        }
        let mut verdict = read.expect("an unreadable verdict returned above");

        // A verdict is about the commit the checkout was at. If the reviewer
        // moved it, or left edits behind, the next push would carry its work
        // out under the author's name.
        self.doing = "Reading the workspace";
        let workspace = self.host.workspace(&self.cwd)?;
        if !same_commit(&workspace.head, &commit) {
            return self.moved_during_review(&commit, &workspace);
        }
        if !workspace.dirty.is_empty() {
            self.needs_you(StopReason::ReviewerChangedWorkspace { detail: format!("it left uncommitted changes in {}.", list(&workspace.dirty)) });
            return Ok(());
        }

        verdict.commit = commit.clone();
        // A light check of merges of the base (#947) answers for what the
        // merges did; the findings still open from the review it carries
        // forward stay open beside its own.
        if let Some(checked) = self.p.merge_check.take() {
            if let Some(previous) = self.p.verdict.clone().filter(|previous| same_commit(&previous.commit, &checked)) {
                let mut findings = previous.findings.clone();
                findings.append(&mut verdict.findings);
                verdict.findings = findings;
                verdict.round = previous.round;
                verdict.carried_from = Some(previous.carried_from.unwrap_or(previous.commit));
            }
        }
        let blocker = gate::verdict_blocker(&verdict);
        let reviewer = self.p.reviewer.as_ref().map(|reviewer| reviewer.session_id.clone());
        let outcome = verdict_line(&verdict, self.p.max_rounds);
        let event = self.record("verdict", outcome);
        event.commit = Some(commit.clone());
        event.session_id = reviewer;
        self.p.reminded = false;
        self.p.review_pending_since = None;
        self.p.moved_reviews = 0;
        self.p.verdict = Some(verdict.clone());
        self.save()?;

        if let Some(link) = self.p.pr.clone() {
            match self.host.comment(&self.cwd, link.number, &verdict::review_comment(&verdict, self.p.max_rounds, blocker.is_none())) {
                Ok(url) => self.record("findingsPosted", "Posted the review on the pull request.").url = Some(if url.is_empty() { link.url } else { url }),
                Err(error) => {
                    self.record("note", format!("The review could not be posted on the pull request: {error:#}"));
                }
            }
        }

        match blocker {
            None if self.mends_small(&verdict) => self.send_small_findings(&verdict),
            None => {
                // The review is done whatever GitHub answers next: a look at
                // the pull request that fails is retried from the merge stage,
                // not by reviewing again.
                self.enter(Stage::Merge, "Checking the pull request.");
                self.evaluate(Merger::Pipeline)
            }
            Some(_) if self.p.round < self.p.max_rounds => self.send_findings(&verdict),
            Some(_) => {
                let blocking: Vec<_> = verdict.blocking().collect();
                self.needs_you(StopReason::RoundLimit { rounds: self.p.round, count: blocking.len(), worst: blocking.iter().map(|finding| finding.severity).max() });
                Ok(())
            }
        }
    }

    // ---- the branch moved during a review (#1018) ---------------------------

    /// The pull request as GitHub shows it once it has caught up with `head`,
    /// or as it last showed it when it does not within a few reads.
    fn pull_request_at(&mut self, head: &str) -> Result<PrSnapshot> {
        let link = self.p.pr.clone().context("There is no pull request to review.")?;
        self.doing = "Reading the pull request";
        let mut pr = self.host.pull_request(&self.cwd, link.number)?;
        let mut tries = 0;
        while pr.state == "OPEN" && !same_commit(head, &pr.head_sha) && tries < HEAD_CATCH_UP_TRIES {
            self.host.pause();
            pr = self.host.pull_request(&self.cwd, link.number)?;
            tries += 1;
        }
        Ok(pr)
    }

    /// The reviewer's verdict is for `reviewed`, and the checkout moved on
    /// while it read it, so the verdict does not count. A head someone pushed
    /// to the pull request is reviewed again in the same round: at once the
    /// first time, and once the branch has held still after that. A commit
    /// that is only in this checkout was made by a hand the pipeline cannot
    /// name, the reviewer's own perhaps, and the next push would carry it out
    /// under the author's name: that one is a person's, as are reviews that
    /// keep being overtaken.
    fn moved_during_review(&mut self, reviewed: &str, workspace: &Workspace) -> Result<()> {
        let moved = format!("the checkout is at {} and the commit it reviewed is {}.", short(&workspace.head), short(reviewed));
        if !workspace.dirty.is_empty() {
            self.needs_you(StopReason::ReviewerChangedWorkspace { detail: format!("{} It also has uncommitted changes in {}.", moved.trim_end_matches('.'), list(&workspace.dirty)) });
            return Ok(());
        }
        let pr = self.pull_request_at(&workspace.head)?;
        if pr.state != "OPEN" {
            return self.evaluate_snapshot(pr, Merger::Pipeline);
        }
        if !same_commit(&pr.head_sha, &workspace.head) {
            self.needs_you(StopReason::ReviewerChangedWorkspace { detail: format!("{} That commit is not on the pull request (at {}), so it was made in this checkout.", moved.trim_end_matches('.'), short(&pr.head_sha)) });
            return Ok(());
        }
        if !self.author_at_work_during_review() {
            self.needs_you(StopReason::ReviewerChangedWorkspace { detail: self.unattributed(&workspace.head, reviewed) });
            return Ok(());
        }
        if self.p.moved_reviews >= MOVED_REVIEW_TRIES {
            let reviews = self.p.moved_reviews + 1;
            self.needs_you(StopReason::ReviewerChangedWorkspace {
                detail: format!("the branch moved during {reviews} reviews in a row, most recently from {} to {}. Review it again once it holds still.", short(reviewed), short(&workspace.head)),
            });
            return Ok(());
        }
        self.p.moved_reviews += 1;
        self.p.review_pending_since = None;
        self.p.reminded = false;
        let now = self.stamp();
        self.p.head_wait = Some(HeadWait { reviewed: reviewed.to_string(), head: workspace.head.clone(), still_since: now.clone(), since: now });
        // The first time it is read again at once; a branch that moves again
        // is waited on until it holds still.
        self.look_at_moved_head(self.p.moved_reviews == 1)
    }

    /// Whether the author's conversation was at work since the overtaken
    /// review was asked for: in a turn now, or with a turn that ended since.
    /// The reviewer shares the checkout and its push rights, so a head on the
    /// pull request is not proof the author moved it; a reviewer that pushed
    /// its own change must not have it reviewed as the author's work.
    fn author_at_work_during_review(&self) -> bool {
        if self.host.agent_busy(&self.p.author) {
            return true;
        }
        let Some(asked) = self.p.review_requested_at.as_deref().and_then(|at| DateTime::parse_from_rfc3339(at).ok()) else { return false };
        self.host.last_reply(&self.p.author).is_some_and(|(ended, _)| ended >= asked.with_timezone(&Utc))
    }

    fn unattributed(&self, head: &str, reviewed: &str) -> String {
        format!(
            "the branch moved to {} during the review of {}, and the author session was not at work meanwhile, so it cannot be told from a change the reviewer pushed itself.",
            short(head),
            short(reviewed),
        )
    }

    /// From a set-aside review, and then from the poller: review the new head
    /// once the branch has held still for [`HEAD_STILL_MINUTES`], or `at_once`.
    fn look_at_moved_head(&mut self, at_once: bool) -> Result<()> {
        let Some(mut wait) = self.p.head_wait.clone() else { return Ok(()) };
        self.doing = "Reading the workspace";
        let workspace = self.host.workspace(&self.cwd)?;
        if workspace.branch.as_deref() != Some(self.p.branch.as_str()) {
            self.needs_you(StopReason::WorkspaceMoved { expected: self.p.branch.clone(), found: workspace.branch.clone().unwrap_or_else(|| super::gate::NO_BRANCH.into()) });
            return Ok(());
        }
        if !same_commit(&workspace.head, &wait.head) {
            wait.head = workspace.head.clone();
            wait.still_since = self.stamp();
        }
        self.p.head_wait = Some(wait.clone());
        let still = self.seconds_since(&wait.still_since).unwrap_or(0) >= HEAD_STILL_MINUTES * 60;
        if workspace.dirty.is_empty() && (at_once || still) {
            let pr = self.pull_request_at(&workspace.head)?;
            if pr.state != "OPEN" {
                return self.evaluate_snapshot(pr, Merger::Pipeline);
            }
            if same_commit(&pr.head_sha, &workspace.head) {
                if !self.author_at_work_during_review() {
                    self.needs_you(StopReason::ReviewerChangedWorkspace { detail: self.unattributed(&workspace.head, &wait.reviewed) });
                    return Ok(());
                }
                return self.request_review_again();
            }
            if still {
                self.needs_you(StopReason::ReviewerChangedWorkspace {
                    detail: format!("the checkout is at {}, which is not on the pull request (at {}), and the commit it reviewed is {}.", short(&workspace.head), short(&pr.head_sha), short(&wait.reviewed)),
                });
                return Ok(());
            }
        }
        if self.seconds_since(&wait.since).unwrap_or(0) >= HEAD_WAIT_MINUTES * 60 {
            self.needs_you(StopReason::ReviewerChangedWorkspace {
                detail: format!("the branch moved from {} during the review and did not hold still for {HEAD_STILL_MINUTES} minutes within {HEAD_WAIT_MINUTES}; it is at {}.", short(&wait.reviewed), short(&workspace.head)),
            });
            return Ok(());
        }
        self.settle(
            State::Waiting,
            None,
            format!("The branch moved from {} to {} during the review, so its verdict does not count. {} is reviewed again once the branch has held still for {HEAD_STILL_MINUTES} minutes.", short(&wait.reviewed), short(&wait.head), short(&wait.head)),
        );
        Ok(())
    }

    /// Detect early, but reserve the checkout only at a quiet turn boundary.
    fn watch_conflicts(&mut self) -> Result<bool> {
        if self.p.stage == Stage::Resolve {
            // A pull request merged or closed while the resolver works ends
            // the pipeline, and `release` tells the resolver to stop at once.
            if self.p.pr.is_some() { self.notice_outcome()?; }
            return Ok(true);
        }
        // Nobody has said that there is work to carry: the branch is the person's.
        if self.p.standby { return Ok(false); }
        let enabled = store::get(&self.p.id)?.resolve_conflicts;
        if !enabled || self.p.stopped || self.p.state == State::Merged || self.settings_error.is_some() { return Ok(false); }
        // A merge that was refused may have met a conflict nobody saw before.
        if self.p.state == State::NeedsYou && !matches!(self.p.reason, Some(StopReason::Conflicts | StopReason::Behind | StopReason::MergeRefused { .. })) { return Ok(false); }
        let workspace = self.host.workspace(&self.cwd)?;
        if workspace.branch.as_deref() != Some(self.p.branch.as_str()) || workspace.ahead_of_base == 0 { return Ok(false); }
        // `required`: whether a merge of the base is due whatever git finds here.
        let (base, required, remote) = if let Some(link) = &self.p.pr {
            let pr = self.host.pull_request(&self.cwd, link.number)?;
            if pr.state != "OPEN" { self.notice_outcome()?; return Ok(true); }
            let conflict = pr.mergeable == "CONFLICTING" || pr.merge_state == "DIRTY";
            let behind = pr.merge_state == "BEHIND";
            if !conflict && !behind { return Ok(false); }
            // GitHub's conflict is the one the gate stops on, so it is the one
            // resolved, even where git merges cleanly here. With criss-crossed
            // history (two merge bases) git merges the bases first and GitHub
            // does not. Merging the base in leaves one merge base, and GitHub
            // then agrees.
            (pr.base.clone(), true, Some(pr))
        } else {
            let Some(base) = workspace.default_branch else { return Ok(false) };
            (base, false, None)
        };
        // Checking active turns before fetching avoids needless work, but the
        // reservation repeats this under the same lock as prompt admission.
        if !self.host.workspace_idle(&self.p, &self.cwd)? {
            return Ok(false);
        }
        if !workspace.dirty.is_empty() {
            self.needs_you(StopReason::UncommittedChanges { files: workspace.dirty });
            return Ok(true);
        }
        let Some(resolution) = self.host.resolution_needed(&self.cwd, &self.p.branch, &base, required, remote.as_ref())? else { return Ok(false) };
        if remote.as_ref().is_some_and(|pr| !same_commit(&pr.head_sha, &resolution.head)) {
            self.needs_you(StopReason::HeadMoved { reviewed: resolution.head, head: remote.unwrap().head_sha });
            return Ok(true);
        }
        self.start_resolution(resolution)
    }

    /// Reserve the checkout for `resolution` and hand it to the conflict
    /// resolver. `Ok(false)`, with nothing reserved, when a conversation
    /// became active in the checkout, the checkout moved, the switch was
    /// turned off or the pipeline was stopped meanwhile.
    fn start_resolution(&mut self, resolution: super::Resolution) -> Result<bool> {
        self.start_resolution_with(resolution, false)
    }

    fn start_resolution_with(&mut self, mut resolution: super::Resolution, restart: bool) -> Result<bool> {
        let base = resolution.base.clone();
        if !restart && self.p.resolutions >= self.settings.max_resolutions {
            self.needs_you(StopReason::Failed { step: "Resolving conflicts".into(), message: format!("The limit of {} resolutions has been reached. Review this branch manually.", self.settings.max_resolutions) });
            return Ok(true);
        }
        let author = self.author.clone().context("The author session is gone")?;
        let resolver = match self.p.resolver.clone() {
            Some(resolver) if self.host.session(&resolver.session_id).is_ok_and(|session| session.tab(&resolver.tab_id).is_some()) => resolver,
            _ => self.host.open_resolver(&self.p, &author)?,
        };
        if let Some(ResolverEnd { detail, .. }) = self.host.resolver_failure(&resolver)? { bail!("{detail} Restart the resolver after signing in or fixing its recovery."); }
        if resolver == self.p.author || self.p.reviewer.as_ref() == Some(&resolver) { bail!("The conflict resolver must be independent of the author and reviewer"); }
        let continuing;
        {
            let _admission = super::admission::lock();
            if !self.host.workspace_idle(&self.p, &self.cwd)? || self.halted() || (!restart && !store::get(&self.p.id)?.resolve_conflicts) { return Ok(false); }
            // A fresh resolver can continue the exact pinned merge without
            // aborting it or discarding edits made after recovery released it.
            let workspace = self.host.workspace(&self.cwd)?;
            continuing = restart && workspace.branch.as_deref() == Some(self.p.branch.as_str())
                && same_commit(&workspace.head, &resolution.head)
                && matches!(workspace.merging.as_slice(), [base] if same_commit(base, &resolution.base_commit));
            let current = if continuing { workspace } else {
                let Some(current) = self.clean_workspace()? else { return Ok(true) };
                current
            };
            if !same_commit(&current.head, &resolution.head) { return Ok(false); }
            resolution.return_stage = if self.p.stage == Stage::Resolve { Stage::Work } else { self.p.stage };
            self.p.resolver = Some(resolver.clone());
            self.p.interrupted_resolution = None;
            self.p.preserve_resolution_edits = continuing;
            self.p.resolution = Some(resolution.clone());
            if !restart { self.p.resolutions += 1; }
            self.enter(Stage::Resolve, format!("Resolving conflicts with {base}."));
            self.save()?;
        }
        self.doing = "Starting the conflict resolver";
        let prompt = if continuing { prompts::continue_resolution(&resolution) } else { prompts::resolve(&resolution) };
        if let Err(error) = self.host.send(&resolver, &prompt) {
            self.p.interrupted_resolution = self.p.resolution.take();
            self.needs_you(StopReason::Failed { step: self.doing.into(), message: format!("{error:#}") });
            self.save()?;
            return Ok(true);
        }
        self.record("resolutionRequested", format!("Resolution {} with {base} at {}.", self.p.resolutions, short(&resolution.base_commit))).commit = Some(resolution.head);
        Ok(true)
    }

    fn reconcile_resolver(&mut self) -> Result<()> {
        let Some(who) = self.p.resolver.clone().filter(|_| self.p.resolution.is_some()) else { return Ok(()) };
        let Some(ResolverEnd { detail, merge_kept }) = self.host.resolver_failure(&who)? else { return Ok(()) };
        let _releasing = super::admission::fence(super::admission::Kind::Refuse("The conflict resolver is releasing this checkout. Retry in a moment."),
            [super::admission::Scope::Tab(who.session_id.clone(), who.tab_id.clone())]);
        if let Err(error) = self.host.stop_resolver(&who) {
            let detail = format!("{detail} Its process exit could not be confirmed: {error:#}. The checkout remains reserved.");
            if ending_of(&self.p).is_none() && !self.p.stopped {
                self.needs_you(StopReason::SessionStopped { role: Role::Resolver.label().into(), detail: detail.clone() });
            } else { self.record("note", &detail); }
            self.save()?;
            return Err(error.context(detail));
        }
        self.p.interrupted_resolution = self.p.resolution.take();
        self.p.releasing.retain(|old| old != &who);
        if ending_of(&self.p).is_none() && !self.p.stopped {
            self.needs_you(StopReason::SessionStopped { role: Role::Resolver.label().into(), detail });
        }
        // Kept, it waits for the same resolver, or for a person who looks at it.
        if let Some(resolution) = self.p.interrupted_resolution.clone().filter(|_| !merge_kept) {
            self.unfinished_merge(&resolution, true);
        }
        self.save()?;
        Ok(())
    }

    fn require_resolver_identity(&self) -> Result<()> {
        if self.p.resolution.is_some() && self.p.resolver.is_none() {
            bail!("The checkout remains reserved because the old resolver identity is missing and its process exit cannot be confirmed.");
        }
        Ok(())
    }

    fn restart_resolution(&mut self, person: bool) -> Result<()> {
        if !person && (self.p.round >= self.p.max_rounds || self.p.resolutions >= self.settings.max_resolutions) {
            bail!("The automation limit has been reached. A person must authorize another resolution and review.");
        }
        self.require_resolver_identity()?;
        if let Some(old) = self.p.resolver.clone() {
            self.host.close_resolver(&old)?;
            self.p.releasing.retain(|who| who != &old);
        }
        // An explicit restart includes the independent review of its result,
        // even if the interrupted attempt used the last automatic round.
        if person { self.p.max_rounds = self.p.max_rounds.max(self.p.round.saturating_add(1)); }
        else { self.p.resolutions += 1; }
        let previous = self.p.resolution.take().or(self.p.interrupted_resolution.clone());
        self.p.interrupted_resolution = previous.clone();
        self.p.resolver = None;
        self.needs_you(StopReason::SessionStopped { role: Role::Resolver.label().into(), detail: "Restarting the conflict resolver. Inspect any unfinished merge before continuing.".into() });
        self.save()?;
        if let Some(resolution) = previous {
            let workspace = self.host.workspace(&self.cwd)?;
            if !workspace.merging.is_empty() {
                if workspace.branch.as_deref() != Some(self.p.branch.as_str())
                    || !same_commit(&workspace.head, &resolution.head)
                    || !matches!(workspace.merging.as_slice(), [base] if same_commit(base, &resolution.base_commit)) {
                    bail!("The unfinished merge no longer matches the interrupted resolution. Inspect it before restarting; its changes have been preserved.");
                }
                if !self.start_resolution_with(resolution, true)? {
                    bail!("The checkout is in use; restart once it is quiet.");
                }
                return Ok(());
            }
        }
        self.record("resolutionRestarted", "Restart requested; the next resolver uses a fresh conversation and current sign-in.");
        if self.p.pr.is_some() { self.leave_resolution_with(true) } else {
            let Some(workspace) = self.clean_workspace()? else { return Ok(()) };
            let base = workspace.default_branch.context("The checkout has no base branch")?;
            if let Some(resolution) = self.host.resolution_needed(&self.cwd, &self.p.branch, &base, false, None)? {
                if !self.start_resolution_with(resolution, true)? { bail!("The checkout is in use; restart once it is quiet."); }
            } else { self.open_pull_request()?; }
            Ok(())
        }
    }

    fn resolver_turn(&mut self, message: &str) -> Result<()> {
        if self.p.stage != Stage::Resolve { return Ok(()); }
        let Some(resolution) = self.p.resolution.clone() else { return Ok(()) };
        let at_work = self.resolver_at_work(message);
        if matches!(at_work, Ok(true)) {
            return Ok(());
        }
        // The resolver has ended: release admission even if verification fails.
        self.p.resolution = None;
        let pushed = match at_work.and_then(|_| self.take_resolution(&resolution, message)) {
            Ok(pushed) => pushed,
            // As `run` would, but before the unfinished merge is looked at, so the record reads in order.
            Err(error) => {
                self.needs_you(StopReason::Failed { step: self.doing.to_string(), message: format!("{error:#}") });
                false
            }
        };
        if !pushed {
            self.p.interrupted_resolution = Some(resolution.clone());
            self.unfinished_merge(&resolution, true);
        }
        Ok(())
    }

    /// Whether a resolver whose turn ended without its report is still at
    /// work on it, so that turn is not its report (#753). One that left work
    /// running, its own checks most often, reports from the turn that work
    /// wakes, and is waited for up to [`RESOLVE_CHECKS_MINUTES`]; one with
    /// nothing running is asked once for its report, as the author and the
    /// reviewer are. Its turn is over for good, and judged, once that was
    /// asked, or when the pipeline was stopped.
    fn resolver_at_work(&mut self, message: &str) -> Result<bool> {
        if !matches!(verdict::author_report(message), AuthorReport::Missing | AuthorReport::Pending { .. }) {
            return Ok(false);
        }
        let (_, stopped) = self.switches();
        if stopped {
            return Ok(false);
        }
        let resolver = self.p.resolver.clone().context("the pipeline has no resolver")?;
        let waited = self.p.resolution.as_ref().and_then(|resolution| resolution.waiting_since.clone()).and_then(|since| self.seconds_since(&since));
        let overdue = waited.is_some_and(|waited| waited >= i64::from(RESOLVE_CHECKS_MINUTES) * 60);
        if !overdue {
            if let Some(what) = self.host.background_work(&resolver) {
                self.resolution_pending(&resolver, &what);
                return Ok(true);
            }
        }
        if self.p.reminded {
            return Ok(false);
        }
        let prompt = if overdue { prompts::resolver_deadline(RESOLVE_CHECKS_MINUTES) } else { prompts::resolver_reminder() };
        self.ask_resolver_again(&resolver, &prompt)?;
        Ok(true)
    }

    /// The resolver ended its turn waiting on `what`, work it left running:
    /// the checkout stays reserved for it, and the turn that work wakes is
    /// the one listened to.
    fn resolution_pending(&mut self, resolver: &SessionRef, what: &str) {
        let minutes = RESOLVE_CHECKS_MINUTES;
        let at = self.stamp();
        let Some(resolution) = self.p.resolution.as_mut() else { return };
        // Not the missing block it may have been reminded of: the reminder is spent.
        self.p.reminded = false;
        if resolution.waiting_since.is_none() {
            resolution.waiting_since = Some(at);
            self.record("resolutionPending", format!("The conflict resolver ended its turn waiting on {what}. Its report is waited for up to {minutes} minutes.")).session_id = Some(resolver.session_id.clone());
        }
        self.settle(State::Working, None, format!("The conflict resolver is waiting on {what}; its report is due within {minutes} minutes."));
    }

    /// Ask the resolver once for the report its turn ended without. Written
    /// before the prompt goes out, with the checkout still reserved: the
    /// answer may come before this step ends.
    fn ask_resolver_again(&mut self, resolver: &SessionRef, prompt: &str) -> Result<()> {
        self.doing = "Asking the session again";
        self.p.reminded = true;
        self.settle(State::Working, None, "Asked the conflict resolver session again for its report.");
        self.save()?;
        self.host.send(resolver, prompt)?;
        let waited = self.p.resolution.as_ref().is_some_and(|resolution| resolution.waiting_since.is_some());
        let why = if waited { format!("it has waited {RESOLVE_CHECKS_MINUTES} minutes on work it started, and gave no report.") } else { "it ended its turn without a status block, with nothing it started still running.".into() };
        self.record("reminder", format!("Asked the conflict resolver session again: {why}")).session_id = Some(resolver.session_id.clone());
        Ok(())
    }

    /// From the poller: a resolver that has waited on its own work for as
    /// long as it is given, and has said nothing since, is asked for its
    /// report. One at work is not interrupted; the turn it is in ends with
    /// its report.
    fn look_at_overdue_resolution(&mut self) -> Result<()> {
        let resolver = self.p.resolver.clone().context("the pipeline has no resolver")?;
        let Some(resolution) = self.p.resolution.clone() else { return Ok(()) };
        if self.host.agent_busy(&resolver) || self.halted() {
            return Ok(());
        }
        if let Err(error) = self.ask_resolver_again(&resolver, &prompts::resolver_deadline(RESOLVE_CHECKS_MINUTES)) {
            // Nothing else would look at this resolution again: a request
            // that did not reach the resolver releases the checkout to a person.
            self.p.resolution = None;
            self.needs_you(StopReason::Failed { step: self.doing.to_string(), message: format!("{error:#}") });
            self.unfinished_merge(&resolution, true);
        }
        Ok(())
    }

    /// The resolver's report, and its merge verified, pushed and sent for
    /// review if it says it is done. `Ok(true)` once the merge is pushed.
    fn take_resolution(&mut self, resolution: &super::Resolution, message: &str) -> Result<bool> {
        let failed = |message: String| StopReason::Failed { step: "Resolving conflicts".into(), message };
        match verdict::author_report(message) {
            AuthorReport::Done { checks: LocalChecks::Passed | LocalChecks::None, .. } => {}
            AuthorReport::Done { checks: LocalChecks::Failed, .. } => { self.needs_you(StopReason::LocalChecksFailed); return Ok(false); }
            AuthorReport::Pending { reason } => { self.needs_you(failed(reason.unwrap_or_else(|| "The resolver reported pending without finishing the merge.".into()))); return Ok(false); }
            AuthorReport::NotDone { reason } | AuthorReport::NotReproducible { reason } => { self.needs_you(failed(reason.unwrap_or_else(|| "The resolver could not complete the merge.".into()))); return Ok(false); }
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) => { self.needs_you(failed("The resolver ended without a status block.".into())); return Ok(false); }
        }
        self.doing = "Verifying conflict resolution";
        if !self.host.workspace_idle(&self.p, &self.cwd)? { bail!("Another conversation became active during resolution. Nothing was pushed."); }
        // Not "uncommitted changes": most of those files would be the base's own.
        if !self.host.workspace(&self.cwd)?.merging.is_empty() {
            self.needs_you(failed("The resolver reported its merge done without committing it.".into()));
            return Ok(false);
        }
        let Some(workspace) = self.clean_workspace()? else { return Ok(false) };
        self.host.verify_resolution(&self.cwd, resolution, &workspace.head, &self.p.branch)?;
        if self.may_not_push()? { return Ok(false); }
        self.doing = "Pushing conflict resolution";
        self.host.push_resolution(&self.cwd, resolution, &self.p.branch, &workspace.head)?;
        self.record("resolved", format!("Resolved conflicts with {}; requesting review of the new head.", resolution.base)).commit = Some(workspace.head);
        // Keep the previous verdict and findings until a fresh independent
        // review explicitly replaces them. They never authorize the new head.
        if self.p.pr.is_some() { self.request_review(false)?; }
        else { self.enter(resolution.return_stage, "Base updated. Waiting for the author to finish the work."); }
        Ok(true)
    }

    /// A conflict resolver's turn is over with nothing pushed. A merge it
    /// left part way would leave every file the base brought in looking like
    /// the branch's own uncommitted work, so the pipeline undoes the one merge
    /// it asked for (`git merge --abort`): HEAD still at the original head,
    /// and the pinned base all that is being merged. With `abort` false (a
    /// person interrupted the resolver), or once a person stopped the
    /// pipeline, the merge is left as it is for them to look at; so is one
    /// the pipeline did not ask for, or one another conversation is working
    /// beside. Every outcome but "no merge" is a line in the record.
    fn unfinished_merge(&mut self, resolution: &super::Resolution, abort: bool) {
        let workspace = match self.host.workspace(&self.cwd) {
            Ok(workspace) => workspace,
            Err(error) => {
                self.record("note", format!("Whether the conflict resolver left a merge unfinished could not be read: {error:#}"));
                return;
            }
        };
        if workspace.merging.is_empty() {
            return;
        }
        let base = format!("{} at {}", resolution.base, short(&resolution.base_commit));
        let ours = same_commit(&workspace.head, &resolution.head) && matches!(workspace.merging.as_slice(), [only] if same_commit(only, &resolution.base_commit));
        if !ours {
            let merging: Vec<String> = workspace.merging.iter().map(|commit| short(commit).to_string()).collect();
            self.record("mergeLeft", format!("The checkout is at {} merging {}, which is not the merge of {base} the pipeline asked for. It is left as it is.", short(&workspace.head), list(&merging)));
            return;
        }
        let (_, stopped) = self.switches();
        if !abort || stopped || self.p.preserve_resolution_edits {
            self.record("mergeLeft", format!("The conflict resolver's merge of {base} is unfinished. It is left as it is for you to inspect: commit or abort it from the Changes panel."));
            return;
        }
        // Its own checks may still be running on the merge (#753).
        if let Some(what) = self.p.resolver.as_ref().and_then(|resolver| self.host.background_work(resolver)) {
            self.record("mergeLeft", format!("The conflict resolver's merge of {base} is unfinished, and the resolver is still waiting on {what}. It is left as it is."));
            return;
        }
        // The same lock as prompt admission: nobody starts a turn here while the merge is undone.
        let _admission = super::admission::lock();
        match self.host.workspace_idle(&self.p, &self.cwd) {
            Ok(true) => {}
            Ok(false) => {
                self.record("mergeLeft", format!("The conflict resolver's merge of {base} is unfinished, and another conversation is at work in the checkout. It is left as it is."));
                return;
            }
            Err(error) => {
                self.record("mergeLeft", format!("The conflict resolver's merge of {base} is unfinished, and whether the checkout is in use could not be read: {error:#}. It is left as it is."));
                return;
            }
        }
        match self.host.abort_merge(&self.cwd, &resolution.head, &resolution.base_commit) {
            Ok(()) => {
                let aborted = format!("Aborted the conflict resolver's unfinished merge of {base}; the checkout is back at {}.", short(&resolution.head));
                self.record("mergeAborted", aborted).commit = Some(resolution.head.clone());
            }
            Err(error) => {
                self.record("mergeLeft", format!("The conflict resolver's unfinished merge of {base} could not be aborted, so it is left as it is: {error:#}"));
            }
        }
    }

    // ---- the stages ------------------------------------------------------

    fn open_pull_request(&mut self) -> Result<()> {
        self.enter(Stage::PullRequest, "Opening the pull request.");
        // Said before the push, which can take a while: until it is, the issue looks as if nobody were on it.
        self.save()?;
        let Some(workspace) = self.clean_workspace()? else {
            return Ok(());
        };
        if workspace.ahead_of_base == 0 {
            self.needs_you(StopReason::NothingToReview);
            return Ok(());
        }
        let branch = workspace.branch.context("The workspace is not on a branch.")?;
        if self.halted() {
            return Ok(());
        }
        self.doing = "Opening the pull request";
        // Looked for before the push: the branch may be another run's to push.
        let found = self.ask_github(|step| step.host.open_pull_request(&step.cwd, &branch))?;
        let lock = found.as_ref().map(|pr| pull_request_lock(&pr.url));
        let _taking = lock.as_ref().map(|lock| lock.lock().unwrap_or_else(|error| error.into_inner()));
        if let Some(pr) = found.as_ref().filter(|pr| self.p.pr.as_ref().is_none_or(|own| pull_request_key(&own.url) != pull_request_key(&pr.url))) {
            refuse_taken(self.host, &pr.url, Some(&self.p.id)).context("Nothing was pushed")?;
        }
        if self.may_not_push()? { return Ok(()); }
        self.doing = PUSHING_BRANCH;
        self.host.push(&self.cwd)?;
        self.doing = "Opening the pull request";
        let issue = self.p.issue.clone();
        let pr = match found {
            Some(existing) => {
                // Opened by the session, or by an earlier try: it still has to
                // link the issue so that merging closes it.
                if let Some(issue) = issue.as_ref().filter(|issue| !prompts::links_issue(&existing.body, issue)) {
                    let body = format!("{}\n\n{}", existing.body.trim_end(), prompts::closing_line(issue));
                    if let Err(error) = self.host.edit_pull_request_body(&self.cwd, existing.number, body.trim_start()) {
                        self.record("note", format!("Pull request #{} could not be linked to {}: {error:#}", existing.number, issue.identifier));
                    }
                }
                self.record("pullRequest", format!("Using pull request #{}, already open for this branch.", existing.number)).url = Some(existing.url.clone());
                existing
            }
            None => {
                let title = issue.as_ref().map(|issue| issue.title.as_str()).or_else(|| self.author.as_ref().map(|author| author.title.as_str())).unwrap_or(&self.p.branch);
                let (mut title, mut body) = (title.to_string(), prompts::session_pull_request_body(issue.as_ref(), title, self.p.summary.as_deref()));
                // Nobody reads a ticket's before it is merged.
                if self.p.ticket_run.is_some() { (title, body) = (prompts::without_skipped_checks(&title), prompts::without_skipped_checks(&body)); }
                let mut asked = false;
                let number = self.ask_github(|step| {
                    // The request before this one may have gone through, and only its answer been lost.
                    if std::mem::replace(&mut asked, true) {
                        if let Some(opened) = step.host.open_pull_request(&step.cwd, &branch)? {
                            refuse_taken(step.host, &opened.url, Some(&step.p.id))?;
                            return Ok(opened.number);
                        }
                    }
                    step.host.create_pull_request(&step.cwd, &title, &body)
                })?;
                let pr = self.read_pull_request(number)?;
                self.record("pullRequest", format!("Opened pull request #{number}.")).url = Some(pr.url.clone());
                pr
            }
        };
        self.host.associate_pull_request(&self.p.author.session_id, &self.cwd, &pr)?;
        self.p.pr = Some(PrLink { number: pr.number, url: pr.url.clone(), base: pr.base.clone() });
        self.note_head(&pr);
        if self.p.ci_fix.is_none() { self.p.ci_fix = ci_fix_steps::earlier(&pr.url, &self.p.id, self.settings.fix_checks().max_rounds); }
        // The pull request exists whatever happens to the rest of this step.
        self.save()?;
        drop(_taking);
        self.move_issue_to_review();
        self.request_review(false)
    }

    fn move_issue_to_review(&mut self) {
        if self.p.events.iter().any(|event| event.kind == "tracker") {
            return;
        }
        let Some(issue) = self.p.issue.clone() else { return };
        match self.host.move_to_review(&issue) {
            Ok(Some(message)) => self.record("tracker", message).url = Some(issue.url),
            Ok(None) => {}
            Err(error) => {
                self.record("tracker", format!("{} could not be moved to review: {error:#}", issue.identifier));
            }
        }
    }

    /// Have the reviewer read the pull request's head. `by_person` is a
    /// review someone asked for by hand, which the round limit does not refuse.
    fn request_review(&mut self, by_person: bool) -> Result<()> {
        self.request_review_with(by_person, false)
    }

    /// A review set aside because the branch moved during it, asked again in
    /// the same round (#1018).
    fn request_review_again(&mut self) -> Result<()> {
        self.request_review_with(false, true)
    }

    /// `again`: the last review was set aside because the branch moved while
    /// it was read, so this one is in the same round. A review asked for while
    /// the pipeline waits on such a branch is too.
    fn request_review_with(&mut self, by_person: bool, again: bool) -> Result<()> {
        let cut_off = std::mem::take(&mut self.review_cut_off);
        let again = again || cut_off || self.p.head_wait.is_some();
        if self.p.stage != Stage::Resolve && self.watch_conflicts()? { return Ok(()); }
        let link = self.p.pr.clone().context("There is no pull request to review yet.")?;
        self.doing = "Reading the pull request";
        let mut pr = self.read_pull_request(link.number)?;
        if pr.state != "OPEN" {
            // Merged or closed while nobody was looking: the gate says which.
            return self.evaluate_snapshot(pr, Merger::Pipeline);
        }
        let Some(workspace) = self.clean_workspace()? else {
            return Ok(());
        };
        let Some(author) = self.author.clone() else {
            return Ok(());
        };
        // A push is on the remote before the pull request shows it.
        let mut tries = 0;
        while pr.state == "OPEN" && !same_commit(&workspace.head, &pr.head_sha) && tries < HEAD_CATCH_UP_TRIES {
            self.host.pause();
            pr = self.host.pull_request(&self.cwd, link.number)?;
            tries += 1;
        }
        self.note_head(&pr);
        self.doing = "Starting the review";
        if !same_commit(&workspace.head, &pr.head_sha) {
            bail!("The workspace is at {} and the pull request is at {}. Push or pull so they match, then review again.", short(&workspace.head), short(&pr.head_sha));
        }
        if self.local_checks_failed(&pr.head_sha) {
            self.needs_you(StopReason::LocalChecksFailed);
            return Ok(());
        }
        let base = self.host.base_ref(&self.cwd, &pr.base);
        let diff = self.host.diff(&self.cwd, &base, &pr.head_sha)?;
        let mut security_areas = categories::security_areas(&diff.paths, &diff.patch);
        if self.halted() {
            return Ok(());
        }
        // A passing verdict carries over commits that only merge the base
        // (#947): as it is over clean merges, through a light check of what
        // the merges changed otherwise. A review a person asks for is a full one.
        let mut not_carried = String::new();
        let merge_check = if by_person {
            None
        } else {
            match self.carry_forward(&pr)? {
                Carried::Forward => return Ok(()),
                Carried::Check(merges, areas) => {
                    security_areas = areas;
                    Some(merges)
                }
                Carried::Not(why) => {
                    not_carried = why;
                    None
                }
            }
        };
        // The commit a CI fix was pushed as: its review is not a round either,
        // since fixes have a limit of their own.
        let ci_fix = self.p.ci_fix.as_ref().and_then(|fix| fix.pushed(&pr.head_sha).map(|round| (round.round, round.checks.clone())));
        // Except for a ticket, whose rounds bound everything it may cost.
        let own_limit = ci_fix.is_some() && self.p.ticket_run.is_none();
        // The light check is not a round, so the limit does not refuse it,
        // and neither does the round a moving branch took away.
        if merge_check.is_none() && !again && !own_limit && self.p.round >= self.p.max_rounds {
            if !by_person {
                let reason = match self.p.verdict.as_ref() {
                    // It passed: the review the head needs is what is missing, not a fix.
                    Some(verdict) if verdict.decision == Decision::Merge && gate::verdict_blocker(verdict).is_none() && !same_commit(&verdict.commit, &pr.head_sha) => {
                        StopReason::MovedAfterFinalReview { reviewed: verdict.carried_from.clone().unwrap_or_else(|| verdict.commit.clone()), head: pr.head_sha.clone(), rounds: self.p.round, why: not_carried }
                    }
                    verdict => {
                        let blocking: Vec<_> = verdict.into_iter().flat_map(|verdict| verdict.blocking()).collect();
                        StopReason::RoundLimit { rounds: self.p.round, count: blocking.len(), worst: blocking.iter().map(|finding| finding.severity).max() }
                    }
                };
                self.needs_you(reason);
                return Ok(());
            }
            self.p.max_rounds = self.p.round + 1;
        }
        self.p.security_areas = security_areas;

        // Diff reads may take time: recheck before handing the shared checkout
        // to the reviewer after an external push.
        if self.p.stage == Stage::Merge && self.p.verdict.as_ref().is_some_and(|verdict| !same_commit(&verdict.commit, &pr.head_sha)) && !self.ready_for_review(&pr.head_sha)? {
            self.needs_you(StopReason::HeadMoved { reviewed: self.p.verdict.as_ref().unwrap().commit.clone(), head: pr.head_sha });
            return Ok(());
        }

        // The same reviewer for every round, so it can say what became of its
        // own findings. One that was deleted is replaced.
        let existing = self.p.reviewer.clone().filter(|reviewer| reviewer != &self.p.author).filter(|reviewer| self.host.session(&reviewer.session_id).is_ok_and(|session| session.tab(&reviewer.tab_id).is_some()));
        let first = existing.is_none();
        let reviewer = match existing {
            Some(reviewer) => reviewer,
            None => {
                let reviewer = self.host.open_reviewer(&self.p, &author)?;
                if reviewer == self.p.author {
                    bail!("The reviewer must be a different conversation from the author.");
                }
                reviewer
            }
        };
        let previous = self.p.review_commit.clone().filter(|_| !first);
        let issue_body = if first || cut_off { self.p.issue_body.clone().or_else(|| self.p.issue.as_ref().and_then(|issue| self.host.issue_body(&self.p.project_path, issue))) } else { None };
        let request = prompts::ReviewRequest { issue: self.p.issue.as_ref(), issue_body: issue_body.as_deref(), pr_number: pr.number, pr_url: &pr.url, commit: &pr.head_sha, base: &base, security_areas: &self.p.security_areas };
        // The commit whose verdict a light check would carry forward.
        let checked = merge_check.as_ref().and(self.p.verdict.as_ref()).map(|verdict| verdict.commit.clone());
        // The commit whose review the branch overtook.
        let overtaken = again.then(|| self.p.head_wait.as_ref().map(|wait| wait.reviewed.clone()).or_else(|| self.p.review_commit.clone())).flatten();
        let prompt = match (&merge_check, &checked) {
            (Some(merges), Some(reviewed)) => prompts::merge_check(&request, reviewed, merges),
            _ if first => prompts::review(&request),
            _ if cut_off => prompts::review_cut_off(&request),
            _ => match overtaken.as_deref() {
                Some(overtaken) => prompts::review_moved(&request, overtaken),
                None => prompts::review_again(&request, previous.as_deref()),
            },
        };

        // As with the issue's text: whoever has read it once still knows it.
        let prompt = match self.p.task.as_deref().filter(|_| first || cut_off) {
            Some(task) => format!("{prompt}\n\n{}", prompts::automation_task(task)),
            None => prompt,
        };
        let prompt = match &ci_fix {
            Some((_, checks)) => format!("{prompt}\n\n{}", super::ci_fix_prompt::reviewer_note(checks)),
            None => prompt,
        };
        let prompt = if self.p.ticket_run.is_some() {
            let agent = self.host.session(&reviewer.session_id)?.tab(&reviewer.tab_id).map(|tab| tab.harness.clone()).unwrap_or_default();
            format!("{prompt}\n\n{}", prompts::ticket_reviewer_note(&agent))
        } else {
            prompt
        };
        let before = (self.p.round, self.p.review_commit.clone(), self.p.review_requested_at.clone(), self.p.merge_check.clone(), self.p.head_wait.clone(), self.p.moved_reviews);
        self.p.reviewer = Some(reviewer.clone());
        if checked.is_none() && !again && !own_limit {
            self.p.round += 1;
        }
        if !again {
            self.p.moved_reviews = 0;
        }
        self.p.head_wait = None;
        self.p.merge_check = checked.clone();
        self.p.review_commit = Some(pr.head_sha.clone());
        self.p.review_requested_at = Some(self.stamp());
        self.p.review_pending_since = None;
        self.p.waiting_since = None;
        self.p.merge_requested = None;
        self.p.merge_refused = None;
        // GitHub is given its time anew for each commit.
        if let Some(ticket) = self.p.ticket_run.as_mut() { ticket.mergeability_since = None; }
        let note = match &checked {
            Some(reviewed) => format!(
                "The branch only merged {} since review {} of {} passed {}: the reviewer conversation is checking what the {} changed at {}. This is not a review round.",
                pr.base,
                self.p.round,
                self.p.max_rounds,
                short(reviewed),
                if merge_check.as_ref().is_some_and(|merges| merges.merges.len() > 1) { "merges" } else { "merge" },
                short(&pr.head_sha),
            ),
            None if again => format!("Review {} of {} again: the reviewer conversation is reading {}. This is the same round.", self.p.round, self.p.max_rounds, short(&pr.head_sha)),
            None if own_limit => format!("The reviewer conversation is reading CI fix {} at {}. This is not a review round.", ci_fix.as_ref().map_or(0, |(round, _)| *round), short(&pr.head_sha)),
            None => format!("Review {} of {}: the reviewer conversation is reading {}.", self.p.round, self.p.max_rounds, short(&pr.head_sha)),
        };
        self.enter(Stage::Review, note.clone());
        // Written before the prompt goes out: the reviewer's turn ending must
        // find its pipeline waiting for it.
        self.save()?;
        if let Err(error) = self.host.send(&reviewer, &prompt) {
            (self.p.round, self.p.review_commit, self.p.review_requested_at, self.p.merge_check, self.p.head_wait, self.p.moved_reviews) = before;
            return Err(error);
        }
        if let Some(overtaken) = overtaken.as_deref().filter(|overtaken| !same_commit(overtaken, &pr.head_sha)) {
            let event = self.record("reviewAgain", format!("Reviewing again: the branch moved from {} to {} during the review.", short(overtaken), short(&pr.head_sha)));
            event.commit = Some(pr.head_sha.clone());
            event.session_id = Some(reviewer.session_id.clone());
        }
        let security = if self.p.security_areas.is_empty() { String::new() } else { format!(" A security pass is required: the change touches {}.", list(&self.p.security_areas)) };
        let event = self.record(if checked.is_some() { "mergeCheckRequested" } else { "reviewRequested" }, format!("{note}{security}"));
        event.commit = Some(pr.head_sha);
        event.session_id = Some(reviewer.session_id);
        Ok(())
    }

    /// Whether the passing verdict on an earlier commit can stand for the
    /// head `pr` is at (#947). Only a verdict the gate would let through,
    /// over commits that only merge the base branch, with the security pass
    /// rule kept: where the change calls for a security pass, only a clean
    /// one carries. Clean merges that leave the pull request's change as it
    /// was carry it as it is, and the merge gate takes over;
    /// [`Carried::Check`] is a light check of what the merges changed.
    fn carry_forward(&mut self, pr: &PrSnapshot) -> Result<Carried> {
        let Some(verdict) = self.p.verdict.clone() else { return Ok(Carried::Not(String::new())) };
        if same_commit(&verdict.commit, &pr.head_sha) || verdict.decision != Decision::Merge || gate::verdict_blocker(&verdict).is_some() {
            return Ok(Carried::Not(String::new()));
        }
        if verdict.checks == Some(ReviewChecks::Failed) {
            return Ok(Carried::Not(format!("the reviewer's checks failed on {}", short(&verdict.commit))));
        }
        self.doing = "Comparing the new commits with the reviewed one";
        let merges = match self.host.base_merges(&self.cwd, &verdict.commit, &pr.head_sha, pr) {
            Ok(Carry::BaseMerges(merges)) => merges,
            Ok(Carry::NewWork(why)) => return Ok(Carried::Not(why)),
            Err(error) => {
                self.record("note", format!("Whether the commits since {} only merge {} could not be told, so the new head is reviewed in full: {error:#}", short(&verdict.commit), pr.base));
                return Ok(Carried::Not(format!("whether the new commits only merge {} could not be told ({error:#})", pr.base)));
            }
        };
        // What the change touches, against the base it was compared with:
        // the checkout's own ref for the base can lag behind the merged
        // commits, and would count the base's own changes as the branch's.
        let diff = self.host.diff(&self.cwd, &merges.base_commit, &pr.head_sha)?;
        let security_areas = categories::security_areas(&diff.paths, &diff.patch);
        if !security_areas.is_empty() && verdict.security_pass != SecurityPass::Clean {
            return Ok(Carried::Not(format!("the change touches {} and that review's security pass was not clean", list(&security_areas))));
        }
        if !merges.clean() {
            return Ok(Carried::Check(merges, security_areas));
        }
        let from = verdict.carried_from.clone().unwrap_or_else(|| verdict.commit.clone());
        let mut carried = verdict.clone();
        carried.commit = pr.head_sha.clone();
        carried.carried_from = Some(from.clone());
        carried.at = self.stamp();
        // The reviewer's checks ran on the commit it read, not on this merge.
        if carried.checks == Some(ReviewChecks::Passed) {
            carried.checks = Some(ReviewChecks::NotRun);
            carried.checks_note = Some(format!("the reviewer's checks passed on {}, before the merge of {}, and have not run since", short(&from), pr.base));
        }
        self.p.verdict = Some(carried.clone());
        self.p.security_areas = security_areas;
        self.p.review_commit = Some(pr.head_sha.clone());
        self.p.merge_check = None;
        let count = merges.merges.len();
        let message = format!(
            "The branch moved to {} with {} of {} and nothing else, and the pull request's change against {} is the same as at {}: review {} of {} carries forward to the new head.",
            short(&pr.head_sha),
            if count == 1 { "a clean merge".to_string() } else { format!("{count} clean merges") },
            pr.base,
            pr.base,
            short(&verdict.commit),
            carried.round,
            self.p.max_rounds,
        );
        let event = self.record("verdictCarried", message);
        event.commit = Some(pr.head_sha.clone());
        self.save()?;
        if let Some(link) = self.p.pr.clone() {
            match self.host.comment(&self.cwd, link.number, &verdict::carried_comment(&carried, self.p.max_rounds, &pr.base)) {
                Ok(url) => self.record("findingsPosted", "Posted the carried-forward review on the pull request.").url = Some(if url.is_empty() { link.url } else { url }),
                Err(error) => {
                    self.record("note", format!("The carried-forward review could not be posted on the pull request: {error:#}"));
                }
            }
        }
        self.enter(Stage::Merge, "Checking the pull request.");
        self.evaluate(Merger::Pipeline)?;
        Ok(Carried::Forward)
    }

    fn send_findings(&mut self, verdict: &Verdict) -> Result<()> {
        if self.author_session().is_none() || self.halted() {
            return Ok(());
        }
        self.doing = "Sending the findings to the author";
        let pr_url = self.p.pr.as_ref().map(|link| link.url.clone()).unwrap_or_default();
        let blocking = verdict.blocking().count();
        let note = format!("The author session is addressing the findings of review {}.", verdict.round);
        self.enter(Stage::Address, note);
        self.save()?;
        let author = self.p.author.clone();
        let prompt = prompts::address_for_pipeline(&self.p, self.author.as_ref(), self.settings_error.is_some() || self.settings.require_person, &verdict.findings, &verdict.commit, &pr_url, verdict.round, self.p.max_rounds);
        self.host.send(&author, &self.to_the_author(prompt))?;
        self.p.findings_sent_round = verdict.round;
        let open = verdict.findings.len();
        self.record("findingsSent", format!("Sent {open} finding{} to the author session ({blocking} of medium severity or higher).", if open == 1 { "" } else { "s" })).session_id = Some(author.session_id);
        Ok(())
    }

    /// A person carries a pipeline on from a resolution that did not finish.
    /// It may have sat for hours while the base moved on, so the head is
    /// compared with the base as it is now before anything is pushed (#753):
    /// one that no longer merges with it is resolved again, or stops for a
    /// person with the switch off, rather than sent for a review of a commit
    /// the merge gate would refuse.
    fn leave_resolution(&mut self) -> Result<()> {
        self.leave_resolution_with(false)
    }

    fn leave_resolution_with(&mut self, restart: bool) -> Result<()> {
        let link = self.p.pr.clone().context("There is no pull request yet.")?;
        let Some(workspace) = self.clean_workspace()? else {
            return Ok(());
        };
        self.doing = "Reading the pull request";
        let pr = self.host.pull_request(&self.cwd, link.number)?;
        if pr.state != "OPEN" {
            return self.evaluate_snapshot(pr, Merger::Pipeline);
        }
        self.doing = "Comparing the branch with its base";
        // GitHub's conflict is the gate's, so it decides as it does in
        // `watch_conflicts` (#748), but only while it is about this head: a
        // merge made here and not pushed yet is git's to judge.
        let required = same_commit(&workspace.head, &pr.head_sha) && (pr.mergeable == "CONFLICTING" || pr.merge_state == "DIRTY");
        let Some(resolution) = self.host.resolution_needed(&self.cwd, &self.p.branch, &pr.base, required, Some(&pr))? else {
            return self.push_and_review();
        };
        if !restart && !store::get(&self.p.id)?.resolve_conflicts {
            self.needs_you(StopReason::Conflicts);
            return Ok(());
        }
        if !self.start_resolution_with(resolution, restart)? && self.p.state != State::Stopped {
            bail!("A conversation is at work in this checkout, or it changed while it was compared with {}. Nothing was pushed; try again once it is quiet.", pr.base);
        }
        Ok(())
    }

    fn push_and_review(&mut self) -> Result<()> {
        self.push_and_review_only(None)
    }

    /// `only`: the pull request's branch, and the one commit that may go to it.
    fn push_and_review_only(&mut self, only: Option<(&str, &str)>) -> Result<()> {
        let Some(workspace) = self.clean_workspace()? else {
            return Ok(());
        };
        if self.p.verdict.as_ref().is_some_and(|verdict| same_commit(&verdict.commit, &workspace.head)) {
            if self.mending().is_some() {
                return self.merge_as_reviewed("The author session left the small findings as they are.");
            }
            self.needs_you(StopReason::NoChangesMade);
            return Ok(());
        }
        if self.may_not_push()? {
            return Ok(());
        }
        self.doing = PUSHING_BRANCH;
        match only {
            Some((_, commit)) if !same_commit(commit, &workspace.head) => bail!("the checkout moved from {} to {} before the push. Review and push it yourself.", short(commit), short(&workspace.head)),
            Some((to, commit)) => self.host.push_commit(&self.cwd, &self.p.branch, to, commit)?,
            None => self.host.push(&self.cwd)?,
        }
        let pushed = format!("Pushed {}.", short(&workspace.head));
        self.record("pushed", pushed).commit = Some(workspace.head);
        self.request_review(false)
    }

    /// The author reports the failed checks a person sent it fixed: push the
    /// new commit and have it reviewed. Whatever is in doubt stops for a
    /// person with nothing pushed, and stays at the merge stage, where a
    /// later turn of the author only looks at the pull request again: at the
    /// address stage its next "done" would push past everything asked here.
    fn push_ci_fix(&mut self) -> Result<()> {
        let link = self.p.pr.clone().context("There is no pull request yet.")?;
        self.doing = "Reading the pull request";
        let pr = self.host.pull_request(&self.cwd, link.number)?;
        let failed = self.p.verdict.as_ref().map(|verdict| verdict.commit.clone()).filter(|commit| pr.state == "OPEN" && same_commit(commit, &pr.head_sha));
        // Merged or closed meanwhile, or its head moved: the author pushed the
        // fix itself, or someone else pushed.
        let Some(failed) = failed else { return self.evaluate_snapshot(pr, Merger::Pipeline) };
        self.doing = "Reading the workspace";
        let head = self.host.workspace(&self.cwd)?.head;
        if same_commit(&head, &failed) || self.local_checks_failed(&head) {
            return self.evaluate_snapshot(pr, Merger::Pipeline);
        }
        if self.clean_workspace()?.is_none() {
            return Ok(());
        }
        self.doing = PUSHING_CI_FIX;
        if let Some(error) = &self.settings_error {
            bail!("the project's settings could not be read, so what it protects is not known: {error}");
        }
        // A pushed workflow runs at once, so the merge gate would be too late to ask.
        let diff = self.host.diff(&self.cwd, &failed, &head)?;
        let protected = categories::unpushable(&self.settings.protected, &diff.paths);
        if !protected.is_empty() {
            bail!("it changes {}. Review and push it yourself, or press Check again and ask the author for a different fix.", gate::some(&protected));
        }
        // The push sends whatever the checkout is at: only what was just read.
        let Some(workspace) = self.clean_workspace()? else { return Ok(()) };
        self.doing = PUSHING_CI_FIX;
        if !same_commit(&workspace.head, &head) {
            bail!("the checkout moved from {} to {} while the fix was being read. Review and push it yourself.", short(&head), short(&workspace.head));
        }
        if self.halted() {
            return Ok(());
        }
        let author = self.p.author.session_id.clone();
        self.record("workDone", "The author session reports the failed checks fixed.").session_id = Some(author);
        self.enter(Stage::Address, "Pushing the fix for the failed checks.");
        let result = self.push_and_review_only(Some((&pr.head, &head)));
        if self.p.stage == Stage::Address {
            self.p.stage = Stage::Merge;
        }
        if result.is_err() && self.doing == PUSHING_BRANCH {
            self.doing = PUSHING_CI_FIX;
        }
        result
    }

    // ---- the merge gate --------------------------------------------------

    fn evaluate(&mut self, merger: Merger) -> Result<()> {
        let link = self.p.pr.clone().context("There is no pull request yet.")?;
        self.doing = "Reading the pull request";
        let pr = self.read_pull_request(link.number)?;
        self.evaluate_snapshot(pr, merger)
    }

    fn local_checks_failed(&self, head: &str) -> bool {
        self.p.failed_local_checks.iter().any(|failed| same_commit(failed, head))
    }

    fn ready_for_review(&self, head: &str) -> Result<bool> {
        let idle = |tab: &crate::store::index::TabEntry| matches!(tab.status, crate::store::index::TabStatus::Idle | crate::store::index::TabStatus::Completed);
        let author_idle = self.host.session(&self.p.author.session_id).is_ok_and(|session| session.tab(&self.p.author.tab_id).is_some_and(idle));
        // A missing reviewer can be replaced by request_review; a missing
        // author cannot supply a workspace or authorize further work.
        let reviewer_idle = self.p.reviewer.as_ref().is_none_or(|reviewer| match self.host.session(&reviewer.session_id) {
            Ok(session) => session.tab(&reviewer.tab_id).is_none_or(idle),
            Err(_) => true,
        });
        if !author_idle || !reviewer_idle {
            return Ok(false);
        }
        let workspace = self.host.workspace(&self.cwd)?;
        Ok(workspace.dirty.is_empty() && workspace.branch.as_deref() == Some(self.p.branch.as_str()) && same_commit(&workspace.head, head))
    }

    fn check_locally(&mut self, head: &str) -> Result<bool> {
        // A policy change or a cached check cannot release a recorder that
        // still owns the checkout. Only its durable completion can do that.
        if self.host.validation_pending(&self.p)? {
            self.p.checking_locally = true;
            if let Some(message) = self.host.startup_blocker(&self.p, false)? {
                self.needs_you(StopReason::Failed { step: "Local child startup".into(), message });
            } else {
                let reason = match &self.p.reason {
                    Some(reason @ StopReason::Failed { step, .. }) if step == "Local validation recorder" => reason.clone(),
                    _ => StopReason::Failed { step: "Local validation recorder".into(), message: "The previous validation recorder is still pending. No duplicate check was started, and its result has not been accepted.".into() },
                };
                self.needs_you(reason);
            }
            return Ok(false);
        }
        let Some(command) = self.settings.local_check_command.clone().filter(|command| !command.trim().is_empty()) else { return Ok(true) };
        if self.p.local_check.as_ref().is_some_and(|checked| checked.command == command && same_commit(&checked.head, head)) { return Ok(true); }
        if let Some(message) = self.host.startup_blocker(&self.p, true)? {
            self.needs_you(StopReason::Failed { step: "Local child startup".into(), message });
            return Ok(false);
        }
        if self.background && self.host.defer_local_check(&self.p.id) {
            self.p.stage = Stage::Merge;
            self.settle(State::Waiting, None, "Waiting for local checks.");
            return Ok(false);
        }
        {
            let _admission = super::admission::lock();
            if !self.host.workspace_idle(&self.p, &self.cwd)? {
                self.p.stage = Stage::Merge;
                self.settle(State::Waiting, None, "Waiting for conversations to finish before local checks.");
                return Ok(false);
            }
            let Some(workspace) = self.clean_workspace()? else { return Ok(false) };
            if !same_commit(&workspace.head, head) {
                self.p.stage = Stage::Merge;
                self.needs_you(StopReason::HeadMoved { reviewed: head.into(), head: workspace.head });
                return Ok(false);
            }
            self.p.checking_locally = true;
            self.settle(State::Working, None, format!("Running local checks on {}.", short(head)));
            self.save()?;
        }
        self.doing = "Running local checks";
        let result = self.host.run_local_check(&self.p, &self.cwd, &command);
        self.p.checking_locally = self.host.validation_pending(&self.p)?;
        self.save()?;
        // Recheck health even after success: a recorder may finish during an
        // incident. Use polling's reason for an interrupted observer too, so
        // that incident does not generate a second alert.
        if result.is_ok() || result.as_ref().is_err_and(|error| error.downcast_ref::<crate::startup::ValidationHeld>().is_some()) {
            if let Some(message) = self.host.startup_blocker(&self.p, true)? {
                self.needs_you(StopReason::Failed { step: "Local child startup".into(), message });
                return Ok(false);
            }
        }
        if let Err(error) = result {
            let held = error.downcast_ref::<crate::startup::ValidationHeld>().is_some();
            if !held && !self.p.failed_local_checks.iter().any(|failed| same_commit(failed, head)) { self.p.failed_local_checks.push(head.into()); }
            self.needs_you(StopReason::Failed { step: if held { "Local validation recorder" } else { self.doing }.into(), message: format!("{error:#}") });
            return Ok(false);
        }
        // An observer returning before durable completion certifies no head.
        if self.p.checking_locally {
            self.needs_you(StopReason::Failed { step: "Local validation recorder".into(), message: "The previous validation recorder is still pending. No duplicate check was started, and its result has not been accepted.".into() });
            return Ok(false);
        }
        let Some(workspace) = self.clean_workspace()? else { return Ok(false) };
        if !same_commit(&workspace.head, head) || !self.host.workspace_idle(&self.p, &self.cwd)? {
            bail!("The checkout changed while local checks ran. Their result does not certify the final head.");
        }
        self.p.local_check = Some(super::LocalCheck { head: head.into(), command });
        self.record("localChecks", format!("TerminalX ran the project's local check command successfully on {}.", short(head))).commit = Some(head.into());
        self.save()?;
        Ok(true)
    }

    fn evaluate_snapshot(&mut self, mut pr: PrSnapshot, merger: Merger) -> Result<()> {
        // The server leaves these out as well, or keeps waiting when it knows
        // better: it reads GitHub again and makes the merge. A pipeline that
        // merges by itself leaves out only the Apps it knows to check nothing
        // here (`gate::decide_past_quiet_apps`, below).
        if self.p.ticket_run.is_some() {
            pr.leave_out_silent_suites();
        }
        // Reopened on GitHub after this run ended with it, while another run
        // carries it: this one stays ended.
        if pr.state == "OPEN" && ending_of(&self.p) == Some(Ending::Closed) && refuse_taken(self.host, &pr.url, Some(&self.p.id)).is_err() { return Ok(()); }
        // A stop for an older PR head no longer applies once the PR moves to a new commit.
        if pr.state == "OPEN" {
            if let Some(fix) = self.p.ci_fix.as_mut() {
                if fix.stop.is_some() && !fix.commit.is_empty() && !same_commit(&fix.commit, &pr.head_sha) {
                    fix.stop = None;
                    fix.unread = 0;
                    fix.leave();
                }
            }
        }
        // Listed again below only where this pass waits on the checks or stops on them.
        let previous_checks = self.p.checks.take();
        self.note_head(&pr);
        // Adoption waits for the original author to yield the checkout. It
        // does not trust an agent's assertion that an earlier review passed.
        if pr.state == "OPEN" && self.p.round == 0 && self.p.events.iter().any(|event| event.kind == "adopted") {
            if !self.ready_for_review(&pr.head_sha)? || !self.host.workspace_idle(&self.p, &self.cwd)? {
                self.settle(State::Waiting, None, "Waiting for the original author to be idle on the adopted pull request's clean head.");
                return Ok(());
            }
            return self.request_review(false);
        }
        if merger == Merger::Pipeline && pr.state == "OPEN" && self.p.stage != Stage::Resolve && self.watch_conflicts()? { return Ok(()); }
        if pr.state == "OPEN" && self.local_checks_failed(&pr.head_sha) {
            self.needs_you(StopReason::LocalChecksFailed);
            return Ok(());
        }

        // A changed head gets another independent review only when the
        // checkout is current and neither conversation is active. Otherwise
        // the gate keeps its actionable head-moved reason for the next poll.
        if merger == Merger::Pipeline && pr.state == "OPEN"
            && self.p.verdict.as_ref().is_some_and(|verdict| !same_commit(&verdict.commit, &pr.head_sha))
            && !self.halted() && self.ready_for_review(&pr.head_sha)?
        {
            if self.moved_by_nobody_known(&pr.head_sha) { return Ok(()); }
            return self.request_review(false);
        }
        if merger == Merger::Agent && pr.state == "OPEN" {
            let Some(workspace) = self.clean_workspace()? else { return Ok(()) };
            if !same_commit(&workspace.head, &pr.head_sha) {
                self.needs_you(StopReason::HeadMoved { reviewed: pr.head_sha.clone(), head: workspace.head });
                return Ok(());
            }
        }
        let checked_before = self.p.local_check.clone();
        if pr.state == "OPEN" && self.p.verdict.as_ref().is_some_and(|verdict| same_commit(&verdict.commit, &pr.head_sha)) && !self.check_locally(&pr.head_sha)? { return Ok(()); }
        if checked_before != self.p.local_check {
            // A local command may take minutes: CI and project policy must be
            // read again after it, before deciding whether to merge.
            self.settings = settings_for(&self.p, self.host.settings(&self.p.project_path)?);
            return self.evaluate(merger);
        }
        let link = PrLink { number: pr.number, url: pr.url.clone(), base: pr.base.clone() };
        let verdict = self.p.verdict.clone();
        let reviewed_head = verdict.as_ref().is_some_and(|verdict| same_commit(&verdict.commit, &pr.head_sha));
        // What the diff touches is only asked of a head that was reviewed: for
        // any other, the gate stops before it could matter.
        let protected = if pr.state == "OPEN" && reviewed_head {
            self.doing = "Reading the change";
            let base = self.host.base_ref(&self.cwd, &pr.base);
            let diff = self.host.diff(&self.cwd, &base, &pr.head_sha)?;
            let mut hits = categories::protected_hits(&self.settings.protected, &diff.paths, verdict.as_ref());
            hits.extend(self.tests_removed());
            hits
        } else {
            Vec::new()
        };
        // A person pressing Merge is the person the three holds wait for;
        // everything that makes a merge wrong still applies to them.
        let by_person = merger == Merger::Person;
        let (auto_merge, _) = self.switches();
        let local_checked = self.p.local_check.as_ref().is_some_and(|check| same_commit(&check.head, &pr.head_sha) && self.settings.local_check_command.as_deref() == Some(check.command.as_str()));
        let verified = !by_person && self.p.cloud && self.p.ticket_run.as_ref().is_some_and(|ticket| ticket.verified);
        let decide = |pr: &PrSnapshot| {
            let facts = Facts {
                auto_merge: by_person || auto_merge,
                require_person: !by_person && self.settings.require_person,
                cloud: !by_person && self.p.cloud,
                verdict: verdict.as_ref(),
                pr,
                security_areas: &self.p.security_areas,
                protected: if by_person { &[] } else { &protected },
                ignored_checks: &self.settings.ignored_checks,
                allow_no_ci: self.settings.allow_no_ci,
                // A person pressing Merge takes on what a review by reading alone leaves open.
                checks_vouched: by_person || local_checked,
            };
            if verified { gate::decide_verified(&facts) } else { gate::decide_with_local(&facts, self.settings.local_checks_only && local_checked, || self.host.base_requires_checks(pr)) }
        };
        let mut asked = None;
        // A cloud workspace's token reads no other pull request, and its server decides.
        let (decision, left_out) = if self.p.cloud || self.p.ticket_run.is_some() { (decide(&pr), gate::LeftOut::default()) } else {
            let head = pr.head_sha.clone();
            let first_seen = self.p.quiet_apps.as_ref().filter(|known| same_commit(&known.head, &head)).and_then(|known| DateTime::parse_from_rfc3339(&known.at).ok()).map(|at| at.with_timezone(&Utc));
            gate::decide_past_quiet_apps(&mut pr, self.host.now(), first_seen, decide, || self.quiet_apps(&link, &head, &mut asked))
        };
        if let Some(asked) = asked {
            self.p.quiet_apps = Some(asked);
            // The questions took a while. A check that began meanwhile decides
            // as any other: the pull request is read again, and the answer is kept.
            if !left_out.is_empty() {
                self.p.checks = previous_checks;
                return self.evaluate(merger);
            }
        }
        if !left_out.is_empty() { self.note_left_out(&left_out, &link, &pr.head_sha); }
        self.p.stage = Stage::Merge;
        self.p.pr = Some(link.clone());
        let waited_since = self.p.waiting_since.clone();
        if !matches!(decision, Gate::Wait(_)) {
            self.p.waiting_since = None;
        }
        // While the server is asked, its own answer says whether that wait goes on.
        if !matches!(decision, Gate::Wait(Wait::Mergeability) | Gate::Merge { .. }) { self.mergeable(true); }
        let passes = matches!(decision, Gate::Merge { .. } | Gate::ReadyToMerge(_));
        if passes && reviewed_head { self.checks_passed(&pr.head_sha); }
        // A merge GitHub took for this head and has not made yet (a merge
        // queue) is waited for: not asked for again, and not reported as
        // "ready, automatic merge is off" when the switch was turned off
        // after GitHub already had it. A person may still press Merge.
        let accepted = self.p.merge_requested.clone().filter(|request| merger == Merger::Pipeline && passes && pr.state == "OPEN" && same_commit(&request.commit, &pr.head_sha));
        if let Some(request) = accepted {
            if self.seconds_since(&request.at).is_some_and(|waited| waited >= i64::from(CHECKS_WAIT_MINUTES) * 60) {
                self.needs_you(StopReason::Failed {
                    step: "Merging the pull request".into(),
                    message: format!("GitHub accepted the merge of {} and has not completed it after {CHECKS_WAIT_MINUTES} minutes. Look at the pull request's merge queue.", short(&request.commit)),
                });
            } else {
                self.settle(State::Waiting, None, "GitHub accepted the merge and has not completed it yet.");
            }
            return Ok(());
        }
        match decision {
            Gate::Merged => {
                // Asked for, and the answer never came: this is the answer.
                let asked = self.p.ticket_run.as_ref().and_then(|ticket| ticket.merge_asked.as_deref()).is_some_and(|asked| same_commit(asked, &pr.head_sha));
                let by = self.p.merge_requested.as_ref().map(|request| request.by).unwrap_or(if asked { MergedBy::Pipeline } else { MergedBy::Elsewhere });
                self.merged(&link, &pr.head_sha, by);
            }
            Gate::Merge { commit } => {
                // A project whose settings cannot be read may be one that keeps
                // the merge for a person: nothing is merged on a guess.
                if let (Merger::Pipeline | Merger::Agent, Some(error)) = (merger, self.settings_error.clone()) {
                    self.needs_you(settings_unread(&error));
                    return Ok(());
                }
                // Never with the workspace's own token, whoever asks.
                if self.p.cloud {
                    return self.ask_server(&pr, &link, previous_checks, waited_since);
                }
                self.merge(&link, &commit, merger)?;
            }
            Gate::Wait(wait) => {
                let since = self.p.waiting_since.clone().unwrap_or_else(|| self.stamp());
                let waited = self.seconds_since(&since).unwrap_or(0) / 60;
                self.p.waiting_since = Some(since.clone());
                match wait {
                    // Every check there is has passed: said at once, since
                    // only a person can end this one.
                    Wait::Checks(names) if names == [gate::MORE_CHECKS] => {
                        let stalled = waited >= i64::from(CHECKS_WAIT_MINUTES);
                        self.note_checks(&pr, previous_checks, Some(since), !stalled);
                        let (state, reason) = if stalled { (State::NeedsYou, Some(StopReason::ChecksStalled { names, minutes: CHECKS_WAIT_MINUTES })) } else { (State::Waiting, None) };
                        self.settle(state, reason, gate::MORE_CHECKS_NOTE);
                    }
                    Wait::Checks(names) if waited >= i64::from(CHECKS_WAIT_MINUTES) => {
                        self.note_checks(&pr, previous_checks, Some(since), false);
                        self.needs_you(StopReason::ChecksStalled { names, minutes: CHECKS_WAIT_MINUTES });
                    }
                    Wait::Checks(names) => {
                        self.note_checks(&pr, previous_checks, Some(since), true);
                        let note = self.waiting_note(&pr.head_sha, &names).unwrap_or_else(|| format!("Waiting for checks on {}: {}.", short(&pr.head_sha), list(&names)));
                        self.settle(State::Waiting, None, note);
                    }
                    // GitHub works it out anew after every merge into the base.
                    // That answers nothing it refused.
                    Wait::Mergeability if self.refused(&pr.head_sha) => self.p.waiting_since = None,
                    Wait::Mergeability if if self.p.ticket_run.is_some() { self.mergeable(false) } else { waited >= i64::from(CHECKS_WAIT_MINUTES) } => {
                        self.needs_you(StopReason::Failed { step: "Reading the pull request".into(), message: if self.p.ticket_run.is_some() { super::ticket::not_let_through() } else { "GitHub has not said whether the branch can be merged.".into() } });
                    }
                    Wait::Mergeability => self.settle(State::Waiting, None, "Waiting for GitHub to work out whether the branch merges."),
                }
            }
            Gate::ReadyToMerge(reason) => {
                self.note_checks(&pr, previous_checks, waited_since, false);
                self.decide_trial(&pr.head_sha, &reason);
                let note = reason.describe();
                self.settle(State::ReadyToMerge, Some(reason), note);
            }
            Gate::NeedsYou(reason) => {
                // Listed only when what failed is a check the list names: a
                // failed workflow or check suite behind passing checks is said
                // in the note alone, which names it.
                if let StopReason::ChecksFailed { names } = &reason {
                    let required = gate::gating_names(&pr, &self.settings.ignored_checks);
                    if names.iter().any(|name| required.contains(name)) {
                        self.note_checks(&pr, previous_checks, waited_since, false);
                    }
                    // The checks still fail because the fix was not pushed, and
                    // why it was not is what the person needs to read: neither
                    // the poller nor opening the issue page takes it away.
                    // Check again, there an advance, does.
                    if self.looking && matches!(&self.p.reason, Some(StopReason::Failed { step, .. }) if step == PUSHING_CI_FIX) {
                        return Ok(());
                    }
                    if merger == Merger::Pipeline && self.fix_failed_checks(&pr)? { return Ok(()); }
                }
                if let Some(note) = self.unpushed_note(&reason) {
                    self.settle(State::NeedsYou, Some(reason), note);
                    return Ok(());
                }
                self.needs_you(reason);
            }
        }
        Ok(())
    }

    /// Asked once for a head, however often it is looked at: one answer takes
    /// up to twenty-two questions. One that could not be read is asked for
    /// again after a while. `asked` is what is to be kept of it.
    fn quiet_apps(&self, link: &PrLink, head: &str, asked: &mut Option<super::AskedQuietApps>) -> Result<crate::github::QuietApps> {
        let known = self.p.quiet_apps.as_ref().filter(|known| same_commit(&known.head, head));
        if let Some(known) = known.filter(|known| known.apps.is_some() || self.seconds_since(&known.at).is_some_and(|since| since < QUIET_APPS_AGAIN)) {
            return known.apps.clone().context("they could not be read a few minutes ago");
        }
        let apps = self.host.quiet_apps(&link.url, &link.base);
        *asked = Some(super::AskedQuietApps { head: head.into(), at: self.stamp(), apps: apps.as_ref().ok().cloned() });
        apps
    }

    /// Said once for a head: else nobody could tell why it was merged past them.
    fn note_left_out(&mut self, left_out: &gate::LeftOut, link: &PrLink, head: &str) {
        for (apps, why) in [(&left_out.never, "not checked anything here lately"), (&left_out.on_branch_only, "checked none of the last pull requests here")] {
            if apps.is_empty() { continue; }
            let message = format!("Not waited for: {}. {} {why}.", apps.join(", "), if apps.len() == 1 { "It has" } else { "They have" });
            if self.p.events.iter().any(|event| event.message == message && event.commit.as_deref().is_some_and(|commit| same_commit(commit, head))) { continue; }
            let event = self.record("note", message);
            event.commit = Some(head.into());
            event.url = Some(link.url.clone());
        }
    }

    /// Keep the checks the merge is waiting on, or stopped on, for the issue
    /// page to list (#881): every check on the head, required ones GitHub has
    /// not reported yet as `expected`, and how long the wait has lasted. A
    /// stop keeps the wait it ended, read after read, until the head moves.
    fn note_checks(&mut self, pr: &PrSnapshot, previous: Option<PipelineChecks>, since: Option<String>, waiting: bool) {
        if pr.checks_unread {
            return;
        }
        let previous = previous.filter(|checks| checks.commit == pr.head_sha);
        let required = gate::gating_names(pr, &self.settings.ignored_checks);
        let mut checks = pr.checks.clone();
        for name in &required {
            if !checks.iter().any(|check| &check.name == name) {
                checks.push(PrCheck { name: name.clone(), state: "expected".into(), ..Default::default() });
            }
        }
        let since = since.or_else(|| previous.as_ref().and_then(|previous| previous.since.clone()));
        let until = if waiting { None } else { previous.and_then(|previous| previous.until).or_else(|| since.as_ref().map(|_| self.stamp())) };
        self.p.checks = Some(PipelineChecks { commit: pr.head_sha.clone(), checks, required, since, until, limit_minutes: CHECKS_WAIT_MINUTES });
    }

    fn merge(&mut self, link: &PrLink, commit: &str, merger: Merger) -> Result<()> {
        // Read again, here: a switch turned off a moment ago, while this step
        // was reading GitHub, still stops the merge.
        let (auto_merge, stopped) = self.switches();
        if stopped {
            self.settle(State::Stopped, None, "Stopped. Nothing further happens until it is resumed.");
            return Ok(());
        }
        if merger != Merger::Person && !auto_merge {
            self.settle(State::ReadyToMerge, Some(StopReason::AutoMergeOff), StopReason::AutoMergeOff.describe());
            return Ok(());
        }
        // A commit GitHub refused is not offered to it again every few
        // minutes. A person asking, or a new head, is a new question, and so
        // is one that waited for something since: left alone, it would be
        // shown as waiting for ever.
        if merger == Merger::Pipeline && self.refused(commit) { return Ok(()); }
        let by = if merger == Merger::Person { MergedBy::Person } else { MergedBy::Pipeline };
        self.doing = "Merging the pull request";
        // Noted before the call: if the answer is lost on the way back, the
        // merge is still known to have been asked for, and by whom.
        self.p.merge_requested = Some(MergeRequest { commit: commit.to_string(), by, at: self.stamp() });
        self.p.merge_refused = None;
        self.p.state = State::Working;
        self.p.note = Some("Merging the pull request.".into());
        self.save()?;
        match self.host.merge(&self.cwd, link.number, &self.settings.merge_method, commit) {
            Ok(PinnedMerge::Merged) => self.merged(link, commit, by),
            Ok(PinnedMerge::Accepted) => {
                self.settle(State::Waiting, None, format!("GitHub accepted the merge of {} and has not completed it yet.", short(commit)));
            }
            Ok(PinnedMerge::HeadMoved { head }) => {
                self.p.merge_requested = None;
                self.needs_you(StopReason::HeadMoved { reviewed: commit.to_string(), head });
            }
            // Another merge came first. One verified decision is one try, so
            // no loop belongs around the merge: GitHub's "again" is taken up by
            // the next look, which reads and decides everything anew.
            Ok(PinnedMerge::Refused(message)) if merger != Merger::Person && lost_the_race(&message) && self.may_try_again(commit) => {
                self.p.merge_requested = None;
                self.settle(State::Waiting, None, format!("Another change was merged into {} at the same moment. The merge of {} is tried again.", link.base, short(commit)));
            }
            // The same, but it left a conflict: the next look sees that as well,
            // and has it resolved.
            Ok(PinnedMerge::Refused(message)) if merger != Merger::Person && met_a_conflict(&message) && self.may_try_again(commit) => {
                self.p.merge_requested = None;
                self.settle(State::Waiting, None, format!("Another change was merged into {} first, and GitHub finds a conflict with it. {} is looked at again.", link.base, short(commit)));
            }
            Ok(PinnedMerge::Refused(message)) => {
                self.p.merge_requested = None;
                self.p.merge_refused = Some(commit.to_string());
                self.needs_you(StopReason::MergeRefused { message });
            }
            Err(error) => {
                // The request may have reached GitHub all the same; the pull
                // request knows. If it cannot be read either, the request
                // stays noted and the next look settles it.
                match self.host.pull_request(&self.cwd, link.number) {
                    Ok(now) if now.state == "MERGED" => self.merged(link, &now.head_sha, by),
                    Ok(_) => {
                        self.p.merge_requested = None;
                        return Err(error);
                    }
                    Err(_) => return Err(error),
                }
            }
        }
        Ok(())
    }

    /// Whether the pipeline stands at GitHub's refusal to merge `commit`.
    fn refused(&self, commit: &str) -> bool {
        self.p.state == State::NeedsYou
            && matches!(self.p.reason, Some(StopReason::MergeRefused { .. }))
            && self.p.merge_refused.as_deref().is_some_and(|refused| same_commit(refused, commit))
    }

    /// Whether the merge of `commit` may lose the race once more: for a while
    /// from the first time it did.
    fn may_try_again(&mut self, commit: &str) -> bool {
        let since = self.p.base_moved.take().filter(|moved| same_commit(&moved.commit, commit)).map_or_else(|| self.stamp(), |moved| moved.since);
        let again = self.seconds_since(&since).is_some_and(|since| since < MERGE_AGAIN_FOR);
        self.p.base_moved = Some(super::BaseMoved { commit: commit.to_string(), since });
        again
    }

    /// A ticket stands at a person, and its machine is still awake: whether
    /// its pull request was merged or closed, moved to another commit (GitHub
    /// shows a push a while after the turn that made it), or has a conflict.
    /// Nothing is asked again about the commit the person has. The server
    /// would be told that the ticket waits for something else, and the machine
    /// would not come to its sleep.
    fn look_for_news(&mut self) -> Result<()> {
        let Some(link) = self.p.pr.clone() else { return Ok(()) };
        self.doing = "Reading the pull request";
        let pr = self.host.pull_request(&self.cwd, link.number)?;
        if pr.state != "OPEN" { return self.notice_outcome(); }
        if self.p.stage == Stage::Merge && self.p.verdict.as_ref().is_some_and(|verdict| !same_commit(&verdict.commit, &pr.head_sha)) {
            return self.evaluate_snapshot(pr, Merger::Pipeline);
        }
        self.watch_conflicts().map(drop)
    }

    /// For a pipeline that is not at the merge stage: has its pull request
    /// been merged or closed by someone meanwhile? Nothing else is looked at.
    fn notice_outcome(&mut self) -> Result<()> {
        let link = self.p.pr.clone().context("There is no pull request yet.")?;
        self.doing = "Reading the pull request";
        let pr = self.host.pull_request(&self.cwd, link.number)?;
        if pr.state == "OPEN" {
            return Ok(());
        }
        self.evaluate_snapshot(pr, Merger::Pipeline)
    }

    fn merged(&mut self, link: &PrLink, commit: &str, by: MergedBy) {
        if self.p.state == State::Merged {
            return;
        }
        let how = match by {
            MergedBy::Pipeline => "TerminalX merged",
            MergedBy::Person => "Merged from the issue page:",
            MergedBy::Elsewhere => "Merged outside Autopilot:",
        };
        let note = format!("{how} pull request #{} at {} into {}.", link.number, short(commit), link.base);
        if let Some(trial) = self.p.trial.as_mut() { trial.ended(Some(commit)); }
        self.p.merged = Some(MergeRecord { commit: commit.to_string(), at: self.stamp(), by });
        self.p.merge_requested = None;
        self.settle(State::Merged, None, note);
        if let Some(event) = self.p.events.last_mut() {
            event.commit = Some(commit.to_string());
            event.url = Some(link.url.clone());
        }
        crate::bots::chat_apps::notify_session_lifecycle(
            &self.p.author.session_id,
            crate::bots::chat_apps::SlackLifecycleEvent::Merged,
        );
        // One merged elsewhere was read by whoever merged it.
        if by != MergedBy::Elsewhere { self.open_follow_up(link); }
    }

    /// Push the current stage forward on a person's say-so.
    fn advance(&mut self, person: bool) -> Result<()> {
        match self.p.stage {
            Stage::Reproduce => {
                if !person {
                    bail!("Only a person can bypass the reproduction gate.");
                }
                self.record("note", "Reproduction gate bypassed by a person.");
                self.enter(Stage::Work, "Working on the fix.");
                Ok(())
            }
            Stage::Plan => {
                if !person {
                    bail!("Only a person can approve a plan.");
                }
                self.approve_plan()
            }
            Stage::Work => {
                if self.p.standby { self.held_to_now()?; }
                self.record("workDone", "Taken as done by a person.");
                self.open_pull_request()
            }
            Stage::PullRequest => self.open_pull_request(),
            Stage::Review => self.request_review(person),
            Stage::Address => {
                // Findings that never reached the author are sent, not skipped past.
                if let Some(verdict) = self.p.verdict.clone().filter(|verdict| self.p.findings_sent_round < verdict.round) {
                    return self.send_findings(&verdict);
                }
                self.record("workDone", "Taken as addressed by a person.");
                self.push_and_review()
            }
            Stage::Resolve => {
                // Remote work may have finished while this resolver was closed or idle.
                if let Some(link) = self.p.pr.clone() {
                    let pr = self.host.pull_request(&self.cwd, link.number)?;
                    if pr.state != "OPEN" { return self.evaluate_snapshot(pr, Merger::Pipeline); }
                    if self.host.remote_resolution_complete(&self.cwd, &pr)? {
                        self.require_resolver_identity()?;
                        if let Some(old) = self.p.resolver.clone() { self.host.close_resolver(&old)?; }
                        self.p.resolution = None;
                        self.p.interrupted_resolution = None;
                        self.save()?;
                        let _admission = super::admission::lock();
                        if !self.host.workspace_idle(&self.p, &self.cwd)? { bail!("A conversation is at work in this checkout."); }
                        if self.clean_workspace()?.is_none() { return Ok(()); }
                        self.host.adopt_remote_head(&self.cwd, &pr.head_sha)?;
                        drop(_admission);
                        return self.request_review(person);
                    }
                }
                self.reconcile_resolver()?;
                if self.p.resolution.is_some() { bail!("The conflict resolver is still running."); }
                if self.p.pr.is_some() { self.leave_resolution() } else { self.open_pull_request() }
            },
            Stage::Merge => {
                // A person asking is reason to put a refused merge to GitHub once more.
                self.p.merge_refused = None;
                self.ask_anew();
                self.evaluate(Merger::Pipeline)
            }
        }
    }

    fn approve_plan(&mut self) -> Result<()> {
        let now = self.stamp();
        let Some(plan) = self.p.plan.as_mut() else {
            bail!("{} has no plan waiting for approval.", self.p.label());
        };
        plan.approved_at = Some(now);
        let approved_plan = plan.clone();
        self.record("planApproved", "Plan approved. Starting implementation.");
        self.enter(Stage::Work, "Plan approved. The author session is working on the branch.");
        let allow_merge = prompts::allow_direct_merge_for_pipeline(&self.p, self.author.as_ref(), self.settings.require_person);
        let prompt = prompts::plan_approved(&approved_plan, allow_merge);
        if let Err(error) = self.host.send(&self.p.author, &prompt) {
            self.needs_you(StopReason::Failed { step: "Starting approved plan".into(), message: format!("{error:#}") });
        }
        Ok(())
    }

    fn request_plan_changes(&mut self, feedback: &str) -> Result<()> {
        let feedback = feedback.trim();
        if feedback.is_empty() {
            bail!("Say what should change in the plan.");
        }
        self.record("planChangesRequested", format!("Asked for plan changes: {feedback}"));
        self.enter(Stage::Plan, "Revising the plan based on your feedback.");
        let prompt = prompts::plan_changes_requested(feedback);
        if let Err(error) = self.host.send(&self.p.author, &prompt) {
            self.needs_you(StopReason::Failed { step: "Sending plan feedback".into(), message: format!("{error:#}") });
        }
        Ok(())
    }
}

/// Nothing merges by itself on settings nobody could read.
fn settings_unread(error: &str) -> StopReason {
    StopReason::Failed { step: "Reading the project's settings".into(), message: format!("{}. Nothing is merged automatically until they can be read.", error.trim_end().trim_end_matches('.')) }
}

/// What [`Step::carry_forward`] made of a moved head.
enum Carried {
    /// The verdict stands for the new head; the merge gate has taken over.
    Forward,
    /// Only merges of the base, which resolved something or changed the
    /// pull request's change: the reviewer checks just that, with the
    /// security areas the change touches against that base.
    Check(BaseMerges, Vec<String>),
    /// A review as before, and why the verdict did not carry, for the
    /// record; empty where there was no passing verdict to carry.
    Not(String),
}

fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

fn verdict_line(verdict: &Verdict, max_rounds: u32) -> String {
    let blocking = verdict.blocking().count();
    let findings = match (verdict.findings.len(), blocking) {
        (0, _) => "no findings".to_string(),
        (all, 0) => format!("{all} finding{}, none of medium severity or higher", if all == 1 { "" } else { "s" }),
        (all, blocking) => format!("{all} finding{}, {blocking} of medium severity or higher", if all == 1 { "" } else { "s" }),
    };
    let decision = match (verdict.decision, blocking) {
        (verdict::Decision::Merge, 0) => "merge",
        _ => "changes requested",
    };
    let security = match verdict.security_pass {
        SecurityPass::NotNeeded => "",
        SecurityPass::Clean => " Security pass: clean.",
        SecurityPass::Flagged => " Security pass: flagged.",
    };
    let checks = verdict.checks_line().map(|line| format!(" {line}")).unwrap_or_default();
    match verdict.carried_from.as_deref() {
        Some(from) => format!("Check of the merge in {} (review {} of {max_rounds} passed {}): {decision}, {findings}.{security}{checks}", short(&verdict.commit), verdict.round, short(from)),
        None => format!("Review {} of {max_rounds} of {}: {decision}, {findings}.{security}{checks}", verdict.round, short(&verdict.commit)),
    }
}

// ---- what only a person may ask for ----------------------------------------

/// Something was asked for that the one asking may not have. The caller hears
/// it as it reads, and `control` answers it as forbidden, not as a failure.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct Refused(pub String);

/// An agent, through the CLI, MCP or the app's own controls. A CLI outside any
/// session counts as one: nothing tells it from an agent's.
fn is_agent(actor: &SwitchActor) -> bool {
    matches!(actor, SwitchActor::Cli { .. } | SwitchActor::SelfUi { .. })
}

pub const PERSON_TURNS_ON: &str = "Only a person can turn on automatic merge: in the project's Autopilot settings, or on the issue page in TerminalX.";
const PERSON_MERGES: &str = "Automatic merge is off for this run, so only a person can merge it: on the issue page in TerminalX.";
const PERSON_LEAVES: &str = "Only a person can leave Trial: on the issue page in TerminalX.";

fn who(pipeline: &Pipeline, actor: &SwitchActor) -> String {
    match actor {
        SwitchActor::Person => "the person in the app".into(),
        SwitchActor::System => "TerminalX".into(),
        SwitchActor::SelfUi { session_id: Some(session_id), .. } => format!("agent in session {session_id} through authorized self-UI"),
        SwitchActor::SelfUi { session_id: None, .. } => "an agent through authorized self-UI".into(),
        SwitchActor::Cli { session_id: Some(id), .. } if *id == pipeline.author.session_id => format!("author session {id} through the CLI"),
        SwitchActor::Cli { session_id: Some(id), .. } => format!("session {id} through the CLI"),
        SwitchActor::Cli { session_id: None, .. } => "the CLI (outside a session)".into(),
    }
}

/// Refuse, leave the run as it is, and say in its history what was asked for
/// and by whom, so that a person can see it was tried.
fn refuse_and_note(host: &dyn Host, pipeline: &Pipeline, asked: &str, why: &str, actor: &SwitchActor) -> anyhow::Error {
    let session_id = match actor {
        SwitchActor::Cli { session_id, .. } | SwitchActor::SelfUi { session_id, .. } => session_id.clone(),
        SwitchActor::Person | SwitchActor::System => None,
    };
    let event = super::Event {
        at: stamp(host.now()), stage: pipeline.stage, kind: "note".into(),
        message: format!("{asked} was asked for by {} and refused. {why}", who(pipeline, actor)),
        commit: None, url: None, session_id, actor: Some(actor.clone()),
    };
    match store::note_refusal(&pipeline.id, event) {
        Ok(noted) => host.changed(&noted),
        Err(error) => log::warn!("record a refusal on issue pipeline {}: {error:#}", pipeline.id),
    }
    Refused(why.into()).into()
}

/// Whether `actor` may turn automatic merge on for a run that has it off:
/// nobody in Trial, and otherwise a person.
fn may_turn_on(host: &dyn Host, pipeline: &Pipeline, actor: &SwitchActor) -> Result<()> {
    let why = if in_trial(pipeline) { trial::RUN_HELD } else if is_agent(actor) && !pipeline.auto_merge { PERSON_TURNS_ON } else { return Ok(()) };
    Err(refuse_and_note(host, pipeline, "Automatic merge", why, actor))
}

/// Whether `actor` may start a run that merges by itself. The project's own
/// default is a person's choice, so an agent may use it and not go beyond it.
/// There is no run yet to record a refusal in.
pub fn may_start_merging(settings: &IssuePipelineSettings, from_issue: bool, auto_merge: Option<bool>, actor: &SwitchActor) -> Result<()> {
    if auto_merge != Some(true) || !is_agent(actor) || settings.auto_merge_at_start(from_issue) { return Ok(()); }
    let why = if settings.in_trial() { trial::PROJECT_HELD } else { PERSON_TURNS_ON };
    log::warn!("refused automatic merge for a new Autopilot run, asked for by {actor:?}");
    Err(Refused(why.into()).into())
}

// ---- what moves a pipeline -------------------------------------------------

/// Apply continuation launch choices, including explicit revocations. An
/// all-off launch without an existing pipeline leaves the session unautomated.
pub fn continue_launch(host: &dyn Host, session_id: &str, tab_id: &str, options: &super::LaunchOptions) -> Result<Option<Pipeline>> {
    let session = host.session(session_id)?;
    if session.tab(tab_id).is_none() { bail!("tab {tab_id} not found in session {session_id}"); }
    let existing = store::for_session(session_id)?.filter(|pipeline| pipeline.author.session_id == session_id);
    if let Some(existing) = existing {
        // Completed automation is history, not an author handoff. This also
        // allows retained conversations whose checkout has already been removed.
        // Active/stopped pipelines must still revoke permissions below.
        // The permissions of a merged one go too: its branch may go on with
        // another pull request, which must not have what was switched off here.
        if existing.state == State::Merged && !options.automates() {
            let rests = store::set_switches(&existing.id, |pipeline| {
                pipeline.auto_merge = false;
                pipeline.resolve_conflicts = false;
                if options.fix_checks == Some(false) { pipeline.fix_checks = false; }
                pipeline.rests = true;
            })?;
            host.changed(&rests);
            return Ok(None);
        }
        // Before the revocations: a refusal leaves the run as it was.
        if options.auto_merge && in_trial(&existing) {
            return Err(refuse_and_note(host, &existing, "Automatic merge", trial::RUN_HELD, &SwitchActor::Person));
        }
        // Revocations take effect even if the author is busy or the pipeline
        // is stopped and the handoff must be refused. Never grant permission
        // until the handoff has succeeded, and never evaluate the merge gate here.
        let revoked = store::set_switches(&existing.id, |pipeline| {
            pipeline.rests = false;
            if !options.auto_merge { pipeline.auto_merge = false; }
            if !options.resolve_conflicts { pipeline.resolve_conflicts = false; }
            if options.fix_checks == Some(false) { pipeline.fix_checks = false; }
        })?;
        host.changed(&revoked);
    } else if !options.automates() {
        return Ok(None);
    }
    let switches = Switches { auto_merge: Some(options.auto_merge), resolve_conflicts: None, trial: options.trial, fix_checks: options.fix_checks, standby: false, issue_kind: options.issue_kind };
    let pipeline = start_with_switches(host, session_id, tab_id, switches, None, &SwitchActor::Person)?;
    let pipeline = store::set_switches(&pipeline.id, |pipeline| {
        if options.trial == Some(true) { enter_trial(host, pipeline, &SwitchActor::Person); }
        pipeline.auto_merge = options.auto_merge && !pipeline.cloud && !host.cloud();
        pipeline.resolve_conflicts = options.resolve_conflicts;
        if let Some(fix) = options.fix_checks { pipeline.fix_checks = fix && !pipeline.cloud && !host.cloud(); }
    })?;
    host.changed(&pipeline);
    Ok(Some(pipeline))
}

/// Nobody asked for a waiting run by name, so what the project and the session
/// say when it goes ahead goes before what they said when it started, whoever
/// has it go ahead: it can only lose a switch by it. What someone names in
/// asking for it is applied after this ([`asked_for`]).
fn hold_to_now(host: &dyn Host, run: &Pipeline, author: &SessionEntry, settings: &IssuePipelineSettings) -> Result<Pipeline> {
    let mut now = super::auto_pr::launch(author, settings);
    // Asked for by name before it waited: its switches were chosen, so only what somebody says is off takes one away.
    if run.came_up_empty {
        now.auto_merge = !settings.require_person && author.auto_pr.auto_merge != Some(false);
        now.resolve_conflicts = author.auto_pr.resolve_conflicts != Some(false);
    }
    // A person took this run out of Trial, and the project being in it does not put it back.
    let left = run.trial.is_some() && !in_trial(run);
    let trial = now.trial && !left;
    let merge = settings.enabled && if left { !settings.require_person && author.auto_pr.auto_merge != Some(false) } else { now.auto_merge };
    let off = |has: bool, now: bool| has && !now;
    if !(trial && !in_trial(run)) && !off(run.auto_merge, merge) && !off(run.resolve_conflicts, now.resolve_conflicts) { return Ok(run.clone()); }
    store::set_switches(&run.id, |pipeline| {
        if trial { enter_trial(host, pipeline, &SwitchActor::System); }
        pipeline.auto_merge &= merge;
        pipeline.resolve_conflicts &= now.resolve_conflicts;
    })
}

/// Someone asks by name for a run that waits, stopped or not: it is held to
/// what holds now, and then has the switches they named. An agent may name
/// merging only where that is still on.
fn asked_for(host: &dyn Host, run: &Pipeline, named: Switches, actor: &SwitchActor) -> Result<Pipeline> {
    let settings = host.settings(&run.project_path).context("The project's Autopilot settings could not be read.")?;
    if !settings.enabled { bail!("Autopilot is turned off for this project."); }
    let held = hold_to_now(host, run, &host.session(&run.author.session_id)?, &settings)?;
    if named.auto_merge == Some(true) { may_turn_on(host, &held, actor)?; }
    if named.auto_merge.is_none() && named.resolve_conflicts.is_none() && named.fix_checks.is_none() { return Ok(held); }
    store::set_switches(&run.id, |pipeline| {
        let here = !pipeline.cloud && !host.cloud();
        if let Some(value) = named.auto_merge { pipeline.auto_merge = value && here && !settings.require_person; }
        if let Some(value) = named.resolve_conflicts { pipeline.resolve_conflicts = value; }
        if let Some(value) = named.fix_checks { pipeline.fix_checks = value && here; }
    })
}

/// Put a run in Trial, or back in it with the decisions it has. A run of a
/// cloud workspace never merges by itself, so it has no Trial.
fn enter_trial(host: &dyn Host, pipeline: &mut Pipeline, actor: &SwitchActor) {
    if in_trial(pipeline) || pipeline.cloud || host.cloud() { return; }
    pipeline.trial.get_or_insert_default().rejoin();
    pipeline.auto_merge = false;
    let who = who(pipeline, actor);
    let mut message = format!("Put in Trial by {who}: Autopilot records what automatic merge would have done and stops at Ready to merge.");
    // GitHub's to complete now, as when the switch is turned off.
    if let Some(request) = &pipeline.merge_requested {
        message.push_str(&format!(" GitHub had already accepted the merge of {}; Trial does not withdraw it.", short(&request.commit)));
    }
    pipeline.record(&stamp(host.now()), "note", message).actor = Some(actor.clone());
}

/// [`start_with_switches`] for a person who chose at most the merge switch.
#[cfg(test)]
pub fn start(host: &dyn Host, session_id: &str, tab_id: &str, auto_merge: Option<bool>, issue_body: Option<&str>) -> Result<Pipeline> {
    start_with_switches(host, session_id, tab_id, Switches { auto_merge, ..Default::default() }, issue_body, &SwitchActor::Person)
}

/// Start a pipeline for a session that was started from an issue. What
/// `switches` leaves out is the project's default. `issue_body` is the issue's
/// text as the session was started with it, kept for the reviewer where the
/// tracker cannot be read again (a cloud workspace).
///
/// Explicit launch choices override defaults independently. `actor` is who
/// made them: an agent's may not go beyond the project's own.
pub fn start_with_switches(host: &dyn Host, session_id: &str, tab_id: &str, switches: Switches, issue_body: Option<&str>, actor: &SwitchActor) -> Result<Pipeline> {
    let lock = step_lock(&format!("start:{session_id}"));
    let _start = lock.lock().unwrap_or_else(|error| error.into_inner());
    start_locked(host, session_id, tab_id, switches, issue_body, actor)
}

/// A run's worker never gets a pipeline: one would push its branch, open a pull request
/// and may merge it, which is what the worker itself is kept from (`orchestration::guard`).
fn refuse_run_worker(session: &crate::store::index::SessionEntry) -> Result<()> {
    if crate::orchestration::guard::limited(session) {
        bail!("This session is a worker of an orchestration run: it does not push, open a pull request or merge. Its lead collects its branch.");
    }
    Ok(())
}

/// What a pipeline on a Jira issue's session answers.
pub const JIRA_NO_PIPELINE: &str = "A Jira issue has no pipeline in TerminalX: it is read-only, and pipelines open and close GitHub pull requests.";

/// A session started from a Jira issue never gets a pipeline: the pipeline
/// treats every tracker but Linear as GitHub, and Jira is read only here.
fn refuse_jira(session: &SessionEntry) -> Result<()> {
    if session.issue.as_ref().is_some_and(|issue| issue.provider == "jira") {
        bail!(JIRA_NO_PIPELINE);
    }
    Ok(())
}

fn start_locked(host: &dyn Host, session_id: &str, tab_id: &str, switches: Switches, issue_body: Option<&str>, actor: &SwitchActor) -> Result<Pipeline> {
    let session = host.session(session_id)?;
    refuse_run_worker(&session)?;
    refuse_jira(&session)?;
    if session.tab(tab_id).is_none() {
        bail!("tab {tab_id} not found in session {session_id}");
    }
    if let Some(mut existing) = store::for_session(session_id)?.filter(|pipeline| pipeline.author.session_id == session_id) {
        if switches.standby { return stand_by_with(host, existing, tab_id); }
        if existing.standby {
            // Asked for now: it goes on as a run someone started, with what they chose.
            if switches.auto_merge == Some(true) { may_turn_on(host, &existing, actor)?; }
            asked_for(host, &existing, switches, actor)?;
            existing = store::set_switches(&existing.id, Pipeline::stand_up)?;
            host.changed(&existing);
        }
        if existing.author.tab_id == tab_id { return Ok(existing); }
        if switches.auto_merge == Some(true) { may_turn_on(host, &existing, actor)?; }
        if existing.stopped { bail!("Resume this pipeline before handing it to a new author conversation."); }
        return run(host, &existing.id, true, OnError::Report, |step| {
            if step.p.stopped { bail!("Resume this pipeline before handing it to a new author conversation."); }
            let _admission = super::admission::lock();
            let next = SessionRef { session_id: session_id.into(), tab_id: tab_id.into() };
            if step.p.reviewer.as_ref() == Some(&next) || step.p.resolver.as_ref() == Some(&next) {
                bail!("An independent reviewer or resolver cannot become this pipeline's author.");
            }
            if step.p.resolution.is_some() || step.p.checking_locally || !host.workspace_idle(&step.p, &step.cwd)? {
                bail!("Wait for the existing conversations to finish before handing over this pipeline.");
            }
            if step.p.state == State::Merged { bail!("This branch's pipeline has merged. Start new work on a new branch."); }
            // Launch choices are authorization, not merely defaults. Persist
            // through the switch writer so save() cannot restore the old value.
            if let Some(value) = switches.auto_merge {
                // Trial may have begun since: `set_switches` then keeps it off.
                let value = value && !step.p.cloud && !host.cloud();
                let value = store::set_switches(&step.p.id, |pipeline| pipeline.auto_merge = value)?.auto_merge;
                step.record("autoMerge", if value { "Automatic merge enabled for the new author." } else { "Automatic merge disabled for the new author." });
            }
            if let Some(value) = switches.resolve_conflicts {
                store::set_switches(&step.p.id, |pipeline| pipeline.resolve_conflicts = value)?;
            }
            step.p.author = next;
            step.p.author_followed = false;
            step.enter(Stage::Work, "The new author conversation is continuing the work.");
            step.record("handoff", "Pipeline ownership moved to a new conversation in this session; the original history was left unchanged.");
            Ok(())
        });
    }
    if switches.standby {
        if let Some(reason) = super::auto_pr::reports_elsewhere(&session) { bail!(reason); }
        if super::auto_pr::left_to_its_automation(&session) { bail!("This session's automation says what happens to its work."); }
    }
    let pipeline = new_pipeline(host, &session, tab_id, switches, issue_body, actor)?;
    store::insert(&pipeline)?;
    host.changed(&pipeline);
    Ok(pipeline)
}

/// A text kept for the reviewer, cut to what a prompt can carry.
fn kept_text(text: &str) -> Option<String> {
    let text = text.trim();
    let mut end = text.len().min(ISSUE_BODY_LIMIT);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let kept = if end < text.len() { format!("{}\n\n[…]", &text[..end]) } else { text.to_string() };
    (!kept.is_empty()).then_some(kept)
}

/// Keep what the automation behind a pipeline asks for, before its author
/// hears of it. `prompt` is the automation's as saved, never the one the
/// author is sent: that has the issue's text filled in.
pub fn keep_task(host: &dyn Host, id: &str, prompt: &str) -> Result<Pipeline> {
    run(host, id, false, OnError::Report, |step| {
        step.p.task = kept_text(prompt);
        Ok(())
    })
}

/// A message asked for a run on standby in a session that has a run. One on
/// standby is told to the tab the message is for: that is where the work is
/// now, unless its author is still at it. Any other run is left as it is.
fn stand_by_with(host: &dyn Host, existing: Pipeline, tab_id: &str) -> Result<Pipeline> {
    if !existing.standby || existing.stopped || existing.has_left_standby() { return Ok(existing); }
    let knows = |pipeline: &Pipeline| pipeline.told.iter().any(|told| told == tab_id);
    if existing.author.tab_id == tab_id && knows(&existing) { return Ok(existing); }
    run(host, &existing.id, false, OnError::Report, |step| {
        if !step.p.standby
            || step.p.has_left_standby()
            || step.p.resolver.as_ref().is_some_and(|r| r.tab_id == tab_id)
            || step.p.reviewer.as_ref().is_some_and(|r| r.tab_id == tab_id)
            || (step.p.author.tab_id != tab_id && host.agent_busy(&step.p.author))
        {
            return Ok(());
        }
        step.p.author.tab_id = tab_id.into();
        step.p.author_followed = false;
        if !knows(&step.p) { step.p.told.push(tab_id.into()); }
        Ok(())
    })
}

/// Whether a run that somebody asked for, other than `own`, carries this
/// branch, by the measure of [`refuse_taken`]. One that is only on by default
/// leaves the branch to it: two would push over each other. In a cloud
/// workspace the project does not say it: a ticket's session belongs to the
/// workspace, and one beside it in the same checkout to the repository.
fn carried_by_another(host: &dyn Host, own: Option<&str>, session: &SessionEntry, branch: &str) -> Result<bool> {
    let same = |other: &SessionEntry| other.project_path == session.project_path
        || super::admission::same_checkout(Path::new(&other.cwd), Path::new(&session.cwd));
    Ok(store::list()?.iter().any(|held| {
        Some(held.id.as_str()) != own && !held.standby && !held.stopped && ending_of(held).is_none()
            && held.branch == branch && host.session(&held.author.session_id).is_ok_and(|other| same(&other))
    }))
}

/// Construct privately: callers must finish initialization before publishing.
fn new_pipeline(host: &dyn Host, session: &SessionEntry, tab_id: &str, switches: Switches, issue_body: Option<&str>, actor: &SwitchActor) -> Result<Pipeline> {
    refuse_jira(session)?;
    if crate::outside_code::autopilot_waits(session) || crate::outside_code::found_on_its_branch(session) { bail!(crate::outside_code::why_none_starts(session)); }
    let session_id = &session.id;
    let issue = session.issue.clone();
    let settings = host.settings(&session.project_path).context("The project's Autopilot settings could not be read.")?;
    if !settings.enabled {
        bail!("Autopilot is turned off for this project.");
    }
    let workspace = host.workspace(Path::new(&session.cwd)).context("Autopilot needs a Git project.")?;
    let Some(branch) = workspace.branch.as_deref() else {
        bail!("Autopilot needs the session on a branch.");
    };
    let issue_kind = switches.issue_kind.or_else(|| issue.as_ref().and_then(|issue| super::infer_issue_kind(&issue.title, &[])));
    let reproduce_first = !switches.standby && issue_kind == Some(super::IssueKind::Bug) && settings.reproduce_bugs_first;
    let plan_first = !switches.standby && issue_kind == Some(super::IssueKind::Feature) && settings.approve_feature_plans;
    let no_branch = !switches.standby && issue_kind == Some(super::IssueKind::Question) && settings.answer_questions_without_branch;
    let allow_default_branch = reproduce_first || plan_first || no_branch;
    if workspace.default_branch.as_deref() == Some(branch) && !allow_default_branch {
        bail!("This session runs on {branch} itself, so there is no branch to open a pull request from. Start the issue in a worktree to have it carried to a pull request.");
    }
    if switches.standby && carried_by_another(host, None, session, branch)? {
        bail!("Another Autopilot run carries this branch.");
    }
    let now = stamp(host.now());
    let cloud = host.cloud();
    // Left to the project, a session started from an issue starts with both
    // switches on unless the project turned them off (#700).
    let from_issue = issue.is_some();
    // What the session keeps as turned off holds for a run started by name as well: only a switch
    // named now turns it on again, and automatic merge only a person's.
    let kept = session.auto_pr;
    if !cloud && is_agent(actor) && switches.auto_merge == Some(true) && kept.auto_merge == Some(false) { return Err(Refused(PERSON_TURNS_ON.into()).into()); }
    let switches = Switches {
        auto_merge: switches.auto_merge.or(kept.auto_merge.filter(|on| !on)),
        resolve_conflicts: switches.resolve_conflicts.or(kept.resolve_conflicts.filter(|on| !on)),
        ..switches
    };
    // A cloud workspace's pipeline has no switch to turn on: it never merges.
    if !cloud { may_start_merging(&settings, from_issue, switches.auto_merge, actor)?; }
    // A project in Trial starts its runs in it, whoever starts them and
    // whatever they say of merging: an automation saved before the project
    // went into Trial still asks for automatic merge. Only leaving Trial out
    // and not merging either starts one outside it.
    let starts_in_trial = !cloud && (switches.trial == Some(true) || (settings.in_trial() && (switches.trial.is_none() || switches.auto_merge == Some(true))));
    let auto_merge = !cloud && !starts_in_trial && switches.auto_merge.unwrap_or_else(|| settings.auto_merge_at_start(from_issue));
    let issue_body = issue_body.and_then(kept_text);
    let mut pipeline = Pipeline {
        id: uuid::Uuid::now_v7().to_string(),
        project_path: session.project_path.clone(),
        issue: issue.clone(),
        branch: branch.to_string(),
        author: SessionRef { session_id: session_id.to_string(), tab_id: tab_id.to_string() },
        reviewer: None,
        auto_merge,
        trial: starts_in_trial.then(trial::Trial::default),
        fix_checks: !cloud && switches.fix_checks.unwrap_or(settings.fix_checks().enabled),
        ci_fix: None,
        standby: switches.standby,
        standby_from: switches.standby.then(|| workspace.head.clone()),
        came_up_empty: false,
        told: if switches.standby { vec![tab_id.to_string()] } else { Vec::new() },
        resolve_conflicts: switches.resolve_conflicts.unwrap_or_else(|| settings.resolve_conflicts_at_start(from_issue)),
        resolutions: 0,
        resolver: None,
        resolution: None,
        interrupted_resolution: None,
            preserve_resolution_edits: false,
        author_followed: false,
        cloud,
        ticket_run: None,
        continued: 0,
        issue_body,
        task: None,
        stopped: false,
        stage: if reproduce_first { Stage::Reproduce } else if plan_first { Stage::Plan } else { Stage::Work },
        state: State::Working,
        reason: None,
        note: Some(if reproduce_first {
            "Reproducing the bug before changing code.".into()
        } else if plan_first {
            "Reading the codebase and writing a short plan. No branch has been started yet.".into()
        } else if no_branch {
            "Reading the codebase to answer the question.".into()
        } else {
            "The author session is working on the branch.".into()
        }),
        answered: None,
        pr: None,
        round: 0,
        max_rounds: settings.max_rounds,
        review_commit: None,
        review_requested_at: None,
        merge_check: None,
        review_pending_since: None,
        findings_sent_round: 0,
        mended_round: 0,
        person_spoke: false,
        follow_up: None,
        moved_reviews: 0,
        head_wait: None,
        verdict: None,
        failed_local_checks: Vec::new(),
        local_check: None,
        quiet_apps: None,
        base_moved: None,
        checking_locally: false,
        security_areas: Vec::new(),
        summary: None,
        reminded: false,
        waiting_since: None,
        checks: None,
        merge_requested: None,
        merge_refused: None,
        merged: None,
        earlier: Vec::new(),
        rests: false,
        releasing: Vec::new(),
        issue_kind,
        reproduction: None,
        plan: None,
        answer_summary: None,
        no_branch,
        events: Vec::new(),
        created: now.clone(),
        modified: now.clone(),
    };
    pipeline.record(&now, "started", format!("Session started on {}.", session.title)).session_id = Some(session_id.to_string());
    if auto_merge {
        pipeline.record(&now, "autoMerge", "Automatic merge is on for this issue.");
    }
    if starts_in_trial {
        pipeline.record(&now, "note", "This run is in Trial: Autopilot records what automatic merge would have done and stops at Ready to merge.");
    }
    if cloud {
        pipeline.record(&now, "note", "In a cloud workspace the pipeline stops at Ready to merge. The merge is yours, from the issue page in TerminalX or on GitHub.");
    }
    Ok(pipeline)
}

/// Attach automation to the existing author, without a handoff or a new PR.
/// Repeating a successful request returns the existing pipeline unchanged.
/// Agent authority never imports a review verdict or extends its round budget.
pub fn start_existing(host: &dyn Host, session_id: &str, tab_id: &str, auto_merge: Option<bool>, resolve_conflicts: Option<bool>, adopt_pr: bool, actor: super::SwitchActor) -> Result<Pipeline> {
    let lock = step_lock(&format!("start:{session_id}"));
    let _start = lock.lock().unwrap_or_else(|error| error.into_inner());
    let mut existing = store::for_session(session_id)?;
    // Before the run is touched: a refusal leaves it as it was.
    if let Some(found) = existing.as_ref().filter(|found| found.author.session_id == session_id && auto_merge == Some(true) && is_agent(&actor)) {
        may_turn_on(host, found, &actor)?;
    }
    let switches = Switches { auto_merge, resolve_conflicts, ..Default::default() };
    if let Some(found) = existing.as_ref().filter(|found| found.author.session_id == session_id) {
        // Its author tab is gone, or TerminalX chose the author when it went:
        // this tab takes the pipeline over, with its pull request, record and
        // switches (#1014). A chosen author asked to adopt the pull request
        // takes again the step that stopped on the tab that was gone.
        let other = found.author.tab_id != tab_id;
        let gone = other && host.session(session_id)?.tab(&found.author.tab_id).is_none();
        if gone || (found.author_followed && (other || adopt_pr)) {
            existing = Some(take_over(host, found, tab_id, &actor)?);
        }
    }
    // Also where it adopts a pull request, which is reviewed and may be merged next.
    if let Some(found) = existing.as_ref().filter(|found| found.standby && found.author.session_id == session_id && found.author.tab_id == tab_id) {
        existing = Some(asked_for(host, found, switches, &actor)?);
    }
    if let Some(existing) = &existing {
        if existing.author.session_id != session_id {
            bail!("This session already participates in a pipeline. Use its author tab.");
        }
        if existing.author.tab_id != tab_id {
            bail!("This session already participates in a pipeline. Use its author tab, {}.", existing.author.tab_id);
        }
        if !adopt_pr && existing.standby {
            // Asked for by name: no longer only on by default.
            let owed = !existing.told.contains(&existing.author.tab_id);
            let mut woken = store::set_switches(&existing.id, Pipeline::stand_up)?;
            record_attachment(&mut woken, &stamp(host.now()), &actor);
            store::commit(&mut woken)?;
            host.changed(&woken);
            if owed {
                let author_session = host.session(&woken.author.session_id).ok();
                let require_person = host.settings(&woken.project_path).map(|s| s.require_person).unwrap_or(true);
                host.send(&woken.author, &prompts::author_brief_for_pipeline(&woken, author_session.as_ref(), require_person))?;
            }
            return Ok(woken);
        }
        if !adopt_pr || existing.pr.is_some() { return Ok(existing.clone()); }
        if existing.stopped || existing.stage != Stage::Work {
            bail!("Only an active author pipeline still at Work can adopt a pull request.");
        }
    }
    let session = host.session(session_id)?;
    refuse_run_worker(&session)?;
    refuse_jira(&session)?;
    let tab = session.tab(tab_id).context("The author tab is no longer in this session.")?;
    if tab.transport == crate::store::index::AgentTransport::ExperimentalCodexStdio {
        bail!("Autopilot requires a PTY author conversation.");
    }
    let pr = if adopt_pr {
        let workspace = host.workspace(Path::new(&session.cwd))?;
        let branch = workspace.branch.as_deref().context("The author needs a branch.")?;
        let pr = host.open_pull_request(Path::new(&session.cwd), branch)?.context("No open pull request exists for this branch. Nothing was started.")?;
        if pr.state != "OPEN" || pr.head != branch || !same_commit(&pr.head_sha, &workspace.head) || !workspace.dirty.is_empty() || !workspace.merging.is_empty() {
            bail!("Adoption needs a clean checkout on the open pull request's exact branch and head. Commit and push the intended work first.");
        }
        Some(pr)
    } else { None };
    if existing.is_none() {
        let lock = pr.as_ref().map(|pr| pull_request_lock(&pr.url));
        let _taking = lock.as_ref().map(|lock| lock.lock().unwrap_or_else(|error| error.into_inner()));
        if let Some(pr) = &pr {
            refuse_taken(host, &pr.url, None).context("Nothing was started")?;
            let mut pipeline = new_pipeline(host, &session, tab_id, switches, None, &actor)?;
            host.associate_pull_request(session_id, Path::new(&session.cwd), pr)?;
            // Completion events and polling may run as soon as insert returns.
            // They must see the adopted PR, never a Work pipeline that can push.
            record_attachment(&mut pipeline, &stamp(host.now()), &actor);
            initialize_adoption(&mut pipeline, &stamp(host.now()), pr, &actor);
            store::insert(&pipeline)?;
            host.changed(&pipeline);
            return Ok(pipeline);
        }
    }
    let p = match existing { Some(existing) => existing, None => start_locked(host, session_id, tab_id, switches, None, &actor)? };
    run(host, &p.id, false, if adopt_pr { OnError::Report } else { OnError::NeedsYou }, |step| {
        // The author or poller may have advanced while the attachment waited
        // for this lock. Never overwrite a review, resolution or handoff.
        if adopt_pr && (step.p.author != p.author || step.p.stage != Stage::Work || step.p.pr.is_some() || step.p.resolution.is_some()) {
            bail!("The pipeline advanced while adoption was being prepared. Inspect its current state before retrying.");
        }
        let lock = pr.as_ref().map(|pr| pull_request_lock(&pr.url));
        let _taking = lock.as_ref().map(|lock| lock.lock().unwrap_or_else(|error| error.into_inner()));
        if let Some(pr) = &pr { refuse_taken(host, &pr.url, Some(&step.p.id)).context("Nothing was started")?; }
        record_attachment(&mut step.p, &stamp(host.now()), &actor);
        if let Some(pr) = pr {
            step.host.associate_pull_request(session_id, &step.cwd, &pr)?;
            initialize_adoption(&mut step.p, &stamp(host.now()), &pr, &actor);
            step.save()?;
        } else {
            step.save()?;
            let brief = prompts::author_brief_for_pipeline(&step.p, step.author.as_ref(), step.settings_error.is_some() || step.settings.require_person);
            step.host.send(&step.p.author, &brief)?;
        }
        Ok(())
    })
}

/// Make `tab_id` the author of a pipeline whose author tab is gone (#1014).
/// A pipeline that stopped because that tab could not be reached, while
/// opening the pull request or starting its review, takes that step again.
fn take_over(host: &dyn Host, pipeline: &Pipeline, tab_id: &str, actor: &super::SwitchActor) -> Result<Pipeline> {
    let session_id = pipeline.author.session_id.clone();
    run_with(host, &pipeline.id, true, OnError::Report, false, |step| {
        let session = step.author.clone().context("The author session is gone")?;
        let tab = session.tab(tab_id).with_context(|| format!("tab {tab_id} not found in session {session_id}"))?;
        // As it is now, not as the caller read it: a step may have moved it since.
        let old = step.p.author.tab_id.clone();
        let present = session.tab(&old).is_some();
        if present && !step.p.author_followed && old != tab_id {
            bail!("This session already participates in a pipeline. Use its author tab, {old}.");
        }
        if !step.p.may_author(&session, tab) {
            bail!("Tab {tab_id} cannot be this pipeline's author: it is a terminal, a conversation the pipeline opened to review or resolve, or not a PTY conversation.");
        }
        let by = match actor { super::SwitchActor::Person => "the person", super::SwitchActor::SelfUi { .. } => "an agent through scoped self-UI", _ => "an agent through the CLI" };
        let message = if old == tab_id {
            format!("Tab {tab_id}, which TerminalX had made the author, was confirmed as the author by {by}.")
        } else if present {
            format!("Tab {tab_id} took this pipeline over, asked by {by}, from tab {old}, which TerminalX had made the author when the author's own tab went.")
        } else {
            format!("Tab {tab_id} took this pipeline over, asked by {by}: the author's tab {old} is no longer in this session.")
        };
        step.move_author(tab_id.to_string(), false, message);
        if step.p.state != State::NeedsYou || step.p.stopped || !matches!(step.p.reason, Some(StopReason::Failed { .. })) {
            return Ok(());
        }
        let retried = match step.p.stage {
            Stage::PullRequest => step.open_pull_request(),
            Stage::Review => step.request_review(false),
            _ => Ok(()),
        };
        if let Err(error) = retried {
            let reason = StopReason::Failed { step: step.doing.to_string(), message: format!("{error:#}") };
            step.needs_you(reason);
        }
        Ok(())
    })
}

fn record_attachment(pipeline: &mut Pipeline, now: &str, actor: &super::SwitchActor) {
    let by = match actor { super::SwitchActor::Person => "the person", super::SwitchActor::SelfUi { .. } => "an agent through scoped self-UI", _ => "an agent through the CLI" };
    pipeline.record(now, "attached", format!("Autopilot attached to the existing author conversation by {by}.")).actor = Some(actor.clone());
}

fn initialize_adoption(pipeline: &mut Pipeline, now: &str, pr: &PrSnapshot, actor: &super::SwitchActor) {
    let note = "Existing pull request adopted. Independent review starts when the author is idle.";
    pipeline.pr = Some(PrLink { number: pr.number, url: pr.url.clone(), base: pr.base.clone() });
    if pipeline.ci_fix.is_none() { pipeline.ci_fix = ci_fix_steps::earlier(&pr.url, &pipeline.id, 0); }
    pipeline.stage = Stage::Merge;
    pipeline.stand_up();
    if pipeline.state != State::Waiting || pipeline.reason.is_some() {
        pipeline.record(now, "waiting", note);
    }
    pipeline.state = State::Waiting;
    pipeline.reason = None;
    pipeline.note = Some(note.into());
    pipeline.answered = None;
    let event = pipeline.record(now, "adopted", format!("Adopted existing pull request #{} without pushing or opening another pull request.", pr.number));
    event.url = Some(pr.url.clone());
    event.actor = Some(actor.clone());
}

/// A turn ended in some session. Nothing happens unless that tab is the
/// author, the reviewer or the conflict resolver of a pipeline. Once the
/// pipeline has ended, what the turn says is not pipeline work.
pub fn turn_completed(host: &dyn Host, session_id: &str, tab_id: &str, final_message: Option<&str>) {
    let Some((pipeline, role)) = taking_part_now(host, session_id, tab_id) else {
        return;
    };
    let message = final_message.unwrap_or_default();
    let who = SessionRef { session_id: session_id.to_string(), tab_id: tab_id.to_string() };
    let result = run(host, &pipeline.id, true, OnError::NeedsYou, |step| {
        if step.p.role_of(session_id, tab_id) != Some(role) { return Ok(()); }
        if step.reconcile_resolver().is_err() { return Ok(()); }
        // A turn that came to its end: the next sleep to cut one off is a new one.
        step.p.continued = 0;
        if let Some(ticket) = step.p.ticket_run.as_mut() { ticket.continued = 0; }
        let ended = ending_of(&step.p);
        match role {
            // Stopped or not, its turn ending releases the checkout it holds.
            Role::Resolver => step.resolver_turn(message)?,
            _ if ended.is_some() || step.p.stopped => {}
            Role::Author => {
                step.author_turn(message)?;
                step.answer_unsettled();
            }
            Role::Reviewer => step.reviewer_turn(message)?,
        }
        match ended {
            Some(ending) => step.late_reply(role, &who, ending),
            None => Ok(()),
        }
    });
    match result {
        // After a merge it may be the turn in which the author opened another
        // pull request from the branch.
        Ok(after) if role == Role::Author && after.state == State::Merged => next_pr_steps::look(host, &after.id),
        // A message sent while the turn ran was waiting for its end, and the
        // next turn has already started on it: that turn is the answer, and
        // nothing after this would say so.
        Ok(after) if role == Role::Author => answer_if_stopped(host, &after, true),
        Ok(_) => {}
        Err(error) => log::warn!("issue pipeline {}: {error:#}", pipeline.id),
    }
}

/// Reclaim an interrupted resolver's checkout before its authenticated retry
/// can send. Keep the pipeline lock through delivery so a poll cannot release
/// the reservation on the old sign-in incident between preparation and send.
pub(crate) fn retry_interrupted_resolver<T>(host: &dyn Host, session_id: &str, tab_id: &str, send: impl FnOnce() -> Result<T>) -> Result<T> {
    let Some((pipeline, Role::Resolver)) = taking_part(session_id, tab_id) else { return send() };
    if pipeline.interrupted_resolution.is_none() || pipeline.resolution.is_some() { return send(); }
    let mut result = None;
    run(host, &pipeline.id, true, OnError::Report, |step| {
        if step.p.stopped || step.p.stage != Stage::Resolve || step.p.role_of(session_id, tab_id) != Some(Role::Resolver) {
            bail!("The interrupted resolver no longer owns this pipeline. Restart it from the issue page.");
        }
        let resolution = step.p.interrupted_resolution.clone().context("The interrupted resolution changed. Try again.")?;
        {
            let _admission = super::admission::lock();
            super::admission::check(session_id, tab_id)?;
            if step.halted() { bail!("The pipeline was stopped before the resolver retry."); }
            if !step.host.workspace_idle(&step.p, &step.cwd)? { bail!("The checkout is in use. Retry once it is quiet."); }
            let workspace = step.host.workspace(&step.cwd)?;
            let merging = matches!(workspace.merging.as_slice(), [base] if same_commit(base, &resolution.base_commit));
            if workspace.branch.as_deref() != Some(step.p.branch.as_str()) || !same_commit(&workspace.head, &resolution.head)
                || (!merging && (!workspace.merging.is_empty() || !workspace.dirty.is_empty())) {
                bail!("The checkout changed after the resolver stopped. Inspect it and restart the resolver.");
            }
            step.p.resolution = Some(resolution);
            step.p.interrupted_resolution = None;
            step.p.preserve_resolution_edits = merging;
            step.p.releasing.retain(|who| who.session_id != session_id || who.tab_id != tab_id);
            step.enter(Stage::Resolve, "Retrying the conflict resolver after sign-in.");
            step.save()?;
        }
        let sent = send();
        if let Err(error) = &sent {
            // A failed delivery may have launched a process. Confirm its exit
            // before lending the checkout back to the author.
            let who = SessionRef { session_id: session_id.into(), tab_id: tab_id.into() };
            let detail = match step.host.stop_resolver(&who) {
                Ok(()) => {
                    step.p.interrupted_resolution = step.p.resolution.take();
                    format!("The resolver retry failed: {error:#}")
                }
                Err(stop) => format!("The resolver retry failed: {error:#}. Process exit could not be confirmed: {stop:#}. The checkout remains reserved."),
            };
            step.needs_you(StopReason::SessionStopped { role: Role::Resolver.label().into(), detail });
        }
        result = Some(sent);
        Ok(())
    })?;
    result.context("The resolver retry was not started")?
}

/// A person sent a session a message, or answered its question or
/// permission request. For the author of a pipeline stopped on something
/// only its work can settle, that is the answer the stop waits for: the
/// pipeline is working again at once, as the session is, and the end of the
/// turn it started decides again (#725). Anyone else's answer, and an answer
/// to any other stop (a required review, a closed pull request), changes nothing.
pub fn answered(host: &dyn Host, session_id: &str, tab_id: &str) {
    match taking_part_now(host, session_id, tab_id) {
        Some((pipeline, Role::Author)) => {
            mend_steps::heard_a_person(host, &pipeline);
            answer_if_stopped(host, &pipeline, true);
        }
        Some((pipeline, role @ (Role::Reviewer | Role::Resolver))) if held_message(&pipeline) == Some(role) => message_sent(host, &pipeline.id, role),
        _ => {}
    }
}

/// A turn started in a session from something not known to be a person (such as
/// another session's agent, a queued follow-up, or a reactive wakeup). Before
/// the merge stage, a pipeline stopped on the author's own work moves back to
/// Working while that turn runs, and puts the stop back if the turn ends
/// without settling it. Unconditionally refuses Stage::Merge and never records
/// a person answer.
pub fn author_started(host: &dyn Host, session_id: &str, tab_id: &str) {
    if let Some((pipeline, Role::Author)) = taking_part_now(host, session_id, tab_id) {
        answer_if_stopped(host, &pipeline, false);
    }
}

/// A person is sending a session a message, whether or not its agent has it
/// yet, or its agent is being stopped. An author that looks at small findings
/// is not taken for silent then.
pub fn person_sent(host: &dyn Host, session_id: &str, tab_id: &str) {
    if let Some((pipeline, Role::Author)) = taking_part_now(host, session_id, tab_id) {
        mend_steps::heard_a_person(host, &pipeline);
    }
}

/// Whether a review or a conflict resolution is stopped only because the
/// message for its agent was held, and whose message that is.
fn held_message(pipeline: &Pipeline) -> Option<Role> {
    let role = match pipeline.stage {
        Stage::Review => Role::Reviewer,
        Stage::Resolve => Role::Resolver,
        _ => return None,
    };
    let held = pipeline.state == State::NeedsYou
        && matches!(&pipeline.reason, Some(StopReason::SessionStopped { role: stopped, detail }) if stopped == role.label() && detail.ends_with(SEND_HELD));
    held.then_some(role)
}

/// The message held for the reviewer or the conflict resolver was sent: its
/// stage goes on.
fn message_sent(host: &dyn Host, id: &str, role: Role) {
    if let Err(error) = run(host, id, false, OnError::Report, |step| {
        let (who, waiting_for) = match role {
            Role::Resolver => (step.p.resolver.clone(), "its resolution"),
            _ => (step.p.reviewer.clone(), "its verdict"),
        };
        let Some(who) = who.filter(|_| held_message(&step.p) == Some(role)) else { return Ok(()) };
        if step.host.agent_busy(&who) && step.host.asked_by_person(&who) {
            step.settle(State::Working, None, format!("The {} has its message; waiting for {waiting_for}.", role.label()));
            step.record("answered", format!("The message held for the {} was sent.", role.label())).session_id = Some(who.session_id);
        }
        Ok(())
    }) {
        log::warn!("issue pipeline {id}: {error:#}");
    }
}

/// TerminalX could not type a message into the terminal of one of a
/// pipeline's agents, and holds it for a person. The turn that message was for
/// never began, so nothing else would end the wait. `why` is what the terminal
/// shows.
pub fn message_held(host: &dyn Host, session_id: &str, tab_id: &str, why: &str) {
    let Some((pipeline, role)) = taking_part_now(host, session_id, tab_id) else { return };
    let who = SessionRef { session_id: session_id.into(), tab_id: tab_id.into() };
    let result = run(host, &pipeline.id, false, OnError::Report, |step| {
        let waiting_on_it = match role {
            Role::Author => matches!(step.p.stage, Stage::Reproduce | Stage::Plan | Stage::Work | Stage::Address) || step.p.answered.is_some(),
            Role::Reviewer => step.p.stage == Stage::Review,
            Role::Resolver => step.p.stage == Stage::Resolve,
        };
        // Sent already, by the time this step has the pipeline: nothing waits.
        if waiting_on_it && !step.p.standby && step.p.role_of(session_id, tab_id) == Some(role) && step.p.state == State::Working && step.host.holds_message(&who) {
            if role == Role::Author && step.p.answered.is_none() && step.left_as_reviewed() {
                // Ours never began a turn: it is ours that is held.
                if !step.p.person_spoke && !step.host.turn_for(&who, &step.p.id) {
                    step.merge_as_reviewed_later(&format!("The small findings did not reach the author. {why}."));
                    return Ok(());
                }
                step.p.person_spoke = true;
            }
            step.message_held(role, why);
        }
        Ok(())
    });
    if let Err(error) = result {
        log::warn!("issue pipeline {}: {error:#}", pipeline.id);
    }
}

fn answer_if_stopped(host: &dyn Host, pipeline: &Pipeline, allow_person: bool) {
    // Most messages reach an author nothing is stopped on.
    if pipeline.state != State::NeedsYou || !answerable(pipeline) || (!allow_person && pipeline.stage == Stage::Merge) {
        return;
    }
    if let Err(error) = run(host, &pipeline.id, false, OnError::Report, |step| {
        step.take_answer(allow_person);
        Ok(())
    }) {
        log::warn!("issue pipeline {}: {error:#}", pipeline.id);
    }
}

/// What a turn that ended without finishing is said to have done.
#[cfg(test)]
pub fn turn_failure(interrupted: bool) -> &'static str {
    if interrupted {
        "Its turn was interrupted."
    } else {
        "Its agent ended before the turn finished."
    }
}

/// A turn ended without finishing: interrupted, or the agent's process went.
pub fn turn_failed(host: &dyn Host, session_id: &str, tab_id: &str, detail: &str) {
    turn_broke(host, session_id, tab_id, detail, false);
}

/// [`turn_failed`], for whoever can ask whether a ticket is still this
/// computer's. Yes where the computer slept in the turn: the pipeline is left
/// at work then, and [`take_up`] goes on with it once that is known.
#[must_use]
pub fn turn_failed_or_slept(host: &dyn Host, session_id: &str, tab_id: &str, detail: &str) -> bool {
    turn_broke(host, session_id, tab_id, detail, true)
}

fn turn_broke(host: &dyn Host, session_id: &str, tab_id: &str, detail: &str, can_ask: bool) -> bool {
    let Some((pipeline, role)) = taking_part_now(host, session_id, tab_id) else {
        return false;
    };
    let mut slept = false;
    // A resolver a person interrupted leaves its merge to them; one whose
    // agent went leaves it to the pipeline.
    let interrupted = detail.contains("interrupted") || detail.contains("tab was closed");
    let result = run(host, &pipeline.id, role == Role::Resolver, OnError::NeedsYou, |step| {
        if step.p.role_of(session_id, tab_id) != Some(role) { return Ok(()); }
        if role == Role::Resolver && step.reconcile_resolver().is_err() { return Ok(()); }
        let waiting_on_it = match role {
            // At any stage, once a person answered it: the stop it was
            // answered out of is not looked at again until its turn ends.
            Role::Author => matches!(step.p.stage, Stage::Reproduce | Stage::Plan | Stage::Work | Stage::Address) || step.p.answered.is_some(),
            Role::Reviewer => step.p.stage == Stage::Review,
            Role::Resolver => step.p.stage == Stage::Resolve,
        };
        let who = SessionRef { session_id: session_id.into(), tab_id: tab_id.into() };
        if waiting_on_it && step.broke_asleep(role, &who) {
            // A cloud workspace is its ticket's alone. A computer's claim may
            // have run out in its sleep.
            if step.p.ticket_run.is_some() { return step.go_on(Some(&who), true); }
            if can_ask {
                step.record("note", format!("The computer slept during the {} session's turn. TerminalX asks whether the ticket is still its own before it goes on.", role.label()));
                slept = true;
                return Ok(());
            }
        }
        // Termination releases the checkout even if Stop changed the state
        // while the resolver was still running. Stop itself must not release it.
        let resolution = if role == Role::Resolver { step.p.resolution.take() } else { None };
        if let Some(resolution) = resolution {
            if interrupted { step.p.interrupted_resolution = Some(resolution.clone()); }
            if step.p.stopped {
                step.record("resolutionStopped", format!("{detail} The conflict resolver released the checkout; inspect its changes before continuing."));
            } else if let Some(ending) = ending_of(&step.p) {
                // A merged or closed pipeline stays as it ended.
                step.record("lateReply", format!("The conflict resolver's turn ended {}: {detail}", after(ending))).session_id = Some(session_id.to_string());
            } else {
                step.needs_you(StopReason::SessionStopped { role: role.label().into(), detail: detail.to_string() });
            }
            step.unfinished_merge(&resolution, !interrupted);
        } else if waiting_on_it && step.p.state == State::Working && role == Role::Author && !interrupted && step.left_as_reviewed() {
            // A limit reached or an agent that quit over small findings does
            // not keep a reviewed commit from its merge. A person's stop does.
            step.merge_or_ask(&format!("The author session stopped over the small findings: {detail}"))?;
        // A turn that a run on standby waits for nothing from: a person who stops their own chat is not asked about it.
        } else if waiting_on_it && !step.p.standby && step.p.state == State::Working {
            if role == Role::Author && interrupted && step.mending().is_some() { step.p.person_spoke = true; }
            step.needs_you(StopReason::SessionStopped { role: role.label().into(), detail: detail.to_string() });
        }
        Ok(())
    });
    if let Err(error) = &result {
        log::warn!("issue pipeline {}: {error:#}", pipeline.id);
    }
    slept && result.is_ok()
}

fn taking_part(session_id: &str, tab_id: &str) -> Option<(Pipeline, Role)> {
    let pipeline = store::for_session(session_id).ok().flatten()?;
    let role = pipeline.role_of(session_id, tab_id)?;
    Some((pipeline, role))
}

/// As [`taking_part`], for a tab that is the author's successor before any
/// step has said so: the pipeline is moved to it first (#1014), so a report
/// from the tab the lead carried on in after a restart is the author's.
fn taking_part_now(host: &dyn Host, session_id: &str, tab_id: &str) -> Option<(Pipeline, Role)> {
    if let Some(found) = taking_part(session_id, tab_id) {
        return Some(found);
    }
    let pipeline = store::for_session(session_id).ok().flatten()?;
    let session = host.session(session_id).ok()?;
    if pipeline.successor(&session).is_none_or(|(successor, _)| successor != tab_id) {
        return None;
    }
    if let Err(error) = run(host, &pipeline.id, true, OnError::Report, |_| Ok(())) {
        log::warn!("issue pipeline {}: {error:#}", pipeline.id);
        return None;
    }
    taking_part(session_id, tab_id)
}

pub fn run_local_checks(host: &dyn Host, id: &str) {
    if let Err(error) = run(host, id, false, OnError::NeedsYou, |step| step.evaluate(Merger::Pipeline)) {
        log::warn!("pipeline local checks {id}: {error:#}");
    }
}

pub fn set_resolve_conflicts(host: &dyn Host, id: &str, value: bool) -> Result<Pipeline> {
    set_resolve_conflicts_by(host, id, value, super::SwitchActor::System)
}

pub fn set_resolve_conflicts_by(host: &dyn Host, id: &str, value: bool, actor: super::SwitchActor) -> Result<Pipeline> {
    let pipeline = store::set_switches(id, |pipeline| {
        if pipeline.resolve_conflicts != value {
            pipeline.resolve_conflicts = value;
            record_switch(host, pipeline, "resolveConflicts", "Automatic conflict resolution", value, actor);
        }
    })?;
    host.changed(&pipeline);
    Ok(pipeline)
}

fn record_switch(host: &dyn Host, pipeline: &mut Pipeline, kind: &str, label: &str, value: bool, actor: super::SwitchActor) {
    let who = who(pipeline, &actor);
    let state = if value { "on" } else { "off" };
    let event = pipeline.record(&stamp(host.now()), kind, format!("{label} turned {state} by {who}."));
    if let super::SwitchActor::Cli { session_id, .. } = &actor { event.session_id = session_id.clone(); }
    event.actor = Some(actor);
}

/// Flip "Merge automatically when the review is addressed" for one issue.
/// Off takes effect at once, even against a step that is about to merge. On
/// merges a pull request that was only waiting for the switch.
pub fn set_auto_merge(host: &dyn Host, id: &str, value: bool) -> Result<Pipeline> {
    set_auto_merge_by(host, id, value, super::SwitchActor::Person)
}

pub fn set_auto_merge_by(host: &dyn Host, id: &str, value: bool, actor: super::SwitchActor) -> Result<Pipeline> {
    let stored = store::get(id)?;
    if value && (stored.cloud || host.cloud()) {
        bail!("{} is in a cloud workspace, which never merges by itself. Merge it from the issue page once it is ready.", stored.label());
    }
    if value { may_turn_on(host, &stored, &actor)?; }
    let mut changed = false;
    let switched = store::set_switches(id, |pipeline| {
        // Trial may have begun since it was asked for.
        if pipeline.auto_merge != value && !(value && in_trial(pipeline)) {
            changed = true;
            pipeline.auto_merge = value;
            record_switch(host, pipeline, "autoMerge", "Automatic merge", value, actor);
        }
    })?;
    if !changed {
        return Ok(switched);
    }
    host.changed(&switched);
    run(host, id, true, OnError::NeedsYou, |step| {
        match (&step.p.merge_requested, value) {
            // Turning it off stops a merge that has not been asked for. One
            // GitHub already took is GitHub's to complete, and saying
            // otherwise would be a comfort that is not true.
            (Some(request), false) if step.p.state != State::Merged => {
                let taken = format!("GitHub had already accepted the merge of {}; turning this off does not withdraw it.", short(&request.commit));
                step.record("note", taken);
            }
            (_, true) => step.p.merge_refused = None,
            _ => {}
        }
        let parked = step.p.stage == Stage::Merge && matches!(step.p.state, State::ReadyToMerge | State::Waiting | State::NeedsYou);
        if parked && !step.p.stopped {
            step.evaluate(Merger::Pipeline)?;
        }
        Ok(())
    })
}

/// What a person can do to a pipeline from the issue page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    /// Nothing further happens until it is resumed.
    Stop,
    Resume,
    /// Push the current stage forward: open the pull request, try again,
    /// review again, look at the checks again.
    Advance,
    /// Have the reviewer read the pull request's current head.
    Review,
    /// Merge the reviewed commit now.
    Merge,
    /// Look at the pull request again.
    Refresh,
    /// Replace an interrupted resolver with a fresh conversation.
    RestartResolve,
    /// Take the run out of Trial, with automatic merge off. For a person only.
    LeaveTrial,
    /// One more fix for the failed checks. For a person only, as the next two.
    AllowCiFix,
    /// Push exactly this commit of the author's, protected files included.
    ApproveCiFix,
    /// Push exactly this commit of the author's, and have it reviewed.
    PushCiFix,
    /// No further fix, at once.
    StopCiFix,
    /// Approve the submitted feature plan and let implementation begin. Person-only.
    ApprovePlan,
    /// Ask the author to revise the submitted feature plan with feedback.
    RequestPlanChanges,
}

/// What an action needs before it may touch anything. Asking for something
/// the pipeline is not in a position to do is refused and changes nothing.
fn refuse(pipeline: &Pipeline, action: Action, commit: Option<&str>) -> Result<()> {
    if matches!(action, Action::AllowCiFix | Action::ApproveCiFix | Action::PushCiFix | Action::StopCiFix) { return ci_fix_steps::refuse(pipeline, action, commit); }
    let reviewing = pipeline.stage == Stage::Review && pipeline.state == State::Working;
    match action {
        Action::LeaveTrial if !in_trial(pipeline) => bail!("{} is not in Trial.", pipeline.label()),
        Action::ApprovePlan | Action::RequestPlanChanges if pipeline.stopped => bail!("{} is stopped. Resume it first.", pipeline.label()),
        Action::ApprovePlan if pipeline.stage != Stage::Plan || pipeline.state != State::NeedsYou || pipeline.reason != Some(StopReason::PlanApproval) || pipeline.plan.is_none() => {
            bail!("{} is not waiting for plan approval.", pipeline.label())
        }
        Action::RequestPlanChanges if pipeline.stage != Stage::Plan || pipeline.state != State::NeedsYou || pipeline.reason != Some(StopReason::PlanApproval) => {
            bail!("{} is not waiting for plan approval.", pipeline.label())
        }
        Action::RestartResolve if pipeline.stage != Stage::Resolve => bail!("{} is not resolving conflicts.", pipeline.label()),
        // Made on the reader's computer, with their own `gh` (`note_merge`).
        Action::Merge if pipeline.cloud => bail!("{} is in a cloud workspace: it is merged from the issue page in TerminalX on your computer, with your own GitHub sign-in.", pipeline.label()),
        Action::Merge if pipeline.state != State::ReadyToMerge => bail!("{} is not at Ready to merge.", pipeline.label()),
        Action::Review if pipeline.pr.is_none() => bail!("{} has no pull request to review yet.", pipeline.label()),
        Action::Review if pipeline.stage == Stage::Resolve && pipeline.state == State::Working => bail!("The conflict resolver is still running. Advance to recheck remote resolution, or restart it."),
        Action::Review | Action::Advance if reviewing => bail!("A review of {} is already under way.", pipeline.label()),
        Action::Review | Action::Advance | Action::Stop | Action::Refresh | Action::RestartResolve if pipeline.state == State::Merged => bail!("{} is merged.", pipeline.label()),
        Action::Review | Action::Advance | Action::Stop | Action::Refresh | Action::RestartResolve if pipeline.state == State::Answered => bail!("{} is already answered.", pipeline.label()),
        Action::Review | Action::Advance | Action::Merge if pipeline.stopped => bail!("{} is stopped. Resume it first.", pipeline.label()),
        _ => Ok(()),
    }
}

pub fn act(host: &dyn Host, id: &str, action: Action) -> Result<Pipeline> {
    act_with_authority(host, id, action, None, None, &SwitchActor::Person)
}

/// [`act`], on the commit the person saw.
#[cfg(test)]
pub fn act_on(host: &dyn Host, id: &str, action: Action, commit: Option<&str>) -> Result<Pipeline> {
    act_with_authority(host, id, action, commit, None, &SwitchActor::Person)
}

/// [`act`], with optional commit pin or plan-change feedback.
pub fn act_with_options(host: &dyn Host, id: &str, action: Action, commit: Option<&str>, feedback: Option<&str>) -> Result<Pipeline> {
    act_with_authority(host, id, action, commit, feedback, &SwitchActor::Person)
}

fn act_with_authority(host: &dyn Host, id: &str, action: Action, commit: Option<&str>, feedback: Option<&str>, actor: &SwitchActor) -> Result<Pipeline> {
    let person = !is_agent(actor);
    if !person {
        let stored = store::get(id)?;
        let refused = match action {
            Action::LeaveTrial => Some(("Leaving Trial", PERSON_LEAVES)),
            Action::ApprovePlan => Some(("Approving a plan", "Only a person can approve a plan.")),
            Action::RequestPlanChanges => Some(("Requesting plan changes", "Only a person can request plan changes.")),
            Action::Advance if stored.stage == Stage::Plan => Some(("Approving a plan", "Only a person can approve a plan.")),
            Action::Advance if stored.stage == Stage::Reproduce => Some(("Skipping bug reproduction", "Only a person can bypass the reproduction gate.")),
            Action::Merge if in_trial(&stored) => Some(("A merge", trial::RUN_HELD)),
            Action::Merge if !stored.auto_merge => Some(("A merge", PERSON_MERGES)),
            other => ci_fix_steps::refused(other),
        };
        if let Some((asked, why)) = refused { return Err(refuse_and_note(host, &stored, asked, why, actor)); }
    }
    if matches!(action, Action::RequestPlanChanges) && feedback.map(str::trim).unwrap_or_default().is_empty() {
        bail!("Say what should change in the plan.");
    }
    if next_pr_steps::may_be_asked(&store::get(id)?, action) { return next_pr_steps::ask(host, id, action, actor); }
    // Refused here for the caller's sake, and again under the pipeline's lock:
    // a step that was running while this waited may have changed the answer,
    // and then the action is quietly dropped.
    refuse(&store::get(id)?, action, commit)?;
    let still = move |step: &Step<'_>| refuse(&step.p, action, None).is_ok();
    match action {
        Action::Stop => {
            let stopped = store::set_switches(id, |pipeline| pipeline.stopped = true)?;
            host.changed(&stopped);
            run(host, id, true, OnError::NeedsYou, |step| {
                // A merge that went through while this waited stays a merge.
                if !matches!(step.p.state, State::Merged | State::Answered) {
                    step.settle(State::Stopped, None, "Stopped. Nothing further happens until it is resumed.");
                }
                Ok(())
            })
        }
        Action::Resume => {
            go_on(host, id)?;
            run(host, id, false, OnError::NeedsYou, |step| {
                if step.p.state != State::Stopped {
                    return Ok(());
                }
                step.record("resumed", "Resumed.");
                // Its conversations are the pipeline's again.
                step.p.releasing.clear();
                match step.p.stage {
                    Stage::Reproduce => {
                        step.settle(State::Working, None, "Waiting for the author session to reproduce the bug.");
                        Ok(())
                    }
                    Stage::Plan => {
                        if step.p.plan.as_ref().is_some_and(|plan| plan.approved_at.is_none()) {
                            step.needs_you(StopReason::PlanApproval);
                        } else {
                            step.settle(State::Working, None, "Waiting for the author session to submit a plan.");
                        }
                        Ok(())
                    }
                    // Over small findings nothing has to be said: what is in the checkout is reviewed, or was.
                    Stage::Address if step.mending().is_some() && !step.host.agent_busy(&step.p.author) => step.push_and_review(),
                    // The author may have finished while it was stopped; only it, or a person, can say.
                    Stage::Work | Stage::Address => {
                        step.settle(State::Working, None, "Waiting for the author session to report.");
                        Ok(())
                    }
                    Stage::PullRequest => step.open_pull_request(),
                    Stage::Review => step.request_review(person),
                    Stage::Resolve => bail!("Inspect the interrupted resolution before resuming."),
                    Stage::Merge => step.evaluate(Merger::Pipeline),
                }
            })
        }
        Action::ApprovePlan => run(host, id, false, OnError::NeedsYou, |step| if still(step) { step.approve_plan() } else { Ok(()) }),
        Action::RequestPlanChanges => {
            let feedback = feedback.unwrap_or_default().to_string();
            run(host, id, false, OnError::NeedsYou, |step| if still(step) { step.request_plan_changes(&feedback) } else { Ok(()) })
        }
        Action::LeaveTrial => {
            let at = stamp(host.now());
            let left = store::set_switches(id, |pipeline| {
                if !in_trial(pipeline) { return; }
                pipeline.auto_merge = false;
                pipeline.trial.get_or_insert_default().left_at = Some(at.clone().into());
                let message = format!("Taken out of Trial by {}. Automatic merge is off; turn it on for this run if you want it.", who(pipeline, actor));
                pipeline.record(&at, "note", message).actor = Some(actor.clone());
            })?;
            host.changed(&left);
            Ok(left)
        }
        Action::StopCiFix => ci_fix_steps::stop_ci_fix(host, id, actor),
        Action::AllowCiFix | Action::ApproveCiFix | Action::PushCiFix => ci_fix_steps::decide(host, id, action, commit),
        Action::RestartResolve => {
            go_on(host, id)?;
            run(host, id, false, OnError::NeedsYou, |step| if still(step) { step.restart_resolution(person) } else { Ok(()) })
        },
        Action::Advance => run(host, id, false, OnError::NeedsYou, |step| if still(step) { step.advance(person) } else { Ok(()) }),
        Action::Review => run(host, id, false, OnError::NeedsYou, |step| if still(step) { step.request_review(person) } else { Ok(()) }),
        Action::Merge => run(host, id, false, OnError::NeedsYou, |step| if still(step) { step.evaluate(if person { Merger::Person } else { Merger::Agent }) } else { Ok(()) }),
        Action::Refresh => run(host, id, false, OnError::Report, |step| {
            if step.p.pr.is_none() { return Ok(()); }
            // Before the merge stage, or while the author works on a person's
            // answer, only an end is looked for: merged or closed by someone.
            let answering = step.p.answered.is_some() && step.look_waits();
            if step.p.stage == Stage::Merge && !answering { step.evaluate(Merger::Pipeline) } else { step.notice_outcome() }
        }),
    }
}

/// A stopped run is no longer stopped, unless another took its pull request meanwhile.
fn go_on(host: &dyn Host, id: &str) -> Result<()> {
    let stored = store::get(id)?;
    let link = stored.pr.as_ref().filter(|_| stored.stopped);
    let lock = link.map(|link| pull_request_lock(&link.url));
    let _taking = lock.as_ref().map(|lock| lock.lock().unwrap_or_else(|error| error.into_inner()));
    if let Some(link) = link { refuse_taken(host, &link.url, Some(id))?; }
    store::set_switches(id, |pipeline| pipeline.stopped = false)?;
    Ok(())
}

/// Control-socket actions carry agent authority, never the issue page's
/// person override: a merge only where a person turned automatic merge on, and
/// never the end of a Trial. `actor` is who asked, for the record.
pub fn act_from_agent(host: &dyn Host, id: &str, action: Action, actor: &SwitchActor) -> Result<Pipeline> {
    debug_assert!(is_agent(actor));
    act_with_authority(host, id, action, None, None, actor)
}

/// A person merged a cloud workspace's pull request from their computer, with
/// their own `gh`, pinned to `commit`. The runtime reads the pull request
/// itself to settle it: merged, taken into a merge queue, or not merged after
/// all. A pull request it cannot read yet keeps the merge noted, and the
/// next look settles it.
pub fn note_merge(host: &dyn Host, id: &str, commit: &str) -> Result<Pipeline> {
    run(host, id, true, OnError::Report, |step| {
        // Also told late: the run is on its next pull request by now.
        if step.p.state == State::Merged || step.p.earlier.iter().any(|earlier| same_commit(&earlier.merged.commit, commit)) {
            return Ok(());
        }
        step.p.pr.as_ref().context("There is no pull request to merge.")?;
        step.p.merge_requested = Some(MergeRequest { commit: commit.to_string(), by: MergedBy::Person, at: step.stamp() });
        step.p.merge_refused = None;
        if let Err(error) = step.evaluate(Merger::Pipeline) {
            step.record("note", format!("Merged from the issue page at {}; the pull request could not be read back yet: {error:#}", short(commit)));
        }
        Ok(())
    })
}

/// A desktop moved a cloud workspace's Linear issue to its team's review
/// state, with the reader's own Linear key, once the pull request was open:
/// the runtime has no key to do it with. Recorded once, as the tracker line
/// of the pull request stage.
pub fn note_tracker(host: &dyn Host, id: &str, message: &str) -> Result<Pipeline> {
    run(host, id, true, OnError::Report, |step| {
        if !step.p.cloud || !step.p.issue.as_ref().is_some_and(|issue| issue.provider == "linear") {
            bail!("{} is not a Linear issue carried by a cloud workspace.", step.p.label());
        }
        if step.p.pr.is_none() {
            bail!("{} has no pull request yet.", step.p.label());
        }
        if step.p.events.iter().any(|event| event.kind == "tracker") {
            return Ok(());
        }
        let url = step.p.issue.as_ref().context("No issue to move")?.url.clone();
        step.record("tracker", message).url = Some(url);
        Ok(())
    })
}

/// How often a pipeline that is parked on a person is looked at again, for a
/// merge made elsewhere or a head that moved.
const PARKED_EVERY_MINUTES: i64 = 5;
/// A parked pipeline nobody has touched for this long is looked at once every
/// [`LONG_PARKED_EVERY_MINUTES`], and only for whether its pull request was
/// merged or closed meanwhile. Check again takes the whole look.
const PARKED_FOR_DAYS: i64 = 14;
const LONG_PARKED_EVERY_MINUTES: i64 = 24 * 60;
/// Parked pipelines looked at per pass, so a long list is not one burst of calls.
const PARKED_PER_PASS: usize = 3;

/// One pass over the pipelines that are waiting on GitHub.
pub fn poll(host: &dyn Host) {
    static LOOKED: Mutex<BTreeMap<String, DateTime<Utc>>> = Mutex::new(BTreeMap::new());
    let Ok(pipelines) = store::list() else {
        return;
    };
    // Reconcile any active checkout reservation even if an older build left
    // `standby` set; one truly on standby has no pull request, no conflicts to
    // resolve, and nobody waiting for it.
    let now = host.now();
    let mut parked = 0;
    // This pass also visits author work with no PR and takes no dependency on
    // a metadata change or a pending recorder finishing. Deduplicated by the
    // persisted reason; no new reviewer, retry, or check is launched here.
    for pipeline in &pipelines {
        if pipeline.resolution.is_some() {
            let _ = run(host, &pipeline.id, true, OnError::Background, |step| step.reconcile_resolver());
        }
        if pipeline.checking_locally && host.validation_pending(pipeline).is_ok_and(|pending| !pending) {
            let _ = run(host, &pipeline.id, true, OnError::Background, |step| {
                // A final recorder result releases checkout ownership. It does
                // not certify a head after the original observer gave up.
                if step.p.checking_locally && !step.host.validation_pending(&step.p)? { step.p.checking_locally = false; }
                Ok(())
            });
        }
        if pipeline.standby || pipeline.stopped || matches!(pipeline.state, State::Merged | State::Stopped | State::Answered) { continue; }
        if let Ok(Some(message)) = host.startup_blocker(pipeline, false) {
            let reason = StopReason::Failed { step: "Local child startup".into(), message };
            if pipeline.reason.as_ref() != Some(&reason) {
                let _ = run(host, &pipeline.id, false, OnError::Background, |step| { step.needs_you(reason); Ok(()) });
            }
        }
    }
    next_pr_steps::poll(host, &pipelines);
    let pipelines: Vec<Pipeline> = pipelines.into_iter().filter(|pipeline| !pipeline.standby).collect();
    for pipeline in pipelines.into_iter().filter(|pipeline| !pipeline.stopped && (pipeline.pr.is_some() || pipeline.resolve_conflicts || author_waits(pipeline))) {
        if host.startup_blocker(&pipeline, false).ok().flatten().is_some() { continue; }
        let at_gate = pipeline.stage == Stage::Merge;
        // Left alone for so long that only its end is looked for.
        let mut left = false;
        // A ticket at a person between its looks: only what is new is looked for.
        let mut between = false;
        // Looked at only because its author waits.
        let mut waits_only = false;
        let due = match pipeline.state {
            // A resolver at work is watched for its pull request merging or
            // closing, even with the switch turned off since it started.
            // So is a ticket's at any stage: its workspace is paid for while it works.
            State::Waiting | State::Working => {
                let due = at_gate || pipeline.ticket_run.is_some() || pipeline.resolve_conflicts || pipeline.stage == Stage::Resolve || review_overdue(&pipeline, now) || mend_steps::quiet(&pipeline, now) || waits_on_moved_head(&pipeline);
                waits_only = !due && author_waits(&pipeline);
                due || waits_only
            }
            // Parked on a person, at any stage: they may have merged or
            // closed the pull request by hand.
            State::ReadyToMerge | State::NeedsYou => {
                let recent = DateTime::parse_from_rfc3339(&pipeline.modified).is_ok_and(|modified| (now - modified.with_timezone(&Utc)).num_days() < PARKED_FOR_DAYS);
                let looked = LOOKED.lock().unwrap_or_else(|error| error.into_inner()).get(&pipeline.id).copied();
                let resolving = pipeline.resolve_conflicts && matches!(pipeline.reason, Some(StopReason::Conflicts | StopReason::Behind));
                let every = if recent { PARKED_EVERY_MINUTES } else { LONG_PARKED_EVERY_MINUTES };
                // One whose pull request was closed waits for nobody: once old, it is left alone.
                let wanted = recent || super::needs_person(&pipeline);
                let due = resolving || (wanted && parked < PARKED_PER_PASS && looked.is_none_or(|looked| (now - looked).num_minutes() >= every));
                parked += usize::from(due);
                left = !recent && !resolving;
                // Its machine sleeps two minutes after it came to a person, or
                // after that person left again: the next look would never come.
                between = !due && recent && pipeline.ticket_run.is_some();
                due || between
            }
            State::Merged | State::Stopped | State::Answered => false,
        };
        if !due {
            continue;
        }
        if !between { LOOKED.lock().unwrap_or_else(|error| error.into_inner()).insert(pipeline.id.clone(), now); }
        // GitHub being unreachable for a pass changes nothing and is tried again.
        let look = |step: &mut Step<'_>| {
            // Checks someone reran weeks later must not merge it, nor a branch
            // that moved start a review: nobody is waiting for either.
            if left { return if step.p.pr.is_some() { step.notice_outcome() } else { Ok(()) }; }
            if author_waits(&step.p) {
                step.look_at_waiting_author()?;
                if !author_waits(&step.p) || mend_steps::quiet(&step.p, step.host.now()) { return Ok(()); }
                // The look at an answered stop below has a shorter time, and would begin this one anew.
                if step.p.answered.is_some() { return if step.p.pr.is_some() { step.notice_outcome() } else { Ok(()) }; }
            }
            if waits_only { return Ok(()); }
            if review_overdue(&step.p, step.host.now()) { return step.look_at_overdue_review(); }
            if mend_steps::quiet(&step.p, step.host.now()) { return step.look_at_quiet_author(); }
            if waits_on_moved_head(&step.p) { return step.look_at_moved_head(false); }
            // The author is at work on a person's answer: its turn's end
            // decides again. Until then only a merge or a close made
            // meanwhile is noticed, or the stop it was answered out of would
            // be put back halfway through that turn. One whose turn's end was
            // never heard is looked at as before once it has sat idle a while.
            if step.p.answered.is_some() && step.look_waits() {
                return if step.p.pr.is_some() { step.notice_outcome() } else { Ok(()) };
            }
            if between { return step.look_for_news(); }
            if step.watch_conflicts()? {
                // A resolver whose pull request is still open, and that has
                // waited on its own work for as long as it is given.
                if resolution_overdue(&step.p, step.host.now()) { step.look_at_overdue_resolution()?; }
                return Ok(());
            }
            if step.p.stage == Stage::Merge { step.evaluate(Merger::Pipeline) }
            else if step.p.pr.is_some() { step.notice_outcome() } else { Ok(()) }
        };
        if let Err(error) = run(host, &pipeline.id, false, OnError::Background, look) {
            log::warn!("issue pipeline {}: {error:#}", pipeline.id);
            // But not for ever: a wait that has run out stops for a person
            // even while GitHub cannot be read, as it would once it could.
            let ran_out = pipeline.state == State::Waiting && store::waiting_since(&pipeline).is_some_and(|since| waited(&pipeline, since, now).num_minutes() >= i64::from(CHECKS_WAIT_MINUTES));
            if ran_out {
                let message = format!("It waited {CHECKS_WAIT_MINUTES} minutes for GitHub, and GitHub could not be read: {error:#}");
                let stop = |step: &mut Step<'_>| {
                    if step.p.state == State::Waiting {
                        step.needs_you(StopReason::Failed { step: "Reading the pull request".into(), message: message.clone() });
                    }
                    Ok(())
                };
                if let Err(error) = run(host, &pipeline.id, false, OnError::NeedsYou, stop) {
                    log::warn!("issue pipeline {}: {error:#}", pipeline.id);
                }
            }
        }
    }
}

fn recover_reservations(host: &dyn Host, pipelines: &[Pipeline], interrupted: bool) {
    for pipeline in pipelines.iter().filter(|pipeline| pipeline.resolution.is_some() || pipeline.checking_locally) {
        let _ = run(host, &pipeline.id, true, OnError::NeedsYou, |step| {
            step.require_resolver_identity()?;
            let resolver = step.p.resolver.clone().filter(|_| step.p.resolution.is_some());
            if !interrupted && resolver.is_some() { return step.reconcile_resolver(); }
            let _recovering = resolver.as_ref().map(|who| super::admission::fence(
                super::admission::Kind::Refuse("The conflict resolver is releasing this checkout. Retry in a moment."),
                [super::admission::Scope::Tab(who.session_id.clone(), who.tab_id.clone())]));
            if let Some(resolver) = resolver { step.host.stop_resolver(&resolver)?; }
            if step.p.resolution.is_some() { step.p.interrupted_resolution = step.p.resolution.take(); }
            step.p.checking_locally = step.p.checking_locally && step.host.validation_pending(&step.p)?;
            // Keep the persisted incident ID or recorder detail visible
            // across restart, including when its recorder is still pending.
            if !matches!(&step.p.reason, Some(StopReason::Failed { step, .. }) if step == "Local child startup" || step == "Local validation recorder") {
                step.needs_you(StopReason::Failed { step: "Recovering checkout automation".into(), message: "TerminalX restarted during resolution or local checks. Inspect the checkout and any remaining processes before continuing; no result was accepted.".into() });
            }
            step.save()?;
            Ok(())
        });
    }
}

/// [`recover_except`] where nobody takes any pipeline up again.
#[cfg(test)]
pub fn recover(host: &dyn Host) {
    recover_except(host, &std::collections::HashSet::new());
}

/// After the app starts: whatever a pipeline was in the middle of did not
/// survive the restart, and it says so rather than showing "working" for ever.
/// `taken_up` are the pipelines that go on by themselves instead ([`take_up`]):
/// nobody sits in front of a ticket an automation started.
pub fn recover_except(host: &dyn Host, taken_up: &std::collections::HashSet<String>) {
    let Ok(mut pipelines) = store::list() else {
        return;
    };
    pipelines.retain(|pipeline| !taken_up.contains(&pipeline.id));
    recover_reservations(host, &pipelines, true);

    park(host, pipelines, "TerminalX was closed before it finished.");
}

/// What [`recover_except`] does, for one that a person had a hand in after it
/// was to be taken up. `closed` says what cut it off.
pub fn leave_to_a_person(host: &dyn Host, pipeline: &Pipeline, closed: &str) {
    recover_reservations(host, std::slice::from_ref(pipeline), true);
    park(host, vec![pipeline.clone()], closed);
}

fn park(host: &dyn Host, pipelines: Vec<Pipeline>, closed: &str) {
    // One on standby was in the middle of nothing.
    for pipeline in pipelines.into_iter().filter(|pipeline| !pipeline.stopped && !pipeline.standby && pipeline.state == State::Working && (pipeline.stage != Stage::Merge || pipeline.answered.is_some()) && pipeline.resolution.is_none() && !pipeline.checking_locally) {
        let result = run(host, &pipeline.id, false, OnError::NeedsYou, |step| {
            let reason = match step.p.stage {
                // The turn a person's answer started, at whatever stage it was answered.
                _ if step.p.answered.is_some() => StopReason::SessionStopped { role: Role::Author.label().into(), detail: closed.into() },
                Stage::Reproduce | Stage::Plan | Stage::Work | Stage::Address => StopReason::SessionStopped { role: Role::Author.label().into(), detail: closed.into() },
                Stage::Resolve => { step.p.resolution = None; StopReason::SessionStopped { role: Role::Resolver.label().into(), detail: closed.into() } },
                Stage::Review => StopReason::SessionStopped { role: Role::Reviewer.label().into(), detail: closed.into() },
                Stage::PullRequest | Stage::Merge => StopReason::Failed { step: "Opening the pull request".into(), message: closed.into() },
            };
            if step.left_as_reviewed() && step.p.answered.is_none() && !step.p.person_spoke {
                step.merge_as_reviewed_later(&format!("The author session was looking at small findings. {closed}"));
                return Ok(());
            }
            step.needs_you(reason);
            Ok(())
        });
        if let Err(error) = result {
            log::warn!("issue pipeline {}: {error:#}", pipeline.id);
        }
    }
}

/// After the runtime took over from the one it replaced, in the same process
/// (#765). Nothing was stopped: every turn went on, and so does every
/// pipeline, waiting where it was. What lived only in the replaced runtime
/// is made again: the reservations, and a report a session gave just before
/// the handover, which no step started on, since none starts during one.
pub fn handed_over(host: &dyn Host) {
    let Ok(pipelines) = store::list() else {
        return;
    };
    recover_reservations(host, &pipelines, false);
    for pipeline in pipelines.into_iter().filter(|pipeline| !pipeline.stopped && pipeline.state == State::Working && pipeline.resolution.is_none() && !pipeline.checking_locally) {
        let waits_on = match pipeline.stage {
            _ if pipeline.answered.is_some() => Some(pipeline.author.clone()),
            Stage::Reproduce | Stage::Plan | Stage::Work | Stage::Address => Some(pipeline.author.clone()),
            Stage::Review => pipeline.reviewer.clone(),
            Stage::Resolve => pipeline.resolver.clone(),
            Stage::PullRequest | Stage::Merge => None,
        };
        let Some(session) = waits_on else { continue };
        let changed = DateTime::parse_from_rfc3339(&pipeline.modified).ok().map(|at| at.with_timezone(&Utc));
        if let Some((_, reply)) = host.last_reply(&session).filter(|(at, _)| changed.is_some_and(|changed| *at > changed)) {
            turn_completed(host, &session.session_id, &session.tab_id, Some(&reply));
        }
    }
}

/// After a cloud workspace's runtime starts. A workspace is put to sleep and
/// woken as a matter of course, so unlike [`recover`] a pipeline picks up
/// where it was: one waiting for a session's report keeps waiting, and one at
/// the merge stage is looked at by the poller. A report the session gave just
/// before the restart, whose step was lost with it (its turn ended after the
/// pipeline last changed), is taken now. Only what the restart did end is
/// said: a turn that was running in the author's or the reviewer's tab
/// (`interrupted`), and a pull request that was being opened. A ticket's
/// pipeline has nobody to say it to, and takes up again what was cut off
/// ([`ticket_steps::pick_up`]).
pub fn resume(host: &dyn Host, interrupted: &[(String, String)]) {
    let Ok(pipelines) = store::list() else {
        return;
    };
    let (tickets, pipelines): (Vec<_>, Vec<_>) = pipelines.into_iter().partition(|pipeline| pipeline.ticket_run.is_some());
    for ticket in &tickets {
        ticket_steps::pick_up(host, ticket, interrupted);
    }
    recover_reservations(host, &pipelines, true);
    let ended = |session: &SessionRef| interrupted.iter().any(|(session_id, tab_id)| *session_id == session.session_id && *tab_id == session.tab_id);
    let restarted = "The workspace's runtime restarted during its turn.";
    for pipeline in pipelines.into_iter().filter(|pipeline| !pipeline.stopped && pipeline.state == State::Working && pipeline.resolution.is_none() && !pipeline.checking_locally) {
        let answered = pipeline.answered.is_some();
        let waits_on = match pipeline.stage {
            _ if answered => Some(pipeline.author.clone()),
            Stage::Reproduce | Stage::Plan | Stage::Work | Stage::Address => Some(pipeline.author.clone()),
            Stage::Review => pipeline.reviewer.clone(),
            Stage::Resolve => pipeline.resolver.clone(),
            Stage::PullRequest | Stage::Merge => None,
        };
        if let Some(session) = waits_on.filter(|session| !ended(session)) {
            let changed = DateTime::parse_from_rfc3339(&pipeline.modified).ok().map(|at| at.with_timezone(&Utc));
            if let Some((_, reply)) = host.last_reply(&session).filter(|(at, _)| changed.is_some_and(|changed| *at > changed)) {
                turn_completed(host, &session.session_id, &session.tab_id, Some(&reply));
            }
            continue;
        }
        let reason = match pipeline.stage {
            _ if answered && ended(&pipeline.author) => StopReason::SessionStopped { role: Role::Author.label().into(), detail: restarted.into() },
            Stage::Work if pipeline.standby => continue,
            Stage::Reproduce | Stage::Plan | Stage::Work | Stage::Address if ended(&pipeline.author) => StopReason::SessionStopped { role: Role::Author.label().into(), detail: restarted.into() },
            Stage::Review if pipeline.reviewer.as_ref().is_some_and(ended) => StopReason::SessionStopped { role: Role::Reviewer.label().into(), detail: restarted.into() },
            Stage::Resolve => StopReason::SessionStopped { role: Role::Resolver.label().into(), detail: restarted.into() },
            Stage::PullRequest => StopReason::Failed { step: "Opening the pull request".into(), message: "The workspace's runtime restarted before it finished.".into() },
            _ => continue,
        };
        if let Err(error) = run(host, &pipeline.id, false, OnError::NeedsYou, |step| {
            // Settled by something else since the list was read.
            if step.p.state == State::Working && step.p.stage == pipeline.stage {
                if step.left_as_reviewed() && step.p.answered.is_none() && !step.p.person_spoke {
                    step.merge_as_reviewed_later(&format!("The author session was looking at small findings. {restarted}"));
                } else {
                    step.needs_you(reason);
                }
            }
            Ok(())
        }) {
            log::warn!("issue pipeline {}: {error:#}", pipeline.id);
        }
    }
}
