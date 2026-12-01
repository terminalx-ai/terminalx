//! Built-in TerminalX MCP stdio server (`raccoon mcp`, PRO-229).
//!
//! Exposes 11 tools over newline-delimited JSON-RPC 2.0 on stdin/stdout so
//! Claude Code (`--mcp-config`) and Codex (`[mcp_servers.terminalx]`) can invoke
//! TerminalX directly from their native tool lists: six that act on the calling
//! tab's own workspace, and five that read what the `terminalx` command line
//! lists (projects, sessions, worktrees, issues). Every tool call forwards
//! through the authenticated control API (`crate::control::call`) so it shares
//! the running app's workspace handlers, session scoping, and permissions.

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

/// Registered MCP server name shown in Claude Code, Codex, and the MCP popover.
pub const SERVER_NAME: &str = "terminalx";

/// Number of built-in tools exposed by `raccoon mcp`.
pub const TOOL_COUNT: u32 = 11;

/// Canonical names of the 11 built-in TerminalX MCP tools.
pub const TOOL_NAMES: [&str; 11] = [
    "workspace_diff",
    "terminal_output",
    "diff_comments",
    "update_progress",
    "open_browser_tab",
    "ask_user_question",
    "projects_list",
    "sessions_list",
    "sessions_show",
    "worktrees_list",
    "issues_list",
];

/// The tools that only read what `terminalx` lists: each is one control
/// command, named here with the arguments it passes on. The command is sent
/// under its own name, so the app holds it to the rules it holds
/// `terminalx projects list` and the rest to when a tab's agent runs them.
/// An argument that is not listed is dropped, not forwarded.
const LISTING_TOOLS: [(&str, &str, &[&str]); 5] = [
    ("projects_list", "projects.list", &[]),
    ("sessions_list", "sessions.list", &["project", "archived", "quick"]),
    ("sessions_show", "sessions.show", &["session"]),
    ("worktrees_list", "worktrees.list", &["project"]),
    ("issues_list", "issues.list", &["project", "provider", "assignedToMe", "team", "search"]),
];

const DEFAULT_PROTOCOL_VERSION: &str = "2024-11-05";
const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(30);
const QUESTION_CALL_TIMEOUT: Duration = Duration::from_secs(600);

/// Build the JSON payload passed to Claude Code via `--mcp-config`.
pub fn claude_mcp_config_json(exe: &Path) -> Value {
    json!({
        "mcpServers": {
            SERVER_NAME: {
                "type": "stdio",
                "command": exe.to_string_lossy(),
                "args": ["mcp"],
            }
        }
    })
}

/// Write (or reuse when unchanged) `$TERMINALX_HOME/run/terminalx-mcp.json` for
/// Claude Code's `--mcp-config` launch argument.
pub fn write_claude_mcp_config(exe: &Path) -> anyhow::Result<PathBuf> {
    let dir = crate::store::ensure_dir(crate::store::root()?.join("run"))?;
    let path = dir.join("terminalx-mcp.json");
    let bytes = serde_json::to_vec_pretty(&claude_mcp_config_json(exe))?;
    if std::fs::read(&path).ok().as_deref() != Some(bytes.as_slice()) {
        crate::store::write_atomic(&path, &bytes)?;
    }
    Ok(path)
}

