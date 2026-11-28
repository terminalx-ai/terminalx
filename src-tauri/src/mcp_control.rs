//! Control API handlers for TerminalX's built-in MCP tools (`mcp.*`, PRO-229).
//!
//! Shares the running app's workspace/git, terminal scrollback, review comment,
//! browser, and user-question machinery so `raccoon mcp` does not reimplement
//! workspace state outside the authenticated control plane.

use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use crate::control::{ControlError, ControlService};
use crate::store::index;
use crate::store::review_comments::{self, Action};

const MAX_DIFF_BYTES: usize = 256 * 1024;
const MAX_TERMINAL_LINES: usize = 2000;
const DEFAULT_TERMINAL_LINES: usize = 100;
const QUESTION_TIMEOUT: Duration = Duration::from_secs(600);

fn caller_field<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get("caller")
        .and_then(|c| c.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn resolve_workspace_cwd(params: &Value) -> Result<(Option<index::SessionEntry>, PathBuf), ControlError> {
    if let Some(session_id) = caller_field(params, "session") {
        if let Ok(session) = index::get(session_id) {
            let cwd = PathBuf::from(&session.cwd);
            return Ok((Some(session), cwd));
        }
    }
    if let Some(cwd) = caller_field(params, "cwd") {
        return Ok((None, PathBuf::from(cwd)));
    }
    Err(ControlError::invalid(
        "Could not resolve a workspace directory for this MCP call. Run from a TerminalX session tab.",
    ))
}

fn validate_rel_path(raw: &str) -> Result<String, ControlError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains('\0') {
        return Err(ControlError::invalid("path must be a non-empty relative path."));
    }
    let p = Path::new(trimmed);
    if p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(ControlError::invalid("path must stay inside the workspace."));
    }
    Ok(trimmed.to_string())
}

fn parse_numstat(output: &str) -> Vec<Value> {
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\t');
            let added = parts.next()?.trim();
            let removed = parts.next()?.trim();
            let path = parts.next()?.trim();
            if path.is_empty() {
                return None;
            }
            Some(json!({
                "path": path,
                "added": added.parse::<u64>().ok(),
                "removed": removed.parse::<u64>().ok(),
                "binary": added == "-" || removed == "-",
            }))
        })
        .collect()
}

impl ControlService {
    pub(super) fn mcp_tool(&self, command: &str, params: Value, request_id: &str) -> Result<Value, ControlError> {
        match command {
            "mcp.workspace_diff" => self.mcp_workspace_diff(params),
            "mcp.terminal_output" => self.mcp_terminal_output(params),
            "mcp.diff_comments" => self.mcp_diff_comments(params),
            "mcp.update_progress" => self.mcp_update_progress(params),
            "mcp.open_browser_tab" => self.mcp_open_browser_tab(params, request_id),
            "mcp.ask_user_question" => self.mcp_ask_user_question(params),
            other => Err(ControlError::invalid(format!("Unknown MCP tool command {other}."))),
        }
    }

