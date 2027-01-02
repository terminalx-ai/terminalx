//! Local workspace mutations execute beside their processes, never against a
//! disconnected desktop cache. Cloud confinement and scheduling stay separate.
use std::path::{Path, PathBuf};
use anyhow::{bail, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use crate::{session::SessionManager, sink::EventSink, store::{index::SessionEntry, projects}, worktree_cleanup as cleanup};

fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key].as_str().with_context(|| format!("{key} is required"))
}

pub(crate) fn host<R>(manager: &SessionManager, f: impl FnOnce(&cleanup::Host<'_>) -> Result<R>) -> Result<R> {
    let (projects, _) = projects::list()?;
    let (open, archived): (Vec<_>, Vec<_>) = projects.into_iter().partition(|project| !project.archived);
    let protected: Vec<PathBuf> = archived.into_iter().map(|project| project.path.into()).collect();
    let running = |session: &str, tab: &str| manager.holds_checkout(session, tab);
    let live = |sessions: &[SessionEntry]| {
        let mut live = cleanup::Live::observe(manager.terminals(), sessions, &running);
        live.turns = sessions.iter().flat_map(|session| session.tabs.iter()
            .filter(|tab| !manager.pipeline_idle(&session.id, &tab.id))
            .map(|tab| (session.id.clone(), tab.id.clone()))).collect();
        live
    };
    let stop_agents = |entry: &SessionEntry| manager.stop_agents_confirmed(entry).map_err(|error| format!("{error:#}"));
    f(&cleanup::Host { projects: &open, protected: &protected, confine: None, live: &live, fetch: crate::landed::Fetch::Fresh, stop_agents: Some(&stop_agents), archive: Some(crate::archive_script::Runner { terminals: manager.terminals(), sink: manager.sink(), unattended: false }) })
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase", deny_unknown_fields)]
struct Removal {
    project_path: String,
    path: String,
    keep_sessions: bool,
    delete_branch: bool,
    confirmed_digest: Option<String>,
    expected_sessions: Vec<String>,
    archive_failure: Option<String>,
    #[serde(default)]
    archive_retry: Option<String>,
}

pub(crate) fn execute(manager: &SessionManager, sink: &dyn EventSink, method: &str, params: Value) -> Result<Value> {
    let _github_request = crate::github_process::scope();
    if method == "archiveSupport" { return Ok(json!(true)); }
    // Cancellation must not wait behind the operation it is cancelling.
    if method == "cancelSizes" {
        cleanup::Jobs::sizes().cancel(&format!("local:{}", text(&params,"prefix")?));
        return Ok(Value::Null);
    }
    if method == "cancelRemove" {
        let prefix = text(&params,"prefix")?;
        if !prefix.is_empty() { cleanup::Jobs::removals().cancel(prefix); }
        return Ok(Value::Null);
    }
    // No admission for the whole call (#727): a sweep asks GitHub, sizing
    // walks folders and removal deletes them, and a prompt for any tab must
    // not wait on that. What stops sessions and changes their place fences
    // just those sessions or that checkout while it does (`admission::fence`).
    manager.accepting_work()?;
    let stop = |entry: &SessionEntry| manager.stop_session_confirmed(entry).map_err(|error| format!("{error:#}"));
    match method {
        "previewRestore" => Ok(serde_json::to_value(crate::workspace_restore::preview(text(&params, "sessionId")?)?)?),
        "restoreWorkspace" => {
            let expected = serde_json::from_value(params["expected"].clone())?;
            let stop = |entry: &SessionEntry| manager.stop_session_confirmed(entry);
            Ok(serde_json::to_value(crate::workspace_restore::restore(sink, text(&params, "sessionId")?, &expected, params["newBranch"].as_str(), params["detached"].as_bool().unwrap_or(false), &stop)?)?)
        }
        "scan" => host(manager, |host| {
            let paths: Option<Vec<String>> = serde_json::from_value(params["projectPaths"].clone())?;
            Ok(serde_json::to_value(cleanup::scan(host,paths.as_deref())?)?)
        }),
        "size" => host(manager, |host| Ok(json!(cleanup::estimate_size(host, cleanup::Jobs::sizes(),
            &format!("local:{}",text(&params,"job")?),text(&params,"projectPath")?,text(&params,"path")?)?))),
        "remove" => host(manager, |host| {
            let items: Vec<cleanup::RemoveItem> = serde_json::from_value(params["items"].clone())?;
            let run = params["run"].as_str().unwrap_or_default();
            let report = |progress: &cleanup::Progress| sink.emit(cleanup::PROGRESS_EVENT, &cleanup::OfRun { run, progress });
            let stopped = cleanup::Jobs::removals().start(run);
            let results = cleanup::remove(host,sink,&items,cleanup::Watch { report: Some(&report), stop: Some(&stopped) });
            cleanup::Jobs::removals().finish(&stopped);
            if let Some(swarm_host) = manager.swarm_host_if_loaded() {
                let removed_paths: Vec<PathBuf> = results
                    .iter()
                    .filter(|r| r.outcome == cleanup::Outcome::Removed)
                    .map(|r| PathBuf::from(&r.path))
                    .collect();
                crate::swarm_board::sync_removed_worktrees_in_memory(swarm_host.manager(), &removed_paths);
            }
            Ok(serde_json::to_value(results)?)
        }),
        "removeLeftovers" => {
            let ids: Vec<String> = serde_json::from_value(params["ids"].clone())?;
            let run = params["run"].as_str().unwrap_or_default();
            let report = |progress: &crate::cleanup::Progress| sink.emit(crate::cleanup::PROGRESS_EVENT, &cleanup::OfRun { run, progress });
            let runner = crate::archive_script::Runner { terminals: manager.terminals(), sink: manager.sink(), unattended: false };
            Ok(serde_json::to_value(crate::cleanup::remove_with_runner(&ids, &report, runner)?)?)
        }
        "removeWorkspace" => {
            let params: Removal = serde_json::from_value(params)?;
            let direct = if params.confirmed_digest.is_some() { crate::git::DirectDelete::Allowed } else { crate::git::DirectDelete::Never };
            let request = crate::session_ops::WorkspaceRemoval {
                project_path: &params.project_path, path: &params.path,
                sessions: if params.keep_sessions { crate::session_ops::SessionsFate::Keep } else { crate::session_ops::SessionsFate::Delete },
                delete_branch: params.delete_branch,
                confirmation: params.confirmed_digest.map(crate::session_ops::Confirmation::Shown).unwrap_or(crate::session_ops::Confirmation::Single),
                expected_sessions: Some(&params.expected_sessions), direct, fetch: crate::landed::Fetch::Recent(std::time::Duration::from_secs(30)), guard: None, archive: Some(crate::archive_script::Runner { terminals: manager.terminals(), sink: manager.sink(), unattended: false }), archive_failure: params.archive_failure.as_deref(), archive_retry: params.archive_retry.as_deref(), archive_started: None,
            };
            let removed = crate::session_ops::remove_workspace_fallible(sink,&request,&stop).map_err(anyhow::Error::msg)?;
            Ok(json!({"sessions":removed.sessions,"keptBranch":removed.removal.kept_branch,"rescuedBranch":removed.removal.rescued_branch,"strayProcesses":removed.strays}))
        }
        "mergedSweep" => host(manager, |host| {
            let settings = crate::store::settings::load().merged_cleanup;
            let scope = crate::merged_cleanup::Scope {
                projects: host.projects.iter().filter(|project| settings.enabled_for(&project.path)).map(|project| project.path.clone()).collect(),
                delete_sessions: settings.delete_conversations,
                grace_seconds: u64::from(settings.grace_minutes) * 60,
                clean_stale_no_pr: settings.clean_stale_no_pr,
                stale_grace_seconds: u64::from(settings.stale_grace_hours) * 3600,
            };
            let pull_requests = |cwd: &Path, branches: &[String]| {
                #[cfg(test)]
                if let Some(answer) = &*PULL_REQUESTS.lock().unwrap_or_else(|error| error.into_inner()) { return answer(cwd, branches); }
                crate::github::branch_prs(cwd,branches)
            };
            let run = crate::merged_cleanup::FallibleSweep { host, sink, stop: &stop, pull_requests: &pull_requests, now: chrono::Utc::now() };
            Ok(serde_json::to_value(crate::merged_cleanup::sweep_fallible(&run,&scope)?)?)
        }),
        "mergedRecords" => host(manager, |host| Ok(serde_json::to_value(crate::merged_cleanup::records(host)?)?)),
        "mergedRestore" => host(manager, |host| Ok(serde_json::to_value(crate::merged_cleanup::restore(host,sink,text(&params,"id")?,chrono::Utc::now())?)?)),
        "mergedHold" => { crate::merged_cleanup::hold(text(&params,"path")?,params["held"].as_bool().context("held is required")?,chrono::Utc::now())?; Ok(Value::Null) }
        "quickCwd" => {
            let stop_agents = |entry: &SessionEntry| manager.stop_agents_confirmed(entry).map_err(|error| format!("{error:#}"));
            Ok(serde_json::to_value(crate::session_ops::set_quick_chat_cwd_fallible(sink,text(&params,"sessionId")?,params["cwd"].as_str(),&stop_agents).map_err(anyhow::Error::msg)?)?)
        }
        "quickMove" => {
            let stop_agents = |entry: &SessionEntry| manager.stop_agents_confirmed(entry).map_err(|error| format!("{error:#}"));
            let moved = crate::session_ops::move_quick_chat_to_project_fallible(sink,text(&params,"sessionId")?,text(&params,"projectPath")?,&stop_agents).map_err(anyhow::Error::msg)?;
            sink.emit("projects_changed", &());
            Ok(serde_json::to_value(moved)?)
        }
        "relocate" => {
            let id = text(&params,"sessionId")?;
            let entry = crate::store::index::get(id)?;
            if entry.worktree_name.is_none() { bail!("session has no worktree"); }
            use crate::issue_pipeline::admission::{fence, Kind, Scope, SESSION_MOVED};
            let _moving = fence(Kind::Refuse(SESSION_MOVED), [Scope::Session(entry.id.clone())]);
            manager.stop_agents_confirmed(&entry)?;
            let branch = crate::git::current_branch(Path::new(&entry.project_path));
            let updated = crate::store::index::update_session(id, |entry| {
                entry.cwd = entry.project_path.clone();
                entry.worktree_name = None;
                entry.worktree_removed = false;
                entry.removed_workspace = None;
                entry.branch = branch.clone();
                entry.base_ref = None;
                for tab in &mut entry.tabs { tab.status = crate::store::index::TabStatus::Idle; }
                Ok(entry.clone())
            })?;
            sink.emit("session_updated", &updated);
            Ok(serde_json::to_value(updated)?)
        }
        // Sessions nobody wrote in for the limit are archived (#718), here
        // where what their tabs are doing is known. The sweep takes admission
        // for its decision only, not for its git and pipeline reads (#727),
        // so no message lands between the last look and the archiving.
        "archiveIdle" => {
            let shown: std::collections::HashSet<String> = serde_json::from_value(params["shown"].clone()).context("shown is required")?;
            let archived = crate::session_archive::sweep_owned(manager, sink, &shown)?;
            Ok(json!({"archived": archived.iter().map(|session| &session.id).collect::<Vec<_>>()}))
        }
        "retention" => {
            let shells = manager.terminals().shells();
            let live: Vec<_> = shells.iter().filter(|shell| !shell.exited).map(|shell| shell.session_id.as_str()).collect();
            let busy = |session: &SessionEntry| session.tabs.iter().any(|tab| !manager.pipeline_idle(&session.id,&tab.id))
                || crate::session_ops::has_shell_in_use(session,&live,|pane| manager.terminals().is_running(pane));
            let days = crate::store::settings::load().floating.retention_days;
            let removed = crate::session_ops::sweep_idle_quick_chats_fallible(sink,days,&busy,&stop).map_err(anyhow::Error::msg)?;
            let orphans = crate::session_ops::remove_orphan_scratch(std::time::Duration::from_secs(60*60));
            let swarm_removed = if let Ok(root) = crate::store::root() {
                let swarms_root = root.join("swarms");
                if swarms_root.is_dir() {
                    if let Ok(all_sessions) = crate::store::index::stored() {
                        let live_obs = observe_live(manager, &all_sessions);
                        let swarm_host = manager.swarm_host_if_loaded();
                        let swarm_mgr = swarm_host.as_ref().map(|h| h.manager().as_ref());
                        let merged_settings = crate::store::settings::load().merged_cleanup;
                        let idle_ttl_for_repo = |repo_root: &str| {
                            (merged_settings.enabled_for(repo_root) && merged_settings.clean_stale_no_pr)
                                .then(|| chrono::Duration::hours(i64::from(merged_settings.stale_grace_hours)))
                        };
                        crate::swarm_board::sweep_stale_swarm_worktrees(
                            &swarms_root,
                            swarm_mgr,
                            &all_sessions,
                            &live_obs,
                            chrono::Utc::now(),
                            &idle_ttl_for_repo,
                        )
                        .removed
                        .len()
                    } else {
                        0
                    }
                } else {
                    0
                }
            } else {
                0
            };
            Ok(json!({"removed":removed.len(),"orphans":orphans,"swarmWorktreesRemoved":swarm_removed}))
        }
        "reclaimArchivedSwarms" => {
            let ids: Vec<String> = serde_json::from_value(params["sessionIds"].clone()).context("sessionIds is required")?;
            let removed = reclaim_archived_swarms_now(manager, &ids);
            Ok(json!({"removed": removed}))
        }
        _ => bail!("unsupported owner workspace operation"),
    }
}

fn observe_live(manager: &SessionManager, sessions: &[SessionEntry]) -> cleanup::Live {
    let running = |session: &str, tab: &str| manager.holds_checkout(session, tab);
    let mut live_obs = cleanup::Live::observe(manager.terminals(), sessions, &running);
    live_obs.turns = sessions
        .iter()
        .flat_map(|session| {
            session
                .tabs
                .iter()
                .filter(|tab| !manager.pipeline_idle(&session.id, &tab.id))
                .map(|tab| (session.id.clone(), tab.id.clone()))
        })
        .collect();
    live_obs
}

fn reclaim_archived_swarms_now(manager: &SessionManager, archived_ids: &[String]) -> usize {
    if archived_ids.is_empty() {
        return 0;
    }
    let Ok(root) = crate::store::root() else { return 0 };
    let swarms_root = root.join("swarms");
    if !swarms_root.is_dir() {
        return 0;
    }
    let Ok(all_sessions) = crate::store::index::stored() else { return 0 };
    let live_obs = observe_live(manager, &all_sessions);
    let swarm_host = manager.swarm_host_if_loaded();
    let swarm_mgr = swarm_host.as_ref().map(|h| h.manager().as_ref());
    crate::swarm_board::reclaim_worktrees_for_archived_sessions(
        &swarms_root,
        swarm_mgr,
        archived_ids,
        &all_sessions,
        &live_obs,
    )
    .removed
    .len()
}

/// Reclaim clean worker worktrees of swarms owned by `archived_ids` off the
/// caller's thread, using this runtime's full live tab/turn/pane observation.
pub(crate) fn reclaim_archived_swarms_async(manager: &SessionManager, archived_ids: Vec<String>) {
    if archived_ids.is_empty() {
        return;
    }
    let manager = manager.clone();
    std::thread::spawn(move || {
        let _github = crate::github_process::scope();
        let _ = reclaim_archived_swarms_now(&manager, &archived_ids);
    });
}

/// GitHub's answer to a sweep, in a test: where one holds a sweep mid-run (#727).
#[cfg(test)]
#[allow(clippy::type_complexity)]
pub(crate) static PULL_REQUESTS: std::sync::Mutex<Option<Box<dyn Fn(&Path, &[String]) -> Result<std::collections::HashMap<String, crate::github::BranchPr>> + Send>>> = std::sync::Mutex::new(None);

/// Retention is a background-owner duty, but the sleeping timer is not work
/// that keeps an otherwise idle owner alive. An active sweep holds a request.
pub(crate) fn start_retention(manager: SessionManager, lifetime: std::sync::Arc<super::Lifetime>) {
    if let Err(error) = std::thread::Builder::new().name("local-retention".into()).spawn(move || loop {
        {
            let Ok(_request) = lifetime.enter() else { break };
            if let Err(error) = manager.workspace("retention", json!({})) {
                log::warn!("local quick-chat retention: {error:#}");
            }
        }
        std::thread::sleep(std::time::Duration::from_secs(6 * 60 * 60));
    }) { log::warn!("start local quick-chat retention: {error:#}"); }
}
