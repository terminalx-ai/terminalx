//! Built-in TerminalX MCP stdio server (`raccoon mcp`, PRO-229).
//!
//! Exposes 11 tools over newline-delimited JSON-RPC 2.0 on stdin/stdout so
//! Claude Code (`--mcp-config`) and Codex (`[mcp_servers.terminalx]`) can invoke
//! TerminalX directly from their native tool lists: six that act on the calling
//! tab's own workspace, and five that read what the `terminalx` command line
//! lists (projects, sessions, worktrees, issues). Four more start, prompt,
//! rename and archive sessions when the person turns them on
//! ([`SESSION_TOOLS`]). Every tool call forwards
//! through the authenticated control API (`crate::control::call`) so it shares
//! the running app's workspace handlers, session scoping, and permissions.

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

/// Registered MCP server name shown in Claude Code, Codex, and the MCP popover.
pub const SERVER_NAME: &str = "terminalx";

/// Number of built-in tools exposed by `raccoon mcp` (12 core + 4 swarm + 7 browser + 6 simulator).
pub const TOOL_COUNT: u32 = TOOL_NAMES.len() as u32;

/// Canonical names of the 4 Swarm MCP tools.
pub const SWARM_TOOL_NAMES: [&str; 4] = [
    "manage_swarm",
    "post_message",
    "read_board",
    "swarm_wait",
];

/// Canonical names of the built-in TerminalX MCP tools.
pub const TOOL_NAMES: [&str; 39] = [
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
    "quota_pace_get",
    "automations_list",
    "automations_create",
    "manage_swarm",
    "post_message",
    "read_board",
    "swarm_wait",
    "browser_tabs",
    "browser_navigate",
    "browser_snapshot",
    "browser_interact",
    "browser_screenshot",
    "browser_eval",
    "browser_inspect",
    "simulator_list",
    "simulator_open",
    "simulator_shutdown",
    "simulator_screenshot",
    "simulator_interact",
    "simulator_app",
    "update_steps",
    "memory_read",
    "memory_search",
    "memory_write",
    "memory_delete",
    "workstream_report_get",
    "workstream_changelog_list",
    "sections_list",
];

/// The tools that only read what `terminalx` lists: each is one control
/// command, named here with the arguments it passes on. The command is sent
/// under its own name, so the app holds it to the rules it holds
/// `terminalx projects list` and the rest to when a tab's agent runs them.
/// An argument that is not listed is dropped, not forwarded.
const LISTING_TOOLS: [(&str, &str, &[&str]); 10] = [
    ("projects_list", "projects.list", &[]),
    ("sessions_list", "sessions.list", &["project", "archived", "quick"]),
    ("sessions_show", "sessions.show", &["session"]),
    ("worktrees_list", "worktrees.list", &["project"]),
    ("issues_list", "issues.list", &["project", "provider", "assignedToMe", "team", "search"]),
    ("quota_pace_get", "quota.pace", &["range"]),
    ("workstream_report_get", "workstreams.report.get", &["sectionId"]),
    ("workstream_changelog_list", "workstreams.changelog.list", &["sectionId", "kind", "limit", "before"]),
    ("sections_list", "sections.list", &[]),
    ("automations_list", "automations.list", &["project", "includeDuties"]),
];

/// Arguments forwarded by in-tab `automations_create` directly to `automations.create`.
/// Left out on purpose (matching `SESSION_TOOLS`): raw `projectPath` (must name a registered
/// `project`), `mode` (clamped to the calling tab's effective permission mode), shell `precheck`,
/// and Autopilot `pipeline` merge switches.
const AUTOMATION_CREATE_ARGS: &[&str] = &[
    "name",
    "enabled",
    "project",
    "harness",
    "agent",
    "model",
    "effort",
    "prompt",
    "workspace",
    "sessionId",
    "reuseSession",
    "archiveOnComplete",
    "keepLatestRunVisible",
    "baseRef",
    "schedule",
    "missedRunGraceMinutes",
    "runTimeoutMinutes",
    "issueTrigger",
    "eventTrigger",
];

/// Tools that start, prompt, rename, organize or archive sessions. They are offered only
/// while Settings → Experimental → "Let agents start and prompt sessions" is
/// on (`agent_session_tools_mcp`). Like the listing tools, each is one control
/// command sent under its own name with only the arguments named here, so the
/// app holds it to the rules it holds `terminalx sessions create` and the rest
/// to when a tab's agent runs them: a tab in plan, manual or accept-edits mode
/// runs none of them, and a run's worker cannot start or archive sessions.
/// Left out on purpose: the permission mode, the account and the folder of a
/// new session, who started it, and the issue pipeline's merge switches.
const SESSION_TOOLS: [(&str, &str, &[&str]); 9] = [
    ("sessions_create", "sessions.create", &["project", "quick", "agent", "prompt", "title", "useWorktree", "model", "effort", "issue", "provider"]),
    ("send_prompt", "send", &["target", "text"]),
    ("sessions_rename", "sessions.rename", &["session", "title"]),
    ("sessions_archive", "sessions.archive", &["sessions"]),
    ("workstream_report_publish", "workstreams.report.publish", &["sectionId", "goal", "finishLine", "cadenceNote", "milestones"]),
    ("workstream_changelog_append", "workstreams.changelog.append", &["sectionId", "kind", "summary", "detail"]),
    ("sections_manage", "sections.manage", &["action", "id", "name", "emoji", "sessionIds", "sectionId", "by", "priority", "basis", "managerSessionIds", "state", "compactSidebar", "quotaShareTarget", "editId"]),
    ("sessions_status", "sessions.status", &["session", "status"]),
    ("sessions_pin", "sessions.pin", &["session", "pinned"]),
];

/// What the server reads from the tab's environment: which session and tab
/// ask, the control socket, the tab's scoped token, and the TerminalX home.
/// An agent that passes a server only the variables it names (Codex) is
/// given these names.
pub const TAB_ENV_VARS: [&str; 5] = [
    "RACCOON_SESSION_ID",
    "RACCOON_TAB_ID",
    crate::hooks::CONTROL_SOCKET_ENV,
    crate::hooks::CONTROL_TOKEN_ENV,
    "TERMINALX_HOME",
];

/// Number of session tools added when the setting is on.
pub const SESSION_TOOL_COUNT: u32 = 9;

/// The tools `tools/list` offers with explicit `session_tools` and
/// `portfolio_tools` (`experimental.portfolio`) feature flags.
pub fn tool_count_with_flags(session_tools: bool, portfolio_tools: bool) -> u32 {
    let base = TOOL_NAMES
        .iter()
        .filter(|name| portfolio_tools || !is_portfolio_tool(name))
        .count();
    let session = if session_tools {
        SESSION_TOOLS
            .iter()
            .filter(|(name, _, _)| portfolio_tools || !is_portfolio_tool(name))
            .count()
    } else {
        0
    };
    (base + session) as u32
}

/// The tools `tools/list` offers with the session tools on or off, respecting
/// the current `experimental.portfolio` setting.
pub fn tool_count(session_tools: bool) -> u32 {
    tool_count_with_flags(
        session_tools,
        crate::store::settings::load_arc().experimental.portfolio,
    )
}

/// Whether the session tools are offered: the setting is on and the server
/// runs with its tab's own scoped control token. Unpaused full-access bot tabs
/// also receive session tools live via `ToolExecutor::bot_session_tools_authorized`
/// (verified server-side against the HMAC-authenticated tab token).
pub fn session_tools_offered(turned_on: bool, control_token: Option<&str>) -> bool {
    turned_on && control_token.is_some_and(crate::hooks::is_tab_token)
}

fn is_session_tool(name: &str) -> bool {
    SESSION_TOOLS.iter().any(|(tool, _, _)| *tool == name)
}

const DEFAULT_PROTOCOL_VERSION: &str = "2024-11-05";
const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the app waits for the person to answer an `ask_user_question` card.
pub(crate) const QUESTION_TIMEOUT: Duration = Duration::from_secs(600);
/// The tool call's own deadline outlives the app's wait, so the agent gets the
/// designed `timed_out` result instead of a bare "app reply timed out".
const QUESTION_CALL_TIMEOUT: Duration = Duration::from_secs(QUESTION_TIMEOUT.as_secs() + 30);
const CREATE_CALL_TIMEOUT: Duration = Duration::from_secs(60);
const MEDIA_CONTROL_TIMEOUT: Duration = Duration::from_secs(90);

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

/// Tab identity and control environment variables forwarded explicitly into ACP
/// MCP server descriptors so ACP agents that sanitize child MCP environments
/// still deliver the tab's scoped control token, socket, and TerminalX home.
pub const ACP_FORWARDED_ENV_VARS: [&str; 7] = [
    "RACCOON_SESSION_ID",
    "RACCOON_TAB_ID",
    crate::hooks::CONTROL_SOCKET_ENV,
    crate::hooks::CONTROL_TOKEN_ENV,
    crate::hooks::SOCKET_ENV,
    crate::hooks::TOKEN_ENV,
    "TERMINALX_HOME",
];

/// The same server for an ACP agent's `session/new` and `session/load`, in
/// ACP's stdio shape. Like the Claude and Codex entries it names no variables:
/// the server reads the tab's session, tab and control socket from the
/// environment the agent was started with, as every process it runs does.
pub fn acp_mcp_servers(exe: &Path) -> Vec<Value> {
    acp_mcp_servers_with_env(exe, &std::collections::BTreeMap::new())
}

