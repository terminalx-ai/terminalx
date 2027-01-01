//! Codex, PTY-first: the real interactive CLI is the tab.
//!
//! The same shape as the Claude harness — the CLI in a pane, its own
//! transcript projected into the chat, its own hooks carrying status and
//! permissions — with three differences that come from the CLI itself:
//!
//! - **hooks live in a file**, not on the command line. There is no
//!   `--settings`, so the hook definitions go in `$CODEX_HOME/hooks.json` and
//!   the home has to be one Raccoon owns (`home.rs`).
//! - **no matcher.** A Codex tool hook with no matcher runs for every tool;
//!   Claude's has to say `*` or it is never called.
//! - **two gates, not one.** `PermissionRequest` fires only when Codex itself
//!   wants approval (a command escalating out of the sandbox). `PreToolUse`
//!   fires for every tool and can return `deny`, which blocks the call and
//!   tells the model why — that is what "Ask every time" is built on.
//!
//! The original hook contract was read from codex-cli 0.152.0. Launch
//! isolation and unchanged PreToolUse acknowledgements are verified against
//! 0.164.0; the resolved executable must advertise `--no-daemon` before use.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

/// The hook events a tab registers.
///
/// `PreCompact`/`PostCompact` are absent for the same reason as in the Claude
/// harness: the rollout says when a compaction happened. `SubagentStart`/
/// `SubagentStop` are absent because nothing in the app draws a Codex
/// subagent yet, and an installed hook that is never read is only noise.
pub const HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "Stop",
    "Interrupt",
    "SessionEnd",
];

/// How long the app keeps a card for Codex's two hooks that can park on a
/// person; the rest only report and must never hold a turn up.
const DECIDING_TIMEOUT_SECS: u64 = 600;
/// Codex waits on those hooks longer than the card does, so the app's answer,
/// the card's lapse (a refusal) included, always arrives: a hook Codex gives
/// up on lets the tool run (PRO-478).
const DECIDING_HOOK_TIMEOUT_SECS: u64 = DECIDING_TIMEOUT_SECS + 30;
const REPORT_TIMEOUT_SECS: u64 = 10;
/// The app-side wait must match, or a card would go on offering buttons for a
/// request the CLI has already given up on.
pub const PERMISSION_WAIT: Duration = Duration::from_secs(DECIDING_TIMEOUT_SECS);

/// Worded so `RecoveryKind::classify` reads it as `SignedOut` ("agent is
/// signed out"), whose banner offers the Codex sign-in shell.
pub const SIGN_IN_REQUIRED: &str = "The agent is signed out: Codex is showing its sign-in screen, so the prompt was not sent. Sign in, then stop the session and press Up in the composer to recall and send your prompt.";

/// Only used before SessionStart. Inspect the newest full screen, so an old
/// sign-in menu cleared by the CLI cannot block the composer after login.
pub fn blocking_screen(output: &[u8]) -> Option<&'static str> {
    let frame = output.windows(4).rposition(|bytes| bytes == b"\x1b[2J").map_or(output, |at| &output[at + 4..]);
    let text = crate::harness::tui::screen_text(frame).to_ascii_lowercase();
    (text.contains("signinwithchatgpt")
        && (text.contains("apikey") || text.contains("devicecode")))
        .then_some(SIGN_IN_REQUIRED)
}

/// What Codex's input box holds, read from the screen it has drawn (#722).
///
/// Codex 0.166 draws the box at the foot of the screen: a row starting with
/// `›`, the rows the text wraps onto indented under it, then a blank row and
/// the footer that names the model. Prompts it took are echoed higher up with
/// the same glyph, so the box is the last such row. An empty box shows a
/// suggestion drawn faint (`Ask Codex to do anything`); anything drawn at
/// normal weight is in it.
///
/// A box with no blank row under it before the screen ends is not one this
/// can tell from the footer, and is taken as unseen rather than waited on.
///
/// Codex draws its own questions (the working-directory prompt on resume,
/// PRO-462) as a list whose selected row starts with the same glyph, drawn
/// in reverse video; the box's glyph is only bold. That row is a choice the
/// reader has to make in the terminal, not text in the box.
pub fn composer(screen: &vt100::Screen) -> crate::harness::tui::Composer {
    use crate::harness::tui::Composer;
    let (rows, cols) = screen.size();
    let (rows, cols) = (rows.get(), cols.get());
    let cell = |row: u16, col: u16| screen.cell(row, col).map_or("", |cell| cell.contents());
    let blank = |row: u16| (0..cols).all(|col| cell(row, col).trim().is_empty());
    let Some(first) = (0..rows).rev().find(|row| cell(*row, 0) == "›" && cell(*row, 1).trim().is_empty()) else { return Composer::Unseen };
    if screen.cell(first, 0).is_some_and(|cell| cell.inverse()) {
        return Composer::Choice;
    }
    let Some(end) = (first + 1..rows).find(|row| blank(*row)) else { return Composer::Unseen };
    let mut words = Vec::new();
    for row in first..end {
        let mut line = String::new();
        for col in u16::from(row == first)..cols {
            let Some(cell) = screen.cell(row, col) else { continue };
            line.push_str(if cell.dim() || !cell.has_contents() { " " } else { cell.contents() });
        }
        words.extend(line.split(char::is_whitespace).filter(|word| !word.is_empty()).map(str::to_owned));
    }
    if words.is_empty() {
        Composer::Empty
    } else {
        Composer::Holds(words.join(" "))
    }
}

