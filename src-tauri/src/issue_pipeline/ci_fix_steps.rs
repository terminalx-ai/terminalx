//! Fixing failed checks by itself: the steps. The run stays at the merge
//! stage all along. A build that does not know `ciFix` only reads GitHub
//! again there, or pushes behind the guard for protected files, where at the
//! address stage the author's next "done" would push whatever it is.

use super::super::ci_fix::{self, Assessment, CiFix, Failures, Stop};
use super::super::ci_fix_prompt::{self, FixRequest};
use super::*;

const PERSON_ALLOWS: &str = "Only a person can allow another CI fix: on the issue page in TerminalX.";
const PERSON_PUSHES: &str = "Only a person can push this commit: on the issue page in TerminalX.";
const PERSON_TURNS_FIXING_ON: &str = "Only a person can turn on fixing failed checks: in the project's Autopilot settings, or on the issue page in TerminalX.";
const AUTHOR_AT_WORK: &str = "An agent is at work in the author's checkout. Wait until its turn ends, then look at the change again before you push it.";
const NOT_IN_CLOUD: &str = "A cloud workspace does not fix failed checks yet.";
const NOTHING_SENT: &str = "Nothing was sent to the author session.";

/// The failed checks with no log whose page is a check run of this pull
/// request's repository: what such a run found is with its annotations.
fn annotated(pr_url: &str, failures: &Failures) -> Vec<PrCheck> {
    failures.without_log().into_iter().filter(|check| check.url.as_deref().is_some_and(|url| crate::github::checks::map_check_run(pr_url, url).is_some())).cloned().collect()
}

/// Whether this run may not fix checks because of where it is: in a cloud
/// workspace only a ticket's may, since nobody is there to send them on.
fn cloud_leaves_them(run: &Pipeline, host_in_cloud: bool) -> bool {
    (run.cloud || host_in_cloud) && run.ticket_run.is_none()
}

/// What only a person may do with a run's CI fixing, for one who is none.
pub(super) fn refused(action: Action) -> Option<(&'static str, &'static str)> {
    match action {
        Action::AllowCiFix => Some(("Another CI fix", PERSON_ALLOWS)),
        Action::ApproveCiFix | Action::PushCiFix => Some(("A push of the author's commit", PERSON_PUSHES)),
        _ => None,
    }
}

/// What an action on CI fixing needs before it may touch anything.
pub(super) fn refuse(pipeline: &Pipeline, action: Action, commit: Option<&str>) -> Result<()> {
    let label = pipeline.label();
    if cloud_leaves_them(pipeline, false) { bail!(NOT_IN_CLOUD); }
    if action == Action::StopCiFix {
        if !pipeline.fix_checks && !pipeline.ci_fix.as_ref().is_some_and(|fix| fix.allowed || fix.phase.is_some()) { bail!("{label} is not fixing failed checks."); }
        return Ok(());
    }
    if pipeline.stopped { bail!("{label} is stopped. Resume it first."); }
    let Some(fix) = &pipeline.ci_fix else { bail!("{label} has no CI fix that stopped.") };
    let Some(stop) = fix.stop.as_ref().filter(|_| !fix.allowed) else { bail!("{label} has no CI fix that stopped.") };
    if action == Action::AllowCiFix { return Ok(()); }
    if (action == Action::ApproveCiFix) != (stop.kind == "protected") { bail!("That is not what this CI fix stopped for. Look at it again."); }
    match (commit, stop.commit.as_deref()) {
        (Some(commit), Some(left)) if same_commit(commit, left) => Ok(()),
        (Some(_), Some(left)) => bail!("The author's commit is {} now. Look at the change again before you push it.", short(left)),
        (None, _) => bail!("Say which commit to push."),
        (_, None) => bail!("{label} has no commit that was not pushed."),
    }
}

/// How many fixes a run's pull request has had. `None` when its record was
/// lost, as a build that does not know it leaves it, and its history no
/// longer goes back to the start.
fn count(pipeline: &Pipeline) -> Option<u32> {
    let told = pipeline.events.iter().filter(|event| event.kind == "ciFixRequested").count() as u32;
    match &pipeline.ci_fix {
        Some(fix) => Some(fix.round.max(told)),
        None if pipeline.events.len() >= super::super::EVENT_LIMIT => None,
        None => Some(told),
    }
}

/// The CI fixes a pull request had in an earlier run, for the one that takes
/// it over: a second session gets no fresh count.
pub(super) fn earlier(url: &str, own: &str, max_rounds: u32) -> Option<CiFix> {
    let key = pull_request_key(url);
    let had = store::list().ok()?.into_iter().filter(|other| other.id != own && other.pr.as_ref().is_some_and(|link| pull_request_key(&link.url) == key));
    had.filter_map(|other| {
        let round = count(&other).filter(|round| *round > 0)?;
        let mut fix = other.ci_fix.unwrap_or_default();
        fix.round = round;
        Some(fix.inherited(max_rounds))
    }).max_by_key(|fix| fix.round)
}

/// The pull requests whose failed checks their run sees to itself, so that
/// nothing else should start on them.
pub fn pull_requests_being_fixed() -> std::collections::BTreeSet<String> {
    // One that waits for a person over something else fixes nothing meanwhile.
    let waits = |run: &Pipeline| run.state == State::NeedsYou && !matches!(run.reason, Some(StopReason::ChecksFailed { .. }));
    let going = |run: &Pipeline| run.fix_checks && !run.stopped && !cloud_leaves_them(run, false) && !waits(run) && ending_of(run).is_none() && run.ci_fix.as_ref().is_none_or(|fix| fix.stop.is_none() || fix.allowed);
    store::list().unwrap_or_default().iter().filter(|run| going(run)).filter_map(|run| run.pr.as_ref().map(|link| pull_request_key(&link.url))).collect()
}

/// Read a failure off the poller's thread: twenty logs take a while, and
/// other runs wait for their look.
pub fn fix_checks_now(host: &dyn Host, id: &str) {
    if let Err(error) = run(host, id, false, OnError::Report, |step| if step.p.stage == Stage::Merge { step.evaluate(Merger::Pipeline) } else { Ok(()) }) {
        log::warn!("issue pipeline {id}: read failed checks: {error:#}");
    }
}

