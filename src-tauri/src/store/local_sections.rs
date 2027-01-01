//! Personal sections span local projects and hold sessions, never branches.
//! Membership and section order share the session index's transaction lock.
#[cfg(test)]
use super::load_file;
use super::{load_cached, update_file, IndexFile, SessionEntry};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

const MAX_HISTORY_SNAPSHOTS: usize = 100;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WorkstreamState {
    Paused,
    Completed,
    Queued,
    #[default]
    #[serde(other)]
    Active,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkstreamMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_priority: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority_basis: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority_updated_at: Option<String>,
    #[serde(default)]
    pub manager_session_ids: Vec<String>,
    #[serde(default)]
    pub state: WorkstreamState,
    #[serde(default)]
    pub compact_sidebar: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_share_target: Option<f64>,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSection {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default)]
    pub sessions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workstream: Option<WorkstreamMeta>,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SectionState {
    pub revision: u64,
    /// Array order is the reader's section order.
    pub sections: Vec<LocalSection>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SectionUndoEntry {
    pub edit_id: String,
    pub timestamp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_session_id: Option<String>,
    pub actor_label: String,
    pub summary: String,
    #[serde(default)]
    pub post_revision: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub affected_section_ids: Vec<String>,
    #[serde(default)]
    pub was_global: bool,
    #[serde(default)]
    pub kind: String,
    pub prior_sections: Vec<LocalSection>,
}

impl SectionUndoEntry {
    pub fn primary_section_id(&self) -> Option<&str> {
        self.affected_section_ids.first().map(String::as_str)
    }
}

/// How a revert operation may restore state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevertScope {
    /// Portfolio Manager or human: restore full prior snapshot when revision matches.
    Global,
    /// Workstream Manager: restore only scoped fields of the named managed section(s)
    /// (never manager assignments, standing priorities, or unrelated sections).
    ScopedSections(Vec<String>),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SectionEdit {
    Create { name: String, emoji: Option<String>, #[serde(default)] session_ids: Vec<String> },
    Rename { id: String, name: String },
    Emoji { id: String, emoji: Option<String> },
    Delete { id: String },
    Reorder { id: String, by: i32 },
    Move { session_ids: Vec<String>, section_id: Option<String> },
    SetPriority { id: String, #[serde(default)] priority: Option<u32>, #[serde(default)] basis: Option<String> },
    SetManagers { id: String, #[serde(default)] manager_session_ids: Vec<String> },
    AddManager { id: String, session_id: String },
    RemoveManager { id: String, session_id: String },
    SetState { id: String, state: WorkstreamState },
    SetCompact { id: String, compact_sidebar: bool },
    SetQuotaShare { id: String, #[serde(default)] quota_share_target: Option<f64> },
    Revert { edit_id: String },
}

fn snapshot(file: &IndexFile) -> SectionState {
    SectionState { revision: file.local_sections_revision, sections: file.local_sections.clone() }
}

pub fn load() -> Result<SectionState> {
    Ok(snapshot(&load_cached()?.0))
}

#[cfg(test)]
pub fn get_undo_entry(edit_id: &str) -> Result<Option<SectionUndoEntry>> {
    let file = load_file()?;
    Ok(file.local_sections_history.into_iter().find(|entry| entry.edit_id == edit_id))
}

fn edit_scope_meta(file: &IndexFile, edit: &SectionEdit) -> (Vec<String>, bool, &'static str) {
    match edit {
        SectionEdit::Create { .. } => (Vec::new(), true, "create"),
        SectionEdit::Delete { id } => (vec![id.clone()], true, "delete"),
        SectionEdit::Reorder { id, .. } => (vec![id.clone()], true, "reorder"),
        SectionEdit::SetPriority { id, .. } => (vec![id.clone()], true, "setPriority"),
        SectionEdit::SetManagers { id, .. } => (vec![id.clone()], true, "setManagers"),
        SectionEdit::AddManager { id, .. } => (vec![id.clone()], true, "addManager"),
        SectionEdit::RemoveManager { id, .. } => (vec![id.clone()], true, "removeManager"),
        SectionEdit::SetQuotaShare { id, .. } => (vec![id.clone()], true, "setQuotaShare"),
        SectionEdit::Rename { id, .. } => (vec![id.clone()], false, "rename"),
        SectionEdit::Emoji { id, .. } => (vec![id.clone()], false, "emoji"),
        SectionEdit::SetState { id, .. } => (vec![id.clone()], false, "setState"),
        SectionEdit::SetCompact { id, .. } => (vec![id.clone()], false, "setCompact"),
        SectionEdit::Move { session_ids, section_id } => {
            let mut affected = Vec::new();
            let mut seen = HashSet::new();
            // Record every source section that currently holds any moved session,
            // plus the target section when moving into one, so scoped revert
            // restores multi-section moves cleanly without losing membership.
            for section in &file.local_sections {
                if section.sessions.iter().any(|sid| session_ids.contains(sid))
                    && seen.insert(section.id.clone())
                {
                    affected.push(section.id.clone());
                }
            }
            if let Some(target_id) = section_id.as_ref() {
                if seen.insert(target_id.clone()) {
                    affected.push(target_id.clone());
                }
            }
            (affected, false, "move")
        }
        SectionEdit::Revert { .. } => (Vec::new(), false, "revert"),
    }
}

fn name(value: String) -> Result<String> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 60 || value.chars().any(char::is_control) {
        bail!("Section names must contain 1 to 60 characters, without line breaks.");
    }
    Ok(value.into())
}

fn emoji(value: Option<String>) -> Result<Option<String>> {
    let value = value.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    if value.as_ref().is_some_and(|value| value.chars().count() > 32 || value.chars().any(char::is_control)) {
        bail!("Choose a short emoji without line breaks.");
    }
    Ok(value)
}

fn basis(value: Option<String>) -> Result<Option<String>> {
    let value = value.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    if value.as_ref().is_some_and(|value| value.chars().count() > 500 || value.chars().any(|ch| ch.is_control() && ch != '\n')) {
        bail!("Priority basis must be at most 500 characters.");
    }
    Ok(value)
}

fn position(file: &IndexFile, id: &str) -> Result<usize> {
    file.local_sections.iter().position(|section| section.id == id).ok_or_else(|| anyhow::anyhow!("This section no longer exists."))
}

/// Whether `id` is a well-formed paired-machine (`machine:<machineId>:<projectId>:<sessionId>`)
/// or cloud (`cloud:<orgId>:<workspaceId>:<sessionId>`) remote session key that may belong
/// to a unified Portfolio workstream even though it is not stored in local `sessions/index.json`.
pub(crate) fn is_remote_session_key(id: &str) -> bool {
    if id.len() > 512 || id.chars().any(char::is_control) {
        return false;
    }
    let Some((prefix, rest)) = id.split_once(':') else {
        return false;
    };
    if !matches!(prefix, "machine" | "cloud") {
        return false;
    }
    let mut parts = rest.split(':');
    let (Some(a), Some(b), Some(c), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !a.is_empty() && !b.is_empty() && !c.is_empty()
}

fn move_sessions(file: &mut IndexFile, ids: &[String], target: Option<&str>) -> Result<()> {
    if let Some(id) = target { position(file, id)?; }
    if ids.iter().any(|id| !is_remote_session_key(id) && !file.sessions.iter().any(|session| &session.id == id)) {
        bail!("One of these sessions no longer exists.");
    }
    for section in &mut file.local_sections {
        section.sessions.retain(|id| !ids.contains(id));
        if Some(section.id.as_str()) == target {
            for id in ids { if !section.sessions.contains(id) { section.sessions.push(id.clone()); } }
        }
    }
    Ok(())
}

fn describe_edit(file: &IndexFile, edit: &SectionEdit) -> String {
    let section_name = |id: &str| {
        file.local_sections
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.name.as_str())
            .unwrap_or("section")
    };
    match edit {
        SectionEdit::Create { name, .. } => format!("Created section \"{}\"", name.trim()),
        SectionEdit::Rename { id, name } => format!("Renamed \"{}\" to \"{}\"", section_name(id), name.trim()),
        SectionEdit::Emoji { id, .. } => format!("Updated emoji for \"{}\"", section_name(id)),
        SectionEdit::Delete { id } => format!("Removed section \"{}\"", section_name(id)),
        SectionEdit::Reorder { id, by } => format!("Moved \"{}\" {}", section_name(id), if *by < 0 { "up" } else { "down" }),
        SectionEdit::Move { session_ids, section_id } => match section_id.as_deref() {
            Some(target) => format!("Moved {} session(s) to \"{}\"", session_ids.len(), section_name(target)),
            None => format!("Ungrouped {} session(s)", session_ids.len()),
        },
        SectionEdit::SetPriority { id, priority, .. } => match priority {
            Some(p) => format!("Set \"{}\" priority to P{p}", section_name(id)),
            None => format!("Cleared priority on \"{}\"", section_name(id)),
        },
        SectionEdit::SetManagers { id, manager_session_ids } => {
            format!("Updated managers ({}) for \"{}\"", manager_session_ids.len(), section_name(id))
        }
        SectionEdit::AddManager { id, .. } => {
            format!("Assigned manager for \"{}\"", section_name(id))
        }
        SectionEdit::RemoveManager { id, .. } => {
            format!("Removed manager from \"{}\"", section_name(id))
        }
        SectionEdit::SetState { id, state } => {
            let label = match state {
                WorkstreamState::Active => "active",
                WorkstreamState::Paused => "paused",
                WorkstreamState::Completed => "completed",
                WorkstreamState::Queued => "queued",
            };
            format!("Set \"{}\" to {label}", section_name(id))
        }
        SectionEdit::SetCompact { id, compact_sidebar } => {
            format!("{} compact sidebar for \"{}\"", if *compact_sidebar { "Enabled" } else { "Disabled" }, section_name(id))
        }
        SectionEdit::SetQuotaShare { id, quota_share_target } => match quota_share_target {
            Some(share) => format!("Set quota share for \"{}\" to {:.0}%", section_name(id), share * 100.0),
            None => format!("Cleared quota share for \"{}\"", section_name(id)),
        },
        SectionEdit::Revert { .. } => "Reverted sidebar edit".into(),
    }
}

fn apply_edit_in_place(file: &mut IndexFile, edit: SectionEdit) -> Result<()> {
    match edit {
        SectionEdit::Create { name: value, emoji: mark, session_ids } => {
            let id = uuid::Uuid::now_v7().to_string();
            file.local_sections.push(LocalSection {
                id: id.clone(),
                name: name(value)?,
                emoji: emoji(mark)?,
                sessions: vec![],
                workstream: None,
                unknown: BTreeMap::new(),
            });
            move_sessions(file, &session_ids, Some(&id))?;
        }
        SectionEdit::Rename { id, name: value } => {
            let at = position(file, &id)?;
            file.local_sections[at].name = name(value)?;
        }
        SectionEdit::Emoji { id, emoji: mark } => {
            let at = position(file, &id)?;
            file.local_sections[at].emoji = emoji(mark)?;
        }
        SectionEdit::Delete { id } => {
            let at = position(file, &id)?;
            file.local_sections.remove(at);
        }
        SectionEdit::Reorder { id, by } => {
            if ![-1, 1].contains(&by) { bail!("Move a section one place up or down."); }
            let at = position(file, &id)?;
            let to = at as i64 + i64::from(by);
            if to >= 0 && (to as usize) < file.local_sections.len() { file.local_sections.swap(at, to as usize); }
        }
        SectionEdit::Move { session_ids, section_id } => move_sessions(file, &session_ids, section_id.as_deref())?,
        SectionEdit::SetPriority { id, priority, basis: reason } => {
            if priority == Some(0) {
                bail!("Priority must be a positive integer.");
            }
            let cleaned_basis = basis(reason)?;
            let at = position(file, &id)?;
            let meta = file.local_sections[at].workstream.get_or_insert_with(WorkstreamMeta::default);
            if meta.priority != priority {
                meta.previous_priority = meta.priority;
            }
            meta.priority = priority;
            meta.priority_basis = cleaned_basis;
            meta.priority_updated_at = Some(chrono::Utc::now().to_rfc3339());
        }
        SectionEdit::SetManagers { id, manager_session_ids } => {
            if manager_session_ids.iter().any(|sid| !file.sessions.iter().any(|session| &session.id == sid)) {
                bail!("One of these manager sessions no longer exists.");
            }
            let mut deduped = Vec::new();
            let mut seen = HashSet::new();
            for sid in manager_session_ids {
                if seen.insert(sid.clone()) {
                    deduped.push(sid);
                }
            }
            let at = position(file, &id)?;
            let meta = file.local_sections[at].workstream.get_or_insert_with(WorkstreamMeta::default);
            meta.manager_session_ids = deduped;
        }
        SectionEdit::AddManager { id, session_id } => {
            if !file.sessions.iter().any(|session| session.id == session_id) {
                bail!("This manager session no longer exists.");
            }
            let at = position(file, &id)?;
            let meta = file.local_sections[at].workstream.get_or_insert_with(WorkstreamMeta::default);
            if !meta.manager_session_ids.iter().any(|sid| sid == &session_id) {
                meta.manager_session_ids.push(session_id);
            }
        }
        SectionEdit::RemoveManager { id, session_id } => {
            let at = position(file, &id)?;
            if let Some(meta) = file.local_sections[at].workstream.as_mut() {
                meta.manager_session_ids.retain(|sid| sid != &session_id);
            }
        }
        SectionEdit::SetState { id, state } => {
            let at = position(file, &id)?;
            let meta = file.local_sections[at].workstream.get_or_insert_with(WorkstreamMeta::default);
            meta.state = state;
        }
        SectionEdit::SetCompact { id, compact_sidebar } => {
            let at = position(file, &id)?;
            let meta = file.local_sections[at].workstream.get_or_insert_with(WorkstreamMeta::default);
            meta.compact_sidebar = compact_sidebar;
        }
        SectionEdit::SetQuotaShare { id, quota_share_target } => {
            if let Some(share) = quota_share_target {
                if !share.is_finite() || !(0.0..=1.0).contains(&share) {
                    bail!("Quota share target must be between 0.0 and 1.0.");
                }
            }
            let at = position(file, &id)?;
            let meta = file.local_sections[at].workstream.get_or_insert_with(WorkstreamMeta::default);
            meta.quota_share_target = quota_share_target;
        }
        SectionEdit::Revert { .. } => unreachable!("Revert handled before apply_edit_in_place"),
    }
    Ok(())
}

#[cfg(test)]
pub fn edit(edit: SectionEdit) -> Result<SectionState> {
    edit_checked(edit, || Ok(()))
}

/// Apply a section edit while running `check` inside the index transaction lock
/// (or inside `revert_authorized`), preventing pre-lock feature-gate races.
pub fn edit_checked(edit: SectionEdit, check: impl FnOnce() -> Result<()>) -> Result<SectionState> {
    if let SectionEdit::Revert { edit_id } = edit {
        let mut check = Some(check);
        let (state, _) = revert_authorized::<anyhow::Error, _>(&edit_id, |_, _, _| {
            if let Some(f) = check.take() {
                f()?;
            }
            Ok(RevertScope::Global)
        })?;
        return Ok(state);
    }
    let mut check = Some(check);
    update_file(|file| {
        if let Some(f) = check.take() {
            f()?;
        }
        apply_edit_in_place(file, edit)?;
        prune(file);
        file.local_sections_revision += 1;
        Ok(snapshot(file))
    })
}

/// Atomically authorize, apply a section edit, and persist its undo snapshot
/// inside the single cross-process `IndexFile` transaction lock.
pub fn edit_authorized_with_undo<E, F>(
    edit: SectionEdit,
    actor_session_id: Option<String>,
    actor_label: impl Into<String>,
    authorize: F,
) -> std::result::Result<(SectionState, SectionUndoEntry), E>
where
    E: From<anyhow::Error>,
    F: FnOnce(&[LocalSection], &[SessionEntry], &SectionEdit) -> std::result::Result<(), E>,
{
    let actor_label = actor_label.into();
    let mut auth_err: Option<E> = None;
    let res = update_file(|file| {
        if let Err(err) = authorize(&file.local_sections, &file.sessions, &edit) {
            auth_err = Some(err);
            bail!("__auth_rejected__");
        }
        let prior_sections = file.local_sections.clone();
        let summary = describe_edit(file, &edit);
        let (affected_section_ids, was_global, kind) = edit_scope_meta(file, &edit);
        apply_edit_in_place(file, edit)?;
        prune(file);
        file.local_sections_revision += 1;
        let entry = SectionUndoEntry {
            edit_id: uuid::Uuid::now_v7().to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            actor_session_id,
            actor_label,
            summary,
            post_revision: file.local_sections_revision,
            affected_section_ids,
            was_global,
            kind: kind.to_string(),
            prior_sections,
        };
        file.local_sections_history.push(entry.clone());
        if file.local_sections_history.len() > MAX_HISTORY_SNAPSHOTS {
            let drop_count = file.local_sections_history.len() - MAX_HISTORY_SNAPSHOTS;
            file.local_sections_history.drain(0..drop_count);
        }
        Ok((snapshot(file), entry))
    });
    if let Some(err) = auth_err {
        return Err(err);
    }
    res.map_err(E::from)
}

#[cfg(test)]
pub fn edit_with_undo(
    edit: SectionEdit,
    actor_session_id: Option<String>,
    actor_label: impl Into<String>,
) -> Result<(SectionState, Option<SectionUndoEntry>)> {
    if let SectionEdit::Revert { edit_id } = edit {
        return Ok((revert(&edit_id)?, None));
    }
    let (state, entry) = edit_authorized_with_undo::<anyhow::Error, _>(
        edit,
        actor_session_id,
        actor_label,
        |_, _, _| Ok(()),
    )?;
    Ok((state, Some(entry)))
}

/// Atomically re-authorize and revert a prior sidebar edit under the index
/// transaction lock. Rejects stale/conflicting edits (`revision != post_revision`)
/// and scopes Workstream Manager reverts to non-privileged fields of their own
/// currently managed section so revoked roles or unrelated changes can never be restored.
pub fn revert_authorized<E, F>(
    edit_id: &str,
    authorize: F,
) -> std::result::Result<(SectionState, SectionUndoEntry), E>
where
    E: From<anyhow::Error>,
    F: FnOnce(&SectionUndoEntry, &[LocalSection], &[SessionEntry]) -> std::result::Result<RevertScope, E>,
{
    let mut auth_err: Option<E> = None;
    let res = update_file(|file| {
        let Some(idx) = file.local_sections_history.iter().position(|entry| entry.edit_id == edit_id) else {
            bail!("This sidebar edit can no longer be undone.");
        };
        let entry = file.local_sections_history[idx].clone();
        let scope = match authorize(&entry, &file.local_sections, &file.sessions) {
            Ok(scope) => scope,
            Err(err) => {
                auth_err = Some(err);
                bail!("__auth_rejected__");
            }
        };
        if entry.post_revision != 0 && file.local_sections_revision != entry.post_revision {
            bail!("Cannot undo this sidebar edit because sections were modified afterward.");
        }
        match scope {
            RevertScope::Global => {
                file.local_sections = entry.prior_sections.clone();
            }
            RevertScope::ScopedSections(ref section_ids) => {
                if section_ids.is_empty() {
                    bail!("No affected sections recorded for scoped revert.");
                }
                for section_id in section_ids {
                    let Some(prior_sec) = entry.prior_sections.iter().find(|s| &s.id == section_id) else {
                        bail!("Original section snapshot is no longer available.");
                    };
                    let Some(live_sec) = file.local_sections.iter_mut().find(|s| &s.id == section_id) else {
                        bail!("This section no longer exists.");
                    };
                    // Restore only non-privileged section fields; never overwrite manager_session_ids,
                    // standing priority, quota share, or any unrelated section.
                    live_sec.name = prior_sec.name.clone();
                    live_sec.emoji = prior_sec.emoji.clone();
                    live_sec.sessions = prior_sec.sessions.clone();
                    if let (Some(live_ws), Some(prior_ws)) = (live_sec.workstream.as_mut(), prior_sec.workstream.as_ref()) {
                        live_ws.state = prior_ws.state;
                        live_ws.compact_sidebar = prior_ws.compact_sidebar;
                    }
                }
            }
        }
        file.local_sections_history.remove(idx);
        prune(file);
        file.local_sections_revision += 1;
        Ok((snapshot(file), entry))
    });
    if let Some(err) = auth_err {
        return Err(err);
    }
    res.map_err(E::from)
}

/// Atomically authorize against the locked index (`local_sections` + `sessions`)
/// and mutate one session entry inside the same cross-process transaction lock.
pub fn update_session_with_auth<E, A, M>(
    session_id: &str,
    authorize: A,
    mutate: M,
) -> std::result::Result<(SessionEntry, bool), E>
where
    E: From<anyhow::Error>,
    A: FnOnce(&[LocalSection], &[SessionEntry]) -> std::result::Result<(), E>,
    M: FnOnce(&mut SessionEntry) -> bool,
{
    let mut auth_err: Option<E> = None;
    let res = update_file(|file| {
        if let Err(err) = authorize(&file.local_sections, &file.sessions) {
            auth_err = Some(err);
            bail!("__auth_rejected__");
        }
        let Some(entry) = file.sessions.iter_mut().find(|s| s.id == session_id) else {
            bail!("This session no longer exists.");
        };
        let changed = mutate(entry);
        if changed {
            entry.modified = super::now();
        }
        Ok((entry.clone(), changed))
    });
    if let Some(err) = auth_err {
        return Err(err);
    }
    res.map_err(E::from)
}

#[cfg(test)]
pub fn revert(edit_id: &str) -> Result<SectionState> {
    let (state, _) = revert_authorized::<anyhow::Error, _>(edit_id, |_, _, _| Ok(RevertScope::Global))?;
    Ok(state)
}

/// Create the session and its membership in one commit. If its destination
/// was deleted while the composer was open, the session goes to the main list.
pub fn insert_session(entry: &SessionEntry, section_id: Option<&str>) -> Result<()> {
    update_file(|file| {
        file.sessions.push(entry.clone());
        if let Some(section) = file.local_sections.iter_mut().find(|section| Some(section.id.as_str()) == section_id) {
            section.sessions.push(entry.id.clone());
            file.local_sections_revision += 1;
        }
        Ok(())
    })
}

/// Session deletion prunes local memberships; archival and remote workstream keys deliberately keep them.
pub(super) fn prune(file: &mut IndexFile) {
    let live: HashSet<_> = file.sessions.iter().map(|session| session.id.as_str()).collect();
    let mut placed = HashSet::new();
    let mut changed = false;
    for section in &mut file.local_sections {
        let before = section.sessions.len();
        section.sessions.retain(|id| (live.contains(id.as_str()) || is_remote_session_key(id)) && placed.insert(id.clone()));
        changed |= before != section.sessions.len();
        if let Some(meta) = &mut section.workstream {
            let mgr_before = meta.manager_session_ids.len();
            meta.manager_session_ids.retain(|id| live.contains(id.as_str()));
            changed |= mgr_before != meta.manager_session_ids.len();
        }
    }
    if changed { file.local_sections_revision += 1; }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn session(id: &str, archived: bool) -> SessionEntry {
        serde_json::from_value(json!({ "id": id, "projectPath": format!("/{id}"), "cwd": format!("/{id}"), "title": id, "created": "before", "modified": "before", "archived": archived, "tabs": [] })).unwrap()
    }
    fn create(name: &str, ids: &[&str]) -> SectionState {
        edit(SectionEdit::Create { name: name.into(), emoji: Some("🚀".into()), session_ids: ids.iter().map(|id| (*id).into()).collect() }).unwrap()
    }

    #[test]
    fn old_index_migrates_without_changing_sessions_or_unknown_fields() {
        let _home = crate::store::temp_home();
        let entry = session("old", false);
        crate::store::write_json(&super::super::file_path().unwrap(), &json!({ "sessions": [entry], "future": 7 })).unwrap();
        assert!(load().unwrap().sections.is_empty());
        create("Release", &["old"]);
        let reopened = super::super::load_file().unwrap();
        assert_eq!(reopened.sessions, [entry]);
        assert_eq!(reopened.unknown["future"], 7);
        assert_eq!(reopened.local_sections[0].sessions, ["old"]);
        assert_eq!(reopened.local_sections[0].workstream, None);
        // Plain sections omit `workstream` when serialized.
        let serialized = serde_json::to_value(&reopened.local_sections[0]).unwrap();
        assert!(serialized.get("workstream").is_none());
    }

    #[test]
    fn edits_persist_order_membership_and_keep_deleted_sections_sessions_unchanged() {
        let _home = crate::store::temp_home();
        let entries = [session("one", false), session("two", true)];
        super::super::save(&entries).unwrap();
        let a = create(" Release ", &["one", "two"]).sections[0].id.clone();
        let b = create("Bugs", &[]).sections[1].id.clone();
        edit(SectionEdit::Rename { id: a.clone(), name: "Ship it".into() }).unwrap();
        edit(SectionEdit::Emoji { id: a.clone(), emoji: None }).unwrap();
        edit(SectionEdit::Move { session_ids: vec!["one".into(), "one".into()], section_id: Some(b.clone()) }).unwrap();
        edit(SectionEdit::Reorder { id: b.clone(), by: -1 }).unwrap();
        let reopened = load().unwrap();
        assert_eq!(reopened.sections[0].id, b);
        assert_eq!(reopened.sections[0].sessions, ["one"]);
        assert_eq!(reopened.sections[1].name, "Ship it");
        assert_eq!(reopened.sections[1].emoji, None);
        assert_eq!(reopened.sections[1].sessions, ["two"]);
        edit(SectionEdit::Delete { id: a }).unwrap();
        edit(SectionEdit::Move { session_ids: vec!["one".into()], section_id: None }).unwrap();
        assert!(load().unwrap().sections[0].sessions.is_empty());
        assert_eq!(super::super::load_file().unwrap().sessions, entries);
    }

    #[test]
    fn invalid_edits_commit_nothing_and_session_deletion_prunes_only_membership() {
        let _home = crate::store::temp_home();
        super::super::save(&[session("one", false)]).unwrap();
        let before = create("Release", &["one"]);
        for edit in [
            SectionEdit::Create { name: " ".into(), emoji: None, session_ids: vec![] },
            SectionEdit::Create { name: "Bugs".into(), emoji: None, session_ids: vec!["gone".into()] },
            SectionEdit::Move { session_ids: vec!["one".into()], section_id: Some("gone".into()) },
            SectionEdit::Move { session_ids: vec!["one".into(), "gone".into()], section_id: None },
            SectionEdit::Rename { id: before.sections[0].id.clone(), name: "x".repeat(61) },
            SectionEdit::SetPriority { id: before.sections[0].id.clone(), priority: Some(0), basis: None },
            SectionEdit::SetManagers { id: before.sections[0].id.clone(), manager_session_ids: vec!["gone".into()] },
            SectionEdit::SetQuotaShare { id: before.sections[0].id.clone(), quota_share_target: Some(1.5) },
            SectionEdit::SetQuotaShare { id: before.sections[0].id.clone(), quota_share_target: Some(-0.1) },
        ] { assert!(super::edit(edit).is_err()); assert_eq!(load().unwrap(), before); }
        super::super::update(|entries| { entries.clear(); Ok(()) }).unwrap();
        let after = load().unwrap();
        assert!(after.sections[0].sessions.is_empty());
        assert!(after.revision > before.revision);

        // Well-formed remote machine/cloud session keys persist across moves and local prunes,
        // while malformed remote keys are rejected.
        let remote_machine = "machine:gpu-1:proj-1:sess-9";
        let remote_cloud = "cloud:org-1:ws-1:sess-3";
        assert!(super::edit(SectionEdit::Move {
            session_ids: vec!["machine:incomplete".into()],
            section_id: Some(after.sections[0].id.clone()),
        })
        .is_err());
        let with_remote = super::edit(SectionEdit::Move {
            session_ids: vec![remote_machine.into(), remote_cloud.into()],
            section_id: Some(after.sections[0].id.clone()),
        })
        .unwrap();
        assert_eq!(with_remote.sections[0].sessions, [remote_machine, remote_cloud]);
        // Subsequent index write runs prune() and must keep remote workstream memberships.
        super::super::update(|_| Ok(())).unwrap();
        assert_eq!(load().unwrap().sections[0].sessions, [remote_machine, remote_cloud]);

        // Atomic AddManager / RemoveManager deltas never resurrect a concurrently revoked manager.
        super::super::update(|entries| {
            entries.push(session("m1", false));
            entries.push(session("m2", false));
            Ok(())
        })
        .unwrap();
        let sec_id = load().unwrap().sections[0].id.clone();
        super::edit(SectionEdit::AddManager { id: sec_id.clone(), session_id: "m1".into() }).unwrap();
        super::edit(SectionEdit::RemoveManager { id: sec_id.clone(), session_id: "m1".into() }).unwrap();
        let after_add_m2 = super::edit(SectionEdit::AddManager { id: sec_id, session_id: "m2".into() }).unwrap();
        assert_eq!(
            after_add_m2.sections[0].workstream.as_ref().unwrap().manager_session_ids,
            ["m2"]
        );
    }

    #[test]
    fn creation_membership_is_atomic_and_a_deleted_destination_falls_back_to_main_list() {
        let _home = crate::store::temp_home();
        let id = create("Release", &[]).sections[0].id.clone();
        insert_session(&session("one", false), Some(&id)).unwrap();
        assert_eq!(load().unwrap().sections[0].sessions, ["one"]);
        edit(SectionEdit::Delete { id: id.clone() }).unwrap();
        insert_session(&session("two", false), Some(&id)).unwrap();
        assert_eq!(super::super::load_file().unwrap().sessions.len(), 2);
        assert!(load().unwrap().sections.is_empty());
    }

    #[test]
    fn workstream_metadata_edits_persist_priority_history_managers_state_compact_and_quota() {
        let _home = crate::store::temp_home();
        super::super::save(&[session("mgr-1", false), session("w-1", false)]).unwrap();
        let id = create("Schema v3", &["mgr-1", "w-1"]).sections[0].id.clone();

        edit(SectionEdit::SetPriority { id: id.clone(), priority: Some(2), basis: Some("Initial ranking".into()) }).unwrap();
        edit(SectionEdit::SetPriority { id: id.clone(), priority: Some(1), basis: Some("Critical blocker".into()) }).unwrap();
        edit(SectionEdit::SetManagers { id: id.clone(), manager_session_ids: vec!["mgr-1".into(), "mgr-1".into()] }).unwrap();
        edit(SectionEdit::SetState { id: id.clone(), state: WorkstreamState::Paused }).unwrap();
        edit(SectionEdit::SetCompact { id: id.clone(), compact_sidebar: true }).unwrap();
        edit(SectionEdit::SetQuotaShare { id: id.clone(), quota_share_target: Some(0.35) }).unwrap();

        let loaded = load().unwrap();
        let ws = loaded.sections[0].workstream.as_ref().expect("workstream meta");
        assert_eq!(ws.priority, Some(1));
        assert_eq!(ws.previous_priority, Some(2));
        assert_eq!(ws.priority_basis.as_deref(), Some("Critical blocker"));
        assert!(ws.priority_updated_at.is_some());
        assert_eq!(ws.manager_session_ids, vec!["mgr-1"]);
        assert_eq!(ws.state, WorkstreamState::Paused);
        assert!(ws.compact_sidebar);
        assert_eq!(ws.quota_share_target, Some(0.35));
    }

    #[test]
    fn edit_with_undo_and_revert_restores_prior_sections_and_bounds_history_at_100() {
        let _home = crate::store::temp_home();
        super::super::save(&[session("s1", false)]).unwrap();
        let initial = create("Alpha", &["s1"]);
        let id = initial.sections[0].id.clone();

        let (after_rename, undo) = edit_with_undo(
            SectionEdit::Rename { id: id.clone(), name: "Beta".into() },
            Some("s1".into()),
            "Portfolio Manager",
        ).unwrap();
        let undo = undo.expect("undo entry");
        assert_eq!(after_rename.sections[0].name, "Beta");
        assert_eq!(undo.actor_label, "Portfolio Manager");
        assert!(undo.summary.contains("Alpha"));

        let reverted = edit(SectionEdit::Revert { edit_id: undo.edit_id.clone() }).unwrap();
        assert_eq!(reverted.sections[0].name, "Alpha");
        assert!(reverted.revision > after_rename.revision);
        // Re-reverting the same edit_id fails cleanly.
        assert!(revert(&undo.edit_id).is_err());

        // Bounded history at 100 snapshots.
        let mut first_id = String::new();
        let mut last_id = String::new();
        for idx in 0..105 {
            let (_, entry) = edit_with_undo(
                SectionEdit::Rename { id: id.clone(), name: format!("Step {idx}") },
                None,
                "Manager",
            ).unwrap();
            let eid = entry.unwrap().edit_id;
            if idx == 0 {
                first_id = eid.clone();
            }
            last_id = eid;
        }
        let history = super::super::load_file().unwrap().local_sections_history;
        assert_eq!(history.len(), MAX_HISTORY_SNAPSHOTS);
        assert!(get_undo_entry(&first_id).unwrap().is_none());
        assert!(get_undo_entry(&last_id).unwrap().is_some());
    }
}