/// The question Codex is stopped on in its own screen, in the words it drew:
/// whether to trust a folder, hooks to review, which directory to resume in.
/// Only for a screen [`composer`] reads as a choice.
///
/// Codex 0.169 and 0.180 draw these alike, on a screen of their own: a bold
/// heading, what it is about, the choices numbered with the chosen one behind
/// `›`, a blank row, and the keys it takes.
///
/// ```text
///   Folder access
///   /work/project
///
///   Trust this folder? Codex can read, edit, and run files here…
///
/// › 1. Trust and continue
///   2. Back to Agent Command Center
///
///   enter continue · esc back · ⌃c quit
/// ```
///
/// What Escape does is not offered: here it can end Codex.
pub fn terminal_prompt(screen: &vt100::Screen) -> Option<crate::harness::tui::ScreenPrompt> {
    use crate::harness::tui::{Composer, ScreenOption, ScreenPrompt};
    if composer(screen) != Composer::Choice { return None; }
    let (rows, cols) = screen.size();
    let (rows, cols) = (rows.get(), cols.get());
    let line = |row: u16| {
        let mut line = String::new();
        for col in 0..cols {
            let Some(cell) = screen.cell(row, col).filter(|cell| !cell.is_wide_continuation()) else { continue };
            line.push_str(if cell.has_contents() { cell.contents() } else { " " });
        }
        line.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    let pointer = (0..rows).rev().find(|row| screen.cell(*row, 0).is_some_and(|cell| cell.contents() == "›" && cell.inverse()))?;
    let mut first = pointer;
    while first > 0 && !line(first - 1).is_empty() { first -= 1; }
    let mut last = pointer;
    while last + 1 < rows && !line(last + 1).is_empty() { last += 1; }
    let hint = (last + 1..rows).map(line).find(|line| !line.is_empty()).filter(|line| line.to_lowercase().contains("enter"))?;

    let numbered = |line: &str| line.split_once(". ").filter(|(number, _)| !number.is_empty() && number.len() <= 2 && number.bytes().all(|byte| byte.is_ascii_digit())).map(|(_, label)| label.to_string());
    let mut options: Vec<ScreenOption> = Vec::new();
    let mut selected = None;
    for row in first..=last {
        let drawn = line(row);
        let text = drawn.strip_prefix('›').unwrap_or(&drawn).trim();
        if row == pointer { selected = Some(options.len()); }
        match (numbered(text), options.last_mut()) {
            (Some(label), _) => options.push(ScreenOption { label, description: None }),
            // The rest of a choice too long for its row.
            (None, Some(option)) => { option.label.push(' '); option.label.push_str(text); }
            (None, None) => return None,
        }
    }
    let selected = selected.filter(|selected| *selected < options.len())?;

    let mut paragraphs: Vec<String> = Vec::new();
    let mut open = false;
    for row in 0..first {
        let text = line(row);
        // The heading stands by itself, though what it is about follows at once.
        if text.is_empty() { open = false; } else if open && paragraphs.len() > 1 {
            let paragraph = paragraphs.last_mut().expect("an open paragraph");
            paragraph.push(' ');
            paragraph.push_str(&text);
        } else { paragraphs.push(text); open = true; }
    }
    let mut paragraphs = paragraphs.into_iter();
    let title = paragraphs.next();
    let text = paragraphs.collect::<Vec<_>>().join("\n\n");
    let id = ScreenPrompt::identify(title.as_deref(), &options);
    Some(ScreenPrompt { id, title, text: (!text.is_empty()).then_some(text), options, selected: Some(selected), dismiss: None, hint: Some(hint) })
}

fn timeout_for(event: &str) -> u64 {
    if matches!(event, "PermissionRequest" | "PreToolUse") {
        DECIDING_HOOK_TIMEOUT_SECS
    } else {
        REPORT_TIMEOUT_SECS
    }
}

/// The `hooks.json` Raccoon writes into the home it manages. Every hook runs
/// this same binary as `raccoon hook <Event>`, which forwards the hook's
/// stdin over the socket.
pub fn hooks_json(exe: &Path) -> Value {
    hooks_json_for_owner(exe, crate::local_runtime::permissions::enabled())
}

fn hooks_json_for_owner(exe: &Path, local_owner: bool) -> Value {
    let mut hooks = serde_json::Map::new();
    for event in HOOK_EVENTS {
        hooks.insert(
            (*event).to_string(),
            json!([{ "hooks": [{
                "type": "command",
                "command": crate::hooks::decision_hook_command(exe, event, local_owner && matches!(*event, "PermissionRequest" | "PreToolUse")),
                "timeout": if local_owner && matches!(*event, "PermissionRequest" | "PreToolUse") { crate::local_runtime::permissions::PROVIDER_SECONDS } else { timeout_for(event) },
            }]}]),
        );
    }
    json!({ "hooks": hooks })
}

pub struct LaunchOptions<'a> {
    /// The rollout id to reopen. `None` starts a new conversation — Codex
    /// mints the id itself, and the `SessionStart` hook is how the app learns
    /// which one.
    pub resume: Option<&'a str>,
    pub model: &'a str,
    pub effort: Option<&'a str>,
    pub permission_mode: &'a str,
    /// Extra writable directories linked to this tab via `--add-dir` (PRO-213).
    pub added_dirs: &'a [String],
    /// Personality override passed via `-c personality=...` (PRO-219).
    pub personality: Option<&'a str>,
}