pub fn set_fix_checks_by(host: &dyn Host, id: &str, value: bool, actor: SwitchActor) -> Result<Pipeline> {
    let stored = store::get(id)?;
    if value && cloud_leaves_them(&stored, host.cloud()) { bail!(NOT_IN_CLOUD); }
    if value && !stored.fix_checks && is_agent(&actor) && !host.settings(&stored.project_path).is_ok_and(|settings| settings.fix_checks().enabled) {
        return Err(refuse_and_note(host, &stored, "Fixing failed checks", PERSON_TURNS_FIXING_ON, &actor));
    }
    if !value { return stop_ci_fix(host, id, &actor); }
    let mut changed = false;
    let switched = store::set_switches(id, |pipeline| {
        if !pipeline.fix_checks {
            changed = true;
            pipeline.fix_checks = true;
            record_switch(host, pipeline, "fixChecks", "Fixing failed checks", true, actor);
        }
    })?;
    if !changed { return Ok(switched); }
    host.changed(&switched);
    run(host, id, true, OnError::NeedsYou, |step| {
        // Turned off and on again, with nothing left over to decide about.
        if let Some(fix) = step.p.ci_fix.as_mut() {
            if fix.stop.as_ref().is_some_and(|stop| stop.kind == "stopped" && stop.commit.is_none()) { fix.stop = None; }
        }
        let failed = step.p.stage == Stage::Merge && step.p.state == State::NeedsYou && !step.p.stopped;
        if failed { step.evaluate(Merger::Pipeline) } else { Ok(()) }
    })
}

/// No further fix starts, at once, also against a step that is about to send
/// one. The author's turn goes on, and nothing it does then is pushed.
pub(super) fn stop_ci_fix(host: &dyn Host, id: &str, actor: &SwitchActor) -> Result<Pipeline> {
    let switched = store::set_switches(id, |pipeline| {
        if pipeline.fix_checks {
            pipeline.fix_checks = false;
            record_switch(host, pipeline, "fixChecks", "Fixing failed checks", false, actor.clone());
        }
    })?;
    host.changed(&switched);
    run(host, id, true, OnError::NeedsYou, |step| {
        let Some(fix) = step.p.ci_fix.as_mut() else { return Ok(()) };
        // One already pushed is reviewed and waited for as any other commit.
        if fix.is(ci_fix::WAITING) || (fix.phase.is_none() && !fix.allowed) { return Ok(()); }
        step.stop_fixing("stopped", "Fixing CI was stopped.".into(), None)
    })
}

/// A person's say on a CI fix that stopped.
pub(super) fn decide(host: &dyn Host, id: &str, action: Action, commit: Option<&str>) -> Result<Pipeline> {
    if action == Action::AllowCiFix {
        return run(host, id, false, OnError::NeedsYou, |step| {
            if refuse(&step.p, action, None).is_err() { return Ok(()); }
            if !step.p.fix_checks {
                let switched = store::set_switches(id, |pipeline| {
                    if !pipeline.fix_checks {
                        pipeline.fix_checks = true;
                        record_switch(host, pipeline, "fixChecks", "Fixing failed checks", true, SwitchActor::Person);
                    }
                })?;
                step.p.fix_checks = switched.fix_checks;
                host.changed(&switched);
            }
            let Some(fix) = step.p.ci_fix.as_mut() else { return Ok(()) };
            // Room for one more, and no more than one.
            fix.max_rounds = fix.max_rounds.max(fix.round + 1);
            fix.allowed = true;
            fix.unread = 0;
            fix.leave();
            step.record("ciFixAllowed", "A person allowed one more CI fix.").actor = Some(SwitchActor::Person);
            step.evaluate(Merger::Pipeline)
        });
    }
    run(host, id, false, OnError::Report, |step| {
        refuse(&step.p, action, commit)?;
        // Between two of its commits a checkout is as clean as after the last.
        if step.host.agent_busy(&step.p.author) || !step.host.workspace_idle(&step.p, &step.cwd)? { bail!(AUTHOR_AT_WORK); }
        let head = step.host.workspace(&step.cwd)?.head;
        if !commit.is_some_and(|commit| same_commit(commit, &head)) {
            bail!("The author's checkout is at {} now. Look at the change again before you push it.", short(&head));
        }
        step.push_fix(None, true, action == Action::ApproveCiFix)
    })
}

