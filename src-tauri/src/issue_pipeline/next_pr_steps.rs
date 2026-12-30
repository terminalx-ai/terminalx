//! The branch of a merged run goes on: its author commits again, and another
//! pull request is opened from it. The run goes on with that one, as the same
//! record: everything that finds a run by its session, its issue or its id
//! finds the one at work. What it was on before is kept in
//! [`Pipeline::earlier`], and nothing of it counts for the new pull request:
//! that one is reviewed from the start and passes every hold by itself.
//!
//! A merged run whose branch has nothing new stays what it is.

use super::*;
use super::super::EarlierPullRequest;

/// When each merged run was last looked at for new work on its branch.
static LOOKED: Mutex<BTreeMap<String, DateTime<Utc>>> = Mutex::new(BTreeMap::new());

/// Whether asking `action` of a run is asking it to go on after its merge. A
/// ticket's never does: its server has closed it, and merges nothing more for it.
pub(super) fn may_be_asked(pipeline: &Pipeline, action: Action) -> bool {
    matches!(action, Action::Review | Action::Advance | Action::Refresh)
        && pipeline.state == State::Merged && !pipeline.stopped && pipeline.ticket_run.is_none()
}

/// Someone asks for a review of a merged run, or to push it forward, or for a
/// look at it. Refused as any merged run is while its branch has nothing new.
pub(super) fn ask(host: &dyn Host, id: &str, action: Action, actor: &SwitchActor) -> Result<Pipeline> {
    // Moved first and only then put to work: what fails in the first step
    // leaves the merge as it stands, and what fails in the second is a stop
    // of the new pull request.
    run(host, id, false, OnError::Report, |step| {
        // The poller may have taken it up meanwhile.
        if step.p.state != State::Merged { return Ok(()); }
        let label = step.p.label().to_string();
        let Some(workspace) = step.work_since_merge()? else { bail!("{label} is merged.") };
        if let Some(pr) = step.next_pull_request()? { return step.go_on_with(&pr, actor); }
        if !step.is_new_work(&workspace) { bail!("{label} is merged."); }
        if action != Action::Advance {
            bail!("{label} is merged. Its branch has new commits and no open pull request: open one from {}, or advance this run to have TerminalX open it.", step.p.branch);
        }
        step.go_on_without_one(actor)
    })?;
    run(host, id, false, OnError::NeedsYou, |step| match step.p.stage {
        Stage::PullRequest if step.p.pr.is_none() => step.open_pull_request(),
        Stage::Merge if step.p.state != State::Merged => step.evaluate(Merger::Pipeline),
        _ => Ok(()),
    })
}

/// Nobody asked: the author's turn ended, or the timer came by. Only a pull
/// request that is there is taken up, and the next look starts its review.
pub(super) fn look(host: &dyn Host, id: &str) {
    LOOKED.lock().unwrap_or_else(|error| error.into_inner()).insert(id.to_string(), host.now());
    let looked = run(host, id, false, OnError::Background, |step| {
        // A person who turned Auto PR off here wants no more of it on this branch.
        let wanted = !step.p.rests && step.author.as_ref().is_some_and(|author| author.auto_pr.on != Some(false));
        if step.p.state != State::Merged || step.p.ticket_run.is_some() || !wanted || step.work_since_merge()?.is_none() { return Ok(()); }
        match step.next_pull_request()? {
            Some(pr) => step.go_on_with(&pr, &SwitchActor::System),
            None => Ok(()),
        }
    });
    if let Err(error) = looked { log::info!("issue pipeline {id}, after its merge: {error:#}"); }
}

