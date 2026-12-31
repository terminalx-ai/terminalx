//! Control API handlers for TerminalX's built-in MCP tools (`mcp.*`, PRO-229).
//!
//! Shares the running app's workspace/git, terminal scrollback, review comment,
//! browser, and user-question machinery so `raccoon mcp` does not reimplement
//! workspace state outside the authenticated control plane.

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::control::{ControlError, ControlService};
use crate::store::index;
use crate::store::review_comments::{self, Action};

/// Said to an agent that is in no swarm on this computer. It may still work for one: the worker of a swarm led from
/// another computer is known only there, and starting a swarm here would leave its own without an answer.
const NOT_IN_A_SWARM_HERE: &str = "This tab is in no swarm led from this computer. If your task came from a swarm on another computer, its messages reach you in this chat by themselves and your answer goes back: just answer here. Only to lead a swarm of your own, call manage_swarm(action='status').";

const MAX_DIFF_BYTES: usize = 256 * 1024;
const MAX_TERMINAL_LINES: usize = 2000;
const DEFAULT_TERMINAL_LINES: usize = 100;
use crate::mcp_server::QUESTION_TIMEOUT;

type ProjectMemoryScope = (String, Option<String>, Option<String>, Option<String>);

/// The `ask_user_question` tool result: `status` says how the question ended, and
/// `answered` is true only when the person chose an answer.
fn question_outcome_reply(
    question: &str,
    header: &str,
    outcome: crate::session::McpQuestionOutcome,
) -> Value {
    use crate::session::McpQuestionOutcome;
    let (status, answers) = match outcome {
        McpQuestionOutcome::Answered(answers) => ("answered", answers),
        McpQuestionOutcome::Skipped => ("skipped", Default::default()),
        McpQuestionOutcome::TimedOut => ("timed_out", Default::default()),
        McpQuestionOutcome::Cancelled => ("cancelled", Default::default()),
    };
    let answer = answers
        .get(question)
        .cloned()
        .or_else(|| answers.values().next().cloned());
    let mut reply = json!({
        "question": question,
        "header": header,
        "status": status,
        "answer": answer,
        "answers": answers,
        "answered": status == "answered",
    });
    // The card stays there to be answered (`Transcript.lateQuestion`), so silence is no answer and no permission.
    if status == "timed_out" {
        reply["note"] = json!("Nobody has answered yet, and that is not a yes. The question stays open in the chat, and an answer will come as a message. Go on only with what does not depend on it, or say what you wait for and end your turn.");
    }
    reply
}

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
            "mcp.manage_swarm" => self.mcp_manage_swarm(params),
            "mcp.post_message" => self.mcp_post_message(params),
            "mcp.read_board" => self.mcp_read_board(params),
            "mcp.swarm_wait" => self.mcp_swarm_wait(params),
            "mcp.browser_tabs" => self.mcp_browser_tabs(params, request_id),
            "mcp.browser_navigate" => self.mcp_browser_navigate(params, request_id),
            "mcp.browser_snapshot" => self.mcp_browser_snapshot(params, request_id),
            "mcp.browser_interact" => self.mcp_browser_interact(params, request_id),
            "mcp.browser_screenshot" => self.mcp_browser_screenshot(params, request_id),
            "mcp.browser_eval" => self.mcp_browser_eval(params, request_id),
            "mcp.browser_inspect" => self.mcp_browser_inspect(params, request_id),
            "mcp.simulator_list" => self.mcp_simulator_forward("simulator.list", params, request_id),
            "mcp.simulator_open" => self.mcp_simulator_forward("simulator.open", params, request_id),
            "mcp.simulator_shutdown" => self.mcp_simulator_forward("simulator.shutdown", params, request_id),
            "mcp.simulator_screenshot" => self.mcp_simulator_forward("simulator.screenshot", params, request_id),
            "mcp.simulator_interact" => self.mcp_simulator_interact(params, request_id),
            "mcp.simulator_app" => self.mcp_simulator_app(params, request_id),
            "mcp.memory_read" => self.mcp_memory_read(params),
            "mcp.memory_search" => self.mcp_memory_search(params),
            "mcp.memory_write" => self.mcp_memory_write(params),
            "mcp.memory_delete" => self.mcp_memory_delete(params),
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
        let page_id = result
            .get("browserPageId")
            .or_else(|| result.get("page"))
            .or_else(|| result.get("tab").and_then(|t| t.get("id")))
            .and_then(Value::as_str);
        self.sink.emit(
            "browser_ui_focus",
            &json!({
                "sessionId": caller_field(&params, "session"),
                "pageId": page_id,
                "url": url,
            }),
        );
        Ok(result)
    }

    fn browser_base_params(&self, params: &Value) -> serde_json::Map<String, Value> {
        let mut out = serde_json::Map::new();
        if let Some(s) = caller_field(params, "session") {
            out.insert("callerSession".into(), json!(s));
        }
        if let Some(c) = caller_field(params, "cwd") {
            out.insert("callerCwd".into(), json!(c));
        }
        if let Some(p) = params.get("page").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            out.insert("page".into(), json!(p));
        }
        out
    }

    fn mcp_browser_tabs(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let action = params.get("action").and_then(Value::as_str).unwrap_or("");
        let mut out = self.browser_base_params(&params);
        if let Some(idx) = params.get("index").and_then(Value::as_u64) {
            out.insert("index".into(), json!(idx));
        }
        if let Some(focus) = params.get("focus").and_then(Value::as_bool) {
            out.insert("focus".into(), json!(focus));
        }
        let cmd = match action {
            "list" => "browser.tab.list",
            "current" => "browser.tab.current",
            "switch" => "browser.tab.switch",
            "close" => "browser.tab.close",
            other => return Err(ControlError::invalid(format!("Unknown browser_tabs action '{other}'."))),
        };
        self.execute_gated(cmd, Value::Object(out), request_id)
    }

    fn mcp_browser_navigate(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let action = params.get("action").and_then(Value::as_str).unwrap_or("");
        let mut out = self.browser_base_params(&params);
        let cmd = match action {
            "goto" => {
                let url = params.get("url").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                    .ok_or_else(|| ControlError::invalid("url is required for browser_navigate goto."))?;
                out.insert("url".into(), json!(url));
                // Auto-create a tab if none exists yet in this workspace.
                let res = self.execute_gated("browser.goto", Value::Object(out.clone()), request_id);
                let final_res = match res {
                    Err(ref e) if e.code == "browser_no_tab" => {
                        self.execute_gated("browser.tab.create", Value::Object(out), request_id)?
                    }
                    other => other?,
                };
                let page_id = final_res
                    .get("browserPageId")
                    .or_else(|| final_res.get("page"))
                    .or_else(|| final_res.get("tab").and_then(|t| t.get("id")))
                    .and_then(Value::as_str);
                self.sink.emit(
                    "browser_ui_focus",
                    &json!({
                        "sessionId": caller_field(&params, "session"),
                        "pageId": page_id,
                        "url": url,
                    }),
                );
                return Ok(final_res);
            }
            "back" => "browser.back",
            "forward" => "browser.forward",
            "reload" => "browser.reload",
            other => return Err(ControlError::invalid(format!("Unknown browser_navigate action '{other}'."))),
        };
        self.execute_gated(cmd, Value::Object(out), request_id)
    }

    fn mcp_browser_snapshot(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let mut out = self.browser_base_params(&params);
        for key in ["interactive", "compact"] {
            if let Some(b) = params.get(key).and_then(Value::as_bool) {
                out.insert(key.into(), json!(b));
            }
        }
        if let Some(d) = params.get("depth").and_then(Value::as_u64) {
            out.insert("depth".into(), json!(d.to_string()));
        }
        if let Some(sel) = params.get("selector").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            out.insert("selector".into(), json!(sel));
        }
        self.execute_gated("browser.snapshot", Value::Object(out), request_id)
    }

    fn mcp_browser_interact(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let action = params.get("action").and_then(Value::as_str).unwrap_or("");
        let mut out = self.browser_base_params(&params);
        for key in ["element", "value", "text", "key", "direction", "from", "to", "selector", "url"] {
            if let Some(v) = params.get(key).and_then(Value::as_str) {
                out.insert(key.into(), json!(v));
            }
        }
        for key in ["amount", "ms", "timeout"] {
            if let Some(n) = params.get(key).and_then(Value::as_i64) {
                out.insert(key.into(), json!(n.to_string()));
            }
        }
        if action == "type" && !out.contains_key("input") {
            if let Some(t) = out.get("text").cloned() {
                out.insert("input".into(), t);
            }
        }
        let cmd = match action {
            "click" => "browser.click",
            "dblclick" => "browser.dblclick",
            "hover" => "browser.hover",
            "focus" => "browser.focus",
            "fill" => "browser.fill",
            "type" => "browser.type",
            "select" => "browser.select",
            "clear" => "browser.clear",
            "keypress" => "browser.keypress",
            "scroll" => "browser.scroll",
            "drag" => "browser.drag",
            "wait" => "browser.wait",
            other => return Err(ControlError::invalid(format!("Unknown browser_interact action '{other}'."))),
        };
        self.execute_gated(cmd, Value::Object(out), request_id)
    }

    fn mcp_browser_screenshot(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let mut out = self.browser_base_params(&params);
        let full = params.get("full").and_then(Value::as_bool).unwrap_or(false);
        if full {
            out.insert("full".into(), json!(true));
        }
        if let Some(annotate) = params.get("annotate").and_then(Value::as_bool) {
            out.insert("annotate".into(), json!(annotate));
        }
        for key in ["format", "path"] {
            if let Some(v) = params.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                out.insert(key.into(), json!(v));
            }
        }
        let cmd = if full { "browser.full-screenshot" } else { "browser.screenshot" };
        self.execute_gated(cmd, Value::Object(out), request_id)
    }

    fn mcp_browser_eval(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let expr = params
            .get("expression")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ControlError::invalid("expression is required."))?;
        let mut out = self.browser_base_params(&params);
        out.insert("expression".into(), json!(expr));
        self.execute_gated("browser.eval", Value::Object(out), request_id)
    }

    fn mcp_browser_inspect(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let kind = params.get("kind").and_then(Value::as_str).unwrap_or("");
        let mut out = self.browser_base_params(&params);
        for key in ["what", "element", "name", "filter", "key"] {
            if let Some(v) = params.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                out.insert(key.into(), json!(v));
            }
        }
        if let Some(limit) = params.get("limit").and_then(Value::as_u64) {
            out.insert("limit".into(), json!(limit.to_string()));
        }
        if let Some(clear) = params.get("clear").and_then(Value::as_bool) {
            out.insert("clear".into(), json!(clear));
        }
        let cmd = match kind {
            "console" => "browser.console",
            "network" => "browser.network",
            "get" => "browser.get",
            "cookies" => "browser.cookie.get",
            "local_storage" => "browser.storage.local.get",
            "session_storage" => "browser.storage.session.get",
            other => return Err(ControlError::invalid(format!("Unknown browser_inspect kind '{other}'."))),
        };
        self.execute_gated(cmd, Value::Object(out), request_id)
    }

    fn mcp_simulator_forward(&self, command: &str, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let mut map = match params {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        map.remove("caller");
        self.execute_gated(command, Value::Object(map), request_id)
    }

    fn mcp_simulator_interact(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let action = params.get("action").and_then(Value::as_str).unwrap_or("").to_string();
        let mut map = match params {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        map.remove("caller");
        map.remove("action");
        if let Some(dur) = map.remove("duration_ms") {
            map.insert("durationMs".into(), dur);
        }
        let cmd = match action.as_str() {
            "tap" => "simulator.tap",
            "swipe" => "simulator.swipe",
            "type" => "simulator.type",
            "button" => "simulator.button",
            "rotate" => "simulator.rotate",
            other => return Err(ControlError::invalid(format!("Unknown simulator_interact action '{other}'."))),
        };
        self.execute_gated(cmd, Value::Object(map), request_id)
    }

    fn mcp_simulator_app(&self, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let action = params.get("action").and_then(Value::as_str).unwrap_or("").to_string();
        let mut map = match params {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        map.remove("caller");
        map.remove("action");
        let cmd = match action.as_str() {
            "open_url" => "simulator.open_url",
            "install" => "simulator.install",
            "launch" => "simulator.launch",
            "terminate" => "simulator.terminate",
            "appearance" => "simulator.appearance",
            "logs" => "simulator.logs",
            other => return Err(ControlError::invalid(format!("Unknown simulator_app action '{other}'."))),
        };
        self.execute_gated(cmd, Value::Object(map), request_id)
    }

    fn resolve_project_memory_scope(
        &self,
        params: &Value,
    ) -> Result<ProjectMemoryScope, ControlError> {
        let (session, cwd) = if let Some(cap) = crate::hooks::caller_capability() {
            let entry = index::get(&cap.session_id)
                .map_err(|e| ControlError::invalid(format!("Session not found: {e}")))?;
            let cwd = PathBuf::from(&entry.cwd);
            (Some(entry), cwd)
        } else {
            resolve_workspace_cwd(params)?
        };
        if let Some(entry) = session {
            let cap_tab = crate::hooks::caller_capability().map(|c| c.tab_id);
            let tab_id = cap_tab.as_deref().or_else(|| caller_field(params, "tab"));
            let tab = tab_id.and_then(|id| entry.tab(id)).or_else(|| entry.tabs.first());
            let author_agent = tab.map(|t| t.harness.clone());
            let author_model = tab
                .map(|t| t.model.trim())
                .filter(|m| !m.is_empty() && *m != "default")
                .map(str::to_string);
            let project = if !entry.project_path.trim().is_empty() {
                entry.project_path.clone()
            } else {
                entry.cwd.clone()
            };
            return Ok((project, author_agent, author_model, Some(entry.id)));
        }
        Ok((cwd.to_string_lossy().into_owned(), None, None, None))
    }

    fn mcp_memory_read(&self, params: Value) -> Result<Value, ControlError> {
        let (project_path, _, _, _) = self.resolve_project_memory_scope(&params)?;
        let topic = params.get("topic").and_then(Value::as_str);
        let tag = params.get("tag").and_then(Value::as_str);
        let pinned_only = params
            .get("pinned_only")
            .or_else(|| params.get("pinnedOnly"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .map(|n| usize::try_from(n).unwrap_or(200).clamp(1, 200));
        let view = crate::project_memory::list(&project_path, topic, tag, pinned_only, limit)
            .map_err(|e| ControlError::internal(format!("{e:#}")))?;
        serde_json::to_value(view).map_err(|e| ControlError::internal(e.to_string()))
    }

    fn mcp_memory_search(&self, params: Value) -> Result<Value, ControlError> {
        let (project_path, _, _, _) = self.resolve_project_memory_scope(&params)?;
        let query = params
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("query is required."))?;
        let topic = params.get("topic").and_then(Value::as_str);
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .map(|n| usize::try_from(n).unwrap_or(50).clamp(1, 100));
        let view = crate::project_memory::search(&project_path, query, topic, limit)
            .map_err(|e| ControlError::internal(format!("{e:#}")))?;
        serde_json::to_value(view).map_err(|e| ControlError::internal(e.to_string()))
    }

    fn mcp_memory_write(&self, params: Value) -> Result<Value, ControlError> {
        let (project_path, author_agent, author_model, session_id) =
            self.resolve_project_memory_scope(&params)?;
        let title = params
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("title is required."))?
            .to_string();
        let content = params
            .get("content")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("content is required."))?
            .to_string();
        let tags = params
            .get("tags")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let input = crate::project_memory::UpsertMemoryInput {
            id: params.get("id").and_then(Value::as_str).map(str::to_string),
            topic: params.get("topic").and_then(Value::as_str).map(str::to_string),
            title,
            content,
            tags,
            pinned: params.get("pinned").and_then(Value::as_bool),
            author_agent,
            author_model,
            session_id,
        };
        let saved = crate::project_memory::upsert(&project_path, input)
            .map_err(|e| ControlError::invalid(format!("{e:#}")))?;
        self.sink.emit(
            crate::project_memory::EVENT_UPDATED,
            &json!({ "projectPath": project_path }),
        );
        Ok(json!({ "saved": true, "entry": saved }))
    }

    fn mcp_memory_delete(&self, params: Value) -> Result<Value, ControlError> {
        let (project_path, _, _, _) = self.resolve_project_memory_scope(&params)?;
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("id is required."))?;
        let deleted = crate::project_memory::delete(&project_path, id)
            .map_err(|e| ControlError::internal(format!("{e:#}")))?;
        if deleted {
            self.sink.emit(
                crate::project_memory::EVENT_UPDATED,
                &json!({ "projectPath": project_path }),
            );
        }
        Ok(json!({ "deleted": deleted, "id": id }))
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
            .map(|raw| normalize_question_options(raw.as_slice()))
            .unwrap_or_default();

        let structured_input = json!({
            "questions": [{
                "question": question,
                "header": header,
                "options": options,
                "multiSelect": multi_select,
            }]
        });
        let outcome = self
            .manager
            .ask_mcp_question(session_id, tab_id, structured_input, QUESTION_TIMEOUT)
            .map_err(|err| ControlError::new("question_unanswered", format!("{err:#}"), None::<String>))?;
        Ok(question_outcome_reply(&question, header, outcome))
    }

    fn verified_swarm_caller(params: &Value) -> Result<(&str, &str), ControlError> {
        let session = params
            .get("verifiedCaller")
            .and_then(|c| c.get("session"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let tab = params
            .get("verifiedCaller")
            .and_then(|c| c.get("tab"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        session.zip(tab).ok_or_else(|| {
            ControlError::new(
                "unauthorized",
                "Swarm MCP tools require an authenticated TerminalX tab capability token.",
                Some("Invoke swarm tools from inside an agent tab started by TerminalX.".into()),
            )
        })
    }

    /// Optional `(include_briefs, include_killed)` flags for swarm rosters (both default off).
    fn roster_flags(params: &Value) -> (bool, bool) {
        let flag = |snake: &str, camel: &str| {
            params
                .get(snake)
                .or_else(|| params.get(camel))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        };
        (flag("include_briefs", "includeBriefs"), flag("include_killed", "includeKilled"))
    }

    fn mcp_manage_swarm(&self, params: Value) -> Result<Value, ControlError> {
        let (session_id, tab_id) = Self::verified_swarm_caller(&params)?;
        let action = params
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ControlError::invalid("action is required (status, add, kill, publish_overview, title, or model)."))?;

        let host = self.manager.swarm_host();
        let mgr = host.manager();

        let (swarm_id, member_name) = match mgr.lookup_member_by_tab(session_id, tab_id) {
            Some(found) => found,
            None => {
                let title = params.get("title").and_then(Value::as_str);
                let goal = params.get("goal").and_then(Value::as_str);
                let root_dir = params
                    .get("root_dir")
                    .or_else(|| params.get("rootDir"))
                    .and_then(Value::as_str);
                let (snap, name) = host
                    .ensure_coordinator_with_root(session_id, tab_id, title, goal, root_dir)
                    .map_err(|err| {
                        if root_dir.is_some() {
                            ControlError::invalid(format!("{err:#}"))
                        } else {
                            ControlError::internal(err)
                        }
                    })?;
                (snap.swarm_id, name)
            }
        };
        let url = crate::swarm_host::swarm_url(&swarm_id);

        match action {
            "status" => {
                let snap = mgr.get_swarm_team(&swarm_id).map_err(|err| {
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&format!("manage_swarm(status): {err:#}")));
                    ControlError::internal(err)
                })?;
                let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                let head = snap.messages.last().map_or(0, |m| m.seq);
                // Briefs and killed members are opt-in: together they made each call huge.
                let (include_briefs, include_killed) = Self::roster_flags(&params);
                let roster: Vec<crate::swarm_board::SwarmMember> = snap
                    .workers
                    .into_iter()
                    .filter(|m| include_killed || m.is_live())
                    .map(|mut m| {
                        if !include_briefs {
                            m.brief = None;
                        }
                        m
                    })
                    .collect();
                Ok(json!({
                    "swarmId": swarm_id,
                    "rootDir": snap.root_dir,
                    "member": member_name,
                    "role": if member_name == "coordinator" { "coordinator" } else { "worker" },
                    "head": head,
                    "roster": roster,
                    "overview": snap.overview,
                    "hostStats": snap.host_stats,
                    "swarmUrl": url,
                }))
            }
            "add" => {
                if member_name != "coordinator" {
                    let msg = format!("Only @coordinator may add workers (caller is @{member_name}).");
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                    return Err(ControlError::new("forbidden", msg, None::<String>));
                }
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some("manage_swarm(add): missing name"));
                        ControlError::invalid("name is required for manage_swarm(action='add').")
                    })?
                    .to_string();
                let brief = params
                    .get("brief")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some("manage_swarm(add): missing brief"));
                        ControlError::invalid("brief is required for manage_swarm(action='add').")
                    })?
                    .to_string();
                let ws_raw = params
                    .get("workspace")
                    .or_else(|| params.get("workspace_mode"))
                    .or_else(|| params.get("workspaceMode"))
                    .and_then(Value::as_str);
                let workspace_mode = match ws_raw {
                    Some(raw) => Some(crate::swarm_host::parse_workspace_mode(Some(raw)).map_err(|err| {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        ControlError::invalid(msg)
                    })?),
                    None => None,
                };
                let base_role = params.get("role").and_then(Value::as_str).map(str::to_owned);
                let base_agent = match params
                    .get("agent")
                    .or_else(|| params.get("harness"))
                    .and_then(Value::as_str)
                {
                    Some(raw) => crate::swarm_board::normalize_swarm_agent(raw).map_err(|err| {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        ControlError::invalid(msg)
                    })?,
                    None => None,
                };
                let base_model = params.get("model").and_then(Value::as_str).map(str::to_owned);
                let base_effort = match params
                    .get("effort")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(raw) => Some(crate::swarm_board::normalize_swarm_effort(raw).map_err(|err| {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        ControlError::invalid(msg)
                    })?),
                    None => None,
                };
                let base_machine_target = match params
                    .get("machine")
                    .or_else(|| params.get("machine_target"))
                    .or_else(|| params.get("machineTarget"))
                {
                    Some(val) if !val.is_null() => Some(
                        crate::swarm_board::parse_machine_target_value(val).map_err(|err| {
                            let msg = format!("{err:#}");
                            let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                            ControlError::invalid(msg)
                        })?,
                    ),
                    _ => None,
                };
                let base_project = params
                    .get("project")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let base_owned_slice = params
                    .get("owned_slice")
                    .or_else(|| params.get("ownedSlice"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let base_thread_id = params
                    .get("thread_id")
                    .or_else(|| params.get("threadId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let base_cwd = params.get("cwd").and_then(Value::as_str).map(str::to_owned);
                let base_ref = params
                    .get("base")
                    .or_else(|| params.get("base_ref"))
                    .or_else(|| params.get("baseRef"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);

                let n_raw = params.get("n").filter(|v| !v.is_null());
                let tasks_raw = params.get("tasks").filter(|v| !v.is_null());
                if n_raw.is_some() && tasks_raw.is_some() {
                    let msg = "Specify either 'n' or 'tasks' for manage_swarm(action='add'), not both (mutually exclusive).";
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(msg));
                    return Err(ControlError::invalid(msg));
                }

                let sharded_inputs = if let Some(n_val) = n_raw {
                    let count = n_val
                        .as_u64()
                        .filter(|&k| k >= 1 && k <= u64::from(crate::store::settings::MAX_SWARM_MAX_MEMBERS))
                        .ok_or_else(|| {
                            let msg = format!(
                                "n must be an integer between 1 and {}.",
                                crate::store::settings::MAX_SWARM_MAX_MEMBERS
                            );
                            let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                            ControlError::invalid(msg)
                        })?;
                    Some(
                        (1..=count)
                            .map(|idx| crate::swarm_host::SpawnWorkerInput {
                                name: format!("{name}-{idx}"),
                                role: base_role.clone(),
                                agent: base_agent.clone(),
                                model: base_model.clone(),
                                effort: base_effort.clone(),
                                workspace_mode,
                                brief: brief.clone(),
                                machine_target: base_machine_target.clone(),
                                project: base_project.clone(),
                                owned_slice: base_owned_slice.clone(),
                                thread_id: base_thread_id.clone(),
                                cwd: base_cwd.clone(),
                                base_ref: base_ref.clone(),
                                ..Default::default()
                            })
                            .collect::<Vec<_>>(),
                    )
                } else if let Some(tasks_val) = tasks_raw {
                    let arr = tasks_val.as_array().ok_or_else(|| {
                        let msg = "tasks must be a non-empty array of strings.";
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(msg));
                        ControlError::invalid(msg)
                    })?;
                    if arr.is_empty() || arr.len() > crate::store::settings::MAX_SWARM_MAX_MEMBERS as usize {
                        let msg = format!(
                            "tasks must contain between 1 and {} items.",
                            crate::store::settings::MAX_SWARM_MAX_MEMBERS
                        );
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        return Err(ControlError::invalid(msg));
                    }
                    let mut slices = Vec::with_capacity(arr.len());
                    for item in arr {
                        let slice = item
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                let msg = "every entry in tasks must be a non-empty string.";
                                let _ = mgr.record_host_tool_event(&swarm_id, true, Some(msg));
                                ControlError::invalid(msg)
                            })?;
                        slices.push(slice.to_string());
                    }
                    let total = slices.len();
                    Some(
                        slices
                            .into_iter()
                            .enumerate()
                            .map(|(idx, slice)| {
                                let combined_slice = match &base_owned_slice {
                                    Some(base) => format!("{base}: {slice}"),
                                    None => slice.clone(),
                                };
                                crate::swarm_host::SpawnWorkerInput {
                                    name: format!("{name}-{}", idx + 1),
                                    role: base_role.clone(),
                                    agent: base_agent.clone(),
                                    model: base_model.clone(),
                                    effort: base_effort.clone(),
                                    workspace_mode,
                                    brief: format!("{brief}\n\nAssigned target slice ({} of {total}): {slice}", idx + 1),
                                    machine_target: base_machine_target.clone(),
                                    project: base_project.clone(),
                                    owned_slice: Some(combined_slice),
                                    thread_id: base_thread_id.clone(),
                                    cwd: base_cwd.clone(),
                                    base_ref: base_ref.clone(),
                                    ..Default::default()
                                }
                            })
                            .collect::<Vec<_>>(),
                    )
                } else {
                    None
                };

                if let Some(inputs) = sharded_inputs {
                    return match host.spawn_sharded_workers(&swarm_id, inputs) {
                        Ok(members) => {
                            let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                            Ok(json!({
                                "swarmId": swarm_id,
                                "members": members,
                                "swarmUrl": url,
                            }))
                        }
                        Err(err) => {
                            let msg = format!("{err:#}");
                            let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                            Err(ControlError::invalid(msg))
                        }
                    };
                }

                let input = crate::swarm_host::SpawnWorkerInput {
                    name,
                    role: base_role,
                    agent: base_agent,
                    model: base_model,
                    effort: base_effort,
                    workspace_mode,
                    brief,
                    machine_target: base_machine_target,
                    project: base_project,
                    owned_slice: base_owned_slice,
                    thread_id: base_thread_id,
                    max_members: None,
                    session_id: None,
                    tab_id: None,
                    cwd: base_cwd,
                    base_ref,
                };
                match host.spawn_worker(&swarm_id, input) {
                    Ok(member) => {
                        let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                        Ok(json!({
                            "swarmId": swarm_id,
                            "member": member,
                            "swarmUrl": url,
                        }))
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        Err(ControlError::invalid(msg))
                    }
                }
            }
            "kill" => {
                if member_name != "coordinator" {
                    let msg = format!("Only @coordinator may kill workers (caller is @{member_name}).");
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                    return Err(ControlError::new("forbidden", msg, None::<String>));
                }
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some("manage_swarm(kill): missing name"));
                        ControlError::invalid("name is required for manage_swarm(action='kill').")
                    })?;
                if crate::swarm_board::normalize_handle(name) == "coordinator" {
                    let msg = "Cannot kill @coordinator.";
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(msg));
                    return Err(ControlError::invalid(msg));
                }
                match host.kill_worker_reported(&swarm_id, name) {
                    Ok(killed) => {
                        let kept = killed.kept_worktree.as_ref().map(|path| match killed.kept_because {
                            Some(why) => format!("@{} was stopped. Its worktree was kept, because {why}: {path}", killed.member.name),
                            None => format!("@{} may still be running, so its worktree was kept: {path}", killed.member.name),
                        });
                        let kept = kept.or_else(|| {
                            killed.still_running.as_ref().filter(|_| !killed.member.machine_target.kind.is_local()).map(|why| {
                                let name = &killed.member.name;
                                if killed.member.stop_pending {
                                    format!("@{name} was taken off the swarm, but its agent may still be running on its device ({why}). It is stopped when that device connects again. If the device will not come back, kill @{name} again to forget it and free its name.")
                                } else {
                                    format!("@{name} is forgotten and its name is free, but its agent may still be running on its device ({why}). TerminalX will not stop it any more: stop it on that device.")
                                }
                            })
                        });
                        // Work that is kept is no failure.
                        let failed = kept.as_deref().filter(|_| killed.kept_because.is_none());
                        let _ = mgr.record_host_tool_event(&swarm_id, failed.is_some(), failed);
                        let mut answer = json!({
                            "swarmId": swarm_id,
                            "member": killed.member,
                            "swarmUrl": url,
                        });
                        if let Some(path) = killed.kept_worktree {
                            answer["keptWorktree"] = json!(path);
                        }
                        if let Some(note) = kept {
                            answer["note"] = json!(note);
                        }
                        Ok(answer)
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        Err(ControlError::invalid(msg))
                    }
                }
            }
            "publish_overview" => {
                if member_name != "coordinator" {
                    let msg = format!("Only @coordinator may publish an overview (caller is @{member_name}).");
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                    return Err(ControlError::new("forbidden", msg, None::<String>));
                }
                let raw_overview = params.get("overview").cloned().ok_or_else(|| {
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some("manage_swarm(publish_overview): missing overview"));
                    ControlError::invalid("overview object is required for manage_swarm(action='publish_overview').")
                })?;
                let input = crate::swarm_board::parse_overview_input(raw_overview).map_err(|err| {
                    let msg = format!("{err:#}");
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                    ControlError::invalid(msg)
                })?;
                match mgr.publish_overview(&swarm_id, input) {
                    Ok(overview) => {
                        let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                        Ok(json!({
                            "swarmId": swarm_id,
                            "overview": overview,
                            "swarmUrl": url,
                        }))
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        Err(ControlError::invalid(msg))
                    }
                }
            }
            "title" => {
                if member_name != "coordinator" {
                    let msg = format!("Only @coordinator may rename the swarm (caller is @{member_name}).");
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                    return Err(ControlError::new("forbidden", msg, None::<String>));
                }
                let next_title = params
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some("manage_swarm(title): missing title"));
                        ControlError::invalid("title is required for manage_swarm(action='title').")
                    })?;
                match mgr.set_title(&swarm_id, next_title) {
                    Ok(plan) => {
                        let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                        Ok(json!({
                            "swarmId": swarm_id,
                            "title": plan.title,
                            "swarmUrl": url,
                        }))
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        Err(ControlError::invalid(msg))
                    }
                }
            }
            "model" => {
                let target_name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .map(crate::swarm_board::normalize_handle)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| member_name.clone());
                if member_name != "coordinator" && target_name != member_name {
                    let msg = format!("Only @coordinator may switch another member's model (caller is @{member_name}, target is @{target_name}).");
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                    return Err(ControlError::new("forbidden", msg, None::<String>));
                }
                let next_model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let next_agent = match params
                    .get("agent")
                    .or_else(|| params.get("harness"))
                    .and_then(Value::as_str)
                {
                    Some(raw) => crate::swarm_board::normalize_swarm_agent(raw).map_err(|err| {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        ControlError::invalid(msg)
                    })?,
                    None => None,
                };
                let next_effort = match params
                    .get("effort")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(raw) => Some(crate::swarm_board::normalize_swarm_effort(raw).map_err(|err| {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        ControlError::invalid(msg)
                    })?),
                    None => None,
                };
                if target_name == "coordinator"
                    && next_model.is_none()
                    && next_agent.is_none()
                    && next_effort.is_none()
                {
                    let msg = "model, agent, or effort is required when switching @coordinator.";
                    let _ = mgr.record_host_tool_event(&swarm_id, true, Some(msg));
                    return Err(ControlError::invalid(msg));
                }
                match host.switch_model(&swarm_id, &target_name, next_model, next_agent, next_effort) {
                    Ok(member) => {
                        let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                        Ok(json!({
                            "swarmId": swarm_id,
                            "member": member,
                            "swarmUrl": url,
                        }))
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                        Err(ControlError::invalid(msg))
                    }
                }
            }
            other => {
                let msg = format!("Unsupported manage_swarm action '{other}'. Use status, add, kill, publish_overview, title, or model.");
                let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                Err(ControlError::invalid(msg))
            }
        }
    }

    fn mcp_post_message(&self, params: Value) -> Result<Value, ControlError> {
        let (session_id, tab_id) = Self::verified_swarm_caller(&params)?;
        let host = self.manager.swarm_host();
        let mgr = host.manager();
        let (swarm_id, member_name) = mgr
            .lookup_member_by_tab(session_id, tab_id)
            .ok_or_else(|| {
                ControlError::not_found(NOT_IN_A_SWARM_HERE)
            })?;
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                let _ = mgr.record_host_tool_event(&swarm_id, true, Some("post_message: text is required"));
                ControlError::invalid("text is required.")
            })?
            .to_string();
        let tags: Vec<String> = params
            .get("tags")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let opts = crate::swarm_board::PostMessageOptions {
            thread_id: params
                .get("thread_id")
                .or_else(|| params.get("threadId"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            reply_to_seq: params
                .get("reply_to_seq")
                .or_else(|| params.get("replyToSeq"))
                .and_then(Value::as_u64),
            tags,
            channel: params.get("channel").and_then(Value::as_str).map(str::to_owned),
            is_control: false,
        };

        // Author is strictly assigned by the host from the verified tab binding.
        match host.post_message_and_pump(&swarm_id, &member_name, text, opts) {
            Ok(message) => {
                let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                Ok(json!({
                    "swarmId": swarm_id,
                    "seq": message.seq,
                    "message": message,
                    "swarmUrl": crate::swarm_host::swarm_url(&swarm_id),
                }))
            }
            Err(err) => {
                let msg = format!("{err:#}");
                let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                Err(ControlError::invalid(msg))
            }
        }
    }

    fn mcp_read_board(&self, params: Value) -> Result<Value, ControlError> {
        let (session_id, tab_id) = Self::verified_swarm_caller(&params)?;
        let host = self.manager.swarm_host();
        let mgr = host.manager();
        let (swarm_id, member_name) = mgr
            .lookup_member_by_tab(session_id, tab_id)
            .ok_or_else(|| {
                ControlError::not_found(NOT_IN_A_SWARM_HERE)
            })?;
        let since = params.get("since").and_then(Value::as_u64);
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(crate::swarm_board::SWARM_WAIT_CATCH_UP_LIMIT, |n| (n as usize).clamp(1, 500));
        let (include_briefs, include_killed) = Self::roster_flags(&params);
        // Only what is handed over counts as read; the rest wakes it again. So it begins at the first one not read,
        // also when the agent names a later place: it may take the head it was told for what it has read.
        let mark = mgr.get_swarm_team(&swarm_id).ok()
            .and_then(|snap| snap.workers.into_iter().find(|m| m.name == member_name))
            .map_or(0, |m| m.last_read_seq);
        let asked = since.filter(|since| *since > 0);
        let read = mgr.read_for_member_keeping_rest(&swarm_id, &member_name, asked.map_or(mark, |since| since.min(mark)), limit)
            // With no place named and nothing left to read, the newest.
            .and_then(|read| if asked.is_none() && read.messages.is_empty() { mgr.newest_for_member(&swarm_id, &member_name, limit) } else { Ok(read) })
            // From an old place one answer may end before what is new. That comes first; asked again, it gets the old ones.
            .and_then(|read| {
                if asked.is_some() && read.more && read.messages.last().is_some_and(|last| last.seq <= mark) {
                    let unread = mgr.read_for_member_keeping_rest(&swarm_id, &member_name, mark, limit)?;
                    if !unread.messages.is_empty() { return Ok(unread); }
                }
                Ok(read)
            });

        match read {
            Ok(read) => {
                let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                let (roster, killed_count) =
                    crate::swarm_board::compact_roster(&read.roster, include_briefs, include_killed);
                Ok(json!({
                    "swarmId": swarm_id,
                    "messages": read.messages,
                    "head": read.head,
                    "more": read.more,
                    "roster": roster,
                    "killedCount": killed_count,
                    "swarmUrl": crate::swarm_host::swarm_url(&swarm_id),
                }))
            }
            Err(err) => {
                let msg = format!("{err:#}");
                let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                Err(ControlError::internal(msg))
            }
        }
    }

    fn mcp_swarm_wait(&self, params: Value) -> Result<Value, ControlError> {
        let (session_id, tab_id) = Self::verified_swarm_caller(&params)?;
        let host = self.manager.swarm_host();
        let mgr = host.manager();
        let (swarm_id, member_name) = mgr
            .lookup_member_by_tab(session_id, tab_id)
            .ok_or_else(|| {
                ControlError::not_found(NOT_IN_A_SWARM_HERE)
            })?;

        let snap = mgr.get_swarm_team(&swarm_id).map_err(ControlError::internal)?;
        let current_last_read = snap
            .workers
            .iter()
            .find(|m| m.name == member_name)
            .map_or(0, |m| m.last_read_seq);
        let since = params
            .get("since")
            .and_then(Value::as_u64)
            // From what it has read: a message between that and a later place would wake it no more.
            .map_or(current_last_read, |since| since.min(current_last_read));

        let mode = match params.get("mode").and_then(Value::as_str).map(str::trim) {
            Some(s) if s.eq_ignore_ascii_case("mentions") => crate::swarm_board::SwarmWakeMode::Mentions,
            Some(s) if s.eq_ignore_ascii_case("anything") => crate::swarm_board::SwarmWakeMode::Anything,
            Some(other) => {
                let msg = format!("Unsupported swarm_wait mode '{other}'. Use 'mentions' or 'anything'.");
                let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                return Err(ControlError::invalid(msg));
            }
            None => {
                let mentions_only = params
                    .get("mentions_only")
                    .or_else(|| params.get("mentionsOnly"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if mentions_only {
                    crate::swarm_board::SwarmWakeMode::Mentions
                } else {
                    crate::swarm_board::SwarmWakeMode::Anything
                }
            }
        };

        match host.wait_and_pump(&swarm_id, &member_name, since, mode) {
            Ok(crate::swarm_host::SwarmWaitOutcome::Unread(read)) => {
                let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                let instruction = match read.messages.last().filter(|_| read.more) {
                    Some(last) => format!(
                        "You had more unread board messages than one call returns: the first {} are here, and your read cursor covers them (through seq {}). The rest stay unread: call read_board with since={} for them, or swarm_wait again. Act on any that need you, then call swarm_wait to park.",
                        read.messages.len(),
                        last.seq,
                        last.seq
                    ),
                    None => "You had unread board messages, returned here; your read cursor now covers them. Act on any that need you, then call swarm_wait again to park.".to_string(),
                };
                Ok(json!({
                    "swarmId": swarm_id,
                    "parked": false,
                    "messages": read.messages,
                    "head": read.head,
                    "more": read.more,
                    "instruction": instruction,
                    "swarmUrl": crate::swarm_host::swarm_url(&swarm_id),
                }))
            }
            Ok(crate::swarm_host::SwarmWaitOutcome::Parked(member)) => {
                let _ = mgr.record_host_tool_event(&swarm_id, false, None);
                Ok(json!({
                    "swarmId": swarm_id,
                    "parked": true,
                    "mode": member.wake_mode,
                    "waitSince": member.wait_since,
                    "instruction": "End this turn now. The host will resume you for relevant board messages.",
                    "swarmUrl": crate::swarm_host::swarm_url(&swarm_id),
                }))
            }
            Err(err) => {
                let msg = format!("{err:#}");
                let _ = mgr.record_host_tool_event(&swarm_id, true, Some(&msg));
                Err(ControlError::invalid(msg))
            }
        }
    }
}

/// Answer choices as the card reads them: `{ label, description? }`. A bare string, or an
/// object naming its text `value` or `text`, becomes a label; a choice with no text is dropped.
/// Without this, a picked choice had an empty label, the card sent no answer, and the agent
/// was told the question was skipped.
fn normalize_question_options(raw: &[Value]) -> Vec<Value> {
    raw.iter()
        .filter_map(|option| {
            let (label, description) = match option {
                Value::String(text) => (text.trim().to_string(), None),
                Value::Object(map) => {
                    let label = ["label", "value", "text"]
                        .iter()
                        .find_map(|key| map.get(*key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
                        .unwrap_or_default()
                        .to_string();
                    let description = map
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    (label, description)
                }
                Value::Number(n) => (n.to_string(), None),
                _ => (String::new(), None),
            };
            if label.is_empty() {
                return None;
            }
            Some(match description {
                Some(description) => json!({ "label": label, "description": description }),
                None => json!({ "label": label }),
            })
        })
        .collect()
}

#[cfg(test)]
mod question_outcome_tests {
    use std::collections::HashMap;

    use serde_json::json;

    use super::{normalize_question_options, question_outcome_reply};

    #[test]
    fn question_options_always_carry_a_label_the_card_can_send_back() {
        let raw = vec![
            json!("Yes"),
            json!({"label": "No", "description": "Not now"}),
            json!({"value": "Later"}),
            json!({"text": " Maybe "}),
            json!({"label": "", "description": "no text"}),
            json!(null),
            json!(3),
        ];
        assert_eq!(
            normalize_question_options(&raw),
            vec![
                json!({"label": "Yes"}),
                json!({"label": "No", "description": "Not now"}),
                json!({"label": "Later"}),
                json!({"label": "Maybe"}),
                json!({"label": "3"}),
            ]
        );
    }
    use crate::session::McpQuestionOutcome;

    #[test]
    fn empty_answers_are_reported_as_skipped() {
        let reply = question_outcome_reply("Ship it?", "Release", McpQuestionOutcome::Skipped);
        assert_eq!(reply["status"], "skipped");
        assert_eq!(reply["answered"], false);
        assert!(reply["answer"].is_null());
    }

    #[test]
    fn each_outcome_has_an_explicit_status_and_only_an_answer_counts_as_answered() {
        let answers = HashMap::from([("Ship it?".to_string(), "Yes".to_string())]);
        let reply = question_outcome_reply("Ship it?", "Release", McpQuestionOutcome::Answered(answers));
        assert_eq!(reply["status"], "answered");
        assert_eq!(reply["answered"], true);
        assert_eq!(reply["answer"], "Yes");

        for (outcome, status) in [
            (McpQuestionOutcome::TimedOut, "timed_out"),
            (McpQuestionOutcome::Cancelled, "cancelled"),
        ] {
            let reply = question_outcome_reply("Ship it?", "Release", outcome);
            assert_eq!(reply["status"], status);
            assert_eq!(reply["answered"], false);
            // Only a question that can still be answered says so.
            assert_eq!(reply["note"].as_str().is_some_and(|note| note.contains("not a yes")), status == "timed_out");
        }
    }
}

#[cfg(test)]
mod swarm_mcp_tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

    use serde_json::json;

    use crate::control::ControlService;
    use crate::harness::host::Host;
    use crate::pty::Terminals;
    use crate::session::SessionManager;
    use crate::sink::{BroadcastSink, NoObserver};
    use crate::swarm_board::SwarmManager;
    use crate::swarm_host::{SpawnWorkerTabRequest, SwarmHost, SwarmSessionDriver, TabMeta};

    struct TestDriver {
        tabs: Mutex<HashMap<(String, String), TabMeta>>,
        busy: Mutex<HashMap<(String, String), bool>>,
        dispatched: Mutex<Vec<(String, String, String)>>,
        cancelled: Mutex<Vec<(String, String)>>,
        next_id: AtomicU64,
    }

    impl TestDriver {
        fn new() -> Self {
            Self {
                tabs: Mutex::new(HashMap::new()),
                busy: Mutex::new(HashMap::new()),
                dispatched: Mutex::new(Vec::new()),
                cancelled: Mutex::new(Vec::new()),
                next_id: AtomicU64::new(1),
            }
        }

        fn insert_tab(&self, meta: TabMeta, busy: bool) {
            let key = (meta.session_id.clone(), meta.tab_id.clone());
            self.tabs.lock().unwrap().insert(key.clone(), meta);
            self.busy.lock().unwrap().insert(key, busy);
        }
    }

    impl SwarmSessionDriver for TestDriver {
        fn tab_meta(&self, session_id: &str, tab_id: &str) -> anyhow::Result<TabMeta> {
            self.tabs
                .lock()
                .unwrap()
                .get(&(session_id.to_string(), tab_id.to_string()))
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("tab {session_id}/{tab_id} not found"))
        }

        fn create_worker_tab(&self, req: &SpawnWorkerTabRequest) -> anyhow::Result<String> {
            let id = format!("tab-w-{}", self.next_id.fetch_add(1, Ordering::SeqCst));
            self.insert_tab(
                TabMeta {
                    session_id: req.session_id.clone(),
                    tab_id: id.clone(),
                    harness: req.harness.clone(),
                    model: req.model.clone(),
                    cwd: req.worktree_path.clone().unwrap_or_default(),
                    permission_mode: req.permission_mode.clone(),
                    transport: req.transport,
                    title: Some(format!("@{}", req.worker_name)),
                },
                false,
            );
            Ok(id)
        }

        fn send_prompt(&self, session_id: &str, tab_id: &str, prompt: String) -> anyhow::Result<()> {
            self.dispatched
                .lock()
                .unwrap()
                .push((session_id.to_string(), tab_id.to_string(), prompt));
            self.busy
                .lock()
                .unwrap()
                .insert((session_id.to_string(), tab_id.to_string()), true);
            Ok(())
        }

        fn cancel_turn(&self, session_id: &str, tab_id: &str) -> anyhow::Result<()> {
            self.cancelled
                .lock()
                .unwrap()
                .push((session_id.to_string(), tab_id.to_string()));
            self.busy
                .lock()
                .unwrap()
                .insert((session_id.to_string(), tab_id.to_string()), false);
            Ok(())
        }

        fn is_tab_busy(&self, session_id: &str, tab_id: &str) -> bool {
            self.busy
                .lock()
                .unwrap()
                .get(&(session_id.to_string(), tab_id.to_string()))
                .copied()
                .unwrap_or(false)
        }
    }

    #[test]
    fn mcp_swarm_tools_enforce_identity_coordinator_gates_wake_pump_and_stats() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-a".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr.clone(), driver.clone()));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        // 1. Auto-register coordinator via manage_swarm(status).
        let status = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "status",
                    "title": "MCP Swarm",
                    "goal": "Ship PRO-622",
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let swarm_id = status["swarmId"].as_str().unwrap().to_string();
        assert_eq!(status["member"], "coordinator");
        assert_eq!(status["swarmUrl"], format!("terminalx://swarm/{swarm_id}"));

        // 2. Coordinator adds worker -> creates real child tab & dispatches brief.
        let added = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "worker-1",
                    "brief": "Implement mcp_control handlers",
                    "workspace": "inherit",
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let worker_tab = added["member"]["tabId"].as_str().unwrap().to_string();
        assert_eq!(added["member"]["name"], "worker-1");
        assert_eq!(added["member"]["model"], "coord-m1");

        // 3. Worker cannot invoke coordinator-only actions (add, kill, publish_overview).
        for action in ["add", "kill", "publish_overview"] {
            let err = service
                .execute_for_tests(
                    "mcp.manage_swarm",
                    json!({
                        "action": action,
                        "name": "x",
                        "brief": "nope",
                        "overview": {"version": 1},
                        "caller": {"session": "sess-a", "tab": worker_tab}
                    }),
                )
                .unwrap_err();
            assert_eq!(err.code, "forbidden", "action={action}");
        }

        // 4. Coordinator parks via swarm_wait.
        let waited = service
            .execute_for_tests(
                "mcp.swarm_wait",
                json!({
                    "mentions_only": true,
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(waited["parked"], true);
        assert_eq!(
            waited["instruction"],
            "End this turn now. The host will resume you for relevant board messages."
        );

        // 5. Worker posts message (spoofed author is ignored) -> host assigns `worker-1` & wakes coordinator.
        let posted = service
            .execute_for_tests(
                "mcp.post_message",
                json!({
                    "author": "coordinator",
                    "text": "@coordinator [done] handlers wired",
                    "caller": {"session": "sess-a", "tab": worker_tab}
                }),
            )
            .unwrap();
        assert_eq!(posted["message"]["sender"], "worker-1");
        let seq = posted["seq"].as_u64().unwrap();
        assert_eq!(driver.dispatched.lock().unwrap().len(), 2);

        // 6. swarm_wait BEFORE reading the delivered wake reads it instead of failing: the unread
        //    messages come back, the member is not parked, and the next call parks it.
        let caught_up = service
            .execute_for_tests(
                "mcp.swarm_wait",
                json!({
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(caught_up["parked"], false, "{caught_up}");
        assert_eq!(caught_up["head"], seq);
        assert!(caught_up["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["seq"] == seq && m["sender"] == "worker-1"));
        let parked_again = service
            .execute_for_tests(
                "mcp.swarm_wait",
                json!({
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(parked_again["parked"], true, "{parked_again}");

        // 7. Coordinator reads board, then publish_overview & kill succeed.
        let read = service
            .execute_for_tests(
                "mcp.read_board",
                json!({
                    "since": 0,
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(read["head"], seq);
        assert!(read["messages"].as_array().unwrap().len() >= 2);
        // The default roster is compact: no briefs, no tab bindings.
        let worker_row = read["roster"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["name"] == "worker-1")
            .cloned()
            .expect("worker-1 in roster");
        assert!(worker_row.get("brief").is_none(), "{worker_row}");
        assert!(worker_row.get("tabId").is_none(), "{worker_row}");
        assert_eq!(worker_row["lastPostSeq"], seq);
        let with_briefs = service
            .execute_for_tests(
                "mcp.read_board",
                json!({
                    "since": seq,
                    "include_briefs": true,
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert!(with_briefs["roster"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["brief"] == "Implement mcp_control handlers"));

        // An unknown overview field is refused with a plain error naming it and the shape.
        let bad_overview = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "publish_overview",
                    "overview": {
                        "version": 1,
                        "tasks": [{"id": "t1", "title": "Handlers", "status": "done"}]
                    },
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap_err();
        assert!(bad_overview.message.contains("Invalid overview.tasks[0]: unknown field 'status'"), "{bad_overview:?}");
        assert!(bad_overview.message.contains("did you mean 'state'"), "{bad_overview:?}");

        let overview = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "publish_overview",
                    "overview": {
                        "version": 1,
                        "goal": {"title": "PRO-622", "line": "MCP Swarm Tools"},
                        "tasks": [{"id": "t1", "title": "Handlers", "owners": ["worker-1"], "state": "done"}],
                        "threads": [{"id": "th1", "title": "Core", "tasks": ["t1"]}]
                    },
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(overview["overview"]["revision"], 1);

        let killed = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "kill",
                    "name": "worker-1",
                    "caller": {"session": "sess-a", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(killed["member"]["state"], "killed");
        assert_eq!(
            driver.cancelled.lock().unwrap().as_slice(),
            &[("sess-a".to_string(), worker_tab)]
        );
        // Killed members leave the roster unless asked for.
        for (include_killed, expected) in [(false, false), (true, true)] {
            let read = service
                .execute_for_tests(
                    "mcp.read_board",
                    json!({
                        "since": seq,
                        "include_killed": include_killed,
                        "caller": {"session": "sess-a", "tab": "tab-coord"}
                    }),
                )
                .unwrap();
            let listed = read["roster"].as_array().unwrap().iter().any(|m| m["name"] == "worker-1");
            assert_eq!(listed, expected, "include_killed={include_killed}");
        }

        // 8. Verify host.json telemetry recorded tool_events and tool_failures.
        let stats = mgr.get_host_stats(&swarm_id).unwrap();
        assert!(stats.tool_events >= 10, "expected >=10 tool events, got {}", stats.tool_events);
        assert_eq!(stats.tool_failures, 4, "3 forbidden + 1 rejected overview");
    }

    #[test]
    fn mcp_read_board_returns_compact_roster_by_default_and_briefs_or_killed_on_request() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-compact".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr, driver));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "status",
                    "title": "Compact Roster",
                    "goal": "Keep read_board lean",
                    "caller": {"session": "sess-compact", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "worker-live",
                    "brief": "Very detailed assignment brief that should not be repeated on every read_board call",
                    "workspace": "inherit",
                    "caller": {"session": "sess-compact", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "worker-gone",
                    "brief": "Retired worker brief",
                    "workspace": "inherit",
                    "caller": {"session": "sess-compact", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "kill",
                    "name": "worker-gone",
                    "caller": {"session": "sess-compact", "tab": "tab-coord"}
                }),
            )
            .unwrap();

        // Default read_board: compact live roster, no briefs, no killed members.
        let compact = service
            .execute_for_tests(
                "mcp.read_board",
                json!({
                    "since": 0,
                    "caller": {"session": "sess-compact", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let compact_roster = compact["roster"].as_array().expect("roster array");
        assert_eq!(compact_roster.len(), 2, "expected coordinator + worker-live only: {compact_roster:?}");
        assert!(!compact_roster.iter().any(|m| m["name"] == "worker-gone"));
        for m in compact_roster {
            assert!(m.get("brief").is_none(), "default read_board must omit brief: {m}");
        }
        assert_eq!(compact["killedCount"], 1);

        // include_briefs: true -> includes briefs, still omits killed members.
        let with_briefs = service
            .execute_for_tests(
                "mcp.read_board",
                json!({
                    "since": 0,
                    "include_briefs": true,
                    "caller": {"session": "sess-compact", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let brief_roster = with_briefs["roster"].as_array().expect("roster array");
        assert_eq!(brief_roster.len(), 2);
        let live_entry = brief_roster.iter().find(|m| m["name"] == "worker-live").unwrap();
        assert!(live_entry["brief"].as_str().unwrap().contains("Very detailed assignment brief"));

        // include_killed: true -> includes killed member, still omits briefs.
        let with_killed = service
            .execute_for_tests(
                "mcp.read_board",
                json!({
                    "since": 0,
                    "include_killed": true,
                    "caller": {"session": "sess-compact", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let killed_roster = with_killed["roster"].as_array().expect("roster array");
        assert_eq!(killed_roster.len(), 3);
        let gone_entry = killed_roster.iter().find(|m| m["name"] == "worker-gone").unwrap();
        assert_eq!(gone_entry["state"], "killed");
        assert!(gone_entry.get("brief").is_none());
    }

    /// `read_board` without a `limit` returns at most as many messages as `swarm_wait` does,
    /// says there are more, and leaves the rest unread; an explicit `limit` is kept.
    #[test]
    fn mcp_read_board_caps_messages_by_default_and_keeps_an_explicit_limit() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-cap".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr.clone(), driver));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());
        let caller = json!({"session": "sess-cap", "tab": "tab-coord"});
        let status = service
            .execute_for_tests("mcp.manage_swarm", json!({"action": "status", "title": "Cap", "goal": "Cap", "caller": caller}))
            .unwrap();
        let swarm_id = status["swarmId"].as_str().unwrap().to_owned();
        let cap = crate::swarm_board::SWARM_WAIT_CATCH_UP_LIMIT;
        for n in 0..cap + 20 {
            mgr.post_message(&swarm_id, "user", format!("note {n}")).unwrap();
        }
        let read = |extra: serde_json::Value| {
            let mut params = json!({"since": 0, "caller": caller});
            params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            service.execute_for_tests("mcp.read_board", params).unwrap()
        };
        let capped = read(json!({}));
        assert_eq!(capped["messages"].as_array().unwrap().len(), cap);
        assert_eq!(capped["more"], true);
        let last = capped["messages"][cap - 1]["seq"].as_u64().unwrap();
        let rest = read(json!({"since": last}));
        assert_eq!(rest["more"], false);
        assert!(!rest["messages"].as_array().unwrap().is_empty());
        let explicit = read(json!({"limit": cap + 10}));
        assert_eq!(explicit["messages"].as_array().unwrap().len(), cap + 10);

        // Two more: what a limit leaves out stays unread, and who does not say from where gets what it has not read.
        read(json!({"since": explicit["head"]}));
        for n in 0..2 { mgr.post_message(&swarm_id, "user", format!("late {n}")).unwrap(); }
        let texts = |answer: &serde_json::Value| answer["messages"].as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        let first = read(json!({"since": explicit["head"], "limit": 1}));
        assert_eq!((texts(&first), &first["more"]), (vec!["late 0".to_string()], &json!(true)));
        let unread = || service.execute_for_tests("mcp.read_board", json!({"caller": caller})).unwrap();
        assert_eq!(texts(&unread()), ["late 1"]);
        let newest = texts(&unread());
        assert_eq!((newest.len(), newest.last().map(String::as_str)), (cap, Some("late 1")), "all read: the newest ones");

        // An agent that was given a part, and names the head it was told: the rest is still shown to it, and still wakes it.
        for n in 0..3 { mgr.post_message(&swarm_id, "user", format!("@coordinator more {n}")).unwrap(); }
        let part = read(json!({"since": 0, "limit": 1}));
        assert_eq!((texts(&part), &part["more"]), (vec!["@coordinator more 0".to_string()], &json!(true)));
        let waits = service.execute_for_tests("mcp.swarm_wait", json!({"since": part["head"], "caller": caller})).unwrap();
        assert_eq!(waits["parked"], true, "{waits}");
        let nudged = mgr.get_swarm_team(&swarm_id).unwrap().workers.iter().find(|m| m.name == "coordinator").unwrap().last_nudged_seq;
        assert_eq!(json!(nudged), part["head"], "it is woken for the rest at once");
        assert_eq!(texts(&read(json!({"since": part["head"]}))), ["@coordinator more 1", "@coordinator more 2"]);

        // From an old place, with more in between than one answer holds: first what it has not read, then the old ones.
        mgr.post_message(&swarm_id, "user", "@coordinator the newest").unwrap();
        assert_eq!(texts(&read(json!({"since": 5}))), ["@coordinator the newest"]);
        let old = read(json!({"since": 5}));
        assert_eq!((old["messages"].as_array().unwrap().len(), &old["more"]), (cap, &json!(true)));
        assert!(old["messages"][0]["seq"].as_u64().unwrap() < 10, "{}", old["messages"][0]);
    }

    #[test]
    fn mcp_publish_overview_rejects_bad_shapes_with_actionable_errors() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-ov".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr, driver));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "status",
                    "title": "Overview Validation",
                    "goal": "Validate overview clearly",
                    "caller": {"session": "sess-ov", "tab": "tab-coord"}
                }),
            )
            .unwrap();

        // 1. String goal instead of { title }
        let err = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "publish_overview",
                    "overview": { "version": 1, "goal": "Ship it" },
                    "caller": {"session": "sess-ov", "tab": "tab-coord"}
                }),
            )
            .unwrap_err();
        assert!(err.message.contains("overview.goal") && err.message.contains("title"), "{err:?}");

        // 2. Singular `owner` instead of `owners` array
        let err = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "publish_overview",
                    "overview": {
                        "version": 1,
                        "tasks": [{ "id": "t1", "title": "Fix bug", "owner": "coordinator" }]
                    },
                    "caller": {"session": "sess-ov", "tab": "tab-coord"}
                }),
            )
            .unwrap_err();
        assert!(err.message.contains("owners") && err.message.contains("owner"), "{err:?}");

        // 3. Unknown extra field `summary` is rejected with allowed fields instead of silently dropped
        let err = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "publish_overview",
                    "overview": {
                        "version": 1,
                        "summary": "extra field"
                    },
                    "caller": {"session": "sess-ov", "tab": "tab-coord"}
                }),
            )
            .unwrap_err();
        assert!(err.message.contains("summary") && err.message.contains("Allowed fields"), "{err:?}");
    }

    #[test]
    fn mcp_manage_swarm_can_target_another_worktree_and_forwards_it_to_workers() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let coord_dir = tmp.path().join("coord-tree");
        let target_dir = tmp.path().join("other-worktree");
        std::fs::create_dir_all(&coord_dir).unwrap();
        std::fs::create_dir_all(&target_dir).unwrap();
        let target_str = crate::paths::canonicalize(&target_dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        // A swarm's root is the top of a git work tree.
        assert!(crate::git::git().args(["init", "-q"]).current_dir(&target_dir).status().unwrap().success());

        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-s4".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: coord_dir.to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr, driver.clone()));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        // Nonexistent target directory is rejected clearly.
        let missing = tmp.path().join("does-not-exist");
        let bad = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "status",
                    "title": "Bad Root",
                    "root_dir": missing.to_string_lossy(),
                    "caller": {"session": "sess-s4", "tab": "tab-coord"}
                }),
            )
            .unwrap_err();
        assert!(bad.message.contains("root_dir") || bad.message.contains("directory"), "{bad:?}");

        // Valid target worktree binds the swarm to target_dir instead of coord_dir.
        let status = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "status",
                    "title": "Other Tree Swarm",
                    "goal": "Work in other-worktree",
                    "root_dir": target_str,
                    "caller": {"session": "sess-s4", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(status["rootDir"], target_str);

        // Spawned Inherit worker inherits target_dir and receives it in its dispatch prompt.
        let added = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "worker-other",
                    "brief": "Edit files in target worktree",
                    "workspace": "inherit",
                    "caller": {"session": "sess-s4", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(added["member"]["worktreePath"], target_str);
        let dispatched = driver.dispatched.lock().unwrap();
        assert_eq!(dispatched.len(), 1);
        assert!(
            dispatched[0].2.contains(&target_str),
            "expected worker prompt to mention target worktree {target_str}, got: {}",
            dispatched[0].2
        );
    }

    #[test]
    fn mcp_manage_swarm_supports_title_and_model_actions_with_coordinator_gates() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-tm".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr, driver));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        // Register coordinator and add a worker.
        let _ = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "status",
                    "title": "Initial Title",
                    "caller": {"session": "sess-tm", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let added = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "worker-1",
                    "brief": "Handle API",
                    "caller": {"session": "sess-tm", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let worker_tab = added["member"]["tabId"].as_str().unwrap().to_string();

        // Coordinator can rename the swarm via action='title'.
        let renamed = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "title",
                    "title": "Refined Swarm Title",
                    "caller": {"session": "sess-tm", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(renamed["title"], "Refined Swarm Title");

        // Worker cannot rename the swarm.
        let forbidden_title = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "title",
                    "title": "Hijacked",
                    "caller": {"session": "sess-tm", "tab": worker_tab}
                }),
            )
            .unwrap_err();
        assert_eq!(forbidden_title.code, "forbidden");

        // Coordinator can switch a worker's model via action='model'.
        let switched = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "model",
                    "name": "worker-1",
                    "model": "claude-opus-4-6",
                    "caller": {"session": "sess-tm", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(switched["member"]["desiredModel"], "claude-opus-4-6");

        // Worker can switch its own model (name omitted), but cannot switch coordinator's model.
        let self_switch = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "model",
                    "model": "claude-sonnet-4-6",
                    "caller": {"session": "sess-tm", "tab": worker_tab}
                }),
            )
            .unwrap();
        assert_eq!(self_switch["member"]["desiredModel"], "claude-sonnet-4-6");

        let forbidden_model = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "model",
                    "name": "coordinator",
                    "model": "other-model",
                    "caller": {"session": "sess-tm", "tab": worker_tab}
                }),
            )
            .unwrap_err();
        assert_eq!(forbidden_model.code, "forbidden");
    }

    #[test]
    fn mcp_manage_swarm_add_supports_sharded_n_and_tasks_and_validates_conflicts() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-shard".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr, driver.clone()));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        // 1. Passing both n and tasks is rejected cleanly before spawning.
        let both_err = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "audit",
                    "brief": "Audit modules",
                    "n": 2,
                    "tasks": ["src/a.ts", "src/b.ts"],
                    "caller": {"session": "sess-shard", "tab": "tab-coord"}
                }),
            )
            .unwrap_err();
        assert!(both_err.message.contains("both") || both_err.message.contains("mutually exclusive"), "{both_err:?}");

        // 2. Homogeneous copies with n=2 spawns audit-1 and audit-2.
        let homogeneous = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "audit",
                    "brief": "Check runtime edge cases",
                    "n": 2,
                    "caller": {"session": "sess-shard", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let members = homogeneous["members"].as_array().expect("members array");
        assert_eq!(members.len(), 2);
        assert_eq!(members[0]["name"], "audit-1");
        assert_eq!(members[1]["name"], "audit-2");

        // 3. Sharded tasks[] spawns fix-1 and fix-2 with slice-specific ownedSlice and prompt.
        let sharded = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "fix",
                    "brief": "Fix TS warnings",
                    "tasks": ["src/lib/a.ts", "src/lib/b.ts"],
                    "caller": {"session": "sess-shard", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let sharded_members = sharded["members"].as_array().expect("sharded members array");
        assert_eq!(sharded_members.len(), 2);
        assert_eq!(sharded_members[0]["name"], "fix-1");
        assert_eq!(sharded_members[1]["name"], "fix-2");
        assert_eq!(sharded_members[0]["ownedSlice"], "src/lib/a.ts");
        assert_eq!(sharded_members[1]["ownedSlice"], "src/lib/b.ts");

        let dispatched = driver.dispatched.lock().unwrap();
        assert_eq!(dispatched.len(), 4);
        assert!(dispatched[2].2.contains("src/lib/a.ts"));
        assert!(dispatched[3].2.contains("src/lib/b.ts"));
    }

    #[test]
    fn mcp_manage_swarm_cwd_names_a_workers_folder_never_the_swarms_root() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let coord_dir = tmp.path().join("coord-tree");
        let target_dir = tmp.path().join("other-worktree");
        std::fs::create_dir_all(&coord_dir).unwrap();
        std::fs::create_dir_all(&target_dir).unwrap();
        let target_str = crate::paths::canonicalize(&target_dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-s4".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-m1".into(),
                cwd: coord_dir.to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = Arc::new(SwarmHost::new(mgr, driver.clone()));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        // `cwd` is the worker folder for `add`; it never moves the swarm's own root.
        let status = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "status",
                    "title": "Cwd Is Not Root",
                    "cwd": target_str,
                    "caller": {"session": "sess-s4", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(status["rootDir"], coord_dir.to_string_lossy().as_ref());
    }

    #[test]
    fn mcp_manage_swarm_supports_heterogeneous_agent_effort_machine_and_project() {
        use crate::swarm_board::{SwarmMachineKind, SwarmMachineTarget};
        use crate::swarm_host::{
            RemoteWorkerBinding, RemoteWorkerSpawnRequest, SwarmRemoteDispatcher,
        };

        struct FakeRemote {
            spawned: Mutex<Vec<RemoteWorkerSpawnRequest>>,
        }
        impl SwarmRemoteDispatcher for FakeRemote {
            fn spawn_remote_worker(
                &self,
                req: &RemoteWorkerSpawnRequest,
            ) -> anyhow::Result<RemoteWorkerBinding> {
                self.spawned.lock().unwrap().push(req.clone());
                Ok(RemoteWorkerBinding {
                    session_id: format!("rem-s-{}", req.worker_name),
                    tab_id: format!("rem-t-{}", req.worker_name),
                    machine_target: req.machine_target.clone(),
                    worktree_path: None,
                })
            }
            fn send_remote_prompt(
                &self,
                _target: &SwarmMachineTarget,
                _session_id: &str,
                _tab_id: &str,
                _prompt: String,
            ) -> anyhow::Result<()> {
                Ok(())
            }
            fn cancel_remote_turn(
                &self,
                _target: &SwarmMachineTarget,
                _session_id: &str,
                _tab_id: &str,
            ) -> anyhow::Result<()> {
                Ok(())
            }
            fn is_remote_busy(
                &self,
                _target: &SwarmMachineTarget,
                _session_id: &str,
                _tab_id: &str,
            ) -> bool {
                false
            }
        }

        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let sink = Arc::new(BroadcastSink::new(64));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let sessions = SessionManager::new(
            sink.clone(),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(Terminals::new()),
            Arc::default(),
            Arc::default(),
            endpoint.clone(),
        );
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(TestDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-hetero-mcp".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "claude-opus-4-6".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let remote = Arc::new(FakeRemote {
            spawned: Mutex::new(Vec::new()),
        });
        let host = Arc::new(SwarmHost::new(mgr, driver.clone()).with_remote_dispatcher(remote.clone()));
        assert!(sessions.set_swarm_host(host));
        let service = ControlService::headless(sink, sessions, endpoint, "test".into());

        // Invalid effort is rejected.
        let bad_effort = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "bad-w",
                    "brief": "Bad effort",
                    "effort": "extreme",
                    "caller": {"session": "sess-hetero-mcp", "tab": "tab-coord"}
                }),
            )
            .unwrap_err();
        assert_eq!(bad_effort.code, "invalid_arguments");

        // Single remote worker with `harness` alias, `model`, `effort`, `machine`, and `project`.
        let added = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "remote-codex",
                    "harness": "codex",
                    "model": "gpt-5.4",
                    "effort": "high",
                    "machine": "cloud:acme:ws-7",
                    "project": "acme/web",
                    "brief": "Build remote feature",
                    "caller": {"session": "sess-hetero-mcp", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(added["member"]["agent"], "codex");
        assert_eq!(added["member"]["effort"], "high");
        assert_eq!(added["member"]["machineTarget"]["kind"], "cloud-vm");
        assert_eq!(added["member"]["machineTarget"]["hostId"], "acme:ws-7");

        // Sharded `n` spawns inherit agent, model, effort, machine, and project.
        let sharded = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "add",
                    "name": "fleet",
                    "n": 2,
                    "agent": "antigravity",
                    "model": "gemini-3-pro",
                    "effort": "xhigh",
                    "machine_target": "machine:mac-studio",
                    "project": "acme/api",
                    "brief": "Audit API endpoints",
                    "caller": {"session": "sess-hetero-mcp", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        let members = sharded["members"].as_array().expect("sharded members");
        assert_eq!(members.len(), 2);
        for m in members {
            assert_eq!(m["agent"], "antigravity");
            assert_eq!(m["effort"], "xhigh");
            assert_eq!(m["machineTarget"]["kind"], "machine");
            assert_eq!(m["machineTarget"]["hostId"], "mac-studio");
        }
        {
            let spawned = remote.spawned.lock().unwrap();
            assert_eq!(spawned.len(), 3);
            assert_eq!(spawned[0].project.as_deref(), Some("acme/web"));
            assert_eq!(spawned[1].machine_target.kind, SwarmMachineKind::Machine);
            assert_eq!(spawned[1].project.as_deref(), Some("acme/api"));
            assert_eq!(spawned[2].effort.as_deref(), Some("xhigh"));
        }

        // `action="model"` switches agent + effort + model cleanly.
        let switched = service
            .execute_for_tests(
                "mcp.manage_swarm",
                json!({
                    "action": "model",
                    "name": "remote-codex",
                    "agent": "claude",
                    "model": "claude-sonnet-4-6",
                    "effort": "max",
                    "caller": {"session": "sess-hetero-mcp", "tab": "tab-coord"}
                }),
            )
            .unwrap();
        assert_eq!(switched["member"]["agent"], "claude");
        assert_eq!(switched["member"]["desiredModel"], "claude-sonnet-4-6");
        assert_eq!(switched["member"]["effort"], "max");
    }
}
