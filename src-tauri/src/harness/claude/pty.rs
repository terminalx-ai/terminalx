//! Claude Code, PTY-first: the real interactive CLI is the tab.
//!
//! There is no wire protocol to read, so the three things the app needs come
//! from three places:
//! - **what was said** from the CLI's own transcript file (`transcript.rs`),
//!   followed as it is appended;
//! - **what is happening** from the CLI's hooks, which reach the app over the
//!   hook socket (`crate::hooks`);
//! - **what the reader types** goes back in as keystrokes on the PTY.
//!
//! Every fact below about flags, hook names, hook payloads and hook decision
//! shapes was read out of the installed CLI (2.1.258): `claude --help` and the
//! zod schemas embedded in the binary.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

/// The hook events a tab registers, with the matcher each one takes. A tool
/// event without a matcher is never called, so `*` is explicit.
///
/// `PreCompact` is deliberately absent: it fires before a compaction is known
/// to have happened, and the transcript's own `compact_boundary` record is the
/// honest signal.
pub const HOOK_EVENTS: &[(&str, Option<&str>)] = &[
    ("SessionStart", None),
    ("UserPromptSubmit", None),
    ("PermissionRequest", Some("*")),
    ("PreToolUse", Some("*")),
    ("PostToolUse", Some("*")),
    ("Notification", None),
    ("Stop", None),
    (STOP_FAILURE, None),
    ("SubagentStop", None),
    ("SessionEnd", None),
];

/// Called instead of `Stop` when an API error ends the turn. The CLI writes no end of such a turn to its transcript.
pub const STOP_FAILURE: &str = "StopFailure";

/// Leave out of `settings` what a CLI of `version` may not know. `StopFailure` came with 2.1.78, and a CLI before
/// 2.1.101 ignores the whole file for one unknown name: every hook would go, the permission cards with them. So a
/// version nobody knows yet is not asked for it either.
pub fn for_version(settings: &mut Value, version: Option<&str>) {
    let knows = |version: semver::Version| version >= semver::Version::new(2, 1, 78);
    if !version.and_then(|version| semver::Version::parse(version).ok()).is_some_and(knows) {
        if let Some(hooks) = settings["hooks"].as_object_mut() {
            hooks.remove(STOP_FAILURE);
        }
    }
}

/// The version of the CLI a launch would run, if it is known. A launch holds its tab's lock, so the CLI is not waited
/// for: one not asked yet is asked beside it, for the next launch.
pub fn known_version() -> Option<String> {
    let version = crate::harness::readiness::kept_version(&crate::binpath::resolve("claude")?);
    if version.is_none() {
        ask_version();
    }
    version
}

/// Ask the installed CLI for its version, off this thread: at the runtime's start, so that launches know it. A test's
/// stand-in is not run for it.
pub fn ask_version() {
    if cfg!(test) {
        return;
    }
    let asked = std::thread::Builder::new().name("claude-version".into()).spawn(|| {
        crate::binpath::resolve("claude").and_then(|program| crate::harness::readiness::installed_version(&program))
    });
    if let Err(error) = asked {
        log::warn!("ask Claude Code for its version: {error}");
    }
}

/// How long the CLI waits for a hook. A permission card is answered by a
/// person, so that one is given the CLI's default timeout; the rest only
/// report and must never hold a turn up.
const PERMISSION_TIMEOUT_SECS: u64 = 600;
const REPORT_TIMEOUT_SECS: u64 = 10;
/// The app-side wait must match the CLI's, or a card would go on offering
/// buttons for a request the CLI has already given up on.
pub const PERMISSION_WAIT: Duration = Duration::from_secs(PERMISSION_TIMEOUT_SECS);

fn timeout_for(event: &str) -> u64 {
    if event == "PermissionRequest" {
        PERMISSION_TIMEOUT_SECS
    } else {
        REPORT_TIMEOUT_SECS
    }
}

/// The `--settings` payload: every hook runs this same binary as
/// `raccoon hook <Event>`, which forwards the hook's stdin over the socket.
///
/// Passing settings per launch rather than writing the reader's
/// `~/.claude/settings.json` means Raccoon never edits a file it does not own,
/// and a CLI started outside Raccoon is untouched.
pub fn settings_json(exe: &Path) -> Value {
    settings_json_for_owner(exe, crate::local_runtime::permissions::enabled())
}

fn settings_json_for_owner(exe: &Path, local_owner: bool) -> Value {
    let mut hooks = serde_json::Map::new();
    for (event, matcher) in HOOK_EVENTS {
        let mut group = json!({ "hooks": [{
            "type": "command",
            "command": crate::hooks::decision_hook_command(exe, event, local_owner && *event == "PermissionRequest"),
            "timeout": if local_owner && *event == "PermissionRequest" { crate::local_runtime::permissions::PROVIDER_SECONDS } else { timeout_for(event) },
        }]});
        if let Some(m) = matcher {
            group["matcher"] = json!(m);
        }
        hooks.insert((*event).to_string(), json!([group]));
    }
    json!({
        "hooks": hooks,
        "statusLine": {
            "type": "command",
            "command": crate::hooks::statusline_command(exe),
        }
    })
}

pub struct LaunchOptions<'a> {
    pub provider_session_id: &'a str,
    /// True once the conversation exists; the CLI then picks the file up by id
    /// instead of being told to create one.
    pub resume: bool,
    /// A conversation to branch from, for a forked tab: the CLI reopens the
    /// parent and writes on under the id minted here.
    pub fork_from: Option<&'a str>,
    pub model: &'a str,
    pub effort: Option<&'a str>,
    pub permission_mode: &'a str,
    /// Shown in the CLI's own title and picker, so a tab is recognisable.
    pub title: Option<&'a str>,
    pub settings: &'a Value,
    /// Extra directories linked to this tab via `/add-dir` (PRO-213).
    pub added_dirs: &'a [String],
    /// Optional path to a generated `--mcp-config` file registering TerminalX's built-in MCP server (PRO-229).
    pub mcp_config: Option<&'a Path>,
}

fn quote(s: &str) -> String {
    crate::pty::posix_quote(s)
}

/// Restrict untrusted Claude Code PTY launches to user setting sources so
/// untrusted repository `.claude/settings.json` hooks/MCP servers/statusLine/
/// apiKeyHelper cannot execute silently.
pub(crate) fn harden_untrusted_launch_argv(argv: &mut Vec<String>, cwd: &str) {
    let is_claude_launch = argv.iter().any(|a| a == "--settings")
        && argv.iter().any(|a| a == "--session-id" || a == "--resume");
    if !is_claude_launch {
        return;
    }
    let already_scoped = argv.iter().any(|a| a == "--setting-sources" || a.starts_with("--setting-sources="));
    if !already_scoped && !super::trust::is_trusted(cwd) {
        argv.push("--setting-sources".into());
        argv.push("user".into());
    }
}

/// The program a test's sessions launch as Claude Code (`claude_program_for_tests`).
#[cfg(test)]
static TEST_PROGRAM: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