/// The timer's pass over merged runs: a few at a time, the ones looked at
/// longest ago first, and none that nothing has happened to for weeks. GitHub
/// is asked only about a branch whose checkout has something new.
pub(super) fn poll(host: &dyn Host, pipelines: &[Pipeline]) {
    let now = host.now();
    let mut due: Vec<(Option<DateTime<Utc>>, &str)> = {
        let looked = LOOKED.lock().unwrap_or_else(|error| error.into_inner());
        pipelines.iter()
            .filter(|pipeline| may_be_asked(pipeline, Action::Refresh))
            .filter(|pipeline| DateTime::parse_from_rfc3339(&pipeline.modified).is_ok_and(|modified| (now - modified.with_timezone(&Utc)).num_days() < PARKED_FOR_DAYS))
            .map(|pipeline| (looked.get(&pipeline.id).copied(), pipeline.id.as_str()))
            .filter(|(looked, _)| looked.is_none_or(|looked| (now - looked).num_minutes() >= PARKED_EVERY_MINUTES))
            .collect()
    };
    due.sort();
    for (_, id) in due.into_iter().take(PARKED_PER_PASS) { look(host, id); }
}

impl Step<'_> {
    /// The checkout, if it is on the run's branch and past the commit that was
    /// merged with work the base does not have. Asks Git and not GitHub.
    fn work_since_merge(&self) -> Result<Option<Workspace>> {
        let (Some(merged), Some(_)) = (&self.p.merged, &self.author) else { return Ok(None) };
        let workspace = self.host.workspace(&self.cwd)?;
        let past = workspace.branch.as_deref() == Some(self.p.branch.as_str())
            && workspace.ahead_of_base > 0
            && !same_commit(&workspace.head, &merged.commit);
        Ok(past.then_some(workspace))
    }

    /// Whether what is there is work of its own, and not only the base merged
    /// into the branch: after a squash the old commits still count as ahead.
    /// Where Git cannot tell, nothing is opened for it.
    fn is_new_work(&self, workspace: &Workspace) -> bool {
        self.p.merged.as_ref().is_some_and(|merged| self.host.new_work(&self.cwd, &merged.commit, workspace, &self.p.created).unwrap_or_else(|error| {
            log::warn!("issue pipeline {}: what is new since its merge could not be read: {error:#}", self.p.id);
            false
        }))
    }

    /// The open pull request from the run's branch that is not one it had.
    fn next_pull_request(&self) -> Result<Option<PrSnapshot>> {
        let had = |url: &str| self.p.pr.iter().chain(self.p.earlier.iter().map(|earlier| &earlier.pr)).any(|link| pull_request_key(&link.url) == pull_request_key(url));
        let merged = |head: &str| self.p.merged.as_ref().is_some_and(|merged| same_commit(&merged.commit, head));
        Ok(self.host.open_pull_request(&self.cwd, &self.p.branch)?
            .filter(|pr| pr.state == "OPEN" && pr.head == self.p.branch && !had(&pr.url) && !merged(&pr.head_sha)))
    }

    /// What a new run would be refused for holds here too: a merged one was
    /// over, and may stand in a folder or a project where none starts now.
    fn refuse_to_go_on(&self) -> Result<()> {
        let author = self.author.as_ref().context("The author session is gone")?;
        refuse_run_worker(author)?;
        if let Some(error) = &self.settings_error { bail!("The project's Autopilot settings could not be read: {error}"); }
        if !self.settings.enabled { bail!("Autopilot is turned off for this project."); }
        if crate::outside_code::a_run_waits(author)?.is_some() { bail!(crate::outside_code::why_none_starts(author)); }
        if self.p.resolution.is_some() || self.p.checking_locally { bail!("Wait for the existing conversations to finish before this run goes on."); }
        if carried_by_another(self.host, Some(&self.p.id), author, &self.p.branch)? { bail!("Another Autopilot run carries this branch."); }
        Ok(())
    }

    /// Go on with `pr` as an adopted one: nothing is pushed, and its review
    /// waits until the author is idle on its clean head.
    fn go_on_with(&mut self, pr: &PrSnapshot, actor: &SwitchActor) -> Result<()> {
        self.refuse_to_go_on()?;
        let lock = pull_request_lock(&pr.url);
        let _taking = lock.lock().unwrap_or_else(|error| error.into_inner());
        refuse_taken(self.host, &pr.url, Some(&self.p.id))?;
        self.host.associate_pull_request(&self.p.author.session_id, &self.cwd, pr)?;
        self.next_chapter(&format!("pull request #{}, opened from the same branch", pr.number), actor)?;
        initialize_adoption(&mut self.p, &stamp(self.host.now()), pr, actor);
        // Before the lock goes: another run must find this one holding it.
        self.save()
    }

    /// Go on with new commits that have no pull request yet: it is opened next.
    fn go_on_without_one(&mut self, actor: &SwitchActor) -> Result<()> {
        self.refuse_to_go_on()?;
        self.next_chapter("the new commits on its branch, for which another pull request is opened", actor)?;
        self.save()
    }

    fn next_chapter(&mut self, with: &str, actor: &SwitchActor) -> Result<()> {
        let (Some(pr), Some(merged)) = (self.p.pr.clone(), self.p.merged.clone()) else { bail!("There is no merged pull request to go on from.") };
        // What the project and the session allowed when the first one started
        // may have been taken back since: the next one can only lose by it.
        self.held_to_now()?;
        let fix_checks = self.settings.fix_checks().enabled;
        if self.p.rests || (self.p.fix_checks && !fix_checks) {
            let stored = store::set_switches(&self.p.id, |pipeline| {
                pipeline.fix_checks &= fix_checks;
                pipeline.rests = false;
            })?;
            (self.p.fix_checks, self.p.rests) = (stored.fix_checks, stored.rests);
        }
        let message = format!("Pull request #{} was merged at {}. Autopilot goes on with {with}: it is reviewed from the start, and nothing of the earlier review counts for it.", pr.number, short(&merged.commit));
        self.p = after_merge(self.p.clone(), pr, merged, self.settings.max_rounds);
        self.record("nextPullRequest", message).actor = Some(actor.clone());
        Ok(())
    }
}

