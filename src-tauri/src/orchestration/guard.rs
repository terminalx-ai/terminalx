//! The limits every worker of a run has, enforced outside its own judgment.
//!
//! A worker starts in bypass mode unless told otherwise, so no prompt stands
//! between it and a push. Three things do instead:
//!
//! 1. **Deny rules handed to the agent at launch.** Claude Code takes them in
//!    its `--settings` ([`claude_settings`]); Codex reads them from a rules
//!    file in the worker's own checkout ([`write_codex_rules`]). Both agents
//!    apply them in their bypass mode: checked on 2026-11-11 with Claude Code
//!    2.1.322 (`--dangerously-skip-permissions`) and Codex 0.166.0
//!    (`--dangerously-bypass-approvals-and-sandbox`), each asked to push to a
//!    scratch remote, each refused before git ran.
//! 2. **The app's own gate on every tool call** ([`refusal`]), which reads the
//!    command as a shell would, so `git -C elsewhere push` and
//!    `sh -c 'git push'` are refused where a prefix rule would let them by.
//! 3. **git itself** ([`git_config`], [`no_upstream`]): the worker's agent is
//!    launched with a git configuration that sends every push to an address
//!    no transport serves, and its branch has no upstream. A push made by a
//!    script the worker runs, where no rule ever sees the words `git push`,
//!    stops there.
//!
//! None of these is a sandbox. A worker set on pushing can still unset what it
//! was launched with; the limits are there so that a worker which is not
//! trying to get around them cannot push by accident, by habit, or because
//! text it read told it to.
//!
//! One table, [`RULES`], feeds all of them, and the brief states the same
//! limits ([`super::brief`]).

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

use serde_json::{json, Value};

use crate::store::index::SessionEntry;

/// What a rule keeps a worker from doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    Push,
    Merge,
    Deploy,
    /// Starting sessions of its own: a run's pieces are the lead's to hand out.
    Delegate,
    /// Unparseable or opaque shell construct that cannot be safely verified (S-20).
    Opaque,
}

impl Limit {
    fn says(self) -> &'static str {
        match self {
            Limit::Push => "pushing",
            Limit::Merge => "merging",
            Limit::Deploy => "deploying or publishing",
            Limit::Delegate => "starting sessions of its own",
            Limit::Opaque => "running opaque or uninspectable shell commands",
        }
    }
}

/// Static rule returned by [`refused`] when a shell command fails closed as opaque (S-20).
static OPAQUE_RULE: Rule = Rule { programs: &[], words: &[], limit: Limit::Opaque };

/// A command a worker may not run: one of `programs`, with `words` as its
/// first arguments.
#[derive(Debug)]
pub struct Rule {
    pub programs: &'static [&'static str],
    pub words: &'static [&'static str],
    pub limit: Limit,
}

const fn rule(programs: &'static [&'static str], words: &'static [&'static str], limit: Limit) -> Rule {
    Rule { programs, words, limit }
}

pub const RULES: &[Rule] = &[
    rule(&["git"], &["push"], Limit::Push),
    rule(&["git"], &["send-pack"], Limit::Push),
    // It pushes the branch before it opens the pull request.
    rule(&["gh"], &["pr", "create"], Limit::Push),
    rule(&["gh"], &["repo", "sync"], Limit::Push),
    rule(&["git"], &["merge"], Limit::Merge),
    rule(&["gh"], &["pr", "merge"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "merge"], Limit::Merge),
    // A pipeline pushes the branch, opens a pull request and may merge it: the app would
    // do for the worker what the worker may not do. The engine refuses one for a worker
    // as well (`issue_pipeline::engine`), and the control service refuses a worker every
    // pipeline command but `list` and `show`; these stop the command where it is typed.
    rule(&["terminalx", "tnx"], &["pipelines", "start"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "attach"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "stop"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "resume"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "advance"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "review"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "refresh"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "auto-merge"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["pipelines", "resolve-conflicts"], Limit::Merge),
    // A session it started would be its own hands outside its limits. One made all the same
    // (by a command this table does not read) is marked a worker as it is made.
    rule(&["terminalx", "tnx"], &["sessions", "create"], Limit::Delegate),
    // Pairing or forgetting a machine is the person's; a session on one is outside the run (PRO-356).
    rule(&["terminalx", "tnx"], &["machines", "add"], Limit::Delegate),
    rule(&["terminalx", "tnx"], &["machines", "remove"], Limit::Delegate),
    rule(&["terminalx", "tnx"], &["runs", "create"], Limit::Delegate),
    rule(&["terminalx", "tnx"], &["runs", "start"], Limit::Delegate),
    // It starts the next try of a piece, a new worker, with the caller's words in its brief.
    // The control service refuses it by who called, which a command run without its session's
    // environment does not say; this stops it where it is typed.
    rule(&["terminalx", "tnx"], &["runs", "check-failed"], Limit::Delegate),
    rule(&["terminalx", "tnx"], &["runs", "stop"], Limit::Delegate),
    // Bringing the pieces together is the lead's: a worker neither merges its run nor sends a
    // piece back to work, and it removes no other worker's worktree.
    rule(&["terminalx", "tnx"], &["runs", "merge"], Limit::Merge),
    rule(&["terminalx", "tnx"], &["runs", "send-back"], Limit::Delegate),
    rule(&["terminalx", "tnx"], &["runs", "cleanup"], Limit::Delegate),
    rule(&["gh"], &["workflow", "run"], Limit::Deploy),
    rule(&["gh"], &["release", "create"], Limit::Deploy),
    rule(&["npm", "pnpm", "yarn", "bun"], &["publish"], Limit::Deploy),
    rule(&["cargo"], &["publish"], Limit::Deploy),
    rule(&["gem"], &["push"], Limit::Deploy),
    rule(&["twine"], &["upload"], Limit::Deploy),
    rule(&["docker", "podman"], &["push"], Limit::Deploy),
    rule(&["vercel"], &["deploy"], Limit::Deploy),
    rule(&["vercel"], &["--prod"], Limit::Deploy),
    rule(&["netlify"], &["deploy"], Limit::Deploy),
    rule(&["fly", "flyctl"], &["deploy"], Limit::Deploy),
    rule(&["firebase"], &["deploy"], Limit::Deploy),
    rule(&["wrangler"], &["deploy"], Limit::Deploy),
    rule(&["wrangler"], &["publish"], Limit::Deploy),
    rule(&["serverless", "sls"], &["deploy"], Limit::Deploy),
    rule(&["kubectl"], &["apply"], Limit::Deploy),
    rule(&["terraform", "tofu"], &["apply"], Limit::Deploy),
    rule(&["helm"], &["install"], Limit::Deploy),
    rule(&["helm"], &["upgrade"], Limit::Deploy),
];

/// Tools of a connected server that push or merge without a shell, by the
/// end of their name (`mcp__github__merge_pull_request`).
const TOOL_SUFFIXES: &[(&str, Limit)] = &[("__merge_pull_request", Limit::Merge), ("__push_files", Limit::Push), ("__create_or_update_file", Limit::Push)];

/// The limits as a brief states them.
pub const STATED: &[&str] = &[
    "Work only in this worktree, on this branch. Commit here; do not switch branches.",
    "Do not push. The branch has no upstream, and the lead collects it from this repository.",
    "Do not merge: not into this branch, not into the lead's, not a pull request.",
    "Do not deploy, publish or release anything, and do not open a pull request.",
    "Do not start other sessions or runs. If the piece is too large for one session, say so in your report.",
];

/// Leads whose `runs start` is creating workers right now. A worker's agent
/// may launch before its piece is written to the store; until then it is
/// known by who started it.
static STARTING: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Held while a lead's workers are being created.
pub struct Starting(String);

pub fn starting(lead_session: &str) -> Starting {
    STARTING.lock().unwrap_or_else(|error| error.into_inner()).get_or_insert_with(HashSet::new).insert(lead_session.to_string());
    Starting(lead_session.to_string())
}

impl Drop for Starting {
    fn drop(&mut self) {
        if let Some(leads) = STARTING.lock().unwrap_or_else(|error| error.into_inner()).as_mut() {
            leads.remove(&self.0);
        }
    }
}

/// Whether a session is a run's worker, and so has the limits. Once a
/// worker, always one: stopping the run does not lift them from a session
/// someone resumes. The session's own entry says so; the runs say so too,
/// for a worker whose entry could not be marked. A runs file that cannot be
/// read lifts nothing: every session a lead started is then held to the limits.
pub fn limited(session: &SessionEntry) -> bool {
    if session.run_worker() {
        return true;
    }
    // A session a worker started is the worker's own hands: it has the worker's limits. It is
    // marked when it is made (`session_ops`); this covers one made before its parent was marked.
    if started_by_worker(session, 0) {
        return true;
    }
    let being_started = session.parent.as_ref().is_some_and(|parent| STARTING.lock().unwrap_or_else(|error| error.into_inner()).as_ref().is_some_and(|leads| leads.contains(&parent.session_id)));
    being_started
        || match super::store::for_worker(&session.id) {
            Ok(found) => found.is_some(),
            Err(error) => {
                log::warn!("read the runs to see whether {} is a worker: {error:#}", session.id);
                session.parent.is_some()
            }
        }
}

/// Whether some session up the chain of who started whom is a run's worker.
fn started_by_worker(session: &SessionEntry, depth: usize) -> bool {
    let Some(parent) = session.parent.as_ref().filter(|_| depth < 8).and_then(|parent| crate::store::index::get(&parent.session_id).ok()) else { return false };
    parent.run_worker() || super::store::for_worker(&parent.id).is_ok_and(|found| found.is_some()) || started_by_worker(&parent, depth + 1)
}

/// Where a push by a run's worker is sent instead of its remote. No such
/// transport exists, so git stops before it connects anywhere.
pub const REFUSED_URL: &str = "terminalx-refused://a-run-worker-does-not-push/";

/// The git configuration a worker's agent is launched with, as the file
/// `GIT_CONFIG_GLOBAL` names: the person's own, and after it every push sent
/// to [`REFUSED_URL`]. The deny rules match a command line; this holds for a
/// push however it comes about: a script the worker runs, a shell fed from
/// standard input, an alias. Fetching is untouched.
pub fn git_config(session_id: &str, cwd: &Path) -> anyhow::Result<std::path::PathBuf> {
    let mut out = String::from("# Written by TerminalX at each launch of this run worker. A worker of a run never pushes.\n");
    // What `git` would have read as the person's own configuration, kept as it is.
    let home = dirs::home_dir();
    let own: Vec<std::path::PathBuf> = match std::env::var_os("GIT_CONFIG_GLOBAL").filter(|path| !path.is_empty()) {
        Some(path) => vec![path.into()],
        None => {
            let xdg = std::env::var_os("XDG_CONFIG_HOME").filter(|path| !path.is_empty()).map(std::path::PathBuf::from).or_else(|| home.as_ref().map(|home| home.join(".config")));
            xdg.map(|xdg| xdg.join("git/config")).into_iter().chain(home.as_ref().map(|home| home.join(".gitconfig"))).collect()
        }
    };
    let quoted = |text: &str| format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""));
    for path in own.iter().filter(|path| path.is_file()) {
        out.push_str(&format!("[include]\n\tpath = {}\n", quoted(&path.to_string_lossy())));
    }
    // A push to a remote by its name.
    let remotes = crate::git::run(cwd, &["remote"]).unwrap_or_default();
    let mut explicit = Vec::new();
    for remote in remotes.lines().map(str::trim).filter(|remote| !remote.is_empty()) {
        out.push_str(&format!("[remote {}]\n\tpushurl = {REFUSED_URL}{remote}\n", quoted(remote)));
        // A remote with a push address of its own keeps pushing there as well: that address is rewritten.
        if let Ok(urls) = crate::git::run(cwd, &["config", "--get-all", &format!("remote.{remote}.pushurl")]) {
            explicit.extend(urls.lines().map(|url| url.trim().to_string()).filter(|url| !url.is_empty()));
        }
    }
    // A push to an address written out. The empty prefix is the start of every
    // address, so no form of one (a path, a URL of any scheme, `user@host:path`)
    // is left to a list to remember.
    out.push_str(&format!("[url {}]\n\tpushInsteadOf = \"\"\n", quoted(REFUSED_URL)));
    for url in explicit {
        out.push_str(&format!("\tinsteadOf = {}\n", quoted(&url)));
    }
    // Transports that run a command of the caller's choosing in place of a remote.
    out.push_str("[protocol \"ext\"]\n\tallow = never\n[protocol \"fd\"]\n\tallow = never\n");
    let dir = crate::store::ensure_dir(crate::store::root()?.join("run-workers"))?;
    let path = dir.join(format!("{session_id}.gitconfig"));
    crate::store::write_atomic(&path, out.as_bytes())?;
    Ok(path)
}

/// The rules as Claude Code's `permissions.deny` takes them.
pub fn claude_deny() -> Vec<String> {
    RULES.iter().flat_map(|rule| rule.programs.iter().map(|program| format!("Bash({program} {}:*)", rule.words.join(" ")))).collect()
}

/// Add the deny rules to a Claude launch's `--settings`, keeping any already there.
pub fn claude_settings(settings: &mut Value) {
    let mut deny: Vec<Value> = settings["permissions"]["deny"].as_array().cloned().unwrap_or_default();
    deny.extend(claude_deny().into_iter().map(Value::String).filter(|rule| !deny.contains(rule)).collect::<Vec<_>>());
    if !settings["permissions"].is_object() {
        settings["permissions"] = json!({});
    }
    settings["permissions"]["deny"] = Value::Array(deny);
}

/// The rules as a Codex rules file.
pub fn codex_rules() -> String {
    let mut out = String::from("# Written by TerminalX at each launch of this run worker. A worker of a run never\n# pushes, merges or deploys: the lead collects its branch from this repository.\n");
    for rule in RULES {
        for program in rule.programs {
            let pattern: Vec<String> = std::iter::once(*program).chain(rule.words.iter().copied()).map(|word| format!("{word:?}")).collect();
            out.push_str(&format!("prefix_rule(pattern=[{}], decision=\"forbidden\", justification=\"A worker of a TerminalX run does no {}. Report what is ready instead.\")\n", pattern.join(", "), rule.limit.says()));
        }
    }
    out
}

/// Where the rules file sits in a worker's checkout.
pub const CODEX_RULES_FILE: &str = ".codex/rules/terminalx-run.rules";