fn quote(s: &str) -> String {
    crate::pty::posix_quote(s)
}

/// The program a test's sessions run as Codex (`codex_program_for_tests`).
#[cfg(test)]
static TEST_PROGRAM: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

/// While it is held, sessions launch `program` as Codex, and it is what
/// they ask Codex's app server: a stand-in, whether or not a real CLI is
/// installed where the tests run. Process-wide, so the tests that hold one
/// take turns.
#[cfg(test)]
pub(crate) struct TestProgram {
    _turn: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
pub(crate) fn codex_program_for_tests(program: PathBuf) -> TestProgram {
    static TURNS: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let turn = TURNS.lock().unwrap_or_else(|e| e.into_inner());
    *TEST_PROGRAM.lock().unwrap_or_else(|e| e.into_inner()) = Some(program);
    TestProgram { _turn: turn }
}

#[cfg(test)]
impl Drop for TestProgram {
    fn drop(&mut self) {
        *TEST_PROGRAM.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// The `codex` the app runs, for a session and for its app server.
pub(crate) fn program() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(program) = TEST_PROGRAM.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return Some(program);
    }
    crate::binpath::resolve("codex")
}

/// How long `codex --help` may take.
const PATIENCE: Duration = Duration::from_secs(5);
/// Who left it unanswered.
static SILENT: super::Silent = super::Silent::new();

/// A resolved CLI admitted for an isolated session launch.
pub struct Launcher {
    program: PathBuf,
}

impl Launcher {
    pub fn program(&self) -> &Path {
        &self.program
    }

    /// Asks Codex nothing it lately left unanswered: see [`Self::ask_ahead`].
    pub fn resolve() -> anyhow::Result<Self> {
        let program = program()
            .ok_or_else(|| anyhow::anyhow!("Codex is not installed. Install it and log in, then try again."))?;
        let patience = (!SILENT.lately(&program)).then_some(PATIENCE);
        Self::inspect(program, patience)
    }

    /// Ask what [`Self::resolve`] has to know, before the admission is taken under which an agent is started and which
    /// every other tab waits for. What was answered is kept, and so is, for a moment, that nothing was.
    pub fn ask_ahead() {
        let Some(program) = program() else { return };
        let _ = Self::inspect(program, Some(PATIENCE));
    }

    /// With no `patience`, only what is known already.
    fn inspect(program: PathBuf, patience: Option<Duration>) -> anyhow::Result<Self> {
        use std::collections::HashMap;
        use std::sync::LazyLock;
        use std::time::SystemTime;

        type Stamp = (Option<SystemTime>, u64);
        static HELP_CACHE: LazyLock<std::sync::Mutex<HashMap<PathBuf, (Stamp, bool)>>> =
            LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

        // Cache `--no-daemon` capability per `(binary_path, mtime, len)` so
        // repeated launches do not re-spawn `codex --help`, while binary
        // upgrades automatically invalidate the entry.
        let stamp = std::fs::metadata(&program)
            .ok()
            .map(|meta| (meta.modified().ok(), meta.len()));
        if let Some(stamp) = stamp {
            let cache = HELP_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((cached_stamp, supports_no_daemon)) = cache.get(&program) {
                if *cached_stamp == stamp {
                    if *supports_no_daemon {
                        return Ok(Self { program });
                    }
                    anyhow::bail!("TerminalX requires Codex's --no-daemon option to keep each session isolated. Update Codex to a version with this option (0.164.0 is verified), then retry. No agent was started.");
                }
            }
        }

        let answer = patience.map_or(Err(crate::git::RunError::TimedOut), |patience| {
            let mut probe = crate::binpath::command_for(&program);
            probe.arg("--help").env("PATH", crate::binpath::login_path()).env("NO_COLOR", "1");
            let answer = crate::git::output_within(probe, patience);
            SILENT.note(&program, matches!(answer, Err(crate::git::RunError::TimedOut)));
            answer
        });
        let help = answer.map_err(|error| {
            let reason = match error {
                crate::git::RunError::TimedOut => "the help command timed out",
                crate::git::RunError::Stopped => "the help command was stopped",
                crate::git::RunError::Failed(_) => "the help command exited unsuccessfully",
                crate::git::RunError::Spawn(_) => "the help command could not start",
            };
            anyhow::anyhow!("Could not verify Codex's --no-daemon support: {reason}. Check that `codex --help` completes successfully, or update Codex (0.164.0 is verified), then retry. No agent was started.")
        })?;
        let supports_no_daemon = help.lines().any(|line| line.split_whitespace().next() == Some("--no-daemon"));
        if let Some(stamp) = stamp {
            let mut cache = HELP_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            if cache.len() >= 32 {
                cache.clear();
            }
            cache.insert(program.clone(), (stamp, supports_no_daemon));
        }
        if !supports_no_daemon {
            anyhow::bail!("TerminalX requires Codex's --no-daemon option to keep each session isolated. Update Codex to a version with this option (0.164.0 is verified), then retry. No agent was started.");
        }
        Ok(Self { program })
    }

