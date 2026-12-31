//! Native desktop operations on the existing session and PTY owners. This is
//! a local authenticated surface, not a new cloud authority or generic invoke.

use std::sync::Arc;
use anyhow::{bail, Context, Result};
use base64::Engine as _;
use serde_json::{json, Value};
use crate::session::SessionManager;
use crate::sink::EventSink;

fn string<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key].as_str().with_context(|| format!("{key} must be a string"))
}

/// The calls that send a message, or send one on.
pub const SENDS: &[&str] = &[
    "runtime.session.send",
    "runtime.session.sendPortfolioManager",
    "runtime.session.resendUnsent",
    "runtime.session.resendMessage",
    "runtime.session.heldQueue",
];
/// Set on [`SENDS`] by the control socket, which knows the caller. Absent, no
/// person is known to have asked.
pub const BY_PERSON: &str = "byPerson";

pub fn execute(manager: &SessionManager, sink: &Arc<dyn EventSink>, command: &str, params: Value) -> Result<Value> {
    if let Some(method) = command.strip_prefix("runtime.secrets.") {
        return handle_vault_rpc(manager, method, params);
    }
    if let Some(method) = command.strip_prefix("runtime.session.") {
        return session(manager, method, params);
    }
    if let Some(method) = command.strip_prefix("runtime.pty.") {
        let terminals = manager.terminals();
        if method == "environmentReady" {
            return Ok(json!(crate::store::environment::wait_ready(params["projectPath"].as_str())));
        }
        if method == "mobileDrivers" { return Ok(serde_json::to_value(manager.mobile.driven_tabs())?); }
        if method == "shells" { return Ok(serde_json::to_value(terminals.shells())?); }
        if method == "stats" { return Ok(serde_json::to_value(terminals.stats())?); }
        if method == "visibleShells" {
            let sessions = crate::store::index::load()?;
            let taken: std::collections::HashSet<_> = sessions.iter().flat_map(|session| &session.tabs).filter_map(|tab| tab.follow.pane.as_deref()).collect();
            return Ok(serde_json::to_value(terminals.shells().into_iter().filter(|shell| !taken.contains(shell.id.as_str())).collect::<Vec<_>>())?);
        }
        // The setup step running for an agent (PRO-152), for a window that did not start it.
        if method == "agentSetupRunning" {
            let harness = string(&params, "harness")?;
            return Ok(match crate::harness::setup::current(harness, &setup_panes(terminals, harness)) {
                Some((pane, step)) => json!({ "pane": pane, "step": step.name() }),
                None => Value::Null,
            });
        }
        // The tabs whose agent runs, and which keep a login older than new tabs get (PRO-306).
        if method == "agentLoginTabs" {
            return Ok(serde_json::to_value(crate::agent_keys::running(string(&params, "harness")?))?);
        }
        // A saved action's run is decided here, in the runtime, for the
        // desktop and for Run after setup alike (PRO-363): one owner, so a
        // non-concurrent action never gets two tabs from two processes.
        if method == "actionRun" {
            let options = crate::action_runner::RunOptions { restart: params["restart"].as_bool().unwrap_or(false) };
            return Ok(serde_json::to_value(crate::action_runner::run(manager, string(&params, "sessionId")?, string(&params, "actionId")?, options)?)?);
        }
        if method == "busyMany" {
            let ids: Vec<String> = serde_json::from_value(params["ids"].clone())?;
            if ids.len() > 4096 || ids.iter().any(|id| id.is_empty() || id.len() > 256) { bail!("invalid pane list"); }
            return Ok(serde_json::to_value(ids.into_iter().filter(|id| terminals.is_busy(id)).collect::<Vec<_>>())?);
        }
        let id = string(&params, "id")?;
        if id.is_empty() || id.len() > 256 { bail!("invalid pane id"); }
        let size = || -> Result<(u16, u16)> {
            let cols = u16::try_from(params["cols"].as_u64().context("cols is required")?)?.max(2);
            let rows = u16::try_from(params["rows"].as_u64().context("rows is required")?)?.max(1);
            Ok((cols, rows))
        };
        match method {
            "githubLogin" => {
                let _admission = crate::issue_pipeline::admission::lock();
                manager.accepting_work()?;
                // The sole sessionless setup command. Neither a caller-supplied
                // shell command nor an agent pane id can enter through it.
                crate::github::validate_login_pane(id)?;
                let command = crate::github::login_command(string(&params, "hostname")?)?;
                let cwd = dirs::home_dir().context("home directory is unavailable")?;
                terminals.spawn_network(sink.clone(), id, crate::pty::PaneSpec {
                    cwd: cwd.to_str().context("home directory is not UTF-8")?, cols: 80, rows: 20,
                    command: Some(&command), env: &[],
                })?;
                Ok(Value::Null)
            }
            "spawn" => {
                let _admission = crate::issue_pipeline::admission::lock();
                manager.accepting_work()?;
                // Agent panes are exclusively SessionManager's to launch.
                if !crate::pty::is_shell_id(id) { bail!("shell pane id must name its session"); }
                let session = crate::pty::shell_session(id).context("session is required")?;
                crate::store::index::get(session)?;
                // No shell opens in a session or workspace on its way out.
                crate::issue_pipeline::admission::open(session, None)?;
                let (cols, rows) = size()?;
                let cwd = string(&params, "cwd")?;
                let mut env = crate::store::index::workspace_ports::environment(cwd)?;
                // On the session's agent accounts (#980), so `claude` or
                // `codex` typed here signs in as its agent tabs do.
                env.extend(crate::session_ops::session_account_env(&crate::store::index::get(session)?));
                let secret_handle_id = params.get("secretHandleId").and_then(|v| v.as_str());
                terminals.spawn_with_secret_scope(
                    sink.clone(),
                    id,
                    crate::pty::PaneSpec { cwd, cols, rows, command: params["command"].as_str(), env: &env },
                    Some(session),
                    None,
                    secret_handle_id,
                )?;
                if let Some(title) = params["title"].as_str().filter(|title| !title.trim().is_empty()) { terminals.set_title(id, title); }
                if let Some(shell) = terminals.shell(id) { sink.emit("pty_opened", &shell); }
                Ok(Value::Null)
            }
            // An agent's install or sign-in (PRO-152), in a pane of no
            // session. The step's command is the registry's, never the caller's.
            "agentSetup" => {
                manager.accepting_work()?;
                let harness = string(&params, "harness")?;
                if !crate::harness::setup::is_pane(harness, id) { bail!("invalid setup pane id"); }
                let step = crate::harness::setup::Step::parse(string(&params, "step")?)?;
                let command = crate::harness::setup::command(harness, step)?;
                let (cols, rows) = size()?;
                let home = dirs::home_dir().context("no home directory")?;
                // One step at a time per agent, whichever pane or window asks.
                crate::harness::setup::begin(harness, Some(id), step, || setup_panes(terminals, harness), || {
                    // In the place of the step before, whose output stays above this one's.
                    terminals.respawn(sink.clone(), id, crate::pty::PaneSpec { cwd: &home.to_string_lossy(), cols, rows, command: Some(&command), env: &[] })
                })?;
                Ok(Value::Null)
            }
            "write" => {
                let data = string(&params, "data")?;
                if data.len() > 1024 * 1024 { bail!("terminal input is too large"); }
                let bytes = base64::engine::general_purpose::STANDARD.decode(data)?;
                // Queued, not written here: a program that is not reading
                // must hold up neither this request nor the pane's gate (#661).
                manager.typing.send_guarded(manager, terminals, id, &bytes)?;
                manager.note_pane_typing(id);
                Ok(Value::Null)
            }
            "resize" => { let (cols, rows) = size()?; manager.mobile.desktop_input(id, || terminals.resize(id, cols, rows))?; Ok(Value::Null) }
            "environmentChanged" => Ok(json!(manager.environment_changed(id)?)),
            "localLinks" => {
                let sessions = crate::store::index::load()?;
                let session = sessions.iter().find(|session| crate::pty::shell_session(id) == Some(session.id.as_str())
                    || session.tabs.iter().any(|tab| tab.follow.pane.as_deref() == Some(id) || id.strip_prefix("tab:") == Some(tab.id.as_str())));
                Ok(match session {
                    Some(session) => json!({ "sessionId": session.id, "cwd": session.cwd, "urls": terminals.local_urls(id) }),
                    None => Value::Null,
                })
            }
            "busy" => Ok(json!(terminals.is_busy(id))),
            "output" => Ok(json!({"data":terminals.read_output(id).map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes)),
                "running":terminals.is_running(id), "pid":terminals.pid(id)})),
            "rename" => {
                terminals.rename(id, string(&params, "title")?);
                if let Some(shell) = terminals.shell(id) { sink.emit("pty_renamed", &shell); }
                Ok(Value::Null)
            }
            "setDocked" => {
                let _admission = crate::issue_pipeline::admission::lock();
                manager.accepting_work()?;
                let session = crate::pty::shell_session(id).context("only shell terminals can be moved")?;
                crate::issue_pipeline::admission::open(session, None)?;
                let entry = crate::store::index::get(session)?;
                if entry.tabs.iter().any(|tab| tab.follow.pane.as_deref() == Some(id)) {
                    bail!("an agent tab owns this terminal");
                }
                let shell = terminals.set_docked(id, params["docked"].as_bool().context("docked must be a boolean")?)?;
                sink.emit("pty_renamed", &shell);
                Ok(serde_json::to_value(shell)?)
            }
            "kill" => {
                terminals.kill(id);
                if crate::pty::is_shell_id(id) { sink.emit("pty_closed", id); }
                Ok(Value::Null)
            }
            _ => bail!("unsupported local terminal operation"),
        }
    } else {
        bail!("unsupported local runtime operation")
    }
}

