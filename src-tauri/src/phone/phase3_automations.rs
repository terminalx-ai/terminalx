//! Phase 3 (PRO-640) Phone RPC handlers: Standalone Automations & Resident
//! Personas (`capability: automations: 1`).
//!
//! All request structs enforce `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! Responses use `camelCase`. Raw host filesystem paths (`projectPath`) are
//! NEVER accepted or returned — only opaque `projectId` / `sessionId` and
//! `projectName` basename labels.

use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::{bail, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::automations::{
    manage,
    sources::AutomationEventTrigger,
    Automation, AutomationInput, AutomationIssueTrigger, AutomationPrecheck,
    AutomationSchedule, AutomationWorkspace,
};
use crate::local_runtime::mobile::Grant;
use crate::remote::protocol::RpcError;
use crate::resident_agents::{
    self, ContextRotationPolicy, HabitSchedule, HeartbeatConfig, OperatorScope, ResidentPersona,
};
use crate::session::SessionManager;
use crate::store::{self, automations as automation_store, index, projects};

use super::phase3_bots::decode_runtime_err;
use super::rpc::{no_params, parse_params, MobileConnection, PhoneRpcError};

const DEFAULT_RUNS_LIMIT: usize = 50;
const MAX_RUNS_LIMIT: usize = 100;
const RESIDENTS_FILE: &str = "resident-personas.json";
const RPC_TAG_PREFIX: &str = "__phone_rpc_err__:";

static RESIDENTS_LOCK: Mutex<()> = Mutex::new(());

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn tag_err(code: &'static str, msg: impl Into<String>) -> anyhow::Error {
    anyhow::anyhow!("{RPC_TAG_PREFIX}{code}:{}", msg.into())
}

/// Convert an `Automation` to phone-safe JSON: its project by id and name,
/// never by path (`automations::manage`, shared with a paired computer).
pub(crate) fn sanitize_automation(automation: &Automation) -> Result<Value> {
    manage::view(automation, projects::public_id)
}

fn resolve_project_path_for_input(
    connection: &MobileConnection,
    project_id: Option<&str>,
    session_id: Option<&str>,
    fallback: Option<&str>,
) -> Result<String> {
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        let project = projects::by_public_id(pid)
            .map_err(|_| rpc_err(RpcError::not_found("project not found")))?;
        return Ok(project.path);
    }
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        let session = index::get(sid)
            .map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
        connection.remember_active_session(sid);
        if !session.project_path.is_empty() {
            return Ok(session.project_path);
        }
        if !session.cwd.is_empty() {
            return Ok(session.cwd);
        }
    }
    if let Some(existing) = fallback.filter(|s| !s.trim().is_empty()) {
        return Ok(existing.to_string());
    }
    Err(rpc_err(RpcError::invalid(
        "projectId or sessionId is required for an automation",
    )))
}

// ---------------------------------------------------------------------------
// Persisted Resident Persona Store (layered over default_resident_personas)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredResident {
    #[serde(flatten)]
    persona: ResidentPersona,
    #[serde(default = "default_true")]
    enabled: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResidentsStoreFile {
    #[serde(default)]
    residents: Vec<StoredResident>,
}

fn default_true() -> bool {
    true
}

fn residents_path() -> Result<PathBuf> {
    Ok(store::root()?.join(RESIDENTS_FILE))
}

fn load_residents_unlocked() -> Result<Vec<StoredResident>> {
    let stored: ResidentsStoreFile = store::read_json(&residents_path()?)?.unwrap_or_default();
    let mut merged: Vec<StoredResident> = resident_agents::default_resident_personas()
        .into_iter()
        .map(|persona| {
            let enabled = persona.heartbeat.enabled || persona.operator_scope.enabled;
            StoredResident { persona, enabled }
        })
        .collect();
    for custom in stored.residents {
        if let Some(slot) = merged.iter_mut().find(|r| r.persona.id == custom.persona.id) {
            *slot = custom;
        } else {
            merged.push(custom);
        }
    }
    Ok(merged)
}

