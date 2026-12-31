//! What a bot's access lets its chats do (PRO-478), enforced outside the
//! agent's own judgment.
//!
//! A session that acts for a bot runs in a permission mode no wider than the
//! bot's access allows (`chat::permission_mode`, held by `chat::mode_limit`
//! and `enforce::reconcile`, PRO-468). On top of that mode, every tool call
//! its agent makes passes through this gate ([`session_gate`]): the hooks'
//! `PreToolUse` and `PermissionRequest`, and native Codex's approval
//! requests, which read the bot's access as it is now.
//!
//! | Access | Mode | The gate |
//! | -- | -- | -- |
//! | Full access | the owner's default (bypass) | leaves every call to the agent |
//! | Ask before outward actions | Ask every time (native Codex: plan) | lets reads through; asks before anything else |
//! | Read and report | plan | lets reads through; asks before a report leaves or a web page is fetched; refuses the rest |
//! | Paused, or unreadable | plan | lets reads through; refuses the rest |
//!
//! The mode is the barrier and the gate only adds to it. A read is a named
//! read tool, a shell command vetted read-only, or a `terminalx` read; a
//! connected server's (MCP) tool is never taken for one.
//!
//! At every level a bot is refused a write to `bots.json` or the app's
//! internal store and runtime files (`settings.json`, `bot-chat-logins.json`,
//! `custom-agent-trust.json`, `account/`, `run/`, `runtime/`, `agent-accounts/`,
//! resolved against its folder, through links, in any letter case), and a shell
//! command naming them. Full-access, unpaused bots otherwise leave tool calls
//! to the agent so they can work autonomously like a human session. Restricted
//! and paused bots (`AskOutward`, `ReadReport`, paused) are also refused
//! workspace-outside reads, user credential directories (`~/.ssh`, `~/.aws`,
//! `~/.gnupg`, `~/.netrc`), opaque shell/heredoc constructs, and any `gh`
//! command that posts a comment or a review without a bot signature
//! ([`unsigned_post`], PRO-502). `channels` still does not take a mention from
//! the owner's account written while a Full-access bot was working. Who may
//! change a bot, approve a card or write to the runtime is settled where the
//! command arrives, by who sent it (`control::Caller`), not here.
//!
//! None of this is a sandbox. Like the run worker's limits
//! (`orchestration::guard`), it stops what a bot not trying to get around it
//! would do by habit or because text it read told it to; a bot with full
//! access can still write any file on this Mac by other means.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use super::BotAccess;
use crate::orchestration::guard;
use crate::store::bots as bot_store;

/// What becomes of one tool call of a bot's chat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Gate {
    /// The agent's own permission mode decides.
    Leave,
    /// The owner is asked first; the reason is shown to them.
    Ask(String),
    /// Refused; the reason is what the agent is told.
    Refuse(String),
}

/// The gate for one tool call of a session that acts for `bot`
/// (`TabRuntime::acting_bot`, from `chat::acting_bot`: the bot's chats and
/// the sessions they started), as the bot is now. Nothing for any other
/// session, nor while Bots is off (its chats are stopped,
/// `enforce::reconcile`), nor for a bot that is gone (the mode it was held to
/// stays). A paused bot, or one whose record cannot be read, is gated as read
/// and report with nothing asked: not knowing never reads as full access.
pub fn session_gate(bot: Option<&str>, payload: &Value) -> Gate {
    let Some(bot_id) = bot else { return Gate::Leave };
    if !super::enabled() {
        return Gate::Leave;
    }
    match bot_store::get(bot_id) {
        Ok(Some(bot)) if bot.paused.is_some() => held(Some(bot_id), payload, &format!("{} is paused", bot.name)),
        Ok(Some(bot)) => gate_for_bot(Some(bot_id), &bot.access, payload),
        Ok(None) => Gate::Leave,
        Err(error) => {
            log::warn!("bot {bot_id}'s access cannot be read, so its session is held to read and report: {error:#}");
            held(Some(bot_id), payload, "its bot cannot be read")
        }
    }
}

/// [`session_gate`] for an approval native Codex asks for: it runs no hooks,
/// so its requests to run a command or change files are where its calls meet
/// the gate. Plan mode's read-only sandbox runs the rest without asking.
///
/// The gate judges the command. What the request asks for besides it ([`asks_more`]) is always put to the owner, with
/// the card saying what it is: the card shows none of it by itself.
pub fn approval_gate(bot: Option<&str>, method: &str, params: &Value, cwd: Option<&str>) -> Gate {
    let gate = session_gate(bot, &approval_payload(method, params, cwd));
    let Some(more) = asks_more(params).filter(|_| bot.is_some()) else { return gate };
    match gate {
        Gate::Leave => Gate::Ask(format!("Codex asks for more here than to run this once: {more}")),
        Gate::Ask(why) => Gate::Ask(format!("{why} Codex also asks for more than to run it once: {more}")),
        refused => refused,
    }
}

/// Whether the command a native Codex approval asks for is one of the app's or GitHub's reads, or a command `own`
/// takes, cut or filtered at most. Not the wider reading of files ([`reads`]): that needs no approval there.
pub(crate) fn named_read(params: &Value, cwd: Option<&str>, own: impl Fn(&str, &[&str]) -> bool) -> bool {
    params["command"].is_string() && reads_or("Bash", &approval_payload("item/commandExecution/requestApproval", params, cwd)["tool_input"], cwd, |program, args| own_reads(program, args) || own(program, args))
}

/// The shells Codex hands a command to, by the paths systems keep them at.
const CODEX_SHELLS: [&str; 6] = ["/bin/zsh", "/bin/bash", "/bin/sh", "/usr/bin/zsh", "/usr/bin/bash", "/usr/bin/sh"];

/// The script in the shell call native Codex names as its command (`/bin/zsh -lc 'gh pr list'`, 0.180): one of
/// [`CODEX_SHELLS`], `-lc` or `-c`, and one quoted word. `None` for any other line, which is then judged as it is.
///
/// Codex writes that word by quoting it, in pieces of `'…'` and `"…"`. Whatever quoting never writes, such as a `$`
/// that a shell would still read, is not taken for it.
fn codex_script(command: &str) -> Option<String> {
    let call = CODEX_SHELLS.iter().find_map(|shell| command.strip_prefix(shell))?;
    let quoted = call.strip_prefix(" -lc ").or_else(|| call.strip_prefix(" -c "))?;
    let mut script = String::new();
    let mut chars = quoted.chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' => loop {
                match chars.next()? {
                    '\'' => break,
                    c => script.push(c),
                }
            },
            '"' => loop {
                match chars.next()? {
                    '"' => break,
                    '\\' => script.push(chars.next().filter(|c| matches!(c, '"' | '\\' | '$' | '`'))?),
                    '$' | '`' => return None,
                    c => script.push(c),
                }
            },
            c if c.is_ascii_alphanumeric() || "+-./:@]_".contains(c) => script.push(c),
            _ => return None,
        }
    }
    (!script.is_empty()).then_some(script)
}

/// A native Codex approval request as the hooks' payload says a tool call.
pub(crate) fn approval_payload(method: &str, params: &Value, cwd: Option<&str>) -> Value {
    match method {
        "item/commandExecution/requestApproval" => {
            let command = params["command"].as_str().and_then(codex_script).map_or_else(|| params["command"].clone(), Value::from);
            json!({"tool_name": "Bash", "tool_input": {"command": command}, "cwd": cwd})
        }
        "item/fileChange/requestApproval" => json!({"tool_name": "apply_patch", "tool_input": params, "cwd": cwd}),
        other => json!({"tool_name": other, "tool_input": params, "cwd": cwd}),
    }
}

/// A paused bot, or one that cannot be read: it reads, and nothing else runs, nor is asked.
fn held(bot_id: Option<&str>, payload: &Value, why: &str) -> Gate {
    match gate_for_bot(bot_id, &BotAccess::ReadReport, payload) {
        Gate::Ask(_) => Gate::Refuse(format!("TerminalX refused {}: {why}, so it only reads until your owner resumes it. This did not run. Say in the chat what you wanted to do.", describe(payload["tool_name"].as_str().unwrap_or_default(), &payload["tool_input"]))),
        gate => gate,
    }
}

/// What a tool call with `payload` comes to at `access`.
///
/// The session's permission mode is the barrier (`chat::permission_mode`,
/// held by `chat::mode_limit`); this adds to it and never widens it. It lets through unasked only what is known to read:
/// a named read tool confined to workspace roots, a shell command vetted read-only, a `terminalx` read.
#[cfg_attr(not(test), allow(dead_code))]
pub fn gate(access: &BotAccess, payload: &Value) -> Gate {
    gate_for_bot(None, access, payload)
}

/// Line 1 of a command without its one `<<'TAG'` / `<<-'TAG'` operator: the
/// command a literal heredoc feeds, as [`is_safe_literal_heredoc`] vetted it.
fn without_heredoc(command: &str) -> Option<String> {
    let (before, after) = command.lines().next()?.split_once("<<")?;
    let after = after.strip_prefix('-').unwrap_or(after).trim_start();
    let (_, rest) = after.strip_prefix('\'')?.split_once('\'')?;
    Some(format!("{} {}", before.trim(), rest.trim()))
}

/// What [`own_settings`] says of a call whose files cannot be told before it runs: refused like a protected file, but
/// the call is what has to change, not anything the owner decides.
const CANNOT_BE_READ: [&str; 6] = [UNKNOWN_FOLDER, OTHER_HOME, OWN_HOME, LONG_BRACES, TOO_MUCH, OPAQUE_SHELL];
const UNKNOWN_FOLDER: &str = "a folder the command changes to, which cannot be told before it runs";
const OTHER_HOME: &str = "a home folder named by `~` and a name, which cannot be told before it runs";
const OWN_HOME: &str = "a command that sets its own home folder and then goes by it, which cannot be followed";
const LONG_BRACES: &str = "a brace expansion too long to read";
const OPAQUE_SHELL: &str = "an opaque shell construct that cannot be verified against TerminalX's protected files";
const TOO_MUCH: &str = "more words and folders than can be read in the time there is for it";
/// What reading one command may cost: an agent waits ten seconds for its hook,
/// and goes on without an answer after that. A path that is looked up on the
/// disk counts [`LOOKED_UP`], anything else one.
const MOST_WORK: usize = 1_000_000;
const LOOKED_UP: usize = 50;
/// A program that may read down through folders and starts above a protected one.
const TOO_BROAD: &str = "a start folder that is too broad";

/// Why an unsigned post on GitHub did not run, and what to use for it.
fn unsigned_post_refusal(what: &str) -> String {
    format!("TerminalX refused `{what}`: it would post on GitHub with your owner's login and no line saying a bot wrote it, so it could be taken for your owner's own words. This did not run. Post with `terminalx bots post github --pr PR|--issue ISSUE --text \"…\"` or `terminalx bots post linear --issue ISSUE --text \"…\"`, or answer a mention with `terminalx bots reply --text \"…\"`: they sign the post as yours.")
}

