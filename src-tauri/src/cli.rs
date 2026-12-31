//! Argument parsing and output for the `terminalx` thin client.

use std::io::{self, Write};
use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::control::{self, ControlError, ControlResponse};

pub const GUIDE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skill-guides/terminalx-cli.md"
));
pub const SKILL_STUB: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skills/terminalx-cli/SKILL.md"
));
pub const COMPUTER_GUIDE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skill-guides/computer-use.md"
));
pub const COMPUTER_SKILL_STUB: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skills/computer-use/SKILL.md"
));
pub const VM_GUIDE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skill-guides/local-vm.md"
));
pub const VM_SKILL_STUB: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skills/local-vm/SKILL.md"
));

pub const ORCHESTRATOR_GUIDE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skill-guides/terminalx-orchestrator.md"
));
pub const ORCHESTRATOR_SKILL_STUB: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skills/terminalx-orchestrator/SKILL.md"
));

pub const PER_WORKSPACE_ENV_GUIDE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skill-guides/terminalx-per-workspace-env.md"
));
pub const PER_WORKSPACE_ENV_SKILL_STUB: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../skills/terminalx-per-workspace-env/SKILL.md"
));

/// Every guide this binary can serve through `terminalx skills get <name>`,
/// with the discovery stub "Install skills" writes for it.
pub const SKILLS: [(&str, &str, &str); 5] = [
    ("terminalx-cli", GUIDE, SKILL_STUB),
    ("computer-use", COMPUTER_GUIDE, COMPUTER_SKILL_STUB),
    ("local-vm", VM_GUIDE, VM_SKILL_STUB),
    ("terminalx-orchestrator", ORCHESTRATOR_GUIDE, ORCHESTRATOR_SKILL_STUB),
    ("terminalx-per-workspace-env", PER_WORKSPACE_ENV_GUIDE, PER_WORKSPACE_ENV_SKILL_STUB),
];

const HELP: &str = r#"terminalx — control a running TerminalX app

Usage:
  terminalx status [--json]
  terminalx projects list [--json]
  terminalx projects add FOLDER [--json]
  terminalx projects remove PROJECT [--json]
  terminalx config show [--project PROJECT] [--json]
  terminalx setup status [--project PATH] [--md|--json]
  terminalx sessions list [--project PROJECT|--quick] [--archived] [--json]
  terminalx sessions list --worktree WORKTREE [--project PROJECT] [--json]
  terminalx sessions list --children-of SESSION [--json]
  terminalx sessions stop --children-of SESSION [--json]
  terminalx sessions archive|unarchive SESSION... [--json]
  terminalx sessions pin|unpin SESSION [--json]
  terminalx sessions create --project PROJECT --agent AGENT --prompt TEXT
      [--title TEXT] [--name NAME] [--experimental-codex-stdio] [--report] [--parent SESSION|--no-parent]
      [--worktree|--on-main] [--model MODEL] [--effort EFFORT] [--mode MODE] [--account ACCOUNT] [--json]
  terminalx sessions create --project PROJECT --agent AGENT --issue ISSUE [--prompt TEXT]
      [--provider github|linear|jira] [--auto-merge|--no-auto-merge]
      [--resolve-conflicts|--no-resolve-conflicts] [--no-pipeline]
      [--title TEXT] [--name NAME] [--on-main] [--parent SESSION|--no-parent]
      [--model MODEL] [--effort EFFORT] [--mode MODE] [--account ACCOUNT] [--json]
  terminalx sessions create --quick --agent AGENT --prompt TEXT
      [--title TEXT] [--cwd DIRECTORY] [--experimental-codex-stdio] [--report] [--parent SESSION|--no-parent]
      [--model MODEL] [--effort EFFORT] [--mode MODE] [--account ACCOUNT] [--json]
  terminalx floating show|hide|toggle [--session SESSION] [--json]
  terminalx sessions show SESSION [--json]
  terminalx sessions report SESSION_OR_TAB [--json]
  terminalx sessions report --children-of SESSION [--json]
  terminalx sessions usage SESSION [--json]
  terminalx sessions usage --children-of SESSION [--json]
  terminalx share create SESSION [--can-drive|--read-only] [--people EMAIL,EMAIL]
      [--expires-in SECONDS] [--no-approve|--approve] [--can-approve] [--max-people COUNT]
      [--single-use] [--local-only] [--json]
  terminalx share list SESSION [--json]
  terminalx share edit SESSION LINK --settings JSON [--json]
  terminalx share revoke SESSION LINK [--keep-guests] [--json]
  terminalx share stop SESSION [--json]
  terminalx sessions rename SESSION --title TEXT [--json]
  terminalx sessions status SESSION --status backlog|in_progress|in_review|done|canceled [--json]
  terminalx tabs list SESSION [--json]
  terminalx send SESSION_OR_TAB TEXT [--json]
  terminalx read SESSION_OR_TAB [--since SEQ] [--tail COUNT] [--json]
  terminalx wait SESSION_OR_TAB [--timeout SECONDS] [--json]
  terminalx wait SESSION_OR_TAB... [--any|--all] [--timeout SECONDS] [--json]
  terminalx permissions list [--json]
  terminalx permissions allow REQUEST [--option OPTION] [--json]
  terminalx permissions deny REQUEST [--json]
  terminalx projects list --cloud [--org ORG] [--json]
  terminalx sessions list --cloud [--project CLOUD_PROJECT] [--org ORG] [--json]
  terminalx sessions create --project CLOUD_PROJECT --prompt TEXT [--agent AGENT]
      [--model MODEL] [--effort EFFORT] [--mode MODE] [--on-main]
      [--wake] [--confirm-spend] [--idempotency-key KEY] [--json]
  terminalx sessions create --project CLOUD_PROJECT --issue ISSUE
      [--provider github|linear] [--prompt TEXT] [--no-pipeline] [--agent AGENT]
      [--resolve-conflicts|--no-resolve-conflicts]
      [--model MODEL] [--effort EFFORT] [--mode MODE] [--wake] [--json]
  terminalx send CLOUD_SESSION TEXT [--tab TAB] [--idempotency-key KEY] [--json]
  terminalx read CLOUD_SESSION [--tab TAB] [--since SEQ] [--tail COUNT] [--json]
  terminalx wait CLOUD_SESSION [--tab TAB] [--timeout SECONDS] [--json]
  terminalx cloud status [--json]
  terminalx cloud stop CLOUD_WORKSPACE --yes [--json]
  terminalx cloud resume CLOUD_WORKSPACE [--json]
  terminalx artifact publish FILE [--title TEXT] [--slug SLUG] [--local] [--org ORG] [--template SLUG] [--new-version] [--note TEXT] [--json]
  terminalx artifact list [--session SESSION] [--json]
  terminalx artifact show SLUG [--org ORG] [--json]
  terminalx machines list [--json]
  terminalx machines status MACHINE [--json]
  terminalx machines add --code CODE [--fingerprint FINGERPRINT] [--this-network] [--json]
  terminalx machines remove MACHINE --yes [--json]
  terminalx projects list --machine MACHINE [--json]
  terminalx sessions list --machine MACHINE [--project PROJECT] [--archived] [--json]
  terminalx sessions list --all-machines [--archived] [--json]
  terminalx sessions create --machine MACHINE --project PROJECT --prompt TEXT [--agent AGENT]
      [--model MODEL] [--effort EFFORT] [--mode MODE] [--title TEXT] [--name NAME]
      [--base BRANCH] [--worktree|--on-main] [--idempotency-key KEY] [--json]
  terminalx sessions rename MACHINE_SESSION --title TEXT [--json]
  terminalx sessions archive|unarchive MACHINE_SESSION... [--json]
  terminalx tabs list MACHINE_SESSION [--json]
  terminalx send MACHINE_SESSION TEXT [--tab TAB] [--idempotency-key KEY] [--json]
  terminalx read MACHINE_SESSION [--tab TAB] [--since SEQ] [--tail COUNT] [--json]
  terminalx wait MACHINE_SESSION [--tab TAB] [--timeout SECONDS] [--json]
  terminalx permissions list|allow|deny ... --machine MACHINE [--json]
  terminalx worktrees list|delete ... --machine MACHINE [--json]
      (MACHINE_SESSION is a machine:… key, or a session id with --machine MACHINE)
  terminalx worktrees list [--project PROJECT] [--json]
  terminalx worktrees rename WORKTREE --name NAME [--project PROJECT] [--json]
  terminalx worktrees delete WORKTREE [--project PROJECT] --dry-run [--sessions ID,ID] [--json]
  terminalx worktrees delete WORKTREE [--project PROJECT] --yes [--sessions ID,ID] [--force] [--json]
  terminalx issues list --project PROJECT [--provider github|linear|jira]
      [--assigned-to-me] [--team ID] [--search TEXT] [--json]
  terminalx issues view ISSUE [--project PROJECT] [--provider github|linear|jira] [--comments] [--json]
  terminalx issues comment ISSUE --body TEXT|--body-file PATH [--project PROJECT] [--json]
  terminalx issues status ISSUE --to STATE [--reason completed|not_planned] [--project PROJECT] [--json]
  terminalx issues assign ISSUE (--to USER... | --me | --none) [--project PROJECT] [--json]
  terminalx issues label ISSUE [--add LABEL...] [--remove LABEL...] [--project PROJECT] [--json]
  terminalx issues create --project PROJECT [--provider github|linear] --title TEXT
      [--body TEXT|--body-file PATH] [--team TEAM] [--assignee USER...] [--label LABEL...]
      [--state STATE] [--priority none|urgent|high|medium|low] [--json]
  terminalx review comment --file PATH --line N[-M] --body TEXT [--json]
  terminalx review comments [--json]
  terminalx review answer NOTE --body TEXT [--json]
  terminalx pipelines start SESSION-OR-TAB [--adopt-pr] [--auto-merge|--no-auto-merge]
      [--resolve-conflicts|--no-resolve-conflicts] [--json]
  terminalx pipelines list [--project PROJECT] [--json]
  terminalx pipelines show PIPELINE [--project PROJECT] [--json]
  terminalx pipelines auto-merge PIPELINE on|off [--project PROJECT] [--json]
  terminalx pipelines resolve PIPELINE --restart [--project PROJECT] [--json]
  terminalx pipelines resolve-conflicts PIPELINE on|off [--project PROJECT] [--json]
  terminalx pipelines stop|resume|advance|review|merge|refresh PIPELINE [--project PROJECT] [--json]
  terminalx prove --check COMMAND --breaks FILE.json [--setup COMMAND] [--minutes N] [--json]
      (breaks each rule in a fresh copy of the commit and says whether the check notices)
  terminalx runs create --from PLAN.json|- [--lead SESSION] [--json]
  terminalx runs start|show|stop [RUN] [--json]
  terminalx runs list [--lead SESSION] [--all] [--json]
  terminalx runs check-failed PIECE [--run RUN] [--output FILE|-] [--reason TEXT] [--json]
  terminalx runs merge [RUN] [--skip PIECE]... [--recheck] [--json]
  terminalx runs send-back PIECE [--run RUN] [--json]
  terminalx runs take-over|finish|skip PIECE [--run RUN] [--json]
  terminalx runs widen PIECE [--own PATH]... [--run RUN] [--json]
  terminalx runs note PIECE --text TEXT|--text-file FILE|- [--run RUN] [--json]
  terminalx runs cleanup [RUN] --yes [--json]
  terminalx bots list [--json]
  terminalx bots create --role ROLE --name NAME [--json]
  terminalx bots show|pause|resume|delete BOT [--json]
  terminalx bots rename BOT --name NAME [--json]
  terminalx bots pause-all|resume-all [--json]
  terminalx bots memory add NOTE [--bot BOT] [--place PLACE] [--json]
  terminalx bots memory forget NOTE [--line N] [--bot BOT] [--place PLACE] [--json]
  terminalx bots memory list [--bot BOT] [--place PLACE] [--json]
  terminalx bots memory tidy --plan JSON [--bot BOT] [--json]
  terminalx bots suggest --title TITLE --why TEXT [--json]
  terminalx bots fix log --title TITLE --summary TEXT [--project PROJECT] [--minutes N] [--diff-file PATH] [--file PATH]... [--pr-url URL] [--bot BOT] [--json]
  terminalx bots fixes list [--state STATE] [--project PROJECT] [--all] [--json]
  terminalx bots fixes dismiss ID [--json]
  terminalx bots fixes apply ID [--pr-url URL] [--mark-applied] [--json]
  terminalx bots items list [--all] [--bot BOT] [--json]
  terminalx bots items show ITEM [--bot BOT] [--json]
  terminalx bots items add --title TITLE [--summary TEXT] [--done "TEXT | HOW"]... [--start] [--asked-by WHO] [--json]
  terminalx bots items set ITEM [--title TITLE] [--summary TEXT] [--state planned|inProgress|waiting|dropped] [--done "TEXT | HOW"]... [--link KIND:TARGET[=TITLE]]... [--snooze TIME|off] [--check-back TIME|report|off] [--json]
  terminalx bots items ask ITEM --question TEXT --answer TEXT --answer TEXT [--answer TEXT]... [--recommend N] [--json]
  terminalx bots items plan ITEM --run RUN [--note TEXT] [--minutes N] [--recommend 1|2|3] [--json]
  terminalx bots items ask-merge ITEM [--run RUN] [--note TEXT] [--json]
  terminalx bots items check ITEM LINE --met|--unmet [--how TEXT] [--json]
  terminalx bots items comment ITEM --text TEXT [--json]
  terminalx bots items done ITEM [--text NOTE] [--json]
  terminalx bots handoff --to BOT|lead --title TITLE [--scope TEXT] [--due WHEN] [--json]
  terminalx bots handoff --retry HANDOFF [--json]
  terminalx bots tell --to BOT|lead --text TEXT [--about HANDOFF [--failed]] [--json]
  terminalx bots handoffs [--all] [--bot BOT] [--json]
  terminalx bots post github --pr PR|--issue ISSUE [--repo OWNER/NAME] [--request-changes] --text TEXT [--json]
  terminalx bots post linear --issue ISSUE --text TEXT [--json]
  terminalx bots reply --text TEXT [--json]
  terminalx bots message BOT TEXT [--kind handoff|question|status] [--json]
  terminalx bots duty-off DUTY [--bot BOT] [--json]
  terminalx bots checkins add --title TITLE --prompt PROMPT --every DURATION --times N [--session SESSION] [--bot BOT] [--json]
  terminalx bots checkins list [--bot BOT] [--session SESSION] [--all] [--json]
  terminalx bots checkins run ID [--bot BOT] [--json]
  terminalx bots checkins cancel ID [--bot BOT] [--json]
  terminalx automations list [--project PROJECT] [--include-duties] [--json]
  terminalx automations show AUTOMATION [--json]
  terminalx automations runs AUTOMATION [--limit N] [--json]
  terminalx automations create [--from FILE|-] [--name TEXT] [--project PROJECT] [--agent AGENT]
      [--prompt TEXT|--prompt-file FILE|-] [--model MODEL] [--effort EFFORT] [--mode MODE]
      [--workspace newWorktree|session] [--session SESSION] [--reuse-session] [--base-ref REF]
      [--archive-on-complete] [--keep-latest-run-visible] [--disabled]
      [--preset hourly|daily|weekdays|weekly | --cron EXPR | --once RFC3339 | --schedule JSON]
      [--hour H] [--minute M] [--weekday DAY]... [--timezone TZ]
      (in --cron, days count from Sunday = 1: write names, as in "0 9 * * MON-FRI")
      [--event-trigger JSON | --issue-trigger JSON | --pr-repo OWNER/NAME [--pr-event EVENT]...]
      [--pr-base BRANCH] [--pr-author USER] [--pr-label LABEL]... [--pr-draft true|false] [--pr-from-forks]
      [--poll-interval MINUTES] [--max-runs-per-tick N] [--max-runs-per-day N]
      [--precheck COMMAND [--precheck-timeout SECONDS]] [--run-timeout MINUTES] [--missed-run-grace MINUTES] [--json]
  terminalx automations update AUTOMATION [--from FILE|-] [--name TEXT] [--prompt TEXT|--prompt-file FILE|-]
      [--enabled|--disabled] [--schedule JSON] [--event-trigger JSON] [--issue-trigger JSON] [--json]
  terminalx automations enable|disable|run|delete AUTOMATION [--json]
  terminalx vm inventory|status|start|stop [--json]
  terminalx vm tools [TOOL] [--target JSON] [--json]
  terminalx vm call TOOL [ARGUMENTS_JSON] [--target JSON] [--json]
  terminalx vm screenshot [--out PATH] [--target JSON] [--json]
  terminalx vm recipe doctor RECIPE_ID [--repo-path PATH] [--provision] [--json]
  terminalx vm recipe scaffold exe.dev [--repo-path PATH] [--name ID] [--json]
  terminalx mcp --full [--read-only]
  terminalx mcp http [--host IP] [--port PORT] [--read-only] [--token-env VAR] [--allow-remote]
  terminalx mcp config [--http] [--host IP] [--port PORT] [--read-only]
  terminalx skills get terminalx-cli|computer-use|local-vm|terminalx-orchestrator|terminalx-per-workspace-env [--full] [--json]

Computer use (desktop apps on macOS, Linux and Windows):
COMPUTER_HELP
BROWSER_HELP
SIMULATOR_HELP

Use `terminalx skills get terminalx-cli` for the complete guide and
`terminalx skills get computer-use` for desktop automation, and
`terminalx skills get local-vm` for the Linux desktop VM, and
`terminalx skills get terminalx-orchestrator` before splitting a task across workers, and
`terminalx skills get terminalx-per-workspace-env` for per-workspace `terminalx.yaml` environment recipes."#;

/// The help text with the computer and browser verbs spliced in from their
/// own modules.
fn help_text() -> String {
    HELP.replace("COMPUTER_HELP", crate::computer::cli::HELP)
        .replace("BROWSER_HELP", crate::browser::cli::HELP)
        .replace("SIMULATOR_HELP", crate::simulator::cli::HELP)
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Action {
    #[cfg(all(feature = "desktop", unix))]
    SshProxy { organization: String, workspace: String, scope: String },

    Rpc {
        command: String,
        params: Value,
        timeout: Duration,
    },
    Guide {
        name: &'static str,
        guide: &'static str,
    },
    /// Runs here, with or without the app.
    Prove(crate::prove::Asked),
    /// Inspects repository setup status as Markdown or JSON.
    SetupStatus {
        project: Option<String>,
        markdown: bool,
    },
    VmRecipeDoctor {
        recipe_id: String,
        repo_path: Option<String>,
        provision: bool,
    },
    VmRecipeScaffold {
        provider: String,
        repo_path: Option<String>,
        name: Option<String>,
    },
    Help,
    Version,
}

#[derive(Debug, Clone, PartialEq)]
struct Parsed {
    json: bool,
    action: Action,
}

/// Returns an exit code when this invocation is the CLI, otherwise lets the
/// desktop app continue into Tauri.
pub fn run_cli() -> Option<i32> {
    #[cfg(unix)]
    if let Some(code) = crate::local_vm::attachment::run_stdio_cli() { return Some(code); }
    #[cfg(unix)]
    if let Some(code) = crate::container_vm::run_stdio_cli() { return Some(code); }
    let all: Vec<String> = std::env::args().collect();
    let invoked = all
        .first()
        .and_then(|arg| Path::new(arg).file_stem())
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    let offset = if matches!(invoked, "terminalx" | "tnx") {
        1
    } else if all
        .get(1)
        .is_some_and(|arg| matches!(arg.as_str(), "terminalx" | "tnx"))
    {
        2
    } else {
        return None;
    };
    Some(run(&all[offset..], &mut Output { stdout: &mut io::stdout().lock(), stderr: &mut io::stderr().lock() }))
}

/// Where a CLI run writes: standard output and error, or stand-ins in tests.
///
/// Nothing here prints with `println!`: it panics when a write fails, and the
/// release profile's `panic = "abort"` turned `terminalx --help | head -1`
/// into SIGABRT and a macOS crash report for TerminalX (PRO-108).
struct Output<'a> {
    stdout: &'a mut dyn Write,
    stderr: &'a mut dyn Write,
}

/// Writes `text` as one line and flushes it, so a failed write is seen here
/// rather than when the process exits.
fn emit(to: &mut dyn Write, text: &str) -> io::Result<()> {
    writeln!(to, "{text}")?;
    to.flush()
}

/// The exit status once the command's output is written. A reader that
/// stopped early (`| head`, a pager quit) closed the pipe: that ends the
/// output, not the command, so the status stays the command's own, as with
/// git or rg. The command has run by then (an RPC was carried out in the
/// app); only its output is lost. Any other failed write is an error.
fn exit_status(status: i32, written: io::Result<()>, stderr: &mut dyn Write) -> i32 {
    match written {
        Ok(()) => status,
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => status,
        Err(error) => {
            let _ = emit(stderr, &format!("terminalx: could not write the output: {error}"));
            if status == 0 { 1 } else { status }
        }
    }
}

fn run(args: &[String], out: &mut Output) -> i32 {
    let (status, written) = execute(args, out);
    exit_status(status, written, out.stderr)
}

/// Runs the command and writes its output: the exit status, and whether the
/// output got written.
fn execute(args: &[String], out: &mut Output) -> (i32, io::Result<()>) {
    let wants_json = args.iter().any(|arg| arg == "--json");
    let parsed = match parse(args) {
        Ok(parsed) => parsed,
        Err(error) => return (2, print_error(out, error, wants_json)),
    };
    match parsed.action {
        #[cfg(all(feature = "desktop", unix))]
        Action::SshProxy { organization, workspace, scope } => match crate::ssh_proxy::run(&organization, &workspace, &scope, out.stdout) {
            Ok(()) => (0, Ok(())),
            Err(error) => (1, emit(out.stderr, &format!("terminalx ssh-proxy: {error}"))),
        },
        Action::Help => {
            let help = help_text();
            let written = if parsed.json {
                print_response(
                    out,
                    &ControlResponse::success("local", json!({"help": help})),
                    true,
                )
            } else {
                emit(out.stdout, &help)
            };
            (0, written)
        }
        Action::Version => {
            let written = if parsed.json {
                print_response(
                    out,
                    &ControlResponse::success(
                        "local",
                        json!({"version": env!("CARGO_PKG_VERSION")}),
                    ),
                    true,
                )
            } else {
                emit(out.stdout, env!("CARGO_PKG_VERSION"))
            };
            (0, written)
        }
        Action::Guide { name, guide } => {
            let written = if parsed.json {
                print_response(
                    out,
                    &ControlResponse::success(
                        "local",
                        json!({"name": name, "version": env!("CARGO_PKG_VERSION"), "guide": guide}),
                    ),
                    true,
                )
            } else {
                // The guide ends in its own newline, which `emit` supplies.
                emit(out.stdout, guide.strip_suffix('\n').unwrap_or(guide))
            };
            (0, written)
        }
        Action::Prove(asked) => prove(out, parsed.json, asked),
        Action::SetupStatus { project, markdown } => setup_status(out, parsed.json, markdown, project),
        Action::VmRecipeDoctor {
            recipe_id,
            repo_path,
            provision,
        } => {
            let resolved_repo = match repo_path {
                Some(path) => std::path::PathBuf::from(path),
                None => match std::env::current_dir() {
                    Ok(cwd) => cwd,
                    Err(err) => {
                        return (
                            1,
                            print_error(
                                out,
                                ControlError::invalid(format!("Could not determine current directory: {err}")),
                                parsed.json,
                            ),
                        );
                    }
                },
            };
            let report = crate::environment_recipes::doctor(&resolved_repo, &recipe_id, provision);
            let status = if report.ok { 0 } else { 1 };
            let written = if parsed.json {
                let payload = serde_json::to_value(&report).unwrap_or_else(|_| json!({"ok": report.ok}));
                print_response(out, &ControlResponse::success("local", payload), true)
            } else {
                emit(out.stdout, &crate::environment_recipes::format_doctor_report(&report))
            };
            (status, written)
        }
        Action::VmRecipeScaffold {
            provider,
            repo_path,
            name,
        } => {
            let resolved_repo = match repo_path {
                Some(path) => std::path::PathBuf::from(path),
                None => match std::env::current_dir() {
                    Ok(cwd) => cwd,
                    Err(err) => {
                        return (
                            1,
                            print_error(
                                out,
                                ControlError::invalid(format!("Could not determine current directory: {err}")),
                                parsed.json,
                            ),
                        );
                    }
                },
            };
            let recipe_name = name
                .as_deref()
                .unwrap_or(crate::environment_recipes::DEFAULT_EXE_DEV_RECIPE_ID);
            let result = if provider.eq_ignore_ascii_case(crate::environment_recipes::PROVIDER_EXE_DEV) {
                crate::environment_recipes::scaffold_exe_dev_recipe(&resolved_repo, recipe_name)
            } else {
                Err(format!(
                    "Unsupported recipe scaffold provider '{provider}'. Supported providers: exe.dev."
                ))
            };
            match result {
                Ok(scaffold) => {
                    let written = if parsed.json {
                        let payload = serde_json::to_value(&scaffold).unwrap_or(Value::Null);
                        print_response(out, &ControlResponse::success("local", payload), true)
                    } else {
                        emit(
                            out.stdout,
                            &crate::environment_recipes::format_scaffold_result(&scaffold),
                        )
                    };
                    (0, written)
                }
                Err(err) => (1, print_error(out, ControlError::invalid(err), parsed.json)),
            }
        }
        Action::Rpc {
            command,
            params,
            timeout,
        } => match if command == "cloud.wait" || command == "machine.wait" { chunked_wait(&command, &params, timeout, &mut |command, params, timeout| control::call(command, params, timeout)) } else { control::call(&command, params.clone(), timeout) } {
            Ok(response) => {
                let ok = response.ok;
                let readable = (!parsed.json && ok)
                    .then(|| {
                        response.result.as_ref().and_then(|result| {
                            crate::computer::cli::format_result(&command, &params, result)
                                .or_else(|| crate::browser::cli::format(&command, result))
                                .or_else(|| crate::simulator::cli::format(&command, result))
                        })
                    })
                    .flatten();
                let written = match readable {
                    Some(text) => emit(out.stdout, &text),
                    None => print_response(out, &response, parsed.json),
                };
                (if ok { 0 } else { 1 }, written)
            }
            Err(error) => (1, print_error(out, error, parsed.json)),
        },
    }
}

fn prove(out: &mut Output, json_output: bool, asked: crate::prove::Asked) -> (i32, io::Result<()>) {
    // Told as it goes: a run of the check for every rule takes a while.
    let proof = crate::prove::asked(asked, |step| {
        let _ = emit(out.stderr, step);
    });
    let code = crate::prove::exit_code(&proof);
    let written = match proof {
        Err(error) => print_error(out, invalid(format!("{error:#}")), json_output),
        Ok(proof) if json_output => print_response(out, &ControlResponse::success("local", json!(proof)), true),
        Ok(proof) => emit(out.stdout, &proof.text()),
    };
    (code, written)
}

fn setup_status(
    out: &mut Output,
    json_output: bool,
    markdown: bool,
    project: Option<String>,
) -> (i32, io::Result<()>) {
    let want_md = markdown || !json_output;
    let project_param = project.as_ref().map(|raw| {
        let candidate = Path::new(raw);
        if candidate.is_dir() {
            std::path::absolute(candidate)
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| raw.clone())
        } else {
            raw.clone()
        }
    });
    let format = if want_md { "md" } else { "json" };
    if let Ok(response) = control::call(
        "setup.status",
        json!({"project": project_param, "format": format}),
        Duration::from_secs(30),
    ) {
        if response.ok {
            let written = if json_output {
                print_response(out, &response, true)
            } else if let Some(md) = response
                .result
                .as_ref()
                .and_then(|value| value.get("markdown"))
                .and_then(Value::as_str)
            {
                emit(out.stdout, md.strip_suffix('\n').unwrap_or(md))
            } else {
                print_response(out, &response, false)
            };
            return (0, written);
        }
        return (1, print_response(out, &response, json_output));
    }

    // Standalone fallback when the desktop app is not running.
    let dir = match project {
        Some(raw) => match std::path::absolute(&raw) {
            Ok(abs) => abs,
            Err(error) => {
                return (
                    1,
                    print_error(out, invalid(format!("Cannot resolve {raw}: {error}")), json_output),
                );
            }
        },
        None => match std::env::current_dir() {
            Ok(cwd) => cwd,
            Err(error) => {
                return (
                    1,
                    print_error(out, ControlError::invalid(format!("Could not determine current directory: {error}")), json_output),
                );
            }
        },
    };
    if !dir.is_dir() {
        return (
            1,
            print_error(
                out,
                ControlError::not_found(format!("No project directory found at {}.", dir.display())),
                json_output,
            ),
        );
    }
    let report = crate::repo_setup::inspect(&dir);
    let written = if json_output {
        let payload = serde_json::to_value(&report).unwrap_or(Value::Null);
        print_response(out, &ControlResponse::success("local", payload), true)
    } else {
        let md = crate::repo_setup::format_markdown(&report);
        emit(out.stdout, md.strip_suffix('\n').unwrap_or(&md))
    };
    (0, written)
}

/// `wait` on several local sessions or tabs: one call the runtime answers
/// when any (the default) or all of them have settled.
fn wait_many(first: String, tokens: &mut Tokens, all: bool, tab: &Option<String>, seconds: u64) -> Result<Action, ControlError> {
    let targets: Vec<String> = std::iter::once(first).chain(std::iter::from_fn(|| tokens.take_front())).collect();
    if let Some(flag) = targets.iter().find(|target| target.starts_with("--")) {
        return Err(invalid(format!("Unexpected argument {flag}.")));
    }
    if targets.iter().any(|target| is_cloud_key(target)) {
        return Err(invalid("Waiting on several sessions takes local sessions. Wait on a cloud session by itself."));
    }
    if targets.iter().any(|target| is_machine_key(target)) {
        return Err(invalid("Waiting on several sessions takes local sessions. Wait on a machine session by itself."));
    }
    local_only(tab, "--tab")?;
    Ok(Action::Rpc {
        command: "wait".into(),
        params: json!({"targets": targets, "mode": if all { "all" } else { "any" }, "timeoutSeconds": seconds}),
        timeout: Duration::from_secs(seconds.saturating_add(10).max(30)),
    })
}

/// `wait` on named targets: one session or tab, a cloud session, or several.
fn wait_named(tokens: &mut Tokens, (any, all): (bool, bool), tab: &Option<String>, seconds: u64) -> Result<Action, ControlError> {
    let target = tokens.required_front("session or tab")?;
    // Several targets, or one with --any or --all, get the answer that lists each (PRO-271).
    if any || all || !tokens.values.is_empty() {
        wait_many(target, tokens, all, tab, seconds)
    } else if is_cloud_key(&target) {
        // Asked in short calls until the timeout (see `chunked_wait`), so nothing outlives this process in the app.
        Ok(Action::Rpc {
            command: "cloud.wait".into(),
            params: json!({"target": target, "timeoutSeconds": seconds, "tab": tab}),
            timeout: CLOUD_TIMEOUT,
        })
    } else {
        local_only(tab, "--tab")?;
        Ok(Action::Rpc {
            command: "wait".into(),
            params: json!({"target": target, "timeoutSeconds": seconds}),
            timeout: Duration::from_secs(seconds.saturating_add(10).max(30)),
        })
    }
}

/// `wait` on a cloud or machine session (`command`): the app waits at most
/// [`crate::cloud_control::WAIT_CHUNK_SECONDS`] per call, so the wait is asked
/// for again until the tab settles or the caller's timeout passes. When this
/// process is interrupted, at most one short wait is left behind in the app.
fn chunked_wait(
    command: &str,
    params: &Value,
    timeout: Duration,
    call: &mut dyn FnMut(&str, Value, Duration) -> Result<ControlResponse, ControlError>,
) -> Result<ControlResponse, ControlError> {
    let mut left = params.get("timeoutSeconds").and_then(Value::as_u64).unwrap_or(600);
    loop {
        let chunk = left.min(crate::cloud_control::WAIT_CHUNK_SECONDS);
        let mut asked = params.clone();
        asked["timeoutSeconds"] = json!(chunk);
        let response = call(command, asked, timeout)?;
        left -= chunk;
        let timed_out = response.ok && response.result.as_ref().and_then(|result| result.get("reason")).and_then(Value::as_str) == Some("timeout");
        if !timed_out || left == 0 {
            return Ok(response);
        }
    }
}

