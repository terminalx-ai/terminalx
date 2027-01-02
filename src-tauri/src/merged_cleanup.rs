//! Removing a workspace by itself once its pull request has merged.
//!
//! Off unless the reader turns it on, per project. Like the bulk clean-up
//! (`worktree_cleanup.rs`) this runs on the host that owns the worktrees: in
//! the desktop app for local projects, in the workspace runtime for a cloud
//! VM. Whoever drives it says only which projects it is on for and how long
//! the grace period is; everything a removal rests on is read here.
//!
//! [`sweep_fallible`] is one pass. It looks at the worktrees TerminalX made in those
//! projects (never the repository's main directory, a worktree made by hand,
//! a detached HEAD or the default branch) and asks GitHub for the pull
//! request of each one's branch, in one request per project. Only a pull
//! request that is `MERGED` counts: an open one, one closed without merging,
//! or a newer open one on the same branch leaves the worktree alone. A
//! worktree whose pull request merged is then:
//!
//! - **kept**, with the reason in a few words ("2 uncommitted files"), when
//!   any check fails. The checks are the bulk clean-up's inspection (nothing
//!   uncommitted, no commits only on this machine, no ignored local files
//!   other than known build output, no Git operation in progress, not a
//!   protected root, no turn running and no terminal open) followed by the
//!   clean-and-merged check every removal makes (`landed.rs`), which is what
//!   recognises a squash or rebase merge and refuses a branch that holds a
//!   commit the default branch does not. Nothing is ever forced.
//! - **scheduled**: every check passes. It goes once the grace period has
//!   run since the merge was first seen, and since anything last happened in
//!   its sessions if that is later. The grace period only runs while passes
//!   do: after a gap (the app was closed, the machine asleep, the setting
//!   off) it starts again, so nothing goes the moment the app comes back.
//! - **held**: the reader said to keep it.
//! - **removed**, through [`session_ops::remove_workspace`], the one path
//!   every removal takes. That stops the agents that sit idle in it, checks
//!   it again, and removes it without `--force`. Its local branch goes only
//!   while it is still at the commit that was checked. Its branch on the
//!   remote goes only while it still points at the commit that was merged
//!   (the pull request's head): the push that deletes it carries that
//!   commit as a lease, so a branch that moved is refused by the remote
//!   itself, kept, and reported. A remote that cannot be reached leaves the
//!   remote branch and is reported too; the local removal stands.
//!
//! Every removal is written down ([`Record`]: workspace, branch, commit, pull
//! request, what became of each branch), and [`restore`] undoes one while the
//! commit is still in the repository: the branch, the worktree at its old
//! path, the branch on the remote if this deleted it, and the sessions that
//! have not been used since. What is restored is held, so it is not removed
//! again.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::git;
use crate::github::BranchPr;
use crate::issue_pipeline::admission;
use crate::landed::{self, Fetch, Landed};
use crate::session_ops::{self, Confirmation, SessionsFate, WorkspaceRemoval};
use crate::sink::EventSink;
use crate::store::index::{self, SessionEntry};
use crate::worktree_cleanup::{self as cleanup, plural, Activity, Candidate, Host, Listed, Repository, Roots, Verdict};

/// The remote a workspace's branch is pushed to, as everywhere else here.
const REMOTE: &str = "origin";
/// How long the remote may take to say where a branch is, or to delete it.
const REMOTE_TIMEOUT: Duration = Duration::from_secs(30);
/// How many removals are remembered.
const REMEMBERED: usize = 200;
/// No grace period is longer than this, whatever a driver asks for.
const LONGEST_GRACE: i64 = 366 * 24 * 60 * 60;
/// With no pass for this long, nobody was watching: what was waiting to be
/// removed gets a short reopen buffer instead of being deleted immediately on
/// startup, while keeping its original `first_seen` timestamp so normal sleep
/// and restart gaps do not endlessly reset longer grace periods.
const WATCH_GAP: i64 = 15 * 60;
/// Minimum notice given after a watch gap (capped at the configured grace
/// period) so an already-eligible workspace is never deleted the instant the
/// app reopens.
const REOPEN_BUFFER: i64 = 5 * 60;
/// Default idle window (24 hours) for unarchived no-PR zero-diff worktrees.
pub(crate) fn default_stale_grace_seconds() -> u64 {
    24 * 60 * 60
}
/// Deliver each unattended hook's result promptly; never queue hours of scripts
/// behind one RPC. Later passes handle the remaining workspaces.
pub(crate) const ARCHIVES_PER_PASS: usize = 1;

/// One pass at a time on a host: two windows asking at once must not both
/// remove, or both write the ledger.
/// Serializes ledger reads/writes (held only for brief disk I/O, never across
/// network calls, Git fetches, or archive hooks).
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
/// Serializes full sweep passes so two background sweeps do not overlap, while
/// allowing `hold()` and `with_workspace_restore()` to proceed immediately.
static SWEEP_SERIALIZE: Mutex<()> = Mutex::new(());

/// Why automatic cleanup is considering a workspace.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CleanupKind {
    #[default]
    MergedPr,
    StaleNoPr,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrRef {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// The commit that was merged: the pull request's head.
    pub head: String,
}

/// What became of a branch when its workspace was removed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BranchFate {
    Deleted,
    /// It was not there any more (GitHub deletes a merged branch itself when
    /// the repository is set to).
    AlreadyGone,
    /// The remote branch points at another commit than the one that was
    /// merged, so it was kept.
    Moved { at: String },
    Kept { reason: String },
}

/// One removal, so it can be found, and undone, later.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: String,
    pub removed_at: String,
    pub project_path: String,
    pub path: String,
    pub name: String,
    pub branch: String,
    /// The commit the workspace was at.
    pub commit: String,
    #[serde(default)]
    pub kind: CleanupKind,
    pub pr: PrRef,
    pub local_branch: BranchFate,
    pub remote_branch: BranchFate,
    /// The sessions whose conversations were kept and filed under the project.
    pub sessions_kept: Vec<String>,
    pub sessions_deleted: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restored_at: Option<String>,
    /// The folders it checked out when it was a sparse workspace, so an undo
    /// brings it back with them; absent for a full checkout and older records.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sparse_checkout: Option<Vec<String>>,
}

/// A removal with whether it can still be undone.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordView {
    #[serde(flatten)]
    pub record: Record,
    /// Why it cannot be brought back; `None` when it can.
    pub blocked: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Scheduled,
    Kept,
    Held,
    Removed,
}

/// Where one workspace whose pull request merged stands after a pass.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Automatic archive attempts are paused until the checkout/head/script
    /// changes or the reader uses the interactive removal flow.
    pub archive_blocked: bool,
    pub project_path: String,
    pub path: String,
    pub name: String,
    pub branch: String,
    #[serde(default)]
    pub kind: CleanupKind,
    pub pr: PrRef,
    pub phase: Phase,
    /// Why it stays, in a few words. Only when kept.
    pub reason: Option<String>,
    /// The same in full.
    pub detail: Option<String>,
    /// When it goes if nothing changes. Only when scheduled.
    pub due: Option<String>,
    /// The merge was first seen in this pass.
    pub fresh: bool,
    /// The sessions in it.
    pub sessions: Vec<String>,
    /// What was removed. Only when removed.
    pub record: Option<Record>,
}