fn resident_view(entry: &StoredResident) -> Value {
    let now = Utc::now();
    let heartbeat_status = resident_agents::evaluate_heartbeat(&entry.persona.heartbeat, now);
    let next_habits: Vec<Value> = entry
        .persona
        .habits
        .iter()
        .map(|habit| {
            let next = if habit.enabled && entry.enabled {
                resident_agents::next_habit_occurrences(&habit.cron_expression, &habit.timezone, now, 1)
                    .ok()
                    .and_then(|v| v.into_iter().next())
                    .map(|dt| dt.to_rfc3339())
            } else {
                None
            };
            json!({
                "habitId": habit.id,
                "name": habit.name,
                "nextRunAt": next,
            })
        })
        .collect();
    let active_sessions = index::stored()
        .map(|sessions| {
            sessions
                .iter()
                .filter(|s| {
                    !s.archived
                        && s.unknown
                            .get("residentPersonaId")
                            .and_then(Value::as_str)
                            == Some(entry.persona.id.as_str())
                })
                .count()
        })
        .unwrap_or(0);

    json!({
        "id": entry.persona.id,
        "name": entry.persona.name,
        "role": entry.persona.role,
        "model": entry.persona.model,
        "enabled": entry.enabled,
        "sessionGeneration": entry.persona.session_generation,
        "habits": entry.persona.habits,
        "heartbeat": entry.persona.heartbeat,
        "heartbeatStatus": heartbeat_status,
        "nextHabits": next_habits,
        "operatorScope": entry.persona.operator_scope,
        "rotationPolicy": entry.persona.rotation_policy,
        "activeSessions": active_sessions,
    })
}