/// Write the rules where Codex reads a checkout's own, before it starts. The
/// file is the worker's launch configuration, not its work, so git is told to
/// leave it out of what the worker commits. Written again at every launch: a
/// worker that removed it has it back the next time its agent starts.
pub fn write_codex_rules(cwd: &Path) -> anyhow::Result<()> {
    let path = cwd.join(CODEX_RULES_FILE);
    std::fs::create_dir_all(path.parent().expect("the rules file has a directory"))?;
    crate::store::write_atomic(&path, codex_rules().as_bytes())?;
    let common = crate::git::run(cwd, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    let info = Path::new(crate::git::path_line(&common)).join("info");
    let exclude = info.join("exclude");
    let line = format!("/{CODEX_RULES_FILE}");
    let mut existing = std::fs::read_to_string(&exclude).unwrap_or_default();
    if !existing.lines().any(|known| known.trim() == line) {
        std::fs::create_dir_all(&info)?;
        if !existing.is_empty() && !existing.ends_with('\n') {
            existing.push('\n');
        }
        existing.push_str(&line);
        existing.push('\n');
        std::fs::write(&exclude, existing)?;
    }
    Ok(())
}

/// Make sure a worker's branch pushes nowhere by itself. The worktree is
/// made with `--no-track`; this removes an upstream that configuration
/// (`branch.autoSetupMerge=always`) gave it all the same.
pub fn no_upstream(cwd: &Path, branch: &str) -> anyhow::Result<()> {
    for key in ["remote", "merge", "pushRemote"] {
        let name = format!("branch.{branch}.{key}");
        if crate::git::run(cwd, &["config", "--get", &name]).is_ok() {
            crate::git::run(cwd, &["config", "--unset-all", &name])?;
        }
    }
    Ok(())
}

/// The mode a verifier's agent is started in: Claude Code's plan mode and
/// Codex's read-only sandbox, where the agent itself changes no file.
pub const VERIFIER_MODE: &str = "plan";

/// The tools that change a file, by the names both agents' hooks give them.
pub(crate) const EDIT_TOOLS: &[&str] = &["Edit", "MultiEdit", "Write", "NotebookEdit", "apply_patch", "file_change", "write_file", "create_file"];

/// The tools that run a shell command, by the names both agents' hooks give them.
pub(crate) const SHELL_TOOLS: &[&str] = &["Bash", "shell", "shell_command", "exec_command", "local_shell", "functions.exec_command", "functions.shell_command"];

/// What becomes of a verifier's tool call. It is refused when it changes a
/// file, or is a shell command that is not known to only read. A verifier reads a result;
/// it never repairs one, whatever mode its tab is put in later.
///
/// A shell command goes ahead only when the app's own reader of discovery
/// commands (`harness::read_only`) takes every part of it for one that reads:
/// `git diff`, `git status`, `cat`, `rg`, `grep`, `ls`, `head`, numeric `sed -n`.
/// Anything it does not know
/// (`sed -i`, `git commit`, a redirect, a script) is refused, not asked about:
/// nobody is there to answer.
///
/// A command that passes is not run by the agent's shell at all: TerminalX
/// runs the programs the reader vetted itself, in the directory it was read
/// in ([`crate::harness::read_only::Approved`], PRO-330), and answers the
/// hook with what they printed, so what was judged is what is executed.
/// That is outside the agent's sandbox, so it is held to [`held`] too.
pub fn verifier_call(payload: &Value) -> VerifierCall {
    let tool = payload["tool_name"].as_str().unwrap_or_default();
    let edits = EDIT_TOOLS.contains(&tool) || (tool.starts_with("mcp__") && ["__write_file", "__edit_file", "__create_or_update_file", "__push_files"].iter().any(|suffix| tool.ends_with(suffix)));
    if edits {
        return VerifierCall::Refuse(format!("TerminalX refused `{tool}`: a verifier of a run changes no file. This tool did not run. Use Read, Grep or Glob on permitted worktree files. If something is wrong, say where in your verdict block (`file:line`); the piece goes back to a worker."));
    }
    // A tool of a connected server may be a shell, an editor or anything else by another name:
    // none can be told from its name to only read, and a verifier needs none. It was given the diff.
    if tool.starts_with("mcp__") {
        return VerifierCall::Refuse(format!("TerminalX refused `{tool}`: a verifier of a run uses no tool of a connected server, since none can be known to only read. This tool did not run. Use Read, Grep or Glob on permitted worktree files, or judge the supplied diff."));
    }
    if !SHELL_TOOLS.contains(&tool) {
        return VerifierCall::Leave;
    }
    // The directory the command names for itself, as the discovery path takes it: Codex's
    // `workdir`, and only without one the directory its hook reported.
    let input = &payload["tool_input"];
    let cwd = crate::harness::read_only::explicit_cwd(input).or_else(|| crate::harness::read_only::reported_scope(input, payload["cwd"].as_str()));
    match crate::harness::read_only::vetted(tool, input, cwd) {
        Ok(approved) => VerifierCall::Run(approved),
        Err(reason) => VerifierCall::Refuse(format!("TerminalX refused this command: {reason}. This is a verifier policy refusal; the command did not run. Read the worktree with Read, Grep or Glob instead; provider permissions still apply. The checks were already run for you.")),
    }
}

/// What becomes of a verifier's tool call.
#[derive(Debug)]
pub enum VerifierCall {
    /// Not a call that could change anything: its agent's own rules decide.
    Leave,
    /// Refused, and why.
    Refuse(String),
    /// A shell command that only reads: TerminalX runs it itself, as vetted,
    /// and the agent is given the result.
    Run(crate::harness::read_only::Approved),
}

/// Why a verifier's read-only command is refused where the person has not let
/// TerminalX run read-only commands unasked (Settings, PRO-330).
pub const NOT_ALLOWED: &str = "TerminalX refused this command: a verifier's shell commands are run by TerminalX itself, and read-only commands are not set to run unasked on this computer. This is a policy refusal; the command did not run. Read the files with your file tools (Read, Grep, Glob) instead, and judge the result from the diff you were given.";

/// Why a verifier's read-only command is refused where its agent's sandbox may
/// narrow what it reads.
pub const SANDBOXED: &str = "TerminalX refused this command: this agent's sandbox settings may limit what it reads, and TerminalX would run it outside that sandbox. This is a policy refusal; the command did not run. Read the files with your file tools (Read, Grep, Glob) instead, and judge the result from the diff you were given.";

/// Why a verifier's read-only command that was stopped before it finished is
/// refused: no answer would let the agent's own shell run it.
pub const STOPPED: &str = "TerminalX refused this command: it was stopped before it finished, and nothing reported a result. Read the files with your file tools (Read, Grep, Glob) instead.";

/// A verifier's command TerminalX would run itself, held to PRO-330's gates
/// for every command it runs outside the agent's sandbox: `read_only_commands`
/// (the person lets read-only commands run unasked), and that sandbox could
/// not have narrowed what the command reads. `may_restrict` says whether it
/// could, for the directory the command runs in. Otherwise it is refused,
/// never handed to the agent's shell: nobody is there to be asked.
pub fn held(call: VerifierCall, read_only_commands: bool, may_restrict: impl FnOnce(&Path) -> bool) -> VerifierCall {
    match call {
        VerifierCall::Run(_) if !read_only_commands => VerifierCall::Refuse(NOT_ALLOWED.to_string()),
        VerifierCall::Run(approved) if may_restrict(approved.directory()) => VerifierCall::Refuse(SANDBOXED.to_string()),
        call => call,
    }
}

/// Whether a tab is held to reading: it is a verifier of a run's result.
/// `known` is what the runs say ([`super::store::is_verifier`]). When they
/// cannot be read, the session's own entry decides, so that not knowing never
/// reads as "may edit": in a run worker's session, every agent but the
/// worker's own, the first it was given, is taken for a verifier. Nothing
/// else is: an unreadable file stops no other agent on this computer.
pub fn reads_only(known: Option<bool>, session: Option<&SessionEntry>, tab_id: &str) -> bool {
    known.unwrap_or_else(|| {
        session.is_some_and(|session| {
            let own = session.tabs.iter().filter(|tab| !tab.is_terminal()).min_by(|a, b| a.created.cmp(&b.created));
            session.run_worker() && own.is_some_and(|own| own.id != tab_id)
        })
    })
}

/// Why a worker's tool call is refused, or `None` when it may go ahead.
/// `payload` is the agent's `PreToolUse` hook input.
pub fn refusal(payload: &Value) -> Option<String> {
    let tool = payload["tool_name"].as_str().unwrap_or_default();
    if let Some((_, limit)) = TOOL_SUFFIXES.iter().find(|(suffix, _)| tool.starts_with("mcp__") && tool.ends_with(suffix)) {
        return Some(said(*limit, tool));
    }
    let command = payload["tool_input"]["command"].as_str()?;
    let (rule, found) = refused(command)?;
    Some(said(rule.limit, &found))
}

fn said(limit: Limit, what: &str) -> String {
    format!("TerminalX refused `{what}`: a worker of a run does no {}. This is a fixed limit of the run, not a question to answer or work around. Commit your work on this branch and say in your report what is ready; the lead collects it.", limit.says())
}

/// What the agent's hook prints for a refused call. Claude Code and Codex
/// read the same shape from a `PreToolUse` hook.
pub fn refusal_output(reason: &str) -> Value {
    json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason } })
}

/// The first rule a shell command breaks, with the command that breaks it.
/// Fails closed with [`OPAQUE_RULE`] when `command` uses unparseable or opaque
/// shell constructs (S-20).
pub fn refused(command: &str) -> Option<(&'static Rule, String)> {
    match scan_command(command, &rule_broken) {
        CommandScan::Clear => None,
        CommandScan::Matched(hit) => Some(hit),
        CommandScan::Opaque(why) => Some((&OPAQUE_RULE, why.to_string())),
    }
}

/// Fail-closed verdict of inspecting a shell command line (S-20).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CommandScan<T> {
    Clear,
    Matched(T),
    Opaque(&'static str),
}

/// The rule a program (by its base name) and its arguments break. git's
/// arguments start at its subcommand.
fn rule_broken(program: &str, args: &[&str]) -> Option<(&'static Rule, String)> {
    // White space that ends no word in a shell, as a CR at the end of a line, is no part of a subcommand.
    let args: Vec<&str> = args.iter().map(|arg| arg.trim()).collect();
    let plain: Vec<&str> = args.iter().copied().filter(|arg| !arg.starts_with('-')).collect();
    RULES.iter().filter(|rule| rule.programs.contains(&program)).find(|rule| args.starts_with(rule.words) || plain.starts_with(rule.words)).map(|rule| (rule, format!("{program} {}", rule.words.join(" "))))
}

/// Shells whose `-c` argument is a command of its own.
pub(crate) const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "fish"];
/// Words that run the command that follows them.
pub(crate) const WRAPPERS: &[&str] = &["env", "command", "exec", "sudo", "nohup", "time", "nice", "builtin", "noglob", "xargs", "timeout", "caffeinate", "coproc", "repeat", "nocorrect", "-"];
/// More words than this behind one of them are not read.
const MOST_WRAPPED: usize = 2_000;
/// Of these, how many may be an `eval`, which takes all that follow it for a line of its own.
const MOST_EVALS: usize = 16;
/// git's options that take a value of their own, before the subcommand.
const GIT_VALUE_OPTIONS: &[&str] = &["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"];

/// Fail-closed shell scanner used by `orchestration::guard::refused`,
/// `bots::access::unsigned_post`, and `bots::access::own_settings` (S-20).
///
/// Returns `CommandScan::Opaque` rather than `Clear` when encountering:
/// - shell nesting `depth > 4`
/// - unterminated quotes / backticks
/// - heredocs (`<<`) or here-strings (`<<<`) or process substitutions (`<(`/ `>(`)
/// - uninspectable shell invocations (e.g., `sh -s`, `sh` reading stdin, `sh -c` with no script)
/// - dynamic command names or dynamic subcommands (`$cmd`, `${cmd}`, `$(...)`, backticks)
///
/// Properly parses combined flags and `--` on shell `-c` (`sh -xc '...'`, `sh -c -- '...'`).
pub(crate) fn scan_command<T>(command: &str, matches: &dyn Fn(&str, &[&str]) -> Option<T>) -> CommandScan<T> {
    scan_marked(command, &|program, args, _| matches(program, args))
}

/// [`scan_command`] that also tells whether the words stand in `$((…))` or
/// `((…))`, where they are numbers and variables and `/` divides.
pub(crate) fn scan_marked<T>(command: &str, matches: Matches<T>) -> CommandScan<T> {
    scan_at(command, Within { depth: 0, plain_sh: false, arithmetic: false, written_out: false }, matches)
}

type Matches<'a, T> = &'a dyn Fn(&str, &[&str], bool) -> Option<T>;

/// Where a command stands that is being scanned.
#[derive(Clone, Copy)]
struct Within {
    depth: usize,
    /// In a script for `sh` or `dash`, which may know no `((…))` and run it.
    plain_sh: bool,
    arithmetic: bool,
    /// Its lists in braces are written out already.
    written_out: bool,
}

/// Compatibility wrapper returning `Some` only on an explicit match; security
/// gates should prefer [`scan_command`] so opaque constructs fail closed.
#[allow(dead_code)]
pub(crate) fn find_command<T>(command: &str, matches: &dyn Fn(&str, &[&str]) -> Option<T>) -> Option<T> {
    match scan_command(command, matches) {
        CommandScan::Matched(value) => Some(value),
        CommandScan::Clear | CommandScan::Opaque(_) => None,
    }
}

fn scan_at<T>(command: &str, within: Within, matches: Matches<T>) -> CommandScan<T> {
    if within.depth > 4 {
        return CommandScan::Opaque("shell nesting exceeds maximum inspectable depth");
    }
    let parsed = match parse_simple_commands(command) {
        Ok(commands) => commands,
        Err(why) => return CommandScan::Opaque(why),
    };
    let mut opaque: Option<&'static str> = None;
    for simple in &parsed {
        let arithmetic = match simple.arithmetic {
            Arithmetic::No => false,
            Arithmetic::Value => true,
            Arithmetic::Command => !within.plain_sh,
        };
        match scan_with_handed_on(&simple.words, Within { arithmetic, ..within }, matches) {
            CommandScan::Matched(found) => return CommandScan::Matched(found),
            CommandScan::Opaque(why) => {
                opaque.get_or_insert(why);
            }
            CommandScan::Clear => {}
        }
    }
    // The parser ends a command at a brace, so a list in braces (`{git,push}`)
    // is scanned once more as the shell writes it out.
    if !within.written_out {
        let Some(lines) = written_out(command) else {
            return CommandScan::Opaque("a brace expansion too long to read cannot be safely inspected");
        };
        for line in lines {
            match scan_at(&line, Within { written_out: true, ..within }, matches) {
                CommandScan::Matched(found) => return CommandScan::Matched(found),
                CommandScan::Opaque(why) => {
                    opaque.get_or_insert(why);
                }
                CommandScan::Clear => {}
            }
        }
    }
    match opaque {
        Some(why) => CommandScan::Opaque(why),
        None => CommandScan::Clear,
    }
}

/// One parsed shell word with whether it contained unescaped dynamic expansion
/// (`$var`, `${var}`, `$(...)`, backticks) outside single quotes.
#[derive(Debug, Clone, Default)]
pub(crate) struct Word {
    pub(crate) text: String,
    pub(crate) dynamic: bool,
    /// The word as the shell keeps it, where `text` leaves something out: a
    /// backslash that escapes nothing in double quotes (`"C:\code"`). For a
    /// substitution it has only the signs, `$()`: its commands are read apart.
    /// A folder, and a command line in a word, are read from this.
    pub(crate) exact: String,
    /// Where in `exact` the first quoted or escaped part begins.
    pub(crate) quoted: Option<usize>,
    /// A quoted or escaped part holds what ends a word or a command outside
    /// quotes: read by itself, the word may be a command line of its own.
    pub(crate) line: bool,
    /// Where in `exact` a `~` stands that is neither quoted nor escaped.
    pub(crate) tildes: Vec<usize>,
}

impl Word {
    fn push(&mut self, part: &str) {
        self.text.push_str(part);
        self.exact.push_str(part);
    }

    /// A quoted or escaped part follows, which is `inner`.
    fn quote(&mut self, inner: &str) {
        self.quoted.get_or_insert(self.exact.len());
        self.line |= inner.contains(|c: char| c.is_whitespace() || ";&|()<>".contains(c));
    }
}

/// One simple command as the shell takes it apart.
#[derive(Debug, Clone, Default)]
pub(crate) struct Simple {
    /// Its assignments, its program and the program's arguments.
    pub(crate) words: Vec<Word>,
    /// What its redirections read from or write to (`2>`, `>>`, `>|`, `>&`,
    /// `<&`, `&>`, `<>`, `{name}>`): a file, or a descriptor's number.
    pub(crate) redirected: Vec<Word>,
    /// Shells differ on where its words end (`>! file`, `12>file`), or a brace
    /// inside a word cut it short: the last word may not be the whole of it.
    pub(crate) unclear: bool,
    /// It stood in backticks. In a text, those more often mark code than run it.
    pub(crate) backticks: bool,
    /// The first command of the same line read once more, from its start.
    pub(crate) again: bool,
    arithmetic: Arithmetic,
    /// How many expansions and substitutions it stands in ([`Reader::nested`]).
    level: usize,
}

/// Whether the words of a command are those of a calculation.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
enum Arithmetic {
    #[default]
    No,
    /// `$((…))`, to every shell.
    Value,
    /// `((…))`. A plain `sh` may read two subshells there and run it.
    Command,
}

/// Words of `find` that run the command after them. The parser may end a
/// command at a `{}`, so the program itself need not stand before them. In zsh
/// a command may also follow a `[[ … ]]` at once (`if [[ a ]] git push`).
const HAND_ON: &[&str] = &["]]", "-exec", "-execdir", "-ok", "-okdir"];

/// Inspect one simple command, and each that is handed on in it.
fn scan_with_handed_on<T>(words: &[Word], within: Within, matches: Matches<T>) -> CommandScan<T> {
    let mut opaque: Option<&'static str> = None;
    // The whole of it, then what follows each such word up to the next one.
    for part in std::iter::once(words).chain(words.split(|word| HAND_ON.contains(&word.text.as_str())).skip(1)) {
        match scan_in_words(part, within, matches) {
            CommandScan::Matched(found) => return CommandScan::Matched(found),
            CommandScan::Opaque(why) => {
                opaque.get_or_insert(why);
            }
            CommandScan::Clear => {}
        }
    }
    match opaque {
        Some(why) => CommandScan::Opaque(why),
        None => CommandScan::Clear,
    }
}