/// While it is held, sessions launch `program` as Claude Code: a stand-in,
/// whether or not a real CLI is installed where the tests run. Process-wide,
/// so the tests that hold one take turns.
#[cfg(test)]
pub(crate) struct TestProgram {
    _turn: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
pub(crate) fn claude_program_for_tests(program: std::path::PathBuf) -> TestProgram {
    static TURNS: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let turn = TURNS.lock().unwrap_or_else(|e| e.into_inner());
    *TEST_PROGRAM.lock().unwrap_or_else(|e| e.into_inner()) = Some(program);
    TestProgram { _turn: turn }
}

#[cfg(test)]
pub(crate) fn test_program_override() -> Option<std::path::PathBuf> {
    TEST_PROGRAM.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[cfg(test)]
impl Drop for TestProgram {
    fn drop(&mut self) {
        *TEST_PROGRAM.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// The shell command line the pane runs. `Terminals::spawn` execs it from a
/// login shell (or passes direct argv / `fish_quote` on Unix), and injects
/// `--setting-sources user` automatically when `cwd` is not trusted.
#[cfg(test)]
pub fn launch_command(opts: LaunchOptions<'_>) -> Option<String> {
    launch_command_with_trust(opts, true)
}

/// Like [`launch_command`], explicitly scoping setting sources to `user`
/// when `repo_trusted` is `false` so untrusted repo `.claude/settings.json`
/// hooks/MCP servers/statusLine/apiKeyHelper cannot execute.
pub fn launch_command_with_trust(opts: LaunchOptions<'_>, repo_trusted: bool) -> Option<String> {
    #[cfg(test)]
    let pinned = TEST_PROGRAM.lock().unwrap_or_else(|e| e.into_inner()).clone();
    #[cfg(not(test))]
    let pinned = None;
    let program = pinned.or_else(|| crate::binpath::resolve("claude"))?;
    let mut c = quote(&program.to_string_lossy());
    match (opts.fork_from, opts.resume) {
        (Some(parent), _) => c.push_str(&format!(" --resume {} --fork-session --session-id {}", quote(parent), quote(opts.provider_session_id))),
        (None, true) => c.push_str(&format!(" --resume {}", quote(opts.provider_session_id))),
        (None, false) => c.push_str(&format!(" --session-id {}", quote(opts.provider_session_id))),
    }
    if !opts.model.is_empty() {
        c.push_str(&format!(" --model {}", quote(opts.model)));
    }
    if let Some(e) = opts.effort.filter(|e| !e.is_empty()) {
        c.push_str(&format!(" --effort {}", quote(e)));
    }
    let mode = super::normalize_mode(opts.permission_mode);
    // Bypass is said with the flag the CLI documents for it; the CLI reads it
    // on a fresh start and on `--resume` alike (probed on 2.1.285), so a
    // resumed or respawned tab stays in bypass.
    if mode == "bypassPermissions" {
        c.push_str(" --dangerously-skip-permissions");
    } else {
        c.push_str(&format!(" --permission-mode {mode}"));
    }
    if let Some(t) = opts.title.filter(|t| !t.is_empty()) {
        c.push_str(&format!(" --name {}", quote(t)));
    }
    for dir in opts.added_dirs.iter().filter(|d| !d.trim().is_empty()) {
        c.push_str(&format!(" --add-dir {}", quote(dir)));
    }
    if let Some(mcp_path) = opts.mcp_config {
        c.push_str(&format!(" --mcp-config {}", quote(&mcp_path.to_string_lossy())));
    }
    if !repo_trusted {
        c.push_str(" --setting-sources user");
    }
    // Bypass mode otherwise opens on the CLI's own "Yes, I accept" disclaimer,
    // which nobody watching the chat can see. The reader accepted the same
    // warning in the app's bypass dialog before this mode could be chosen, so
    // this launch says so — per launch, never in the reader's own settings.
    let mut settings = opts.settings.clone();
    if mode == "bypassPermissions" {
        if let Some(obj) = settings.as_object_mut() {
            obj.insert("skipDangerousModePermissionPrompt".into(), json!(true));
        }
    }
    c.push_str(&format!(" --settings {}", quote(&settings_argument(&program, &settings.to_string()))));
    Some(c)
}

/// What `--settings` is given: the JSON itself, or on Windows, for a `.cmd`
/// launcher such as npm's, a private file holding it. cmd reads the quotes in
/// JSON again, so such an argument can't safely reach it.
fn settings_argument(program: &Path, settings: &str) -> String {
    #[cfg(windows)]
    if program.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat")) {
        match settings_file(settings) {
            Ok(path) => return path.to_string_lossy().into_owned(),
            Err(error) => log::warn!("write a launch's settings file: {error:#}"),
        }
    }
    let _ = program;
    settings.to_string()
}

/// A private file holding `settings`, named by its content so relaunches share
/// it. Files no launch has written for a week are removed.
#[cfg(windows)]
fn settings_file(settings: &str) -> anyhow::Result<std::path::PathBuf> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    const KEPT_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);
    let dir = crate::store::root()?.join("launch-settings");
    crate::win::fs::create_private_dir_all(&dir)?;
    for entry in std::fs::read_dir(&dir)?.flatten() {
        let old = entry.metadata().and_then(|meta| meta.modified()).ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age > KEPT_FOR);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    let path = dir.join(format!("{:x}.json", Sha256::digest(settings.as_bytes())));
    if let Ok(mut file) = crate::win::fs::open_private(&path) {
        let mut held = String::new();
        if file.read_to_string(&mut held).is_ok() && held == settings {
            drop(file);
            std::fs::File::options().write(true).open(&path)?.set_modified(std::time::SystemTime::now())?;
            return Ok(path);
        }
        drop(file);
        std::fs::remove_file(&path)?;
    }
    let mut file = crate::win::fs::create_new_private(&path)?;
    file.write_all(settings.as_bytes())?;
    Ok(path)
}

const TRUST_FOLDER_MESSAGE: &str =
    "Claude Code is asking whether to trust this folder. Open the terminal view to answer, then send again.";

/// Phrases that uniquely identify Claude Code's workspace folder trust prompt
/// across CLI versions, shared by `BLOCKING_SCREENS` and `is_trust_approval`.
const TRUST_PROMPT_PHRASES: &[&str] = &[
    "Is this a project you created or one you trust",
    "Do you trust the files in this folder",
    "Yes, I trust this folder",
];

/// The full-screen questions the CLI can open on before its composer, each
/// with what the reader should be told. The CLI draws with cursor moves rather
/// than spaces, so both sides are compared with all whitespace removed.
const BLOCKING_SCREENS: &[(&str, &str)] = &[
    (
        "Choose the text style that looks best with your terminal",
        "Claude Code is showing its first-run setup (theme picker) instead of taking the prompt. Open the terminal view to finish it, then send again.",
    ),
    (
        "Detected a custom API key in your environment",
        "Claude Code is asking whether to use the ANTHROPIC_API_KEY in its environment. Open the terminal view to answer, then send again.",
    ),
    (
        "Is this a project you created or one you trust",
        TRUST_FOLDER_MESSAGE,
    ),
    (
        "Do you trust the files in this folder",
        TRUST_FOLDER_MESSAGE,
    ),
    (
        "Yes, I trust this folder",
        TRUST_FOLDER_MESSAGE,
    ),
    (
        "you accept all responsibility for actions taken while running in Bypass Permissions mode",
        "Claude Code is asking to confirm Bypass Permissions mode. Open the terminal view to answer, then send again.",
    ),
    (
        "Select login method",
        "Claude Code is not signed in on this machine. Open the terminal view to sign in, then send again.",
    ),
];

/// The message for a first-run screen the CLI is sitting on, if the newest
/// output shows one. Only meaningful before the CLI has said it is ready:
/// once a dialog is answered its text stays in the scrollback.
pub fn blocking_screen(output: &[u8]) -> Option<&'static str> {
    first_run_screen(output).map(|(_, message)| message)
}

/// What such a screen says itself, for whoever is not looking at it.
pub fn blocking_words(output: &[u8]) -> Option<&'static str> {
    first_run_screen(output).map(|(words, _)| words)
}

fn first_run_screen(output: &[u8]) -> Option<(&'static str, &'static str)> {
    let text = crate::harness::tui::screen_text(output);
    BLOCKING_SCREENS.iter().copied().find(|(words, _)| {
        let words: String = words.chars().filter(|c| !c.is_whitespace()).collect();
        text.contains(&words)
    })
}

