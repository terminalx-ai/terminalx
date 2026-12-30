//! The steps only a ticket's pipeline takes: it starts with settings of its
//! own, goes on by itself after its workspace slept, stops a turn that waits
//! for an answer nobody is there to give, and asks the server for its merge.

use chrono::TimeDelta;

use super::super::ticket::{not_let_through, short_text, slept_since, Head, MergePerson, MergeWait, TicketRun, FOR_AUTOMATION, FOR_CHECKS, FOR_CONFLICT, FOR_MERGEABILITY, FOR_SERVER, MERGEABILITY_MINUTES};
use super::*;

/// How often in a row a turn cut off by a sleep is taken up again before a
/// person is asked: a workspace that is stopped over and over gets nowhere,
/// and each try costs a turn.
const CONTINUES: u32 = 3;
/// How long the server is left alone after it gave no usable answer.
const SERVER_RETRY: std::time::Duration = std::time::Duration::from_secs(60);
/// The same after it saw a conflict that GitHub does not show here yet.
const CONFLICT_RETRY: TimeDelta = TimeDelta::seconds(15);
/// What the server's own waiting time is held to.
const RETRY_AFTER: std::ops::RangeInclusive<u64> = 10..=900;

/// Start the pipeline of a ticket in the session made for it. Only in a cloud
/// workspace: anywhere else there is no server that merges for it, and the
/// ordinary pipeline does everything it needs.
pub fn start_ticket(host: &dyn Host, session_id: &str, tab_id: &str, ticket: TicketRun, max_rounds: u32, issue_body: &str) -> Result<Pipeline> {
    if !host.cloud() { bail!("A ticket of a cloud automation is carried by a cloud workspace only."); }
    let lock = step_lock(&format!("start:{session_id}"));
    let _start = lock.lock().unwrap_or_else(|error| error.into_inner());
    let session = host.session(session_id)?;
    refuse_run_worker(&session)?;
    if session.tab(tab_id).is_none() { bail!("tab {tab_id} not found in session {session_id}"); }
    if store::list()?.iter().any(|other| other.ticket_run.as_ref().is_some_and(|other| other.run_id == ticket.run_id)) {
        bail!("This ticket's run has a pipeline here already.");
    }
    let mut pipeline = new_pipeline(host, &session, tab_id, Switches::default(), Some(issue_body), &SwitchActor::System)?;
    pipeline.max_rounds = max_rounds;
    pipeline.fix_checks = true;
    if ticket.verified {
        // Not what `new_pipeline` said of every other cloud workspace.
        if let Some(event) = pipeline.events.iter_mut().rev().find(|event| event.kind == "note") {
            event.message = "TerminalX merges this ticket's pull request once it is reviewed and its checks passed on GitHub. What the automation or the project keeps for a person stops at Ready to merge.".into();
        }
    }
    pipeline.ticket_run = Some(ticket);
    store::insert(&pipeline)?;
    host.changed(&pipeline);
    Ok(pipeline)
}

/// The ticket reached its author: from here on the pipeline goes on by itself.
pub fn ticket_begun(host: &dyn Host, id: &str) -> Result<Pipeline> {
    run(host, id, true, OnError::Report, |step| {
        if let Some(ticket) = step.p.ticket_run.as_mut() { ticket.begun = true; }
        Ok(())
    })
}

/// The run is over on the server, or could not go on here: nothing further
/// happens to its ticket, which somebody else may have by now. One that has
/// ended by itself stays as it ended, and one whose pull request was merged
/// or closed ends as that: it is why most runs are over on the server.
pub fn end_ticket(host: &dyn Host, id: &str, why: &str) -> Result<Pipeline> {
    let stored = store::get(id)?;
    if stored.stopped || ending_of(&stored).is_some() { return Ok(stored); }
    store::set_switches(id, |pipeline| pipeline.stopped = true)?;
    run(host, id, true, OnError::Report, |step| {
        step.end_as_the_pull_request_did();
        if ending_of(&step.p).is_none() { step.settle(State::Stopped, None, why); }
        Ok(())
    })
}