fn print_response(out: &mut Output, response: &ControlResponse, json_output: bool) -> io::Result<()> {
    if json_output {
        emit(
            out.stdout,
            &serde_json::to_string_pretty(response).unwrap_or_else(|_| "{\"ok\":false}".into()),
        )
    } else if response.ok {
        let result = response.result.as_ref().unwrap_or(&Value::Null);
        match result {
            Value::String(text) => emit(out.stdout, text),
            _ => emit(
                out.stdout,
                &serde_json::to_string_pretty(result).unwrap_or_else(|_| "null".into()),
            ),
        }
    } else if let Some(error) = &response.error {
        emit(out.stderr, &format!("{}: {}", error.code, error.message))?;
        match &error.recovery {
            Some(recovery) => emit(out.stderr, &format!("Recovery: {recovery}")),
            None => Ok(()),
        }
    } else {
        Ok(())
    }
}

fn print_error(out: &mut Output, error: ControlError, json_output: bool) -> io::Result<()> {
    print_response(out, &ControlResponse::failure("local", error), json_output)
}

fn parse(args: &[String]) -> Result<Parsed, ControlError> {
    parse_with_stdin(args, &mut crate::computer::cli::read_stdin_payload)
}

/// `stdin` is only consulted for `--text-stdin` / `--value-stdin`, so the
/// parser can be tested without a real standard input.
fn parse_with_stdin(
    args: &[String],
    stdin: &mut dyn FnMut() -> Result<String, ControlError>,
) -> Result<Parsed, ControlError> {
    let mut tokens = Tokens::new(args);
    let json = tokens.flag("--json")?;
    if tokens.flag("--help")? || tokens.flag("-h")? {
        tokens.finish()?;
        return Ok(Parsed {
            json,
            action: Action::Help,
        });
    }
    if tokens.flag("--version")? || tokens.flag("-V")? {
        tokens.finish()?;
        return Ok(Parsed {
            json,
            action: Action::Version,
        });
    }
    let group = match tokens.take_front() {
        Some(group) => group,
        None => {
            return Ok(Parsed {
                json,
                action: Action::Help,
            })
        }
    };
    // `--machine NAME` (PRO-356): the command runs on that paired machine,
    // carried by the app over its connection to it.
    let machine = if MACHINE_GROUPS.contains(&group.as_str()) && !(group == "wait" && crate::browser::cli::is_browser_wait(&tokens.values)) {
        match tokens.option("--machine")? {
            Some(machine) if machine.trim().is_empty() => return Err(invalid("--machine needs a machine's name or id.")),
            machine => machine,
        }
    } else {
        None
    };
    let action = match group.as_str() {
        "status" => rpc("status", json!({}), &mut tokens),
        "machines" => parse_machines(&mut tokens),
        "projects" => match tokens.required_front("projects command")?.as_str() {
            "list" if machine.is_some() => {
                if tokens.flag("--cloud")? || tokens.option("--org")?.is_some() {
                    return Err(invalid("--machine lists a machine's projects; it cannot be combined with --cloud or --org."));
                }
                machine_rpc("projects.list", &machine, None, json!({}), &mut tokens)
            }
            "add" | "remove" if machine.is_some() => Err(invalid("projects add and remove work on this computer's projects; --machine applies to projects list.")),
            "list" => {
                let org = tokens.option("--org")?;
                if tokens.flag("--cloud")? || org.is_some() {
                    cloud_rpc("projects.list", json!({"org": org}), &mut tokens)
                } else {
                    rpc("projects.list", json!({}), &mut tokens)
                }
            }
            "add" => {
                let folder = tokens.required_front("folder")?;
                // The runtime has a working directory of its own: a relative
                // path means this shell's folder, so it is resolved here.
                let path = std::path::absolute(&folder)
                    .map_err(|error| invalid(format!("Cannot resolve {folder}: {error}")))?;
                rpc("projects.add", json!({"path": path, "refuseExisting": true}), &mut tokens)
            }
            "remove" => {
                let project = tokens.required_front("project")?;
                rpc("projects.remove", json!({"project": project}), &mut tokens)
            }
            other => Err(invalid(format!("Unknown projects command {other}. Use list, add or remove."))),
        },
        "config" => {
            expect_word(&mut tokens, "show", "config")?;
            let project = tokens.option("--project")?;
            rpc("config.show", json!({"project": project}), &mut tokens)
        }
        "setup" => {
            expect_word(&mut tokens, "status", "setup")?;
            let project = tokens.option("--project")?;
            let markdown = tokens.flag("--md")?;
            if markdown && json {
                return Err(invalid("Choose --md or --json, not both."));
            }
            tokens.finish()?;
            Ok(Action::SetupStatus { project, markdown })
        }
        #[cfg(all(feature = "desktop", unix))]
        "ssh-proxy" => {
            if json { return Err(invalid("ssh-proxy carries raw bytes; --json is not supported")); }
            let organization = tokens.option("--organization")?.ok_or_else(|| invalid("--organization is required"))?;
            let workspace = tokens.option("--workspace")?.ok_or_else(|| invalid("--workspace is required"))?;
            let scope = tokens.option("--scope")?.ok_or_else(|| invalid("--scope is required"))?;
            tokens.finish()?;
            Ok(Action::SshProxy { organization, workspace, scope })
        }
        "cloud" => parse_cloud(&mut tokens),
        "artifact" | "artifacts" => parse_artifact(&mut tokens),
        "sessions" => parse_sessions(&mut tokens, &machine),
        "floating" => {
            let action = tokens.required_front("floating command")?;
            if !matches!(action.as_str(), "show" | "hide" | "toggle") {
                return Err(invalid(format!("Unknown floating command {action}. Use show, hide or toggle.")));
            }
            let session = tokens.option("--session")?;
            rpc(&format!("floating.{action}"), json!({"session": session}), &mut tokens)
        }
        "share" => parse_share(&mut tokens),
        "tabs" => {
            expect_word(&mut tokens, "list", "tabs")?;
            let session = tokens.required_front("session")?;
            if machine.is_some() || is_machine_key(&session) {
                machine_rpc("tabs.list", &machine, Some(&session), json!({"session": session}), &mut tokens)
            } else {
                rpc("tabs.list", json!({"session": session}), &mut tokens)
            }
        }
        "send" => {
            let tab = tokens.option("--tab")?;
            let idempotency_key = tokens.option("--idempotency-key")?;
            let target = tokens.required_front("session or tab")?;
            let text = tokens.required_front("text")?;
            if machine.is_some() || is_machine_key(&target) {
                machine_rpc("send", &machine, Some(&target), json!({"target": target, "text": text, "tab": tab, "idempotencyKey": idempotency_key}), &mut tokens)
            } else if is_cloud_key(&target) {
                cloud_rpc("send", json!({"target": target, "text": text, "tab": tab, "idempotencyKey": idempotency_key}), &mut tokens)
            } else {
                local_only(&tab, "--tab")?;
                local_only(&idempotency_key, "--idempotency-key")?;
                rpc("send", json!({"target": target, "text": text}), &mut tokens)
            }
        }
        "read" => {
            let since = tokens.option_u64("--since")?;
            let tail = tokens.option_u64("--tail")?;
            let tab = tokens.option("--tab")?;
            let target = tokens.required_front("session or tab")?;
            if machine.is_some() || is_machine_key(&target) {
                machine_rpc("read", &machine, Some(&target), json!({"target": target, "since": since, "tail": tail, "tab": tab}), &mut tokens)
            } else if is_cloud_key(&target) {
                cloud_rpc("read", json!({"target": target, "since": since, "tail": tail, "tab": tab}), &mut tokens)
            } else {
                local_only(&tab, "--tab")?;
                rpc(
                    "read",
                    json!({"target": target, "since": since, "tail": tail}),
                    &mut tokens,
                )
            }
        }
        "wait" if crate::browser::cli::is_browser_wait(&tokens.values) => {
            crate::browser::cli::parse("wait", &mut tokens).expect("wait is a browser verb")
        }
        "wait" => {
            let seconds = tokens.option_u64("--timeout")?.unwrap_or(600);
            let tab = tokens.option("--tab")?;
            let (any, all) = (tokens.flag("--any")?, tokens.flag("--all")?);
            if any && all {
                return Err(invalid("Pass --any or --all, not both."));
            }
            if machine.is_some() || tokens.values.first().is_some_and(|target| is_machine_key(target)) {
                return Ok(Parsed { json, action: machine_wait(&mut tokens, &machine, (any, all), &tab, seconds)? });
            }
            // Every session a lead started, found once when the call begins (PRO-328).
            if let Some(lead) = children_of(&mut tokens)? {
                if let Some(extra) = tokens.take_front() {
                    return Err(invalid(format!("--children-of waits on the sessions that session started; it cannot be combined with a named target ({extra}).")));
                }
                local_only(&tab, "--tab")?;
                Ok(Action::Rpc {
                    command: "wait".into(),
                    params: json!({"childrenOf": lead, "mode": if all { "all" } else { "any" }, "timeoutSeconds": seconds}),
                    timeout: Duration::from_secs(seconds.saturating_add(10).max(30)),
                })
            } else {
                wait_named(&mut tokens, (any, all), &tab, seconds)
            }
        }
        "permissions" => parse_permissions(&mut tokens, &machine),
        "worktrees" => parse_worktrees(&mut tokens, &machine),
        "issues" => parse_issues(&mut tokens, stdin),
        "review" => parse_review(&mut tokens),
        "pipelines" => parse_pipelines(&mut tokens),
        "runs" => parse_runs(&mut tokens, stdin),
        "bots" => parse_bots(&mut tokens),
        "automations" => parse_automations(&mut tokens, stdin),
        "computer" => crate::computer::cli::parse(&mut tokens, stdin),
        "vm" => {
            let action = tokens.required_front("vm action (status, start, stop, tools, call, screenshot or recipe)")?;
            if action == "recipe" {
                let sub = tokens.required_front("vm recipe action (doctor or scaffold)")?;
                match sub.as_str() {
                    "doctor" => {
                        let recipe_id = tokens.required_front("recipe id")?;
                        let repo_path = tokens.option("--repo-path")?;
                        let provision = tokens.flag("--provision")?;
                        tokens.finish()?;
                        Ok(Action::VmRecipeDoctor {
                            recipe_id,
                            repo_path,
                            provision,
                        })
                    }
                    "scaffold" => {
                        let provider = tokens.required_front("provider (exe.dev)")?;
                        if !provider.eq_ignore_ascii_case(crate::environment_recipes::PROVIDER_EXE_DEV) {
                            return Err(invalid(format!(
                                "Unsupported vm recipe scaffold provider {provider}. Use exe.dev."
                            )));
                        }
                        let repo_path = tokens.option("--repo-path")?;
                        let name = tokens.option("--name")?;
                        tokens.finish()?;
                        Ok(Action::VmRecipeScaffold {
                            provider,
                            repo_path,
                            name,
                        })
                    }
                    other => Err(invalid(format!("Unknown vm recipe action {other}."))),
                }
            } else {
                let target = tokens.option("--target")?.map(|raw| serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| invalid("--target must be a JSON computer identity"))).transpose()?;
                let mut params = match action.as_str() {
                    "inventory" | "status" | "start" | "stop" => json!({}),
                    "call" => {
                        let tool = tokens.required_front("tool name")?;
                        let arguments = tokens.take_front().unwrap_or_else(|| "{}".into());
                        json!({"tool": tool, "arguments": arguments})
                    }
                    "tools" => json!({"tool": tokens.take_front()}),
                    "screenshot" => json!({"out": tokens.option("--out")?}),
                    other => return Err(invalid(format!("Unknown vm action {other}."))),
                };
                if let Some(target) = target { params["target"] = target; }
                tokens.finish()?;
                // The first start downloads the desktop image.
                let timeout = Duration::from_secs(if action == "start" { 25 * 60 } else { 150 });
                Ok(Action::Rpc { command: format!("vm.{action}"), params, timeout })
            }
        }
        "prove" => crate::prove::parse(&std::mem::take(&mut tokens.values)).map(Action::Prove).map_err(|error| invalid(format!("{error:#}"))),
        "skills" => {
            expect_word(&mut tokens, "get", "skills")?;
            let name = tokens.required_front("skill name")?;
            let Some((name, guide, _)) = SKILLS.iter().find(|(known, _, _)| *known == name) else {
                return Err(ControlError::new(
                    "not_found",
                    format!("This binary does not embed a guide named {name}."),
                    Some("Use terminalx-cli, computer-use, local-vm, terminalx-orchestrator or terminalx-per-workspace-env exactly.".into()),
                ));
            };
            let _full = tokens.flag("--full")?;
            tokens.finish()?;
            Ok(Action::Guide { name, guide })
        }
        "simulator" => crate::simulator::cli::parse(&mut tokens),
        other => match crate::browser::cli::parse(other, &mut tokens) {
            Some(action) => action,
            None => Err(invalid(format!("Unknown command group {other}."))),
        },
    }?;
    Ok(Parsed { json, action })
}

fn parse_share(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let action = tokens.required_front("share action")?;
    let session = tokens.required_front("session")?;
    let mut params = json!({ "sessionId": session });
    match action.as_str() {
        "create" => {
            // A new link is read only and admits each person once the host
            // approves them, as the Share dialog's are (PRO-162). Driving the
            // session and joining unasked are each turned on by name.
            let (can_drive, read_only) = (tokens.flag("--can-drive")?, tokens.flag("--read-only")?);
            if can_drive && read_only {
                return Err(invalid("Choose --can-drive or --read-only, not both."));
            }
            let (skip_approval, approve) = (tokens.flag("--no-approve")?, tokens.flag("--approve")?);
            if skip_approval && approve {
                return Err(invalid("Choose --approve or --no-approve, not both."));
            }
            let role = if can_drive { "driver" } else { "viewer" };
            let people = tokens.option("--people")?;
            let lifetime = tokens.option_u64("--expires-in")?.unwrap_or(3600);
            params["directOnly"] = json!(tokens.flag("--local-only")?);
            params["settings"] = json!({
                "audience": if people.is_some() { "people" } else { "anyone" }, "role": role,
                "people": people.map(|list| list.split(',').map(|email| json!({ "email": email, "role": role })).collect::<Vec<_>>()).unwrap_or_default(),
                "expiresAt": chrono::Utc::now().timestamp_millis().saturating_add(i64::try_from(lifetime.saturating_mul(1000)).unwrap_or(i64::MAX)),
                "approveEachPerson": !skip_approval, "canApprove": tokens.flag("--can-approve")?,
                "maximumPeople": tokens.option_u64("--max-people")?.unwrap_or(8), "singleUse": tokens.flag("--single-use")?
            });
        }
        "list" | "stop" => (),
        "edit" | "revoke" => {
            params["linkId"] = json!(tokens.required_front("link id")?);
            if action == "edit" {
                params["settings"] = serde_json::from_str(&tokens.option("--settings")?.ok_or_else(|| invalid("--settings JSON is required"))?).map_err(|_| invalid("Invalid settings JSON"))?;
            } else { params["removeGuests"] = json!(!tokens.flag("--keep-guests")?); }
        }
        _ => return Err(invalid("Unknown share action")),
    }
    rpc(&format!("share.{action}"), params, tokens)
}

fn parse_sessions(tokens: &mut Tokens, machine: &Option<String>) -> Result<Action, ControlError> {
    let command = tokens.required_front("sessions command")?;
    if machine.is_some() && !matches!(command.as_str(), "list" | "create" | "rename" | "archive" | "unarchive") {
        return Err(invalid(format!("sessions {command} works on this computer's sessions; --machine applies to sessions list, create, rename, archive and unarchive.")));
    }
    match command.as_str() {
        "list" => {
            let project = tokens.option("--project")?;
            let org = tokens.option("--org")?;
            let cloud = tokens.flag("--cloud")?;
            let quick = tokens.flag("--quick")?;
            let archived = tokens.flag("--archived")?;
            let worktree = tokens.option("--worktree")?;
            let all_machines = tokens.flag("--all-machines")?;
            if machine.is_some() || all_machines {
                let local_only_options = cloud || org.is_some() || quick || worktree.is_some() || tokens.peek_option("--children-of").is_some();
                if machine.is_some() && all_machines {
                    return Err(invalid("--machine lists one machine's sessions and --all-machines every computer's; pass one."));
                }
                if local_only_options {
                    return Err(invalid("--machine and --all-machines cannot be combined with --cloud, --org, --quick, --worktree or --children-of."));
                }
                if all_machines {
                    if project.is_some() {
                        return Err(invalid("--all-machines lists every project's sessions on every computer; name one machine's project with --machine MACHINE --project PROJECT."));
                    }
                    return rpc("sessions.list", json!({"project": null, "quick": false, "archived": archived, "worktree": null, "allMachines": true}), tokens);
                }
                return machine_rpc("sessions.list", machine, project.as_deref(), json!({"project": project, "archived": archived}), tokens);
            }
            let in_cloud = cloud || org.is_some() || project.as_deref().is_some_and(is_cloud_key);
            // The sessions a lead started (PRO-270), wherever they are.
            if let Some(lead) = children_of(tokens)? {
                if in_cloud || project.is_some() || quick || archived || worktree.is_some() {
                    return Err(invalid("--children-of lists every session that session started, in any project or worktree, quick chats and archived ones included; it cannot be combined with --project, --worktree, --quick, --archived, --cloud or --org."));
                }
                return rpc("sessions.children", json!({"childrenOf": lead}), tokens);
            }
            if quick && (in_cloud || project.is_some()) {
                return Err(invalid("--quick lists the chats that have no project; it cannot be combined with --project, --cloud or --org."));
            }
            if archived && in_cloud {
                return Err(invalid("--archived lists this computer's archived sessions; it cannot be combined with --cloud, --org or a cloud project."));
            }
            if worktree.is_some() && (in_cloud || quick || archived) {
                return Err(invalid("--worktree lists every session in a local worktree, quick chats and archived ones included; it cannot be combined with --quick, --archived, --cloud or --org."));
            }
            if in_cloud {
                cloud_rpc("sessions.list", json!({"project": project, "org": org}), tokens)
            } else {
                rpc("sessions.list", json!({"project": project, "quick": quick, "archived": archived, "worktree": worktree}), tokens)
            }
        }
        // Several at once, all or none: the sidebar's bulk bar, from a shell (#718).
        command @ ("archive" | "unarchive") => {
            let mut sessions = Vec::new();
            while let Some(session) = tokens.take_front() {
                if session.starts_with("--") {
                    return Err(invalid(format!("Unknown option {session} for sessions {command}.")));
                }
                sessions.push(session);
            }
            if sessions.is_empty() {
                return Err(invalid(format!("Missing session: name one or more to {command}.")));
            }
            let keyed = sessions.iter().filter(|session| is_machine_key(session)).count();
            if machine.is_some() || keyed > 0 {
                if machine.is_none() && keyed < sessions.len() {
                    return Err(invalid(format!("sessions {command} takes this computer's sessions or one machine's, not both at once.")));
                }
                let first = sessions[0].clone();
                return machine_rpc("sessions.archive", machine, Some(&first), json!({"sessions": sessions, "archived": command == "archive"}), tokens);
            }
            rpc(&format!("sessions.{command}"), json!({"sessions": sessions}), tokens)
        }
        command @ ("pin" | "unpin") => {
            let session = tokens.required_front("session")?;
            rpc(&format!("sessions.{command}"), json!({"session": session}), tokens)
        }
        "show" => {
            let session = tokens.required_front("session")?;
            rpc("sessions.show", json!({"session": session}), tokens)
        }
        // What a worker's last turn reported (`worker_report`), parsed.
        "report" => {
            // Every worker a lead started (PRO-270), one row each.
            if let Some(lead) = children_of(tokens)? {
                return rpc("sessions.report", json!({"childrenOf": lead}), tokens);
            }
            let session = tokens.required_front("session or tab")?;
            if is_cloud_key(&session) {
                return Err(invalid("sessions report reads a session on this computer; read a cloud session's transcript with `terminalx read`."));
            }
            rpc("sessions.report", json!({"session": session}), tokens)
        }
        // Tokens and estimated cost per tab and model (PRO-273); with
        // --children-of, the lead and each worker it started, and their total.
        "usage" => {
            if let Some(lead) = children_of(tokens)? {
                if let Some(extra) = tokens.take_front() {
                    return Err(invalid(format!("--children-of reads the usage of that session and the sessions it started; it cannot be combined with a named session ({extra}).")));
                }
                return rpc("sessions.usage", json!({"childrenOf": lead}), tokens);
            }
            let session = tokens.required_front("session")?;
            if is_cloud_key(&session) {
                return Err(invalid("sessions usage reads a session on this computer."));
            }
            rpc("sessions.usage", json!({"session": session}), tokens)
        }
        // Every running agent of the sessions a lead started (PRO-270).
        "stop" => {
            let lead = children_of(tokens)?.ok_or_else(|| invalid("sessions stop needs --children-of SESSION: it stops the running agents of the sessions that session started."))?;
            rpc("sessions.stop", json!({"childrenOf": lead}), tokens)
        }
        "create" if machine.is_some() || tokens.peek_option("--project").is_some_and(|project| is_machine_key(&project)) => parse_machine_session_create(tokens, machine),
        "create" if tokens.peek_option("--project").is_some_and(|project| is_cloud_key(&project)) => parse_cloud_session_create(tokens),
        "rename" => {
            let title = tokens.required_option("--title")?;
            let session = tokens.required_front("session")?;
            if machine.is_some() || is_machine_key(&session) {
                return machine_rpc("sessions.rename", machine, Some(&session), json!({"session": session, "title": title}), tokens);
            }
            rpc("sessions.rename", json!({"session": session, "title": title}), tokens)
        }
        "status" => {
            let status = tokens.required_option("--status")?;
            serde_json::from_value::<crate::store::index::ManualStatus>(json!(status))
                .map_err(|_| invalid("Status must be backlog, in_progress, in_review, done or canceled."))?;
            let session = tokens.required_front("session")?;
            rpc("sessions.status", json!({"session": session, "status": status}), tokens)
        }
        // A quick chat: no project, a scratch directory of its own.
        "create" if tokens.peek_flag("--quick") => {
            let _quick = tokens.flag("--quick")?;
            let agent = tokens.required_option("--agent")?;
            let prompt = tokens.required_option("--prompt")?;
            let title = tokens.option("--title")?;
            let cwd = tokens.option("--cwd")?;
            let model = tokens.option("--model")?;
            let effort = tokens.option("--effort")?;
            let mode = tokens.option("--mode")?;
            let account = tokens.option("--account")?;
            let experimental_codex_stdio = tokens.flag("--experimental-codex-stdio")?;
            for refused in ["--project", "--name"] {
                if tokens.option(refused)?.is_some() {
                    return Err(invalid(format!("{refused} does not apply to --quick: a quick chat has no project and no worktree.")));
                }
            }
            for refused in ["--worktree", "--on-main"] {
                if tokens.flag(refused)? {
                    return Err(invalid(format!("{refused} does not apply to --quick: a quick chat has no project and no worktree.")));
                }
            }
            let mut params = json!({
                    "quick": true,
                    "agent": agent,
                    "prompt": prompt,
                    "title": title,
                    "cwd": cwd,
                    "model": model.unwrap_or_default(),
                    "effort": effort,
                    "mode": mode,
                });
            // Only a request that names one carries it.
            if let Some(account) = account { params["account"] = json!(account); }
            if experimental_codex_stdio { params["experimentalCodexStdio"] = json!(true); }
            if tokens.flag("--report")? { params["report"] = json!(true); }
            started_by(&mut params, tokens)?;
            rpc("sessions.create", params, tokens)
        }
        "create" => {
            let project = tokens.required_option("--project")?;
            let agent = tokens.required_option("--agent")?;
            // An issue is its own prompt; anything given with it is added after.
            let issue = tokens.option("--issue")?;
            let prompt = if issue.is_some() { tokens.option("--prompt")?.unwrap_or_default() } else { tokens.required_option("--prompt")? };
            let provider = tokens.option("--provider")?;
            let auto_merge = match (tokens.flag("--auto-merge")?, tokens.flag("--no-auto-merge")?) {
                (true, true) => return Err(invalid("--auto-merge and --no-auto-merge are mutually exclusive.")),
                (true, false) => Some(true),
                (false, true) => Some(false),
                (false, false) => None,
            };
            let resolve_conflicts = conflict_switch(tokens)?;
            let no_pipeline = tokens.flag("--no-pipeline")?;
            if issue.is_none() && provider.is_some() {
                return Err(invalid("--provider applies to a session started with --issue."));
            }
            let title = tokens.option("--title")?;
            let name = tokens.option("--name")?;
            let model = tokens.option("--model")?;
            let effort = tokens.option("--effort")?;
            let mode = tokens.option("--mode")?;
            let account = tokens.option("--account")?;
            let experimental_codex_stdio = tokens.flag("--experimental-codex-stdio")?;
            let worktree = tokens.flag("--worktree")?;
            let on_main = tokens.flag("--on-main")?;
            if worktree && on_main {
                return Err(invalid("--worktree and --on-main are mutually exclusive."));
            }
            if name.is_some() && on_main {
                return Err(invalid("--name requires a new worktree and cannot be used with --on-main."));
            }
            let mut params = json!({
                "project": project,
                "agent": agent,
                "prompt": prompt,
                "title": title,
                "name": name,
                "useWorktree": !on_main,
                "onMain": on_main,
                "model": model.unwrap_or_default(),
                "effort": effort,
                "mode": mode,
            });
            // Only a request that names one carries it.
            if let Some(account) = account { params["account"] = json!(account); }
            if experimental_codex_stdio { params["experimentalCodexStdio"] = json!(true); }
            if tokens.flag("--report")? { params["report"] = json!(true); }
            started_by(&mut params, tokens)?;
            // Only an issue start carries these, so every other request is
            // word for word what it was.
            if let Some(issue) = issue {
                params["issue"] = json!(issue);
                params["provider"] = json!(provider);
                params["autoMerge"] = json!(auto_merge);
                if let Some(value) = resolve_conflicts { params["resolveConflicts"] = json!(value); }
                params["noPipeline"] = json!(no_pipeline);
                tokens.finish()?;
                // Reading the tracker comes before the session exists.
                return Ok(Action::Rpc { command: "sessions.create".into(), params, timeout: Duration::from_secs(60) });
            }
            if let Some(value) = auto_merge { params["autoMerge"] = json!(value); }
            if let Some(value) = resolve_conflicts { params["resolveConflicts"] = json!(value); }
            if no_pipeline { params["noPipeline"] = json!(true); }
            rpc("sessions.create", params, tokens)
        }
        other => Err(invalid(format!("Unknown sessions command {other}."))),
    }
}

/// `--children-of SESSION`: the lead whose sessions are meant.
fn children_of(tokens: &mut Tokens) -> Result<Option<String>, ControlError> {
    match tokens.option("--children-of")? {
        Some(lead) if lead.trim().is_empty() => Err(invalid("--children-of needs a session.")),
        Some(lead) if is_cloud_key(&lead) => Err(invalid("--children-of names a session on this computer; a cloud session records no parent.")),
        lead => Ok(lead),
    }
}

/// Who a new session is recorded as started by (PRO-270): the session
/// `--parent` names, nobody with `--no-parent`, and otherwise the session
/// the command runs in, which the app put in its agent's environment. A
/// command run anywhere else adds nothing, so its request is word for word
/// what it was.
fn started_by(params: &mut Value, tokens: &mut Tokens) -> Result<(), ControlError> {
    let parent = tokens.option("--parent")?;
    let no_parent = tokens.flag("--no-parent")?;
    match (parent, no_parent) {
        (Some(_), true) => return Err(invalid("--parent and --no-parent are mutually exclusive.")),
        (Some(parent), false) if parent.trim().is_empty() => return Err(invalid("--parent needs a session.")),
        (Some(parent), false) if is_cloud_key(&parent) => return Err(invalid("--parent names a session on this computer, not a cloud session.")),
        (Some(parent), false) => params["parent"] = json!(parent),
        // No parent is recorded, but where the command ran is still said: a run's worker
        // is held to its limits by who asks, not by what the request records.
        (None, true) => params["noParent"] = json!(true),
        (None, false) => {}
    }
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    Ok(())
}

/// The session and tab this command runs in, when it runs in one.
#[cfg(not(test))]
fn calling_session() -> Option<Value> {
    let caller = issue_caller();
    caller["session"].is_string().then(|| json!({"session": caller["session"], "tab": caller["tab"]}))
}

/// Tests say where the command runs: the suite may itself be run by an agent
/// in a session, whose environment must not reach what they compare.
#[cfg(test)]
fn calling_session() -> Option<Value> {
    tests::CALLING_SESSION.with(|caller| caller.borrow().clone())
}

/// A cloud project, workspace or session is named by its key (`cloud:…`).
fn is_cloud_key(value: &str) -> bool {
    value.starts_with("cloud:")
}

/// A paired machine, or a project or session on one, is named by its key (`machine:…`).
fn is_machine_key(value: &str) -> bool {
    value.starts_with("machine:")
}

/// The command groups that take `--machine` (PRO-356).
pub(crate) const MACHINE_GROUPS: [&str; 8] = ["projects", "sessions", "tabs", "send", "read", "wait", "permissions", "worktrees"];

/// How long the CLI waits on the socket for `machine.<action>`: a little
/// longer than the app waits for its window, so the app's answer is printed.
fn machine_timeout(action: &str, params: &Value) -> Duration {
    crate::machine_control::timeout_for(action, params) + Duration::from_secs(25)
}

/// `machine.<action>` on the machine `--machine` names, or else the one the
/// `machine:` key `keyed` names. The app resolves the name and refuses an
/// unknown or unreachable machine.
fn machine_rpc(action: &str, machine: &Option<String>, keyed: Option<&str>, mut params: Value, tokens: &mut Tokens) -> Result<Action, ControlError> {
    tokens.finish()?;
    let named = match machine {
        Some(machine) => machine.clone(),
        None => keyed
            .and_then(crate::machine_control::key_machine)
            .map(str::to_string)
            .ok_or_else(|| invalid("Name the machine with --machine MACHINE, or use a machine:… key."))?,
    };
    params["machine"] = json!(named);
    // Who asks: a run's worker may not pair machines or start sessions on them.
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    let timeout = machine_timeout(action, &params);
    Ok(Action::Rpc { command: format!("machine.{action}"), params, timeout })
}

/// `wait` on one session or tab on a machine, asked in short calls until the
/// timeout (see `chunked_wait`).
fn machine_wait(tokens: &mut Tokens, machine: &Option<String>, (any, all): (bool, bool), tab: &Option<String>, seconds: u64) -> Result<Action, ControlError> {
    if tokens.peek_option("--children-of").is_some() {
        return Err(invalid("--children-of waits on sessions of this computer; it cannot be combined with --machine."));
    }
    let target = tokens.required_front("session or tab")?;
    if any || all || !tokens.values.is_empty() {
        return Err(invalid("Wait on one machine session at a time; --any, --all and several targets take this computer's sessions."));
    }
    machine_rpc("wait", machine, Some(&target), json!({"target": target, "timeoutSeconds": seconds, "tab": tab}), tokens)
}

/// `terminalx machines …`: the machines this computer operates (PRO-356).
fn parse_machines(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let native = |action: &str, mut params: Value, tokens: &mut Tokens| -> Result<Action, ControlError> {
        tokens.finish()?;
        if let Some(caller) = calling_session() {
            params["caller"] = caller;
        }
        let timeout = machine_timeout(action, &params);
        Ok(Action::Rpc { command: format!("machine.{action}"), params, timeout })
    };
    match tokens.required_front("machines command")?.as_str() {
        "list" => native("list", json!({}), tokens),
        "status" => {
            let machine = tokens.required_front("machine")?;
            native("status", json!({"machine": machine}), tokens)
        }
        "add" => {
            let code = tokens.required_option("--code")?;
            if code.trim().is_empty() {
                return Err(invalid("--code needs the pairing code the machine shows."));
            }
            let this_network = tokens.flag("--this-network")?;
            let mut params = json!({"code": code.trim(), "route": if this_network { "thisNetwork" } else { "relayAndNearby" }});
            if let Some(fingerprint) = tokens.option("--fingerprint")? {
                params["fingerprint"] = json!(fingerprint);
            }
            native("add", params, tokens)
        }
        "remove" => {
            let confirmed = tokens.flag("--yes")?;
            let machine = tokens.required_front("machine")?;
            native("remove", json!({"machine": machine, "confirmed": confirmed}), tokens)
        }
        other => Err(invalid(format!("Unknown machines command {other}. Use list, status, add or remove."))),
    }
}

