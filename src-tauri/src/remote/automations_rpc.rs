//! `automations/1` on `WorkspaceRpc`: the automations of a machine, read and
//! changed from another computer that operates it.
//!
//! - A machine's runtime only offers it ([`super::protocol::served`]). A cloud
//!   workspace's automations are its organization's, on the server.
//! - Every method is the manager's, reading too: a definition holds a prompt
//!   and may hold a shell command. A paired computer manages the machine
//!   already, and has a shell there.
//! - A project is named by its `projectId`. A path is neither taken nor sent.
//! - The rules of a change are `automations::manage`'s, which a paired phone's
//!   calls go through as well.

use std::sync::Arc;

use serde_json::{json, Value};

use super::protocol::{Authority, RpcError, AUTOMATIONS};
use super::server::{Peer, WorkspaceRpc};
use super::{machine, protocol};
use crate::automations::manage::{self, Refused};
use crate::automations::readiness::{self, Need};
use crate::automations::{Automation, AutomationInput, AutomationRun};
use crate::store::{automations as automation_store, projects};

/// The most runs one answer holds, newest first.
const MAX_RUNS: usize = 100;
/// The longest last message of a run that is sent. The whole one is in its session.
const MESSAGE_CHARS: usize = 4_000;

pub(super) fn handles_method(method: &str) -> bool {
    protocol::find_method(method).is_some_and(|spec| spec.capability == AUTOMATIONS)
}

/// The methods that write, or start work.
pub(super) fn is_configuration_method(method: &str) -> bool {
    matches!(method, "automations.save" | "automations.setEnabled" | "automations.delete" | "automations.runNow" | "automations.saveAutopilot" | "automations.leaveTrial")
}

/// The runtime's own events, and what each is called on the wire.
const EVENTS: [(&str, &str); 4] = [
    ("automations_changed", "automations.changed"),
    ("automation_run", "automations.run"),
    ("automation_run_removed", "automations.runRemoved"),
    ("automation_issue_state", "automations.issueState"),
];

pub(super) fn refused(error: anyhow::Error) -> RpcError {
    let message = format!("{error:#}");
    match error.downcast_ref::<Refused>() {
        Some(Refused::NotFound) => RpcError::not_found(message),
        Some(Refused::Duty) => RpcError::forbidden(message),
        Some(Refused::Changed) => RpcError::new("conflict", message),
        Some(Refused::NotReady(report)) => RpcError::new("not_ready", message).with_data(json!({ "readiness": report })),
        None => RpcError::invalid(message),
    }
}

fn text<'a>(params: &'a Value, name: &str) -> Result<Option<&'a str>, RpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.trim().is_empty() => Ok(Some(value.trim())),
        Some(_) => Err(RpcError::invalid(format!("{name} must be a non-empty string"))),
    }
}

fn required<'a>(params: &'a Value, name: &str) -> Result<&'a str, RpcError> {
    text(params, name)?.ok_or_else(|| RpcError::invalid(format!("{name} is required")))
}

fn run_wire(run: &AutomationRun) -> Value {
    let mut value = json!(run);
    if let Some(message) = run.final_message.as_ref().filter(|message| message.chars().count() > MESSAGE_CHARS) {
        value["finalMessage"] = json!(message.chars().take(MESSAGE_CHARS).collect::<String>() + "…");
    }
    value
}

impl WorkspaceRpc {
    /// Pass the runtime's own word of a change on to whoever manages the machine.
    pub(super) fn relay_automation_events(self: &Arc<Self>, sink: &Arc<dyn crate::sink::EventSink>) {
        for (event, name) in EVENTS {
            let weak = Arc::downgrade(self);
            sink.listen(event, Box::new(move |payload| {
                let Some(rpc) = weak.upgrade().filter(|rpc| rpc.is_machine()) else { return };
                let peers: Vec<_> = rpc.live_peers().into_iter().filter(|peer| peer.granted(AUTOMATIONS) && rpc.authority_for_parity(peer) == Authority::Manage).collect();
                if peers.is_empty() { return; }
                let Some(params) = serde_json::from_str::<Value>(payload).ok().and_then(|value| rpc.automation_event(event, value)) else { return };
                for peer in peers {
                    if !peer.try_notify(name, params.clone()) { rpc.disconnect(&peer); }
                }
            }));
        }
    }