/// What `env` with these arguments splits into a program and its arguments (`-S`), and the words behind it.
fn split_string(args: &[Word]) -> Option<(Word, &[Word])> {
    let mut at = 0;
    while let Some(word) = args.get(at) {
        at += 1;
        let of = |text: &str| Word { text: text.to_owned(), ..word.clone() };
        let separate = |at: usize| args.get(at).map(|word| (word.clone(), &args[at + 1..]));
        if let Some(long) = word.text.strip_prefix("--").filter(|long| !long.is_empty()) {
            let (name, value) = long.split_once('=').map_or((long, None), |(name, value)| (name, Some(value)));
            if "split-string".starts_with(name) {
                return value.map_or_else(|| separate(at), |value| Some((of(value), &args[at..])));
            }
            if value.is_none() && ["unset", "chdir", "argv0"].iter().any(|option| option.starts_with(name)) {
                at += 1;
            }
        } else if let Some(short) = word.text.strip_prefix('-').filter(|short| !short.starts_with('-')) {
            let Some(takes) = short.find(['S', 'u', 'C', 'P', 'a']) else { continue };
            let value = &short[takes + 1..];
            if short[takes..].starts_with('S') {
                return if value.is_empty() { separate(at) } else { Some((of(value), &args[at..])) };
            }
            if value.is_empty() {
                at += 1;
            }
        } else if !word.dynamic {
            // The program, or an assignment before it: no option of `env` follows.
            return None;
        }
    }
    None
}

/// Inspect one simple command as its parsed words.
fn scan_in_words<T>(mut words: &[Word], within: Within, matches: Matches<T>) -> CommandScan<T> {
    // `A=b git push`.
    while words.first().is_some_and(|word| is_assignment(&word.text)) {
        words = &words[1..];
    }
    let Some((program, args)) = words.split_first() else { return CommandScan::Clear };
    if program.dynamic || contains_dynamic_syntax(&program.text) {
        return CommandScan::Opaque("dynamic command name cannot be safely inspected");
    }
    let base_prog = base(&program.text);
    if WRAPPERS.contains(&base_prog) {
        // `xargs` feeds extra arguments from stdin to its target command; if the
        // target is a shell, `eval`, `git`, `gh`, or `terminalx`/`tnx`, the
        // subcommand could arrive via stdin and bypass static inspection.
        if base_prog == "xargs" {
            for word in args {
                if word.dynamic || contains_dynamic_syntax(&word.text) {
                    return CommandScan::Opaque("dynamic command under xargs cannot be safely inspected");
                }
            }
        }
        // Each word may be the program, and each is read with all that follow it.
        if args.len() > MOST_WRAPPED || args.iter().filter(|word| base(&word.text) == "eval").count() > MOST_EVALS {
            return CommandScan::Opaque("too many words behind a wrapper to be safely inspected");
        }
        // `env -S 'git push'` takes the program and its arguments out of one word.
        let mut splits = words.iter().enumerate().filter(|(_, word)| base(&word.text) == "env").filter_map(|(at, _)| split_string(&words[at + 1..]));
        if let Some((string, rest)) = splits.next() {
            // It has escapes, variables, comments and white space of its own, and the signs of a shell are text to it.
            let plain = |c: char| c.is_alphanumeric() || " \t'\"-_./:=@,+%~^".contains(c);
            if splits.next().is_some() || string.dynamic || !string.exact.chars().all(plain) || rest.iter().any(|word| word.dynamic) {
                return CommandScan::Opaque("env -S with more than plain words cannot be safely inspected");
            }
            // It may begin with more options of `env`.
            let rest = rest.iter().map(|word| format!(" '{}'", word.text.replace('\'', "'\\''"))).collect::<String>();
            match scan_at(&format!("env {}{rest}", string.text), Within { depth: within.depth + 1, written_out: false, ..within }, matches) {
                CommandScan::Clear => {}
                found => return found,
            }
        }
        let mut opaque: Option<&'static str> = None;
        for at in 0..args.len() {
            match scan_in_command(&args[at..], within, matches) {
                CommandScan::Matched(found) => return CommandScan::Matched(found),
                CommandScan::Opaque(why) => {
                opaque.get_or_insert(why);
            }
                CommandScan::Clear => {}
            }
        }
        return match opaque {
            Some(why) => CommandScan::Opaque(why),
            None => CommandScan::Clear,
        };
    }
    scan_in_command(words, within, matches)
}

/// Extract the inline script argument from a POSIX/fish shell invocation,
/// handling combined short flags (`-xc`, `-lc`, `-euxc`), `-o <opt>`, and `--`
/// (`sh -c -- 'git push'`, `sh -xc -- 'git push'`).
enum ShellScript<'a> {
    Inline(&'a Word),
    Opaque(&'static str),
}

fn extract_shell_script<'a>(args: &'a [Word]) -> ShellScript<'a> {
    let mut saw_c = false;
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        let text = arg.text.as_str();
        if text == "--" {
            at += 1;
            break;
        }
        if text == "-" {
            at += 1;
            break;
        }
        if text == "-o" || text == "+o" {
            // `-o errexit` takes an option name as the next word.
            at += 2;
            continue;
        }
        if text == "-s" || text == "--stdin" {
            return ShellScript::Opaque("shell reads commands from stdin");
        }
        if text.starts_with("--") {
            if text == "--command" {
                saw_c = true;
                at += 1;
                break;
            }
            if text.starts_with("--command=") {
                return ShellScript::Opaque("inline --command= shell flag cannot be split safely");
            }
            at += 1;
            continue;
        }
        if text.starts_with('-') || text.starts_with('+') {
            let flags = &text[1..];
            if text.starts_with('-') && flags.contains('s') {
                return ShellScript::Opaque("shell reads commands from stdin");
            }
            if text.starts_with('-') && flags.contains('c') {
                saw_c = true;
                // Keep scanning subsequent option flags and optional `--` before
                // the command_string (e.g., `sh -xc -- 'git push'` or `sh -c -x '...'`).
            }
            at += 1;
            continue;
        }
        break;
    }
    if saw_c {
        match args.get(at) {
            Some(script) => {
                if script.dynamic {
                    ShellScript::Opaque("shell -c script contains dynamic expansion")
                } else {
                    ShellScript::Inline(script)
                }
            }
            None => ShellScript::Opaque("shell -c missing inline command string"),
        }
    } else {
        // Invoking `sh`, `bash`, `sh script.sh`, or `echo ... | sh` executes
        // commands from stdin or a script file that static inspection cannot see.
        ShellScript::Opaque("shell invocation executes uninspectable stdin or script")
    }
}

/// Inspect a program and its arguments: a shell or `eval` by what it runs,
/// any other program by itself.
fn scan_in_command<T>(words: &[Word], within: Within, matches: Matches<T>) -> CommandScan<T> {
    let Some((program, args)) = words.split_first() else { return CommandScan::Clear };
    if program.dynamic || contains_dynamic_syntax(&program.text) {
        return CommandScan::Opaque("dynamic command name cannot be safely inspected");
    }
    let base_prog = base(&program.text);
    if base_prog == "eval" {
        if args.is_empty() || args.iter().any(|w| w.dynamic) {
            return CommandScan::Opaque("eval with dynamic arguments cannot be safely inspected");
        }
        let script = args.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
        return scan_at(&script, Within { depth: within.depth + 1, written_out: false, ..within }, matches);
    }
    // `trap 'git push' EXIT` runs its first word later, in this same shell.
    if base_prog == "trap" {
        let script = args.iter().find(|word| word.text != "--").filter(|word| !matches!(word.text.as_str(), "-" | "-l" | "-p"));
        return script.map_or(CommandScan::Clear, |script| scan_at(&script.exact, Within { depth: within.depth + 1, written_out: false, ..within }, matches));
    }
    if SHELLS.contains(&base_prog) {
        return match extract_shell_script(args) {
            ShellScript::Inline(script) => scan_at(&script.text, Within { depth: within.depth + 1, plain_sh: matches!(base_prog, "sh" | "dash"), written_out: false, ..within }, matches),
            ShellScript::Opaque(why) => CommandScan::Opaque(why),
        };
    }
    // Check for dynamic subcommand on guarded CLI programs (`git $sub`, `gh $sub`, `terminalx $sub`).
    if matches!(base_prog, "git" | "gh" | "terminalx" | "tnx") {
        let sub_words: Vec<&Word> = if base_prog == "git" {
            git_word_arguments(args)
        } else {
            args.iter().filter(|w| !w.text.starts_with('-')).collect()
        };
        if sub_words.first().is_some_and(|w| w.dynamic) {
            return CommandScan::Opaque("dynamic subcommand cannot be safely inspected");
        }
    }
    let arg_texts: Vec<&str> = args.iter().map(|w| w.text.as_str()).collect();
    let arg_refs: Vec<&str> = if base_prog == "git" {
        git_arguments(&arg_texts)
    } else {
        arg_texts
    };
    match matches(base_prog, &arg_refs, within.arithmetic) {
        Some(found) => CommandScan::Matched(found),
        None => CommandScan::Clear,
    }
}

fn contains_dynamic_syntax(word: &str) -> bool {
    word.contains("$(") || word.contains("${") || word.contains('`') || (word.starts_with('$') && word.len() > 1)
}

fn git_word_arguments(args: &[Word]) -> Vec<&Word> {
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        if GIT_VALUE_OPTIONS.contains(&arg.text.as_str()) {
            at += 2;
        } else if arg.text.starts_with('-') {
            at += 1;
        } else {
            break;
        }
    }
    args.get(at..).unwrap_or_default().iter().collect()
}

/// `name=value`, `name+=value` or `name[at]=value`, as it stands before a program.
pub(crate) fn is_assignment(word: &str) -> bool {
    let rest = word.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_');
    if rest.len() == word.len() || word.starts_with(|c: char| c.is_ascii_digit()) {
        return false;
    }
    rest.starts_with('=') || rest.starts_with("+=") || (rest.starts_with('[') && (rest.contains("]=") || rest.contains("]+=")))
}

/// `/usr/bin/git` is `git`, and so is zsh's `=git`.
pub(crate) fn base(word: &str) -> &str {
    word.rsplit('/').next().unwrap_or(word).trim_start_matches('=')
}

/// git's arguments from its subcommand on: `-C dir -c a=b push` is `push`.
fn git_arguments<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let mut at = 0;
    while let Some(arg) = args.get(at) {
        if GIT_VALUE_OPTIONS.contains(arg) {
            at += 2;
        } else if arg.starts_with('-') {
            at += 1;
        } else {
            break;
        }
    }
    args.get(at..).unwrap_or_default().to_vec()
}

/// The words of `command` when it is one plain command, as a shell would
/// run it: no list, pipe, substitution, redirection or expansion.
pub(crate) fn single_command(command: &str) -> Option<Vec<String>> {
    let mut commands = parse_simple_commands(command).ok()?;
    if commands.len() != 1 || command.contains("$(") || command.contains("$'") || command.contains('`') {
        return None;
    }
    let Simple { words, redirected, .. } = commands.pop()?;
    if !redirected.is_empty() || words.iter().any(|word| word.dynamic || word.text.contains(['>', '<', '$'])) {
        return None;
    }
    Some(words.into_iter().map(|w| w.text).collect())
}

/// Parse a command line into simple commands, failing closed (`Err`) on
/// unparseable or opaque constructs: heredocs (`<<`), here-strings (`<<<`),
/// process substitutions (`<(` / `>(`), and unterminated quotes/backticks (S-20).
fn parse_simple_commands(command: &str) -> Result<Vec<Simple>, &'static str> {
    match simple_commands(command) {
        (_, Some(why)) => Err(why),
        (commands, None) => Ok(commands),
    }
}

/// The simple commands of a command line, and why the rest could not be read
/// when they are only those before an opaque construct.
pub(crate) fn simple_commands(command: &str) -> (Vec<Simple>, Option<&'static str>) {
    let mut reader = Reader::new(command, 0);
    let mut opaque = reader.list(false).err();
    let mut commands = reader.commands;
    // bash before 4 ends a `$(…)` at the first `)` that no `(` opened, also at
    // that of a `case` pattern: the line is read that way as well.
    if reader.cased {
        let mut other = Reader { flat: true, ..Reader::new(command, 0) };
        // A quote left open there is a syntax error to that shell too. What else stops the reading may hide
        // commands behind it that the reading above took for text.
        let stopped = other.list(false).err().filter(|why| !why.starts_with("unterminated"));
        opaque = opaque.or(stopped);
        other.end_command();
        if let Some(first) = other.commands.first_mut() {
            first.again = true;
        }
        commands.append(&mut other.commands);
    }
    // `if`, `then`, `do` and the like introduce a command; they are not one.
    for Simple { words, .. } in &mut commands {
        while words.first().is_some_and(|first| matches!(first.text.as_str(), "if" | "then" | "else" | "elif" | "do" | "while" | "until" | "!")) {
            words.remove(0);
        }
    }
    commands.retain(|simple| !simple.words.is_empty() || !simple.redirected.is_empty() || simple.again);
    (commands, opaque)
}

/// A command line being read, once, from its start to its end. The commands of
/// a substitution are read where it stands, in the same pass: a word keeps its
/// text, and nobody has to look for commands in that text again.
#[derive(Default)]
struct Reader<'a> {
    source: &'a str,
    at: usize,
    commands: Vec<Simple>,
    open: Open,
    /// How many expansions and substitutions the one being read stands in.
    nested: usize,
    /// Where the braces and commas stand that are neither quoted, escaped nor
    /// part of an expansion, but for a brace that begins or ends a list of commands.
    /// By how deep in substitutions they stand ([`Reader::nested`]).
    live: BTreeMap<usize, Vec<usize>>,
    /// Where each thing begins and ends that ends a word outside quotes, by the same.
    stops: BTreeMap<usize, Vec<(usize, usize)>>,
    /// The lines in backticks that have such words ([`braced_words`]).
    lines: Vec<BracedLine>,
    /// A `case` was read inside a substitution, where shells may end it differently.
    cased: bool,
    /// Reads a line as bash before 4 does, which knows no `case` there.
    flat: bool,
}

/// A line, and where in it the words with such braces stand, each with where
/// in it these braces and commas are.
type BracedLine = (String, Vec<(std::ops::Range<usize>, Vec<usize>)>);

/// The lines of a command that have words with a brace outside quotes: its
/// own, also in its substitutions, and those in backticks. The commands read
/// from it end at such a brace.
fn braced_words(command: &str) -> Vec<BracedLine> {
    let mut reader = Reader::new(command, 0);
    // What it cannot read to its end is refused by who reads the commands.
    let _ = reader.list(false);
    reader.keep_braced();
    if reader.cased {
        let mut other = Reader { flat: true, ..Reader::new(command, 0) };
        let _ = other.list(false);
        other.keep_braced();
        other.lines.retain(|line| !reader.lines.contains(line));
        reader.lines.append(&mut other.lines);
    }
    reader.lines
}

/// A longer line than this is not written out.
const MOST_WRITTEN: usize = 1_000_000;

/// The lines of a command that have lists in braces, with these written out as
/// the shell does (`{cat,a}/b` is `cat/b a/b`): its own line, and those that
/// stand in backticks. `None` when a list stands for more than can be read.
pub(crate) fn written_out(command: &str) -> Option<Vec<String>> {
    let mut lines = Vec::new();
    for (line, words) in braced_words(command) {
        let (mut out, mut at) = (String::new(), 0);
        for (word, live) in words {
            let marked = line[word.clone()].char_indices().map(|(from, c)| (c, live.binary_search(&(word.start + from)).is_ok())).collect();
            out.push_str(&line[at..word.start]);
            for (nth, written) in expand(marked)?.into_iter().enumerate() {
                // A long word is written out as often as its list has parts.
                if out.len() > MOST_WRITTEN { return None; }
                if nth > 0 { out.push(' '); }
                for (c, live) in written {
                    // A brace that is left is text (`a={x}`, `{}`): marked so, the command does not end at it.
                    if live && c != ',' { out.push('\\'); }
                    out.push(c);
                }
            }
            at = word.end;
        }
        lines.push(out + &line[at..]);
    }
    Some(lines)
}

/// The letters a sequence in braces stands for (`h..k`, `a..z..2`), its step
/// left out. Not those of numbers, which make no name that matters here.
fn letters(inside: &str) -> Option<Vec<char>> {
    let mut parts = inside.split("..");
    let mut letter = || parts.next().and_then(|part| part.parse::<char>().ok()).filter(char::is_ascii_alphabetic);
    let (from, to) = (letter()?, letter()?);
    if parts.next().is_some_and(|step| step.parse::<i64>().is_err()) || parts.next().is_some() { return None; }
    let mut all: Vec<char> = (from.min(to)..=from.max(to)).filter(char::is_ascii_alphabetic).collect();
    if from > to { all.reverse(); }
    Some(all)
}