/// A new session on a paired machine (`session.create` there): it runs in a
/// worktree the machine cuts beside the project, unless `--on-main`.
fn parse_machine_session_create(tokens: &mut Tokens, machine: &Option<String>) -> Result<Action, ControlError> {
    let project = tokens.required_option("--project")?;
    let prompt = tokens.required_option("--prompt")?;
    if prompt.trim().is_empty() {
        return Err(invalid("--prompt cannot be empty."));
    }
    for (refused, why) in [
        ("--issue", "Start an issue on a machine from its issue page in TerminalX (Start on …); from here, give its text as --prompt."),
        ("--provider", "--provider applies to an issue start on this computer."),
        ("--parent", "A machine session records no parent on this computer."),
        ("--account", "A machine's agents sign in on the machine, not with this computer's accounts."),
        ("--cwd", "--cwd applies to a quick chat on this computer."),
    ] {
        if tokens.option(refused)?.is_some() {
            return Err(invalid(why));
        }
    }
    for (refused, why) in [
        ("--quick", "A quick chat runs on this computer; a machine session belongs to one of the machine's projects."),
        ("--auto-merge", "Autopilot is started from the issue page on a machine."),
        ("--no-auto-merge", "Autopilot is started from the issue page on a machine."),
        ("--resolve-conflicts", "Autopilot is started from the issue page on a machine."),
        ("--no-resolve-conflicts", "Autopilot is started from the issue page on a machine."),
        ("--no-pipeline", "Autopilot is started from the issue page on a machine."),
        ("--report", "--report applies to a session on this computer."),
        ("--wake", "--wake applies to a cloud workspace; a machine is on or away."),
        ("--confirm-spend", "--confirm-spend applies to a cloud workspace."),
    ] {
        if tokens.flag(refused)? {
            return Err(invalid(why));
        }
    }
    let _no_parent = tokens.flag("--no-parent")?;
    let worktree = tokens.flag("--worktree")?;
    let on_main = tokens.flag("--on-main")?;
    if worktree && on_main {
        return Err(invalid("--worktree and --on-main are mutually exclusive."));
    }
    let name = tokens.option("--name")?;
    let base = tokens.option("--base")?;
    if on_main && (name.is_some() || base.is_some()) {
        return Err(invalid("--name and --base name a new worktree and cannot be used with --on-main."));
    }
    let mut params = json!({
        "project": project,
        "prompt": prompt,
        "agent": tokens.option("--agent")?,
        "model": tokens.option("--model")?,
        "effort": tokens.option("--effort")?,
        "mode": tokens.option("--mode")?,
        "title": tokens.option("--title")?,
        "name": name,
        "base": base,
        "useWorktree": !on_main,
        "idempotencyKey": tokens.option("--idempotency-key")?,
    });
    if tokens.flag("--experimental-codex-stdio")? {
        params["nativeCodex"] = json!(true);
    }
    machine_rpc("sessions.create", machine, Some(&project), params, tokens)
}

/// An option that only a cloud target takes.
fn local_only(option: &Option<String>, name: &str) -> Result<(), ControlError> {
    match option {
        Some(_) => Err(invalid(format!("{name} applies to a cloud session (cloud:…) only."))),
        None => Ok(()),
    }
}

/// How long the CLI waits on the socket for a `cloud.*` command: a little
/// longer than the app waits for its window, so the app's answer is printed.
const CLOUD_TIMEOUT: Duration = Duration::from_secs(60);
const CLOUD_CREATE_TIMEOUT: Duration = Duration::from_secs(340);

fn conflict_switch(tokens: &mut Tokens) -> Result<Option<bool>, ControlError> {
    match (tokens.flag("--resolve-conflicts")?, tokens.flag("--no-resolve-conflicts")?) {
        (true, true) => Err(invalid("--resolve-conflicts and --no-resolve-conflicts are mutually exclusive.")),
        (true, false) => Ok(Some(true)),
        (false, true) => Ok(Some(false)),
        (false, false) => Ok(None),
    }
}

fn cloud_rpc(action: &str, params: Value, tokens: &mut Tokens) -> Result<Action, ControlError> {
    tokens.finish()?;
    Ok(Action::Rpc {
        command: format!("cloud.{action}"),
        params,
        timeout: if action == "sessions.create" { CLOUD_CREATE_TIMEOUT } else { CLOUD_TIMEOUT },
    })
}

/// A new session in a cloud project. It runs in the project's running
/// workspace; resuming a stopped one (`--wake`) and creating a new machine
/// (`--confirm-spend`) cost money, so each must be asked for by name.
fn parse_cloud_session_create(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let project = tokens.required_option("--project")?;
    // An issue is its own prompt; anything given with it is added after. Its
    // workspace carries it on to a pull request and a review, and stops at
    // Ready to merge: a cloud workspace never merges by itself.
    let issue = tokens.option("--issue")?;
    let prompt = if issue.is_some() { tokens.option("--prompt")?.unwrap_or_default() } else { tokens.required_option("--prompt")? };
    let provider = tokens.option("--provider")?;
    let no_pipeline = tokens.flag("--no-pipeline")?;
    let resolve_conflicts = conflict_switch(tokens)?;
    if resolve_conflicts.is_some() && (issue.is_none() || no_pipeline) {
        return Err(invalid("Conflict resolution needs Autopilot."));
    }
    if tokens.flag("--auto-merge")? || tokens.flag("--no-auto-merge")? {
        return Err(invalid("A cloud workspace never merges by itself: its pipeline stops at Ready to merge, and you merge from the issue page."));
    }
    if issue.is_none() && (provider.is_some() || no_pipeline) {
        return Err(invalid("--provider and --no-pipeline apply to a session started with --issue."));
    }
    let agent = tokens.option("--agent")?;
    let model = tokens.option("--model")?;
    let effort = tokens.option("--effort")?;
    let mode = tokens.option("--mode")?;
    let idempotency_key = tokens.option("--idempotency-key")?;
    // A cloud workspace keeps its own sessions and records no parent (PRO-270).
    if tokens.option("--parent")?.is_some() {
        return Err(invalid("--parent applies to a session on this computer; a cloud session records no parent."));
    }
    let _no_parent = tokens.flag("--no-parent")?;
    let worktree = tokens.flag("--worktree")?;
    let on_main = tokens.flag("--on-main")?;
    let wake = tokens.flag("--wake")?;
    let confirm_spend = tokens.flag("--confirm-spend")?;
    if worktree && on_main {
        return Err(invalid("--worktree and --on-main are mutually exclusive."));
    }
    if issue.is_none() && prompt.trim().is_empty() {
        return Err(invalid("--prompt cannot be empty."));
    }
    let mut params = json!({
        "project": project,
        "prompt": prompt,
        "agent": agent,
        "model": model,
        "effort": effort,
        "mode": mode,
        "useWorktree": !on_main,
        "wake": wake,
        "confirmSpend": confirm_spend,
        "idempotencyKey": idempotency_key,
    });
    // Only an issue start carries these, so every other request is word for word what it was.
    if let Some(issue) = issue {
        params["issue"] = json!(issue);
        params["provider"] = json!(provider);
        params["noPipeline"] = json!(no_pipeline);
        if let Some(value) = resolve_conflicts { params["resolveConflicts"] = json!(value); }
    }
    cloud_rpc("sessions.create", params, tokens)
}

fn parse_cloud(tokens: &mut Tokens) -> Result<Action, ControlError> {
    match tokens.required_front("cloud command")?.as_str() {
        "status" => cloud_rpc("status", json!({}), tokens),
        "stop" => {
            let confirmed = tokens.flag("--yes")?;
            let workspace = tokens.required_front("cloud workspace")?;
            cloud_rpc("stop", json!({"workspace": workspace, "confirmed": confirmed}), tokens)
        }
        "resume" => {
            let workspace = tokens.required_front("cloud workspace")?;
            cloud_rpc("resume", json!({"workspace": workspace}), tokens)
        }
        other => Err(invalid(format!("Unknown cloud command {other}."))),
    }
}

/// Team artifacts (PRO-158): a page or note published for everyone in an
/// organization, and the templates they start from. The file is read here,
/// in the caller's folder; the window publishes it as a click there would.
fn parse_artifact(tokens: &mut Tokens) -> Result<Action, ControlError> {
    match tokens.required_front("artifact command (publish, list or show)")?.as_str() {
        "publish" => {
            let org = tokens.option("--org")?;
            let title = tokens.option("--title")?.filter(|title| !title.trim().is_empty());
            let template = tokens.option("--template")?;
            // An artifact by this name: a new one, or with --new-version the next version of the one there is.
            let slug = tokens.option("--slug")?;
            let new_version = tokens.flag("--new-version")?;
            let note = tokens.option("--note")?;
            let local = tokens.flag("--local")?;
            if slug.is_some() && template.is_some() {
                return Err(invalid("--template names the template's slug; give --slug or --template, not both."));
            }
            if new_version && slug.is_none() && template.is_none() {
                return Err(invalid("--new-version adds a version to the artifact you name: give --slug or --template too."));
            }
            if let Some(slug) = template.as_deref().or(slug.as_deref()) {
                let valid = (1..=64).contains(&slug.len())
                    && slug.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
                    && !slug.starts_with('-') && !slug.ends_with('-');
                if !valid { return Err(invalid("--slug and --template need a slug of lowercase letters, digits and dashes, such as migration-plan.")); }
            }
            let file = tokens.required_front("file")?;
            let extension = std::path::Path::new(&file).extension().map(|extension| extension.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
            let allowed = if local {
                matches!(extension.as_str(), "md" | "markdown" | "html" | "htm" | "txt" | "text" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "pdf")
            } else {
                matches!(extension.as_str(), "md" | "markdown" | "html" | "htm" | "txt" | "text")
            };
            if !allowed {
                return Err(invalid("Publish a Markdown (.md), HTML (.html) or text (.txt) file."));
            }
            // The app reads the file itself, and only from the calling session's folder.
            let path = std::env::current_dir().map(|cwd| cwd.join(&file)).unwrap_or_else(|_| std::path::PathBuf::from(&file));
            tokens.finish()?;
            Ok(Action::Rpc {
                command: "artifacts.publish".into(),
                params: json!({
                    "org": org, "title": title, "template": template, "slug": slug, "newVersion": new_version, "note": note,
                    "path": path.to_string_lossy(), "caller": calling_session(),
                }),
                // The person may be asked first (40 s), then it is published.
                timeout: Duration::from_secs(120),
            })
        }
        "list" => {
            let session = tokens.option("--session")?;
            rpc("artifacts.list", json!({ "session": session, "caller": calling_session() }), tokens)
        }
        "show" => {
            let org = tokens.option("--org")?;
            let artifact = tokens.required_front("artifact slug")?;
            rpc("artifacts.show", json!({"org": org, "artifact": artifact.trim_start_matches('@')}), tokens)
        }
        other => Err(invalid(format!("Unknown artifact command {other}. Use publish, list or show."))),
    }
}

fn parse_permissions(tokens: &mut Tokens, machine: &Option<String>) -> Result<Action, ControlError> {
    if machine.is_some() {
        return match tokens.required_front("permissions command")?.as_str() {
            "list" => machine_rpc("permissions.list", machine, None, json!({}), tokens),
            decision @ ("allow" | "deny") => {
                let option = if decision == "allow" { tokens.option("--option")? } else { None };
                let request = tokens.required_front("request id")?;
                machine_rpc(&format!("permissions.{decision}"), machine, None, json!({"request": request, "option": option}), tokens)
            }
            other => Err(invalid(format!("Unknown permissions command {other}."))),
        };
    }
    match tokens.required_front("permissions command")?.as_str() {
        "list" => rpc("permissions.list", json!({}), tokens),
        "allow" => {
            let option = tokens.option("--option")?;
            let request = tokens.required_front("request id")?;
            rpc(
                "permissions.allow",
                json!({"request": request, "option": option}),
                tokens,
            )
        }
        "deny" => {
            let request = tokens.required_front("request id")?;
            rpc("permissions.deny", json!({"request": request}), tokens)
        }
        other => Err(invalid(format!("Unknown permissions command {other}."))),
    }
}

fn parse_worktrees(tokens: &mut Tokens, machine: &Option<String>) -> Result<Action, ControlError> {
    match tokens.required_front("worktrees command")?.as_str() {
        "list" if machine.is_some() => {
            let project = tokens.option("--project")?;
            machine_rpc("worktrees.list", machine, project.as_deref(), json!({"project": project}), tokens)
        }
        "list" => {
            let project = tokens.option("--project")?;
            rpc("worktrees.list", json!({"project": project}), tokens)
        }
        "rename" if machine.is_some() => Err(invalid("worktrees rename renames this computer's worktrees; a machine's connection does not serve renaming one.")),
        "rename" => {
            let project = tokens.option("--project")?;
            let name = tokens.required_option("--name")?;
            let worktree = tokens.required_front("worktree")?;
            rpc("worktrees.rename", json!({"project": project, "worktree": worktree, "name": name}), tokens)
        }
        "delete" => {
            let project = tokens.option("--project")?;
            let confirmed = tokens.flag("--yes")?;
            let force = tokens.flag("--force")?;
            let dry_run = tokens.flag("--dry-run")?;
            if confirmed && dry_run {
                return Err(invalid("--dry-run removes nothing; it cannot be combined with --yes."));
            }
            // `--sessions ""` names no sessions: the worktree must hold none.
            let sessions = tokens.option("--sessions")?.map(|list| {
                list.split(',').map(str::trim).filter(|id| !id.is_empty()).map(String::from).collect::<Vec<_>>()
            });
            let worktree = tokens.required_front("worktree")?;
            if machine.is_some() {
                if !confirmed && !dry_run {
                    return Err(invalid("Pass --dry-run to see what deleting it would remove, or --yes to delete it."));
                }
                return machine_rpc(
                    "worktrees.delete",
                    machine,
                    project.as_deref(),
                    json!({"project": project, "worktree": worktree, "confirmed": confirmed, "force": force, "dryRun": dry_run, "sessions": sessions}),
                    tokens,
                );
            }
            rpc(
                "worktrees.delete",
                json!({"project": project, "worktree": worktree, "confirmed": confirmed, "force": force, "dryRun": dry_run, "sessions": sessions}),
                tokens,
            )
        }
        other => Err(invalid(format!("Unknown worktrees command {other}."))),
    }
}

fn parse_issues(tokens: &mut Tokens, stdin: &mut dyn FnMut() -> Result<String, ControlError>) -> Result<Action, ControlError> {
    let command = tokens.required_front("issues command")?;
    if command == "list" {
        let project = tokens.required_option("--project")?;
        let provider = tokens.option("--provider")?;
        let assigned = tokens.flag("--assigned-to-me")?;
        let team = tokens.option("--team")?;
        let search = tokens.option("--search")?;
        return rpc(
            "issues.list",
            json!({"project": project, "provider": provider, "assignedToMe": assigned, "team": team, "search": search}),
            tokens,
        );
    }
    // `show` reads one everywhere else here (`sessions show`, `runs show`), so it does for an issue too.
    let command = if command == "show" { "view".to_string() } else { command };
    if !matches!(command.as_str(), "view" | "comment" | "status" | "assign" | "label" | "create") {
        return Err(invalid(format!("Unknown issues command {command}. Use list, view, comment, status, assign, label or create.")));
    }
    let provider = tokens.option("--provider")?;
    if let Some(provider) = provider.as_deref().filter(|provider| !matches!(*provider, "github" | "linear" | "jira")) {
        return Err(invalid(format!("--provider takes github, linear or jira, not {provider}.")));
    }
    let mut params = json!({"provider": provider});
    if command == "create" {
        params["project"] = json!(tokens.required_option("--project")?);
        let title = tokens.required_option("--title")?;
        if title.trim().is_empty() {
            return Err(invalid("--title cannot be empty."));
        }
        params["title"] = json!(title);
        params["body"] = json!(issue_body(tokens, stdin, false)?);
        params["team"] = json!(tokens.option("--team")?);
        params["assignees"] = json!(tokens.options("--assignee")?.iter().flat_map(|value| list_values(value)).collect::<Vec<_>>());
        params["labels"] = json!(tokens.options("--label")?);
        params["state"] = json!(tokens.option("--state")?);
        params["priority"] = json!(tokens.option("--priority")?.map(|value| issue_priority(&value)).transpose()?);
    } else {
        params["project"] = json!(tokens.option("--project")?);
    }
    match command.as_str() {
        "create" => (),
        "view" => params["comments"] = json!(tokens.flag("--comments")?),
        "comment" => params["body"] = json!(issue_body(tokens, stdin, true)?),
        "status" => {
            let to = tokens.required_option("--to")?;
            if to.trim().is_empty() {
                return Err(invalid("--to cannot be empty."));
            }
            let reason = tokens.option("--reason")?;
            if let Some(reason) = reason.as_deref().filter(|reason| !matches!(*reason, "completed" | "not_planned")) {
                return Err(invalid(format!("--reason takes completed or not_planned, not {reason}.")));
            }
            params["to"] = json!(to);
            params["reason"] = json!(reason);
        }
        "assign" => {
            let to: Vec<String> = tokens.options("--to")?.iter().flat_map(|value| list_values(value)).collect();
            let me = tokens.flag("--me")?;
            let none = tokens.flag("--none")?;
            if usize::from(!to.is_empty()) + usize::from(me) + usize::from(none) != 1 {
                return Err(invalid("assign takes exactly one of --to USER..., --me or --none."));
            }
            params["to"] = json!(to);
            params["me"] = json!(me);
            params["none"] = json!(none);
        }
        "label" => {
            let add = tokens.options("--add")?;
            let remove = tokens.options("--remove")?;
            if add.is_empty() && remove.is_empty() {
                return Err(invalid("label needs --add or --remove."));
            }
            if let Some(both) = add.iter().find(|label| remove.iter().any(|other| other.eq_ignore_ascii_case(label))) {
                return Err(invalid(format!("{both} is both added and removed.")));
            }
            params["add"] = json!(add);
            params["remove"] = json!(remove);
        }
        _ => unreachable!("checked above"),
    }
    if command != "create" {
        let issue = tokens.required_front("issue")?;
        // The app holds the Jira site; here a browse link is read on its own site, and the app checks it.
        let (provider, _) = crate::issues::parse_issue_reference_on(&issue, params["provider"].as_str(), || crate::issues::jira::link_site(&issue)).map_err(invalid)?;
        if matches!(provider, "linear" | "jira") && !params["reason"].is_null() {
            return Err(invalid("--reason is for closing a GitHub issue; Linear and Jira issues move between workflow states."));
        }
        params["issue"] = json!(issue);
    }
    tokens.finish()?;
    // Where it runs: the default project, and a session to name in the question.
    params["caller"] = issue_caller();
    Ok(Action::Rpc {
        command: format!("issues.{command}"),
        params,
        // A write may wait for the person's answer before the provider is asked.
        timeout: if command == "view" { Duration::from_secs(60) } else { ISSUE_WRITE_TIMEOUT },
    })
}

/// Longer than the app's question ([`crate::cloud_control::QUESTION_TTL`]),
/// the write and the read after it, so the app's answer is what is printed.
const ISSUE_WRITE_TIMEOUT: Duration = Duration::from_secs(120);

/// Where an issue command runs from. The app finds the project from it and
/// names the session in its question; it decides nothing, since any process
/// can say anything here. Confirmation policy does not trust these claims.
pub(crate) fn issue_caller() -> Value {
    let present = |name: &str| std::env::var(name).ok().filter(|value| !value.trim().is_empty());
    json!({
        "session": present("RACCOON_SESSION_ID"),
        "tab": present("RACCOON_TAB_ID"),
        "cwd": std::env::current_dir().ok().map(|cwd| cwd.to_string_lossy().into_owned()),
    })
}

fn parse_review(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let command = tokens.required_front("review command")?;
    let mut params = json!({"caller": issue_caller()});
    match command.as_str() {
        "comment" => {
            let file = tokens.required_option("--file")?;
            if file.trim().is_empty() { return Err(invalid("--file cannot be empty.")); }
            let line = tokens.required_option("--line")?;
            crate::control::review::line_range(&line).map_err(|error| invalid(error.to_string()))?;
            let body = tokens.required_option("--body")?;
            crate::control::review::validate_body(&body).map_err(|error| invalid(error.to_string()))?;
            params["file"] = json!(file);
            params["line"] = json!(line);
            params["body"] = json!(body);
        }
        "comments" => {}
        "answer" => {
            let note = tokens.required_front("note")?;
            let body = tokens.required_option("--body")?;
            crate::control::review::validate_body(&body).map_err(|error| invalid(error.to_string()))?;
            params["note"] = json!(note);
            params["body"] = json!(body);
        }
        _ => return Err(invalid(format!("Unknown review command {command}. Use comment, comments or answer."))),
    }
    rpc(&format!("review.{command}"), params, tokens)
}

/// `--body TEXT` or `--body-file PATH` (`-` for standard input).
fn issue_body(tokens: &mut Tokens, stdin: &mut dyn FnMut() -> Result<String, ControlError>, required: bool) -> Result<Option<String>, ControlError> {
    let body = match (tokens.option("--body")?, tokens.option("--body-file")?) {
        (Some(_), Some(_)) => return Err(invalid("--body and --body-file are mutually exclusive.")),
        (Some(body), None) => Some(body),
        (None, Some(path)) if path == "-" => Some(stdin()?),
        (None, Some(path)) => Some(std::fs::read_to_string(&path).map_err(|error| invalid(format!("Could not read --body-file {path}: {error}")))?),
        (None, None) if required => return Err(invalid("Missing --body or --body-file.")),
        (None, None) => None,
    };
    if required && body.as_deref().is_some_and(|body| body.trim().is_empty()) {
        return Err(invalid("The comment is empty."));
    }
    Ok(body)
}

/// Linear's priorities by name or number: 0 none, 1 urgent, 2 high, 3 medium, 4 low.
fn issue_priority(value: &str) -> Result<u8, ControlError> {
    match value.to_ascii_lowercase().as_str() {
        "0" | "none" => Ok(0),
        "1" | "urgent" => Ok(1),
        "2" | "high" => Ok(2),
        "3" | "medium" => Ok(3),
        "4" | "low" => Ok(4),
        other => Err(invalid(format!("--priority takes none, urgent, high, medium or low (or 0-4), not {other}."))),
    }
}

/// `alice,bob` and `--to alice --to bob` both name two people.
fn list_values(value: &str) -> Vec<String> {
    value.split(',').map(str::trim).filter(|value| !value.is_empty()).map(str::to_string).collect()
}

/// Issue pipelines: what became of the sessions started from issues.
fn parse_pipelines(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let command = tokens.required_front("pipelines command")?;
    match command.as_str() {
        "start" | "attach" => {
            let adopt_pr = tokens.flag("--adopt-pr")?;
            let auto_merge = match (tokens.flag("--auto-merge")?, tokens.flag("--no-auto-merge")?) {
                (true, true) => return Err(invalid("--auto-merge and --no-auto-merge are mutually exclusive.")),
                (true, false) => Some(true), (false, true) => Some(false), (false, false) => None,
            };
            let resolve_conflicts = conflict_switch(tokens)?;
            let target = tokens.required_front("existing session or author tab")?;
            tokens.finish()?;
            Ok(Action::Rpc { command: "pipelines.start".into(), params: json!({"target": target, "adoptPr": adopt_pr, "autoMerge": auto_merge, "resolveConflicts": resolve_conflicts, "caller": issue_caller()}), timeout: PIPELINE_TIMEOUT })
        }
        "list" => {
            let project = tokens.option("--project")?;
            rpc("pipelines.list", json!({"project": project}), tokens)
        }
        "show" => {
            let project = tokens.option("--project")?;
            let pipeline = tokens.required_front("pipeline")?;
            rpc("pipelines.show", json!({"pipeline": pipeline, "project": project}), tokens)
        }
        "auto-merge" | "resolve-conflicts" => {
            let project = tokens.option("--project")?;
            let pipeline = tokens.required_front("pipeline")?;
            let value = match tokens.required_front("on or off")?.as_str() {
                "on" => true,
                "off" => false,
                other => return Err(invalid(format!("{command} takes on or off, not {other}."))),
            };
            // Turning it on may merge there and then.
            tokens.finish()?;
            let method = if command == "auto-merge" { "pipelines.autoMerge" } else { "pipelines.resolveConflicts" };
            Ok(Action::Rpc { command: method.into(), params: json!({"pipeline": pipeline, "project": project, "value": value, "caller": issue_caller()}), timeout: PIPELINE_TIMEOUT })
        }
        "resolve" => {
            let project = tokens.option("--project")?;
            let restart = tokens.flag("--restart")?;
            let pipeline = tokens.required_front("pipeline")?;
            if !restart { return Err(invalid("pipelines resolve requires --restart.")); }
            tokens.finish()?;
            let mut params = json!({"pipeline": pipeline, "project": project, "action": "restartResolve"});
            if let Some(caller) = calling_session() { params["caller"] = caller; }
            Ok(Action::Rpc { command: "pipelines.act".into(), params, timeout: PIPELINE_TIMEOUT })
        }
        "stop" | "resume" | "advance" | "review" | "merge" | "refresh" => {
            let project = tokens.option("--project")?;
            let pipeline = tokens.required_front("pipeline")?;
            tokens.finish()?;
            let mut params = json!({"pipeline": pipeline, "project": project, "action": command});
            // Who asks, when it is asked from inside a session: a run's worker steers no pipeline.
            if let Some(caller) = calling_session() {
                params["caller"] = caller;
            }
            Ok(Action::Rpc { command: "pipelines.act".into(), params, timeout: PIPELINE_TIMEOUT })
        }
        other => Err(invalid(format!("Unknown pipelines command {other}."))),
    }
}

/// Bots (PRO-466): hire, list, rename, pause and delete them. BOT is a bot's
/// slug, id or name. The app answers `bots_off` while Settings → Experimental
/// → Bots is off.
fn parse_bots(tokens: &mut Tokens) -> Result<Action, ControlError> {
    const COMMANDS: &str = "list, show, create, rename, pause, resume, delete, pause-all, resume-all, memory, items, checkins, handoff, tell, handoffs, suggest, fix, fixes, post, reply, message or duty-off";
    let command = tokens.required_front(&format!("bots command ({COMMANDS})"))?;
    let said = |tokens: &mut Tokens, option: &str, what: &str| -> Result<String, ControlError> {
        match tokens.option(option)? {
            Some(value) if !value.trim().is_empty() => Ok(value),
            _ => Err(invalid(format!("bots {command} needs {option} {what}."))),
        }
    };
    // Every bots command says which session it runs in (PRO-468): one that
    // works for a bot may pause but not hire, delete or resume, and the app
    // checks the claim against the tab's own secret before it records a
    // pause as the bot's.
    let from_caller = |mut params: Value| {
        if let Some(caller) = calling_session() {
            params["caller"] = caller;
        }
        params
    };
    match command.as_str() {
        "list" => rpc("bots.list", json!({}), tokens),
        "pause-all" => rpc("bots.pauseAll", from_caller(json!({})), tokens),
        "resume-all" => rpc("bots.resumeAll", from_caller(json!({})), tokens),
        "create" => {
            let role = said(tokens, "--role", "ROLE (cto, chief-of-staff, ux-designer, qa-engineer, release-manager, docs-writer, security-auditor or watcher)")?;
            let name = said(tokens, "--name", "NAME")?;
            rpc("bots.create", from_caller(json!({"role": role, "name": name})), tokens)
        }
        "rename" => {
            let name = said(tokens, "--name", "NAME")?;
            let bot = tokens.required_front("bot")?;
            rpc("bots.rename", from_caller(json!({"bot": bot, "name": name})), tokens)
        }
        "pause" | "resume" => {
            let bot = tokens.required_front("bot")?;
            rpc(&format!("bots.{command}"), from_caller(json!({"bot": bot})), tokens)
        }
        "show" | "delete" => {
            let bot = tokens.required_front("bot")?;
            rpc(&format!("bots.{command}"), from_caller(json!({"bot": bot})), tokens)
        }
        "memory" => parse_bot_memory(tokens),
        "items" => parse_bot_items(tokens),
        "checkins" => parse_bot_checkins(tokens),
        "handoff" | "tell" | "handoffs" => parse_bot_handoffs(&command, tokens),
        "suggest" => parse_bot_suggest(tokens),
        "fix" | "fixes" => parse_bot_fixes(tokens),
        "post" | "reply" => parse_bot_channels(&command, tokens),
        // From a bot's own chat or duty run (PRO-472): a hand-off, a question or a status for another bot.
        "message" => {
            let kind = tokens.option("--kind")?.unwrap_or_else(|| "handoff".into());
            if !matches!(kind.as_str(), "handoff" | "question" | "status") {
                return Err(invalid("--kind is handoff, question or status."));
            }
            let bot = tokens.required_front("bot")?;
            let text = tokens.required_front("message")?;
            if text.trim().is_empty() {
                return Err(invalid("bots message needs the message's text."));
            }
            rpc("bots.message", from_caller(json!({"bot": bot, "text": text, "kind": kind})), tokens)
        }
        // A duty switched off (PRO-492): from a bot's own session, one of its own duties; otherwise --bot names the bot.
        "duty-off" => {
            let bot = tokens.option("--bot")?;
            let duty = tokens.required_front("duty")?;
            let mut params = json!({"duty": duty});
            if let Some(bot) = bot {
                params["bot"] = json!(bot);
            }
            rpc("bots.dutyOff", from_caller(params), tokens)
        }
        other => Err(invalid(format!("Unknown bots command {other}. Use {COMMANDS}."))),
    }
}

/// A bot's posts on GitHub and Linear (PRO-480): `post` on a pull request or
/// an issue, `reply` in the thread whose mention started its conversation.
/// From one of a bot's sessions only, which the app works out from where the
/// command runs; each post is signed as that bot's, on its owner's behalf.
fn parse_bot_channels(command: &str, tokens: &mut Tokens) -> Result<Action, ControlError> {
    let mut params = json!({});
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    if command == "post" {
        let service = tokens.required_front("where to post (github or linear)")?;
        match service.as_str() {
            "github" => {
                let pr = tokens.option("--pr")?;
                let issue = tokens.option("--issue")?;
                match (pr, issue) {
                    (Some(pr), None) => params["pr"] = json!(pr),
                    (None, Some(issue)) => params["issue"] = json!(issue),
                    (Some(_), Some(_)) => return Err(invalid("bots post github takes --pr PR or --issue ISSUE, not both.")),
                    (None, None) => return Err(invalid("bots post github needs --pr PR or --issue ISSUE.")),
                }
                if let Some(repo) = tokens.option("--repo")? {
                    params["repo"] = json!(repo);
                }
                let changes = tokens.flag("--request-changes")?;
                if changes && params.get("pr").is_none() {
                    return Err(invalid("--request-changes goes with --pr PR."));
                }
                params["requestChanges"] = json!(changes);
            }
            "linear" => match tokens.option("--issue")? {
                Some(issue) if !issue.trim().is_empty() => params["issue"] = json!(issue),
                _ => return Err(invalid("bots post linear needs --issue ISSUE.")),
            },
            other => return Err(invalid(format!("Post to github or linear, not {other}."))),
        }
        params["service"] = json!(service);
    }
    match tokens.option("--text")? {
        Some(text) if !text.trim().is_empty() => params["text"] = json!(text),
        _ => return Err(invalid(format!("bots {command} needs --text TEXT."))),
    }
    rpc(&format!("bots.{command}"), params, tokens)
}

/// Hand-offs between bots (PRO-475). From one of a bot's sessions they are
/// that bot's, which the app works out from where the command runs; from
/// anywhere else `handoffs --bot` reads one bot's, and nothing is sent.
fn parse_bot_handoffs(command: &str, tokens: &mut Tokens) -> Result<Action, ControlError> {
    let mut params = json!({});
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    let number = |value: &str, what: &str| -> Result<u64, ControlError> {
        value.trim().trim_start_matches('#').parse().ok().filter(|number| *number > 0).ok_or_else(|| invalid(format!("{value} is not {what}.")))
    };
    match command {
        "handoffs" => {
            if let Some(bot) = tokens.option("--bot")? {
                params["bot"] = json!(bot);
            }
            params["all"] = json!(tokens.flag("--all")?);
        }
        "handoff" => {
            if let Some(retry) = tokens.option("--retry")? {
                params["retry"] = json!(number(&retry, "a hand-off's number")?);
            } else {
                match tokens.option("--to")? {
                    Some(to) if !to.trim().is_empty() => params["to"] = json!(to),
                    _ => return Err(invalid("bots handoff needs --to BOT (or lead).")),
                }
                match tokens.option("--title")? {
                    Some(title) if !title.trim().is_empty() => params["title"] = json!(title),
                    _ => return Err(invalid("bots handoff needs --title TITLE.")),
                }
                for (option, key) in [("--scope", "scope"), ("--due", "due")] {
                    if let Some(value) = tokens.option(option)? {
                        params[key] = json!(value);
                    }
                }
            }
        }
        _ => {
            match tokens.option("--to")? {
                Some(to) if !to.trim().is_empty() => params["to"] = json!(to),
                _ => return Err(invalid("bots tell needs --to BOT (or lead).")),
            }
            match tokens.option("--text")? {
                Some(text) if !text.trim().is_empty() => params["text"] = json!(text),
                _ => return Err(invalid("bots tell needs --text TEXT.")),
            }
            if let Some(about) = tokens.option("--about")? {
                params["about"] = json!(number(&about, "a hand-off's number")?);
            }
            let failed = tokens.flag("--failed")?;
            if failed && params.get("about").is_none() {
                return Err(invalid("--failed goes with --about HANDOFF."));
            }
            params["failed"] = json!(failed);
        }
    }
    rpc(&format!("bots.{command}"), params, tokens)
}

/// A bot's work items (PRO-469). From one of a bot's sessions they are that
/// bot's own, which the app works out from where the command runs; from
/// anywhere else `--bot` names the bot, to read only.
fn parse_bot_items(tokens: &mut Tokens) -> Result<Action, ControlError> {
    const ITEM_COMMANDS: &str = "list, show, add, set, ask, plan, ask-merge, check, comment or done";
    let action = tokens.required_front(&format!("bots items command ({ITEM_COMMANDS})"))?;
    let mut params = json!({});
    if let Some(bot) = tokens.option("--bot")? {
        params["bot"] = json!(bot);
    }
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    let text_option = |tokens: &mut Tokens, params: &mut Value, option: &str, key: &str| -> Result<(), ControlError> {
        if let Some(value) = tokens.option(option)? {
            params[key] = json!(value);
        }
        Ok(())
    };
    let item = |tokens: &mut Tokens| -> Result<Value, ControlError> {
        let item = tokens.required_front("item number")?;
        let number: u64 = item.trim().trim_start_matches('#').parse().ok().filter(|number| *number > 0).ok_or_else(|| invalid(format!("{item} is not an item's number.")))?;
        Ok(json!(number))
    };
    match action.as_str() {
        "list" => {
            params["all"] = json!(tokens.flag("--all")?);
        }
        "show" => {
            params["item"] = item(tokens)?;
        }
        "add" => {
            match tokens.option("--title")? {
                Some(title) if !title.trim().is_empty() => params["title"] = json!(title),
                _ => return Err(invalid("bots items add needs --title TITLE.")),
            }
            text_option(tokens, &mut params, "--summary", "summary")?;
            text_option(tokens, &mut params, "--asked-by", "askedBy")?;
            params["done"] = json!(tokens.options("--done")?);
            params["start"] = json!(tokens.flag("--start")?);
        }
        "set" => {
            for (option, key) in [("--title", "title"), ("--summary", "summary"), ("--state", "state"), ("--snooze", "snooze"), ("--check-back", "checkBack")] {
                text_option(tokens, &mut params, option, key)?;
            }
            params["done"] = json!(tokens.options("--done")?);
            params["link"] = json!(tokens.options("--link")?);
            params["item"] = item(tokens)?;
        }
        "ask" => {
            match tokens.option("--question")? {
                Some(question) if !question.trim().is_empty() => params["question"] = json!(question),
                _ => return Err(invalid("bots items ask needs --question TEXT.")),
            }
            params["answers"] = json!(tokens.options("--answer")?);
            if let Some(recommend) = tokens.option("--recommend")? {
                let number: u64 = recommend.trim().parse().ok().filter(|number| *number > 0).ok_or_else(|| invalid("--recommend is the recommended answer's number, counted from 1."))?;
                params["recommend"] = json!(number);
            }
            params["item"] = item(tokens)?;
        }
        // PRO-476: ask the owner to approve a run's plan, with the app's three answers; or, once they asked to be
        // asked before it merges, whether it may merge now.
        "plan" => {
            match tokens.option("--run")? {
                Some(run) if !run.trim().is_empty() => params["run"] = json!(run),
                _ => return Err(invalid("bots items plan needs --run RUN: the run `terminalx runs create` made.")),
            }
            text_option(tokens, &mut params, "--note", "question")?;
            if let Some(minutes) = tokens.option("--minutes")? {
                let minutes: u64 = minutes.trim().parse().ok().filter(|minutes| *minutes > 0).ok_or_else(|| invalid("--minutes is a whole number of minutes."))?;
                params["minutes"] = json!(minutes);
            }
            if let Some(recommend) = tokens.option("--recommend")? {
                let number: u64 = recommend.trim().parse().ok().filter(|number| (1..=3).contains(number)).ok_or_else(|| invalid("--recommend is 1 (Approve and start), 2 (Start, but ask before merging) or 3 (Not now)."))?;
                params["recommend"] = json!(number);
            }
            params["item"] = item(tokens)?;
        }
        "ask-merge" => {
            text_option(tokens, &mut params, "--run", "run")?;
            text_option(tokens, &mut params, "--note", "question")?;
            params["item"] = item(tokens)?;
        }
        "check" => {
            let (met, unmet) = (tokens.flag("--met")?, tokens.flag("--unmet")?);
            if met == unmet {
                return Err(invalid("bots items check needs --met or --unmet."));
            }
            params["met"] = json!(met);
            text_option(tokens, &mut params, "--how", "how")?;
            params["item"] = item(tokens)?;
            let line = tokens.required_front("line of done means")?;
            let line: u64 = line.trim().parse().ok().filter(|line| *line > 0).ok_or_else(|| invalid(format!("{line} is not a line's number; lines are counted from 1.")))?;
            params["line"] = json!(line);
        }
        "comment" => {
            match tokens.option("--text")? {
                Some(text) if !text.trim().is_empty() => params["text"] = json!(text),
                _ => return Err(invalid("bots items comment needs --text TEXT.")),
            }
            params["item"] = item(tokens)?;
        }
        "done" => {
            text_option(tokens, &mut params, "--text", "text")?;
            params["item"] = item(tokens)?;
        }
        other => return Err(invalid(format!("Unknown bots items command {other}. Use {ITEM_COMMANDS}."))),
    }
    rpc(&format!("bots.items.{action}"), params, tokens)
}

/// Bounded, self-scheduled bot check-ins (`terminalx bots checkins …`).
fn parse_bot_checkins(tokens: &mut Tokens) -> Result<Action, ControlError> {
    const CHECKIN_COMMANDS: &str = "add, list, run or cancel";
    let action = tokens.required_front(&format!("bots checkins command ({CHECKIN_COMMANDS})"))?;
    let mut params = json!({});
    if let Some(bot) = tokens.option("--bot")? {
        params["bot"] = json!(bot);
    }
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    match action.as_str() {
        "add" => {
            match tokens.option("--title")? {
                Some(title) if !title.trim().is_empty() => params["title"] = json!(title),
                _ => return Err(invalid("bots checkins add needs --title TITLE.")),
            }
            match tokens.option("--prompt")? {
                Some(prompt) if !prompt.trim().is_empty() => params["prompt"] = json!(prompt),
                _ => return Err(invalid("bots checkins add needs --prompt PROMPT.")),
            }
            match tokens.option("--every")? {
                Some(raw) if !raw.trim().is_empty() => {
                    let secs = crate::bots::checkins::parse_every(&raw).map_err(|error| invalid(error.to_string()))?;
                    params["every"] = json!(raw);
                    params["everySeconds"] = json!(secs);
                }
                _ => return Err(invalid("bots checkins add needs --every DURATION (such as 5m or 1h).")),
            }
            match tokens.option("--times")? {
                Some(raw) => {
                    let times: u32 = raw
                        .trim()
                        .parse()
                        .ok()
                        .filter(|n| (crate::bots::checkins::MIN_TIMES..=crate::bots::checkins::MAX_TIMES).contains(n))
                        .ok_or_else(|| {
                            invalid(format!(
                                "--times must be a whole number between {} and {}.",
                                crate::bots::checkins::MIN_TIMES,
                                crate::bots::checkins::MAX_TIMES
                            ))
                        })?;
                    params["times"] = json!(times);
                }
                None => return Err(invalid("bots checkins add needs --times N.")),
            }
            if let Some(session) = tokens.option("--session")? {
                params["session"] = json!(session);
            }
            if tokens.flag("--notify-chat-apps")? {
                params["silentOnChatApps"] = json!(false);
            }
        }
        "list" => {
            if let Some(session) = tokens.option("--session")? {
                params["session"] = json!(session);
            }
            if tokens.flag("--all")? {
                params["all"] = json!(true);
            }
        }
        "run" | "cancel" => {
            let id = tokens.required_front("check-in id")?;
            if id.trim().is_empty() {
                return Err(invalid(format!("bots checkins {action} needs a check-in id.")));
            }
            params["id"] = json!(id);
        }
        other => return Err(invalid(format!("Unknown bots checkins command {other}. Use {CHECKIN_COMMANDS}."))),
    }
    rpc(&format!("bots.checkins.{action}"), params, tokens)
}


/// A bot's suggestion (PRO-477): work it proposes, which changes nothing
/// until its owner presses Start on its Home tab. Only from one of the bot's
/// own sessions, which the app works out from where the command runs.
fn parse_bot_suggest(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let mut params = json!({});
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    for (option, key, what) in [("--title", "title", "what to do, in one line"), ("--why", "why", "why it is worth doing, in one line")] {
        match tokens.option(option)? {
            Some(value) if !value.trim().is_empty() => params[key] = json!(value),
            _ => return Err(invalid(format!("bots suggest needs {option} TEXT: {what}."))),
        }
    }
    rpc("bots.suggest", params, tokens)
}

/// Recurring friction and suggested fixes logged by bots:
/// `bots fix log`, `bots fixes list`, `bots fixes dismiss`, `bots fixes apply`.
fn parse_bot_fixes(tokens: &mut Tokens) -> Result<Action, ControlError> {
    const FIX_COMMANDS: &str = "log, list, dismiss or apply";
    let action = tokens.required_front(&format!("bots fixes command ({FIX_COMMANDS})"))?;
    let mut params = json!({});
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    match action.as_str() {
        "log" => {
            for (option, key, what) in [
                ("--title", "title", "what to fix, in one line"),
                ("--summary", "summary", "one-sentence summary"),
            ] {
                match tokens.option(option)? {
                    Some(value) if !value.trim().is_empty() => params[key] = json!(value),
                    _ => return Err(invalid(format!("bots fix log needs {option} TEXT: {what}."))),
                }
            }
            for (option, key) in [
                ("--project", "project"),
                ("--pr-url", "prUrl"),
                ("--bot", "bot"),
                ("--state", "state"),
            ] {
                if let Some(value) = tokens.option(option)? {
                    params[key] = json!(value);
                }
            }
            if let Some(minutes) = tokens.option("--minutes")? {
                let value: u64 = minutes
                    .trim()
                    .parse()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| invalid("--minutes is a positive whole number of minutes."))?;
                params["minutes"] = json!(value);
            }
            if let Some(diff_file) = tokens.option("--diff-file")? {
                let diff = std::fs::read_to_string(&diff_file)
                    .map_err(|error| invalid(format!("Could not read --diff-file {diff_file}: {error}")))?;
                params["diff"] = json!(diff);
            }
            let files = tokens.options("--file")?;
            if !files.is_empty() {
                params["files"] = json!(files);
            }
            rpc("bots.fixes.log", params, tokens)
        }
        "list" => {
            if let Some(state) = tokens.option("--state")? {
                params["state"] = json!(state);
            }
            if let Some(project) = tokens.option("--project")? {
                params["project"] = json!(project);
            }
            if tokens.flag("--all")? {
                params["all"] = json!(true);
            }
            rpc("bots.fixes.list", params, tokens)
        }
        "dismiss" => {
            let id = tokens.required_front("fix id")?;
            if id.trim().is_empty() {
                return Err(invalid("bots fixes dismiss needs the fix id."));
            }
            params["id"] = json!(id);
            rpc("bots.fixes.dismiss", params, tokens)
        }
        "apply" => {
            if let Some(pr_url) = tokens.option("--pr-url")? {
                params["prUrl"] = json!(pr_url);
            }
            if tokens.flag("--mark-applied")? {
                params["markApplied"] = json!(true);
            }
            let id = tokens.required_front("fix id")?;
            if id.trim().is_empty() {
                return Err(invalid("bots fixes apply needs the fix id."));
            }
            params["id"] = json!(id);
            rpc("bots.fixes.apply", params, tokens)
        }
        other => Err(invalid(format!("Unknown bots fixes command {other}. Use {FIX_COMMANDS}."))),
    }
}

