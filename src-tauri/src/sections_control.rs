//! Role-scoped control handlers for unified sidebar sections & workstreams (`sections.list`, `sections.manage`).
//!
//! Every agent mutation through `sections.manage` records a bounded reversible
//! snapshot (`section-edit-history.json`), emits both `local_sections_changed`
//! and `sections_changed`, and appends a `sidebar_edit` JSONL entry to
//! `$TERMINALX_HOME/workstreams/changelog.jsonl`.

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::control::ControlError;
use crate::hooks::TabCapability;
use crate::sink::EventSink;
use crate::store::index::{self, local_sections, SessionEntry};
use crate::store::workstreams::{self, AppendChangelogInput, ChangelogKind};
use local_sections::{LocalSection, RevertScope, SectionEdit, WorkstreamState};

/// Central live feature-flag check for experimental Phase 6 Portfolio & Workstreams.
/// Uses side-effect-free `portfolio_enabled_fresh()` so locked authorization
/// callbacks never trigger settings migrations (`file::save`) or Keychain I/O.
pub(crate) fn require_portfolio_enabled() -> Result<(), ControlError> {
    if !crate::store::settings::portfolio_enabled_fresh().unwrap_or(false) {
        return Err(ControlError::new(
            "feature_disabled",
            "Portfolio & workstreams is turned off in Settings → Experimental.",
            Some("Enable Settings → Experimental → Portfolio & workstreams first.".into()),
        ));
    }
    Ok(())
}

fn agent_sidebar_control_is_off() -> bool {
    crate::store::settings::agent_sidebar_control_fresh()
        .map(|mode| mode == "off")
        .unwrap_or(true)
}

/// Revalidate the calling tab's live session, tab existence, non-worker role,
/// and live permission mode directly against the locked `IndexFile` sessions so
/// stale or downgraded tab capabilities cannot commit sidebar or session edits.
fn ensure_live_scoped_tab_locked(
    cap: &TabCapability,
    sessions: &[SessionEntry],
    action: &str,
) -> Result<(), ControlError> {
    if matches!(cap.orchestration_role.as_str(), "worker" | "verifier") {
        return Err(forbidden(format!("An orchestration worker tab cannot {action}.")));
    }
    let Some(entry) = sessions.iter().find(|session| session.id == cap.session_id) else {
        return Err(forbidden(format!("The calling session no longer exists and cannot {action}.")));
    };
    if entry.archived {
        return Err(forbidden(format!("An archived session cannot {action}.")));
    }
    if crate::orchestration::guard::limited(entry) {
        return Err(forbidden(format!("A limited orchestration worker cannot {action}.")));
    }
    let Some(tab) = entry.tab(&cap.tab_id) else {
        return Err(forbidden(format!("The calling tab no longer exists and cannot {action}.")));
    };
    let rank = crate::control::permission_mode_rank(&cap.permission_mode)
        .min(crate::control::permission_mode_rank(&tab.permission_mode));
    if rank < 3 {
        return Err(forbidden(format!(
            "This tab cannot {action} in `{}` mode: auto or bypass-permissions mode is required.",
            tab.permission_mode
        )));
    }
    Ok(())
}

/// Role-scoped authorization evaluated against the locked `IndexFile` state for
/// agent callers invoking `sessions.pin`, `sessions.unpin`, or `sessions.status`.
/// Human CLI callers (`Sender::Person`) stay unrestricted.
fn authorize_session_sidebar_mutation_locked(
    sections: &[LocalSection],
    sessions: &[SessionEntry],
    caller_agent: Option<&str>,
    cap: Option<&TabCapability>,
    target_session_id: &str,
) -> Result<(), ControlError> {
    if caller_agent.is_none() && cap.is_none() {
        return Ok(());
    }
    require_portfolio_enabled()?;
    let Some(c) = cap else {
        return Err(forbidden("Agent sidebar mutations require a verified scoped tab capability."));
    };
    ensure_live_scoped_tab_locked(c, sessions, "change session pin or status")?;
    if agent_sidebar_control_is_off() {
        return Err(forbidden("Agent sidebar control is turned off in Settings."));
    }
    if portfolio_manager_session_id().as_deref() == Some(c.session_id.as_str()) {
        return Ok(());
    }
    // Non-Portfolio-Manager agents MUST hold an active Workstream Manager role;
    // ordinary agents and revoked managers cannot mutate even former child sessions.
    let managed_ids: HashSet<&str> = sections
        .iter()
        .filter(|section| is_section_manager(section, &c.session_id))
        .map(|section| section.id.as_str())
        .collect();
    if managed_ids.is_empty() {
        return Err(forbidden(
            "Only the Portfolio Manager or an active Workstream Manager may change session pin or status.",
        ));
    }
    let current_section_id = sections
        .iter()
        .find(|section| section.sessions.iter().any(|sid| sid == target_session_id))
        .map(|section| section.id.as_str());
    if current_section_id.is_some_and(|cid| managed_ids.contains(cid)) {
        return Ok(());
    }
    let started_by_caller = sessions
        .iter()
        .find(|entry| entry.id == target_session_id)
        .is_some_and(|entry| entry.started_by(&c.session_id));
    if current_section_id.is_none() && started_by_caller {
        return Ok(());
    }
    Err(forbidden(
        "A Workstream Manager may only change pin or status on sessions in its own workstream or unsectioned sessions it started.",
    ))
}