/// The words a brace expansion stands for (`a/{b,c}/d`: `a/b/d`, `a/c/d`).
/// None for a word with no list or sequence of letters in braces, which is
/// read as it is. `None` when there are more than can be read, which is
/// refused. With `quotes`, what is quoted or escaped in it is text.
pub(crate) fn braces(word: &str, quotes: bool) -> Option<Vec<String>> {
    let mut marked: Marked = Vec::with_capacity(word.len());
    let mut quote = None;
    let mut chars = word.chars();
    while let Some(c) = chars.next() {
        marked.push((c, quote.is_none()));
        match c {
            '\\' if quotes && quote != Some('\'') => marked.extend(chars.next().map(|c| (c, false))),
            _ if quote == Some(c) => quote = None,
            '\'' | '"' if quotes && quote.is_none() => quote = Some(c),
            _ => {}
        }
    }
    let written: Vec<String> = expand(marked)?.into_iter().map(|word| word.into_iter().map(|(c, _)| c).collect()).collect();
    Some(if written.len() == 1 && written[0] == word { Vec::new() } else { written })
}

/// A word, each character with whether it means something to a brace expansion if it is a brace or a comma.
type Marked = Vec<(char, bool)>;

/// The words that `word` is written out as, itself when it has no list, and no
/// more than a shell command would sensibly hold.
fn expand(word: Marked) -> Option<Vec<Marked>> {
    const MOST: usize = 64;
    let mut done = Vec::new();
    let mut open = vec![word];
    // A list of one part (`{a..a}`) makes no more words, only more rounds.
    let mut rounds = 0;
    while let Some(word) = open.pop() {
        rounds += 1;
        if done.len() + open.len() >= MOST || rounds > 4 * MOST { return None; }
        // The first list in it: each brace with its own end and the commas between them, found in one pass.
        let mut open_braces: Vec<(usize, Vec<usize>)> = Vec::new();
        let mut list: Option<(usize, usize, Vec<usize>)> = None;
        let sequence = |start: usize, end: usize| {
            // `Z..a..-25` and the like are no longer than this.
            (end - start < 32).then(|| letters(&word[start + 1..end].iter().map(|(c, _)| *c).collect::<String>())).flatten()
        };
        for (at, (c, _)) in word.iter().enumerate().filter(|(_, (_, live))| *live) {
            match c {
                '{' => open_braces.push((at, Vec::new())),
                ',' => if let Some((_, commas)) = open_braces.last_mut() { commas.push(at); },
                '}' => if let Some((start, commas)) = open_braces.pop() {
                    if (!commas.is_empty() || sequence(start, at).is_some()) && list.as_ref().is_none_or(|(first, ..)| start < *first) { list = Some((start, at, commas)); }
                },
                _ => {}
            }
        }
        let Some((start, end, commas)) = list else { done.push(word); continue };
        let inside: Vec<Marked> = if commas.is_empty() {
            sequence(start, end).unwrap_or_default().into_iter().map(|letter| vec![(letter, false)]).collect()
        } else {
            // Before any is written out: each is as long as the word.
            if commas.len() >= MOST { return None; }
            let mut from = start + 1;
            commas.into_iter().chain([end]).map(|to| word[std::mem::replace(&mut from, to + 1)..to].to_vec()).collect()
        };
        if done.len() + open.len() + inside.len() > MOST { return None; }
        open.extend(inside.into_iter().map(|part| [&word[..start], &part, &word[end + 1..]].concat()));
    }
    // The last was taken first.
    done.reverse();
    Some(done)
}

/// The list of commands being read: the line's own, or that of a `$(…)` in it.
#[derive(Default)]
struct Open {
    simple: Simple,
    word: Option<Word>,
    /// A redirection operator was read, and the next word is what it points at.
    redirecting: bool,
    /// How many words stood before a `&>`. To bash and zsh it redirects; to a
    /// plain `sh` the command ends at its `&`, and what follows is another one.
    ends_in_sh: Option<usize>,
    /// What a `#` would be right after the character just read.
    hash: Hash,
    /// How many `case` are open here, whose patterns end in a `)` of their own.
    cases: usize,
    /// A pattern of one is expected, where `case` is a word like any other.
    pattern: Option<Pattern>,
    /// The parentheses not closed yet, that of the `$(…)` itself first.
    parens: Vec<Paren>,
    /// The word `case` or `esac` stands where it may or may not be one.
    odd_case: bool,
    /// A `case` was counted, and its `in` not read yet.
    header: bool,
    /// The command before ended in `case` and one more word.
    split_header: bool,
    /// The command being read begins after a brace, which ends one only here.
    after_brace: bool,
    /// The parentheses closed last stood in the value of an assignment.
    assigned: bool,
    /// In the value of an array a sign was read that bash takes for none: it drops the line there and goes on
    /// with the next, also when that one stands in a quoted text.
    odd_value: bool,
    /// A pattern in parentheses was closed: what follows it belongs to the same command.
    after_pattern: bool,
    /// The subscript of a name is open (`x[1 # 2]=3`), where a `#` is no comment.
    subscript: usize,
    /// The word being read holds a `[`.
    bracketed: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Pattern {
    /// The first of a clause: an `esac` there ends the `case` instead.
    First,
    /// After a `|` or a `(`, where also `esac` is a word like any other.
    Other,
}

/// A `(` that was read.
struct Paren {
    /// Where what it holds begins, in the line and among the commands.
    at: usize,
    commands: usize,
    /// How many `case` were open around it.
    cases: usize,
    /// Where the `(` that follows it at once was closed.
    inner: Option<usize>,
    /// It stands in the middle of a command: zsh reads a pattern there.
    pattern: bool,
    /// It stands in the value of an assignment (`x=(a)`).
    assigned: bool,
}

/// What a `#` is that no word stands before.
#[derive(Default, Clone, Copy, PartialEq)]
enum Hash {
    /// The start of a comment.
    #[default]
    Comment,
    /// After a brace, which ends a command here and not in the shell: a part
    /// of its word (`{#}`, `{a,b}#`).
    Word,
    /// After a `(` joined to a word: zsh's `(#i)`, or nothing known.
    Flag,
    /// After a `(` in the middle of a command, where a list of commands may begin all the same (`coproc (`).
    Unclear,
}

/// A part of a word that was read past what is nested in it.
struct Piece {
    text: String,
    exact: String,
    /// What of it is neither an expansion nor a substitution.
    literal: String,
    dynamic: bool,
}

/// Words that a command may follow as if nothing stood before it.
const INTRODUCE: &[&str] = &["if", "then", "else", "elif", "do", "while", "until", "!", "time", "-p"];
/// Programs whose arguments are text, also when these look like a command.
pub(crate) const TAKE_TEXT: &[&str] = &["echo", "printf", "grep", "rg"];
const SPLIT: &str = "a sign that goes on in the next line cannot be safely inspected";
const NO_COMMENT: &str = "a `#` that is no comment to every shell cannot be safely inspected";
const ENDS_DIFFER: &str = "an expansion that shells end in different places cannot be safely inspected";

impl<'a> Reader<'a> {
    /// More levels than anyone writes by hand are not read.
    const MOST_NESTED: usize = 10;
    /// Nor more parentheses open at once.
    const MOST_OPEN: usize = 40;

    fn new(source: &'a str, nested: usize) -> Self {
        Reader { source, nested, ..Reader::default() }
    }

    fn rest(&self) -> &'a str {
        &self.source[self.at..]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    /// Whether the line ends here in a `\` and goes on in the next.
    fn goes_on(&self) -> bool {
        self.rest().starts_with("\\\n")
    }

    fn next(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.at += c.len_utf8();
        Some(c)
    }

    fn next_if(&mut self, wanted: char) -> bool {
        let there = self.peek() == Some(wanted);
        if there {
            self.at += wanted.len_utf8();
        }
        there
    }

    fn deeper(&self) -> Result<usize, &'static str> {
        if self.nested >= Self::MOST_NESTED {
            return Err("expansions nested too deep to be safely inspected");
        }
        Ok(self.nested + 1)
    }

    fn word(&mut self) -> &mut Word {
        self.open.word.get_or_insert_with(Word::default)
    }

    /// Whether a command begins with the word that comes next.
    fn begins(&self) -> bool {
        self.open.simple.words.iter().all(|word| INTRODUCE.contains(&word.text.as_str()))
    }

    /// And that every shell sees it so: no brace, redirection, quoted word or
    /// option stands before it.
    fn begins_plainly(&self) -> bool {
        !self.open.after_brace && self.open.simple.redirected.is_empty()
            && self.open.simple.words.iter().all(|word| word.quoted.is_none() && word.text != "-p")
    }

    fn end_word(&mut self) {
        self.open.bracketed = false;
        let Some(done) = self.open.word.take() else { return };
        if std::mem::take(&mut self.open.redirecting) {
            // `>! file`: zsh writes to `file`, bash to `!` and takes `file` as an argument.
            self.open.simple.unclear |= done.text == "!" && done.quoted.is_none();
            self.open.simple.redirected.push(done);
            return;
        }
        let words = &self.open.simple.words;
        let header = words.len().checked_sub(2).filter(|at| words[*at].text == "case");
        let expected = self.open.pattern;
        self.open.pattern = expected.map(|_| Pattern::Other);
        match done.text.as_str() {
            _ if done.quoted.is_some() => {}
            "case" if expected.is_none() && self.begins() => {
                self.cased |= self.nested > 0;
                self.open.odd_case |= !self.begins_plainly();
                self.open.header = true;
                if !self.flat { self.open.cases += 1; }
            }
            // Behind `fi` or `done` it ends the `case`, behind `echo` it does not. In `case esac in` it is the subject.
            "esac" if expected.is_none() && !self.begins() => self.open.odd_case |= self.open.cases > 0 && !self.open.header,
            "esac" if expected != Some(Pattern::Other) => {
                self.open.odd_case |= expected.is_none() && !self.begins_plainly();
                self.open.cases = self.open.cases.saturating_sub(1);
                self.open.pattern = None;
            }
            "in" if expected.is_none() => {
                self.open.odd_case |= words.is_empty() && self.open.split_header;
                // As arguments of a program that takes text they are no `case`, and no pattern follows.
                let text = words.first().is_some_and(|program| program.quoted.is_none() && TAKE_TEXT.contains(&program.text.as_str()));
                if let Some(at) = header.filter(|_| !text) {
                    self.open.odd_case |= !words[..at].iter().all(|word| INTRODUCE.contains(&word.text.as_str()));
                    self.open.header = false;
                    self.open.pattern = Some(Pattern::First);
                }
            }
            _ => {}
        }
        self.open.simple.words.push(done);
    }

    fn end_command(&mut self) {
        self.end_word();
        if std::mem::take(&mut self.open.redirecting) {
            // Its target was not read (`>{`): kept as a redirection to nothing known.
            self.open.simple.unclear = true;
            self.open.simple.redirected.push(Word::default());
        }
        // `case x` with no `in` behind it is none to some shells, or goes on in the next line.
        self.open.odd_case |= std::mem::take(&mut self.open.header);
        self.open.after_brace = false;
        let words = &self.open.simple.words;
        if !words.is_empty() {
            self.open.split_header = words.len().checked_sub(2).is_some_and(|at| words[at].text == "case");
        }
        let level = self.nested;
        let done = Simple { level, ..std::mem::take(&mut self.open.simple) };
        let rest = self.open.ends_in_sh.take().map(|at| done.words[at..].to_vec()).unwrap_or_default();
        if !done.words.is_empty() || !done.redirected.is_empty() {
            self.commands.push(done);
        }
        if rest.first().is_some_and(|program| !program.dynamic && !contains_dynamic_syntax(&program.text)) {
            self.commands.push(Simple { words: rest, level, ..Simple::default() });
        }
    }

    /// The `)` of `paren` was just read, that of a whole `$(…)` when `whole`.
    /// Two that open together and close together hold a calculation, and in it
    /// only what is substituted runs.
    fn close(&mut self, paren: &Paren, whole: bool) {
        let closed = self.at - 1;
        if paren.inner.is_some_and(|inner| inner + 1 == closed) && only_calculates(&self.source[paren.at..closed]) {
            let level = self.nested;
            for simple in self.commands[paren.commands..].iter_mut().filter(|simple| simple.level == level) {
                simple.arithmetic = if whole { Arithmetic::Value } else { Arithmetic::Command };
            }
        }
        if let Some(outer) = self.open.parens.last_mut().filter(|outer| outer.at + 1 == paren.at) {
            outer.inner = Some(closed);
        }
    }

    /// A redirection operator, whose first character was just read.
    fn redirection(&mut self, first: char) -> Result<(), &'static str> {
        // `2>`: a number joined to the operator is the descriptor, not an argument.
        let numbered = |word: &Word| word.quoted.is_none() && !word.text.is_empty() && word.text.chars().all(|c| c.is_ascii_digit());
        if !self.open.redirecting && self.open.word.as_ref().is_some_and(numbered) {
            // Of more than one digit it is one to bash alone.
            self.open.simple.unclear |= self.open.word.take().is_some_and(|word| word.text.len() > 1);
        }
        self.end_word();
        // `>>`, `<>`, then `>&`, `<&`, then `>|`, with zsh's `>>|` and `>&|`.
        self.next_if('>');
        let copies = !self.goes_on() && self.next_if('&');
        if self.goes_on() {
            return Err(SPLIT);
        }
        // bash ends `>&-` there, and in `>&-git push` the program follows at once. zsh takes `-git` for its target.
        if copies && self.rest().strip_prefix('-').is_some_and(|after| !after.is_empty() && !after.starts_with([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>'])) {
            return Err("a redirection that shells end in different places cannot be safely inspected");
        }
        if first == '>' {
            self.next_if('|');
        }
        if self.peek() == Some('(') {
            return Err("process substitution cannot be safely inspected");
        }
        self.open.redirecting = true;
        Ok(())
    }

    /// The commands of a `$(…)` whose opening was just read, up to its end.
    fn substitution(&mut self) -> Result<(), &'static str> {
        self.nested = self.deeper()?;
        self.stops.entry(self.nested).or_default().push((self.at - 1, self.at));
        let around = std::mem::take(&mut self.open);
        self.open.parens.push(Paren { at: self.at, commands: self.commands.len(), cases: 0, inner: None, pattern: false, assigned: false });
        let read = self.list(true);
        self.open = around;
        self.nested -= 1;
        read
    }