/// A bot's memory (PRO-470): one dated note per line. From a bot's own chat
/// it is that bot's, and the app records each write as the bot's from that
/// chat; from anywhere else `--bot` names the bot. PLACE is `bot` (the
/// default: notes that go with the bot), `personal`, or an organisation the
/// bot works in.
fn parse_bot_memory(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let action = tokens.required_front("bots memory command (add, forget, list or tidy)")?;
    let mut params = json!({});
    for option in ["--bot", "--place"] {
        if let Some(value) = tokens.option(option)? {
            params[&option[2..]] = json!(value);
        }
    }
    if let Some(caller) = calling_session() {
        params["caller"] = caller;
    }
    match action.as_str() {
        "add" | "forget" => {
            if action == "forget" {
                if let Some(number) = tokens.option("--line")? {
                    let number: u64 = number.trim().parse().map_err(|_| invalid("--line needs the note's line number, as `terminalx bots memory list` shows it."))?;
                    params["number"] = json!(number);
                }
            }
            let note = tokens.required_front(if action == "add" { "note" } else { "note to forget" })?;
            if note.trim().is_empty() {
                return Err(invalid(format!("bots memory {action} needs the note's text.")));
            }
            params[if action == "add" { "text" } else { "line" }] = json!(note);
            rpc(&format!("bots.memory.{action}"), params, tokens)
        }
        "list" => rpc("bots.memory.list", params, tokens),
        // One whole tidy (PRO-477): notes merged and removed, recorded as one change.
        "tidy" => {
            let plan = tokens.option("--plan")?.ok_or_else(|| invalid("bots memory tidy needs --plan JSON: the notes to merge and to remove, by line number and text."))?;
            let plan: Value = serde_json::from_str(&plan).map_err(|error| invalid(format!("--plan is not JSON: {error}.")))?;
            params["plan"] = plan;
            rpc("bots.memory.tidy", params, tokens)
        }
        other => Err(invalid(format!("Unknown bots memory command {other}. Use add, forget, list or tidy."))),
    }
}

/// Automations (`terminalx automations …`): create, list, inspect, update,
/// toggle, run now, or delete automations through the live TerminalX app.
fn parse_automations(
    tokens: &mut Tokens,
    stdin: &mut dyn FnMut() -> Result<String, ControlError>,
) -> Result<Action, ControlError> {
    let command = tokens.required_front(
        "automations command (list, show, runs, create, update, enable, disable, run or delete)",
    )?;
    match command.as_str() {
        "list" => {
            let project = tokens.option("--project")?;
            let include_duties = tokens.flag("--include-duties")?;
            rpc(
                "automations.list",
                json!({ "project": project, "includeDuties": include_duties }),
                tokens,
            )
        }
        "show" => {
            let automation = tokens.required_front("automation id or name")?;
            rpc("automations.show", json!({ "automation": automation }), tokens)
        }
        "runs" => {
            let limit = tokens
                .option("--limit")?
                .map(|raw| {
                    raw.trim()
                        .parse::<u64>()
                        .ok()
                        .filter(|&n| (1..=100).contains(&n))
                        .ok_or_else(|| invalid("--limit must be an integer from 1 to 100."))
                })
                .transpose()?;
            let automation = tokens.required_front("automation id or name")?;
            rpc(
                "automations.runs",
                json!({ "automation": automation, "limit": limit }),
                tokens,
            )
        }
        "enable" | "disable" => {
            let automation = tokens.required_front("automation id or name")?;
            rpc(
                "automations.setEnabled",
                json!({ "automation": automation, "enabled": command == "enable" }),
                tokens,
            )
        }
        "run" => {
            let automation = tokens.required_front("automation id or name")?;
            tokens.finish()?;
            Ok(Action::Rpc {
                command: "automations.run".into(),
                params: json!({ "automation": automation }),
                timeout: Duration::from_secs(60),
            })
        }
        "delete" => {
            let automation = tokens.required_front("automation id or name")?;
            rpc("automations.delete", json!({ "automation": automation }), tokens)
        }
        "create" | "update" => {
            let is_update = command == "update";
            let from = tokens.option("--from")?;
            let name = tokens.option("--name")?;
            let project = tokens.option("--project")?;
            let project_path = tokens.option("--project-path")?;
            let agent = tokens.option("--agent")?;
            let harness = tokens.option("--harness")?;
            let prompt_inline = tokens.option("--prompt")?;
            let prompt_file = tokens.option("--prompt-file")?;
            let model = tokens.option("--model")?;
            let effort = tokens.option("--effort")?;
            let mode = tokens.option("--mode")?;
            let workspace = tokens.option("--workspace")?;
            let session_id = tokens.option("--session")?;
            let reuse_session = tokens.flag("--reuse-session")?;
            let base_ref = tokens.option("--base-ref")?;
            let archive_on_complete = tokens.flag("--archive-on-complete")?;
            let keep_latest_run_visible = tokens.flag("--keep-latest-run-visible")?;
            let enabled_flag = tokens.flag("--enabled")?;
            let disabled_flag = tokens.flag("--disabled")?;
            let schedule_json = tokens.option("--schedule")?;
            let preset = tokens.option("--preset")?;
            let cron = tokens.option("--cron")?;
            let once = tokens.option("--once")?;
            let hour = tokens.option("--hour")?;
            let minute = tokens.option("--minute")?;
            let weekdays_raw = tokens.options("--weekday")?;
            let timezone = tokens.option("--timezone")?;
            let event_trigger_json = tokens.option("--event-trigger")?;
            let issue_trigger_json = tokens.option("--issue-trigger")?;
            let pr_repo = tokens.option("--pr-repo")?;
            let pr_events_raw = tokens.options("--pr-event")?;
            let pr_base = tokens.option("--pr-base")?;
            let pr_author = tokens.option("--pr-author")?;
            let pr_labels_raw = tokens.options("--pr-label")?;
            let pr_draft = tokens.option("--pr-draft")?;
            let pr_from_forks = tokens.flag("--pr-from-forks")?;
            let poll_interval = tokens.option("--poll-interval")?;
            let max_runs_per_tick = tokens.option("--max-runs-per-tick")?;
            let max_runs_per_day = tokens.option("--max-runs-per-day")?;
            let precheck_cmd = tokens.option("--precheck")?;
            let precheck_timeout = tokens.option("--precheck-timeout")?;
            let run_timeout = tokens.option("--run-timeout")?;
            let missed_run_grace = tokens.option("--missed-run-grace")?;
            let automation_id = if is_update {
                Some(tokens.required_front("automation id or name")?)
            } else {
                None
            };
            tokens.finish()?;

            if enabled_flag && disabled_flag {
                return Err(invalid("Pass --enabled or --disabled, not both."));
            }
            if agent.is_some() && harness.is_some() {
                return Err(invalid("Pass --agent or --harness, not both."));
            }
            if project.is_some() && project_path.is_some() {
                return Err(invalid("Pass --project or --project-path, not both."));
            }
            if prompt_inline.is_some() && prompt_file.is_some() {
                return Err(invalid("Pass --prompt or --prompt-file, not both."));
            }
            if event_trigger_json.is_some() && pr_repo.is_some() {
                return Err(invalid("Pass --event-trigger or --pr-repo, not both."));
            }
            let schedule_modes = [schedule_json.is_some(), preset.is_some(), cron.is_some(), once.is_some()]
                .into_iter()
                .filter(|&set| set)
                .count();
            if schedule_modes > 1 {
                return Err(invalid("Choose only one of --schedule, --preset, --cron, or --once."));
            }
            if from.as_deref() == Some("-") && prompt_file.as_deref() == Some("-") {
                return Err(invalid("Only one of --from or --prompt-file can read from stdin (`-`)."));
            }
            if preset.is_none() && (hour.is_some() || minute.is_some() || !weekdays_raw.is_empty()) {
                return Err(invalid("--hour, --minute, and --weekday require --preset."));
            }
            if timezone.is_some() && preset.is_none() && cron.is_none() && once.is_none() {
                return Err(invalid("--timezone requires --preset, --cron, or --once."));
            }
            if pr_repo.is_none()
                && (!pr_events_raw.is_empty()
                    || pr_base.is_some()
                    || pr_author.is_some()
                    || !pr_labels_raw.is_empty()
                    || pr_draft.is_some()
                    || pr_from_forks
                    || poll_interval.is_some()
                    || max_runs_per_tick.is_some()
                    || max_runs_per_day.is_some())
            {
                return Err(invalid(
                    "PR trigger and polling flags (--pr-event, --pr-base, --pr-author, --pr-label, --pr-draft, --pr-from-forks, --poll-interval, --max-runs-per-tick, --max-runs-per-day) require --pr-repo.",
                ));
            }
            if precheck_timeout.is_some() && precheck_cmd.is_none() {
                return Err(invalid("--precheck-timeout requires --precheck."));
            }

            let mut params = if let Some(source) = from.as_deref() {
                let text = if source == "-" {
                    stdin()?
                } else {
                    std::fs::read_to_string(source)
                        .map_err(|e| invalid(format!("Could not read --from {source}: {e}")))?
                };
                let parsed: Value = serde_json::from_str(&text)
                    .map_err(|e| invalid(format!("--from {source} is not valid JSON: {e}")))?;
                match parsed {
                    Value::Object(map) => map,
                    _ => return Err(invalid("--from must contain a JSON object.")),
                }
            } else {
                serde_json::Map::new()
            };

            if let Some(id) = automation_id {
                params.insert("automation".into(), json!(id));
            }
            if let Some(v) = name {
                params.insert("name".into(), json!(v));
            }
            if let Some(v) = project {
                params.remove("projectPath");
                params.insert("project".into(), json!(v));
            }
            if let Some(v) = project_path {
                params.remove("project");
                params.insert("projectPath".into(), json!(v));
            }
            if let Some(v) = harness.or(agent) {
                params.remove("agent");
                params.insert("harness".into(), json!(v));
            }
            let prompt = match (prompt_inline, prompt_file.as_deref()) {
                (Some(text), None) => Some(text),
                (None, Some("-")) => Some(stdin()?),
                (None, Some(path)) => Some(
                    std::fs::read_to_string(path)
                        .map_err(|e| invalid(format!("Could not read --prompt-file {path}: {e}")))?,
                ),
                _ => None,
            };
            if let Some(v) = prompt {
                params.insert("prompt".into(), json!(v));
            }
            if let Some(v) = model {
                params.insert("model".into(), json!(v));
            }
            if let Some(v) = effort {
                params.insert("effort".into(), json!(v));
            }
            if let Some(v) = mode {
                params.insert("mode".into(), json!(v));
            }
            if let Some(v) = workspace {
                if !matches!(v.as_str(), "newWorktree" | "session") {
                    return Err(invalid("--workspace must be `newWorktree` or `session`."));
                }
                params.insert("workspace".into(), json!(v));
            }
            if let Some(v) = session_id {
                params.insert("sessionId".into(), json!(v));
            }
            if reuse_session {
                params.insert("reuseSession".into(), json!(true));
            }
            if let Some(v) = base_ref {
                params.insert("baseRef".into(), json!(v));
            }
            if archive_on_complete {
                params.insert("archiveOnComplete".into(), json!(true));
            }
            if keep_latest_run_visible {
                params.insert("keepLatestRunVisible".into(), json!(true));
            }
            if enabled_flag {
                params.insert("enabled".into(), json!(true));
            } else if disabled_flag {
                params.insert("enabled".into(), json!(false));
            }

            let parse_u32_opt = |raw: Option<String>, flag: &str| -> Result<Option<u32>, ControlError> {
                raw.map(|text| {
                    text.trim()
                        .parse::<u32>()
                        .map_err(|_| invalid(format!("{flag} must be a non-negative integer.")))
                })
                .transpose()
            };

            if let Some(raw) = schedule_json {
                let parsed: Value = serde_json::from_str(&raw)
                    .map_err(|e| invalid(format!("--schedule is not valid JSON: {e}")))?;
                params.insert("schedule".into(), parsed);
            } else if let Some(preset_val) = preset {
                if !matches!(preset_val.as_str(), "hourly" | "daily" | "weekdays" | "weekly") {
                    return Err(invalid("--preset must be hourly, daily, weekdays, or weekly."));
                }
                let hour_num = parse_u32_opt(hour, "--hour")?;
                let minute_num = parse_u32_opt(minute, "--minute")?;
                let weekdays: Vec<String> = weekdays_raw
                    .iter()
                    .flat_map(|item| item.split(','))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                let mut sched = json!({
                    "kind": "preset",
                    "preset": preset_val,
                    "timezone": timezone.unwrap_or_else(|| "UTC".into()),
                });
                if let Some(h) = hour_num {
                    sched["hour"] = json!(h);
                }
                if let Some(m) = minute_num {
                    sched["minute"] = json!(m);
                }
                if !weekdays.is_empty() {
                    sched["weekdays"] = json!(weekdays);
                }
                params.insert("schedule".into(), sched);
            } else if let Some(cron_expr) = cron {
                params.insert(
                    "schedule".into(),
                    json!({
                        "kind": "cron",
                        "cron": cron_expr,
                        "timezone": timezone.unwrap_or_else(|| "UTC".into()),
                    }),
                );
            } else if let Some(once_at) = once {
                params.insert(
                    "schedule".into(),
                    json!({
                        "kind": "once",
                        "dtstart": once_at,
                        "timezone": timezone.unwrap_or_else(|| "UTC".into()),
                    }),
                );
            }

            let poll_minutes = parse_u32_opt(poll_interval, "--poll-interval")?;
            let max_per_tick = parse_u32_opt(max_runs_per_tick, "--max-runs-per-tick")?;
            let max_per_day = parse_u32_opt(max_runs_per_day, "--max-runs-per-day")?;

            if let Some(raw) = event_trigger_json {
                let parsed: Value = serde_json::from_str(&raw)
                    .map_err(|e| invalid(format!("--event-trigger is not valid JSON: {e}")))?;
                params.insert("eventTrigger".into(), parsed);
            } else if let Some(repo) = pr_repo {
                let events: Vec<String> = if pr_events_raw.is_empty() {
                    vec!["opened".into(), "pushed".into()]
                } else {
                    let parsed: Vec<String> = pr_events_raw
                        .iter()
                        .flat_map(|item| item.split(','))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    for ev in &parsed {
                        if !matches!(
                            ev.as_str(),
                            "opened" | "pushed" | "updated" | "closed" | "reviewRequested" | "checkFailed"
                        ) {
                            return Err(invalid(format!(
                                "Unknown --pr-event `{ev}`. Use opened, pushed, updated, closed, reviewRequested, or checkFailed."
                            )));
                        }
                    }
                    parsed
                };
                let labels: Vec<String> = pr_labels_raw
                    .iter()
                    .flat_map(|item| item.split(','))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                let draft_val = match pr_draft.as_deref().map(str::trim) {
                    None => None,
                    Some("true") => Some(true),
                    Some("false") => Some(false),
                    Some(other) => {
                        return Err(invalid(format!("--pr-draft must be `true` or `false`, got `{other}`.")))
                    }
                };
                let mut source = json!({
                    "kind": "githubPullRequest",
                    "repo": repo,
                    "events": events,
                    "labels": labels,
                    "fromForks": pr_from_forks,
                });
                if let Some(b) = pr_base {
                    source["base"] = json!(b);
                }
                if let Some(a) = pr_author {
                    source["author"] = json!(a);
                }
                if let Some(d) = draft_val {
                    source["draft"] = json!(d);
                }
                let mut trigger = json!({
                    "source": source,
                    "pollIntervalMinutes": poll_minutes.unwrap_or(5),
                    "maxRunsPerTick": max_per_tick.unwrap_or(3),
                });
                if let Some(cap) = max_per_day {
                    trigger["maxRunsPerDay"] = json!(cap);
                }
                params.insert("eventTrigger".into(), trigger);
            }

            if let Some(raw) = issue_trigger_json {
                let parsed: Value = serde_json::from_str(&raw)
                    .map_err(|e| invalid(format!("--issue-trigger is not valid JSON: {e}")))?;
                params.insert("issueTrigger".into(), parsed);
            }

            if let Some(cmd_str) = precheck_cmd {
                let mut precheck = json!({ "command": cmd_str });
                if let Some(secs) = parse_u32_opt(precheck_timeout, "--precheck-timeout")? {
                    precheck["timeoutSeconds"] = json!(secs);
                }
                params.insert("precheck".into(), precheck);
            }
            if let Some(mins) = parse_u32_opt(run_timeout, "--run-timeout")? {
                params.insert("runTimeoutMinutes".into(), json!(mins));
            }
            if let Some(mins) = parse_u32_opt(missed_run_grace, "--missed-run-grace")? {
                params.insert("missedRunGraceMinutes".into(), json!(mins));
            }

            Ok(Action::Rpc {
                command: format!("automations.{command}"),
                params: Value::Object(params),
                timeout: Duration::from_secs(60),
            })
        }
        other => Err(invalid(format!(
            "Unknown automations command {other}. Use list, show, runs, create, update, enable, disable, run or delete."
        ))),
    }
}