/// The run as it starts on its next pull request. Every field is named, so
/// that one added later has to be placed here: what says something about the
/// merged pull request goes with it, and only what is about the work, its
/// author and the person's own switches stays.
fn after_merge(p: Pipeline, pr: PrLink, merged: MergeRecord, max_rounds: u32) -> Pipeline {
    let mut trial = p.trial;
    let decisions = trial.as_mut().map(|trial| std::mem::take(&mut trial.decisions)).unwrap_or_default();
    let mut earlier = p.earlier;
    earlier.push(EarlierPullRequest { pr, merged, rounds: p.round, verdict: p.verdict, summary: p.summary, follow_up: p.follow_up, trial_decisions: decisions });
    Pipeline {
        id: p.id,
        project_path: p.project_path,
        issue: p.issue,
        branch: p.branch,
        author: p.author,
        author_followed: p.author_followed,
        auto_merge: p.auto_merge,
        trial,
        resolve_conflicts: p.resolve_conflicts,
        fix_checks: p.fix_checks,
        cloud: p.cloud,
        ticket_run: p.ticket_run,
        issue_body: p.issue_body,
        task: p.task,
        stopped: p.stopped,
        // Pinned to commits, and only that commit's own passing report clears one.
        failed_local_checks: p.failed_local_checks,
        earlier,
        rests: p.rests,
        events: p.events,
        created: p.created,
        modified: p.modified,
        // From here on, as in a new run. Its reviewer too: one that read the
        // first pull request is not asked whether its own findings were met.
        reviewer: None,
        standby: false,
        standby_from: None,
        came_up_empty: false,
        told: Vec::new(),
        ci_fix: None,
        resolutions: 0,
        resolver: None,
        resolution: None,
        interrupted_resolution: None,
        preserve_resolution_edits: false,
        continued: 0,
        stage: Stage::PullRequest,
        state: State::Working,
        reason: None,
        note: Some("Opening the pull request.".into()),
        answered: None,
        pr: None,
        round: 0,
        max_rounds,
        review_commit: None,
        review_requested_at: None,
        merge_check: None,
        review_pending_since: None,
        moved_reviews: 0,
        head_wait: None,
        findings_sent_round: 0,
        mended_round: 0,
        person_spoke: false,
        follow_up: None,
        verdict: None,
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
        releasing: Vec::new(),
        issue_kind: p.issue_kind,
        reproduction: None,
        plan: None,
        answer_summary: None,
        no_branch: false,
    }
}
