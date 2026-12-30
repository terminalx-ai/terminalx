//! Small findings of a review that passed: sent to the author once before the
//! merge, and what is left of them written into an issue after it.
//!
//! The reviewed commit goes on to its merge by itself only when the author
//! says it is done, or says nothing and nobody else did. A word of a person's
//! to the author, or the author's own that something is in the way, makes it a
//! person's.

use super::*;

/// How long an author that went quiet, and is at no work, is waited for. Its
/// turn's end may have been lost, with a runtime that was replaced for one.
pub(super) const QUIET_MINUTES: u32 = 15;

/// Whether the author has looked at small findings for longer than one is waited for.
pub(super) fn quiet(pipeline: &Pipeline, now: DateTime<Utc>) -> bool {
    pipeline.stage == Stage::Address
        && pipeline.state == State::Working
        && pipeline.answered.is_none()
        && pipeline.mended_round > 0
        && pipeline.verdict.as_ref().filter(|verdict| verdict.round == pipeline.mended_round).and_then(|verdict| DateTime::parse_from_rfc3339(&verdict.at).ok()).is_some_and(|at| waited(pipeline, at.with_timezone(&Utc), now).num_minutes() >= i64::from(QUIET_MINUTES))
}

/// A person wrote to the author of a run, or answered it. Written down at
/// once: a restart may come before its turn ends.
pub(super) fn heard_a_person(host: &dyn Host, pipeline: &Pipeline) {
    if pipeline.stage != Stage::Address || pipeline.mended_round == 0 || pipeline.person_spoke { return; }
    if let Err(error) = run(host, &pipeline.id, false, OnError::Report, |step| {
        if step.mending().is_some() { step.p.person_spoke = true; }
        Ok(())
    }) {
        log::warn!("issue pipeline {}: {error:#}", pipeline.id);
    }
}