    fn automation_event(&self, event: &str, value: Value) -> Option<Value> {
        // Only that something changed: the list is read again, as it is on every connect.
        if event == "automations_changed" { return Some(json!({})); }
        let automation = automation_store::get(value["automationId"].as_str()?).ok()?;
        if crate::bots::duties::is_duty(&automation) || !self.owns_project_path(&automation.project_path) { return None; }
        match event {
            "automation_run" => Some(json!({ "run": run_wire(&serde_json::from_value(value).ok()?) })),
            "automation_run_removed" => Some(json!({ "automationId": value["automationId"], "runId": value["runId"] })),
            _ => Some(json!({ "state": value })),
        }
    }

    pub(super) fn handle_automations_rpc(&self, peer: &Peer, method: &str, params: Value) -> Result<Value, RpcError> {
        if !self.is_machine() {
            return Err(RpcError::new("method_not_found", "this runtime serves one workspace"));
        }
        // The table asks for `manage` already. Asked again, since a definition
        // that is saved here runs a command later.
        if self.authority_for_parity(peer) != Authority::Manage {
            return Err(RpcError::forbidden(format!("{method} needs manage authority")));
        }
        match method {
            "automations.list" => {
                let ids = machine::ids_by_path();
                // One whose project was removed from the machine is listed nowhere a paired computer could name it.
                let automations: Vec<_> = manage::list().map_err(RpcError::internal)?.into_iter().filter(|automation| ids.contains_key(&automation.project_path)).collect();
                let states: Vec<_> = crate::automations::issue_states().map_err(RpcError::internal)?.into_iter().filter(|state| automations.iter().any(|automation| automation.id == state.automation_id)).collect();
                // How Autopilot treats each project, so that no switch is shown as one that merges where the project does not.
                let autopilot: serde_json::Map<String, Value> = ids.iter().filter_map(|(path, id)| Some((id.clone(), json!(projects::shown_settings(projects::issue_pipeline_settings(path).ok()?))))).collect();
                Ok(json!({ "automations": automations.iter().map(wire).collect::<Result<Vec<_>, _>>()?, "issueStates": states, "autopilot": autopilot }))
            }
            "automations.runs" => {
                let automation = self.machine_automation(&params)?;
                let limit = params.get("limit").and_then(Value::as_u64).map_or(MAX_RUNS, |limit| usize::try_from(limit).unwrap_or(MAX_RUNS).clamp(1, MAX_RUNS));
                let mut runs = automation_store::list_runs(&automation.id).map_err(RpcError::internal)?;
                runs.sort_by_key(|run| std::cmp::Reverse(run.run_number));
                runs.truncate(limit);
                Ok(json!({ "automationId": automation.id, "runs": runs.iter().map(run_wire).collect::<Vec<_>>() }))
            }
            "automations.readiness" => {
                let input = self.automation_input(peer, &params)?;
                Ok(json!({ "readiness": readiness::report_from_elsewhere(&Need::of(&input)) }))
            }
            "automations.save" => {
                let input = self.automation_input(peer, &params)?;
                let existing = params.get("automationId").filter(|id| !id.is_null()).map(|_| self.machine_automation(&params)).transpose()?;
                // Whoever changes one says what it was changed from.
                let from = if existing.is_some() { Some(required(&params, "revision")?) } else { None };
                let saved = manage::save_from_elsewhere(&self.automation_host()?, existing.as_ref().map(|automation| automation.id.as_str()), input, from).map_err(refused)?;
                Ok(json!({ "automation": wire(&saved)? }))
            }
            "automations.setEnabled" => {
                let automation = self.machine_automation(&params)?;
                let enabled = params.get("enabled").and_then(Value::as_bool).ok_or_else(|| RpcError::invalid("enabled must be a boolean"))?;
                let saved = manage::set_enabled_from_elsewhere(&self.automation_host()?, &automation.id, enabled, text(&params, "revision")?).map_err(refused)?;
                Ok(json!({ "automation": wire(&saved)? }))
            }
            "automations.delete" => {
                let automation = self.machine_automation(&params)?;
                let gone = manage::delete(&self.automation_host()?, &automation.id).map_err(refused)?;
                Ok(json!({ "automationId": gone.id, "projectId": machine::project_id(&gone.project_path), "deleted": true }))
            }
            "automations.runNow" => {
                let automation = self.machine_automation(&params)?;
                let need = manage::need_of(&automation);
                if need.starts_other_agents_from_tickets() {
                    return Err(refused(Refused::NotReady(readiness::report_from_elsewhere(&need)).into()));
                }
                let run = manage::run_now(&self.automation_host()?, &automation.id).map_err(refused)?;
                Ok(json!({ "run": run_wire(&run), "projectId": machine::project_id(&automation.project_path) }))
            }
            "automations.saveAutopilot" => {
                let project = self.project_for_parity(peer, &params)?;
                let settings = serde_json::from_value(params.get("settings").filter(|settings| settings.is_object()).cloned().ok_or_else(|| RpcError::invalid("settings are required"))?)
                    .map_err(|error| RpcError::invalid(format!("these settings cannot be read: {error}")))?;
                let patch = projects::ProjectPatch { issue_pipeline: Some(settings), ..Default::default() };
                self.autopilot_changed(projects::update(&project.root.to_string_lossy(), patch))
            }
            "automations.leaveTrial" => {
                let project = self.project_for_parity(peer, &params)?;
                self.autopilot_changed(projects::leave_trial(&project.root.to_string_lossy()))
            }
            _ => Err(RpcError::new("method_not_found", format!("{method} is not a workspace method"))),
        }
    }

