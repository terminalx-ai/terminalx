//! The merge gate: whether a pull request may be merged by TerminalX, and if
//! not, the one reason it stops.
//!
//! Everything here is a function of collected facts: the reviewer's last
//! verdict, the pull request as GitHub reported it (head commit, validation
//! bound to that head, and mergeability), what the diff touches, and the
//! switches. It touches nothing, so every stop reason can be checked without a
//! repository. The merge itself is then made with `--match-head-commit`, so a
//! head that moves after this decision is refused by GitHub rather than merged.

use anyhow::Result;
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};

use super::verdict::{Decision, ReviewChecks, SecurityPass, Severity, Verdict};
use crate::github::{PrSnapshot, QuietApps};

/// How one check on the head commit stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckBucket {
    Pass,
    Fail,
    Pending,
}

/// `state` is a check's conclusion, or its status while it has none, in
/// lower case as `github::parse_pr` leaves it. A state this build has never
/// seen is still running as far as a merge is concerned.
pub fn check_bucket(state: &str) -> CheckBucket {
    match state {
        "success" | "neutral" | "skipped" => CheckBucket::Pass,
        "failure" | "error" | "cancelled" | "timed_out" | "action_required" | "startup_failure" | "stale" => CheckBucket::Fail,
        _ => CheckBucket::Pending,
    }
}

/// A category of change the project always wants a person to merge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectedHit {
    /// `migrations`, `deploy`, `security`, or `paths` for the project's own patterns.
    pub category: String,
    /// What put the diff in it: changed paths, or the reviewer's flagged findings.
    pub evidence: Vec<String>,
}

/// Why the pipeline stopped short of a merge. Each is shown on the issue page
/// as it reads. The first group is the merge gate's; the second is what can
/// stop a stage before the gate is ever reached.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StopReason {
    /// The switch is off: the default.
    AutoMergeOff,
    /// The project wants a person to press merge whatever the switch says.
    PersonRequired,
    /// A cloud workspace never merges by itself: its GitHub token is the
    /// workspace's, not the reader's own.
    CloudWorkspace,
    ProtectedCategory { hits: Vec<ProtectedHit> },
    NoVerdict { detail: String },
    /// The reviewed commit is not the pull request's head any more.
    HeadMoved { reviewed: String, head: String },
    OpenFindings { count: usize, worst: Severity },
    ChangesRequested,
    /// The diff called for a security pass and the reviewer did not report one.
    SecurityPassMissing { areas: Vec<String> },
    /// The reviewer ran the project's checks on the reviewed commit and they
    /// failed, whatever its verdict says.
    ReviewChecksFailed { note: Option<String> },
    /// Reviewed by reading only, and nothing else ran the tests either: no CI,
    /// and no local check command TerminalX ran.
    ReviewChecksNotRun,
    ChecksFailed { names: Vec<String> },
    /// Checks that did not finish within the wait limit.
    ChecksStalled { names: Vec<String>, minutes: u32 },
    /// GitHub would not let this token read the commit's checks: a cloud
    /// workspace's (`workspace`), or the reader's own.
    ChecksUnreadable { workspace: bool },
    Conflicts,
    Draft,
    /// Branch protection wants an approving review TerminalX will not give itself.
    ReviewRequired,
    /// Branch protection blocks the merge for a reason GitHub did not break down.
    Blocked,
    /// The base branch moved and the repository requires the branch up to date.
    Behind,
    PullRequestClosed,
    /// GitHub refused the merge; its own words.
    MergeRefused { message: String },

    /// The author says the work is not finished; its own reason.
    AuthorNotDone { detail: String },
    /// The bug could not be reproduced before editing production code.
    BugNotReproducible { detail: String },
    /// A feature plan is ready and waits for human approval before branching or editing.
    PlanApproval,
    LocalChecksFailed,
    UncommittedChanges { files: Vec<String> },
    /// The branch has no commit the base does not.
    NothingToReview,
    /// The review asked for changes and the author's turn ended without any.
    NoChangesMade,
    /// The checkout is not as it was when the review began, so the verdict
    /// is for something else.
    ReviewerChangedWorkspace { detail: String },
    /// The author's checkout is not on the pipeline's branch any more.
    WorkspaceMoved { expected: String, found: String },
    /// A session's turn ended without finishing: interrupted, or its agent quit.
    SessionStopped { role: String, detail: String },
    /// Still not clean after the last allowed review.
    RoundLimit { rounds: u32, count: usize, worst: Option<Severity> },
    /// The last allowed review approved `reviewed`, and the branch then
    /// moved to `head` with commits that review could not carry to: `why`
    /// says what kept it (more than merges of the base, the security pass
    /// rule, checks that failed, or a comparison that could not be made).
    MovedAfterFinalReview {
        reviewed: String,
        head: String,
        rounds: u32,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        why: String,
    },
    /// A step failed for a reason of its own (push refused, GitHub unreachable).
    Failed { step: String, message: String },
}

/// What a checkout on no branch is found on.
pub const NO_BRANCH: &str = "no branch";

fn short(commit: &str) -> &str {
    &commit[..commit.len().min(10)]
}

fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// A list a sentence can hold: the first few, then how many more.
pub(super) fn some(items: &[String]) -> String {
    const SHOWN: usize = 4;
    let mut text = items.iter().take(SHOWN).cloned().collect::<Vec<_>>().join(", ");
    if items.len() > SHOWN {
        text.push_str(&format!(" and {} more", items.len() - SHOWN));
    }
    text
}

/// The category of a fix for failed checks that deleted tests. Not a setting:
/// a check that passes because a test is gone is always for a person to judge.
pub const TESTS_REMOVED: &str = "testsRemoved";

/// What the hits are, as the end of a sentence.
pub(super) fn protected_phrase(hits: &[ProtectedHit]) -> String {
    let (removed, changed): (Vec<_>, Vec<_>) = hits.iter().partition(|hit| hit.category == TESTS_REMOVED);
    let mut parts: Vec<String> = removed.into_iter().map(category_phrase).collect();
    if !changed.is_empty() { parts.push(format!("it changes {}", changed.into_iter().map(category_phrase).collect::<Vec<_>>().join("; "))); }
    parts.join("; ")
}

pub(super) fn category_phrase(hit: &ProtectedHit) -> String {
    let what = match hit.category.as_str() {
        "migrations" => "database migrations",
        "deploy" => "deploy configuration",
        "security" => "something the security pass flagged",
        TESTS_REMOVED => return format!("a CI fix deleted {} ({})", if hit.evidence.len() == 1 { "a test file" } else { "test files" }, some(&hit.evidence)),
        _ => "paths this project protects",
    };
    format!("{what} ({})", some(&hit.evidence))
}