/// Tool descriptors returned by MCP `tools/list`.
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "workspace_diff",
            "description": "Read the current git diff and changed files for this TerminalX session's workspace.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Optional relative file path inside the workspace to restrict the diff."
                    },
                    "staged": {
                        "type": "boolean",
                        "description": "When true, inspect staged changes (`git diff --cached`) instead of working tree changes."
                    },
                    "base": {
                        "type": "string",
                        "description": "Optional git ref (commit or branch) to diff against."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "terminal_output",
            "description": "Read recent output lines from a terminal pane in the current TerminalX session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pane_id": {
                        "type": "string",
                        "description": "Optional terminal pane id. Defaults to an active shell or tab pane in this session."
                    },
                    "lines": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 2000,
                        "description": "Maximum number of trailing lines to return (default 100)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "diff_comments",
            "description": "List review comments anchored to files in this workspace's diff.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Optional relative file path to filter review comments."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "update_progress",
            "description": "Update an in-place progress card in the TerminalX chat showing the current step of a multi-step task.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "step", "step_index", "step_total"],
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "Short task title displayed on the progress card."
                    },
                    "project": {
                        "type": "string",
                        "description": "Optional project or scope label shown beside the title."
                    },
                    "step": {
                        "type": "string",
                        "description": "Human-readable description of the current step."
                    },
                    "step_index": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Current 1-based step number (N of M)."
                    },
                    "step_total": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Total number of steps (M)."
                    },
                    "status": {
                        "type": "string",
                        "enum": ["running", "done", "error"],
                        "description": "Optional status override for the progress card."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "open_browser_tab",
            "description": "Open a URL in TerminalX's built-in browser for this workspace.",
            "inputSchema": {
                "type": "object",
                "required": ["url"],
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "HTTP(S) URL to open in the built-in browser."
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional label describing the page."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "ask_user_question",
            "description": "Ask the user a structured question in TerminalX chat and wait for their answer.",
            "inputSchema": {
                "type": "object",
                "required": ["question"],
                "properties": {
                    "question": {
                        "type": "string",
                        "description": "The question to ask the user."
                    },
                    "header": {
                        "type": "string",
                        "description": "Short heading shown above the question."
                    },
                    "options": {
                        "type": "array",
                        "description": "Optional suggested answer choices.",
                        "items": {
                            "type": "object",
                            "required": ["label"],
                            "properties": {
                                "label": { "type": "string" },
                                "description": { "type": "string" }
                            },
                            "additionalProperties": false
                        }
                    },
                    "multi_select": {
                        "type": "boolean",
                        "description": "Allow selecting multiple options."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "projects_list",
            "description": "List the projects added to TerminalX on this computer, as `terminalx projects list` does. Read-only.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "sessions_list",
            "description": "List TerminalX sessions with their status, as `terminalx sessions list` does. Read-only: it returns no conversation text.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": {
                        "type": "string",
                        "description": "Only the sessions of this project: its id, name or folder."
                    },
                    "archived": {
                        "type": "boolean",
                        "description": "When true, list archived sessions instead of the ones in the sidebar."
                    },
                    "quick": {
                        "type": "boolean",
                        "description": "When true, list only quick chats, which have no project. Not with `project`."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_show",
            "description": "Show one TerminalX session: its project, branch, tabs, status and usage, as `terminalx sessions show` does. Read-only: it returns no conversation text.",
            "inputSchema": {
                "type": "object",
                "required": ["session"],
                "properties": {
                    "session": {
                        "type": "string",
                        "description": "The session's id, or the start of it, from sessions_list."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "worktrees_list",
            "description": "List the git worktrees of TerminalX projects and how many sessions each holds, as `terminalx worktrees list` does. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": {
                        "type": "string",
                        "description": "Only this project's worktrees: its id, name or folder."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "issues_list",
            "description": "List a project's open issues from GitHub or Linear, as `terminalx issues list` does. Read-only.",
            "inputSchema": {
                "type": "object",
                "required": ["project"],
                "properties": {
                    "project": {
                        "type": "string",
                        "description": "The project whose issues to list: its id, name or folder."
                    },
                    "provider": {
                        "type": "string",
                        "enum": ["github", "linear"],
                        "description": "Where the issues live. Defaults to github."
                    },
                    "assignedToMe": {
                        "type": "boolean",
                        "description": "Only the issues assigned to the signed-in person."
                    },
                    "team": {
                        "type": "string",
                        "description": "Linear only: the team's id."
                    },
                    "search": {
                        "type": "string",
                        "description": "Only the issues that match this text."
                    }
                },
                "additionalProperties": false
            }
        }),
    ]
}

/// The control command a tool call becomes, and what is sent with it.
///
/// A workspace tool goes to its `mcp.` handler with everything the agent
/// passed and with where the call came from. A listing tool goes to the
/// command `terminalx` itself sends, with only that command's own arguments.
fn control_request(name: &str, arguments: Value, caller: Value) -> (String, Value) {
    let given = match arguments {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    if let Some((_, command, passed)) = LISTING_TOOLS.iter().find(|(tool, _, _)| *tool == name) {
        let params = given.into_iter().filter(|(key, _)| passed.contains(&key.as_str())).collect();
        return (command.to_string(), Value::Object(params));
    }
    let mut params = Value::Object(given);
    params["caller"] = caller;
    (format!("mcp.{name}"), params)
}

/// Error returned by a [`ToolExecutor`] when executing a tool fails.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolError {
    pub code: String,
    pub message: String,
}

impl ToolError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// Execution backend for MCP `tools/call`. Production uses [`ControlExecutor`];
/// tests inject deterministic or in-process `ControlService` executors.
pub trait ToolExecutor: Send + Sync {
    fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, ToolError>;
}

/// Routes MCP tool calls to the running TerminalX app over the authenticated
/// control socket (`crate::control::call`).
pub struct ControlExecutor {
    session_id: Option<String>,
    tab_id: Option<String>,
    cwd: Option<String>,
}

impl ControlExecutor {
    pub fn from_env() -> Self {
        let env_non_empty = |key: &str| {
            std::env::var(key)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let cwd = std::env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        Self {
            session_id: env_non_empty("RACCOON_SESSION_ID"),
            tab_id: env_non_empty("RACCOON_TAB_ID"),
            cwd,
        }
    }
}

impl ToolExecutor for ControlExecutor {
    fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, ToolError> {
        let timeout = if name == "ask_user_question" {
            QUESTION_CALL_TIMEOUT
        } else {
            DEFAULT_CALL_TIMEOUT
        };
        let caller = json!({
            "session": self.session_id,
            "tab": self.tab_id,
            "cwd": self.cwd,
        });
        let (command, params) = control_request(name, arguments, caller);
        match crate::control::call(&command, params, timeout) {
            Ok(resp) if resp.ok => Ok(resp.result.unwrap_or_else(|| json!({}))),
            Ok(resp) => {
                let err = resp.error.unwrap_or_else(|| {
                    crate::control::ControlError::new("tool_error", "Tool call failed.", None::<String>)
                });
                Err(ToolError::new(err.code, err.message))
            }
            Err(err) => Err(ToolError::new(err.code, err.message)),
        }
    }
}

fn jsonrpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        }
    })
}

/// Process a single JSON-RPC 2.0 message line. Returns `None` for notifications
/// (messages without an `id` field) per JSON-RPC 2.0 and MCP stdio transport.
pub fn handle_message(executor: &dyn ToolExecutor, line: &str) -> Option<Value> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let msg: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(err) => {
            return Some(jsonrpc_error(Value::Null, -32700, format!("Parse error: {err}")));
        }
    };
    let Some(obj) = msg.as_object() else {
        return Some(jsonrpc_error(Value::Null, -32600, "Invalid Request: expected JSON object"));
    };
    let id = obj.get("id").cloned();
    let Some(method) = obj.get("method").and_then(Value::as_str) else {
        // Ignore responses or malformed notifications without an id.
        return id.map(|id| jsonrpc_error(id, -32600, "Invalid Request: missing method"));
    };
    // JSON-RPC notifications have no `id` and expect no reply.
    let id = id?;
    let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

    let response = match method {
        "initialize" => {
            let protocol_version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
            jsonrpc_result(
                id,
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": {
                        "tools": {
                            "listChanged": false
                        }
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": env!("CARGO_PKG_VERSION"),
                    }
                }),
            )
        }
        "ping" => jsonrpc_result(id, json!({})),
        "tools/list" => jsonrpc_result(id, json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
                return Some(jsonrpc_error(id, -32602, "Invalid params: missing tool name"));
            };
            if !TOOL_NAMES.contains(&name) {
                return Some(jsonrpc_error(id, -32602, format!("Unknown tool: {name}")));
            }
            let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            if !arguments.is_object() {
                return Some(jsonrpc_error(id, -32602, "Invalid params: arguments must be an object"));
            }
            match executor.call_tool(name, arguments) {
                Ok(value) => {
                    let text = match &value {
                        Value::String(s) => s.clone(),
                        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
                    };
                    jsonrpc_result(
                        id,
                        json!({
                            "content": [{ "type": "text", "text": text }],
                            "structuredContent": value,
                            "isError": false,
                        }),
                    )
                }
                Err(err) => jsonrpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": format!("{}: {}", err.code, err.message) }],
                        "isError": true,
                    }),
                ),
            }
        }
        other => jsonrpc_error(id, -32601, format!("Method not found: {other}")),
    };
    Some(response)
}