    /// Other computers that show this project read it again.
    fn autopilot_changed(&self, saved: anyhow::Result<projects::Project>) -> Result<Value, RpcError> {
        let project = saved.map_err(|error| RpcError::invalid(format!("{error:#}")))?;
        crate::automations::emit_definitions(&self.automation_host()?);
        let id = machine::project_id(&project.path);
        Ok(json!({ "projectId": id, "settings": projects::shown_settings(project.issue_pipeline.unwrap_or_default()) }))
    }

    fn automation_host(&self) -> Result<crate::automations::RuntimeHost, RpcError> {
        Ok(self.session_manager_for_parity().ok_or_else(|| RpcError::internal("this runtime runs no sessions"))?.automation_host())
    }

    /// The automation the caller named, in a project the machine serves.
    fn machine_automation(&self, params: &Value) -> Result<Automation, RpcError> {
        let automation = manage::find(required(params, "automationId")?).map_err(refused)?;
        if !self.owns_project_path(&automation.project_path) { return Err(refused(Refused::NotFound.into())); }
        Ok(automation)
    }

    /// The definition the caller sent, with its project's path as this machine knows it.
    fn automation_input(&self, peer: &Peer, params: &Value) -> Result<AutomationInput, RpcError> {
        let mut input = params.get("input").filter(|input| input.is_object()).cloned().ok_or_else(|| RpcError::invalid("input is required"))?;
        if input.get("projectPath").is_some() {
            return Err(RpcError::invalid("input names its project by projectId, not by a path"));
        }
        let project = self.project_for_parity(peer, &json!({ "projectId": required(&input, "projectId")? }))?;
        let fields = input.as_object_mut().expect("checked above");
        fields.remove("projectId");
        fields.insert("projectPath".into(), json!(project.root.to_string_lossy()));
        serde_json::from_value(input).map_err(|error| RpcError::invalid(format!("this automation cannot be read: {error}")))
    }
}

fn wire(automation: &Automation) -> Result<Value, RpcError> {
    manage::view(automation, machine::project_id).map_err(RpcError::internal)
}