fn validate_resident_persona(persona: &ResidentPersona) -> Result<()> {
    if persona.name.trim().is_empty() || persona.name.chars().count() > 120 {
        return Err(rpc_err(RpcError::invalid(
            "resident persona name must contain 1 to 120 characters",
        )));
    }
    if persona.role.trim().is_empty() || persona.role.chars().count() > 1000 {
        return Err(rpc_err(RpcError::invalid(
            "resident persona role must contain 1 to 1000 characters",
        )));
    }
    for habit in &persona.habits {
        resident_agents::parse_habit_cron(&habit.cron_expression)
            .map_err(|e| rpc_err(RpcError::invalid(format!("invalid habit cron '{}': {e}", habit.id))))?;
        resident_agents::parse_timezone(&habit.timezone)
            .map_err(|e| rpc_err(RpcError::invalid(format!("invalid habit timezone '{}': {e}", habit.id))))?;
    }
    for path in &persona.operator_scope.allowed_repo_paths {
        // As the scope itself reads it: `/etc` names no drive, so Windows does
        // not call it absolute, yet it is outside the repository.
        if resident_agents::normalize_relative_repo_path(path).is_err() {
            return Err(rpc_err(RpcError::invalid(format!(
                "allowedRepoPaths entry '{path}' must be a repository-relative path without '..'"
            ))));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Strict camelCase + deny_unknown_fields Request Parameter Structs
// ---------------------------------------------------------------------------

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationsListParams {
    #[serde(default)]
    include_duties: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationIdParams {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationRunsParams {
    id: String,
    #[serde(default)]
    limit: Option<usize>,
}

fn default_mode() -> String {
    index::DEFAULT_PERMISSION_MODE.into()
}

fn default_grace() -> u32 {
    60
}

fn given<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PhoneAutomationInput {
    name: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    harness: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default = "default_mode")]
    mode: String,
    prompt: String,
    workspace: AutomationWorkspace,
    #[serde(default)]
    reuse_session: bool,
    #[serde(default)]
    archive_on_complete: bool,
    #[serde(default)]
    keep_latest_run_visible: bool,
    #[serde(default)]
    base_ref: Option<String>,
    schedule: AutomationSchedule,
    #[serde(default)]
    precheck: Option<AutomationPrecheck>,
    #[serde(default = "default_grace")]
    missed_run_grace_minutes: u32,
    #[serde(default)]
    run_timeout_minutes: Option<u32>,
    #[serde(default)]
    issue_trigger: Option<AutomationIssueTrigger>,
    #[serde(default, deserialize_with = "given")]
    event_trigger: Option<Option<AutomationEventTrigger>>,
    /// Absent where the phone has no say in it, which leaves a saved automation's switches as they are.
    #[serde(default, deserialize_with = "given")]
    pipeline: Option<Option<crate::issue_pipeline::LaunchOptions>>,
}

impl PhoneAutomationInput {
    fn into_automation_input(self, project_path: String) -> AutomationInput {
        AutomationInput {
            name: self.name,
            enabled: self.enabled,
            project_path,
            harness: self.harness,
            model: self.model,
            effort: self.effort,
            mode: self.mode,
            prompt: self.prompt,
            workspace: self.workspace,
            session_id: self.session_id,
            reuse_session: self.reuse_session,
            archive_on_complete: self.archive_on_complete,
            keep_latest_run_visible: self.keep_latest_run_visible,
            base_ref: self.base_ref,
            schedule: self.schedule,
            precheck: self.precheck,
            missed_run_grace_minutes: self.missed_run_grace_minutes,
            run_timeout_minutes: self.run_timeout_minutes,
            issue_trigger: self.issue_trigger,
            event_trigger: self.event_trigger,
            pipeline: self.pipeline.flatten(),
            // The phone does not offer them, and changes nothing about them.
            tickets: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationCreateParams {
    input: PhoneAutomationInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationUpdateParams {
    id: String,
    input: PhoneAutomationInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationSetEnabledParams {
    id: String,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResidentUpdateParams {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    habits: Option<Vec<HabitSchedule>>,
    #[serde(default)]
    heartbeat: Option<HeartbeatConfig>,
    #[serde(default)]
    operator_scope: Option<OperatorScope>,
    #[serde(default)]
    rotation_policy: Option<ContextRotationPolicy>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResidentSetEnabledParams {
    id: String,
    enabled: bool,
}

// ---------------------------------------------------------------------------
// Phone RPC Dispatch Handlers (called from `phone/rpc.rs`)
// ---------------------------------------------------------------------------

fn call_runtime(connection: &MobileConnection, operation: &str, payload: Value) -> Result<Value> {
    connection
        .call("automations", json!({ "operation": operation, "payload": payload }))
        .map_err(decode_runtime_err)
}

// --- Viewer (4) ---

pub(super) fn automations_list(params: Value) -> Result<Value> {
    let p: AutomationsListParams = parse_params(params)?;
    let list = automation_store::list().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let mut out = Vec::new();
    for automation in &list {
        if !p.include_duties && crate::bots::duties::is_duty(automation) {
            continue;
        }
        out.push(sanitize_automation(automation)?);
    }
    Ok(json!({ "automations": out }))
}

pub(super) fn automations_get(params: Value) -> Result<Value> {
    let p: AutomationIdParams = parse_params(params)?;
    let automation = automation_store::get(p.id.trim())
        .map_err(|_| rpc_err(RpcError::not_found(format!("automation '{}' not found", p.id))))?;
    Ok(json!({ "automation": sanitize_automation(&automation)? }))
}

pub(super) fn automations_runs(params: Value) -> Result<Value> {
    let p: AutomationRunsParams = parse_params(params)?;
    let id = p.id.trim();
    // Verify the automation exists (or has deleted-run history).
    if automation_store::get(id).is_err()
        && automation_store::get_deleted(id).ok().flatten().is_none()
    {
        return Err(rpc_err(RpcError::not_found(format!("automation '{id}' not found"))));
    }
    let limit = p.limit.unwrap_or(DEFAULT_RUNS_LIMIT).clamp(1, MAX_RUNS_LIMIT);
    let mut runs = automation_store::list_runs(id).map_err(|e| rpc_err(RpcError::internal(e)))?;
    // Return newest runs first (descending by run number), bounded by limit.
    runs.sort_by_key(|run| std::cmp::Reverse(run.run_number));
    runs.truncate(limit);
    Ok(json!({
        "automationId": id,
        "runs": runs,
    }))
}

pub(super) fn residents_list(params: Value) -> Result<Value> {
    no_params(&params)?;
    let _guard = RESIDENTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let entries = load_residents_unlocked().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let views: Vec<Value> = entries.iter().map(resident_view).collect();
    Ok(json!({ "residents": views }))
}

// --- Driver (7) ---

pub(super) fn automations_create(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: AutomationCreateParams = parse_params(params)?;
    let project_path = resolve_project_path_for_input(
        connection,
        p.input.project_id.as_deref(),
        p.input.session_id.as_deref(),
        None,
    )?;
    let input = p.input.into_automation_input(project_path);
    call_runtime(
        connection,
        "save",
        json!({ "id": Value::Null, "input": serde_json::to_value(input)? }),
    )
}

pub(super) fn automations_update(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: AutomationUpdateParams = parse_params(params)?;
    let id = p.id.trim();
    let existing = automation_store::get(id)
        .map_err(|_| rpc_err(RpcError::not_found(format!("automation '{id}' not found"))))?;
    if crate::bots::duties::is_duty(&existing) {
        return Err(rpc_err(RpcError::invalid(
            "Bot duties must be edited via bots.dutyUpdate",
        )));
    }
    let project_path = resolve_project_path_for_input(
        connection,
        p.input.project_id.as_deref(),
        p.input.session_id.as_deref(),
        Some(&existing.project_path),
    )?;
    let mut input = p.input;
    if input.pipeline.is_none() {
        input.pipeline = Some(existing.pipeline.clone());
    }
    let input = input.into_automation_input(project_path);
    call_runtime(
        connection,
        "save",
        json!({ "id": id, "input": serde_json::to_value(input)? }),
    )
}

pub(super) fn automations_delete(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: AutomationIdParams = parse_params(params)?;
    let id = p.id.trim();
    let existing = automation_store::get(id)
        .map_err(|_| rpc_err(RpcError::not_found(format!("automation '{id}' not found"))))?;
    if crate::bots::duties::is_duty(&existing) {
        return Err(rpc_err(RpcError::invalid(
            "Bot duties must be deleted via bots.dutyDelete",
        )));
    }
    call_runtime(connection, "delete", json!({ "id": id }))
}

pub(super) fn automations_set_enabled(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: AutomationSetEnabledParams = parse_params(params)?;
    let id = p.id.trim();
    let existing = automation_store::get(id)
        .map_err(|_| rpc_err(RpcError::not_found(format!("automation '{id}' not found"))))?;
    if crate::bots::duties::is_duty(&existing) {
        return Err(rpc_err(RpcError::invalid(
            "Bot duties must be toggled via bots.dutyToggle",
        )));
    }
    call_runtime(
        connection,
        "setEnabled",
        json!({ "id": id, "enabled": p.enabled }),
    )
}

pub(super) fn automations_run_now(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: AutomationIdParams = parse_params(params)?;
    let id = p.id.trim();
    let existing = automation_store::get(id)
        .map_err(|_| rpc_err(RpcError::not_found(format!("automation '{id}' not found"))))?;
    if crate::bots::duties::is_duty(&existing) {
        return Err(rpc_err(RpcError::invalid(
            "Bot duties must be triggered via bots.dutyRunNow",
        )));
    }
    call_runtime(connection, "runNow", json!({ "id": id }))
}

pub(super) fn residents_update(params: Value) -> Result<Value> {
    let p: ResidentUpdateParams = parse_params(params)?;
    let id = p.id.trim();
    let _guard = RESIDENTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = load_residents_unlocked().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let entry = entries
        .iter_mut()
        .find(|r| r.persona.id == id)
        .ok_or_else(|| rpc_err(RpcError::not_found(format!("resident persona '{id}' not found"))))?;

    let mut candidate = entry.clone();
    if let Some(name) = p.name {
        candidate.persona.name = name.trim().to_string();
    }
    if let Some(role) = p.role {
        candidate.persona.role = role.trim().to_string();
    }
    if let Some(model) = p.model {
        candidate.persona.model = model.trim().to_string();
    }
    if let Some(habits) = p.habits {
        candidate.persona.habits = habits;
    }
    if let Some(heartbeat) = p.heartbeat {
        candidate.persona.heartbeat = heartbeat;
    }
    if let Some(scope) = p.operator_scope {
        candidate.persona.operator_scope = scope;
    }
    if let Some(rotation) = p.rotation_policy {
        candidate.persona.rotation_policy = rotation;
    }
    if let Some(enabled) = p.enabled {
        candidate.enabled = enabled;
        candidate.persona.heartbeat.enabled = enabled;
        candidate.persona.operator_scope.enabled = enabled;
    }
    validate_resident_persona(&candidate.persona)?;
    *entry = candidate.clone();
    store::write_json(
        &residents_path().map_err(|e| rpc_err(RpcError::internal(e)))?,
        &ResidentsStoreFile { residents: entries },
    )
    .map_err(|e| rpc_err(RpcError::internal(e)))?;

    Ok(json!({ "resident": resident_view(&candidate) }))
}

pub(super) fn residents_set_enabled(params: Value) -> Result<Value> {
    let p: ResidentSetEnabledParams = parse_params(params)?;
    let id = p.id.trim();
    let _guard = RESIDENTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = load_residents_unlocked().map_err(|e| rpc_err(RpcError::internal(e)))?;
    let entry = entries
        .iter_mut()
        .find(|r| r.persona.id == id)
        .ok_or_else(|| rpc_err(RpcError::not_found(format!("resident persona '{id}' not found"))))?;
    entry.enabled = p.enabled;
    entry.persona.heartbeat.enabled = p.enabled;
    entry.persona.operator_scope.enabled = p.enabled;
    let updated = entry.clone();
    store::write_json(
        &residents_path().map_err(|e| rpc_err(RpcError::internal(e)))?,
        &ResidentsStoreFile { residents: entries },
    )
    .map_err(|e| rpc_err(RpcError::internal(e)))?;
    Ok(json!({ "resident": resident_view(&updated) }))
}

// ---------------------------------------------------------------------------
// Local Runtime Owner Execution (called from `local_runtime/mobile.rs`)
// ---------------------------------------------------------------------------

/// What the shared rules refused, in the phone's codes; `otherwise` for any other error.
fn refused(error: anyhow::Error, otherwise: &'static str) -> anyhow::Error {
    let code = match error.downcast_ref::<manage::Refused>() {
        Some(manage::Refused::NotFound) => "not_found",
        Some(_) => "invalid_params",
        None => otherwise,
    };
    tag_err(code, error.to_string())
}

pub(crate) fn runtime_execute(
    manager: &SessionManager,
    grant: &Grant,
    params: &Value,
) -> Result<Value> {
    grant.driver()?;
    let operation = params["operation"]
        .as_str()
        .ok_or_else(|| tag_err("invalid_params", "operation must be a string"))?;
    let payload = &params["payload"];
    let host = manager.automation_host();

    match operation {
        "save" => {
            let id = payload["id"].as_str();
            let input: AutomationInput = serde_json::from_value(payload["input"].clone())
                .map_err(|e| tag_err("invalid_params", format!("invalid automation input: {e}")))?;
            let saved = manage::save(&host, id, input, None).map_err(|e| refused(e, "invalid_params"))?;
            Ok(json!({ "automation": sanitize_automation(&saved)? }))
        }
        "delete" => {
            let id = payload["id"]
                .as_str()
                .ok_or_else(|| tag_err("invalid_params", "id is required"))?;
            manage::delete(&host, id).map_err(|e| refused(e, "not_found"))?;
            Ok(json!({ "id": id, "deleted": true }))
        }
        "setEnabled" => {
            let id = payload["id"]
                .as_str()
                .ok_or_else(|| tag_err("invalid_params", "id is required"))?;
            let enabled = payload["enabled"]
                .as_bool()
                .ok_or_else(|| tag_err("invalid_params", "enabled must be a boolean"))?;
            let saved = manage::set_enabled(&host, id, enabled, None).map_err(|e| refused(e, "invalid_params"))?;
            Ok(json!({ "automation": sanitize_automation(&saved)? }))
        }
        "runNow" => {
            let id = payload["id"]
                .as_str()
                .ok_or_else(|| tag_err("invalid_params", "id is required"))?;
            let run = manage::run_now(&host, id).map_err(|e| refused(e, "unavailable"))?;
            Ok(json!({ "run": run }))
        }
        other => bail!("unsupported automations operation '{other}'"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automations;

    #[test]
    fn request_structs_reject_unknown_fields() {
        assert!(serde_json::from_value::<AutomationsListParams>(json!({
            "includeDuties": false,
            "bogus": 1
        }))
        .is_err());
        assert!(serde_json::from_value::<AutomationSetEnabledParams>(json!({
            "id": "auto-1",
            "enabled": true,
            "extra": "no"
        }))
        .is_err());
        assert!(serde_json::from_value::<ResidentSetEnabledParams>(json!({
            "id": "repo-steward",
            "enabled": false,
            "unknown": true
        }))
        .is_err());
    }

    #[test]
    fn sanitize_automation_strips_project_path() {
        let now = Utc::now();
        let automation = automations::definition_from_input(
            AutomationInput {
                tickets: None,
                name: "Nightly check".into(),
                enabled: true,
                project_path: "/Users/secret/my-repo".into(),
                harness: "claude".into(),
                model: String::new(),
                effort: None,
                mode: index::DEFAULT_PERMISSION_MODE.into(),
                prompt: "Run checks".into(),
                workspace: AutomationWorkspace::NewWorktree,
                session_id: None,
                reuse_session: false,
                archive_on_complete: false,
                keep_latest_run_visible: false,
                base_ref: None,
                schedule: AutomationSchedule {
                    kind: automations::ScheduleKind::Preset,
                    preset: Some(automations::SchedulePreset::Daily),
                    cron: None,
                    hour: Some(9),
                    minute: Some(0),
                    weekdays: Vec::new(),
                    timezone: "UTC".into(),
                    dtstart: now.to_rfc3339(),
                    unknown: Default::default(),
                },
                precheck: None,
                missed_run_grace_minutes: 60,
                run_timeout_minutes: Some(30),
                issue_trigger: None,
                event_trigger: None,
                pipeline: None,
            },
            None,
            now,
        )
        .unwrap();
        let sanitized = sanitize_automation(&automation).unwrap();
        let text = sanitized.to_string();
        assert!(!text.contains("/Users/secret/my-repo"));
        assert_eq!(sanitized["projectName"], "my-repo");
        assert!(sanitized["projectId"].as_str().is_some());
        assert_eq!(sanitized["isDuty"], false);
        assert!(sanitized.get("projectPath").is_none());
    }

    #[test]
    fn residents_list_update_and_set_enabled_persist_cleanly() {
        let _home = crate::store::temp_home();
        let list = residents_list(json!({})).unwrap();
        let residents = list["residents"].as_array().unwrap();
        assert!(residents.len() >= 2);
        let first_id = residents[0]["id"].as_str().unwrap().to_string();

        let disabled = residents_set_enabled(json!({ "id": first_id, "enabled": false })).unwrap();
        assert_eq!(disabled["resident"]["enabled"], false);
        assert_eq!(disabled["resident"]["heartbeat"]["enabled"], false);
        assert_eq!(disabled["resident"]["operatorScope"]["enabled"], false);

        let updated = residents_update(json!({
            "id": first_id,
            "name": "Custom Steward",
            "enabled": true,
        }))
        .unwrap();
        assert_eq!(updated["resident"]["name"], "Custom Steward");
        assert_eq!(updated["resident"]["enabled"], true);

        let reread = residents_list(json!({})).unwrap();
        let found = reread["residents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == first_id)
            .unwrap();
        assert_eq!(found["name"], "Custom Steward");
        assert_eq!(found["enabled"], true);

        // Only paths inside the repository in operatorScope.allowedRepoPaths
        let allow = |path: &str| residents_update(json!({
            "id": first_id,
            "operatorScope": {
                "enabled": true,
                "allowedTools": ["read_file"],
                "allowedRepoPaths": [path],
                "denyDestructive": true,
                "maxConcurrentSessions": 1
            }
        }));
        for outside in ["/etc/passwd", "\\etc\\passwd", "src/../../etc", "src\\..\\..\\etc", " "] {
            assert!(allow(outside).is_err(), "{outside:?}");
        }
        #[cfg(windows)]
        for outside in ["C:\\Windows", "C:Windows", "\\\\server\\share"] {
            assert!(allow(outside).is_err(), "{outside:?}");
        }
        for inside in ["src", "src/phone", "src\\phone", "."] {
            assert!(allow(inside).is_ok(), "{inside:?}");
        }
    }

    #[test]
    fn automations_runs_returns_newest_first_and_truncates_to_newest_limit() {
        let _home = crate::store::temp_home();
        let now = Utc::now();
        let automation = automations::definition_from_input(
            AutomationInput {
                tickets: None,
                name: "Hourly sync".into(),
                enabled: true,
                project_path: "/tmp/sync-repo".into(),
                harness: "claude".into(),
                model: String::new(),
                effort: None,
                mode: index::DEFAULT_PERMISSION_MODE.into(),
                prompt: "Sync status".into(),
                workspace: AutomationWorkspace::NewWorktree,
                session_id: None,
                reuse_session: false,
                archive_on_complete: false,
                keep_latest_run_visible: false,
                base_ref: None,
                schedule: AutomationSchedule {
                    kind: automations::ScheduleKind::Preset,
                    preset: Some(automations::SchedulePreset::Hourly),
                    cron: None,
                    hour: Some(0),
                    minute: Some(0),
                    weekdays: Vec::new(),
                    timezone: "UTC".into(),
                    dtstart: now.to_rfc3339(),
                    unknown: Default::default(),
                },
                precheck: None,
                missed_run_grace_minutes: 60,
                run_timeout_minutes: Some(30),
                issue_trigger: None,
                event_trigger: None,
                pipeline: None,
            },
            None,
            now,
        )
        .unwrap();
        automation_store::insert(automation.clone()).unwrap();

        for number in 1..=5u64 {
            let run = automations::AutomationRun {
                tickets: None,
                for_upkeep: false,
                run_id: format!("run-{number}"),
                run_number: number,
                automation_id: automation.id.clone(),
                trigger: automations::AutomationTrigger::Manual,
                scheduled_for: None,
                started_at: Some(format!("2026-12-12T0{number}:00:00Z")),
                ended_at: Some(format!("2026-12-12T0{number}:05:00Z")),
                status: automations::AutomationRunStatus::Completed,
                session_id: Some(format!("sess-{number}")),
                tab_id: None,
                worktree_name: None,
                issue: None,
                final_message: None,
                deferred_completion: None,
                changed_files: None,
                usage: None,
                precheck: None,
                error: None,
                reported: None,
                awaits_pipeline: None,
                issue_left_at: None,
                ticket_note: None,
                person_wrote: false,
                asked_about: None,
                repeat_count: 1,
                last_repeat_at: None,
                unknown: Default::default(),
            };
            automation_store::append_run(&run).unwrap();
        }

        let limited = automations_runs(json!({ "id": automation.id, "limit": 3 })).unwrap();
        let limited_numbers: Vec<u64> = limited["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["runNumber"].as_u64().unwrap())
            .collect();
        assert_eq!(limited_numbers, vec![5, 4, 3]);

        let all = automations_runs(json!({ "id": automation.id })).unwrap();
        let all_numbers: Vec<u64> = all["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["runNumber"].as_u64().unwrap())
            .collect();
        assert_eq!(all_numbers, vec![5, 4, 3, 2, 1]);
    }
}