/// Orchestration runs: a lead's plan of pieces, and the workers started for
/// them. Approving a run is not here: a person does that in the app.
fn parse_runs(tokens: &mut Tokens, stdin: &mut dyn FnMut() -> Result<String, ControlError>) -> Result<Action, ControlError> {
    let command = tokens.required_front("runs command (create, start, show, list, stop, check-failed, merge, send-back, take-over, finish, widen, note, skip or cleanup)")?;
    // Where the command runs: the lead of a new run, and the run meant when none is named.
    let caller = calling_session();
    match command.as_str() {
        "create" => {
            let from = tokens.option("--from")?.ok_or_else(|| invalid("Missing --from PLAN: the plan's JSON file, or - for standard input."))?;
            let lead = tokens.option("--lead")?;
            if lead.as_deref().is_some_and(|lead| lead.trim().is_empty()) {
                return Err(invalid("--lead needs a session."));
            }
            if lead.as_deref().is_some_and(is_cloud_key) {
                return Err(invalid("--lead names a session on this computer; a run's workers are local sessions."));
            }
            tokens.finish()?;
            let text = if from == "-" { stdin()? } else { std::fs::read_to_string(&from).map_err(|error| invalid(format!("Could not read --from {from}: {error}")))? };
            // Refused here with the file's own line: the app would only see what was parsed.
            let plan: Value = serde_json::from_str(&text).map_err(|error| ControlError::new("plan_invalid", format!("The plan in {from} is not JSON: {error}."), Some("A plan is a JSON object with `goal` and `pieces`. See `terminalx skills get terminalx-cli`.".into())))?;
            Ok(Action::Rpc { command: "runs.create".into(), params: json!({"plan": plan, "lead": lead, "caller": caller}), timeout: Duration::from_secs(30) })
        }
        "list" => {
            let lead = tokens.option("--lead")?;
            let all = tokens.flag("--all")?;
            rpc("runs.list", json!({"lead": lead, "all": all}), tokens)
        }
        "show" | "start" | "stop" => {
            let run = tokens.take_front();
            tokens.finish()?;
            // A start makes a worktree and a session for every ready piece before it answers.
            let timeout = if command == "start" { RUN_START_TIMEOUT } else { Duration::from_secs(60) };
            Ok(Action::Rpc { command: format!("runs.{command}"), params: json!({"run": run, "caller": caller}), timeout })
        }
        // A piece's worker said `done` and its done-check did not hold: the piece takes the next step of the ladder.
        "check-failed" => {
            let piece = tokens.required_front("piece id")?;
            let run = tokens.option("--run")?;
            let output = tokens.option("--output")?;
            let reason = tokens.option("--reason")?;
            tokens.finish()?;
            let output = match output.as_deref() {
                Some("-") => Some(stdin()?),
                Some(path) => Some(std::fs::read_to_string(path).map_err(|error| invalid(format!("Could not read --output {path}: {error}")))?),
                None => None,
            };
            // What the next worker is told failed: the reason in a line, then what the check printed.
            let said: Vec<String> = [reason, output].into_iter().flatten().map(|text| text.trim().to_string()).filter(|text| !text.is_empty()).collect();
            if said.is_empty() {
                return Err(invalid("Say what failed: --output FILE (or - for standard input) with what the check printed, --reason TEXT, or both. The next worker is given it."));
            }
            Ok(Action::Rpc { command: "runs.checkFailed".into(), params: json!({"run": run, "piece": piece, "output": said.join("\n"), "caller": caller}), timeout: RUN_START_TIMEOUT })
        }
        // Every accepted piece into the lead's branch, in dependency order. It runs the integration
        // check after each merge, so it answers when those have run.
        "merge" => {
            let skip = tokens.options("--skip")?;
            if skip.iter().any(|piece| piece.trim().is_empty()) {
                return Err(invalid("--skip needs a piece id."));
            }
            let recheck = tokens.flag("--recheck")?;
            let run = tokens.take_front();
            tokens.finish()?;
            Ok(Action::Rpc { command: "runs.merge".into(), params: json!({"run": run, "skip": skip, "recheck": recheck, "caller": caller}), timeout: RUN_MERGE_TIMEOUT })
        }
        // A piece whose accepted result conflicts or failed the integration check goes back to its worker.
        "send-back" => {
            let piece = tokens.required_front("piece id")?;
            let run = tokens.option("--run")?;
            tokens.finish()?;
            Ok(Action::Rpc { command: "runs.sendBack".into(), params: json!({"run": run, "piece": piece, "caller": caller}), timeout: RUN_START_TIMEOUT })
        }
        // A blocked piece (PRO-361): the lead finishes it, a fresh worker tries it with more files,
        // its worker is sent a note, or it is left out. `finish` checks what the lead committed.
        "take-over" | "finish" | "skip" => {
            let piece = tokens.required_front("piece id")?;
            let run = tokens.option("--run")?;
            tokens.finish()?;
            // Finishing runs the piece's commands in the lead's checkout; widening starts a worker.
            let (name, timeout) = match command.as_str() {
                "take-over" => ("runs.takeOver", Duration::from_secs(60)),
                "finish" => ("runs.finish", RUN_MERGE_TIMEOUT),
                _ => ("runs.skip", Duration::from_secs(60)),
            };
            Ok(Action::Rpc { command: name.into(), params: json!({"run": run, "piece": piece, "caller": caller}), timeout })
        }
        "widen" => {
            let piece = tokens.required_front("piece id")?;
            let own = tokens.options("--own")?;
            if own.iter().any(|path| path.trim().is_empty()) {
                return Err(invalid("--own needs a path."));
            }
            let run = tokens.option("--run")?;
            tokens.finish()?;
            Ok(Action::Rpc { command: "runs.widen".into(), params: json!({"run": run, "piece": piece, "own": own, "caller": caller}), timeout: RUN_START_TIMEOUT })
        }
        "note" => {
            let piece = tokens.required_front("piece id")?;
            let text = tokens.option("--text")?;
            let file = tokens.option("--text-file")?;
            let run = tokens.option("--run")?;
            tokens.finish()?;
            let text = match (text, file.as_deref()) {
                (Some(text), None) => text,
                (None, Some("-")) => stdin()?,
                (None, Some(path)) => std::fs::read_to_string(path).map_err(|error| invalid(format!("Could not read --text-file {path}: {error}")))?,
                (Some(_), Some(_)) => return Err(invalid("Give the note once: --text TEXT or --text-file FILE.")),
                (None, None) => return Err(invalid("Say what the worker should know: --text TEXT, or --text-file FILE (- for standard input).")),
            };
            if text.trim().is_empty() {
                return Err(invalid("The note is empty."));
            }
            Ok(Action::Rpc { command: "runs.note".into(), params: json!({"run": run, "piece": piece, "text": text, "caller": caller}), timeout: Duration::from_secs(60) })
        }
        // The workers' worktrees, once their work is merged. Explicit: nothing goes without --yes.
        "cleanup" => {
            let confirmed = tokens.flag("--yes")?;
            let run = tokens.take_front();
            tokens.finish()?;
            Ok(Action::Rpc { command: "runs.cleanup".into(), params: json!({"run": run, "confirmed": confirmed, "caller": caller}), timeout: RUN_START_TIMEOUT })
        }
        other => Err(invalid(format!("Unknown runs command {other}. Use create, start, show, list, stop, check-failed, merge, send-back, take-over, finish, widen, note, skip or cleanup."))),
    }
}

/// Starting a run creates a worktree and a session for each ready piece.
const RUN_START_TIMEOUT: Duration = Duration::from_secs(300);
/// A merge runs the integration check after each piece and every done-check at the end, each
/// for up to half an hour. The pass goes on in the app when the command gives up waiting.
const RUN_MERGE_TIMEOUT: Duration = Duration::from_secs(4 * 60 * 60);

/// A pipeline step pushes, opens a pull request or asks GitHub to merge
/// before it answers.
const PIPELINE_TIMEOUT: Duration = Duration::from_secs(180);

fn rpc(command: &str, params: Value, tokens: &mut Tokens) -> Result<Action, ControlError> {
    tokens.finish()?;
    Ok(Action::Rpc {
        command: command.into(),
        params,
        timeout: Duration::from_secs(if command == "worktrees.delete" { 480 } else { 30 }),
    })
}

fn expect_word(tokens: &mut Tokens, expected: &str, group: &str) -> Result<(), ControlError> {
    let actual = tokens.required_front(&format!("{group} command"))?;
    if actual == expected {
        Ok(())
    } else {
        Err(invalid(format!("Unknown {group} command {actual}.")))
    }
}

pub(crate) fn invalid(message: impl Into<String>) -> ControlError {
    ControlError::new(
        "invalid_arguments",
        message,
        Some("Run terminalx --help and correct the named argument.".into()),
    )
}

pub(crate) struct Tokens {
    pub(crate) values: Vec<String>,
}

impl Tokens {
    pub(crate) fn new(args: &[String]) -> Self {
        Self {
            values: args.to_vec(),
        }
    }

    pub(crate) fn take_front(&mut self) -> Option<String> {
        (!self.values.is_empty()).then(|| self.values.remove(0))
    }

    pub(crate) fn required_front(&mut self, label: &str) -> Result<String, ControlError> {
        self.take_front()
            .ok_or_else(|| invalid(format!("Missing {label}.")))
    }