/// A project whose pull requests could not be read: nothing in it was looked
/// at, so nothing in it goes until they can be.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Unreadable {
    pub project_path: String,
    pub reason: String,
}

/// What one pass found.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Swept {
    pub statuses: Vec<Status>,
    pub unreadable: Vec<Unreadable>,
}

/// What the driver decides: where it is on, and how patient it is.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    /// The projects it is on for, by their path on this host.
    pub projects: Vec<String>,
    /// Delete the conversations of the sessions in a removed workspace too.
    #[serde(default)]
    pub delete_sessions: bool,
    pub grace_seconds: u64,
    /// Also reclaim clean, inactive managed worktrees with no pull request
    /// whose HEAD is already an ancestor of the remote default branch.
    #[serde(default)]
    pub clean_stale_no_pr: bool,
    /// How long an unarchived no-PR zero-diff worktree must sit idle before
    /// automatic removal.
    #[serde(default = "default_stale_grace_seconds")]
    pub stale_grace_seconds: u64,
}

/// The pull request of each branch of the repository at a path; a branch
/// with none is left out.
pub type PullRequests<'a> = &'a dyn Fn(&Path, &[String]) -> anyhow::Result<HashMap<String, BranchPr>>;

/// Everything one pass reads about its host.
#[cfg(test)]
pub struct Sweep<'a> {
    pub host: &'a Host<'a>,
    pub sink: &'a dyn EventSink,
    /// Ends what a session runs, and waits: what the removal dialog's path
    /// does before it removes.
    pub stop: &'a dyn Fn(&SessionEntry),
    pub pull_requests: PullRequests<'a>,
    pub now: DateTime<Utc>,
}

/// Owner-backed sweeps must propagate an unconfirmed process stop into the
/// existing per-workspace refusal report, without recording successful removal.
pub(crate) struct FallibleSweep<'a> {
    pub host: &'a Host<'a>,
    pub sink: &'a dyn EventSink,
    pub stop: &'a dyn Fn(&SessionEntry) -> Result<(), String>,
    pub pull_requests: PullRequests<'a>,
    pub now: DateTime<Utc>,
}

/// A workspace whose pull request was seen merged and that is still there.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchivePause {
    fingerprint: String,
    detail: String,
    failure: Option<crate::archive_script::Failure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Seen {
    project_path: String,
    #[serde(default)]
    kind: CleanupKind,
    pr: PrRef,
    first_seen: String,
    /// Set when a watch gap elapsed while this workspace was waiting, so it
    /// receives a short reopen buffer without discarding `first_seen`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reopened_at: Option<String>,
    /// The reader said to keep this one.
    #[serde(default)]
    held: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archive_pause: Option<ArchivePause>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Ledger {
    /// By the workspace's path on this host.
    seen: BTreeMap<String, Seen>,
    /// Oldest first.
    removed: Vec<Record>,
    /// When the last pass ran while anything was waiting.
    #[serde(skip_serializing_if = "Option::is_none")]
    swept_at: Option<String>,
}

impl Ledger {
    fn file() -> anyhow::Result<PathBuf> {
        Ok(crate::store::root()?.join("merged-cleanup.json"))
    }

    /// A ledger that cannot be read stops the pass: what it holds (a hold,
    /// when a merge was first seen) is not something to guess at.
    fn load() -> anyhow::Result<Self> {
        Ok(crate::store::read_json(&Self::file()?)?.unwrap_or_default())
    }

    fn save(&mut self) -> anyhow::Result<()> {
        let extra = self.removed.len().saturating_sub(REMEMBERED);
        self.removed.drain(..extra);
        crate::store::write_json(&Self::file()?, self)
    }
}

/// Reissue consent in the interactive runner, without rerunning a known failed
/// unattended hook. Read atomically; never take the sweep lock inside removal's
/// admission fence (the sweep acquires those locks in the opposite order).
fn recorded_archive_attempt(mut ledger: Ledger, project: &Path, path: &Path, script: &str) -> anyhow::Result<Option<ArchivePause>> {
    let Some(seen) = ledger.seen.remove(path.to_string_lossy().as_ref()) else { return Ok(None) };
    if crate::paths::canonicalize(&seen.project_path).ok().as_deref() != Some(project) { return Ok(None) }
    let fingerprint = crate::archive_script::fingerprint(path, script)?;
    Ok(seen.archive_pause.filter(|pause| pause.fingerprint == fingerprint))
}

pub(crate) fn archive_attempt_matches(project: &Path, path: &Path, script: &str) -> anyhow::Result<bool> {
    Ok(recorded_archive_attempt(Ledger::load()?, project, path, script)?.is_some())
}

pub(crate) fn recorded_archive_failure(project: &Path, path: &Path, script: &str) -> anyhow::Result<Option<crate::archive_script::Failure>> {
    // Manual removal can still run its hook if the automatic-cleanup ledger
    // is damaged. Automatic cleanup must continue to fail closed.
    let ledger = match Ledger::load() {
        Ok(ledger) => ledger,
        Err(error) => {
            log::warn!("Cannot read saved automatic archive failures; manual removal will run the hook: {error:#}");
            return Ok(None);
        }
    };
    Ok(recorded_archive_attempt(ledger, project, path, script)?.and_then(|pause| pause.failure))
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn parse(at: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(at.trim()).ok().map(|at| at.with_timezone(&Utc))
}

/// Why a worktree the inspection did not pass stays, in a few words.
fn brief_of(candidate: &Candidate) -> String {
    candidate.brief.clone().unwrap_or_else(|| {
        match candidate.verdict {
            Verdict::Protected => "it is protected",
            Verdict::Unverifiable => "it could not be checked",
            _ => "it is not safe to remove",
        }
        .to_string()
    })
}

/// Why a workspace that is not clean and merged stays: `(brief, detail)`.
fn unlanded(landed: &Landed) -> (String, String) {
    let base = landed.base.as_deref().unwrap_or("the default branch");
    let brief = if !landed.checked {
        "it could not be checked".to_string()
    } else if landed.uncommitted > 0 {
        plural(landed.uncommitted as usize, "uncommitted file", "uncommitted files")
    } else if landed.stashes > 0 {
        plural(landed.stashes as usize, "stash entry on its branch", "stash entries on its branch")
    } else if landed.merged.is_none() && landed.unmerged_commits > 0 {
        format!("{} not in {base}", plural(landed.unmerged_commits as usize, "commit is", "commits are"))
    } else if landed.merged.is_none() {
        format!("its branch is not known to be merged into {base}")
    } else if landed.not_verified.is_some() || !landed.fresh {
        "the merge could not be verified".to_string()
    } else if !landed.ignored.is_empty() {
        "it has ignored files that are only there".to_string()
    } else {
        "it is not clean and merged".to_string()
    };
    (brief, landed.losses.join(" "))
}

/// Whether the default branch has been fetched for a project in this pass.
enum Fetched {
    NotYet,
    Yes,
    /// It could not be: asking again for every worktree would only wait as
    /// long each time.
    Failed(String),
}

struct SweepSnapshot {
    sessions: Vec<SessionEntry>,
    roots: Roots,
    live: crate::worktree_cleanup::Live,
}

struct Pass<'a> {
    run: &'a FallibleSweep<'a>,
    scope: &'a Scope,
    ledger: Ledger,
    /// The workspaces looked at, by path: what the ledger goes on holding.
    visited: HashSet<String>,
    /// The workspaces whose grace period started again in this pass.
    restarted: HashSet<String>,
    out: Vec<Status>,
    unreadable: Vec<Unreadable>,
    archives_started: usize,
    /// Cached once per sweep (lazily on first merged workspace) to avoid
    /// repeating full-OS `Live::observe()` + `index::load()` per worktree.
    snapshot: Option<SweepSnapshot>,
}

/// How a session in a no-PR zero-diff worktree affects stale cleanup timing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NoPrSessionState {
    /// Must not be removed as a stale no-PR worktree (pinned, running/pending
    /// automation, pipeline-owned, or the retained latest run when
    /// `keep_latest_run_visible` is on).
    Preserve,
    /// Archived or a completed non-preserved recurring automation run: eligible
    /// for the short `grace_seconds` countdown.
    ShortGrace,
    /// Regular unarchived session, `ScheduleKind::Once`, or `person_wrote`
    /// automation run: waits quietly for `stale_grace_seconds`.
    StaleGrace,
}