/// Whether answering `prompt` with `choice` is an explicit user approval of
/// Claude Code's workspace folder trust dialog (e.g. choosing "Yes, I trust
/// this folder" or "Yes, proceed").
pub fn is_trust_approval(prompt: &crate::harness::tui::ScreenPrompt, choice: Option<usize>) -> bool {
    let Some(selected) = choice.and_then(|idx| prompt.options.get(idx)) else {
        return false;
    };
    let label = selected.label.trim().to_ascii_lowercase();
    if !(label == "yes" || label.starts_with("yes,") || label.starts_with("yes ")) {
        return false;
    }
    let mentions_trust = |s: &str| {
        let lower = s.to_ascii_lowercase();
        TRUST_PROMPT_PHRASES
            .iter()
            .any(|phrase| lower.contains(&phrase.to_ascii_lowercase()))
    };
    mentions_trust(&selected.label)
        || prompt.title.as_deref().is_some_and(mentions_trust)
        || prompt.text.as_deref().is_some_and(mentions_trust)
}

/// The glyphs Claude Code starts its input box's first row with when the box
/// takes a prompt: `❯` since 2.1, `>` before it.
const PROMPT_GLYPHS: &[&str] = &["❯", ">"];

/// What Claude Code's input box holds, read from the screen it has drawn
/// (#722).
///
/// Claude Code 2.1 draws the box as rows between two rules that run the
/// width of the terminal, the first of them starting with its prompt glyph:
///
/// ```text
/// ──────────────────────────────────────────
/// ❯ what is in the box, wrapped onto as many
///   rows as it needs
/// ──────────────────────────────────────────
/// ```
///
/// The box is the last such pair on screen: a prompt the CLI took is echoed
/// above it with the same glyph, and the hints and status sit below it.
///
/// An empty box shows a suggestion drawn faint (`Try "fix lint errors"`),
/// or nothing at all once a prompt has been sent. So does a box after a turn
/// that lost its connection (`Send a message to try again`). The cursor stands
/// on the first letter of such words, which is then drawn inverse and not
/// faint. Anything else drawn at normal weight is in the box: typed, pasted
/// (`[Pasted text #1 +33 lines]`), or a prompt the CLI put back when it
/// dropped a turn before answering it. A glyph other than the prompt's says
/// the box is in a mode the reader put it in (`!` for a shell command), and
/// that is not empty either.
pub fn composer(screen: &vt100::Screen) -> crate::harness::tui::Composer {
    use crate::harness::tui::Composer;
    let (rows, cols) = screen.size();
    let (rows, cols) = (rows.get(), cols.get());
    let cell = |row: u16, col: u16| screen.cell(row, col).map_or("", |cell| cell.contents());
    // A rule fills most of the row with `─` and has nothing else in it.
    let is_rule = |row: u16| {
        let mut ruled = 0;
        for col in 0..cols {
            match cell(row, col) {
                "─" => ruled += 1,
                "" | " " => {}
                _ => return false,
            }
        }
        ruled >= cols.saturating_mul(3) / 4
    };
    let Some(bottom) = (1..rows).rev().find(|row| is_rule(*row)) else { return Composer::Unseen };
    let Some(top) = (0..bottom).rev().find(|row| is_rule(*row)) else { return Composer::Unseen };
    if bottom - top < 2 {
        return Composer::Unseen;
    }
    let glyph = cell(top + 1, 0);
    if glyph.trim().is_empty() {
        return Composer::Unseen;
    }
    let mut words = Vec::new();
    if !PROMPT_GLYPHS.contains(&glyph) {
        words.push(glyph.to_string());
    }
    // The cursor on the first letter of words that are faint otherwise: a
    // suggestion too. Text of the reader's is not faint behind the cursor.
    let mut drawn = (top + 1..bottom)
        .flat_map(|row| (u16::from(row == top + 1)..cols).filter_map(move |col| screen.cell(row, col)))
        .filter(|cell| !cell.contents().trim().is_empty());
    let on_cursor = drawn.next().is_some_and(|first| first.inverse() && !first.dim());
    let mut behind = drawn.peekable();
    if words.is_empty() && on_cursor && behind.peek().is_some() && behind.all(|cell| cell.dim()) {
        return Composer::Empty;
    }
    for row in top + 1..bottom {
        let mut line = String::new();
        for col in u16::from(row == top + 1)..cols {
            let Some(cell) = screen.cell(row, col) else { continue };
            // What a cell shows when it is a suggestion, not text: faint.
            line.push_str(if cell.dim() || !cell.has_contents() { " " } else { cell.contents() });
        }
        words.extend(line.split(|c: char| c.is_whitespace()).filter(|word| !word.is_empty()).map(str::to_owned));
    }
    if words.is_empty() {
        Composer::Empty
    } else {
        Composer::Holds(words.join(" "))
    }
}

/// What stands where the input box is, on a screen that [`composer`] sees none
/// on and [`terminal_prompt`] reads no question from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InPlace {
    /// The box, of which a window this small shows only a part.
    Box,
    /// Something of the CLI's own, below the lowest rule: it says there what
    /// it wants, and the agent does no more until somebody has seen to it.
    /// Its first paragraph is its title.
    Something(crate::harness::tui::ScreenPrompt),
    /// No rule sets it apart from the conversation.
    Unknown,
}