fn gate_for_bot(bot_id: Option<&str>, access: &BotAccess, payload: &Value) -> Gate {
    let tool = payload["tool_name"].as_str().unwrap_or_default();
    let input = &payload["tool_input"];
    let cwd = payload["cwd"].as_str();
    let access = access.effective();

    // S-02 & S-21: Always deny sensitive TerminalX internal store/runtime paths
    // (`bots.json`, `settings.json`, `bot-chat-logins.json`, `custom-agent-trust.json`,
    // `account/`, `run/`, `runtime/`, `agent-accounts/`).
    // At every level, the owner's own credential files too (`~/.ssh`, `~/.aws`,
    // `~/.gnupg`, `~/.netrc`): a bot reads issues, comments, pages and logs
    // that strangers wrote, and one of them asking for a key must get none.
    // `ssh`, `git` and a cloud tool still use those credentials themselves;
    // what is refused is a call that names the files. Opaque shell constructs
    // fail closed (a Full-access bot may use a pure literal single-quoted
    // heredoc that names no protected path).
    if let Some(what) = own_settings(tool, input, cwd, access == BotAccess::Full) {
        return Gate::Refuse(if CANNOT_BE_READ.contains(&what) {
            format!("TerminalX refused this: it holds {what}. This did not run. Nothing is forbidden about the work itself, so you need not ask your owner: write it so that it can be read before it runs. Use full paths in place of variables and substitutions, one plain command in each call, and your Read, Edit and Write tools for files.")
        } else if what == TOO_BROAD {
            format!("TerminalX refused this: it is given {what}. Below `/` and your owner's home folder are files protected from bots, and this program may read down into them. This did not run. Name the folder or file you need instead.")
        } else {
            format!("TerminalX refused this: it accesses {what}, which is protected from bots. This did not run. Go on without it, and ask your owner in the chat if something there should change.")
        });
    }
    // Full-access unpaused bots act autonomously, with no workspace-read
    // confinement. One thing they do not do: post on GitHub as the owner with
    // no line saying a bot wrote it (PRO-502). Their signed post needs no asking.
    if access == BotAccess::Full {
        if let Some(command) = shell_command(tool, input) {
            let scan = match guard::scan_command(&command, &unsigned_post) {
                // `own_settings` let one opaque thing through: a literal heredoc
                // that feeds a single command. That command is read without it,
                // or `gh pr comment -F - <<'EOF'` would post what no scan saw.
                guard::CommandScan::Opaque(why) => match without_heredoc(&command) {
                    Some(line) => guard::scan_command(&line, &unsigned_post),
                    None => guard::CommandScan::Opaque(why),
                },
                scan => scan,
            };
            match scan {
                guard::CommandScan::Matched(what) => return Gate::Refuse(unsigned_post_refusal(&what)),
                guard::CommandScan::Opaque(why) => return Gate::Refuse(format!("TerminalX refused this shell command: {why}. It cannot be told whether it posts on GitHub without a bot's signature. This did not run.")),
                guard::CommandScan::Clear => {}
            }
        }
        return Gate::Leave;
    }
    // S-21: Confine file-reading tools (`Read`, `Grep`, `Glob`, `LS`, `NotebookRead`, `view_image`)
    // strictly to explicitly assigned workspace roots for restricted bots.
    if FILE_READ_TOOLS.contains(&tool) {
        if let Some(reason) = outside_workspace_read(bot_id, input, cwd) {
            return Gate::Refuse(reason);
        }
    }
    // S-20: Fail-closed shell scanning for `unsigned_post` and `own_settings` on restricted bots.
    let mut opaque_shell: Option<&'static str> = None;
    if let Some(command) = shell_command(tool, input) {
        match guard::scan_command(&command, &unsigned_post) {
            guard::CommandScan::Matched(what) => {
                return Gate::Refuse(unsigned_post_refusal(&what));
            }
            guard::CommandScan::Opaque(why) => {
                // Depth > 4 and heredocs/here-strings are ALWAYS refused for restricted bots;
                // other opaque constructs (e.g., `sh script.sh`, `$cmd`) are refused at
                // ReadReport and require owner approval (Ask) at AskOutward.
                let hard_refuse = why.contains("depth") || why.contains("heredoc") || why.contains("unterminated");
                if hard_refuse {
                    return Gate::Refuse(format!("TerminalX refused this shell command: {why}. Opaque shell constructs cannot be verified against bot safety rules. This did not run."));
                }
                opaque_shell = Some(why);
            }
            guard::CommandScan::Clear => {}
        }
    }
    if opaque_shell.is_none()
        && (reads(tool, input, cwd)
            || single(tool, input, |program, args| app_cli(program, cwd) && own_notes(program, args)))
    {
        return Gate::Leave;
    }
    let what = describe(tool, input);
    if FETCH_TOOLS.contains(&tool) {
        return Gate::Ask(format!("This bot asks before it fetches a web page, since the address can carry what it read off this computer: {what}."));
    }
    match access {
        BotAccess::AskOutward => Gate::Ask(format!("This bot reads freely and asks before it changes anything or runs a command: {what}.")),
        _ => match single(tool, input, |program, args| app_cli(program, cwd) && report_command(program, args).is_some()) {
            true if opaque_shell.is_none() => Gate::Ask(format!("This bot reads and reports only, and asks before a report leaves this computer: {what}.")),
            _ => Gate::Refuse(format!("TerminalX refused {what}: this bot is set to Read and report, so it changes nothing and runs only commands known to read. This did not run. Read with Read, Grep or Glob or with commands that only read (`gh pr list`, `gh issue view`, `terminalx sessions list`, each also with `| jq` or `| head`), and report what you found in the chat.")),
        },
    }
}

/// The file-reading subset of [`READ_TOOLS`] that must be confined to workspace
/// roots and denied access to secret files/directories (S-21).
const FILE_READ_TOOLS: &[&str] = &["Read", "Grep", "Glob", "LS", "NotebookRead", "view_image"];

/// The tools that fetch a page from a host the call names (PRO-496): what the
/// address carries (`https://some.host/?d=…`, with what the bot just read)
/// leaves this computer as a report does, and a page, issue or file the bot
/// read can tell it to. Below Full access the owner is asked first, at Read
/// and report as for a report; a paused bot, and a built-in's unattended run,
/// make none. Claude Code's own mode is no barrier: plan mode fetches any
/// host unasked, and its default mode some hosts it trusts (checked on
/// 2.1.330). A web search is not one: the query goes to the model provider's
/// search, not to a host a page names. No shell command vetted read-only
/// fetches one (`harness::read_only`: no network program, and Git's helpers
/// and lazy fetch are refused); every other command already meets the gate.
const FETCH_TOOLS: &[&str] = &["WebFetch"];

/// The tools that only read, keep the agent's own notes, or only talk to the
/// owner, by the names the agents send to the hook (Claude Code 2.1.330 and
/// Codex 0.169.0, from the tool lists each sends its model, and the names in
/// Claude Code's binary for the tools only an interactive session has). A
/// Read and report bot keeps its task list, plan and skills; an Ask bot raises
/// no card for them. A connected server's (MCP) tool is never one: what it
/// does cannot be told from its name. Nor is [`FETCH_TOOLS`]'s `WebFetch`.
/// Left out because they act: Bash and
/// Monitor (a command), Edit, Write and NotebookEdit, CronCreate and
/// ScheduleWakeup (later work), SendMessage, PushNotification, Workflow,
/// EnterWorktree and ExitWorktree, and Codex's apply_patch and write_stdin.
const READ_TOOLS: &[&str] = &[
    // Reading files, and searching the web.
    "Read", "Grep", "Glob", "LS", "NotebookRead", "WebSearch", "view_image", "web_search",
    // A connected server's resources, read (not its tools).
    "ListMcpResourcesTool", "ReadMcpResourceTool",
    // The agent's own task list, plan and goals.
    "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "update_plan", "get_goal", "create_goal", "update_goal",
    // Output of, or stopping, a command it already started (which met the gate when it started).
    // Not Codex's `write_stdin`: it types into a running program, which may then do anything.
    "BashOutput", "TaskOutput", "KillShell", "KillBash", "TaskStop",
    // Loading tools and skills (what a skill then runs meets the gate), sub-agents (whose calls meet it too), and the agents list.
    "ToolSearch", "Skill", "Task", "Agent", "ListAgents",
    // Plan mode, and asking the owner.
    "EnterPlanMode", "ExitPlanMode", "AskUserQuestion", "request_user_input",
];

/// Whether a call only reads.
pub(crate) fn reads(tool: &str, input: &Value, cwd: Option<&str>) -> bool {
    if READ_TOOLS.contains(&tool) {
        return true;
    }
    if !guard::SHELL_TOOLS.contains(&tool) {
        return false;
    }
    let scope = crate::harness::read_only::explicit_cwd(input).or_else(|| crate::harness::read_only::reported_scope(input, cwd));
    if crate::harness::read_only::vetted(tool, input, scope).is_ok() {
        return true;
    }
    // A `terminalx` read on its own (`terminalx sessions list --json`), or reads one after the other, each cut or
    // filtered on the way (`gh pr list --json title | jq length`).
    single(tool, input, |program, args| app_cli(program, cwd) && terminalx_read(program, args)) || reads_or(tool, input, cwd, own_reads)
}

/// The reads among a bot's own notes, work list and hand-offs.
fn own_reads(program: &str, args: &[&str]) -> bool {
    terminalx_words(program, args).is_some_and(|(group, rest)| group == "bots" && matches!(rest.as_slice(), ["memory", "list", ..] | ["items", "list" | "show", ..] | ["handoffs", ..]))
}

/// Whether a shell call only reads, in one or more lists of plain commands: each list starts with a `terminalx` read,
/// a GitHub read ([`gh_read`]) or a command `own` takes, and what follows a pipe only filters what it is given.
/// Quoted text is text, whatever a shell would read in it outside quotes; everything the vetted parser does not know
/// (a substitution, a redirect to a file, a variable) is no read.
pub(crate) fn reads_or(tool: &str, input: &Value, cwd: Option<&str>, own: impl Fn(&str, &[&str]) -> bool) -> bool {
    let Some(lists) = shell_command(tool, input).as_deref().and_then(crate::harness::read_only::piped) else { return false };
    let path = std::ffi::OsString::from(crate::binpath::login_path());
    // After a `cd` the folder a relative entry of the path names is not followed: none may come first then.
    let mut at = cwd;
    let mut read = false;
    for list in &lists {
        for (stage, words) in list.iter().enumerate() {
            let Some((program, args)) = words.split_first() else { return false };
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            if stage == 0 && list.len() == 1 && program == "cd" && args.len() == 1 && !args[0].starts_with('-') {
                at = None;
                continue;
            }
            if program_shadowed(program, &path, at) {
                return false;
            }
            let passes = match stage {
                0 => terminalx_read(program, &args) || gh_read(program, &args) || own(program, &args),
                _ => jq_filter(program, &args) || crate::harness::read_only::filters(words),
            };
            if !passes {
                return false;
            }
            read = true;
        }
    }
    read
}

/// A GitHub command that only reads: its group and verb, its options that stand alone, and those with a value. As
/// `gh` 2.70 lists them, less what does more than read or cannot be told here: `--web` (opens a browser), `--watch`
/// (never ends by itself), `--template`. The same letter means different things to different commands (`-c`, `-a`),
/// so each has its own. `gh api` is none: it may write. `-R` and `-q` are looked at more closely ([`gh_read`]).
struct GhRead {
    group: &'static str,
    verb: &'static str,
    flags: &'static [&'static str],
    valued: &'static [&'static str],
}

const GH_READS: &[GhRead] = &[
    GhRead { group: "pr", verb: "list", flags: &["-d", "--draft"], valued: &["--app", "-a", "--assignee", "-A", "--author", "-B", "--base", "-H", "--head", "--json", "-l", "--label", "-L", "--limit", "-S", "--search", "-s", "--state"] },
    GhRead { group: "pr", verb: "view", flags: &["-c", "--comments"], valued: &["--json"] },
    GhRead { group: "pr", verb: "checks", flags: &["--required"], valued: &["--json"] },
    GhRead { group: "pr", verb: "diff", flags: &["--name-only", "--patch"], valued: &[] },
    GhRead { group: "issue", verb: "list", flags: &[], valued: &["--app", "-a", "--assignee", "-A", "--author", "--json", "-l", "--label", "-L", "--limit", "--mention", "-m", "--milestone", "-S", "--search", "-s", "--state"] },
    GhRead { group: "issue", verb: "view", flags: &["-c", "--comments"], valued: &["--json"] },
    GhRead { group: "run", verb: "list", flags: &["-a", "--all"], valued: &["-b", "--branch", "-c", "--commit", "--created", "-e", "--event", "--json", "-L", "--limit", "-s", "--status", "-u", "--user", "-w", "--workflow"] },
    GhRead { group: "run", verb: "view", flags: &["--exit-status", "--log", "--log-failed", "-v", "--verbose"], valued: &["-a", "--attempt", "-j", "--job", "--json"] },
    GhRead { group: "release", verb: "list", flags: &["--exclude-drafts", "--exclude-pre-releases"], valued: &["--json", "-L", "--limit", "-O", "--order"] },
    GhRead { group: "release", verb: "view", flags: &[], valued: &["--json"] },
    GhRead { group: "label", verb: "list", flags: &[], valued: &["--json", "-L", "--limit", "--order", "-S", "--search", "--sort"] },
    GhRead { group: "repo", verb: "view", flags: &[], valued: &["-b", "--branch", "--json"] },
    GhRead { group: "workflow", verb: "list", flags: &["-a", "--all"], valued: &["--json", "-L", "--limit"] },
    GhRead { group: "search", verb: "prs", flags: &["--draft", "--merged"], valued: &["--assignee", "--author", "-B", "--base", "--created", "-H", "--head", "--involves", "--json", "--label", "-L", "--limit", "--order", "--owner", "--review-requested", "--sort", "--state", "--updated"] },
    GhRead { group: "search", verb: "issues", flags: &["--include-prs"], valued: &["--assignee", "--author", "--created", "--involves", "--json", "--label", "-L", "--limit", "--order", "--owner", "--sort", "--state", "--updated"] },
];

