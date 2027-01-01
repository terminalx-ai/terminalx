//! Tickets that go on after a restart of this computer's runtime, or after the
//! computer slept in the middle of a turn.
//!
//! An automation starts work on a ticket where nobody sits in front of it. A
//! reboot or a crash that cut it off used to leave it to a person, who may
//! learn of it a day later. Here such a run is taken up again where it was,
//! the way a cloud workspace does (`engine::take_up`): a finished stage is not
//! done again, and after a few restarts in a row it is a person's after all.
//!
//! Only for a run that nobody but its automation had a hand in: started for a
//! ticket, in the worktree made for it, at work when it was cut off. A run a
//! person started, one in the project's own folder, one a person wrote in, and
//! one that waited for a person or was stopped by one stay as they were. So does a run without
//! Autopilot: it has no stages, and nothing says what of its work was done.

use super::{amend_run, end_run, finish_from_hook, forget_carried, index, ticket_folder, update_summary_for_run, AutomationHost, AutomationReported, AutomationRun, AutomationRunStatus};
use crate::issue_pipeline::{engine, host::LocalHost, store as pipelines, Pipeline, SessionRef, Stage, State};
use crate::store::automations as automation_store;
use serde::{Deserialize, Serialize};

/// What was cut off, kept with the run while its claim is asked about. That can
/// take half an hour, and a runtime that takes over meanwhile (#765) must know
/// of it: nothing else tells this work from a healthy ticket's between two
/// turns, which must not be asked to go on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskedAbout {
    /// The pipeline's tabs that were in a turn. They are idle by now.
    cut_off: Vec<(String, String)>,
    /// By a sleep, not by a restart.
    asleep: bool,
    /// Where the pipeline stood.
    stage: Stage,
    round: u32,
}

/// One ticket's work that a restart or a sleep cut off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TakenUp {
    pub automation_id: String,
    pub run_id: String,
    pub pipeline_id: String,
    pub session_id: String,
    /// The run's own tab.
    tab_id: String,
    how: AskedAbout,
}

/// What goes on by itself. Read before the tabs of the runtime that is gone
/// are set to idle, since only they say what was cut off.
pub(crate) fn after_restart() -> Vec<TakenUp> {
    let Ok(pipelines) = pipelines::list() else { return Vec::new() };
    if pipelines.is_empty() {
        return Vec::new();
    }
    let Ok(sessions) = index::stored() else { return Vec::new() };
    let work: Vec<_> = pipelines.iter().filter_map(|pipeline| cut_off(pipeline, &sessions)).collect();
    for work in &work { work.note(Some(work.how.clone())); }
    work
}

/// What the runtime that this one replaced was still asking about, by its own
/// note alone. Also where a person had a hand in it since: [`TakenUp::go_on_with`]
/// leaves it to them, and without that nobody would.
pub(crate) fn after_handover() -> Vec<TakenUp> {
    let Ok(pipelines) = pipelines::list() else { return Vec::new() };
    if pipelines.is_empty() {
        return Vec::new();
    }
    let Ok(sessions) = index::stored() else { return Vec::new() };
    pipelines.iter().filter_map(|pipeline| {
        let entry = sessions.by_id(&pipeline.author.session_id)?;
        let stamp = entry.automation.as_ref()?;
        let run = automation_store::list_runs(&stamp.id).ok()?.into_iter().find(|run| run.run_id == stamp.run_id)?;
        let how = run.asked_about.clone()?;
        Some(TakenUp::of(pipeline, run, how))
    }).collect()
}

/// The run whose ticket `pipeline` carries, where nobody but its automation
/// had a hand in it: it may go on with nobody there.
fn unattended(pipeline: &Pipeline, entry: &index::SessionEntry) -> Option<AutomationRun> {
    let author = entry.tab(&pipeline.author.tab_id)?;
    // An Autopilot run in a session that looked for upkeep was started by a person.
    if pipeline.stopped || entry.archived || entry.issue.is_none() || !ticket_folder::is_of_a_ticket_run(entry, author) { return None; }
    let stamp = entry.automation.as_ref()?;
    let run = automation_store::list_runs(&stamp.id).ok()?.into_iter().find(|run| run.run_id == stamp.run_id)?;
    // Pending: its prompt never reached the agent, which would not know what to
    // go on with. Any other ending than a good one was somebody's word.
    (!run.person_wrote && matches!(run.status, AutomationRunStatus::Running | AutomationRunStatus::Completed)).then_some(run)
}