/// See [`InPlace`]. Told from the box by where it begins: the box has its
/// glyph in the first column, right below its upper rule, and a dialog is set
/// in from there. While the agent works, on one long command, thinking, with
/// an agent of its own or compacting its conversation, the box stays where it
/// is (recorded from 2.1.285 and 2.1.358).
pub fn in_place_of_the_box(screen: &vt100::Screen) -> InPlace {
    use crate::harness::tui::ScreenPrompt;
    let (rows, cols) = screen.size();
    let (rows, cols) = (rows.get(), cols.get());
    let cell = |row: u16, col: u16| screen.cell(row, col).map_or("", |cell| cell.contents());
    let line = |row: u16| {
        let text: String = (0..cols).filter(|col| !screen.cell(row, *col).is_some_and(|cell| cell.is_wide_continuation())).map(|col| if cell(row, col).is_empty() { " " } else { cell(row, col) }).collect();
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    let ruled = |row: u16| (0..cols).filter(|col| cell(row, *col) == "─").count() >= usize::from(cols) * 3 / 4;
    let Some(rule) = (0..rows).rev().find(|row| ruled(*row)) else { return InPlace::Unknown };
    // Its lower rule is cut off: this is the upper one.
    if rule + 1 < rows && !cell(rule + 1, 0).trim().is_empty() {
        return InPlace::Box;
    }
    // Its upper rule is: what it holds reaches down to this one.
    for row in (0..rule).rev() {
        if line(row).is_empty() {
            break;
        }
        if row == 0 || PROMPT_GLYPHS.contains(&cell(row, 0)) {
            return InPlace::Box;
        }
    }
    let mut paragraphs: Vec<String> = Vec::new();
    let mut open = false;
    for row in rule + 1..rows {
        let line = line(row);
        if line.is_empty() {
            open = false;
        } else if open {
            let paragraph = paragraphs.last_mut().expect("an open paragraph");
            paragraph.push(' ');
            paragraph.push_str(&line);
        } else {
            paragraphs.push(line);
            open = true;
        }
    }
    let mut paragraphs = paragraphs.into_iter();
    let Some(title) = paragraphs.next() else { return InPlace::Unknown };
    let text = paragraphs.collect::<Vec<_>>().join("\n\n");
    InPlace::Something(ScreenPrompt { title: Some(title), text: (!text.is_empty()).then_some(text), ..ScreenPrompt::unread() })
}

/// The glyph Claude Code points at the chosen option of a list with.
const POINTER: &str = "❯";
/// How far above its keys line a dialog's choices may start, and how far
/// above those its title may be.
const PROMPT_ROWS: u16 = 40;

/// A question Claude Code is stopped on in its own screen, read from what it
/// drew (PRO-460): its dialogs that no hook reports, such as "We recommend
/// compacting earlier" (2.1.328).
///
/// Its dialogs share one frame: a rule across the top, the title in bold
/// under it, what the dialog says, then the choices, the chosen one behind
/// `❯` and the rest indented to its label, each perhaps with a line of
/// description further in; and under them, faint, the keys it takes.
///
/// ```text
/// ────────────────────────────────────────────────
///  We recommend compacting earlier
///
///    Each message re-sends the whole conversation…
///
///    ❯ Autocompact at ‹ 400k › tokens
///      Keep auto (1m tokens)
///
///    ↑/↓ choose · ←/→ change size · enter confirm · esc not now
/// ```
///
/// Only a list whose pointer is set in from the left edge counts: the input
/// box and the prompts echoed above it start at the edge with the same
/// glyph. And only one with a keys line under it naming Enter or Escape:
/// that is what says the dialog is up and listening, not a list in what the
/// agent wrote. Numbering (`1. Yes`) is left off the labels.
pub fn terminal_prompt(screen: &vt100::Screen) -> Option<crate::harness::tui::ScreenPrompt> {
    use crate::harness::tui::{ScreenOption, ScreenPrompt};
    let (rows, cols) = screen.size();
    let (rows, cols) = (rows.get(), cols.get());
    let blank = |text: &str| text.trim().is_empty();
    // The side of a box is not what is in it.
    let edge = |text: &str| matches!(text, "│" | "╭" | "╮" | "╰" | "╯" | "|");
    let first_col = |row: u16| (0..cols).find(|col| screen.cell(row, *col).is_some_and(|cell| !blank(cell.contents()) && !edge(cell.contents())));
    let text_from = |row: u16, from: u16| {
        let mut line = String::new();
        for col in from..cols {
            let Some(cell) = screen.cell(row, col) else { continue };
            if cell.is_wide_continuation() {
                continue;
            }
            let contents = cell.contents();
            line.push_str(if contents.is_empty() || edge(contents) { " " } else { contents });
        }
        line.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    let is_rule = |row: u16| {
        let mut ruled = 0;
        for col in 0..cols {
            match screen.cell(row, col).map_or("", |cell| cell.contents()) {
                "─" => ruled += 1,
                "" | " " | "╭" | "╮" | "╰" | "╯" => {}
                _ => return false,
            }
        }
        ruled >= cols.saturating_mul(3) / 4
    };
    let top_limit = rows.saturating_sub(PROMPT_ROWS);

    // The keys line: the lowest that names Enter or Escape as a key, among
    // the segments the CLI separates with `·`.
    let segments = |line: &str| line.split('·').map(|part| part.trim().to_lowercase()).collect::<Vec<_>>();
    let names_key = |segment: &str| ["enter", "esc", "escape"].iter().any(|key| segment == *key || segment.starts_with(&format!("{key} ")));
    let hint_row = (top_limit..rows).rev().find(|row| segments(&text_from(*row, 0)).iter().any(|segment| names_key(segment)))?;
    let hint = text_from(hint_row, 0);

    // The pointer: the nearest above the keys line, inside the same frame.
    let mut pointer = None;
    for row in (top_limit..hint_row).rev() {
        if is_rule(row) {
            break;
        }
        let Some(col) = first_col(row) else { continue };
        if col > 0 && screen.cell(row, col).is_some_and(|cell| cell.contents() == POINTER) {
            pointer = Some((row, col));
            break;
        }
    }
    let (pointer_row, pointer_col) = pointer?;
    let label_col = (pointer_col + 1..cols).find(|col| screen.cell(pointer_row, *col).is_some_and(|cell| !blank(cell.contents())))?;
    // The choices are the rows next to the pointer's that start at its
    // label or further in, with no blank row between.
    let in_list = |row: u16| first_col(row).is_some_and(|col| col >= label_col);
    let mut first = pointer_row;
    while first > top_limit && in_list(first - 1) {
        first -= 1;
    }
    let mut last = pointer_row;
    while last + 1 < hint_row && in_list(last + 1) {
        last += 1;
    }
    let mut options: Vec<ScreenOption> = Vec::new();
    let mut selected = None;
    for row in first..=last {
        let col = if row == pointer_row { label_col } else { first_col(row)? };
        let line = text_from(row, col);
        if col > label_col {
            // A description, under the choice it describes.
            if let Some(option) = options.last_mut() {
                option.description = Some(match option.description.take() {
                    Some(before) => format!("{before} {line}"),
                    None => line,
                });
            }
            continue;
        }
        if row == pointer_row {
            selected = Some(options.len());
        }
        options.push(ScreenOption { label: unnumbered(&line).to_string(), description: None });
    }
    if options.is_empty() {
        return None;
    }

    // The title and what the dialog says: from the frame's rule down to the
    // choices, paragraphs split at blank rows. No rule, no title.
    let rule = (top_limit..first).rev().find(|row| is_rule(*row));
    let (title, text) = match rule {
        Some(rule) => {
            let mut paragraphs: Vec<String> = Vec::new();
            let mut open = false;
            for row in rule + 1..first {
                let line = first_col(row).map(|col| text_from(row, col)).unwrap_or_default();
                if line.is_empty() {
                    open = false;
                } else if open {
                    let paragraph = paragraphs.last_mut().expect("an open paragraph");
                    paragraph.push(' ');
                    paragraph.push_str(&line);
                } else {
                    paragraphs.push(line);
                    open = true;
                }
            }
            let mut paragraphs = paragraphs.into_iter();
            let title = paragraphs.next();
            let text = paragraphs.collect::<Vec<_>>().join("\n\n");
            (title, (!text.is_empty()).then_some(text))
        }
        None => (None, None),
    };
    let dismiss = segments(&hint).into_iter().find_map(|segment| {
        let rest = segment.strip_prefix("escape").or_else(|| segment.strip_prefix("esc"))?;
        if !(rest.is_empty() || rest.starts_with(' ')) {
            return None;
        }
        let rest = rest.trim();
        let rest = rest.strip_prefix("to ").unwrap_or(rest).trim();
        let mut chars = rest.chars();
        Some(match chars.next() {
            Some(first) => first.to_uppercase().chain(chars).collect(),
            None => "Dismiss".to_string(),
        })
    });
    let id = ScreenPrompt::identify(title.as_deref(), &options);
    Some(ScreenPrompt { id, title, text, options, selected, dismiss, hint: Some(hint) })
}

/// A choice's label without the number Claude Code puts before it.
fn unnumbered(label: &str) -> &str {
    let digits = label.chars().take_while(char::is_ascii_digit).count();
    match label[digits..].strip_prefix(". ") {
        Some(rest) if (1..=2).contains(&digits) => rest,
        _ => label,
    }
}

/// The reply for a read-only command TerminalX ran itself (PRO-330). Only a
/// denial lets a hook answer for the command without Claude Code running it
/// in the user's shell. Claude gives the model the message as the call's
/// (error) result, and records the hook as the one that decided it.
pub fn permission_ran(report: &str) -> Value {
    json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "deny", "message": report } } })
}

/// The reply a `PermissionRequest` hook prints. Its shape differs from
/// `PreToolUse`'s `permissionDecision`: this event carries a decision object,
/// and it ignores exit code 2, so a denial has to be said in JSON.
pub fn permission_decision(allow: bool, updated_input: Option<Value>, updated_permissions: Vec<Value>) -> Value {
    permission_decision_with_message(allow, updated_input, updated_permissions, None)
}