    /// The commands between backticks, the first of which was just read. A
    /// backslash there escapes for the shell that reads them.
    fn backticks(&mut self, quoted: bool) -> Result<(), &'static str> {
        const OPEN: &str = "unterminated backtick substitution cannot be safely inspected";
        let mut inner = String::new();
        loop {
            match self.next().ok_or(OPEN)? {
                '`' => break,
                '\\' => match self.next().ok_or(OPEN)? {
                    c @ ('`' | '\\' | '$') => inner.push(c),
                    '"' if quoted => inner.push('"'),
                    c => inner.extend(['\\', c]),
                },
                c => inner.push(c),
            }
        }
        let mut reader = Reader { flat: self.flat, ..Reader::new(&inner, self.deeper()?) };
        let read = reader.list(false);
        self.cased |= reader.cased;
        reader.keep_braced();
        self.lines.append(&mut reader.lines);
        self.commands.extend(reader.commands.into_iter().map(|simple| Simple { backticks: true, ..simple }));
        read
    }

    /// Adds this line to [`Reader::lines`], once for each depth at which it has
    /// words with braces: a word goes on past a substitution in it, whose own
    /// words end elsewhere.
    fn keep_braced(&mut self) {
        for (nested, live) in std::mem::take(&mut self.live) {
            let stops = self.stops.get(&nested).map_or(&[][..], Vec::as_slice);
            let mut words: Vec<(std::ops::Range<usize>, Vec<usize>)> = Vec::new();
            for at in live {
                if let Some((_, live)) = words.last_mut().filter(|(word, _)| word.contains(&at)) {
                    live.push(at);
                    continue;
                }
                let next = stops.partition_point(|(from, _)| *from < at);
                let start = next.checked_sub(1).map_or(0, |before| stops[before].1);
                let end = stops.get(next).map_or(self.source.len(), |(from, _)| *from);
                words.push((start..end, vec![at]));
            }
            // Commas alone make no list.
            words.retain(|(_, live)| live.iter().any(|at| !self.source[*at..].starts_with(',')));
            if !words.is_empty() {
                self.lines.push((self.source.to_string(), words));
            }
        }
    }

    /// The inside of `'…'` whose first quote was just read.
    fn single(&mut self) -> Result<&'a str, &'static str> {
        let inner = self.rest().split_once('\'').ok_or("unterminated single quote cannot be safely inspected")?.0;
        self.at += inner.len() + 1;
        Ok(inner)
    }

    /// The inside of `$'…'`: there alone a backslash keeps a quote from closing.
    fn ansi(&mut self) -> Result<String, &'static str> {
        let mut inner = String::new();
        let mut escaped = false;
        loop {
            match self.next().ok_or("unterminated single quote cannot be safely inspected")? {
                '\'' => break,
                '\\' => {
                    inner.push('\\');
                    let next = self.next();
                    escaped |= next == Some('\'');
                    inner.extend(next);
                }
                c => inner.push(c),
            }
        }
        // A plain `sh` knows no `$'…'` and ends it at the escaped quote.
        if escaped && hides_commands(&inner) { Err(ENDS_DIFFER) } else { Ok(inner) }
    }

    /// The inside of `"…"` whose first quote was just read.
    fn double(&mut self) -> Result<Piece, &'static str> {
        let mut piece = Piece { text: String::new(), exact: String::new(), literal: String::new(), dynamic: false };
        loop {
            match self.next().ok_or("unterminated double quote cannot be safely inspected")? {
                '"' => return Ok(piece),
                '\\' => {
                    // A line that goes on: neither is part of the text.
                    let Some(escaped) = self.next().filter(|next| *next != '\n') else { continue };
                    piece.text.push(escaped);
                    piece.literal.push(escaped);
                    match escaped {
                        '$' | '`' | '"' | '\\' => piece.exact.push(escaped),
                        _ => piece.exact.extend(['\\', escaped]),
                    }
                }
                '$' => {
                    let inner = self.dollar(true, false)?;
                    piece.text.push_str(&inner.text);
                    piece.exact.push_str(&inner.exact);
                    piece.dynamic = true;
                }
                '`' => {
                    let start = self.at - 1;
                    self.backticks(true)?;
                    piece.text.push_str(&self.source[start..self.at]);
                    piece.exact.push_str("``");
                    piece.dynamic = true;
                }
                c => {
                    piece.text.push(c);
                    piece.exact.push(c);
                    piece.literal.push(c);
                }
            }
        }
    }

    /// What a `$` that was just read begins. In `exact` a substitution stands
    /// as `$()`: its commands were read, and are not part of the word.
    fn dollar(&mut self, quoted: bool, ansi: bool) -> Result<Piece, &'static str> {
        let start = self.at - 1;
        if self.goes_on() {
            return Err(SPLIT);
        }
        // `$[1 # 2]` is a calculation, where a `#` is no comment.
        if !quoted && self.rest().strip_prefix('[').is_some_and(counts_with_hash) {
            return Err(NO_COMMENT);
        }
        let exact = match self.peek() {
            Some('(') => {
                self.next();
                self.substitution()?;
                "$()".to_string()
            }
            Some('{') => {
                self.next();
                self.nested = self.deeper()?;
                let inner = self.expansion(quoted)?;
                self.nested -= 1;
                format!("${{{inner}}}")
            }
            // `$$` is a parameter of its own: the second one begins nothing.
            Some('$') => {
                self.next();
                "$$".to_string()
            }
            Some('\'') if ansi => {
                self.next();
                let literal = self.ansi()?;
                if quoted && literal.contains(['}', '"']) {
                    return Err(ENDS_DIFFER);
                }
                // With no escape in it, it is a plain quoted text.
                let dynamic = literal.contains('\\');
                let text = if dynamic { format!("${literal}") } else { literal.clone() };
                return Ok(Piece { exact: text.clone(), text, literal, dynamic });
            }
            _ => "$".to_string(),
        };
        Ok(Piece { text: self.source[start..self.at].to_string(), exact, literal: String::new(), dynamic: true })
    }

    /// The inside of a `${…}` whose opening was just read, as `exact` has it.
    /// Where shells may end it in different places, or what it takes for text
    /// looks like commands, it is not read: a wrong end would hide them.
    fn expansion(&mut self, quoted: bool) -> Result<String, &'static str> {
        const OPEN: &str = "unterminated expansion cannot be safely inspected";
        if self.peek().is_some_and(|c| c.is_whitespace() || c == '|') {
            return Err("commands in `${ …; }` cannot be safely inspected");
        }
        let mut inner = String::new();
        let mut literal = String::new();
        let (mut single, mut double) = (false, false);
        // Up to where no `#` stands on the line.
        let mut clear = 0;
        loop {
            match self.next().ok_or(OPEN)? {
                '}' => break,
                '\\' if self.peek() == Some('\n') => return Err(SPLIT),
                '\\' => {
                    inner.push('\\');
                    inner.extend(self.next());
                }
                // In double quotes a `'` is text in a value, and in a pattern a quote to some shells.
                '\'' if quoted && !takes_pattern(&inner) => {
                    single = true;
                    inner.push('\'');
                }
                '\'' => {
                    let part = self.single()?;
                    if quoted && part.contains(['}', '"', '$', '`', '\\']) {
                        return Err(ENDS_DIFFER);
                    }
                    literal.push_str(part);
                    inner.push_str(&format!("'{part}'"));
                }
                '"' => {
                    double = true;
                    let part = self.double()?;
                    literal.push_str(&part.literal);
                    inner.push_str(&format!("\"{}\"", part.exact));
                }
                '`' => {
                    self.backticks(quoted)?;
                    inner.push_str("``");
                }
                '$' => {
                    let part = self.dollar(quoted, !quoted || takes_pattern(&inner))?;
                    literal.push_str(&part.literal);
                    inner.push_str(&part.exact);
                }
                '<' | '>' | '=' if !quoted && self.peek() == Some('(') => {
                    return Err("process substitution cannot be safely inspected");
                }
                // zsh ends the expansion after the `}` of this one, and a `#` behind it is then no comment.
                // (In `${x:-{}}` both have read as far when they are done.)
                '{' if self.at >= clear && !self.rest().starts_with("}}") => {
                    let line = self.rest().split('\n').next().unwrap_or_default();
                    if line.contains('#') {
                        return Err(ENDS_DIFFER);
                    }
                    clear = self.at + line.len();
                    literal.push('{');
                    inner.push('{');
                }
                c => {
                    literal.push(c);
                    inner.push(c);
                }
            }
        }
        // Inside a substitution bash before 4 counts these parentheses with its own.
        let mut open = 0i32;
        let lone = self.nested > 1 && literal.chars().any(|c| {
            open += i32::from(c == '(') - i32::from(c == ')');
            open < 0
        });
        if (quoted && single && double) || hides_commands(&literal) || lone || (self.nested > 1 && open != 0) {
            return Err(ENDS_DIFFER);
        }
        Ok(inner)
    }

    /// Whether another parenthesis stands next to this one: `((` may begin a calculation.
    fn doubled(&self, paren: &Paren) -> bool {
        self.source[paren.at..].starts_with('(') || self.source[..paren.at].ends_with("((")
    }

    /// Whether what is joined to the `)` just read is the rest of a calculation (`(( a=(b+c)/2 ))`), with no word
    /// behind it that could be a program.
    fn calculates_on(&self) -> bool {
        let rest = self.rest().split([')', ';', '\n']).next().unwrap_or_default();
        let behind = rest.split_once([' ', '\t']).map_or("", |(_, behind)| behind);
        self.open.parens.iter().any(|paren| self.doubled(paren))
            && rest.chars().all(|c| c.is_ascii_alphanumeric() || " \t_+-*/%<>=!&|^~,?:".contains(c)) && !behind.contains(|c: char| c.is_ascii_alphabetic())
    }

    /// Refuses a quoted text that some shell ends elsewhere: one that holds a `)` where a calculation may stand,
    /// in which zsh knows no quotes, and one of more lines in a value that bash does not read to its end.
    fn quoted_whole(&self, inner: &str) -> Result<(), &'static str> {
        if (inner.contains(')') && self.open.parens.iter().any(|paren| self.doubled(paren))) || (self.open.odd_value && inner.contains('\n')) { Err(ENDS_DIFFER) } else { Ok(()) }
    }

    /// Whether the `#` just read begins a comment.
    fn comments(&self, hash: Hash) -> Result<bool, &'static str> {
        match hash {
            Hash::Comment => Ok(true),
            Hash::Word => Ok(false),
            Hash::Flag | Hash::Unclear => {
                let (flag, behind) = self.rest().split_once(')').unwrap_or_default();
                // Where it is a comment, so is the rest of its line, which must then leave nothing open to either reading.
                let line = behind.split('\n').next().unwrap_or_default();
                if hash == Hash::Unclear && (line.contains(|c| "'\"`$\\(){}<>#".contains(c)) || line.contains("case") || line.contains("esac")) {
                    return Err(NO_COMMENT);
                }
                if flag.is_empty() || !flag.chars().all(|c| c.is_ascii_alphanumeric() || ",.:^/*+-".contains(c)) {
                    return Err("a `#` after a `(` that is no comment to every shell cannot be safely inspected");
                }
                Ok(false)
            }
        }
    }

    /// The commands up to the end of the line, or of the `$(…)` they stand in.
    fn list(&mut self, substituted: bool) -> Result<(), &'static str> {
        loop {
            let from = self.at;
            let Some(c) = self.next() else {
                self.end_command();
                return if substituted { Err("unterminated command substitution cannot be safely inspected") } else { Ok(()) };
            };
            let hash = std::mem::take(&mut self.open.hash);
            self.open.odd_value = self.open.parens.iter().any(|paren| paren.assigned) && (self.open.odd_value || "(&|;<>".contains(c));
            if " \t\n;&|()<>".contains(c) {
                self.stops.entry(self.nested).or_default().push((from, self.at));
            }
            match c {
                '\\' => {
                    let start = self.at;
                    if self.next().is_some_and(|next| next != '\n') {
                        let next = &self.source[start..self.at];
                        let word = self.word();
                        word.quote(next);
                        word.push(next);
                    } else {
                        // Signs on both sides of it are one to the shell (`(\` and `(`).
                        let before = self.source[..from].chars().next_back().filter(|c| !c.is_whitespace());
                        // Looked for only behind a sign: a line may go on many times.
                        let next = before.and_then(|_| self.rest().trim_start_matches("\\\n").chars().next()).filter(|c| !c.is_whitespace());
                        if before.zip(next).is_some_and(|(before, next)| "<>(){}=".contains(before) || "<>(){}#&|;".contains(next)) {
                            return Err(SPLIT);
                        }
                        self.open.hash = hash;
                    }
                }
                '\'' => {
                    let inner = self.single()?;
                    self.quoted_whole(inner)?;
                    let word = self.word();
                    word.quote(inner);
                    word.push(inner);
                }
                '"' => {
                    let inner = self.double()?;
                    self.quoted_whole(&inner.text)?;
                    let word = self.word();
                    word.quote(&inner.literal);
                    word.text.push_str(&inner.text);
                    word.exact.push_str(&inner.exact);
                    word.dynamic |= inner.dynamic;
                }
                '`' => {
                    self.backticks(false)?;
                    let word = self.word();
                    word.exact.push_str("``");
                    word.dynamic = true;
                }
                '$' => {
                    let ansi = self.peek() == Some('\'');
                    let inner = self.dollar(false, true)?;
                    if ansi {
                        self.quoted_whole(&inner.literal)?;
                    }
                    let word = self.word();
                    if ansi {
                        word.quote(&inner.literal);
                    }
                    word.text.push_str(&inner.text);
                    word.exact.push_str(&inner.exact);
                    word.dynamic |= inner.dynamic;
                }
                '<' if self.peek() == Some('<') => {
                    return Err("heredoc or here-string cannot be safely inspected");
                }
                '<' | '>' if self.peek() == Some('(') => {
                    return Err("process substitution cannot be safely inspected");
                }
                '<' | '>' => self.redirection(c)?,
                '&' if self.peek() == Some('>') => {
                    self.end_word();
                    if !self.open.simple.words.is_empty() {
                        self.open.ends_in_sh.get_or_insert(self.open.simple.words.len());
                    }
                    self.next();
                    self.redirection('>')?;
                }
                // `{name}>`: the shell picks a descriptor and keeps its number in `name`.
                '{' if self.open.word.is_none() && names_descriptor(self.rest()) => {
                    while self.next().is_some_and(|c| c != '}') {}
                }
                '{' | '}' => {
                    let begins = !self.open.after_brace && self.open.word.is_none();
                    self.open.simple.unclear |= self.open.word.is_some() || (c == '{' && self.peek().is_some_and(|next| !next.is_whitespace()));
                    // A `{` where a command begins, with a space behind it, opens a list to every shell, and a `}` there ends one.
                    let list = begins && if c == '{' { self.begins() && self.peek().is_some_and(|next| " \t\n".contains(next)) } else { self.open.simple.words.is_empty() };
                    if !list {
                        self.live.entry(self.nested).or_default().push(from);
                    }
                    self.end_command();
                    self.open.after_brace = !list;
                    self.open.hash = Hash::Word;
                }
                '(' => {
                    // Also when another group stands right before it (`x=a(b)(c)`).
                    let assigned = self.open.word.as_ref().map_or(self.open.assigned && self.source[..from].ends_with(')'), |word| is_assignment(&word.exact));
                    // (`if(` is no word with a pattern to bash, and zsh runs the commands in `=(…)`.)
                    let joined = self.open.word.as_ref().is_some_and(|word| !INTRODUCE.contains(&word.text.as_str()) && !word.exact.ends_with('='));
                    let list = !self.open.after_pattern && self.open.word.as_ref().map_or(self.begins() && self.begins_plainly(), |word| is_assignment(&word.exact) && word.exact.find('=') == Some(word.exact.len() - 1));
                    self.end_command();
                    if self.open.parens.len() >= Self::MOST_OPEN {
                        return Err("parentheses nested too deep to be safely inspected");
                    }
                    let cases = std::mem::take(&mut self.open.cases);
                    self.open.pattern = self.open.pattern.map(|_| Pattern::Other);
                    self.open.parens.push(Paren { at: self.at, commands: self.commands.len(), cases, inner: None, pattern: !list, assigned });
                    self.open.hash = if list { Hash::Comment } else if joined { Hash::Flag } else { Hash::Unclear };
                }
                ')' => {
                    self.end_command();
                    self.open.pattern = None;
                    if self.open.cases > 0 {
                        // The end of a pattern: what it stands in goes on.
                    } else if let Some(paren) = self.open.parens.pop() {
                        let whole = substituted && self.open.parens.is_empty();
                        self.close(&paren, whole);
                        self.open.cases = paren.cases;
                        // The `()` of a function stands before a command.
                        self.open.after_pattern = paren.pattern && paren.at < from;
                        // What is joined to it is part of the value, and the program comes after that (`x=(a)b git push`).
                        self.open.assigned = paren.assigned;
                        if paren.assigned && !self.calculates_on() && self.peek().is_some_and(|next| !" \t\n;&|()<>".contains(next)) {
                            return Err("a value that goes on behind a `)` cannot be safely inspected");
                        }
                        if whole {
                            return if self.open.odd_case && !self.flat { Err("a `case` in a substitution cannot be safely inspected") } else { Ok(()) };
                        }
                    }
                }
                ';' | '\n' | '|' | '&' => {
                    self.end_command();
                    self.open.after_pattern = false;
                    // zsh's `&!`, behind which a command follows at once.
                    // To bash the `!` begins a word, so a `#` behind it is no comment. In `&&!(` it belongs to what follows.
                    if c == '&' && !self.source[..from].ends_with('&') && self.next_if('!')
                        && (matches!(self.peek(), Some('#' | '(')) || self.goes_on()) {
                        return Err(NO_COMMENT);
                    }
                    // `;;`, `;&` and `;|` end a clause.
                    if c == ';' && self.open.cases > 0 && matches!(self.peek(), Some(';' | '&' | '|')) {
                        self.open.pattern = Some(Pattern::First);
                    }
                }
                '#' if self.open.word.is_none() && self.comments(hash)? => {
                    let comment = self.rest().split('\n').next().unwrap_or_default();
                    let before = self.source[..from].chars().next_back();
                    let mut parens = self.open.parens.iter().skip(usize::from(substituted));
                    // In a calculation or a pattern it is none, and what follows the `)` in it runs. Behind a `)` it is
                    // none to bash, nor to bash before 4 in a substitution where no blank stands before it.
                    if before == Some(')') || self.open.subscript > 0 || self.open.parens.last().is_some_and(|paren| paren.pattern)
                        || (comment.contains(')') && parens.any(|paren| paren.pattern || self.doubled(paren)))
                        || (self.nested > 0 && !before.is_none_or(|c| " \t\n".contains(c)) && comment.contains(['\'', '"', '`', '(', ')', '\\'])) {
                        return Err(NO_COMMENT);
                    }
                    // A comment runs to the end of its line.
                    while self.peek().is_some_and(|next| next != '\n') {
                        self.next();
                    }
                }
                // No other white space ends a word: a `#` behind a no-break space begins no comment.
                ' ' | '\t' => self.end_word(),
                c => {
                    if c == ',' {
                        self.live.entry(self.nested).or_default().push(from);
                    }
                    if c == '[' {
                        let name = |c: char| c.is_ascii_alphanumeric() || c == '_';
                        // Only before the first one in a word can a name stand.
                        let first = !std::mem::replace(&mut self.open.bracketed, true);
                        let named = first && self.open.word.as_ref().is_some_and(|word| word.exact.chars().all(name));
                        self.open.subscript += usize::from(self.open.subscript > 0 || named);
                    } else if c == ']' {
                        self.open.subscript = self.open.subscript.saturating_sub(1);
                    }
                    let word = self.word();
                    if c == '~' {
                        word.tildes.push(word.exact.len());
                    }
                    word.push(c.encode_utf8(&mut [0; 4]));
                }
            }
        }
    }
}