/// [`unattended`], for a pipeline whose sessions are not at hand.
pub(crate) fn is_unattended(pipeline: &Pipeline) -> bool {
    index::stored().ok().is_some_and(|sessions| sessions.by_id(&pipeline.author.session_id).is_some_and(|entry| unattended(pipeline, entry).is_some()))
}

/// A turn of a pipeline's tab ended on an error, and `step` is what the
/// pipeline makes of it. It answers whether the computer slept in that turn:
/// then the run stays open, and `ask` is given the work, to find out whether
/// its ticket is still ours before anything is sent. Whoever the lid was closed
/// on for a weekend may have lost it. Else the run ends as any other does.
pub(crate) fn turn_failed(app: &impl AutomationHost, session_id: &str, tab_id: &str, message: &str, step: impl FnOnce() -> bool, ask: impl FnOnce(TakenUp) -> bool) {
    // One step up to the note: a handover comes before it or after it.
    let _step = engine::step_under_way();
    if step() && broke_asleep(session_id, tab_id).is_some_and(|work| { work.note(Some(work.how.clone())); ask(work) }) { return; }
    let goes_on = pipelines::for_session(session_id).ok().flatten().is_some_and(|pipeline| !pipeline.standby && pipeline.state == State::Working && pipeline.role_of(session_id, tab_id).is_some());
    if !goes_on { super::fail_from_hook(app, session_id, tab_id, message); }
}

/// Hand work that a sleep cut off to whoever asks about the claims.
pub(crate) fn ask_about(work: TakenUp) -> bool {
    super::ticket_claims::ask_about(work)
}

fn broke_asleep(session_id: &str, tab_id: &str) -> Option<TakenUp> {
    let pipeline = pipelines::for_session(session_id).ok().flatten()?;
    let sessions = index::stored().ok()?;
    let entry = sessions.by_id(&pipeline.author.session_id)?;
    // Named by the engine as nobody's but its automation's. Where that changed
    // since, `go_on_with` leaves it to the person.
    let stamp = entry.automation.as_ref()?;
    let run = automation_store::list_runs(&stamp.id).ok()?.into_iter().find(|run| run.run_id == stamp.run_id)?;
    let how = AskedAbout { cut_off: vec![(session_id.to_owned(), tab_id.to_owned())], asleep: true, stage: pipeline.stage, round: pipeline.round };
    Some(TakenUp::of(&pipeline, run, how))
}

/// A person wrote in this conversation, or answered a question in it.
pub(crate) fn person_wrote(session_id: &str, tab_id: &str) {
    let Ok(Some(pipeline)) = pipelines::for_session(session_id) else { return };
    if pipeline.role_of(session_id, tab_id).is_none() { return; }
    let Some(stamp) = index::stored().ok().and_then(|sessions| sessions.by_id(&pipeline.author.session_id).and_then(|entry| entry.automation.clone())) else { return };
    let known = automation_store::list_runs(&stamp.id).is_ok_and(|runs| runs.iter().any(|run| run.run_id == stamp.run_id && !run.person_wrote));
    if !known { return; }
    let noted = automation_store::replace_run(&stamp.id, &stamp.run_id, |run| {
        run.person_wrote = true;
        Ok(())
    });
    if let Err(error) = noted { log::warn!("note that a person wrote in ticket run {}: {error:#}", stamp.run_id); }
}

fn cut_off(pipeline: &Pipeline, sessions: &index::Stored) -> Option<TakenUp> {
    let at_work = pipeline.state == State::Working || (pipeline.state == State::Waiting && pipeline.checking_locally);
    if !at_work { return None; }
    let find = |who: &SessionRef| {
        let entry = sessions.by_id(&who.session_id)?;
        Some((entry, entry.tab(&who.tab_id)?))
    };
    let (entry, _) = find(&pipeline.author)?;
    let run = unattended(pipeline, entry)?;
    let parts = [Some(&pipeline.author), pipeline.reviewer.as_ref(), pipeline.resolver.as_ref()];
    let tabs: Vec<_> = parts.into_iter().flatten().filter_map(|who| Some((who, find(who)?.1.status))).collect();
    // It had asked something, and the question went with the agent.
    if tabs.iter().any(|(_, status)| *status == index::TabStatus::Waiting) { return None; }
    let mut cut_off: Vec<_> = tabs.into_iter().filter(|(_, status)| *status == index::TabStatus::InProgress).map(|(who, _)| (who.session_id.clone(), who.tab_id.clone())).collect();
    // It was being asked about when this runtime went too: its tabs were idle.
    if let Some(before) = run.asked_about.as_ref().filter(|how| how.is_where(pipeline)) {
        cut_off.extend(before.cut_off.iter().filter(|tab| !cut_off.contains(tab)).cloned().collect::<Vec<_>>());
    }
    let how = AskedAbout { cut_off, asleep: false, stage: pipeline.stage, round: pipeline.round };
    Some(TakenUp::of(pipeline, run, how))
}