/// A turn needed a person who was not there, and was ended. The pipeline
/// stops with `detail`, the question most often: whoever answers it later
/// sends a message, which starts a turn of its own. It is never taken as the
/// permission the ended turn asked for.
pub fn turn_unanswered(host: &dyn Host, session_id: &str, tab_id: &str, detail: &str) {
    turn_failed(host, session_id, tab_id, detail);
    // The end of that turn is also told by whoever watches the agent, in
    // words that leave the reason out, and may have been told first.
    let Some((pipeline, role)) = taking_part(session_id, tab_id) else { return };
    let told = run(host, &pipeline.id, false, OnError::Report, |step| {
        let same_stop = matches!(&step.p.reason, Some(StopReason::SessionStopped { role: stopped, detail: said }) if stopped == role.label() && said != detail);
        if step.p.state == State::NeedsYou && same_stop {
            step.needs_you(StopReason::SessionStopped { role: role.label().into(), detail: detail.to_string() });
        }
        Ok(())
    });
    if let Err(error) = told { log::warn!("issue pipeline {}: {error:#}", pipeline.id); }
}

/// The workspace woke: a wait for the server was measured by a clock that
/// went on meanwhile, and what it waited for may long be there.
pub fn ticket_woke(host: &dyn Host) {
    for pipeline in store::list().unwrap_or_default().into_iter().filter(|pipeline| pipeline.ticket_run.as_ref().is_some_and(|ticket| ticket.merge_wait.is_some())) {
        let woken = run(host, &pipeline.id, false, OnError::Report, |step| {
            let now = step.host.now();
            if let Some(wait) = step.p.ticket_run.as_mut().and_then(|ticket| ticket.merge_wait.as_mut()) { wait.until = wait.until.min(now); }
            Ok(())
        });
        if let Err(error) = woken { log::warn!("issue pipeline {}: {error:#}", pipeline.id); }
    }
}

/// After the runtime started again: go on where the workspace was stopped.
/// A stage that finished is not done again, and one that was cut off is taken
/// up in the round it was in. `interrupted` are the tabs that were in a turn.
pub(super) fn pick_up(host: &dyn Host, pipeline: &Pipeline, interrupted: &[(String, String)]) {
    let begun = pipeline.ticket_run.as_ref().is_some_and(|ticket| ticket.begun);
    if begun { go_on_after_restart(host, pipeline, interrupted); }
}

/// [`pick_up`] for a ticket an automation started on this computer, in the
/// worktree made for it. Whoever calls has seen that it is one, that it
/// reached its author, and that the ticket is still this computer's.
pub fn take_up(host: &dyn Host, id: &str, interrupted: &[(String, String)]) -> Result<Pipeline> {
    let pipeline = store::get(id)?;
    // At rest, or with a person since: theirs.
    if pipeline.state == State::Working || (pipeline.state == State::Waiting && pipeline.checking_locally) { go_on_after_restart(host, &pipeline, interrupted); }
    store::get(id)
}

fn go_on_after_restart(host: &dyn Host, pipeline: &Pipeline, interrupted: &[(String, String)]) {
    if pipeline.stopped || ending_of(pipeline).is_some() { return; }
    let restarted = restarted(host);
    // Before anything works in the checkout again, a person who answers too.
    let unlocked = run(host, &pipeline.id, false, OnError::Report, |step| {
        let gone = step.host.clear_dead_locks(&step.cwd, &step.p.branch);
        if !gone.is_empty() { step.record("note", format!("{restarted} during a git command. Removed what it left locked: {}.", list(&gone))); }
        Ok(())
    });
    if let Err(error) = unlocked { log::warn!("issue pipeline {}: {error:#}", pipeline.id); }
    // On a computer the command may outlive the runtime that started it. A
    // second one beside it would work in the same checkout: a person's.
    if pipeline.checking_locally && !matches!(host.validation_pending(pipeline), Ok(false)) {
        recover_reservations(host, std::slice::from_ref(pipeline), true);
        return;
    }
    // Its command died with the runtime. Nothing came of it, so it runs again.
    if pipeline.checking_locally {
        log_failure(&pipeline.id, run(host, &pipeline.id, false, OnError::NeedsYou, |step| {
            step.p.checking_locally = false;
            step.p.stage = Stage::Merge;
            step.settle(State::Waiting, None, format!("{restarted} during the local checks. They run again."));
            Ok(())
        }));
        return;
    }
    if pipeline.state != State::Working {
        // A person's already. The checkout is not kept for a resolver that is gone.
        if pipeline.resolution.is_some() { recover_reservations(host, std::slice::from_ref(pipeline), true); }
        return;
    }
    let at_work = pipeline.at_work();
    let cut_off = at_work.as_ref().is_some_and(|who| interrupted.iter().any(|(session_id, tab_id)| *session_id == who.session_id && *tab_id == who.tab_id));
    // Its turn had ended, and only the step that would have read it was lost.
    if let Some(who) = at_work.as_ref().filter(|_| !cut_off) {
        let changed = DateTime::parse_from_rfc3339(&pipeline.modified).ok().map(|at| at.with_timezone(&Utc));
        if let Some((_, reply)) = host.last_reply(who).filter(|(at, _)| changed.is_some_and(|changed| *at > changed)) {
            return turn_completed(host, &who.session_id, &who.tab_id, Some(&reply));
        }
    }
    let (stage, state) = (pipeline.stage, pipeline.state);
    log_failure(&pipeline.id, run(host, &pipeline.id, false, OnError::NeedsYou, |step| {
        // Settled by something else since the list was read.
        if (step.p.stage, step.p.state) == (stage, state) { step.go_on(at_work.as_ref(), cut_off) } else { Ok(()) }
    }));
}