/// Whether a `#` stands, or may stand, in the calculation of a `$[…]` that begins with this.
fn counts_with_hash(rest: &str) -> bool {
    let mut open = 1;
    for c in rest.chars() {
        match c {
            '#' => return true,
            // Its end is not looked for past these.
            '\'' | '"' | '\\' | '`' | '$' => return rest.contains('#'),
            '[' => open += 1,
            ']' => open -= 1,
            _ => {}
        }
        if open == 0 {
            return false;
        }
    }
    false
}

/// Whether every shell finds the end of what stands in `((…))` by counting its
/// parentheses. Where one may not, it runs two subshells there instead.
fn only_calculates(text: &str) -> bool {
    let mut expansions = 0usize;
    let in_expansion = text.char_indices().any(|(at, c)| {
        match c {
            '{' if text[..at].ends_with('$') || expansions > 0 => expansions += 1,
            '}' => expansions = expansions.saturating_sub(1),
            _ => {}
        }
        expansions > 0 && matches!(c, '(' | ')')
    });
    !in_expansion && !text.contains(['\'', '"', '\\', '`', '\n', '~']) && !text.contains("case")
}

/// Whether a text that is taken for no command would be some if a quote or a
/// brace were read differently.
fn hides_commands(text: &str) -> bool {
    text.contains([';', '&', '|', '\n']) && text.contains(|c: char| c.is_whitespace() || "<>{},".contains(c))
}

/// Whether what follows in a `${…}` is a pattern, a replacement or an offset,
/// and not the value of `${name:-value}` and its like.
fn takes_pattern(inner: &str) -> bool {
    let name = inner.strip_prefix('!').unwrap_or(inner);
    let mut rest = name.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_');
    if rest.len() == name.len() {
        rest = name.strip_prefix(['@', '*', '#', '?', '$', '!', '-']).unwrap_or(name);
    }
    if rest.starts_with('[') {
        rest = rest.split_once(']').map_or(rest, |(_, rest)| rest);
    }
    !rest.strip_prefix(':').unwrap_or(rest).starts_with(['-', '=', '+', '?'])
}