/// Atomically authorize and update a session's pin flag under the index lock.
pub(crate) fn set_session_pinned(
    sink: &dyn EventSink,
    caller_agent: Option<&str>,
    cap: Option<&TabCapability>,
    target_session_id: &str,
    pinned: bool,
) -> Result<SessionEntry, ControlError> {
    let (updated, changed) = local_sections::update_session_with_auth::<TransactErr, _, _>(
        target_session_id,
        |sections, sessions| {
            authorize_session_sidebar_mutation_locked(
                sections,
                sessions,
                caller_agent,
                cap,
                target_session_id,
            )
            .map_err(TransactErr::from)
        },
        |entry| {
            if entry.pinned == pinned {
                return false;
            }
            entry.pinned = pinned;
            true
        },
    )
    .map_err(map_transact_err)?;
    if changed {
        sink.emit("session_updated", &updated);
    }
    Ok(updated)
}

/// Atomically authorize and update a session's manual status under the index lock.
pub(crate) fn set_session_manual_status(
    sink: &dyn EventSink,
    caller_agent: Option<&str>,
    cap: Option<&TabCapability>,
    target_session_id: &str,
    status: index::ManualStatus,
) -> Result<SessionEntry, ControlError> {
    let (updated, _) = local_sections::update_session_with_auth::<TransactErr, _, _>(
        target_session_id,
        |sections, sessions| {
            authorize_session_sidebar_mutation_locked(
                sections,
                sessions,
                caller_agent,
                cap,
                target_session_id,
            )
            .map_err(TransactErr::from)
        },
        |entry| {
            entry.manual_status = Some(status);
            true
        },
    )
    .map_err(map_transact_err)?;
    sink.emit("session_updated", &updated);
    Ok(updated)
}

#[cfg(test)]
pub(crate) fn authorize_session_sidebar_mutation(
    caller_agent: Option<&str>,
    cap: Option<&TabCapability>,
    target_session_id: &str,
) -> Result<(), ControlError> {
    let sections = local_sections::load().map_err(ControlError::internal)?.sections;
    let sessions = index::load().map_err(ControlError::internal)?;
    authorize_session_sidebar_mutation_locked(&sections, &sessions, caller_agent, cap, target_session_id)
}

enum TransactErr {
    Control(ControlError),
    Store(anyhow::Error),
}

impl From<anyhow::Error> for TransactErr {
    fn from(err: anyhow::Error) -> Self {
        Self::Store(err)
    }
}

impl From<ControlError> for TransactErr {
    fn from(err: ControlError) -> Self {
        Self::Control(err)
    }
}

fn map_transact_err(err: TransactErr) -> ControlError {
    match err {
        TransactErr::Control(ce) => ce,
        TransactErr::Store(ae) => {
            let msg = format!("{ae:#}");
            if msg.contains("modified afterward") {
                ControlError::new("conflict", msg, Some("Refresh sections before retrying undo.".into()))
            } else {
                ControlError::invalid(msg)
            }
        }
    }
}

fn forbidden(message: impl Into<String>) -> ControlError {
    ControlError::new(
        "forbidden",
        message,
        Some("Only a workstream manager (for its own workstream) or the Portfolio Manager may perform this sidebar edit.".into()),
    )
}

fn not_found(message: impl Into<String>) -> ControlError {
    ControlError::new(
        "not_found",
        message,
        Some("Call sections.list to refresh current section IDs.".into()),
    )
}

fn required_str<'a>(params: &'a Value, field: &str) -> Result<&'a str, ControlError> {
    params
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ControlError::invalid(format!("Missing `{field}`.")))
}