    /// The shell command line the pane runs. `Terminals::spawn` execs it from
    /// a login shell, so it is one string rather than an argv.
    pub fn command(&self, opts: LaunchOptions<'_>) -> String {
        // Hooks authenticate this launch with its tab, socket and token. A shared
        // Codex daemon inherits those from whichever tab started it, including a
        // retired owner after an app restart (#638). Keep the engine in this
        // launch so every hook inherits the same identity as its TUI.
        let mut c = format!("{} --no-daemon", quote(&self.program.to_string_lossy()));
        if let Some(id) = opts.resume {
            c.push_str(&format!(" resume {}", quote(id)));
            // The app chooses the folder a tab runs in. Codex otherwise stops
            // at start-up to ask whether to use the folder its session last
            // recorded instead, one that can have been removed with its
            // worktree, and the message that resumed the tab waits behind
            // that question (PRO-462). Verified against codex-cli 0.169.0.
            c.push_str(&format!(" -c {}", quote(RESUME_IN_CURRENT_DIRECTORY)));
        }
        if !opts.model.is_empty() {
            c.push_str(&format!(" -m {}", quote(opts.model)));
        }
        if let Some(e) = opts.effort.filter(|e| !e.is_empty()) {
            c.push_str(&format!(" -c {}", quote(&format!("model_reasoning_effort={e}"))));
        }
        if let Some(p) = opts.personality.map(str::trim).filter(|p| !p.is_empty()) {
            c.push_str(&format!(" -c {}", quote(&format!("personality=\"{p}\""))));
        }
        for dir in opts.added_dirs.iter().filter(|d| !d.trim().is_empty()) {
            c.push_str(&format!(" --add-dir {}", quote(dir)));
        }
        let (approval, sandbox) = super::stance(opts.permission_mode);
        if approval == BYPASS {
            c.push_str(" --dangerously-bypass-approvals-and-sandbox");
        } else {
            c.push_str(&format!(" -a {approval} -s {sandbox}"));
        }
        c
    }
}

/// Resume in the folder the tab is started in, without asking (PRO-462).
const RESUME_IN_CURRENT_DIRECTORY: &str = "tui.resume_cwd=\"current\"";

/// The stance that means "no sandbox, no questions"; it is a flag of its own
/// rather than an `-a`/`-s` pair.
pub const BYPASS: &str = "bypass";

/// The reply a `PermissionRequest` hook prints.
///
/// `updatedInput` and `updatedPermissions` exist in the schema but Codex
/// *fails closed* if either is present, so an allow says nothing but allow.
pub fn permission_decision(allow: bool) -> Value {
    let decision = if allow {
        json!({ "behavior": "allow" })
    } else {
        json!({ "behavior": "deny", "message": "The user declined this action." })
    };
    json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision } })
}

/// Why a `PermissionRequest` card is up: Codex's sandbox stopped the call and
/// asks to run it outside, which is more than running the command. In Ask
/// every time the reader may just have allowed the command itself.
pub const OUTSIDE_SANDBOX: &str = "Codex asks to run this outside its sandbox.";

/// What the model is told when it runs a call again while the same call
/// still waits on the reader's card (PRO-160).
pub const ALREADY_WAITING: &str = "This command is already waiting for approval in another call. Wait for that call's result instead of running it again.";

/// The reply either permission hook prints for that repeat. It blocks only
/// the repeat. The call already waiting keeps its card and gets the reader's answer.
pub fn already_waiting(gate: &str) -> Value {
    if gate == "PreToolUse" {
        return json!({ "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": ALREADY_WAITING,
        }});
    }
    json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "deny", "message": ALREADY_WAITING } } })
}

/// The reply a `PreToolUse` hook prints to gate a tool the reader has been
/// asked about. A denial has to carry a reason — Codex rejects
/// `permissionDecision: "deny"` without one — and the model is shown it as
/// `Command blocked by PreToolUse hook: <reason>`. An unchanged allowed tool
/// is acknowledged with an empty object: Codex 0.164.0 only accepts
/// `permissionDecision: "allow"` when it also carries rewritten input.
pub fn pre_tool_decision(allow: bool) -> Value {
    if allow {
        return json!({});
    }
    json!({ "hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": "The user declined this action.",
    }})
}

/// The reply for a read-only command TerminalX ran itself (PRO-330). Only a
/// denial lets a hook answer for the command without Codex running it in
/// the user's shell, so the model is shown the result as
/// `Command blocked by PreToolUse hook: <report>`, which says that it ran.
pub fn pre_tool_ran(report: &str) -> Value {
    json!({ "hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": report,
    }})
}

