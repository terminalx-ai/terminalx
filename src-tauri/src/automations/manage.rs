//! Changing automations from outside the window: a paired phone
//! (`phone::phase3_automations`) and another computer that operates this one
//! (`remote::automations_rpc`). One set of rules for both, on top of the ones
//! every save has (`save_definition`):
//!
//! - a bot's duties are not among them: they are its bot's;
//! - a save or a switch may name the [`revision`] it was made from. Where the
//!   automation was changed since, nothing is written;
//! - one is switched on only where what it needs is there
//!   ([`super::readiness`]). It may be saved switched off anywhere.
//!
//! Paths stay here: a project is named by an id, which each of them has its
//! own way to make.

use std::sync::{Mutex, PoisonError};

use anyhow::Result;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::readiness::{self, Need, Report};
use super::{precheck, remove_definition, save_definition, Automation, AutomationHost, AutomationInput, AutomationRun};
use crate::store::automations as automation_store;

/// Why a change was not made, for whoever asked to say in its own terms.
#[derive(Debug)]
pub(crate) enum Refused {
    NotFound,
    /// A bot's: it is changed on its bot.
    Duty,
    /// Changed since the caller read it.
    Changed,
    /// Not switched on: what it needs is not there.
    NotReady(Report),
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => f.write_str("This automation no longer exists."),
            Self::Duty => f.write_str(crate::bots::duties::ELSEWHERE),
            Self::Changed => f.write_str("This automation was changed since you opened it. Nothing was saved. Open it again to see how it stands now."),
            Self::NotReady(report) => write!(f, "It cannot be switched on yet. {} It can be saved switched off.", report.missing()),
        }
    }
}

impl std::error::Error for Refused {}

/// Held from the look at an automation to its change, so that of two changes
/// made from the same state the second is told so.
static CHANGING: Mutex<()> = Mutex::new(());

/// An automation as somebody else is shown it: its project by `project_id`
/// and name, never by its path.
pub(crate) fn view(automation: &Automation, project_id: impl Fn(&str) -> String) -> Result<Value> {
    let mut value = serde_json::to_value(automation)?;
    if let Some(object) = value.as_object_mut() {
        object.remove("projectPath");
        object.insert("projectId".into(), json!(project_id(&automation.project_path)));
        object.insert("projectName".into(), json!(project_name(&automation.project_path)));
        object.insert("isDuty".into(), json!(crate::bots::duties::is_duty(automation)));
        object.insert("revision".into(), json!(revision(automation)?));
    }
    Ok(value)
}

fn project_name(path: &str) -> String {
    std::path::Path::new(path).file_name().and_then(|name| name.to_str()).filter(|name| !name.is_empty()).unwrap_or("Project").to_string()
}

/// What a person can change of an automation, as one short text. Not its
/// `modified`: the schedule writes that at every run, and an editor left open
/// over a run would be refused for nothing.
pub(crate) fn revision(automation: &Automation) -> Result<String> {
    let digest = Sha256::digest(serde_json::to_vec(&input_of(automation.clone()))?);
    Ok(digest.iter().take(12).map(|byte| format!("{byte:02x}")).collect())
}

/// What a saved automation asks of the computer it runs on.
pub(crate) fn need_of(automation: &Automation) -> Need {
    Need::of(&input_of(automation.clone()))
}

/// A saved automation as a save that changes nothing would send it.
fn input_of(automation: Automation) -> AutomationInput {
    AutomationInput {
        name: automation.name,
        enabled: automation.enabled,
        project_path: automation.project_path,
        harness: automation.harness,
        model: automation.model,
        effort: automation.effort,
        mode: automation.mode,
        prompt: automation.prompt,
        workspace: automation.workspace,
        session_id: automation.session_id,
        reuse_session: automation.reuse_session,
        archive_on_complete: automation.archive_on_complete,
        keep_latest_run_visible: automation.keep_latest_run_visible,
        base_ref: automation.base_ref,
        schedule: automation.schedule,
        precheck: automation.precheck,
        missed_run_grace_minutes: automation.missed_run_grace_minutes,
        run_timeout_minutes: automation.run_timeout_minutes,
        issue_trigger: automation.issue_trigger,
        event_trigger: Some(automation.event_trigger),
        pipeline: automation.pipeline,
        tickets: Some(automation.tickets),
    }
}

/// The automation `id`, unless it is a bot's duty.
pub(crate) fn find(id: &str) -> Result<Automation> {
    let automation = automation_store::get(id.trim()).map_err(|_| Refused::NotFound)?;
    if crate::bots::duties::is_duty(&automation) { return Err(Refused::Duty.into()); }
    Ok(automation)
}