fn classify_no_pr_session(session: &SessionEntry) -> NoPrSessionState {
    if session.pinned {
        return NoPrSessionState::Preserve;
    }
    if session.archived {
        if let Some(auto_ref) = &session.automation {
            if let Ok(runs) = crate::store::automations::list_runs(&auto_ref.id) {
                if let Some(run) = runs.iter().find(|r| r.run_id == auto_ref.run_id) {
                    if !run.status.is_terminal() || run.awaits_pipeline.is_some() {
                        return NoPrSessionState::Preserve;
                    }
                }
            }
        }
        return NoPrSessionState::ShortGrace;
    }
    let Some(auto_ref) = &session.automation else {
        return NoPrSessionState::StaleGrace;
    };
    let Ok(automation) = crate::store::automations::get(&auto_ref.id) else {
        return NoPrSessionState::StaleGrace;
    };
    let Ok(runs) = crate::store::automations::list_runs(&auto_ref.id) else {
        return NoPrSessionState::StaleGrace;
    };
    let Some(run) = runs.iter().find(|r| r.run_id == auto_ref.run_id) else {
        return NoPrSessionState::StaleGrace;
    };
    if !run.status.is_terminal()
        || run.awaits_pipeline.is_some()
        || automation.pipeline.as_ref().is_some_and(|options| options.automates())
    {
        return NoPrSessionState::Preserve;
    }
    if automation.keep_latest_run_visible && run.status == crate::automations::AutomationRunStatus::Completed {
        let is_latest_completed = !runs.iter().any(|other| {
            other.status == crate::automations::AutomationRunStatus::Completed
                && other.run_number > run.run_number
        });
        if is_latest_completed {
            return NoPrSessionState::Preserve;
        }
    }
    let recurring = automation.schedule.kind != crate::automations::ScheduleKind::Once
        || automation.issue_trigger.is_some()
        || automation.event_trigger.is_some();
    if run.person_wrote || !recurring {
        return NoPrSessionState::StaleGrace;
    }
    if run.status == crate::automations::AutomationRunStatus::Completed {
        NoPrSessionState::ShortGrace
    } else {
        NoPrSessionState::StaleGrace
    }
}