    pub(crate) fn flag(&mut self, name: &str) -> Result<bool, ControlError> {
        let positions: Vec<_> = self
            .values
            .iter()
            .enumerate()
            .filter_map(|(i, value)| (value == name).then_some(i))
            .collect();
        if positions.len() > 1 {
            return Err(invalid(format!("{name} may be passed only once.")));
        }
        if let Some(position) = positions.first() {
            self.values.remove(*position);
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub(crate) fn option(&mut self, name: &str) -> Result<Option<String>, ControlError> {
        let positions: Vec<_> = self
            .values
            .iter()
            .enumerate()
            .filter_map(|(i, value)| (value == name).then_some(i))
            .collect();
        if positions.len() > 1 {
            return Err(invalid(format!("{name} may be passed only once.")));
        }
        let Some(position) = positions.first().copied() else {
            return Ok(None);
        };
        if position + 1 >= self.values.len() {
            return Err(invalid(format!("{name} needs a value.")));
        }
        self.values.remove(position);
        Ok(Some(self.values.remove(position)))
    }

    /// Whether the flag `name` was passed, without consuming it.
    pub(crate) fn peek_flag(&self, name: &str) -> bool {
        self.values.iter().any(|value| value == name)
    }

    /// The value `name` would take, without consuming it.
    pub(crate) fn peek_option(&self, name: &str) -> Option<String> {
        let position = self.values.iter().position(|value| value == name)?;
        self.values.get(position + 1).cloned()
    }

    /// Every value of an option that may be repeated, in the order given.
    pub(crate) fn options(&mut self, name: &str) -> Result<Vec<String>, ControlError> {
        let mut values = Vec::new();
        while let Some(position) = self.values.iter().position(|value| value == name) {
            if position + 1 >= self.values.len() {
                return Err(invalid(format!("{name} needs a value.")));
            }
            self.values.remove(position);
            values.push(self.values.remove(position));
        }
        Ok(values)
    }

    pub(crate) fn required_option(&mut self, name: &str) -> Result<String, ControlError> {
        self.option(name)?
            .ok_or_else(|| invalid(format!("Missing {name}.")))
    }

    pub(crate) fn option_u64(&mut self, name: &str) -> Result<Option<u64>, ControlError> {
        self.option(name)?
            .map(|value| {
                value
                    .parse::<u64>()
                    .map_err(|_| invalid(format!("{name} must be a non-negative integer.")))
            })
            .transpose()
    }

    pub(crate) fn finish(&self) -> Result<(), ControlError> {
        if self.values.is_empty() {
            Ok(())
        } else {
            Err(invalid(format!("Unexpected argument {}.", self.values[0])))
        }
    }
}

#[cfg(test)]
mod tests {
    fn configuration_reads_select_a_project() {
        assert_eq!(rpc_of(&["config", "show"]).0, "config.show");
        let (command, params, _) = rpc_of(&["config", "show", "--project", "app", "--json"]);
        assert_eq!(command, "config.show");
        assert_eq!(params["project"], "app");
    }

    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    thread_local! {
        /// What `calling_session` answers: nothing, unless a test says the
        /// command runs in a session.
        pub(super) static CALLING_SESSION: std::cell::RefCell<Option<Value>> = const { std::cell::RefCell::new(None) };
    }

    fn a_new_session_names_who_started_it_and_a_leads_workers_are_listed_and_stopped() {
        let create = ["sessions", "create", "--project", "p", "--agent", "claude", "--prompt", "go"];
        let quick = ["sessions", "create", "--quick", "--agent", "claude", "--prompt", "go"];
        let issue = ["sessions", "create", "--project", "p", "--agent", "claude", "--issue", "42"];
        let with = |base: &[&'static str], extra: &[&'static str]| rpc_of(&[base, extra].concat()).1;
        for base in [&create[..], &quick, &issue] {
            // Run outside a session, the request says nothing of a parent.
            let plain = with(base, &[]);
            for key in ["parent", "noParent", "caller"] { assert!(plain.get(key).is_none(), "{key} in {plain}"); }
            // Run inside one, it says which, and the app records it.
            let caller = json!({"session": "lead", "tab": "lead-tab"});
            CALLING_SESSION.with(|calling| *calling.borrow_mut() = Some(caller.clone()));
            let inside = with(base, &[]);
            let named = with(base, &["--parent", "0198c"]);
            let nobody = with(base, &["--no-parent"]);
            CALLING_SESSION.with(|calling| *calling.borrow_mut() = None);
            assert_eq!(inside["caller"], caller);
            assert!(inside.get("parent").is_none() && inside.get("noParent").is_none());
            // The named parent goes with the caller, whose tab is recorded when they are the same session.
            assert_eq!((&named["parent"], &named["caller"]), (&json!("0198c"), &caller));
            // Nobody is recorded as its parent; where it ran is still said.
            assert_eq!((&nobody["noParent"], &nobody["caller"]), (&json!(true), &caller));
            assert!(nobody.get("parent").is_none());
            assert_eq!(with(base, &["--parent", "0198c"])["parent"], "0198c");
            for refused in [&["--parent", "0198c", "--no-parent"][..], &["--parent", ""], &["--parent"], &["--parent", "cloud:org:ws:s"]] {
                assert_eq!(parse(&args(&[base, refused].concat())).unwrap_err().code, "invalid_arguments", "{refused:?}");
            }
        }
        // A cloud session records none, and says so rather than dropping the flag.
        let cloud = ["sessions", "create", "--project", "cloud:org:github.com/acme/api", "--prompt", "go"];
        assert!(parse(&args(&[&cloud[..], &["--parent", "0198c"]].concat())).unwrap_err().message.contains("records no parent"));
        assert_eq!(rpc_of(&[&cloud[..], &["--no-parent"]].concat()).0, "cloud.sessions.create");

        // The help and the guide both name the field's flags and the two commands.
        for text in [help_text(), GUIDE.to_string()] {
            for named in ["--parent", "--no-parent", "sessions list --children-of", "sessions stop --children-of"] {
                assert!(text.contains(named), "{named}");
            }
        }
        assert!(GUIDE.contains("parent_not_found") && GUIDE.contains("`parent`"));

        // Commands of their own: an older runtime refuses them instead of listing every session.
        assert_eq!(rpc_of(&["sessions", "list", "--children-of", "0198c", "--json"]), ("sessions.children".into(), json!({"childrenOf": "0198c"}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["sessions", "stop", "--children-of", "0198c"]), ("sessions.stop".into(), json!({"childrenOf": "0198c"}), Duration::from_secs(30)));
        for refused in [
            &["sessions", "list", "--children-of", "0198c", "--project", "p"][..], &["sessions", "list", "--children-of", "0198c", "--worktree", "w"],
            &["sessions", "list", "--children-of", "0198c", "--quick"], &["sessions", "list", "--children-of", "0198c", "--archived"],
            &["sessions", "list", "--children-of", "0198c", "--cloud"], &["sessions", "list", "--children-of", "cloud:org:ws:s"],
            &["sessions", "list", "--children-of"], &["sessions", "list", "--children-of", ""],
            // Stopping is always of one lead's workers: never of everything, and never of a session by position.
            &["sessions", "stop"], &["sessions", "stop", "0198c"], &["sessions", "stop", "--children-of", "0198c", "extra"],
        ] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
    }

    fn runs_are_created_from_a_plan_file_and_driven_by_id_or_from_inside_their_lead() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("plan.json");
        let plan = json!({"goal": "Move settings reads", "pieces": [{"id": "a", "title": "A", "kind": "code", "doneChecks": [{"type": "command", "run": "cargo t"}]}]});
        std::fs::write(&path, plan.to_string()).unwrap();
        let path = path.to_str().unwrap();

        // Outside a session the request names no caller; the app then asks for --lead.
        let (command, params, _) = rpc_of(&["runs", "create", "--from", path, "--json"]);
        assert_eq!((command.as_str(), params), ("runs.create", json!({"plan": plan, "lead": null, "caller": null})));
        assert_eq!(rpc_of(&["runs", "create", "--from", path, "--lead", "0198c"]).1["lead"], "0198c");
        // Inside one, the session and tab it runs in lead the run, and name it when no run is named.
        let caller = json!({"session": "lead", "tab": "lead-tab"});
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = Some(caller.clone()));
        let inside = rpc_of(&["runs", "create", "--from", path]).1;
        let unnamed = rpc_of(&["runs", "start"]);
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = None);
        assert_eq!(inside["caller"], caller);
        assert_eq!((unnamed.0.as_str(), unnamed.1, unnamed.2), ("runs.start", json!({"run": null, "caller": caller}), Duration::from_secs(300)));

        // The plan may come on standard input.
        let mut stdin = || Ok(plan.to_string());
        let Action::Rpc { params, .. } = parse_with_stdin(&args(&["runs", "create", "--from", "-"]), &mut stdin).unwrap().action else { panic!("expected rpc") };
        assert_eq!(params["plan"], plan);

        for (words, command) in [(&["runs", "show", "01a1"][..], "runs.show"), (&["runs", "start", "01a1"], "runs.start"), (&["runs", "stop", "01a1", "--json"], "runs.stop")] {
            let (sent, params, _) = rpc_of(words);
            assert_eq!((sent.as_str(), params), (command, json!({"run": "01a1", "caller": null})));
        }
        assert_eq!(rpc_of(&["runs", "list"]), ("runs.list".into(), json!({"lead": null, "all": false}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["runs", "list", "--lead", "0198c", "--all"]).1, json!({"lead": "0198c", "all": true}));

        // A plan that cannot be read is refused here, with the file's own line; nothing is sent.
        std::fs::write(dir.path().join("broken.json"), "{\n  \"goal\": \"x\",\n  pieces\n}").unwrap();
        let broken = parse(&args(&["runs", "create", "--from", dir.path().join("broken.json").to_str().unwrap()])).unwrap_err();
        assert_eq!(broken.code, "plan_invalid");
        assert!(broken.message.contains("is not JSON") && broken.message.contains("line 3"), "{}", broken.message);
        let missing = parse(&args(&["runs", "create", "--from", &format!("{path}.missing")])).unwrap_err();
        assert!(missing.code == "invalid_arguments" && missing.message.contains("Could not read --from"), "{}", missing.message);
        for refused in [
            &["runs"][..], &["runs", "create"], &["runs", "create", "--from"], &["runs", "create", "--from", path, "--lead", ""],
            &["runs", "create", "--from", path, "--lead", "cloud:org-a:ws-1:s1"], &["runs", "create", "--from", path, "extra"],
            &["runs", "start", "01a1", "extra"], &["runs", "list", "01a1"], &["runs", "approve", "01a1"], &["runs", "pause"],
        ] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        // A lead does not approve its own plan: there is no such command, and the guide says so.
        assert!(parse(&args(&["runs", "approve", "01a1"])).unwrap_err().message.contains("Use create, start, show, list, stop, check-failed, merge, send-back, take-over, finish, widen, note, skip or cleanup"));

        // A failed done-check names the piece and carries what the check printed.
        std::fs::write(dir.path().join("check.log"), "test control::tests::reads_default ... FAILED\n").unwrap();
        let log = dir.path().join("check.log");
        let (command, params, timeout) = rpc_of(&["runs", "check-failed", "cli", "--run", "01a1", "--output", log.to_str().unwrap(), "--reason", "exit 101", "--json"]);
        assert_eq!((command.as_str(), params, timeout), ("runs.checkFailed", json!({"run": "01a1", "piece": "cli", "output": "exit 101\ntest control::tests::reads_default ... FAILED", "caller": null}), Duration::from_secs(300)));
        assert_eq!(rpc_of(&["runs", "check-failed", "cli", "--reason", "the list misses two call sites"]).1, json!({"run": null, "piece": "cli", "output": "the list misses two call sites", "caller": null}));
        let mut printed = || Ok("FAILED on stdin\n".to_string());
        let Action::Rpc { params, .. } = parse_with_stdin(&args(&["runs", "check-failed", "cli", "--output", "-"]), &mut printed).unwrap().action else { panic!("expected rpc") };
        assert_eq!(params["output"], "FAILED on stdin");
        // Merge, send-back and cleanup: the lead's own, in its session or by run.
        assert_eq!(rpc_of(&["runs", "merge", "--json"]), ("runs.merge".into(), json!({"run": null, "skip": [], "recheck": false, "caller": null}), Duration::from_secs(4 * 60 * 60)));
        assert_eq!(rpc_of(&["runs", "merge", "01a1", "--skip", "cli", "--skip", "docs", "--recheck"]).1, json!({"run": "01a1", "skip": ["cli", "docs"], "recheck": true, "caller": null}));
        assert_eq!(rpc_of(&["runs", "send-back", "cli", "--run", "01a1"]), ("runs.sendBack".into(), json!({"run": "01a1", "piece": "cli", "caller": null}), Duration::from_secs(300)));
        // A blocked piece (PRO-361): each action by piece, in the lead's session or by run.
        assert_eq!(rpc_of(&["runs", "take-over", "cli", "--run", "01a1"]), ("runs.takeOver".into(), json!({"run": "01a1", "piece": "cli", "caller": null}), Duration::from_secs(60)));
        assert_eq!(rpc_of(&["runs", "finish", "cli"]), ("runs.finish".into(), json!({"run": null, "piece": "cli", "caller": null}), Duration::from_secs(4 * 60 * 60)));
        assert_eq!(rpc_of(&["runs", "skip", "cli", "--json"]), ("runs.skip".into(), json!({"run": null, "piece": "cli", "caller": null}), Duration::from_secs(60)));
        assert_eq!(rpc_of(&["runs", "widen", "cli", "--own", "src/store/projects.rs", "--own", "docs/**"]).1, json!({"run": null, "piece": "cli", "own": ["src/store/projects.rs", "docs/**"], "caller": null}));
        assert_eq!(rpc_of(&["runs", "widen", "cli"]).1["own"], json!([]));
        assert_eq!(rpc_of(&["runs", "note", "cli", "--text", "Use the store's reader."]), ("runs.note".into(), json!({"run": null, "piece": "cli", "text": "Use the store's reader.", "caller": null}), Duration::from_secs(60)));
        let note = dir.path().join("note.md");
        std::fs::write(&note, "Read store/projects.rs first.").unwrap();
        assert_eq!(rpc_of(&["runs", "note", "cli", "--text-file", note.to_str().unwrap()]).1["text"], "Read store/projects.rs first.");
        let mut said = || Ok("From standard input.".to_string());
        let Action::Rpc { params, .. } = parse_with_stdin(&args(&["runs", "note", "cli", "--text-file", "-"]), &mut said).unwrap().action else { panic!("expected rpc") };
        assert_eq!(params["text"], "From standard input.");
        for refused in [&["runs", "note", "cli"][..], &["runs", "note", "cli", "--text", "  "], &["runs", "note", "cli", "--text", "a", "--text-file", "b"], &["runs", "widen", "cli", "--own", ""], &["runs", "skip"], &["runs", "take-over", "cli", "extra"]] {
            assert!(parse(&args(refused)).is_err(), "{refused:?} should be refused");
        }
        assert_eq!(rpc_of(&["runs", "cleanup", "01a1", "--yes"]).1, json!({"run": "01a1", "confirmed": true, "caller": null}));
        assert_eq!(rpc_of(&["runs", "cleanup"]), ("runs.cleanup".into(), json!({"run": null, "confirmed": false, "caller": null}), Duration::from_secs(300)));
        for refused in [&["runs", "merge", "01a1", "extra"][..], &["runs", "merge", "--skip"], &["runs", "merge", "--skip", " "], &["runs", "send-back"], &["runs", "send-back", "cli", "extra"], &["runs", "cleanup", "01a1", "extra"]] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        for refused in [&["runs", "check-failed"][..], &["runs", "check-failed", "cli"], &["runs", "check-failed", "cli", "--reason", "  "], &["runs", "check-failed", "cli", "--output", "/no/such/file"], &["runs", "check-failed", "cli", "--reason", "x", "extra"]] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        for said in ["terminalx runs create --from PLAN.json|- [--lead SESSION]", "terminalx runs start|show|stop [RUN]", "terminalx runs list [--lead SESSION] [--all]", "terminalx runs check-failed PIECE [--run RUN] [--output FILE|-] [--reason TEXT]", "terminalx runs merge [RUN] [--skip PIECE]... [--recheck]", "terminalx runs send-back PIECE [--run RUN]", "terminalx runs cleanup [RUN] --yes"] {
            assert!(help_text().contains(said), "{said}");
        }
        for said in ["### Orchestration runs", "terminalx runs create --from <plan.json>", "No command of this CLI approves a run", "`shared_file`", "`dependency_cycle`", "`no_done_check`", "`too_many_pieces`", "`mode_not_allowed`", "`unknown_key`", "A worker gets no Autopilot run", "`awaiting_approval`", "`doneChecks`", "{\"type\": \"command\", \"run\":", "{\"type\": \"review\", \"text\":", "`no_command_check`", "`review_only_without_reason`", "\"reviewOnly\": true", "`owns_outside_repository`", "`readsUntrusted`", "does not\npush, does not merge, and does not deploy", "\"orchestratorRuns\": false", "\"pieceLimit\": 8", "#### Model and effort", "`no_kind`", "`unknown_kind`", "#### When a piece falls short", "#### How a result is checked", "`verifying`", "no verifier session at all", "`reviewDiffLines`", "`verifierTokens`", "does not return each time a\nworker's turn ends", "terminalx runs check-failed <piece>", "never past\n   `high`", "`piece_not_done`", "`modelNote`", "| top | Fable | Astra |", "#### Merging the accepted pieces", "terminalx runs merge --json", "**that merge alone is undone**", "`integrationCheck`", "`lead_checkout_dirty`", "`lead_on_shared_branch`", "`merge_in_progress`", "terminalx runs send-back <piece> --json", "terminalx runs merge --skip <piece> --json", "terminalx runs cleanup --yes --json", "Branches are always kept"] {
            assert!(GUIDE.contains(said), "the guide does not say {said:?}");
        }
    }

    /// PRO-477: a bot's suggestion and its memory tidy, from inside its session.
    fn bots_suggest_and_memory_tidy_carry_their_session() {
        let short = Duration::from_secs(30);
        let caller = json!({"session": "look", "tab": "look-tab"});
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = Some(caller.clone()));
        let suggested = rpc_of(&["bots", "suggest", "--title", "Close PR #12", "--why", "#14 covers it", "--json"]);
        let plan = r#"{"remove":[{"line":2,"note":"Ships on Fridays"}]}"#;
        let tidied = rpc_of(&["bots", "memory", "tidy", "--plan", plan]);
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = None);
        assert_eq!(suggested, ("bots.suggest".into(), json!({"title": "Close PR #12", "why": "#14 covers it", "caller": caller}), short));
        assert_eq!(tidied, ("bots.memory.tidy".into(), json!({"plan": {"remove": [{"line": 2, "note": "Ships on Fridays"}]}, "caller": caller}), short));
        for refused in [
            &["bots", "suggest"][..], &["bots", "suggest", "--title", "Close it"], &["bots", "suggest", "--why", "Old"], &["bots", "suggest", "--title", " ", "--why", "Old"],
            &["bots", "suggest", "--title", "Close it", "--why", "Old", "extra"], &["bots", "memory", "tidy"], &["bots", "memory", "tidy", "--plan", "not json"],
        ] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
    }

    fn bots_commands_name_a_role_a_name_or_a_bot() {
        let short = Duration::from_secs(30);
        assert_eq!(rpc_of(&["bots", "list", "--json"]), ("bots.list".into(), json!({}), short));
        assert_eq!(rpc_of(&["bots", "create", "--role", "cto", "--name", "Atlas"]), ("bots.create".into(), json!({"role": "cto", "name": "Atlas"}), short));
        assert_eq!(rpc_of(&["bots", "create", "--name", "Iris Prime", "--role", "UX designer", "--json"]).1, json!({"role": "UX designer", "name": "Iris Prime"}));
        for (word, command) in [("show", "bots.show"), ("pause", "bots.pause"), ("resume", "bots.resume"), ("delete", "bots.delete")] {
            assert_eq!(rpc_of(&["bots", word, "atlas"]), (command.into(), json!({"bot": "atlas"}), short));
        }
        assert_eq!(rpc_of(&["bots", "rename", "atlas", "--name", "Kestrel", "--json"]), ("bots.rename".into(), json!({"bot": "atlas", "name": "Kestrel"}), short));
        assert_eq!(rpc_of(&["bots", "pause-all"]), ("bots.pauseAll".into(), json!({}), short));
        assert_eq!(rpc_of(&["bots", "resume-all", "--json"]), ("bots.resumeAll".into(), json!({}), short));
        for refused in [
            &["bots"][..], &["bots", "hire"], &["bots", "list", "atlas"], &["bots", "show"], &["bots", "show", "atlas", "iris"], &["bots", "pause-all", "atlas"],
            &["bots", "create"], &["bots", "create", "--role", "cto"], &["bots", "create", "--name", "Atlas"], &["bots", "create", "--role", "cto", "--name", "  "],
            &["bots", "create", "--role", "cto", "--name", "Atlas", "extra"], &["bots", "rename", "atlas"], &["bots", "rename", "--name", "Kestrel"], &["bots", "delete"],
        ] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        assert!(parse(&args(&["bots", "create", "--name", "Atlas"])).unwrap_err().message.contains("bots create needs --role ROLE (cto, chief-of-staff"));
        // PRO-468: from inside a session every bots command says which, so a session working for a bot is told apart.
        let caller = json!({"session": "bot-chat", "tab": "bot-tab"});
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = Some(caller.clone()));
        let inside: Vec<Value> = [&["bots", "pause", "atlas"][..], &["bots", "resume", "atlas"], &["bots", "pause-all"], &["bots", "resume-all"], &["bots", "show", "atlas"], &["bots", "delete", "atlas"], &["bots", "create", "--role", "cto", "--name", "Echo"]].iter().map(|words| rpc_of(words).1).collect();
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = None);
        assert_eq!(inside[0], json!({"bot": "atlas", "caller": caller}));
        assert_eq!(inside[1], json!({"bot": "atlas", "caller": caller}));
        assert_eq!((&inside[2]["caller"], &inside[3]["caller"]), (&caller, &caller));
        assert_eq!(inside[4], json!({"bot": "atlas", "caller": caller}));
        assert_eq!(inside[5], json!({"bot": "atlas", "caller": caller}));
        assert_eq!(inside[6], json!({"role": "cto", "name": "Echo", "caller": caller}));
        assert!(parse(&args(&["bots", "hire"])).unwrap_err().message.contains("Use list, show, create, rename, pause, resume, delete, pause-all, resume-all, memory, items, checkins, handoff, tell, handoffs, suggest, fix, fixes, post, reply, message or duty-off"));
        assert_eq!(
            rpc_of(&["bots", "fix", "log", "--title", "Cache cargo target", "--summary", "Fresh worktrees rebuild everything.", "--project", "terminalx", "--minutes", "12", "--json"]),
            ("bots.fixes.log".into(), json!({"title": "Cache cargo target", "summary": "Fresh worktrees rebuild everything.", "project": "terminalx", "minutes": 12}), short)
        );
        assert_eq!(
            rpc_of(&["bots", "fixes", "list", "--state", "needs_you", "--json"]),
            ("bots.fixes.list".into(), json!({"state": "needs_you"}), short)
        );
        assert_eq!(
            rpc_of(&["bots", "fixes", "dismiss", "fix-123"]),
            ("bots.fixes.dismiss".into(), json!({"id": "fix-123"}), short)
        );
        assert_eq!(
            rpc_of(&["bots", "fixes", "apply", "fix-123", "--pr-url", "https://github.com/acme/repo/pull/1", "--mark-applied"]),
            ("bots.fixes.apply".into(), json!({"id": "fix-123", "prUrl": "https://github.com/acme/repo/pull/1", "markApplied": true}), short)
        );
        assert_eq!(
            rpc_of(&["bots", "checkins", "add", "--title", "Check CI", "--prompt", "Check PR #12", "--every", "5m", "--times", "3", "--session", "s1", "--json"]),
            ("bots.checkins.add".into(), json!({"title": "Check CI", "prompt": "Check PR #12", "every": "5m", "everySeconds": 300, "times": 3, "session": "s1"}), short)
        );
        assert_eq!(
            rpc_of(&["bots", "checkins", "list", "--bot", "atlas", "--session", "s1", "--json"]),
            ("bots.checkins.list".into(), json!({"bot": "atlas", "session": "s1"}), short)
        );
        assert_eq!(rpc_of(&["bots", "checkins", "run", "chk_123"]), ("bots.checkins.run".into(), json!({"id": "chk_123"}), short));
        assert_eq!(rpc_of(&["bots", "checkins", "cancel", "chk_123"]), ("bots.checkins.cancel".into(), json!({"id": "chk_123"}), short));
        for refused in [
            &["bots", "checkins"][..],
            &["bots", "checkins", "add", "--title", "Check CI", "--prompt", "x", "--every", "5s", "--times", "3"],
            &["bots", "checkins", "add", "--title", "Check CI", "--prompt", "x", "--every", "5m", "--times", "0"],
            &["bots", "checkins", "add", "--title", "Check CI", "--prompt", "x", "--every", "5m", "--times", "99"],
            &["bots", "checkins", "run"],
            &["bots", "checkins", "cancel"],
        ] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        // PRO-470: a bot's memory, from its own chat (the caller is sent for the app to check) or naming the bot.
        assert_eq!(rpc_of(&["bots", "memory", "add", "Status updates go in a table.", "--bot", "atlas"]), ("bots.memory.add".into(), json!({"bot": "atlas", "text": "Status updates go in a table."}), short));
        assert_eq!(rpc_of(&["bots", "memory", "forget", "--line", "3", "Twice", "--bot", "atlas"]), ("bots.memory.forget".into(), json!({"bot": "atlas", "line": "Twice", "number": 3}), short));
        assert_eq!(rpc_of(&["bots", "memory", "forget", "--place", "Acme", "table", "--json"]).1, json!({"place": "Acme", "line": "table"}));
        assert_eq!(rpc_of(&["bots", "memory", "list", "--bot", "atlas", "--place", "personal"]).1, json!({"bot": "atlas", "place": "personal"}));
        let caller = json!({"session": "bot-chat", "tab": "bot-tab"});
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = Some(caller.clone()));
        let inside = rpc_of(&["bots", "memory", "add", "macOS CI is the limit."]).1;
        CALLING_SESSION.with(|calling| *calling.borrow_mut() = None);
        assert_eq!(inside, json!({"text": "macOS CI is the limit.", "caller": caller}));
        for refused in [&["bots", "memory"][..], &["bots", "memory", "add"], &["bots", "memory", "add", "  "], &["bots", "memory", "remember", "x"], &["bots", "memory", "list", "extra"], &["bots", "memory", "add", "a", "b"]] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        for said in ["terminalx bots list [--json]", "terminalx bots create --role ROLE --name NAME", "terminalx bots show|pause|resume|delete BOT", "terminalx bots rename BOT --name NAME", "terminalx bots pause-all|resume-all", "terminalx bots memory add NOTE [--bot BOT] [--place PLACE]", "terminalx bots memory list"] {
            assert!(help_text().contains(said), "{said}");
        }
        for said in ["### Bots", "terminalx bots create --role <role> --name <name>", "`bots_off`", "trash/bots/<id>/", "`ROLE.md`", "#### A bot's memory", "terminalx bots memory add \"<note>\"", "edited outside the app", "memory never keeps secrets"] {
            assert!(GUIDE.contains(said), "the guide does not say {said:?}");
        }
    }

    /// The access gate's help groups (PRO-494) are each a group this command line parses by name, before
    /// the built-in browser's verbs, and none is a command of the headless runtime's binary.
    fn the_access_gates_help_groups_are_command_groups_here() {
        for group in crate::bots::access::HELP_GROUPS {
            if let Err(error) = parse(&args(&[group])) {
                assert!(!error.message.contains("Unknown command group"), "{group}: {}", error.message);
            }
            assert!(!crate::serve_cli::COMMANDS.contains(&group), "{group} is also terminalx-serve's");
        }
    }

    fn rpc_of(values: &[&str]) -> (String, Value, Duration) {
        match parse(&args(values)).unwrap().action {
            Action::Rpc { command, params, timeout } => (command, params, timeout),
            other => panic!("expected rpc, got {other:?}"),
        }
    }

    fn sessions_create_carries_an_account_only_when_one_is_named() {
        // #980: by id or label; the app resolves it against the agent's accounts.
        for base in [
            &["sessions", "create", "--project", "/p", "--agent", "claude", "--prompt", "go"][..],
            &["sessions", "create", "--project", "/p", "--agent", "codex", "--issue", "12"],
            &["sessions", "create", "--quick", "--agent", "claude", "--prompt", "go"],
        ] {
            let (command, params, _) = rpc_of(&[base, &["--account", "Work"]].concat());
            assert_eq!((command.as_str(), &params["account"]), ("sessions.create", &json!("Work")), "{base:?}");
            assert!(rpc_of(base).1.get("account").is_none(), "a request without it is what it always was: {base:?}");
        }
        assert!(help_text().contains("--account ACCOUNT"));
    }

    fn sessions_usage_reads_one_session_or_a_lead_and_its_workers() {
        assert_eq!(rpc_of(&["sessions", "usage", "0198a", "--json"]), ("sessions.usage".into(), json!({"session": "0198a"}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["sessions", "usage", "--children-of", "0198c", "--json"]), ("sessions.usage".into(), json!({"childrenOf": "0198c"}), Duration::from_secs(30)));
        for refused in [vec!["sessions", "usage"], vec!["sessions", "usage", "--children-of", "0198c", "0198a"], vec!["sessions", "usage", "--children-of", ""]] {
            assert_eq!(parse(&args(&refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
    }

    fn experimental_codex_transport_requires_an_explicit_creation_flag() {
        for destination in [vec!["--quick"], vec!["--project", "project"]] {
            let mut command = vec!["sessions", "create"];
            command.extend(destination);
            command.extend(["--agent", "codex", "--prompt", "hello"]);
            let (_, ordinary, _) = rpc_of(&command);
            assert!(ordinary.get("experimentalCodexStdio").is_none());
            command.push("--experimental-codex-stdio");
            let (_, experimental, _) = rpc_of(&command);
            assert_eq!(experimental["experimentalCodexStdio"], json!(true));
        }
    }

    fn vm_commands_reach_the_app_and_the_first_start_may_download() {
        let (command, _, timeout) = rpc_of(&["vm", "start"]);
        assert_eq!(command, "vm.start");
        assert!(timeout >= Duration::from_secs(20 * 60));
        assert_eq!(rpc_of(&["vm", "call", "launch_app", r#"{"name":"firefox"}"#]).1, json!({"tool": "launch_app", "arguments": r#"{"name":"firefox"}"#}));
        assert_eq!(rpc_of(&["vm", "call", "list_windows"]).1, json!({"tool": "list_windows", "arguments": "{}"}));
        assert_eq!(rpc_of(&["vm", "screenshot", "--out", "/tmp/s.png"]).1, json!({"out": "/tmp/s.png"}));
        assert_eq!(rpc_of(&["vm", "tools"]).1, json!({"tool": null}));
        assert!(parse(&args(&["vm", "install"])).is_err());
    }

    fn review_comments_parse_ranges_and_reject_incomplete_or_ambiguous_arguments() {
        for line in ["1", "40-43"] {
            let (command, params, _) = rpc_of(&["review", "comment", "--file", "src/foo.ts", "--line", line, "--body", "High: a defect.", "--json"]);
            assert_eq!(command, "review.comment");
            assert_eq!(params["file"], "src/foo.ts");
            assert_eq!(params["line"], line);
            assert_eq!(params["body"], "High: a defect.");
            assert!(params["caller"].is_object());
        }
        assert_eq!(rpc_of(&["review", "comments"]).0, "review.comments");
        let (command, params, _) = rpc_of(&["review", "answer", "3f2a91c0", "--body", "It sorts by date."]);
        assert_eq!((command.as_str(), &params["note"], &params["body"]), ("review.answer", &json!("3f2a91c0"), &json!("It sorts by date.")));
        for arguments in [
            vec!["review"], vec!["review", "unknown"], vec!["review", "comment"],
            vec!["review", "comments", "--file", "foo.ts"],
            vec!["review", "answer"], vec!["review", "answer", "3f2a91c0"], vec!["review", "answer", "3f2a91c0", "--body", " "],
            vec!["review", "comment", "--file", "foo.ts", "--line", "0", "--body", "note"],
            vec!["review", "comment", "--file", "foo.ts", "--line", "2-1", "--body", "note"],
            vec!["review", "comment", "--file", "foo.ts", "--line", "1", "--body", " "],
            vec!["review", "comment", "--file", "foo.ts", "--file", "bar.ts", "--line", "1", "--body", "note"],
        ] {
            assert!(parse(&args(&arguments)).is_err(), "{arguments:?}");
        }
    }

    fn a_quick_chat_is_created_and_listed_without_a_project() {
        let (command, params, _) = rpc_of(&["sessions", "create", "--quick", "--agent", "claude", "--prompt", "What is a monad?", "--cwd", "/tmp/notes", "--mode", "plan"]);
        assert_eq!(command, "sessions.create");
        assert_eq!(params, json!({"quick": true, "agent": "claude", "prompt": "What is a monad?", "title": null, "cwd": "/tmp/notes", "model": "", "effort": null, "mode": "plan"}));
        // What belongs to a project or a worktree is refused rather than ignored.
        for extra in [&["--project", "api"][..], &["--name", "fix"], &["--worktree"], &["--on-main"]] {
            let mut values = vec!["sessions", "create", "--quick", "--agent", "claude", "--prompt", "hi"];
            values.extend_from_slice(extra);
            assert!(parse(&args(&values)).is_err(), "{extra:?}");
        }
        // Without --quick a project is still required, exactly as before.
        assert!(parse(&args(&["sessions", "create", "--agent", "claude", "--prompt", "hi"])).is_err());

        let (command, params, _) = rpc_of(&["sessions", "list", "--quick"]);
        assert_eq!((command.as_str(), params), ("sessions.list", json!({"project": null, "quick": true, "archived": false, "worktree": null})));
        assert_eq!(rpc_of(&["sessions", "list", "--project", "api"]).1, json!({"project": "api", "quick": false, "archived": false, "worktree": null}));
        assert!(parse(&args(&["sessions", "list", "--quick", "--project", "api"])).is_err());
        assert!(parse(&args(&["sessions", "list", "--quick", "--cloud"])).is_err());
    }

    fn a_workers_report_is_asked_for_at_its_start_and_read_with_one_command() {
        let (command, params, _) = rpc_of(&["sessions", "report", "0198a", "--json"]);
        assert_eq!((command.as_str(), params), ("sessions.report", json!({"session": "0198a"})));
        for refused in [&["sessions", "report"][..], &["sessions", "report", "0198a", "0198b"], &["sessions", "report", "cloud:org-a:ws-1:s1"]] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        // Every worker of a lead at once: the lead `sessions list --children-of` takes, refused the same way.
        assert_eq!(rpc_of(&["sessions", "report", "--children-of", "0198c", "--json"]), ("sessions.report".into(), json!({"childrenOf": "0198c"}), Duration::from_secs(30)));
        for refused in [
            &["sessions", "report", "--children-of"][..], &["sessions", "report", "--children-of", ""], &["sessions", "report", "--children-of", "cloud:org-a:ws-1:s1"],
            &["sessions", "report", "--children-of", "0198c", "0198a"], &["sessions", "report", "0198a", "--children-of", "0198c"],
        ] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }
        // Asked for when the worker is started, in a project or as a quick chat; never said otherwise.
        let (_, params, _) = rpc_of(&["sessions", "create", "--project", "raccoon", "--agent", "claude", "--prompt", "Audit the handlers", "--report"]);
        assert_eq!(params["report"], json!(true));
        let (_, params, _) = rpc_of(&["sessions", "create", "--quick", "--report", "--agent", "claude", "--prompt", "Read the spec"]);
        assert_eq!(params["report"], json!(true));
        assert!(rpc_of(&["sessions", "create", "--project", "raccoon", "--agent", "claude", "--prompt", "go"]).1.get("report").is_none());
        for text in [help_text(), GUIDE.to_string()] {
            for said in ["sessions report", "sessions report --children-of", "--report"] {
                assert!(text.contains(said), "missing {said}");
            }
        }
        for field in ["terminalx-report", "`status`", "`result`", "`evidence`", "`changed`", "`notDone`", "`couldNotRead`", "`uncertain`", "noEvidence", "`missing`", "truncated"] {
            assert!(GUIDE.contains(field), "the guide does not document {field}");
        }
    }

    fn session_pinning_commands_accept_one_selector() {
        for command in ["pin", "unpin"] {
            let (method, params, _) = rpc_of(&["sessions", command, "0198a", "--json"]);
            assert_eq!(method, format!("sessions.{command}"));
            assert_eq!(params, json!({"session": "0198a"}));
            assert_eq!(parse(&args(&["sessions", command])).unwrap_err().code, "invalid_arguments");
            assert_eq!(parse(&args(&["sessions", command, "a", "b"])).unwrap_err().code, "invalid_arguments");
        }
        assert!(help_text().contains("sessions pin|unpin SESSION"));
        assert!(GUIDE.contains("sessions pin <session>"));
        assert!(GUIDE.contains("sessions unpin <session>"));
    }

    fn manual_session_status_accepts_only_the_five_workflow_values() {
        for status in ["backlog", "in_progress", "in_review", "done", "canceled"] {
            let (command, params, _) = rpc_of(&["sessions", "status", "s1", "--status", status, "--json"]);
            assert_eq!(command, "sessions.status");
            assert_eq!(params, json!({"session":"s1","status":status}));
        }
        for invalid in [&["sessions", "status", "s1"][..], &["sessions", "status", "s1", "--status", "working"], &["sessions", "status", "--status", "done"], &["sessions", "status", "s1", "--status", "done", "--all"]] {
            assert_eq!(parse(&args(invalid)).unwrap_err().code, "invalid_arguments");
        }
    }

    fn sessions_are_archived_and_brought_back_several_at_once_and_the_archived_ones_listed() {
        let (command, params, _) = rpc_of(&["sessions", "archive", "0198a", "0198b", "--json"]);
        assert_eq!((command.as_str(), params), ("sessions.archive", json!({"sessions": ["0198a", "0198b"]})));
        let (command, params, _) = rpc_of(&["sessions", "unarchive", "0198a"]);
        assert_eq!((command.as_str(), params), ("sessions.unarchive", json!({"sessions": ["0198a"]})));
        for refused in [&["sessions", "archive"][..], &["sessions", "unarchive", "0198a", "--yes"]] {
            assert_eq!(parse(&args(refused)).unwrap_err().code, "invalid_arguments", "{refused:?}");
        }

        assert_eq!(rpc_of(&["sessions", "list", "--archived"]).1, json!({"project": null, "quick": false, "archived": true, "worktree": null}));
        assert_eq!(rpc_of(&["sessions", "list", "--archived", "--project", "api"]).1, json!({"project": "api", "quick": false, "archived": true, "worktree": null}));
        assert_eq!(rpc_of(&["sessions", "list", "--archived", "--quick"]).1, json!({"project": null, "quick": true, "archived": true, "worktree": null}));
        // A cloud session is archived with its workspace, not here.
        for cloud in [&["sessions", "list", "--archived", "--cloud"][..], &["sessions", "list", "--archived", "--org", "Acme"]] {
            assert!(parse(&args(cloud)).is_err(), "{cloud:?}");
        }
        assert!(help_text().contains("terminalx sessions archive|unarchive SESSION..."));
        assert!(help_text().contains("[--archived]"));
    }

    fn the_floating_window_is_shown_hidden_and_toggled_from_the_command_line() {
        for action in ["show", "hide", "toggle"] {
            let (command, params, _) = rpc_of(&["floating", action]);
            assert_eq!((command, params), (format!("floating.{action}"), json!({"session": null})));
        }
        assert_eq!(rpc_of(&["floating", "show", "--session", "0198"]).1, json!({"session": "0198"}));
        assert!(parse(&args(&["floating"])).is_err());
        assert!(parse(&args(&["floating", "explode"])).is_err());
        assert!(help_text().contains("terminalx floating show|hide|toggle"));
        assert!(help_text().contains("terminalx sessions create --quick"));
    }

    fn sharing_cli_carries_explicit_access_policy_and_revocation_semantics() {
        let (command, params, _) = rpc_of(&["share", "create", "session", "--read-only", "--people", "alice@example.com,bob@example.com", "--approve", "--single-use", "--local-only"]);
        assert_eq!(command, "share.create");
        assert_eq!(params["sessionId"], "session");
        assert_eq!(params["directOnly"], true);
        assert_eq!(params["settings"]["role"], "viewer");
        assert_eq!(params["settings"]["canApprove"], false);
        assert_eq!(params["settings"]["audience"], "people");
        assert_eq!(params["settings"]["people"][1], json!({ "email": "bob@example.com", "role": "viewer" }));
        assert_eq!(params["settings"]["approveEachPerson"], true);
        // With no flags a link is read only and each person waits to be admitted, as the Share dialog's are (PRO-162).
        let (_, params, _) = rpc_of(&["share", "create", "session"]);
        assert_eq!((params["settings"]["role"].clone(), params["settings"]["approveEachPerson"].clone()), (json!("viewer"), json!(true)));
        assert_eq!((params["settings"]["audience"].clone(), params["settings"]["canApprove"].clone()), (json!("anyone"), json!(false)));
        // Driving and joining unasked are each asked for by name, for every named person too.
        let (_, params, _) = rpc_of(&["share", "create", "session", "--can-drive", "--no-approve", "--people", "alice@example.com"]);
        assert_eq!((params["settings"]["role"].clone(), params["settings"]["approveEachPerson"].clone()), (json!("driver"), json!(false)));
        assert_eq!(params["settings"]["people"][0], json!({ "email": "alice@example.com", "role": "driver" }));
        for contradiction in [["share", "create", "session", "--can-drive", "--read-only"], ["share", "create", "session", "--approve", "--no-approve"]] {
            assert!(parse(&args(&contradiction)).is_err(), "{contradiction:?}");
        }
        assert!(help_text().contains("[--can-drive|--read-only]") && help_text().contains("[--no-approve|--approve]"));
        let (command, params, _) = rpc_of(&["share", "revoke", "session", "link", "--keep-guests"]);
        assert_eq!(command, "share.revoke");
        assert_eq!(params["removeGuests"], false);
        assert!(parse(&args(&["share", "edit", "session", "link"])).is_err());
    }

    fn a_cloud_key_or_flag_sends_the_same_verbs_to_the_cloud_commands() {
        let (command, params, _) = rpc_of(&["projects", "list", "--cloud"]);
        assert_eq!((command.as_str(), params), ("cloud.projects.list", json!({"org": null})));
        let (command, params, _) = rpc_of(&["sessions", "list", "--cloud", "--org", "Acme"]);
        assert_eq!((command.as_str(), params), ("cloud.sessions.list", json!({"project": null, "org": "Acme"})));
        // A cloud project key alone is enough.
        let (command, _, _) = rpc_of(&["sessions", "list", "--project", "cloud:org-a:github.com/acme/api"]);
        assert_eq!(command, "cloud.sessions.list");

        let (command, params, _) = rpc_of(&["send", "cloud:org-a:ws-1:s1", "run the tests", "--tab", "t2"]);
        assert_eq!((command.as_str(), params), ("cloud.send", json!({"target": "cloud:org-a:ws-1:s1", "text": "run the tests", "tab": "t2", "idempotencyKey": null})));
        assert_eq!(rpc_of(&["send", "cloud:org-a:ws-1:s1", "again", "--idempotency-key", "k-7"]).1["idempotencyKey"], json!("k-7"));
        let (command, params, _) = rpc_of(&["read", "cloud:org-a:ws-1:s1", "--tail", "5"]);
        assert_eq!((command.as_str(), params), ("cloud.read", json!({"target": "cloud:org-a:ws-1:s1", "since": null, "tail": 5, "tab": null})));
        let (command, params, timeout) = rpc_of(&["wait", "cloud:org-a:ws-1:s1", "--timeout", "30"]);
        assert_eq!((command.as_str(), params), ("cloud.wait", json!({"target": "cloud:org-a:ws-1:s1", "timeoutSeconds": 30, "tab": null})));
        // The CLI outlasts the app's own wait for its window (one chunk plus 20 s).
        assert!(timeout > crate::cloud_control::timeout_for("wait", &json!({"timeoutSeconds": 30})));

        let (command, params, _) = rpc_of(&["cloud", "stop", "cloud:org-a:ws-1", "--yes"]);
        assert_eq!((command.as_str(), params), ("cloud.stop", json!({"workspace": "cloud:org-a:ws-1", "confirmed": true})));
        // Without --yes the app is still asked: it answers what stopping would do.
        assert_eq!(rpc_of(&["cloud", "stop", "cloud:org-a:ws-1"]).1["confirmed"], json!(false));
        let (command, params, _) = rpc_of(&["cloud", "resume", "cloud:org-a:ws-1"]);
        assert_eq!((command.as_str(), params), ("cloud.resume", json!({"workspace": "cloud:org-a:ws-1"})));
        assert_eq!(rpc_of(&["cloud", "status"]).0, "cloud.status");
        assert!(parse(&args(&["cloud", "delete", "cloud:org-a:ws-1"])).is_err());
    }

    #[test]
    fn artifact_publish_names_the_file_for_the_app_to_read() {
        let folder = std::env::temp_dir().join(format!("terminalx-artifact-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let page = folder.join("plan.html");
        let path = page.to_string_lossy().into_owned();
        let (command, params, _) = rpc_of(&["artifact", "publish", &path, "--org", "northwind", "--template", "migration-plan"]);
        assert_eq!(command, "artifacts.publish");
        assert_eq!(params["org"], json!("northwind"));
        assert_eq!(params["path"], json!(path));
        assert_eq!(params["template"], json!("migration-plan"));
        assert_eq!(params["newVersion"], json!(false));
        // The content is never sent by the command line: the app reads the session's own file.
        assert!(params.get("content").is_none());
        let (_, params, _) = rpc_of(&["artifact", "publish", &path, "--title", "Seat migration plan"]);
        assert_eq!((params["org"].clone(), params["title"].clone()), (json!(null), json!("Seat migration plan")));
        // A relative file is named from where the command runs.
        let (_, params, _) = rpc_of(&["artifact", "publish", "docs/standup.md"]);
        assert!(params["path"].as_str().unwrap().ends_with("docs/standup.md") && std::path::Path::new(params["path"].as_str().unwrap()).is_absolute());

        assert!(parse(&args(&["artifact", "publish", "logo.png"])).is_err());
        assert!(parse(&args(&["artifact", "publish", &path, "--template", "Migration Plan"])).is_err());
        let (_, params, _) = rpc_of(&["artifact", "publish", &path, "--slug", "weekly-standup", "--new-version"]);
        assert_eq!((params["slug"].clone(), params["newVersion"].clone()), (json!("weekly-standup"), json!(true)));
        assert!(parse(&args(&["artifact", "publish", &path, "--slug", "a", "--template", "b"])).is_err());
        // --new-version needs the artifact it adds to.
        assert!(parse(&args(&["artifact", "publish", &path, "--new-version"])).is_err());

        let (command, params, _) = rpc_of(&["artifact", "show", "@migration-plan", "--org", "northwind"]);
        assert_eq!((command.as_str(), params), ("artifacts.show", json!({"org": "northwind", "artifact": "migration-plan"})));
        std::fs::remove_dir_all(&folder).unwrap();
    }

    fn a_cloud_wait_is_asked_in_short_calls_until_the_tab_settles_or_the_timeout_passes() {
        let params = json!({"target": "cloud:org-a:ws-1:s1", "timeoutSeconds": 70, "tab": null});
        let answer = |reason: &str| ControlResponse::success("1", json!({"reason": reason, "status": "in_progress"}));

        // Still working for the whole 70 s: 30 + 30 + 10, then the timeout is reported.
        let mut asked = Vec::new();
        let response = chunked_wait("cloud.wait", &params, CLOUD_TIMEOUT, &mut |command, params, _| {
            assert_eq!(command, "cloud.wait");
            asked.push(params["timeoutSeconds"].as_u64().unwrap());
            Ok(answer("timeout"))
        })
        .unwrap();
        assert_eq!(asked, vec![30, 30, 10]);
        assert_eq!(response.result.unwrap()["reason"], "timeout");

        // It settles during the second call: nothing more is asked.
        let mut calls = 0;
        let response = chunked_wait("cloud.wait", &params, CLOUD_TIMEOUT, &mut |_, _, _| {
            calls += 1;
            Ok(answer(if calls == 2 { "permission" } else { "timeout" }))
        })
        .unwrap();
        assert_eq!(calls, 2);
        assert_eq!(response.result.unwrap()["reason"], "permission");

        // A refusal ends it at once.
        let mut calls = 0;
        let refused = chunked_wait("cloud.wait", &params, CLOUD_TIMEOUT, &mut |_, _, _| {
            calls += 1;
            Err(ControlError::new("forbidden", "no", None::<String>))
        });
        assert_eq!((calls, refused.unwrap_err().code.as_str()), (1, "forbidden"));
    }

    fn a_wait_on_several_sessions_is_one_call_that_names_them_all() {
        // One target and no mode: the call and the answer of before.
        let (command, params, timeout) = rpc_of(&["wait", "s1", "--timeout", "40"]);
        assert_eq!((command.as_str(), params, timeout), ("wait", json!({"target": "s1", "timeoutSeconds": 40}), Duration::from_secs(50)));
        // Several are waited on for the first of them unless --all is passed, wherever the flags sit.
        let (command, params, timeout) = rpc_of(&["wait", "s1", "s2", "s3", "--timeout", "40"]);
        assert_eq!((command.as_str(), params, timeout), ("wait", json!({"targets": ["s1", "s2", "s3"], "mode": "any", "timeoutSeconds": 40}), Duration::from_secs(50)));
        assert_eq!(rpc_of(&["wait", "--all", "s1", "s2"]).1, json!({"targets": ["s1", "s2"], "mode": "all", "timeoutSeconds": 600}));
        assert_eq!(rpc_of(&["wait", "s1", "--any", "s2"]).1["mode"], "any");
        // A mode asks for the answer that lists, even for one target.
        assert_eq!(rpc_of(&["wait", "s1", "--any"]).1, json!({"targets": ["s1"], "mode": "any", "timeoutSeconds": 600}));
        assert_eq!(rpc_of(&["wait", "s1", "--all"]).1["targets"], json!(["s1"]));

        let refused = |values: &[&str]| parse(&args(values)).expect_err("refused").message;
        assert!(refused(&["wait", "s1", "s2", "--any", "--all"]).contains("not both"));
        assert!(refused(&["wait", "--all"]).contains("Missing session or tab"));
        assert!(refused(&["wait", "s1", "s2", "--bogus"]).contains("Unexpected argument --bogus"));
        assert!(refused(&["wait", "s1", "--bogus"]).contains("Unexpected argument --bogus"));
        // A cloud session is waited on in short calls of its own (`chunked_wait`).
        assert!(refused(&["wait", "s1", "cloud:org-a:ws-1:s1"]).contains("cloud session by itself"));
        assert!(refused(&["wait", "s1", "s2", "--tab", "t1"]).contains("cloud session"));

        // Every session a lead started (PRO-328).
        let (command, params, timeout) = rpc_of(&["wait", "--children-of", "lead", "--timeout", "40"]);
        assert_eq!((command.as_str(), params, timeout), ("wait", json!({"childrenOf": "lead", "mode": "any", "timeoutSeconds": 40}), Duration::from_secs(50)));
        assert_eq!(rpc_of(&["wait", "--all", "--children-of", "lead"]).1, json!({"childrenOf": "lead", "mode": "all", "timeoutSeconds": 600}));
        assert_eq!(rpc_of(&["wait", "--children-of", "lead", "--any"]).1["mode"], "any");
        assert!(refused(&["wait", "--children-of", "lead", "s1"]).contains("named target"));
        assert!(refused(&["wait", "s1", "--children-of", "lead"]).contains("named target"));
        assert!(refused(&["wait", "--children-of", ""]).contains("--children-of needs a session"));
        assert!(refused(&["wait", "--children-of", "cloud:org-a:ws-1:s1"]).contains("cloud session"));
        assert!(refused(&["wait", "--children-of", "lead", "--any", "--all"]).contains("not both"));
        assert!(refused(&["wait", "--children-of", "lead", "--tab", "t1"]).contains("cloud session"));
        assert!(refused(&["wait", "--children-of"]).contains("--children-of"));
    }

    fn local_targets_keep_their_commands_and_refuse_cloud_only_options() {
        assert_eq!(rpc_of(&["projects", "list"]).0, "projects.list");
        assert_eq!(rpc_of(&["projects", "add", "/code/api", "--json"]), ("projects.add".into(), json!({"path": std::path::absolute("/code/api").unwrap(), "refuseExisting": true}), Duration::from_secs(30)));
        // A relative folder is this shell's, not the runtime's.
        let relative = rpc_of(&["projects", "add", "api"]).1;
        assert_eq!(relative["path"], json!(std::env::current_dir().unwrap().join("api")));
        assert_eq!(rpc_of(&["projects", "remove", "api"]), ("projects.remove".into(), json!({"project": "api"}), Duration::from_secs(30)));
        for refused in [&["projects"][..], &["projects", "add"], &["projects", "remove"], &["projects", "add", "a", "b"], &["projects", "rename", "a"]] {
            assert!(parse(&args(refused)).is_err(), "{refused:?}");
        }
        assert_eq!(rpc_of(&["sessions", "list", "--project", "raccoon"]).0, "sessions.list");
        assert_eq!(rpc_of(&["send", "raccoon-session", "hello"]).0, "send");
        assert_eq!(rpc_of(&["read", "raccoon-session"]).0, "read");
        assert_eq!(rpc_of(&["wait", "raccoon-session"]).0, "wait");
        let error = parse(&args(&["send", "raccoon-session", "hello", "--tab", "t1"])).unwrap_err();
        assert!(error.message.contains("--tab applies to a cloud session"), "{}", error.message);
    }

    fn a_session_starts_from_an_issue_and_carries_the_merge_switch() {
        let (command, params, timeout) = rpc_of(&["sessions", "create", "--project", "raccoon", "--agent", "claude", "--issue", "433"]);
        assert_eq!(command, "sessions.create");
        // The issue is the prompt; the switch is the project's default unless named.
        assert_eq!((&params["issue"], &params["prompt"], &params["autoMerge"], &params["noPipeline"], &params["useWorktree"]), (&json!("433"), &json!(""), &json!(null), &json!(false), &json!(true)));
        assert!(timeout >= Duration::from_secs(60));
        let (_, params, _) = rpc_of(&["sessions", "create", "--issue", "ENG-42", "--provider", "linear", "--auto-merge", "--prompt", "Keep the public API.", "--project", "raccoon", "--agent", "codex"]);
        assert_eq!((&params["issue"], &params["provider"], &params["autoMerge"], &params["prompt"]), (&json!("ENG-42"), &json!("linear"), &json!(true), &json!("Keep the public API.")));
        let (_, params, _) = rpc_of(&["sessions", "create", "--issue", "433", "--no-auto-merge", "--no-pipeline", "--project", "raccoon", "--agent", "codex"]);
        assert_eq!((&params["autoMerge"], &params["noPipeline"]), (&json!(false), &json!(true)));

        // Without flags the request stays unchanged; automation flags also serve non-issue branches.
        let (_, params, _) = rpc_of(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--prompt", "go"]);
        assert!(params.get("issue").is_none() && params.get("autoMerge").is_none() && params.get("noPipeline").is_none());
        for (flag, field, expected) in [("--auto-merge", "autoMerge", true), ("--no-auto-merge", "autoMerge", false), ("--resolve-conflicts", "resolveConflicts", true), ("--no-resolve-conflicts", "resolveConflicts", false), ("--no-pipeline", "noPipeline", true)] {
            let (_, params, _) = rpc_of(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--prompt", "go", flag]);
            assert_eq!(params[field], expected, "{flag}");
            assert!(params.get("issue").is_none());
        }
        assert!(parse(&args(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--prompt", "go", "--provider", "linear"])).is_err());
        assert!(parse(&args(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--issue", "433", "--auto-merge", "--no-auto-merge"])).is_err());
        assert!(parse(&args(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--issue", "433", "--resolve-conflicts", "--no-resolve-conflicts"])).is_err());
        let (_, params, _) = rpc_of(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--issue", "ENG-42", "--no-resolve-conflicts"]);
        assert_eq!((params["resolveConflicts"].clone(), params["autoMerge"].clone()), (json!(false), Value::Null));
        assert!(parse(&args(&["sessions", "create", "--project", "raccoon", "--agent", "codex"])).is_err());
    }

    fn issue_rpc(values: &[&str]) -> (String, Value, Duration) {
        let (command, mut params, timeout) = rpc_of(values);
        // Where the test runs from is not what is being tested.
        assert!(params.as_object_mut().unwrap().remove("caller").is_some(), "every issue command says who asks");
        (command, params, timeout)
    }

    fn issue_error(values: &[&str]) -> String {
        let error = parse(&args(values)).unwrap_err();
        assert_eq!(error.code, "invalid_arguments", "{values:?}");
        error.message
    }

    fn an_issue_is_viewed_with_or_without_its_comments() {
        let (command, params, timeout) = issue_rpc(&["issues", "view", "#433"]);
        assert_eq!((command.as_str(), params), ("issues.view", json!({"issue": "#433", "provider": null, "project": null, "comments": false})));
        assert_eq!(timeout, Duration::from_secs(60));
        let (_, params, _) = issue_rpc(&["issues", "view", "--comments", "PRO-42", "--provider", "linear", "--project", "raccoon", "--json"]);
        assert_eq!(params, json!({"issue": "PRO-42", "provider": "linear", "project": "raccoon", "comments": true}));
        for reference in ["https://github.com/acme/api/issues/12", "https://linear.app/acme/issue/ENG-7/fix-it", "12"] {
            assert_eq!(issue_rpc(&["issues", "view", reference]).1["issue"], json!(reference));
        }
        assert!(issue_error(&["issues", "view"]).contains("Missing issue"));
        assert!(issue_error(&["issues", "view", "not an issue"]).contains("is not an issue"));
        assert!(issue_error(&["issues", "view", "PRO-42", "--provider", "github"]).contains("is a Linear issue"));
        assert!(issue_error(&["issues", "view", "12", "--provider", "gitlab"]).contains("github, linear or jira"));
        assert!(issue_error(&["issues", "view", "12", "--provider", "jira"]).contains("is a GitHub issue"));
        assert!(issue_error(&["issues", "view", "12", "13"]).contains("Unexpected argument 13"));
        assert!(issue_error(&["issues", "close", "12"]).contains("Unknown issues command close"));
        // The list keeps its exact request.
        assert_eq!(rpc_of(&["issues", "list", "--project", "raccoon"]).1, json!({"project": "raccoon", "provider": null, "assignedToMe": false, "team": null, "search": null}));
    }

    #[test]
    fn jira_issues_are_listed_viewed_and_changed_from_the_command_line() {
        assert_eq!(
            rpc_of(&["issues", "list", "--project", "raccoon", "--provider", "jira", "--team", "ENG", "--assigned-to-me"]).1,
            json!({"project": "raccoon", "provider": "jira", "assignedToMe": true, "team": "ENG", "search": null})
        );
        let (command, params, _) = issue_rpc(&["issues", "view", "ENG-42", "--provider", "jira"]);
        assert_eq!((command.as_str(), params), ("issues.view", json!({"issue": "ENG-42", "provider": "jira", "project": null, "comments": false})));
        // A browse link is read on its own site here; the app checks it against the connected one.
        let (_, params, _) = issue_rpc(&["issues", "view", "https://acme.atlassian.net/browse/ENG-42"]);
        assert_eq!(params["issue"], json!("https://acme.atlassian.net/browse/ENG-42"));
        assert_eq!(issue_rpc(&["issues", "comment", "ENG-42", "--provider", "jira", "--body", "x"]).0, "issues.comment");
        assert_eq!(issue_rpc(&["issues", "status", "ENG-42", "--provider", "jira", "--to", "Done"]).0, "issues.status");
        assert_eq!(issue_rpc(&["issues", "assign", "ENG-42", "--provider", "jira", "--me"]).0, "issues.assign");
        assert_eq!(issue_rpc(&["issues", "label", "ENG-42", "--provider", "jira", "--add", "bug"]).0, "issues.label");
        assert_eq!(issue_rpc(&["issues", "create", "--provider", "jira", "--project", "raccoon", "--team", "ENG", "--title", "x"]).0, "issues.create");
        assert_eq!(issue_rpc(&["issues", "comment", "https://acme.atlassian.net/browse/ENG-42", "--body", "x"]).0, "issues.comment");
        let (_, params, _) = rpc_of(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--issue", "ENG-42", "--provider", "jira", "--no-pipeline"]);
        assert_eq!((&params["issue"], &params["provider"]), (&json!("ENG-42"), &json!("jira")));
    }

    fn a_comment_comes_from_the_command_line_a_file_or_standard_input() {
        let (command, params, timeout) = issue_rpc(&["issues", "comment", "#12", "--body", "PR: https://github.com/acme/api/pull/13"]);
        assert_eq!((command.as_str(), params), ("issues.comment", json!({"issue": "#12", "provider": null, "project": null, "body": "PR: https://github.com/acme/api/pull/13"})));
        assert!(timeout > crate::cloud_control::QUESTION_TTL + Duration::from_secs(30), "the person's answer and the write fit in the wait");

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("comment.md");
        std::fs::write(&file, "## Done\n\nSee the PR.").unwrap();
        let path = file.to_string_lossy().into_owned();
        assert_eq!(issue_rpc(&["issues", "comment", "ENG-7", "--body-file", &path]).1["body"], json!("## Done\n\nSee the PR."));

        let mut stdin = || Ok::<_, ControlError>("from a pipe".to_string());
        let Action::Rpc { params, .. } = parse_with_stdin(&args(&["issues", "comment", "12", "--body-file", "-"]), &mut stdin).unwrap().action else { panic!("expected rpc") };
        assert_eq!(params["body"], json!("from a pipe"));

        assert!(issue_error(&["issues", "comment", "12"]).contains("Missing --body"));
        assert!(issue_error(&["issues", "comment", "12", "--body", "  "]).contains("empty"));
        assert!(issue_error(&["issues", "comment", "12", "--body", "a", "--body-file", &path]).contains("mutually exclusive"));
        assert!(issue_error(&["issues", "comment", "12", "--body-file", &format!("{path}.missing")]).contains("Could not read --body-file"));
        assert!(issue_error(&["issues", "comment", "12", "--body"]).contains("--body needs a value"));
    }

    fn a_status_move_names_its_state_and_a_github_close_its_reason() {
        let (command, params, _) = issue_rpc(&["issues", "status", "PRO-42", "--to", "In Review"]);
        assert_eq!((command.as_str(), params), ("issues.status", json!({"issue": "PRO-42", "provider": null, "project": null, "to": "In Review", "reason": null})));
        let (_, params, _) = issue_rpc(&["issues", "status", "#12", "--to", "closed", "--reason", "not_planned"]);
        assert_eq!((&params["to"], &params["reason"]), (&json!("closed"), &json!("not_planned")));
        assert_eq!(issue_rpc(&["issues", "status", "12", "--reason", "completed", "--to", "closed"]).1["reason"], json!("completed"));

        assert!(issue_error(&["issues", "status", "12"]).contains("Missing --to"));
        assert!(issue_error(&["issues", "status", "12", "--to", " "]).contains("--to cannot be empty"));
        assert!(issue_error(&["issues", "status", "12", "--to", "closed", "--reason", "duplicate"]).contains("completed or not_planned"));
        assert!(issue_error(&["issues", "status", "PRO-42", "--to", "Done", "--reason", "completed"]).contains("--reason is for closing a GitHub issue"));
        assert!(issue_error(&["issues", "status", "12", "--to", "open", "--to", "closed"]).contains("only once"));
    }

    fn assigning_takes_people_me_or_nobody_and_exactly_one_of_them() {
        let (command, params, _) = issue_rpc(&["issues", "assign", "#12", "--to", "alice", "--to", "bob,carol"]);
        assert_eq!((command.as_str(), params), ("issues.assign", json!({"issue": "#12", "provider": null, "project": null, "to": ["alice", "bob", "carol"], "me": false, "none": false})));
        assert_eq!(issue_rpc(&["issues", "assign", "PRO-42", "--me"]).1, json!({"issue": "PRO-42", "provider": null, "project": null, "to": [], "me": true, "none": false}));
        assert_eq!(issue_rpc(&["issues", "assign", "PRO-42", "--none"]).1["none"], json!(true));
        for values in [
            &["issues", "assign", "12"][..],
            &["issues", "assign", "12", "--me", "--none"],
            &["issues", "assign", "12", "--to", "alice", "--me"],
            &["issues", "assign", "12", "--to", "alice", "--none"],
            &["issues", "assign", "12", "--to", ","],
        ] {
            assert!(issue_error(values).contains("exactly one of"), "{values:?}");
        }
        assert!(issue_error(&["issues", "assign", "12", "--to"]).contains("--to needs a value"));
    }

    fn labels_are_added_and_removed_by_name() {
        let (command, params, _) = issue_rpc(&["issues", "label", "#12", "--add", "bug", "--add", "needs review", "--remove", "triage"]);
        assert_eq!((command.as_str(), params), ("issues.label", json!({"issue": "#12", "provider": null, "project": null, "add": ["bug", "needs review"], "remove": ["triage"]})));
        // A label's name may hold a comma: it is never split.
        assert_eq!(issue_rpc(&["issues", "label", "12", "--remove", "a, b"]).1, json!({"issue": "12", "provider": null, "project": null, "add": [], "remove": ["a, b"]}));
        assert!(issue_error(&["issues", "label", "12"]).contains("--add or --remove"));
        assert!(issue_error(&["issues", "label", "12", "--add", "Bug", "--remove", "bug"]).contains("both added and removed"));
    }

    fn an_issue_is_created_in_a_named_project() {
        let (command, params, timeout) = issue_rpc(&["issues", "create", "--project", "raccoon", "--title", "Crash on start"]);
        assert_eq!(
            (command.as_str(), params),
            ("issues.create", json!({"project": "raccoon", "provider": null, "title": "Crash on start", "body": null, "team": null, "assignees": [], "labels": [], "state": null, "priority": null}))
        );
        assert_eq!(timeout, ISSUE_WRITE_TIMEOUT);
        let (_, params, _) = issue_rpc(&[
            "issues", "create", "--provider", "linear", "--project", "raccoon", "--title", "Flaky test", "--body", "Seen twice.", "--team", "PRO",
            "--assignee", "ada", "--label", "bug", "--label", "ci", "--state", "Todo", "--priority", "high",
        ]);
        assert_eq!(
            params,
            json!({"project": "raccoon", "provider": "linear", "title": "Flaky test", "body": "Seen twice.", "team": "PRO", "assignees": ["ada"], "labels": ["bug", "ci"], "state": "Todo", "priority": 2})
        );
        assert_eq!(issue_rpc(&["issues", "create", "--project", "p", "--title", "t", "--priority", "0"]).1["priority"], json!(0));
        assert!(issue_error(&["issues", "create", "--title", "t"]).contains("Missing --project"));
        assert!(issue_error(&["issues", "create", "--project", "p"]).contains("Missing --title"));
        assert!(issue_error(&["issues", "create", "--project", "p", "--title", " "]).contains("--title cannot be empty"));
        assert!(issue_error(&["issues", "create", "--project", "p", "--title", "t", "--priority", "p0"]).contains("--priority takes"));
        assert!(issue_error(&["issues", "create", "--project", "p", "--title", "t", "#12"]).contains("Unexpected argument #12"));
    }

    fn an_issue_command_says_where_it_runs() {
        let (_, params, _) = rpc_of(&["issues", "view", "12"]);
        let caller = &params["caller"];
        for key in ["session", "tab", "cwd"] {
            assert!(caller.get(key).is_some(), "{key}");
        }
        assert!(caller.get("agentEnvironment").is_none(), "nothing the caller says decides whether it is asked");
        for text in [help_text(), GUIDE.to_string()] {
            for command in ["issues view", "issues comment", "issues status", "issues assign", "issues label", "issues create"] {
                assert!(text.contains(command), "missing {command}");
            }
        }
    }

    fn existing_session_autopilot_needs_no_new_author_and_keeps_choices() {
        let (command, params, _) = issue_rpc(&["pipelines", "start", "author-tab", "--adopt-pr", "--no-auto-merge", "--resolve-conflicts"]);
        assert_eq!(command, "pipelines.start");
        assert_eq!(params, json!({"target":"author-tab","adoptPr":true,"autoMerge":false,"resolveConflicts":true}));
        assert_eq!(rpc_of(&["pipelines", "attach", "session"]).0, "pipelines.start");
        assert!(parse(&args(&["pipelines", "start"])).is_err());
        assert!(parse(&args(&["pipelines", "start", "s", "--auto-merge", "--no-auto-merge"])).is_err());
        assert!(parse(&args(&["pipelines", "start", "s", "--force"])).is_err());
    }

    fn resolver_restart_routes_through_authenticated_pipeline_actions() {
        let (command, params, timeout) = rpc_of(&["pipelines", "resolve", "938", "--restart", "--project", "terminalx"]);
        assert_eq!(command, "pipelines.act");
        assert_eq!(params, json!({"pipeline": "938", "project": "terminalx", "action": "restartResolve"}));
        assert_eq!(timeout, PIPELINE_TIMEOUT);
        assert!(parse(&args(&["pipelines", "resolve", "938"])).is_err());
        assert!(parse(&args(&["pipelines", "resolve", "--restart"])).is_err());
    }

    fn pipelines_are_listed_shown_and_steered_through_authenticated_control() {
        assert_eq!(rpc_of(&["pipelines", "list"]).0, "pipelines.list");
        assert_eq!(rpc_of(&["pipelines", "list", "--project", "raccoon"]).1, json!({"project": "raccoon"}));
        assert_eq!(rpc_of(&["pipelines", "show", "433"]), ("pipelines.show".to_string(), json!({"pipeline": "433", "project": null}), Duration::from_secs(30)));
        let (command, params, timeout) = issue_rpc(&["pipelines", "auto-merge", "ENG-42", "off"]);
        assert_eq!((command.as_str(), params), ("pipelines.autoMerge", json!({"pipeline": "ENG-42", "project": null, "value": false})));
        assert_eq!(timeout, PIPELINE_TIMEOUT);
        assert_eq!(rpc_of(&["pipelines", "auto-merge", "ENG-42", "on"]).1["value"], json!(true));
        for action in ["stop", "resume", "advance", "review", "merge", "refresh"] {
            let (command, params, _) = rpc_of(&["pipelines", action, "433"]);
            assert_eq!((command.as_str(), params), ("pipelines.act", json!({"pipeline": "433", "project": null, "action": action})));
        }
        // Two projects can each have a #12: the project says which is meant.
        assert_eq!(issue_rpc(&["pipelines", "auto-merge", "12", "on", "--project", "widgets"]).1, json!({"pipeline": "12", "project": "widgets", "value": true}));
        for (value, expected) in [("on", true), ("off", false)] {
            let (command, params, timeout) = rpc_of(&["pipelines", "resolve-conflicts", "ENG-42", value]);
            assert_eq!(command, "pipelines.resolveConflicts");
            assert_eq!(params["value"], expected);
            assert!(params["caller"].get("session").is_some() && params["caller"].get("tab").is_some());
            assert_eq!(timeout, PIPELINE_TIMEOUT);
        }
        assert!(parse(&args(&["pipelines", "resolve-conflicts", "433", "maybe"])).is_err());
        assert!(parse(&args(&["pipelines", "resolve-conflicts", "433"])).is_err());
        assert_eq!(rpc_of(&["pipelines", "stop", "--project", "widgets", "12"]).1["project"], json!("widgets"));
        assert_eq!(rpc_of(&["pipelines", "show", "12", "--project", "widgets"]).1["project"], json!("widgets"));
        assert_eq!(rpc_of(&["pipelines", "merge", "433", "--project", "widgets"]).1["project"], json!("widgets"));
        assert!(parse(&args(&["pipelines", "merge"])).is_err());
        assert!(parse(&args(&["pipelines", "auto-merge", "433", "maybe"])).is_err());
        assert!(parse(&args(&["pipelines", "auto-merge", "433"])).is_err());
        assert!(parse(&args(&["pipelines", "show"])).is_err());
    }

    fn a_cloud_session_is_created_without_waking_or_spending_unless_asked() {
        let project = "cloud:org-a:github.com/acme/api";
        let (command, params, timeout) = rpc_of(&["sessions", "create", "--project", project, "--prompt", "fix the login"]);
        assert_eq!(command, "cloud.sessions.create");
        assert_eq!(
            params,
            json!({"project": project, "prompt": "fix the login", "agent": null, "model": null, "effort": null, "mode": null, "useWorktree": true, "wake": false, "confirmSpend": false, "idempotencyKey": null})
        );
        assert!(timeout > crate::cloud_control::timeout_for("sessions.create", &json!({})));
        let (_, params, _) = rpc_of(&["sessions", "create", "--wake", "--confirm-spend", "--on-main", "--agent", "codex", "--idempotency-key", "k-1", "--prompt", "go", "--project", project]);
        assert_eq!((&params["wake"], &params["confirmSpend"], &params["useWorktree"], &params["agent"], &params["idempotencyKey"]), (&json!(true), &json!(true), &json!(false), &json!("codex"), &json!("k-1")));
        assert!(parse(&args(&["sessions", "create", "--project", project, "--prompt", " "])).is_err());
        // A local project still needs its agent named, and takes no cloud flag.
        assert!(parse(&args(&["sessions", "create", "--project", "raccoon", "--prompt", "go"])).is_err());
        assert!(parse(&args(&["sessions", "create", "--project", "raccoon", "--agent", "codex", "--prompt", "go", "--wake"])).is_err());
    }

    fn a_cloud_session_can_start_from_an_issue_and_is_never_asked_to_merge() {
        let project = "cloud:org-a:github.com/acme/api";
        // The issue is its own prompt.
        let (command, params, _) = rpc_of(&["sessions", "create", "--project", project, "--issue", "#433"]);
        assert_eq!(command, "cloud.sessions.create");
        assert_eq!((&params["issue"], &params["prompt"], &params["provider"], &params["noPipeline"], &params["useWorktree"]), (&json!("#433"), &json!(""), &json!(null), &json!(false), &json!(true)));
        let (_, params, _) = rpc_of(&["sessions", "create", "--project", project, "--issue", "ENG-42", "--provider", "linear", "--prompt", "Keep it small", "--no-pipeline", "--wake"]);
        assert_eq!((&params["issue"], &params["provider"], &params["prompt"], &params["noPipeline"], &params["wake"]), (&json!("ENG-42"), &json!("linear"), &json!("Keep it small"), &json!(true), &json!(true)));
        // A cloud workspace has no switch to merge by itself.
        for flag in ["--auto-merge", "--no-auto-merge"] {
            let refused = parse(&args(&["sessions", "create", "--project", project, "--issue", "#433", flag])).unwrap_err();
            assert!(refused.message.contains("never merges by itself"), "{flag}: {}", refused.message);
        }
        for (flag, expected) in [("--resolve-conflicts", true), ("--no-resolve-conflicts", false)] {
            let (_, params, _) = rpc_of(&["sessions", "create", "--project", project, "--issue", "ENG-42", flag]);
            assert_eq!(params["resolveConflicts"], expected);
            assert!(params.get("autoMerge").is_none());
        }
        // The issue's own options need an issue; a plain session still needs its prompt.
        assert!(parse(&args(&["sessions", "create", "--project", project, "--prompt", "go", "--no-pipeline"])).is_err());
        assert!(parse(&args(&["sessions", "create", "--project", project, "--provider", "github", "--prompt", "go"])).is_err());
        assert!(parse(&args(&["sessions", "create", "--project", project])).is_err());
    }

    fn parses_names_and_rename_commands() {
        for (argv, expected_command, expected_params) in [
            (vec!["sessions", "create", "--title", "#203 fix", "--name", "fix-203", "--project", "p", "--agent", "codex", "--prompt", "fix it"],
             "sessions.create", json!({"title": "#203 fix", "name": "fix-203", "useWorktree": true})),
            (vec!["sessions", "rename", "s1", "--title", "#203 review"],
             "sessions.rename", json!({"session": "s1", "title": "#203 review"})),
            (vec!["worktrees", "rename", "--name", "fix-203", "old", "--project", "p"],
             "worktrees.rename", json!({"worktree": "old", "name": "fix-203", "project": "p"})),
            (vec!["worktrees", "rename", "old", "--name", "fix-203"],
             "worktrees.rename", json!({"worktree": "old", "name": "fix-203", "project": null})),
        ] {
            let Action::Rpc { command, params, .. } = parse(&args(&argv)).unwrap().action else { panic!("expected rpc") };
            assert_eq!(command, expected_command);
            for (key, value) in expected_params.as_object().unwrap() {
                assert_eq!(&params[key], value, "{key}");
            }
        }
        for argv in [
            vec!["sessions", "rename", "s1"],
            vec!["sessions", "rename", "--title", "t"],
            vec!["worktrees", "rename", "old"],
            vec!["worktrees", "rename", "old", "--name"],
            vec!["sessions", "create", "--project", "p", "--agent", "codex", "--prompt", "fix", "--name", "fix-203", "--on-main"],
        ] {
            assert_eq!(parse(&args(&argv)).unwrap_err().code, "invalid_arguments");
        }
        for text in [help_text(), GUIDE.to_string()] {
            for command in ["sessions rename", "worktrees rename", "--title", "--name"] {
                assert!(text.contains(command), "missing {command}");
            }
        }
    }

    fn parses_session_creation_independent_of_flag_order() {
        let parsed = parse(&args(&[
            "sessions",
            "create",
            "--prompt",
            "reply once",
            "--json",
            "--agent",
            "codex",
            "--on-main",
            "--project",
            "raccoon",
            "--effort",
            "high",
        ]))
        .unwrap();
        assert!(parsed.json);
        let Action::Rpc {
            command, params, ..
        } = parsed.action
        else {
            panic!("expected rpc")
        };
        assert_eq!(command, "sessions.create");
        assert_eq!(params["project"], "raccoon");
        assert_eq!(params["agent"], "codex");
        assert_eq!(params["prompt"], "reply once");
        assert_eq!(params["useWorktree"], false);
        assert_eq!(params["onMain"], true);
        assert_eq!(params["effort"], "high");
    }

    fn session_creation_defaults_to_a_worktree_without_on_main_acknowledgement() {
        let parsed = parse(&args(&[
            "sessions",
            "create",
            "--project",
            "raccoon",
            "--agent",
            "codex",
            "--prompt",
            "reply once",
        ]))
        .unwrap();
        let Action::Rpc { params, .. } = parsed.action else {
            panic!("expected rpc")
        };
        assert_eq!(params["useWorktree"], true);
        assert_eq!(params["onMain"], false);
    }

    fn destructive_worktree_command_carries_confirmation() {
        let parsed = parse(&args(&[
            "worktrees",
            "delete",
            "feature",
            "--project",
            "raccoon",
            "--yes",
        ]))
        .unwrap();
        let Action::Rpc {
            command, params, ..
        } = parsed.action
        else {
            panic!("expected rpc")
        };
        assert_eq!(command, "worktrees.delete");
        assert_eq!(params["confirmed"], true);
        assert_eq!(params["worktree"], "feature");
        assert_eq!((&params["dryRun"], &params["sessions"]), (&json!(false), &json!(null)), "naming no sessions is not naming none");
    }

    /// #719: the delete can be previewed, and told which sessions the caller
    /// saw; the listing can ask for exactly what the delete would take.
    fn a_worktree_delete_can_be_previewed_and_name_the_sessions_it_expects() {
        let (command, params, _) = rpc_of(&["worktrees", "delete", "zero-comparison", "--dry-run", "--project", "raccoon"]);
        assert_eq!(command, "worktrees.delete");
        assert_eq!(params, json!({"project": "raccoon", "worktree": "zero-comparison", "confirmed": false, "force": false, "dryRun": true, "sessions": null}));

        let (_, params, _) = rpc_of(&["worktrees", "delete", "zero-comparison", "--yes", "--sessions", "01a1787e, 01a174ef-2919,"]);
        assert_eq!((&params["confirmed"], &params["sessions"]), (&json!(true), &json!(["01a1787e", "01a174ef-2919"])));
        // An empty list says the worktree should hold no sessions at all.
        assert_eq!(rpc_of(&["worktrees", "delete", "w", "--yes", "--sessions", ""]).1["sessions"], json!([]));
        assert!(parse(&args(&["worktrees", "delete", "w", "--yes", "--dry-run"])).is_err());
        assert!(parse(&args(&["worktrees", "delete", "w", "--yes", "--sessions"])).is_err(), "--sessions needs a value");

        let (command, params, _) = rpc_of(&["sessions", "list", "--worktree", "zero-comparison", "--project", "raccoon"]);
        assert_eq!((command.as_str(), params), ("sessions.list", json!({"project": "raccoon", "quick": false, "archived": false, "worktree": "zero-comparison"})));
        for refused in [&["--quick"][..], &["--archived"], &["--cloud"], &["--org", "Acme"]] {
            let mut values = vec!["sessions", "list", "--worktree", "w"];
            values.extend_from_slice(refused);
            assert!(parse(&args(&values)).is_err(), "{refused:?}");
        }
        for text in [help_text(), GUIDE.to_string()] {
            for usage in ["sessions list --worktree", "--dry-run", "--sessions"] {
                assert!(text.contains(usage), "missing {usage}");
            }
        }
    }

    fn rejects_conflicting_session_locations_and_unknown_flags() {
        let conflict = parse(&args(&[
            "sessions",
            "create",
            "--project",
            "p",
            "--agent",
            "codex",
            "--prompt",
            "hi",
            "--worktree",
            "--on-main",
        ]))
        .unwrap_err();
        assert_eq!(conflict.code, "invalid_arguments");

        let unknown = parse(&args(&["status", "--invented"])).unwrap_err();
        assert!(unknown.message.contains("Unexpected argument"));
    }

    fn skills_get_is_local_and_version_matched() {
        let parsed = parse(&args(&["skills", "get", "terminalx-cli", "--full"])).unwrap();
        assert!(matches!(parsed.action, Action::Guide { name: "terminalx-cli", .. }));
        assert!(GUIDE.contains("TERMINALX_NEXT_SOCKET"));
        assert!(SKILL_STUB.contains("discovery stub"));

        let computer = parse(&args(&["skills", "get", "computer-use"])).unwrap();
        let Action::Guide { name, guide } = computer.action else {
            panic!("expected guide")
        };
        assert_eq!(name, "computer-use");
        assert!(guide.contains("terminalx computer get-app-state"));
        assert!(COMPUTER_SKILL_STUB.contains("terminalx skills get computer-use"));

        let unknown = parse(&args(&["skills", "get", "browser-use"])).unwrap_err();
        assert_eq!(unknown.code, "not_found");
    }

    fn computer_commands_route_through_the_computer_parser() {
        let parsed = parse(&args(&["computer", "click", "--app", "Finder", "--element-index", "3", "--json"])).unwrap();
        assert!(parsed.json);
        let Action::Rpc { command, params, timeout } = parsed.action else {
            panic!("expected rpc")
        };
        assert_eq!(command, "computer.click");
        assert_eq!(params["elementIndex"], 3);
        assert_eq!(timeout, crate::computer::cli::CLI_TIMEOUT);

        let mut stdin = || Ok::<_, ControlError>("hunter2".to_string());
        let parsed = parse_with_stdin(&args(&["computer", "set-value", "--app", "Finder", "--element-index", "1", "--value-stdin"]), &mut stdin).unwrap();
        let Action::Rpc { params, .. } = parsed.action else {
            panic!("expected rpc")
        };
        assert_eq!(params["value"], "hunter2");
    }

    /// A stream that refuses every write: a broken pipe when the reader has
    /// gone, or some other failure.
    struct Failing(io::ErrorKind);

    impl Write for Failing {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(self.0.into())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn run_into(values: &[&str], stdout: &mut dyn Write, stderr: &mut dyn Write) -> i32 {
        run(&args(values), &mut Output { stdout, stderr })
    }

    fn a_closed_pipe_ends_the_output_and_keeps_the_status() {
        let closed = || Failing(io::ErrorKind::BrokenPipe);
        let mut stderr = Vec::new();
        assert_eq!(run_into(&["--help"], &mut closed(), &mut stderr), 0);
        assert_eq!(run_into(&["--version", "--json"], &mut closed(), &mut stderr), 0);
        assert_eq!(run_into(&["skills", "get", "terminalx-cli", "--full"], &mut closed(), &mut stderr), 0);
        assert!(stderr.is_empty(), "{}", String::from_utf8_lossy(&stderr));
        // A usage error keeps its 2 on either stream.
        assert_eq!(run_into(&["invented"], &mut Vec::new(), &mut closed()), 2);
        assert_eq!(run_into(&["invented", "--json"], &mut closed(), &mut Vec::new()), 2);
        // A call carried out in the app keeps its own status.
        assert_eq!(exit_status(0, Err(io::ErrorKind::BrokenPipe.into()), &mut stderr), 0);
        assert_eq!(exit_status(1, Err(io::ErrorKind::BrokenPipe.into()), &mut stderr), 1);
        assert!(stderr.is_empty());
    }

    fn any_other_failed_write_is_an_error() {
        let mut stderr = Vec::new();
        assert_eq!(run_into(&["--version"], &mut Failing(io::ErrorKind::StorageFull), &mut stderr), 1);
        let said = String::from_utf8(stderr).unwrap();
        assert!(said.starts_with("terminalx: could not write the output: "), "{said}");
        assert_eq!(exit_status(2, Err(io::ErrorKind::Other.into()), &mut Vec::new()), 2);
    }

    fn output_is_written_as_println_wrote_it() {
        let mut stdout = Vec::new();
        assert_eq!(run_into(&["--version"], &mut stdout, &mut Vec::new()), 0);
        assert_eq!(String::from_utf8(stdout).unwrap(), format!("{}\n", env!("CARGO_PKG_VERSION")));

        let mut stdout = Vec::new();
        assert_eq!(run_into(&["--help"], &mut stdout, &mut Vec::new()), 0);
        assert_eq!(String::from_utf8(stdout).unwrap(), format!("{}\n", help_text()));

        // The guide keeps its own final newline and gains no second one.
        let mut stdout = Vec::new();
        assert_eq!(run_into(&["skills", "get", "terminalx-cli"], &mut stdout, &mut Vec::new()), 0);
        assert!(GUIDE.ends_with('\n') && !GUIDE.ends_with("\n\n"));
        assert_eq!(String::from_utf8(stdout).unwrap(), GUIDE);

        let mut stdout = Vec::new();
        assert_eq!(run_into(&["skills", "get", "computer-use", "--json"], &mut stdout, &mut Vec::new()), 0);
        let reply: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(reply["result"]["guide"], COMPUTER_GUIDE);

        // An error goes to standard error with its recovery, or whole to
        // standard output with --json.
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        assert_eq!(run_into(&["invented"], &mut stdout, &mut stderr), 2);
        assert!(stdout.is_empty());
        assert_eq!(
            String::from_utf8(stderr).unwrap(),
            "invalid_arguments: Unknown command group invented.\nRecovery: Run terminalx --help and correct the named argument.\n"
        );
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        assert_eq!(run_into(&["invented", "--json"], &mut stdout, &mut stderr), 2);
        assert!(stderr.is_empty());
        let reply: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(reply["error"]["code"], "invalid_arguments");
    }

    fn public_copy_uses_the_terminalx_identity() {
        assert!(HELP.starts_with("terminalx — control a running TerminalX app"));
        let help = help_text();
        assert!(help.contains("terminalx computer get-app-state --app <app>"));
        assert!(help.contains("snapshot [--interactive]"));
        assert!(!help.contains("BROWSER_HELP"));
        assert!(!help.contains("COMPUTER_HELP"));
        for copy in [help.as_str(), GUIDE, SKILL_STUB, COMPUTER_GUIDE, COMPUTER_SKILL_STUB] {
            assert!(!copy.contains("Raccoon app"));
            assert!(!copy.contains("Raccoon →"));
            assert!(!copy.contains("/Applications/Raccoon.app"));
            assert!(!copy.contains("terminalx-legacy"));
            assert!(!copy.contains("terminalx-dev"));
            assert!(!copy.contains("TERMINALX_CLI_COMMAND"));
        }
    }

    /// The commands the orchestrator guide names: every `terminalx …` line in a code block
    /// and every `terminalx …` span of inline code.
    fn orchestrator_guide_commands() -> Vec<String> {
        let mut commands = Vec::new();
        let mut fenced = false;
        for line in ORCHESTRATOR_GUIDE.lines() {
            if line.trim_start().starts_with("```") {
                fenced = !fenced;
            } else if fenced {
                if line.trim_start().starts_with("terminalx ") {
                    commands.push(line.trim().to_string());
                }
            } else {
                commands.extend(line.split('`').skip(1).step_by(2).filter(|span| span.starts_with("terminalx ")).map(str::to_string));
            }
        }
        commands
    }

    fn the_orchestrator_guide_is_served_and_its_stub_names_it() {
        let parsed = parse(&args(&["skills", "get", "terminalx-orchestrator"])).unwrap();
        let Action::Guide { name, guide } = parsed.action else { panic!("expected guide") };
        assert_eq!((name, guide), ("terminalx-orchestrator", ORCHESTRATOR_GUIDE));
        assert!(ORCHESTRATOR_GUIDE.ends_with('\n') && !ORCHESTRATOR_GUIDE.ends_with("\n\n"));
        assert!(ORCHESTRATOR_SKILL_STUB.starts_with("---\nname: terminalx-orchestrator\n"));
        assert!(ORCHESTRATOR_SKILL_STUB.contains("terminalx skills get terminalx-orchestrator"));
        assert!(ORCHESTRATOR_SKILL_STUB.contains("discovery stub"));
        // The stub triggers on the requests the issue names.
        for trigger in ["split", "parallelise", "delegate"] {
            assert!(ORCHESTRATOR_SKILL_STUB.contains(trigger), "the stub does not trigger on {trigger}");
        }
        for text in [help_text(), ORCHESTRATOR_GUIDE.to_string(), ORCHESTRATOR_SKILL_STUB.to_string()] {
            assert!(!text.contains("Raccoon") && !text.contains("terminalx-legacy"));
        }
        assert!(help_text().contains("terminalx skills get terminalx-cli|computer-use|local-vm|terminalx-orchestrator"));
        // Every skill the help offers is one the binary embeds, and the other way round.
        for (known, _, _) in SKILLS {
            assert!(help_text().contains(known), "the help does not name {known}");
        }
    }

    fn the_orchestrator_guide_names_only_commands_and_flags_the_cli_has() {
        let help = help_text();
        let commands = orchestrator_guide_commands();
        // The commands the lead needs are all in it, not just some.
        for needed in ["terminalx runs create --from", "terminalx runs start", "terminalx wait --children-of", "terminalx sessions report --children-of", "terminalx skills get terminalx-orchestrator"] {
            assert!(commands.iter().any(|command| command.starts_with(needed)), "the guide never runs {needed}");
        }
        for command in &commands {
            // `terminalx <group> [<action>]`: the words before the first argument.
            let words: Vec<&str> = command.split_whitespace().skip(1).take_while(|word| word.chars().all(|c| c.is_ascii_lowercase() || c == '-') && !word.starts_with('-')).take(2).collect();
            assert!(!words.is_empty(), "no command in {command:?}");
            assert!(help.contains(&format!("terminalx {}", words.join(" "))), "`{command}` is not a command of the CLI");
            if words[..] == ["skills", "get"] {
                let name = command.split_whitespace().nth(3).unwrap();
                assert!(SKILLS.iter().any(|(known, _, _)| *known == name), "`{command}` asks for a guide that is not embedded");
            }
            for flag in command.split_whitespace().filter(|word| word.starts_with("--")) {
                let flag = flag.trim_end_matches(|c: char| !c.is_ascii_alphanumeric());
                assert!(help.contains(flag), "`{command}` uses {flag}, which the CLI does not have");
                assert!(GUIDE.contains(flag), "`{command}` uses {flag}, which the CLI guide does not document");
            }
        }
        // The CLI guide has the sections this guide sends the lead to.
        for heading in ["### Worker reports", "### Orchestration runs"] {
            assert!(GUIDE.contains(heading), "the CLI guide has no {heading}");
        }
    }

    fn the_orchestrator_guides_plan_example_passes_runs_create_validation() {
        use crate::orchestration::plan;
        let json = ORCHESTRATOR_GUIDE.split("```json\n").nth(1).and_then(|rest| rest.split("\n```").next()).expect("the guide has a plan example");
        let plan = plan::parse(&serde_json::from_str(json).expect("the example is JSON")).unwrap_or_else(|error| panic!("the example is refused: {error:?}"));
        let agents = ["claude".to_string(), "codex".to_string()];
        let rules = |piece_limit, approval| plan::Rules { piece_limit, default_agent: "claude", agents: &agents, worker_mode: "bypassPermissions", approval, checkout: None, routing: &crate::orchestration::routing::tests::TABLE, models: &crate::orchestration::routing::tests::MODELS, lead_model: "fable" };
        // Valid under the default limit with a person approving it, and still valid where nobody does.
        let pieces = plan::validate(&plan, &rules(8, true)).unwrap_or_else(|error| panic!("the example is refused: {error:?}"));
        plan::validate(&plan, &rules(8, false)).unwrap();
        assert_eq!(pieces.len(), 4);
        // The example shows what the guide teaches: a dependency, owned paths that do not overlap,
        // a read-only piece that owns nothing, and every piece checkable.
        assert!(plan.pieces.iter().any(|piece| piece.depends_on == ["store"]));
        assert!(plan.pieces.iter().any(|piece| piece.owns.is_empty()));
        // Every piece is checkable by a command, or says why none can be: the rule `runs create` holds it to.
        assert!(plan.pieces.iter().all(|piece| {
            let command = piece.done_checks.iter().any(|check| matches!(check, crate::orchestration::Check::Command { .. }));
            (command || (piece.review_only && !piece.review_only_reason.trim().is_empty())) && piece.model.is_empty() && piece.effort.is_none()
        }));
        // The code pieces carry a command; the read-only survey is the one that is review-only.
        let review_only: Vec<&str> = plan.pieces.iter().filter(|piece| piece.review_only).map(|piece| piece.id.as_str()).collect();
        assert_eq!(review_only, ["survey"]);
        // The words that make the example a lesson rather than a template: the guide says why.
        assert!(ORCHESTRATOR_GUIDE.contains("A piece that reads text from outside the repository"));
    }

    fn the_orchestrator_guide_teaches_each_part_the_issue_asks_for() {
        for said in [
            // The gate, and saying so when the answer is to stay.
            "do not need each other's output", "its own done-check", "would not fit in your context", "say which one failed",
            // How many, how to cut.
            "Three to five workers", "One owner per file", "`owns_outside_repository`", "competing hypothesis",
            // The brief, field by field, and the verifier rule.
            "`goal`", "`why`", "`scope`", "`known`", "`readFirst`", "`doneChecks`", "`reviewOnly`", "`limits`", "`terminalx-report`", "the material, not your conclusion",
            // Reading reports and disagreement.
            "Route on the `status` line", "Check the evidence", "`couldNotRead`", "as a gap", "the one\nobservable fact", "Do not pick the more confident",
            // What stays, and context.
            "Edits that span pieces", "Judgment calls", "Merging", "`terminalx runs merge --json`", "`terminalx runs send-back <piece>`", "pushed or shared", "references, not content",
            // Deterministic first, never poll.
            "Never poll", "wait --children-of", "Write a `command` done-check",
            // Models come from the routing table and the ladder.
            "routing table", "escalation ladder",
        ] {
            assert!(ORCHESTRATOR_GUIDE.contains(said), "the orchestrator guide does not say {said:?}");
        }
        // No model name to go stale: the guide points at the table instead.
        let lower = ORCHESTRATOR_GUIDE.to_lowercase();
        for model in ["opus", "sonnet", "haiku", "fable", "gpt", "gemini"] {
            assert!(!lower.contains(model), "the guide names a model: {model}");
        }
    }

    /// `machines …`, `--machine` and `machine:` keys (PRO-356).
    fn machine_commands_go_to_the_app_as_machine_calls() {
        let err = |values: &[&str]| parse(&args(values)).unwrap_err();
        // The machines this computer operates.
        assert_eq!(rpc_of(&["machines", "list", "--json"]).0, "machine.list");
        assert_eq!(rpc_of(&["machines", "status", "Mac mini"]), ("machine.status".into(), json!({"machine": "Mac mini"}), Duration::from_secs(75)));
        let (command, params, timeout) = rpc_of(&["machines", "add", "--code", " txm2.abc "]);
        assert_eq!((command.as_str(), params), ("machine.add", json!({"code": "txm2.abc", "route": "relayAndNearby"})));
        // Pairing waits for Allow on the machine (two minutes).
        assert!(timeout > Duration::from_secs(150));
        assert_eq!(rpc_of(&["machines", "add", "--code", "txm2.abc", "--this-network"]).1["route"], "thisNetwork");
        // The first call carries no fingerprint, so the app shows it and pairs nothing.
        assert!(rpc_of(&["machines", "add", "--code", "txm2.abc"]).1.get("fingerprint").is_none());
        assert_eq!(rpc_of(&["machines", "add", "--code", "txm2.abc", "--fingerprint", "CEF4 2468 FE26 9E4B"]).1["fingerprint"], "CEF4 2468 FE26 9E4B");
        assert_eq!(rpc_of(&["machines", "remove", "m1", "--yes"]).1, json!({"machine": "m1", "confirmed": true}));
        assert_eq!(rpc_of(&["machines", "remove", "m1"]).1["confirmed"], false);
        for refused in [&["machines"][..], &["machines", "add"], &["machines", "add", "--code", " "], &["machines", "status"], &["machines", "rename", "m1"], &["machines", "list", "extra"]] {
            assert_eq!(err(refused).code, "invalid_arguments", "{refused:?}");
        }

        // A new session on a machine prints its key; send, read and wait take it from here.
        let (command, params, timeout) = rpc_of(&["sessions", "create", "--machine", "Mac mini", "--project", "api", "--prompt", "go"]);
        assert_eq!(command, "machine.sessions.create");
        assert_eq!(params, json!({"machine": "Mac mini", "project": "api", "prompt": "go", "agent": null, "model": null, "effort": null, "mode": null, "title": null, "name": null, "base": null, "useWorktree": true, "idempotencyKey": null}));
        assert!(timeout > Duration::from_secs(120));
        let (_, params, _) = rpc_of(&["sessions", "create", "--project", "machine:m1:p1", "--prompt", "go", "--agent", "codex", "--on-main", "--idempotency-key", "k1", "--experimental-codex-stdio"]);
        assert_eq!((params["machine"].clone(), params["useWorktree"].clone(), params["agent"].clone(), params["nativeCodex"].clone()), (json!("m1"), json!(false), json!("codex"), json!(true)));
        assert_eq!(rpc_of(&["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", "go", "--base", "release", "--name", "fix"]).1["base"], "release");
        for refused in [
            &["sessions", "create", "--machine", "m1", "--project", "api", "--issue", "42"][..],
            &["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", "go", "--parent", "s1"],
            &["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", "go", "--account", "a"],
            &["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", "go", "--quick"],
            &["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", "go", "--auto-merge"],
            &["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", "go", "--on-main", "--base", "x"],
            &["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", "go", "--on-main", "--worktree"],
            &["sessions", "create", "--machine", "m1", "--project", "api", "--prompt", " "],
            &["sessions", "create", "--machine", "m1", "--project", "api"],
            &["sessions", "create", "--machine", "", "--project", "api", "--prompt", "go"],
        ] {
            assert_eq!(err(refused).code, "invalid_arguments", "{refused:?}");
        }

        let key = "machine:m1:p1:0198c";
        assert_eq!(rpc_of(&["send", key, "hello"]), ("machine.send".into(), json!({"machine": "m1", "target": key, "text": "hello", "tab": null, "idempotencyKey": null}), Duration::from_secs(75)));
        assert_eq!(rpc_of(&["send", "0198c", "hi", "--machine", "Mac mini", "--tab", "t1", "--idempotency-key", "k"]).1, json!({"machine": "Mac mini", "target": "0198c", "text": "hi", "tab": "t1", "idempotencyKey": "k"}));
        // The text is never a target: a message that starts with machine: goes to this computer's session.
        assert_eq!(rpc_of(&["send", "0198c", "machine: check the logs"]).0, "send");
        assert_eq!(rpc_of(&["read", key, "--tail", "5"]).1, json!({"machine": "m1", "target": key, "since": null, "tail": 5, "tab": null}));
        assert_eq!(rpc_of(&["read", "0198c", "--machine", "m1", "--tab", "t1"]).0, "machine.read");
        let (command, params, timeout) = rpc_of(&["wait", key, "--timeout", "600"]);
        assert_eq!((command.as_str(), params), ("machine.wait", json!({"machine": "m1", "target": key, "timeoutSeconds": 600, "tab": null})));
        assert_eq!(timeout, Duration::from_secs(75));
        assert_eq!(rpc_of(&["wait", "0198c", "--machine", "m1"]).0, "machine.wait");
        for refused in [&["wait", key, "s2"][..], &["wait", key, "--any"], &["wait", "--machine", "m1", "--children-of", "s1"], &["wait", "s1", key]] {
            assert_eq!(err(refused).code, "invalid_arguments", "{refused:?}");
        }
        assert_eq!(rpc_of(&["tabs", "list", key]), ("machine.tabs.list".into(), json!({"machine": "m1", "session": key}), Duration::from_secs(75)));
        assert_eq!(rpc_of(&["sessions", "rename", key, "--title", "T"]).1, json!({"machine": "m1", "session": key, "title": "T"}));
        assert_eq!(rpc_of(&["sessions", "archive", key, "machine:m1:p1:0198d"]).1, json!({"machine": "m1", "sessions": [key, "machine:m1:p1:0198d"], "archived": true}));
        assert_eq!(rpc_of(&["sessions", "unarchive", "0198c", "--machine", "m1"]).1, json!({"machine": "m1", "sessions": ["0198c"], "archived": false}));
        assert_eq!(err(&["sessions", "archive", key, "0198d"]).code, "invalid_arguments");
        for refused in [&["sessions", "show", "s1", "--machine", "m1"][..], &["sessions", "usage", "s1", "--machine", "m1"], &["sessions", "status", "s1", "--status", "done", "--machine", "m1"]] {
            assert!(err(refused).message.contains("--machine applies to"), "{refused:?}");
        }

        // Lists: one machine's, or every computer's.
        assert_eq!(rpc_of(&["projects", "list", "--machine", "m1"]), ("machine.projects.list".into(), json!({"machine": "m1"}), Duration::from_secs(75)));
        assert_eq!(err(&["projects", "list", "--machine", "m1", "--cloud"]).code, "invalid_arguments");
        assert_eq!(rpc_of(&["sessions", "list", "--machine", "m1", "--project", "api", "--archived"]).1, json!({"machine": "m1", "project": "api", "archived": true}));
        assert_eq!(rpc_of(&["sessions", "list", "--all-machines"]), ("sessions.list".into(), json!({"project": null, "quick": false, "archived": false, "worktree": null, "allMachines": true}), Duration::from_secs(30)));
        for refused in [
            &["sessions", "list", "--all-machines", "--machine", "m1"][..],
            &["sessions", "list", "--all-machines", "--project", "p"],
            &["sessions", "list", "--machine", "m1", "--quick"],
            &["sessions", "list", "--machine", "m1", "--cloud"],
            &["sessions", "list", "--machine", "m1", "--worktree", "w"],
            &["sessions", "list", "--machine", "m1", "--children-of", "s1"],
        ] {
            assert_eq!(err(refused).code, "invalid_arguments", "{refused:?}");
        }

        // Permissions and worktrees of a machine.
        assert_eq!(rpc_of(&["permissions", "list", "--machine", "m1"]).0, "machine.permissions.list");
        assert_eq!(rpc_of(&["permissions", "allow", "r1", "--option", "allow_always", "--machine", "m1"]).1, json!({"machine": "m1", "request": "r1", "option": "allow_always"}));
        assert_eq!(rpc_of(&["permissions", "deny", "r1", "--machine", "m1"]).1, json!({"machine": "m1", "request": "r1", "option": null}));
        assert_eq!(rpc_of(&["worktrees", "list", "--machine", "m1"]).1, json!({"machine": "m1", "project": null}));
        let (command, params, timeout) = rpc_of(&["worktrees", "delete", "fix", "--machine", "m1", "--project", "api", "--yes"]);
        assert_eq!((command.as_str(), params["worktree"].clone(), params["confirmed"].clone()), ("machine.worktrees.delete", json!("fix"), json!(true)));
        assert!(timeout > Duration::from_secs(300));
        assert_eq!(err(&["worktrees", "delete", "fix", "--machine", "m1"]).code, "invalid_arguments");
        assert!(err(&["worktrees", "rename", "fix", "--name", "x", "--machine", "m1"]).message.contains("does not serve"));

        // --machine is refused where it means nothing.
        for refused in [&["status", "--machine", "m1"][..], &["issues", "list", "--project", "p", "--machine", "m1"], &["runs", "list", "--machine", "m1"]] {
            assert_eq!(err(refused).code, "invalid_arguments", "{refused:?}");
        }
    }

    /// Without `--machine`, `--all-machines` or a `machine:` key, every request is word for word what it was.
    fn without_a_machine_every_command_is_unchanged() {
        assert_eq!(rpc_of(&["projects", "list"]), ("projects.list".into(), json!({}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["sessions", "list"]), ("sessions.list".into(), json!({"project": null, "quick": false, "archived": false, "worktree": null}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["tabs", "list", "s1"]), ("tabs.list".into(), json!({"session": "s1"}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["send", "s1", "hi"]), ("send".into(), json!({"target": "s1", "text": "hi"}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["read", "s1"]), ("read".into(), json!({"target": "s1", "since": null, "tail": null}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["sessions", "rename", "s1", "--title", "T"]).0, "sessions.rename");
        assert_eq!(rpc_of(&["sessions", "archive", "s1"]).1, json!({"sessions": ["s1"]}));
        assert_eq!(rpc_of(&["permissions", "allow", "r1"]), ("permissions.allow".into(), json!({"request": "r1", "option": null}), Duration::from_secs(30)));
        assert_eq!(rpc_of(&["worktrees", "list"]).0, "worktrees.list");
        assert_eq!(rpc_of(&["sessions", "create", "--project", "p", "--agent", "claude", "--prompt", "go"]).0, "sessions.create");
        assert_eq!(rpc_of(&["wait", "s1"]).0, "wait");
    }

    fn a_machine_wait_is_asked_in_short_calls() {
        let params = json!({"machine": "m1", "target": "machine:m1:p:s", "timeoutSeconds": 45, "tab": null});
        let mut asked = Vec::new();
        let response = chunked_wait("machine.wait", &params, Duration::from_secs(75), &mut |command, params, _| {
            assert_eq!(command, "machine.wait");
            asked.push(params["timeoutSeconds"].as_u64().unwrap());
            Ok(ControlResponse::success("1", json!({"reason": "timeout"})))
        })
        .unwrap();
        assert_eq!(asked, vec![30, 15]);
        assert_eq!(response.result.unwrap()["reason"], "timeout");
        // An offline machine is answered at once, with its own code, and not asked again.
        let mut calls = 0;
        let offline = chunked_wait("machine.wait", &params, Duration::from_secs(75), &mut |_, _, _| {
            calls += 1;
            Err(ControlError::new(crate::machine_control::OFFLINE, "Mac mini is offline: no route to it answers.", None::<String>))
        });
        assert_eq!((calls, offline.unwrap_err().code.as_str()), (1, "machine_offline"));
    }

    #[test]
    fn cli_batch_1() {
        configuration_reads_select_a_project();
        a_new_session_names_who_started_it_and_a_leads_workers_are_listed_and_stopped();
        runs_are_created_from_a_plan_file_and_driven_by_id_or_from_inside_their_lead();
        bots_suggest_and_memory_tidy_carry_their_session();
        bots_commands_name_a_role_a_name_or_a_bot();
        the_access_gates_help_groups_are_command_groups_here();
        sessions_create_carries_an_account_only_when_one_is_named();
        sessions_usage_reads_one_session_or_a_lead_and_its_workers();
        experimental_codex_transport_requires_an_explicit_creation_flag();
        vm_commands_reach_the_app_and_the_first_start_may_download();
        review_comments_parse_ranges_and_reject_incomplete_or_ambiguous_arguments();
        a_quick_chat_is_created_and_listed_without_a_project();
        a_workers_report_is_asked_for_at_its_start_and_read_with_one_command();
        session_pinning_commands_accept_one_selector();
    }

    #[test]
    fn cli_batch_2() {
        manual_session_status_accepts_only_the_five_workflow_values();
        sessions_are_archived_and_brought_back_several_at_once_and_the_archived_ones_listed();
        the_floating_window_is_shown_hidden_and_toggled_from_the_command_line();
        sharing_cli_carries_explicit_access_policy_and_revocation_semantics();
        a_cloud_key_or_flag_sends_the_same_verbs_to_the_cloud_commands();
        a_cloud_wait_is_asked_in_short_calls_until_the_tab_settles_or_the_timeout_passes();
        a_wait_on_several_sessions_is_one_call_that_names_them_all();
        local_targets_keep_their_commands_and_refuse_cloud_only_options();
        a_session_starts_from_an_issue_and_carries_the_merge_switch();
        an_issue_is_viewed_with_or_without_its_comments();
        a_comment_comes_from_the_command_line_a_file_or_standard_input();
        a_status_move_names_its_state_and_a_github_close_its_reason();
        assigning_takes_people_me_or_nobody_and_exactly_one_of_them();
        labels_are_added_and_removed_by_name();
    }

    #[test]
    fn cli_batch_3() {
        an_issue_is_created_in_a_named_project();
        an_issue_command_says_where_it_runs();
        existing_session_autopilot_needs_no_new_author_and_keeps_choices();
        resolver_restart_routes_through_authenticated_pipeline_actions();
        pipelines_are_listed_shown_and_steered_through_authenticated_control();
        a_cloud_session_is_created_without_waking_or_spending_unless_asked();
        a_cloud_session_can_start_from_an_issue_and_is_never_asked_to_merge();
        parses_names_and_rename_commands();
        parses_session_creation_independent_of_flag_order();
        session_creation_defaults_to_a_worktree_without_on_main_acknowledgement();
        destructive_worktree_command_carries_confirmation();
        a_worktree_delete_can_be_previewed_and_name_the_sessions_it_expects();
        rejects_conflicting_session_locations_and_unknown_flags();
        skills_get_is_local_and_version_matched();
    }

    #[test]
    fn cli_batch_4() {
        computer_commands_route_through_the_computer_parser();
        a_closed_pipe_ends_the_output_and_keeps_the_status();
        any_other_failed_write_is_an_error();
        output_is_written_as_println_wrote_it();
        public_copy_uses_the_terminalx_identity();
        the_orchestrator_guide_is_served_and_its_stub_names_it();
        the_orchestrator_guide_names_only_commands_and_flags_the_cli_has();
        the_orchestrator_guides_plan_example_passes_runs_create_validation();
        the_orchestrator_guide_teaches_each_part_the_issue_asks_for();
        machine_commands_go_to_the_app_as_machine_calls();
        without_a_machine_every_command_is_unchanged();
        a_machine_wait_is_asked_in_short_calls();
    }

    #[test]
    fn vm_recipe_cli_runs_locally_and_serves_per_workspace_env_skill() {
        // Parse vm recipe doctor & scaffold
        let doc_parsed = parse(&args(&[
            "vm", "recipe", "doctor", "exe-dev", "--repo-path", "/tmp/repo", "--provision", "--json",
        ]))
        .unwrap();
        assert!(doc_parsed.json);
        assert_eq!(
            doc_parsed.action,
            Action::VmRecipeDoctor {
                recipe_id: "exe-dev".into(),
                repo_path: Some("/tmp/repo".into()),
                provision: true,
            }
        );

        let scaf_parsed = parse(&args(&[
            "vm", "recipe", "scaffold", "exe.dev", "--repo-path", "/tmp/repo", "--name", "dev-vm",
        ]))
        .unwrap();
        assert_eq!(
            scaf_parsed.action,
            Action::VmRecipeScaffold {
                provider: "exe.dev".into(),
                repo_path: Some("/tmp/repo".into()),
                name: Some("dev-vm".into()),
            }
        );

        // Reject unsupported provider or unknown recipe subcommand
        assert!(parse(&args(&["vm", "recipe", "scaffold", "unknown-cloud"])).is_err());
        assert!(parse(&args(&["vm", "recipe", "destroy", "exe-dev"])).is_err());

        // End-to-end local execution (no running GUI app needed)
        let repo = tempfile::tempdir().unwrap();
        let repo_str = repo.path().to_string_lossy().into_owned();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let code = run(
            &args(&["vm", "recipe", "scaffold", "exe.dev", "--repo-path", &repo_str, "--name", "dev-vm", "--json"]),
            &mut Output { stdout: &mut stdout, stderr: &mut stderr },
        );
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&stderr));
        let scaf_json: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(scaf_json["ok"], true);
        assert_eq!(scaf_json["result"]["recipeId"], "dev-vm");

        // Run doctor locally with --json (never provisions without --provision)
        stdout.clear();
        stderr.clear();
        let _code = run(
            &args(&["vm", "recipe", "doctor", "dev-vm", "--repo-path", &repo_str, "--json"]),
            &mut Output { stdout: &mut stdout, stderr: &mut stderr },
        );
        let doc_json: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(doc_json["result"]["recipeId"], "dev-vm");
        assert_eq!(doc_json["result"]["provisionExecuted"], false);
        assert!(doc_json["result"]["checks"].is_array());

        // 5th embedded skill is served locally
        let skill_parsed = parse(&args(&["skills", "get", "terminalx-per-workspace-env"])).unwrap();
        assert_eq!(
            skill_parsed.action,
            Action::Guide {
                name: "terminalx-per-workspace-env",
                guide: PER_WORKSPACE_ENV_GUIDE,
            }
        );
        assert!(PER_WORKSPACE_ENV_GUIDE.ends_with('\n') && !PER_WORKSPACE_ENV_GUIDE.ends_with("\n\n"));
        assert!(PER_WORKSPACE_ENV_SKILL_STUB.starts_with("---\nname: terminalx-per-workspace-env\n"));
        assert!(PER_WORKSPACE_ENV_SKILL_STUB.contains("terminalx skills get terminalx-per-workspace-env"));
    }

    #[test]
    fn automations_cli_parses_create_flags_from_json_and_management_verbs() {
        let rpc_of = |words: &[&str]| match parse(&args(words)).unwrap().action {
            Action::Rpc { command, params, timeout } => (command, params, timeout),
            other => panic!("expected rpc, got {other:?}"),
        };

        assert_eq!(
            rpc_of(&["automations", "list", "--project", "api", "--include-duties", "--json"]).0,
            "automations.list"
        );
        assert_eq!(
            rpc_of(&["automations", "list", "--project", "api", "--include-duties"]).1,
            json!({ "project": "api", "includeDuties": true })
        );
        assert_eq!(
            rpc_of(&["automations", "show", "auto-1"]),
            ("automations.show".into(), json!({ "automation": "auto-1" }), Duration::from_secs(30))
        );
        assert_eq!(
            rpc_of(&["automations", "runs", "auto-1", "--limit", "10"]).1,
            json!({ "automation": "auto-1", "limit": 10 })
        );
        assert_eq!(
            rpc_of(&["automations", "enable", "auto-1"]).1,
            json!({ "automation": "auto-1", "enabled": true })
        );
        assert_eq!(
            rpc_of(&["automations", "disable", "auto-1"]).1,
            json!({ "automation": "auto-1", "enabled": false })
        );
        assert_eq!(rpc_of(&["automations", "run", "auto-1"]).0, "automations.run");
        assert_eq!(rpc_of(&["automations", "delete", "auto-1"]).0, "automations.delete");

        // PR-triggered creation via convenience flags.
        let (cmd, params, _) = rpc_of(&[
            "automations", "create",
            "--name", "PR Reviewer",
            "--project", "api",
            "--agent", "claude",
            "--prompt", "Review this PR",
            "--pr-repo", "acme/api",
            "--pr-event", "opened,pushed",
            "--pr-base", "main",
            "--pr-label", "ready",
            "--pr-draft", "false",
            "--poll-interval", "10",
            "--max-runs-per-tick", "2",
            "--max-runs-per-day", "20",
            "--json",
        ]);
        assert_eq!(cmd, "automations.create");
        assert_eq!(params["name"], "PR Reviewer");
        assert_eq!(params["project"], "api");
        assert_eq!(params["harness"], "claude");
        assert_eq!(params["prompt"], "Review this PR");
        assert_eq!(params["eventTrigger"]["source"]["kind"], "githubPullRequest");
        assert_eq!(params["eventTrigger"]["source"]["repo"], "acme/api");
        assert_eq!(params["eventTrigger"]["source"]["events"], json!(["opened", "pushed"]));
        assert_eq!(params["eventTrigger"]["source"]["base"], "main");
        assert_eq!(params["eventTrigger"]["source"]["labels"], json!(["ready"]));
        assert_eq!(params["eventTrigger"]["source"]["draft"], false);
        assert_eq!(params["eventTrigger"]["pollIntervalMinutes"], 10);
        assert_eq!(params["eventTrigger"]["maxRunsPerTick"], 2);
        assert_eq!(params["eventTrigger"]["maxRunsPerDay"], 20);

        // Scheduled creation via --preset and --cron.
        let (_, preset_params, _) = rpc_of(&[
            "automations", "create",
            "--name", "Daily audit",
            "--project", "api",
            "--agent", "codex",
            "--prompt", "Audit deps",
            "--preset", "daily",
            "--hour", "9",
            "--minute", "30",
            "--timezone", "America/New_York",
        ]);
        assert_eq!(preset_params["schedule"]["kind"], "preset");
        assert_eq!(preset_params["schedule"]["preset"], "daily");
        assert_eq!(preset_params["schedule"]["hour"], 9);
        assert_eq!(preset_params["schedule"]["minute"], 30);
        assert_eq!(preset_params["schedule"]["timezone"], "America/New_York");

        // Creation from --from stdin with flag overrides (including overriding projectPath with --project).
        let mut stdin = || Ok(r#"{"name":"From stdin","projectPath":"/old/path","agent":"codex","prompt":"Old"}"#.to_string());
        let Action::Rpc { command, params, .. } = parse_with_stdin(
            &args(&["automations", "create", "--from", "-", "--project", "api", "--agent", "claude", "--prompt", "New prompt"]),
            &mut stdin,
        )
        .unwrap()
        .action
        else {
            panic!("expected rpc");
        };
        assert_eq!(command, "automations.create");
        assert_eq!(params["name"], "From stdin");
        assert_eq!(params["project"], "api");
        assert!(params.get("projectPath").is_none());
        assert_eq!(params["harness"], "claude");
        assert!(params.get("agent").is_none());
        assert_eq!(params["prompt"], "New prompt");

        // Update merges automation selector and flags.
        let (cmd, params, _) = rpc_of(&[
            "automations", "update", "auto-1", "--name", "Renamed", "--disabled",
        ]);
        assert_eq!(cmd, "automations.update");
        assert_eq!(params["automation"], "auto-1");
        assert_eq!(params["name"], "Renamed");
        assert_eq!(params["enabled"], false);

        // Invalid flag combinations, orphan companion flags, and unknown PR events are rejected.
        for bad in [
            &["automations"][..],
            &["automations", "unknown"],
            &["automations", "create", "--enabled", "--disabled"],
            &["automations", "create", "--agent", "claude", "--harness", "codex"],
            &["automations", "create", "--preset", "daily", "--cron", "0 9 * * *"],
            &["automations", "create", "--pr-repo", "acme/api", "--pr-draft", "maybe"],
            &["automations", "create", "--pr-repo", "acme/api", "--pr-event", "review_requested"],
            &["automations", "create", "--hour", "9"],
            &["automations", "create", "--timezone", "UTC"],
            &["automations", "create", "--poll-interval", "10"],
            &["automations", "create", "--precheck-timeout", "30"],
            &["automations", "runs", "auto-1", "--limit", "0"],
        ] {
            assert!(parse(&args(bad)).is_err(), "expected error for {bad:?}");
        }
    }
}

#[cfg(test)]
#[path = "cli_bot_items_tests.rs"]
mod bot_items_tests;

#[cfg(test)]
#[path = "cli_bot_handoffs_tests.rs"]
mod bot_handoffs_tests;

#[cfg(test)]
#[path = "cli_bot_channels_tests.rs"]
mod bot_channels_tests;

#[cfg(test)]
mod prove_tests {
    use super::*;

    #[test]
    fn prove_needs_a_check_and_a_list_and_runs_without_the_app() {
        let words = |args: &[&str]| parse(&args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>());
        let parsed = words(&["prove", "--check", "npm test", "--breaks", "rules.json", "--json"]).unwrap();
        assert!(parsed.json);
        assert_eq!(parsed.action, Action::Prove(crate::prove::Asked { check: "npm test".into(), setup: None, breaks: "rules.json".into(), minutes: crate::prove::DEFAULT_MINUTES }));
        assert!(words(&["prove"]).is_err() && words(&["prove", "--check", "make", "--breaks", "r", "more"]).is_err());
    }

    #[test]
    fn setup_status_parses_project_and_output_flags() {
        let words = |args: &[&str]| parse(&args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>());
        let md = words(&["setup", "status", "--project", "/repos/web", "--md"]).unwrap();
        assert!(!md.json);
        assert_eq!(md.action, Action::SetupStatus { project: Some("/repos/web".into()), markdown: true });

        let js = words(&["setup", "status", "--json"]).unwrap();
        assert!(js.json);
        assert_eq!(js.action, Action::SetupStatus { project: None, markdown: false });

        assert!(words(&["setup", "status", "--md", "--json"]).is_err());
        assert!(words(&["setup", "other"]).is_err());
        assert!(help_text().contains("terminalx setup status [--project PATH] [--md|--json]"));
        assert!(GUIDE.contains("terminalx setup status"));
    }
}