/// Run the MCP stdio server loop over any buffered reader and writer until EOF.
pub fn serve_stdio<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
    executor: &dyn ToolExecutor,
) -> io::Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        if let Some(response) = handle_message(executor, &line) {
            let encoded = serde_json::to_string(&response)
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
            writeln!(writer, "{encoded}")?;
            writer.flush()?;
        }
    }
    Ok(())
}

/// Entrypoint for `raccoon mcp` invoked before Tauri starts.
/// Returns `Some(exit_code)` when invoked as `raccoon mcp`, else `None`.
pub fn run_mcp_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("mcp") {
        return None;
    }
    let executor = ControlExecutor::from_env();
    let stdin = io::stdin();
    let stdout = io::stdout();
    match serve_stdio(stdin.lock(), stdout.lock(), &executor) {
        Ok(()) => Some(0),
        Err(err) if err.kind() == io::ErrorKind::BrokenPipe => Some(0),
        Err(err) => {
            let _ = writeln!(io::stderr(), "raccoon mcp: {err}");
            Some(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::Mutex;

    struct RecordingExecutor {
        calls: Mutex<Vec<(String, Value)>>,
        fail_tool: Option<String>,
    }

    impl RecordingExecutor {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                fail_tool: None,
            }
        }

        fn failing(tool: &str) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                fail_tool: Some(tool.to_string()),
            }
        }
    }

    impl ToolExecutor for RecordingExecutor {
        fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, ToolError> {
            self.calls.lock().unwrap().push((name.to_string(), arguments.clone()));
            if self.fail_tool.as_deref() == Some(name) {
                return Err(ToolError::new("unavailable", "browser runtime not ready"));
            }
            Ok(json!({
                "tool": name,
                "received": arguments,
                "ok": true
            }))
        }
    }

    #[test]
    fn stdio_session_handles_initialize_notifications_tools_list_and_every_tool_call() {
        let input = [
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "clientInfo": {"name": "claude-code"}}}).to_string(),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}).to_string(),
            json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}).to_string(),
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}).to_string(),
            json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "workspace_diff", "arguments": {"path": "src/main.rs"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "terminal_output", "arguments": {"lines": 50}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "diff_comments", "arguments": {}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "update_progress", "arguments": {"title": "Build", "project": "terminalx", "step": "Running clippy", "step_index": 2, "step_total": 4}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "open_browser_tab", "arguments": {"url": "http://localhost:3000"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "ask_user_question", "arguments": {"question": "Deploy now?", "options": [{"label": "Yes"}, {"label": "No"}]}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": {"name": "projects_list", "arguments": {}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": {"name": "sessions_list", "arguments": {"project": "terminalx"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 12, "method": "tools/call", "params": {"name": "sessions_show", "arguments": {"session": "0198"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 13, "method": "tools/call", "params": {"name": "worktrees_list", "arguments": {}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 14, "method": "tools/call", "params": {"name": "issues_list", "arguments": {"project": "terminalx", "provider": "linear"}}}).to_string(),
        ]
        .join("\n")
            + "\n";

        let exec = RecordingExecutor::new();
        let mut out = Vec::new();
        serve_stdio(Cursor::new(input.as_bytes()), &mut out, &exec).unwrap();

        let lines: Vec<Value> = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();

        // Notification produces no line, so 14 responses total.
        assert_eq!(lines.len(), 14);

        // 1. initialize
        assert_eq!(lines[0]["id"], 1);
        assert_eq!(lines[0]["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(lines[0]["result"]["serverInfo"]["name"], "terminalx");
        assert!(lines[0]["result"]["capabilities"]["tools"].is_object());

        // 2. ping
        assert_eq!(lines[1]["id"], 2);
        assert_eq!(lines[1]["result"], json!({}));

        // 3. tools/list
        assert_eq!(lines[2]["id"], 3);
        let tools = lines[2]["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), TOOL_COUNT as usize);
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, TOOL_NAMES.to_vec());

        // 4..14. tools/call for every tool
        for (idx, expected) in TOOL_NAMES.iter().enumerate() {
            let resp = &lines[3 + idx];
            assert_eq!(resp["id"], (4 + idx) as i64);
            assert_eq!(resp["result"]["isError"], false);
            assert_eq!(resp["result"]["structuredContent"]["tool"], *expected);
            assert_eq!(resp["result"]["content"][0]["type"], "text");
        }

        let recorded = exec.calls.lock().unwrap();
        assert_eq!(recorded.len(), TOOL_NAMES.len());
        assert_eq!(recorded[3].0, "update_progress");
        assert_eq!(recorded[3].1["step_index"], 2);
        assert_eq!(recorded[3].1["step_total"], 4);
    }

    #[test]
    fn protocol_errors_and_tool_errors_follow_jsonrpc_and_mcp_shapes() {
        let exec = RecordingExecutor::failing("open_browser_tab");

        // Parse error
        let parse_err = handle_message(&exec, "{not json").unwrap();
        assert_eq!(parse_err["error"]["code"], -32700);

        // Unknown method
        let method_err = handle_message(&exec, r#"{"jsonrpc":"2.0","id":10,"method":"resources/list"}"#).unwrap();
        assert_eq!(method_err["error"]["code"], -32601);

        // Unknown tool
        let unknown_tool = handle_message(&exec, r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"does_not_exist","arguments":{}}}"#).unwrap();
        assert_eq!(unknown_tool["error"]["code"], -32602);

        // Tool execution error returns MCP result with isError: true
        let tool_err = handle_message(&exec, r#"{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"open_browser_tab","arguments":{"url":"http://localhost:3000"}}}"#).unwrap();
        assert_eq!(tool_err["id"], 12);
        assert_eq!(tool_err["result"]["isError"], true);
        assert!(tool_err["result"]["content"][0]["text"].as_str().unwrap().contains("browser runtime not ready"));
    }

    #[test]
    fn a_workspace_tool_goes_to_its_own_handler_with_where_it_was_called_from() {
        let caller = json!({"session": "s1", "tab": "t1", "cwd": "/work"});
        let (command, params) = control_request("workspace_diff", json!({"path": "src/main.rs"}), caller.clone());
        assert_eq!(command, "mcp.workspace_diff");
        assert_eq!(params, json!({"path": "src/main.rs", "caller": caller}));
    }

    #[test]
    fn a_listing_tool_is_the_command_terminalx_sends_with_only_that_commands_arguments() {
        let caller = json!({"session": "s1", "tab": "t1", "cwd": "/work"});
        let sent = |name: &str, arguments: Value| control_request(name, arguments, caller.clone());
        assert_eq!(sent("projects_list", json!({})), ("projects.list".to_string(), json!({})));
        assert_eq!(sent("sessions_show", json!({"session": "0198"})), ("sessions.show".to_string(), json!({"session": "0198"})));
        assert_eq!(sent("worktrees_list", json!({"project": "api"})), ("worktrees.list".to_string(), json!({"project": "api"})));
        assert_eq!(
            sent("issues_list", json!({"project": "api", "provider": "linear", "assignedToMe": true, "team": "T1", "search": "crash"})),
            ("issues.list".to_string(), json!({"project": "api", "provider": "linear", "assignedToMe": true, "team": "T1", "search": "crash"})),
        );
        // What the command takes but the tool does not offer is dropped: every
        // paired machine's sessions, another worktree's, and a claimed caller.
        assert_eq!(
            sent("sessions_list", json!({"project": "api", "archived": true, "allMachines": true, "worktree": "/elsewhere", "caller": {"session": "other"}})),
            ("sessions.list".to_string(), json!({"project": "api", "archived": true})),
        );
        // Arguments that are not an object are no arguments.
        assert_eq!(sent("projects_list", json!("everything")), ("projects.list".to_string(), json!({})));
    }

    #[test]
    fn every_listing_tool_is_offered_reads_only_and_describes_the_arguments_it_passes_on() {
        let tools = tool_definitions();
        for (tool, command, passed) in LISTING_TOOLS {
            assert!(TOOL_NAMES.contains(&tool), "{tool} is not offered");
            assert!(crate::control::is_read_only_command(command), "{command} is not a read-only command");
            let schema = &tools.iter().find(|defined| defined["name"] == tool).unwrap_or_else(|| panic!("{tool} is not described"))["inputSchema"];
            let mut offered: Vec<&str> = schema["properties"].as_object().unwrap().keys().map(String::as_str).collect();
            let mut forwarded = passed.to_vec();
            offered.sort_unstable();
            forwarded.sort_unstable();
            assert_eq!(offered, forwarded, "{tool}: the arguments it describes are the ones it passes on");
        }
    }

    #[test]
    fn claude_mcp_config_points_to_raccoon_mcp_stdio() {
        let cfg = claude_mcp_config_json(Path::new("/Applications/TerminalX.app/Contents/MacOS/raccoon"));
        let server = &cfg["mcpServers"]["terminalx"];
        assert_eq!(server["type"], "stdio");
        assert_eq!(server["command"], "/Applications/TerminalX.app/Contents/MacOS/raccoon");
        assert_eq!(server["args"], json!(["mcp"]));
    }
}