    fn mcp_workspace_diff(&self, params: Value) -> Result<Value, ControlError> {
        let (_session, cwd) = resolve_workspace_cwd(&params)?;
        if !crate::git::is_repo(&cwd) {
            return Err(ControlError::invalid(format!(
                "{} is not a git repository.",
                cwd.display()
            )));
        }
        let staged = params.get("staged").and_then(Value::as_bool).unwrap_or(false);
        let base = params
            .get("base")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('-'))
            .map(String::from);
        let path = match params
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(p) => Some(validate_rel_path(p)?),
            None => None,
        };

        let mut diff_args: Vec<&str> = vec!["diff", "--no-color"];
        let mut stat_args: Vec<&str> = vec!["diff", "--numstat"];
        if staged {
            diff_args.push("--cached");
            stat_args.push("--cached");
        }
        if let Some(ref base_ref) = base {
            diff_args.push(base_ref.as_str());
            stat_args.push(base_ref.as_str());
        }
        if let Some(ref rel) = path {
            diff_args.push("--");
            diff_args.push(rel.as_str());
            stat_args.push("--");
            stat_args.push(rel.as_str());
        }

        let numstat_raw = crate::git::run(&cwd, &stat_args).map_err(ControlError::internal)?;
        let files = parse_numstat(&numstat_raw);
        let raw_diff = crate::git::run(&cwd, &diff_args).map_err(ControlError::internal)?;
        let truncated = raw_diff.len() > MAX_DIFF_BYTES;
        let diff = if truncated {
            let mut end = MAX_DIFF_BYTES;
            while end > 0 && !raw_diff.is_char_boundary(end) {
                end -= 1;
            }
            raw_diff[..end].to_string()
        } else {
            raw_diff
        };

        Ok(json!({
            "cwd": cwd.to_string_lossy(),
            "staged": staged,
            "base": base,
            "path": path,
            "files": files,
            "fileCount": files.len(),
            "diff": diff,
            "truncated": truncated,
        }))
    }

    fn mcp_terminal_output(&self, params: Value) -> Result<Value, ControlError> {
        let session_id = caller_field(&params, "session");
        let tab_id = caller_field(&params, "tab");
        let requested_lines = params
            .get("lines")
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(1, MAX_TERMINAL_LINES))
            .unwrap_or(DEFAULT_TERMINAL_LINES);
        let requested_pane = params
            .get("pane_id")
            .or_else(|| params.get("paneId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let terminals = self.manager.terminals();
        let panes = terminals.panes();

        // Scope pane visibility to this session when called from an agent tab.
        let allowed_pane = |pane_id: &str| -> bool {
            let Some(sid) = session_id else {
                return true;
            };
            if crate::pty::shell_session(pane_id) == Some(sid) {
                return true;
            }
            if let Some(tid) = tab_id {
                if pane_id == format!("tab:{tid}") {
                    return true;
                }
            }
            if let Ok(session) = index::get(sid) {
                if session.tabs.iter().any(|t| pane_id == format!("tab:{}", t.id)) {
                    return true;
                }
            }
            false
        };

        let chosen = if let Some(pane_id) = requested_pane {
            if !allowed_pane(pane_id) {
                return Err(ControlError::new(
                    "forbidden",
                    format!("Terminal pane {pane_id} does not belong to this session."),
                    None::<String>,
                ));
            }
            pane_id.to_string()
        } else {
            // Prefer an active shell pane in this session, else the calling tab pane.
            panes
                .iter()
                .find(|p| p.running && session_id.is_some_and(|sid| crate::pty::shell_session(&p.id) == Some(sid)))
                .or_else(|| {
                    panes
                        .iter()
                        .find(|p| session_id.is_some_and(|sid| crate::pty::shell_session(&p.id) == Some(sid)))
                })
                .or_else(|| {
                    tab_id
                        .map(|tid| format!("tab:{tid}"))
                        .and_then(|wanted| panes.iter().find(|p| p.id == wanted))
                })
                .map(|p| p.id.clone())
                .ok_or_else(|| {
                    ControlError::not_found("No terminal pane is open in this session.")
                })?
        };

        let output = terminals
            .dump_scrollback(&chosen, requested_lines)
            .map_err(|err| ControlError::not_found(format!("Could not read pane {chosen}: {err}")))?;
        let line_count = if output.is_empty() { 0 } else { output.lines().count() };
        Ok(json!({
            "paneId": chosen,
            "lines": line_count,
            "maxLines": requested_lines,
            "output": output,
        }))
    }

    fn mcp_diff_comments(&self, params: Value) -> Result<Value, ControlError> {
        let (_session, cwd) = resolve_workspace_cwd(&params)?;
        let filter_path = params
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(validate_rel_path)
            .transpose()?;

        let workspace = review_comments::workspace_key(&cwd).map_err(ControlError::internal)?;
        let store = crate::store::root().map_err(ControlError::internal)?;
        let mut comments =
            review_comments::apply(&store, &workspace, Action::List).map_err(ControlError::internal)?;
        if let Some(ref wanted) = filter_path {
            comments.retain(|c| &c.path == wanted);
        }
        comments.sort_by(|a, b| {
            (&a.path, a.start_line, a.end_line, &a.id).cmp(&(&b.path, b.start_line, b.end_line, &b.id))
        });
        Ok(json!({
            "workspace": workspace,
            "path": filter_path,
            "count": comments.len(),
            "comments": comments,
        }))
    }

    fn mcp_update_progress(&self, params: Value) -> Result<Value, ControlError> {
        let title = params
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("title is required."))?
            .to_string();
        let step = params
            .get("step")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("step is required."))?
            .to_string();
        let step_index = params
            .get("step_index")
            .or_else(|| params.get("stepIndex"))
            .and_then(Value::as_u64)
            .filter(|n| *n >= 1)
            .ok_or_else(|| ControlError::invalid("step_index must be a positive integer."))?;
        let step_total = params
            .get("step_total")
            .or_else(|| params.get("stepTotal"))
            .and_then(Value::as_u64)
            .filter(|n| *n >= 1)
            .ok_or_else(|| ControlError::invalid("step_total must be a positive integer."))?;
        let project = params
            .get("project")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let status = match params.get("status").and_then(Value::as_str).map(str::trim) {
            Some("running" | "done" | "error") => params["status"].as_str().unwrap().to_string(),
            Some(other) => {
                return Err(ControlError::invalid(format!(
                    "Unsupported status {other}. Use running, done, or error."
                )));
            }
            None => {
                if step_index >= step_total {
                    "done".to_string()
                } else {
                    "running".to_string()
                }
            }
        };

        let payload = json!({
            "sessionId": caller_field(&params, "session"),
            "tabId": caller_field(&params, "tab"),
            "title": title,
            "project": project,
            "step": step,
            "stepIndex": step_index,
            "stepTotal": step_total,
            "status": status,
            "ok": true,
        });
        self.sink.emit("mcp_progress_updated", &payload);
        Ok(payload)
    }

    fn mcp_open_browser_tab(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let url = params
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("url is required."))?;
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(ControlError::invalid("url must start with http:// or https://."));
        }
        let browser_params = json!({
            "url": url,
            "callerSession": caller_field(&params, "session"),
            "callerCwd": caller_field(&params, "cwd"),
        });
        let mut result = self.execute_gated("browser.tab.create", browser_params, request_id)?;
        if let Some(title) = params
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(obj) = result.as_object_mut() {
                obj.entry("title".to_string()).or_insert_with(|| json!(title));
            }
        }
        Ok(result)
    }

    fn mcp_ask_user_question(&self, params: Value) -> Result<Value, ControlError> {
        let question = params
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("question is required."))?
            .to_string();
        let session_id = caller_field(&params, "session").ok_or_else(|| {
            ControlError::invalid("ask_user_question requires an active TerminalX session (RACCOON_SESSION_ID).")
        })?;
        let tab_id = caller_field(&params, "tab").ok_or_else(|| {
            ControlError::invalid("ask_user_question requires an active TerminalX tab (RACCOON_TAB_ID).")
        })?;
        let header = params
            .get("header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Question");
        let multi_select = params
            .get("multi_select")
            .or_else(|| params.get("multiSelect"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let options = params
            .get("options")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let structured_input = json!({
            "questions": [{
                "question": question,
                "header": header,
                "options": options,
                "multiSelect": multi_select,
            }]
        });
        let answers = self
            .manager
            .ask_mcp_question(session_id, tab_id, structured_input, QUESTION_TIMEOUT)
            .map_err(|err| ControlError::new("question_unanswered", format!("{err:#}"), None::<String>))?;
        let answer = answers.get(&question).cloned().or_else(|| answers.values().next().cloned());
        Ok(json!({
            "question": question,
            "header": header,
            "answer": answer,
            "answers": answers,
            "answered": true,
        }))
    }
}