impl Pass<'_> {
    fn ensure_snapshot(&mut self) -> Result<&SweepSnapshot, anyhow::Error> {
        if self.snapshot.is_none() {
            let sessions = index::load()?;
            let roots = Roots::of(self.run.host, &sessions);
            let live = (self.run.host.live)(&sessions);
            self.snapshot = Some(SweepSnapshot { sessions, roots, live });
        }
        Ok(self.snapshot.as_ref().expect("snapshot just initialized"))
    }

    /// Persist a ledger change under `ONE_AT_A_TIME` without clobbering any
    /// concurrent `hold()` or `with_workspace_restore()` update made while the
    /// sweep was doing network/hook I/O.
    fn save_ledger_locked(&mut self) -> anyhow::Result<()> {
        let _lock = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Ok(disk) = Ledger::load() {
            for (path, disk_seen) in disk.seen {
                if disk_seen.held {
                    if let Some(local) = self.ledger.seen.get_mut(&path) {
                        local.held = true;
                    } else if !self.visited.contains(&path) {
                        self.ledger.seen.insert(path, disk_seen);
                    }
                }
            }
            for disk_rec in disk.removed {
                if let Some(local) = self.ledger.removed.iter_mut().find(|r| r.id == disk_rec.id) {
                    if local.restored_at.is_none() && disk_rec.restored_at.is_some() {
                        local.restored_at = disk_rec.restored_at;
                    }
                }
            }
        }
        self.ledger.save()
    }

    fn is_held_on_disk(path: &str) -> bool {
        let _lock = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        Ledger::load().ok().and_then(|ledger| ledger.seen.get(path).map(|s| s.held)).unwrap_or(false)
    }
    fn status(&mut self, repository: &Repository<'_>, path: &str, name: &str, branch: &str, phase: Phase) -> &mut Status {
        let seen = &self.ledger.seen[path];
        self.out.push(Status {
            archive_blocked: false,
            project_path: repository.project.path.clone(),
            path: path.to_string(),
            name: name.to_string(),
            branch: branch.to_string(),
            kind: seen.kind,
            pr: seen.pr.clone(),
            phase,
            reason: None,
            detail: None,
            due: None,
            fresh: false,
            sessions: Vec::new(),
            record: None,
        });
        self.out.last_mut().expect("just pushed")
    }

    fn project(&mut self, repository: &Repository<'_>) {
        let default = git::default_branch(&repository.root);
        let managed_root = cleanup::canonical(&git::worktree_root(&repository.root));
        let worktrees: Vec<(&Listed, PathBuf, String)> = repository
            .listed
            .iter()
            .filter(|entry| !entry.prunable)
            .filter_map(|entry| {
                let path = cleanup::canonical(Path::new(&entry.path));
                // Only a worktree TerminalX made, never the main directory,
                // and never one on the default branch or on no branch.
                let ours = std::fs::symlink_metadata(&path).is_ok() && !cleanup::same_dir(&path, &repository.primary) && path.parent() == Some(managed_root.as_path());
                let branch = entry.branch.clone().filter(|branch| default.as_deref() != Some(branch.as_str()))?;
                (ours && !self.visited.contains(path.to_string_lossy().as_ref())).then_some((entry, path, branch))
            })
            .collect();
        if worktrees.is_empty() {
            return;
        }
        let branches: Vec<String> = worktrees.iter().map(|(_, _, branch)| branch.clone()).collect();
        let prs = match (self.run.pull_requests)(&repository.root, &branches) {
            Ok(prs) => prs,
            Err(error) => {
                // Nothing is known, so nothing is forgotten and nothing goes.
                self.unreadable.push(Unreadable { project_path: repository.project.path.clone(), reason: format!("{error:#}") });
                for (_, path, branch) in &worktrees {
                    let key = path.to_string_lossy().into_owned();
                    if self.ledger.seen.contains_key(&key) && self.visited.insert(key.clone()) {
                        let held = self.ledger.seen[&key].held;
                        let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
                        let status = self.status(repository, &key, &name, branch, if held { Phase::Held } else { Phase::Kept });
                        if !held {
                            status.reason = Some("GitHub could not be asked".into());
                            status.detail = Some(format!("{error:#}"));
                        }
                    }
                }
                return;
            }
        };
        let mut fetched = Fetched::NotYet;
        for (entry, path, branch) in &worktrees {
            let inherited = crate::orchestration::retirement::owner(&repository.root, path)
                .and_then(|(run, _)| crate::orchestration::retirement::merged_pr(&run).ok().flatten());
            if let Some(pr) = prs.get(branch).filter(|pr| pr.state == "MERGED" && pr.base != *branch).or(inherited.as_ref()) {
                self.workspace(repository, entry, path, branch, CleanupKind::MergedPr, pr, &mut fetched);
            } else if self.scope.clean_stale_no_pr && !prs.contains_key(branch) && inherited.is_none() {
                self.stale_no_pr_workspace(repository, entry, path, branch, &mut fetched);
            }
        }
    }

    /// Evaluate a managed worktree with no GitHub PR at all. Only clean,
    /// inactive worktrees whose HEAD is already an ancestor of the remote
    /// default branch (0 unmerged/unpushed commits) qualify, and unarchived
    /// non-automation sessions wait out `stale_grace_seconds` quietly before
    /// entering the scheduled notice window.
    fn stale_no_pr_workspace(&mut self, repository: &Repository<'_>, entry: &Listed, path: &Path, branch: &str, fetched: &mut Fetched) {
        let key = path.to_string_lossy().into_owned();
        let tracked = self.ledger.seen.get(&key).is_some_and(|seen| seen.kind == CleanupKind::StaleNoPr);
        if tracked && self.ledger.seen[&key].held {
            self.visited.insert(key.clone());
            let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
            self.status(repository, &key, &name, branch, Phase::Held);
            return;
        }
        let host = self.run.host;
        let (candidate, preserved, finished_or_archived) = {
            let Ok(snapshot) = self.ensure_snapshot() else { return };
            let candidate = cleanup::inspect(host, &snapshot.roots, repository, entry, &snapshot.sessions, &snapshot.live, Activity::Engaged);
            let states: Vec<NoPrSessionState> = snapshot
                .sessions
                .iter()
                .filter(|s| candidate.sessions.iter().any(|c| c.id == s.id))
                .map(classify_no_pr_session)
                .collect();
            let preserved = states.contains(&NoPrSessionState::Preserve);
            let finished_or_archived = states.is_empty() || states.iter().all(|&s| s == NoPrSessionState::ShortGrace);
            (candidate, preserved, finished_or_archived)
        };
        if preserved {
            return;
        }
        // Never adopt a dirty, active, unpushed, or ignored-data worktree that has no PR;
        // if it was previously tracked and became active or developed local commits, let go
        // silently rather than warning the user about an active branch.
        if candidate.verdict != Verdict::Eligible {
            return;
        }
        if candidate.branch.as_deref() != Some(branch) {
            return;
        }
        let checked = match fetched {
            Fetched::Failed(_) => return,
            Fetched::NotYet => landed::check(&repository.root, path, Fetch::Fresh),
            Fetched::Yes => landed::check(&repository.root, path, Fetch::JustFetched),
        };
        if matches!(fetched, Fetched::NotYet) {
            *fetched = if checked.fresh { Fetched::Yes } else { Fetched::Failed(checked.losses.join(" ")) };
        }
        if !checked.loses_nothing() || checked.merged != Some(landed::MergedBy::Ancestor) {
            return;
        }
        // Unarchived non-automation sessions (e.g. Q&A/research) wait quietly until
        // within `grace` of `stale_grace` before entering the ledger and notice flow.
        if !tracked && !finished_or_archived {
            let grace = chrono::Duration::seconds(i64::try_from(self.scope.grace_seconds).unwrap_or(LONGEST_GRACE).min(LONGEST_GRACE));
            let stale_grace = chrono::Duration::seconds(i64::try_from(self.scope.stale_grace_seconds).unwrap_or(LONGEST_GRACE).min(LONGEST_GRACE));
            let idle_since = candidate
                .sessions
                .iter()
                .filter_map(|s| parse(&s.modified))
                .max()
                .or_else(|| candidate.last_activity.as_deref().and_then(parse));
            let Some(idle_since) = idle_since else { return };
            let announce_at = idle_since + (stale_grace - grace).max(chrono::Duration::zero());
            if self.run.now < announce_at {
                return;
            }
        }
        let synthetic_pr = BranchPr {
            number: 0,
            title: String::new(),
            url: String::new(),
            state: String::new(),
            head: checked.head.clone().unwrap_or_default(),
            base: String::new(),
            ..Default::default()
        };
        self.workspace(repository, entry, path, branch, CleanupKind::StaleNoPr, &synthetic_pr, fetched);
    }

    #[allow(clippy::too_many_arguments)]
    fn workspace(&mut self, repository: &Repository<'_>, entry: &Listed, path: &Path, branch: &str, kind: CleanupKind, pr: &BranchPr, fetched: &mut Fetched) {
        let key = path.to_string_lossy().into_owned();
        self.visited.insert(key.clone());
        let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        // Another pull request merging on the same branch (or kind changing) starts over.
        let new = self.ledger.seen.get(&key).is_none_or(|seen| seen.kind != kind || (kind == CleanupKind::MergedPr && seen.pr.number != pr.number));
        if new {
            let pr = PrRef { number: pr.number, title: pr.title.clone(), url: pr.url.clone(), head: pr.head.clone() };
            let archive_pause = self.ledger.seen.get(&key).and_then(|seen| seen.archive_pause.clone());
            self.ledger.seen.insert(key.clone(), Seen { project_path: repository.project.path.clone(), kind, pr, first_seen: stamp(self.run.now), reopened_at: None, held: false, archive_pause });
        }
        let seen = self.ledger.seen[&key].clone();
        if seen.held {
            self.status(repository, &key, &name, branch, Phase::Held);
            return;
        }
        let was_restarted = self.restarted.contains(&key);
        let keep = |pass: &mut Self, sessions: Vec<String>, reason: String, detail: Option<String>| {
            let status = pass.status(repository, &key, &name, branch, Phase::Kept);
            (status.reason, status.detail, status.fresh, status.sessions) = (Some(reason), detail, new, sessions);
        };

        let script = match crate::store::configuration::archive_script(&repository.root) {
            Ok(archive) => archive.script,
            Err(error) => return keep(self, Vec::new(), "its scripts could not be read".into(), Some(error.to_string())),
        };
        let fingerprint = if script.trim().is_empty() { None } else {
            match crate::archive_script::fingerprint(path, &script) {
                Ok(fingerprint) => Some(fingerprint),
                Err(error) => return keep(self, Vec::new(), "its archive script could not be checked".into(), Some(error.to_string())),
            }
        };
        if let Some(pause) = seen.archive_pause.as_ref().filter(|pause| Some(&pause.fingerprint) == fingerprint.as_ref()) {
            keep(self, Vec::new(), "automatic archive cleanup is paused".into(), Some(pause.detail.clone()));
            self.out.last_mut().unwrap().archive_blocked = true;
            return;
        }
        self.ledger.seen.get_mut(&key).unwrap().archive_pause = None;
        let host = self.run.host;
        let (candidate, finished_or_archived) = {
            let snapshot = match self.ensure_snapshot() {
                Ok(snapshot) => snapshot,
                Err(error) => return keep(self, Vec::new(), "the session index could not be read".into(), Some(format!("{error:#}"))),
            };
            let candidate = cleanup::inspect(host, &snapshot.roots, repository, entry, &snapshot.sessions, &snapshot.live, Activity::Engaged);
            let finished_or_archived = kind == CleanupKind::StaleNoPr
                && snapshot
                    .sessions
                    .iter()
                    .filter(|s| candidate.sessions.iter().any(|c| c.id == s.id))
                    .all(|s| classify_no_pr_session(s) == NoPrSessionState::ShortGrace);
            (candidate, finished_or_archived)
        };
        let ids: Vec<String> = candidate.sessions.iter().map(|session| session.id.clone()).collect();
        if candidate.verdict != Verdict::Eligible {
            return keep(self, ids, brief_of(&candidate), candidate.reason.clone());
        }
        if candidate.branch.as_deref() != Some(branch) {
            return keep(self, ids, "its branch changed while it was being checked".into(), None);
        }

        // Clean and merged, against the default branch as the remote has it
        // now: one fetch for all of a project's workspaces.
        let checked = match fetched {
            Fetched::Failed(why) => return keep(self, ids, "the merge could not be verified".into(), Some(why.clone())),
            Fetched::NotYet => landed::check(&repository.root, path, Fetch::Fresh),
            Fetched::Yes => landed::check(&repository.root, path, Fetch::JustFetched),
        };
        if matches!(fetched, Fetched::NotYet) {
            *fetched = if checked.fresh { Fetched::Yes } else { Fetched::Failed(checked.losses.join(" ")) };
        }
        if !checked.loses_nothing() || (kind == CleanupKind::StaleNoPr && checked.merged != Some(landed::MergedBy::Ancestor)) {
            let (brief, detail) = unlanded(&checked);
            return keep(self, ids, brief, Some(detail));
        }

        // Quiet for the whole grace period: a turn that ended a minute ago
        // is someone still at work in it. A sleep/restart gap adds a short
        // reopen floor instead of discarding the accumulated `first_seen` time.
        let first_seen = parse(&seen.first_seen).unwrap_or(self.run.now);
        let grace = chrono::Duration::seconds(i64::try_from(self.scope.grace_seconds).unwrap_or(LONGEST_GRACE).min(LONGEST_GRACE));
        let stale_grace = chrono::Duration::seconds(i64::try_from(self.scope.stale_grace_seconds).unwrap_or(LONGEST_GRACE).min(LONGEST_GRACE));
        let reopen_floor = seen
            .reopened_at
            .as_deref()
            .and_then(parse)
            .map(|at| at + grace.min(chrono::Duration::seconds(REOPEN_BUFFER)));
        let base_due_of = |candidate: &Candidate, is_finished_or_archived: bool| {
            let latest_session = candidate.sessions.iter().filter_map(|session| parse(&session.modified)).max();
            if kind == CleanupKind::StaleNoPr && !is_finished_or_archived {
                let idle_since = latest_session
                    .or_else(|| candidate.last_activity.as_deref().and_then(parse))
                    .unwrap_or(first_seen);
                (idle_since + stale_grace).max(first_seen + grace)
            } else {
                latest_session.map_or(first_seen, |at| at.max(first_seen)) + grace
            }
        };
        let due_of = |candidate: &Candidate, is_finished_or_archived: bool| {
            let base = base_due_of(candidate, is_finished_or_archived);
            (reopen_floor.map_or(base, |floor| base.max(floor)), base)
        };
        let (due, base_due) = due_of(&candidate, finished_or_archived);
        let fresh = new || (was_restarted && reopen_floor.is_some_and(|floor| floor > base_due));
        let scheduled = |pass: &mut Self, due: DateTime<Utc>, ids: Vec<String>| {
            let status = pass.status(repository, &key, &name, branch, Phase::Scheduled);
            (status.due, status.fresh, status.sessions) = (Some(stamp(due)), fresh, ids);
        };
        if self.run.now < due {
            return scheduled(self, due, ids);
        }

        // GitHub, the fetch and the grace period were weighed without a
        // fence. From here nothing starts in the workspace (#727), so it is
        // looked at once more, grace period and all: a prompt sent meanwhile
        // opened a turn that this sees, or ended one, which made the
        // workspace's sessions newer, and either way the workspace stays.
        let _removing = admission::fence(admission::Kind::Refuse(admission::WORKSPACE_REMOVED), [admission::Scope::checkout(path)]);
        let sessions = match index::load() {
            Ok(sessions) => sessions,
            Err(error) => return keep(self, ids, "the session index could not be read".into(), Some(format!("{error:#}"))),
        };
        let roots = Roots::of(self.run.host, &sessions);
        let live = (self.run.host.live)(&sessions);
        let candidate = cleanup::inspect(self.run.host, &roots, repository, entry, &sessions, &live, Activity::Engaged);
        let ids: Vec<String> = candidate.sessions.iter().map(|session| session.id.clone()).collect();
        if candidate.verdict != Verdict::Eligible {
            return keep(self, ids, brief_of(&candidate), candidate.reason.clone());
        }
        if candidate.branch.as_deref() != Some(branch) {
            return keep(self, ids, "its branch changed while it was being checked".into(), None);
        }
        let ws_states: Vec<NoPrSessionState> = sessions
            .iter()
            .filter(|s| ids.contains(&s.id))
            .map(classify_no_pr_session)
            .collect();
        if kind == CleanupKind::StaleNoPr && ws_states.contains(&NoPrSessionState::Preserve) {
            return keep(self, ids, "a session in it is protected".into(), None);
        }
        let finished_or_archived = kind == CleanupKind::StaleNoPr
            && ws_states.iter().all(|&s| s == NoPrSessionState::ShortGrace);
        let (due, _) = due_of(&candidate, finished_or_archived);
        if self.run.now < due {
            return scheduled(self, due, ids);
        }
        // Re-check whether a concurrent `hold()` or `with_workspace_restore()` marked
        // this workspace held while network/fetch checks ran outside the ledger lock.
        if Self::is_held_on_disk(&key) {
            self.ledger.seen.get_mut(&key).unwrap().held = true;
            self.status(repository, &key, &name, branch, Phase::Held);
            return;
        }
        if let Some(fingerprint) = fingerprint {
            if self.archives_started >= ARCHIVES_PER_PASS {
                return scheduled(self, self.run.now + chrono::Duration::seconds(120), ids);
            }
            // Persist BEFORE the hook: a crash, failed hook or later Git guard
            // must never cause unattended side effects again on the next pass.
            self.ledger.seen.get_mut(&key).unwrap().archive_pause = Some(ArchivePause {
                fingerprint, failure: None,
                detail: "An automatic archive attempt did not finish removing this workspace. Automatic retries are paused. Review removal to continue.".into(),
            });
            if let Err(error) = self.save_ledger_locked() {
                return keep(self, ids, "the archive attempt could not be recorded".into(), Some(error.to_string()));
            }
            self.archives_started += 1;
        }
        match remove(self.run, self.scope, repository, entry, &candidate, &checked, kind, &seen.pr) {
            Err((reason, detail, started)) => {
                if !started && self.ledger.seen.get_mut(&key).unwrap().archive_pause.take().is_some() {
                    // A normal pre-hook refusal has no archive side effects.
                    // Let the next pass retry after the underlying issue clears.
                    self.archives_started -= 1;
                }
                if let Some(pause) = self.ledger.seen.get_mut(&key).unwrap().archive_pause.as_mut() {
                    // Also latch a HEAD change made by the hook itself. That
                    // side effect must not trigger another unattended run.
                    if let Ok(fingerprint) = crate::archive_script::fingerprint(path, &script) { pause.fingerprint = fingerprint; }
                    pause.failure = detail.as_deref().and_then(crate::archive_script::Failure::from_error);
                    pause.detail = match &pause.failure {
                        Some(failure) => format!("{} Automatic retries are paused. Review removal to inspect the log and decide whether to remove anyway.", failure.message()),
                        None => format!("{} Automatic retries are paused. Review removal to continue.", detail.as_deref().unwrap_or(&reason)),
                    };
                    let detail = pause.detail.clone();
                    keep(self, ids, "automatic archive cleanup is paused".into(), Some(detail));
                    self.out.last_mut().unwrap().archive_blocked = true;
                } else { keep(self, ids, reason, detail); }
            },
            Ok(record) => {
                // Invalidate cached sweep snapshot after mutating sessions/worktrees.
                self.snapshot = None;
                let status = self.status(repository, &key, &name, branch, Phase::Removed);
                (status.fresh, status.sessions, status.record) = (fresh, ids, Some(record.clone()));
                self.ledger.seen.remove(&key);
                self.ledger.removed.push(record);
                // Written at once: a pass that fails later must not lose
                // the record of what is already gone.
                if let Err(error) = self.save_ledger_locked() {
                    log::error!("a workspace was removed but the record could not be saved: {error:#}");
                }
            }
        }
    }
}