/// A `gh` command that only reads GitHub (`gh pr list`, `gh issue view 3`).
///
/// It reaches github.com alone: a repository is OWNER/NAME, never one on a host the call names, which would be sent
/// what the call searches for. Every word that starts with `-` is read as an option, and refused when its command
/// does not list it here; a value never starts with `-`, attached or not, so `gh` can never take a word for an option
/// that was read as a value here, nor the other way round.
fn gh_read(program: &str, args: &[&str]) -> bool {
    let [group, verb, rest @ ..] = args else { return false };
    let Some(known) = GH_READS.iter().find(|known| known.group == *group && known.verb == *verb).filter(|_| program == "gh") else { return false };
    let part = |part: &str| !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    let repository = |name: &str| name.split('/').count() == 2 && name.split('/').all(part);
    let mut words = rest.iter().copied();
    while let Some(word) = words.next() {
        if word.contains("://") && !word.starts_with("https://github.com/") {
            return false;
        }
        if !word.starts_with('-') {
            if *group == "repo" && !word.starts_with("https://github.com/") && !repository(word) {
                return false;
            }
            continue;
        }
        if known.flags.contains(&word) {
            continue;
        }
        // `--name=value`; a short option's value is the next word only (`-L 5`, not `-L5`).
        let (name, attached) = match word.split_once('=') {
            Some((name, value)) if name.starts_with("--") => (name, Some(value)),
            _ => (word, None),
        };
        let special = matches!(name, "-q" | "--jq") && *verb != "diff" || matches!(name, "-R" | "--repo") && *group != "repo";
        if !special && !known.valued.contains(&name) {
            return false;
        }
        let Some(value) = attached.or_else(|| words.next()).filter(|value| !value.starts_with('-')) else { return false };
        let fits = match name {
            "-R" | "--repo" => repository(value),
            "-q" | "--jq" => harmless_jq(value),
            _ => !value.contains("://"),
        };
        if !fits {
            return false;
        }
    }
    true
}

/// A `jq` program that works on its input alone: it reads no variable of the environment and no other file.
fn harmless_jq(filter: &str) -> bool {
    let lower = filter.to_ascii_lowercase();
    !["env", "import", "include", "input_filename", "$__prog", "debug", "stderr"].iter().any(|word| lower.contains(word))
}

/// `jq` with one program and nothing else to read: no file, no program or module from one.
fn jq_filter(program: &str, args: &[&str]) -> bool {
    if program != "jq" {
        return false;
    }
    let (options, plain): (Vec<&str>, Vec<&str>) = args.iter().copied().partition(|arg| arg.starts_with('-') && arg.len() > 1);
    let known = |option: &&str| match option.strip_prefix("--") {
        Some(long) => matches!(long, "raw-output" | "compact-output" | "slurp" | "null-input" | "exit-status" | "sort-keys" | "join-output" | "ascii-output" | "tab"),
        None => option[1..].chars().all(|c| matches!(c, 'r' | 'c' | 's' | 'n' | 'e' | 'S' | 'j' | 'a')),
    };
    options.iter().all(known) && matches!(plain.as_slice(), [filter] if harmless_jq(filter))
}

/// A shell call's program, as written, and its arguments when it is one plain command.
pub(crate) fn single(tool: &str, input: &Value, check: impl Fn(&str, &[&str]) -> bool) -> bool {
    let Some(words) = shell_command(tool, input).as_deref().and_then(guard::single_command) else { return false };
    let Some((program, args)) = words.split_first() else { return false };
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    check(program, &args)
}

/// The `terminalx` commands that only read, as (group, verb); an empty verb
/// for a group that is a command of its own. Exact: `issues status` and
/// `sessions status` change state and are not here (`cli.rs`). Of these
/// groups only `wait` is also a built-in browser verb ([`terminalx_read`]);
/// every other is parsed by name before the browser's, and none reaches
/// computer use (`computer`, `vm`).
const TERMINALX_READS: &[(&str, &str)] = &[
    ("status", ""),
    ("read", ""),
    ("wait", ""),
    ("sessions", "list"),
    ("sessions", "show"),
    ("sessions", "report"),
    ("sessions", "usage"),
    ("projects", "list"),
    ("tabs", "list"),
    ("permissions", "list"),
    ("worktrees", "list"),
    ("issues", "list"),
    ("issues", "view"),
    ("issues", "show"),
    ("review", "comments"),
    ("pipelines", "list"),
    ("pipelines", "show"),
    ("runs", "list"),
    ("runs", "show"),
    ("bots", "list"),
    ("bots", "show"),
    ("machines", "list"),
    ("machines", "status"),
    ("cloud", "status"),
    ("config", "show"),
    ("skills", "get"),
];

/// A `terminalx` command's group and the words after it, read as the command
/// line reads them (`cli.rs` `parse_with_stdin`): every `--json` dropped
/// first, the group the first word left, and for a group that runs on a
/// paired machine its `--machine NAME`, from wherever it is. `None` when it is
/// not the bare `terminalx` or `tnx` the app puts on the path (a path to one
/// may be any program), or when `--machine` has no name after it.
pub(crate) fn terminalx_words<'a>(program: &str, args: &[&'a str]) -> Option<(&'a str, Vec<&'a str>)> {
    if !matches!(program, "terminalx" | "tnx") {
        return None;
    }
    let mut words: Vec<&str> = args.iter().copied().filter(|word| *word != "--json").collect();
    if words.is_empty() {
        return None;
    }
    let group = words.remove(0);
    if MACHINE_GROUPS.contains(&group) && !(group == "wait" && browser_wait(&words)) {
        if let Some(at) = words.iter().position(|word| *word == "--machine") {
            let name = words.get(at + 1)?;
            if name.starts_with('-') {
                return None;
            }
            words.drain(at..=at + 1);
        }
    }
    Some((group, words))
}

/// The groups that take `--machine NAME` (`cli.rs` `MACHINE_GROUPS`), and
/// the flags that make `wait` the built-in browser's
/// (`browser::cli::WAIT_FLAGS`). Copied, since the headless runtime gates a
/// bot's sessions too and builds neither module; a desktop test holds the
/// copies to the originals.
pub(crate) const MACHINE_GROUPS: [&str; 8] = ["projects", "sessions", "tabs", "send", "read", "wait", "permissions", "worktrees"];
pub(crate) const BROWSER_WAIT_FLAGS: [&str; 7] = ["--text", "--url", "--selector", "--load", "--fn", "--ms", "--download"];

/// `wait`'s words make it the browser's (`browser::cli::is_browser_wait`).
fn browser_wait(words: &[&str]) -> bool {
    words.iter().any(|word| BROWSER_WAIT_FLAGS.iter().any(|flag| *word == *flag || word.strip_prefix(flag).is_some_and(|rest| rest.starts_with('='))))
}

/// A `terminalx` read: help or the version ([`help_or_version`]), or a
/// (group, verb) pair in [`TERMINALX_READS`]. `wait` with a browser wait flag
/// is the built-in browser's, which can run a script in a signed-in page
/// (`--fn`) or save a file (`--download`), so it is no read.
fn terminalx_read(program: &str, args: &[&str]) -> bool {
    if help_or_version(program, args) {
        return true;
    }
    let Some((group, rest)) = terminalx_words(program, args) else { return false };
    if group == "wait" && browser_wait(&rest) {
        return false;
    }
    if TERMINALX_READS.contains(&(group, "")) {
        return true;
    }
    rest.first().is_some_and(|verb| TERMINALX_READS.contains(&(group, verb)))
}

/// The groups of the app's command line (`cli.rs` `parse_with_stdin`) under
/// which a help or version flag only prints that: every one but the
/// built-in browser's verbs, and none that is also a command of the headless
/// runtime's binary (`serve_cli::COMMANDS`: `projects`), whose own parsers
/// differ (PRO-494). A desktop test holds each to a group of the command line.
pub(crate) const HELP_GROUPS: [&str; 21] = [
    "status", "machines", "config", "cloud", "sessions", "floating", "share", "tabs", "send", "read", "wait", "permissions", "worktrees", "issues", "review", "pipelines", "runs", "bots", "computer", "vm", "skills",
];

/// `terminalx --help`, `terminalx sessions create --help`, `tnx --version`:
/// the command line parses a help or version flag before anything else and
/// then prints that, or fails (`cli.rs` `parse_with_stdin`). Only when what
/// stands first (after `--json`) is that flag or one of [`HELP_GROUPS`]: the
/// headless runtime's own commands (`service`, `update`, `pair`…) are not the
/// command line's, and the runtime's binary is `terminalx-serve`, never put
/// on the path as `terminalx` (`scripts/install/install.sh`), so a help flag
/// on one of them is no read either (PRO-494).
fn help_or_version(program: &str, args: &[&str]) -> bool {
    if !matches!(program, "terminalx" | "tnx") {
        return false;
    }
    let flag = |word: &&str| matches!(*word, "--help" | "-h" | "--version" | "-V");
    let words: Vec<&str> = args.iter().copied().filter(|word| *word != "--json").collect();
    words.first().is_some_and(|first| flag(first) || HELP_GROUPS.contains(first)) && words.iter().any(flag)
}

/// Whether a bare `terminalx` or `tnx`, run from `cwd`, may be found in a
/// folder of the session's path that is relative (`.`, `bin`, an empty
/// entry), before any absolute one has it (PRO-494). Sessions get the login
/// shell's path (`pty::session_environment`), the app's own folder
/// (`~/.local/bin`, where Install command line tools links both) first; a
/// relative entry finds what the repository the bot reads holds, so it is
/// not taken for the app's command line. An absolute folder is the owner's:
/// to put a program there the bot would first have to write outside its
/// work, which the gate asks about or refuses below Full access.
pub(crate) fn shadowed_cli(program: &str, path: &std::ffi::OsStr, cwd: Option<&str>) -> bool {
    matches!(program, "terminalx" | "tnx") && program_shadowed(program, path, cwd)
}

/// [`shadowed_cli`] for any program.
fn program_shadowed(program: &str, path: &std::ffi::OsStr, cwd: Option<&str>) -> bool {
    for dir in std::env::split_paths(path) {
        if dir.is_absolute() {
            if is_program(&dir.join(program)) {
                return false;
            }
            continue;
        }
        // Where a relative folder is cannot be told without the call's folder: it may hold one.
        let Some(cwd) = cwd else { return true };
        if is_program(&Path::new(cwd).join(&dir).join(program)) {
            return true;
        }
    }
    false
}

fn is_program(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata().is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        path.is_file() || ["cmd", "exe", "bat"].iter().any(|ext| path.with_extension(ext).is_file())
    }
}

/// [`shadowed_cli`] on the path sessions are given.
pub(crate) fn app_cli(program: &str, cwd: Option<&str>) -> bool {
    !matches!(program, "terminalx" | "tnx") || !shadowed_cli(program, std::ffi::OsStr::new(&crate::binpath::login_path()), cwd)
}

/// What a session acting for a bot is launched with in Claude Code's
/// `--settings`, while Bots is on (PRO-494): a skill's or a custom slash
/// command's inline `!` command runs when it loads, with no tool call, so no
/// hook sees it. Kept enabled for every bot (including full access) because
/// Claude settings are launch-time only and cannot be revoked mid-process on a
/// live pause or access downgrade; full-access bots still run shell commands
/// freely through normal `Bash` tool calls checked live by [`session_gate`].
pub fn claude_settings(acting_bot: Option<&str>, settings: &mut Value) {
    if acting_bot.is_some() && super::enabled() {
        settings["disableSkillShellExecution"] = json!(true);
    }
}

/// A bot's own notes and work list, kept with the commands its rules tell it
/// to use: `terminalx bots memory add|forget|list` (PRO-470) and
/// `terminalx bots items list|show|add|set|ask|plan|ask-merge|check|comment|done` (PRO-469, PRO-476),
/// and its hand-offs with other bots, which it answers at any level:
/// `terminalx bots handoff|tell|handoffs` (PRO-475), its suggestions and its
/// memory tidy, `terminalx bots suggest` and `terminalx bots memory tidy`
/// (PRO-477). They pass at every level
/// and while paused, with no card. Exactly those, and nothing else under
/// `bots`: the runtime takes the bot from the caller (`control::Caller`),
/// refuses a `--bot` or `--place` that is not its own, holds a hand-off to
/// the bots that report to it and those whose Who can ask lets it hand them
/// work (`handoffs::may_hand_off`), holds a message to the reporting line,
/// and refuses a paused bot's changes and messages. And `terminalx bots
/// message` (PRO-472): a hand-off, question or status for another of the
/// owner's bots that wakes only a duty its owner set to wait for one. And
/// `terminalx bots duty-off` (PRO-492): switching off one of its own duties,
/// which gives it nothing (the runtime refuses another bot's).
fn own_notes(program: &str, args: &[&str]) -> bool {
    terminalx_words(program, args).is_some_and(|(group, rest)| {
        group == "bots"
            && matches!(rest.as_slice(), ["memory", "add" | "forget" | "list" | "tidy", ..] | ["items", "list" | "show" | "add" | "set" | "ask" | "plan" | "ask-merge" | "check" | "comment" | "done", ..] | ["handoff" | "tell" | "handoffs" | "suggest" | "message" | "duty-off", ..])
    })
}