/// An agent's setup panes whose step still runs.
fn setup_panes(terminals: &crate::pty::Terminals, harness: &str) -> Vec<String> {
    terminals.panes().into_iter().filter(|pane| pane.running && crate::harness::setup::is_pane(harness, &pane.id)).map(|pane| pane.id).collect()
}

pub(crate) fn session(manager: &SessionManager, method: &str, params: Value) -> Result<Value> {
    if method == "setUnreadMany" {
        let tabs: Vec<crate::store::index::UnreadTab> = serde_json::from_value(params["tabs"].clone())?;
        return Ok(serde_json::to_value(manager.set_tabs_unread(&tabs, params["unread"].as_bool().context("unread must be a boolean")?)?)?);
    }
    if method == "rowStatuses" {
        let ids: Vec<String> = serde_json::from_value(params["ids"].clone())?;
        let stored = crate::store::index::load()?;
        let sessions: Vec<_> = stored.iter().filter(|s| ids.contains(&s.id)).cloned().collect();
        return Ok(serde_json::to_value(manager.row_statuses_among(&sessions, &stored))?);
    }
    if method == "readBackgroundTaskOutput" {
        let session_id = string(&params, "sessionId")?;
        let tab_id = params["tabId"].as_str();
        let task_id = string(&params, "taskId")?;
        let output_file = params["outputFile"].as_str();
        let offset = params["offset"].as_u64().unwrap_or(0);
        return Ok(serde_json::to_value(manager.read_background_task_output(session_id, tab_id, task_id, output_file, offset)?)?);
    }
    if method == "killBackgroundTask" {
        let req = crate::background_tasks::KillBackgroundTaskRequest {
            session_id: string(&params, "sessionId")?,
            tab_id: params["tabId"].as_str(),
            task_id: string(&params, "taskId")?,
            label: params["label"].as_str(),
            command: params["command"].as_str(),
            cwd: params["cwd"].as_str(),
            output_file: params["outputFile"].as_str(),
            output: params["output"].as_str(),
            kind: params["kind"].as_str(),
        };
        return Ok(serde_json::to_value(manager.kill_background_task(req)?)?);
    }
    if method == "running" { return Ok(serde_json::to_value(manager.running_tabs())?); }
    if method == "permissions" { return Ok(serde_json::to_value(manager.pending_permissions())?); }
    match method {
        "workspace" | "pipeline" => {
            // A desktop that queued this before activation cannot grant fresh
            // authority in the owner. Local facts are still useful. A true or
            // absent flag never grants permission beyond the owner's ticket.
            let ticket = if params["networkAllowed"] == false { crate::data_privacy::Ticket::denied() }
                else { crate::github_process::ticket() };
            return crate::github_process::with_ticket(ticket, || {
                let operation = string(&params, "operation")?;
                if method == "pipeline" { manager.pipeline(operation, params["params"].clone()) }
                else { manager.workspace(operation, params["params"].clone()) }
            });
        }
        "create" => {
            manager.accepting_work()?;
            // The account the first tab starts on (#980), beside the request's own fields.
            let account = params["req"]["account"].as_str();
            return Ok(serde_json::to_value(crate::session_ops::create_session_blocking_on(manager.sink().as_ref(), serde_json::from_value(params["req"].clone())?, account).map_err(anyhow::Error::msg)?)?);
        }
        // This runtime starts tabs on the agent account they ask for (#980).
        "accountSupport" => return Ok(json!(true)),
        "workspaceSetup" => return match string(&params, "operation")? {
            "list" => Ok(serde_json::to_value(crate::workspace_setup::list(manager)?)?),
            "rerun" => Ok(serde_json::to_value(crate::workspace_setup::start(manager, string(&params, "sessionId")?, true)?)?),
            "stop" => Ok(serde_json::to_value(crate::workspace_setup::stop(manager, string(&params, "sessionId")?, string(&params, "paneId")?)?)?),
            "log" => Ok(json!(crate::workspace_setup::log(manager, string(&params, "sessionId")?, string(&params, "paneId")?)?)),
            _ => bail!("Unknown workspace setup operation"),
        },
        "manualStatus" => {
            let patch = crate::session_ops::SessionPatch { manual_status: Some(serde_json::from_value(params["status"].clone())?), ..Default::default() };
            let session = crate::session_ops::update_session_meta(string(&params, "sessionId")?, &patch).map_err(anyhow::Error::msg)?;
            manager.sink().emit("session_updated", &session);
            return Ok(Value::Null);
        }
        "orchestration" => return manager.orchestration(string(&params, "operation")?, params["params"].clone()),
        "swarm" => return manager.swarm_host().dispatch_runtime_call(string(&params, "operation")?, params["params"].clone()),
        "fleetControlReply" => {
            crate::cloud_control::reply(string(&params, "id")?, params["result"].clone());
            return Ok(Value::Null);
        }
        // Bots (PRO-466): the runtime owns `bots.json` and the homes, and announces each change.
        // A change that narrows what a bot may do reaches its running sessions too (PRO-468).
        "bots" => return crate::bots::enforce::call(manager, string(&params, "operation")?, &params["params"]),
        "deleteSession" => { manager.delete_session(string(&params, "sessionId")?)?; return Ok(Value::Null); }
        "automations" => return Ok(serde_json::to_value(crate::store::automations::list()?)?),
        "automationRuns" => return Ok(serde_json::to_value(crate::store::automations::list_runs(string(&params, "id")?)?)?),
        "automationIssues" => return Ok(serde_json::to_value(crate::automations::issue_states()?)?),
        "automationSave" => return Ok(serde_json::to_value(crate::automations::manage::save(&manager.automation_host(), params["id"].as_str(), serde_json::from_value(params["input"].clone())?, None)?)?),
        // Asked here and not in the window: what automations find is what this process finds.
        "automationReadiness" => return Ok(serde_json::to_value(crate::automations::readiness::report(&crate::automations::readiness::Need::of(&serde_json::from_value(params["input"].clone())?)))?),
        "automationDelete" => { crate::automations::remove_definition(&manager.automation_host(), string(&params, "id")?)?; return Ok(Value::Null); }
        "automationPrecheckTry" => return Ok(serde_json::to_value(crate::automations::precheck::try_precheck(serde_json::from_value(params["input"].clone())?)?)?),
        "automationRun" => return Ok(serde_json::to_value(crate::automations::precheck::run_now(&manager.automation_host(), string(&params, "id")?)?)?),
        "paneAgents" => return Ok(serde_json::to_value(manager.pane_agents())?),
        "addTab" => return Ok(serde_json::to_value(manager.add_tab_on_with_cwd(string(&params, "sessionId")?, &serde_json::from_value(params["tab"].clone())?, params["account"].as_str(), params["cwd"].as_str())?)?),
        "resourceOverview" => return Ok(serde_json::to_value(manager.resource_overview())?),
        "resourceSample" => return Ok(serde_json::to_value(manager.resource_sample()?)?),
        "resourceKill" => return Ok(serde_json::to_value(manager.resource_kill(string(&params, "paneId")?, params["confirmed"].as_bool().context("confirmed must be a boolean")?)?)?),
        "usage" => return Ok(serde_json::to_value(manager.usage_snapshot())?),
        "quotaPace" => {
            if !crate::store::settings::load().experimental.portfolio {
                anyhow::bail!("Portfolio & workstreams is turned off in Settings → Experimental.");
            }
            let range = crate::status::usage::pace::QuotaPaceRange::parse(params["range"].as_str())?;
            return Ok(serde_json::to_value(manager.quota_pace_snapshot(range))?);
        }
        // The account a new session starts on, as automatic switching would choose it (#981).
        "accountChoice" => return Ok(serde_json::to_value(manager.launch_account_choice(string(&params, "harness")?, params["project"].as_str(), params["account"].as_str()))?),
        "autoResumeArm" => {
            let req: crate::session_recovery::ArmAutoResumeRequest =
                serde_json::from_value(params.clone())?;
            let entry = manager.auto_resume().arm(req).map_err(anyhow::Error::msg)?;
            return Ok(serde_json::to_value(entry)?);
        }
        "autoResumeCancel" => {
            let sid = string(&params, "sessionId")?;
            let tid = string(&params, "tabId")?;
            let why = crate::session_recovery::normalize_cancel_reason(
                params["reason"].as_str().unwrap_or("user_cancelled"),
            );
            let entry = manager
                .auto_resume()
                .cancel(sid, tid, why)
                .map_err(anyhow::Error::msg)?;
            return Ok(serde_json::to_value(entry)?);
        }
        "autoResumeSnooze" => {
            let sid = string(&params, "sessionId")?;
            let tid = string(&params, "tabId")?;
            let snooze_ms = params["snoozeMs"].as_i64();
            let entry = manager
                .auto_resume()
                .snooze(sid, tid, snooze_ms)
                .map_err(anyhow::Error::msg)?;
            return Ok(serde_json::to_value(entry)?);
        }
        "autoResumeGet" => {
            let sid = string(&params, "sessionId")?;
            let tid = string(&params, "tabId")?;
            return Ok(serde_json::to_value(manager.auto_resume().get(sid, tid))?);
        }
        "autoResumeList" => {
            return Ok(serde_json::to_value(manager.auto_resume().list())?);
        }
        "refreshUsage" => return Ok(serde_json::to_value(manager.refresh_usage(params["manual"].as_bool().context("manual must be a boolean")?))?),
        "resetCodexUsage" => return Ok(serde_json::to_value(manager.reset_codex_usage()?)?),
        "activity" => return Ok(serde_json::to_value(crate::store::activity::summary()?)?),
        "flushCheckpoints" => { manager.flush_checkpoints(); return Ok(Value::Null); }
        "prewarmClaudeStandby" => {
            let cwd = string(&params, "cwd")?;
            let model = params["model"].as_str().map(str::to_owned);
            let permission_mode = params["permissionMode"].as_str().map(str::to_owned);
            let effort = params["effort"].as_str().map(str::to_owned);
            let account_key = params["accountKey"].as_str().map(str::to_owned);
            let (outcome, stats) =
                manager.prewarm_claude_standby(cwd, model, permission_mode, effort, account_key)?;
            return Ok(json!({ "outcome": outcome, "stats": stats }));
        }
        "cancelClaudePrewarm" => {
            let cwd = params["cwd"].as_str();
            let model = params["model"].as_str().map(str::to_owned);
            let permission_mode = params["permissionMode"].as_str().map(str::to_owned);
            let effort = params["effort"].as_str().map(str::to_owned);
            let account_key = params["accountKey"].as_str().map(str::to_owned);
            let cancelled =
                manager.cancel_claude_prewarm(cwd, model, permission_mode, effort, account_key);
            return Ok(json!(cancelled));
        }
        _ => {}
    }
    let by_person = params[BY_PERSON] == true;
    let session = string(&params, "sessionId")?;
    let tab = string(&params, "tabId")?;
    let value = match method {
        "previewResetChat" => {
            let end_seq = params["endSeq"].as_u64().context("endSeq is required")?;
            let boundary: crate::checkpoints::ResetBoundary = match params.get("boundary") {
                None | Some(Value::Null) => crate::checkpoints::ResetBoundary::AfterTurn,
                Some(v) => serde_json::from_value(v.clone()).context("invalid boundary")?,
            };
            serde_json::to_value(manager.preview_reset_chat(session, tab, end_seq, boundary)?)?
        }
        "resetChat" => {
            let boundary: crate::checkpoints::ResetBoundary = match params.get("boundary") {
                None | Some(Value::Null) => crate::checkpoints::ResetBoundary::AfterTurn,
                Some(v) => serde_json::from_value(v.clone()).context("invalid boundary")?,
            };
            serde_json::to_value(manager.reset_chat_with_boundary(
                session,
                tab,
                serde_json::from_value(params.get("endSeq").context("endSeq is required (null for Undo)")?.clone())?,
                boundary,
                params["resetFiles"].as_bool().context("resetFiles is required")?,
                params["confirm"].as_str(),
            )?)?
        }
        "saveTerminalSelection" => json!(save_terminal_selection(session, tab, string(&params, "text")?)?),
        "dumpTerminalOutput" => serde_json::to_value(manager.dump_terminal_output(
            session,
            tab,
            string(&params, "paneId")?,
            params["maxLines"].as_u64().map(|n| n as usize).unwrap_or(400),
        )?)?,
        "addDirectory" => serde_json::to_value(manager.add_tab_directory(session, tab, string(&params, "path")?)?)?,
        "removeDirectory" => serde_json::to_value(manager.remove_tab_directory(session, tab, string(&params, "path")?)?)?,
        "resumeConversation" => { manager.resume_conversation(session, tab, string(&params, "harness")?, string(&params, "providerSessionId")?)?; Value::Null }
        "switchAccount" => json!(manager.switch_account(session, tab, string(&params, "account")?)?),
        // The person is typing in the tab's composer: it is not switched to another account meanwhile (#981).
        "noteTyping" => { manager.note_typing(session, tab); Value::Null }
        // `opened`: only shown, which does not start an agent nobody is about to use.
        "ensureStarted" if params["opened"].as_bool() == Some(true) => { manager.start_on_open(session, tab)?; Value::Null }
        "restartWithApprovals" => json!(manager.restart_with_approvals(session, tab)?),
        "ensureStarted" => { manager.ensure_started(session, tab)?; Value::Null }
        "events" => serde_json::to_value(manager.load_events(session, tab)?)?,
        "eventsTail" => serde_json::to_value(manager.load_events_tail(
            session,
            tab,
            params["before"].as_u64(),
            params["limit"].as_u64().map(|n| n as usize),
            params["shown"].as_bool() == Some(true),
        )?)?,
        "eventsOpen" => serde_json::to_value(manager.history_downloads.open(session, tab, || {
            let events = manager.load_events(session, tab)?;
            Ok(if params["shown"].as_bool() == Some(true) { super::history::without_copies(events) } else { events })
        })?)?,
        "eventsChunk" => serde_json::to_value(manager.history_downloads.chunk(session, tab, string(&params, "token")?, params["offset"].as_u64().context("offset is required")?)?)?,
        "eventsClose" => { manager.history_downloads.close(session, tab, string(&params, "token")?)?; Value::Null }
        "status" => serde_json::to_value(manager.status_of(session, tab))?,
        "pane" => serde_json::to_value(manager.pane_of(session, tab))?,
        "queued" => serde_json::to_value(manager.queued(session, tab))?,
        "sendConfirmed" => serde_json::to_value(manager.send_confirmed(session, tab, string(&params, "text")?.into())?)?,
        "resendUnsent" => serde_json::to_value(manager.resend_unsent(session, tab, by_person)?)?,
        "resendMessage" => serde_json::to_value(manager.resend_message(session, tab, params["seq"].as_u64().context("seq is required")?, by_person)?)?,
        "submitWaiting" => json!(manager.submit_waiting(session, tab, params["seq"].as_u64().context("seq is required")?)?),
        "prepareContinuation" => serde_json::to_value(crate::continuation::prepare(session, tab, manager.tracked_transcript(session, tab), params["portable"].as_bool() == Some(true))?)?,
        "send" => {
            let images = serde_json::from_value(params.get("images").cloned().unwrap_or_else(|| json!([])))?;
            let files = serde_json::from_value(params.get("files").cloned().unwrap_or_else(|| json!([])))?;
            let request = serde_json::from_value(params["promptRequestId"].clone())?;
            let (text, pressed_at) = (string(&params, "text")?.to_string(), params["pressedAt"].as_i64());
            serde_json::to_value(if by_person {
                manager.send_from_person(session, tab, text, images, pressed_at, files, request)
            } else {
                manager.send_pressed_with_request(session, tab, text, images, pressed_at, files, request)
            }?)?
        }
        "sendPortfolioManager" => {
            let images = serde_json::from_value(params.get("images").cloned().unwrap_or_else(|| json!([])))?;
            let files = serde_json::from_value(params.get("files").cloned().unwrap_or_else(|| json!([])))?;
            let request = serde_json::from_value(params["promptRequestId"].clone())?;
            let (text, pressed_at) = (string(&params, "text")?.to_string(), params["pressedAt"].as_i64());
            serde_json::to_value(manager.send_for_portfolio_manager(
                session, tab, text, images, pressed_at, files, request, by_person,
            )?)?
        }
        "terminalViewReport" => { manager.note_terminal_view(session, tab, &serde_json::from_value(params["report"].clone())?)?; Value::Null }
        "incidentUi" => { manager.note_incident_ui(session, tab, &serde_json::from_value(params["report"].clone())?)?; Value::Null }
        "sendShown" => { manager.note_shown(session, tab, params["seq"].as_u64().context("seq is required")?, &serde_json::from_value(params["timings"].clone())?)?; Value::Null }
        "interrupt" => json!(manager.interrupt(session, tab)?),
        "stop" => { manager.stop(session, tab)?; Value::Null }
        "closeTab" => { manager.close_tab(session, tab)?; Value::Null }
        "heldQueue" => serde_json::to_value(manager.change_held_by(session, tab, serde_json::from_value(params["change"].clone())?, by_person)?)?,
        "sendQueuedNow" => { manager.send_queued_now(session, tab, params["seq"].as_u64().context("seq is required")?)?; Value::Null }
        "cancelQueued" => serde_json::to_value(manager.cancel_queued(session, tab, string(&params, "messageId")?)?)?,
        "permission" => {
            manager.respond_permission_with_secret(
                session,
                tab,
                string(&params, "requestId")?,
                string(&params, "optionId")?,
                params.get("message").and_then(|v| v.as_str()),
                params.get("secretHandleId").and_then(|v| v.as_str()),
            )?;
            Value::Null
        }
        "questions" => { manager.answer_questions(session, tab, string(&params, "requestId")?, serde_json::from_value(params["answers"].clone())?)?; Value::Null }
        "terminalPrompt" => {
            let choice = match &params["choice"] {
                Value::Null => None,
                choice => Some(choice.as_u64().context("choice must be an option's index")? as usize),
            };
            manager.answer_terminal_prompt(session, tab, string(&params, "promptId")?, choice)?;
            Value::Null
        }
        "model" => { manager.set_model(session, tab, string(&params, "model")?)?; Value::Null }
        "mode" => { manager.set_permission_mode(session, tab, string(&params, "mode")?)?; Value::Null }
        "cycleMode" => { manager.cycle_permission_mode(session, tab)?; Value::Null }
        "effort" => { manager.set_effort(session, tab, params["effort"].as_str())?; Value::Null }
        "fastMode" => { manager.set_fast_mode(session, tab, params["enabled"].as_bool().context("enabled must be a boolean")?)?; Value::Null }
        "dismissFastModeNotice" => { manager.dismiss_fast_mode_notice(session, tab)?; Value::Null }
        "setUnread" => { manager.set_tab_unread(session, tab, params["unread"].as_bool().context("unread must be a boolean")?)?; Value::Null }
        "markRead" => { manager.mark_read(session, tab)?; Value::Null }
        "handoff" => serde_json::to_value(manager.handoff(session, tab)?)?,
        "handoffFence" => {
            let op = string(&params, "op")?;
            let handoff_id = string(&params, "handoffId")?;
            match op {
                "tryFence" => {
                    let target_host_id = string(&params, "targetHostId")?;
                    let now_ms = params["nowMs"]
                        .as_u64()
                        .unwrap_or_else(crate::cloud_agents::now_ms);
                    // Serialize fence acquisition with per-tab send admission so no in-flight send can race past fencing.
                    let _admission = crate::issue_pipeline::admission::lock_for(session, tab);
                    manager.handoff_fences().try_fence(
                        session,
                        tab,
                        handoff_id,
                        target_host_id,
                        now_ms,
                    )?;
                    Value::Null
                }
                "markHandedOff" => {
                    manager.handoff_fences().mark_handed_off(session, tab, handoff_id)?;
                    Value::Null
                }
                "markIndeterminate" => {
                    manager.handoff_fences().mark_indeterminate(session, tab, handoff_id);
                    Value::Null
                }
                "unfence" => {
                    json!(manager.handoff_fences().unfence(session, tab, handoff_id))
                }
                _ => bail!("unsupported handoffFence operation"),
            }
        }
        "toTerminal" => {
            let ready = manager.codex_stdio_to_terminal_reported(session, tab, serde_json::from_value(params["transitionId"].clone())?)?;
            if params["deferUntilIdle"] == true { json!(ready) } else {
                // Protocol 1 callers decode success as (). Only callers that
                // explicitly opt in understand a deferred boolean response.
                anyhow::ensure!(ready, "Codex is still working. Wait or interrupt before opening Terminal view.");
                Value::Null
            }
        }
        _ => bail!("unsupported local session operation"),
    };
    Ok(value)
}