/// Remove one workspace that passed every check, with its branches.
/// `Err` is why it stayed, and whether the archive process started.
#[allow(clippy::too_many_arguments)]
fn remove(run: &FallibleSweep<'_>, scope: &Scope, repository: &Repository<'_>, entry: &Listed, candidate: &Candidate, checked: &Landed, kind: CleanupKind, pr: &PrRef) -> Result<Record, (String, Option<String>, bool)> {
    let (Some(branch), Some(head)) = (candidate.branch.as_deref(), checked.head.as_deref()) else {
        return Err(("it has no branch checked out".into(), None, false));
    };
    let expected: Vec<String> = candidate.sessions.iter().map(|session| session.id.clone()).collect();
    // The idle agents in it are stopped by now. Anything still alive there
    // is not ours to end, and anything that changed is not what was checked.
    let refused: RefCell<Option<(String, Option<String>)>> = RefCell::new(None);
    let guard = || -> Result<(), String> {
        let refuse = |brief: String, detail: Option<String>| {
            *refused.borrow_mut() = Some((brief.clone(), detail));
            Err(brief)
        };
        let sessions = match index::load() {
            Ok(sessions) => sessions,
            Err(error) => return refuse("the session index could not be read".into(), Some(format!("{error:#}"))),
        };
        let roots = Roots::of(run.host, &sessions);
        let live = (run.host.live)(&sessions);
        let now = cleanup::inspect(run.host, &roots, repository, entry, &sessions, &live, Activity::Anything);
        if now.verdict != Verdict::Eligible {
            return refuse(brief_of(&now), now.reason.clone());
        }
        if now.head.as_deref() != Some(head) || now.branch.as_deref() != Some(branch) {
            return refuse("it changed while it was being checked".into(), None);
        }
        Ok(())
    };
    let superseded = crate::orchestration::retirement::owner(&repository.root, Path::new(&candidate.path)).is_some();
    let archive_started = Cell::new(false);
    let on_archive_started = || archive_started.set(true);
    let request = WorkspaceRemoval {
        project_path: &repository.project.path,
        path: &candidate.path,
        sessions: if scope.delete_sessions && !superseded { SessionsFate::Delete } else { SessionsFate::Keep },
        delete_branch: !superseded,
        // Only what is found clean and merged goes: nothing confirms more.
        confirmation: Confirmation::Single,
        expected_sessions: Some(&expected),
        direct: git::DirectDelete::Never,
        fetch: Fetch::JustFetched,
        guard: Some(&guard), archive: run.host.archive.map(|runner| crate::archive_script::Runner { unattended: true, ..runner }), archive_failure: None, archive_retry: None, archive_started: Some(&on_archive_started),
    };
    let removed = match session_ops::remove_workspace_fallible(run.sink, &request, run.stop) {
        Ok(removed) => removed,
        Err(error) => {
            let (reason, detail) = match refused.take() {
                Some(why) => why,
                None if error.starts_with(session_ops::NEEDS_CONFIRMATION) => ("it is no longer clean and merged".into(), Some(error)),
                None if error.starts_with(session_ops::SESSIONS_CHANGED) => ("its sessions changed while it was being checked".into(), Some(error)),
                None => ("it could not be removed".into(), Some(error)),
            };
            return Err((reason, detail, archive_started.get()));
        }
    };

    let local_branch = match removed.removal.kept_branch {
        Some(_) => BranchFate::Kept { reason: "it was no longer at the commit that was checked".into() },
        None => BranchFate::Deleted,
    };
    let remote_branch = match (kind, &local_branch) {
        (CleanupKind::StaleNoPr, _) => {
            let tracking = format!("refs/remotes/{REMOTE}/{branch}");
            if git::run(&repository.root, &["rev-parse", "--verify", "--quiet", &tracking]).is_ok() {
                BranchFate::Kept { reason: "no pull request was merged".into() }
            } else {
                BranchFate::AlreadyGone
            }
        }
        (CleanupKind::MergedPr, BranchFate::Deleted) => delete_remote_branch(&repository.root, branch, &pr.head),
        _ => BranchFate::Kept { reason: "the local branch was kept".into() },
    };
    let ids: Vec<String> = removed.sessions.iter().map(|session| session.id.clone()).collect();
    let (sessions_kept, sessions_deleted) = if scope.delete_sessions && !superseded {
        let _ = crate::pr_associations::prune_sessions(&ids);
        (Vec::new(), ids)
    } else {
        (ids, Vec::new())
    };
    Ok(Record {
        id: uuid::Uuid::now_v7().to_string(),
        // Not before the sessions were filed under the project, which is
        // what "not used since" is measured from.
        removed_at: stamp(run.now.max(Utc::now())),
        project_path: repository.project.path.clone(),
        path: candidate.path.clone(),
        name: candidate.name.clone(),
        branch: branch.to_string(),
        commit: head.to_string(),
        kind,
        pr: pr.clone(),
        local_branch,
        remote_branch,
        sessions_kept,
        sessions_deleted,
        restored_at: None,
        sparse_checkout: removed.sparse_checkout,
    })
}