impl StopReason {
    /// The reason as the issue page and the record say it.
    pub fn describe(&self) -> String {
        match self {
            Self::AutoMergeOff => "Reviewed, checks passed. Automatic merge is off for this issue.".into(),
            Self::PersonRequired => "Reviewed, checks passed. This project has a person do the merge.".into(),
            Self::CloudWorkspace => "Reviewed, checks passed. A person merges this one: on GitHub, or from its issue page in TerminalX with your own GitHub sign-in.".into(),
            Self::ProtectedCategory { hits } => format!("Reviewed, checks passed. A person merges this one: {}.", protected_phrase(hits)),
            Self::NoVerdict { detail } => format!("There is no usable verdict from the reviewer. {detail}"),
            Self::HeadMoved { reviewed, head } => format!("The branch moved to {} after the review of {}. The new commit has not been reviewed.", short(head), short(reviewed)),
            Self::OpenFindings { count: n, worst } => format!("{} of medium severity or higher {} open (worst: {}).", count(*n, "finding", "findings"), if *n == 1 { "is" } else { "are" }, worst.label()),
            Self::ChangesRequested => "The reviewer asked for changes.".into(),
            Self::SecurityPassMissing { areas } => format!("The change touches {} and the reviewer reported no security pass.", some(areas)),
            Self::ReviewChecksFailed { note } => match note.as_deref().map(str::trim).filter(|note| !note.is_empty()) {
                Some(note) => format!("The reviewer's checks failed on the reviewed commit: {}.", note.trim_end_matches('.')),
                None => "The reviewer's checks failed on the reviewed commit.".into(),
            },
            Self::ReviewChecksNotRun => "Reviewed by reading only, tests not run, and this project has no CI to run them. A person merges this one.".into(),
            Self::ChecksFailed { names } => format!("{} failed on the reviewed commit: {}.", if names.len() == 1 { "A check" } else { "Checks" }, some(names)),
            Self::ChecksStalled { names, minutes } => format!("Checks have not finished after {minutes} minutes: {}.", some(names)),
            Self::ChecksUnreadable { workspace: true } => "Reviewed. GitHub does not let the workspace read this commit's checks, so they are read with your own GitHub sign-in when you press Merge.".into(),
            Self::ChecksUnreadable { workspace: false } => "GitHub did not let your sign-in read the checks on this commit, so nothing is merged on them.".into(),
            Self::Conflicts => "The pull request conflicts with its base branch.".into(),
            Self::Draft => "The pull request is a draft.".into(),
            Self::ReviewRequired => "GitHub requires an approving review before this can merge. TerminalX does not approve its own pull requests.".into(),
            Self::Blocked => "Branch protection is blocking the merge.".into(),
            Self::Behind => "The branch is behind its base, and the repository requires it up to date before merging.".into(),
            Self::PullRequestClosed => "The pull request was closed without merging.".into(),
            Self::MergeRefused { message } => format!("GitHub refused the merge: {message}"),
            Self::AuthorNotDone { detail } => format!("The author session has not reported the work done. {detail}"),
            Self::BugNotReproducible { detail } => match detail.trim() {
                "" => "The bug could not be reproduced.".into(),
                text => format!("The bug could not be reproduced. {text}"),
            },
            Self::PlanApproval => "No branch has been started yet.".into(),
            Self::LocalChecksFailed => "The author session reports that the project's checks did not pass.".into(),
            Self::UncommittedChanges { files } => format!("The workspace has uncommitted changes in {}: {}. Commit or discard them.", count(files.len(), "file", "files"), some(files)),
            Self::NothingToReview => "The branch has no commits of its own, so there is nothing to open a pull request for.".into(),
            Self::NoChangesMade => "The author session ended its turn without changing anything in response to the review.".into(),
            Self::ReviewerChangedWorkspace { detail } => format!("The workspace changed while it was being reviewed, so the verdict does not count: {detail}"),
            Self::WorkspaceMoved { expected, found } if found == NO_BRANCH => format!("The session's checkout is on no branch: a commit is checked out by itself, and it has work that no branch holds. Nothing was pushed. Put the work on {expected} (`git switch {expected}`, then `git cherry-pick` what was committed), or ask the session to, then press Try again."),
            Self::WorkspaceMoved { expected, found } => format!("The session's checkout is on {found}, not on {expected}, the branch this pull request is opened from. Nothing was pushed."),
            Self::SessionStopped { role, detail } => format!("The {role} session stopped before it finished. {detail}"),
            Self::RoundLimit { rounds, count: n, worst } => match worst {
                Some(worst) => format!("Still not clean after {}: {} of medium severity or higher {} (worst: {}).", count(*rounds as usize, "review", "reviews"), count(*n, "finding", "findings"), if *n == 1 { "remains" } else { "remain" }, worst.label()),
                None => format!("The reviewer still asks for changes after {}.", count(*rounds as usize, "review", "reviews")),
            },
            Self::MovedAfterFinalReview { reviewed, head, rounds, why } => match why.trim().trim_end_matches('.') {
                "" => format!("The branch moved to {} after the final review ({rounds} of {rounds}) approved {}, and the new head needs a review of its own. Allow one more review of the new head.", short(head), short(reviewed)),
                why => format!("The branch moved to {} after the final review ({rounds} of {rounds}) approved {}, and that review does not carry to the new head: {why}. Allow one more review of the new head.", short(head), short(reviewed)),
            },
            Self::Failed { step, message } => format!("{step} did not work: {message}"),
        }
    }
}

/// What a wait names when every check reported passed and nothing on GitHub
/// says whether that is all of them: no required check, no Actions run and no
/// check suite. It may never end by itself.
pub const MORE_CHECKS: &str = "whether more checks will come";

/// What a person can do about [`MORE_CHECKS`].
pub const MORE_CHECKS_NOTE: &str = "The checks reported so far passed, but GitHub does not say whether more will come. Mark a check as required on GitHub, or merge there yourself.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Wait {
    Checks(Vec<String>),
    /// GitHub has not finished working out whether the branch merges.
    Mergeability,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Gate {
    /// Merge this exact commit.
    Merge { commit: String },
    /// Someone merged it already.
    Merged,
    Wait(Wait),
    /// Reviewed, checks passed, mergeable, and TerminalX will not merge it itself.
    ReadyToMerge(StopReason),
    NeedsYou(StopReason),
}

pub struct Facts<'a> {
    pub auto_merge: bool,
    pub require_person: bool,
    /// Decided in a cloud workspace's runtime, which never merges.
    pub cloud: bool,
    pub verdict: Option<&'a Verdict>,
    pub pr: &'a PrSnapshot,
    /// The areas TerminalX saw the diff touch that call for a security pass.
    pub security_areas: &'a [String],
    pub protected: &'a [ProtectedHit],
    /// Explicit project policy for repositories with no CI.
    pub allow_no_ci: bool,
    /// Where there is no CI, someone other than the reviewer stands for the
    /// tests on this head: TerminalX's run of the project's local check
    /// command passed on it, or a person is merging it.
    pub checks_vouched: bool,
    /// Checks the project says never gate a merge. They only apply to checks
    /// branch protection does not require.
    pub ignored_checks: &'a [String],
}