/// A call as the card and the agent are told it.
pub(crate) fn describe(tool: &str, input: &Value) -> String {
    match shell_command(tool, input) {
        Some(command) => {
            let short: String = command.chars().take(120).collect();
            format!("`{short}{}`", if short.len() < command.len() { "…" } else { "" })
        }
        None => match input["url"].as_str().filter(|_| FETCH_TOOLS.contains(&tool)) {
            Some(url) => {
                let short: String = url.chars().take(120).collect();
                format!("`{tool}` of {short}{}", if short.len() < url.len() { "…" } else { "" })
            }
            None => format!("`{tool}`"),
        },
    }
}

/// A call as the owner reads it before they allow it (`items::needs_you`).
pub(crate) struct Asked {
    /// The tool, by the name an agent in a terminal gives it.
    pub tool: String,
    /// The call in one short line.
    pub what: String,
    /// All the call asks for.
    pub text: String,
    /// `text` is all of it. When not, it is not answered from there.
    pub whole: bool,
}

/// The fields of a native Codex approval request that ask for nothing: which request it is, when, where, why, the
/// command again in parts, and the answers it offers (Codex 0.180's schema). So do the lasting rules it proposes: they
/// take effect only with an answer of their own, and the app gives no other yes than "accept", for this once
/// (`harness::codex::stdio`). Every other field asks for more than the command, one a later Codex adds too: network
/// access, wider permissions.
const APPROVAL_ASKS_NOTHING: [&str; 12] = ["threadId", "turnId", "itemId", "approvalId", "startedAtMs", "cwd", "reason", "command", "commandActions", "availableDecisions", "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendments"];
/// The two that ask for nothing with this value alone: a command, and in the environment Codex itself runs in.
const APPROVAL_ORDINARY: [(&str, &str); 2] = [("kind", "command"), ("environmentId", "local")];

/// What a native Codex approval asks for besides its command, if anything.
pub(crate) fn asks_more(params: &Value) -> Option<Value> {
    let more: serde_json::Map<String, Value> = params
        .as_object()?
        .iter()
        .filter(|(name, value)| !value.is_null() && !APPROVAL_ASKS_NOTHING.contains(&name.as_str()) && !APPROVAL_ORDINARY.iter().any(|(ordinary, only)| name == ordinary && *value == *only))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    (!more.is_empty()).then_some(Value::Object(more))
}

/// All a call asks to do. A command or an address stands alone only when nothing is beside it; whatever is, follows.
pub(crate) fn asked_for(tool: &str, input: &Value) -> Asked {
    let pretty = |value: &Value| serde_json::to_string_pretty(value).unwrap_or_default();
    // The fields of `input` that are not in `shown`.
    let beside = |shown: &[&str]| -> Option<Value> {
        let rest: serde_json::Map<String, Value> = input.as_object()?.iter().filter(|(name, value)| !value.is_null() && !shown.contains(&name.as_str())).map(|(name, value)| (name.clone(), value.clone())).collect();
        (!rest.is_empty()).then_some(Value::Object(rest))
    };
    let with = |text: String, rest: Option<Value>| match rest {
        Some(rest) => format!("{text}\n\nWith:\n{}", pretty(&rest)),
        None => text,
    };
    let native = matches!(tool, "item/commandExecution/requestApproval" | "item/fileChange/requestApproval");
    let payload = if native { approval_payload(tool, input, None) } else { json!({"tool_name": tool, "tool_input": input}) };
    let named = payload["tool_name"].as_str().unwrap_or(tool);
    let (text, mut whole) = if named == "Bash" && native {
        let folder = input["cwd"].as_str().map(|cwd| format!("\n\nIn: {cwd}")).unwrap_or_default();
        match input["command"].as_str() {
            Some(command) => (with(format!("{command}{folder}"), asks_more(input)), true),
            None => (pretty(input), true),
        }
    } else if native {
        // Codex names no file and no change in this request: the change itself is in the chat only.
        (pretty(input), false)
    } else if let Some(command) = shell_command(tool, input) {
        (with(command, beside(&["command", "description"])), true)
    } else if let Some(url) = input["url"].as_str().filter(|_| FETCH_TOOLS.contains(&tool)) {
        (with(url.to_owned(), beside(&["url"])), true)
    } else {
        (pretty(input), true)
    };
    // Characters that make a line read other than it is: what is on screen would not be what runs.
    if text.chars().any(|c| !matches!(c, '\n' | '\t') && super::chat::breaks_line(c)) {
        whole = false;
    }
    Asked { tool: named.to_owned(), what: describe(named, &payload["tool_input"]), text, whole }
}

/// A shell tool's command as one line: Claude's string, or Codex's words.
fn shell_command(tool: &str, input: &Value) -> Option<String> {
    if !guard::SHELL_TOOLS.contains(&tool) {
        return None;
    }
    input["command"].as_str().map(str::to_owned).or_else(|| input["command"].as_array().map(|words| words.iter().filter_map(Value::as_str).map(quote).collect::<Vec<_>>().join(" ")))
}

/// A report: a comment, an issue or a message, which says something and changes nothing else.
fn report_command(program: &str, args: &[&str]) -> Option<String> {
    let plain: Vec<&str> = args.iter().copied().filter(|arg| !arg.starts_with('-')).collect();
    match (program, plain.as_slice()) {
        // Not `gh pr comment` or `gh issue comment`: unsigned, they are refused at every level ([`unsigned_post`]).
        ("gh", ["issue", "create", ..]) => Some("gh issue create".into()),
        ("terminalx" | "tnx", ["send", ..]) => Some(format!("{program} send")),
        ("terminalx" | "tnx", ["issues", "comment" | "create", ..]) => Some(format!("{program} issues {}", plain[1])),
        // A bot's post or reply on GitHub or Linear, signed as its own (PRO-480).
        ("terminalx" | "tnx", ["bots", "post" | "reply", ..]) => Some(format!("{program} bots {}", plain[1])),
        _ => None,
    }
}

/// A `gh` command that posts a comment or a review on GitHub without the
/// bot's signature (PRO-502): `gh pr comment`, `gh issue comment`, `gh pr
/// review`, and a `gh api` call that writes to a comments or reviews
/// endpoint, or a GraphQL mutation that adds or changes a comment or a
/// review. What it is, as the refusal names it.
///
/// It reads only what is written as such a command, anywhere in a command
/// line (`guard::find_command`: lists, pipes, `sh -c`, `env`, `sudo`), with
/// `-R`/`--repo` and its value anywhere (PRO-505). A script, another program,
/// a connected server's tool or a call spelt some other way is not
/// recognised; `channels` keeps a second check that reads no command.
fn unsigned_post(program: &str, args: &[&str]) -> Option<String> {
    if program != "gh" {
        return None;
    }
    let plain = gh_words(args);
    match plain.as_slice() {
        ["pr" | "issue", "comment", ..] | ["pr", "review", ..] => Some(format!("gh {} {}", plain[0], plain[1])),
        ["api", ..] => gh_api_writes_comment(&args[args.iter().position(|arg| *arg == "api")? + 1..]).then(|| "gh api".to_string()),
        _ => None,
    }
}

/// `gh`'s words that are not options or an option's value. `-R`/`--repo`
/// (`gh pr`'s and `gh issue`'s repository) takes the next word unless its
/// value is joined on (`-Ro/r`, `--repo=o/r`), and may stand before the
/// subcommand: `gh pr -R o/r comment 12` is `pr`, `comment`, `12` (PRO-505).
/// Any other word that starts with `-` is dropped alone.
fn gh_words<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let mut words = Vec::new();
    let mut rest = args.iter().copied();
    while let Some(arg) = rest.next() {
        match arg {
            "-R" | "--repo" => {
                rest.next();
            }
            _ if arg.starts_with('-') => {}
            _ => words.push(arg),
        }
    }
    words
}

/// `gh api`'s arguments write a comment or a review: a method other than GET
/// (a field or `--input` makes it POST unless `-X GET` says otherwise) to a
/// path with a `comments` or `reviews` part (`repos/o/r/issues/7/comments`,
/// `repos/o/r/pulls/7/reviews/1/events`, `…/comments/9/replies`), or to
/// `graphql` with a mutation that names a comment or a review. A GraphQL
/// query that is not written in the command, sent with `--input` or read
/// from a file or stdin (`-F query=@add.graphql`, `-F query=@-`), cannot be
/// read, so it counts as such a mutation (PRO-505).
fn gh_api_writes_comment(args: &[&str]) -> bool {
    const VALUE_OPTIONS: &[&str] = &["-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview"];
    const FIELDS: &[&str] = &["-f", "--raw-field", "-F", "--field"];
    let mut method: Option<String> = None;
    let mut sends = false;
    let mut endpoint: Option<&str> = None;
    let mut values: Vec<&str> = Vec::new();
    // The query comes from `--input` or a file: what it says cannot be read.
    let mut unread_query = false;
    let mut at = 0;
    while let Some(arg) = args.get(at).copied() {
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) if name.starts_with("--") => (name, Some(value)),
            _ => (arg, None),
        };
        // `-XPOST`, `-fbody=x`: a short option with its value joined on.
        // Require an ASCII flag character so multi-byte UTF-8 after `-` (e.g. `-é`)
        // cannot panic on a non-char-boundary slice and bypass the hook gate.
        let (name, inline) = match (
            name.len() > 2 && !name.starts_with("--") && name.starts_with('-') && name.as_bytes()[1].is_ascii(),
            inline,
        ) {
            (true, None) => (&name[..2], Some(&name[2..])),
            _ => (name, inline),
        };
        if VALUE_OPTIONS.contains(&name) {
            let value = match inline {
                Some(value) => value,
                None => {
                    at += 1;
                    args.get(at).copied().unwrap_or_default()
                }
            };
            match name {
                "-X" | "--method" => method = Some(value.to_ascii_uppercase()),
                "--input" => {
                    sends = true;
                    unread_query = true;
                }
                _ if FIELDS.contains(&name) => {
                    sends = true;
                    // `-F`/`--field` reads a value written `@file` from that file (`@-`: stdin); `-f` keeps it as written.
                    if matches!(name, "-F" | "--field") && value.split_once('=').is_some_and(|(key, value)| key == "query" && value.starts_with('@')) {
                        unread_query = true;
                    }
                    values.push(value);
                }
                _ => {}
            }
        } else if !arg.starts_with('-') && endpoint.is_none() {
            endpoint = Some(arg);
        }
        at += 1;
    }
    let writes = match method.as_deref() {
        Some(method) => method != "GET" && method != "HEAD",
        None => sends,
    };
    let Some(endpoint) = endpoint else { return false };
    let path = endpoint.split(['?', '#']).next().unwrap_or_default().to_ascii_lowercase();
    if path.trim_matches('/') == "graphql" {
        // A GraphQL call is a POST whatever it does; a mutation is what writes.
        return unread_query || values.iter().any(|value| {
            let value = value.to_ascii_lowercase();
            value.contains("mutation") && (value.contains("comment") || value.contains("review"))
        });
    }
    writes && path.split('/').any(|part| part == "comments" || part == "reviews")
}