/// The commit `branch` is at on the remote; `None` when it has no such branch.
fn remote_tip(project: &Path, branch: &str) -> Result<Option<String>, git::RunError> {
    let reference = format!("refs/heads/{branch}");
    let out = git::run_bounded(project, &["ls-remote", REMOTE, &reference], REMOTE_TIMEOUT)?;
    Ok(out.lines().find_map(|line| line.split_once('\t').filter(|(_, name)| *name == reference).map(|(sha, _)| sha.to_string())))
}

/// Delete `branch` on the remote if, and only if, it is at `merged`. The
/// remote decides: the push names the commit it expects there, so a branch
/// that moved between the look and the push is refused, not deleted. With the
/// reader's own git credentials; a hook has no commits to vet in a deletion.
fn delete_remote_branch(project: &Path, branch: &str, merged: &str) -> BranchFate {
    let at = match remote_tip(project, branch) {
        Err(error) => return BranchFate::Kept { reason: format!("{REMOTE} could not be asked where it is: {error}") },
        Ok(None) => return BranchFate::AlreadyGone,
        Ok(Some(at)) => at,
    };
    if at != merged {
        return BranchFate::Moved { at };
    }
    let reference = format!("refs/heads/{branch}");
    let lease = format!("--force-with-lease={reference}:{merged}");
    match git::run_bounded(project, &["push", "--quiet", "--no-verify", &lease, REMOTE, &format!(":{reference}")], REMOTE_TIMEOUT) {
        Ok(_) => BranchFate::Deleted,
        // Refused, or the answer was lost: what the remote has now says which.
        Err(error) => match remote_tip(project, branch) {
            Ok(None) => BranchFate::AlreadyGone,
            Ok(Some(at)) if at != merged => BranchFate::Moved { at },
            _ => BranchFate::Kept { reason: format!("it could not be deleted: {error}") },
        },
    }
}