impl AskedAbout {
    fn is_where(&self, pipeline: &Pipeline) -> bool {
        (self.stage, self.round) == (pipeline.stage, pipeline.round)
    }
}

impl TakenUp {
    fn of(pipeline: &Pipeline, run: AutomationRun, how: AskedAbout) -> Self {
        Self {
            automation_id: run.automation_id,
            run_id: run.run_id,
            pipeline_id: pipeline.id.clone(),
            session_id: pipeline.author.session_id.clone(),
            tab_id: run.tab_id.unwrap_or_else(|| pipeline.author.tab_id.clone()),
            how,
        }
    }

    fn note(&self, how: Option<AskedAbout>) {
        let noted = automation_store::replace_run(&self.automation_id, &self.run_id, |run| {
            run.asked_about = how;
            Ok(())
        });
        if let Err(error) = noted { log::warn!("note that ticket run {} is asked about: {error:#}", self.run_id); }
    }

    fn run(&self) -> Option<AutomationRun> {
        automation_store::list_runs(&self.automation_id).ok()?.into_iter().find(|run| run.run_id == self.run_id)
    }

    /// Take the work up again, on a thread of its own: it asks git and GitHub.
    pub(super) fn go_on(self, app: impl AutomationHost) {
        let name = self.pipeline_id.clone();
        let spawned = std::thread::Builder::new().name("ticket-taken-up".into()).spawn(crate::github_process::queued(move || match app.sessions() {
            Ok(sessions) => self.go_on_with(&app, &LocalHost::new(app.sink(), sessions)),
            Err(error) => log::error!("take up ticket run {}: {error:#}", self.run_id),
        }));
        if let Err(error) = spawned { log::error!("take up issue pipeline {name}: {error}"); }
    }

    /// [`Self::go_on`] with `host` for the pipeline's hands.
    pub(crate) fn go_on_with(&self, app: &impl AutomationHost, host: &dyn engine::Host) {
        // One step from the note to the message: a handover in between would
        // lose the work, or send the message twice.
        let _step = engine::step_under_way();
        self.note(None);
        // Asked again now: a person may have written in it, or stopped it,
        // while the claim was asked about, which can take half an hour. A
        // message on top of theirs would land in their turn, and a reviewer
        // would work in the checkout in which the author works for them.
        match pipelines::get(&self.pipeline_id) {
            Ok(pipeline) if !is_unattended(&pipeline) => return self.leave_to_a_person(app, host, &pipeline),
            Ok(_) => {}
            Err(error) => return self.end(app, &format!("{error:#}")),
        }
        let author_cut_off = self.how.cut_off.iter().any(|(session, tab)| *session == self.session_id && *tab == self.tab_id);
        let open = self.run().is_some_and(|run| run.status == AutomationRunStatus::Running && run.deferred_completion.is_none());
        // Its turn was over, and only the word of it was lost. Said before the
        // pipeline goes on, which may start the next turn in that tab.
        if open && !author_cut_off {
            let author = SessionRef { session_id: self.session_id.clone(), tab_id: self.tab_id.clone() };
            if let Some((_, reply)) = host.last_reply(&author) {
                finish_from_hook(app, &self.session_id, &self.tab_id, Some(reply), None, None);
            }
        }
        // It went on by itself: a report that had come was read after a handover.
        if pipelines::get(&self.pipeline_id).is_ok_and(|pipeline| !self.how.is_where(&pipeline)) { return; }
        self.end_if_at_rest(app, engine::take_up(host, &self.pipeline_id, &self.how.cut_off));
    }

