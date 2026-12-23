//! Control API handlers for structured workstream reports, changelog, and
//! Portfolio Manager assignment (`workstreams.*`).

use super::*;
use crate::store::workstreams::{
    self, AppendChangelogInput, ChangelogKind, ChangelogQuery, PublishReportInput,
    WorkstreamMilestoneInput,
};

/// Event emitted whenever reports, changelog entries, or the Portfolio Manager change.
pub const WORKSTREAMS_CHANGED_EVENT: &str = "workstreams_changed";

/// Extract `managerSessionIds` from a local section's typed workstream metadata
/// (falling back to legacy `unknown.workstream` when deserialized from older fixtures).
fn section_manager_session_ids(section: &index::local_sections::LocalSection) -> Vec<String> {
    if let Some(ws) = section.workstream.as_ref() {
        return ws
            .manager_session_ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
    }
    section
        .unknown
        .get("workstream")
        .and_then(|w| w.get("managerSessionIds"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn is_workstream_manager_in_sections(
    sections: &[index::local_sections::LocalSection],
    session_id: &str,
    section_id: &str,
) -> bool {
    sections
        .iter()
        .find(|section| section.id == section_id)
        .is_some_and(|section| {
            section_manager_session_ids(section)
                .iter()
                .any(|id| id == session_id)
        })
}

fn label_for_entry(entry: &index::SessionEntry, tab_id: Option<&str>) -> String {
    let title = entry.title.trim();
    if !title.is_empty() {
        return title.to_owned();
    }
    if let Some(tid) = tab_id {
        if let Some(tab) = entry.tab(tid) {
            if let Some(tab_title) = tab.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                return tab_title.to_owned();
            }
            if !tab.harness.trim().is_empty() {
                return tab.harness.clone();
            }
        }
    }
    "Agent session".to_owned()
}

fn resolve_session_label(session_id: &str, tab_id: Option<&str>) -> Option<String> {
    let entry = index::get(session_id).ok()?;
    Some(label_for_entry(&entry, tab_id))
}

enum WorkstreamsTxErr {
    Control(ControlError),
    Store(anyhow::Error),
}

impl From<anyhow::Error> for WorkstreamsTxErr {
    fn from(err: anyhow::Error) -> Self {
        Self::Store(err)
    }
}

impl From<ControlError> for WorkstreamsTxErr {
    fn from(err: ControlError) -> Self {
        Self::Control(err)
    }
}

fn map_workstreams_tx_err(err: WorkstreamsTxErr) -> ControlError {
    match err {
        WorkstreamsTxErr::Control(e) => e,
        WorkstreamsTxErr::Store(e) => ControlError::invalid(format!("{e:#}")),
    }
}

fn ensure_scoped_tab_may_write_locked(
    cap: &crate::hooks::TabCapability,
    reports_state: &workstreams::WorkstreamReportsState,
    section_id: Option<&str>,
    action: &str,
) -> Result<(String, Option<String>), ControlError> {
    if matches!(cap.orchestration_role.as_str(), "worker" | "verifier") {
        return Err(ControlError::new(
            "forbidden",
            format!("An orchestration worker tab cannot {action}."),
            Some("Only a Workstream Manager or the Portfolio Manager may update workstream state.".into()),
        ));
    }
    // Read an uncached snapshot directly from disk while holding `index.lock`
    // so authorization never observes pre-revocation roles or stale tab modes.
    let (live_sessions, live_sections) =
        index::load_sessions_and_sections_uncached().map_err(ControlError::internal)?;
    let Some(entry) = live_sessions
        .iter()
        .find(|session| session.id == cap.session_id)
    else {
        return Err(ControlError::new(
            "forbidden",
            format!("The calling session no longer exists and cannot {action}."),
            Some("Refresh sessions and retry from an active manager tab.".into()),
        ));
    };
    if entry.archived {
        return Err(ControlError::new(
            "forbidden",
            format!("An archived session cannot {action}."),
            Some("Unarchive the manager session before publishing workstream updates.".into()),
        ));
    }
    if crate::orchestration::guard::limited(entry) {
        return Err(ControlError::new(
            "forbidden",
            format!("A limited orchestration worker cannot {action}."),
            Some("Only a Workstream Manager or the Portfolio Manager may update workstream state.".into()),
        ));
    }
    let Some(tab) = entry.tab(&cap.tab_id) else {
        return Err(ControlError::new(
            "forbidden",
            format!("The calling tab no longer exists and cannot {action}."),
            Some("Retry from an active manager tab.".into()),
        ));
    };
    let rank = permission_mode_rank(&cap.permission_mode).min(permission_mode_rank(&tab.permission_mode));
    if rank < 3 {
        return Err(ControlError::new(
            "forbidden",
            format!(
                "This tab cannot {action} in `{}` mode: auto or bypass-permissions mode is required.",
                tab.permission_mode
            ),
            Some("Switch the tab to auto or bypass-permissions mode to publish workstream updates.".into()),
        ));
    }

    let is_portfolio_manager = reports_state
        .portfolio_manager_session_id
        .as_deref()
        == Some(cap.session_id.as_str());

    if !is_portfolio_manager {
        match section_id {
            Some(sid) => {
                if !is_workstream_manager_in_sections(&live_sections, &cap.session_id, sid) {
                    return Err(ControlError::new(
                        "forbidden",
                        format!("Only a designated manager for this workstream or the Portfolio Manager may {action}."),
                        Some("Assign this session as a workstream manager or as the Portfolio Manager.".into()),
                    ));
                }
            }
            None => {
                return Err(ControlError::new(
                    "forbidden",
                    format!("Only the Portfolio Manager may {action} without a sectionId."),
                    Some("Specify a sectionId you manage, or assign this session as the Portfolio Manager.".into()),
                ));
            }
        }
    }

    let label = Some(label_for_entry(entry, Some(&cap.tab_id)));
    Ok((cap.session_id.clone(), label))
}

impl ControlService {
    pub(super) fn workstreams(&self, command: &str, params: Value, sender: Sender<'_>) -> Result<Value, ControlError> {
        crate::sections_control::require_portfolio_enabled()?;
        let cap = crate::hooks::caller_capability();
        match command {
            "workstreams.report.get" => {
                let state = workstreams::load_reports().map_err(ControlError::internal)?;
                if let Some(section_id) = optional_string(&params, "sectionId") {
                    let report = state.reports.get(&section_id).cloned();
                    serde_json::to_value(report).map_err(ControlError::internal)
                } else {
                    serde_json::to_value(state).map_err(ControlError::internal)
                }
            }
            "workstreams.report.publish" => {
                let section_id = required_string(&params, "sectionId")?;
                let goal = required_string(&params, "goal")?;
                let finish_line = required_string(&params, "finishLine")?;
                let cadence_note = optional_string(&params, "cadenceNote");
                let milestones: Vec<WorkstreamMilestoneInput> = match params.get("milestones") {
                    None | Some(Value::Null) => Vec::new(),
                    Some(raw) => serde_json::from_value(raw.clone())
                        .map_err(|e| ControlError::invalid(format!("Invalid milestones: {e}")))?,
                };

                if cap.is_none() && sender.agent().is_some() {
                    return Err(ControlError::new(
                        "forbidden",
                        "Agent workstream mutations require a verified scoped tab capability.",
                        Some("Use the tab's built-in MCP server or scoped control token.".into()),
                    ));
                }

                let human_sid = if cap.is_none() {
                    optional_string(&params, "updatedBySessionId")
                } else {
                    None
                };
                let human_label = if cap.is_none() {
                    optional_string(&params, "updatedByLabel")
                        .or_else(|| human_sid.as_deref().and_then(|id| resolve_session_label(id, None)))
                } else {
                    None
                };
                let section_id_for_auth = section_id.clone();

                let saved = workstreams::publish_report_authorized::<WorkstreamsTxErr, _>(
                    PublishReportInput {
                        section_id,
                        goal,
                        finish_line,
                        cadence_note,
                        milestones,
                        updated_by_session_id: human_sid,
                        updated_by_label: human_label,
                    },
                    |live_reports| {
                        crate::sections_control::require_portfolio_enabled()?;
                        if let Some(c) = cap.as_ref() {
                            let (sid, label) = ensure_scoped_tab_may_write_locked(
                                c,
                                live_reports,
                                Some(&section_id_for_auth),
                                "publish a workstream report",
                            )?;
                            Ok((Some(sid), label))
                        } else {
                            Ok((None, None))
                        }
                    },
                )
                .map_err(map_workstreams_tx_err)?;

                self.sink.emit(
                    WORKSTREAMS_CHANGED_EVENT,
                    &json!({
                        "kind": "report_published",
                        "sectionId": saved.section_id,
                    }),
                );
                serde_json::to_value(saved).map_err(ControlError::internal)
            }
            "workstreams.changelog.list" => {
                let section_id = optional_string(&params, "sectionId");
                let kind: Option<ChangelogKind> = match params.get("kind") {
                    None | Some(Value::Null) => None,
                    Some(raw) => Some(
                        serde_json::from_value(raw.clone())
                            .map_err(|e| ControlError::invalid(format!("Invalid changelog kind: {e}")))?,
                    ),
                };
                let limit = params
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize);
                let before = optional_string(&params, "before");

                let page = workstreams::list_changelog(ChangelogQuery {
                    section_id,
                    kind,
                    limit,
                    before,
                })
                .map_err(ControlError::internal)?;
                serde_json::to_value(page).map_err(ControlError::internal)
            }
            "workstreams.changelog.append" => {
                let section_id = optional_string(&params, "sectionId");
                let kind: ChangelogKind = params
                    .get("kind")
                    .ok_or_else(|| ControlError::invalid("Missing kind."))
                    .and_then(|raw| {
                        serde_json::from_value(raw.clone())
                            .map_err(|e| ControlError::invalid(format!("Invalid changelog kind: {e}")))
                    })?;
                let summary = required_string(&params, "summary")?;
                let detail = optional_string(&params, "detail");

                if cap.is_none() && sender.agent().is_some() {
                    return Err(ControlError::new(
                        "forbidden",
                        "Agent workstream mutations require a verified scoped tab capability.",
                        Some("Use the tab's built-in MCP server or scoped control token.".into()),
                    ));
                }

                let human_sid = if cap.is_none() {
                    optional_string(&params, "actorSessionId")
                } else {
                    None
                };
                let human_label = if cap.is_none() {
                    optional_string(&params, "actorLabel")
                        .or_else(|| human_sid.as_deref().and_then(|id| resolve_session_label(id, None)))
                } else {
                    None
                };
                let revert_edit_id = if cap.is_none() {
                    optional_string(&params, "revertEditId")
                } else {
                    None
                };
                let section_id_for_auth = section_id.clone();

                let entry = workstreams::append_changelog_authorized::<WorkstreamsTxErr, _>(
                    AppendChangelogInput {
                        section_id,
                        kind,
                        summary,
                        detail,
                        actor_session_id: human_sid,
                        actor_label: human_label,
                        revert_edit_id,
                    },
                    |live_reports| {
                        crate::sections_control::require_portfolio_enabled()?;
                        if let Some(c) = cap.as_ref() {
                            let (sid, label) = ensure_scoped_tab_may_write_locked(
                                c,
                                live_reports,
                                section_id_for_auth.as_deref(),
                                "append a workstream changelog entry",
                            )?;
                            Ok((Some(sid), label))
                        } else {
                            Ok((None, None))
                        }
                    },
                )
                .map_err(map_workstreams_tx_err)?;

                self.sink.emit(
                    WORKSTREAMS_CHANGED_EVENT,
                    &json!({
                        "kind": "changelog_appended",
                        "sectionId": entry.section_id,
                    }),
                );
                serde_json::to_value(entry).map_err(ControlError::internal)
            }
            "workstreams.portfolioManager.set" => {
                if cap.is_some() || sender.agent().is_some() {
                    return Err(ControlError::new(
                        "forbidden",
                        "Agent tabs cannot change the designated Portfolio Manager.",
                        Some("Assign the Portfolio Manager from TerminalX or a human terminal.".into()),
                    ));
                }
                let session_id = optional_string(&params, "sessionId");
                let only_if_no_live_manager = params
                    .get("onlyIfNoLiveManager")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let state = workstreams::set_portfolio_manager_cas_authorized::<WorkstreamsTxErr, _>(
                    session_id,
                    only_if_no_live_manager,
                    || {
                        crate::sections_control::require_portfolio_enabled()?;
                        Ok(())
                    },
                )
                .map_err(map_workstreams_tx_err)?;
                self.sink.emit(
                    WORKSTREAMS_CHANGED_EVENT,
                    &json!({
                        "kind": "portfolio_manager_set",
                    }),
                );
                serde_json::to_value(state).map_err(ControlError::internal)
            }
            _ => Err(ControlError::invalid(format!("Unknown workstreams command `{command}`."))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::tests::headless_service;
    use crate::store::index::local_sections::{self, SectionEdit};

    fn make_session(title: &str) -> (SessionEntry, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let entry = crate::session_ops::create_session_entry(
            serde_json::from_value(json!({
                "projectPath": project.path,
                "useWorktree": false,
                "title": title,
                "tab": { "harness": "codex", "permissionMode": "bypassPermissions" },
            }))
            .unwrap(),
        )
        .unwrap();
        (entry, dir)
    }

    fn cap_for(session: &SessionEntry, mode: &str, role: &str) -> crate::hooks::TabCapability {
        crate::hooks::TabCapability {
            session_id: session.id.clone(),
            tab_id: session.tabs[0].id.clone(),
            launch_id: "launch-1".into(),
            permission_mode: mode.into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: role.into(),
        }
    }

    fn attach_workstream_manager(section_id: &str, manager_session_id: &str) {
        let index_path = crate::store::root().unwrap().join("sessions/index.json");
        let mut raw: Value = crate::store::read_json(&index_path).unwrap().unwrap();
        let sections = raw["localSections"].as_array_mut().unwrap();
        let section = sections
            .iter_mut()
            .find(|s| s["id"].as_str() == Some(section_id))
            .unwrap();
        section["workstream"] = json!({ "managerSessionIds": [manager_session_id] });
        crate::store::write_json(&index_path, &raw).unwrap();
    }

    #[test]
    fn scoped_tab_enforces_modes_worker_role_and_workstream_vs_portfolio_scope() {
        let _home = crate::store::temp_home();
        let (service, sink) = headless_service();

        // Off by default: workstreams commands refuse until experimental.portfolio is enabled.
        let disabled = service.execute("workstreams.report.get", json!({}), "r-off").unwrap_err();
        assert_eq!(disabled.code, "feature_disabled");

        let mut settings = crate::store::settings::load();
        settings.experimental.portfolio = true;
        crate::store::settings::save(&settings).unwrap();

        let (ws_mgr, _d1) = make_session("Schema v3 Program Manager");
        let (pm_sess, _d2) = make_session("Portfolio Manager");
        let (bystander, _d3) = make_session("Random Thread");
        let mut heard = sink.subscribe();

        let sec_a = local_sections::edit(SectionEdit::Create {
            name: "Schema v3".into(),
            emoji: None,
            session_ids: vec![],
        })
        .unwrap()
        .sections[0]
            .id
            .clone();
        let sec_b = local_sections::edit(SectionEdit::Create {
            name: "Translation".into(),
            emoji: None,
            session_ids: vec![],
        })
        .unwrap()
        .sections[1]
            .id
            .clone();
        attach_workstream_manager(&sec_a, &ws_mgr.id);

        // Master/unscoped sets Portfolio Manager; emits workstreams_changed.
        let pm_set = service
            .execute(
                "workstreams.portfolioManager.set",
                json!({ "sessionId": pm_sess.id }),
                "r-pm",
            )
            .unwrap();
        assert_eq!(pm_set["portfolioManagerSessionId"], pm_sess.id);

        // Agent tabs cannot call workstreams.portfolioManager.set.
        crate::hooks::with_caller_capability(
            Some(cap_for(&pm_sess, "bypassPermissions", "standard")),
            || {
                let err = service
                    .execute(
                        "workstreams.portfolioManager.set",
                        json!({ "sessionId": bystander.id }),
                        "r-pm-deny",
                    )
                    .unwrap_err();
                assert_eq!(err.code, "forbidden");
            },
        );

        // Plan, manual, and acceptEdits modes cannot publish or append even if they are Portfolio Manager.
        for mode in ["plan", "manual", "acceptEdits"] {
            crate::hooks::with_caller_capability(Some(cap_for(&pm_sess, mode, "standard")), || {
                // Read-only commands succeed in restricted modes.
                assert!(service.execute("workstreams.report.get", json!({}), "r-get").is_ok());
                assert!(service.execute("workstreams.changelog.list", json!({}), "r-log").is_ok());

                let pub_err = service
                    .execute(
                        "workstreams.report.publish",
                        json!({ "sectionId": sec_a, "goal": "G", "finishLine": "F" }),
                        "r-pub",
                    )
                    .unwrap_err();
                assert_eq!(pub_err.code, "forbidden");

                let app_err = service
                    .execute(
                        "workstreams.changelog.append",
                        json!({ "sectionId": sec_a, "kind": "decision", "summary": "S" }),
                        "r-app",
                    )
                    .unwrap_err();
                assert_eq!(app_err.code, "forbidden");
            });
        }

        // Leaf orchestration workers are blocked even in bypassPermissions mode.
        for role in ["worker", "verifier"] {
            crate::hooks::with_caller_capability(
                Some(cap_for(&pm_sess, "bypassPermissions", role)),
                || {
                    let pub_err = service
                        .execute(
                            "workstreams.report.publish",
                            json!({ "sectionId": sec_a, "goal": "G", "finishLine": "F" }),
                            "r-wpub",
                        )
                        .unwrap_err();
                    assert_eq!(pub_err.code, "forbidden");
                    let app_err = service
                        .execute(
                            "workstreams.changelog.append",
                            json!({ "sectionId": sec_a, "kind": "decision", "summary": "S" }),
                            "r-wapp",
                        )
                        .unwrap_err();
                    assert_eq!(app_err.code, "forbidden");
                },
            );
        }

        // Bystander cannot publish or append even in bypassPermissions.
        crate::hooks::with_caller_capability(
            Some(cap_for(&bystander, "bypassPermissions", "standard")),
            || {
                let err = service
                    .execute(
                        "workstreams.report.publish",
                        json!({ "sectionId": sec_a, "goal": "G", "finishLine": "F" }),
                        "r-by",
                    )
                    .unwrap_err();
                assert_eq!(err.code, "forbidden");
            },
        );

        // Workstream Manager can publish for sec_a (auto-stamped identity, ignoring spoofed fields),
        // but is refused for sec_b and refused for portfolio-wide changelog append.
        crate::hooks::with_caller_capability(
            Some(cap_for(&ws_mgr, "auto", "standard")),
            || {
                let published = service
                    .execute(
                        "workstreams.report.publish",
                        json!({
                            "sectionId": sec_a,
                            "goal": "Unify v3 schema",
                            "finishLine": "Zero regression on core-24",
                            "milestones": [{ "id": "m1", "title": "Wave 1", "status": "done" }],
                            "updatedBySessionId": "spoofed",
                            "updatedByLabel": "Spoofed"
                        }),
                        "r-wsmgr-ok",
                    )
                    .unwrap();
                assert_eq!(published["updatedBySessionId"], ws_mgr.id);
                assert_eq!(published["updatedByLabel"], "Schema v3 Program Manager");

                let wrong_sec = service
                    .execute(
                        "workstreams.report.publish",
                        json!({ "sectionId": sec_b, "goal": "G", "finishLine": "F" }),
                        "r-wsmgr-other",
                    )
                    .unwrap_err();
                assert_eq!(wrong_sec.code, "forbidden");

                let no_sec = service
                    .execute(
                        "workstreams.changelog.append",
                        json!({ "kind": "decision", "summary": "Global note" }),
                        "r-wsmgr-global",
                    )
                    .unwrap_err();
                assert_eq!(no_sec.code, "forbidden");
            },
        );

        // Portfolio Manager can publish for sec_b and append portfolio-wide changelog entries.
        crate::hooks::with_caller_capability(
            Some(cap_for(&pm_sess, "bypassPermissions", "standard")),
            || {
                let published = service
                    .execute(
                        "workstreams.report.publish",
                        json!({ "sectionId": sec_b, "goal": "Ship v4", "finishLine": "100% parity" }),
                        "r-pm-pub",
                    )
                    .unwrap();
                assert_eq!(published["updatedBySessionId"], pm_sess.id);
                assert_eq!(published["updatedByLabel"], "Portfolio Manager");

                let logged = service
                    .execute(
                        "workstreams.changelog.append",
                        json!({
                            "kind": "quota_rebalance",
                            "summary": "Rebalanced weekly pool",
                            "detail": "Shifted wave 4 capacity",
                            "revertEditId": "should-not-stick"
                        }),
                        "r-pm-log",
                    )
                    .unwrap();
                assert_eq!(logged["actorSessionId"], pm_sess.id);
                assert_eq!(logged["actorLabel"], "Portfolio Manager");
                assert!(logged.get("revertEditId").is_none());
            },
        );

        // Single-section get vs full state get.
        let single = service
            .execute("workstreams.report.get", json!({ "sectionId": sec_a }), "r-single")
            .unwrap();
        assert_eq!(single["sectionId"], sec_a);
        assert_eq!(single["goal"], "Unify v3 schema");

        let full = service
            .execute("workstreams.report.get", json!({}), "r-full")
            .unwrap();
        assert_eq!(full["portfolioManagerSessionId"], pm_sess.id);
        assert!(full["reports"][&sec_a].is_object());
        assert!(full["reports"][&sec_b].is_object());

        // Verify workstreams_changed events were emitted.
        let changed_count = std::iter::from_fn(|| heard.try_recv().ok())
            .filter(|published| &*published.event == WORKSTREAMS_CHANGED_EVENT)
            .count();
        assert!(changed_count >= 4);

        // Missing live tab fails closed (never falls open to capability mode).
        let mut stale_tab_cap = cap_for(&ws_mgr, "bypassPermissions", "standard");
        stale_tab_cap.tab_id = "deleted-tab-id".into();
        crate::hooks::with_caller_capability(Some(stale_tab_cap), || {
            let err = service
                .execute(
                    "workstreams.report.publish",
                    json!({ "sectionId": sec_a, "goal": "Ghost tab", "finishLine": "Blocked" }),
                    "r-ghost-tab",
                )
                .unwrap_err();
            assert_eq!(err.code, "forbidden");
        });

        // Revoking the Portfolio Manager immediately refuses further report/changelog writes.
        service
            .execute("workstreams.portfolioManager.set", json!({ "sessionId": null }), "r-pm-revoke")
            .unwrap();
        crate::hooks::with_caller_capability(
            Some(cap_for(&pm_sess, "bypassPermissions", "standard")),
            || {
                let err_pub = service
                    .execute(
                        "workstreams.report.publish",
                        json!({ "sectionId": sec_b, "goal": "After revoke", "finishLine": "Blocked" }),
                        "r-pm-revoked-pub",
                    )
                    .unwrap_err();
                assert_eq!(err_pub.code, "forbidden");

                let err_log = service
                    .execute(
                        "workstreams.changelog.append",
                        json!({ "kind": "decision", "summary": "After revoke" }),
                        "r-pm-revoked-log",
                    )
                    .unwrap_err();
                assert_eq!(err_log.code, "forbidden");
            },
        );
    }

    #[test]
    fn runtime_guarded_portfolio_manager_send_rejects_disabled_replaced_and_archived_targets() {
        let _home = crate::store::temp_home();
        let (service, sink) = headless_service();
        let manager = service.manager.clone();
        let event_sink: std::sync::Arc<dyn crate::sink::EventSink> = sink.clone();
        let (pm_sess, _d1) = make_session("Portfolio Manager");
        let (other_sess, _d2) = make_session("Other Manager");
        let send_params = |sess: &SessionEntry| {
            json!({
                "sessionId": sess.id,
                "tabId": sess.tabs[0].id,
                "text": "Rebalance weekly burn",
                "images": [],
                "byPerson": true,
            })
        };

        // 1. Portfolio OFF -> refused at runtime admission.
        let off_err = crate::local_runtime::calls::execute(
            &manager,
            &event_sink,
            "runtime.session.sendPortfolioManager",
            send_params(&pm_sess),
        )
        .unwrap_err();
        assert!(off_err.to_string().contains("turned off"));

        // Enable Portfolio and designate pm_sess.
        let mut settings = crate::store::settings::load();
        settings.experimental.portfolio = true;
        crate::store::settings::save(&settings).unwrap();
        workstreams::set_portfolio_manager(Some(pm_sess.id.clone())).unwrap();

        // 2. Non-manager target (or displaced manager) -> refused at runtime admission.
        let wrong_err = crate::local_runtime::calls::execute(
            &manager,
            &event_sink,
            "runtime.session.sendPortfolioManager",
            send_params(&other_sess),
        )
        .unwrap_err();
        assert!(wrong_err.to_string().contains("Portfolio Manager changed"));

        // 3. Archiving pm_sess refuses delivery and never brings the archived session back.
        crate::session_archive::set_archived(
            sink.as_ref(),
            std::slice::from_ref(&pm_sess.id),
            true,
            crate::session_archive::By::Person,
        )
        .unwrap();
        let arch_err = crate::local_runtime::calls::execute(
            &manager,
            &event_sink,
            "runtime.session.sendPortfolioManager",
            send_params(&pm_sess),
        )
        .unwrap_err();
        assert!(arch_err.to_string().contains("archived"));
        assert!(index::get(&pm_sess.id).unwrap().archived);

        // 4. Mobile/remote `update_session_meta` archival also serializes through the delivery
        // gate and blocks subsequent guarded sends (never unarchiving the session).
        workstreams::set_portfolio_manager(Some(other_sess.id.clone())).unwrap();
        let meta_patch = crate::session_ops::SessionPatch { archived: Some(true), ..Default::default() };
        crate::session_ops::update_session_meta(&other_sess.id, &meta_patch).unwrap();
        let meta_err = crate::local_runtime::calls::execute(
            &manager,
            &event_sink,
            "runtime.session.sendPortfolioManager",
            send_params(&other_sess),
        )
        .unwrap_err();
        assert!(meta_err.to_string().contains("archived"));
        assert!(index::get(&other_sess.id).unwrap().archived);

        // 5. External settings file edit disabling `experimental.portfolio` (and malformed
        // settings.json) fail closed immediately via fresh disk verification.
        let (third_sess, _d3) = make_session("Third Manager");
        workstreams::set_portfolio_manager(Some(third_sess.id.clone())).unwrap();
        assert!(workstreams::verify_live_portfolio_manager(&third_sess.id).is_ok());
        let settings_path = crate::store::root().unwrap().join("settings.json");
        std::fs::write(&settings_path, r#"{"experimental":{"portfolio":false}}"#).unwrap();
        let ext_err = workstreams::verify_live_portfolio_manager(&third_sess.id).unwrap_err();
        assert!(ext_err.to_string().contains("turned off"));
        std::fs::write(&settings_path, r#"{"experimental":{"portfolio":true}}"#).unwrap();
        assert!(workstreams::verify_live_portfolio_manager(&third_sess.id).is_ok());
        std::fs::write(&settings_path, "{not valid json").unwrap();
        let bad_err = workstreams::verify_live_portfolio_manager(&third_sess.id).unwrap_err();
        assert!(bad_err.to_string().contains("could not be verified"));

        // 6. Concurrent contention: holding `lock_portfolio_delivery()` blocks concurrent
        // archival, manager replacement, AND `settings::save`.
        std::fs::write(&settings_path, r#"{"experimental":{"portfolio":true}}"#).unwrap();
        let (fourth_sess, _d4) = make_session("Fourth Manager");
        let guard = workstreams::lock_portfolio_delivery().unwrap();
        let entered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let finished_arch = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let finished_swap = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let finished_save = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let entered_c = entered.clone();
        let fa = finished_arch.clone();
        let fs = finished_swap.clone();
        let fsave = finished_save.clone();
        let target_id = third_sess.id.clone();
        let swap_id = fourth_sess.id.clone();
        let h_arch = std::thread::spawn(move || {
            entered_c.store(true, std::sync::atomic::Ordering::SeqCst);
            let patch = crate::session_ops::SessionPatch { archived: Some(true), ..Default::default() };
            crate::session_ops::update_session_meta(&target_id, &patch).unwrap();
            fa.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        let h_swap = std::thread::spawn(move || {
            workstreams::set_portfolio_manager(Some(swap_id)).unwrap();
            fs.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        let h_save = std::thread::spawn(move || {
            let mut s = crate::store::settings::load();
            s.experimental.portfolio = true;
            crate::store::settings::save(&s).unwrap();
            fsave.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        while !entered.load(std::sync::atomic::Ordering::SeqCst) {
            std::thread::yield_now();
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
        assert!(!finished_arch.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!finished_swap.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!finished_save.load(std::sync::atomic::Ordering::SeqCst));
        drop(guard);
        h_arch.join().unwrap();
        h_swap.join().unwrap();
        h_save.join().unwrap();
        assert!(finished_arch.load(std::sync::atomic::Ordering::SeqCst));
        assert!(finished_swap.load(std::sync::atomic::Ordering::SeqCst));
        assert!(finished_save.load(std::sync::atomic::Ordering::SeqCst));
        assert!(workstreams::verify_live_portfolio_manager(&third_sess.id).is_err());

        // 7. Lock-order concurrency sanity: holding `admission::lock()` while calling
        // `session_archive::set_archived` (matching `stop_all_confirmed` -> `stop` -> bot
        // duty cleanup) racing against a competing `runtime.session.sendPortfolioManager`
        // call completes cleanly without deadlocking and never resurrects the archived session.
        let (fifth_sess, _d5) = make_session("Fifth Manager");
        workstreams::set_portfolio_manager(Some(fifth_sess.id.clone())).unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let barrier_c = barrier.clone();
        let manager_c = manager.clone();
        let sink_c = event_sink.clone();
        let params_c = send_params(&fifth_sess);
        let h_send = std::thread::spawn(move || {
            barrier_c.wait();
            crate::local_runtime::calls::execute(
                &manager_c,
                &sink_c,
                "runtime.session.sendPortfolioManager",
                params_c,
            )
        });
        {
            let _admission = crate::issue_pipeline::admission::lock();
            barrier.wait();
            std::thread::sleep(std::time::Duration::from_millis(20));
            crate::session_archive::set_archived(
                sink.as_ref(),
                std::slice::from_ref(&fifth_sess.id),
                true,
                crate::session_archive::By::Person,
            )
            .unwrap();
        }
        let send_err = h_send.join().unwrap().unwrap_err();
        assert!(send_err.to_string().contains("archived"));
        assert!(index::get(&fifth_sess.id).unwrap().archived);
    }
}