/// A verdict that lets a merge go ahead: "merge", and nothing open at medium
/// severity or above.
pub fn verdict_blocker(verdict: &Verdict) -> Option<StopReason> {
    let open: Vec<&super::verdict::Finding> = verdict.findings.iter().filter(|finding| finding.severity >= Severity::Medium).collect();
    if let Some(worst) = open.iter().map(|finding| finding.severity).max() {
        return Some(StopReason::OpenFindings { count: open.len(), worst });
    }
    (verdict.decision != Decision::Merge).then_some(StopReason::ChangesRequested)
}

fn ignored(name: &str, patterns: &[String]) -> bool {
    let name = name.to_ascii_lowercase();
    patterns.iter().map(|pattern| pattern.trim().to_ascii_lowercase()).any(|pattern| !pattern.is_empty() && name.contains(&pattern))
}

/// The names of the checks a merge of this commit waits on, as
/// [`gating_checks`] counts them: those branch protection requires, or,
/// where it names none, every check on the commit the project does not
/// ignore. Sorted, each once.
pub fn gating_names(pr: &PrSnapshot, ignored_checks: &[String]) -> Vec<String> {
    let mut names: Vec<String> = match pr.required_checks.as_deref().filter(|required| !required.is_empty()) {
        Some(required) => required.to_vec(),
        None => pr.checks.iter().filter(|check| !ignored(&check.name, ignored_checks)).map(|check| check.name.clone()).collect(),
    };
    names.sort();
    names.dedup();
    names
}

/// The checks that gate this commit, as (failed, pending) names.
pub(super) fn gating_checks(pr: &PrSnapshot, ignored_checks: &[String]) -> (Vec<String>, Vec<String>) {
    let mut failed = Vec::new();
    let mut pending = Vec::new();
    let mut sort = |name: &str, state: &str| match check_bucket(state) {
        CheckBucket::Pass => {}
        CheckBucket::Fail => failed.push(name.to_string()),
        CheckBucket::Pending => pending.push(name.to_string()),
    };
    match pr.required_checks.as_deref().filter(|required| !required.is_empty()) {
        Some(required) => {
            for name in required {
                // A check may run more than once on a commit; any failing run fails it.
                let runs: Vec<&crate::github::PrCheck> = pr.checks.iter().filter(|check| &check.name == name).collect();
                match runs.iter().map(|check| check_bucket(&check.state)).max_by_key(|bucket| match bucket {
                    CheckBucket::Fail => 2,
                    CheckBucket::Pending => 1,
                    CheckBucket::Pass => 0,
                }) {
                    Some(CheckBucket::Pass) => {}
                    Some(CheckBucket::Fail) => sort(name, "failure"),
                    // Required and not reported on this commit yet.
                    Some(CheckBucket::Pending) | None => sort(name, "pending"),
                }
            }
        }
        None => {
            for check in pr.checks.iter().filter(|check| !ignored(&check.name, ignored_checks)) {
                sort(&check.name, &check.state);
            }
        }
    }
    failed.sort();
    failed.dedup();
    pending.sort();
    pending.dedup();
    (failed, pending)
}

/// Decide. The order is the order a reader would want the reasons in: what is
/// wrong with the change first, then what GitHub still has to say, and only
/// then the switches that hold back a change with nothing wrong with it.
/// Explicit local-only policy substitutes local evidence only when none of the
/// checks reported on the commit is required, and the base branch requires
/// none that has yet to report. That is asked of GitHub (`base_requires_checks`)
/// where the local evidence would change the answer, and nowhere else.
/// Unreadable protection, blocked merges and required hosted checks still use
/// the unchanged gate.
pub fn decide_with_local(facts: &Facts<'_>, local_only_passed: bool, base_requires_checks: impl FnOnce() -> Result<bool>) -> Gate {
    let hosted = decide(facts);
    if !local_only_passed || facts.pr.checks_unread || !facts.pr.required_checks.as_ref().is_some_and(Vec::is_empty) || facts.pr.validation.is_none() {
        return hosted;
    }
    let mut pr = facts.pr.clone();
    pr.checks.clear();
    pr.validation = Some(Vec::new());
    let local = decide(&Facts { pr: &pr, allow_no_ci: true, checks_vouched: true, ..*facts });
    if local == hosted {
        return hosted;
    }
    match base_requires_checks() {
        Ok(false) => local,
        Ok(true) => hosted,
        Err(error) => {
            log::warn!("whether {} requires checks on {}: {error:#}", facts.pr.url, facts.pr.base);
            hosted
        }
    }
}