/// Every automation but the bots' duties.
pub(crate) fn list() -> Result<Vec<Automation>> {
    Ok(automation_store::list()?.into_iter().filter(|automation| !crate::bots::duties::is_duty(automation)).collect())
}

/// Create (`id` absent) or change one. `from` is the revision the change was made from.
pub(crate) fn save(app: &impl AutomationHost, id: Option<&str>, input: AutomationInput, from: Option<&str>) -> Result<Automation> {
    agent_stays_allowed(id, &input, Need::is_refused_its_agent, &readiness::report)?;
    save_with(app, id, input, from, &readiness::report)
}

pub(super) fn save_with(app: &impl AutomationHost, id: Option<&str>, input: AutomationInput, from: Option<&str>, ready: &dyn Fn(&Need) -> Report) -> Result<Automation> {
    let was_on = id.map(find).transpose()?.is_some_and(|existing| existing.enabled);
    // Asked before the lock: it may take git and GitHub a while to answer.
    if input.enabled && !was_on {
        let report = ready(&Need::of(&input));
        if !report.ready { return Err(Refused::NotReady(report).into()); }
    }
    let _changing = CHANGING.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(id) = id { unchanged(id, from)?; }
    save_definition(app, id, input)
}

/// [`save`], as another computer asks for it ([`readiness::report_from_elsewhere`]).
pub(crate) fn save_from_elsewhere(app: &impl AutomationHost, id: Option<&str>, input: AutomationInput, from: Option<&str>) -> Result<Automation> {
    agent_stays_allowed(id, &input, Need::is_refused_from_elsewhere, &readiness::report_from_elsewhere)?;
    save_with(app, id, input, from, &readiness::report_from_elsewhere)
}

/// One that is on already is not asked anew for a change ([`save_with`]). Its
/// agent, or what starts it, may be the change: refused then as at the switch.
/// One that was wrong before can still be renamed.
pub(super) fn agent_stays_allowed(id: Option<&str>, input: &AutomationInput, wrong: fn(&Need) -> bool, ready: &dyn Fn(&Need) -> Report) -> Result<()> {
    let Some(existing) = id.map(find).transpose()?.filter(|existing| existing.enabled && input.enabled) else { return Ok(()) };
    let need = Need::of(input);
    if wrong(&need) && !wrong(&need_of(&existing)) { return Err(Refused::NotReady(ready(&need)).into()); }
    Ok(())
}

/// [`set_enabled`], as another computer asks for it.
pub(crate) fn set_enabled_from_elsewhere(app: &impl AutomationHost, id: &str, enabled: bool, from: Option<&str>) -> Result<Automation> {
    set_enabled_with(app, id, enabled, from, &readiness::report_from_elsewhere)
}

/// Switch one on or off.
pub(crate) fn set_enabled(app: &impl AutomationHost, id: &str, enabled: bool, from: Option<&str>) -> Result<Automation> {
    set_enabled_with(app, id, enabled, from, &readiness::report)
}

pub(super) fn set_enabled_with(app: &impl AutomationHost, id: &str, enabled: bool, from: Option<&str>, ready: &dyn Fn(&Need) -> Report) -> Result<Automation> {
    let existing = find(id)?;
    if enabled && !existing.enabled {
        let report = ready(&Need::of(&input_of(existing)));
        if !report.ready { return Err(Refused::NotReady(report).into()); }
    }
    let _changing = CHANGING.lock().unwrap_or_else(PoisonError::into_inner);
    // Read again: it may have been changed while the check ran, and only the switch is to change.
    let mut input = input_of(unchanged(id, from)?);
    input.enabled = enabled;
    save_definition(app, Some(id), input)
}

pub(crate) fn delete(app: &impl AutomationHost, id: &str) -> Result<Automation> {
    let _changing = CHANGING.lock().unwrap_or_else(PoisonError::into_inner);
    let existing = find(id)?;
    remove_definition(app, &existing.id)?;
    Ok(existing)
}

pub(crate) fn run_now(app: &impl AutomationHost, id: &str) -> Result<AutomationRun> {
    precheck::run_now(app, &find(id)?.id)
}

fn unchanged(id: &str, from: Option<&str>) -> Result<Automation> {
    let now = find(id)?;
    if from.is_some_and(|from| revision(&now).is_ok_and(|now| now != from)) { return Err(Refused::Changed.into()); }
    Ok(now)
}

#[cfg(test)]
mod tests;
