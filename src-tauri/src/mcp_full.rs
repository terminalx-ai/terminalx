//! Full TerminalX MCP parity tool & resource catalog for external agents.
//!
//! Unlike the in-tab built-in server (`terminalx mcp`, which stays strictly
//! scoped to the calling tab's workspace and permission mode), external agents
//! (Grok, Muse, Claude Desktop, Cursor, custom MCP clients) can connect via:
//!
//! - Stdio: `terminalx mcp --full` (or `--full --read-only`)
//! - Streamable HTTP: `terminalx mcp http [--port 7742] [--read-only]`
//!
//! Every tool call forwards through the authenticated TerminalX control socket
//! (`crate::control::call`), reusing the running app's session, project,
//! permission, worktree, issue, pipeline, run, bot, cloud, paired-machine,
//! share, browser, simulator, VM, and memory handlers.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::mcp_policy::{
    check_resource_uri_policy, check_tool_boundary_policy, ExternalMcpPolicy,
};
use crate::mcp_server::{ToolError, ToolExecutor};

/// How long `wait_session` waits when the caller names no time. Many apps give a tool one minute, so an answer that says
/// "still working" has to come before that; the app then simply asks again.
pub const DEFAULT_WAIT_SECONDS: u64 = 50;
/// The most it waits over HTTP, whatever is asked: a tunnel or the app at the other end drops a silent answer.
pub const MAX_HTTP_WAIT_SECONDS: u64 = 50;

/// What an app is told about TerminalX when it connects. Some apps read only the first 512 characters, so those must be
/// enough to give an agent work and get its answer.
pub fn instructions(policy: ExternalMcpPolicy) -> String {
    let mut text = String::from(if policy.read_only {
        "TerminalX runs coding agents (Claude Code, Codex and others) in sessions on the user's computer. You may look, not change anything. projects_list and sessions_list show what there is, sessions_show one session, read_transcript with `tail` what its agent said, workspace_diff what it changed. wait_session answers within 50 seconds: with the agent's reply when its turn ends, or with reason \"timeout\", which means it is still working, so call it again."
    } else {
        "TerminalX runs coding agents (Claude Code, Codex and others) in sessions on the user's computer. To give one work: projects_list, then sessions_create with `project` and `prompt`. Then wait_session with the session id: it answers within 50 seconds, with the agent's `reply` when its turn ends, or with reason \"timeout\", which means still working: call it again. send_prompt continues a session. Split big work into several sessions and wait for all with `targets` and `mode: \"all\"`."
    });
    if policy.read_only {
        text.push_str("\n\nThe user can allow more in TerminalX, under Settings → MCP servers. Say so when they ask for something you may not do.");
    } else {
        text.push_str(
            "\n\nEach session gets its own copy of the project (a git worktree) unless `useWorktree` is false, so several can work side by side without touching each other's files. \
             Name `agent` only if the user did; without it TerminalX takes the one they use. An agent does not see this conversation: put everything it needs into the prompt, and what counts as done. \
             workspace_diff shows what a session changed. TerminalX can push a session's branch and open its pull request by itself (Autopilot): when the user wants neither, start it with `noPipeline: true`.\n\n\
             When wait_session says reason \"permission\", the agent asks to do something: read it with permissions_list, tell the user, and use permissions_decide only with their answer. \
             Ask the user before you stop, archive or delete anything you did not start.",
        );
    }
    if policy.allow_paired_machines {
        text.push_str("\n\nThe user's other computers are open to you too: machines_manage lists them, and `machine` on the other tools names one.");
    }
    if policy.allow_cloud {
        text.push_str("\n\nCloud VMs are open to you too: projects_list with `cloud: true`. They cost money, so confirm with the user before you start one.");
    }
    text
}

/// What a person reads in the app that asks whether a tool may run.
fn tool_title(name: &str) -> Option<&'static str> {
    Some(match name {
        "terminalx_status" => "See how TerminalX is doing",
        "config_show" => "Read the settings",
        "projects_list" => "List projects",
        "projects_add" => "Add a project",
        "projects_remove" => "Remove a project from the list",
        "sessions_list" => "List sessions",
        "sessions_show" => "Look at a session",
        "sessions_create" => "Start an agent on a task",
        "sessions_rename" => "Rename a session",
        "sessions_pin" => "Pin a session",
        "sessions_status" => "Set a session's status",
        "sessions_archive" => "Archive a session",
        "sessions_stop" => "Stop a session's agent",
        "sessions_report" => "Read an agent's report",
        "sessions_usage" => "See what a session used",
        "sessions_children" => "List the sessions a session started",
        "tabs_list" => "List a session's tabs",
        "send_prompt" => "Send a message to an agent",
        "read_transcript" => "Read a conversation",
        "wait_session" => "Wait for an agent",
        "permissions_list" => "See what agents ask to do",
        "permissions_decide" => "Answer an agent's permission request",
        "worktrees_list" => "List worktrees",
        "worktrees_rename" => "Rename a worktree",
        "worktrees_delete" => "Delete a worktree",
        "workspace_diff" => "See what changed",
        "terminal_output" => "Read a terminal",
        "diff_comments" => "Read review comments",
        "issues_list" => "List issues",
        "issues_view" => "Read an issue",
        "issues_create" => "Create an issue",
        "issues_manage" => "Change an issue",
        "pipelines_manage" => "Look at or change Autopilot",
        "runs_manage" => "Look at or change a run",
        "bots_manage" => "Look at or change a bot",
        "bots_items_manage" => "Look at or change a bot's items",
        "automations_list" => "List automations",
        "automations_create" => "Create an automation",
        "automations_manage" => "Change an automation",
        "machines_manage" => "Use your other computers",
        "cloud_manage" => "Use your cloud VMs",
        "share_manage" => "Share a session",
        "floating_window" => "Show the floating window",
        "vm_manage" => "Use the local VM",
        "artifacts_manage" => "Look at or change artifacts",
        _ => return None,
    })
}

/// Tools that only add something, or whose effect the next call takes back. An app may ask less often about these than
/// about one that can lose work; what is not listed keeps the protocol's own cautious default.
const ADDS_ONLY: &[&str] = &[
    "projects_add", "sessions_create", "sessions_rename", "sessions_pin", "sessions_status", "sessions_archive", "send_prompt",
    "worktrees_rename", "issues_create", "automations_create", "floating_window",
];

/// Purely read-only MCP tools in full mode (always allowed in `--read-only`).
pub const FULL_READ_ONLY_TOOLS: &[&str] = &[
    "terminalx_status",
    "config_show",
    "projects_list",
    "sessions_list",
    "sessions_show",
    "sessions_report",
    "sessions_usage",
    "sessions_children",
    "tabs_list",
    "read_transcript",
    "wait_session",
    "permissions_list",
    "worktrees_list",
    "workspace_diff",
    "terminal_output",
    "diff_comments",
    "issues_list",
    "issues_view",
    "automations_list",
    "browser_snapshot",
    "browser_screenshot",
    "browser_inspect",
    "simulator_list",
    "simulator_screenshot",
    "memory_read",
    "memory_search",
];

/// Read-only action subsets for multi-action `*_manage` tools when `--read-only` is set.
fn read_only_actions_for(tool: &str) -> Option<&'static [&'static str]> {
    match tool {
        "pipelines_manage" => Some(&["list", "show"]),
        "runs_manage" => Some(&["list", "show"]),
        "bots_manage" => Some(&["list", "show"]),
        "bots_items_manage" => Some(&["items_list", "items_show", "memory_list"]),
        "automations_manage" => Some(&["show", "runs"]),
        "machines_manage" => Some(&["list", "status"]),
        "cloud_manage" => Some(&["status"]),
        "share_manage" => Some(&["list"]),
        "vm_manage" => Some(&["inventory", "status", "tools"]),
        "artifacts_manage" => Some(&["list", "show"]),
        _ => None,
    }
}

/// Every tool offered in full TerminalX MCP parity mode under `policy`.
pub fn full_tool_definitions_for_policy(policy: ExternalMcpPolicy) -> Vec<Value> {
    let mut tools = full_tool_definitions_raw();
    for tool in &mut tools {
        let Some(name) = tool["name"].as_str().map(str::to_string) else { continue };
        if let Some(title) = tool_title(&name) {
            tool["title"] = json!(title);
        }
        if ADDS_ONLY.contains(&name.as_str()) {
            tool["annotations"] = json!({ "readOnlyHint": false, "destructiveHint": false });
        }
    }
    if !policy.allow_paired_machines {
        tools.retain(|t| t["name"].as_str() != Some("machines_manage"));
    }
    if !policy.allow_cloud {
        tools.retain(|t| t["name"].as_str() != Some("cloud_manage"));
    }
    if policy.read_only {
        tools.retain_mut(|tool| {
            let Some(name) = tool["name"].as_str().map(str::to_string) else {
                return false;
            };
            if is_read_only_tool(&name) {
                return true;
            }
            if let Some(allowed_actions) = read_only_actions_for(&name) {
                tool["inputSchema"]["properties"]["action"]["enum"] = json!(allowed_actions);
                tool["annotations"] = json!({ "readOnlyHint": true });
                return true;
            }
            false
        });
    }
    tools
}

/// Every tool offered in full TerminalX MCP parity mode (all domains enabled when `read_only` is false).
pub fn full_tool_definitions(read_only: bool) -> Vec<Value> {
    full_tool_definitions_for_policy(ExternalMcpPolicy::cli_full(read_only, true, true))
}