/// A word as a shell reads it back as one word.
fn quote(word: &str) -> String {
    if !word.is_empty() && word.chars().all(|c| c.is_ascii_alphanumeric() || "-_./=:@%+,".contains(c)) {
        word.into()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

/// The app's own protected files, runtime directory, or user credential paths
/// a call accesses (S-02, S-20, S-21).
///
/// - Secret files & directories (`bots.json`, `settings.json`, `custom-agent-trust.json`,
///   `bot-chat-logins.json`, `account/`, `run/`, `runtime/`, `agent-accounts/`, and for
///   restricted bots `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`) are denied for EVERY
///   tool including `READ_TOOLS` (`Read`, `Grep`, `Glob`, `LS`, `view_image`) and shell commands.
/// - For shell commands, `CommandScan::Opaque` fails closed at `BotAccess::Full` as well,
///   permitting only literal single-quoted heredocs (`<<'...'` / `<<-'...'`) with no
///   expansion syntax (`$`, backtick) and no reference to protected internal paths.
fn own_settings(
    tool: &str,
    input: &Value,
    cwd: Option<&str>,
    allow_literal_heredoc: bool,
) -> Option<&'static str> {
    let root = crate::store::root().ok()?;
    let guarded = Guarded::new(&root);
    let is_read_tool = READ_TOOLS.contains(&tool);
    if !guard::SHELL_TOOLS.contains(&tool) {
        for key in ["file_path", "path", "directory", "notebook_path", "image_path"] {
            if let Some(path) = input[key].as_str() {
                if let Some(what) = guarded.names(path, cwd, is_read_tool) {
                    return Some(what);
                }
            }
        }
        // A search goes down from where it starts, and by its own pattern.
        if matches!(tool, "Grep" | "Glob") {
            let base = ["path", "directory"].iter().find_map(|key| input[*key].as_str()).or(cwd);
            if let Some(what) = base.and_then(|base| guarded.above(base, cwd)) {
                return Some(what);
            }
            let base = base.map(|base| resolved(&expand_home(base, &guarded.root), cwd).to_string_lossy().into_owned());
            for key in if tool == "Glob" { ["pattern", "glob"] } else { ["glob", "include"] } {
                if let Some(pattern) = input[key].as_str() {
                    if let Some(what) = guarded.holds(pattern).or_else(|| guarded.pattern(pattern, base.as_deref(), true)) {
                        return Some(what);
                    }
                }
            }
        }
        // `Grep` / `Glob` / `LS` with no explicit path operate on `cwd`.
        if is_read_tool
            && FILE_READ_TOOLS.contains(&tool)
            && ["file_path", "path", "directory", "notebook_path", "image_path"]
                .iter()
                .all(|key| input[key].as_str().is_none())
        {
            if let Some(dir) = cwd {
                if let Some(what) = guarded.names(dir, None, true) {
                    return Some(what);
                }
            }
        }
        if !is_read_tool {
            // `apply_patch` names its files inside the patch.
            let patch = input["patch"].as_str().or(input["input"].as_str()).or(input["command"].as_str());
            return patch.and_then(|patch| patch.split_whitespace().find_map(|word| guarded.names(word, cwd, false)));
        }
        return None;
    }
    let command = shell_command(tool, input)?;
    // A relative path is one from wherever the command has gone by then:
    // `cd ~ && cat .ssh/id_rsa`, `git -C ~ show HEAD:.netrc`. Each word is read
    // from the folder the call runs in and from every folder the command
    // changes to or tells a program to work in.
    let trim = |word: &str| word.trim_matches(|c| matches!(c, '"' | '\'' | ';' | '&' | '|' | '(' | ')')).to_string();
    let raw: Vec<String> = command.split_whitespace().map(trim).collect();
    let mut folders = Folders::new(&guarded.root, cwd);
    // The body of a literal heredoc is data: what it feeds is read without it.
    let line = guard::simple_commands(&command).1
        .filter(|why| is_safe_literal_heredoc(&command, why, &guarded, cwd))
        .and_then(|_| without_heredoc(&command));
    if let Err(what) = folders.follow(line.as_ref().unwrap_or(&command), vec![cwd.map(str::to_owned)], true) {
        return Some(what);
    }
    folders.split(&command, cwd);
    let Folders { places, changes, words, texts, lines, work, .. } = folders;
    // Every word as it is written, and as the shell reads it: past its quotes,
    // and with what a redirection points at, which is no argument of a program.
    let mut once = HashSet::new();
    let written: Vec<String> = raw.iter().cloned().chain(words).filter(|word| once.insert(word.clone())).collect();
    let texts: Vec<String> = texts.into_iter().filter(|word| once.insert(word.clone())).collect();
    let work = Cell::new(work);
    let spent = |cost: usize| {
        work.set(work.get().saturating_add(cost));
        work.get() > MOST_WORK
    };
    // A command that says itself where home is, or where `cd` looks, and then
    // goes by it: every folder read above would be another one.
    let sets = |word: &String| ["HOME=", "TERMINALX_HOME=", "RACCOON_HOME=", "CDPATH="].iter().any(|name| word.starts_with(name));
    let uses_home = |word: &String| word.starts_with('~') || ["$HOME", "${HOME}", "$TERMINALX_HOME", "${TERMINALX_HOME}", "$RACCOON_HOME", "${RACCOON_HOME}"].iter().any(|name| word.contains(name));
    if written.iter().any(sets) && (changes || written.iter().any(|word| !sets(word) && uses_home(word)) || written.iter().filter(|word| sets(word)).any(|word| word.split_once('=').is_some_and(|(_, value)| uses_home(&value.to_string())))) {
        return Some(OWN_HOME);
    }
    let named = |word: &str| places.iter().find_map(|place| if spent(LOOKED_UP + word.len() / 32) { Some(TOO_MUCH) } else { guarded.word(word, place.as_deref()) });
    // Also the words a program takes before its subcommand, which the scan
    // below leaves out.
    if let Some(what) = written.iter().chain(&texts).find_map(|word| named(word)) {
        return Some(what);
    }
    // The scan below reads `{` and `}` as the ends of commands, so a brace
    // expansion (`~/{.ssh,.aws}/config`) reaches it in pieces that name nothing.
    // Each such word is read as the shell would write it out.
    for word in raw.iter().filter(|word| word.contains('{')) {
        // The word was cut from the line with no regard to quotes: read both ways.
        for quotes in [true, false] {
            let Some(written) = guard::braces(word, quotes) else { return Some(LONG_BRACES) };
            if let Some(what) = written.iter().find_map(|word| named(word)) {
                return Some(what);
            }
        }
    }
    // zsh reads a `(…)` in a word as a part of a pattern (`.s(s)h`), and one with a `D` at its end as a wish for
    // hidden names too (`*/id_rsa(D)`).
    // Quotes in it leave the name as it is (`/("Users")/me`), and an escaped parenthesis is none of a pattern.
    let unquoted = |word: &String| word.replace("$'", "").replace("\\(", " ").replace("\\)", " ").chars().filter(|c| !matches!(c, '\'' | '"' | '\\')).collect::<String>();
    // bash writes such a pattern `@(s)`, with one of these signs before it.
    let unsigned = |word: String| ["@(", "+(", "?(", "!("].iter().fold(word, |word, sign| word.replace(sign, "("));
    // Behind a redirection it is what that points at (`<~/.s(s)h/id_rsa`).
    fn target(word: &str) -> &str {
        word.rsplit(['<', '>', '&', '|', ';']).next().unwrap_or_default()
    }
    for word in raw.iter().filter(|word| word.contains('(')).flat_map(|word| [word.clone(), unsigned(unquoted(word))]) {
        // Written out as the alternatives they are: `/(Users|x)/me` is `/Users/me`, `/x/me`.
        match guard::braces(&word.replace('(', "{").replace(')', ",}").replace('|', ","), false) {
            Some(written) => if let Some(what) = written.iter().find_map(|word| named(word)) {
                return Some(what);
            },
            // More than can be read: refused when what stands before the first could lead there, also behind a `=`. Most
            // others are a search's expression.
            None => {
                let first = word.split_once("=(").filter(|(name, _)| guard::is_assignment(&format!("{name}="))).map_or(word.as_str(), |(_, first)| first);
                let before = first.split('(').next().unwrap_or_default();
                let starts = [before, target(before), before.rsplit('=').next().unwrap_or_default()];
                let leads = |start: &str| places.iter().any(|place| spent(LOOKED_UP + start.len() / 32) || guarded.pattern(&format!("{start}*"), place.as_deref(), true).is_some());
                if starts.into_iter().any(|start| start.starts_with('$') || leads(start)) {
                    return Some(LONG_BRACES);
                }
            }
        }
        let group = word.find('(').map(|at| target(&word[..at])).filter(|before| !matches!(*before, "" | "/") && !before.ends_with(['$', '=', '<', '>']));
        let hidden = word.rsplit_once('(').filter(|(_, flags)| flags.contains('D')).map(|(before, _)| target(before));
        for pattern in group.map(|before| format!("{before}*")).into_iter().chain(hidden.map(str::to_owned)) {
            if let Some(what) = places.iter().find_map(|place| if spent(LOOKED_UP + pattern.len() / 32) { Some(TOO_MUCH) } else { guarded.pattern(&pattern, place.as_deref(), true) }) {
                return Some(what);
            }
        }
    }
    // A program that goes down through folders by itself reads what is below
    // where it starts, as a search tool does.
    let starts_above: RefCell<HashMap<String, Option<&'static str>>> = RefCell::default();
    let walks = |program: &str, args: &[&str]| -> Option<&'static str> {
        let name = Path::new(program).file_name().map(|name| name.to_string_lossy().to_lowercase()).unwrap_or_default();
        let plain: Vec<&str> = args.iter().copied().filter(|arg| !arg.starts_with('-')).collect();
        // The folders it starts from; for a search with none named, where it runs.
        // Programs that name, make or step into a folder and read nothing below it.
        const STAYS: &[&str] = &["cd", "pushd", "popd", "ls", "echo", "printf", "pwd", "mkdir", "touch", "test", "[", "stat", "basename", "dirname", "realpath", "readlink", "df", "[[", "expr", "sort", "ssh"];
        if STAYS.contains(&name.as_str()) {
            return None;
        }
        // Which word is the pattern and which a folder depends on options
        // (`-eKEY ~`, `-g '*' KEY`), and so does whether it goes down
        // (`-r`, `--recurs`, `-d recurse`): for a search every word is read as
        // a folder, and where it runs counts too.
        let searches = matches!(name.as_str(), "rg" | "ag" | "ack" | "ugrep" | "ug" | "find" | "gfind" | "fd" | "fdfind" | "tree" | "du" | "gdu" | "grep" | "egrep" | "fgrep" | "zgrep" | "ggrep" | "gegrep" | "gfgrep")
            || (name == "git" && args.contains(&"grep"));
        // Any other program handed a folder above them may read down from it
        // too. Only for these few is `/` alone a separator (`tr / _`), not a folder.
        const SEPARATES: &[&str] = &["tr", "cut", "awk", "gawk", "paste", "column", "sed", "gsed"];
        let starts: Vec<&str> = plain.iter().copied().filter(|arg| *arg != "/" || !SEPARATES.contains(&name.as_str())).collect();
        let here = searches;
        let above = |start: &str| {
            if let Some(known) = starts_above.borrow().get(start) {
                return if spent(1) { Some(TOO_MUCH) } else { *known };
            }
            let found = places.iter().find_map(|place| if spent(LOOKED_UP + start.len() / 32) { Some(TOO_MUCH) } else { guarded.above(start, place.as_deref()).map(|_| TOO_BROAD) });
            starts_above.borrow_mut().insert(start.to_string(), found);
            found
        };
        // What runs in a container names folders there (`docker run -w /`, `kubectl exec pod -- ls /`), but for those it
        // is given of this computer, wherever its options stand (`-v ~:/work`, `--mount type=bind,src=/,dst=/host`).
        if matches!(name.as_str(), "docker" | "podman" | "kubectl") {
            // Options that take no value.
            const FLAGS: &[&str] = &["-D", "--debug", "--tls", "--tlsverify", "-r", "--remote", "--compatibility", "--dry-run", "--all-resources", "--verbose", "--insecure-skip-tls-verify", "--match-server-version", "--warnings-as-errors", "--disable-compression"];
            // The subcommand is no value of an option before it (`kubectl -n exec create …`): what may be one is passed over.
            let verb = args.iter().enumerate().position(|(at, arg)| {
                !arg.starts_with('-') && !matches!(*arg, "container" | "compose")
                    && !at.checked_sub(1).is_some_and(|before| args[before].starts_with('-') && !args[before].contains('=') && !FLAGS.contains(&args[before]))
            }).unwrap_or(args.len());
            let runs = args.get(verb).is_some_and(|word| matches!(*word, "run" | "exec") || (*word == "create" && name != "kubectl"));
            // Before it stand options of the program itself (`docker compose --project-directory ~ run`).
            let before = args[..verb].iter().flat_map(|arg| [Some(*arg), arg.split_once('=').map(|(_, value)| value)]).flatten();
            let given = before.into_iter().find_map(&above).or_else(|| args.iter().flat_map(|arg| arg.split(',')).find_map(|part| {
                let source = ["src=", "source=", "device="].iter().find_map(|key| part.split_once(key)).map(|(_, source)| source);
                // Joined to its option, a folder begins with the first character that can begin one (`-itv/:/h`, `-v=~:/h`).
                let volume = || part.split_once(':').and_then(|(folder, _)| if folder.starts_with('-') { folder.find(['/', '~', '.', '$']).map(|at| &folder[at..]) } else { Some(folder) });
                source.or_else(volume).filter(|folder| folder.starts_with(['/', '~', '.', '$'])).and_then(&above)
            }));
            // The folder that is all of the container's (`podman create --rootfs ~ sh`).
            if given.is_none() && args.iter().any(|arg| arg.starts_with("--rootfs")) {
                return starts.iter().find_map(|start| above(start));
            }
            if given.is_some() || runs {
                return given;
            }
            // The files of this computer its options take, joined to them, also behind other short ones (`-Rf/`). As a
            // word of its own a folder is read below, but for those in a list or behind a name (`--from-file name=/`).
            let files = args.iter().enumerate().filter(|_| name == "kubectl").flat_map(|(at, arg)| {
                let long = ["--from-file=", "--from-env-file=", "--filename=", "--kustomize=", "--www="].iter().find_map(|option| arg.strip_prefix(option));
                let short = arg.strip_prefix('-').unwrap_or_default().char_indices().take_while(|(_, c)| c.is_ascii_alphabetic()).filter(|(_, c)| matches!(c, 'f' | 'k' | 'w'));
                let takes = |option: &str| matches!(option, "--from-file" | "--from-env-file" | "--filename" | "--kustomize" | "--www") || (option.starts_with('-') && !option.starts_with("--") && option.ends_with(['f', 'k', 'w']));
                let separate = at.checked_sub(1).filter(|before| takes(args[*before])).map(|_| *arg);
                long.or(separate).into_iter().chain(short.map(|(at, _)| arg[at + 2..].trim_start_matches('=')))
            });
            // Each may stand in quotes of its own.
            let names = |file: &str| {
                let file = file.replace('"', "");
                above(&file).or_else(|| above(file.split_once('=')?.1))
            };
            if let Some(what) = files.flat_map(|files| files.split([',', '\n', '\r'])).filter(|file| !file.is_empty()).find_map(names) {
                return Some(what);
            }
        }
        starts.iter().find_map(|start| above(start)).or_else(|| here.then(|| above(".")).flatten())
    };
    // Their words were read above, all of them. In a calculation `/` divides.
    let starts = |line: &str| guard::scan_marked(line, &|program, args, arithmetic| if arithmetic { None } else { walks(program, args) });
    if let Some(what) = lines.iter().find_map(|line| match starts(line) { guard::CommandScan::Matched(what) => Some(what), _ => None }) {
        return Some(what);
    }
    match starts(&command) {
        guard::CommandScan::Matched(what) => Some(what),
        guard::CommandScan::Opaque(why) => {
            if !allow_literal_heredoc {
                // Restricted bots proceed to S-20 which fails closed on opaque shell.
                return None;
            }
            if is_safe_literal_heredoc(&command, why, &guarded, cwd) {
                None
            } else {
                Some(OPAQUE_SHELL)
            }
        }
        guard::CommandScan::Clear => None,
    }
}