/// One pass over the projects in `scope`: see what merged, keep what is not
/// safe and say why, and remove what is safe and due. With no project in
/// scope it removes nothing and forgets what it had seen.
#[cfg(test)]
pub fn sweep(run: &Sweep<'_>, scope: &Scope) -> anyhow::Result<Swept> {
    sweep_fallible(&FallibleSweep { host: run.host, sink: run.sink,
        stop: &|entry| { (run.stop)(entry); Ok(()) }, pull_requests: run.pull_requests, now: run.now }, scope)
}

pub(crate) fn sweep_fallible(run: &FallibleSweep<'_>, scope: &Scope) -> anyhow::Result<Swept> {
    let _github_request = crate::github_process::scope();
    let _sweep = SWEEP_SERIALIZE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let wanted: Vec<PathBuf> = scope.projects.iter().map(|path| cleanup::canonical(Path::new(path))).collect();
    let on_for = |path: &str| {
        let path = cleanup::canonical(Path::new(path));
        wanted.iter().any(|wanted| cleanup::same_dir(wanted, &path))
    };
    let initial_ledger = {
        let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        Ledger::load()?
    };
    let mut pass = Pass { run, scope, ledger: initial_ledger, visited: HashSet::new(), restarted: HashSet::new(), out: Vec::new(), unreadable: Vec::new(), archives_started: 0, snapshot: None };
    let before = serde_json::to_value(&pass.ledger.seen)?;
    let watched = pass.ledger.swept_at.as_deref().and_then(parse).is_some_and(|at| (run.now - at).num_seconds() <= WATCH_GAP);
    if !watched {
        for (path, seen) in pass.ledger.seen.iter_mut().filter(|(_, seen)| !seen.held) {
            seen.reopened_at = Some(stamp(run.now));
            pass.restarted.insert(path.clone());
        }
    }
    for project in run.host.projects.iter().filter(|project| on_for(&project.path)) {
        if let Ok(repository) = Repository::open(project, run.host.fetch) {
            pass.project(&repository);
        }
    }
    // What was not looked at is forgotten: a workspace that is gone, one
    // whose pull request no longer speaks for it, and everything in a
    // project it is off for, so that turning it on again starts the grace
    // period again. Only the reader's own "keep" outlives that, for as long
    // as the workspace is there.
    let Pass { mut ledger, visited, out, unreadable, .. } = pass;
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Ok(disk) = Ledger::load() {
        for (path, disk_seen) in disk.seen {
            if disk_seen.held {
                if let Some(local) = ledger.seen.get_mut(&path) {
                    local.held = true;
                } else {
                    ledger.seen.insert(path, disk_seen);
                }
            }
        }
        for disk_rec in disk.removed {
            if let Some(local) = ledger.removed.iter_mut().find(|r| r.id == disk_rec.id) {
                if local.restored_at.is_none() && disk_rec.restored_at.is_some() {
                    local.restored_at = disk_rec.restored_at;
                }
            }
        }
    }
    ledger.seen.retain(|path, seen| visited.contains(path) || ((seen.held || seen.archive_pause.is_some()) && std::fs::symlink_metadata(path).is_ok()));
    // While anything waits, each pass is noted, so that a gap can be told.
    let waiting = ledger.seen.values().any(|seen| !seen.held);
    ledger.swept_at = waiting.then(|| stamp(run.now));
    if waiting || serde_json::to_value(&ledger.seen)? != before {
        ledger.save()?;
    }
    Ok(Swept { statuses: out, unreadable })
}

/// Keep the workspace at `path` (or stop keeping it): the reader's answer to
/// "it will be deleted". Letting go of it starts the grace period again.
pub fn hold(path: &str, held: bool, now: DateTime<Utc>) -> anyhow::Result<()> {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut ledger = Ledger::load()?;
    // Only a workspace this host has seen merged: the path is a key here,
    // never something to act on.
    let seen = ledger.seen.get_mut(path).ok_or_else(|| anyhow::anyhow!("that workspace is not waiting to be removed"))?;
    seen.held = held;
    if !held {
        seen.first_seen = stamp(now);
        seen.reopened_at = None;
    }
    ledger.save()
}

/// Session-driven restores hold any checkout previously removed by the sweep.
/// Save before creating files (holding the ledger lock only around disk I/O so
/// restores never stall on network/hook sweeps): a failed ledger write must not
/// leave a restored workspace eligible for immediate automatic removal.
pub(crate) fn with_workspace_restore<T>(path: &str, project: &str, commit: &str, restore: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
    let (prev_seen, marked_record_id) = {
        let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut ledger = Ledger::load()?;
        let prev_seen = ledger.seen.get(path).cloned();
        let now = stamp(Utc::now());
        let at_path = |record: &&Record| record.path == path && record.project_path == project;
        let record = ledger.removed.iter().rev().filter(at_path).find(|record| record.commit == commit)
            .or_else(|| ledger.removed.iter().rev().find(at_path)).cloned();
        let mut marked_record_id = None;
        if let Some(record) = record {
            // A path can have been reused since this conversation was removed.
            // Holding it must not mark a different removal's commit as restored.
            if record.commit == commit {
                if let Some(saved) = ledger.removed.iter_mut().find(|saved| saved.id == record.id && saved.restored_at.is_none()) {
                    saved.restored_at = Some(now.clone());
                    marked_record_id = Some(record.id.clone());
                }
            }
            let archive_pause = ledger.seen.get(path).and_then(|seen| seen.archive_pause.clone());
            ledger.seen.insert(path.into(), Seen { project_path: record.project_path, kind: record.kind, pr: record.pr, first_seen: now, reopened_at: None, held: true, archive_pause });
        } else if let Some(seen) = ledger.seen.get_mut(path) {
            seen.held = true;
        }
        ledger.save()?;
        (prev_seen, marked_record_id)
    };
    match restore() {
        Ok(value) => Ok(value),
        Err(error) => {
            let rollback = (|| -> anyhow::Result<()> {
                let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let mut ledger = Ledger::load()?;
                match prev_seen {
                    Some(prev) => { ledger.seen.insert(path.into(), prev); }
                    None => { ledger.seen.remove(path); }
                }
                if let Some(id) = marked_record_id {
                    if let Some(saved) = ledger.removed.iter_mut().find(|saved| saved.id == id) {
                        saved.restored_at = None;
                    }
                }
                ledger.save()
            })();
            rollback.map_err(|rollback| anyhow::anyhow!("{error:#}; restoring the cleanup record also failed: {rollback:#}"))?;
            Err(error)
        }
    }
}