pub fn decide(facts: &Facts<'_>) -> Gate {
    let pr = facts.pr;
    match pr.state.as_str() {
        "MERGED" => return Gate::Merged,
        "CLOSED" => return Gate::NeedsYou(StopReason::PullRequestClosed),
        _ => {}
    }
    let Some(verdict) = facts.verdict else {
        return Gate::NeedsYou(StopReason::NoVerdict { detail: "The pull request has not been reviewed.".into() });
    };
    if !same_commit(&verdict.commit, &pr.head_sha) {
        return Gate::NeedsYou(StopReason::HeadMoved { reviewed: verdict.commit.clone(), head: pr.head_sha.clone() });
    }
    if let Some(reason) = verdict_blocker(verdict) {
        return Gate::NeedsYou(reason);
    }
    if !facts.security_areas.is_empty() && verdict.security_pass == SecurityPass::NotNeeded {
        return Gate::NeedsYou(StopReason::SecurityPassMissing { areas: facts.security_areas.to_vec() });
    }
    if verdict.checks == Some(ReviewChecks::Failed) {
        return Gate::NeedsYou(StopReason::ReviewChecksFailed { note: verdict.checks_note.clone() });
    }
    if pr.is_draft || pr.merge_state == "DRAFT" {
        return Gate::NeedsYou(StopReason::Draft);
    }
    if pr.mergeable == "CONFLICTING" || pr.merge_state == "DIRTY" {
        return Gate::NeedsYou(StopReason::Conflicts);
    }
    // Checks that could not be read are neither failing nor passing.
    let (failed, pending) = if pr.checks_unread { (Vec::new(), Vec::new()) } else { gating_checks(pr, facts.ignored_checks) };
    if !failed.is_empty() {
        return Gate::NeedsYou(StopReason::ChecksFailed { names: failed });
    }
    if !pending.is_empty() {
        return Gate::Wait(Wait::Checks(pending));
    }
    if pr.mergeable != "MERGEABLE" {
        return Gate::Wait(Wait::Mergeability);
    }
    if matches!(pr.review_decision.as_deref(), Some("REVIEW_REQUIRED" | "CHANGES_REQUESTED")) {
        return Gate::NeedsYou(StopReason::ReviewRequired);
    }
    match pr.merge_state.as_str() {
        "BEHIND" => return Gate::NeedsYou(StopReason::Behind),
        // GitHub says BLOCKED while required checks run or fail, too: with
        // the checks unread that says nothing more than that they are unread.
        "BLOCKED" if !pr.checks_unread => return Gate::NeedsYou(StopReason::Blocked),
        "BLOCKED" | "CLEAN" | "UNSTABLE" | "HAS_HOOKS" => {}
        _ => return Gate::Wait(Wait::Mergeability),
    }
    // Nothing merges on checks nobody read. In a cloud workspace a person
    // merges anyway, and their own sign-in reads them first.
    if pr.checks_unread {
        return if facts.cloud { Gate::ReadyToMerge(StopReason::ChecksUnreadable { workspace: true }) } else { Gate::NeedsYou(StopReason::ChecksUnreadable { workspace: false }) };
    }
    match &pr.validation {
        None => return Gate::Wait(Wait::Checks(vec!["workflow and check-suite evidence".into()])),
        Some(validation) => {
            // Producer completion is independent of the check-name policy:
            // required/ignored names cannot hide jobs not published yet.
            let pending: Vec<_> = validation.iter().filter(|check| check_bucket(&check.state) == CheckBucket::Pending).map(|check| check.name.clone()).collect();
            if !pending.is_empty() {
                return Gate::Wait(Wait::Checks(pending));
            }
            let failed: Vec<_> = validation.iter().filter(|check| check_bucket(&check.state) == CheckBucket::Fail).map(|check| check.name.clone()).collect();
            if !failed.is_empty() {
                return Gate::NeedsYou(StopReason::ChecksFailed { names: failed });
            }
            if !pr.checks.is_empty() && validation.is_empty() && pr.required_checks.as_ref().is_none_or(|checks| checks.is_empty()) {
                return Gate::Wait(Wait::Checks(vec![MORE_CHECKS.into()]));
            }
            if pr.checks.is_empty() && (!facts.allow_no_ci || !validation.is_empty()) {
                return Gate::Wait(Wait::Checks(vec!["checks on the reviewed commit (or explicit allowNoCi policy)".into()]));
            }
        }
    }
    // Ahead of the project's own holds: in a cloud workspace none of them is
    // what stands between this change and a merge.
    if facts.cloud {
        return Gate::ReadyToMerge(StopReason::CloudWorkspace);
    }
    // Past the checks with none reported at all, which only no-CI policy
    // allows: a review by reading alone is then all the evidence there is.
    if pr.checks.is_empty() && !facts.checks_vouched && verdict.checks == Some(ReviewChecks::NotRun) {
        return Gate::ReadyToMerge(StopReason::ReviewChecksNotRun);
    }
    if !facts.protected.is_empty() {
        return Gate::ReadyToMerge(StopReason::ProtectedCategory { hits: facts.protected.to_vec() });
    }
    if facts.require_person {
        return Gate::ReadyToMerge(StopReason::PersonRequired);
    }
    if !facts.auto_merge {
        return Gate::ReadyToMerge(StopReason::AutoMergeOff);
    }
    Gate::Merge { commit: pr.head_sha.clone() }
}

/// Decide for a cloud workspace whose automation has verified results merged
/// (`ticket::TicketRun::verified`). [`Gate::Merge`] is then no merge yet but
/// the right to ask the server for one, which reads GitHub again and decides
/// for itself. Every rule of [`decide`] holds, whatever `facts` says of the
/// cloud and the switch, and three more: a flagged security pass is a
/// person's even with its findings below medium, a change no check ran on is
/// never asked about, and checks this workspace may not read are not taken as
/// passed because somebody else could read them.
pub fn decide_verified(facts: &Facts<'_>) -> Gate {
    let decision = decide(&Facts { cloud: false, auto_merge: true, ..*facts });
    if decision == Gate::NeedsYou(StopReason::ChecksUnreadable { workspace: false }) {
        return Gate::ReadyToMerge(StopReason::ChecksUnreadable { workspace: true });
    }
    let (Gate::Merge { .. }, Some(verdict)) = (&decision, facts.verdict) else { return decision };
    if verdict.security_flagged() {
        let hit = ProtectedHit { category: "security".into(), evidence: vec!["The security pass flagged this change.".into()] };
        return Gate::ReadyToMerge(StopReason::ProtectedCategory { hits: vec![hit] });
    }
    if facts.pr.checks.is_empty() && !facts.checks_vouched {
        return Gate::NeedsYou(StopReason::Failed { step: "Verifying the result".into(), message: "neither GitHub nor the automation's check command ran a check on this commit".into() });
    }
    decision
}

/// How long an App is waited for that checked the branch, and none of the last
/// pull requests: one that will check a commit puts its run in sooner.
const QUIET_APPS_WAIT: TimeDelta = TimeDelta::minutes(10);

/// The Apps a merge did not wait for.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LeftOut {
    pub never: Vec<String>,
    pub on_branch_only: Vec<String>,
}

impl LeftOut {
    pub fn is_empty(&self) -> bool { self.never.is_empty() && self.on_branch_only.is_empty() }
}

/// `decide`, and once more without the Apps that check nothing here where
/// nothing but their suites is waited for. GitHub opens a suite for every App
/// that may write checks, on every commit, so waiting for one would hold every
/// merge there. `quiet` says which those are. Not read: they are waited for.
/// `first_seen` stands in for the beginning of a suite GitHub gives none of.
pub fn decide_past_quiet_apps(pr: &mut PrSnapshot, now: DateTime<Utc>, first_seen: Option<DateTime<Utc>>, decide: impl Fn(&PrSnapshot) -> Gate, quiet: impl FnOnce() -> Result<QuietApps>) -> (Gate, LeftOut) {
    let decision = decide(pr);
    let announced = match &decision {
        Gate::Wait(Wait::Checks(names)) => only_announced(pr, names).map(|apps| apps.into_iter().map(String::from).collect::<Vec<_>>()),
        _ => None,
    };
    let Some(announced) = announced else { return (decision, LeftOut::default()) };
    let quiet = match quiet() {
        Ok(quiet) => quiet,
        Err(error) => {
            log::warn!("which Apps check {}: {error:#}", pr.url);
            return (decision, LeftOut::default());
        }
    };
    let had_its_time = |app: &String| pr.validation.iter().flatten().filter(|check| check.silent.as_ref() == Some(app)).all(|check| {
        let began = check.announced_at.as_deref().and_then(|at| DateTime::parse_from_rfc3339(at).ok()).map(|at| at.with_timezone(&Utc)).or(first_seen);
        began.is_some_and(|began| now - began >= QUIET_APPS_WAIT)
    });
    let left_out = LeftOut {
        never: announced.iter().filter(|app| quiet.never.contains(*app)).cloned().collect(),
        on_branch_only: announced.iter().filter(|app| quiet.on_branch_only.contains(*app) && had_its_time(app)).cloned().collect(),
    };
    if left_out.is_empty() { return (decision, left_out); }
    pr.leave_out_silent_suites_of(&left_out.never.iter().chain(&left_out.on_branch_only).cloned().collect());
    (decide(pr), left_out)
}