impl Step<'_> {
    fn fix(&mut self) -> &mut CiFix {
        self.p.ci_fix.get_or_insert_default()
    }

    /// The switch as stored this instant.
    fn fixing_on(&self) -> bool {
        store::get(&self.p.id).map_or(self.p.fix_checks, |stored| stored.fix_checks) && !cloud_leaves_them(&self.p, self.host.cloud())
    }

    /// A commit of the author's that is only in its checkout.
    fn left_commit(&self) -> Option<String> {
        let failed = &self.p.ci_fix.as_ref()?.commit;
        let workspace = self.host.workspace(&self.cwd).ok()?;
        (workspace.branch.as_deref() == Some(self.p.branch.as_str()) && !same_commit(&workspace.head, failed) && self.host.unpushed(&self.cwd, &workspace.head)).then_some(workspace.head)
    }

    /// CI fixing is over until a person acts. The run says why and stays at
    /// the merge stage, stopped for the checks that still fail.
    pub(super) fn stop_fixing(&mut self, kind: &str, text: String, commit: Option<String>) -> Result<()> {
        let commit = commit.or_else(|| self.left_commit());
        let text = match &commit {
            Some(commit) if !text.contains(short(commit)) && kind != "blocked" => format!("{text} Commit {} was not pushed.", short(commit)),
            _ => text,
        };
        let at = self.stamp();
        let fix = self.fix();
        fix.stop = Some(Stop::new(kind, text.clone(), at, commit));
        fix.allowed = false;
        fix.ended(ci_fix::NOT_PUSHED);
        fix.leave();
        let names = fix.checks.clone();
        self.record("ciFixStopped", text.clone());
        self.settle(State::NeedsYou, Some(StopReason::ChecksFailed { names }), text);
        Ok(())
    }

    /// The checks blame something no commit changes. Nobody is woken for it,
    /// and no round is counted. It ends when they have run again, or with a
    /// person's word that it is the code after all.
    fn stop_for_cause(&mut self, cause: &str, names: &[String]) -> Result<()> {
        let (reports, them) = if names.len() == 1 { ("it reports", "it") } else { ("they report", "them") };
        self.stop_fixing("notCode", format!("{} did not fail on the code: what {reports} points to {cause}. {NOTHING_SENT} Run {them} again on GitHub once that is settled.", list(names)), None)?;
        if let Some(stop) = self.fix().stop.as_mut() { stop.caused_by(cause); }
        Ok(())
    }

    /// Say the stop again. A look at GitHub, a message or a turn of the
    /// author changes nothing about it but the commit it names.
    fn keep_stop(&mut self) {
        let left = self.left_commit();
        let (failed, round, kind, known) = {
            let fix = self.fix();
            let Some(stop) = fix.stop.as_ref() else { return };
            (fix.commit.clone(), fix.round, stop.kind.clone(), stop.commit.clone())
        };
        if let Some(left) = left.filter(|left| kind != "blocked" && !known.as_deref().is_some_and(|known| same_commit(known, left))) {
            if kind == "protected" {
                let recheck = if let Some(error) = self.settings_error.clone() {
                    Err(format!("CI fix {round} could not be pushed: what this project protects could not be read. {}", sentence(&error)))
                } else {
                    match self.host.diff(&self.cwd, &failed, &left) {
                        Ok(diff) => Ok(categories::unpushable(&self.settings.protected, &diff.paths)),
                        Err(error) => Err(format!("CI fix {round} could not be pushed: what this project protects could not be read. {}", sentence(&format!("{error:#}")))),
                    }
                };
                if let Some(stop) = self.fix().stop.as_mut() {
                    match recheck {
                        Ok(protected) if !protected.is_empty() => {
                            stop.text = format!("CI fix {round} changes {}, which this project leaves to a person. Commit {} was not pushed.", gate::some(&protected), short(&left));
                            stop.name_commit(left);
                        }
                        Ok(_) => {
                            stop.kind = "stopped".into();
                            stop.text = format!("Fixing CI was stopped. Commit {} was not pushed.", short(&left));
                            stop.name_commit(left);
                        }
                        Err(why) => {
                            stop.kind = "failed".into();
                            stop.text = format!("{why} Commit {} was not pushed.", short(&left));
                            stop.name_commit(left);
                        }
                    }
                }
            } else if let Some(stop) = self.fix().stop.as_mut() {
                let old = stop.text.split(" Commit ").next().unwrap_or_default().to_string();
                stop.text = format!("{old} Commit {} was not pushed.", short(&left));
                stop.name_commit(left);
            }
        }
        let fix = self.fix();
        let names = fix.checks.clone();
        let Some(text) = fix.stop.as_ref().map(|stop| stop.text.clone()) else { return };
        self.settle(State::NeedsYou, Some(StopReason::ChecksFailed { names }), text);
    }

    /// Wait in a phase, for an hour at most from when it began.
    fn wait_in(&mut self, phase: &str, what: &str, note: String) -> Result<()> {
        let at = self.stamp();
        let fix = self.fix();
        fix.enter(phase, at);
        let since = fix.phase_since.clone();
        if since.and_then(|since| self.seconds_since(&since)).is_some_and(|waited| waited >= ci_fix::WAIT_MINUTES * 60) {
            return self.stop_fixing("timedOut", format!("Fixing CI stopped after waiting {} minutes for {what}.", ci_fix::WAIT_MINUTES), None);
        }
        self.settle(State::Waiting, None, note);
        Ok(())
    }

    /// The gate stopped on failed checks. `true` when CI fixing has taken it
    /// from there, or said why it does not.
    pub(super) fn fix_failed_checks(&mut self, pr: &PrSnapshot) -> Result<bool> {
        if cloud_leaves_them(&self.p, self.host.cloud()) { return Ok(false); }
        let on = self.fixing_on();
        let assessment = ci_fix::assess(pr, &self.settings.ignored_checks);
        // A stop for an older PR head does not mask failures on a newer commit.
        if let Some(fix) = self.p.ci_fix.as_mut() {
            if fix.stop.is_some() && !fix.commit.is_empty() && !same_commit(&fix.commit, &pr.head_sha) {
                fix.stop = None;
                fix.unread = 0;
            }
        }
        // Two stops wait for GitHub and not for a person's word: checks that
        // did not fail on the code, until they do, and logs that could not be
        // read, once somebody asks for another look.
        let looking = self.looking;
        if let Some(fix) = self.p.ci_fix.as_mut().filter(|_| on) {
            let over = match fix.stop.as_ref().map(|stop| stop.kind.as_str()) {
                // What a check itself blamed is read again once it has run again.
                Some("notCode") if fix.stop.as_ref().is_some_and(|stop| stop.cause.is_some()) => !matches!(assessment, Assessment::Fix(_)),
                Some("notCode") => !matches!(assessment, Assessment::NotCode { .. }),
                Some("unreadable") => !looking,
                _ => false,
            };
            if over {
                fix.stop = None;
                fix.unread = 0;
            }
        }
        if self.p.ci_fix.as_ref().is_some_and(|fix| fix.stop.is_some() && !fix.allowed) {
            self.keep_stop();
            return Ok(true);
        }
        if !on || self.p.stopped {
            // Nothing follows a fix that did not help, but that is what became of it.
            if let Some(fix) = self.p.ci_fix.as_mut().filter(|_| matches!(assessment, Assessment::Fix(_))) {
                if fix.history.last().and_then(|round| round.pushed.as_deref()).is_some_and(|pushed| same_commit(pushed, &pr.head_sha)) { fix.ended(ci_fix::FAILED); }
            }
            return Ok(false);
        }
        let Some(known) = count(&self.p) else {
            self.stop_fixing("unknownCount", ci_fix::UNKNOWN_COUNT.into(), None)?;
            return Ok(true);
        };
        let policy = self.settings.fix_checks();
        let max_rounds = policy.max_rounds;
        let fix = self.fix();
        fix.round = known;
        if fix.max_rounds == 0 { fix.max_rounds = max_rounds; }

        // Somebody looks while the author is still at it: its turn's end decides.
        if fix.is(ci_fix::FIXING) && self.host.agent_busy(&self.p.author) {
            self.author_works();
            return Ok(true);
        }
        let fix = self.fix();
        // A fix was asked for at this very commit and has not come back.
        let asked = fix.open().is_some_and(|round| round.pushed.is_none() && same_commit(&round.commit, &pr.head_sha));
        if asked && !fix.allowed {
            if self.host.holds_message(&self.p.author) {
                // A person answers the terminal and sends it: `note` says so.
                if self.p.state != State::NeedsYou {
                    self.message_held(Role::Author, "Its terminal is waiting for an answer");
                }
                return Ok(true);
            }
            if self.p.state == State::Working && self.answer_awaited() { return Ok(true); }
            let why = match &self.p.reason {
                Some(StopReason::SessionStopped { detail, .. }) => sentence(detail),
                _ => "The author session's report on this fix never came.".into(),
            };
            self.stop_fixing("stopped", format!("Fixing CI was stopped. {why}"), None)?;
            return Ok(true);
        }

        let failures = match assessment {
            Assessment::Passing => return Ok(false),
            Assessment::Unfinished { failed, pending } => {
                self.failed_at(pr, &failed);
                let rerun = self.fix().is(ci_fix::RERUN);
                let (phase, note) = if rerun { (ci_fix::RERUN, rerun_note(&failed, &pr.head_sha)) } else {
                    (ci_fix::SETTLING, format!("{} failed on {}. Waiting for the other checks to finish before fixing.", list(&failed), short(&pr.head_sha)))
                };
                self.wait_in(phase, &list(&pending), note)?;
                return Ok(true);
            }
            Assessment::NotCode { names } => {
                self.failed_at(pr, &names);
                let text = format!("{} did not fail on the code: {}.", list(&names), if names.len() == 1 { "it was cancelled, is out of date, or waits for an approval on GitHub" } else { "they were cancelled, are out of date, or wait for an approval on GitHub" });
                self.stop_fixing("notCode", text, None)?;
                return Ok(true);
            }
            Assessment::Fix(failures) => failures,
        };
        let names = failures.names();
        self.failed_at(pr, &names);
        if !self.fix().allowed {
            if policy.rerun_first && self.run_again(pr, &failures)? { return Ok(true); }
            // A check run may hold what it found where only a request shows it.
            if !failures.explained() && annotated(&pr.url, &failures).is_empty() {
                let why = if names.len() == 1 { "failed without saying why" } else { "failed without saying why they did" };
                self.stop_fixing("external", format!("{} {why}, and there is no log to read. {NOTHING_SENT}", list(&names)), None)?;
                return Ok(true);
            }
            let fix = self.fix();
            if fix.round >= fix.max_rounds {
                let text = format!("Still failing after {} CI {}: {}.", fix.round, if fix.round == 1 { "fix" } else { "fixes" }, list(&names));
                fix.ended(ci_fix::FAILED);
                self.stop_fixing("limit", text, None)?;
                return Ok(true);
            }
            // A fix is worth nothing without the review that would have to follow it.
            if self.p.ticket_run.is_some() && self.p.round >= self.p.max_rounds {
                let text = format!("{} failed, and all {} reviews of this ticket are used, so no fix was started.", list(&names), self.p.max_rounds);
                self.stop_fixing("limit", text, None)?;
                return Ok(true);
            }
        }
        if !self.author_free(pr, &names)? { return Ok(true); }
        self.send_fix(pr, &failures, &names)?;
        Ok(true)
    }

    /// The failure in hand. One at another commit is a new one.
    fn failed_at(&mut self, pr: &PrSnapshot, names: &[String]) {
        let fix = self.fix();
        if !same_commit(&fix.commit, &pr.head_sha) {
            fix.commit = pr.head_sha.clone();
            fix.unread = 0;
            fix.leave();
        }
        fix.checks = names.to_vec();
    }

    /// Give the failed Actions jobs one more try on this commit. `true` while
    /// that is under way. A try GitHub refuses is noted, and the fix goes on.
    fn run_again(&mut self, pr: &PrSnapshot, failures: &Failures) -> Result<bool> {
        let runs: std::collections::BTreeMap<u64, &PrCheck> = failures.logged.iter().filter_map(|check| check.actions.as_ref().map(|actions| (actions.run_id, check))).collect();
        if runs.is_empty() { return Ok(false); }
        let names = failures.names();
        let asked: Vec<ci_fix::Rerun> = self.fix().reruns.iter().filter(|rerun| same_commit(&rerun.commit, &pr.head_sha)).cloned().collect();
        self.doing = "Running the failed checks again";
        if !asked.is_empty() {
            if !self.fix().is(ci_fix::RERUN) { return Ok(false); }
            let ids: Vec<u64> = asked.iter().map(|rerun| rerun.run_id).collect();
            // Not told is not over: the hour runs on, also while GitHub fails.
            let now = self.host.run_attempts(&pr.url, &ids).unwrap_or_else(|error| {
                log::warn!("issue pipeline {}: read the second try: {error:#}", self.p.id);
                Vec::new()
            });
            let done = asked.iter().all(|rerun| now.iter().any(|run| run.run_id == rerun.run_id && run.attempt > rerun.attempt && run.finished));
            if done {
                // `pr` was read before that was known, and may still show the old try.
                self.wait_in(ci_fix::READING, "the logs of the failed checks", reading_note(&names, &pr.head_sha))?;
            } else {
                self.wait_in(ci_fix::RERUN, "the failed checks to run again", rerun_note(&names, &pr.head_sha))?;
            }
            return Ok(true);
        }
        let ids: Vec<u64> = runs.keys().copied().collect();
        // Known before it is asked for: an old try's failure says nothing later.
        let before = match self.host.run_attempts(&pr.url, &ids) {
            Ok(before) if before.len() == ids.len() => before,
            Ok(_) => { self.not_run_again("GitHub did not name every run."); return Ok(false); }
            Err(error) => { self.not_run_again(&format!("{error:#}")); return Ok(false); }
        };
        if self.halted() { return Ok(true); }
        if !self.fixing_on() { self.stop_fixing("stopped", "Fixing CI was stopped.".into(), None)?; return Ok(true); }
        let commit = pr.head_sha.clone();
        self.fix().reruns.extend(before.iter().map(|run| ci_fix::Rerun { commit: commit.clone(), run_id: run.run_id, attempt: run.attempt }));
        self.save()?;
        let mut refused = Vec::new();
        for (id, check) in &runs {
            let Some(url) = check.url.as_deref() else { continue };
            if let Err(error) = self.host.rerun_failed(&pr.url, url) {
                refused.push(format!("{error:#}"));
                let id = *id;
                self.fix().reruns.retain(|rerun| rerun.run_id != id || !same_commit(&rerun.commit, &commit));
            }
        }
        if refused.len() == runs.len() {
            // Kept as asked for, or each look would ask again.
            self.fix().reruns.extend(before.iter().map(|run| ci_fix::Rerun { commit: commit.clone(), run_id: run.run_id, attempt: run.attempt }));
            self.not_run_again(&refused[0]);
            return Ok(false);
        }
        self.record("ciRerun", format!("Running {} again on {}: the same commit gets one more try before a fix.", list(&names), short(&commit))).commit = Some(commit.clone());
        self.wait_in(ci_fix::RERUN, "the failed checks to run again", rerun_note(&names, &commit))?;
        Ok(true)
    }

    fn not_run_again(&mut self, why: &str) {
        self.record("ciRerun", format!("The failed checks could not be run again, so they are taken as they are: {}", sentence(why)));
    }

    /// Whether the author can be given work now. A person at work in the
    /// session goes first: their message, and changes nobody committed.
    fn author_free(&mut self, pr: &PrSnapshot, names: &[String]) -> Result<bool> {
        self.doing = "Reading the workspace";
        let Some(session) = self.author_session() else { return Ok(false) };
        if session.tab(&self.p.author.tab_id).is_none() {
            self.needs_you(StopReason::SessionStopped { role: Role::Author.label().into(), detail: "Its tab is no longer in the session.".into() });
            return Ok(false);
        }
        let names = list(names);
        let author = self.p.author.clone();
        let workspace = self.host.workspace(&self.cwd)?;
        if workspace.branch.as_deref() != Some(self.p.branch.as_str()) {
            self.needs_you(StopReason::WorkspaceMoved { expected: self.p.branch.clone(), found: workspace.branch.unwrap_or_else(|| super::gate::NO_BRANCH.into()) });
            return Ok(false);
        }
        let (what, note) = if self.host.holds_message(&author) {
            ("your message to the author session to be sent", format!("The failed checks are sent to the author session after your message: {names}."))
        } else if self.host.agent_busy(&author) || !self.host.workspace_idle(&self.p, &self.cwd)? {
            ("the author session to be free", format!("The failed checks are sent to the author session once it is free: {names}."))
        } else if !workspace.dirty.is_empty() || !workspace.merging.is_empty() {
            ("the workspace to have no uncommitted changes", format!("The failed checks are sent to the author session once the workspace has no uncommitted changes: {names}."))
        } else if !same_commit(&workspace.head, &pr.head_sha) {
            ("the workspace to be at the pull request's commit", format!("The failed checks are sent to the author session once the workspace is at {}, as the pull request is: {names}.", short(&pr.head_sha)))
        } else {
            return Ok(true);
        };
        self.wait_in(ci_fix::AUTHOR_BUSY, what, note)?;
        Ok(false)
    }

    /// Read what failed, and send it, unless it is what the last fix was for.
    fn send_fix(&mut self, pr: &PrSnapshot, failures: &Failures, names: &[String]) -> Result<()> {
        self.doing = "Reading the failed checks";
        let allowed = self.fix().allowed;
        let mut log = None;
        let mut asked = annotated(&pr.url, failures);
        if (!failures.logged.is_empty() || !asked.is_empty()) && self.background && self.host.defer_ci_fix(&self.p.id) {
            return self.wait_in(ci_fix::READING, "the logs of the failed checks", reading_note(names, &pr.head_sha));
        }
        let read = (!failures.logged.is_empty()).then(|| self.host.failed_logs(&pr.url, &pr.head_sha, &failures.logged));
        // A job that never started has no log. Why is with its check run, and
        // is known before anybody waits for a log that will not come.
        if read.as_ref().is_some_and(|read| read.as_ref().map_or(true, |logs| !logs.missing.is_empty())) {
            asked.extend(failures.logged.iter().filter(|check| check.actions.as_ref().is_some_and(|actions| actions.job_id.is_some())).cloned());
        }
        let annotations = if asked.is_empty() { None } else {
            match self.host.check_annotations(&pr.url, &pr.head_sha, &asked) {
                Ok(found) => Some(found),
                Err(error) => {
                    // The fix goes on with what the checks say of themselves.
                    log::warn!("issue pipeline {}: read check annotations: {error:#}", self.p.id);
                    None
                }
            }
        };
        let found = annotations.as_ref().map(|found| found.text.as_str()).filter(|text| !text.is_empty());
        if !allowed {
            if let Some(cause) = found.and_then(ci_fix::external_cause) { return self.stop_for_cause(cause, names); }
        }
        if let Some(read) = read {
            match read {
                Ok(logs) => {
                    let fix = self.fix();
                    // A log GitHub holds back now it may give at the next look.
                    if !logs.missing.is_empty() && !fix.allowed && fix.unread + 1 < ci_fix::LOG_TRIES {
                        fix.unread += 1;
                        return self.wait_in(ci_fix::READING, "the logs of the failed checks", reading_note(names, &pr.head_sha));
                    }
                    log = Some(logs);
                }
                Err(error) => {
                    let fix = self.fix();
                    fix.unread += 1;
                    if !fix.allowed && fix.unread >= ci_fix::LOG_TRIES {
                        let why = format!("{error:#}");
                        // The error names its job, which with one job was just said.
                        let why = why.strip_prefix(&format!("{}: ", list(names))).unwrap_or(&why);
                        return self.stop_fixing("unreadable", format!("The logs of {} could not be read, so nothing was sent to the author session: {}", list(names), sentence(why)), None);
                    }
                    if !fix.allowed {
                        return self.wait_in(ci_fix::READING, "the logs of the failed checks", reading_note(names, &pr.head_sha));
                    }
                }
            }
        }
        // A log nobody could read, once a person allowed it: described as the others are.
        let mut without_log = failures.without_log();
        if log.is_none() { without_log.extend(&failures.logged); }
        // Their check runs were asked, and said nothing either.
        if !allowed && log.is_none() && found.is_none() && !failures.explained() {
            let why = if names.len() == 1 { "failed without saying why" } else { "failed without saying why they did" };
            return self.stop_fixing("external", format!("{} {why}, and there is no log to read. {NOTHING_SENT}", list(names)), None);
        }
        let told = log.as_ref().map(|logs| logs.text.as_str()).into_iter().chain(found).chain(without_log.iter().filter_map(|check| check.summary.as_deref())).collect::<Vec<_>>().join("\n");
        // Billing, an outage, a rate limit: a fix would use up a round and change nothing.
        if !allowed {
            if let Some(cause) = ci_fix::external_cause(&told) { return self.stop_for_cause(cause, names); }
        }
        let fingerprint = ci_fix::fingerprint(names, &told);
        let fix = self.fix();
        if !fix.allowed && fix.round > 0 && fix.fingerprint.as_deref() == Some(fingerprint.as_str()) {
            let text = format!("The same failure came back after CI fix {}: {}. No further fix was tried.", fix.round, list(names));
            fix.ended(ci_fix::FAILED);
            return self.stop_fixing("repeated", text, None);
        }
        // One file for the author: the logs, then what the check runs found.
        let file = match (log.as_ref().map(|logs| logs.text.as_str()), found) {
            (Some(logs), Some(found)) => Some(format!("{logs}\n{found}")),
            (Some(text), None) | (None, Some(text)) => Some(text.to_string()),
            (None, None) => None,
        };
        let path = file.map(|text| self.host.save_check_log(&self.p.author.session_id, &text)).transpose()?;
        let instructions = self.host.fix_instructions(&self.p.project_path);

        // Reading took a while: whatever was true before it is asked again.
        if self.halted() { return Ok(()); }
        if !self.fixing_on() { return self.stop_fixing("stopped", "Fixing CI was stopped.".into(), None); }
        if !self.author_free(pr, names)? { return Ok(()); }
        let before = self.p.ci_fix.clone();
        let at = self.stamp();
        let fix = self.fix();
        fix.begin();
        fix.fingerprint = Some(fingerprint);
        fix.stop = None;
        fix.allowed = false;
        fix.leave();
        fix.enter(ci_fix::FIXING, at);
        let (round, max_rounds) = (fix.round, fix.max_rounds);
        let prompt = ci_fix_prompt::fix(&FixRequest { pr_url: &pr.url, commit: short(&pr.head_sha), round, max_rounds, log: path.as_deref(), logs: log.as_ref(), annotations: annotations.as_ref(), without_log: &without_log, instructions: instructions.as_deref() });
        self.p.reminded = false;
        self.fixing(format!("CI fix {round} of {max_rounds}: the author session is fixing {} on {}.", list(names), short(&pr.head_sha)));
        let author = self.p.author.clone();
        let model = self.author.as_ref().and_then(|session| session.tab(&author.tab_id)).map(|tab| tab.model.clone()).filter(|model| !model.is_empty());
        let event = self.record("ciFixRequested", format!("CI fix {round} of {max_rounds}: asked the author session{} to fix {}.", model.map(|model| format!(" ({model})")).unwrap_or_default(), list(names)));
        event.session_id = Some(author.session_id.clone());
        event.commit = Some(pr.head_sha.clone());
        // Counted before it is sent: a restart in between asks no second time.
        self.save()?;
        if let Err(error) = self.host.send_fix(&author, &prompt, &self.p.id) {
            self.p.ci_fix = before;
            self.p.events.retain(|event| event.kind != "ciFixRequested" || event.commit.as_deref() != Some(pr.head_sha.as_str()) || !event.message.starts_with(&format!("CI fix {round} of")));
            return self.stop_fixing("failed", format!("The failed checks could not be sent to the author session: {}", sentence(&format!("{error:#}"))), None);
        }
        Ok(())
    }

    /// The author is at work on a fix the run asked for. `answered` holds the
    /// stop it works on, as for a person's message, so that a build without
    /// `ciFix` pushes it only behind the guard.
    fn fixing(&mut self, note: String) {
        let names = self.fix().checks.clone();
        self.settle(State::Working, None, note);
        self.p.answered = Some(StopReason::ChecksFailed { names });
    }

    /// The author's turn ended while a fix was asked of it.
    pub(super) fn fix_turn_ended(&mut self, report: AuthorReport) -> Result<()> {
        if !self.host.turn_for(&self.p.author, &self.p.id) {
            // Somebody else's message began or joined it, or this runtime started since.
            return self.stop_fixing("stopped", "Fixing CI was stopped: the author session's turn was not for this fix alone.".into(), None);
        }
        let names = list(&self.fix().checks.clone());
        let background = self.host.background_work(&self.p.author);
        match report {
            AuthorReport::Done { checks: LocalChecks::Failed, .. } => self.stop_fixing("blocked", format!("The author session could not fix {names}: it reports that the project's checks did not pass."), None),
            AuthorReport::Done { summary, .. } => {
                if !self.fixing_on() { return self.stop_fixing("stopped", "Fixing CI was stopped.".into(), None); }
                self.push_fix(summary.as_deref(), false, false)
            }
            AuthorReport::Pending { reason } => {
                if let Some(what) = background.as_deref() {
                    self.ci_fix_pending(reason.as_deref(), what);
                    Ok(())
                } else if self.host.agent_busy(&self.p.author) {
                    self.ci_fix_pending(reason.as_deref(), "its next turn");
                    Ok(())
                } else if !self.p.reminded {
                    if self.halted() { return Ok(()); }
                    if !self.fixing_on() { return self.stop_fixing("stopped", "Fixing CI was stopped.".into(), None); }
                    self.p.reminded = true;
                    let round = self.fix().round;
                    self.fixing(format!("CI fix {round}: asked the author session again for its report."));
                    self.save()?;
                    let author = self.p.author.clone();
                    self.host.send_fix(&author, &prompts::author_pending_reminder(), &self.p.id)
                } else {
                    let words = ci_fix::summary(reason.as_deref()).unwrap_or_else(|| "it reported pending with nothing running".into());
                    self.stop_fixing("blocked", format!("The author session could not fix {names}: {}", sentence(&words)), None)
                }
            }
            AuthorReport::NotDone { reason } | AuthorReport::NotReproducible { reason } => {
                let words = ci_fix::summary(reason.as_deref()).unwrap_or_else(|| "it did not say why".into());
                self.stop_fixing("blocked", format!("The author session could not fix {names}: {}", sentence(&words)), None)
            }
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) if background.is_some() => {
                self.ci_fix_pending(None, background.as_deref().unwrap());
                Ok(())
            }
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) if !self.p.reminded => {
                if self.halted() { return Ok(()); }
                if !self.fixing_on() { return self.stop_fixing("stopped", "Fixing CI was stopped.".into(), None); }
                self.p.reminded = true;
                let round = self.fix().round;
                self.fixing(format!("CI fix {round}: asked the author session again for its report."));
                self.save()?;
                let author = self.p.author.clone();
                self.host.send_fix(&author, &prompts::author_reminder(), &self.p.id)
            }
            AuthorReport::Missing | AuthorReport::Answered | AuthorReport::Reproduced(_) | AuthorReport::Plan(_) => self.stop_fixing("blocked", format!("The author session could not fix {names}: it ended its turn without saying whether the work is done."), None),
        }
    }

    fn ci_fix_pending(&mut self, reason: Option<&str>, what: &str) {
        self.p.reminded = false;
        self.author_works();
        let round = self.fix().round;
        let detail = reason.map(str::trim).filter(|text| !text.is_empty()).map(|text| text.trim_end_matches('.'));
        let note = match detail {
            Some(detail) => format!("CI fix {round}: waiting on {what}: {detail}."),
            None => format!("CI fix {round}: waiting on {what}."),
        };
        self.fixing(note);
    }

    /// Push the author's fix and have it reviewed. Whatever is in doubt stops
    /// with nothing pushed. `approved` is a person's word for exactly the
    /// commit the checkout is at, protected files included.
    fn push_fix(&mut self, summary: Option<&str>, by_person: bool, approved: bool) -> Result<()> {
        let link = self.p.pr.clone().context("There is no pull request yet.")?;
        let (failed, round) = { let fix = self.fix(); (fix.commit.clone(), fix.round) };
        self.doing = "Reading the pull request";
        let pr = self.host.pull_request(&self.cwd, link.number)?;
        if pr.state != "OPEN" || !same_commit(&pr.head_sha, &failed) {
            // It ended meanwhile, or somebody pushed: theirs stands.
            let fix = self.fix();
            fix.ended(ci_fix::NOT_PUSHED);
            fix.stop = None;
            fix.leave();
            return self.evaluate_snapshot(pr, Merger::Pipeline);
        }
        let workspace = self.host.workspace(&self.cwd)?;
        if !workspace.dirty.is_empty() {
            return self.stop_fixing("failed", format!("CI fix {round} could not be pushed: the workspace has changes nobody committed: {}.", gate::some(&workspace.dirty)), None);
        }
        let Some(workspace) = self.clean_workspace()? else { return Ok(()) };
        let head = workspace.head;
        if same_commit(&head, &failed) {
            return self.stop_fixing("noChange", format!("The author session ended CI fix {round} without changing anything."), None);
        }
        if self.local_checks_failed(&head) {
            let names = list(&self.fix().checks.clone());
            return self.stop_fixing("blocked", format!("The author session could not fix {names}: it reports that the project's checks did not pass on {}.", short(&head)), Some(head));
        }
        self.doing = PUSHING_CI_FIX;
        if let Some(error) = self.settings_error.clone() {
            return self.stop_fixing("failed", format!("CI fix {round} could not be pushed: what this project protects could not be read. {}", sentence(&error)), Some(head));
        }
        // A pushed workflow runs at once, so the merge gate would be too late to ask.
        let diff = self.host.diff(&self.cwd, &failed, &head)?;
        let protected = categories::unpushable(&self.settings.protected, &diff.paths);
        if !approved && !protected.is_empty() {
            return self.stop_fixing("protected", format!("CI fix {round} changes {}, which this project leaves to a person. Commit {} was not pushed.", gate::some(&protected), short(&head)), Some(head));
        }
        // Git says which tests are gone, not the agent. One moved to where no
        // test is looked for no longer runs, so it is gone too.
        let gone = self.host.gone(&self.cwd, &failed, &head)?;
        let removed: Vec<String> = gone.into_iter().filter(|(was, now)| ci_fix::is_test(was) && !now.as_deref().is_some_and(ci_fix::is_test)).map(|(was, _)| was).collect();
        // The push sends whatever the checkout is at: only what was just read.
        let Some(workspace) = self.clean_workspace()? else { return Ok(()) };
        self.doing = PUSHING_CI_FIX;
        if !same_commit(&workspace.head, &head) {
            return self.stop_fixing("failed", format!("CI fix {round} could not be pushed: the checkout moved to {} while it was being read.", short(&workspace.head)), Some(workspace.head));
        }
        if self.may_not_push()? { return Ok(()); }
        if !by_person && !self.fixing_on() { return self.stop_fixing("stopped", "Fixing CI was stopped.".into(), Some(head)); }
        if let Err(error) = self.host.push_commit(&self.cwd, &self.p.branch, &pr.head, &head) {
            return self.stop_fixing("failed", format!("CI fix {round} could not be pushed: {}", sentence(&format!("{error:#}"))), Some(head));
        }
        let at = self.stamp();
        let summary = ci_fix::summary(summary);
        if by_person {
            self.record("ciFixApproved", format!("A person had {} pushed.", short(&head))).actor = Some(SwitchActor::Person);
        }
        let fix = self.fix();
        fix.stop = None;
        let open_round = fix.history.last_mut().filter(|entry| {
            entry.pushed.is_none()
                && (entry.outcome.is_none() || entry.outcome.as_deref() == Some(ci_fix::NOT_PUSHED))
                && same_commit(&entry.commit, &failed)
        });
        let pushed_ci_round = if let Some(last) = open_round {
            last.pushed = Some(head.clone());
            last.outcome = None;
            last.summary = summary.or(last.summary.take());
            true
        } else {
            false
        };
        fix.tests_removed.extend(removed);
        fix.tests_removed.sort();
        fix.tests_removed.dedup();
        fix.leave();
        if pushed_ci_round {
            fix.enter(ci_fix::WAITING, at);
            let pushed = format!("CI fix {round} was pushed as {}.", short(&head));
            self.record("ciFixPushed", pushed).commit = Some(head);
        } else {
            let pushed = format!("Pushed {}.", short(&head));
            self.record("pushed", pushed).commit = Some(head);
        }
        self.p.answered = None;
        self.save()?;
        if by_person {
            if let Err(error) = self.request_review(false) {
                self.needs_you(StopReason::Failed { step: self.doing.into(), message: format!("{error:#}") });
            }
            Ok(())
        } else {
            self.request_review(false)
        }
    }

    /// The checks on this reviewed head passed: the failure is over. The count
    /// is the pull request's and stays.
    pub(super) fn checks_passed(&mut self, head: &str) {
        let Some(fix) = self.p.ci_fix.as_mut() else { return };
        let again = fix.is(ci_fix::RERUN) || (fix.is(ci_fix::READING) && fix.reruns.iter().any(|rerun| same_commit(&rerun.commit, head)));
        let settled = fix.stop.is_some() || fix.phase.is_some() || fix.open().is_some();
        fix.stop = None;
        fix.allowed = false;
        fix.fingerprint = None;
        fix.ended(ci_fix::PASSED);
        // Failed there once, and passes now: the fix that is on the head helped after all.
        if let Some(last) = fix.history.last_mut().filter(|round| round.pushed.as_deref().is_some_and(|pushed| same_commit(pushed, head))) { last.outcome = Some(ci_fix::PASSED.into()); }
        fix.leave();
        if settled && again { self.record("ciRerun", format!("The failed checks passed on a second try of {}. No fix was needed.", short(head))).commit = Some(head.to_string()); }
    }

    /// What a run waiting on its checks says beside "waiting for checks", when a fix is behind it.
    pub(super) fn waiting_note(&mut self, head: &str, names: &[String]) -> Option<String> {
        // Checks that blamed something outside the code are running again:
        // that stop is over, and what they say this time is read anew.
        if let Some(fix) = self.p.ci_fix.as_mut().filter(|fix| fix.stop.as_ref().is_some_and(|stop| stop.cause.is_some())) {
            fix.stop = None;
            fix.unread = 0;
        }
        let fix = self.p.ci_fix.as_ref()?;
        if fix.is(ci_fix::RERUN) && same_commit(&fix.commit, head) { return Some(rerun_note(&fix.checks, head)); }
        let round = fix.pushed(head).filter(|_| fix.is(ci_fix::WAITING))?;
        Some(format!("CI fix {} of {} was pushed as {}. Waiting for checks: {}.", round.round, fix.max_rounds, short(head), list(names)))
    }

    /// Tests a fix deleted, as something only a person merges.
    pub(super) fn tests_removed(&self) -> Option<super::super::gate::ProtectedHit> {
        let removed = &self.p.ci_fix.as_ref()?.tests_removed;
        (!removed.is_empty()).then(|| super::super::gate::ProtectedHit { category: gate::TESTS_REMOVED.into(), evidence: removed.clone() })
    }

    /// The fix a run asked for was held at the author's terminal, and a person
    /// sent it on: it is theirs from then, in the round already counted.
    pub(super) fn sent_on_by_person(&mut self) -> bool {
        let Some(fix) = self.p.ci_fix.as_mut().filter(|fix| fix.stop.is_none()) else { return false };
        let commit = fix.commit.clone();
        fix.open().is_some_and(|round| round.pushed.is_none() && same_commit(&round.commit, &commit))
    }

    pub(super) fn push_sent_on(&mut self, summary: Option<&str>) -> Result<()> {
        self.push_fix(summary, true, false)
    }

    /// A person's own turn with the author does not end a stop.
    pub(super) fn fixing_stopped(&self) -> bool {
        self.p.ci_fix.as_ref().is_some_and(|fix| fix.stop.is_some())
    }
}

fn rerun_note(names: &[String], head: &str) -> String {
    format!("Running the failed checks again on {}: {}. The same commit gets one more try before a fix.", short(head), list(names))
}

fn reading_note(names: &[String], head: &str) -> String {
    format!("Reading why these checks failed on {}: {}.", short(head), list(names))
}

/// Somebody else's words, ended as a sentence.
fn sentence(words: &str) -> String {
    let words = words.trim();
    if words.ends_with(['.', '!', '?', '…']) { words.to_string() } else { format!("{words}.") }
}