/// Codex 0.164+ runs the replacement shell input from PreToolUse. Keep the
/// provider's own sandbox/PermissionRequest boundary after this rewrite.
pub fn pre_tool_rewrite(mut input: Value) -> Value {
    // Codex normalizes shell hooks to `command`, including exec_command,
    // whose underlying function argument is named `cmd`.
    if let Some(object) = input.as_object_mut() {
        if let Some(command) = object.remove("cmd") { object.insert("command".into(), command); }
    }
    json!({"hookSpecificOutput": {
        "hookEventName": "PreToolUse", "permissionDecision": "allow", "updatedInput": input,
    }})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::tui::Composer;

    #[test]
    fn rewritten_shell_input_uses_the_codex_hook_contract() {
        let reply = pre_tool_rewrite(json!({"cmd":"sanitized command"}));
        assert_eq!(reply["hookSpecificOutput"]["updatedInput"], json!({"command":"sanitized command"}));
        assert_eq!(reply["hookSpecificOutput"]["permissionDecision"], "allow");
    }

    fn drawn(output: &[u8]) -> vt100::Parser {
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(40).unwrap(), std::num::NonZeroU16::new(110).unwrap(), 0);
        parser.process(output);
        parser
    }

    /// Codex 0.166.0, recorded in a 110 by 40 pty: idle with its suggestion
    /// in the box, and holding a prompt wrapped over three rows (#722).
    #[test]
    fn codexs_input_box_is_read_from_the_screen_it_drew() {
        assert_eq!(composer(drawn(include_bytes!("fixtures/composer_idle.bin")).screen()), Composer::Empty, "the suggestion is drawn faint");
        let Composer::Holds(text) = composer(drawn(include_bytes!("fixtures/composer_holding.bin")).screen()) else { panic!("the prompt is in the box") };
        assert!(text.starts_with("This is a long prompt") && text.ends_with("create a proper issue with expected behavior"), "every wrapped row, not the footer: {text}");
        // No blank row between the box and the end of the screen: the footer
        // cannot be told from the box, so it is not read as the box.
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(4).unwrap(), std::num::NonZeroU16::new(40).unwrap(), 0);
        parser.process("\x1b[3;1H› typed\r\n  GPT-6 xhigh".as_bytes());
        assert_eq!(composer(parser.screen()), Composer::Unseen);
        assert_eq!(composer(drawn(b"").screen()), Composer::Unseen);
    }

    /// Codex 0.169.0 resuming a session whose folder was removed, recorded in
    /// a 300 by 12 pty with the folders renamed: its working-directory
    /// question, drawn where the box was (PRO-462). The selected option is
    /// a choice to make, not text in the box.
    #[test]
    fn codexs_own_question_is_a_choice_not_text_in_the_box() {
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(12).unwrap(), std::num::NonZeroU16::new(300).unwrap(), 0);
        parser.process(include_bytes!("fixtures/resume_cwd_question.bin"));
        assert!(parser.screen().contents().contains("Working directory · resume"));
        assert_eq!(composer(parser.screen()), Composer::Choice);
        // A typed prompt that reads like an option is still text in the box.
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(4).unwrap(), std::num::NonZeroU16::new(40).unwrap(), 0);
        parser.process("\x1b[2;1H\x1b[1m›\x1b[22m 1. Use session directory\r\n\r\n  GPT-6 xhigh".as_bytes());
        assert_eq!(composer(parser.screen()), Composer::Holds("1. Use session directory".into()));
    }

    /// Recorded from codex-cli 0.180.0 started in a terminal in new folders,
    /// and the resume question from 0.169.0.
    #[test]
    fn a_question_codex_asks_by_itself_is_read_in_its_own_words() {
        let read = |output: &[u8], cols: u16| {
            let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(40).unwrap(), std::num::NonZeroU16::new(cols).unwrap(), 0);
            parser.process(output);
            terminal_prompt(parser.screen()).expect("a question")
        };
        let labels = |prompt: &crate::harness::tui::ScreenPrompt| prompt.options.iter().map(|option| option.label.clone()).collect::<Vec<_>>();
        let trust = read(include_bytes!("fixtures/trust_question.bin"), 120);
        assert_eq!((trust.title.as_deref(), trust.asks()), (Some("Folder access"), Some("Trust this folder?")));
        assert!(trust.text.as_deref().unwrap().ends_with("Your trust decision will be saved."), "{:?}", trust.text);
        assert_eq!((labels(&trust), trust.selected, trust.dismiss.as_deref()), (vec!["Trust and continue".into(), "Back to Agent Command Center".into()], Some(0), None));
        let restricted = read(include_bytes!("fixtures/restricted_question.bin"), 120);
        assert_eq!((restricted.asks(), labels(&restricted)[0].as_str()), (Some("Folder access"), "Open restricted"));
        assert_ne!(trust.id, restricted.id);
        let hooks = read(include_bytes!("fixtures/hooks_question.bin"), 120);
        assert_eq!((hooks.asks(), labels(&hooks).len()), (Some("Hooks need review"), 3));
        let resume = read(include_bytes!("fixtures/resume_cwd_question.bin"), 300);
        assert_eq!((resume.asks(), labels(&resume).len()), (Some("Working directory · resume"), 4));
        // Its input box is no question.
        for idle in [&include_bytes!("fixtures/composer_idle.bin")[..], include_bytes!("fixtures/composer_holding.bin")] {
            assert_eq!(terminal_prompt(drawn(idle).screen()), None);
        }
    }

    #[test]
    fn login_menu_blocks_but_a_cleared_menu_does_not() {
        let menu = b"\x1b[2J\x1b[1mSign in with ChatGPT\x1b[0m\r\nSign in with an API key";
        assert_eq!(blocking_screen(menu), Some(SIGN_IN_REQUIRED));
        let mut ready = menu.to_vec();
        ready.extend_from_slice(b"\x1b[2JOpenAI Codex\r\nmodel: gpt-6-astra\r\n> ");
        assert_eq!(blocking_screen(&ready), None);
        assert_eq!(blocking_screen(b"OpenAI Codex\r\n> explain API keys"), None);
        assert_eq!(blocking_screen(b"\x1b[38;5"), None);
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "requires installed Codex with daemon support; isolated home, loopback provider, no model or account"]
    fn fresh_and_resumed_tabs_keep_their_hook_routing_with_a_shared_daemon() {
        let launcher = Launcher::resolve().expect("install a supported Codex to run its live routing regression");
        let fresh = launcher.command(LaunchOptions { resume: None, model: "", effort: None, permission_mode: "bypassPermissions", added_dirs: &[], personality: None });
        let resumed = launcher.command(LaunchOptions { resume: Some("fixture-resume-id"), model: "", effort: None, permission_mode: "bypassPermissions", added_dirs: &[], personality: None });
        let probe = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/local-runtime/codex-routing-probe.py");
        let output = std::process::Command::new("python3")
            .arg(probe)
            .arg("--codex").arg(&launcher.program)
            .arg("--fresh-command").arg(fresh)
            .arg("--resume-command").arg(resumed)
            .output().expect("run the real Codex routing regression");
        assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn only_local_owner_deciding_hooks_use_the_extended_wait() {
        let local = hooks_json_for_owner(Path::new("/opt/runtime"), true);
        let default = hooks_json_for_owner(Path::new("/opt/runtime"), false);
        for event in ["PermissionRequest", "PreToolUse"] {
            let hook = &local["hooks"][event][0]["hooks"][0];
            assert_eq!(hook["timeout"], crate::local_runtime::permissions::PROVIDER_SECONDS);
            assert!(hook["command"].as_str().unwrap().ends_with(" --local-owner-decision"));
            assert_eq!(default["hooks"][event][0]["hooks"][0]["timeout"], 630);
            assert!(!default["hooks"][event][0]["hooks"][0]["command"].as_str().unwrap().contains("--local-owner-decision"));
        }
        assert_eq!(local["hooks"]["Stop"][0]["hooks"][0]["timeout"], 10);
        assert!(!local["hooks"]["Stop"][0]["hooks"][0]["command"].as_str().unwrap().contains("--local-owner-decision"));
    }

    #[test]
    fn every_hook_runs_this_binary_and_none_carries_a_matcher() {
        let v = hooks_json(Path::new("/opt/raccoon"));
        let hooks = v["hooks"].as_object().unwrap();
        assert_eq!(hooks.len(), HOOK_EVENTS.len());
        for event in HOOK_EVENTS {
            let group = &hooks[*event][0];
            // A Codex tool hook with no matcher runs for every tool; giving it
            // Claude's `*` would make it match a tool literally named `*`.
            assert!(group.get("matcher").is_none());
            let h = &group["hooks"][0];
            assert_eq!(h["type"], "command");
            assert_eq!(h["command"], format!("'/opt/raccoon' hook {event}"));
        }
        // The two that park on a person wait; the rest only report.
        assert_eq!(hooks["PermissionRequest"][0]["hooks"][0]["timeout"], 630);
        assert_eq!(hooks["PreToolUse"][0]["hooks"][0]["timeout"], 630);
        assert!(Duration::from_secs(630) > PERMISSION_WAIT, "Codex outlasts the card");
        assert_eq!(hooks["Stop"][0]["hooks"][0]["timeout"], 10);
    }

    #[test]
    fn a_new_tab_starts_a_conversation_and_an_old_one_resumes_it() {
        let launcher = Launcher { program: PathBuf::from("/opt/codex") };
        let fresh = launcher.command(LaunchOptions { resume: None, model: "gpt-5.6-sol", effort: Some("high"), permission_mode: "auto", added_dirs: &[], personality: None });
        assert!(fresh.starts_with("'/opt/codex' --no-daemon "));
        assert!(!fresh.contains(" resume "));
        assert!(fresh.contains(" -m 'gpt-5.6-sol'"));
        assert!(fresh.contains(" -c 'model_reasoning_effort=high'"));
        assert!(fresh.contains(" -a on-request -s workspace-write"));

        let back = launcher.command(LaunchOptions { resume: Some("01a0-uuid"), model: "", effort: None, permission_mode: "auto", added_dirs: &[], personality: None });
        assert!(back.starts_with("'/opt/codex' --no-daemon resume '01a0-uuid' "));
        assert!(back.contains(" resume '01a0-uuid'"));
        assert!(back.contains(r#" -c 'tui.resume_cwd="current"'"#), "no working-directory question on resume: {back}");
        assert!(!fresh.contains("resume_cwd"));
        assert!(!back.contains(" -m "));
        assert!(!back.contains("model_reasoning_effort"));
    }

    #[test]
    fn each_permission_mode_names_a_stance_the_cli_accepts() {
        let launcher = Launcher { program: PathBuf::from("/opt/codex") };
        let line = |mode| launcher.command(LaunchOptions { resume: None, model: "", effort: None, permission_mode: mode, added_dirs: &[], personality: None });
        // Plan reads but never writes.
        assert!(line("plan").contains(" -a on-request -s read-only"));
        // Ask every time still runs Codex on its own terms; the gate is the
        // PreToolUse hook, not a flag.
        assert!(line("manual").contains(" -a on-request -s workspace-write"));
        assert!(line("auto").contains(" -a on-request -s workspace-write"));
        assert!(line("acceptEdits").contains(" -a on-request -s workspace-write"));
        let yolo = line("bypassPermissions");
        assert!(yolo.contains("--dangerously-bypass-approvals-and-sandbox"));
        assert!(!yolo.contains(" -a "));
    }

    /// No mode named is the default launch mode, bypass (`--yolo` is Codex's
    /// undocumented alias for the documented flag used here), and a resumed
    /// thread is launched in its tab's mode like a fresh one.
    #[test]
    fn an_unset_mode_launches_in_bypass_fresh_and_resumed() {
        let launcher = Launcher { program: PathBuf::from("/opt/codex") };
        for resume in [None, Some("01a0-uuid")] {
            for mode in ["", crate::store::index::DEFAULT_PERMISSION_MODE] {
                let c = launcher.command(LaunchOptions { resume, model: "", effort: None, permission_mode: mode, added_dirs: &[], personality: None });
                assert!(c.contains(" --dangerously-bypass-approvals-and-sandbox"), "{mode:?} {resume:?}: {c}");
                assert!(!c.contains(" -a "), "{mode:?} {resume:?}");
            }
            let manual = launcher.command(LaunchOptions { resume, model: "", effort: None, permission_mode: "manual", added_dirs: &[], personality: None });
            assert!(manual.contains(" -a on-request -s workspace-write"));
            assert!(!manual.contains("dangerously"));
        }
    }

    /// A stand-in `codex` in `directory` that answers `--help` with `body`,
    /// returned once it can be run.
    #[cfg(unix)]
    fn help_program(directory: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let program = directory.join("codex");
        std::fs::write(&program, format!("#!/bin/sh\n[ \"$*\" = '--help' ] || exit {NOT_HELP}\n{body}\n")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        run_once_not_busy(&program);
        program
    }

    /// What a stand-in exits with when it is run with anything but `--help`.
    #[cfg(unix)]
    const NOT_HELP: i32 = 91;

    /// Run the stand-in just written, without `--help`, until Linux no longer
    /// refuses it with ETXTBSY ("Text file busy"). A test on another thread
    /// that forks while the write above has the file open hands its child a
    /// copy of the descriptor, which close-on-exec closes only at that child's
    /// exec; until then the kernel will not run the file, and the probe under
    /// test reports that Codex "could not start" (PRO-488). No lock can close
    /// that window, since every other test in this binary forks too. One run
    /// that starts proves every copy is closed, and nothing opens the file for
    /// writing again, so the probes that follow start whatever else is forking.
    #[cfg(unix)]
    fn run_once_not_busy(program: &Path) {
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        loop {
            match std::process::Command::new(program).stdin(std::process::Stdio::null()).status() {
                Ok(status) => {
                    assert_eq!(status.code(), Some(NOT_HELP), "the stand-in runs its body only for --help");
                    return;
                }
                Err(error) if error.raw_os_error() == Some(libc::ETXTBSY) && std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("run the stand-in Codex: {error}"),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn unsupported_codex_cannot_produce_a_fresh_or_resume_command() {
        let directory = tempfile::tempdir().unwrap();
        let program = help_program(directory.path(), "printf 'Usage: codex [OPTIONS]\nOptions:\n  --no-alt-screen\n'");
        for resume in [None, Some("saved-conversation")] {
            let result = Launcher::inspect(program.clone(), Some(PATIENCE))
                .map(|launcher| launcher.command(LaunchOptions { resume, model: "", effort: None, permission_mode: "bypassPermissions", added_dirs: &[], personality: None }));
            let error = result.expect_err("a CLI without isolation support must be rejected before building an agent command").to_string();
            assert!(error.contains("--no-daemon"));
            assert!(error.contains("Update Codex"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn supported_codex_keeps_isolation_and_permissions_fresh_and_resumed() {
        let directory = tempfile::tempdir().unwrap();
        let program = help_program(directory.path(), "printf 'Options:\n  --no-daemon\n    Run without the shared background server.\n'");
        let launcher = Launcher::inspect(program.clone(), Some(PATIENCE)).unwrap();
        for resume in [None, Some("saved-conversation")] {
            for mode in ["bypassPermissions", "manual", "plan"] {
                let command = launcher.command(LaunchOptions { resume, model: "", effort: None, permission_mode: mode, added_dirs: &[], personality: None });
                let prefix = format!("{} --no-daemon{}", quote(&program.to_string_lossy()), if resume.is_some() { " resume 'saved-conversation'" } else { "" });
                assert!(command.starts_with(&prefix));
                assert_eq!(command.contains("--dangerously-bypass-approvals-and-sandbox"), mode == "bypassPermissions");
                if mode == "manual" { assert!(command.ends_with(" -a on-request -s workspace-write")); }
                if mode == "plan" { assert!(command.ends_with(" -a on-request -s read-only")); }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn failed_or_ambiguous_capability_checks_never_enable_a_launch() {
        let directory = tempfile::tempdir().unwrap();
        for (case, (body, timeout, reason)) in [
            ("printf '  --no-daemon\n'; exit 2", Duration::from_secs(5), "exited unsuccessfully"),
            ("printf '  --no-daemon-other\n'", Duration::from_secs(5), "Update Codex"),
            ("exec sleep 30", Duration::from_millis(50), "timed out"),
            ("sleep 2 2>/dev/null & printf '  --no-daemon\\n'; exit 0", Duration::from_millis(50), "timed out"),
            ("sleep 2 >/dev/null & printf '  --no-daemon\\n'; exit 0", Duration::from_millis(50), "timed out"),
        ].into_iter().enumerate() {
            // Its own folder: no case runs a file an earlier one wrote or left running.
            let folder = directory.path().join(case.to_string());
            std::fs::create_dir(&folder).unwrap();
            let program = help_program(&folder, body);
            let error = Launcher::inspect(program, Some(timeout)).err().expect("an unsuccessful probe must reject launch");
            assert!(error.to_string().contains(reason), "{body}: {error}");
        }
        let error = Launcher::inspect(directory.path().join("missing"), Some(PATIENCE)).err().unwrap();
        assert!(error.to_string().contains("could not start"));
    }

    /// PRO-488 as it happened on Linux CI, made to happen every time: a
    /// `codex` some process still has open for writing cannot be run. The
    /// probe says it could not start and admits nothing, and the same file is
    /// admitted once the writer is done.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_codex_still_open_for_writing_cannot_start_and_never_enables_a_launch() {
        let directory = tempfile::tempdir().unwrap();
        let program = help_program(directory.path(), "printf '  --no-daemon\n'");
        let writer = std::fs::File::options().write(true).open(&program).unwrap();
        let error = Launcher::inspect(program.clone(), Some(PATIENCE)).err().expect("a CLI that cannot be run must reject launch");
        assert!(error.to_string().contains("could not start"), "{error}");
        drop(writer);
        // A fork on another thread may have copied `writer` as well.
        run_once_not_busy(&program);
        assert!(Launcher::inspect(program, Some(PATIENCE)).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn replacing_codex_at_the_same_path_refreshes_its_capability() {
        let directory = tempfile::tempdir().unwrap();
        let program = help_program(directory.path(), "printf '  --no-alt-screen\n'");
        assert!(Launcher::inspect(program.clone(), Some(PATIENCE)).is_err());
        help_program(directory.path(), "printf '  --no-daemon\n'");
        assert!(Launcher::inspect(program.clone(), Some(PATIENCE)).is_ok());
        help_program(directory.path(), "printf '  --no-alt-screen\n'");
        assert!(Launcher::inspect(program, Some(PATIENCE)).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn help_probe_is_cached_per_binary_path_and_mtime() {
        let directory = tempfile::tempdir().unwrap();
        let counter = directory.path().join("count");
        let body = format!(
            "echo x >> '{}'\nprintf '  --no-daemon\\n'",
            counter.display()
        );
        let program = help_program(directory.path(), &body);
        assert!(Launcher::inspect(program.clone(), Some(PATIENCE)).is_ok());
        assert!(Launcher::inspect(program.clone(), Some(PATIENCE)).is_ok());
        assert!(Launcher::inspect(program.clone(), Some(PATIENCE)).is_ok());
        let runs = std::fs::read_to_string(&counter).unwrap().lines().count();
        assert_eq!(runs, 1, "codex --help must be cached across repeated launches");

        // Replacing the binary changes length/mtime and triggers a fresh probe.
        let updated_body = format!(
            "echo x >> '{}'\nprintf '  --no-daemon # updated\\n'",
            counter.display()
        );
        help_program(directory.path(), &updated_body);
        assert!(Launcher::inspect(program, Some(PATIENCE)).is_ok());
        let runs_after_upgrade = std::fs::read_to_string(&counter).unwrap().lines().count();
        assert_eq!(runs_after_upgrade, 2, "upgraded binary must invalidate cache");
    }

    #[test]
    fn a_denial_is_said_in_json_and_carries_a_reason() {
        let deny = permission_decision(false);
        assert_eq!(deny["hookSpecificOutput"]["hookEventName"], "PermissionRequest");
        assert_eq!(deny["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert!(deny["hookSpecificOutput"]["decision"]["message"].is_string());
        // Codex fails closed on these two, so an allow must not carry them.
        let allow = permission_decision(true);
        let d = &allow["hookSpecificOutput"]["decision"];
        assert_eq!(d["behavior"], "allow");
        assert!(d.get("updatedInput").is_none());
        assert!(d.get("updatedPermissions").is_none());

        let block = pre_tool_decision(false);
        assert_eq!(block["hookSpecificOutput"]["permissionDecision"], "deny");
        assert!(!block["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap().is_empty());
        assert_eq!(pre_tool_decision(true), json!({}));
    }

    #[test]
    fn launch_command_includes_linked_writable_directories() {
        let launcher = Launcher { program: PathBuf::from("/opt/codex") };
        let dirs = vec!["/code/shared".to_string(), "/code/my libs".to_string()];
        let cmd = launcher.command(LaunchOptions {
            resume: Some("01a0-uuid"),
            model: "gpt-5.6-sol",
            effort: None,
            permission_mode: "auto",
            added_dirs: &dirs,
            personality: Some("friendly"),
        });
        assert!(cmd.contains("--add-dir '/code/shared'"), "{cmd}");
        assert!(cmd.contains("--add-dir '/code/my libs'"), "{cmd}");
        assert!(cmd.contains(r#"-c 'personality="friendly"'"#), "{cmd}");
    }
}