    /// Nothing is sent. A turn that is running by now is that person's, and the
    /// pipeline hears of its end as of any other's. With none, it waits for them.
    fn leave_to_a_person(&self, app: &impl AutomationHost, host: &dyn engine::Host, pipeline: &Pipeline) {
        let running = pipeline.at_work().and_then(|who| {
            index::stored().ok()?.by_id(&who.session_id)?.tab(&who.tab_id).map(|tab| tab.status)
        });
        if matches!(running, Some(index::TabStatus::InProgress | index::TabStatus::Waiting)) { return; }
        engine::leave_to_a_person(host, pipeline, if self.how.asleep { "The computer slept before it finished." } else { "TerminalX was closed before it finished." });
        self.end_if_at_rest(app, pipelines::get(&self.pipeline_id));
    }

    /// End the run where its pipeline came to rest: no turn will end it now.
    fn end_if_at_rest(&self, app: &impl AutomationHost, pipeline: anyhow::Result<Pipeline>) {
        match pipeline {
            Ok(pipeline) if pipeline.stopped || matches!(pipeline.state, State::NeedsYou | State::Stopped) => {
                let why = pipeline.reason.as_ref().map(|reason| reason.describe()).or(pipeline.note).unwrap_or_else(|| "It could not go on after a restart.".into());
                self.end(app, &why);
            }
            Ok(_) => {}
            Err(error) => self.end(app, &format!("{error:#}")),
        }
    }

    /// One that is over already is left as it ended.
    fn end(&self, app: &impl AutomationHost, why: &str) {
        end_run(app, &self.automation_id, &self.run_id, index::get(&self.session_id).ok(), why, AutomationRunStatus::Failed);
    }

    /// Somebody else took the ticket while this computer was away. The work
    /// here ends and says so, here only: the ticket is theirs, and what we
    /// wrote or labelled there would be news to them.
    pub(super) fn lost(&self, app: &impl AutomationHost, who: &str) {
        let why = format!("{who} This run was cut off {} and does not go on.", if self.how.asleep { "when the computer slept" } else { "by a restart" });
        match app.sessions() {
            Ok(sessions) => self.lost_with(app, &LocalHost::new(app.sink(), sessions), who, &why),
            Err(error) => log::error!("end ticket run {}: {error:#}", self.run_id),
        }
    }

    pub(crate) fn lost_with(&self, app: &impl AutomationHost, host: &dyn engine::Host, who: &str, why: &str) {
        let _step = engine::step_under_way();
        self.note(None);
        if let Err(error) = engine::end_ticket(host, &self.pipeline_id, why) {
            log::warn!("end issue pipeline {}: {error:#}", self.pipeline_id);
        }
        let mut ended = false;
        let ending = amend_run(app, &self.automation_id, &self.run_id, |run| {
            run.ticket_note = Some(who.to_owned());
            if run.status.is_terminal() { return; }
            ended = true;
            run.status = AutomationRunStatus::Failed;
            run.deferred_completion = None;
            run.ended_at = Some(index::now());
            run.error = Some(why.to_owned());
            // Nothing is to be written on the ticket.
            run.reported = Some(AutomationReported::default());
        });
        match ending {
            Ok(run) if ended => update_summary_for_run(app, &self.automation_id, &run, run.ended_at.as_deref().unwrap_or_default()),
            Ok(_) => {}
            Err(error) => log::warn!("end ticket run {}: {error:#}", self.run_id),
        }
        forget_carried(&self.automation_id, &self.run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn after_restart_skips_index_reads_when_no_pipelines_exist() {
        let _home = crate::store::temp_home();
        let session: index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "s1", "projectPath": "/repo", "cwd": "/repo", "title": "Chat",
            "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
            "tabs": [{ "id": "t1", "harness": "claude", "created": "2026-01-01T00:00:00Z" }]
        })).unwrap();
        index::save(&[session]).unwrap();

        index::TEST_READS.with(|reads| reads.set(0));
        index::TEST_COPIES.with(|copies| copies.set(0));
        assert!(after_restart().is_empty());
        assert!(after_handover().is_empty());
        assert_eq!(index::TEST_READS.with(std::cell::Cell::get), 0);
        assert_eq!(index::TEST_COPIES.with(std::cell::Cell::get), 0);
    }
}