/// What cut the work off, as the start of a sentence.
fn restarted(host: &dyn Host) -> &'static str {
    if host.cloud() { "The workspace slept" } else { "TerminalX was closed or the computer slept" }
}

fn log_failure(id: &str, result: Result<Pipeline>) {
    if let Err(error) = result { log::warn!("issue pipeline {id}: {error:#}"); }
}

impl Pipeline {
    /// The conversation whose turn the pipeline waits for.
    pub(crate) fn at_work(&self) -> Option<SessionRef> {
        match self.stage {
            // At whatever stage it was answered.
            _ if self.answered.is_some() => Some(self.author.clone()),
            Stage::Reproduce | Stage::Plan | Stage::Work | Stage::Address => Some(self.author.clone()),
            Stage::Review => self.reviewer.clone(),
            Stage::Resolve => self.resolver.clone(),
            Stage::PullRequest | Stage::Merge => None,
        }
    }
}

impl Step<'_> {
    /// Settle a merge or a close that was not heard of here. What cannot be
    /// read leaves everything as it is.
    fn end_as_the_pull_request_did(&mut self) {
        if self.p.pr.is_none() { return; }
        if let Err(error) = self.notice_outcome() { log::warn!("issue pipeline {}: read how the pull request ended: {error:#}", self.p.id); }
    }

    /// Remember the head the server matches finished checks to.
    pub(super) fn note_head(&mut self, pr: &PrSnapshot) {
        if let Some(ticket) = self.p.ticket_run.as_mut() { ticket.head = Some(Head { sha: pr.head_sha.clone(), branch: pr.head.clone() }); }
    }

    /// Whether a ticket's reviewed branch moved to `head` without its author
    /// at work since, and the pipeline stopped for it. On a computer such a
    /// commit is reviewed like any other: somebody sits there. Here it may be
    /// the reviewer's, or something it left running, and the same reviewer
    /// would pass it, with nobody to read it before the merge.
    pub(super) fn moved_by_nobody_known(&mut self, head: &str) -> bool {
        if self.p.ticket_run.is_none() || self.author_at_work_during_review() { return false; }
        let reviewed = self.p.verdict.as_ref().map(|verdict| verdict.commit.clone()).unwrap_or_default();
        self.needs_you(StopReason::ReviewerChangedWorkspace {
            detail: format!("the branch moved to {} after the review of {}, and the author session was not at work since, so whose change it is cannot be told. Have it reviewed if it is yours.", short(head), short(&reviewed)),
        });
        true
    }

    /// GitHub has said whether the branch merges, or still has not: whether
    /// it has been waited for as long as it is given.
    pub(super) fn mergeable(&mut self, said: bool) -> bool {
        let now = self.host.now();
        let Some(ticket) = self.p.ticket_run.as_mut() else { return false };
        if said {
            ticket.mergeability_since = None;
            return false;
        }
        let since = *ticket.mergeability_since.get_or_insert(now);
        waited(&self.p, since, now).num_minutes() >= i64::from(MERGEABILITY_MINUTES)
    }

    /// Somebody wants another look: what the server said last no longer holds it back.
    pub(super) fn ask_anew(&mut self) {
        if let Some(ticket) = self.p.ticket_run.as_mut() { (ticket.merge_wait, ticket.merge_person) = (None, None); }
    }

    /// Whether this is a ticket's run that goes on by itself: on a workspace
    /// made for it, or on a computer until a person writes there.
    pub(super) fn nobody_watches(&self) -> bool {
        match &self.p.ticket_run {
            Some(ticket) => ticket.begun,
            None => self.host.unattended(&self.p),
        }
    }

    /// Whether a ticket's turn ended on an error after the workspace, or the
    /// computer its automation runs on, slept in the middle of it. One suspended with its memory carries on in the same
    /// process, with its agent's connections long gone: that is a turn cut off
    /// by the sleep, as after a restart. One that somebody stopped is not, and
    /// neither is one that breaks again without another sleep.
    pub(super) fn broke_asleep(&self, role: Role, who: &SessionRef) -> bool {
        if !self.nobody_watches() || self.p.state != State::Working || self.p.stopped || ending_of(&self.p).is_some() { return false; }
        // An answered author is at work beside whatever stage it was answered in.
        if role != Role::Author && self.p.answered.is_some() { return false; }
        self.host.broken_turn(who).is_some_and(|began| {
            let now = self.host.now();
            if self.p.ticket_run.is_some() { slept_since(&self.p, began, now) } else { super::super::awake::slept(began, now) }
        })
    }

    /// Take up the stage the workspace was stopped in.
    pub(super) fn go_on(&mut self, at_work: Option<&SessionRef>, cut_off: bool) -> Result<()> {
        // Looked at by the poller, which settles a merge that was asked for too.
        if self.p.stage == Stage::Merge && at_work.is_none() { return Ok(()); }
        let count = self.p.ticket_run.as_mut().map_or(&mut self.p.continued, |ticket| &mut ticket.continued);
        *count += 1;
        let continued = *count;
        if continued > CONTINUES {
            // Over small findings nobody has to be asked for that.
            if self.p.answered.is_none() && !self.p.person_spoke && self.left_as_reviewed() {
                self.merge_as_reviewed_later("The author session was cut off too often over the small findings.");
                return Ok(());
            }
            let role = at_work.and_then(|who| self.p.role_of(&who.session_id, &who.tab_id)).unwrap_or(Role::Author);
            self.needs_you(StopReason::SessionStopped { role: role.label().into(), detail: format!("{} {continued} times in a row before it could finish.", if self.host.cloud() { "The workspace was stopped" } else { "TerminalX was closed or the computer slept" }) });
            return Ok(());
        }
        self.doing = if self.host.cloud() { "Going on after the workspace slept" } else { "Going on after a restart" };
        // The reviewer and the resolver run on the author's agent.
        self.host.signed_in(&self.p.author)?;
        match self.p.stage {
            _ if self.p.answered.is_some() => self.author_goes_on(),
            Stage::Reproduce | Stage::Plan | Stage::Work => self.author_goes_on(),
            Stage::Address => match self.p.verdict.clone().filter(|verdict| !cut_off && self.p.findings_sent_round < verdict.round) {
                // They never reached the author.
                Some(verdict) => self.send_findings(&verdict),
                None => self.author_goes_on(),
            },
            // Finds the pull request, if it was opened before the stop.
            Stage::PullRequest => self.open_pull_request(),
            Stage::Review => {
                // The reviewer works in the author's checkout with the
                // author's rights. Whatever is not as it was handed over is
                // judged as at the end of a review: asked for again as it is,
                // the reviewer would be given its own change to pass.
                let commit = self.p.review_commit.clone().context("no review was asked for")?;
                let workspace = self.host.workspace(&self.cwd)?;
                if !same_commit(&workspace.head, &commit) { return self.moved_during_review(&commit, &workspace); }
                if !workspace.dirty.is_empty() {
                    self.needs_you(StopReason::ReviewerChangedWorkspace { detail: format!("its turn was cut off with uncommitted changes in {}.", list(&workspace.dirty)) });
                    return Ok(());
                }
                self.review_cut_off = true;
                self.request_review(false)
            }
            // Counted as another resolution, within the limit there is for
            // them. Past it the checkout is a person's, not a dead resolver's.
            Stage::Resolve => {
                self.require_resolver_identity()?;
                if let Some(resolution) = self.p.resolution.take() { self.p.interrupted_resolution = Some(resolution); }
                self.restart_resolution(false)
            }
            Stage::Merge => Ok(()),
        }
    }

    fn author_goes_on(&mut self) -> Result<()> {
        if self.author_session().is_none() || self.halted() { return Ok(()); }
        self.doing = "Asking the author session to go on";
        let answered = self.p.answered.clone();
        let note = self.p.note.clone().filter(|_| answered.is_some());
        let restarted = restarted(self.host);
        self.settle(State::Working, None, note.unwrap_or_else(|| format!("{restarted} during the author session's turn. It was asked to go on.")));
        self.p.answered = answered;
        let author = self.p.author.clone();
        self.record("resumed", format!("{restarted} during the author session's turn; asked it to go on where it stopped.")).session_id = Some(author.session_id.clone());
        // Written first: the answer may come before this step ends.
        self.save()?;
        let prompt = prompts::author_cut_off(self.p.issue.as_ref());
        // Only a turn known to be for a CI fix has its commit pushed, and only
        // one for the small findings answers them.
        if self.p.ci_fix.as_ref().is_some_and(|fix| fix.is(super::super::ci_fix::FIXING)) || self.mending().is_some() { self.host.send_fix(&author, &prompt, &self.p.id) } else { self.host.send(&author, &prompt) }
    }

    /// Every rule here holds for the pull request's head. Ask the server,
    /// which reads GitHub for itself and decides. Whatever is not a clear
    /// answer is a wait: nothing is concluded from it, least of all a merge.
    pub(super) fn ask_server(&mut self, pr: &PrSnapshot, link: &PrLink, checks: Option<PipelineChecks>, waited_since: Option<String>) -> Result<()> {
        if self.halted() { return Ok(()); }
        self.doing = "Asking for the merge";
        let commit = pr.head_sha.clone();
        let ticket = self.p.ticket_run.clone().context("Only a ticket's pipeline may ask for a merge in a cloud workspace.")?;
        // The checks are not listed beside the server's words: they passed, and
        // the issue page shows either the list or the note, which is what
        // tells a person why this one is theirs.
        if let Some(person) = ticket.merge_person.filter(|person| same_commit(&person.commit, &commit)) {
            self.settle(State::ReadyToMerge, Some(StopReason::CloudWorkspace), person.text);
            return Ok(());
        }
        let since = waited_since.unwrap_or_else(|| self.stamp());
        let last = ticket.merge_wait.filter(|wait| same_commit(&wait.commit, &commit));
        if let Some(wait) = &last {
            // A paused automation is waited for as long as it is paused, and a
            // conflict until the server's answer to the next question says so.
            let (limit, over) = match wait.what.as_str() {
                FOR_AUTOMATION | FOR_CONFLICT => (0, false),
                FOR_MERGEABILITY => (MERGEABILITY_MINUTES, self.mergeable(false)),
                _ => (CHECKS_WAIT_MINUTES, self.seconds_since(&since).unwrap_or(0) >= i64::from(CHECKS_WAIT_MINUTES) * 60),
            };
            if over {
                let waited = if wait.what == FOR_MERGEABILITY { not_let_through() } else { format!("{} for {limit} minutes.", wait_line(&wait.what)) };
                let message = format!("{waited} Nothing was merged. Check again, or merge it yourself.");
                if let Some(ticket) = self.p.ticket_run.as_mut() { (ticket.merge_wait, ticket.mergeability_since) = (None, None); }
                self.needs_you(StopReason::Failed { step: "Merging the pull request".into(), message });
                return Ok(());
            }
            if self.host.now() < wait.until {
                self.wait_for_server(pr, checks, since, wait.clone());
                return Ok(());
            }
        }
        let ask = match MergeAsk::of(&self.p, pr) {
            Ok(ask) => ask,
            Err(why) => {
                self.needs_you(StopReason::Failed { step: "Verifying the result".into(), message: format!("{why}, so no merge was asked for") });
                return Ok(());
            }
        };
        // Noted before the call, as a merge of the pipeline's own is: if the
        // answer is lost, the merge is still known to have been asked for.
        if let Some(ticket) = self.p.ticket_run.as_mut() { ticket.merge_asked = Some(commit.clone()); }
        self.p.waiting_since = Some(since.clone());
        self.p.state = State::Working;
        self.p.reason = None;
        self.p.note = Some(format!("Asking for the merge of {}.", short(&commit)));
        self.save()?;
        let answer = self.host.ask_to_merge(&ask);
        // Another merge brought a conflict in, and the server read GitHub after
        // this workspace did. The next look here sees it too and has it
        // resolved: left to a person, the machine would sleep on it. For as
        // long as GitHub is given to work out whether the branch merges.
        let conflict = matches!(&answer, Ok(MergeAnswer::Person { reason, .. }) if matches!(reason.as_str(), "conflicts" | "behind"))
            && store::get(&self.p.id).is_ok_and(|stored| stored.resolve_conflicts)
            && !self.mergeable(false);
        let ticket = self.p.ticket_run.get_or_insert_default();
        if answer.is_ok() { ticket.merge_asked = None; }
        ticket.merge_wait = None;
        match answer {
            Ok(MergeAnswer::Merged) => {
                self.p.waiting_since = None;
                self.merged(link, &commit, MergedBy::Pipeline);
            }
            Ok(MergeAnswer::Person { .. }) if conflict => {
                let until = self.host.now() + CONFLICT_RETRY;
                self.wait_for_server(pr, checks, since, MergeWait { commit, what: FOR_CONFLICT.into(), until });
            }
            Ok(MergeAnswer::Person { reason, text }) => {
                let text = Some(short_text(&text)).filter(|text| !text.is_empty()).unwrap_or_else(|| StopReason::CloudWorkspace.describe());
                ticket.merge_person = Some(MergePerson { commit, reason, text: text.clone() });
                self.p.waiting_since = None;
                // An older app knows the reason, and it is true: a person merges this one.
                self.settle(State::ReadyToMerge, Some(StopReason::CloudWorkspace), text);
            }
            Ok(MergeAnswer::Wait { what, retry_after }) => {
                self.mergeable(what != FOR_MERGEABILITY);
                let until = self.host.now() + TimeDelta::seconds(retry_after.as_secs().clamp(*RETRY_AFTER.start(), *RETRY_AFTER.end()) as i64);
                self.wait_for_server(pr, checks, since, MergeWait { commit, what, until });
            }
            Ok(MergeAnswer::Settled(state)) => {
                self.p.waiting_since = None;
                self.p.stopped = store::set_switches(&self.p.id, |pipeline| pipeline.stopped = true)?.stopped;
                // Over because it was merged, by an earlier request whose
                // answer was lost, or for another reason: GitHub knows.
                if let Some(ticket) = self.p.ticket_run.as_mut() { ticket.merge_asked = Some(commit); }
                self.end_as_the_pull_request_did();
                if ending_of(&self.p).is_none() {
                    self.settle(State::Stopped, None, format!("The automation's run is over on the server ({}).", short_text(&state)));
                }
            }
            Err(error) => {
                log::warn!("issue pipeline {}: ask for the merge: {error:#}", self.p.id);
                // It may have been made all the same; the pull request knows.
                if let Ok(now) = self.host.pull_request(&self.cwd, link.number) {
                    if now.state == "MERGED" {
                        self.p.waiting_since = None;
                        self.merged(link, &now.head_sha, MergedBy::Pipeline);
                        return Ok(());
                    }
                }
                let until = self.host.now() + TimeDelta::seconds(SERVER_RETRY.as_secs() as i64);
                self.wait_for_server(pr, checks, since, MergeWait { commit, what: FOR_SERVER.into(), until });
            }
        }
        Ok(())
    }

    fn wait_for_server(&mut self, pr: &PrSnapshot, checks: Option<PipelineChecks>, since: String, wait: MergeWait) {
        self.note_checks(pr, checks, Some(since.clone()), wait.what == FOR_CHECKS);
        self.p.waiting_since = Some(since);
        let note = format!("{}. Nothing is merged before that.", wait_line(&wait.what));
        if let Some(ticket) = self.p.ticket_run.as_mut() { ticket.merge_wait = Some(wait); }
        self.settle(State::Waiting, None, note);
    }
}

/// What is waited for before a merge, as the start of a sentence.
fn wait_line(what: &str) -> &'static str {
    match what {
        FOR_CHECKS => "Waiting for checks on GitHub that have not finished",
        FOR_MERGEABILITY => "Waiting for GitHub to work out whether the branch merges",
        FOR_CONFLICT => "Waiting for GitHub to show what another merge left between the branch and its base",
        FOR_AUTOMATION => "Waiting for the automation, which is paused or at a limit",
        _ => "Waiting for TerminalX's server to answer",
    }
}