fn optional_str(params: &Value, field: &str) -> Option<String> {
    params
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn section_id_arg(params: &Value) -> Result<&str, ControlError> {
    params
        .get("id")
        .or_else(|| params.get("sectionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ControlError::invalid("Missing section `id`."))
}

fn resolve_session_ids(
    params: &Value,
    field: &str,
    required: bool,
    allow_remote: bool,
) -> Result<Vec<String>, ControlError> {
    let Some(raw) = params.get(field) else {
        return if required {
            Err(ControlError::invalid(format!("Missing `{field}`.")))
        } else {
            Ok(Vec::new())
        };
    };
    let Some(arr) = raw.as_array() else {
        return Err(ControlError::invalid(format!("`{field}` must be an array of session IDs.")));
    };
    let mut resolved = Vec::with_capacity(arr.len());
    for value in arr {
        let Some(selector) = value.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(ControlError::invalid(format!("Each entry in `{field}` must be a non-empty string.")));
        };
        if allow_remote && local_sections::is_remote_session_key(selector) {
            resolved.push(selector.to_owned());
        } else {
            let entry = crate::control::resolve_session(selector)?;
            resolved.push(entry.id);
        }
    }
    Ok(resolved)
}

fn portfolio_manager_session_id() -> Option<String> {
    workstreams::load_reports()
        .ok()
        .and_then(|reports| reports.portfolio_manager_session_id)
}

fn is_section_manager(section: &LocalSection, caller_session_id: &str) -> bool {
    section
        .workstream
        .as_ref()
        .is_some_and(|meta| meta.manager_session_ids.iter().any(|id| id == caller_session_id))
}

fn append_sidebar_changelog(
    section_id: Option<String>,
    summary: String,
    detail: Option<String>,
    actor_session_id: Option<String>,
    actor_label: Option<String>,
    revert_edit_id: Option<String>,
) -> anyhow::Result<()> {
    let _ = workstreams::append_changelog(AppendChangelogInput {
        section_id,
        kind: ChangelogKind::SidebarEdit,
        summary,
        detail,
        actor_session_id,
        actor_label,
        revert_edit_id,
    })?;
    Ok(())
}

fn parse_workstream_state(raw: &str) -> Result<WorkstreamState, ControlError> {
    match raw {
        "active" => Ok(WorkstreamState::Active),
        "paused" => Ok(WorkstreamState::Paused),
        "completed" => Ok(WorkstreamState::Completed),
        "queued" => Ok(WorkstreamState::Queued),
        _ => Err(ControlError::invalid("`state` must be active, paused, completed, or queued.")),
    }
}

/// `sections.list` — read-only listing of local sections and workstream metadata.
pub(crate) fn list() -> Result<Value, ControlError> {
    require_portfolio_enabled()?;
    let state = local_sections::load().map_err(ControlError::internal)?;
    serde_json::to_value(state).map_err(ControlError::internal)
}

/// `sections.manage` — role-scoped mutation of unified sidebar sections & workstreams.
pub(crate) fn manage(
    sink: &dyn EventSink,
    params: Value,
    caller_agent: Option<&str>,
    cap: Option<&TabCapability>,
) -> Result<Value, ControlError> {
    require_portfolio_enabled()?;
    if caller_agent.is_some() && cap.is_none() {
        return Err(forbidden("Agent sidebar mutations require a verified scoped tab capability."));
    }
    let action = required_str(&params, "action")?;

    // Parse action into a validated SectionEdit + optional target section id for auditing.
    let (edit, target_section_id): (SectionEdit, Option<String>) = match action {
        "create" => {
            let name = required_str(&params, "name")?.to_owned();
            let emoji = optional_str(&params, "emoji");
            let session_ids = resolve_session_ids(&params, "sessionIds", false, true)?;
            (SectionEdit::Create { name, emoji, session_ids }, None)
        }
        "rename" => {
            let id = section_id_arg(&params)?.to_owned();
            let name = required_str(&params, "name")?.to_owned();
            (SectionEdit::Rename { id: id.clone(), name }, Some(id))
        }
        "emoji" => {
            let id = section_id_arg(&params)?.to_owned();
            let emoji = optional_str(&params, "emoji");
            (SectionEdit::Emoji { id: id.clone(), emoji }, Some(id))
        }
        "reorder" => {
            let id = section_id_arg(&params)?.to_owned();
            let by = params
                .get("by")
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok())
                .ok_or_else(|| ControlError::invalid("Missing integer `by` (-1 or 1)."))?;
            (SectionEdit::Reorder { id: id.clone(), by }, Some(id))
        }
        "set_priority" => {
            let id = section_id_arg(&params)?.to_owned();
            let priority = match params.get("priority") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let num = v
                        .as_u64()
                        .and_then(|n| u32::try_from(n).ok())
                        .ok_or_else(|| ControlError::invalid("`priority` must be a positive integer or null."))?;
                    Some(num)
                }
            };
            let basis = optional_str(&params, "basis");
            (SectionEdit::SetPriority { id: id.clone(), priority, basis }, Some(id))
        }
        "set_managers" => {
            let id = section_id_arg(&params)?.to_owned();
            let manager_session_ids = resolve_session_ids(&params, "managerSessionIds", true, false)?;
            (SectionEdit::SetManagers { id: id.clone(), manager_session_ids }, Some(id))
        }
        "set_state" => {
            let id = section_id_arg(&params)?.to_owned();
            let state = parse_workstream_state(required_str(&params, "state")?)?;
            (SectionEdit::SetState { id: id.clone(), state }, Some(id))
        }
        "set_compact" => {
            let id = section_id_arg(&params)?.to_owned();
            let compact_sidebar = params
                .get("compactSidebar")
                .and_then(Value::as_bool)
                .ok_or_else(|| ControlError::invalid("Missing boolean `compactSidebar`."))?;
            (SectionEdit::SetCompact { id: id.clone(), compact_sidebar }, Some(id))
        }
        "set_quota_share" => {
            let id = section_id_arg(&params)?.to_owned();
            let quota_share_target = match params.get("quotaShareTarget") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let f = v
                        .as_f64()
                        .ok_or_else(|| ControlError::invalid("`quotaShareTarget` must be a number between 0 and 1, or null."))?;
                    Some(f)
                }
            };
            (SectionEdit::SetQuotaShare { id: id.clone(), quota_share_target }, Some(id))
        }
        "move_sessions" => {
            let session_ids = resolve_session_ids(&params, "sessionIds", true, true)?;
            if session_ids.is_empty() {
                return Err(ControlError::invalid("`sessionIds` must contain at least one session."));
            }
            let section_id = params
                .get("sectionId")
                .or_else(|| params.get("id"))
                .and_then(|v| if v.is_null() { None } else { v.as_str() })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            (SectionEdit::Move { session_ids, section_id: section_id.clone() }, section_id)
        }
        "delete" => {
            let id = section_id_arg(&params)?.to_owned();
            (SectionEdit::Delete { id: id.clone() }, Some(id))
        }
        "revert" => {
            let edit_id = required_str(&params, "editId")?.to_owned();
            (SectionEdit::Revert { edit_id }, None)
        }
        other => {
            return Err(ControlError::invalid(format!(
                "Unknown sections.manage action `{other}`."
            )));
        }
    };

    // Respect Settings → Portfolio → agentSidebarControl for agent-initiated edits.
    if cap.is_some() && agent_sidebar_control_is_off() {
        return Err(forbidden("Agent sidebar control is turned off in Settings."));
    }

    let actor_session_id = cap.map(|c| c.session_id.clone());
    let actor_label = match cap {
        Some(c) => index::get(&c.session_id)
            .ok()
            .map(|entry| entry.title.trim().to_string())
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| {
                if portfolio_manager_session_id().as_deref() == Some(c.session_id.as_str()) {
                    "Portfolio Manager".into()
                } else {
                    "Workstream Manager".into()
                }
            }),
        None => optional_str(&params, "actorLabel").unwrap_or_else(|| "TerminalX CLI".into()),
    };

    if let SectionEdit::Revert { edit_id } = edit {
        let (state, reverted_entry) = local_sections::revert_authorized::<TransactErr, _>(
            &edit_id,
            |entry, live_sections, live_sessions| {
                // Revalidate feature & sidebar-control settings inside the index transaction lock.
                require_portfolio_enabled()?;
                let Some(c) = cap else {
                    return Ok(RevertScope::Global);
                };
                if agent_sidebar_control_is_off() {
                    return Err(forbidden("Agent sidebar control is turned off in Settings.").into());
                }
                ensure_live_scoped_tab_locked(c, live_sessions, "revert a sidebar edit")?;
                // Evaluated INSIDE the index transaction lock (serialized with set_portfolio_manager).
                let is_pm = portfolio_manager_session_id().as_deref() == Some(c.session_id.as_str());
                if is_pm {
                    return Ok(RevertScope::Global);
                }
                if entry.was_global {
                    return Err(forbidden("Only the Portfolio Manager may revert global sidebar edits.").into());
                }
                if entry.actor_session_id.as_deref() != Some(c.session_id.as_str()) {
                    return Err(forbidden("A workstream manager may only revert its own sidebar edits.").into());
                }
                if entry.affected_section_ids.is_empty() {
                    return Err(forbidden("Cannot verify workstream scope for this edit.").into());
                }
                for section_id in &entry.affected_section_ids {
                    let Some(live_section) = live_sections.iter().find(|s| &s.id == section_id) else {
                        return Err(not_found("This section no longer exists.").into());
                    };
                    if !is_section_manager(live_section, &c.session_id) {
                        return Err(forbidden("Workstream manager role for this section is no longer active.").into());
                    }
                }
                Ok(RevertScope::ScopedSections(entry.affected_section_ids.clone()))
            },
        )
        .map_err(map_transact_err)?;

        let edit_payload = json!({
            "editId": edit_id,
            "actorSessionId": actor_session_id,
            "actorLabel": actor_label,
            "summary": "Reverted sidebar edit",
            "revertible": false,
        });
        let changelog_recorded = match append_sidebar_changelog(
            reverted_entry.primary_section_id().map(str::to_owned),
            "Reverted sidebar edit".into(),
            Some("action: revert".into()),
            actor_session_id.clone(),
            Some(actor_label.clone()),
            None,
        ) {
            Ok(()) => true,
            Err(_) => {
                log::warn!("failed to append sidebar revert changelog entry");
                false
            }
        };
        sink.emit("local_sections_changed", &state);
        sink.emit("sections_changed", &json!({
            "state": &state,
            "edit": &edit_payload,
            "changelogRecorded": changelog_recorded,
        }));
        return Ok(json!({ "state": state, "edit": edit_payload, "reverted": true, "changelogRecorded": changelog_recorded }));
    }

    let (state, undo) = local_sections::edit_authorized_with_undo::<TransactErr, _>(
        edit,
        actor_session_id.clone(),
        actor_label.clone(),
        |live_sections, live_sessions, edit_ref| {
            // Revalidate feature & sidebar-control settings inside the index transaction lock.
            require_portfolio_enabled()?;
            if let Some(c) = cap {
                if agent_sidebar_control_is_off() {
                    return Err(forbidden("Agent sidebar control is turned off in Settings.").into());
                }
                ensure_live_scoped_tab_locked(c, live_sessions, "modify sidebar sections")?;
                // Evaluated INSIDE the index transaction lock (serialized with set_portfolio_manager).
                let is_pm = portfolio_manager_session_id().as_deref() == Some(c.session_id.as_str());
                if !is_pm {
                    authorize_workstream_manager_locked(&c.session_id, live_sections, live_sessions, edit_ref)?;
                }
            }
            Ok(())
        },
    )
    .map_err(map_transact_err)?;

    let edit_payload = json!({
        "editId": undo.edit_id,
        "actorSessionId": undo.actor_session_id,
        "actorLabel": undo.actor_label,
        "summary": undo.summary,
        "revertible": true,
    });

    let changelog_recorded = match append_sidebar_changelog(
        target_section_id,
        undo.summary.clone(),
        Some(format!("action: {action}")),
        undo.actor_session_id.clone(),
        Some(undo.actor_label.clone()),
        Some(undo.edit_id.clone()),
    ) {
        Ok(()) => true,
        Err(_) => {
            log::warn!("failed to append sidebar edit changelog entry");
            false
        }
    };
    sink.emit("local_sections_changed", &state);
    sink.emit("sections_changed", &json!({
        "state": &state,
        "edit": &edit_payload,
        "changelogRecorded": changelog_recorded,
    }));

    Ok(json!({
        "state": state,
        "edit": edit_payload,
        "changelogRecorded": changelog_recorded,
    }))
}