/// Runtime-owned 1Password secret handle operations. Raw secret bytes stay
/// strictly inside the runtime's [`crate::enterprise_secrets::ApprovedSecretHandleStore`]
/// and never cross local RPC.
fn handle_vault_rpc(manager: &SessionManager, method: &str, params: Value) -> Result<Value> {
    match method {
        "resolve" => {
            let parent_scopes: Option<Vec<String>> = match params.get("parentScopes") {
                None | Some(Value::Null) => None,
                Some(v) => Some(serde_json::from_value(v.clone())?),
            };
            let requested_scopes: Option<Vec<String>> = match params.get("requestedScopes") {
                None | Some(Value::Null) => None,
                Some(v) => Some(serde_json::from_value(v.clone())?),
            };
            let meta = manager.resolve_approved_secret_env(
                string(&params, "requestId")?,
                string(&params, "opUri")?,
                string(&params, "envVar")?,
                params.get("command").and_then(|v| v.as_str()).unwrap_or_default(),
                params.get("reason").and_then(|v| v.as_str()).unwrap_or_default(),
                parent_scopes.as_deref(),
                requested_scopes.as_deref(),
            )?;
            Ok(serde_json::to_value(meta)?)
        }
        "revoke" => {
            let revoked = manager.secret_handles().revoke_handle(string(&params, "handleId")?);
            Ok(json!(revoked))
        }
        "metadata" => {
            let meta = manager.secret_handles().metadata_for_handle(
                string(&params, "handleId")?,
                crate::enterprise_secrets::current_unix_ms(),
            );
            Ok(serde_json::to_value(meta)?)
        }
        "execute" => {
            let handle_id = string(&params, "handleId")?;
            let session_id = string(&params, "sessionId")?;
            let tab_id = params.get("tabId").and_then(|v| v.as_str());
            let program = string(&params, "program")?;
            let args: Vec<String> = match params.get("args") {
                None | Some(Value::Null) => Vec::new(),
                Some(v) => serde_json::from_value(v.clone())?,
            };
            let cwd = params
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(std::path::PathBuf::from);
            let exec = manager
                .secret_handles()
                .execute_with_handle_for_scope(
                    handle_id,
                    crate::enterprise_secrets::SecretExecScope {
                        session_id,
                        tab_id,
                    },
                    program,
                    &args,
                    cwd.as_deref(),
                    crate::enterprise_secrets::current_unix_ms(),
                )
                .map_err(|err| anyhow::anyhow!("{err}"))?;
            Ok(serde_json::to_value(exec)?)
        }
        "proxyList" => {
            let rules = crate::secret_proxy::list_rules().map_err(|err| anyhow::anyhow!("{err}"))?;
            Ok(serde_json::to_value(rules)?)
        }
        "proxySave" => {
            let input: crate::secret_proxy::ProxiedSecretInput =
                serde_json::from_value(params["input"].clone())?;
            let saved =
                crate::secret_proxy::save_rule(input).map_err(|err| anyhow::anyhow!("{err}"))?;
            Ok(serde_json::to_value(saved)?)
        }
        "proxyDelete" => {
            let deleted = crate::secret_proxy::delete_rule(string(&params, "id")?)
                .map_err(|err| anyhow::anyhow!("{err}"))?;
            Ok(json!(deleted))
        }
        _ => bail!("unsupported local secret operation"),
    }
}