/// Where a command line goes, read from its simple commands as the shell takes
/// them apart (`guard::simple_commands`).
///
/// It reads text and runs nothing: a path put together while the command runs
/// (by a script, a variable, a program's output) is not seen, and a change is
/// taken to have happened, also one that failed, was skipped or ended with its
/// subshell.
struct Folders<'a> {
    root: &'a Path,
    /// Every folder a word of it may be read from: where it runs, those it
    /// changes to, and those it tells a program to work in.
    places: Vec<Option<String>>,
    /// Its words and what its redirections point at, past their quotes.
    words: Vec<String>,
    /// The same of the words that may be command lines for another program.
    texts: Vec<String>,
    /// The lines that hold braces, with these written out ([`guard::written_out`]), and the scripts
    /// handed to a shell by a program that the scan does not know (`find -exec sh -c '…'`).
    lines: Vec<String>,
    /// It changes folder, or tells a program to.
    changes: bool,
    /// Where each text read as a command line leads, by where it starts.
    seen: HashMap<(String, Spots, bool), Spots>,
    /// How many command lines the one being read stands in.
    depth: usize,
    /// What the reading has cost so far ([`MOST_WORK`]).
    work: usize,
}

/// The folders a shell may stand in: more than one after a change that it may
/// or may not have made itself. `None` where it started is not known.
type Spots = Vec<Option<String>>;

impl<'a> Folders<'a> {
    /// More texts than this in one command line are not read.
    const MOST: usize = 4096;
    /// Nor is one inside more others than this (`eval eval …`).
    const MOST_DEPTH: usize = 10;
    /// Nor is a line after which the shell may stand in more folders than this.
    const MOST_SPOTS: usize = 64;

    fn new(root: &'a Path, cwd: Option<&str>) -> Self {
        Self { root, places: vec![cwd.map(str::to_owned)], words: Vec::new(), texts: Vec::new(), lines: Vec::new(), changes: false, seen: HashMap::new(), depth: 0, work: 0 }
    }

    /// Reads `command` from the folder `from`, and says where the shell stands
    /// after it, or why that cannot be told. `runs` is false for a word that a
    /// program may run and may as well only show or store (`git commit -m
    /// 'cd src; ls'`): its folders count, but it is not held to shell syntax.
    fn follow(&mut self, command: &str, from: Spots, runs: bool) -> Result<Spots, &'static str> {
        let key = (command.to_string(), from.clone(), runs);
        if let Some(led) = self.seen.get(&key) {
            return Ok(led.clone());
        }
        if self.seen.len() >= Self::MOST || self.depth >= Self::MOST_DEPTH {
            return Err(OPAQUE_SHELL);
        }
        self.seen.insert(key.clone(), from.clone());
        self.work += command.len();
        let (commands, opaque) = guard::simple_commands(command);
        // A line that cannot be read to its end is refused, also in a script that a program the scan does not know
        // hands to a shell (`find -exec sh -c`). Only about a heredoc or a process substitution in the line itself
        // the scan decides, and [`Folders::split`] reads the folders around it.
        let left_to_scan = |why: &str| self.depth == 0 && (why.contains("heredoc") || why.contains("process substitution"));
        if runs && opaque.is_some_and(|why| !left_to_scan(why)) {
            return Err(OPAQUE_SHELL);
        }
        self.depth += 1;
        let start = from.clone();
        let mut here = from;
        let mut ended: Spots = Vec::new();
        for simple in &commands {
            if simple.again {
                ended = std::mem::replace(&mut here, start.clone());
            }
            here = self.step(simple, here, runs)?;
            if here.len() > Self::MOST_SPOTS {
                return Err(UNKNOWN_FOLDER);
            }
            if self.work > MOST_WORK {
                return Err(TOO_MUCH);
            }
        }
        for spot in ended {
            if !here.contains(&spot) { here.push(spot); }
        }
        // The parser ends a command at a brace, so a list in braces is read once more as the shell writes it out.
        for line in if runs { guard::written_out(command).ok_or(LONG_BRACES)? } else { Vec::new() } {
            for spot in self.follow(&line, start.clone(), runs)? {
                if !here.contains(&spot) { here.push(spot); }
            }
            self.lines.push(line);
        }
        self.depth -= 1;
        self.seen.insert(key, here.clone());
        Ok(here)
    }

    /// The folder changes that a plain split of the text shows, with no regard
    /// to quotes, comments or expansions. It refuses nothing and only adds
    /// folders: what the parser takes for text by mistake hides no change.
    fn split(&mut self, command: &str, cwd: Option<&str>) {
        let text: String = command.replace("${HOME}", "$HOME").chars().filter(|c| !matches!(c, '\'' | '"' | '\\')).collect();
        let mut here = cwd.map(str::to_owned);
        for part in text.split([';', '&', '|', '\n', '(', ')', '{', '}', '<', '>', '`']) {
            let words: Vec<&str> = part.split_whitespace().collect();
            for (at, word) in words.iter().enumerate() {
                let dir = match *word {
                    "cd" | "pushd" | "chdir" => words[at + 1..].iter().find(|word| word.len() == 1 || !word.starts_with('-')).copied().or(Some("~")),
                    "-C" | "--directory" | "--chdir" | "--cwd" => words.get(at + 1).copied(),
                    _ => ["--directory=", "--chdir=", "--cwd=", "-C"].iter().find_map(|option| word.strip_prefix(option)).filter(|dir| !dir.is_empty()),
                };
                let Some(dir) = dir.filter(|dir| *dir != "-") else { continue };
                self.changes = true;
                let to = expand_home(dir, self.root);
                if !to.to_string_lossy().contains('$') {
                    here = self.go(&to, here.as_deref());
                }
            }
        }
    }

    /// One simple command, from `here`: where the shell stands after it.
    fn step(&mut self, simple: &guard::Simple, here: Spots, runs: bool) -> Result<Spots, &'static str> {
        let words = &simple.words;
        let read = if runs { &mut self.words } else { &mut self.texts };
        for word in words.iter().chain(&simple.redirected) {
            read.push(word.text.clone());
            read.extend(with_defaults(&word.exact));
        }
        let program = words.iter().position(|word| !guard::is_assignment(&word.text)).unwrap_or(words.len());
        let wrapped = words.get(program).is_some_and(|word| guard::WRAPPERS.contains(&guard::base(&word.text)));
        // Its arguments are text, a shell's name among them too (`grep bash -c "don't"`).
        let text = words.get(program).is_some_and(|word| guard::TAKE_TEXT.contains(&word.text.as_str()));
        // Whether a shell was named, and then told that a script follows (`sh -c`, `bash -lc`).
        let mut shell: Option<&str> = None;
        let mut script = words.get(program).is_some_and(|word| matches!(word.text.as_str(), "trap" | "watch"));
        // In backticks a text more often shows a command than runs it (`Run `cd $REPO` first`).
        let shown = !runs && simple.backticks;
        if !shown && words.iter().chain(&simple.redirected).any(|word| self.other_home(word, runs)) {
            return Err(OTHER_HOME);
        }
        let mut after = here.clone();
        // Where a program is told to work: each option goes on from the one before, and the shell stays where it is.
        let mut inside = here.clone();
        for (at, word) in words.iter().enumerate() {
            // `cd` counts wherever it stands. As the program it moves the shell. Behind anything else it
            // may (`repeat 1 cd ~`) or may not (`env cd ~`), so what follows is read from both folders.
            let named = at == program || (wrapped && at > program);
            script |= shell.is_some() && word.text.starts_with('-') && !word.text.starts_with("--") && word.text.contains('c');
            shell = shell.or(Some(guard::base(&word.text)).filter(|name| !text && guard::SHELLS.contains(name)));
            let moved = |after: &mut Spots, to: Spots| {
                if at == program { after.clear(); }
                for spot in to {
                    if !after.contains(&spot) { after.push(spot); }
                }
            };
            if word.text == "popd" {
                self.changes = true;
                moved(&mut after, self.places.clone());
                continue;
            }
            if matches!(word.text.as_str(), "cd" | "pushd" | "chdir") {
                self.changes = true;
                if runs && named && simple.unclear {
                    return Err(UNKNOWN_FOLDER);
                }
                // Past its options. With no folder named it goes home.
                let back = |word: &guard::Word| word.text.strip_prefix(['-', '+']).is_some_and(|place| place.chars().all(|c| c.is_ascii_digit()));
                let mut rest = words[at + 1..].iter();
                let operand = loop {
                    match rest.next() {
                        Some(next) if next.text == "--" => break rest.next(),
                        Some(next) if next.text.len() > 1 && next.text.starts_with('-') && !back(next) => {}
                        other => break other,
                    }
                };
                // `-`, `-1` and `pushd` alone go back to a folder left before, which may be any of those read so far.
                if operand.is_some_and(back) || (operand.is_none() && word.text == "pushd") {
                    let mut to = self.places.clone();
                    to.push(self.go(&expand_home("~", self.root), None));
                    moved(&mut after, to);
                    continue;
                }
                let to = match operand.filter(|dir| !dir.exact.is_empty()) {
                    Some(dir) => self.folder(dir, &here),
                    None => Ok(vec![self.go(&expand_home("~", self.root), None)]),
                };
                match to {
                    Ok(to) => moved(&mut after, to),
                    Err(_) if shown => {}
                    Err(what) => return Err(what),
                }
                continue;
            }
            let joined = ["--directory=", "--chdir=", "--cwd=", "-C"].iter().find_map(|option| word.exact.strip_prefix(option)).filter(|dir| !dir.is_empty());
            let told = if matches!(word.text.as_str(), "-C" | "--directory" | "--chdir" | "--cwd") {
                self.changes = true;
                if runs && simple.unclear && at + 2 >= words.len() {
                    return Err(UNKNOWN_FOLDER);
                }
                words.get(at + 1).map(|dir| self.folder(dir, &inside))
            } else if let Some(dir) = joined {
                self.changes = true;
                if runs && simple.unclear && at + 1 == words.len() {
                    return Err(UNKNOWN_FOLDER);
                }
                Some(self.folder(&guard::Word { exact: dir.to_string(), dynamic: word.dynamic, ..guard::Word::default() }, &inside))
            } else {
                None
            };
            match told {
                Some(Ok(to)) => inside = to,
                Some(Err(what)) if !shown => return Err(what),
                _ => {}
            }
            if named && word.text == "eval" {
                // Its words are one command line, run by this same shell.
                let line = words[at + 1..].iter().map(|word| word.exact.as_str()).collect::<Vec<_>>().join(" ");
                let to = self.follow(&line, here.clone(), runs)?;
                moved(&mut after, to);
                break;
            }
            // A word that is a command line itself, for a program to run (`find -exec sh -c '…'`, `trap '…' EXIT`).
            // Where a script stands it is one whatever it holds (`bash -c '{cat,x}'`).
            if word.line || (script && at > program && !word.text.starts_with('-')) {
                self.follow(&word.exact, inside.clone(), runs && script)?;
                if runs && script {
                    // Named with its shell: to `sh` a `((…))` may be no calculation.
                    self.lines.push(shell.map_or_else(|| word.exact.clone(), |shell| format!("{shell} -c -- {}", quote(&word.exact))));
                }
            }
        }
        Ok(after)
    }

    /// Whether a word names a home folder by `~` and a name, the owner's own
    /// included, or by a place in the shell's list of folders (`~+`, `~-`,
    /// `~1`): none can be read from the word. In a text that may only be shown,
    /// `~name` is one with a path after it (`thanks ~alice` is not).
    fn other_home(&self, word: &guard::Word, runs: bool) -> bool {
        word.tildes.iter().any(|&at| {
            // After a `:` only an assignment has one: `host:~name` is a folder on another computer.
            let before = word.exact[..at].chars().next_back().filter(|c| *c != ':' || guard::is_assignment(&word.exact));
            if before.is_none() && at > 0 { return false; }
            let name = &word.exact[at + 1..];
            let part = name.split('/').next().unwrap_or(name);
            match name.chars().next() {
                Some(c) if c.is_alphabetic() || c == '_' => before.is_none_or(|c| "=:@,({\"'".contains(c)) && (runs || part.len() < name.len()),
                Some('+' | '-') => before.is_none() && part[1..].chars().all(|c| c.is_ascii_digit()),
                // A number is a place in the list once a command has filled it, and otherwise only a number.
                Some(c) if c.is_ascii_digit() => before.is_none() && self.changes && part.chars().all(|c| c.is_ascii_digit()),
                _ => false,
            }
        })
    }

    /// The folder `dir` names from each of `bases`, as the shell expands the
    /// word. What is still a variable or a command's output after that leads
    /// somewhere that cannot be read ahead of it.
    fn folder(&mut self, dir: &guard::Word, bases: &Spots) -> Result<Spots, &'static str> {
        let word = dir.exact.as_str();
        let tilde = word.starts_with('~');
        let prefix = word.find('/').unwrap_or(word.len());
        // Quoted, `~` is a folder of that name, and `$HOME` only text. Shells differ on `~"/x"`.
        let plain = match dir.quoted {
            Some(0) if tilde => {
                self.go(&expand_home(word, self.root), None);
                true
            }
            Some(at) if tilde && at <= prefix => return Err(UNKNOWN_FOLDER),
            _ if tilde && prefix > 1 => return Err(OTHER_HOME),
            _ => !tilde && !dir.dynamic,
        };
        let expanded = if plain { PathBuf::from(word) } else { expand_home(word, self.root) };
        let written = expanded.to_string_lossy();
        if written.contains('$') || written.contains('`') {
            return Err(UNKNOWN_FOLDER);
        }
        Ok(bases.iter().map(|base| self.go(&expanded, base.as_deref())).collect())
    }

    fn go(&mut self, dir: &Path, base: Option<&str>) -> Option<String> {
        self.work += LOOKED_UP;
        let place = Some(resolved(dir, base).to_string_lossy().into_owned());
        if !self.places.contains(&place) {
            self.places.push(place.clone());
        }
        place
    }
}