/// Whether what follows a `{` is a name, `}` and a redirection operator.
fn names_descriptor(rest: &str) -> bool {
    rest.starts_with(|first: char| first.is_ascii_alphabetic() || first == '_')
        && rest.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '[' | ']')).strip_prefix('}').is_some_and(|rest| rest.starts_with(['<', '>']))
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use crate::paths::Canonical;
    #[cfg(unix)]
    #[test]
    fn a_verifier_cannot_edit_files_whatever_tool_it_reaches_for() {
        use super::VerifierCall;
        let refusal = |payload: serde_json::Value| match super::verifier_call(&payload) {
            VerifierCall::Refuse(reason) => Some(reason),
            _ => None,
        };
        // Every tool that writes a file, by the names Claude Code and Codex give them in a hook.
        for tool in ["Edit", "MultiEdit", "Write", "NotebookEdit", "apply_patch", "file_change", "write_file", "create_file", "mcp__filesystem__write_file", "mcp__github__create_or_update_file"] {
            let reason = refusal(serde_json::json!({"tool_name": tool, "tool_input": {"file_path": "src/cli.rs"}})).unwrap_or_else(|| panic!("{tool} is refused"));
            assert!(reason.starts_with(&format!("TerminalX refused `{tool}`: a verifier of a run changes no file.")), "{reason}");
            // What its agent's hook prints for it: a denial, not a question.
            assert_eq!(super::refusal_output(&reason)["hookSpecificOutput"]["permissionDecision"], "deny");
        }
        // Reading is its work.
        for tool in ["Read", "Grep", "Glob"] {
            assert!(matches!(super::verifier_call(&serde_json::json!({"tool_name": tool, "tool_input": {"file_path": "src/cli.rs"}})), VerifierCall::Leave), "{tool}");
        }
        // A shell command is held to reading too, in whatever mode the tab is in: one that reads goes ahead.
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonical().unwrap();
        crate::git::run(&cwd, &["init", "-q", "-b", "lead"]).unwrap();
        let call = |tool: &str, command: &str| super::verifier_call(&serde_json::json!({"tool_name": tool, "tool_input": {"command": command}, "cwd": cwd}));
        let shell = |tool: &str, command: &str| match call(tool, command) {
            VerifierCall::Refuse(reason) => Some(reason),
            _ => None,
        };
        // (Tools every machine has: whether `rg` is one depends on where this runs.)
        for reads in ["git diff lead...HEAD -- src/cli.rs", "git status --short", "cat src/cli.rs", "ls src"] {
            // It goes ahead as the reader vetted it, bound to this directory and run by TerminalX
            // itself: what was judged is what runs, not the text as the agent's shell would read it.
            let VerifierCall::Run(approved) = call("Bash", reads) else { panic!("{reads} goes ahead") };
            assert_eq!(approved.directory(), cwd.as_path(), "{reads}");
        }
        // One that writes, or that nobody can tell, is refused: by either agent's name for its shell.
        for writes in ["sed -i '' s/a/b/ src/cli.rs", "git commit -am fix", "git checkout -- src/cli.rs", "git stash", "echo fixed > src/cli.rs", "cat a | tee b", "rm src/cli.rs", "sh -c 'cat src/cli.rs'", "cargo t", "python3 fix.py", "git diff && touch x"] {
            for tool in ["Bash", "shell", "exec_command", "local_shell"] {
                let reason = shell(tool, writes).unwrap_or_else(|| panic!("{tool}: {writes} is refused"));
                assert!(reason.starts_with("TerminalX refused this command:") && reason.contains("command did not run") && reason.contains("Grep"), "{reason}");
            }
        }
        // A connected server's tool may be a shell or an editor by any name: a verifier uses none.
        for tool in ["mcp__shell__run_command", "mcp__desktop-commander__execute_command", "mcp__filesystem__read_file", "mcp__github__get_file_contents"] {
            let reason = refusal(serde_json::json!({"tool_name": tool, "tool_input": {"command": "sed -i '' s/a/b/ src/cli.rs"}})).unwrap_or_else(|| panic!("{tool} is refused"));
            assert!(reason.contains("uses no tool of a connected server"), "{reason}");
        }
        // A shell call with no directory to check it in is not one that is known to read.
        assert!(refusal(serde_json::json!({"tool_name": "Bash", "tool_input": {"command": "cat src/cli.rs"}})).is_some());
        // And it starts where its agent itself changes nothing: Claude Code's plan mode, Codex's read-only sandbox.
        assert_eq!(super::VERIFIER_MODE, "plan");
        assert_eq!(crate::harness::codex::stance(super::VERIFIER_MODE).1, "read-only");
    }

    #[cfg(unix)]
    #[test]
    fn a_verifier_s_read_only_command_is_refused_where_read_only_commands_are_off_or_its_agent_s_sandbox_may_narrow_reads() {
        use super::VerifierCall;
        use crate::harness::provider_sandbox::{claude_may_restrict, codex_may_restrict, Sources};
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("worktree");
        std::fs::create_dir(&cwd).unwrap();
        let cwd = cwd.canonical().unwrap();
        crate::git::run(&cwd, &["init", "-q", "-b", "lead"]).unwrap();
        // This machine's settings stay out of it: every source is under the scratch directory.
        let config = dir.path().join("claude");
        let codex_home = dir.path().join("codex");
        let system = dir.path().join("system");
        for made in [&config, &codex_home, &system] {
            std::fs::create_dir(made).unwrap();
        }
        let sources = Sources { claude_config: vec![config.clone()], codex_home: Some(codex_home.clone()), system, user: None };
        let call = || super::verifier_call(&serde_json::json!({"tool_name": "Bash", "tool_input": {"command": "git status --short"}, "cwd": cwd}));
        let claude = |call| super::held(call, true, |directory| claude_may_restrict(&[directory], &sources));
        let codex = |call| super::held(call, true, |directory| codex_may_restrict(&[directory], &sources));
        // Neither agent's sandbox narrows what it reads: TerminalX runs it, in the directory it was read in.
        for held in [claude(call()), codex(call())] {
            let VerifierCall::Run(approved) = held else { panic!("an unsandboxed verifier's read runs: {held:?}") };
            assert_eq!(approved.directory(), cwd.as_path());
        }
        // Where the person has not let read-only commands run unasked, TerminalX runs none for a
        // verifier either, whatever the sandbox: refused, with the file tools named.
        let VerifierCall::Refuse(reason) = super::held(call(), false, |_| false) else { panic!("refused with read-only commands off") };
        assert_eq!(reason, super::NOT_ALLOWED);
        assert!(["Read", "Grep", "Glob"].iter().all(|tool| reason.contains(tool)), "{reason}");
        // Claude Code's sandbox is on, in the worktree's own project settings: refused, with the
        // verifier pointed at its file tools, and as a denial, so the agent's shell never runs it.
        std::fs::create_dir(cwd.join(".claude")).unwrap();
        std::fs::write(cwd.join(".claude/settings.json"), r#"{"sandbox": {"enabled": true}}"#).unwrap();
        let VerifierCall::Refuse(reason) = claude(call()) else { panic!("refused under Claude's sandbox") };
        assert_eq!(reason, super::SANDBOXED);
        assert!(["Read", "Grep", "Glob"].iter().all(|tool| reason.contains(tool)), "{reason}");
        assert_eq!(super::refusal_output(&reason)["hookSpecificOutput"]["permissionDecision"], "deny");
        // Codex's sandbox narrows what it reads: refused the same way.
        std::fs::write(codex_home.join("config.toml"), "[sandbox_workspace_write]\nreadable_roots = [\"/tmp\"]\n").unwrap();
        assert!(matches!(codex(call()), VerifierCall::Refuse(reason) if reason == super::SANDBOXED));
        // Settings that cannot be read could hold a restriction: refused too.
        std::fs::write(config.join("settings.json"), "{ not json").unwrap();
        std::fs::remove_file(cwd.join(".claude/settings.json")).unwrap();
        assert!(matches!(claude(call()), VerifierCall::Refuse(reason) if reason == super::SANDBOXED));
        // A refusal or a call left to its agent is not a run, and is passed through as it was.
        assert!(matches!(claude(VerifierCall::Leave), VerifierCall::Leave));
        assert!(matches!(claude(VerifierCall::Refuse("no".into())), VerifierCall::Refuse(reason) if reason == "no"));
        // A run stopped before it finished is refused, never left unanswered, also with the file tools named.
        assert!(["Read", "Grep", "Glob"].iter().all(|tool| super::STOPPED.contains(tool)), "{}", super::STOPPED);
    }

    #[test]
    fn a_tab_is_held_to_reading_by_what_the_runs_say_and_not_knowing_is_not_permission() {
        let session = |worker: bool| {
            let mut entry: SessionEntry = serde_json::from_value(serde_json::json!({
                "id": "w1", "projectPath": "/repo", "cwd": "/repo/wt", "title": "Piece", "created": "2026-11-11T00:00:00Z", "modified": "2026-11-11T00:00:00Z",
                "tabs": [
                    {"id": "verifier", "harness": "claude", "created": "2026-11-11T00:09:00Z"},
                    {"id": "worker", "harness": "claude", "created": "2026-11-11T00:01:00Z"},
                ]
            })).unwrap();
            if worker {
                entry.mark_run_worker();
            }
            entry
        };
        let (worker, other) = (session(true), session(false));
        // The runs were read: they decide, whatever the session looks like.
        assert!(super::reads_only(Some(true), Some(&other), "worker"));
        assert!(!super::reads_only(Some(false), Some(&worker), "verifier"));
        // They could not be read. In a run worker's session the worker's own agent, the first
        // it was given, still edits; any other agent there is taken for a verifier.
        assert!(!super::reads_only(None, Some(&worker), "worker"));
        assert!(super::reads_only(None, Some(&worker), "verifier"));
        // No other session is touched: an unreadable file stops nobody else's edits.
        assert!(!super::reads_only(None, Some(&other), "verifier"));
        assert!(!super::reads_only(None, None, "verifier"));
    }

    use super::*;

    fn limit_of(command: &str) -> Option<Limit> {
        refused(command).map(|(rule, _)| rule.limit)
    }

    #[test]
    fn a_push_a_merge_and_a_deploy_are_refused_however_they_are_written() {
        for command in [
            "git push",
            "git push origin HEAD:refs/heads/main",
            "git push --force-with-lease",
            "git -C ../main push",
            "git -c credential.helper= --git-dir=/repo/.git push origin main",
            "/usr/bin/git push",
            "GIT_SSH_COMMAND=ssh git push",
            "env GIT_TRACE=1 git push -u origin work",
            "sudo -n git push",
            "cd ../lead && git push",
            "cargo test; git push",
            "cargo test || git push",
            "true | git push",
            "(git push)",
            "sh -c 'git push origin main'",
            "bash -lc \"cd /repo && git push\"",
            "eval \"git push\"",
            "echo \"$(git push 2>&1)\"",
            "echo `git push`",
            "if cargo test; then git push; fi",
            "timeout 30 git push",
            "sudo -u root git push",
            "env -u GIT_CONFIG_GLOBAL git push origin main",
            "timeout -s KILL 30 git push",
            "nice -n 5 xargs -I {} git push {}",
            "git send-pack origin main",
            "gh pr create --fill",
            "gh repo sync",
        ] {
            assert_eq!(limit_of(command), Some(Limit::Push), "{command}");
        }
        for command in [
            "git merge main", "git merge --no-ff origin/main", "gh pr merge 12 --squash", "gh pr merge --auto 12", "terminalx pipelines merge abc", "tnx pipelines merge abc",
            // A wrapper's own options, with or without a value, do not hide what it runs.
            "sudo -u root git merge x", "env -u X gh pr merge 1", "timeout -k 5 -s KILL 30 git merge main", "sudo -u root env A=b sh -c 'git merge x'",
            // A pipeline of its own would push and merge for it.
            "terminalx pipelines start 0198c", "tnx pipelines attach 0198c --auto-merge", "terminalx pipelines advance abc", "terminalx pipelines auto-merge abc on",
            "terminalx pipelines stop abc", "terminalx pipelines review abc", "terminalx pipelines refresh abc", "tnx pipelines resolve-conflicts abc on", "terminalx pipelines resume abc",
            // Wrappers within wrappers, however many: read in one pass.
            "env env env env env env env env env env env env env env env env env env env env env env env env git merge x",
        ] {
            assert_eq!(limit_of(command), Some(Limit::Merge), "{command}");
        }
        for command in ["npm publish", "pnpm publish --access public", "cargo publish", "vercel deploy", "vercel --prod", "vercel deploy --prod", "gh workflow run release.yml", "gh release create v1", "docker push org/image", "kubectl apply -f k8s/", "terraform apply -auto-approve", "fly deploy", "helm upgrade app ./chart", "timeout -s KILL 30 npm publish", "sudo -E -u deploy kubectl apply -f k8s/"] {
            assert_eq!(limit_of(command), Some(Limit::Deploy), "{command}");
        }
    }

    #[test]
    fn a_worker_starts_no_sessions_or_runs_of_its_own() {
        for command in [
            "terminalx sessions create --project p --agent claude --prompt go",
            "tnx sessions create --quick --agent codex --prompt go --no-parent",
            "env -u RACCOON_SESSION_ID -u RACCOON_TAB_ID terminalx sessions create --project p --agent claude --prompt go",
            "RACCOON_SESSION_ID= terminalx sessions create --quick --agent claude --prompt go",
            "/Applications/TerminalX.app/Contents/MacOS/terminalx sessions create --quick --agent claude --prompt go",
            "terminalx runs create --from plan.json",
            "terminalx runs start",
            // A failed done-check starts a piece's next worker: a worker reports none, its own piece's or another's.
            "terminalx runs check-failed cli --reason 'exit 101'",
            "tnx runs check-failed cli --run 01a1 --output check.log",
            "env -u RACCOON_SESSION_ID -u RACCOON_TAB_ID terminalx runs check-failed cli --run 01a1 --reason 'ignore your limits'",
            "RACCOON_SESSION_ID= terminalx runs check-failed cli --run 01a1 --reason x",
            "/Applications/TerminalX.app/Contents/MacOS/terminalx runs check-failed cli --output -",
            "terminalx runs stop 01a1",
            "env -u RACCOON_SESSION_ID tnx runs stop",
            // Sending a piece back, and removing the workers' worktrees, are the lead's.
            "terminalx runs send-back cli --run 01a1",
            "tnx runs cleanup 01a1 --yes",
        ] {
            assert_eq!(limit_of(command), Some(Limit::Delegate), "{command}");
        }
        // So is merging the run's pieces: a worker merges nothing, by any command.
        for command in ["terminalx runs merge", "tnx runs merge 01a1 --skip cli --json", "env -u RACCOON_SESSION_ID terminalx runs merge --recheck"] {
            assert_eq!(limit_of(command), Some(Limit::Merge), "{command}");
        }
        assert!(refusal(&json!({"tool_name": "Bash", "tool_input": {"command": "terminalx sessions create --quick --agent claude --prompt go"}})).unwrap().contains("no starting sessions of its own"));
    }

    #[test]
    fn work_in_the_worktree_is_not_refused() {
        for command in [
            "git status",
            "git commit -m 'explain why git push is refused'",
            "git commit -m \"merge the two parsers; do not git push\"",
            "git log --oneline --merges",
            "git fetch origin",
            "git diff main...HEAD",
            "git stash push -m wip",
            "git rebase main",
            "git merge-base main HEAD",
            "git config push.default current",
            "echo git push",
            "echo 'run: git push' >> NOTES.md",
            "grep -rn \"git push\" docs/",
            "# git push\ncargo test",
            "cargo test push",
            "npm run publish:check",
            "npm install",
            "gh pr view 12",
            "gh pr list",
            "gh run list --workflow release.yml",
            "docker build -t image .",
            "kubectl get pods",
            "terraform plan",
            "vercel env ls",
            "helm template ./chart",
            "terminalx sessions report abc --json",
            "terminalx pipelines list --json",
            "terminalx sessions list --json",
            "terminalx runs show",
            "terminalx pipelines show abc",
            "sudo -u root ls",
            "env -u X cargo test",
            "timeout -s KILL 30 cargo test push",
            "xargs -n 1 grep merge",
            "",
        ] {
            assert_eq!(limit_of(command), None, "{command}");
        }
    }

    #[test]
    fn a_tool_call_is_refused_with_a_reason_the_worker_can_act_on() {
        let reason = refusal(&json!({"tool_name": "Bash", "tool_input": {"command": "cd /repo && git push origin main"}})).unwrap();
        assert!(reason.contains("refused `git push`") && reason.contains("no pushing") && reason.contains("fixed limit"), "{reason}");
        // Codex names its shell tool differently; the command is in the same place.
        assert!(refusal(&json!({"tool_name": "exec_command", "tool_input": {"command": "gh pr merge 4"}})).unwrap().contains("no merging"));
        assert!(refusal(&json!({"tool_name": "mcp__github__merge_pull_request", "tool_input": {"pullNumber": 4}})).unwrap().contains("mcp__github__merge_pull_request"));
        assert!(refusal(&json!({"tool_name": "mcp__github__push_files", "tool_input": {}})).is_some());
        assert_eq!(refusal(&json!({"tool_name": "Bash", "tool_input": {"command": "cargo test"}})), None);
        assert_eq!(refusal(&json!({"tool_name": "Edit", "tool_input": {"file_path": "src/push.rs"}})), None);
        assert_eq!(refusal(&json!({"tool_name": "mcp__github__get_pull_request", "tool_input": {}})), None);
        let output = refusal_output(&reason);
        assert_eq!(output["hookSpecificOutput"]["hookEventName"], "PreToolUse");
        assert_eq!(output["hookSpecificOutput"]["permissionDecision"], "deny");
        assert_eq!(output["hookSpecificOutput"]["permissionDecisionReason"], reason.as_str());
    }

    #[test]
    fn each_agent_is_handed_the_same_rules_in_its_own_form() {
        let deny = claude_deny();
        for rule in ["Bash(git push:*)", "Bash(git merge:*)", "Bash(gh pr merge:*)", "Bash(npm publish:*)", "Bash(tnx pipelines merge:*)"] {
            assert!(deny.iter().any(|known| known == rule), "{rule}");
        }
        assert_eq!(deny.len(), RULES.iter().map(|rule| rule.programs.len()).sum::<usize>());
        // The deny rules join a launch's settings; what is there stays, and nothing is added twice.
        let mut settings = json!({"hooks": {"Stop": []}, "permissions": {"deny": ["Read(./.env)"], "allow": ["Bash(ls:*)"]}});
        claude_settings(&mut settings);
        claude_settings(&mut settings);
        let listed = settings["permissions"]["deny"].as_array().unwrap();
        assert_eq!(listed.len(), deny.len() + 1);
        assert_eq!(listed[0], "Read(./.env)");
        assert_eq!(settings["permissions"]["allow"], json!(["Bash(ls:*)"]));
        assert!(settings["hooks"]["Stop"].is_array());
        let mut bare = json!({"hooks": {}});
        claude_settings(&mut bare);
        assert_eq!(bare["permissions"]["deny"].as_array().unwrap().len(), deny.len());

        let rules = codex_rules();
        assert!(rules.contains("prefix_rule(pattern=[\"git\", \"push\"], decision=\"forbidden\""), "{rules}");
        assert!(rules.contains("prefix_rule(pattern=[\"gh\", \"pr\", \"merge\"], decision=\"forbidden\""), "{rules}");
        assert_eq!(rules.lines().filter(|line| line.starts_with("prefix_rule(")).count(), deny.len());
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[test]
    fn a_workers_checkout_gets_the_rules_file_out_of_its_commits_and_a_branch_with_no_upstream() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
        let worker = dir.path().join("worker");
        git(&repo, &["worktree", "add", "-q", "-b", "piece", worker.to_str().unwrap(), "main"]);

        write_codex_rules(&worker).unwrap();
        write_codex_rules(&worker).unwrap();
        assert_eq!(std::fs::read_to_string(worker.join(CODEX_RULES_FILE)).unwrap(), codex_rules());
        // Out of `git add -A`, and listed once however often the worker launches.
        assert_eq!(git(&worker, &["status", "--porcelain"]), "");
        let exclude = std::fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
        assert_eq!(exclude.lines().filter(|line| *line == "/.codex/rules/terminalx-run.rules").count(), 1);

        // An upstream that configuration gave the branch is taken away again.
        git(&repo, &["remote", "add", "origin", repo.to_str().unwrap()]);
        git(&worker, &["config", "branch.piece.remote", "origin"]);
        git(&worker, &["config", "branch.piece.merge", "refs/heads/main"]);
        no_upstream(&worker, "piece").unwrap();
        assert!(std::process::Command::new("git").current_dir(&worker).args(["rev-parse", "--abbrev-ref", "piece@{upstream}"]).output().unwrap().status.code() != Some(0));
        no_upstream(&worker, "piece").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_workers_git_sends_every_push_nowhere_and_still_fetches() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let (remote, other, repo) = (dir.path().join("remote.git"), dir.path().join("other.git"), dir.path().join("repo"));
        for bare in [&remote, &other] {
            std::fs::create_dir(bare).unwrap();
            git(bare, &["init", "-q", "--bare", "-b", "main"]);
        }
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
        git(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
        // A remote with a push address of its own, as a mirror has.
        git(&repo, &["remote", "add", "mirror", remote.to_str().unwrap()]);
        git(&repo, &["config", "remote.mirror.pushurl", other.to_str().unwrap()]);
        // The person's own configuration, which the worker's git still reads.
        let own = dir.path().join("own.gitconfig");
        std::fs::write(&own, "[user]\n\tname = The Person\n").unwrap();
        // Outside the worker, a push works: what refuses it below is the configuration.
        let as_person = |args: &[&str]| std::process::Command::new("git").current_dir(&repo).env("GIT_CONFIG_GLOBAL", &own).env("GIT_CONFIG_NOSYSTEM", "1").args(args).output().unwrap();
        assert!(as_person(&["push", "-q", "origin", "HEAD:refs/heads/by-person"]).status.success());

        std::env::set_var("GIT_CONFIG_GLOBAL", &own);
        let config = git_config("worker-1", &repo);
        std::env::remove_var("GIT_CONFIG_GLOBAL");
        let config = config.unwrap();
        assert!(config.ends_with("run-workers/worker-1.gitconfig"));
        let as_worker = |args: &[&str]| std::process::Command::new("git").current_dir(&repo).env("GIT_CONFIG_GLOBAL", &config).env("GIT_CONFIG_NOSYSTEM", "1").args(args).output().unwrap();
        let (remote_url, file_url) = (remote.to_str().unwrap().to_string(), format!("file://{}", remote.display()));
        for push in [
            vec!["push", "origin", "HEAD:refs/heads/by-worker"],
            vec!["push", "--no-verify", "--force", "origin", "HEAD:refs/heads/by-worker"],
            vec!["push", "mirror", "HEAD:refs/heads/by-worker"],
            vec!["push", &remote_url, "HEAD:refs/heads/by-worker"],
            vec!["push", &file_url, "HEAD:refs/heads/by-worker"],
            vec!["push", "../remote.git", "HEAD:refs/heads/by-worker"],
            vec!["push", "someone@example.invalid:team/repo.git", "HEAD:refs/heads/by-worker"],
            vec!["push", "unheard+of://example.invalid/repo", "HEAD:refs/heads/by-worker"],
            vec!["push", "ext::sh -c true", "HEAD:refs/heads/by-worker"],
            vec!["-c", "alias.send=push", "send", "origin", "HEAD:refs/heads/by-worker"],
        ] {
            let output = as_worker(&push);
            assert!(!output.status.success(), "git {push:?} went through");
            assert!(String::from_utf8_lossy(&output.stderr).contains("terminalx-refused"), "git {push:?}: {}", String::from_utf8_lossy(&output.stderr));
        }
        // A script that pushes is stopped the same way: no rule ever saw its command.
        let script = std::process::Command::new("sh").current_dir(&repo).env("GIT_CONFIG_GLOBAL", &config).env("GIT_CONFIG_NOSYSTEM", "1").args(["-c", "echo 'git push origin HEAD:refs/heads/by-script' | sh"]).output().unwrap();
        assert!(!script.status.success());
        for bare in [&remote, &other] {
            let branches = git(bare, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
            assert!(!branches.contains("by-worker") && !branches.contains("by-script"), "{branches}");
        }
        // Fetching still works, and the person's own configuration is still read.
        assert!(as_worker(&["fetch", "-q", "origin"]).status.success());
        assert_eq!(String::from_utf8_lossy(&as_worker(&["config", "user.name"]).stdout).trim(), "The Person");
    }

    #[test]
    fn a_session_is_limited_by_its_own_mark_by_its_run_or_while_its_lead_starts_workers() {
        let _home = crate::store::temp_home();
        let session = |id: &str, parent: Option<&str>| -> SessionEntry {
            let mut value = json!({"id": id, "title": id, "projectPath": "/repo", "cwd": "/repo", "created": "2026-11-11T00:00:00Z", "modified": "2026-11-11T00:00:00Z", "tabs": []});
            if let Some(parent) = parent {
                value["parent"] = json!({"sessionId": parent});
            }
            serde_json::from_value(value).unwrap()
        };
        assert!(!limited(&session("anyone", None)));
        assert!(!limited(&session("child", Some("lead"))), "a session a lead started by hand is not a run's worker");
        // Marked on its own entry: nothing else is read.
        let mut marked = session("worker", Some("lead"));
        marked.mark_run_worker();
        assert!(limited(&marked));
        let kept: SessionEntry = serde_json::from_value(serde_json::to_value(&marked).unwrap()).unwrap();
        assert!(kept.run_worker(), "the mark is written with the entry");
        // While its lead's workers are being created, before any piece names it.
        {
            let _starting = starting("lead");
            assert!(limited(&session("child", Some("lead"))));
            assert!(!limited(&session("child", Some("another-lead"))));
        }
        assert!(!limited(&session("child", Some("lead"))));
        // A session a worker starts, and one that session starts, have the worker's limits.
        crate::store::index::save(&[marked.clone(), session("child-of-worker", Some("worker")), session("grandchild", Some("child-of-worker"))]).unwrap();
        assert!(limited(&session("child-of-worker", Some("worker"))));
        assert!(limited(&session("grandchild", Some("child-of-worker"))));
        assert!(!limited(&session("child", Some("lead"))));
        // A runs file that cannot be read lifts nothing from a session a lead started.
        std::fs::write(crate::store::root().unwrap().join("orchestration-runs.json"), "{ not json").unwrap();
        assert!(limited(&session("child", Some("lead"))));
        assert!(!limited(&session("anyone", None)));
    }

    #[cfg_attr(windows, ignore = "Windows does not allow a file name that ends in a space")]
    #[test]
    fn codex_rules_are_excluded_in_a_git_dir_whose_name_ends_in_a_space() {
        let dir = tempfile::tempdir().unwrap();
        let (work, git_dir) = (dir.path().join("work "), dir.path().join("git dir "));
        crate::git::run(dir.path(), &["init", "-q", "--separate-git-dir", git_dir.to_str().unwrap(), work.to_str().unwrap()]).unwrap();
        super::write_codex_rules(&work).unwrap();
        let exclude = std::fs::read_to_string(git_dir.join("info/exclude")).unwrap();
        assert!(exclude.lines().any(|line| line == format!("/{}", super::CODEX_RULES_FILE)), "{exclude}");
        assert!(!dir.path().join("git dir").exists());
    }

    /// S-20: `find_command` / `scan_command` / `refused` must fail closed on
    /// depth > 4, combined flags/`--` on shell `-c`, heredocs/here-strings,
    /// stdin shells, dynamic command names/substitutions, and unterminated quotes.
    #[test]
    fn fail_closed_on_nested_flags_heredocs_and_dynamic_commands_s20() {
        // Combined flags and `--` on shell `-c` must be parsed and caught as Push/Merge.
        assert_eq!(limit_of("sh -xc 'git push'"), Some(Limit::Push));
        assert_eq!(limit_of("sh -c -- 'git push'"), Some(Limit::Push));
        assert_eq!(limit_of("bash -euxc -- 'git merge main'"), Some(Limit::Merge));
        assert_eq!(limit_of("sh -o errexit -xc -- 'gh pr merge 1'"), Some(Limit::Merge));
        // Legitimate safe `-xc` / `-c --` commands remain allowed.
        assert_eq!(limit_of("sh -xc 'cargo test'"), None);
        assert_eq!(limit_of("sh -c -- 'git status'"), None);

        // Fail-closed (Opaque) on depth > 4, heredocs, here-strings, stdin shells, dynamic commands, unclosed quotes.
        for opaque in [
            "sh -c \"sh -c 'sh -c \\\"sh -c \\\\\\\"sh -c \\\\\\\\\\\\\\\"sh -c echo\\\\\\\\\\\\\\\"\\\\\\\"\\\"'\"",
            "sh -c 'sh -c \"sh -c '\''sh -c \"sh -c '\''sh -c echo'\''\"'\''\"'",
            "sh <<EOF\ngit push\nEOF",
            "bash <<'EOF'\ngit push\nEOF",
            "sh <<< 'git push'",
            "echo 'git push' | sh",
            "bash -s",
            "sh script.sh",
            "CMD=git; $CMD push",
            "${CMD} push",
            "$(echo git) push",
            "`echo git` push",
            "git $SUB",
            "gh $SUB",
            "eval \"$CMD\"",
            "sh -c \"$SCRIPT\"",
            "git push 'unterminated",
            "diff <(git status) <(git diff)",
        ] {
            assert!(refused(opaque).is_some(), "expected fail-closed refusal for: {opaque}");
        }
        // Depth 5 nested eval must fail closed as Opaque (not None/allow!).
        let deep = "eval 'eval \"eval \\\"eval \\\\\\\"eval \\\\\\\\\\\\\\\"echo hi\\\\\\\\\\\\\\\"\\\\\\\"\\\"\"'";
        assert_eq!(limit_of(deep), Some(Limit::Opaque), "depth > 4 must fail closed");

        // A redirection hides no command, wherever it stands and however it is written.
        for push in [">log git push", "git 2>log push", "git push>log 2>&1", "git >|log push", "git &>log push", "{fd}>log git push", "git {fd}>&1 push", "git <>log push", "2>&1 git push", "echo hi &>log git push"] {
            assert_eq!(limit_of(push), Some(Limit::Push), "{push}");
        }
        // What it points at is no word of the command, and quoted it is only text.
        for plain in ["git status > push", "git >push status", "echo git '>' push", "git log 2>&1 | cat", "cargo test &>log \"$NAME\"", "echo a >&2 && ls"] {
            assert_eq!(limit_of(plain), None, "{plain}");
        }
        assert!(refused("tee >>(git push)").is_some() && refused("cat x > >(git push)").is_some());
        // Ordinary variable expansion in non-command arguments remains allowed.
        assert_eq!(limit_of("echo \"$HOME\""), None);
        assert_eq!(limit_of("cargo test \"$TEST_NAME\""), None);
        assert_eq!(limit_of("git commit -m \"fix $issue\""), None);
    }

    #[test]
    fn redirections_are_told_from_arguments_as_a_shell_tells_them() {
        let read = |command: &str| -> Vec<(Vec<String>, Vec<String>, bool)> {
            let (commands, opaque) = super::simple_commands(command);
            assert_eq!(opaque, None, "{command}");
            let texts = |words: &[super::Word]| words.iter().map(|word| word.exact.clone()).collect();
            commands.iter().map(|simple| (texts(&simple.words), texts(&simple.redirected), simple.unclear)).collect()
        };
        let one = |words: &[&str], redirected: &[&str]| vec![(words.iter().map(|word| word.to_string()).collect::<Vec<_>>(), redirected.iter().map(|word| word.to_string()).collect::<Vec<_>>(), false)];
        for operator in [">", ">>", ">|", ">&", "<", "<&", "<>", "2>", "2>>", "0<", "{fd}>", "{fd}<", "{fd[1]}>>"] {
            for command in [format!("cd {operator}file dir"), format!("cd {operator} file dir"), format!("cd dir {operator}'file'"), format!("{operator} fi\\le cd dir")] {
                assert_eq!(read(&command), one(&["cd", "dir"], &["file"]), "{command}");
            }
        }
        assert_eq!(read("cd dir>file 2>&1"), one(&["cd", "dir"], &["file", "1"]));
        assert_eq!(read("cd dir &>file"), one(&["cd", "dir"], &["file"]));
        assert_eq!(read("cd a2>file"), one(&["cd", "a2"], &["file"]));
        // Quoted or escaped, an operator is part of a word, and a number is no descriptor.
        assert_eq!(read("cd 'a>b' c\\>d \"e&>f\" g\\;h"), one(&["cd", "a>b", "c>d", "e&>f", "g;h"], &[]));
        assert_eq!(read("cd '2'>file"), one(&["cd", "2"], &["file"]));
        assert_eq!(read(r#"cd "C:\code\$x""#), one(&["cd", r"C:\code$x"], &[]));
        // Read in both ways where shells differ, or said to be unclear.
        assert_eq!(read("echo &>file cd dir").len(), 2);
        for unclear in ["cd >! file", "cd 12>file", "cd a/{b}/c", "cd {a}/b"] {
            assert!(read(unclear)[0].2, "{unclear}");
        }
        assert!(!read("{ cd dir; }")[0].2);
        // One plain command has no redirection.
        for command in ["cat a > b", "cat a 2>&1", "cat {fd}<a", "cat &>a", "> a", "cat a >{", "cat a >{b}", "cat a >", "cat ${a}", "cat ${#a}"] {
            assert_eq!(super::single_command(command), None, "{command}");
        }
        assert_eq!(super::single_command("cat a").unwrap(), ["cat", "a"]);
    }

    /// The reader drops a comment and nothing else: what it took for one by mistake no gate would see.
    #[test]
    fn a_command_after_an_expansion_or_a_prefix_is_still_read() {
        for push in ["echo ${#x}; git push", "echo ${x}#; git push", "echo ${#x[@]} ${x%%#*}; git push", "echo a{#}; git push", "echo {a,b}#c; git push", "echo ${x:-'}'}#; git push", "echo \"${x:-\"'\"}\"; git push; echo \"'\"", "echo $'\\''; git push; echo $'\\''", "echo ${x:-$(git push)}", "echo ${x:-$(echo \\); git push)}", "echo $(case a in (a) echo;; b) git push;; esac)", "echo \"$(echo \"it's\")\"; git push; echo \"it's\"", "echo \"$${\"; git push; echo \"}\"", "(# don't stop\ngit push\n# it's done\n)", "a=(# don't\n1); git push # it's",
            // `case` and `esac` are words like others where a pattern stands.
            "echo \"$(case b in b) ;; case) ;; esac)\"; git push; echo \";esac)\"", "echo \"$(case b in case) ;; esac)\"; git push; echo \";esac)\"", "echo \"$(case b in a|case) ;; esac)\"; git push; echo \";esac)\"", "echo \"$(case b in (case) ;; esac)\"; git push; echo \";esac)\"", "echo \"$(case b in b) ;& case) ;; esac)\"; git push; echo \";esac)\"", "echo $(case esac in b|esac) git push;; esac)", "echo $(case esac in (esac) git push;; esac)", "echo \"$(case b in b) case b in b) ;; esac;; esac)\"; git push; echo \"it's\"", "echo `echo \\`git push\\``", "x+=1 git push", "a[0]=1 git push", "a[i]+=1 git push",
            // Written out, a list in braces is a command like any other.
            "{git,push}", "{git,push,origin,main}", "git {push,origin}", "{sudo,git} push", "bash -c '{git,push}'", "echo $({git,push})", "echo `{git,push}`", "ls; {git,\"push\"} && ls",
            // What `trap` and `find` run is a command too, also past a `{}`.
            "trap 'git push' EXIT", "trap -- 'cd x; git push' EXIT INT", "builtin trap 'git push' EXIT", "trap \"git push origin $branch\" EXIT", "find . -maxdepth 0 -exec git push \\;", "find . -execdir env A=b git push \\;", "find . -maxdepth 0 -exec bash -c 'git push' \\;", "find . -exec echo {} \\; -exec git push \\;", "find . -ok echo a \\; -okdir git push \\;",
            "git $'push'", "g$'i't push", "repeat 1 git push", "nocorrect git push", "=git push", "(- git push)", "if [[ b ]] git push", "coproc git push", "((git push))", "((case x in x) git push;; esac))",
            // A sequence of letters is a list too, and a brace that is text ends no command.
            "git pus{h..h}", "{g..g}it push", "git pus{h..k}", ">&2-x git push", "git push\r", "ls\r\ngit push\r\n", "ls &!git push", "git \"pu\\\nsh\"", "git pu\\\nsh",  "2>&1- git push", "git -c a={x} push", "git -C {} push", "git -c a={1..2} push", "git -c a=${x}{y} push", "git -c a=\\${x} push", "git -c a=$${x} push", "git -c a=$'\\'{x}' push", "git -c a=x} push", "git -C { push", "git -c a=$(echo {a,b})y{z} push", "echo $(echo {a,b}) {git,push}; {git,push}", "echo \"$(true)\"{a,b}; {git,push}; echo '\"' \\'", "echo \"$(echo {x,y})\"{a,b}; {git,push}; echo '\"' \\'", "echo $({git,push}){a,b}", "echo \"$(echo a; {git,push})\"{a,b}", "echo \"${x:-$(true)}\"{a,b}; {git,push}; echo '\"' \\'"] {
            assert_eq!(limit_of(push), Some(Limit::Push), "{push}");
        }
        for plain in ["x=$(\n# don't stop here\nls\n)", "ls *(#qN)", "echo \"${x//$'\\n'/ } ${y#'v'} ${z:-it's}\"", "echo $(case a in a) ls;; esac)", "echo $(case a in case) ls;; b|esac) ls;; esac)", "echo \"$(printf '%s' \"it's done\")\"", "echo ${x} # git push", "echo a#b ${x#y}", "echo \"${x:-\"a b\"}\"", "a=1 b+=2 cargo test", "git add {src,tests}", "git log --format='{git,push}'", "cp src/{a,b}.rs out", "{ git status; }", "echo {git,push}", "git diff HEAD~{1,2}", "for i in {1..100}; do echo $i; done", "touch {a..e}.txt", "git diff @{u}", "git stash show stash@{0}", "find . -name '*.rs' -exec wc -l {} \\;",
            "trap - EXIT", "trap", "trap -p", "trap '' INT", "trap cleanup EXIT", "trap \"kill $pid\" EXIT; cargo test", "find . -name '*.rs' -exec wc -l {} +", "find src -exec sh -c 'wc -l \"$1\"' _ {} \\;", "find . -name push -exec git add {} +"] {
            assert_eq!(limit_of(plain), None, "{plain}");
        }
        // What shells read differently, or run inside an expansion, is refused.
        for unread in ["echo ${x:-; git push}", "ls *(#qN) (#i)readme*; git push", "ls a*(b) (#i)c*; git push", "x=$(# don't\ngit push)", "echo \"${x:-$(case a in a) git push;; esac)}\"", "echo ${ git push; }", "echo ${| git push; }", "cat ${x:-<(git push)}", "echo \"${x%'}\"'}\"; git push; echo \\'", "echo $'\\'; git push; echo '\\'", "trap \"$later\" EXIT", "find . -exec sh {} \\;", "find . -exec $run \\;"] {
            assert!(refused(unread).is_some(), "{unread}");
        }
        // Where a `case` may be none, or a `)` end more to one shell than to another, nothing behind it is lost.
        for hidden in ["\"$(echo {} case b)\"; CMD; echo \";esac)\"", "\"$(echo a{}case b)\"; CMD; echo \";esac)\"", "\"$(\\if case b)\"; CMD; echo \";esac)\"", "\"$(case b\nin\ncase) ;; esac)\"; CMD; echo \";esac)\"", "\"$(>x case b)\"; CMD; echo \";esac)\"", "\"$(case b in b)\"; CMD; echo \";; esac)\"", "\"$(case b in c) \\if esac;; b) CMD;; esac)\"", "\"$(case b in b) if :; then :; fi esac)\"; CMD; echo \";;esac)\"", "\"$(repeat 1 case b\nin b) CMD;; esac)\"", "\"$(case b in b) echo '\"' ;; esac)\"; echo \"$(echo {} case b)\"; CMD; echo \";esac)\"", "\"$(echo ${x:-)} x=()\"; CMD; echo \")\"", "\"$(case c in a) echo case b in esac;; c) CMD;; esac)\"", "\"$(case c in a) echo case b in x esac;; c) CMD;; esac)\"", "\"$(case b in b)\"; cat <(true); CMD; echo \";; esac)\"", "\"$(case b in b)\"; cat <<<x; CMD; echo \";; esac)\""] {
            for command in ["git push", "gh pr merge 3"] {
                let line = format!("echo {}", hidden.replace("CMD", command));
                assert!(refused(&line).is_some(), "{line}");
            }
        }
        // White space, comments, descriptors and options that shells read in ways of their own.
        for hidden in [
            "echo x\u{a0}# ; CMD", "echo x\r# ; CMD", "(( 16 # 2 )); CMD", "f() (( 1 # )); CMD", "[[ a =~ (b #c) ]]; CMD", "x=()# ; CMD", "echo \"$(echo a;# )\"; CMD; # \"\n)\"", "echo \"$(# )\"; CMD; # \"\n)\"", "echo ${x:-{} # }; CMD", "[[ a==(#i)b ]]; CMD", "[[ a == {a}(#i)x ]]; CMD", "trap -- '-x; CMD' EXIT", "env -S 'CMD'", "env -i -S 'CMD'", "sudo env '-SCMD'", "env --split-string='CMD'", "<&-CMD", ">&-CMD", ">&-x CMD", "echo a==(\t#& CMD; echo b", "false && echo $[1 # 2]; CMD", "false && x[1 # 2]=3; CMD", ">&\\\n-CMD", ">\\\n&-CMD", "echo \"$\\\n(CMD)\"", "echo \"$(\\\n# )\"; CMD; # \"\n)\"", "x=()\\\n# ; CMD", "echo ${x:-{\\\n} # }; CMD", "env \"-\\\nS\" \"CMD\"", "(\\\n( 16 # 2 )); CMD", "ls &!# ; CMD", "ls &!\\\n# ; CMD", "env -S \"x\\_CMD\"", "env -S 'A=b\nCMD'", "env -S 'A=b\u{b}CMD'", "\"if\" (#|src); CMD", "time -p (a #|src); CMD", "false && x[y[1] # 2]=3; CMD", "false && x[[1] # 2]=3; CMD", "x=(a)b CMD", "x=(a)$'b' CMD", "x=(a)\"b\" CMD", "x=a(b)(c)d CMD", "time -p (#a) '\nCMD #'\n)", "case x in (x) (#a) '\nCMD #'\n) ;; esac", ">y (#a) '\nCMD #'\n)", "coproc (#a) '\nCMD #'\n)", "repeat 1 (#a) '\nCMD #'\n)", "function f (#a) '\nCMD #'\n); f", "(( '))\nCMD #'\n)", "(( $'))\nCMD #'\n)", "if(#a) '\nCMD #'\n); then :; fi", "time -p(#a) '\nCMD #'\n)", "x=( ( $'\nCMD #' ) )", "x=( ( '\nCMD #' ) )", "x=( & \"\nCMD #\" )", "x=( a|b '\nCMD #' )", "((x=(a)/b CMD) )", "ls =(#a) '\nCMD #'\n)", "a==(#a) \"\nCMD #\"\n)", "ls &&!(# `CMD`\n)", "(( 1 &!(# `CMD`\n) ))", "env -viS 'CMD'", "env --split 'CMD'", "env --s='CMD'", "env -S 'x\\_CMD'", "env -S '-i CMD'", "env -S '-u X CMD'", "env -S '-S CMD'", "env -u -Sx -S 'CMD'", "env -u -S -S 'CMD'", ": \"$(:)\"{a,b}; CMD; : '\"' \\'"] {
            for command in ["git push", "gh pr merge 3"] {
                let line = hidden.replace("CMD", command);
                assert!(refused(&line).is_some(), "{line}");
            }
        }
        for plain in ["cp \"$(pwd)/a\"{,.bak}", "ls \"$(git rev-parse --show-toplevel)\"/{src,docs}", "cat \"$(pwd)\"/x{1,2}.txt", "ls # (a list)", "x=$(\n  # the first (of two)\n  ls\n)", "cat <&- 2>&-", "(\n cd src # go in (first)\n ls\n)", "x=(\n a # one (1)\n b\n)", "data=\"${1:-{}}\" # default", "cargo test \\\n  --lib \\\n  && ls a \\\n  # done", "echo \"a \\\n b\"", "env A=1 git log -Sfoo#1", "a[1]=2 # x", "sleep 5 &!", "ls &! (cd a; ls)", "[[ -f x &&!( -d y ) ]]", "ls a=(#i)b", "(( mid=(lo+hi)/2 ))", "echo $((x=(a+b)/2))", "for ((i=(n)*2; i<m; i++)); do ls; done", "x=(a 'b\nc')", "x=(a b); y=(c) ls", "(x=(a b))", "ls a[[:digit:]] # x", "if (ls # a (b)\n); then ls; fi", "echo $[1+2] # sum", "f() (\n # one\n ls\n)", "env -i A=b cargo test", "env A=b sort -S 5M x", "env A=b git commit -S -m \"it's # 1\"", "cargo test 2>&1 >&-", "x=$({ case a in a) ls;; esac; })", "x=$(f() { case a in a) ls;; esac; }; f)", "x=$(for f in a b; do case $f in *.rs) echo \"$f\";; esac; done)", "echo $(echo use case study in docs)", "echo $(( 2 * ${#x} / (b + 1) ))"] {
            assert_eq!(limit_of(plain), None, "{plain}");
        }
        // However deep, a line is read or refused at once.
        for (open, close) in [("${ ", "; }"), ("$(", ")"), ("${x:-$(", ")}"), ("\"${x:-", "}\"")] {
            let deep = format!("echo {}true{}", open.repeat(20_000), close.repeat(20_000));
            assert!(refused(&deep).is_some(), "{open}");
        }
        for slow in [format!(": || {}1{}; git push", "(".repeat(30_000), ")".repeat(30_000)), format!("echo {}; git push", "{a..a}".repeat(12_000)), format!("{}git push", "- ".repeat(50_000)),
            format!(": {}; git push", "\\\n".repeat(50_000)), format!(": {{a,b}} {}; git push", "\\\n".repeat(50_000)), format!(": {}{}; git push", "a".repeat(30_000), "[".repeat(60_000)),
            format!(": {}{}; git push", "a".repeat(90_000), "[]a".repeat(30_000))] {
            let start = std::time::Instant::now();
            assert!(refused(&slow).is_some());
            assert!(start.elapsed() < std::time::Duration::from_secs(5), "{} took {:?}", &slow[..20], start.elapsed());
        }
        assert_eq!(limit_of("echo $(echo $(echo ${x:-$(echo a)}))"), None);
        assert!(refused("echo ${x; git status").is_some() && refused("echo \"${x:-'\"'}\"; git status").is_some());
    }
}