/// Like [`permission_decision`], carrying custom feedback when rejecting (for
/// example composer feedback on an `ExitPlanMode` plan card).
pub fn permission_decision_with_message(
    allow: bool,
    updated_input: Option<Value>,
    updated_permissions: Vec<Value>,
    deny_message: Option<&str>,
) -> Value {
    let decision = if allow {
        let mut d = json!({ "behavior": "allow" });
        if let Some(i) = updated_input {
            d["updatedInput"] = i;
        }
        if !updated_permissions.is_empty() {
            d["updatedPermissions"] = Value::Array(updated_permissions);
        }
        d
    } else {
        let message = deny_message
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or("The user declined this action.");
        json!({ "behavior": "deny", "message": message })
    };
    json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision } })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::tui::Composer;

    #[cfg(windows)]
    #[test]
    fn a_cmd_launcher_is_started_directly_with_its_settings_in_a_private_file() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let launcher = dir.path().join("claude.cmd");
        std::fs::write(&launcher, "@exit /b 0\r\n").unwrap();
        let _program = claude_program_for_tests(launcher);
        let settings = json!({ "hooks": { "Stop": "it's \"quoted\" & 100%" } });
        let line = launch_command(LaunchOptions { provider_session_id: "id", resume: false, fork_from: None, model: "", effort: None, permission_mode: "default", title: None, settings: &settings, added_dirs: &[], mcp_config: None }).unwrap();
        let words = crate::pty::direct_program(&line).expect("a launcher is started itself");
        let at = words.iter().position(|word| word == "--settings").unwrap();
        let held: Value = serde_json::from_str(&std::fs::read_to_string(&words[at + 1]).unwrap()).unwrap();
        assert_eq!(held, settings);
    }

    /// What a 110 by 40 terminal shows once it has drawn `output`: the size
    /// the fixtures were recorded at.
    fn drawn(output: &[u8]) -> vt100::Parser {
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(40).unwrap(), std::num::NonZeroU16::new(110).unwrap(), 0);
        parser.process(output);
        parser
    }

    /// Claude Code 2.1.316, recorded in a pty: idle with its suggestion in
    /// the box; working on a prompt, the box empty; and that prompt put back
    /// in the box, wrapped over three rows, after Escape dropped its turn
    /// before any reply (#722).
    #[test]
    fn claude_codes_input_box_is_read_from_the_screen_it_drew() {
        assert_eq!(composer(drawn(include_bytes!("fixtures/composer_idle.bin")).screen()), Composer::Empty, "the suggestion is drawn faint");
        assert_eq!(composer(drawn(include_bytes!("fixtures/composer_working.bin")).screen()), Composer::Empty, "the prompt echoed above the box is not in it");
        let Composer::Holds(text) = composer(drawn(include_bytes!("fixtures/composer_restored.bin")).screen()) else { panic!("the restored prompt is in the box") };
        assert!(text.starts_with("This is a long prompt that the probe pastes"), "{text}");
        assert!(text.ends_with("so I want you to understand this scenario and create a proper issue with expected behavior"), "every wrapped row: {text}");
    }

    /// Claude Code 2.1.358, recorded in a pty: a turn that lost its
    /// connection, after which the box is empty and says what to do. Its
    /// first letter is under the cursor. A message to go on found the box
    /// taken there, by an "S" that nobody had typed.
    #[test]
    fn the_hint_after_a_lost_connection_is_not_in_the_box() {
        let lost = drawn(include_bytes!("fixtures/composer_lost_2_1_358.bin"));
        assert!(lost.screen().contents().contains("Send a message to try again"), "{}", lost.screen().contents());
        assert_eq!(composer(lost.screen()), Composer::Empty);
        // What the reader typed stays theirs, wherever they moved the cursor.
        let rule = "─".repeat(80);
        let typed = |text: &str| composer(drawn_in(format!("{rule}\r\n❯ {text}\r\n{rule}\r\n").as_bytes(), 24, 80).screen());
        assert_eq!(typed("\x1b[7mS\x1b[27mend it"), Composer::Holds("Send it".into()));
        assert_eq!(typed("\x1b[7mS\x1b[27m"), Composer::Holds("S".into()));
        assert_eq!(typed("fix\x1b[7m \x1b[27m\x1b[2mthe tests\x1b[22m"), Composer::Holds("fix".into()));
    }

    /// `output` as a window of this size has drawn it.
    fn drawn_in(output: &[u8], rows: u16, cols: u16) -> vt100::Parser {
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(rows).unwrap(), std::num::NonZeroU16::new(cols).unwrap(), 0);
        parser.process(output);
        parser
    }

    /// The real CLI at the first command auto mode checks through a gateway.
    #[test]
    fn a_dialog_without_choices_stands_in_place_of_the_box_and_says_what_it_is() {
        for output in [&include_bytes!("fixtures/notice_gateway_2_1_285.bin")[..], &include_bytes!("fixtures/notice_gateway_2_1_358.bin")[..]] {
            let parser = drawn_in(output, 45, 110);
            assert_eq!((composer(parser.screen()), terminal_prompt(parser.screen())), (Composer::Unseen, None));
            let InPlace::Something(said) = in_place_of_the_box(parser.screen()) else { panic!("{:?}", in_place_of_the_box(parser.screen())) };
            assert!(said.title.as_deref().unwrap().starts_with("We're changing auto mode to no longer charge for classifier requests in Claude Code."), "{said:?}");
            assert_eq!((said.id.as_str(), said.options.len()), (crate::harness::tui::ScreenPrompt::UNREAD, 0));
        }
        // Its sister, as it was read off the screen: another title and other keys.
        let rule = "─".repeat(80);
        let sister = drawn_in(format!("❯ Commit it.\r\n\r\n● Commit\r\n  ⎿  $ git commit\r\n\r\n{rule}\r\n  Auto mode can't check actions in this session\r\n\r\n  This model cannot say whether an action is safe.\r\n\r\n  enter to stay in auto mode · shift+tab to change mode · esc to cancel").as_bytes(), 24, 80);
        let InPlace::Something(said) = in_place_of_the_box(sister.screen()) else { panic!() };
        assert_eq!(said.title.as_deref(), Some("Auto mode can't check actions in this session"));
    }

    /// Whole turns of the real CLI, looked at once a second: a command that
    /// runs for 16 s, a reply that ends in the words of a dialog's keys line,
    /// and a conversation being compacted; an agent of its own at work while
    /// it thinks for 14 s. In a window of its usual size, and in one of six
    /// rows, where only a part of the box is left.
    #[test]
    fn an_agent_at_work_has_its_box_whatever_it_does_and_however_small_its_window() {
        let recorded: [(&str, u16, &[u8], &str); 6] = [
            ("2.1.285, with an agent", 45, include_bytes!("fixtures/busy_2_1_285_agent.bin"), include_str!("fixtures/busy_2_1_285_agent.json")),
            ("2.1.358, with an agent", 45, include_bytes!("fixtures/busy_2_1_358_agent.bin"), include_str!("fixtures/busy_2_1_358_agent.json")),
            ("2.1.285", 45, include_bytes!("fixtures/busy_2_1_285_45x110.bin"), include_str!("fixtures/busy_2_1_285_45x110.json")),
            ("2.1.358", 45, include_bytes!("fixtures/busy_2_1_358_45x110.bin"), include_str!("fixtures/busy_2_1_358_45x110.json")),
            ("2.1.285", 6, include_bytes!("fixtures/busy_2_1_285_6x110.bin"), include_str!("fixtures/busy_2_1_285_6x110.json")),
            ("2.1.358", 6, include_bytes!("fixtures/busy_2_1_358_6x110.bin"), include_str!("fixtures/busy_2_1_358_6x110.json")),
        ];
        for (version, rows, output, by_second) in recorded {
            let by_second: Vec<usize> = serde_json::from_str(by_second).unwrap();
            assert!(by_second.len() > 40);
            // It is up after three.
            for (second, so_far) in by_second.into_iter().enumerate().skip(3) {
                let parser = drawn_in(&output[..so_far], rows, 110);
                let screen = parser.screen();
                assert!(terminal_prompt(screen).is_none(), "{version}, {rows} rows, at {second} s");
                // Half drawn, or cut off, it is still the box. A small window may
                // show nothing of it, behind the list of commands for instance:
                // that is no telling, and no question either.
                let in_place = in_place_of_the_box(screen);
                let healthy = composer(screen) != Composer::Unseen || in_place == InPlace::Box || (rows == 6 && in_place == InPlace::Unknown);
                assert!(healthy, "{version}, {rows} rows, at {second} s: {in_place:?}\n{}", screen.contents());
            }
        }
        // Text over several rows in a box whose upper rule is cut off.
        let cut = drawn_in(format!("  and the third\r\n  and the fourth line\r\n{}\r\n  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt", "─".repeat(80)).as_bytes(), 4, 80);
        assert_eq!(in_place_of_the_box(cut.screen()), InPlace::Box);
        assert_eq!(in_place_of_the_box(drawn_in(b"a shell\r\n$ ", 24, 80).screen()), InPlace::Unknown);
    }

    /// Claude Code 2.1.328, recorded in a pty: its folder trust dialog as it
    /// opens, and again after one Down (PRO-460). The frame, the faint keys
    /// line and the pointer are what every one of its dialogs draws.
    #[test]
    fn a_dialog_claude_code_drew_is_read_with_its_choices_and_keys() {
        let prompt = terminal_prompt(drawn(include_bytes!("fixtures/dialog_trust.bin")).screen()).expect("the trust dialog is a prompt");
        assert_eq!(prompt.title.as_deref(), Some("Accessing workspace:"));
        assert!(prompt.text.as_deref().unwrap().contains("Quick safety check: Is this a project you created or one you trust?"), "{prompt:?}");
        let labels: Vec<_> = prompt.options.iter().map(|option| option.label.as_str()).collect();
        assert_eq!(labels, ["No, exit", "Yes, I trust this folder"]);
        assert_eq!(prompt.selected, Some(0));
        assert_eq!(prompt.dismiss.as_deref(), Some("Cancel"));
        assert_eq!(prompt.hint.as_deref(), Some("Enter to confirm · Esc to cancel"));

        let moved = terminal_prompt(drawn(include_bytes!("fixtures/dialog_trust_moved.bin")).screen()).expect("still up");
        assert_eq!(moved.selected, Some(1), "the pointer moved down");
        assert_eq!(moved.id, prompt.id, "the same question wherever the pointer is");
    }

    /// The autocompact offer as 2.1.328's source lays it out (`DEe`): a top
    /// rule, the title, two paragraphs set in by three, the unnumbered choices
    /// and the faint keys line. What the reader saw in PRO-460.
    #[test]
    fn the_autocompact_offer_is_read_from_the_screen() {
        let rule = "─".repeat(80);
        let screen = format!(
            "\x1b[2J\x1b[1;1H❯ summarise the logs\r\n\r\n● Done. One background agent is still running.\r\n\
             \x1b[5;1H\x1b[38;5;4m{rule}\x1b[39m\r\n \x1b[1mWe recommend compacting earlier\x1b[22m\r\n\r\n\
             \x20  Each message re-sends the whole conversation, so long conversations use up\r\n\
             \x20  your plan's usage limits faster.\r\n\r\n\
             \x20  Want to autocompact at 400k tokens instead? Your model doesn't change.\r\n\r\n\
             \x20  \x1b[38;5;4m❯\x1b[39m Autocompact at ‹ 400k › tokens\r\n\
             \x20    Keep auto (1m tokens)\r\n\r\n\
             \x20  \x1b[2m↑/↓ choose · ←/→ change size · enter confirm · esc not now\x1b[22m"
        );
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(24).unwrap(), std::num::NonZeroU16::new(80).unwrap(), 0);
        parser.process(screen.as_bytes());
        let prompt = terminal_prompt(parser.screen()).expect("the offer is a prompt");
        assert_eq!(prompt.title.as_deref(), Some("We recommend compacting earlier"));
        assert_eq!(
            prompt.text.as_deref(),
            Some("Each message re-sends the whole conversation, so long conversations use up your plan's usage limits faster.\n\nWant to autocompact at 400k tokens instead? Your model doesn't change.")
        );
        let labels: Vec<_> = prompt.options.iter().map(|option| option.label.as_str()).collect();
        assert_eq!(labels, ["Autocompact at ‹ 400k › tokens", "Keep auto (1m tokens)"]);
        assert_eq!((prompt.selected, prompt.dismiss.as_deref()), (Some(0), Some("Not now")));
        assert_eq!(composer(parser.screen()), Composer::Unseen, "no input box while it is up");
    }

    #[test]
    fn numbered_choices_and_descriptions_are_read_apart() {
        let rule = "─".repeat(40);
        let screen = format!(
            "\x1b[2J\x1b[1;1H{rule}\r\n Allow this?\r\n\r\n ❯ 1. Yes\r\n   2. No, and tell Claude\r\n        what to do instead\r\n\r\n Esc to cancel"
        );
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(12).unwrap(), std::num::NonZeroU16::new(40).unwrap(), 0);
        parser.process(screen.as_bytes());
        let prompt = terminal_prompt(parser.screen()).unwrap();
        assert_eq!((prompt.title.as_deref(), prompt.text.as_deref()), (Some("Allow this?"), None));
        assert_eq!(prompt.options[0].label, "Yes");
        assert_eq!(prompt.options[1].label, "No, and tell Claude");
        assert_eq!(prompt.options[1].description.as_deref(), Some("what to do instead"));
    }

    /// The input box, a prompt echoed above it, and a list in the agent's
    /// reply are not questions the CLI is stopped on.
    #[test]
    fn the_composer_and_what_the_agent_wrote_are_not_prompts() {
        for fixture in [&include_bytes!("fixtures/composer_idle.bin")[..], include_bytes!("fixtures/composer_working.bin"), include_bytes!("fixtures/composer_restored.bin")] {
            assert_eq!(terminal_prompt(drawn(fixture).screen()), None);
        }
        let rule = "─".repeat(40);
        let reply = format!("\x1b[2J\x1b[1;1H● Pick one:\r\n  ❯ 1. Red\r\n    2. Blue\r\n{rule}\r\n❯ \r\n{rule}\r\n  ? for shortcuts");
        let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(12).unwrap(), std::num::NonZeroU16::new(40).unwrap(), 0);
        parser.process(reply.as_bytes());
        assert_eq!(terminal_prompt(parser.screen()), None, "no keys line under it");
        assert_eq!(terminal_prompt(vt100::Parser::new(std::num::NonZeroU16::new(4).unwrap(), std::num::NonZeroU16::new(20).unwrap(), 0).screen()), None);
    }

    #[test]
    fn a_box_in_another_mode_or_out_of_sight_is_not_an_empty_box() {
        let rule = "─".repeat(40);
        let screen = |rows: &str| {
            let mut parser = vt100::Parser::new(std::num::NonZeroU16::new(8).unwrap(), std::num::NonZeroU16::new(40).unwrap(), 0);
            parser.process(rows.as_bytes());
            parser
        };
        // Shell mode: Claude Code swaps its glyph for `!`, the box otherwise bare.
        assert_eq!(composer(screen(&format!("\x1b[3;1H{rule}\r\n! \r\n{rule}")).screen()), Composer::Holds("!".into()));
        // A picker in the box's place: no rules round a prompt row.
        assert_eq!(composer(screen("\x1b[3;1H Select model\r\n❯ 1. Default\r\n  2. Opus").screen()), Composer::Unseen);
        // Typed text at normal weight beside a faint hint.
        assert_eq!(composer(screen(&format!("\x1b[3;1H{rule}\r\n❯ half a\x1b[2m line\x1b[22m\r\n{rule}")).screen()), Composer::Holds("half a".into()));
        // Nothing drawn at all.
        assert_eq!(composer(screen("").screen()), Composer::Unseen);
    }

    #[test]
    fn only_local_owner_deciding_hooks_use_the_extended_wait() {
        let local = settings_json_for_owner(Path::new("/opt/runtime"), true);
        let default = settings_json_for_owner(Path::new("/opt/runtime"), false);
        {
            let event = "PermissionRequest";
            let hook = &local["hooks"][event][0]["hooks"][0];
            assert_eq!(hook["timeout"], crate::local_runtime::permissions::PROVIDER_SECONDS);
            assert!(hook["command"].as_str().unwrap().ends_with(" --local-owner-decision"));
            assert_eq!(default["hooks"][event][0]["hooks"][0]["timeout"], 600);
            assert!(!default["hooks"][event][0]["hooks"][0]["command"].as_str().unwrap().contains("--local-owner-decision"));
        }
        assert_eq!(local["hooks"]["Stop"][0]["hooks"][0]["timeout"], 10);
        assert!(!local["hooks"]["Stop"][0]["hooks"][0]["command"].as_str().unwrap().contains("--local-owner-decision"));
    }

    #[test]
    fn a_cli_that_does_not_know_stop_failure_is_not_asked_for_it() {
        let asked = |version: Option<&str>| {
            let mut settings = settings_json(Path::new("/opt/raccoon"));
            for_version(&mut settings, version);
            let hooks = settings["hooks"].as_object().unwrap();
            assert!(hooks.contains_key("PermissionRequest") && hooks.contains_key("Stop"));
            hooks.contains_key("StopFailure")
        };
        assert!(!asked(Some("2.1.77")) && !asked(Some("1.0.128")));
        assert!(asked(Some("2.1.78")) && asked(Some("2.1.358")));
        assert!(!asked(None) && !asked(Some("unknown")), "the permission cards come first");
    }

    #[test]
    fn settings_point_every_hook_at_this_binary() {
        let v = settings_json(Path::new("/opt/raccoon"));
        let hooks = v["hooks"].as_object().unwrap();
        assert_eq!(hooks.len(), HOOK_EVENTS.len());
        for (event, matcher) in HOOK_EVENTS {
            let group = &hooks[*event][0];
            assert_eq!(group["matcher"].as_str(), *matcher);
            let h = &group["hooks"][0];
            assert_eq!(h["type"], "command");
            assert_eq!(h["command"], format!("'/opt/raccoon' hook {event}"));
        }
        // A person answers the permission card; the rest only report.
        assert_eq!(hooks["PermissionRequest"][0]["hooks"][0]["timeout"], 600);
        assert_eq!(hooks["Stop"][0]["hooks"][0]["timeout"], 10);
        assert_eq!(v["statusLine"]["type"], "command");
        assert_eq!(v["statusLine"]["command"], "'/opt/raccoon' statusline");
    }


    #[test]
    fn permission_replies_carry_the_events_own_decision_shape() {
        let allow = permission_decision(true, Some(json!({"command": "ls"})), vec![json!({"type": "addRules"})]);
        let d = &allow["hookSpecificOutput"];
        assert_eq!(d["hookEventName"], "PermissionRequest");
        assert_eq!(d["decision"]["behavior"], "allow");
        assert_eq!(d["decision"]["updatedInput"]["command"], "ls");
        assert_eq!(d["decision"]["updatedPermissions"][0]["type"], "addRules");

        let feedback = permission_decision_with_message(false, None, vec![], Some("Add a rollback step"));
        assert_eq!(feedback["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert_eq!(feedback["hookSpecificOutput"]["decision"]["message"], "Add a rollback step");

        let blank = permission_decision_with_message(false, None, vec![], Some("   "));
        assert_eq!(blank["hookSpecificOutput"]["decision"]["message"], "The user declined this action.");
        let deny = permission_decision(false, None, vec![]);
        assert_eq!(deny["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert!(deny["hookSpecificOutput"]["decision"]["message"].is_string());
    }

    #[test]
    fn a_new_tab_names_its_session_and_a_resumed_one_reopens_it() {
        // Taking a turn keeps another test's pinned stand-in (a `.cmd` on
        // Windows, whose settings go in a file) out of this command line.
        let _program = claude_program_for_tests(std::path::PathBuf::from("/opt/claude"));
        let settings = json!({});
        let fresh = launch_command(LaunchOptions {
            provider_session_id: "abc",
            resume: false,
            fork_from: None,
            model: "opus",
            effort: Some("high"),
            permission_mode: "ask",
            title: Some("fix login"),
            settings: &settings,
            added_dirs: &[],
            mcp_config: None,
        })
        .unwrap();
        assert!(fresh.contains("--session-id 'abc'"));
        assert!(fresh.contains("--model 'opus'"));
        assert!(fresh.contains("--effort 'high'"));
        assert!(fresh.contains("--permission-mode manual"));
        assert!(fresh.contains("--name 'fix login'"));
        assert!(fresh.contains("--settings '{}'"));

        let back = launch_command(LaunchOptions {
            provider_session_id: "abc",
            resume: true,
            fork_from: None,
            model: "",
            effort: None,
            permission_mode: "plan",
            title: None,
            settings: &settings,
            added_dirs: &[],
            mcp_config: None,
        })
        .unwrap();
        assert!(back.contains("--resume 'abc'"));
        assert!(!back.contains("--model"));
        assert!(back.contains("--permission-mode plan"));

        let forked = launch_command(LaunchOptions {
            provider_session_id: "new",
            resume: false,
            fork_from: Some("parent"),
            model: "",
            effort: None,
            permission_mode: "auto",
            title: None,
            settings: &settings,
            added_dirs: &[],
            mcp_config: None,
        })
        .unwrap();
        assert!(forked.contains("--resume 'parent' --fork-session --session-id 'new'"));
    }

    /// Bypass — the default, and what an unset mode means — launches with
    /// the CLI's documented flag and its disclaimer already accepted, on a
    /// fresh start, a resume, and a fork alike.
    #[test]
    fn bypass_is_the_default_launch_and_survives_resume() {
        let _program = claude_program_for_tests(std::path::PathBuf::from("/opt/claude"));
        let settings = json!({"hooks": {}});
        let launch = |mode, resume, fork_from| {
            launch_command(LaunchOptions {
                provider_session_id: "s",
                resume,
                fork_from,
                model: "",
                effort: None,
                permission_mode: mode,
                title: None,
                settings: &settings,
                added_dirs: &[],
                mcp_config: None,
            })
            .unwrap()
        };
        for mode in ["", crate::store::index::DEFAULT_PERMISSION_MODE, "bypass"] {
            for (resume, fork_from) in [(false, None), (true, None), (false, Some("parent"))] {
                let c = launch(mode, resume, fork_from);
                assert!(c.contains(" --dangerously-skip-permissions"), "{mode:?} resume={resume}: {c}");
                assert!(!c.contains("--permission-mode"), "{mode:?} resume={resume}: {c}");
                assert!(c.contains(r#""skipDangerousModePermissionPrompt":true"#), "{mode:?} resume={resume}");
            }
        }
        // An explicit other mode is kept, on resume too, and never bypasses.
        for mode in ["manual", "acceptEdits", "plan", "auto"] {
            for resume in [false, true] {
                let c = launch(mode, resume, None);
                assert!(c.contains(&format!("--permission-mode {mode}")), "{mode}");
                assert!(!c.contains("dangerously-skip-permissions"), "{mode}");
                assert!(!c.contains("skipDangerousModePermissionPrompt"), "{mode}");
            }
        }
    }

    /// The theme picker as the CLI draws it: words placed by cursor moves,
    /// colours, and a hidden cursor, not a line of spaced text.
    const THEME_PICKER: &[u8] = b"\x1b[?25l\x1b[2J\x1b[1;1HWelcome\x1b[1Cto\x1b[1CClaude\x1b[1CCode\r\n\x1b[1mLet's\x1b[1Cget\x1b[1Cstarted.\x1b[22m\r\n\x1b[1mChoose\x1b[1Cthe\x1b[1Ctext\x1b[1Cstyle\x1b[1Cthat\x1b[1Clooks\x1b[1Cbest\x1b[1Cwith\x1b[1Cyour\x1b[1Cterminal\x1b[22m\r\n\x1b]0;claude\x07\x1b[38;5;2m\xe2\x9d\xaf 2. Dark mode\x1b[39m";

    #[test]
    fn a_first_run_screen_is_recognised_through_the_terminal_escapes() {
        let message = blocking_screen(THEME_PICKER).expect("the theme picker blocks the prompt");
        assert!(message.contains("first-run setup"));

        let api_key = b"\x1b[33mDetected a custom API key in your environment\x1b[39m\r\n\r\nANTHROPIC_API_KEY: sk-ant-...abcd\r\n\r\nDo you want to use this API key?";
        assert!(blocking_screen(api_key).unwrap().contains("ANTHROPIC_API_KEY"));

        let trust = b"Quick\x1b[1Csafety\x1b[1Ccheck:\x1b[1CIs\x1b[1Cthis\x1b[1Ca\x1b[1Cproject\x1b[1Cyou\x1b[1Ccreated\x1b[1Cor\x1b[1Cone\x1b[1Cyou\x1b[1Ctrust?";
        assert!(blocking_screen(trust).unwrap().contains("trust this folder"));
        assert!(blocking_screen(b"Do you trust the files in this folder?\r\n1. Yes, proceed").unwrap().contains("trust this folder"));
        assert!(blocking_screen(b"\xe2\x9d\xaf Yes, I trust this folder").unwrap().contains("trust this folder"));

        let trust_prompt = terminal_prompt(drawn(include_bytes!("fixtures/dialog_trust.bin")).screen()).unwrap();
        assert!(!is_trust_approval(&trust_prompt, Some(0)), "No, exit is not trust approval");
        assert!(is_trust_approval(&trust_prompt, Some(1)), "Yes, I trust this folder is explicit trust approval");
        assert!(!is_trust_approval(&trust_prompt, None), "dismissing is not trust approval");

        let bypass = b"By proceeding, you accept all responsibility for actions taken while running\r\nin Bypass Permissions mode.\r\n\xe2\x9d\xaf No, exit\r\n  Yes, I accept";
        assert!(blocking_screen(bypass).unwrap().contains("Bypass Permissions"));
    }

    #[test]
    fn the_composer_is_not_a_blocking_screen() {
        let composer = "\x1b[2m\u{2500}\u{2500}\u{2500}\x1b[22m\r\n\u{276f} \x1b[7m \x1b[27m\r\n\u{23f8} manual mode on \u{b7} ? for shortcuts";
        assert_eq!(blocking_screen(composer.as_bytes()), None);
        assert_eq!(blocking_screen(b""), None);
        // Half an escape at the end of a read is not a panic.
        assert_eq!(blocking_screen(b"\x1b[38;5"), None);
        assert_eq!(blocking_screen(b"\x1b]0;title"), None);
    }

    /// Changing the permission mode restarts the CLI as a fork, because the
    /// CLI restores a resumed session's own mode and ignores the flag.
    #[test]
    fn a_settings_restart_forks_the_conversation_and_carries_the_new_mode() {
        let _program = claude_program_for_tests(std::path::PathBuf::from("/opt/claude"));
        let settings = json!({});
        let c = launch_command(LaunchOptions {
            provider_session_id: "minted",
            resume: false,
            fork_from: Some("the-conversation-so-far"),
            model: "opus",
            effort: None,
            permission_mode: "plan",
            title: None,
            settings: &settings,
            added_dirs: &[],
            mcp_config: None,
        })
        .unwrap();
        assert!(c.contains("--resume 'the-conversation-so-far' --fork-session --session-id 'minted'"));
        assert!(c.contains("--permission-mode plan"));
        // Never both: a plain resume would silently keep the old mode.
        assert!(!c.contains("--resume 'minted'"));
    }

    #[test]
    fn untrusted_launch_enforces_user_setting_sources() {
        let _home = crate::store::temp_home();
        let _program = claude_program_for_tests(std::path::PathBuf::from("/opt/claude"));
        let settings = json!({});
        let untrusted = launch_command_with_trust(
            LaunchOptions {
                provider_session_id: "s1",
                resume: false,
                fork_from: None,
                model: "",
                effort: None,
                permission_mode: "manual",
                title: None,
                settings: &settings,
                added_dirs: &[],
                mcp_config: None,
            },
            false,
        )
        .unwrap();
        assert!(untrusted.contains("--setting-sources user"), "{untrusted}");

        let repo = tempfile::tempdir().unwrap();
        let cwd = repo.path().to_str().unwrap();
        let mut argv = vec!["/opt/claude".into(), "--session-id".into(), "s1".into(), "--settings".into(), "{}".into()];
        harden_untrusted_launch_argv(&mut argv, cwd);
        assert!(argv.windows(2).any(|w| w == ["--setting-sources", "user"]), "untrusted cwd must get --setting-sources user: {argv:?}");

        super::super::trust::approve(cwd).unwrap();
        let mut argv_trusted = vec!["/opt/claude".into(), "--session-id".into(), "s1".into(), "--settings".into(), "{}".into()];
        harden_untrusted_launch_argv(&mut argv_trusted, cwd);
        assert!(!argv_trusted.iter().any(|a| a == "--setting-sources"), "approved cwd may load project settings: {argv_trusted:?}");
    }

    #[test]
    fn launch_command_includes_linked_directories() {
        let _program = claude_program_for_tests(std::path::PathBuf::from("/opt/claude"));
        let settings = json!({});
        let dirs = vec!["/code/shared".to_string(), "/code/my libs".to_string()];
        let cmd = launch_command(LaunchOptions {
            provider_session_id: "s1",
            resume: false,
            fork_from: None,
            model: "",
            effort: None,
            permission_mode: "manual",
            title: None,
            settings: &settings,
            added_dirs: &dirs,
            mcp_config: None,
        })
        .unwrap();
        assert!(cmd.contains("--add-dir '/code/shared'"), "{cmd}");
        assert!(cmd.contains("--add-dir '/code/my libs'"), "{cmd}");
    }

    #[test]
    fn launch_command_includes_output_style_in_settings_json() {
        let _program = claude_program_for_tests(std::path::PathBuf::from("/opt/claude"));
        let mut settings = json!({});
        if let Some(style) = crate::store::settings::claude_output_style_setting_value("concise") {
            settings["outputStyle"] = json!(style);
        }
        assert_eq!(crate::store::settings::claude_output_style_setting_value("default"), None);
        let cmd = launch_command(LaunchOptions {
            provider_session_id: "s1",
            resume: false,
            fork_from: None,
            model: "",
            effort: None,
            permission_mode: "manual",
            title: None,
            settings: &settings,
            added_dirs: &[],
            mcp_config: None,
        })
        .unwrap();
        assert!(cmd.contains(r#""outputStyle":"Concise""#), "{cmd}");
    }

    #[test]
    fn launch_command_includes_mcp_config_when_enabled_and_omits_when_disabled() {
        let _program = claude_program_for_tests(std::path::PathBuf::from("/opt/claude"));
        let settings = json!({});
        let cfg = Path::new("/tmp/terminalx-mcp.json");
        let enabled = launch_command(LaunchOptions {
            provider_session_id: "s1",
            resume: false,
            fork_from: None,
            model: "",
            effort: None,
            permission_mode: "manual",
            title: None,
            settings: &settings,
            added_dirs: &[],
            mcp_config: Some(cfg),
        })
        .unwrap();
        assert!(enabled.contains("--mcp-config '/tmp/terminalx-mcp.json'"), "{enabled}");

        let disabled = launch_command(LaunchOptions {
            provider_session_id: "s1",
            resume: false,
            fork_from: None,
            model: "",
            effort: None,
            permission_mode: "manual",
            title: None,
            settings: &settings,
            added_dirs: &[],
            mcp_config: None,
        })
        .unwrap();
        assert!(!disabled.contains("--mcp-config"), "{disabled}");
    }
}