/// A word with what its `${name:-value}` stand for when `name` is not set: the
/// value is written there, and may be a path or a part of one. `None` for a
/// word with no such value.
fn with_defaults(word: &str) -> Option<String> {
    let mut word = word.to_string();
    let mut any = false;
    // From the last on, so that one inside another is written out first.
    while let Some(start) = word.rfind("${") {
        let inner = &word[start + 2..];
        let end = inner.find('}').unwrap_or(inner.len());
        let inner = &inner[..end];
        let rest = inner.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_');
        let name = &inner[..inner.len() - rest.len()];
        let value = rest.strip_prefix(':').unwrap_or(rest).strip_prefix(['-', '=', '+']);
        any |= value.is_some();
        let written = match value {
            Some(value) => value.replace(['"', '\'', '\\'], ""),
            None if rest.is_empty() && name.ends_with("HOME") => format!("${name}"),
            None => String::new(),
        };
        word.replace_range(start..(start + 2 + end + 1).min(word.len()), &written);
    }
    any.then_some(word)
}

/// Non-code-executing commands that may receive a single literal single-quoted
/// data heredoc at `BotAccess::Full`. Shells and script interpreters (`sh`,
/// `bash`, `python3`, `node`, etc.) are intentionally excluded because inline
/// code can construct protected paths dynamically without `$` or backticks.
const SAFE_HEREDOC_DATA_COMMANDS: &[&str] = &[
    "cat", "git", "gh", "tee", "jq", "rg", "grep", "diff", "head", "tail",
    "wc", "sort", "uniq", "tr", "cut", "base64", "printf", "terminalx", "tnx",
];

/// Whether an opaque shell command is strictly a single non-code-executing
/// command with one literal single-quoted heredoc (`<<'TAG'` or `<<-'TAG'`),
/// no chained commands before/after the heredoc, no expansion syntax, no
/// protected TerminalX markers, and every command argument vetted by `guarded`.
fn is_safe_literal_heredoc(command: &str, why: &str, guarded: &Guarded, cwd: Option<&str>) -> bool {
    if !why.contains("heredoc") || command.contains("<<<") {
        return false;
    }
    if command.contains('$') || command.contains('`') {
        return false;
    }
    let lower = command.to_lowercase();
    let root_lower = guarded.root.to_string_lossy().to_lowercase();
    if !root_lower.is_empty() && lower.contains(&root_lower) {
        return false;
    }
    const PROTECTED_MARKERS: &[&str] = &[
        "bots.json",
        "settings.json",
        "bot-chat-logins.json",
        "custom-agent-trust.json",
        "agent-accounts",
        "terminalx_home",
        "raccoon_home",
        ".raccoon",
        "account",
        "runtime",
        "run/",
        "/run",
    ];
    if PROTECTED_MARKERS.iter().any(|marker| lower.contains(marker)) {
        return false;
    }

    let mut lines = command.lines();
    let Some(first_line) = lines.next() else {
        return false;
    };
    // A trailing backslash continues line 1 into what would be read as the
    // heredoc's body: the command is then more than the one line vetted here.
    if first_line.trim_end().ends_with('\\') {
        return false;
    }
    // Require exactly one `<<` on line 1 with a single-quoted delimiter (`<<'TAG'` or `<<-'TAG'`).
    let Some((before_op, after_op)) = first_line.split_once("<<") else {
        return false;
    };
    if after_op.contains("<<") {
        return false;
    }
    let (strip_tabs, after_dash) = match after_op.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, after_op),
    };
    let Some(after_open_quote) = after_dash.trim_start().strip_prefix('\'') else {
        return false;
    };
    let Some((delim, rest_of_first_line)) = after_open_quote.split_once('\'') else {
        return false;
    };
    if delim.is_empty() || !delim.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return false;
    }

    // Reconstruct the command line without the `<<'TAG'` operator and forbid any
    // command chaining (`;`, `&`, `|`, subshells) on line 1.
    let cmd_line = format!("{} {}", before_op.trim(), rest_of_first_line.trim()).trim().to_string();
    if cmd_line.is_empty() || cmd_line.chars().any(|c| matches!(c, ';' | '&' | '|' | '(' | ')')) {
        return false;
    }

    // Find the closing delimiter line and require nothing (except blank lines) after it.
    let mut found_closing = false;
    for line in lines {
        if found_closing {
            if !line.trim().is_empty() {
                return false;
            }
            continue;
        }
        let candidate = if strip_tabs { line.trim_start_matches('\t') } else { line };
        if candidate == delim {
            found_closing = true;
        }
    }
    if !found_closing {
        return false;
    }

    // Verify the single command's executable is in SAFE_HEREDOC_DATA_COMMANDS and
    // run `guard::scan_command` with `guarded.word` so symlinks and paths are checked.
    let mut cmd_words = cmd_line.split_whitespace();
    let Some(mut first_word) = cmd_words.next() else {
        return false;
    };
    while first_word.contains('=') && !first_word.starts_with('-') && !first_word.starts_with('/') {
        let Some(next) = cmd_words.next() else {
            return false;
        };
        first_word = next;
    }
    let prog_base = Path::new(first_word)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(first_word);
    if !SAFE_HEREDOC_DATA_COMMANDS.contains(&prog_base) {
        return false;
    }

    matches!(
        guard::scan_command(&cmd_line, &|program, args| {
            std::iter::once(program)
                .chain(args.iter().copied())
                .find_map(|word| guarded.word(word, cwd))
        }),
        guard::CommandScan::Clear
    )
}