fn full_tool_definitions_raw() -> Vec<Value> {
    let mut tools = vec![
        // --- Core & Config ---
        json!({
            "name": "terminalx_status",
            "description": "Read TerminalX app status: version, registered projects, running tabs, runtime info, terminals, and local VM capability.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "config_show",
            "description": "Show the resolved TerminalX configuration, optionally scoped to a specific project.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "Optional project id, name, or folder path." }
                },
                "additionalProperties": false
            }
        }),
        // --- Projects ---
        json!({
            "name": "projects_list",
            "description": "List TerminalX projects on this computer, in TerminalX Cloud (`cloud: true` / `org`), or on a paired machine (`machine`).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cloud": { "type": "boolean", "description": "When true, list cloud projects." },
                    "org": { "type": "string", "description": "Optional cloud organization slug or id (implies cloud)." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "projects_add",
            "description": "Register a local folder as a project in TerminalX.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "description": "Absolute path to the project folder on this computer." },
                    "refuseExisting": { "type": "boolean", "description": "When true (default), return an error if the folder is already added." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "projects_remove",
            "description": "Remove a project from TerminalX (archives its open sessions; never deletes files on disk).",
            "inputSchema": {
                "type": "object",
                "required": ["project"],
                "properties": {
                    "project": { "type": "string", "description": "Exact project id, name, or folder path." }
                },
                "additionalProperties": false
            }
        }),
        // --- Sessions ---
        json!({
            "name": "sessions_list",
            "description": "List TerminalX sessions with their status across local projects, quick chats, archived sessions, worktrees, child sessions, cloud workspaces, or paired machines.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "Filter by project id, name, folder, or `cloud:...` / `machine:...` key." },
                    "archived": { "type": "boolean", "description": "When true, list archived sessions instead of active ones." },
                    "quick": { "type": "boolean", "description": "When true, list only quick chats (no project)." },
                    "worktree": { "type": "string", "description": "Filter by local worktree path or name." },
                    "childrenOf": { "type": "string", "description": "List sessions started by this parent session id." },
                    "cloud": { "type": "boolean", "description": "When true, list cloud sessions." },
                    "org": { "type": "string", "description": "Cloud organization filter (implies cloud)." },
                    "machine": { "type": "string", "description": "Paired machine name or id." },
                    "allMachines": { "type": "boolean", "description": "When true, list sessions across this computer and all paired machines." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_show",
            "description": "Show detailed status, tabs, branch, project, and token usage for one TerminalX session.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["session"],
                "properties": {
                    "session": { "type": "string", "description": "Session id or prefix." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_create",
            "description": "Create and start a new TerminalX session: in a local project (new git worktree or main checkout), as a quick chat, from a GitHub/Linear/Jira issue, on a paired machine (`machine`), or in a Cloud workspace (`cloud:...` project).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "Project id, name, folder, `cloud:...`, or `machine:...` key. Omit when `quick` is true." },
                    "quick": { "type": "boolean", "description": "When true, start a quick chat with no project." },
                    "agent": { "type": "string", "description": "Agent to run (e.g. `claude`, `codex`, `opencode`, `gemini`). Leave it out unless the user named one: TerminalX then takes the agent they use, or on another computer without it the first that is ready there." },
                    "prompt": { "type": "string", "description": "Initial prompt for the agent. Required unless `issue` is provided." },
                    "title": { "type": "string", "description": "Optional session title." },
                    "name": { "type": "string", "description": "Optional worktree/branch name when using a new worktree." },
                    "useWorktree": { "type": "boolean", "description": "Create a new git worktree (default true for project sessions; false works on main checkout)." },
                    "model": { "type": "string", "description": "Model id override." },
                    "effort": { "type": "string", "description": "Reasoning effort level." },
                    "mode": { "type": "string", "description": "Permission mode (e.g. `plan`, `manual`, `acceptEdits`, `auto`, `bypassPermissions`)." },
                    "account": { "type": "string", "description": "Optional agent account selector." },
                    "cwd": { "type": "string", "description": "Optional working directory (quick chats only)." },
                    "issue": { "type": "string", "description": "Issue number, key, or URL to start working on." },
                    "provider": { "type": "string", "enum": ["github", "linear", "jira"], "description": "Issue tracker provider." },
                    "autoMerge": { "type": "boolean", "description": "True starts Autopilot (push, pull request, review) and merges when green; refused unless the project already starts sessions with it on. False only keeps Autopilot from merging this session." },
                    "resolveConflicts": { "type": "boolean", "description": "True starts Autopilot and lets it resolve conflicts. False only keeps it from doing so." },
                    "noPipeline": { "type": "boolean", "description": "True when the user wants no push and no pull request: Autopilot does not start for this session, now or with a later message." },
                    "parent": { "type": "string", "description": "Optional parent session id." },
                    "noParent": { "type": "boolean", "description": "Record no parent session." },
                    "report": { "type": "boolean", "description": "Request a structured worker report on completion." },
                    "machine": { "type": "string", "description": "Target paired machine name or id." },
                    "base": { "type": "string", "description": "Base branch/ref for a new worktree on a paired machine." },
                    "wake": { "type": "boolean", "description": "Wake a stopped cloud workspace if needed." },
                    "confirmSpend": { "type": "boolean", "description": "Confirm cloud compute spend when provisioning a new cloud workspace." },
                    "idempotencyKey": { "type": "string", "description": "Optional idempotency key for cloud/machine session creation." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_rename",
            "description": "Rename a TerminalX session (local or on a paired machine).",
            "inputSchema": {
                "type": "object",
                "required": ["session", "title"],
                "properties": {
                    "session": { "type": "string", "description": "Session id, prefix, or `machine:...` key." },
                    "title": { "type": "string", "description": "New session title." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_pin",
            "description": "Pin or unpin a TerminalX session in the sidebar.",
            "inputSchema": {
                "type": "object",
                "required": ["session", "pinned"],
                "properties": {
                    "session": { "type": "string", "description": "Session id or prefix." },
                    "pinned": { "type": "boolean", "description": "True to pin, false to unpin." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_status",
            "description": "Set a session's manual workflow status.",
            "inputSchema": {
                "type": "object",
                "required": ["session", "status"],
                "properties": {
                    "session": { "type": "string", "description": "Session id or prefix." },
                    "status": { "type": "string", "enum": ["backlog", "in_progress", "in_review", "done", "canceled"] }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_archive",
            "description": "Archive or restore (unarchive) one or more TerminalX sessions (local or on a paired machine).",
            "inputSchema": {
                "type": "object",
                "required": ["sessions"],
                "properties": {
                    "sessions": { "type": "array", "items": { "type": "string" }, "minItems": 1, "description": "Session ids or prefixes." },
                    "archived": { "type": "boolean", "description": "True to archive (default), false to unarchive/restore." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_stop",
            "description": "Stop all running child sessions started by a parent/lead session.",
            "inputSchema": {
                "type": "object",
                "required": ["childrenOf"],
                "properties": {
                    "childrenOf": { "type": "string", "description": "Parent/lead session id or prefix." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_report",
            "description": "Read the parsed completion report for a session/tab or for all children of a parent session.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session": { "type": "string", "description": "Session or tab id." },
                    "childrenOf": { "type": "string", "description": "Parent session id to read reports for all its children." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_usage",
            "description": "Read token counts and estimated cost for a session or for a parent session and its children.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session": { "type": "string", "description": "Session id or prefix." },
                    "childrenOf": { "type": "string", "description": "Parent session id to aggregate usage across its children." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "sessions_children",
            "description": "List child sessions started by a given parent session.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["childrenOf"],
                "properties": {
                    "childrenOf": { "type": "string", "description": "Parent session id or prefix." }
                },
                "additionalProperties": false
            }
        }),
        // --- Tabs, Messaging, Transcripts & Waiting ---
        json!({
            "name": "tabs_list",
            "description": "List all agent tabs in a TerminalX session (local or on a paired machine).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["session"],
                "properties": {
                    "session": { "type": "string", "description": "Session id, prefix, or `machine:...` key." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "send_prompt",
            "description": "Send a prompt message to a TerminalX session or specific tab (local, `cloud:...`, or `machine:...`).",
            "inputSchema": {
                "type": "object",
                "required": ["target", "text"],
                "properties": {
                    "target": { "type": "string", "description": "Session id, tab id, `cloud:...` key, or `machine:...` key." },
                    "text": { "type": "string", "description": "Prompt text to send." },
                    "tab": { "type": "string", "description": "Optional tab id for cloud or paired-machine targets." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." },
                    "idempotencyKey": { "type": "string", "description": "Optional idempotency key for cloud/machine sends." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_transcript",
            "description": "Read conversation transcript events from a TerminalX session or tab (local, `cloud:...`, or `machine:...`).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["target"],
                "properties": {
                    "target": { "type": "string", "description": "Session id, tab id, `cloud:...` key, or `machine:...` key." },
                    "since": { "type": "integer", "minimum": 0, "description": "Return events strictly after this sequence number." },
                    "tail": { "type": "integer", "minimum": 1, "description": "Return only the trailing N events." },
                    "tab": { "type": "string", "description": "Optional tab id for cloud or paired-machine targets." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "wait_session",
            "description": "Wait until one or more TerminalX sessions finish their turn or need an answer. Answers within 50 seconds by default: with the agent's last message as `reply` once its turn has ended (read_transcript has it where `reply` is missing), with reason `recovery` where the turn failed and `reply` says why if that is known, or with reason `timeout` (`timedOut` for several) while it still works. Then call it again; nothing is lost in between.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "Single session/tab id, `cloud:...` key, or `machine:...` key." },
                    "targets": { "type": "array", "items": { "type": "string" }, "minItems": 1, "description": "Multiple local session/tab ids to wait on." },
                    "childrenOf": { "type": "string", "description": "Wait on all child sessions of this parent session." },
                    "mode": { "type": "string", "enum": ["any", "all"], "description": "For `targets` and `childrenOf`. `all` answers when every session has ended its turn or needs an answer; at the timeout it says how far each one is. `any` (the default) answers as soon as one has, and at once every time after that, so leave a session out of `targets` when it is done." },
                    "timeoutSeconds": { "type": "integer", "minimum": 1, "maximum": 3600, "description": "Maximum seconds to wait (default 50). An app connected over the internet gets an answer after 50 at the latest." },
                    "tab": { "type": "string", "description": "Optional tab id for cloud/machine targets." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        // --- Permissions ---
        json!({
            "name": "permissions_list",
            "description": "List pending tool permission requests waiting for approval in TerminalX (local or on a paired machine).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "permissions_decide",
            "description": "Allow or deny a pending permission request in TerminalX (local or on a paired machine).",
            "inputSchema": {
                "type": "object",
                "required": ["request", "decision"],
                "properties": {
                    "request": { "type": "string", "description": "Permission request id from `permissions_list`." },
                    "decision": { "type": "string", "enum": ["allow", "deny"] },
                    "option": { "type": "string", "description": "Optional approval option id when `decision` is `allow`." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        // --- Worktrees & Review ---
        json!({
            "name": "worktrees_list",
            "description": "List git worktrees for TerminalX projects (local or on a paired machine).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "Optional project id, name, or folder." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "worktrees_rename",
            "description": "Rename a TerminalX-managed git worktree and branch.",
            "inputSchema": {
                "type": "object",
                "required": ["worktree", "name"],
                "properties": {
                    "worktree": { "type": "string", "description": "Worktree path or name." },
                    "name": { "type": "string", "description": "New worktree name." },
                    "project": { "type": "string", "description": "Optional project selector." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "worktrees_delete",
            "description": "Preview (`dryRun: true`) or delete (`confirmed: true`) a managed git worktree (local or on a paired machine).",
            "inputSchema": {
                "type": "object",
                "required": ["worktree"],
                "properties": {
                    "worktree": { "type": "string", "description": "Worktree path or name." },
                    "project": { "type": "string", "description": "Optional project selector." },
                    "dryRun": { "type": "boolean", "description": "Preview what deleting this worktree would remove without deleting." },
                    "confirmed": { "type": "boolean", "description": "Must be true to actually delete the worktree." },
                    "force": { "type": "boolean", "description": "Force deletion even with dirty/unmerged changes." },
                    "sessions": { "type": "array", "items": { "type": "string" }, "description": "Expected session ids held by this worktree." },
                    "machine": { "type": "string", "description": "Optional paired machine name or id." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "workspace_diff",
            "description": "Read the current git diff and changed files for a TerminalX session's workspace (or a specified `cwd`).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session": { "type": "string", "description": "Session id whose workspace to diff." },
                    "cwd": { "type": "string", "description": "Optional workspace folder path when `session` is not given." },
                    "path": { "type": "string", "description": "Optional relative file path to restrict the diff." },
                    "staged": { "type": "boolean", "description": "When true, inspect staged changes (`git diff --cached`)." },
                    "base": { "type": "string", "description": "Optional git ref (commit or branch) to diff against." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "terminal_output",
            "description": "Read recent scrollback lines from a terminal pane in a TerminalX session.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session": { "type": "string", "description": "Session id containing the terminal pane." },
                    "tab": { "type": "string", "description": "Optional tab id." },
                    "pane_id": { "type": "string", "description": "Optional terminal pane id." },
                    "lines": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "Max trailing lines to return (default 100)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "diff_comments",
            "description": "List diff review comments anchored to files in a TerminalX workspace.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session": { "type": "string", "description": "Optional session id." },
                    "cwd": { "type": "string", "description": "Optional workspace path." },
                    "path": { "type": "string", "description": "Optional relative file path filter." }
                },
                "additionalProperties": false
            }
        }),
        // --- Issues & Pipelines ---
        json!({
            "name": "issues_list",
            "description": "List open issues for a TerminalX project from GitHub, Linear, or Jira.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["project"],
                "properties": {
                    "project": { "type": "string", "description": "Project id, name, or folder." },
                    "provider": { "type": "string", "enum": ["github", "linear", "jira"] },
                    "assignedToMe": { "type": "boolean" },
                    "team": { "type": "string", "description": "Linear team id or Jira project key." },
                    "search": { "type": "string" }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "issues_view",
            "description": "View full details (and optional comments) for a GitHub, Linear, or Jira issue.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["issue"],
                "properties": {
                    "issue": { "type": "string", "description": "Issue number, key, or URL." },
                    "project": { "type": "string" },
                    "provider": { "type": "string", "enum": ["github", "linear", "jira"] },
                    "comments": { "type": "boolean", "description": "Include issue comments when true." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "issues_create",
            "description": "Create a new GitHub, Linear, or Jira issue in a project.",
            "inputSchema": {
                "type": "object",
                "required": ["project", "title"],
                "properties": {
                    "project": { "type": "string" },
                    "provider": { "type": "string", "enum": ["github", "linear", "jira"] },
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "team": { "type": "string", "description": "Linear team id or Jira project key." },
                    "assignees": { "type": "array", "items": { "type": "string" } },
                    "labels": { "type": "array", "items": { "type": "string" } },
                    "state": { "type": "string" },
                    "priority": { "type": "integer", "minimum": 0, "maximum": 4 }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "issues_manage",
            "description": "Comment on, change status of, assign, or label a GitHub/Linear/Jira issue.",
            "inputSchema": {
                "type": "object",
                "required": ["action", "issue"],
                "properties": {
                    "action": { "type": "string", "enum": ["comment", "status", "assign", "label"] },
                    "issue": { "type": "string" },
                    "project": { "type": "string" },
                    "provider": { "type": "string", "enum": ["github", "linear", "jira"] },
                    "body": { "type": "string", "description": "Comment body (for `comment`)." },
                    "to": { "description": "Target state string (for `status`) or array of usernames (for `assign`)." },
                    "reason": { "type": "string", "enum": ["completed", "not_planned"], "description": "GitHub close reason (for `status`)." },
                    "me": { "type": "boolean", "description": "Assign to self (for `assign`)." },
                    "none": { "type": "boolean", "description": "Unassign (for `assign`)." },
                    "add": { "type": "array", "items": { "type": "string" }, "description": "Labels to add (for `label`)." },
                    "remove": { "type": "array", "items": { "type": "string" }, "description": "Labels to remove (for `label`)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "pipelines_manage",
            "description": "List, inspect, start, or control TerminalX Autopilot runs (`list`, `show`, `start`, `autoMerge`, `resolveConflicts`, `stop`, `resume`, `advance`, `review`, `merge`, `refresh`, `resolve`).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "show", "start", "autoMerge", "resolveConflicts", "stop", "resume", "advance", "review", "merge", "refresh", "resolve"]
                    },
                    "pipeline": { "type": "string", "description": "Pipeline id or issue key." },
                    "project": { "type": "string" },
                    "target": { "type": "string", "description": "Session or tab id (for `start`)." },
                    "adoptPr": { "type": "boolean", "description": "Adopt existing PR (for `start`)." },
                    "autoMerge": { "type": "boolean" },
                    "resolveConflicts": { "type": "boolean" },
                    "value": { "type": "boolean", "description": "Toggle value for `autoMerge` or `resolveConflicts`." },
                    "restart": { "type": "boolean", "description": "Restart conflict resolution (for `resolve`)." }
                },
                "additionalProperties": false
            }
        }),
        // --- Orchestration Runs ---
        json!({
            "name": "runs_manage",
            "description": "Manage multi-worker orchestration runs (`list`, `show`, `create`, `start`, `stop`, `merge`, `sendBack`, `takeOver`, `finish`, `skip`, `widen`, `note`, `checkFailed`, `cleanup`).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "show", "create", "start", "stop", "merge", "sendBack", "takeOver", "finish", "skip", "widen", "note", "checkFailed", "cleanup"]
                    },
                    "run": { "type": "string", "description": "Run id." },
                    "lead": { "type": "string", "description": "Lead session id (for `create` / `list`)." },
                    "all": { "type": "boolean", "description": "Include finished runs (for `list`)." },
                    "plan": { "type": "object", "description": "Orchestration plan JSON (for `create`)." },
                    "piece": { "type": "string", "description": "Piece id (for piece-level actions)." },
                    "skip": { "type": "array", "items": { "type": "string" }, "description": "Pieces to skip (for `merge`)." },
                    "recheck": { "type": "boolean", "description": "Recheck before merging (for `merge`)." },
                    "own": { "type": "array", "items": { "type": "string" }, "description": "Paths to add (for `widen`)." },
                    "text": { "type": "string", "description": "Note text (for `note`)." },
                    "output": { "type": "string", "description": "Failure output (for `checkFailed`)." },
                    "confirmed": { "type": "boolean", "description": "Confirm cleanup (for `cleanup`)." }
                },
                "additionalProperties": false
            }
        }),
        // --- Bots ---
        json!({
            "name": "bots_manage",
            "description": "Manage TerminalX autonomous bots (`list`, `show`, `create`, `rename`, `pause`, `resume`, `delete`, `pauseAll`, `resumeAll`).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["list", "show", "create", "rename", "pause", "resume", "delete", "pauseAll", "resumeAll"] },
                    "bot": { "type": "string", "description": "Bot id or name." },
                    "name": { "type": "string", "description": "Bot name (for `create` / `rename`)." },
                    "role": { "type": "string", "description": "Bot role (for `create`)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "bots_items_manage",
            "description": "Inspect bot work items and read or update bot memory (`items_list`, `items_show`, `memory_list`, `memory_add`, `memory_forget`).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["items_list", "items_show", "memory_list", "memory_add", "memory_forget"] },
                    "bot": { "type": "string", "description": "Bot id or name." },
                    "item": { "type": "string", "description": "Work item id or number (for `items_show`)." },
                    "all": { "type": "boolean", "description": "Include closed items (for `items_list`)." },
                    "note": { "type": "string", "description": "Memory note text to add (for `memory_add`)." },
                    "line": { "type": "string", "description": "Exact memory note text to forget (for `memory_forget`)." },
                    "number": { "type": "integer", "minimum": 1, "description": "Optional 1-based line number to disambiguate `memory_forget`." },
                    "place": { "type": "string", "description": "Optional memory scope/place." }
                },
                "additionalProperties": false
            }
        }),
        // --- Automations ---
        json!({
            "name": "automations_list",
            "description": "List saved TerminalX automations (scheduled, GitHub issue, Linear issue, Jira issue, or GitHub PR triggers).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "Optional project id, name, or folder path filter." },
                    "includeDuties": { "type": "boolean", "description": "Include bot duties alongside standalone automations (default false)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "automations_create",
            "description": "Create a new TerminalX automation through the live app (holds the live write lock, refreshes the UI via `automations_changed`, and clears source seen state so the live scheduler initializes \"Start from now\" PR/event baselines on its next poll).",
            "inputSchema": {
                "type": "object",
                "required": ["name", "prompt"],
                "properties": {
                    "name": { "type": "string", "description": "Automation display name." },
                    "enabled": { "type": "boolean", "description": "Start enabled (default true)." },
                    "project": { "type": "string", "description": "Project id, name, or folder path." },
                    "projectPath": { "type": "string", "description": "Explicit project folder path (alternative to `project`)." },
                    "harness": { "type": "string", "description": "Agent harness id (e.g. `claude`, `codex`, `opencode`, `gemini`)." },
                    "agent": { "type": "string", "description": "Alias for `harness`." },
                    "model": { "type": "string", "description": "Optional model id override." },
                    "effort": { "type": "string", "description": "Optional reasoning effort." },
                    "mode": { "type": "string", "description": "Permission mode (defaults to the runtime unattended mode)." },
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
                    "precheck": { "type": "object", "description": "Optional precheck command (`command`, `timeoutSeconds`)." },
                    "missedRunGraceMinutes": { "type": "integer", "minimum": 0, "description": "Grace window in minutes for missed scheduled runs (default 60)." },
                    "runTimeoutMinutes": { "type": "integer", "minimum": 1, "maximum": 1440, "description": "Optional per-run timeout in minutes (1–1440)." },
                    "pipeline": { "type": "object", "description": "Optional Autopilot pipeline launch options." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "automations_manage",
            "description": "Inspect, view runs, update, enable/disable, run immediately, or delete a TerminalX automation (`show`, `runs`, `update`, `enable`, `disable`, `run`, `delete`).",
            "inputSchema": {
                "type": "object",
                "required": ["action", "automation"],
                "properties": {
                    "action": { "type": "string", "enum": ["show", "runs", "update", "enable", "disable", "run", "delete"] },
                    "automation": { "type": "string", "description": "Automation id, id prefix, or name." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max runs to return (for `runs`)." },
                    "input": { "type": "object", "description": "Fields to update (for `update`)." }
                },
                "additionalProperties": false
            }
        }),
        // --- Paired Machines, Cloud, Shares & Floating Window ---
        json!({
            "name": "machines_manage",
            "description": "List, inspect, pair (`add`), or remove paired remote TerminalX machines.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["list", "status", "add", "remove"] },
                    "machine": { "type": "string", "description": "Paired machine name or id (for `status` / `remove`)." },
                    "code": { "type": "string", "description": "Pairing code (for `add`)." },
                    "fingerprint": { "type": "string", "description": "Optional host fingerprint (for `add`)." },
                    "route": { "type": "string", "enum": ["relayAndNearby", "thisNetwork"], "description": "Connection route (for `add`)." },
                    "confirmed": { "type": "boolean", "description": "Confirm removal (for `remove`)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cloud_manage",
            "description": "Check TerminalX Cloud status, resume a stopped cloud workspace, or stop a running cloud workspace.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["status", "stop", "resume"] },
                    "workspace": { "type": "string", "description": "Cloud workspace id/key (for `stop` / `resume`)." },
                    "confirmed": { "type": "boolean", "description": "Confirm stopping the workspace (for `stop`)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "share_manage",
            "description": "Manage live collaboration share links for a TerminalX session (`list`, `create`, `edit`, `revoke`, `stop`).",
            "inputSchema": {
                "type": "object",
                "required": ["action", "sessionId"],
                "properties": {
                    "action": { "type": "string", "enum": ["list", "create", "edit", "revoke", "stop"] },
                    "sessionId": { "type": "string", "description": "Session id to share." },
                    "linkId": { "type": "string", "description": "Share link id (for `edit` / `revoke`)." },
                    "role": { "type": "string", "enum": ["viewer", "driver"], "description": "Guest role for `create` (default `viewer`)." },
                    "people": { "type": "array", "items": { "type": "string" }, "description": "Optional email allowlist for `create`." },
                    "expiresInSeconds": { "type": "integer", "minimum": 60, "description": "Link lifetime in seconds for `create` (default 3600)." },
                    "approveEachPerson": { "type": "boolean", "description": "Require host approval before admitting each guest (default true)." },
                    "canApprove": { "type": "boolean", "description": "Allow guest to approve permissions (default false)." },
                    "maximumPeople": { "type": "integer", "minimum": 1, "description": "Max concurrent guests (default 8)." },
                    "singleUse": { "type": "boolean", "description": "Single-use link (default false)." },
                    "settings": { "type": "object", "description": "Explicit ShareSettings object (for `edit`, or override for `create`)." },
                    "directOnly": { "type": "boolean", "description": "Local network only (for `create`)." },
                    "removeGuests": { "type": "boolean", "description": "Disconnect active guests when revoking (for `revoke`, default true)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "floating_window",
            "description": "Show, hide, or toggle TerminalX's floating quick-chat window.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["show", "hide", "toggle"] },
                    "session": { "type": "string", "description": "Optional session id to focus." }
                },
                "additionalProperties": false
            }
        }),
        // --- Local VM & Artifacts ---
        json!({
            "name": "vm_manage",
            "description": "Inspect or control TerminalX's sandboxed Local VM (`inventory`, `status`, `start`, `stop`, `tools`, `call`, `screenshot`).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["inventory", "status", "start", "stop", "tools", "call", "screenshot"] },
                    "tool": { "type": "string", "description": "Tool name (for `tools` / `call`)." },
                    "arguments": { "type": "string", "description": "JSON string of tool arguments (for `call`)." },
                    "out": { "type": "string", "description": "Optional output path (for `screenshot`)." },
                    "target": { "type": "object", "description": "Optional target computer identity from `inventory`." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "artifacts_manage",
            "description": "List or inspect TerminalX artifacts (`list`, `show`).",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["list", "show"] },
                    "session": { "type": "string", "description": "Optional session id filter (for `list`)." },
                    "artifact": { "type": "string", "description": "Artifact slug (for `show`)." },
                    "org": { "type": "string", "description": "Optional organization slug (for `show`)." }
                },
                "additionalProperties": false
            }
        }),
    ];

    // Append existing built-in browser, simulator, and shared project memory tools
    // (avoiding duplicates of workspace_diff, terminal_output, diff_comments, listing tools).
    // Inject optional `session` / `cwd` targeting properties on memory & browser tools
    // so external clients can operate on any session or project directory.
    let already: HashSet<String> = tools
        .iter()
        .filter_map(|t| t["name"].as_str().map(String::from))
        .collect();
    for mut builtin in crate::mcp_server::tool_definitions() {
        let name = builtin["name"].as_str().unwrap_or_default().to_string();
        // Omit tab-internal UI cards, swarm board tools, and experimental Portfolio tools.
        if matches!(
            name.as_str(),
            "update_progress"
                | "update_steps"
                | "ask_user_question"
                | "manage_swarm"
                | "post_message"
                | "read_board"
                | "swarm_wait"
        ) || crate::mcp_server::PORTFOLIO_TOOL_NAMES.contains(&name.as_str())
        {
            continue;
        }
        if already.contains(&name) {
            continue;
        }
        if name.starts_with("memory_") || name.starts_with("browser_") || name == "open_browser_tab" {
            if let Some(props) = builtin["inputSchema"]["properties"].as_object_mut() {
                props.entry("session").or_insert_with(|| {
                    json!({ "type": "string", "description": "Optional TerminalX session id to target." })
                });
                props.entry("cwd").or_insert_with(|| {
                    json!({ "type": "string", "description": "Optional project/workspace directory path to target." })
                });
            }
        }
        tools.push(builtin);
    }

    tools
}

/// Whether `name` is purely read-only (every invocation is read-only unless
/// restricted by a parameter like `browser_inspect(clear: true)`).
pub fn is_read_only_tool(name: &str) -> bool {
    FULL_READ_ONLY_TOOLS.contains(&name)
}

/// Cached set of all known full-mode tool names (avoids rebuilding schemas per call).
fn known_full_tool_names() -> &'static HashSet<String> {
    static NAMES: OnceLock<HashSet<String>> = OnceLock::new();
    NAMES.get_or_init(|| {
        full_tool_definitions_raw()
            .into_iter()
            .filter_map(|t| t["name"].as_str().map(String::from))
            .collect()
    })
}

/// Fast membership check for whether `name` exists in full mode.
pub fn is_known_full_tool(name: &str) -> bool {
    known_full_tool_names().contains(name)
}

/// Validate a full-mode tool call against the full [`ExternalMcpPolicy`]
/// (read-only mode + cross-machine boundary + cloud boundary).
pub fn validate_full_tool_call_with_policy(
    name: &str,
    arguments: &Value,
    policy: ExternalMcpPolicy,
) -> Result<(), String> {
    if !is_known_full_tool(name) {
        return Err(format!("Unknown tool: {name}"));
    }
    check_tool_boundary_policy(name, arguments, policy)?;
    validate_full_tool_call(name, arguments, policy.read_only)?;
    if let Ok((cmd, _, _)) = full_control_request(name, arguments.clone(), json!({})) {
        crate::mcp_policy::check_resolved_control_command_policy(&cmd, policy)?;
    }
    Ok(())
}

/// Validate a full-mode tool call against `--read-only` policy.
pub fn validate_full_tool_call(name: &str, arguments: &Value, read_only: bool) -> Result<(), String> {
    if !is_known_full_tool(name) {
        return Err(format!("Unknown tool: {name}"));
    }
    if !read_only {
        return Ok(());
    }
    if is_read_only_tool(name) {
        if name == "browser_inspect" && arguments.get("clear").and_then(Value::as_bool) == Some(true) {
            return Err("browser_inspect with `clear: true` is disabled in --read-only mode.".into());
        }
        if matches!(name, "browser_screenshot" | "simulator_screenshot")
            && arguments.get("path").and_then(Value::as_str).is_some_and(|p| !p.trim().is_empty())
        {
            return Err(format!("{name} with an explicit output `path` is disabled in --read-only mode."));
        }
        return Ok(());
    }
    if let Some(allowed) = read_only_actions_for(name) {
        let action = arguments
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        if allowed.contains(&action) {
            return Ok(());
        }
        return Err(format!(
            "Tool {name} action `{action}` is disabled in --read-only mode (allowed: {}).",
            allowed.join(", ")
        ));
    }
    Err(format!(
        "Tool {name} is disabled because this MCP server is running in --read-only mode."
    ))
}

/// Whether `name` is exposed in `tools/list` for full mode.
pub fn is_full_tool(name: &str, read_only: bool) -> bool {
    if !is_known_full_tool(name) {
        return false;
    }
    !read_only || is_read_only_tool(name) || read_only_actions_for(name).is_some()
}

fn opt_str<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn opt_bool(map: &Map<String, Value>, key: &str) -> bool {
    map.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn is_cloud_key(value: &str) -> bool {
    value.starts_with("cloud:")
}

fn machine_name_for(map: &Map<String, Value>, keyed: Option<&str>) -> Option<String> {
    if let Some(m) = opt_str(map, "machine") {
        return Some(m.to_string());
    }
    keyed
        .and_then(crate::machine_control::key_machine)
        .map(str::to_string)
}

fn take_action(map: &mut Map<String, Value>) -> Result<String, ToolError> {
    let raw = map
        .remove("action")
        .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: action"))?;
    Ok(raw)
}

/// Translate a full-mode MCP tool call into `(control_command, params, timeout)`.
pub fn full_control_request(
    name: &str,
    arguments: Value,
    default_caller: Value,
) -> Result<(String, Value, Duration), ToolError> {
    let mut given = match arguments {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let default_timeout = Duration::from_secs(30);
    let long_timeout = Duration::from_secs(90);

    // Helper for tools that accept optional `session` / `tab` / `cwd` overrides
    // in place of the process's default caller metadata.
    let resolved_caller = |map: &Map<String, Value>| -> Value {
        let mut caller = default_caller.clone();
        if let Some(s) = opt_str(map, "session") {
            caller["session"] = json!(s);
        }
        if let Some(t) = opt_str(map, "tab") {
            caller["tab"] = json!(t);
        }
        if let Some(c) = opt_str(map, "cwd") {
            caller["cwd"] = json!(c);
        }
        caller
    };

    match name {
        "terminalx_status" => Ok(("status".into(), json!({}), default_timeout)),
        "config_show" => Ok((
            "config.show".into(),
            json!({ "project": opt_str(&given, "project") }),
            default_timeout,
        )),
        "projects_list" => {
            if let Some(machine) = opt_str(&given, "machine") {
                return Ok((
                    "machine.projects.list".into(),
                    json!({ "machine": machine }),
                    long_timeout,
                ));
            }
            if opt_bool(&given, "cloud") || opt_str(&given, "org").is_some() {
                return Ok((
                    "cloud.projects.list".into(),
                    json!({ "org": opt_str(&given, "org") }),
                    Duration::from_secs(60),
                ));
            }
            Ok(("projects.list".into(), json!({}), default_timeout))
        }
        "projects_add" => {
            let path = opt_str(&given, "path")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: path"))?;
            let refuse_existing = given
                .get("refuseExisting")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            Ok((
                "projects.add".into(),
                json!({ "path": path, "refuseExisting": refuse_existing }),
                default_timeout,
            ))
        }
        "projects_remove" => {
            let project = opt_str(&given, "project")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: project"))?;
            Ok((
                "projects.remove".into(),
                json!({ "project": project }),
                default_timeout,
            ))
        }
        "sessions_list" => {
            let project = opt_str(&given, "project");
            let archived = opt_bool(&given, "archived");
            if opt_bool(&given, "allMachines") {
                if project.is_some()
                    || opt_bool(&given, "quick")
                    || opt_str(&given, "worktree").is_some()
                    || opt_bool(&given, "cloud")
                    || opt_str(&given, "org").is_some()
                    || opt_str(&given, "childrenOf").is_some()
                    || opt_str(&given, "machine").is_some()
                {
                    return Err(ToolError::new(
                        "invalid_arguments",
                        "`allMachines: true` cannot be combined with `project`, `quick`, `worktree`, `cloud`, `org`, `childrenOf`, or `machine`.",
                    ));
                }
                return Ok((
                    "sessions.list".into(),
                    json!({ "project": null, "quick": false, "archived": archived, "worktree": null, "allMachines": true }),
                    long_timeout,
                ));
            }
            if let Some(machine) = machine_name_for(&given, project) {
                return Ok((
                    "machine.sessions.list".into(),
                    json!({ "machine": machine, "project": project, "archived": archived }),
                    long_timeout,
                ));
            }
            if let Some(lead) = opt_str(&given, "childrenOf") {
                return Ok((
                    "sessions.children".into(),
                    json!({ "childrenOf": lead }),
                    default_timeout,
                ));
            }
            if opt_bool(&given, "cloud")
                || opt_str(&given, "org").is_some()
                || project.is_some_and(is_cloud_key)
            {
                return Ok((
                    "cloud.sessions.list".into(),
                    json!({ "project": project, "org": opt_str(&given, "org") }),
                    Duration::from_secs(60),
                ));
            }
            Ok((
                "sessions.list".into(),
                json!({
                    "project": project,
                    "quick": opt_bool(&given, "quick"),
                    "archived": archived,
                    "worktree": opt_str(&given, "worktree"),
                }),
                default_timeout,
            ))
        }
        "sessions_show" => {
            let session = opt_str(&given, "session")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: session"))?;
            Ok(("sessions.show".into(), json!({ "session": session }), default_timeout))
        }
        "sessions_create" => {
            let project = opt_str(&given, "project");
            // Said, not dropped: an app that turned one on would wait for a pull request that never comes. One turned
            // off needs no passing on, because a session there starts no run except from an issue.
            let turned_on = |switch: &str| opt_bool(&given, switch);
            if turned_on("autoMerge") && project.is_some_and(is_cloud_key) {
                return Err(ToolError::new("invalid_arguments", "A cloud workspace never merges by itself: leave `autoMerge` out. The user merges from the issue page."));
            }
            if turned_on("resolveConflicts") && opt_str(&given, "issue").is_none() && project.is_some_and(is_cloud_key) {
                return Err(ToolError::new("invalid_arguments", "In a cloud workspace only a session with an `issue` has Autopilot, which resolves conflicts: leave `resolveConflicts` out."));
            }
            if (turned_on("autoMerge") || turned_on("resolveConflicts")) && machine_name_for(&given, project).is_some() {
                return Err(ToolError::new("invalid_arguments", "Autopilot is started from the issue page on a machine: leave `autoMerge` and `resolveConflicts` out."));
            }
            if let Some(machine) = machine_name_for(&given, project) {
                let use_worktree = given.get("useWorktree").and_then(Value::as_bool).unwrap_or(true);
                let params = json!({
                    "machine": machine,
                    "project": project,
                    "prompt": opt_str(&given, "prompt"),
                    "agent": opt_str(&given, "agent"),
                    "model": opt_str(&given, "model"),
                    "effort": opt_str(&given, "effort"),
                    "mode": opt_str(&given, "mode"),
                    "title": opt_str(&given, "title"),
                    "name": opt_str(&given, "name"),
                    "base": opt_str(&given, "base"),
                    "useWorktree": use_worktree,
                    "idempotencyKey": opt_str(&given, "idempotencyKey"),
                });
                return Ok(("machine.sessions.create".into(), params, Duration::from_secs(120)));
            }
            if project.is_some_and(is_cloud_key) {
                let use_worktree = given.get("useWorktree").and_then(Value::as_bool).unwrap_or(true);
                let mut params = json!({
                    "project": project,
                    "prompt": opt_str(&given, "prompt").unwrap_or_default(),
                    "agent": opt_str(&given, "agent"),
                    "model": opt_str(&given, "model"),
                    "effort": opt_str(&given, "effort"),
                    "mode": opt_str(&given, "mode"),
                    "useWorktree": use_worktree,
                    "onMain": !use_worktree,
                    "wake": opt_bool(&given, "wake"),
                    "confirmSpend": opt_bool(&given, "confirmSpend"),
                    "idempotencyKey": opt_str(&given, "idempotencyKey"),
                });
                if let Some(issue) = opt_str(&given, "issue") {
                    params["issue"] = json!(issue);
                    params["provider"] = json!(opt_str(&given, "provider"));
                    params["noPipeline"] = json!(opt_bool(&given, "noPipeline"));
                    if let Some(rc) = given.get("resolveConflicts").and_then(Value::as_bool) {
                        params["resolveConflicts"] = json!(rc);
                    }
                }
                return Ok(("cloud.sessions.create".into(), params, Duration::from_secs(340)));
            }
            let quick = opt_bool(&given, "quick");
            let mut params = given.clone();
            if !quick {
                let worktree = params
                    .remove("useWorktree")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                params.insert("useWorktree".into(), json!(worktree));
                params.insert("onMain".into(), json!(!worktree));
            }
            if !params.contains_key("model") {
                params.insert("model".into(), json!(""));
            }
            Ok((
                "sessions.create".into(),
                Value::Object(params),
                Duration::from_secs(60),
            ))
        }
        "sessions_rename" => {
            let session = opt_str(&given, "session")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: session"))?;
            let title = given
                .get("title")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: title"))?;
            if let Some(machine) = machine_name_for(&given, Some(session)) {
                return Ok((
                    "machine.sessions.rename".into(),
                    json!({ "machine": machine, "session": session, "title": title }),
                    long_timeout,
                ));
            }
            Ok((
                "sessions.rename".into(),
                json!({ "session": session, "title": title }),
                default_timeout,
            ))
        }
        "sessions_pin" => {
            let session = opt_str(&given, "session")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: session"))?;
            let pinned = given
                .get("pinned")
                .and_then(Value::as_bool)
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: pinned"))?;
            let cmd = if pinned { "sessions.pin" } else { "sessions.unpin" };
            Ok((cmd.into(), json!({ "session": session }), default_timeout))
        }
        "sessions_status" => {
            let session = opt_str(&given, "session")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: session"))?;
            let status = opt_str(&given, "status")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: status"))?;
            Ok((
                "sessions.status".into(),
                json!({ "session": session, "status": status }),
                default_timeout,
            ))
        }
        "sessions_archive" => {
            let sessions = given
                .get("sessions")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing non-empty sessions array"))?;
            let archived = given.get("archived").and_then(Value::as_bool).unwrap_or(true);
            let first = sessions.first().and_then(Value::as_str);
            if let Some(machine) = machine_name_for(&given, first) {
                return Ok((
                    "machine.sessions.archive".into(),
                    json!({ "machine": machine, "sessions": sessions, "archived": archived }),
                    long_timeout,
                ));
            }
            let cmd = if archived { "sessions.archive" } else { "sessions.unarchive" };
            Ok((cmd.into(), json!({ "sessions": sessions }), default_timeout))
        }
        "sessions_stop" => {
            let children_of = opt_str(&given, "childrenOf")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: childrenOf"))?;
            Ok((
                "sessions.stop".into(),
                json!({ "childrenOf": children_of }),
                default_timeout,
            ))
        }
        "sessions_report" => {
            let params = if let Some(lead) = opt_str(&given, "childrenOf") {
                json!({ "childrenOf": lead })
            } else if let Some(session) = opt_str(&given, "session") {
                json!({ "session": session })
            } else {
                return Err(ToolError::new("invalid_arguments", "Provide either `session` or `childrenOf`."));
            };
            Ok(("sessions.report".into(), params, default_timeout))
        }
        "sessions_usage" => {
            let params = if let Some(lead) = opt_str(&given, "childrenOf") {
                json!({ "childrenOf": lead })
            } else if let Some(session) = opt_str(&given, "session") {
                json!({ "session": session })
            } else {
                return Err(ToolError::new("invalid_arguments", "Provide either `session` or `childrenOf`."));
            };
            Ok(("sessions.usage".into(), params, default_timeout))
        }
        "sessions_children" => {
            let lead = opt_str(&given, "childrenOf")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: childrenOf"))?;
            Ok(("sessions.children".into(), json!({ "childrenOf": lead }), default_timeout))
        }
        "tabs_list" => {
            let session = opt_str(&given, "session")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: session"))?;
            if let Some(machine) = machine_name_for(&given, Some(session)) {
                return Ok((
                    "machine.tabs.list".into(),
                    json!({ "machine": machine, "session": session }),
                    long_timeout,
                ));
            }
            Ok(("tabs.list".into(), json!({ "session": session }), default_timeout))
        }
        "send_prompt" => {
            let target = opt_str(&given, "target")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: target"))?;
            let text = given
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: text"))?;
            if let Some(machine) = machine_name_for(&given, Some(target)) {
                return Ok((
                    "machine.send".into(),
                    json!({
                        "machine": machine,
                        "target": target,
                        "text": text,
                        "tab": opt_str(&given, "tab"),
                        "idempotencyKey": opt_str(&given, "idempotencyKey"),
                    }),
                    long_timeout,
                ));
            }
            if is_cloud_key(target) {
                return Ok((
                    "cloud.send".into(),
                    json!({
                        "target": target,
                        "text": text,
                        "tab": opt_str(&given, "tab"),
                        "idempotencyKey": opt_str(&given, "idempotencyKey"),
                    }),
                    Duration::from_secs(60),
                ));
            }
            Ok(("send".into(), json!({ "target": target, "text": text }), default_timeout))
        }
        "read_transcript" => {
            let target = opt_str(&given, "target")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: target"))?;
            let since = given.get("since").and_then(Value::as_u64);
            let tail = given.get("tail").and_then(Value::as_u64);
            if let Some(machine) = machine_name_for(&given, Some(target)) {
                return Ok((
                    "machine.read".into(),
                    json!({ "machine": machine, "target": target, "since": since, "tail": tail, "tab": opt_str(&given, "tab") }),
                    long_timeout,
                ));
            }
            if is_cloud_key(target) {
                return Ok((
                    "cloud.read".into(),
                    json!({ "target": target, "since": since, "tail": tail, "tab": opt_str(&given, "tab") }),
                    Duration::from_secs(60),
                ));
            }
            Ok((
                "read".into(),
                json!({ "target": target, "since": since, "tail": tail }),
                default_timeout,
            ))
        }
        "wait_session" => {
            let raw_seconds = given.get("timeoutSeconds").and_then(Value::as_u64).unwrap_or(DEFAULT_WAIT_SECONDS);
            let seconds = raw_seconds.clamp(1, 3600);
            let mode = opt_str(&given, "mode").unwrap_or("any");
            let wait_timeout = Duration::from_secs(seconds.saturating_add(15).max(30));
            if let Some(lead) = opt_str(&given, "childrenOf") {
                return Ok((
                    "wait".into(),
                    json!({ "childrenOf": lead, "mode": mode, "timeoutSeconds": seconds, "withReply": true }),
                    wait_timeout,
                ));
            }
            if let Some(targets) = given.get("targets").and_then(Value::as_array) {
                if targets.is_empty() {
                    return Err(ToolError::new("invalid_arguments", "`targets` must not be empty."));
                }
                return Ok((
                    "wait".into(),
                    json!({ "targets": targets, "mode": mode, "timeoutSeconds": seconds, "withReply": true }),
                    wait_timeout,
                ));
            }
            let target = opt_str(&given, "target")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Provide `target`, `targets`, or `childrenOf`."))?;
            if let Some(machine) = machine_name_for(&given, Some(target)) {
                return Ok((
                    "machine.wait".into(),
                    json!({ "machine": machine, "target": target, "timeoutSeconds": seconds, "tab": opt_str(&given, "tab"), "withReply": true }),
                    wait_timeout,
                ));
            }
            if is_cloud_key(target) {
                return Ok((
                    "cloud.wait".into(),
                    json!({ "target": target, "timeoutSeconds": seconds, "tab": opt_str(&given, "tab"), "withReply": true }),
                    wait_timeout,
                ));
            }
            Ok((
                "wait".into(),
                json!({ "target": target, "timeoutSeconds": seconds, "withReply": true }),
                wait_timeout,
            ))
        }
        "permissions_list" => {
            if let Some(machine) = opt_str(&given, "machine") {
                return Ok((
                    "machine.permissions.list".into(),
                    json!({ "machine": machine }),
                    long_timeout,
                ));
            }
            Ok(("permissions.list".into(), json!({}), default_timeout))
        }
        "permissions_decide" => {
            let request = opt_str(&given, "request")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: request"))?;
            let decision = opt_str(&given, "decision")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: decision"))?;
            if !matches!(decision, "allow" | "deny") {
                return Err(ToolError::new("invalid_arguments", "`decision` must be `allow` or `deny`."));
            }
            let option = if decision == "allow" { opt_str(&given, "option") } else { None };
            if let Some(machine) = opt_str(&given, "machine") {
                return Ok((
                    format!("machine.permissions.{decision}"),
                    json!({ "machine": machine, "request": request, "option": option }),
                    long_timeout,
                ));
            }
            Ok((
                format!("permissions.{decision}"),
                json!({ "request": request, "option": option }),
                default_timeout,
            ))
        }
        "worktrees_list" => {
            let project = opt_str(&given, "project");
            if let Some(machine) = machine_name_for(&given, project) {
                return Ok((
                    "machine.worktrees.list".into(),
                    json!({ "machine": machine, "project": project }),
                    long_timeout,
                ));
            }
            Ok(("worktrees.list".into(), json!({ "project": project }), default_timeout))
        }
        "worktrees_rename" => {
            let worktree = opt_str(&given, "worktree")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: worktree"))?;
            let new_name = opt_str(&given, "name")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: name"))?;
            Ok((
                "worktrees.rename".into(),
                json!({ "worktree": worktree, "name": new_name, "project": opt_str(&given, "project") }),
                default_timeout,
            ))
        }
        "worktrees_delete" => {
            let worktree = opt_str(&given, "worktree")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: worktree"))?;
            let project = opt_str(&given, "project");
            let confirmed = opt_bool(&given, "confirmed");
            let dry_run = opt_bool(&given, "dryRun");
            if confirmed && dry_run {
                return Err(ToolError::new("invalid_arguments", "`confirmed` and `dryRun` are mutually exclusive."));
            }
            let mut params = json!({
                "worktree": worktree,
                "project": project,
                "confirmed": confirmed,
                "force": opt_bool(&given, "force"),
                "dryRun": dry_run,
                "sessions": given.get("sessions").cloned().unwrap_or(Value::Null),
            });
            let machine = machine_name_for(&given, project).or_else(|| machine_name_for(&given, Some(worktree)));
            if let Some(machine) = machine {
                if !confirmed && !dry_run {
                    return Err(ToolError::new(
                        "invalid_arguments",
                        "Pass `dryRun: true` to preview deletion or `confirmed: true` to delete a paired machine's worktree.",
                    ));
                }
                params["machine"] = json!(machine);
                return Ok(("machine.worktrees.delete".into(), params, Duration::from_secs(330)));
            }
            Ok(("worktrees.delete".into(), params, Duration::from_secs(480)))
        }
        "workspace_diff" | "terminal_output" | "diff_comments" => {
            let caller = resolved_caller(&given);
            let mut params = given;
            params.remove("session");
            params.remove("tab");
            params.remove("cwd");
            params.insert("caller".into(), caller);
            Ok((format!("mcp.{name}"), Value::Object(params), default_timeout))
        }
        "issues_list" => Ok((
            "issues.list".into(),
            json!({
                "project": opt_str(&given, "project"),
                "provider": opt_str(&given, "provider"),
                "assignedToMe": opt_bool(&given, "assignedToMe"),
                "team": opt_str(&given, "team"),
                "search": opt_str(&given, "search"),
            }),
            Duration::from_secs(60),
        )),
        "issues_view" => {
            let issue = opt_str(&given, "issue")
                .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: issue"))?;
            Ok((
                "issues.view".into(),
                json!({
                    "issue": issue,
                    "project": opt_str(&given, "project"),
                    "provider": opt_str(&given, "provider"),
                    "comments": opt_bool(&given, "comments"),
                    "caller": default_caller,
                }),
                Duration::from_secs(60),
            ))
        }
        "issues_create" => {
            let mut params = given;
            params.insert("caller".into(), default_caller);
            Ok(("issues.create".into(), Value::Object(params), Duration::from_secs(120)))
        }
        "issues_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(action.as_str(), "comment" | "status" | "assign" | "label") {
                return Err(ToolError::new("invalid_arguments", format!("Unknown issues_manage action: {action}")));
            }
            given.insert("caller".into(), default_caller);
            Ok((format!("issues.{action}"), Value::Object(given), Duration::from_secs(120)))
        }
        "pipelines_manage" => {
            let action = take_action(&mut given)?;
            given.insert("caller".into(), default_caller);
            let cmd = match action.as_str() {
                "list" | "show" | "start" | "autoMerge" | "resolveConflicts" => format!("pipelines.{action}"),
                "stop" | "resume" | "advance" | "review" | "merge" | "refresh" => {
                    given.insert("action".into(), json!(action));
                    "pipelines.act".into()
                }
                "resolve" => {
                    given.remove("restart");
                    given.insert("action".into(), json!("restartResolve"));
                    "pipelines.act".into()
                }
                other => return Err(ToolError::new("invalid_arguments", format!("Unknown pipelines_manage action: {other}"))),
            };
            Ok((cmd, Value::Object(given), Duration::from_secs(120)))
        }
        "runs_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(
                action.as_str(),
                "list" | "show" | "create" | "start" | "stop" | "merge" | "sendBack" | "takeOver"
                    | "finish" | "skip" | "widen" | "note" | "checkFailed" | "cleanup"
            ) {
                return Err(ToolError::new("invalid_arguments", format!("Unknown runs_manage action: {action}")));
            }
            given.insert("caller".into(), default_caller);
            let timeout = if action == "merge" { Duration::from_secs(300) } else { long_timeout };
            Ok((format!("runs.{action}"), Value::Object(given), timeout))
        }
        "bots_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(
                action.as_str(),
                "list" | "show" | "create" | "rename" | "pause" | "resume" | "delete" | "pauseAll" | "resumeAll"
            ) {
                return Err(ToolError::new("invalid_arguments", format!("Unknown bots_manage action: {action}")));
            }
            Ok((format!("bots.{action}"), Value::Object(given), default_timeout))
        }
        "bots_items_manage" => {
            let action = take_action(&mut given)?;
            let cmd = match action.as_str() {
                "items_list" => "bots.items.list",
                "items_show" => "bots.items.show",
                "memory_list" => "bots.memory.list",
                "memory_add" => "bots.memory.add",
                "memory_forget" => "bots.memory.forget",
                other => return Err(ToolError::new("invalid_arguments", format!("Unknown bots_items_manage action: {other}"))),
            };
            Ok((cmd.into(), Value::Object(given), default_timeout))
        }
        "automations_list" => Ok((
            "automations.list".into(),
            json!({
                "project": opt_str(&given, "project"),
                "includeDuties": opt_bool(&given, "includeDuties"),
            }),
            default_timeout,
        )),
        "automations_create" => Ok((
            "automations.create".into(),
            Value::Object(given),
            Duration::from_secs(60),
        )),
        "automations_manage" => {
            let action = take_action(&mut given)?;
            match action.as_str() {
                "show" | "runs" | "update" | "run" | "delete" => Ok((
                    format!("automations.{action}"),
                    Value::Object(given),
                    Duration::from_secs(60),
                )),
                "enable" | "disable" => {
                    given.insert("enabled".into(), json!(action == "enable"));
                    Ok((
                        "automations.setEnabled".into(),
                        Value::Object(given),
                        default_timeout,
                    ))
                }
                other => Err(ToolError::new(
                    "invalid_arguments",
                    format!("Unknown automations_manage action: {other}"),
                )),
            }
        }
        "machines_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(action.as_str(), "list" | "status" | "add" | "remove") {
                return Err(ToolError::new("invalid_arguments", format!("Unknown machines_manage action: {action}")));
            }
            let timeout = if action == "add" { Duration::from_secs(150) } else { long_timeout };
            Ok((format!("machine.{action}"), Value::Object(given), timeout))
        }
        "cloud_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(action.as_str(), "status" | "stop" | "resume") {
                return Err(ToolError::new("invalid_arguments", format!("Unknown cloud_manage action: {action}")));
            }
            Ok((format!("cloud.{action}"), Value::Object(given), Duration::from_secs(60)))
        }
        "share_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(action.as_str(), "list" | "create" | "edit" | "revoke" | "stop") {
                return Err(ToolError::new("invalid_arguments", format!("Unknown share_manage action: {action}")));
            }
            if action == "create" && !given.contains_key("settings") {
                let role = opt_str(&given, "role").unwrap_or("viewer");
                let people_list: Vec<Value> = given
                    .get("people")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(|email| json!({ "email": email.trim(), "role": role }))
                            .collect()
                    })
                    .unwrap_or_default();
                let lifetime = given
                    .get("expiresInSeconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(3600);
                let expires_at = chrono::Utc::now()
                    .timestamp_millis()
                    .saturating_add(i64::try_from(lifetime.saturating_mul(1000)).unwrap_or(i64::MAX));
                let settings = json!({
                    "audience": if !people_list.is_empty() { "people" } else { "anyone" },
                    "role": role,
                    "people": people_list,
                    "expiresAt": expires_at,
                    "approveEachPerson": given.get("approveEachPerson").and_then(Value::as_bool).unwrap_or(true),
                    "canApprove": opt_bool(&given, "canApprove"),
                    "maximumPeople": given.get("maximumPeople").and_then(Value::as_u64).unwrap_or(8),
                    "singleUse": opt_bool(&given, "singleUse"),
                });
                let session_id = opt_str(&given, "sessionId")
                    .ok_or_else(|| ToolError::new("invalid_arguments", "Missing required parameter: sessionId"))?;
                let direct_only = opt_bool(&given, "directOnly");
                return Ok((
                    "share.create".into(),
                    json!({ "sessionId": session_id, "settings": settings, "directOnly": direct_only }),
                    default_timeout,
                ));
            }
            if action == "revoke" && !given.contains_key("removeGuests") {
                given.insert("removeGuests".into(), json!(true));
            }
            Ok((format!("share.{action}"), Value::Object(given), default_timeout))
        }
        "floating_window" => {
            let action = take_action(&mut given)?;
            if !matches!(action.as_str(), "show" | "hide" | "toggle") {
                return Err(ToolError::new("invalid_arguments", format!("Unknown floating_window action: {action}")));
            }
            Ok((
                format!("floating.{action}"),
                json!({ "session": opt_str(&given, "session") }),
                default_timeout,
            ))
        }
        "vm_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(action.as_str(), "inventory" | "status" | "start" | "stop" | "tools" | "call" | "screenshot") {
                return Err(ToolError::new("invalid_arguments", format!("Unknown vm_manage action: {action}")));
            }
            let timeout = Duration::from_secs(if action == "start" { 25 * 60 } else { 150 });
            Ok((format!("vm.{action}"), Value::Object(given), timeout))
        }
        "artifacts_manage" => {
            let action = take_action(&mut given)?;
            if !matches!(action.as_str(), "list" | "show") {
                return Err(ToolError::new("invalid_arguments", format!("Unknown artifacts_manage action: {action}")));
            }
            given.insert("caller".into(), default_caller);
            Ok((format!("artifacts.{action}"), Value::Object(given), default_timeout))
        }
        // Built-in browser, simulator, and memory tools pass through to `mcp.<name>`.
        other => {
            let caller = resolved_caller(&given);
            given.remove("session");
            given.remove("tab");
            given.remove("cwd");
            let mut params = Value::Object(given);
            params["caller"] = caller;
            let timeout = match other {
                "simulator_open" | "simulator_app" | "browser_navigate" | "browser_interact" | "browser_screenshot" => {
                    long_timeout
                }
                _ => default_timeout,
            };
            Ok((format!("mcp.{other}"), params, timeout))
        }
    }
}

/// Static MCP resources advertised in full mode (`resources/list`).
pub fn full_resources() -> Vec<Value> {
    vec![
        json!({
            "uri": "terminalx://status",
            "name": "TerminalX Status",
            "description": "Live TerminalX app status, projects, and running tabs.",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "terminalx://projects",
            "name": "TerminalX Projects",
            "description": "Projects registered in TerminalX on this computer.",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "terminalx://sessions",
            "name": "TerminalX Sessions",
            "description": "Active TerminalX sessions and their live status.",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "terminalx://permissions",
            "name": "Pending Permissions",
            "description": "Pending agent permission requests waiting for approval.",
            "mimeType": "application/json"
        }),
    ]
}

/// Dynamic MCP resource templates advertised in full mode (`resources/templates/list`).
pub fn full_resource_templates() -> Vec<Value> {
    vec![
        json!({
            "uriTemplate": "terminalx://sessions/{session}",
            "name": "Session Details",
            "description": "Detailed metadata, tabs, and usage for one TerminalX session.",
            "mimeType": "application/json"
        }),
        json!({
            "uriTemplate": "terminalx://sessions/{session}/transcript",
            "name": "Session Transcript",
            "description": "Recent transcript events for one TerminalX session.",
            "mimeType": "application/json"
        }),
    ]
}

/// Resolve an MCP `resources/read` URI in full mode through `executor`,
/// enforcing cross-machine and cloud boundaries.
pub fn read_full_resource_with_policy(
    executor: &dyn ToolExecutor,
    uri: &str,
    policy: ExternalMcpPolicy,
) -> Result<Value, ToolError> {
    if let Err(msg) = check_resource_uri_policy(uri, policy) {
        return Err(ToolError::new("forbidden", msg));
    }
    read_full_resource(executor, uri)
}

/// Resolve an MCP `resources/read` URI in full mode through `executor`.
pub fn read_full_resource(executor: &dyn ToolExecutor, uri: &str) -> Result<Value, ToolError> {
    let trimmed = uri.trim();
    let value = match trimmed {
        "terminalx://status" => executor.call_tool("terminalx_status", json!({}))?,
        "terminalx://projects" => executor.call_tool("projects_list", json!({}))?,
        "terminalx://sessions" => executor.call_tool("sessions_list", json!({}))?,
        "terminalx://permissions" => executor.call_tool("permissions_list", json!({}))?,
        other => {
            let Some(rest) = other.strip_prefix("terminalx://sessions/") else {
                return Err(ToolError::new("not_found", format!("Unknown resource URI: {trimmed}")));
            };
            if let Some(session) = rest.strip_suffix("/transcript") {
                let session = session.trim();
                if session.is_empty() || session.contains('/') {
                    return Err(ToolError::new("invalid_arguments", format!("Invalid session URI: {trimmed}")));
                }
                executor.call_tool("read_transcript", json!({ "target": session, "tail": 100 }))?
            } else {
                let session = rest.trim();
                if session.is_empty() || session.contains('/') {
                    return Err(ToolError::new("invalid_arguments", format!("Invalid session URI: {trimmed}")));
                }
                executor.call_tool("sessions_show", json!({ "session": session }))?
            }
        }
    };
    let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
    Ok(json!({
        "contents": [{
            "uri": trimmed,
            "mimeType": "application/json",
            "text": text,
        }]
    }))
}

/// Ready-to-paste client configuration snippets for `terminalx mcp config`.
pub fn client_config_json(exe: &str, http: bool, host: &str, port: u16, read_only: bool) -> Value {
    if http {
        json!({
            "mcpServers": {
                "terminalx": {
                    "type": "http",
                    "url": format!("http://{host}:{port}/mcp"),
                    "headers": {
                        "Authorization": "Bearer ${TERMINALX_MCP_HTTP_TOKEN}"
                    }
                }
            }
        })
    } else {
        let mut args = vec!["mcp", "--full"];
        if read_only {
            args.push("--read-only");
        }
        json!({
            "mcpServers": {
                "terminalx": {
                    "type": "stdio",
                    "command": exe,
                    "args": args
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::{
        extract_mcp_cli_args, handle_message_with_mode, parse_mcp_cli_args, running_inside_tab_env,
        McpCliCommand, McpExposureMode,
    };
    use std::sync::Mutex;

    struct RecordingExec {
        calls: Mutex<Vec<(String, Value)>>,
    }

    impl RecordingExec {
        fn new() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
            }
        }
    }

    impl ToolExecutor for RecordingExec {
        fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, ToolError> {
            self.calls.lock().unwrap().push((name.to_string(), arguments.clone()));
            Ok(json!({ "tool": name, "args": arguments }))
        }
    }

    #[test]
    fn full_mode_exposes_unique_valid_tool_schemas_and_read_only_subset() {
        let all = full_tool_definitions(false);
        let ro = full_tool_definitions(true);
        assert!(all.len() >= 53, "expected comprehensive full-parity catalog, got {}", all.len());
        // Read-only includes purely read-only tools plus narrowed read-only *_manage tools.
        assert!(ro.len() > FULL_READ_ONLY_TOOLS.len());

        let mut seen = HashSet::new();
        for tool in &all {
            let name = tool["name"].as_str().expect("tool name");
            assert!(seen.insert(name.to_string()), "duplicate tool name: {name}");
            assert!(tool["description"].as_str().is_some_and(|d| !d.is_empty()), "missing description: {name}");
            assert_eq!(tool["inputSchema"]["type"], "object", "schema not object: {name}");
        }

        // Every purely read-only tool must be present in full mode.
        for &name in FULL_READ_ONLY_TOOLS {
            assert!(seen.contains(name), "read-only tool {name} missing from full catalog");
        }
        // Destructive/mutating standalone tools must not be in read-only mode.
        for mutating in ["sessions_create", "send_prompt", "permissions_decide", "projects_remove", "worktrees_delete"] {
            assert!(seen.contains(mutating), "{mutating} must exist in full mode");
            assert!(!is_full_tool(mutating, true), "{mutating} must be blocked in read-only mode");
        }
        // Read-only *_manage tools expose only their read-only action enums.
        let ro_pipelines = ro.iter().find(|t| t["name"] == "pipelines_manage").expect("pipelines_manage in ro");
        assert_eq!(ro_pipelines["inputSchema"]["properties"]["action"]["enum"], json!(["list", "show"]));

        // Appended memory_* and browser_* tools advertise optional session & cwd overrides.
        let mem_read = all.iter().find(|t| t["name"] == "memory_read").expect("memory_read");
        assert_eq!(mem_read["inputSchema"]["properties"]["session"]["type"], "string");
        assert_eq!(mem_read["inputSchema"]["properties"]["cwd"]["type"], "string");

        // bots_items_manage memory_forget schema matches control.rs (string `line`, integer `number`).
        let bots_items = all.iter().find(|t| t["name"] == "bots_items_manage").expect("bots_items_manage");
        assert_eq!(bots_items["inputSchema"]["properties"]["line"]["type"], "string");
        assert_eq!(bots_items["inputSchema"]["properties"]["number"]["type"], "integer");

        // issues_create includes jira provider.
        let issues_create = all.iter().find(|t| t["name"] == "issues_create").expect("issues_create");
        assert_eq!(issues_create["inputSchema"]["properties"]["provider"]["enum"], json!(["github", "linear", "jira"]));
    }

    #[test]
    fn read_only_mode_rejects_mutating_tools_and_mutating_actions_over_mcp_jsonrpc() {
        let exec = RecordingExec::new();
        let make_call = |name: &str, args: Value| {
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": name, "arguments": args }
            })
            .to_string()
        };

        let ro_policy = ExternalMcpPolicy::cli_full(true, false, false);
        let rw_local = ExternalMcpPolicy::cli_full(false, false, false);

        // Mutating standalone tool blocked in read-only mode.
        let create_call = make_call("sessions_create", json!({ "project": "api", "agent": "claude", "prompt": "hi" }));
        let refused = handle_message_with_mode(&exec, &create_call, McpExposureMode::Full(ro_policy)).unwrap();
        assert_eq!(refused["error"]["code"], -32602);
        assert!(refused["error"]["message"].as_str().unwrap().contains("--read-only"));

        // Mutating action on *_manage blocked; read-only action on *_manage allowed.
        let merge_pipeline = make_call("pipelines_manage", json!({ "action": "merge", "pipeline": "p1" }));
        let refused = handle_message_with_mode(&exec, &merge_pipeline, McpExposureMode::Full(ro_policy)).unwrap();
        assert_eq!(refused["error"]["code"], -32602);

        let list_pipelines = make_call("pipelines_manage", json!({ "action": "list" }));
        let allowed = handle_message_with_mode(&exec, &list_pipelines, McpExposureMode::Full(ro_policy)).unwrap();
        assert_eq!(allowed["result"]["isError"], false);

        // Cross-machine and Cloud calls are blocked when allow_paired_machines / allow_cloud are false!
        let cross_machine = make_call("sessions_list", json!({ "machine": "mac-studio" }));
        let refused = handle_message_with_mode(&exec, &cross_machine, McpExposureMode::Full(rw_local)).unwrap();
        assert_eq!(refused["error"]["code"], -32602);
        assert!(refused["error"]["message"].as_str().unwrap().contains("paired machine"));

        let cloud_call = make_call("projects_list", json!({ "cloud": true }));
        let refused = handle_message_with_mode(&exec, &cloud_call, McpExposureMode::Full(rw_local)).unwrap();
        assert_eq!(refused["error"]["code"], -32602);
        assert!(refused["error"]["message"].as_str().unwrap().contains("TerminalX Cloud"));

        // Mutating flags on browser_inspect / browser_screenshot blocked in read-only mode.
        let clear_console = make_call("browser_inspect", json!({ "kind": "console", "clear": true }));
        assert_eq!(
            handle_message_with_mode(&exec, &clear_console, McpExposureMode::Full(ro_policy)).unwrap()["error"]["code"],
            -32602
        );
        let save_shot = make_call("browser_screenshot", json!({ "path": "/tmp/out.png" }));
        assert_eq!(
            handle_message_with_mode(&exec, &save_shot, McpExposureMode::Full(ro_policy)).unwrap()["error"]["code"],
            -32602
        );
        let save_sim_shot = make_call("simulator_screenshot", json!({ "path": "/tmp/sim.png" }));
        assert_eq!(
            handle_message_with_mode(&exec, &save_sim_shot, McpExposureMode::Full(ro_policy)).unwrap()["error"]["code"],
            -32602
        );
        // Cloud artifacts_manage(show) without org is blocked when allow_cloud is false.
        let cloud_artifact_show = make_call("artifacts_manage", json!({ "action": "show", "artifact": "spec-1" }));
        assert_eq!(
            handle_message_with_mode(&exec, &cloud_artifact_show, McpExposureMode::Full(ro_policy)).unwrap()["error"]["code"],
            -32602
        );

        // Full read-write mode allows mutating local tool.
        let allowed = handle_message_with_mode(&exec, &create_call, McpExposureMode::Full(rw_local)).unwrap();
        assert_eq!(allowed["result"]["isError"], false);
        assert_eq!(exec.calls.lock().unwrap().len(), 2);
    }

    #[test]
    fn full_control_request_routes_local_cloud_and_machine_targets_accurately() {
        let caller = json!({ "session": null, "tab": null, "cwd": "/tmp" });

        // Local session creation defaults to worktree unless quick or useWorktree=false.
        let (cmd, params, _) = full_control_request(
            "sessions_create",
            json!({"project": "api", "agent": "claude", "prompt": "Fix CI", "mode": "auto"}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "sessions.create");
        assert_eq!(params["useWorktree"], true);
        assert_eq!(params["onMain"], false);
        assert_eq!(params["mode"], "auto");

        // Cloud session creation routes to cloud.sessions.create.
        let (cmd, params, timeout) = full_control_request(
            "sessions_create",
            json!({"project": "cloud:org/repo", "prompt": "Audit", "wake": true}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "cloud.sessions.create");
        assert_eq!(params["wake"], true);
        assert!(timeout >= Duration::from_secs(300));

        // Paired machine session creation routes to machine.sessions.create.
        let (cmd, params, _) = full_control_request(
            "sessions_create",
            json!({"machine": "mac-studio", "project": "api", "prompt": "Run tests"}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "machine.sessions.create");
        assert_eq!(params["machine"], "mac-studio");
        // No run starts there by itself, so "no pull request" is as good as kept; a switch turned on is refused, not dropped.
        for (place, switch, taken) in [
            (json!({"machine": "mac-studio", "project": "api"}), json!({"noPipeline": true, "autoMerge": false, "resolveConflicts": false}), true),
            (json!({"machine": "mac-studio", "project": "api"}), json!({"autoMerge": true}), false),
            (json!({"machine": "mac-studio", "project": "api"}), json!({"resolveConflicts": true}), false),
            (json!({"project": "cloud:org/api"}), json!({"noPipeline": true, "autoMerge": false}), true),
            (json!({"project": "cloud:org/api"}), json!({"autoMerge": true}), false),
            (json!({"project": "cloud:org/api"}), json!({"resolveConflicts": true}), false),
            (json!({"project": "cloud:org/api"}), json!({"resolveConflicts": true, "issue": "433"}), true),
        ] {
            let mut asked = json!({"prompt": "Run tests"});
            for part in [&place, &switch] { asked.as_object_mut().unwrap().extend(part.as_object().unwrap().clone()); }
            assert_eq!(full_control_request("sessions_create", asked.clone(), caller.clone()).is_ok(), taken, "{asked}");
        }

        // sessions_list rejects conflicting filters with allMachines.
        assert!(full_control_request(
            "sessions_list",
            json!({"allMachines": true, "project": "api"}),
            caller.clone(),
        )
        .is_err());

        // Read/send/wait route cleanly by target prefix, clamping wait timeoutSeconds.
        let (cmd, params, _) = full_control_request(
            "read_transcript",
            json!({"target": "cloud:ws1/s1", "tail": 25}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "cloud.read");
        assert_eq!(params["tail"], 25);

        let (cmd, params, _) = full_control_request(
            "send_prompt",
            json!({"target": "s1", "text": "continue"}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "send");
        assert_eq!(params["target"], "s1");

        let (cmd, params, timeout) = full_control_request(
            "wait_session",
            json!({"targets": ["s1", "s2"], "mode": "all", "timeoutSeconds": 999_999}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "wait");
        assert_eq!(params["mode"], "all");
        assert_eq!(params["timeoutSeconds"], 3600);
        assert!(timeout >= Duration::from_secs(3600));

        // Wherever the session runs, the answer brings what its agent said.
        for (arguments, command) in [
            (json!({"target": "s1"}), "wait"),
            (json!({"targets": ["s1", "s2"]}), "wait"),
            (json!({"childrenOf": "s1"}), "wait"),
            (json!({"target": "machine:m1:p1:s1"}), "machine.wait"),
            (json!({"target": "s1", "machine": "Studio"}), "machine.wait"),
            (json!({"target": "cloud:org-a:ws-1:s1"}), "cloud.wait"),
        ] {
            let (cmd, params, _) = full_control_request("wait_session", arguments.clone(), caller.clone()).unwrap();
            assert_eq!((cmd.as_str(), &params["withReply"]), (command, &json!(true)), "{arguments}");
        }

        // Permissions decide maps to allow/deny.
        let (cmd, params, _) = full_control_request(
            "permissions_decide",
            json!({"request": "req-1", "decision": "allow", "option": "once"}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "permissions.allow");
        assert_eq!(params["option"], "once");

        // Pipelines resolve maps to `restartResolve` (matching engine::Action).
        let (cmd, params, _) = full_control_request(
            "pipelines_manage",
            json!({"action": "resolve", "pipeline": "p1", "restart": true}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "pipelines.act");
        assert_eq!(params["action"], "restartResolve");
        assert_eq!(params["pipeline"], "p1");
        assert!(params.get("restart").is_none());

        // worktrees_delete uses 480s local / 330s machine timeouts and requires confirmed or dryRun on machines.
        let (cmd, _, timeout) = full_control_request(
            "worktrees_delete",
            json!({"worktree": "wt-1", "confirmed": true}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "worktrees.delete");
        assert_eq!(timeout, Duration::from_secs(480));
        assert!(full_control_request(
            "worktrees_delete",
            json!({"worktree": "machine:mac-1:wt-1"}),
            caller.clone(),
        )
        .is_err());
        let (cmd, params, timeout) = full_control_request(
            "worktrees_delete",
            json!({"worktree": "machine:mac-1:wt-1", "dryRun": true}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "machine.worktrees.delete");
        assert_eq!(params["machine"], "mac-1");
        assert_eq!(timeout, Duration::from_secs(330));

        // machines_manage(add) gets 150s pairing timeout.
        let (cmd, _, timeout) = full_control_request(
            "machines_manage",
            json!({"action": "add", "code": "txpair://abc"}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "machine.add");
        assert_eq!(timeout, Duration::from_secs(150));

        // share_manage(create) builds full ShareSettings from ergonomic params.
        let (cmd, params, _) = full_control_request(
            "share_manage",
            json!({"action": "create", "sessionId": "s1", "role": "driver", "people": ["a@example.com"], "directOnly": true}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "share.create");
        assert_eq!(params["sessionId"], "s1");
        assert_eq!(params["directOnly"], true);
        assert_eq!(params["settings"]["audience"], "people");
        assert_eq!(params["settings"]["role"], "driver");
        assert_eq!(params["settings"]["people"][0]["email"], "a@example.com");

        // Workspace diff and memory_read override caller session/cwd cleanly.
        let (cmd, params, _) = full_control_request(
            "workspace_diff",
            json!({"session": "sess-9", "staged": true}),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "mcp.workspace_diff");
        assert_eq!(params["caller"]["session"], "sess-9");
        assert_eq!(params["staged"], true);
        assert!(params.get("session").is_none());

        let (cmd, params, _) = full_control_request(
            "memory_read",
            json!({"cwd": "/repo/app", "topic": "architecture"}),
            caller,
        )
        .unwrap();
        assert_eq!(cmd, "mcp.memory_read");
        assert_eq!(params["caller"]["cwd"], "/repo/app");
        assert_eq!(params["topic"], "architecture");
        assert!(params.get("cwd").is_none());
    }

    #[test]
    fn resources_list_templates_and_read_work_in_full_mode_only() {
        let exec = RecordingExec::new();
        let list_req = r#"{"jsonrpc":"2.0","id":1,"method":"resources/list"}"#;
        let tmpl_req = r#"{"jsonrpc":"2.0","id":2,"method":"resources/templates/list"}"#;
        let read_req = r#"{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"uri":"terminalx://sessions/abc123/transcript"}}"#;

        // Tab-scoped mode rejects resources/list (backward compat).
        let tab_err = handle_message_with_mode(&exec, list_req, McpExposureMode::TabScoped { session_tools: false, portfolio_tools: Some(false) }).unwrap();
        assert_eq!(tab_err["error"]["code"], -32601);

        // Full mode serves resources, templates, and dynamic reads (blocking remote machines by default).
        let ro_policy = ExternalMcpPolicy::safe_default();
        let list_resp = handle_message_with_mode(&exec, list_req, McpExposureMode::Full(ro_policy)).unwrap();
        assert_eq!(list_resp["result"]["resources"].as_array().unwrap().len(), 4);

        let tmpl_resp = handle_message_with_mode(&exec, tmpl_req, McpExposureMode::Full(ro_policy)).unwrap();
        assert_eq!(tmpl_resp["result"]["resourceTemplates"].as_array().unwrap().len(), 2);

        let read_resp = handle_message_with_mode(&exec, read_req, McpExposureMode::Full(ro_policy)).unwrap();
        assert_eq!(read_resp["result"]["contents"][0]["uri"], "terminalx://sessions/abc123/transcript");

        let remote_read = r#"{"jsonrpc":"2.0","id":4,"method":"resources/read","params":{"uri":"terminalx://sessions/machine:mac1:s1"}}"#;
        let remote_err = handle_message_with_mode(&exec, remote_read, McpExposureMode::Full(ro_policy)).unwrap();
        assert_eq!(remote_err["error"]["code"], -32602);
        let calls = exec.calls.lock().unwrap();
        assert_eq!(calls[0].0, "read_transcript");
        assert_eq!(calls[0].1["target"], "abc123");
    }

    #[test]
    fn mcp_cli_arg_parser_windows_shim_and_tab_escape_guard() {
        let s = |vals: &[&str]| vals.iter().map(|v| v.to_string()).collect::<Vec<_>>();
        assert_eq!(extract_mcp_cli_args(&s(&["terminalx", "mcp", "--full"])), Some(&s(&["--full"])[..]));
        assert_eq!(extract_mcp_cli_args(&s(&["raccoon.exe", "terminalx", "mcp", "--full"])), Some(&s(&["--full"])[..]));
        assert_eq!(extract_mcp_cli_args(&s(&["raccoon.exe", "tnx", "mcp", "http"])), Some(&s(&["http"])[..]));
        assert_eq!(extract_mcp_cli_args(&s(&["terminalx", "sessions", "list"])), None);

        for full in [&["mcp", "--full"][..], &["mcp", "--external"], &["terminalx", "mcp", "--read-only", "--external"], &["mcp", "http", "--port", "8899"]] {
            assert!(crate::mcp_server::starts_full_server(full.iter().copied()), "{full:?}");
        }
        for other in [&["mcp"][..], &["docs", "--full"], &["mcp", "config", "--http"], &["mcp", "--full", "--not-ours"], &[]] {
            assert!(!crate::mcp_server::starts_full_server(other.iter().copied()), "{other:?}");
        }

        assert_eq!(parse_mcp_cli_args(&s(&[])).unwrap(), McpCliCommand::TabScopedStdio);
        assert_eq!(
            parse_mcp_cli_args(&s(&["--full", "--data-dir", "/other/terminalx", "--read-only"])).unwrap(),
            McpCliCommand::FullStdio { policy: ExternalMcpPolicy::cli_full(true, false, false), data_dir: Some("/other/terminalx".into()) }
        );
        assert!(parse_mcp_cli_args(&s(&["--full", "--data-dir"])).is_err());
        assert!(parse_mcp_cli_args(&s(&["--data-dir", "/other/terminalx"])).is_err(), "a tab's own server always belongs to its app");
        assert_eq!(
            parse_mcp_cli_args(&s(&["--full"])).unwrap(),
            McpCliCommand::FullStdio {
                policy: ExternalMcpPolicy::cli_full(false, false, false),
                data_dir: None,
            }
        );
        assert_eq!(
            parse_mcp_cli_args(&s(&["--full", "--read-only", "--allow-machines"])).unwrap(),
            McpCliCommand::FullStdio {
                policy: ExternalMcpPolicy::cli_full(true, true, false),
                data_dir: None,
            }
        );
        assert_eq!(
            parse_mcp_cli_args(&s(&["http", "--port", "8899", "--read-only", "--public-url", "https://mcp.example.com"])).unwrap(),
            McpCliCommand::Http {
                host: "127.0.0.1".parse().unwrap(),
                port: 8899,
                policy: ExternalMcpPolicy::cli_full(true, false, false),
                allow_remote: false,
                public_url: Some("https://mcp.example.com".into()),
                token_env: None,
            }
        );
        assert_eq!(
            parse_mcp_cli_args(&s(&["config", "--http", "--port", "8899"])).unwrap(),
            McpCliCommand::Config {
                http: true,
                host: "127.0.0.1".into(),
                port: 8899,
                read_only: false,
            }
        );
        assert!(parse_mcp_cli_args(&s(&["--read-only"])).is_err());

        // Tab env detection checks ALL 6 tab/hook control environment variables.
        let tab_token = crate::hooks::mint_tab_token("master", &crate::hooks::TabCapability {
            session_id: "s1".into(), tab_id: "t1".into(), launch_id: "l1".into(), permission_mode: "plan".into(),
            bot_id: None, bot_access: None, orchestration_role: "standard".into(),
        });
        assert!(running_inside_tab_env(Some(&tab_token), None, None, None, None, None));
        assert!(running_inside_tab_env(None, Some("s1"), None, None, None, None));
        assert!(running_inside_tab_env(None, None, Some("t1"), None, None, None));
        assert!(running_inside_tab_env(None, None, None, Some("hook-tok"), None, None));
        assert!(running_inside_tab_env(None, None, None, None, Some("/tmp/hook.sock"), None));
        assert!(running_inside_tab_env(None, None, None, None, None, Some("/tmp/ctrl.sock")));
        assert!(!running_inside_tab_env(None, None, None, None, None, None));
        assert!(!running_inside_tab_env(Some("master-token"), None, None, None, None, None));

        // Client config helper produces valid stdio and HTTP configs.
        let stdio_cfg = client_config_json("terminalx", false, "127.0.0.1", 7742, true);
        assert_eq!(stdio_cfg["mcpServers"]["terminalx"]["args"], json!(["mcp", "--full", "--read-only"]));
        let http_cfg = client_config_json("terminalx", true, "127.0.0.1", 7742, false);
        assert_eq!(http_cfg["mcpServers"]["terminalx"]["url"], "http://127.0.0.1:7742/mcp");
    }

    #[test]
    fn an_app_that_reads_only_the_start_of_the_instructions_can_still_give_an_agent_work() {
        let work = instructions(ExternalMcpPolicy::cli_full(false, false, false));
        let start: String = work.chars().take(512).collect();
        for needed in ["projects_list", "sessions_create", "wait_session", "timeout", "call it again", "send_prompt", "`targets`", "`mode: \"all\"`"] {
            assert!(start.contains(needed), "{needed} is not in the first 512 characters");
        }
        assert!(work.contains("`noPipeline: true`"), "an app told to open no pull request has to know how to say so");
        assert!(!work.contains("machines_manage") && !work.contains("Cloud VMs"));
        let look = instructions(ExternalMcpPolicy::safe_default());
        assert!(!look.contains("sessions_create") && !look.contains("send_prompt") && !look.contains("noPipeline"), "it is not told of tools it does not have");
        let all = instructions(ExternalMcpPolicy::cli_full(false, true, true));
        assert!(all.contains("machines_manage") && all.contains("Cloud VMs"));
    }

    #[test]
    fn every_tool_of_ours_has_a_title_and_only_ones_that_add_say_they_lose_nothing() {
        let tools = full_tool_definitions(false);
        for tool in full_tool_definitions_raw() {
            let name = tool["name"].as_str().unwrap();
            let own = !name.starts_with("browser_") && !name.starts_with("memory_") && !name.starts_with("simulator_") && name != "open_browser_tab" && name != "update_steps";
            assert!(!own || tool_title(name).is_some(), "{name} has no title");
        }
        for name in ADDS_ONLY {
            let tool = tools.iter().find(|tool| tool["name"] == *name).unwrap_or_else(|| panic!("{name} is not a tool"));
            assert_eq!(tool["annotations"]["destructiveHint"], false);
        }
        for name in ["worktrees_delete", "projects_remove", "sessions_stop", "permissions_decide"] {
            let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
            assert_ne!(tool["annotations"]["destructiveHint"], false, "{name}");
        }
    }

    #[test]
    fn full_mode_automations_tools_route_and_enforce_read_only() {
        let caller = json!({ "session": null, "tab": null, "cwd": "/tmp" });

        let (cmd, params, _) = full_control_request(
            "automations_list",
            json!({ "project": "api", "includeDuties": true }),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "automations.list");
        assert_eq!(params, json!({ "project": "api", "includeDuties": true }));

        let (cmd, params, _) = full_control_request(
            "automations_create",
            json!({
                "name": "PR review",
                "project": "api",
                "agent": "claude",
                "prompt": "Review PR",
                "eventTrigger": {
                    "source": { "kind": "githubPullRequest", "repo": "acme/api", "events": ["opened"] },
                    "pollIntervalMinutes": 5,
                    "maxRunsPerTick": 2
                }
            }),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "automations.create");
        assert_eq!(params["name"], "PR review");
        assert_eq!(params["eventTrigger"]["source"]["kind"], "githubPullRequest");

        let (cmd, params, _) = full_control_request(
            "automations_manage",
            json!({ "action": "enable", "automation": "a1" }),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "automations.setEnabled");
        assert_eq!(params["enabled"], true);

        let (cmd, params, _) = full_control_request(
            "automations_manage",
            json!({ "action": "disable", "automation": "a1" }),
            caller.clone(),
        )
        .unwrap();
        assert_eq!(cmd, "automations.setEnabled");
        assert_eq!(params["enabled"], false);

        let (cmd, params, _) = full_control_request(
            "automations_manage",
            json!({ "action": "runs", "automation": "a1", "limit": 10 }),
            caller,
        )
        .unwrap();
        assert_eq!(cmd, "automations.runs");
        assert_eq!(params["limit"], 10);

        // Read-only policy allows automations_list and automations_manage(show|runs),
        // and blocks automations_create and mutating automations_manage actions.
        assert!(validate_full_tool_call("automations_list", &json!({}), true).is_ok());
        assert!(validate_full_tool_call("automations_manage", &json!({ "action": "show", "automation": "a1" }), true).is_ok());
        assert!(validate_full_tool_call("automations_manage", &json!({ "action": "runs", "automation": "a1" }), true).is_ok());
        assert!(validate_full_tool_call("automations_create", &json!({ "name": "x", "prompt": "y" }), true).is_err());
        assert!(validate_full_tool_call("automations_manage", &json!({ "action": "delete", "automation": "a1" }), true).is_err());
        assert!(validate_full_tool_call("automations_manage", &json!({ "action": "enable", "automation": "a1" }), true).is_err());
    }
}