/// Attachment writes use the same owner and admission lock as session deletion.
fn save_terminal_selection(session: &str, tab: &str, text: &str) -> Result<String> {
    uuid::Uuid::parse_str(session)?;
    if text.is_empty() || text.len() > 4 * 1024 * 1024 { bail!("Terminal selection must be between 1 byte and 4 MB."); }
    let _admission = crate::issue_pipeline::admission::lock();
    crate::issue_pipeline::admission::open(session, Some(tab))?;
    let entry = crate::store::index::get(session)?;
    if !entry.tabs.iter().any(|entry| entry.id == tab) { bail!("The destination agent tab is closed."); }
    let path = crate::store::attachments_dir(session)?.join(format!("terminal-{}.txt", uuid::Uuid::now_v7()));
    crate::store::write_atomic(&path, text.as_bytes())?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod selection_tests {
    use super::*;

    #[test]
    fn saves_private_session_text_and_refuses_invalid_destinations_and_oversize_output() {
        let _home = crate::store::temp_home();
        let id = uuid::Uuid::now_v7().to_string();
        let entry = serde_json::from_value(json!({
            "id": id, "projectPath": "/fixture", "cwd": "/fixture", "title": "selection",
            "created": "now", "modified": "now", "tabs": [{ "id": "agent", "harness": "claude", "created": "now", "modified": "now" }],
        })).unwrap();
        crate::store::index::save(&[entry]).unwrap();
        let text = "error: 漢字\n```\n".repeat(500);
        let path = std::path::PathBuf::from(save_terminal_selection(&id, "agent", &text).unwrap());
        assert!(path.starts_with(crate::store::attachments_dir(&id).unwrap()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(save_terminal_selection("../escape", "agent", "output").is_err());
        assert!(save_terminal_selection(&id, "closed", "output").is_err());
        assert!(save_terminal_selection(&id, "agent", "").is_err());
        assert!(save_terminal_selection(&id, "agent", &"x".repeat(4 * 1024 * 1024 + 1)).is_err());
        crate::store::index::save(&[]).unwrap();
        assert!(save_terminal_selection(&id, "agent", "output").is_err());
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn saves_terminal_scrollback_attachment_and_handles_empty_output() {
        let _home = crate::store::temp_home();
        let id = uuid::Uuid::now_v7().to_string();
        let entry: crate::store::index::SessionEntry = serde_json::from_value(json!({
            "id": id, "projectPath": "/fixture", "cwd": "/fixture", "title": "scrollback",
            "created": "now", "modified": "now", "tabs": [{ "id": "agent", "harness": "claude", "created": "now", "modified": "now" }],
        })).unwrap();
        crate::store::index::save(&[entry]).unwrap();

        let empty = crate::session::save_terminal_scrollback_file(&id, "agent", "   \n").unwrap();
        assert!(empty.empty);
        assert!(empty.path.is_none());

        let dump = crate::session::save_terminal_scrollback_file(&id, "agent", "line 1\nline 2\nline 3").unwrap();
        assert!(!dump.empty);
        assert_eq!(dump.line_count, 3);
        let path = std::path::PathBuf::from(dump.path.unwrap());
        assert!(path.starts_with(crate::store::attachments_dir(&id).unwrap()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "line 1\nline 2\nline 3");
    }
}