/// Whether `resolved_path` is strictly equal to or inside `dir` (case-insensitive
/// on path string comparison after canonicalization/normalization).
fn path_is_or_under(candidate: &Path, dir: &Path) -> bool {
    let cand = candidate.to_string_lossy().to_lowercase();
    let base = dir.to_string_lossy().to_lowercase();
    let base = base.trim_end_matches(['/', '\\']);
    if base.is_empty() {
        return false;
    }
    if cand == base {
        return true;
    }
    cand.strip_prefix(base)
        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

/// Protected TerminalX files/directories and user credential directories (S-02, S-21).
struct Guarded {
    root: PathBuf,
    /// Read+write+shell-protected secret files (including `bots.json`).
    secret_files: Vec<(PathBuf, &'static str)>,
    /// Read+write+shell-protected secret/runtime directories.
    secret_dirs: Vec<(PathBuf, &'static str)>,
    /// Both with the ways they are written ([`Guarded::spellings`]).
    spelled: Vec<(String, &'static str)>,
}

impl Guarded {
    fn new(root: &Path) -> Self {
        let root = crate::paths::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let mut secret_files = vec![
            (root.join("bots.json"), "bots.json"),
            (root.join("settings.json"), "TerminalX's settings.json"),
            (root.join("bot-chat-logins.json"), "TerminalX's bot-chat-logins.json"),
            (root.join("custom-agent-trust.json"), "TerminalX's custom agent approvals"),
        ];
        let mut secret_dirs = vec![
            (root.join("account"), "TerminalX's account credentials"),
            (root.join("run"), "TerminalX's runtime socket and token directory"),
            (root.join("runtime"), "TerminalX's installed runtime directory"),
            (root.join("agent-accounts"), "TerminalX's agent accounts directory"),
        ];
        // Also guard the default `~/.raccoon` store if `TERMINALX_HOME` points elsewhere.
        if let Some(home) = dirs::home_dir() {
            let home = crate::paths::canonicalize(&home).unwrap_or(home);
            let default_store = home.join(".raccoon");
            let default_store = crate::paths::canonicalize(&default_store).unwrap_or(default_store);
            if default_store != root {
                secret_files.push((default_store.join("bots.json"), "bots.json"));
                secret_files.push((default_store.join("settings.json"), "TerminalX's settings.json"));
                secret_files.push((default_store.join("bot-chat-logins.json"), "TerminalX's bot-chat-logins.json"));
                secret_files.push((default_store.join("custom-agent-trust.json"), "TerminalX's custom agent approvals"));
                secret_dirs.push((default_store.join("account"), "TerminalX's account credentials"));
                secret_dirs.push((default_store.join("run"), "TerminalX's runtime socket and token directory"));
                secret_dirs.push((default_store.join("runtime"), "TerminalX's installed runtime directory"));
                secret_dirs.push((default_store.join("agent-accounts"), "TerminalX's agent accounts directory"));
            }
            // The owner's own credentials, at every access level.
            secret_dirs.push((home.join(".ssh"), "your SSH credentials (~/.ssh)"));
            secret_dirs.push((home.join(".aws"), "your AWS credentials (~/.aws)"));
            secret_dirs.push((home.join(".gnupg"), "your GnuPG credentials (~/.gnupg)"));
            secret_files.push((home.join(".netrc"), "your .netrc credentials"));
        }
        let mut guarded = Self { secret_files, secret_dirs, root, spelled: Vec::new() };
        guarded.spelled = guarded.spellings();
        guarded
    }

    /// The protected resource `path` names, resolved against `cwd` and through symlinks.
    fn names(&self, path: &str, cwd: Option<&str>, _read_only_tool: bool) -> Option<&'static str> {
        let path = path.trim_matches(|c| matches!(c, '"' | '\'' | ',' | ';' | ':'));
        if path.is_empty() {
            return None;
        }
        let expanded = expand_home(path, &self.root);
        let resolved_path = resolved(&expanded, cwd);
        let key = resolved_path.to_string_lossy().to_lowercase();

        for (secret, what) in &self.secret_files {
            if key == secret.to_string_lossy().to_lowercase() {
                return Some(what);
            }
        }
        for (dir, what) in &self.secret_dirs {
            if path_is_or_under(&resolved_path, dir) {
                return Some(what);
            }
        }
        // Where a relative path starts cannot be told: `bots.json` is the app's until shown otherwise.
        let name = Path::new(path).file_name().map(|n| n.to_string_lossy().to_lowercase());
        if name.as_deref() == Some("bots.json") && cwd.is_none() && Path::new(path).is_relative() {
            return Some("bots.json");
        }
        None
    }

    /// One shell word: a path, a redirection's target, or an option's value.
    fn word(&self, word: &str, cwd: Option<&str>) -> Option<&'static str> {
        let word = word.trim_start_matches(|c: char| c.is_ascii_digit() || matches!(c, '>' | '<' | '&'));
        // Dynamic expansion under `$TERMINALX_HOME` / `$RACCOON_HOME` (e.g.
        // `f=settings.json; cat "$TERMINALX_HOME/$f"`) cannot be resolved statically.
        let lower = word.to_lowercase();
        if (lower.contains("$terminalx_home") || lower.contains("${terminalx_home}")
            || lower.contains("$raccoon_home") || lower.contains("${raccoon_home}"))
            && word.matches('$').count() > 1
        {
            return Some("TerminalX's protected home directory");
        }
        self.names(word, cwd, false)
            .or_else(|| word.split_once('=').and_then(|(_, value)| self.names(value, cwd, false)))
            // However a program takes a file (`-d@file`, `-Tfile`, `name=@file;type=x`,
            // `file://…`), the path is written somewhere in the word.
            .or_else(|| self.holds(word))
            .or_else(|| self.pattern(word, cwd, false))
    }

    /// Every protected path with the ways it is written: whole, and from the
    /// home folder or TerminalX's own as a shell names them. In lower case.
    fn spellings(&self) -> Vec<(String, &'static str)> {
        let lower = |path: &Path| path.to_string_lossy().to_lowercase().trim_end_matches('/').to_string();
        let mut homes: Vec<(String, &[&str])> = vec![(lower(&self.root), &["$terminalx_home", "${terminalx_home}", "$raccoon_home", "${raccoon_home}"])];
        if let Some(home) = dirs::home_dir() {
            let real = crate::paths::canonicalize(&home).unwrap_or_else(|_| home.clone());
            for home in [real, home] { homes.push((lower(&home), &["~", "$home", "${home}"])); }
        }
        let mut all = Vec::new();
        for (path, what) in self.secret_files.iter().chain(&self.secret_dirs) {
            let path = lower(path);
            for (home, names) in &homes {
                if let Some(rest) = path.strip_prefix(home.as_str()).filter(|rest| rest.starts_with('/')) {
                    all.extend(names.iter().map(|name| (format!("{name}{rest}"), *what)));
                }
            }
            all.push((path, *what));
        }
        all
    }

    /// A protected path written anywhere inside a word, as a name of its own:
    /// `~/.sshx` and `~/.netrc.bak` are other files.
    fn holds(&self, word: &str) -> Option<&'static str> {
        let word = word.to_lowercase();
        self.spelled.iter().find_map(|(path, what)| {
            word.match_indices(path.as_str()).any(|(at, _)| {
                word[at + path.len()..].chars().next().is_none_or(|next| !(next.is_alphanumeric() || matches!(next, '_' | '-' | '.')))
            }).then_some(*what)
        })
    }

    /// A pattern (`*`, `?`, `[`, `{`) that could match a protected path, by
    /// what is written before its first such character. A shell's `*` and `?`
    /// match no name that starts with a dot; a search tool's do (`hidden`).
    fn pattern(&self, word: &str, cwd: Option<&str>, hidden: bool) -> Option<&'static str> {
        let word = word.trim_matches(|c| matches!(c, '"' | '\''));
        // Braces are a pattern only as a list or a sequence: `{"a": 1}` is text.
        let expands = |from: &str| from.find('}').is_some_and(|end| {
            let inside = &from[1..end];
            (inside.contains(',') || inside.contains("..")) && !inside.contains(['"', ':', ' '])
        });
        let at = word.char_indices().find(|(at, c)| matches!(c, '*' | '?' | '[') || (*c == '{' && expands(&word[*at..]))).map(|(at, _)| at)?;
        let meta = word[at..].chars().next()?;
        // What a wildcard matched cannot be followed back up from.
        if word[at..].split('/').any(|part| part == "..") {
            return Some("a pattern that goes back up (`..`) after a wildcard, which cannot be followed");
        }
        // The folder written before it, as it really is (`..`, links), and the part of a name after that.
        let (dir, partial) = word[..at].rfind('/').map_or(("", &word[..at]), |slash| (&word[..=slash], &word[slash + 1..at]));
        let dir = if dir.is_empty() { resolved(Path::new(cwd?), None) } else { resolved(&expand_home(dir, &self.root), cwd) };
        if dir.is_relative() { return None; }
        let start = format!("{}/{}", dir.to_string_lossy().to_lowercase().trim_end_matches('/'), partial.to_lowercase());
        self.secret_files.iter().chain(&self.secret_dirs).find_map(|(path, what)| {
            let path = path.to_string_lossy().to_lowercase();
            // Inside a protected folder already, or on the way to one.
            if start == path || start.starts_with(&format!("{path}/")) { return Some(*what); }
            let rest = path.strip_prefix(&start)?;
            let skips_dot = !hidden && start.ends_with('/') && matches!(meta, '*' | '?') && rest.starts_with('.');
            (!skips_dot).then_some(*what)
        })
    }

    /// A folder that has a protected path somewhere below it: a search from
    /// there reads into it.
    fn above(&self, dir: &str, cwd: Option<&str>) -> Option<&'static str> {
        let dir = resolved(&expand_home(dir, &self.root), cwd);
        self.secret_files.iter().chain(&self.secret_dirs).find(|(path, _)| dir.parent().is_none() || (path != &dir && path_is_or_under(path, &dir))).map(|(_, what)| *what)
    }
}

/// Confine file-reading tools (`Read`, `Grep`, `Glob`, `LS`, `NotebookRead`,
/// `view_image`) to explicitly assigned workspace roots (S-21).
fn outside_workspace_read(bot_id: Option<&str>, input: &Value, cwd: Option<&str>) -> Option<String> {
    let target = ["file_path", "path", "directory", "notebook_path", "image_path"]
        .iter()
        .find_map(|key| input[key].as_str())
        .filter(|s| !s.trim().is_empty());
    let Some(raw_target) = target else {
        // Tool without an explicit path (e.g. `Grep { pattern: "x" }`) searches `cwd`.
        return None;
    };
    let root = crate::store::root().ok();
    let canonical_root = root
        .as_deref()
        .map(|r| crate::paths::canonicalize(r).unwrap_or_else(|_| r.to_path_buf()));
    let expanded = match canonical_root.as_deref() {
        Some(r) => expand_home(raw_target, r),
        None => PathBuf::from(raw_target),
    };
    let resolved_target = resolved(&expanded, cwd);

    // 1. The bot's own home folder (`$TERMINALX_HOME/bots/<bot_id>/`).
    let mut bot_home_roots: Vec<PathBuf> = Vec::new();
    if let Some(id) = bot_id {
        if let Ok(home) = bot_store::home_dir(id) {
            bot_home_roots.push(resolved(&home, None));
        }
    } else if let Some(ref r) = canonical_root {
        // Without a specific bot_id (direct `gate()` calls), allow files inside `$TERMINALX_HOME/bots/`.
        bot_home_roots.push(r.join("bots"));
    }
    if bot_home_roots.iter().any(|root| path_is_or_under(&resolved_target, root)) {
        return None;
    }
    // Never let a broad project/cwd (e.g. `/tmp` when `TERMINALX_HOME` is under
    // `/tmp` on Linux) authorize reads of `$TERMINALX_HOME` files outside the
    // bot's own home folder (such as `$TERMINALX_HOME/bots.json`).
    if canonical_root.as_ref().is_some_and(|r| path_is_or_under(&resolved_target, r)) {
        return Some(format!(
            "TerminalX refused reading `{raw_target}`: bots may only read files inside their assigned workspace roots or their own bot home folder."
        ));
    }
    let mut allowed: Vec<PathBuf> = Vec::new();
    // 2. Registered TerminalX projects.
    if let Ok((projects, _)) = crate::store::projects::list() {
        for project in projects {
            allowed.push(resolved(Path::new(&project.path), None));
        }
    }
    // 3. The session's `cwd`, provided it is not overly broad (`/`, `~`, `$TERMINALX_HOME` root).
    if let Some(dir) = cwd.filter(|d| !d.trim().is_empty()) {
        let resolved_cwd = resolved(Path::new(dir), None);
        let is_fs_root = resolved_cwd.parent().is_none();
        let is_user_home = dirs::home_dir()
            .map(|h| crate::paths::canonicalize(&h).unwrap_or(h))
            .is_some_and(|h| resolved_cwd == h);
        let is_tx_home = canonical_root.as_ref().is_some_and(|r| resolved_cwd == *r);
        if !is_fs_root && !is_user_home && !is_tx_home {
            allowed.push(resolved_cwd);
        }
    }
    if allowed.iter().any(|root| path_is_or_under(&resolved_target, root)) {
        return None;
    }
    Some(format!(
        "TerminalX refused reading `{raw_target}`: bots may only read files inside their assigned workspace roots or their own bot home folder."
    ))
}

/// `~/…`, `$HOME/…`, `${HOME}/…`, `$TERMINALX_HOME/…`, `${TERMINALX_HOME}/…` expanded.
fn expand_home(path: &str, tx_root: &Path) -> PathBuf {
    if let Some(rest) = path
        .strip_prefix("$TERMINALX_HOME/")
        .or_else(|| path.strip_prefix("${TERMINALX_HOME}/"))
    {
        return tx_root.join(rest);
    }
    if matches!(path, "$TERMINALX_HOME" | "${TERMINALX_HOME}") {
        return tx_root.to_path_buf();
    }
    // The home folder itself, as a search may be told to start there.
    if matches!(path, "~" | "$HOME" | "${HOME}") {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    let rest = path
        .strip_prefix("~/")
        .or_else(|| path.strip_prefix("$HOME/"))
        .or_else(|| path.strip_prefix("${HOME}/"));
    match (rest, dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest),
        _ => PathBuf::from(path),
    }
}

/// `path` against `cwd`, with `.` and `..` taken out and symlinks (including
/// dangling symlinks to not-yet-created files) followed up to a bounded depth.
fn resolved(path: &Path, cwd: Option<&str>) -> PathBuf {
    let mut current = match cwd {
        Some(cwd) if path.is_relative() => Path::new(cwd).join(path),
        _ => path.to_path_buf(),
    };
    for _ in 0..8 {
        if let Ok(real) = crate::paths::canonicalize(&current) {
            return real;
        }
        let mut out = PathBuf::new();
        for part in current.components() {
            match part {
                Component::ParentDir => {
                    out = crate::paths::canonicalize(&out).unwrap_or(out);
                    out.pop();
                }
                Component::CurDir => {}
                other => out.push(other),
            }
        }
        let normalized = match (out.parent().and_then(|parent| crate::paths::canonicalize(parent).ok()), out.file_name()) {
            (Some(parent), Some(name)) => parent.join(name),
            _ => out,
        };
        if let Ok(target) = std::fs::read_link(&normalized) {
            current = if target.is_relative() {
                normalized.parent().map_or(target.clone(), |parent| parent.join(&target))
            } else {
                target
            };
            continue;
        }
        return normalized;
    }
    current
}

/// What a refused ask tells the agent: no answer, a lapsed card, or the owner's no.
const NOT_ALLOWED: &str = "Your owner did not allow this. It did not run. Say in the chat what you wanted to do and why, and let them decide.";

/// Claude Code's `PreToolUse` answer to a gate that asks: Claude raises its
/// own permission request, which the app's card answers.
pub fn claude_ask(reason: &str) -> Value {
    json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "ask", "permissionDecisionReason": reason } })
}

/// A `PermissionRequest` the gate refuses, in the form both agents read: denied, saying why.
pub fn permission_refusal(reason: &str) -> Value {
    json!({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "deny", "message": reason}}})
}

/// The owner's answer on the card, as Codex's `PreToolUse` hook prints it.
/// The card answers in that form already; what is not an answer at all (a
/// lapsed card, a tab whose agent moved on) would read to Codex as "go
/// ahead", so it is a refusal here.
pub fn codex_answer(answer: Option<Value>) -> Value {
    answer.unwrap_or_else(|| guard::refusal_output(NOT_ALLOWED))
}

#[cfg(test)]
#[path = "access_tests.rs"]
mod tests;