/// The Apps whose suites are all that `names` waits for, when nothing was put
/// in any of them.
pub fn only_announced<'a>(pr: &'a PrSnapshot, names: &[String]) -> Option<Vec<&'a str>> {
    let mut apps = names
        .iter()
        .map(|name| pr.validation.iter().flatten().find(|check| check.name == *name)?.silent.as_deref())
        .collect::<Option<Vec<_>>>()?;
    apps.sort_unstable();
    apps.dedup();
    (!apps.is_empty()).then_some(apps)
}

/// Two spellings of one commit. A reviewer may abbreviate; seven characters is
/// the shortest Git itself prints.
pub fn same_commit(a: &str, b: &str) -> bool {
    let (a, b) = (a.trim().to_ascii_lowercase(), b.trim().to_ascii_lowercase());
    let hex = |value: &str| value.len() >= 7 && value.chars().all(|ch| ch.is_ascii_hexdigit());
    hex(&a) && hex(&b) && (a.starts_with(&b) || b.starts_with(&a))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::github::PrCheck;
    use crate::issue_pipeline::verdict::Finding;

    pub(crate) const HEAD: &str = "1111111111111111111111111111111111111111";
    pub(crate) const NEXT: &str = "2222222222222222222222222222222222222222";

    pub(crate) fn check(name: &str, state: &str) -> PrCheck {
        PrCheck { name: name.into(), state: state.into(), url: None, actions: None, ..Default::default() }
    }

    pub(crate) fn clean_pr() -> PrSnapshot {
        PrSnapshot {
            number: 7,
            url: "https://github.com/acme/widgets/pull/7".into(),
            title: "Fix login timeout".into(),
            body: "Closes #11".into(),
            state: "OPEN".into(),
            is_draft: false,
            base: "main".into(),
            head: "raccoon/11-fix-login-timeout".into(),
            head_sha: HEAD.into(),
            head_repository: Some("acme/widgets".into()),
            mergeable: "MERGEABLE".into(),
            merge_state: "CLEAN".into(),
            review_decision: None,
            checks: vec![check("build", "success"), check("lint", "skipped")],
            required_checks: None,
            checks_unread: false,
            validation: Some(vec![check("CI", "success")]),
        }
    }

    pub(crate) fn merge_verdict(commit: &str) -> Verdict {
        Verdict { commit: commit.into(), decision: Decision::Merge, security_pass: SecurityPass::NotNeeded, findings: Vec::new(), checks: Some(ReviewChecks::Passed), checks_note: None, round: 1, at: "2026-10-12T00:00:00.000Z".into(), carried_from: None }
    }

    fn finding(severity: Severity) -> Finding {
        Finding { severity, title: "Something".into(), detail: None, file: None, line: None, security: false }
    }

    struct Case {
        auto_merge: bool,
        require_person: bool,
        cloud: bool,
        verdict: Option<Verdict>,
        pr: PrSnapshot,
        security_areas: Vec<String>,
        protected: Vec<ProtectedHit>,
        ignored_checks: Vec<String>,
        allow_no_ci: bool,
        checks_vouched: bool,
    }

    impl Case {
        /// Everything in order and the switch on: the one case that merges.
        fn clean() -> Self {
            Self { auto_merge: true, require_person: false, cloud: false, verdict: Some(merge_verdict(HEAD)), pr: clean_pr(), security_areas: Vec::new(), protected: Vec::new(), ignored_checks: Vec::new(), allow_no_ci: false, checks_vouched: false }
        }

        fn decide(&self) -> Gate {
            decide(&Facts {
                auto_merge: self.auto_merge,
                require_person: self.require_person,
                cloud: self.cloud,
                verdict: self.verdict.as_ref(),
                pr: &self.pr,
                security_areas: &self.security_areas,
                protected: &self.protected,
                ignored_checks: &self.ignored_checks,
                allow_no_ci: self.allow_no_ci,
                checks_vouched: self.checks_vouched,
            })
        }
    }

    #[test]
    fn local_only_validation_never_bypasses_required_checks_or_unknown_protection() {
        let mut case = Case::clean();
        let local_decision = |case: &Case| decide_with_local(&Facts {
            auto_merge: case.auto_merge, require_person: case.require_person, cloud: case.cloud,
            verdict: case.verdict.as_ref(), pr: &case.pr, security_areas: &case.security_areas,
            protected: &case.protected, ignored_checks: &case.ignored_checks, allow_no_ci: false, checks_vouched: false,
        }, true, || Ok(false));
        case.pr.checks = vec![check("build", "failure")];
        case.pr.required_checks = Some(vec!["build".into()]);
        assert!(matches!(local_decision(&case), Gate::NeedsYou(StopReason::ChecksFailed { .. })));
        case.pr.required_checks = None;
        assert!(matches!(local_decision(&case), Gate::NeedsYou(StopReason::ChecksFailed { .. })));
        case.pr.required_checks = Some(Vec::new());
        assert!(matches!(local_decision(&case), Gate::Merge { .. }));
        // TerminalX's own run of the checks stands for them where the reviewer only read the code.
        case.verdict.as_mut().unwrap().checks = Some(ReviewChecks::NotRun);
        assert!(matches!(local_decision(&case), Gate::Merge { .. }));
        case.pr.merge_state = "BLOCKED".into();
        assert!(matches!(local_decision(&case), Gate::NeedsYou(StopReason::Blocked)));
        case.pr.merge_state = "CLEAN".into();
        case.pr.checks_unread = true;
        assert!(matches!(local_decision(&case), Gate::NeedsYou(StopReason::ChecksUnreadable { .. })));
    }

    /// `gh` names the required checks among those that have reported.
    #[test]
    fn a_required_check_that_has_not_reported_is_asked_for_before_local_checks_stand_for_the_hosted_ones() {
        let asked = std::cell::Cell::new(0);
        let decision = |case: &Case, local_only_passed: bool, requires: Result<bool>| {
            asked.set(0);
            decide_with_local(&Facts {
                auto_merge: case.auto_merge, require_person: case.require_person, cloud: case.cloud,
                verdict: case.verdict.as_ref(), pr: &case.pr, security_areas: &case.security_areas,
                protected: &case.protected, ignored_checks: &case.ignored_checks, allow_no_ci: false, checks_vouched: false,
            }, local_only_passed, || { asked.set(asked.get() + 1); requires })
        };
        let failed = |gate: &Gate| matches!(gate, Gate::NeedsYou(StopReason::ChecksFailed { .. }));
        let mut case = Case::clean();
        case.pr.checks = vec![check("coverage", "failure")];
        case.pr.required_checks = Some(Vec::new());
        assert!(matches!(decision(&case, true, Ok(false)), Gate::Merge { .. }));
        assert_eq!(asked.get(), 1);
        assert!(failed(&decision(&case, true, Ok(true))), "required, and not there yet");
        assert!(failed(&decision(&case, true, Err(anyhow::anyhow!("HTTP 502")))), "nobody knows");
        // Not where local checks do not stand for anything, or would change nothing.
        assert!(failed(&decision(&case, false, Ok(false))));
        assert_eq!(asked.get(), 0);
        case.pr.merge_state = "DRAFT".into();
        assert!(matches!(decision(&case, true, Ok(false)), Gate::NeedsYou(StopReason::Draft)));
        assert_eq!(asked.get(), 0);
    }

    #[test]
    fn a_clean_pull_request_merges_the_reviewed_commit_only_with_the_switch_on() {
        let mut case = Case::clean();
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        // An abbreviated commit in the verdict is still that commit.
        case.verdict = Some(merge_verdict(&HEAD[..10]));
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        // The default: reviewed, green, and left for a person.
        case.auto_merge = false;
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::AutoMergeOff));
    }

    #[test]
    fn a_cloud_workspace_stops_a_clean_pull_request_at_ready_to_merge_whatever_the_switches_say() {
        let mut case = Case { cloud: true, ..Case::clean() };
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::CloudWorkspace));
        // It is the reason given even where the project's own holds apply too.
        case.require_person = true;
        case.protected = vec![ProtectedHit { category: "migrations".into(), evidence: vec!["db/migrations/0042.sql".into()] }];
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::CloudWorkspace));
        // Everything that makes a merge wrong still comes first.
        case.pr.head_sha = NEXT.into();
        assert!(matches!(case.decide(), Gate::NeedsYou(StopReason::HeadMoved { .. })));
        case.pr = clean_pr();
        case.pr.checks = vec![check("build", "failure")];
        assert!(matches!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { .. })));
        case.pr = clean_pr();
        case.pr.state = "MERGED".into();
        assert_eq!(case.decide(), Gate::Merged);
    }

    #[test]
    fn a_verified_result_is_asked_about_only_when_every_rule_holds() {
        let verified = |case: &Case| decide_verified(&Facts {
            // As the engine passes them for a cloud workspace: neither may matter.
            auto_merge: false, cloud: true,
            require_person: case.require_person, verdict: case.verdict.as_ref(), pr: &case.pr, security_areas: &case.security_areas,
            protected: &case.protected, ignored_checks: &case.ignored_checks, allow_no_ci: case.allow_no_ci, checks_vouched: case.checks_vouched,
        });
        assert_eq!(verified(&Case::clean()), Gate::Merge { commit: HEAD.into() });
        type Change = fn(&mut Case);
        let refusals: [(&str, Change); 19] = [
            ("no review", |case| case.verdict = None),
            ("a review of another commit", |case| case.pr.head_sha = NEXT.into()),
            ("changes asked for", |case| case.verdict.as_mut().unwrap().decision = Decision::Changes),
            ("an open finding", |case| case.verdict.as_mut().unwrap().findings = vec![finding(Severity::Medium)]),
            ("a security pass owed", |case| case.security_areas = vec!["secrets".into()]),
            ("a flagged security pass", |case| case.verdict.as_mut().unwrap().security_pass = SecurityPass::Flagged),
            ("a low security finding", |case| case.verdict.as_mut().unwrap().findings = vec![Finding { security: true, ..finding(Severity::Low) }]),
            ("the reviewer's checks failed", |case| case.verdict.as_mut().unwrap().checks = Some(ReviewChecks::Failed)),
            ("a failed check", |case| case.pr.checks = vec![check("build", "failure")]),
            ("a running check", |case| case.pr.checks = vec![check("build", "in_progress")]),
            ("no check at all", |case| case.pr.checks.clear()),
            ("checks nobody may read", |case| { case.pr.checks.clear(); case.pr.checks_unread = true; }),
            ("a draft", |case| case.pr.is_draft = true),
            ("a conflict", |case| case.pr.mergeable = "CONFLICTING".into()),
            ("a required review", |case| case.pr.review_decision = Some("REVIEW_REQUIRED".into())),
            ("a protected branch", |case| case.pr.merge_state = "BLOCKED".into()),
            ("a protected path", |case| case.protected = vec![ProtectedHit { category: "migrations".into(), evidence: vec!["db/1.sql".into()] }]),
            ("a project that wants a person", |case| case.require_person = true),
            ("a closed pull request", |case| case.pr.state = "CLOSED".into()),
        ];
        for (what, change) in refusals {
            let mut case = Case::clean();
            change(&mut case);
            assert!(!matches!(verified(&case), Gate::Merge { .. }), "{what}: {:?}", verified(&case));
        }
        // Without any check on GitHub, only the automation's own command that ran on this head will do.
        let mut case = Case::clean();
        case.pr.checks.clear();
        case.pr.validation = Some(Vec::new());
        case.allow_no_ci = true;
        assert!(matches!(verified(&case), Gate::NeedsYou(StopReason::Failed { .. })), "a reviewer's word is not a check that ran");
        case.checks_vouched = true;
        assert_eq!(verified(&case), Gate::Merge { commit: HEAD.into() });
        // Somebody merged it already.
        case.pr.state = "MERGED".into();
        assert_eq!(verified(&case), Gate::Merged);
    }

    #[test]
    fn checks_that_could_not_be_read_never_pass() {
        let mut case = Case::clean();
        case.pr.checks = Vec::new();
        case.pr.checks_unread = true;
        // On this computer nothing is merged on them.
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksUnreadable { workspace: false }));
        case.auto_merge = false;
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksUnreadable { workspace: false }));
        // In a cloud workspace a person merges, and their own sign-in reads the checks first.
        case.cloud = true;
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::ChecksUnreadable { workspace: true }));
        // GitHub reports a branch blocked while its required checks run: unread, that is no more than unread.
        case.pr.merge_state = "BLOCKED".into();
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::ChecksUnreadable { workspace: true }));
        case.cloud = false;
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksUnreadable { workspace: false }));
        case.cloud = true;
        // With the checks read, a block is a block.
        case.pr.checks_unread = false;
        case.pr.checks = vec![check("build", "success")];
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::Blocked));
        case.pr.checks_unread = true;
        case.pr.checks = Vec::new();
        case.pr.merge_state = "CLEAN".into();
        // What can be read still decides first.
        case.pr.mergeable = "CONFLICTING".into();
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::Conflicts));
        case.pr.mergeable = "UNKNOWN".into();
        assert_eq!(case.decide(), Gate::Wait(Wait::Mergeability));
    }

    #[test]
    fn a_head_that_moved_after_the_verdict_is_not_merged() {
        let mut case = Case::clean();
        case.pr.head_sha = NEXT.into();
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::HeadMoved { reviewed: HEAD.into(), head: NEXT.into() }));
        // Nor is a verdict that names no commit at all, or too little of one.
        for vague in ["", "1111", "the latest commit"] {
            case.pr.head_sha = HEAD.into();
            case.verdict = Some(merge_verdict(vague));
            assert!(matches!(case.decide(), Gate::NeedsYou(StopReason::HeadMoved { .. })), "{vague:?}");
        }
    }

    #[test]
    fn no_verdict_is_no_merge() {
        let mut case = Case::clean();
        case.verdict = None;
        assert!(matches!(case.decide(), Gate::NeedsYou(StopReason::NoVerdict { .. })));
    }

    #[test]
    fn an_open_finding_of_medium_or_higher_stops_it_and_a_lower_one_does_not() {
        for severity in [Severity::Medium, Severity::High, Severity::Critical] {
            let mut case = Case::clean();
            // Even under a verdict that says "merge": the findings are what count.
            case.verdict.as_mut().unwrap().findings = vec![finding(Severity::Low), finding(severity)];
            assert_eq!(case.decide(), Gate::NeedsYou(StopReason::OpenFindings { count: 1, worst: severity }), "{severity:?}");
        }
        let mut case = Case::clean();
        case.verdict.as_mut().unwrap().findings = vec![finding(Severity::Low), finding(Severity::Nit)];
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        // A reviewer who asks for changes without a blocking finding is still not saying merge.
        case.verdict.as_mut().unwrap().decision = Decision::Changes;
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChangesRequested));
    }

    #[test]
    fn a_required_security_pass_must_have_been_reported() {
        let mut case = Case::clean();
        case.security_areas = vec!["billing".into()];
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::SecurityPassMissing { areas: vec!["billing".into()] }));
        // A pass that flagged something was still a pass; what it found is judged as findings.
        case.verdict.as_mut().unwrap().security_pass = SecurityPass::Flagged;
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        case.verdict.as_mut().unwrap().security_pass = SecurityPass::Clean;
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
    }

    #[test]
    fn checks_the_reviewer_saw_fail_stop_it_and_a_review_by_reading_alone_needs_ci_or_a_person() {
        let mut case = Case::clean();
        let verdict = case.verdict.as_mut().unwrap();
        verdict.checks = Some(ReviewChecks::Failed);
        verdict.checks_note = Some("2 tests in status::usage fail".into());
        // A "merge" with failing checks is for a person to judge, whatever CI says.
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ReviewChecksFailed { note: Some("2 tests in status::usage fail".into()) }));
        assert_eq!(StopReason::ReviewChecksFailed { note: Some("2 tests in status::usage fail".into()) }.describe(), "The reviewer's checks failed on the reviewed commit: 2 tests in status::usage fail.");

        // Not run, with CI to run the tests: CI is the evidence, and it passed.
        case.verdict.as_mut().unwrap().checks = Some(ReviewChecks::NotRun);
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        // Still running, it waits for them as for any review.
        case.pr.checks = vec![check("build", "in_progress")];
        assert!(matches!(case.decide(), Gate::Wait(_)));
        // With no CI at all, reading alone is not enough for the switch: a person merges it.
        case.pr.checks.clear();
        case.pr.validation = Some(Vec::new());
        case.allow_no_ci = true;
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::ReviewChecksNotRun));
        // Unless TerminalX ran the project's own checks on this head.
        case.checks_vouched = true;
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        case.checks_vouched = false;
        // A reviewer that ran them, or a verdict stored before reviews said, merges as before.
        for checks in [Some(ReviewChecks::Passed), None] {
            case.verdict.as_mut().unwrap().checks = checks;
            assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() }, "{checks:?}");
        }
        // A cloud workspace says why it stops first; a person merges either way.
        case.verdict.as_mut().unwrap().checks = Some(ReviewChecks::NotRun);
        case.cloud = true;
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::CloudWorkspace));
    }

    #[test]
    fn a_failing_check_stops_it_and_a_running_one_waits() {
        let mut case = Case::clean();
        case.pr.checks = vec![check("build", "success"), check("test", "failure"), check("lint", "in_progress")];
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { names: vec!["test".into()] }));
        case.pr.checks = vec![check("build", "success"), check("lint", "in_progress"), check("e2e", "queued")];
        assert_eq!(case.decide(), Gate::Wait(Wait::Checks(vec!["e2e".into(), "lint".into()])));
        for failed in ["failure", "error", "cancelled", "timed_out", "action_required", "startup_failure", "stale"] {
            case.pr.checks = vec![check("build", failed)];
            assert!(matches!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { .. })), "{failed}");
        }
        // A state nobody has seen before is not a pass.
        case.pr.checks = vec![check("build", "something_new")];
        assert_eq!(case.decide(), Gate::Wait(Wait::Checks(vec!["build".into()])));
        // No checks at all is unknown, however long the head has existed.
        case.pr.checks = Vec::new();
        assert!(matches!(case.decide(), Gate::Wait(Wait::Checks(_))));
    }

    #[test]
    fn no_ci_is_explicit_and_never_overrides_validation_or_other_gates() {
        let mut case = Case::clean();
        case.pr.checks.clear();
        case.pr.validation = Some(Vec::new());
        assert!(matches!(case.decide(), Gate::Wait(_)));
        case.allow_no_ci = true;
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        case.pr.validation = None;
        assert!(matches!(case.decide(), Gate::Wait(_)));
        case.pr.validation = Some(vec![check("CI rerun", "queued")]);
        assert!(matches!(case.decide(), Gate::Wait(_)));
        case.pr.validation = Some(Vec::new());
        case.pr.required_checks = Some(vec!["required test".into()]);
        assert_eq!(case.decide(), Gate::Wait(Wait::Checks(vec!["required test".into()])));
        case.pr.required_checks = None;
        case.pr.checks = vec![check("reported CI", "failure")];
        assert!(matches!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { .. })));
        case.pr.checks.clear();
        case.pr.checks_unread = true;
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksUnreadable { workspace: false }));
        case.pr.checks_unread = false;
        case.pr.merge_state = "BLOCKED".into();
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::Blocked));
    }

    #[test]
    fn legacy_statuses_without_producer_completion_need_required_checks() {
        let mut case = Case::clean();
        case.pr.validation = Some(Vec::new());
        case.pr.checks = vec![check("external CI", "success")];
        assert!(matches!(case.decide(), Gate::Wait(_)));
        case.pr.required_checks = Some(vec!["external CI".into()]);
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        case.pr.validation = Some(vec![check("another provider", "requested")]);
        assert!(matches!(case.decide(), Gate::Wait(_)));
    }

    #[test]
    fn required_checks_are_the_ones_that_gate_when_the_branch_names_any() {
        let mut case = Case::clean();
        case.pr.required_checks = Some(vec!["build".into(), "test".into()]);
        // An optional check failing does not gate; GitHub calls the result UNSTABLE.
        case.pr.checks = vec![check("build", "success"), check("test", "success"), check("windows", "failure")];
        case.pr.merge_state = "UNSTABLE".into();
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
        // A required check that has not reported on this commit is still owed.
        case.pr.checks = vec![check("build", "success")];
        assert_eq!(case.decide(), Gate::Wait(Wait::Checks(vec!["test".into()])));
        case.pr.checks = vec![check("build", "success"), check("test", "failure")];
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { names: vec!["test".into()] }));
        // A rerun that passes does not erase a run that failed on the same commit.
        case.pr.checks = vec![check("build", "success"), check("test", "failure"), check("test", "success")];
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { names: vec!["test".into()] }));
        // Ignoring is for optional checks only: a required one cannot be waved through.
        case.ignored_checks = vec!["test".into()];
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { names: vec!["test".into()] }));
    }

    #[test]
    fn a_check_the_project_ignores_does_not_gate_when_nothing_is_required() {
        let mut case = Case::clean();
        case.pr.checks = vec![check("build", "success"), check("desktop-platforms (windows-latest)", "queued")];
        assert_eq!(case.decide(), Gate::Wait(Wait::Checks(vec!["desktop-platforms (windows-latest)".into()])));
        case.ignored_checks = vec!["Windows-latest".into(), "  ".into()];
        assert_eq!(case.decide(), Gate::Merge { commit: HEAD.into() });
    }

    #[test]
    fn conflicts_drafts_and_branch_protection_stop_it() {
        let mut case = Case::clean();
        case.pr.mergeable = "CONFLICTING".into();
        case.pr.merge_state = "DIRTY".into();
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::Conflicts));

        let mut case = Case::clean();
        case.pr.is_draft = true;
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::Draft));

        let mut case = Case::clean();
        case.pr.mergeable = "UNKNOWN".into();
        case.pr.merge_state = "UNKNOWN".into();
        assert_eq!(case.decide(), Gate::Wait(Wait::Mergeability));

        for unknown in ["UNKNOWN", "NEW_STATE", ""] {
            let mut case = Case::clean();
            case.pr.merge_state = unknown.into();
            assert_eq!(case.decide(), Gate::Wait(Wait::Mergeability));
        }

        for (decision, state, reason) in [
            (Some("REVIEW_REQUIRED"), "BLOCKED", StopReason::ReviewRequired),
            (Some("CHANGES_REQUESTED"), "BLOCKED", StopReason::ReviewRequired),
            (Some("APPROVED"), "BLOCKED", StopReason::Blocked),
            (None, "BEHIND", StopReason::Behind),
        ] {
            let mut case = Case::clean();
            case.pr.review_decision = decision.map(String::from);
            case.pr.merge_state = state.into();
            assert_eq!(case.decide(), Gate::NeedsYou(reason), "{decision:?} {state}");
        }
    }

    #[test]
    fn a_protected_category_or_a_project_that_wants_a_person_leaves_it_ready() {
        let hit = ProtectedHit { category: "migrations".into(), evidence: vec!["db/migrations/0042_add.sql".into()] };
        let mut case = Case::clean();
        case.protected = vec![hit.clone()];
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::ProtectedCategory { hits: vec![hit] }));

        let mut case = Case::clean();
        case.require_person = true;
        assert_eq!(case.decide(), Gate::ReadyToMerge(StopReason::PersonRequired));
        // Neither hides something that is actually wrong.
        case.pr.checks = vec![check("build", "failure")];
        assert!(matches!(case.decide(), Gate::NeedsYou(StopReason::ChecksFailed { .. })));
    }

    #[test]
    fn a_pull_request_that_is_no_longer_open_is_reported_as_it_is() {
        let mut case = Case::clean();
        case.pr.state = "MERGED".into();
        assert_eq!(case.decide(), Gate::Merged);
        case.pr.state = "CLOSED".into();
        assert_eq!(case.decide(), Gate::NeedsYou(StopReason::PullRequestClosed));
    }

    #[test]
    fn every_reason_reads_as_a_sentence_a_person_can_act_on() {
        let hit = |category: &str, evidence: &[&str]| ProtectedHit { category: category.into(), evidence: evidence.iter().map(|value| value.to_string()).collect() };
        for (reason, text) in [
            (StopReason::HeadMoved { reviewed: HEAD.into(), head: NEXT.into() }, "The branch moved to 2222222222 after the review of 1111111111. The new commit has not been reviewed."),
            (StopReason::OpenFindings { count: 1, worst: Severity::High }, "1 finding of medium severity or higher is open (worst: high)."),
            (StopReason::OpenFindings { count: 3, worst: Severity::Critical }, "3 findings of medium severity or higher are open (worst: critical)."),
            (StopReason::ChecksFailed { names: vec!["test".into()] }, "A check failed on the reviewed commit: test."),
            (StopReason::ChecksStalled { names: vec!["a".into(), "b".into(), "c".into(), "d".into(), "e".into(), "f".into()], minutes: 60 }, "Checks have not finished after 60 minutes: a, b, c, d and 2 more."),
            (
                StopReason::ProtectedCategory { hits: vec![hit("migrations", &["db/1.sql"]), hit("paths", &["billing/plans.ts"])] },
                "Reviewed, checks passed. A person merges this one: it changes database migrations (db/1.sql); paths this project protects (billing/plans.ts).",
            ),
            (StopReason::UncommittedChanges { files: vec!["a.rs".into()] }, "The workspace has uncommitted changes in 1 file: a.rs. Commit or discard them."),
            (StopReason::RoundLimit { rounds: 3, count: 2, worst: Some(Severity::Medium) }, "Still not clean after 3 reviews: 2 findings of medium severity or higher remain (worst: medium)."),
            (StopReason::RoundLimit { rounds: 1, count: 0, worst: None }, "The reviewer still asks for changes after 1 review."),
            (StopReason::MovedAfterFinalReview { reviewed: HEAD.into(), head: NEXT.into(), rounds: 3, why: "2222222222 is a commit of its own, not a merge of the base branch".into() }, "The branch moved to 2222222222 after the final review (3 of 3) approved 1111111111, and that review does not carry to the new head: 2222222222 is a commit of its own, not a merge of the base branch. Allow one more review of the new head."),
            (StopReason::MovedAfterFinalReview { reviewed: HEAD.into(), head: NEXT.into(), rounds: 3, why: String::new() }, "The branch moved to 2222222222 after the final review (3 of 3) approved 1111111111, and the new head needs a review of its own. Allow one more review of the new head."),
            (StopReason::Failed { step: "Pushing the branch".into(), message: "rejected".into() }, "Pushing the branch did not work: rejected"),
        ] {
            assert_eq!(reason.describe(), text);
        }
    }

    #[test]
    fn a_reason_is_stored_under_its_kind() {
        let stored = serde_json::to_value(StopReason::HeadMoved { reviewed: HEAD.into(), head: NEXT.into() }).unwrap();
        assert_eq!(stored, serde_json::json!({"kind": "headMoved", "reviewed": HEAD, "head": NEXT}));
        assert_eq!(serde_json::to_value(StopReason::AutoMergeOff).unwrap(), serde_json::json!({"kind": "autoMergeOff"}));
        assert_eq!(serde_json::from_value::<StopReason>(stored).unwrap(), StopReason::HeadMoved { reviewed: HEAD.into(), head: NEXT.into() });
    }

    #[test]
    fn commits_compare_by_prefix_and_only_as_hex() {
        assert!(same_commit(HEAD, &HEAD[..7]));
        assert!(same_commit(&HEAD[..12].to_uppercase(), HEAD));
        assert!(!same_commit(HEAD, NEXT));
        assert!(!same_commit(HEAD, &HEAD[..6]));
        assert!(!same_commit("", ""));
        assert!(!same_commit("zzzzzzz", "zzzzzzz"));
    }
}