/// Where a recorded removal can be put back, or why it cannot.
fn restorable<'a>(host: &'a Host<'_>, record: &Record) -> Result<(&'a crate::store::projects::Project, PathBuf), String> {
    if record.restored_at.is_some() {
        return Err("It was brought back already.".into());
    }
    let asked = cleanup::canonical(Path::new(&record.project_path));
    let project = host.projects.iter().find(|project| cleanup::same_dir(&cleanup::canonical(Path::new(&project.path)), &asked)).ok_or("Its project is not open here.")?;
    let root = cleanup::canonical(Path::new(&project.path));
    if !git::is_repo(&root) {
        return Err("Its project is not a Git repository any more.".into());
    }
    // It was one of the project's own worktrees, and goes back nowhere else.
    let path = Path::new(&record.path);
    let managed_root = cleanup::canonical(&git::worktree_root(&root));
    let name = path.file_name().filter(|name| !name.is_empty() && *name != "..").ok_or("Its path is not a workspace's.")?;
    if !path.is_absolute() || path.parent().map(cleanup::canonical).as_deref() != Some(managed_root.as_path()) {
        return Err("Its path is not in the project's worktree folder.".into());
    }
    let path = managed_root.join(name);
    if host.confine.is_some_and(|inside| !path.starts_with(cleanup::canonical(inside))) {
        return Err("Its path is outside this workspace.".into());
    }
    if std::fs::symlink_metadata(&path).is_ok() {
        return Err("Something is at its path again.".into());
    }
    let commit = record.commit.as_str();
    if commit.len() < 40 || !commit.bytes().all(|byte| byte.is_ascii_hexdigit()) || git::run(&root, &["cat-file", "-e", &format!("{commit}^{{commit}}")]).is_err() {
        return Err("Its commit is no longer in the repository.".into());
    }
    if let Ok(tip) = git::run(&root, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", record.branch)]) {
        if tip.trim() != commit {
            return Err(format!("The branch {} exists again, at another commit.", record.branch));
        }
    }
    Ok((project, path))
}

/// What was removed on this host, newest first, with whether each can still
/// be brought back.
pub fn records(host: &Host<'_>) -> anyhow::Result<Vec<RecordView>> {
    let ledger = Ledger::load()?;
    Ok(ledger.removed.into_iter().rev().map(|record| RecordView { blocked: restorable(host, &record).err(), record }).collect())
}

/// What an undo did.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Restored {
    pub record: Record,
    /// What could not be put back, in words; empty when everything was.
    pub notes: Vec<String>,
}

/// Undo one removal: the branch at the commit it was at, the worktree at its
/// old path, the branch on the remote if this deleted it, and the sessions
/// that have not been used since. The workspace is held afterwards.
pub fn restore(host: &Host<'_>, sink: &dyn EventSink, id: &str, now: DateTime<Utc>) -> anyhow::Result<Restored> {
    let _request = crate::github_process::scope();
    let record = {
        let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let ledger = Ledger::load()?;
        ledger.removed.iter().find(|record| record.id == id).cloned().ok_or_else(|| anyhow::anyhow!("no such removal is recorded here"))?
    };
    let (project, path) = restorable(host, &record).map_err(|why| anyhow::anyhow!(why))?;
    let root = cleanup::canonical(Path::new(&project.path));
    let target = path.to_str().ok_or_else(|| anyhow::anyhow!("its path is not a name git can be given"))?;
    let exists = git::run(&root, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", record.branch)]).is_ok();
    let sparse = record.sparse_checkout.as_deref();
    // Another repository's code whose setup nobody has started: as it was.
    let held = index::stored()?.iter().any(|session| record.sessions_kept.contains(&session.id) && crate::outside_code::held(session));
    if exists {
        git::worktree_add(&root, &["--", target, &record.branch], &path, sparse, None, !held)?;
    } else {
        git::worktree_add(&root, &["--no-track", "-b", &record.branch, "--", target, &record.commit], &path, sparse, Some(&record.branch), !held)?;
    }
    if held { git::hooks_off(&path)?; }

    let mut notes = Vec::new();
    if record.remote_branch == BranchFate::Deleted {
        // Put back only where there is nothing: the lease expects no branch.
        let reference = format!("refs/heads/{}", record.branch);
        let pushed = git::run_bounded(&root, &["push", "--quiet", "--no-verify", &format!("--force-with-lease={reference}:"), REMOTE, &format!("{}:{reference}", record.commit)], REMOTE_TIMEOUT);
        if let Err(error) = pushed {
            notes.push(format!("The branch could not be put back on {REMOTE}: {error}. Push it from the workspace when you want it there."));
        }
    }

    // A session goes back only as it was left: one used since has gone on
    // from the project, and its conversation is there now. Nothing starts in
    // them while that is decided and they are moved.
    let _moving = admission::fence(admission::Kind::Refuse(admission::SESSION_MOVED), record.sessions_kept.iter().map(|id| admission::Scope::Session(id.clone())));
    let removed_at = parse(&record.removed_at);
    let mut used_since = Vec::new();
    let moved = index::update(|sessions| {
        let mut moved = Vec::new();
        for session in sessions.iter_mut().filter(|session| record.sessions_kept.contains(&session.id)) {
            let from_here = session.worktree_removed && session.removed_workspace.as_ref().is_some_and(|removed| removed.path == record.path);
            if !from_here {
                continue;
            }
            if parse(&session.modified).zip(removed_at).is_none_or(|(modified, removed_at)| modified > removed_at) {
                used_since.push(session.title.clone());
                continue;
            }
            session.cwd = record.path.clone();
            session.worktree_name = Some(record.name.clone());
            session.worktree_removed = false;
            session.removed_workspace = None;
            session.branch = Some(record.branch.clone());
            session.modified = index::now();
            moved.push(session.clone());
        }
        Ok(moved)
    })?;
    for title in used_since {
        notes.push(format!("The session \"{title}\" has been used since and stays under the project."));
    }
    if !record.sessions_deleted.is_empty() {
        notes.push(format!("{} deleted with it and cannot be brought back.", plural(record.sessions_deleted.len(), "conversation was", "conversations were")));
    }
    session_ops::notify_workspace_settled(sink, &project.path, &moved);

    // Brought back is kept: its pull request is still merged, and the next
    // pass must not take it again.
    let restored = {
        let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut ledger = Ledger::load()?;
        let pr = record.pr.clone();
        ledger.seen.insert(path.to_string_lossy().into_owned(), Seen { project_path: project.path.clone(), kind: record.kind, pr, first_seen: stamp(now), reopened_at: None, held: true, archive_pause: None });
        let restored = ledger.removed.iter_mut().find(|record| record.id == id).map(|record| {
            record.restored_at = Some(stamp(now));
            record.clone()
        });
        ledger.save()?;
        restored
    };
    Ok(Restored { record: restored.unwrap_or(record), notes })
}

#[cfg(test)]
mod tests {
    include!("merged_cleanup_tests.rs");
    include!("local_runtime/merged_stop_regression.rs");
}