fn authorize_workstream_manager_locked(
    caller_session_id: &str,
    sections: &[LocalSection],
    sessions: &[SessionEntry],
    edit: &SectionEdit,
) -> Result<(), ControlError> {
    match edit {
        SectionEdit::Create { .. } | SectionEdit::Delete { .. } => {
            Err(forbidden("Only the Portfolio Manager may create or delete workstream sections."))
        }
        SectionEdit::Reorder { .. } => {
            Err(forbidden("Only the Portfolio Manager may reorder sections globally."))
        }
        SectionEdit::SetPriority { .. } => {
            Err(forbidden("Only the Portfolio Manager may change standing priorities across workstreams."))
        }
        SectionEdit::SetManagers { .. }
        | SectionEdit::AddManager { .. }
        | SectionEdit::RemoveManager { .. } => {
            Err(forbidden("Only the Portfolio Manager may assign workstream managers."))
        }
        SectionEdit::SetQuotaShare { .. } => {
            Err(forbidden("Only the Portfolio Manager may change quota share targets."))
        }
        SectionEdit::Rename { id, .. }
        | SectionEdit::Emoji { id, .. }
        | SectionEdit::SetCompact { id, .. }
        | SectionEdit::SetState { id, .. } => {
            let section = sections
                .iter()
                .find(|s| s.id == *id)
                .ok_or_else(|| not_found("This section no longer exists."))?;
            if is_section_manager(section, caller_session_id) {
                Ok(())
            } else {
                Err(forbidden("A workstream manager may only update its own workstream section."))
            }
        }
        SectionEdit::Move { session_ids, section_id } => {
            let managed_ids: HashSet<&str> = sections
                .iter()
                .filter(|s| is_section_manager(s, caller_session_id))
                .map(|s| s.id.as_str())
                .collect();
            if managed_ids.is_empty() {
                return Err(forbidden("Only a designated workstream manager or the Portfolio Manager may move sessions."));
            }
            if let Some(target_id) = section_id.as_deref() {
                if !sections.iter().any(|s| s.id == target_id) {
                    return Err(not_found("Target section no longer exists."));
                }
                if !managed_ids.contains(target_id) {
                    return Err(forbidden("A workstream manager may only move sessions into its own workstream section."));
                }
            }
            for sid in session_ids {
                let current_section_id = sections
                    .iter()
                    .find(|s| s.sessions.iter().any(|id| id == sid))
                    .map(|s| s.id.as_str());
                let in_managed = current_section_id.is_some_and(|cid| managed_ids.contains(cid));
                let started_by_caller = sessions
                    .iter()
                    .find(|entry| &entry.id == sid)
                    .is_some_and(|entry| entry.started_by(caller_session_id));
                match section_id.as_deref() {
                    Some(_) => {
                        if !(in_managed || (current_section_id.is_none() && started_by_caller)) {
                            return Err(forbidden(
                                "A workstream manager may only move sessions already in its workstream or sessions it started.",
                            ));
                        }
                    }
                    None => {
                        if !in_managed {
                            return Err(forbidden(
                                "A workstream manager may only remove sessions from its own workstream section.",
                            ));
                        }
                    }
                }
            }
            Ok(())
        }
        SectionEdit::Revert { .. } => unreachable!("Revert handled via revert_authorized"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    struct RecordingSink {
        events: StdMutex<Vec<(String, Value)>>,
    }

    impl RecordingSink {
        fn new() -> Self {
            Self { events: StdMutex::new(Vec::new()) }
        }
        fn take(&self) -> Vec<(String, Value)> {
            std::mem::take(&mut *self.events.lock().unwrap())
        }
    }

    impl EventSink for RecordingSink {
        fn emit_raw(&self, event: &str, payload: Box<serde_json::value::RawValue>) {
            let value = serde_json::from_str(payload.get()).unwrap_or(Value::Null);
            self.events.lock().unwrap().push((event.to_string(), value));
        }
        fn listen(&self, _event: &str, _handler: crate::sink::Handler) -> crate::sink::ListenerId {
            crate::sink::ListenerId::Event(0)
        }
        fn unlisten(&self, _id: crate::sink::ListenerId) {}
    }

    fn make_session(id: &str, title: &str, parent_session: Option<&str>) -> index::SessionEntry {
        let parent = parent_session.map(|p| json!({ "sessionId": p, "tabId": format!("{p}-tab") }));
        serde_json::from_value(json!({
            "id": id,
            "projectPath": "/repo",
            "cwd": "/repo",
            "title": title,
            "parent": parent,
            "created": "2026-12-01T00:00:00Z",
            "modified": "2026-12-01T00:00:00Z",
            "archived": false,
            "tabs": [{ "id": format!("{id}-tab"), "harness": "claude", "model": "", "permissionMode": "auto", "status": "idle", "created": "", "modified": "" }]
        }))
        .unwrap()
    }

    fn tab_cap(session_id: &str) -> TabCapability {
        TabCapability {
            session_id: session_id.into(),
            tab_id: format!("{session_id}-tab"),
            launch_id: "launch-1".into(),
            permission_mode: "auto".into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: "standard".into(),
        }
    }

    fn enable_portfolio() {
        let mut settings = crate::store::settings::load();
        settings.experimental.portfolio = true;
        crate::store::settings::save(&settings).unwrap();
    }

    #[test]
    fn portfolio_manager_can_create_prioritize_assign_reorder_delete_and_revert_with_events_and_changelog() {
        let _home = crate::store::temp_home();
        let sink = RecordingSink::new();
        // Default OFF: Portfolio endpoints refuse until experimental.portfolio is enabled.
        assert_eq!(list().unwrap_err().code, "feature_disabled");
        assert_eq!(manage(&sink, json!({ "action": "create", "name": "Off" }), None, None).unwrap_err().code, "feature_disabled");

        enable_portfolio();
        index::save(&[
            make_session("pm-1", "Portfolio Manager", None),
            make_session("wm-1", "Schema v3 Manager", None),
            make_session("worker-1", "Migration worker", Some("wm-1")),
        ])
        .unwrap();
        let reports_dir = crate::store::ensure_dir(crate::store::root().unwrap().join("workstreams")).unwrap();
        crate::store::write_json(
            &reports_dir.join("reports.json"),
            &json!({ "portfolioManagerSessionId": "pm-1" }),
        )
        .unwrap();

        let pm_cap = tab_cap("pm-1");

        // Process-placed agent without a verified TabCapability is refused.
        assert_eq!(
            manage(&sink, json!({ "action": "create", "name": "Spoof" }), Some("pm-1"), None).unwrap_err().code,
            "forbidden"
        );

        let created = manage(
            &sink,
            json!({ "action": "create", "name": "Schema v3", "sessionIds": ["wm-1"] }),
            Some("pm-1"),
            Some(&pm_cap),
        )
        .unwrap();
        let sec_a = created["state"]["sections"][0]["id"].as_str().unwrap().to_owned();
        assert_eq!(created["edit"]["actorLabel"], "Portfolio Manager");
        assert_eq!(created["edit"]["revertible"], true);

        let events = sink.take();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].0, "local_sections_changed");
        assert_eq!(events[1].0, "sections_changed");
        assert_eq!(events[1].1["edit"]["revertible"], true);

        let created_b = manage(&sink, json!({ "action": "create", "name": "Translation" }), Some("pm-1"), Some(&pm_cap)).unwrap();
        let sec_b = created_b["state"]["sections"][1]["id"].as_str().unwrap().to_owned();

        manage(
            &sink,
            json!({ "action": "set_priority", "id": sec_a, "priority": 1, "basis": "Wave 3 blocker" }),
            Some("pm-1"),
            Some(&pm_cap),
        )
        .unwrap();
        manage(
            &sink,
            json!({ "action": "set_managers", "id": sec_a, "managerSessionIds": ["wm-1"] }),
            Some("pm-1"),
            Some(&pm_cap),
        )
        .unwrap();
        manage(&sink, json!({ "action": "reorder", "id": sec_b, "by": -1 }), Some("pm-1"), Some(&pm_cap)).unwrap();

        let listed = list().unwrap();
        assert_eq!(listed["sections"][0]["id"], sec_b);
        assert_eq!(listed["sections"][1]["workstream"]["priority"], 1);
        assert_eq!(listed["sections"][1]["workstream"]["managerSessionIds"], json!(["wm-1"]));

        // Delete section A, then revert via editId.
        let deleted = manage(&sink, json!({ "action": "delete", "id": sec_a }), Some("pm-1"), Some(&pm_cap)).unwrap();
        assert_eq!(deleted["state"]["sections"].as_array().unwrap().len(), 1);
        let delete_edit_id = deleted["edit"]["editId"].as_str().unwrap().to_owned();

        let reverted = manage(&sink, json!({ "action": "revert", "editId": delete_edit_id }), Some("pm-1"), Some(&pm_cap)).unwrap();
        assert_eq!(reverted["reverted"], true);
        assert_eq!(reverted["state"]["sections"].as_array().unwrap().len(), 2);

        // Verify changelog JSONL round-trips cleanly through workstreams::list_changelog with revertEditId.
        let page = workstreams::list_changelog(workstreams::ChangelogQuery {
            kind: Some(ChangelogKind::SidebarEdit),
            limit: Some(50),
            ..Default::default()
        })
        .unwrap();
        assert!(page.entries.len() >= 6);
        assert!(page.entries.iter().all(|e| e.kind == ChangelogKind::SidebarEdit));
        assert!(page.entries.iter().any(|e| e.revert_edit_id.as_deref() == Some(delete_edit_id.as_str())));
    }

    #[test]
    fn workstream_manager_is_scoped_to_own_section_and_started_by_children() {
        let _home = crate::store::temp_home();
        enable_portfolio();
        index::save(&[
            make_session("wm-1", "Schema v3 Manager", None),
            make_session("wm-2", "Translation Manager", None),
            make_session("child-1", "Schema worker", Some("wm-1")),
            make_session("unrelated-1", "Unrelated session", None),
        ])
        .unwrap();

        let sink = RecordingSink::new();
        // Human CLI sets up two workstreams.
        let s1 = manage(&sink, json!({ "action": "create", "name": "Schema v3", "sessionIds": ["wm-1"] }), None, None).unwrap();
        let sec1 = s1["state"]["sections"][0]["id"].as_str().unwrap().to_owned();
        let s2 = manage(&sink, json!({ "action": "create", "name": "Translation", "sessionIds": ["wm-2"] }), None, None).unwrap();
        let sec2 = s2["state"]["sections"][1]["id"].as_str().unwrap().to_owned();
        manage(&sink, json!({ "action": "set_managers", "id": sec1, "managerSessionIds": ["wm-1"] }), None, None).unwrap();
        manage(&sink, json!({ "action": "set_managers", "id": sec2, "managerSessionIds": ["wm-2"] }), None, None).unwrap();

        let wm1_cap = tab_cap("wm-1");
        let unrelated_cap = tab_cap("unrelated-1");

        // Allowed for wm-1 on own workstream: rename, set_compact, set_state, move child-1 in & out.
        let renamed = manage(&sink, json!({ "action": "rename", "id": sec1, "name": "Schema v3 Core" }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        let rename_edit_id = renamed["edit"]["editId"].as_str().unwrap().to_owned();
        manage(&sink, json!({ "action": "set_compact", "id": sec1, "compactSidebar": true }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        // Stale undo (intervening edit happened) is rejected with conflict!
        let stale = manage(&sink, json!({ "action": "revert", "editId": rename_edit_id }), Some("wm-1"), Some(&wm1_cap)).unwrap_err();
        assert_eq!(stale.code, "conflict");

        // Perform a fresh rename, then revoke wm-1's manager role — revoked manager cannot undo or pin former children!
        let renamed2 = manage(&sink, json!({ "action": "rename", "id": sec1, "name": "Schema v3 Next" }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        let rename2_edit_id = renamed2["edit"]["editId"].as_str().unwrap().to_owned();
        manage(&sink, json!({ "action": "set_managers", "id": sec1, "managerSessionIds": [] }), None, None).unwrap();
        let revoked_undo = manage(&sink, json!({ "action": "revert", "editId": rename2_edit_id }), Some("wm-1"), Some(&wm1_cap)).unwrap_err();
        assert_eq!(revoked_undo.code, "forbidden");
        assert_eq!(authorize_session_sidebar_mutation(Some("wm-1"), Some(&wm1_cap), "child-1").unwrap_err().code, "forbidden");
        // Restore wm-1 manager role for remaining assertions.
        manage(&sink, json!({ "action": "set_managers", "id": sec1, "managerSessionIds": ["wm-1"] }), None, None).unwrap();

        // Session pin/status authorization checks active workstream ownership for agents while allowing human CLI.
        assert!(authorize_session_sidebar_mutation(None, None, "unrelated-1").is_ok());
        assert!(authorize_session_sidebar_mutation(Some("wm-1"), Some(&wm1_cap), "child-1").is_ok());
        assert_eq!(authorize_session_sidebar_mutation(Some("wm-1"), Some(&wm1_cap), "unrelated-1").unwrap_err().code, "forbidden");
        assert_eq!(authorize_session_sidebar_mutation(Some("wm-1"), None, "child-1").unwrap_err().code, "forbidden");

        // Multi-section manager moving a session from sec1 -> sec2 and reverting restores BOTH sections cleanly!
        manage(&sink, json!({ "action": "set_managers", "id": sec2, "managerSessionIds": ["wm-1", "wm-2"] }), None, None).unwrap();
        manage(&sink, json!({ "action": "move_sessions", "sessionIds": ["child-1"], "sectionId": sec1 }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        let cross_move = manage(&sink, json!({ "action": "move_sessions", "sessionIds": ["child-1"], "sectionId": sec2 }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        let cross_edit_id = cross_move["edit"]["editId"].as_str().unwrap().to_owned();
        assert_eq!(cross_move["state"]["sections"][0]["sessions"], json!(["wm-1"]));
        assert_eq!(cross_move["state"]["sections"][1]["sessions"], json!(["wm-2", "child-1"]));
        let cross_reverted = manage(&sink, json!({ "action": "revert", "editId": cross_edit_id }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        assert_eq!(cross_reverted["state"]["sections"][0]["sessions"], json!(["wm-1", "child-1"]));
        assert_eq!(cross_reverted["state"]["sections"][1]["sessions"], json!(["wm-2"]));
        manage(&sink, json!({ "action": "move_sessions", "sessionIds": ["child-1"], "sectionId": null }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        manage(&sink, json!({ "action": "set_managers", "id": sec2, "managerSessionIds": ["wm-2"] }), None, None).unwrap();

        manage(&sink, json!({ "action": "set_state", "id": sec1, "state": "paused" }), Some("wm-1"), Some(&wm1_cap)).unwrap();
        let moved_in = manage(
            &sink,
            json!({ "action": "move_sessions", "sessionIds": ["child-1"], "sectionId": sec1 }),
            Some("wm-1"),
            Some(&wm1_cap),
        )
        .unwrap();
        assert_eq!(moved_in["state"]["sections"][0]["sessions"], json!(["wm-1", "child-1"]));
        let moved_out = manage(
            &sink,
            json!({ "action": "move_sessions", "sessionIds": ["child-1"], "sectionId": null }),
            Some("wm-1"),
            Some(&wm1_cap),
        )
        .unwrap();
        assert_eq!(moved_out["state"]["sections"][0]["sessions"], json!(["wm-1"]));

        // Forbidden for wm-1: create, delete, reorder, set_priority, set_managers, modify sec2, move unrelated session.
        for disallowed in [
            json!({ "action": "create", "name": "Rogue" }),
            json!({ "action": "delete", "id": sec1 }),
            json!({ "action": "reorder", "id": sec1, "by": 1 }),
            json!({ "action": "set_priority", "id": sec1, "priority": 1 }),
            json!({ "action": "set_managers", "id": sec1, "managerSessionIds": ["wm-1"] }),
            json!({ "action": "rename", "id": sec2, "name": "Hijacked" }),
            json!({ "action": "set_compact", "id": sec2, "compactSidebar": true }),
            json!({ "action": "move_sessions", "sessionIds": ["unrelated-1"], "sectionId": sec1 }),
            json!({ "action": "move_sessions", "sessionIds": ["child-1"], "sectionId": sec2 }),
            json!({ "action": "move_sessions", "sessionIds": ["wm-2"], "sectionId": null }),
        ] {
            let err = manage(&sink, disallowed, Some("wm-1"), Some(&wm1_cap)).unwrap_err();
            assert_eq!(err.code, "forbidden");
        }

        // Unrelated session is completely forbidden from mutating sections.
        let err = manage(&sink, json!({ "action": "rename", "id": sec1, "name": "Nope" }), Some("unrelated-1"), Some(&unrelated_cap)).unwrap_err();
        assert_eq!(err.code, "forbidden");

        // Missing live tab or downgraded live tab mode fails closed on sidebar edits, undo, and pin.
        let mut stale_tab_cap = tab_cap("wm-1");
        stale_tab_cap.tab_id = "deleted-tab".into();
        assert_eq!(
            manage(&sink, json!({ "action": "rename", "id": sec1, "name": "Ghost" }), Some("wm-1"), Some(&stale_tab_cap))
                .unwrap_err()
                .code,
            "forbidden"
        );
        assert_eq!(
            set_session_pinned(&sink, Some("wm-1"), Some(&stale_tab_cap), "child-1", true)
                .unwrap_err()
                .code,
            "forbidden"
        );
        // Downgrade wm-1's live tab permission mode to manual -> stale auto capability must be refused.
        index::update_session("wm-1", |s| {
            s.tabs[0].permission_mode = "manual".into();
            Ok(())
        })
        .unwrap();
        assert_eq!(
            manage(&sink, json!({ "action": "rename", "id": sec1, "name": "Downgraded" }), Some("wm-1"), Some(&wm1_cap))
                .unwrap_err()
                .code,
            "forbidden"
        );
        assert_eq!(
            set_session_pinned(&sink, Some("wm-1"), Some(&wm1_cap), "child-1", true)
                .unwrap_err()
                .code,
            "forbidden"
        );
        // Restore auto mode so subsequent setting check runs cleanly.
        index::update_session("wm-1", |s| {
            s.tabs[0].permission_mode = "auto".into();
            Ok(())
        })
        .unwrap();

        // When Settings → portfolio.agentSidebarControl is "off", even managers are blocked on scoped tokens.
        let mut settings = crate::store::settings::load();
        settings.portfolio.agent_sidebar_control = "off".into();
        crate::store::settings::save(&settings).unwrap();
        let blocked = manage(&sink, json!({ "action": "rename", "id": sec1, "name": "Blocked" }), Some("wm-1"), Some(&wm1_cap)).unwrap_err();
        assert_eq!(blocked.code, "forbidden");
    }
}