/// Build the ACP stdio MCP server entry for `session/new`, `session/load`, and
/// `session/resume`, forwarding TerminalX control and identity variables found
/// in `env` as `{"name", "value"}` entries so ACP servers that sanitize child
/// MCP environments still deliver the tab's scoped token and control socket.
pub fn acp_mcp_servers_with_env(
    exe: &Path,
    env: &std::collections::BTreeMap<String, String>,
) -> Vec<Value> {
    let forwarded: Vec<Value> = ACP_FORWARDED_ENV_VARS
        .iter()
        .filter_map(|&key| {
            env.get(key)
                .filter(|v| !v.is_empty())
                .map(|val| json!({ "name": key, "value": val }))
        })
        .collect();
    vec![json!({
        "name": SERVER_NAME,
        "command": exe.to_string_lossy(),
        "args": ["mcp"],
        "env": forwarded,
    })]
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

/// Portfolio/workstream/quota/sidebar MCP tools gated behind `experimental.portfolio` (default OFF).
pub const PORTFOLIO_TOOL_NAMES: [&str; 9] = [
    "quota_pace_get",
    "workstream_report_get",
    "workstream_changelog_list",
    "sections_list",
    "workstream_report_publish",
    "workstream_changelog_append",
    "sections_manage",
    "sessions_status",
    "sessions_pin",
];

fn is_portfolio_tool(name: &str) -> bool {
    PORTFOLIO_TOOL_NAMES.contains(&name)
}

/// Tool descriptors `tools/list` returns: the built-in tools, then the session
/// tools when they are on, respecting the current `experimental.portfolio` setting.
pub fn offered_tools(session_tools: bool) -> Vec<Value> {
    offered_tools_with_flags(
        session_tools,
        crate::store::settings::load_arc().experimental.portfolio,
    )
}

/// Tool descriptors `tools/list` returns with explicit `session_tools` and
/// `portfolio_tools` (`experimental.portfolio`) feature flags.
pub fn offered_tools_with_flags(session_tools: bool, portfolio_tools: bool) -> Vec<Value> {
    let mut tools = tool_definitions();
    if session_tools {
        tools.extend(session_tool_definitions());
    }
    if !portfolio_tools {
        tools.retain(|tool| {
            tool.get("name")
                .and_then(Value::as_str)
                .is_none_or(|name| !is_portfolio_tool(name))
        });
    }
    tools
}

/// Descriptors of the session tools ([`SESSION_TOOLS`]).
pub fn session_tool_definitions() -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "sessions_create",
            "description": "Start a new TerminalX session, as `terminalx sessions create` does: an agent working on a prompt in a project, or a quick chat with no project. The new session is recorded as started by this one.",
            "inputSchema": {
                "type": "object",
                "required": ["agent"],
                "properties": {
                    "project": { "type": "string", "description": "The project to work in: its id, name or folder. Not with `quick`." },
                    "quick": { "type": "boolean", "description": "When true, start a quick chat, which has no project." },
                    "agent": { "type": "string", "description": "The agent to run, such as claude or codex." },
                    "prompt": { "type": "string", "description": "What the new session should do. Required unless it starts from an issue." },
                    "title": { "type": "string", "description": "The session's title." },
                    "useWorktree": { "type": "boolean", "description": "Work in a new git worktree of the project (the default); false works in the project's main checkout. Not with `quick`." },
                    "model": { "type": "string", "description": "The model to use; the agent's default when absent." },
                    "effort": { "type": "string", "description": "The reasoning effort, where the agent has one." },
                    "issue": { "type": "string", "description": "An issue to work on: its number, key or URL." },
                    "provider": { "type": "string", "enum": ["github", "linear", "jira"], "description": "Where the issue lives. Only with `issue`. A Jira issue's session has no Autopilot run." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "send_prompt",
            "description": "Send a prompt to another TerminalX session's agent tab, as `terminalx send` does. A tab cannot prompt itself; avoid sessions prompting each other back and forth.",
            "inputSchema": {
                "type": "object",
                "required": ["target", "text"],
                "properties": {
                    "target": { "type": "string", "description": "A session's id (its active agent tab) or a tab's id, from sessions_list or sessions_show." },
                    "text": { "type": "string", "description": "The prompt." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_rename",
            "description": "Rename a TerminalX session, as `terminalx sessions rename` does.",
            "inputSchema": {
                "type": "object",
                "required": ["session", "title"],
                "properties": {
                    "session": { "type": "string", "description": "The session's id, or the start of it." },
                    "title": { "type": "string", "description": "The new title." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_archive",
            "description": "Archive TerminalX sessions, as `terminalx sessions archive` does. Nothing is deleted; an archived session can be restored.",
            "inputSchema": {
                "type": "object",
                "required": ["sessions"],
                "properties": {
                    "sessions": { "type": "array", "items": { "type": "string" }, "minItems": 1, "description": "The sessions' ids, or the start of each." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "workstream_report_publish",
            "description": "Publish or update a structured workstream report (goal, finish line, cadence note, and milestones). Requires Workstream Manager scope for that section or Portfolio Manager scope. Automatically records report_updated and milestone_done changelog entries.",
            "inputSchema": {
                "type": "object",
                "required": ["sectionId", "goal", "finishLine"],
                "properties": {
                    "sectionId": { "type": "string", "minLength": 1, "description": "The local section id of the workstream." },
                    "goal": { "type": "string", "minLength": 1, "description": "Concise goal statement for the workstream." },
                    "finishLine": { "type": "string", "minLength": 1, "description": "Concrete definition of done / finish line." },
                    "cadenceNote": { "type": "string", "description": "Optional note on review cadence or staffing." },
                    "milestones": {
                        "type": "array",
                        "description": "Structured milestones for the workstream.",
                        "items": {
                            "type": "object",
                            "required": ["title", "status"],
                            "properties": {
                                "id": { "type": "string", "description": "Optional stable milestone id; auto-generated when omitted." },
                                "title": { "type": "string", "minLength": 1 },
                                "status": { "type": "string", "enum": ["not_started", "in_progress", "done", "blocked"] },
                                "estHoursLeft": { "type": "number", "minimum": 0 },
                                "basis": { "type": "string", "description": "Evidence, PR, commit, or estimate basis." },
                                "updatedAt": { "type": "string" }
                            },
                            "additionalProperties": false
                        }
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "workstream_changelog_append",
            "description": "Append a structured decision, priority change, quota rebalance, milestone, or audit entry to the workstream changelog. Requires Workstream Manager scope for the named section or Portfolio Manager scope.",
            "inputSchema": {
                "type": "object",
                "required": ["kind", "summary"],
                "properties": {
                    "sectionId": { "type": "string", "description": "Optional workstream section id (required for non-Portfolio-Manager callers)." },
                    "kind": {
                        "type": "string",
                        "enum": ["priority_change", "quota_rebalance", "milestone_done", "report_updated", "sidebar_edit", "decision"],
                        "description": "Changelog event category."
                    },
                    "summary": { "type": "string", "minLength": 1, "description": "Short single-line headline for the changelog entry." },
                    "detail": { "type": "string", "description": "Optional detailed explanation or context." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sections_manage",
            "description": "Manage unified sidebar workstream sections (`create`, `rename`, `emoji`, `reorder`, `set_priority`, `set_managers`, `set_state`, `set_compact`, `move_sessions`, `delete`, `revert`). Role-scoped: workstream managers may curate their own section; Portfolio Manager has global scope. Every edit is undoable.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["create", "rename", "emoji", "reorder", "set_priority", "set_managers", "set_state", "set_compact", "set_quota_share", "move_sessions", "delete", "revert"],
                        "description": "Sidebar section action."
                    },
                    "id": { "type": "string", "description": "Section id for rename, emoji, reorder, set_priority, set_managers, set_state, set_compact, or delete." },
                    "name": { "type": "string", "description": "Section name for create or rename." },
                    "emoji": { "type": ["string", "null"], "description": "Optional emoji mark for create or emoji (null clears)." },
                    "sessionIds": { "type": "array", "items": { "type": "string" }, "description": "Session ids for create or move_sessions." },
                    "sectionId": { "type": ["string", "null"], "description": "Target section id for move_sessions (null ungroups back to project)." },
                    "by": { "type": "integer", "enum": [-1, 1], "description": "Direction (-1 up, 1 down) for reorder." },
                    "priority": { "type": ["integer", "null"], "minimum": 1, "description": "Standing priority rank (1 = highest, null clears) for set_priority." },
                    "basis": { "type": ["string", "null"], "description": "Short rationale for set_priority." },
                    "managerSessionIds": { "type": "array", "items": { "type": "string" }, "description": "Manager session ids for set_managers." },
                    "state": { "type": "string", "enum": ["active", "paused", "completed", "queued"], "description": "Workstream state for set_state." },
                    "compactSidebar": { "type": "boolean", "description": "Fold idle/done worker rows in sidebar for set_compact." },
                    "quotaShareTarget": { "type": ["number", "null"], "minimum": 0, "maximum": 1, "description": "Target quota share (0.0 to 1.0, or null to clear) for set_quota_share." },
                    "editId": { "type": "string", "description": "Prior sidebar edit id for revert." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_status",
            "description": "Set a session's manual workflow status (`backlog`, `in_progress`, `in_review`, `done`, or `canceled`).",
            "inputSchema": {
                "type": "object",
                "required": ["session", "status"],
                "properties": {
                    "session": { "type": "string", "description": "The session's id, or the start of it." },
                    "status": { "type": "string", "enum": ["backlog", "in_progress", "in_review", "done", "canceled"], "description": "Workflow status to set." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_pin",
            "description": "Pin or unpin a TerminalX session in the sidebar.",
            "inputSchema": {
                "type": "object",
                "required": ["session"],
                "properties": {
                    "session": { "type": "string", "description": "The session's id, or the start of it." },
                    "pinned": { "type": "boolean", "description": "True to pin (default), false to unpin." }
                },
                "additionalProperties": false
            }
        }),
    ];
    // The app refuses them to a tab in plan, manual or accept-edits mode
    // (`control::SESSION_TOOL_COMMANDS`); the agent reads why up front.
    for tool in &mut tools {
        if let Some(Value::String(description)) = tool.get_mut("description") {
            description.push_str(" Only a tab in auto or bypass-permissions mode may use it; a tab in plan, manual or accept-edits mode is refused.");
        }
    }
    tools
}

fn publish_overview_schema() -> Value {
    let task_item = json!({
        "type": "object",
        "required": ["id", "title"],
        "additionalProperties": false,
        "properties": {
            "id": { "type": "string", "description": "Unique task identifier (e.g. 't1')." },
            "title": { "type": "string", "description": "Short task title." },
            "owners": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Roster member handles owning this task (must exist on the roster)."
            },
            "state": {
                "type": "string",
                "enum": ["queued", "active", "blocked", "needs_you", "review", "done", "failed"],
                "description": "Task state (`needs_you` = waiting on the person for a decision/approval)."
            },
            "progress": {
                "type": "object",
                "required": ["done", "total"],
                "additionalProperties": false,
                "properties": {
                    "done": { "type": "integer", "minimum": 0 },
                    "total": { "type": "integer", "minimum": 0 }
                }
            },
            "note": { "type": "string", "description": "Optional short note shown under the task." }
        }
    });
    let thread_item = json!({
        "type": "object",
        "required": ["id", "title"],
        "additionalProperties": false,
        "properties": {
            "id": { "type": "string", "description": "Unique thread identifier." },
            "title": { "type": "string", "description": "Thread display title." },
            "goal": { "type": "string", "description": "Optional thread goal." },
            "tasks": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Task IDs from `overview.tasks` belonging to this thread."
            }
        }
    });
    json!({
        "type": "object",
        "description": "Structured overview payload (version 1) for `publish_overview`. Unknown fields are rejected. When a worker posts a `[done]` report, its open tasks move to `review` automatically, and after a `[failed]` report the ones it has alone move to `failed`; publishing again overrides that.",
        "required": ["version"],
        "additionalProperties": false,
        "properties": {
            "version": {
                "type": "integer",
                "const": 1,
                "description": "Schema version (must be 1)."
            },
            "goal": {
                "type": "object",
                "description": "High-level swarm goal object.",
                "required": ["title"],
                "additionalProperties": false,
                "properties": {
                    "title": { "type": "string", "description": "Short goal headline (required)." },
                    "line": { "type": "string", "description": "Optional one-line subtitle or status." }
                }
            },
            "tasks": {
                "type": "array",
                "description": "Tracked tasks displayed on the live swarm overview board.",
                "items": task_item
            },
            "threads": {
                "type": "array",
                "description": "Optional workstreams grouping task IDs.",
                "items": thread_item
            }
        }
    })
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
            "description": "Ask the user a structured question in TerminalX chat and wait for their answer. The result's `status` is `answered`, `skipped`, `timed_out` or `cancelled`; `answered` is true only for `answered`. After `timed_out` the user can still answer: the answer then comes as a message.",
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
            "description": "List a project's open issues from GitHub, Linear or Jira, as `terminalx issues list` does. Read-only.",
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
                        "enum": ["github", "linear", "jira"],
                        "description": "Where the issues live. Defaults to github. jira needs a connected Jira site and the Jira project's key in `team`."
                    },
                    "assignedToMe": {
                        "type": "boolean",
                        "description": "Only the issues assigned to the signed-in person."
                    },
                    "team": {
                        "type": "string",
                        "description": "Linear: the team's id. Jira: the project's key, such as ENG; required."
                    },
                    "search": {
                        "type": "string",
                        "description": "Only the issues that match this text."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "quota_pace_get",
            "description": "Return the 7-day reset-aware quota pace report across providers/accounts and 100%-reconciled hourly per-workstream burn attribution. Read-only.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "range": {
                        "type": "string",
                        "enum": ["6h", "24h", "7d"],
                        "description": "Lookback range for burn pace and sparkline buckets (defaults to 6h)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "automations_list",
            "description": "List saved TerminalX automations (scheduled, GitHub issue, Linear issue, Jira issue, or GitHub PR triggers), as `terminalx automations list` does. Read-only.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": {
                        "type": "string",
                        "description": "Only this project's automations: its id, name or folder."
                    },
                    "includeDuties": {
                        "type": "boolean",
                        "description": "Include bot duties alongside standalone automations (default false)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "automations_create",
            "description": "Create a new TerminalX automation through the live app, as `terminalx automations create` does (holds the live write lock, refreshes the UI via `automations_changed`, and clears source seen state so the live scheduler initializes \"Start from now\" PR/event baselines on its next poll). Only a tab in auto or bypass-permissions mode may use it.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "prompt"],
                "properties": {
                    "name": { "type": "string", "description": "Automation display name." },
                    "enabled": { "type": "boolean", "description": "Start enabled (default true)." },
                    "project": { "type": "string", "description": "Registered project id, name, or folder path." },
                    "harness": { "type": "string", "description": "Agent harness id (e.g. `claude`, `codex`, `opencode`, `gemini`)." },
                    "agent": { "type": "string", "description": "Alias for `harness`." },
                    "model": { "type": "string", "description": "Optional model id override." },
                    "effort": { "type": "string", "description": "Optional reasoning effort." },
                    "prompt": { "type": "string", "description": "Prompt sent to the agent when the automation runs." },
                    "workspace": { "type": "string", "enum": ["newWorktree", "session"], "description": "Workspace mode (default `newWorktree`, or `session` when `sessionId` is provided)." },
                    "sessionId": { "type": "string", "description": "Target session id when `workspace` is `session`." },
                    "reuseSession": { "type": "boolean", "description": "Reuse the target session across runs (`workspace: session` only)." },
                    "archiveOnComplete": { "type": "boolean", "description": "Archive each run's session when it completes." },
                    "keepLatestRunVisible": { "type": "boolean", "description": "Keep the newest completed run's session visible in the sidebar." },
                    "baseRef": { "type": "string", "description": "Optional git base ref for new worktrees." },
                    "schedule": { "type": "object", "description": "Schedule object (`kind`: `preset`|`cron`|`once`, `preset`, `cron`, `hour`, `minute`, `weekdays`, `timezone`, `dtstart`). In `cron`, days of the week count from 1 (Sunday) to 7 (Saturday) and 0 is refused: write them as names, for example `0 9 * * MON-FRI`. Auto-defaulted when `eventTrigger` or `issueTrigger` is provided." },
                    "eventTrigger": { "type": "object", "description": "Event trigger (`source`: `{ kind: \"githubPullRequest\"|\"linearIssue\"|\"githubIssue\"|\"jiraIssue\", ... }`, `pollIntervalMinutes`, `maxRunsPerTick`, `maxRunsPerDay`)." },
                    "issueTrigger": { "type": "object", "description": "GitHub issue search trigger (`provider`: \"github\", `repo`, `query`, `pollIntervalMinutes`, `maxRunsPerTick`, `runOnExisting`, `report`, `maxRunsPerDay`)." },
                    "missedRunGraceMinutes": { "type": "integer", "minimum": 0, "description": "Grace window in minutes for missed scheduled runs (default 60)." },
                    "runTimeoutMinutes": { "type": "integer", "minimum": 1, "maximum": 1440, "description": "Optional per-run timeout in minutes (1–1440)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "manage_swarm",
            "description": "Manage a live TerminalX swarm: inspect live roster status (`status`), spawn a new worker tab with an assignment brief and optional heterogeneous `agent`/`model`/`effort`/`machine`/`project` (`add`, coordinator only), permanently kill a worker and cancel its active turn (`kill`, coordinator only), publish a validated structured overview (`publish_overview`, coordinator only), rename the swarm (`title`, coordinator only), or switch a member's `model`, `agent`, or `effort` (`model`). Batching guidance: avoid batching `publish_overview` together with multiple large `action='add'` worker briefs in one parallel turn (prefer 1-2 worker spawns per turn) to prevent oversized streaming function-call payloads.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["status", "add", "kill", "publish_overview", "title", "model"],
                        "description": "Swarm management action to execute."
                    },
                    "name": {
                        "type": "string",
                        "description": "Worker handle (or base name prefix when `n` or `tasks` is set; lowercase alphanumeric, '-', '_'; required for `add` and `kill`, optional target for `model` defaulting to caller)."
                    },
                    "n": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 16,
                        "description": "Optional number of homogeneous worker copies to spawn (`<name>-1` through `<name>-<n>`) for `add`. Mutually exclusive with `tasks`."
                    },
                    "tasks": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 16,
                        "items": { "type": "string" },
                        "description": "Optional per-worker target slices (`<name>-1` through `<name>-<len(tasks)>`) for `add`, each combined with `brief`. Mutually exclusive with `n`."
                    },
                    "brief": {
                        "type": "string",
                        "description": "Public assignment brief posted on the board and dispatched to the new worker tab (required for `add`)."
                    },
                    "role": {
                        "type": "string",
                        "description": "Optional display role label for a newly added worker."
                    },
                    "agent": {
                        "type": "string",
                        "description": "Optional agent/harness override for `add` or `model` (for example `claude`, `codex`, `antigravity`, `opencode`, `gemini`, or `acp:<id>`). Omit on `add` to inherit the configured default worker agent or coordinator harness."
                    },
                    "harness": {
                        "type": "string",
                        "description": "Alias for `agent`."
                    },
                    "model": {
                        "type": "string",
                        "description": "Model override for `add` or new model for `model`. Omit on `add` to inherit the coordinator's active model or configured default worker model."
                    },
                    "effort": {
                        "type": "string",
                        "enum": ["low", "medium", "high", "xhigh", "max"],
                        "description": "Optional reasoning effort override for `add` or `model` (`low`, `medium`, `high`, `xhigh`, or `max`)."
                    },
                    "machine": {
                        "type": "string",
                        "description": "Optional execution target for `add`: `local`, `auto`, `machine:<id>`, `ssh:<host>`, `cloud:<org>:<ws>`, or `cloud-vm:<id>`."
                    },
                    "machine_target": {
                        "description": "Alias for `machine` (target token string or `{ kind, hostId, label? }` object)."
                    },
                    "machineTarget": {
                        "description": "CamelCase alias for `machine_target`."
                    },
                    "project": {
                        "type": "string",
                        "description": "Optional target project path or identifier for remote/cross-project worker dispatch on `add`."
                    },
                    "workspace": {
                        "type": "string",
                        "enum": ["inherit", "share", "branch"],
                        "description": "Workspace mode for `add` (defaults to orchestrator.swarmWorkspaceMode). `inherit` and `share` work in the swarm's root (`root_dir`, by default the coordinator's workspace) or in `cwd`, with no new worktree; `branch` creates a worktree on a new branch from `base`."
                    },
                    "workspace_mode": {
                        "type": "string",
                        "enum": ["inherit", "share", "branch"],
                        "description": "Alias for `workspace`."
                    },
                    "owned_slice": {
                        "type": "string",
                        "description": "Optional concise summary of the files/paths owned by the worker."
                    },
                    "cwd": {
                        "type": "string",
                        "description": "Optional for `add`: an existing worktree of the same repository (for git swarms) or a child directory/repository inside the swarm's root (for non-git / multi-repo parent folders) for the worker to work in, instead of the coordinator's workspace (no need to tell it to cd)."
                    },
                    "base": {
                        "type": "string",
                        "description": "Optional for `add` with workspace `branch`: the ref the worker's new branch starts from (default `origin/main`)."
                    },
                    "include_briefs": {
                        "type": "boolean",
                        "description": "Optional for `status`: include each member's brief in the roster (default false)."
                    },
                    "include_killed": {
                        "type": "boolean",
                        "description": "Optional for `status`: include killed members in the roster (default false)."
                    },
                    "thread_id": {
                        "type": "string",
                        "description": "Optional goal thread id for the worker's brief."
                    },
                    "title": {
                        "type": "string",
                        "description": "Swarm title when auto-registering as @coordinator or renaming via `action='title'`."
                    },
                    "goal": {
                        "type": "string",
                        "description": "Optional swarm goal when auto-registering this tab as @coordinator."
                    },
                    "root_dir": {
                        "type": "string",
                        "description": "Optional target repository or worktree directory when auto-registering this tab as @coordinator (defaults to the coordinator tab's cwd)."
                    },
                    "overview": publish_overview_schema()
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "post_message",
            "description": "Post a message to the shared swarm message board. Author identity is assigned by the host from your tab token. Mention @name, @prefix, @#channel, or @all to wake parked members.",
            "inputSchema": {
                "type": "object",
                "required": ["text"],
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Message text to post to the swarm board."
                    },
                    "thread_id": {
                        "type": "string",
                        "description": "Optional goal thread id to associate with this message."
                    },
                    "reply_to_seq": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional sequence number of an earlier board message being replied to."
                    },
                    "channel": {
                        "type": "string",
                        "description": "Optional named channel for this message."
                    },
                    "tags": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional short tags attached to this message."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_board",
            "description": "Read visible messages from the shared swarm message board after `since`, oldest first, and return `{ messages, head, more, roster, killedCount, swarmUrl }`. Only what is returned counts as read. When `more` is true, call it again with `since` set to the last `seq` you got. By default `roster` is compact (live members only, omitting full `brief` text); pass `include_briefs: true` or `include_killed: true` when needed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "since": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Return messages with sequence number strictly greater than `since` (default: what you have not read yet, or the newest messages when you have read all). Messages you have not read come first, also when they are older than `since`."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "description": "Optional maximum number of messages to return. Long messages can make it fewer."
                    },
                    "include_briefs": {
                        "type": "boolean",
                        "description": "When true, include each member's full assignment `brief` in `roster` (default false)."
                    },
                    "include_killed": {
                        "type": "boolean",
                        "description": "When true, include killed members in `roster` (default false)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "swarm_wait",
            "description": "Park this swarm member until relevant board messages arrive, then end your turn immediately so the host resumes you automatically without polling. If a delivered wake is still unread, it returns those messages with `parked: false` instead (your read cursor then covers them): act on them, then call swarm_wait again.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "since": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Highest sequence number you have read (defaults to your current read cursor)."
                    },
                    "mentions_only": {
                        "type": "boolean",
                        "description": "When true (default), wake only for @mentions/@prefix/@#channel/@all; when false, wake for any visible board post."
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["mentions", "anything"],
                        "description": "Optional explicit wake mode (`mentions` or `anything`)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_tabs",
            "description": "Manage TerminalX built-in browser tabs for this workspace: list open tabs, inspect current tab, switch active tab, or close a tab.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["list", "current", "switch", "close"] },
                    "page": { "type": "string", "description": "Optional browser page id (bp-...)." },
                    "index": { "type": "integer", "minimum": 0, "description": "Optional 0-based tab index in this workspace." },
                    "focus": { "type": "boolean", "description": "When true, bring the tab forward in TerminalX." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_navigate",
            "description": "Navigate the active TerminalX built-in browser tab (goto URL, back, forward, or reload). Creates a tab automatically on goto if none is open.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["goto", "back", "forward", "reload"] },
                    "url": { "type": "string", "description": "Destination URL (required when action is goto)." },
                    "page": { "type": "string", "description": "Optional browser page id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_snapshot",
            "description": "Capture the accessibility tree and interactive element refs (@e1, @e2, ...) of the active TerminalX built-in browser page.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "interactive": { "type": "boolean", "description": "When true, include interactive elements only." },
                    "compact": { "type": "boolean", "description": "When true, return a compact tree." },
                    "depth": { "type": "integer", "minimum": 1, "description": "Optional max tree depth." },
                    "selector": { "type": "string", "description": "Optional CSS selector scoping the snapshot." },
                    "page": { "type": "string", "description": "Optional browser page id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_interact",
            "description": "Interact with elements in the TerminalX built-in browser: click, dblclick, hover, focus, fill, type, select, clear, keypress, scroll, drag, or wait.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["click", "dblclick", "hover", "focus", "fill", "type", "select", "clear", "keypress", "scroll", "drag", "wait"] },
                    "element": { "type": "string", "description": "Element ref from browser_snapshot (e.g. @e1) or selector." },
                    "value": { "type": "string", "description": "Text value for fill or select." },
                    "text": { "type": "string", "description": "Text to type or wait for." },
                    "key": { "type": "string", "description": "Key name for keypress (e.g. Enter, Escape, Tab)." },
                    "direction": { "type": "string", "enum": ["up", "down", "left", "right"], "description": "Scroll direction." },
                    "amount": { "type": "integer", "description": "Scroll distance in pixels." },
                    "from": { "type": "string", "description": "Source ref for drag." },
                    "to": { "type": "string", "description": "Target ref for drag." },
                    "selector": { "type": "string", "description": "CSS selector for scroll or wait." },
                    "url": { "type": "string", "description": "URL pattern for wait." },
                    "ms": { "type": "integer", "description": "Milliseconds to wait." },
                    "timeout": { "type": "integer", "description": "Timeout in milliseconds for wait." },
                    "page": { "type": "string", "description": "Optional browser page id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_screenshot",
            "description": "Take a screenshot of the active TerminalX built-in browser page and return its saved file path.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "full": { "type": "boolean", "description": "Capture full scrollable page when true." },
                    "annotate": { "type": "boolean", "description": "Overlay element reference labels when true." },
                    "format": { "type": "string", "enum": ["png", "jpeg"] },
                    "path": { "type": "string", "description": "Optional output file path." },
                    "page": { "type": "string", "description": "Optional browser page id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_eval",
            "description": "Evaluate a JavaScript expression in the active TerminalX built-in browser page.",
            "inputSchema": {
                "type": "object",
                "required": ["expression"],
                "properties": {
                    "expression": { "type": "string", "description": "JavaScript expression to evaluate." },
                    "page": { "type": "string", "description": "Optional browser page id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_inspect",
            "description": "Inspect console logs, network requests, DOM properties (get), cookies, or web storage in the active TerminalX built-in browser page.",
            "inputSchema": {
                "type": "object",
                "required": ["kind"],
                "properties": {
                    "kind": { "type": "string", "enum": ["console", "network", "get", "cookies", "local_storage", "session_storage"] },
                    "what": { "type": "string", "description": "For kind=get: text|html|value|attr|title|url|count|box|styles." },
                    "element": { "type": "string", "description": "Optional element ref for kind=get." },
                    "name": { "type": "string", "description": "Attribute name for kind=get with what=attr." },
                    "limit": { "type": "integer", "description": "Max entries for console/network." },
                    "clear": { "type": "boolean", "description": "Clear buffer after reading console/network." },
                    "filter": { "type": "string", "description": "Substring filter for network requests." },
                    "key": { "type": "string", "description": "Optional key for local_storage/session_storage." },
                    "page": { "type": "string", "description": "Optional browser page id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "simulator_list",
            "description": "List available and booted iOS Simulators and Android Emulators/devices on this machine, along with platform availability.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "platform": { "type": "string", "enum": ["ios", "android"], "description": "Optional platform filter." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "simulator_open",
            "description": "Boot (if needed) and open an iOS Simulator or Android Emulator live inside TerminalX (docked in the Right Panel Simulator tab by default, or in the bottom-right floating viewport with presentation='floating'). Supports duo view via slot='secondary'.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "device": { "type": "string", "description": "Device UDID, AVD name, adb serial, or name substring (defaults to first booted/available device)." },
                    "platform": { "type": "string", "enum": ["ios", "android"], "description": "Platform of the device." },
                    "slot": { "type": "string", "enum": ["primary", "secondary"], "description": "Slot in the floating simulator ('secondary' opens a side-by-side duo)." },
                    "presentation": { "type": "string", "enum": ["docked", "floating", "panel"], "description": "Show docked inside the Right Panel Simulator tab (default) or in the bottom-right floating viewport ('floating')." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "simulator_shutdown",
            "description": "Stop streaming and power off a running iOS Simulator or Android Emulator.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "device": { "type": "string", "description": "Device UDID, AVD name, adb serial, or name substring." },
                    "platform": { "type": "string", "enum": ["ios", "android"] }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "simulator_screenshot",
            "description": "Capture a screenshot of a booted iOS Simulator or Android Emulator and return its saved file path and pixel dimensions.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "device": { "type": "string", "description": "Device UDID, AVD name, adb serial, or name substring." },
                    "platform": { "type": "string", "enum": ["ios", "android"] },
                    "path": { "type": "string", "description": "Optional output file path." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "simulator_interact",
            "description": "Send touch, swipe, text, hardware button, or rotation input to a running iOS Simulator or Android Emulator.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["tap", "swipe", "type", "button", "rotate"] },
                    "device": { "type": "string", "description": "Device selector." },
                    "platform": { "type": "string", "enum": ["ios", "android"] },
                    "x": { "type": "number", "description": "Tap X coordinate (0..1 normalized or pixels)." },
                    "y": { "type": "number", "description": "Tap Y coordinate (0..1 normalized or pixels)." },
                    "x1": { "type": "number", "description": "Swipe start X." },
                    "y1": { "type": "number", "description": "Swipe start Y." },
                    "x2": { "type": "number", "description": "Swipe end X." },
                    "y2": { "type": "number", "description": "Swipe end Y." },
                    "duration_ms": { "type": "integer", "description": "Swipe duration in milliseconds (default 280)." },
                    "text": { "type": "string", "description": "Text to type." },
                    "button": { "type": "string", "enum": ["home", "back", "recents", "lock", "enter", "backspace", "volume_up", "volume_down"] },
                    "orientation": { "type": "string", "enum": ["portrait", "landscape", "landscape_left", "landscape_right"] }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "simulator_app",
            "description": "Manage apps and device environment on a running iOS Simulator or Android Emulator: open URL/deep link, install app/APK, launch or terminate app, switch dark/light mode, or read recent logs.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["open_url", "install", "launch", "terminate", "appearance", "logs"] },
                    "device": { "type": "string", "description": "Device selector." },
                    "platform": { "type": "string", "enum": ["ios", "android"] },
                    "url": { "type": "string", "description": "URL or deep link for open_url." },
                    "path": { "type": "string", "description": "Path to .app or .apk for install." },
                    "app": { "type": "string", "description": "Bundle ID or Android package name for launch/terminate." },
                    "mode": { "type": "string", "enum": ["dark", "light"], "description": "Theme mode for appearance." },
                    "lines": { "type": "integer", "minimum": 10, "maximum": 500, "description": "Trailing log lines for logs." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "update_steps",
            "description": "Show a live checklist for multi-step work in TerminalX when no native plan or task tool is available. Send the full list at the start and whenever progress changes. Keep titles short and mark only current work in progress.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["steps"],
                "properties": {
                    "steps": {
                        "type": "array", "minItems": 1,
                        "items": {
                            "type": "object",
                            "required": ["title", "status"],
                            "properties": {
                                "title": { "type": "string", "minLength": 1 },
                                "status": { "type": "string", "enum": ["pending", "in_progress", "done", "skipped", "failed"] }
                            },
                            "additionalProperties": false
                        }
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "memory_read",
            "description": "Read shared project memory entries persisted across all agents (Claude, Codex, local models) and sessions working on this project. Pinned entries come first, followed by most recently updated.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "topic": { "type": "string", "description": "Optional topic filter (e.g. architecture, decisions, conventions, gotchas, tasks)." },
                    "tag": { "type": "string", "description": "Optional tag filter." },
                    "pinned_only": { "type": "boolean", "description": "When true, return only pinned memory entries." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Maximum number of entries to return." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "memory_search",
            "description": "Search shared project memory across all topics, titles, tags, and content for this project.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "minLength": 1, "description": "Search terms to match against shared memory entries." },
                    "topic": { "type": "string", "description": "Optional topic filter." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Maximum number of results to return." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "memory_write",
            "description": "Save or update a shared project memory note so other agents (Claude, Codex, local models) and future sessions on this project can recall decisions, conventions, architecture facts, or checkpoints. Passing an existing id or matching (topic, title) updates the entry in place.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "content"],
                "properties": {
                    "id": { "type": "string", "description": "Optional existing memory id to update." },
                    "topic": { "type": "string", "description": "Category/topic slug (default: general). Examples: architecture, decisions, conventions, gotchas, tasks." },
                    "title": { "type": "string", "minLength": 1, "description": "Short summary title for this memory." },
                    "content": { "type": "string", "minLength": 1, "description": "Markdown body containing the durable fact, decision, or checkpoint." },
                    "tags": { "type": "array", "items": { "type": "string" }, "description": "Optional tags for quick filtering." },
                    "pinned": { "type": "boolean", "description": "Pin important entries so they always appear first and in handoff summaries." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "memory_delete",
            "description": "Delete an outdated or superseded shared project memory entry by id.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string", "minLength": 1, "description": "ID of the memory entry to remove." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "workstream_report_get",
            "description": "Read a single workstream report by sectionId, or all workstream reports and the designated Portfolio Manager session id when sectionId is omitted. Read-only.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sectionId": {
                        "type": "string",
                        "description": "Optional workstream section id. Omit to read all workstream reports."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "workstream_changelog_list",
            "description": "List structured workstream changelog entries in reverse chronological order, optionally filtered by sectionId, kind, limit, and before cursor. Read-only.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sectionId": {
                        "type": "string",
                        "description": "Optional workstream section id filter."
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["priority_change", "quota_rebalance", "milestone_done", "report_updated", "sidebar_edit", "decision"],
                        "description": "Optional changelog entry kind filter."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 5000,
                        "description": "Maximum number of entries to return (default 100)."
                    },
                    "before": {
                        "type": "string",
                        "description": "Optional cursor (entry id or RFC3339 timestamp) to paginate older entries."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sections_list",
            "description": "List local sidebar sections and workstream metadata (priority, state, managers, compact mode, member sessions). Read-only.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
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
    if let Some((_, command, passed)) = LISTING_TOOLS.iter().chain(SESSION_TOOLS.iter()).find(|(tool, _, _)| *tool == name) {
        let mut params: serde_json::Map<String, Value> = given.into_iter().filter(|(key, _)| passed.contains(&key.as_str())).collect();
        if name == "sessions_create" {
            // A project session gets its own worktree unless it asks for the
            // project's main checkout, as `terminalx sessions create` has it.
            // A quick chat has neither.
            let quick = params.get("quick").and_then(Value::as_bool).unwrap_or(false);
            let worktree = params.remove("useWorktree").and_then(|value| value.as_bool()).unwrap_or(true);
            if !quick {
                params.insert("useWorktree".into(), json!(worktree));
                params.insert("onMain".into(), json!(!worktree));
            }
            // A new session records the one that asked for it, as `terminalx
            // sessions create` run in a tab does (`cli::started_by`).
            if caller["session"].is_string() {
                params.insert("caller".into(), json!({"session": caller["session"], "tab": caller["tab"]}));
            }
        }
        return (command.to_string(), Value::Object(params));
    }
    if name == "automations_create" {
        let params: serde_json::Map<String, Value> = given
            .into_iter()
            .filter(|(key, _)| AUTOMATION_CREATE_ARGS.contains(&key.as_str()))
            .collect();
        return ("automations.create".to_string(), Value::Object(params));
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

/// Which tools and resources an MCP server instance exposes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpExposureMode {
    /// Default in-tab agent server (`raccoon mcp`): strictly scoped to the
    /// calling tab's workspace, permission mode, and experimental feature flags.
    /// When `portfolio_tools` is `None`, reads `settings.experimental.portfolio`
    /// live on each request so disabling Portfolio revokes tools immediately.
    TabScoped { session_tools: bool, portfolio_tools: Option<bool> },
    /// Full TerminalX parity server for external agents (`terminalx mcp --full`
    /// or `terminalx mcp http`), governed by [`crate::mcp_policy::ExternalMcpPolicy`].
    Full(crate::mcp_policy::ExternalMcpPolicy),
}

fn effective_portfolio_tools(explicit: Option<bool>) -> bool {
    explicit.unwrap_or_else(|| crate::store::settings::load().experimental.portfolio)
}

/// Execution backend for MCP `tools/call`. Production uses [`ControlExecutor`];
/// tests inject deterministic or in-process `ControlService` executors.
pub trait ToolExecutor: Send + Sync {
    fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, ToolError>;

    /// Whether the calling tab is currently authorized by the control server
    /// (using its HMAC-verified tab token and live bot state) to use MCP
    /// session tools automatically as an unpaused full-access bot.
    fn bot_session_tools_authorized(&self) -> bool {
        false
    }
}

/// Routes MCP tool calls to the running TerminalX app over the authenticated
/// control socket (`crate::control::call`).
pub struct ControlExecutor {
    session_id: Option<String>,
    tab_id: Option<String>,
    cwd: Option<String>,
    full_mode: bool,
    /// The longest a wait may take, where the connection would not outlast a longer one.
    longest_wait: Option<u64>,
    /// Whether an app outside started this server, so that TerminalX checks with each request that it was not a tab.
    started_by_an_app: bool,
}

impl ControlExecutor {
    pub fn from_env() -> Self {
        Self::from_env_with_mode(false)
    }

    pub fn full_from_env() -> Self {
        Self { started_by_an_app: true, ..Self::from_env_with_mode(true) }
    }

    /// For apps that connect over HTTP to the server TerminalX itself runs.
    pub fn full_over_http() -> Self {
        Self { longest_wait: Some(crate::mcp_full::MAX_HTTP_WAIT_SECONDS), ..Self::from_env_with_mode(true) }
    }

    fn from_env_with_mode(full_mode: bool) -> Self {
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
            full_mode,
            longest_wait: None,
            started_by_an_app: false,
        }
    }
}

/// `arguments` of a wait that ends in time: `longest` at most.
fn shorter_wait(mut arguments: Value, longest: Option<u64>) -> Value {
    if let (Some(longest), Some(asked)) = (longest, arguments.get("timeoutSeconds").and_then(Value::as_u64)) {
        arguments["timeoutSeconds"] = json!(asked.min(longest));
    }
    arguments
}

fn call_control_chunked_wait(
    command: &str,
    params: &Value,
    timeout: Duration,
) -> Result<crate::control::ControlResponse, crate::control::ControlError> {
    let mut left = params.get("timeoutSeconds").and_then(Value::as_u64).unwrap_or(600);
    let chunk_timeout = Duration::from_secs(crate::cloud_control::WAIT_CHUNK_SECONDS.saturating_add(30)).min(timeout);
    loop {
        let chunk = left.min(crate::cloud_control::WAIT_CHUNK_SECONDS);
        let mut asked = params.clone();
        asked["timeoutSeconds"] = json!(chunk);
        let resp = crate::control::call(command, asked, chunk_timeout)?;
        left = left.saturating_sub(chunk);
        let timed_out = resp.ok
            && resp
                .result
                .as_ref()
                .and_then(|r| r.get("reason"))
                .and_then(Value::as_str)
                == Some("timeout");
        if !timed_out || left == 0 {
            return Ok(resp);
        }
    }
}

impl ControlExecutor {
    /// A request as it is sent: from a server an app started, TerminalX looks whose process that is.
    fn marked(&self, (command, mut params, timeout): (String, Value, Duration)) -> (String, Value, Duration) {
        if self.started_by_an_app {
            params[crate::control::FULL_CONTROL] = json!(true);
        }
        (command, params, timeout)
    }

    fn tab_token_eligible_for_live_bot_session_tools(token: Option<&str>) -> bool {
        token.is_some_and(crate::hooks::is_tab_token) && crate::bots::enabled()
    }
}

impl ToolExecutor for ControlExecutor {
    fn bot_session_tools_authorized(&self) -> bool {
        let token = std::env::var(crate::hooks::CONTROL_TOKEN_ENV).ok();
        if !Self::tab_token_eligible_for_live_bot_session_tools(token.as_deref()) {
            return false;
        }
        crate::control::call("status", json!({}), DEFAULT_CALL_TIMEOUT)
            .ok()
            .filter(|resp| resp.ok)
            .and_then(|resp| resp.result)
            .and_then(|result| result.get("callerBotSessionTools").and_then(Value::as_bool))
            .unwrap_or(false)
    }

    fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, ToolError> {
        // The provider already records the full input on the calling turn.
        // No control socket or second copy of the checklist is needed.
        if name == "update_steps" {
            let valid = arguments["steps"].as_array().is_some_and(|steps| !steps.is_empty() && steps.iter().all(|step| {
                step["title"].as_str().is_some_and(|title| !title.trim().is_empty())
                    && matches!(step["status"].as_str(), Some("pending" | "in_progress" | "done" | "skipped" | "failed"))
            }));
            return if valid {
                Ok(json!({"ok": true}))
            } else {
                Err(ToolError::new("invalid_arguments", "Send a non-empty steps list with a title and status for each step."))
            };
        }
        let caller = json!({
            "session": self.session_id,
            "tab": self.tab_id,
            "cwd": self.cwd,
        });
        let (command, params, timeout) = if self.full_mode {
            let arguments = if name == "wait_session" { shorter_wait(arguments, self.longest_wait) } else { arguments };
            self.marked(crate::mcp_full::full_control_request(name, arguments, caller)?)
        } else {
            let timeout = match name {
                "ask_user_question" => QUESTION_CALL_TIMEOUT,
                // As `terminalx sessions create --issue` allows: the tracker is read
                // and a worktree made before the session exists.
                "sessions_create" | "manage_swarm" | "automations_create" => CREATE_CALL_TIMEOUT,
                "simulator_open" | "simulator_app" | "browser_navigate" | "browser_interact" | "browser_screenshot" => MEDIA_CONTROL_TIMEOUT,
                _ => DEFAULT_CALL_TIMEOUT,
            };
            let (command, params) = control_request(name, arguments, caller);
            (command, params, timeout)
        };
        let result = if command == "cloud.wait" || command == "machine.wait" {
            call_control_chunked_wait(&command, &params, timeout)
        } else {
            crate::control::call(&command, params, timeout)
        };
        match result {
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

/// Process a single JSON-RPC 2.0 message line in tab-scoped mode. Returns
/// `None` for notifications (messages without an `id` field).
pub fn handle_message(executor: &dyn ToolExecutor, line: &str, session_tools: bool) -> Option<Value> {
    handle_message_with_mode(executor, line, McpExposureMode::TabScoped { session_tools, portfolio_tools: None })
}

/// Process a single JSON-RPC 2.0 message line with the chosen [`McpExposureMode`].
pub fn handle_message_with_mode(
    executor: &dyn ToolExecutor,
    line: &str,
    mode: McpExposureMode,
) -> Option<Value> {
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
    handle_json_value_with_mode(executor, msg, mode)
}

/// Process a parsed JSON-RPC 2.0 message value (shared by stdio & Streamable HTTP).
pub fn handle_json_value_with_mode(
    executor: &dyn ToolExecutor,
    msg: Value,
    mode: McpExposureMode,
) -> Option<Value> {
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
            let mut capabilities = json!({
                "tools": {
                    "listChanged": false
                }
            });
            if matches!(mode, McpExposureMode::Full { .. }) {
                capabilities["resources"] = json!({
                    "subscribe": false,
                    "listChanged": false
                });
            }
            let mut result = json!({
                "protocolVersion": protocol_version,
                "capabilities": capabilities,
                "serverInfo": {
                    "name": SERVER_NAME,
                    "version": env!("CARGO_PKG_VERSION"),
                }
            });
            if let McpExposureMode::Full(policy) = mode {
                result["serverInfo"]["title"] = json!("TerminalX");
                result["instructions"] = json!(crate::mcp_full::instructions(policy));
            }
            jsonrpc_result(id, result)
        }
        "ping" => jsonrpc_result(id, json!({})),
        "tools/list" => {
            let tools = match mode {
                McpExposureMode::TabScoped { session_tools, portfolio_tools } => {
                    let effective_session_tools = session_tools || executor.bot_session_tools_authorized();
                    offered_tools_with_flags(effective_session_tools, effective_portfolio_tools(portfolio_tools))
                }
                McpExposureMode::Full(policy) => crate::mcp_full::full_tool_definitions_for_policy(policy),
            };
            jsonrpc_result(id, json!({ "tools": tools }))
        }
        "resources/list" if matches!(mode, McpExposureMode::Full(_)) => {
            jsonrpc_result(id, json!({ "resources": crate::mcp_full::full_resources() }))
        }
        "resources/templates/list" if matches!(mode, McpExposureMode::Full(_)) => {
            jsonrpc_result(
                id,
                json!({ "resourceTemplates": crate::mcp_full::full_resource_templates() }),
            )
        }
        "resources/read" if matches!(mode, McpExposureMode::Full(_)) => {
            let McpExposureMode::Full(policy) = mode else {
                unreachable!();
            };
            let Some(uri) = params.get("uri").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
                return Some(jsonrpc_error(id, -32602, "Invalid params: missing resource uri"));
            };
            match crate::mcp_full::read_full_resource_with_policy(executor, uri, policy) {
                Ok(result) => jsonrpc_result(id, result),
                Err(err) => jsonrpc_error(id, -32602, format!("{}: {}", err.code, err.message)),
            }
        }
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
                return Some(jsonrpc_error(id, -32602, "Invalid params: missing tool name"));
            };
            match mode {
                McpExposureMode::TabScoped { session_tools, portfolio_tools } => {
                    let portfolio_on = effective_portfolio_tools(portfolio_tools);
                    if is_portfolio_tool(name) && !portfolio_on {
                        return Some(jsonrpc_error(
                            id,
                            -32602,
                            format!("Tool {name} is not enabled in this tab: turn on Settings → Experimental → Portfolio & workstreams first."),
                        ));
                    }
                    let effective_session_tools = session_tools || executor.bot_session_tools_authorized();
                    if is_session_tool(name) && !effective_session_tools {
                        return Some(jsonrpc_error(
                            id,
                            -32602,
                            format!("Tool {name} is not enabled in this tab: it needs Settings → Experimental → Let agents start and prompt sessions on, in an agent tab TerminalX started after it was turned on."),
                        ));
                    }
                    if !TOOL_NAMES.contains(&name) && !is_session_tool(name) {
                        return Some(jsonrpc_error(id, -32602, format!("Unknown tool: {name}")));
                    }
                }
                McpExposureMode::Full(policy) => {
                    if !crate::mcp_full::is_known_full_tool(name) {
                        return Some(jsonrpc_error(id, -32602, format!("Unknown tool: {name}")));
                    }
                    let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                    if !arguments.is_object() {
                        return Some(jsonrpc_error(id, -32602, "Invalid params: arguments must be an object"));
                    }
                    if let Err(reason) = crate::mcp_full::validate_full_tool_call_with_policy(name, &arguments, policy) {
                        return Some(jsonrpc_error(id, -32602, reason));
                    }
                }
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
    reader: R,
    writer: W,
    executor: &dyn ToolExecutor,
    session_tools: bool,
) -> io::Result<()> {
    serve_stdio_with_mode(
        reader,
        writer,
        executor,
        McpExposureMode::TabScoped { session_tools, portfolio_tools: None },
    )
}

/// Run the MCP stdio server loop with an explicit [`McpExposureMode`].
pub fn serve_stdio_with_mode<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
    executor: &dyn ToolExecutor,
    mode: McpExposureMode,
) -> io::Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        if let Some(response) = handle_message_with_mode(executor, &line, mode) {
            let encoded = serde_json::to_string(&response)
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
            writeln!(writer, "{encoded}")?;
            writer.flush()?;
        }
    }
    Ok(())
}

/// How many tool calls of one app run at the same time.
const CALLS_AT_ONCE: usize = 16;

/// As [`serve_stdio_with_mode`], but tool calls run side by side: an app that waits for one session can start or steer
/// another meanwhile. Each answer names its request, so their order does not matter.
pub fn serve_stdio_side_by_side<R: BufRead, W: Write + Send>(mut reader: R, writer: W, executor: &dyn ToolExecutor, mode: McpExposureMode) -> io::Result<()> {
    use std::sync::{Condvar, Mutex, PoisonError};
    let writer = Mutex::new(writer);
    let running = (Mutex::new(0usize), Condvar::new());
    let failed: Mutex<Option<io::Error>> = Mutex::new(None);
    let answer = |line: &str| -> io::Result<()> {
        let Some(response) = handle_message_with_mode(executor, line, mode) else { return Ok(()) };
        let encoded = serde_json::to_string(&response).map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        let mut writer = writer.lock().unwrap_or_else(PoisonError::into_inner);
        writeln!(writer, "{encoded}")?;
        writer.flush()
    };
    std::thread::scope(|scope| -> io::Result<()> {
        let mut line = String::new();
        loop {
            if let Some(err) = failed.lock().unwrap_or_else(PoisonError::into_inner).take() {
                return Err(err);
            }
            line.clear();
            if reader.read_line(&mut line)? == 0 {
                return Ok(());
            }
            let calls_tool = serde_json::from_str::<Value>(&line).is_ok_and(|message| message["method"] == "tools/call");
            if !calls_tool {
                answer(&line)?;
                continue;
            }
            let mut count = running.0.lock().unwrap_or_else(PoisonError::into_inner);
            while *count >= CALLS_AT_ONCE {
                count = running.1.wait(count).unwrap_or_else(PoisonError::into_inner);
            }
            *count += 1;
            drop(count);
            let (line, answer, running, failed) = (line.clone(), &answer, &running, &failed);
            scope.spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| answer(&line)));
                *running.0.lock().unwrap_or_else(PoisonError::into_inner) -= 1;
                running.1.notify_one();
                if let Ok(Err(err)) = result {
                    failed.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert(err);
                }
            });
        }
    })?;
    let failed = failed.into_inner().unwrap_or_else(PoisonError::into_inner);
    failed.map_or(Ok(()), Err)
}

const MCP_HELP: &str = r#"terminalx mcp — expose TerminalX over the Model Context Protocol (MCP)

Usage:
  terminalx mcp                                            Tab-scoped stdio MCP server (internal to TerminalX tabs)
  terminalx mcp --full [--read-only] [--allow-machines] [--allow-cloud] [--data-dir DIR]
                                                           Full TerminalX parity stdio MCP server for external agents
  terminalx mcp http [OPTIONS]                             Streamable HTTP + OAuth 2.1 MCP server (ChatGPT, Grok, Muse)
  terminalx mcp config [--http] [OPTIONS]                  Print ready-to-paste MCP client configuration JSON

--full Options:
  --data-dir DIR         Use the TerminalX that keeps its files in DIR (default: $TERMINALX_HOME, else ~/.raccoon)

HTTP Options:
  --host IP              Bind address (default: 127.0.0.1; loopback-only unless --allow-remote)
  --port PORT            TCP port (default: 7742)
  --read-only            Expose read-only tools and resources only
  --allow-machines       Permit external MCP clients to access paired machines (off by default)
  --allow-cloud          Permit external MCP clients to access Cloud workspaces (off by default)
  --public-url URL       Public HTTPS URL (e.g. Cloudflare/Tailscale tunnel) advertised in OAuth metadata
  --token-env VAR        Environment variable holding the Bearer token (default: TERMINALX_MCP_HTTP_TOKEN)
  --allow-remote         Allow binding to a non-loopback address (requires Bearer/OAuth auth)
"#;

/// Whether the current process environment indicates it is running inside a
/// TerminalX agent tab (which must never escalate to `--full` external mode).
pub fn running_inside_tab_env(
    control_token: Option<&str>,
    session_id: Option<&str>,
    tab_id: Option<&str>,
    hook_token: Option<&str>,
    hook_socket: Option<&str>,
    control_socket: Option<&str>,
) -> bool {
    let non_empty = |v: Option<&str>| v.is_some_and(|s| !s.trim().is_empty());
    control_token.is_some_and(crate::hooks::is_tab_token)
        || non_empty(session_id)
        || non_empty(tab_id)
        || non_empty(hook_token)
        || non_empty(hook_socket)
        || non_empty(control_socket)
}

impl McpCliCommand {
    /// Whether this starts a server for apps outside, with full control and none of a tab's limits.
    fn has_full_control(&self) -> bool {
        matches!(self, McpCliCommand::FullStdio { .. } | McpCliCommand::Http { .. })
    }
}

/// Whether these arguments start a server with full control, under whatever name it is listed. Read as this program
/// reads its own, so that no spelling of an option is known there and missed here. Arguments it would not start with
/// start nothing.
pub(crate) fn starts_full_server<'a>(args: impl IntoIterator<Item = &'a str>) -> bool {
    let after: Vec<String> = args.into_iter().skip_while(|arg| *arg != "mcp").skip(1).map(str::to_string).collect();
    parse_mcp_cli_args(&after).is_ok_and(|command| command.has_full_control())
}

/// Extract the arguments following `mcp` if invoked as `raccoon mcp ...`,
/// `terminalx mcp ...`, `tnx mcp ...`, or `raccoon terminalx mcp ...`
/// (the Windows `terminalx.cmd` shim invokes `"{target}" terminalx %*`).
pub fn extract_mcp_cli_args(args: &[String]) -> Option<&[String]> {
    if args.get(1).map(String::as_str) == Some("mcp") {
        return Some(&args[2..]);
    }
    if matches!(args.get(1).map(String::as_str), Some("terminalx" | "tnx"))
        && args.get(2).map(String::as_str) == Some("mcp")
    {
        return Some(&args[3..]);
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpCliCommand {
    TabScopedStdio,
    FullStdio {
        policy: crate::mcp_policy::ExternalMcpPolicy,
        data_dir: Option<std::path::PathBuf>,
    },
    Http {
        host: std::net::IpAddr,
        port: u16,
        policy: crate::mcp_policy::ExternalMcpPolicy,
        allow_remote: bool,
        public_url: Option<String>,
        token_env: Option<String>,
    },
    Config {
        http: bool,
        host: String,
        port: u16,
        read_only: bool,
    },
    Help,
}

pub fn parse_mcp_cli_args(rest: &[String]) -> Result<McpCliCommand, String> {
    if rest.is_empty() {
        return Ok(McpCliCommand::TabScopedStdio);
    }
    let first = rest[0].as_str();
    if matches!(first, "-h" | "--help" | "help") {
        return Ok(McpCliCommand::Help);
    }
    if first == "http" {
        let mut host: std::net::IpAddr = crate::mcp_http::DEFAULT_HTTP_HOST.parse().expect("loopback ip");
        let mut port = crate::mcp_http::DEFAULT_HTTP_PORT;
        let mut read_only = false;
        let mut allow_machines = false;
        let mut allow_cloud = false;
        let mut allow_remote = false;
        let mut public_url: Option<String> = None;
        let mut token_env: Option<String> = None;
        let mut i = 1;
        while i < rest.len() {
            match rest[i].as_str() {
                "-h" | "--help" => return Ok(McpCliCommand::Help),
                "--read-only" => read_only = true,
                "--allow-machines" => allow_machines = true,
                "--allow-cloud" => allow_cloud = true,
                "--allow-remote" => allow_remote = true,
                "--host" => {
                    i += 1;
                    let raw = rest.get(i).ok_or("--host requires an IP address")?;
                    host = raw.parse().map_err(|_| format!("Invalid IP address for --host: {raw}"))?;
                }
                "--port" => {
                    i += 1;
                    let raw = rest.get(i).ok_or("--port requires a port number")?;
                    port = raw.parse().map_err(|_| format!("Invalid port for --port: {raw}"))?;
                }
                "--public-url" => {
                    i += 1;
                    let raw = rest.get(i).ok_or("--public-url requires an https:// URL")?;
                    public_url = Some(raw.trim().to_string());
                }
                "--token-env" => {
                    i += 1;
                    let raw = rest.get(i).ok_or("--token-env requires an environment variable name")?;
                    if raw.trim().is_empty() {
                        return Err("--token-env must not be empty".into());
                    }
                    token_env = Some(raw.trim().to_string());
                }
                other => return Err(format!("Unknown option for `terminalx mcp http`: {other}")),
            }
            i += 1;
        }
        return Ok(McpCliCommand::Http {
            host,
            port,
            policy: crate::mcp_policy::ExternalMcpPolicy::cli_full(read_only, allow_machines, allow_cloud),
            allow_remote,
            public_url,
            token_env,
        });
    }
    if first == "config" {
        let mut http = false;
        let mut host = crate::mcp_http::DEFAULT_HTTP_HOST.to_string();
        let mut port = crate::mcp_http::DEFAULT_HTTP_PORT;
        let mut read_only = false;
        let mut i = 1;
        while i < rest.len() {
            match rest[i].as_str() {
                "-h" | "--help" => return Ok(McpCliCommand::Help),
                "--http" => http = true,
                "--read-only" => read_only = true,
                "--host" => {
                    i += 1;
                    host = rest.get(i).ok_or("--host requires a value")?.clone();
                }
                "--port" => {
                    i += 1;
                    let raw = rest.get(i).ok_or("--port requires a port number")?;
                    port = raw.parse().map_err(|_| format!("Invalid port for --port: {raw}"))?;
                }
                other => return Err(format!("Unknown option for `terminalx mcp config`: {other}")),
            }
            i += 1;
        }
        return Ok(McpCliCommand::Config {
            http,
            host,
            port,
            read_only,
        });
    }
    let mut full = false;
    let mut read_only = false;
    let mut allow_machines = false;
    let mut allow_cloud = false;
    let mut data_dir = None;
    let mut args = rest.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--full" | "--external" => full = true,
            "--data-dir" => {
                let dir = args.next().filter(|dir| !dir.trim().is_empty()).ok_or("--data-dir requires a folder")?;
                data_dir = Some(std::path::PathBuf::from(dir));
            }
            "--read-only" => read_only = true,
            "--allow-machines" => allow_machines = true,
            "--allow-cloud" => allow_cloud = true,
            "-h" | "--help" => return Ok(McpCliCommand::Help),
            other => return Err(format!("Unknown option for `terminalx mcp`: {other}")),
        }
    }
    if !full && (read_only || allow_machines || allow_cloud) {
        return Err("--read-only, --allow-machines, and --allow-cloud apply to `terminalx mcp --full` or `terminalx mcp http`.".into());
    }
    if !full && data_dir.is_some() {
        return Err("--data-dir applies to `terminalx mcp --full`.".into());
    }
    if full {
        Ok(McpCliCommand::FullStdio {
            policy: crate::mcp_policy::ExternalMcpPolicy::cli_full(read_only, allow_machines, allow_cloud),
            data_dir,
        })
    } else {
        Ok(McpCliCommand::TabScopedStdio)
    }
}

/// Entrypoint for `raccoon mcp` / `terminalx mcp` invoked before Tauri starts.
/// Returns `Some(exit_code)` when invoked as `mcp`, else `None`.
pub fn run_mcp_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    let rest = extract_mcp_cli_args(&args)?;
    let cmd = match parse_mcp_cli_args(rest) {
        Ok(cmd) => cmd,
        Err(err) => {
            let _ = writeln!(io::stderr(), "terminalx mcp: {err}\n\n{MCP_HELP}");
            return Some(2);
        }
    };
    let env_opt = |key: &str| std::env::var(key).ok();
    let control_token = env_opt(crate::hooks::CONTROL_TOKEN_ENV);
    let session_id = env_opt("RACCOON_SESSION_ID");
    let tab_id = env_opt("RACCOON_TAB_ID");
    let hook_token = env_opt(crate::hooks::TOKEN_ENV);
    let hook_socket = env_opt(crate::hooks::SOCKET_ENV);
    let control_socket = env_opt(crate::hooks::CONTROL_SOCKET_ENV);
    let inside_tab = running_inside_tab_env(
        control_token.as_deref(),
        session_id.as_deref(),
        tab_id.as_deref(),
        hook_token.as_deref(),
        hook_socket.as_deref(),
        control_socket.as_deref(),
    ) || (cmd.has_full_control() && crate::stray_processes::below_a_tab());
    match cmd {
        McpCliCommand::Help => {
            let _ = write!(io::stdout(), "{MCP_HELP}");
            Some(0)
        }
        McpCliCommand::Config {
            http,
            host,
            port,
            read_only,
        } => {
            let exe = std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "terminalx".into());
            let cfg = crate::mcp_full::client_config_json(&exe, http, &host, port, read_only);
            let _ = writeln!(
                io::stdout(),
                "{}",
                serde_json::to_string_pretty(&cfg).unwrap_or_else(|_| cfg.to_string())
            );
            Some(0)
        }
        McpCliCommand::TabScopedStdio => {
            let executor = ControlExecutor::from_env();
            // Session tools are settled at server startup; Portfolio tools read
            // `experimental.portfolio` live (`None`) so turning Portfolio off
            // revokes them immediately even for running tabs.
            let experimental = crate::store::settings::load().experimental;
            let session_tools = session_tools_offered(
                experimental.agent_session_tools_mcp,
                control_token.as_deref(),
            );
            let stdin = io::stdin();
            let stdout = io::stdout();
            match serve_stdio_with_mode(
                stdin.lock(),
                stdout.lock(),
                &executor,
                McpExposureMode::TabScoped { session_tools, portfolio_tools: None },
            ) {
                Ok(()) => Some(0),
                Err(err) if err.kind() == io::ErrorKind::BrokenPipe => Some(0),
                Err(err) => {
                    let _ = writeln!(io::stderr(), "raccoon mcp: {err}");
                    Some(1)
                }
            }
        }
        McpCliCommand::FullStdio { policy, data_dir } => {
            if inside_tab {
                let _ = writeln!(
                    io::stderr(),
                    "terminalx mcp --full cannot be started from inside a TerminalX agent tab; use the tab's built-in MCP server. An app opened from a tab counts too: open it from the Dock or your own terminal."
                );
                return Some(1);
            }
            if let Some(dir) = data_dir {
                // Every path resolves from this variable, and no thread has started yet. A folder that is gone is
                // said here: made anew, it would be a TerminalX with no projects.
                if !dir.is_dir() {
                    let _ = writeln!(io::stderr(), "terminalx mcp --full: there is no folder {}. Connect this app again in TerminalX.", dir.display());
                    return Some(1);
                }
                std::env::set_var("TERMINALX_HOME", &dir);
            }
            let executor = ControlExecutor::full_from_env();
            let stdin = io::stdin();
            let stdout = io::stdout();
            match serve_stdio_side_by_side(stdin.lock(), stdout, &executor, McpExposureMode::Full(policy)) {
                Ok(()) => Some(0),
                Err(err) if err.kind() == io::ErrorKind::BrokenPipe => Some(0),
                Err(err) => {
                    let _ = writeln!(io::stderr(), "terminalx mcp --full: {err}");
                    Some(1)
                }
            }
        }
        McpCliCommand::Http {
            host,
            port,
            policy,
            allow_remote,
            public_url,
            token_env,
        } => {
            if inside_tab {
                let _ = writeln!(
                    io::stderr(),
                    "terminalx mcp http cannot be started from inside a TerminalX agent tab."
                );
                return Some(1);
            }
            let (token, token_file) = match crate::mcp_http::resolve_or_mint_http_token(token_env.as_deref()) {
                Ok(pair) => pair,
                Err(err) => {
                    let _ = writeln!(io::stderr(), "terminalx mcp http: {err:#}");
                    return Some(1);
                }
            };
            let config = crate::mcp_http::HttpMcpConfig {
                host,
                port,
                allow_remote,
                policy,
                public_url,
                token,
                token_access: crate::mcp_policy::McpScopes::all(),
                token_file,
            };
            let executor = std::sync::Arc::new(ControlExecutor { started_by_an_app: true, ..ControlExecutor::full_over_http() });
            match crate::mcp_http::serve_http_blocking(executor, config) {
                Ok(()) => Some(0),
                Err(err) => {
                    let _ = writeln!(io::stderr(), "terminalx mcp http: {err:#}");
                    Some(1)
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn question_call_outlives_the_apps_wait_for_an_answer() {
        assert!(super::QUESTION_CALL_TIMEOUT > super::QUESTION_TIMEOUT);
        assert_eq!(
            super::QUESTION_CALL_TIMEOUT - super::QUESTION_TIMEOUT,
            std::time::Duration::from_secs(30)
        );
    }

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
    fn an_outside_app_can_start_a_session_while_it_waits_for_another() {
        /// `wait_session` ends only when `sessions_create` was called: with one call at a time it never would.
        struct Waits(std::sync::Mutex<std::sync::mpsc::Receiver<()>>, std::sync::mpsc::Sender<()>);
        impl ToolExecutor for Waits {
            fn call_tool(&self, name: &str, _arguments: Value) -> Result<Value, ToolError> {
                if name == "wait_session" {
                    self.0.lock().unwrap().recv_timeout(Duration::from_secs(10)).map_err(|_| ToolError::new("stuck", "nothing else ran"))?;
                } else {
                    self.1.send(()).unwrap();
                }
                Ok(json!({ "tool": name }))
            }
        }
        let (send, receive) = std::sync::mpsc::channel();
        let call = |id: u64, name: &str, arguments: Value| json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": arguments}}).to_string();
        let input = [call(1, "wait_session", json!({"target": "s1"})), call(2, "sessions_create", json!({"project": "api", "prompt": "hi"}))].join("\n");
        let mut out = Vec::new();
        let policy = crate::mcp_policy::ExternalMcpPolicy::cli_full(false, false, false);
        serve_stdio_side_by_side(Cursor::new(input.as_bytes()), &mut out, &Waits(std::sync::Mutex::new(receive), send), McpExposureMode::Full(policy)).unwrap();
        let mut answers: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        answers.sort_by_key(|answer| answer["id"].as_u64());
        assert_eq!(answers.len(), 2);
        assert!(answers.iter().all(|answer| answer["result"]["isError"] != true), "{answers:?}");
    }

    #[test]
    fn a_wait_over_http_ends_before_the_connection_does() {
        assert_eq!(shorter_wait(json!({"timeoutSeconds": 600}), Some(50))["timeoutSeconds"], 50);
        assert_eq!(shorter_wait(json!({"timeoutSeconds": 20}), Some(50))["timeoutSeconds"], 20);
        assert_eq!(shorter_wait(json!({"timeoutSeconds": 600}), None)["timeoutSeconds"], 600);
        assert_eq!(shorter_wait(json!({"target": "s"}), Some(50)), json!({"target": "s"}));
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
            json!({"jsonrpc": "2.0", "id": 15, "method": "tools/call", "params": {"name": "quota_pace_get", "arguments": {"range": "24h"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 16, "method": "tools/call", "params": {"name": "automations_list", "arguments": {"project": "terminalx"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 17, "method": "tools/call", "params": {"name": "automations_create", "arguments": {"name": "PR Review", "project": "terminalx", "agent": "claude", "prompt": "Review PR"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 18, "method": "tools/call", "params": {"name": "manage_swarm", "arguments": {"action": "status"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 19, "method": "tools/call", "params": {"name": "post_message", "arguments": {"text": "@all ready"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 20, "method": "tools/call", "params": {"name": "read_board", "arguments": {"since": 0}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 21, "method": "tools/call", "params": {"name": "swarm_wait", "arguments": {"mentions_only": true}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 22, "method": "tools/call", "params": {"name": "browser_tabs", "arguments": {"action": "list"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 23, "method": "tools/call", "params": {"name": "browser_navigate", "arguments": {"action": "goto", "url": "http://localhost:3000"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 24, "method": "tools/call", "params": {"name": "browser_snapshot", "arguments": {"interactive": true}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 25, "method": "tools/call", "params": {"name": "browser_interact", "arguments": {"action": "click", "element": "@e1"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 26, "method": "tools/call", "params": {"name": "browser_screenshot", "arguments": {}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 27, "method": "tools/call", "params": {"name": "browser_eval", "arguments": {"expression": "document.title"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 28, "method": "tools/call", "params": {"name": "browser_inspect", "arguments": {"kind": "console"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 29, "method": "tools/call", "params": {"name": "simulator_list", "arguments": {}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 30, "method": "tools/call", "params": {"name": "simulator_open", "arguments": {"platform": "ios"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 31, "method": "tools/call", "params": {"name": "simulator_shutdown", "arguments": {"platform": "ios"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 32, "method": "tools/call", "params": {"name": "simulator_screenshot", "arguments": {"platform": "ios"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 33, "method": "tools/call", "params": {"name": "simulator_interact", "arguments": {"action": "tap", "x": 0.5, "y": 0.5}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 34, "method": "tools/call", "params": {"name": "simulator_app", "arguments": {"action": "open_url", "url": "https://example.com"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 35, "method": "tools/call", "params": {"name": "update_steps", "arguments": {"steps": [{"title":"Check","status":"in_progress"}]}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 36, "method": "tools/call", "params": {"name": "memory_read", "arguments": {"topic": "architecture"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 37, "method": "tools/call", "params": {"name": "memory_search", "arguments": {"query": "auth"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 38, "method": "tools/call", "params": {"name": "memory_write", "arguments": {"title": "Auth", "content": "Use JWT"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 39, "method": "tools/call", "params": {"name": "memory_delete", "arguments": {"id": "mem-1"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 40, "method": "tools/call", "params": {"name": "workstream_report_get", "arguments": {"sectionId": "sec-1"}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 41, "method": "tools/call", "params": {"name": "workstream_changelog_list", "arguments": {"sectionId": "sec-1", "limit": 20}}}).to_string(),
            json!({"jsonrpc": "2.0", "id": 42, "method": "tools/call", "params": {"name": "sections_list", "arguments": {}}}).to_string(),
        ]
        .join("\n")
            + "\n";

        let exec = RecordingExecutor::new();
        let mut out = Vec::new();
        serve_stdio_with_mode(
            Cursor::new(input.as_bytes()),
            &mut out,
            &exec,
            McpExposureMode::TabScoped { session_tools: false, portfolio_tools: Some(true) },
        ).unwrap();

        let lines: Vec<Value> = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();

        // Notification produces no line, so one response per request.
        assert_eq!(lines.len(), 3 + TOOL_NAMES.len());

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

        // tools/call for every tool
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
    fn update_steps_validates_snapshots_without_contacting_the_control_socket() {
        let exec = ControlExecutor { session_id: None, tab_id: None, cwd: None, full_mode: false, longest_wait: None, started_by_an_app: false };
        for input in [json!({}), json!({"steps":[]}), json!({"steps":[{"title":" ", "status":"done"}]}),
            json!({"steps":[{"title":"Test","status":"unknown"}]})] {
            assert!(exec.call_tool("update_steps", input).is_err());
        }
        assert!(exec.call_tool("update_steps", json!({"steps":[{"title":"Test","status":"in_progress"}]})).is_ok());
    }

    #[test]
    fn only_a_server_an_app_started_marks_what_it_sends() {
        let sent = |executor: ControlExecutor| executor.marked(("send".into(), json!({"text": "go"}), Duration::from_secs(1))).1;
        assert_eq!(sent(ControlExecutor::full_from_env()), json!({"text": "go", crate::control::FULL_CONTROL: true}));
        // TerminalX's own server for apps on the web, and a tab's server.
        assert_eq!(sent(ControlExecutor::full_over_http()), json!({"text": "go"}));
        assert_eq!(sent(ControlExecutor::from_env()), json!({"text": "go"}));
    }

    #[test]
    fn protocol_errors_and_tool_errors_follow_jsonrpc_and_mcp_shapes() {
        let exec = RecordingExecutor::failing("open_browser_tab");

        // Parse error
        let parse_err = handle_message(&exec, "{not json", false).unwrap();
        assert_eq!(parse_err["error"]["code"], -32700);

        // Unknown method
        let method_err = handle_message(&exec, r#"{"jsonrpc":"2.0","id":10,"method":"resources/list"}"#, false).unwrap();
        assert_eq!(method_err["error"]["code"], -32601);

        // Unknown tool
        let unknown_tool = handle_message(&exec, r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"does_not_exist","arguments":{}}}"#, false).unwrap();
        assert_eq!(unknown_tool["error"]["code"], -32602);

        // Tool execution error returns MCP result with isError: true
        let tool_err = handle_message(&exec, r#"{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"open_browser_tab","arguments":{"url":"http://localhost:3000"}}}"#, false).unwrap();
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
        assert_eq!(
            sent("quota_pace_get", json!({"range": "24h", "extra": "dropped"})),
            ("quota.pace".to_string(), json!({"range": "24h"})),
        );
        // What the command takes but the tool does not offer is dropped: every
        // paired machine's sessions, another worktree's, and a claimed caller.
        assert_eq!(
            sent("sessions_list", json!({"project": "api", "archived": true, "allMachines": true, "worktree": "/elsewhere", "caller": {"session": "other"}})),
            ("sessions.list".to_string(), json!({"project": "api", "archived": true})),
        );
        // Arguments that are not an object are no arguments.
        assert_eq!(sent("projects_list", json!("everything")), ("projects.list".to_string(), json!({})));
        assert_eq!(sent("sections_list", json!({"extra": 1})), ("sections.list".to_string(), json!({})));
        assert_eq!(
            sent("automations_list", json!({"project": "api", "includeDuties": true, "extra": 1})),
            ("automations.list".to_string(), json!({"project": "api", "includeDuties": true})),
        );
        assert_eq!(
            sent(
                "automations_create",
                json!({
                    "name": "PR Review",
                    "project": "api",
                    "agent": "claude",
                    "prompt": "Review PR",
                    "mode": "bypassPermissions",
                    "projectPath": "/etc",
                    "precheck": {"command": "id"},
                    "pipeline": {"autoMerge": true},
                    "bogus": true
                })
            ),
            ("automations.create".to_string(), json!({"name": "PR Review", "project": "api", "agent": "claude", "prompt": "Review PR"})),
        );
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
    fn every_place_that_takes_a_cron_schedule_says_how_its_days_count() {
        let ours = tool_definitions();
        let described = ours.iter().find(|defined| defined["name"] == "automations_create").unwrap()["inputSchema"]["properties"]["schedule"]["description"].as_str().unwrap();
        for text in [described, include_str!("mcp_full.rs"), include_str!("../../skill-guides/terminalx-cli.md")] {
            assert!(text.contains("1 (Sunday) to 7 (Saturday)") && text.contains("0 9 * * MON-FRI"));
        }
        assert!(include_str!("cli.rs").contains("days count from Sunday = 1"));
    }

    #[test]
    fn jira_is_a_provider_the_issue_tools_name_and_pass_on() {
        let tools = offered_tools(true);
        let schema = |tool: &str| tools.iter().find(|defined| defined["name"] == tool).unwrap()["inputSchema"]["properties"]["provider"].clone();
        for tool in ["issues_list", "sessions_create"] {
            assert_eq!(schema(tool)["enum"], json!(["github", "linear", "jira"]), "{tool}");
        }
        assert!(schema("issues_list")["description"].as_str().unwrap().contains("Jira project's key"));
        let caller = json!({"session": "s1", "tab": "t1", "cwd": "/work"});
        assert_eq!(
            control_request("issues_list", json!({"project": "api", "provider": "jira", "team": "ENG"}), caller),
            ("issues.list".to_string(), json!({"project": "api", "provider": "jira", "team": "ENG"})),
        );
    }

    fn call(name: &str, arguments: Value) -> String {
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}).to_string()
    }

    #[test]
    fn the_session_tools_are_offered_and_run_only_when_turned_on() {
        let _home = crate::store::temp_home();
        let exec = RecordingExecutor::new();
        let list = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
        // With experimental.portfolio off by default, public compatibility helpers
        // (`tool_count`, `offered_tools`, `handle_message`) exclude Portfolio tools.
        let default_names = |on: bool| -> Vec<String> {
            handle_message(&exec, list, on).unwrap()["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["name"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(default_names(false).len() as u32, tool_count(false));
        assert_eq!(default_names(true).len() as u32, tool_count(true));
        assert_eq!(offered_tools(false).len() as u32, tool_count(false));
        assert_eq!(offered_tools(true).len() as u32, tool_count(true));
        for tool in PORTFOLIO_TOOL_NAMES {
            assert!(!default_names(false).iter().any(|n| n == tool), "{tool} should stay hidden while portfolio is off");
            assert!(!default_names(true).iter().any(|n| n == tool), "{tool} should stay hidden while portfolio is off");
        }

        let names = |on: bool| -> Vec<String> {
            handle_message_with_mode(
                &exec,
                list,
                McpExposureMode::TabScoped { session_tools: on, portfolio_tools: Some(true) },
            ).unwrap()["result"]["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap().to_string()).collect()
        };
        // Off: the built-in tools and nothing else (with Portfolio explicitly enabled).
        assert_eq!(names(false), TOOL_NAMES.to_vec());
        assert_eq!(names(false).len() as u32, tool_count_with_flags(false, true));
        assert_eq!(tool_count_with_flags(false, true), TOOL_COUNT);
        // On: the same built-in tools, then all session tools.
        let on = names(true);
        assert_eq!(on.len() as u32, tool_count_with_flags(true, true));
        assert_eq!(tool_count_with_flags(true, true), TOOL_COUNT + SESSION_TOOL_COUNT);
        assert_eq!(&on[..TOOL_COUNT as usize], &TOOL_NAMES[..]);
        assert_eq!(
            &on[TOOL_COUNT as usize..],
            &[
                "sessions_create",
                "send_prompt",
                "sessions_rename",
                "sessions_archive",
                "workstream_report_publish",
                "workstream_changelog_append",
                "sections_manage",
                "sessions_status",
                "sessions_pin",
            ]
        );

        // Off, a call to one is refused before it reaches the app, and says how to turn it on.
        for (tool, _, _) in SESSION_TOOLS {
            let refused = handle_message_with_mode(
                &exec,
                &call(tool, json!({})),
                McpExposureMode::TabScoped { session_tools: false, portfolio_tools: Some(true) },
            ).unwrap();
            assert_eq!(refused["error"]["code"], -32602, "{tool}");
            assert!(refused["error"]["message"].as_str().unwrap().contains("Let agents start and prompt sessions"), "{tool}");
        }
        assert!(exec.calls.lock().unwrap().is_empty(), "nothing was sent while the tools were off");

        // On, each reaches the app.
        for (tool, _, _) in SESSION_TOOLS {
            let ran = handle_message_with_mode(
                &exec,
                &call(tool, json!({})),
                McpExposureMode::TabScoped { session_tools: true, portfolio_tools: Some(true) },
            ).unwrap();
            assert_eq!(ran["result"]["isError"], false, "{tool}");
        }
        assert_eq!(exec.calls.lock().unwrap().len(), SESSION_TOOLS.len());
    }

    #[test]
    fn a_session_tool_is_the_command_terminalx_sends_with_only_the_arguments_it_offers() {
        let caller = json!({"session": "s1", "tab": "t1", "cwd": "/work"});
        let sent = |name: &str, arguments: Value| control_request(name, arguments, caller.clone());
        // What the tool offers goes through; a permission mode, an account, a
        // folder, a claimed parent or caller, and the pipeline's merge switches do not.
        assert_eq!(
            sent("sessions_create", json!({
                "project": "api", "agent": "claude", "prompt": "Fix the build", "title": "Build", "useWorktree": true,
                "model": "opus", "effort": "high", "issue": "42", "provider": "github",
                "mode": "bypassPermissions", "account": "work", "cwd": "/elsewhere", "parent": "s9", "noParent": true,
                "caller": {"session": "s9"}, "autoMerge": true, "resolveConflicts": true, "experimentalCodexStdio": true, "report": true,
            })),
            ("sessions.create".to_string(), json!({
                "project": "api", "agent": "claude", "prompt": "Fix the build", "title": "Build", "useWorktree": true, "onMain": false,
                "model": "opus", "effort": "high", "issue": "42", "provider": "github",
                "caller": {"session": "s1", "tab": "t1"},
            })),
        );
        // A project session gets a worktree unless it asks for the main checkout, as the CLI has it.
        assert_eq!(
            sent("sessions_create", json!({"project": "api", "agent": "claude", "prompt": "hi"})).1,
            json!({"project": "api", "agent": "claude", "prompt": "hi", "useWorktree": true, "onMain": false, "caller": {"session": "s1", "tab": "t1"}}),
        );
        assert_eq!(
            sent("sessions_create", json!({"project": "api", "agent": "claude", "prompt": "hi", "useWorktree": false})).1,
            json!({"project": "api", "agent": "claude", "prompt": "hi", "useWorktree": false, "onMain": true, "caller": {"session": "s1", "tab": "t1"}}),
        );
        // Outside a session, no caller is claimed; a quick chat has no worktree switch.
        assert_eq!(
            control_request("sessions_create", json!({"quick": true, "agent": "codex", "prompt": "hi", "useWorktree": true}), json!({"session": null, "tab": null, "cwd": "/work"})),
            ("sessions.create".to_string(), json!({"quick": true, "agent": "codex", "prompt": "hi"})),
        );
        assert_eq!(sent("send_prompt", json!({"target": "s2", "text": "go on", "tab": "t9"})), ("send".to_string(), json!({"target": "s2", "text": "go on"})));
        assert_eq!(sent("sessions_rename", json!({"session": "s2", "title": "New"})), ("sessions.rename".to_string(), json!({"session": "s2", "title": "New"})));
        assert_eq!(sent("sessions_archive", json!({"sessions": ["s2", "s3"]})), ("sessions.archive".to_string(), json!({"sessions": ["s2", "s3"]})));
        assert_eq!(
            sent(
                "workstream_report_publish",
                json!({
                    "sectionId": "sec-1",
                    "goal": "Ship v3",
                    "finishLine": "Green",
                    "cadenceNote": "Daily",
                    "milestones": [{"title": "M1", "status": "done"}],
                    "updatedBySessionId": "spoof"
                })
            ),
            (
                "workstreams.report.publish".to_string(),
                json!({
                    "sectionId": "sec-1",
                    "goal": "Ship v3",
                    "finishLine": "Green",
                    "cadenceNote": "Daily",
                    "milestones": [{"title": "M1", "status": "done"}]
                })
            )
        );
        assert_eq!(
            sent(
                "workstream_changelog_append",
                json!({
                    "sectionId": "sec-1",
                    "kind": "decision",
                    "summary": "Prioritize v3",
                    "detail": "More context",
                    "actorSessionId": "spoof",
                    "revertEditId": "spoof"
                })
            ),
            (
                "workstreams.changelog.append".to_string(),
                json!({
                    "sectionId": "sec-1",
                    "kind": "decision",
                    "summary": "Prioritize v3",
                    "detail": "More context"
                })
            )
        );
        assert_eq!(
            sent("sections_manage", json!({"action": "set_priority", "id": "sec-1", "priority": 2, "basis": "P2", "rogue": true})),
            ("sections.manage".to_string(), json!({"action": "set_priority", "id": "sec-1", "priority": 2, "basis": "P2"})),
        );
        assert_eq!(
            sent("sessions_status", json!({"session": "s2", "status": "in_review"})),
            ("sessions.status".to_string(), json!({"session": "s2", "status": "in_review"})),
        );
        assert_eq!(
            sent("sessions_pin", json!({"session": "s2", "pinned": false})),
            ("sessions.pin".to_string(), json!({"session": "s2", "pinned": false})),
        );
    }

    /// Only the tab's own scoped token holds a request to the tab's permission
    /// mode: a server without one, which would use the master token, offers no
    /// session tools whatever the setting says.
    #[test]
    fn each_session_tool_says_which_permission_modes_may_use_it() {
        for tool in session_tool_definitions() {
            let description = tool["description"].as_str().unwrap();
            assert!(description.contains("auto or bypass-permissions mode"), "{description}");
        }
    }

    #[test]
    fn the_session_tools_need_the_setting_and_the_tabs_own_token() {
        let tab_token = crate::hooks::mint_tab_token("master", &crate::hooks::TabCapability {
            session_id: "s1".into(), tab_id: "t1".into(), launch_id: "l1".into(), permission_mode: "auto".into(),
            bot_id: None, bot_access: None, orchestration_role: "standard".into(),
        });
        assert!(session_tools_offered(true, Some(&tab_token)));
        assert!(!session_tools_offered(false, Some(&tab_token)), "off is off");
        assert!(!session_tools_offered(true, None), "no token: the master token would be read from disk");
        assert!(!session_tools_offered(true, Some("0123456789abcdef")), "the master token is not a tab's");
    }

    #[test]
    fn every_session_tool_describes_exactly_the_arguments_it_passes_on() {
        let tools = session_tool_definitions();
        assert_eq!(tools.len() as u32, SESSION_TOOL_COUNT);
        for (tool, command, passed) in SESSION_TOOLS {
            assert!(!crate::control::is_read_only_command(command), "{command} changes something, so it is a session tool, not a listing tool");
            let schema = &tools.iter().find(|defined| defined["name"] == tool).unwrap_or_else(|| panic!("{tool} is not described"))["inputSchema"];
            let mut offered: Vec<&str> = schema["properties"].as_object().unwrap().keys().map(String::as_str).collect();
            let mut forwarded = passed.to_vec();
            offered.sort_unstable();
            forwarded.sort_unstable();
            assert_eq!(offered, forwarded, "{tool}: the arguments it describes are the ones it passes on");
            assert!(!TOOL_NAMES.contains(&tool), "{tool} is not one of the built-in tools");
        }
    }

    #[test]
    fn an_acp_agent_gets_the_same_server_in_acps_stdio_shape() {
        let servers = acp_mcp_servers(Path::new("/opt/terminalx/raccoon"));
        assert_eq!(servers, vec![json!({"name": "terminalx", "command": "/opt/terminalx/raccoon", "args": ["mcp"], "env": []})]);
        // The command and arguments are the ones Claude Code is given.
        let claude = &claude_mcp_config_json(Path::new("/opt/terminalx/raccoon"))["mcpServers"]["terminalx"];
        assert_eq!((&servers[0]["command"], &servers[0]["args"]), (&claude["command"], &claude["args"]));
    }

    #[test]
    fn acp_mcp_servers_with_env_forwards_only_terminalx_control_and_identity_vars() {
        let mut env = std::collections::BTreeMap::new();
        env.insert("RACCOON_SESSION_ID".into(), "sess-42".into());
        env.insert("RACCOON_TAB_ID".into(), "tab-7".into());
        env.insert(crate::hooks::CONTROL_SOCKET_ENV.into(), "/tmp/tx.sock".into());
        env.insert(crate::hooks::CONTROL_TOKEN_ENV.into(), "tab-tok-secret".into());
        env.insert(crate::hooks::SOCKET_ENV.into(), "/tmp/tx.sock".into());
        env.insert(crate::hooks::TOKEN_ENV.into(), "launch-id-9".into());
        env.insert("TERMINALX_HOME".into(), "/Users/dev/.terminalx".into());
        // Arbitrary user secrets must NOT be forwarded into MCP server env entries.
        env.insert("OPENAI_API_KEY".into(), "sk-secret".into());
        env.insert("AWS_SECRET_ACCESS_KEY".into(), "aws-secret".into());
        env.insert("GITHUB_TOKEN".into(), "ghp_secret".into());

        let servers = acp_mcp_servers_with_env(Path::new("/opt/terminalx/raccoon"), &env);
        assert_eq!(servers.len(), 1);
        let server = &servers[0];
        assert_eq!(server["name"], SERVER_NAME);
        assert_eq!(server["command"], "/opt/terminalx/raccoon");
        assert_eq!(server["args"], json!(["mcp"]));

        let forwarded = server["env"].as_array().expect("env array");
        assert_eq!(
            forwarded,
            &vec![
                json!({"name": "RACCOON_SESSION_ID", "value": "sess-42"}),
                json!({"name": "RACCOON_TAB_ID", "value": "tab-7"}),
                json!({"name": crate::hooks::CONTROL_SOCKET_ENV, "value": "/tmp/tx.sock"}),
                json!({"name": crate::hooks::CONTROL_TOKEN_ENV, "value": "tab-tok-secret"}),
                json!({"name": crate::hooks::SOCKET_ENV, "value": "/tmp/tx.sock"}),
                json!({"name": crate::hooks::TOKEN_ENV, "value": "launch-id-9"}),
                json!({"name": "TERMINALX_HOME", "value": "/Users/dev/.terminalx"}),
            ]
        );
        for leaked in ["OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN"] {
            assert!(
                !forwarded.iter().any(|entry| entry["name"] == leaked),
                "user secret {leaked} must not be forwarded in ACP MCP env"
            );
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

    #[test]
    fn swarm_tools_forward_to_mcp_control_handlers_with_caller() {
        let caller = json!({"session": "s1", "tab": "t1", "cwd": "/work"});
        for name in SWARM_TOOL_NAMES {
            assert!(TOOL_NAMES.contains(&name), "{name} missing from TOOL_NAMES");
            let (command, params) = control_request(name, json!({"action": "status"}), caller.clone());
            assert_eq!(command, format!("mcp.{name}"));
            assert_eq!(params["caller"], caller);
        }
    }

    #[test]
    fn read_board_schema_documents_compact_roster_flags() {
        let defs = tool_definitions();
        let read_board = defs
            .iter()
            .find(|t| t["name"] == "read_board")
            .expect("read_board tool defined");
        let props = &read_board["inputSchema"]["properties"];
        assert_eq!(props["include_briefs"]["type"], "boolean");
        assert_eq!(props["include_killed"]["type"], "boolean");
    }

    #[test]
    fn publish_overview_schema_documents_nested_fields() {
        let defs = tool_definitions();
        let manage = defs
            .iter()
            .find(|t| t["name"] == "manage_swarm")
            .expect("manage_swarm tool defined");
        let overview = &manage["inputSchema"]["properties"]["overview"];
        assert_eq!(overview["additionalProperties"], false);
        assert_eq!(overview["required"], json!(["version"]));
        let ov_props = &overview["properties"];
        assert_eq!(ov_props["version"]["const"], 1);
        assert_eq!(ov_props["goal"]["required"], json!(["title"]));
        assert_eq!(ov_props["goal"]["additionalProperties"], false);
        let task_item = &ov_props["tasks"]["items"];
        assert_eq!(task_item["required"], json!(["id", "title"]));
        assert_eq!(task_item["additionalProperties"], false);
        assert_eq!(task_item["properties"]["owners"]["type"], "array");
        assert!(task_item["properties"]["state"]["enum"]
            .as_array()
            .expect("state enum")
            .iter()
            .any(|v| v == "needs_you"));
        let thread_item = &ov_props["threads"]["items"];
        assert_eq!(thread_item["required"], json!(["id", "title"]));
        assert_eq!(thread_item["properties"]["tasks"]["type"], "array");
    }

    #[test]
    fn manage_swarm_schema_documents_root_dir_target_worktree() {
        let defs = tool_definitions();
        let manage = defs
            .iter()
            .find(|t| t["name"] == "manage_swarm")
            .expect("manage_swarm tool defined");
        assert_eq!(manage["inputSchema"]["properties"]["root_dir"]["type"], "string");
        let actions = manage["inputSchema"]["properties"]["action"]["enum"]
            .as_array()
            .expect("action enum");
        assert!(actions.iter().any(|v| v == "title"));
        assert!(actions.iter().any(|v| v == "model"));
    }

    #[test]
    fn manage_swarm_schema_documents_sharded_n_and_tasks() {
        let defs = tool_definitions();
        let manage = defs
            .iter()
            .find(|t| t["name"] == "manage_swarm")
            .expect("manage_swarm tool defined");
        let props = &manage["inputSchema"]["properties"];
        assert_eq!(props["n"]["type"], "integer");
        assert_eq!(props["tasks"]["type"], "array");
        assert_eq!(props["tasks"]["items"]["type"], "string");
    }

    #[test]
    fn manage_swarm_schema_documents_batching_guidance() {
        let defs = tool_definitions();
        let manage = defs
            .iter()
            .find(|t| t["name"] == "manage_swarm")
            .expect("manage_swarm tool defined");
        let desc = manage["description"].as_str().expect("description string");
        assert!(desc.contains("publish_overview"));
        assert!(desc.contains("1-2 worker spawns per turn"));
    }

    #[test]
    fn manage_swarm_schema_documents_heterogeneous_agent_effort_machine_and_project() {
        let defs = tool_definitions();
        let manage = defs
            .iter()
            .find(|t| t["name"] == "manage_swarm")
            .expect("manage_swarm tool defined");
        let props = &manage["inputSchema"]["properties"];
        assert_eq!(props["agent"]["type"], "string");
        assert_eq!(props["harness"]["type"], "string");
        assert_eq!(props["effort"]["type"], "string");
        assert_eq!(
            props["effort"]["enum"],
            json!(["low", "medium", "high", "xhigh", "max"])
        );
        assert_eq!(props["machine"]["type"], "string");
        assert!(props.get("machine_target").is_some());
        assert!(props.get("machineTarget").is_some());
        assert_eq!(props["project"]["type"], "string");
    }

    #[test]
    fn portfolio_tools_stay_hidden_and_refused_until_experimental_portfolio_is_on() {
        let exec = RecordingExecutor::new();
        let list_req = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).to_string();

        let off_names: Vec<String> = handle_message_with_mode(
            &exec,
            &list_req,
            McpExposureMode::TabScoped { session_tools: true, portfolio_tools: Some(false) },
        )
        .unwrap()["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect();
        for tool in PORTFOLIO_TOOL_NAMES {
            assert!(!off_names.iter().any(|n| n == tool), "hidden while off: {tool}");
            let call_req = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": {}}}).to_string();
            let err = handle_message_with_mode(
                &exec,
                &call_req,
                McpExposureMode::TabScoped { session_tools: true, portfolio_tools: Some(false) },
            )
            .unwrap();
            assert_eq!(err["error"]["code"], -32602, "refused while off: {tool}");
        }
        assert!(exec.calls.lock().unwrap().is_empty());

        let on_names: Vec<String> = handle_message_with_mode(
            &exec,
            &list_req,
            McpExposureMode::TabScoped { session_tools: true, portfolio_tools: Some(true) },
        )
        .unwrap()["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect();
        for tool in PORTFOLIO_TOOL_NAMES {
            assert!(on_names.iter().any(|n| n == tool), "offered when on: {tool}");
        }
    }

    #[test]
    fn full_access_unpaused_bot_tabs_receive_mcp_session_tools_live_without_trusting_env() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct LiveBotExecutor {
            authorized: AtomicBool,
        }
        impl ToolExecutor for LiveBotExecutor {
            fn bot_session_tools_authorized(&self) -> bool {
                self.authorized.load(Ordering::SeqCst)
            }
            fn call_tool(&self, name: &str, _arguments: Value) -> Result<Value, ToolError> {
                Ok(json!({ "called": name }))
            }
        }

        let exec = LiveBotExecutor { authorized: AtomicBool::new(true) };
        let mode = McpExposureMode::TabScoped { session_tools: false, portfolio_tools: Some(false) };
        let list_req = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}).to_string();
        let call_req = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "sessions_create", "arguments": {"project": "/tmp"}}}).to_string();

        // While server-verified live authorization is true, SESSION_TOOLS are listed and callable.
        let listed = handle_message_with_mode(&exec, &list_req, mode).unwrap();
        let names: Vec<&str> = listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"sessions_create"));
        let called = handle_message_with_mode(&exec, &call_req, mode).unwrap();
        assert!(called.get("error").is_none(), "{called}");

        // Live revocation (pause or access downgrade) immediately hides and refuses SESSION_TOOLS.
        exec.authorized.store(false, Ordering::SeqCst);
        let listed_after = handle_message_with_mode(&exec, &list_req, mode).unwrap();
        let names_after: Vec<&str> = listed_after["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(!names_after.contains(&"sessions_create"));
        let called_after = handle_message_with_mode(&exec, &call_req, mode).unwrap();
        assert!(called_after.get("error").is_some(), "revoked bot must not invoke sessions_create");

        // Verify ControlExecutor checks CONTROL_TOKEN_ENV (`TERMINALX_NEXT_TOKEN`),
        // not the hex hook token (`RACCOON_HOOK_TOKEN`).
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let cap = crate::hooks::TabCapability {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            launch_id: "l1".into(),
            permission_mode: "bypassPermissions".into(),
            bot_id: Some("b1".into()),
            bot_access: Some("full".into()),
            orchestration_role: "standard".into(),
        };
        let tab_token = crate::hooks::mint_tab_token("master-secret", &cap);
        assert!(ControlExecutor::tab_token_eligible_for_live_bot_session_tools(Some(&tab_token)));
        assert!(!ControlExecutor::tab_token_eligible_for_live_bot_session_tools(Some("0123456789abcdef")));
        assert!(!ControlExecutor::tab_token_eligible_for_live_bot_session_tools(None));
        assert_eq!(crate::hooks::CONTROL_TOKEN_ENV, "TERMINALX_NEXT_TOKEN");
    }
}