impl Step<'_> {
    /// Whether the small findings of a passed review go to the author before
    /// the merge: once for a pull request, and only with two reviews left. The
    /// first is for the fix, the second in case the fix, or the base meanwhile,
    /// brings something that does hold the merge.
    pub(super) fn mends_small(&mut self, verdict: &Verdict) -> bool {
        self.settings.small_findings() == SmallFindings::Mend
            && self.p.mended_round == 0
            && verdict.carried_from.is_none()
            && self.p.round + 1 < self.p.max_rounds
            && verdict.small().next().is_some()
            && self.author.is_some()
            && !self.switches().1
    }

    pub(super) fn send_small_findings(&mut self, verdict: &Verdict) -> Result<()> {
        self.doing = "Sending the small findings to the author";
        let small: Vec<Finding> = verdict.small().cloned().collect();
        let pr_url = self.p.pr.as_ref().map(|link| link.url.clone()).unwrap_or_default();
        let count = small.len();
        let findings = if count == 1 { "small finding" } else { "small findings" };
        let prompt = prompts::mend_small_for_pipeline(&self.p, self.author.as_ref(), self.settings_error.is_some() || self.settings.require_person, &small, &verdict.commit, &pr_url);
        let author = self.p.author.clone();
        self.p.mended_round = verdict.round;
        self.p.findings_sent_round = verdict.round;
        self.p.person_spoke = false;
        self.enter(Stage::Address, format!("Review {} passed. The author session looks at {count} {findings} before the merge.", verdict.round));
        self.save()?;
        // As this run's own: a turn that somebody else's message began does not answer it.
        if let Err(error) = self.host.send_fix(&author, &self.to_the_author(prompt), &self.p.id) {
            return self.merge_as_reviewed(&format!("The small findings could not be sent to the author ({error:#})."));
        }
        self.record("findingsSent", format!("Sent {count} {findings} to the author session. None holds the merge.")).session_id = Some(author.session_id);
        Ok(())
    }

    /// The author is at work on small findings of a review that passed, and
    /// has not moved the reviewed commit.
    pub(super) fn mending(&self) -> Option<&Verdict> {
        self.p.verdict.as_ref().filter(|verdict| self.p.stage == Stage::Address && self.p.mended_round > 0 && self.p.mended_round == verdict.round && gate::verdict_blocker(verdict).is_none())
    }

    /// Whether the author left the checkout exactly at the commit the review
    /// passed. Files left uncommitted are not: they are somebody's work.
    pub(super) fn left_as_reviewed(&self) -> bool {
        let Some(verdict) = self.mending() else { return false };
        self.host.workspace(&self.cwd).is_ok_and(|workspace| workspace.dirty.is_empty() && workspace.branch.as_deref() == Some(self.p.branch.as_str()) && same_commit(&workspace.head, &verdict.commit))
    }

    /// A turn of the author's ended, and the reviewed commit is where it was.
    /// Whether that was settled here.
    pub(super) fn looked_at_small_findings(&mut self, report: &AuthorReport, message: &str) -> Result<bool> {
        // One a person started or stopped is judged as any other of the author's.
        if self.p.state != State::Working || self.p.answered.is_some() || !self.left_as_reviewed() { return Ok(false); }
        let author = self.p.author.clone();
        // Somebody's message still waits for it: the turn that one starts decides.
        if self.host.holds_message(&author) {
            self.p.person_spoke = true;
            return Ok(true);
        }
        // A turn from before the findings reached it, a person's chat for one.
        if !self.p.person_spoke && !self.host.turn_for(&author, &self.p.id) { return Ok(true); }
        let background = self.host.background_work(&author);
        match report {
            AuthorReport::Done { .. } if verdict::says_checks_failed(message) => return Ok(false),
            AuthorReport::Done { checks, .. } => {
                if *checks == LocalChecks::Passed { self.checks_passed_here(); }
                self.merge_as_reviewed("The author session left the small findings as they are.")?;
            }
            AuthorReport::Pending { .. } if verdict::says_checks_failed(message) => return Ok(false),
            AuthorReport::Pending { reason } => {
                if let Some(what) = background.as_deref() {
                    self.author_pending(reason.as_deref(), what);
                } else if self.host.agent_busy(&author) {
                    self.author_pending(reason.as_deref(), "its next turn");
                } else if !self.p.person_spoke && !self.p.reminded {
                    if self.halted() {
                        return Ok(true);
                    }
                    self.doing = "Asking the session again";
                    self.p.reminded = true;
                    self.settle(State::Working, None, "Asked the author session again for its report.");
                    self.save()?;
                    self.host.send_fix(&author, &prompts::author_pending_reminder(), &self.p.id)?;
                    self.record("reminder", "Asked the author session again: it reported pending, but nothing it started is still running.").session_id = Some(author.session_id);
                } else {
                    let detail = reason.clone().unwrap_or_else(|| {
                        if self.p.person_spoke {
                            "Somebody wrote to it while it looked at small findings, and it did not say that it is done.".into()
                        } else {
                            "It reported pending, but nothing it started is still running.".into()
                        }
                    });
                    self.needs_you(StopReason::AuthorNotDone { detail });
                }
            }
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) if background.is_some() => {
                self.author_pending(None, background.as_deref().unwrap());
            }
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) if !self.p.person_spoke => self.merge_as_reviewed("The author session left the small findings as they are.")?,
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) => self.needs_you(StopReason::AuthorNotDone { detail: "Somebody wrote to it while it looked at small findings, and it did not say that it is done.".into() }),
            AuthorReport::NotDone { reason } | AuthorReport::NotReproducible { reason } => self.needs_you(StopReason::AuthorNotDone { detail: reason.clone().unwrap_or_else(|| "It did not say what it needs.".into()) }),
        }
        Ok(true)
    }

    /// The checks pass on the reviewed commit, whatever was said of it before.
    fn checks_passed_here(&mut self) {
        let Some(commit) = self.p.verdict.as_ref().map(|verdict| verdict.commit.clone()) else { return };
        self.p.failed_local_checks.retain(|failed| !same_commit(failed, &commit));
    }

    /// From the poller, once an author has been quiet for long enough.
    pub(super) fn look_at_quiet_author(&mut self) -> Result<()> {
        let author = self.p.author.clone();
        // Its turn may have ended just now, with a word that is still on its way
        // here, or because somebody stopped it: only one seen idle for a while is quiet.
        if self.answer_awaited() || self.host.holds_message(&author) || self.mending().is_none() { return Ok(()); }
        if !self.left_as_reviewed() { return self.push_and_review(); }
        self.merge_or_ask(&format!("The author session said nothing about the small findings for {QUIET_MINUTES} minutes."))
    }

    /// On to the merge, unless a person had a word with the author meanwhile.
    pub(super) fn merge_or_ask(&mut self, why: &str) -> Result<()> {
        if !self.p.person_spoke { return self.merge_as_reviewed(why); }
        self.needs_you(StopReason::SessionStopped { role: Role::Author.label().into(), detail: why.into() });
        Ok(())
    }

    /// On to the merge with the commit the review passed.
    pub(super) fn merge_as_reviewed(&mut self, why: &str) -> Result<()> {
        self.record("note", format!("{why} The reviewed commit goes on to the merge."));
        self.enter(Stage::Merge, "Checking the pull request.");
        self.evaluate(Merger::Pipeline)
    }

    /// The same after a restart, when many runs are looked at in a row: the
    /// poller asks GitHub, as for any other that waits there.
    pub(super) fn merge_as_reviewed_later(&mut self, why: &str) {
        self.record("note", format!("{why} The reviewed commit goes on to the merge."));
        self.p.stage = Stage::Merge;
        self.settle(State::Waiting, None, "Checking the pull request.");
    }

    /// What the merge left open, into an issue of its own. The merge is
    /// stored first: a runtime that ends in between opens none, rather than
    /// two. A security finding is not written into another issue.
    pub(super) fn open_follow_up(&mut self, link: &PrLink) {
        if self.p.follow_up.is_some() || self.settings_error.is_some() || self.settings.small_findings() == SmallFindings::Leave { return; }
        let Some(verdict) = self.p.verdict.clone() else { return };
        let small: Vec<Finding> = verdict.small().filter(|finding| !finding.security).cloned().collect();
        if small.is_empty() { return; }
        let count = small.len();
        let left = format!("{count} small finding{} stayed open", if count == 1 { "" } else { "s" });
        // A workspace's token may read issues and not write them.
        if self.p.cloud {
            self.record("note", format!("{left}. The review on the pull request lists {}.", if count == 1 { "it" } else { "them" })).url = Some(link.url.clone());
            return;
        }
        let issue = self.p.issue.clone();
        // An ordinary chat is no ticket: its project gets an issue only when it asked for them.
        if issue.is_none() && self.settings.small_findings() != SmallFindings::Ticket {
            self.record("note", format!("{left}. The review on the pull request lists {}.", if count == 1 { "it" } else { "them" })).url = Some(link.url.clone());
            return;
        }
        let from_follow_up = issue.as_ref().is_some_and(|issue| self.p.issue_body.clone().or_else(|| self.host.issue_body(&self.p.project_path, issue)).is_some_and(|body| body.contains(prompts::FOLLOW_UP_MARKER)));
        if from_follow_up {
            self.record("note", format!("{left}. This run came from a follow-up issue itself, so it opens no other.")).url = Some(link.url.clone());
            return;
        }
        if let Err(error) = self.save() {
            log::warn!("issue pipeline {}: the merge could not be stored, so no follow-up issue is opened: {error:#}", self.p.id);
            return;
        }
        let (title, body) = prompts::follow_up_issue(&small, link.number, &verdict.commit, &link.url);
        match self.host.open_issue(&self.cwd, &link.url, issue.as_ref(), &title, &body) {
            Ok((identifier, url)) => {
                self.record("followUp", format!("{left}: opened {identifier}.")).url = Some(url.clone());
                self.p.follow_up = Some(super::super::FollowUp { identifier, url, findings: count as u32 });
            }
            Err(error) => {
                self.record("note", format!("{left}, and no issue could be opened for {}: {error:#}", if count == 1 { "it" } else { "them" })).url = Some(link.url.clone());
            }
        }
    }
}
