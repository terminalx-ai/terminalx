//! Driving an interactive CLI that lives in a PTY.
//!
//! A PTY-first tab has no wire protocol: the app types at a TUI and reads the
//! transcript that TUI writes. Both halves are the same for every such agent,
//! so they live here rather than in one harness:
//!
//! - **keystrokes** — bracketed paste, the delayed carriage return that
//!   actually submits it, and the quiet-for rule that says the TUI has
//!   finished painting and is listening;
//! - **the tail** — a byte-level cursor into a transcript file that is being
//!   appended to, with the per-harness decoder passed in.
//!
//! Everything harness-specific — the launch line, the hook definitions, the
//! record shapes — stays in that harness's own module.

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::events::Payload;

// ------------------------------------------------------------------ keystrokes

pub const BRACKETED_PASTE_START: &str = "\x1b[200~";
pub const BRACKETED_PASTE_END: &str = "\x1b[201~";
/// Interrupt: both TUIs read a bare Escape as "stop what you are doing".
pub const ESCAPE: &[u8] = b"\x1b";
pub const SUBMIT: &[u8] = b"\r";

/// The prompt body as bytes for the PTY.
///
/// Bracketed paste is what makes the TUI take the text as one paste instead of
/// a burst of keystrokes — without it an `@` or a `#` opens a picker that then
/// swallows the Enter. A slash command is the exception: pasted text is
/// classified as prose and never opens the command palette, so a single-line
/// prompt starting with `/` is sent as plain keystrokes.
///
/// An embedded Escape would close the frame early and run the rest as
/// keystrokes, so escapes are replaced with the printable symbol for one.
///
/// Two endings change what the Enter after the paste means, so each gets a
/// space after it; the CLI records the prompt without it. A paste that ends
/// in an `@path` mention opens the file picker once it has landed, with the
/// cursor at the end of the path, and Enter picks the suggestion instead of
/// sending. A paste that ends in a backslash makes Enter a line break, as it
/// does when typed.
pub fn body_bytes(text: &str) -> Vec<u8> {
    let mut sanitized = text.replace('\u{1b}', "\u{241b}").replace("\r\n", "\r").replace('\n', "\r");
    if is_slash_command(text) {
        return sanitized.into_bytes();
    }
    if ends_in_mention(text) || sanitized.ends_with('\\') {
        sanitized.push(' ');
    }
    format!("{BRACKETED_PASTE_START}{sanitized}{BRACKETED_PASTE_END}").into_bytes()
}

/// Whether the prompt's last word is an `@path` mention, the position where
/// the CLI's picker opens on it.
pub fn ends_in_mention(text: &str) -> bool {
    text.rsplit(char::is_whitespace).next().is_some_and(|word| word.len() > 1 && word.starts_with('@'))
}

pub fn is_slash_command(text: &str) -> bool {
    text.starts_with('/') && !text.contains('\n') && !text.contains('\r')
}

/// An image the CLI should attach: the path, bracketed-pasted on its own. A
/// typed path is read as prose; only a paste becomes an attachment.
pub fn attachment_bytes(path: &str) -> Vec<u8> {
    format!("{BRACKETED_PASTE_START}{}{BRACKETED_PASTE_END}", path.replace('\u{1b}', "")).into_bytes()
}

/// How long to wait between the body and the Enter that submits it.
///
/// A carriage return inside the same write is read as part of the paste, so
/// the text lands in the composer and never sends: the two writes have to be
/// separated in time as well as in call. The floor is the TUI's own settle;
/// the slope is how fast a pty ingests a paste, so a long prompt still gets
/// its Enter after the last character has arrived. Counted from when the CLI
/// has read the paste (`await_read`), not from when it was written: a busy
/// CLI can leave a paste unread for longer than this. Nor is it sent before
/// the CLI has drawn since reading it (`await_drawn`).
pub fn submit_delay(body_len: usize) -> Duration {
    Duration::from_millis(250 + (body_len / 4096) as u64)
}

/// How long the Enter waits for the CLI to read the paste it follows. A CLI
/// that is busy — finishing a turn, replaying a resumed conversation, coming
/// back from a suspended machine — may not look at its input for longer than
/// any fixed delay, and an Enter already queued behind the paste by then is
/// read in the same gulp as the paste. Past this the CLI is not reading at
/// all; the Enter is written anyway and the prompt is watched for acceptance.
pub const PASTE_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a submitted prompt may go unacknowledged by an idle CLI before the
/// reader is told. Both CLIs acknowledge within a second: a `UserPromptSubmit`
/// hook, or the prompt's record in the transcript. Bytes written into the
/// pane are not an acknowledgement, and neither is the pane redrawing — the
/// paste appearing in the composer is itself a redraw.
pub const ACCEPT_TIMEOUT: Duration = Duration::from_secs(20);

/// How long after the Enter an idle CLI is given before the Enter is written
/// once more. A CLI that took the prompt acknowledges it well inside a second;
/// one that let the Enter go by (still settling after a resume, say) keeps
/// the prompt in its input, where a second Enter sends it. On an input the
/// CLI has already emptied, an Enter does nothing.
pub const NUDGE_AFTER: Duration = Duration::from_secs(4);
/// How many times the Enter is written again, `NUDGE_AFTER` apart. A CLI
/// that has only just started can let a second Enter go by as well (#662).
pub const NUDGES: u32 = 2;

/// How long the Enter waits, once the CLI has read the paste, for it to draw.
/// An idle CLI redraws its composer at once: Claude Code 2.1.314 drew its
/// `[Pasted text #1 +33 lines]` 18 ms after a 6 KB paste, Codex 0.165.0 its
/// `[Pasted Content 6143 chars]` in 2 ms. A CLI that has read the bytes but
/// not drawn is still busy taking them in, and an Enter it reads then can be
/// lost with nothing on screen to say so (#662). Past this the Enter goes
/// anyway and the nudges are the fallback.
pub const PASTE_DRAW_TIMEOUT: Duration = Duration::from_secs(3);

/// What a CLI's input box holds, as its screen shows it (#722).
///
/// Nothing is typed into an input box that holds something: the paste would
/// join it, and the Enter after it would send the two as one prompt. The app
/// used to clear the box first with Ctrl+U, which deletes only back to the
/// start of the row the cursor is on. A prompt the CLI had put back in the
/// box lost its last wrapped row that way, and the rest went with the next
/// message glued to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Composer {
    /// Nothing in it: what is typed now is the whole prompt.
    Empty,
    /// Something the app is not typing now, its words as drawn: what the
    /// reader typed in the terminal, or a prompt the CLI put back there.
    Holds(String),
    /// A list of choices is drawn where the box was, one of them selected: a
    /// question the CLI asks on its own, such as Codex's working-directory
    /// prompt on resume (PRO-462). Nothing typed goes in until it is answered.
    Choice,
    /// The box is not on screen (a picker or dialog is in its place), or
    /// this CLI's box cannot be read.
    Unseen,
}

/// A question the CLI is asking in its own screen, outside the hooks
/// (PRO-460): a choice it drew itself and is stopped on, such as Claude
/// Code's "We recommend compacting earlier". No hook says it is there and
/// none answers it; the chat learns of it from the screen and answers it
/// with the keys the CLI's own hint names.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenPrompt {
    /// Which question this is: the same for as long as its title and choices
    /// stay the same, so an answer cannot land on a different one.
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// What it says between its title and its choices, paragraphs apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Empty when something is waiting in the terminal that could not be
    /// read: the chat can then only send the reader there.
    #[serde(default)]
    pub options: Vec<ScreenOption>,
    /// The choice the CLI's pointer is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<usize>,
    /// What Escape does here, in the hint's words ("Not now"), when the
    /// hint offers it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dismiss: Option<String>,
    /// The keys line the CLI draws under the choices, as drawn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl ScreenPrompt {
    /// The terminal is stopped on something this cannot read.
    pub const UNREAD: &'static str = "unread";

    pub fn unread() -> Self {
        Self { id: Self::UNREAD.into(), title: None, text: None, options: Vec::new(), selected: None, dismiss: None, hint: None }
    }

    /// The question in one line, to say elsewhere what the terminal asks: its
    /// title, or the sentence under it that is the question ("Trust this
    /// folder?" under the heading "Folder access").
    pub fn asks(&self) -> Option<&str> {
        let title = self.title.as_deref().map(str::trim).filter(|title| !title.is_empty());
        if title.is_some_and(|title| title.contains('?')) { return title; }
        let question = self.text.as_deref().and_then(|text| {
            let text = &text[..=text.find('?')?];
            let start = text.rfind("\n").into_iter().chain(text.rfind(". ").map(|at| at + 1)).max().map_or(0, |at| at + 1);
            Some(text[start..].trim())
        });
        question.or(title)
    }

    /// An id from what makes the question this one: its title and the
    /// choices' labels, not where the pointer is.
    pub fn identify(title: Option<&str>, options: &[ScreenOption]) -> String {
        // FNV-1a: the same in every build, unlike the std hasher.
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        let mut feed = |text: &str| {
            for byte in text.bytes().chain([0u8]) {
                hash ^= u64::from(byte);
                hash = hash.wrapping_mul(0x100_0000_01b3);
            }
        };
        feed(title.unwrap_or(""));
        for option in options {
            feed(&option.label);
        }
        format!("{hash:016x}")
    }
}

/// Arrow keys, as the terminal sends them in its current cursor-key mode.
pub fn arrow(up: bool, application: bool) -> &'static [u8] {
    match (up, application) {
        (true, false) => b"\x1b[A",
        (false, false) => b"\x1b[B",
        (true, true) => b"\x1bOA",
        (false, true) => b"\x1bOB",
    }
}

/// How often an input box that holds something is looked at again.
pub const INPUT_POLL: Duration = Duration::from_millis(250);
/// How long an input box may go on holding something before the prompt to be
/// typed into it is said to be waiting. A CLI that has just taken the prompt
/// before it is still drawing its box empty.
pub const INPUT_SETTLE: Duration = Duration::from_secs(1);
/// Maximum time a prompt waits behind an occupied CLI input box before timing
/// out and falling back to actionable recovery / held queue instead of hanging
/// indefinitely.
pub const INPUT_OCCUPIED_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a CLI with nobody in front of it may take to say that it is up
/// before what it shows is a person's to look at. Claude Code said so within
/// 0.6 s of its first start on an empty config directory, on 2 CPUs (2.1.285
/// and 2.1.358): this is for a machine that has far too much to do.
pub const UNANNOUNCED_TIMEOUT: Duration = Duration::from_secs(60);

/// Whether the CLI read what was written into its pane.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasteRead {
    /// Nothing written is left unread: the CLI has the whole paste.
    Read,
    /// Still unread when the wait ran out.
    Unread,
    /// This platform's PTY cannot say; the delay alone separates the writes.
    Unknown,
}

impl PasteRead {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Unread => "unread",
            Self::Unknown => "unknown",
        }
    }
}

/// Wait until the CLI has read everything written into its pane. `unread` is
/// how many bytes it has yet to take, or `None` where that cannot be asked.
///
/// Also when it was last seen with something still to read, or when the
/// wait began: it read the paste after that. Not when the wait ended, which
/// can be a poll behind — a CLI quick to draw what it read (Codex, in 2 ms)
/// would seem to have drawn before it had read anything.
pub fn await_read(unread: impl Fn() -> Option<usize>, timeout: Duration) -> (PasteRead, std::time::Instant) {
    let mut unread_at = std::time::Instant::now();
    let deadline = unread_at + timeout;
    loop {
        let asked = std::time::Instant::now();
        match unread() {
            None => return (PasteRead::Unknown, unread_at),
            Some(0) => return (PasteRead::Read, unread_at),
            Some(_) if asked >= deadline => return (PasteRead::Unread, asked),
            Some(_) => {
                unread_at = asked;
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

/// Wait until the pane has drawn after `since`, the moment the CLI read the
/// paste. `drawn` says when it last drew. `false` when it had not by the
/// timeout: the CLI read the paste but has yet to show it.
pub fn await_drawn(drawn: impl Fn() -> Option<std::time::Instant>, since: std::time::Instant, timeout: Duration) -> bool {
    let deadline = since + timeout;
    loop {
        if drawn().is_some_and(|at| at > since) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// How much of the newest output to look at: a dialog, or the composer, is
/// among the last things drawn.
const SCREEN_TAIL_BYTES: usize = 64 * 1024;

/// Printable text of terminal output: escape sequences (CSI, OSC, and
/// two-byte escapes) and all whitespace dropped. A TUI draws with cursor
/// moves rather than spaces, so anything compared with this is compared with
/// its whitespace removed too.
pub fn screen_text(output: &[u8]) -> String {
    let tail = &output[output.len().saturating_sub(SCREEN_TAIL_BYTES)..];
    let text = String::from_utf8_lossy(tail);
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            if !c.is_whitespace() && !c.is_control() {
                out.push(c);
            }
            continue;
        }
        match chars.next() {
            Some('[') => {
                // Parameters and intermediates, then one final byte.
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') | Some('P') | Some('_') | Some('^') => {
                // A string, ended by BEL or ST (ESC \).
                while let Some(c) = chars.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Whether the newest output shows `placeholder`, the stand-in a CLI draws in
/// its composer for a long paste. Asked only of a prompt the CLI has not
/// acknowledged: there, it is a prompt still in the input, one Enter from
/// being sent.
pub fn shows_paste(output: &[u8], placeholder: &str) -> bool {
    let placeholder: String = placeholder.chars().filter(|c| !c.is_whitespace()).collect();
    screen_text(output).contains(&placeholder)
}

/// A TUI drops keystrokes while it is still painting its first frame, and the
/// screen cannot be asked whether it is listening. Claude Code can be asked:
/// its `SessionStart` hook runs once its session is up, for a fresh start and
/// a `--resume` alike, and a short settle after it covers the last of the
/// paint.
pub const READY_SETTLE: Duration = Duration::from_millis(300);
/// Codex has no such moment — its session, and so its `SessionStart`, does not
/// exist until a prompt creates one — so for Codex, and for any CLI whose
/// hooks never reach us, readiness is the screen: it has drawn something and
/// then stopped. Three seconds, because a resumed Claude Code replays the
/// conversation and pauses 2.7 s in the middle of doing it, and a cold Codex
/// settles at 3.5 s with gaps of 1.6 s before that. It cannot be the rule for
/// a CLI that announces itself, because a busy TUI redraws a spinner forever
/// and never goes quiet at all.
pub const READY_QUIET: Duration = Duration::from_millis(3000);
/// The give-up. Long, because it is only reached when every signal failed, and
/// what follows is typing anyway and checking delivery through the normal
/// transcript, hooks and terminal activity — never a permanent warning.
pub const READY_TIMEOUT: Duration = Duration::from_secs(60);

/// When a pane's CLI said it was up. Shared with the thread that types into
/// the pane, which is the only thing that has to wait for it.
pub struct Ready {
    at: Mutex<Option<std::time::Instant>>,
    announces_start: bool,
}

impl Ready {
    /// `announces_start` is whether this CLI runs its `SessionStart` hook when
    /// it starts, or only when a first prompt creates a session. Probed both
    /// ways, fresh and resumed, with no prompt sent: Claude Code does the
    /// former, Codex the latter. Waiting on a hook that cannot arrive until
    /// after the thing it is gating would wait for ever.
    pub fn new(announces_start: bool) -> Self {
        Self { at: Mutex::new(None), announces_start }
    }

    pub fn announces_start(&self) -> bool {
        self.announces_start
    }

    /// How long ago the CLI said it was up, if it has: what a handover
    /// carries (#765).
    #[cfg(unix)]
    pub(crate) fn since(&self) -> Option<Duration> {
        self.at.lock().unwrap().map(|at| at.elapsed())
    }

    /// One a handed-over CLI said it was up on, `since` ago (#765).
    #[cfg(unix)]
    pub(crate) fn restored(announces_start: bool, since: Option<Duration>) -> Self {
        let at = since.map(|since| std::time::Instant::now().checked_sub(since).unwrap_or_else(std::time::Instant::now));
        Self { at: Mutex::new(at), announces_start }
    }

    /// The `SessionStart` hook arrived. Only the first one counts: a CLI fires
    /// it again after a `/clear` or a compaction, and by then it is long since
    /// listening.
    pub fn mark(&self) {
        let mut at = self.at.lock().unwrap();
        if at.is_none() {
            *at = Some(std::time::Instant::now());
        }
    }

    /// Whether the `SessionStart` hook has arrived at all: the CLI got past
    /// its own startup (its sign-in included).
    pub fn marked(&self) -> bool {
        self.at.lock().unwrap().is_some()
    }

    /// Whether the CLI has been up long enough to have finished drawing.
    pub fn settled(&self) -> bool {
        self.at.lock().unwrap().is_some_and(|at| at.elapsed() >= READY_SETTLE)
    }

    /// Whether the CLI has said it is up at all.
    pub fn arrived(&self) -> bool {
        self.at.lock().unwrap().is_some()
    }
}

// ------------------------------------------------------------ its last words

/// How many of the last lines a CLI printed are kept as why it went.
const LAST_WORDS_LINES: usize = 3;
/// And how much of them, the ellipsis included, so a CLI that printed a wall
/// does not fill the chat: no more than it shows of an agent's own words
/// anywhere else (#667).
const LAST_WORDS_CHARS: usize = crate::recovery::DETAIL_CHARS;
/// How far back to look: an exit message is the last thing printed.
const LAST_WORDS_TAIL_BYTES: usize = 64 * 1024;

/// Whether `line` ends on a credential's label with its value still to come:
/// `Password:`, `"refresh_token":`, `token=`, `--password`, or an
/// `Authorization` and its scheme.
fn ends_on_a_label(line: &str) -> bool {
    static LABEL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    LABEL
        .get_or_init(|| {
            let words = crate::recovery::CREDENTIAL_WORDS;
            regex::Regex::new(&format!(r#"(?i)(?:\b[a-z0-9_.-]*(?:{words})[a-z0-9_.-]*["']?\s*(?:=>|[:=])|(?:^|\s)--?[a-z0-9_-]*(?:{words})[a-z0-9_-]*|\b(?:proxy-)?authorization["']?\s*[:=]\s*[a-z][a-z0-9._~+/-]*)\s*$"#)).expect("valid pattern")
        })
        .is_match(line)
}

/// Whether a credential's value on `line` opens a quote, an object or a
/// list that the line does not close: a value that runs on into the next.
/// Only separators `recovery::redact` cuts count, so a line merged on is
/// cut as its own line would be; each character is read once.
fn leaves_a_value_open(line: &str) -> bool {
    static SEPARATOR: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let separator = SEPARATOR.get_or_init(|| {
        let (words, ends) = (crate::recovery::CREDENTIAL_WORDS, crate::recovery::CREDENTIAL_ENDS);
        regex::Regex::new(&format!(
            r#"(?i)(?:\\?["'][a-z0-9_.-]*(?:{words})[a-z0-9_.-]*\\?["']\s*(?:=>|[:=])|\b[a-z0-9_.-]*(?:{words})[a-z0-9_.-]*\s*=>?|(?:^|[^\sa-z0-9_.:-]\s*|:\s+)\b[a-z0-9_.-]*(?:{ends})\s*:|\b(?:proxy-)?authorization["']?\s*[:=]|\b(?:set-)?cookie["']?\s*[:=])\s*"#
        ))
        .expect("valid pattern")
    });
    // Where the last value read ended: a separator inside it is its text.
    let mut scanned = 0;
    for found in separator.find_iter(line) {
        if found.end() <= scanned {
            continue;
        }
        let at = found.end();
        let value = &line[at..];
        if let Some(rest) = value.strip_prefix("\\\"") {
            match rest.find("\\\"") {
                Some(close) => scanned = at + 2 + close + 2,
                None => return true,
            }
            continue;
        }
        let mut chars = value.char_indices().peekable();
        let (mut quote, mut depth) = match chars.next() {
            Some((_, c @ ('"' | '\''))) => (Some(c), 0usize),
            Some((_, '{' | '[')) => (None, 1),
            _ => continue,
        };
        let mut escaped = false;
        let mut closed = None;
        while let Some((index, c)) = chars.next() {
            match quote {
                Some(_) if escaped => escaped = false,
                Some(_) if c == '\\' => escaped = true,
                // An apostrophe inside a word (`You've`) closes nothing.
                Some(open) if c == open && !(open == '\'' && chars.peek().is_some_and(|&(_, next)| next.is_alphanumeric() || next == '_')) => {
                    quote = None;
                    if depth == 0 {
                        closed = Some(index + c.len_utf8());
                        break;
                    }
                }
                Some(_) => {}
                None => match c {
                    '"' | '\'' => quote = Some(c),
                    '{' | '[' => depth += 1,
                    '}' | ']' => {
                        depth -= 1;
                        if depth == 0 {
                            closed = Some(index + 1);
                            break;
                        }
                    }
                    _ => {}
                },
            }
        }
        match closed {
            Some(end) => scanned = at + end,
            None => return true,
        }
    }
    false
}

/// A PEM armor line, `-----BEGIN PRIVATE KEY-----`: a key's value going on.
fn is_armor(line: &str) -> bool {
    static ARMOR: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    ARMOR.get_or_init(|| regex::Regex::new(r"^-----(?:BEGIN|END) [A-Z0-9 ]+-----$").expect("valid pattern")).is_match(line)
}

/// How many lines on a value left open may run to and still be read as one.
const OPEN_VALUE_LINES: usize = 16;

/// The last lines a CLI printed, as plain text: what it said as it exited
/// when it went before it ever got going (#663), such as Claude Code's "No
/// conversation found with session ID". Terminal controls are dropped, and a
/// cursor moved right or to a column stands for the spaces a TUI draws that
/// way. Redacted for the chat (`recovery::redact`, line by line), then cut
/// to at most `LAST_WORDS_CHARS`. `None` when it printed nothing to read.
pub fn last_words(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(&output[output.len().saturating_sub(LAST_WORDS_TAIL_BYTES)..]);
    let mut lines = vec![String::new()];
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let line = lines.last_mut().expect("there is always a line");
        match c {
            '\n' | '\r' => lines.push(String::new()),
            '\t' => line.push(' '),
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    // Parameters and intermediates, then the final byte that
                    // says what the sequence does.
                    let done = chars.by_ref().find(|c| ('@'..='~').contains(c));
                    match done {
                        Some('C' | 'G') => line.push(' '),
                        // To another row: what follows is another line.
                        Some('A' | 'B' | 'E' | 'F' | 'H' | 'f') => lines.push(String::new()),
                        _ => {}
                    }
                }
                Some(']' | 'P' | '_' | '^') => {
                    // A string, ended by BEL or ST (ESC \).
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                // A character set chosen: one more character names it.
                Some('(' | ')' | '*' | '+' | '-' | '.' | '/') => {
                    chars.next();
                }
                _ => {}
            },
            c if c.is_control() => {}
            c => line.push(c),
        }
    }
    let lines: Vec<String> = lines.iter().map(|line| line.split_whitespace().collect::<Vec<_>>().join(" ")).filter(|line| !line.is_empty()).collect();
    // A line that ends on a credential's label (`Password:`, `token=`,
    // `--password`, `Authorization: Bearer`) reads on into the next one,
    // where its value is; one whose value opens a quote, an object or a list
    // reads on to the line that closes it. Each is then one line, for the
    // window and for the redaction. A value that never closes takes the
    // lines of one word after it, as a wrapped token, a key's base64 or a
    // tail goes on, and leaves the first line of words, where the reason is.
    let mut read: Vec<String> = Vec::new();
    let mut next = 0;
    while next < lines.len() {
        let mut line = lines[next].clone();
        next += 1;
        loop {
            if next < lines.len() && ends_on_a_label(&line) {
                line = format!("{line} {}", lines[next]);
                next += 1;
            } else if leaves_a_value_open(&line) {
                let mut joined = line.clone();
                let closed = lines[next..].iter().take(OPEN_VALUE_LINES).position(|more| {
                    joined.push(' ');
                    joined.push_str(more);
                    !leaves_a_value_open(&joined)
                });
                let Some(at) = closed else {
                    while next < lines.len() && (!lines[next].contains(char::is_whitespace) || is_armor(&lines[next])) {
                        line.push(' ');
                        line.push_str(&lines[next]);
                        next += 1;
                    }
                    break;
                };
                line = joined;
                next += at + 1;
            } else {
                break;
            }
        }
        read.push(line);
    }
    let lines = read;
    // Redacted as an agent's own words always are (#667), and whole, before
    // any of it is cut: a credential or a path cut in two is no longer
    // recognisable as one, and its fragment would get through. Line by
    // line first, as `recovery::redact` reads it: a quote one line leaves
    // open does not take the next lines, where the reason usually is. Then
    // joined, for anything else that runs from one line into the next;
    // what the first pass cut stays as it was.
    let said = lines[lines.len().saturating_sub(LAST_WORDS_LINES)..].iter().map(|line| crate::recovery::redact(line)).collect::<Vec<_>>().join(" ");
    let said = crate::recovery::redact(&said);
    let said = said.trim();
    if said.is_empty() {
        return None;
    }
    let count = said.chars().count();
    if count <= LAST_WORDS_CHARS {
        return Some(said.to_string());
    }
    // The end is where the reason is; what is cut is the start, and the
    // ellipsis that says so counts toward the length.
    let kept: String = said.chars().skip(count - (LAST_WORDS_CHARS - 1)).collect();
    Some(format!("…{}", kept.trim_start()))
}

// ------------------------------------------------------------------ the tail

/// Turns one transcript record into the app's payloads. Unknown records
/// yield nothing. The set is records the app has already logged under
/// another id, which the decoder recognises and drops.
pub type Decoder = fn(&str, &HashSet<String>, &mut Vec<Payload>);

/// What one transcript record says about the turn, when it says anything.
///
/// This is not a turn boundary: the hooks close turns (see [`TurnTail`]).
/// It is evidence the session watcher reads when the hooks have been silent
/// for too long, to tell a finished turn from a stalled one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnMark {
    Opened,
    Ended,
    /// Ended by being interrupted, where the record says so and draws
    /// nothing of its own (Codex's `turn_aborted`). To whoever only asks
    /// whether the turn is over, it is.
    Aborted,
}

impl TurnMark {
    /// Whether the record says the turn is over, however it ended.
    pub fn ends(self) -> bool {
        matches!(self, Self::Ended | Self::Aborted)
    }
}

/// A [`Decoder`] that also reads the record for a [`TurnMark`], from the one
/// parse. A tail that marks runs this in the decoder's place.
pub type Marker = fn(&str, &HashSet<String>, &mut Vec<Payload>) -> Option<TurnMark>;

/// A decoder that consumes an already-parsed JSON [`serde_json::Value`] so a
/// JSONL line is deserialized once and shared across decoding, usage metrics,
/// lineage extraction, and background-task ledgers.
pub type ValueDecoder = fn(&serde_json::Value, &HashSet<String>, &mut Vec<Payload>) -> Option<TurnMark>;

/// One complete line passed to an attached transcript observer:
/// `(line_start_offset, line_end_offset, parsed_json_if_valid)`.
pub(crate) type ObservedLine = (u64, u64, Option<serde_json::Value>);

/// Observer notified after `Tail::drain_records` releases the stream lock,
/// receiving already-parsed JSON values so downstream consumers (such as
/// `claude::background::Watch`) avoid re-reading and re-parsing the file.
pub(crate) type RecordObserver = std::sync::Arc<dyn Fn(&Path, u64, &HashSet<String>, &[ObservedLine]) + Send + Sync>;

fn known_value_decoder(decode: Decoder, marker: Option<Marker>) -> Option<ValueDecoder> {
    if let Some(m) = marker {
        if std::ptr::eq(m as *const (), crate::harness::claude::transcript::decode_marked as *const ()) {
            return Some(crate::harness::claude::transcript::decode_value);
        }
        if std::ptr::eq(m as *const (), crate::harness::codex::rollout::decode_marked as *const ()) {
            return Some(crate::harness::codex::rollout::decode_value);
        }
    } else {
        if std::ptr::eq(decode as *const (), crate::harness::claude::transcript::decode_line as *const ()) {
            return Some(crate::harness::claude::transcript::decode_value);
        }
        if std::ptr::eq(decode as *const (), crate::harness::codex::rollout::decode_line as *const ()) {
            return Some(crate::harness::codex::rollout::decode_value);
        }
    }
    None
}

#[cfg(test)]
thread_local! {
    static STREAMER_JSON_PARSES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// A cursor into one transcript file: how far it has been read, and the bytes
/// after the last newline, which are a record still being written.
///
/// It works in bytes, not text: a read can land in the middle of a record and
/// therefore in the middle of a multi-byte character, so nothing is decoded
/// until its newline has arrived.
pub struct Streamer {
    usage: super::metrics::TurnUsage,
    offset: u64,
    /// Where it started reading this file: what came before is not this
    /// CLI's, or is history.
    began: u64,
    partial: Vec<u8>,
    decode: Decoder,
    /// Records the app has already logged under another id. A forked Claude
    /// conversation is copied into its new file record for record, and the
    /// copies keep their original uuids.
    skip: HashSet<String>,
    marker: Option<Marker>,
    value_decoder: Option<ValueDecoder>,
    /// The last mark read and not yet taken.
    #[cfg(test)]
    mark: Option<TurnMark>,
}

impl Streamer {
    /// Start reading at `offset` — the file's length when the CLI was spawned,
    /// so a resumed conversation is not replayed into the log twice. `skip`
    /// names records already logged elsewhere, which is how a fork's copy of
    /// its parent is left out.
    pub fn skipping(offset: u64, decode: Decoder, skip: HashSet<String>) -> Self {
        Self {
            offset,
            began: offset,
            usage: super::metrics::TurnUsage::default(),
            partial: Vec::new(),
            decode,
            skip,
            marker: None,
            value_decoder: known_value_decoder(decode, None),
            #[cfg(test)]
            mark: None,
        }
    }

    /// Also read each record for what it says about the turn.
    pub fn marking(mut self, marker: Option<Marker>) -> Self {
        self.marker = marker;
        self.value_decoder = known_value_decoder(self.decode, marker);
        self
    }

    /// The last mark read since the previous call.
    #[cfg(test)]
    pub fn take_mark(&mut self) -> Option<TurnMark> {
        self.mark.take()
    }

    pub fn at(offset: u64, decode: Decoder) -> Self {
        Self::skipping(offset, decode, HashSet::new())
    }

    /// The records this cursor will drop, so a re-opened cursor keeps them.
    pub fn carried(&self) -> &HashSet<String> {
        &self.skip
    }

    pub fn offset(&self) -> u64 {
        self.offset
    }

    /// Where it started reading its file.
    pub fn began(&self) -> u64 {
        self.began
    }

    /// Feed the bytes read after `offset()`. Complete lines are decoded; the
    /// tail after the last newline is kept for the next chunk.
    #[cfg(test)]
    pub fn push(&mut self, chunk: &[u8]) -> Vec<Payload> {
        let mut out = Vec::new();
        for (payloads, mark, _, _) in self.push_records(chunk) {
            out.extend(payloads);
            if mark.is_some() {
                self.mark = mark;
            }
        }
        out
    }

    /// [`Self::push`], record by record: what each complete line decoded to
    /// and what it said about the turn. A conversation read from its start
    /// (#437) needs each turn's end where it happened, not only the last.
    pub fn push_records(&mut self, chunk: &[u8]) -> Vec<Record> {
        self.push_records_with_observer(chunk, None)
    }

    fn push_records_with_observer(&mut self, chunk: &[u8], mut observed: Option<&mut Vec<ObservedLine>>) -> Vec<Record> {
        self.offset += chunk.len() as u64;
        self.partial.extend_from_slice(chunk);
        let base_offset = self.offset.saturating_sub(self.partial.len() as u64);
        let mut records = Vec::new();
        let mut start = 0;
        while let Some(rel) = self.partial[start..].iter().position(|&b| b == b'\n') {
            let end = start + rel;
            let line_start = base_offset + start as u64;
            let line_end = base_offset + (end + 1) as u64;
            let slice = &self.partial[start..end];
            start = end + 1;
            let Ok(text) = std::str::from_utf8(slice) else {
                if let Some(obs) = observed.as_deref_mut() {
                    obs.push((line_start, line_end, None));
                }
                continue;
            };
            let line = text.trim_end_matches('\r');
            if line.trim().is_empty() {
                if let Some(obs) = observed.as_deref_mut() {
                    obs.push((line_start, line_end, None));
                }
                continue;
            }
            let mut out = Vec::new();
            let (mark, record) = if let Some(decode_value) = self.value_decoder {
                #[cfg(test)]
                STREAMER_JSON_PARSES.with(|count| count.set(count.get() + 1));
                match serde_json::from_str::<serde_json::Value>(line) {
                    Ok(value) => {
                        let raw_mark = decode_value(&value, &self.skip, &mut out);
                        let mark = if self.marker.is_some() { raw_mark } else { None };
                        (mark, Some(value))
                    }
                    Err(_) => (None, None),
                }
            } else {
                let mark = match self.marker {
                    Some(decode_marked) => decode_marked(line, &self.skip, &mut out),
                    None => {
                        (self.decode)(line, &self.skip, &mut out);
                        None
                    }
                };
                let record = if !out.is_empty() || mark.is_some() || observed.is_some() {
                    #[cfg(test)]
                    STREAMER_JSON_PARSES.with(|count| count.set(count.get() + 1));
                    serde_json::from_str::<serde_json::Value>(line).ok()
                } else {
                    None
                };
                (mark, record)
            };
            // Account only for records the mapper accepted, excluding
            // sidechains and skipped fork history. A future content
            // type that maps to nothing must emit usage here or have
            // a mapped sibling of the same message carrying its totals.
            if !out.is_empty() || mark.is_some() {
                if let (Some(record), Some(_)) = (&record, self.marker) {
                    self.usage.record(record, mark, &mut out);
                }
                // Both supported transcript formats use an RFC3339 timestamp.
                // Missing historical time stays unknown, never the import time.
                let ts = record
                    .as_ref()
                    .and_then(|record| record["timestamp"].as_str().map(str::to_owned))
                    .filter(|ts| chrono::DateTime::parse_from_rfc3339(ts).is_ok())
                    .unwrap_or_default();
                let lineage = record.as_ref().and_then(Lineage::of);
                records.push((out, mark, ts, lineage));
            }
            if let Some(obs) = observed.as_deref_mut() {
                obs.push((line_start, line_end, record));
            }
        }
        if start > 0 {
            self.partial.drain(..start);
        }
        records
    }
}

/// One transcript record: its payloads, turn mark, source time (empty if
/// unknown), and where it stands in its conversation.
pub type Record = (Vec<Payload>, Option<TurnMark>, String, Option<Lineage>);

/// Where a record stands in its conversation: its own id, and the id of the
/// record it follows.
///
/// Claude Code chains each record to the one before it (`parentUuid`). When
/// it drops a turn before answering it, it puts the prompt back in its input
/// box, and the next prompt it records follows the same record the dropped
/// one did (#722): a prompt with the same parent as an earlier one took that
/// one's place. Codex records carry neither id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lineage {
    pub uuid: String,
    /// `None` for the first record of a conversation.
    pub parent: Option<String>,
}

impl Lineage {
    fn of(record: &serde_json::Value) -> Option<Self> {
        let uuid = record["uuid"].as_str().filter(|uuid| !uuid.is_empty())?;
        Some(Self { uuid: uuid.to_string(), parent: record["parentUuid"].as_str().map(str::to_owned) })
    }
}

/// How long a `Stop` hook waits for the transcript to catch up with the reply
/// the hook is already holding. Well inside the hook's own 10 s.
pub const STOP_SETTLE: Duration = Duration::from_secs(2);

/// How often the transcript is looked at. Polling is the authority: a CLI
/// appends without any signal the app could subscribe to, and a watch on a
/// file that may not exist yet is more machinery than a 200 ms stat.
pub const POLL_INTERVAL: Duration = Duration::from_millis(200);

/// Follows one transcript file.
pub struct Tail {
    path: Mutex<PathBuf>,
    /// Managed session readers hold this from before draining through applying the
    /// records. Acquire it without a runtime/path/stream guard; file I/O then
    /// finishes and releases path/stream locks before runtime is acquired.
    pub(crate) application: Mutex<()>,
    /// The cursor, held across polls. This serializes reads, not publication;
    /// the application gate keeps a later read from being published first.
    stream: Mutex<Streamer>,
    observer: Mutex<Option<RecordObserver>>,
    decode: Decoder,
    marker: Option<Marker>,
}

impl Tail {
    pub fn path(&self) -> PathBuf {
        self.path.lock().unwrap().clone()
    }

    pub(crate) fn set_observer(&self, observer: RecordObserver) {
        *self.observer.lock().unwrap() = Some(observer);
    }

    /// Follow from the file's length now: whatever it already holds is either
    /// history the app has logged or a conversation it is resuming. `carried`
    /// names records a fork will copy in later, which are history too.
    pub fn opening(path: PathBuf, decode: Decoder, carried: HashSet<String>) -> Self {
        let len = std::fs::symlink_metadata(&path)
            .ok()
            .filter(|m| m.file_type().is_file())
            .map(|m| m.len())
            .unwrap_or(0);
        Self { application: Mutex::new(()), path: Mutex::new(path), stream: Mutex::new(Streamer::skipping(len, decode, carried)), observer: Mutex::new(None), decode, marker: None }
    }

    /// Follow a file whose name is not known yet. A Codex tab is like this
    /// until its first `SessionStart` hook: Codex mints the conversation id
    /// itself, so there is nothing to derive the path from beforehand.
    pub fn unknown(decode: Decoder) -> Self {
        Self { application: Mutex::new(()), path: Mutex::new(PathBuf::new()), stream: Mutex::new(Streamer::at(0, decode)), observer: Mutex::new(None), decode, marker: None }
    }

    /// Follow a conversation the app did not start (#437), from `offset`:
    /// the file's start when none of it has been logged, so the chat shows
    /// the turns exchanged before the app noticed, or wherever the tab had
    /// read to when it last followed this file.
    pub fn from_offset(path: PathBuf, offset: u64, decode: Decoder) -> Self {
        Self { application: Mutex::new(()), path: Mutex::new(path), stream: Mutex::new(Streamer::at(offset, decode)), observer: Mutex::new(None), decode, marker: None }
    }

    /// Where a handover leaves this tail (#765): the file, how far into it
    /// every complete record has been read (a record still being written is
    /// read again), where reading it began, and the records it drops.
    #[cfg(unix)]
    pub(crate) fn position(&self) -> (PathBuf, u64, u64, HashSet<String>) {
        let path = self.path.lock().unwrap().clone();
        let stream = self.stream.lock().unwrap();
        (path, stream.offset - stream.partial.len() as u64, stream.began, stream.skip.clone())
    }

    #[cfg(unix)]
    pub(crate) fn usage(&self) -> super::metrics::TurnUsage {
        self.stream.lock().unwrap().usage.clone()
    }

    #[cfg(unix)]
    pub(crate) fn with_usage(mut self, usage: super::metrics::TurnUsage) -> Self {
        self.stream.get_mut().unwrap().usage = usage;
        self
    }

    /// Follow on from where a handover left a tail (`position`).
    #[cfg(unix)]
    pub(crate) fn resumed(path: PathBuf, offset: u64, began: u64, decode: Decoder, skip: HashSet<String>) -> Self {
        let mut stream = Streamer::skipping(offset, decode, skip);
        stream.began = began;
        Self { application: Mutex::new(()), path: Mutex::new(path), stream: Mutex::new(stream), observer: Mutex::new(None), decode, marker: None }
    }

    /// Also report what the records say about the turn; see [`Self::drain_records`].
    pub fn marking(mut self, marker: Marker) -> Self {
        self.marker = Some(marker);
        let stream = self.stream.get_mut().unwrap();
        stream.marker = self.marker;
        stream.value_decoder = known_value_decoder(self.decode, self.marker);
        self
    }

    /// How far into the file the tail has read.
    pub fn offset(&self) -> u64 {
        self.stream.lock().unwrap().offset()
    }

    /// The file followed now, and where in it reading began: the records
    /// before that are not the CLI's own, or are history. A retarget or a
    /// `follow` changes both; a reader keeping up with what the CLI writes
    /// (`claude::background::Watch`) moves when they do. Taken path first,
    /// as `retarget` takes them, so the pair is one tail's.
    pub fn reading(&self) -> (PathBuf, u64) {
        let path = self.path.lock().unwrap();
        let began = self.stream.lock().unwrap().began();
        (path.clone(), began)
    }

    /// The records the tail drops as already logged elsewhere: a fork's copy
    /// of its parent conversation, under the parent's uuids.
    pub fn carried(&self) -> HashSet<String> {
        self.stream.lock().unwrap().carried().clone()
    }

    /// Point at `path` and read on from `offset`, whatever was being
    /// followed. For a CLI that was started by hand (#437): which file it
    /// writes is found out by looking, and it may move to another.
    pub fn follow(&self, path: &Path, offset: u64) {
        let mut current = self.path.lock().unwrap();
        *current = path.to_path_buf();
        let mut stream = self.stream.lock().unwrap();
        *stream = Streamer::skipping(offset, self.decode, stream.carried().clone()).marking(self.marker);
    }

    /// Point at the file the CLI actually opened. Hooks carry
    /// `transcript_path`, which is authoritative; anything derived before the
    /// CLI started is only a guess. A previously unknown path belongs to a
    /// fresh conversation, so everything already written to it is new. When
    /// replacing a known path, the new file is a resumed conversation whose
    /// existing records are history.
    pub fn retarget(&self, path: &Path) {
        let mut current = self.path.lock().unwrap();
        if *current == path {
            return;
        }
        let was_unknown = current.as_os_str().is_empty();
        *current = path.to_path_buf();
        let offset = if was_unknown {
            0
        } else {
            std::fs::symlink_metadata(path)
                .ok()
                .filter(|m| m.file_type().is_file())
                .map(|m| m.len())
                .unwrap_or(0)
        };
        let mut stream = self.stream.lock().unwrap();
        *stream = Streamer::skipping(offset, self.decode, stream.carried().clone()).marking(self.marker);
    }

    /// Read whatever has been appended since the last call.
    #[cfg(test)]
    pub fn drain(&self) -> Vec<Payload> {
        self.drain_marked().0
    }

    /// Read whatever has been appended since the last call, with the last
    /// [`TurnMark`] among it. The two come from one read, so a caller that
    /// applies the payloads and then records the mark never records an end
    /// ahead of the reply that came before it.
    #[cfg(test)]
    pub fn drain_marked(&self) -> (Vec<Payload>, Option<TurnMark>) {
        let path = self.following();
        let mut stream = self.stream.lock().unwrap();
        let Some(appended) = self.appended(&path, &mut stream) else { return (Vec::new(), None) };
        let payloads = stream.push(&appended);
        (payloads, stream.take_mark())
    }

    /// Read appended payloads, turn marks and source timestamps, record by record.
    pub fn drain_records(&self) -> Vec<Record> {
        let path = self.following();
        let observer = self.observer.lock().unwrap().clone();
        let (records, observed_batch) = {
            let mut stream = self.stream.lock().unwrap();
            match self.appended(&path, &mut stream) {
                Some(appended) => {
                    if observer.is_some() {
                        let mut observed = Vec::new();
                        let records = stream.push_records_with_observer(&appended, Some(&mut observed));
                        let began = stream.began();
                        let skip = stream.carried().clone();
                        (records, Some((began, skip, observed)))
                    } else {
                        (stream.push_records(&appended), None)
                    }
                }
                None => (Vec::new(), None),
            }
        };
        if let (Some(observer), Some((began, skip, observed))) = (observer, observed_batch) {
            if !observed.is_empty() {
                observer(&path, began, &skip, &observed);
            }
        }
        records
    }

    /// The file being followed, read and let go of before the cursor is
    /// taken. `retarget` and `follow` hold the path while they take the
    /// cursor, so a reader that held the cursor while it asked for the path
    /// would wait on them for good, and they on it.
    fn following(&self) -> PathBuf {
        self.path.lock().unwrap().clone()
    }

    /// The bytes `path` has gained since `stream` last read it.
    fn appended(&self, path: &Path, stream: &mut Streamer) -> Option<Vec<u8>> {
        use std::io::{Read, Seek, SeekFrom};

        if path.as_os_str().is_empty() {
            return None;
        }
        let meta = std::fs::symlink_metadata(path).ok()?;
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            log::warn!("refusing symlinked or non-regular transcript {}", path.display());
            return None;
        }
        let size = meta.len();
        let offset = stream.offset();
        if size == offset {
            return None;
        }
        if size < offset {
            // A CLI only appends, so a shorter file means it was replaced.
            // Skipping to the new end loses a little; replaying from zero
            // would duplicate the whole conversation in the log.
            log::warn!("transcript {} shrank; skipping to its end", path.display());
            *stream = Streamer::skipping(size, self.decode, stream.carried().clone()).marking(self.marker);
            return None;
        }
        let mut file = match open_transcript_no_follow(path) {
            Ok(f) => f,
            Err(e) => {
                log::warn!("transcript {}: {e}", path.display());
                return None;
            }
        };
        let actual_size = file.metadata().ok()?.len();
        if actual_size <= offset {
            return None;
        }
        let to_read = actual_size - offset;
        file.seek(SeekFrom::Start(offset)).ok()?;
        let mut buf = Vec::with_capacity(to_read as usize);
        file.take(to_read).read_to_end(&mut buf).ok()?;
        Some(buf)
    }
}

/// Open a transcript file without following a leaf symlink (`O_NOFOLLOW` on Unix,
/// reparse-point refusal on Windows) so a symlink swapped into a transcript path
/// can never leak arbitrary host files into chat history (S-29).
fn open_transcript_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "transcript path is not a regular file",
            ));
        }
        Ok(file)
    }
    #[cfg(windows)]
    {
        let file = crate::win::fs::open_read_refusing_links(path)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "transcript path is not a regular file",
            ));
        }
        Ok(file)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let meta = std::fs::symlink_metadata(path)?;
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "transcript path is not a regular file",
            ));
        }
        std::fs::File::open(path)
    }
}

/// One turn's bookkeeping: what it has said, and whether it has been closed.
///
/// Both facts exist because a turn ends over two channels at once. The CLI's
/// `Stop` hook fires the moment the model stops; the record of what it said,
/// and in some transcripts a record that the turn ended, are file writes the
/// tailer has yet to see. Either can arrive first, and both used to be
/// believed:
///
/// - the hook winning the race published `turn_completed` before the reply,
///   so the reply landed outside its own turn and was drawn again under it;
/// - both closers publishing left a second `turn_completed` with no prompt in
///   front of it — a turn out of nowhere whose final text was drawn as another
///   bubble, reading as "delta / Worked for 10s / delta / Worked for 2s".
///
/// So a turn is opened once by the prompt that starts it, closed once by
/// whichever closer gets there first, and its reply is drawn once.
pub struct TurnTail {
    /// The last assistant text published for the turn in progress.
    said: Option<String>,
    /// Text the app published from a `Stop` hook because the transcript had
    /// not caught up; its record is skipped when it finally lands.
    anticipated: VecDeque<String>,
    /// Whether the turn in progress has already had its boundary published.
    /// A tab that has not been prompted starts closed, so a stray boundary
    /// before the first prompt is not a turn either.
    closed: bool,
    /// A hook opened the turn, and the record of the prompt that starts it is
    /// still to be read.
    prompt_due: bool,
}

impl Default for TurnTail {
    fn default() -> Self {
        Self { said: None, anticipated: VecDeque::new(), closed: true, prompt_due: false }
    }
}

impl TurnTail {
    /// What a handover carries of it (#765): the reply said, the replies
    /// drawn ahead of their records, whether the turn is closed, and whether
    /// its prompt is still to be read.
    #[cfg(unix)]
    pub(crate) fn parts(&self) -> (Option<String>, Vec<String>, bool, bool) {
        (self.said.clone(), self.anticipated.iter().cloned().collect(), self.closed, self.prompt_due)
    }

    #[cfg(unix)]
    pub(crate) fn from_parts(said: Option<String>, anticipated: Vec<String>, closed: bool, prompt_due: bool) -> Self {
        Self { said, anticipated: anticipated.into(), closed, prompt_due }
    }

    /// The last reply already delivered for this turn. A watcher closing a
    /// turn uses it to complete an automation without publishing it again.
    pub fn last_assistant_message(&self) -> Option<&str> {
        self.said.as_deref()
    }

    /// Note an assistant message from the transcript. `false` means this is a
    /// record the app has already published and the caller must drop it.
    pub fn observe(&mut self, text: &str) -> bool {
        if self.anticipated.front().is_some_and(|a| a == text.trim()) {
            self.anticipated.pop_front();
            return false;
        }
        self.said = Some(text.trim().to_string());
        true
    }

    /// Whether the transcript has already delivered what the hook is holding.
    pub fn saw(&self, want: &str) -> bool {
        self.said.as_deref() == Some(want.trim())
    }

    /// Say it on the transcript's behalf, and skip its record when it lands.
    pub fn anticipate(&mut self, want: &str) {
        let want = want.trim().to_string();
        self.said = Some(want.clone());
        self.anticipated.push_back(want);
    }

    /// A prompt was published: a turn is open and its close is due again.
    /// What the new turn says is judged on its own, so the same reply twice
    /// running is not mistaken for one already seen.
    pub fn opened(&mut self) {
        self.said = None;
        self.closed = false;
        self.prompt_due = false;
    }

    /// A hook opened the turn ahead of its prompt's record: `Stop` may close
    /// it, and the first prompt read is still the one that starts it.
    pub fn opened_by_hook(&mut self) {
        self.opened();
        self.prompt_due = true;
    }

    /// A prompt of the turn was read. `true` for the one a turn opened by a
    /// hook was waiting for.
    pub fn prompt_read(&mut self) -> bool {
        std::mem::take(&mut self.prompt_due)
    }

    /// Whether the turn's boundary has been published (or no turn has been
    /// opened yet): whatever is read next belongs to a turn after it.
    pub fn is_closed(&self) -> bool {
        self.closed
    }

    /// Take the right to close the turn. `false` means it is already closed
    /// and the caller is the second of the two racing closers, whose boundary
    /// would land as a turn with no prompt in it.
    ///
    /// The reply is deliberately *not* forgotten here: a `Stop` hook settles
    /// against it after the transcript's own records have been read, and the
    /// next `opened` is what clears it.
    pub fn closing(&mut self) -> bool {
        if self.closed {
            return false;
        }
        self.closed = true;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn echo(line: &str, skip: &HashSet<String>, out: &mut Vec<Payload>) {
        if skip.contains(line) {
            return;
        }
        out.push(Payload::Status { text: line.to_string(), handoff: None });
    }

    /// A hook that points the tail at another file and the thread that reads
    /// it take the tail's two locks in the same order. They once did not, and
    /// then each waited on the other for good: the tab's transcript was never
    /// read again, and everything that reads it before acting hung with it.
    fn reading_a_tail_and_pointing_it_elsewhere_at_once_never_wait_on_each_other() {
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let files = [dir.path().join("a.jsonl"), dir.path().join("b.jsonl")];
        for file in &files {
            std::fs::write(file, "one\ntwo\n").unwrap();
        }
        let tail = Arc::new(Tail::from_offset(files[0].clone(), 0, echo));
        let (done, finished) = std::sync::mpsc::channel();
        let workers: Vec<_> = (0..4)
            .map(|worker| {
                let (tail, files, done) = (tail.clone(), files.clone(), done.clone());
                std::thread::spawn(move || {
                    for round in 0..4000 {
                        match worker % 4 {
                            0 => drop(tail.drain_marked()),
                            1 => drop(tail.drain_records()),
                            2 => tail.retarget(&files[round % 2]),
                            _ => tail.follow(&files[round % 2], 0),
                        }
                    }
                    let _ = done.send(());
                })
            })
            .collect();
        for _ in &workers {
            finished.recv_timeout(Duration::from_secs(60)).expect("a reader and a writer of the tail are waiting on each other");
        }
        for worker in workers {
            worker.join().unwrap();
        }
    }

    /// The `Stop` hook and the assistant record race, and the reply must be
    /// drawn exactly once whichever wins.
    /// The composer waits for this before typing. It used to wait for the
    /// pane to fall quiet instead, which a resumed TUI drawing a spinner never
    /// does, and the prompt was dropped when the wait timed out.
    fn readiness_flips_when_the_session_starts_and_not_before() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let ready = Arc::new(Ready::new(true));
        assert!(!ready.settled());

        let typed = Arc::new(AtomicBool::new(false));
        let (r, t) = (ready.clone(), typed.clone());
        let waiter = std::thread::spawn(move || {
            while !r.settled() {
                std::thread::sleep(Duration::from_millis(5));
            }
            t.store(true, Ordering::SeqCst);
        });

        std::thread::sleep(READY_SETTLE * 2);
        assert!(!typed.load(Ordering::SeqCst), "nothing is typed before SessionStart");

        ready.mark();
        assert!(!ready.settled(), "nor in the instant it arrives");
        waiter.join().unwrap();
        assert!(typed.load(Ordering::SeqCst), "the prompt held back goes in once the CLI is up");
    }

    /// Codex never fires the hook before the prompt that would create its
    /// session, so waiting on it would wait for ever. That tab is told to
    /// read the screen instead.
    fn a_cli_that_does_not_announce_its_start_is_never_waited_on_for_one() {
        let ready = Ready::new(false);
        assert!(!ready.announces_start());
        ready.mark();
        std::thread::sleep(READY_SETTLE + Duration::from_millis(50));
        // `settled` still answers honestly if a hook does turn up; what
        // changes is that the caller does not treat quiet as a failure.
        assert!(ready.settled());
        assert!(Ready::new(true).announces_start());
    }

    fn only_the_first_session_start_counts() {
        let ready = Ready::new(true);
        ready.mark();
        std::thread::sleep(READY_SETTLE + Duration::from_millis(50));
        assert!(ready.settled());
        // A CLI fires it again after a /clear; by then it is long since up.
        ready.mark();
        assert!(ready.settled());
    }

    fn a_reply_is_published_once_whichever_of_stop_and_the_record_lands_first() {
        // Record first: the hook has nothing to add.
        let mut t = TurnTail::default();
        assert!(t.observe("demo"));
        assert!(t.saw("demo"));

        // Stop first: the app says it, and drops the record when it lands.
        let mut t = TurnTail::default();
        assert!(!t.saw("demo"));
        t.anticipate("demo");
        assert!(t.saw("demo"));
        assert!(!t.observe("demo"), "the record the app pre-empted is dropped");
        assert!(t.observe("demo"), "a genuine second one is not");
    }

    fn the_same_reply_in_the_next_turn_is_not_mistaken_for_one_already_seen() {
        let mut t = TurnTail::default();
        t.opened();
        t.observe("demo");
        t.closing();
        // The hook settles against the reply after the close is taken, so it
        // survives it; the next prompt is what forgets it.
        assert!(t.saw("demo"));
        t.opened();
        assert!(!t.saw("demo"));
    }

    /// A turn ends over two channels at once: the CLI's `Stop` hook and, in a
    /// transcript that records one, the turn-end record. Either can arrive
    /// first. Only the first publishes the boundary — the second used to land
    /// as a turn with no prompt in front of it, drawing the reply again under
    /// a second "worked for" line.
    fn a_turn_is_closed_once_whichever_closer_arrives_first() {
        // The hook first, the record second.
        let mut t = TurnTail::default();
        t.opened();
        t.observe("delta");
        assert!(t.saw("delta"), "the reply landed before the hook");
        assert!(t.closing(), "the Stop hook closes the turn");
        assert!(!t.closing(), "the record that follows it does not close it again");

        // The record first, the hook second.
        let mut t = TurnTail::default();
        t.opened();
        t.observe("delta");
        assert!(t.closing(), "the turn-end record closes the turn");
        assert!(!t.closing(), "the Stop hook that follows it does not");
        // And the hook can still settle against what the turn said.
        assert!(t.saw("delta"));

        // The next prompt is a new turn, which closes on its own account.
        t.opened();
        assert!(t.closing());
    }

    /// A hook tells of a prompt before its record is read. `Stop` may close
    /// that turn, and only the first prompt read is the one that started it.
    fn a_turn_a_hook_opened_waits_for_one_prompt() {
        let mut t = TurnTail::default();
        t.opened_by_hook();
        #[cfg(unix)]
        {
            let (said, anticipated, closed, prompt_due) = t.parts();
            t = TurnTail::from_parts(said, anticipated, closed, prompt_due);
        }
        assert!(t.prompt_read());
        assert!(!t.prompt_read(), "the next one is sent into the turn");
        assert!(t.closing());

        // Its prompt was never recorded: the turn after it owes nothing.
        t.opened_by_hook();
        assert!(t.closing());
        t.opened();
        assert!(!t.prompt_read());
    }

    fn a_boundary_with_no_prompt_behind_it_is_not_a_turn() {
        // A tab that has not been prompted — one just opened on a resumed
        // conversation, say — starts closed.
        let mut t = TurnTail::default();
        assert!(!t.closing());
    }

    fn trailing_whitespace_does_not_make_a_reply_look_new() {
        let mut t = TurnTail::default();
        t.observe("demo\n");
        assert!(t.saw("demo"));
        let mut t = TurnTail::default();
        t.anticipate("demo");
        assert!(!t.observe(" demo "));
    }

    fn records_keep_source_timestamps_and_never_invent_missing_history() {
        let mut stream = Streamer::at(0, echo);
        let records = stream.push_records(b"{\"timestamp\":\"2026-10-22T23:59:00Z\"}\n{\"timestamp\":\"invalid\"}\n{}\n");
        assert_eq!(records.iter().map(|(_, _, ts, _)| ts.as_str()).collect::<Vec<_>>(), ["2026-10-22T23:59:00Z", "", ""]);
    }

    /// Claude Code chains each record to the one before it; Codex's records
    /// name neither (#722).
    fn records_say_where_they_stand_in_their_conversation() {
        let mut stream = Streamer::at(0, echo);
        let records = stream.push_records(
            b"{\"uuid\":\"u2\",\"parentUuid\":\"u1\"}\n{\"uuid\":\"u1\",\"parentUuid\":null}\n{\"type\":\"event_msg\"}\n{\"uuid\":\"\"}\n",
        );
        let lineage = |uuid: &str, parent: Option<&str>| Some(Lineage { uuid: uuid.into(), parent: parent.map(String::from) });
        assert_eq!(records.into_iter().map(|(_, _, _, lineage)| lineage).collect::<Vec<_>>(), [lineage("u2", Some("u1")), lineage("u1", None), None, None]);
    }

    fn records_already_logged_elsewhere_are_left_out() {
        let mut s = Streamer::skipping(0, echo, HashSet::from(["copied".to_string()]));
        let out = s.push(b"copied\nfresh\n");
        assert_eq!(out.len(), 1);
        assert!(matches!(&out[0], Payload::Status { text, .. } if text == "fresh"));
    }

    fn a_prompt_is_pasted_and_submitted_separately() {
        let body = body_bytes("hello, look at src/main.rs");
        assert_eq!(String::from_utf8(body.clone()).unwrap(), "\x1b[200~hello, look at src/main.rs\x1b[201~");
        assert!(!body.ends_with(SUBMIT));
        assert!(submit_delay(body.len()) >= Duration::from_millis(250));
        // A long paste gets longer to arrive, so its Enter waits longer.
        assert!(submit_delay(200_000) > submit_delay(10));
    }

    fn the_enter_waits_for_the_paste_to_be_read_and_no_longer() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        // Read on the third look: the wait ends there, however long is left.
        let looks = AtomicUsize::new(0);
        let unread = || Some(if looks.fetch_add(1, Ordering::Relaxed) < 2 { 64 } else { 0 });
        let began = std::time::Instant::now();
        let (read, unread_at) = await_read(unread, Duration::from_secs(60));
        assert_eq!(read, PasteRead::Read);
        assert_eq!(looks.load(Ordering::Relaxed), 3);
        // It was read after the second look, which saw it still there.
        assert!(unread_at > began && unread_at < std::time::Instant::now());
        // A CLI that never reads is given up on, and a PTY that cannot be
        // asked is not waited on at all.
        assert_eq!(await_read(|| Some(64), Duration::from_millis(20)).0, PasteRead::Unread);
        assert_eq!(await_read(|| None, Duration::from_secs(60)).0, PasteRead::Unknown);
    }

    /// Only a draw after the paste was read says the CLI has taken it in: one
    /// from before, the startup screen say, is no answer.
    fn the_enter_waits_for_the_cli_to_draw_after_reading_the_paste() {
        use std::time::Instant;
        let before = Instant::now();
        std::thread::sleep(Duration::from_millis(2));
        let read = Instant::now();
        let drawn = std::sync::Mutex::new(Some(before));
        assert!(!await_drawn(|| *drawn.lock().unwrap(), read, Duration::from_millis(20)), "a draw from before the read");
        assert!(!await_drawn(|| None, read, Duration::from_millis(20)), "a pane that never drew");
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(30));
                *drawn.lock().unwrap() = Some(Instant::now());
            });
            let waited = Instant::now();
            assert!(await_drawn(|| *drawn.lock().unwrap(), read, Duration::from_secs(60)));
            assert!(waited.elapsed() < Duration::from_secs(10), "the wait ends at the draw, however long is left");
        });
    }

    fn newlines_become_carriage_returns_and_escapes_lose_their_bite() {
        let s = String::from_utf8(body_bytes("one\ntwo\r\nthree\u{1b}[31m")).unwrap();
        assert_eq!(s, "\x1b[200~one\rtwo\rthree\u{241b}[31m\x1b[201~");
    }

    fn a_prompt_ending_in_a_mention_gets_a_space_so_the_picker_does_not_take_the_enter() {
        // An attached file is sent as its mention, alone or last: the picker would open on it.
        assert_eq!(String::from_utf8(body_bytes("@/Users/x/notes.md")).unwrap(), "\x1b[200~@/Users/x/notes.md \x1b[201~");
        assert_eq!(String::from_utf8(body_bytes("@/a/one.md @/a/two.md")).unwrap(), "\x1b[200~@/a/one.md @/a/two.md \x1b[201~");
        assert_eq!(String::from_utf8(body_bytes("read\n@/a/one.md")).unwrap(), "\x1b[200~read\r@/a/one.md \x1b[201~");
        // Words after the mention, a lone "@", or an address are left as they are.
        assert_eq!(String::from_utf8(body_bytes("@/a/one.md read it")).unwrap(), "\x1b[200~@/a/one.md read it\x1b[201~");
        assert_eq!(String::from_utf8(body_bytes("ping me @")).unwrap(), "\x1b[200~ping me @\x1b[201~");
        assert!(ends_in_mention("mail @sam"));
        assert!(!ends_in_mention("mail sam@example.com"));
    }

    fn a_prompt_ending_in_a_backslash_gets_a_space_so_the_enter_sends_instead_of_breaking_the_line() {
        assert_eq!(String::from_utf8(body_bytes("yes, \\")).unwrap(), "\x1b[200~yes, \\ \x1b[201~");
        assert_eq!(String::from_utf8(body_bytes("C:\\path\\")).unwrap(), "\x1b[200~C:\\path\\ \x1b[201~");
        // A backslash anywhere else is prose.
        assert_eq!(String::from_utf8(body_bytes("a \\ b")).unwrap(), "\x1b[200~a \\ b\x1b[201~");
    }

    fn a_slash_command_is_typed_so_the_palette_opens() {
        assert_eq!(String::from_utf8(body_bytes("/model opus")).unwrap(), "/model opus");
        for command in ["/goal Reduce p95 latency below 120 ms", "/goal", "/goal pause", "/goal resume", "/goal clear"] {
            assert_eq!(body_bytes(command), command.as_bytes());
        }
        // Only a lone line counts; prose that happens to start with a slash
        // and carries on is still a paste.
        assert!(String::from_utf8(body_bytes("/tmp/x\nand more")).unwrap().starts_with(BRACKETED_PASTE_START));
    }

    fn the_tail_reads_only_what_was_appended() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        std::fs::write(&path, "old\n").unwrap();
        let tail = Tail::opening(path.clone(), echo, HashSet::new());
        assert!(tail.drain().is_empty());

        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        use std::io::Write;
        // A record split across two appends is only decoded once complete.
        f.write_all(b"ne").unwrap();
        assert!(tail.drain().is_empty());
        f.write_all(b"w\n").unwrap();
        let p = tail.drain();
        assert_eq!(p.len(), 1);
        assert!(matches!(&p[0], Payload::Status { text, .. } if text == "new"));
        assert!(tail.drain().is_empty());
    }


    fn a_tail_with_no_file_yet_reads_everything_once_it_is_named() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("later.jsonl");
        let tail = Tail::unknown(echo);
        assert!(tail.drain().is_empty());
        std::fs::write(&path, "first\n").unwrap();
        tail.retarget(&path);
        // This is a newly minted conversation, not resumed history.
        assert!(matches!(&tail.drain()[0], Payload::Status { text, .. } if text == "first"));
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"second\n").unwrap();
        assert!(matches!(&tail.drain()[0], Payload::Status { text, .. } if text == "second"));
    }

    /// What Claude Code 2.1.314 printed, byte for byte, when it was resumed on
    /// a conversation it never wrote (#663), then exited.
    const NO_CONVERSATION: &[u8] = b"\x1b7\x1b[r\x1b8\x1b[?25h\x1b[38;2;255;107;128mNo conversation found with session ID: 0d5e7c1a-1111-4222-8333-944455556666\x1b[39m\r\r\n\x1b[?25h\x1b(B\x0f\x1b[?1016l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[>4m\x1b[?1004l\x1b[?2031l\x1b[?2004l\x1b[<u\x1b[?25h\x1b7\x1b[r\x1b8\x1b]0;\x07\x1b[?25h";

    fn a_cli_s_last_words_are_what_it_printed_less_the_terminal_s_controls() {
        // A whole conversation id is as opaque as a token to the redactor (#667).
        assert_eq!(last_words(NO_CONVERSATION).as_deref(), Some("No conversation found with session ID: [redacted]"));
        // A TUI that draws its spaces as cursor moves still reads as words.
        assert_eq!(last_words(b"\x1b[2GQuick\x1b[8Gsafety\x1b[15Gcheck:").as_deref(), Some("Quick safety check:"));
        // A login shell's chatter before the CLI is not its last words.
        let shell_first = [b"Last login: Thu Oct 29\r\n".as_slice(), b"zsh: warning\r\n", b"Error: unknown option '--frob'\r\n", b"Usage: claude [options]\r\n", b"Run claude --help for help\r\n"].concat();
        assert_eq!(last_words(&shell_first).as_deref(), Some("Error: unknown option '--frob' Usage: claude [options] Run claude --help for help"));
        // Nothing but controls is nothing said.
        assert_eq!(last_words(b"\x1b[?25h\x1b]0;title\x07\r\n\r\n"), None);
        assert_eq!(last_words(b""), None);
    }

    fn a_long_last_word_keeps_its_end_where_the_reason_is() {
        let long = format!("{} the reason", "x".repeat(LAST_WORDS_CHARS * 2));
        let said = last_words(long.as_bytes()).unwrap();
        assert!(said.starts_with('…') && said.ends_with("the reason"), "{said}");
        assert_eq!(said.chars().count(), LAST_WORDS_CHARS);
    }

    /// A credential where the cut falls is redacted whole: cut first, its
    /// tail would no longer look like one, and would reach the chat.
    fn a_credential_the_cut_falls_in_is_redacted_whole() {
        let secret = "API_KEY=sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2";
        let after = format!(" {} the reason", "y".repeat(LAST_WORDS_CHARS - 20));
        // The raw text's last LAST_WORDS_CHARS - 1 characters start inside the key.
        assert!(after.chars().count() < LAST_WORDS_CHARS - 1 && after.chars().count() + secret.len() > LAST_WORDS_CHARS - 1);
        let said = last_words(format!("apiKeyHelper failed: {secret}{after}").as_bytes()).unwrap();
        assert!(said.ends_with("the reason") && said.chars().count() <= LAST_WORDS_CHARS, "{said}");
        for fragment in ["Df2", "As3", "Op4", "sk-ant"] {
            assert!(!said.contains(fragment), "{fragment} reached the chat: {said}");
        }
    }

    /// A value one line leaves open is cut to the end of that line only: the
    /// lines after it, with the reason, still reach the chat.
    fn a_quote_left_open_takes_its_own_line_not_the_reason_after_it() {
        let said = last_words(b"auth: \"chatgpt\r\nError: Failed to refresh token: 401 Unauthorized\r\nPlease run codex login\r\n").unwrap();
        assert_eq!(said, "auth: [redacted] Error: Failed to refresh token: 401 Unauthorized Please run codex login");
    }

    /// A value on the line after its label is cut all the same, and the
    /// two count as one line of the window.
    fn a_secret_on_the_line_after_its_label_is_redacted() {
        assert_eq!(last_words(b"Password:\r\nhunter2\r\n").as_deref(), Some("Password: [redacted]"));
        assert_eq!(last_words(b"proxy refused Authorization: Bearer\r\nabc123\r\n").as_deref(), Some("proxy refused Authorization: [redacted]"));
        assert_eq!(last_words(b"login --password\r\nhunter2\r\n").as_deref(), Some("login --password [redacted]"));
        assert_eq!(last_words(b"a\r\nb\r\nc\r\nPassword:\r\nhunter2\r\n").as_deref(), Some("b c Password: [redacted]"));
        // A flag that takes no value keeps the line after it whole.
        assert_eq!(
            last_words(b"usage: codex login --with-api-key\r\nError: stdin is not a terminal\r\n").as_deref(),
            Some("usage: codex login --with-api-key Error: stdin is not a terminal")
        );
    }

    /// A value that runs on over lines goes whole, up to the line that
    /// closes it, and the reason after it stays.
    fn a_value_that_runs_over_lines_goes_whole() {
        assert_eq!(last_words(b"password: \"hunter\r\n2 more\" and the reason\r\n").as_deref(), Some("password: [redacted] and the reason"));
        assert_eq!(last_words(b"token=\"hunter\r\n2abc\" rest\r\n").as_deref(), Some("token=[redacted] rest"));
        assert_eq!(
            last_words(b"{\"refresh_token\": \"abc\r\ndef\", \"error\": \"invalid_grant\"}\r\n").as_deref(),
            Some(r#"{"refresh_token": [redacted], "error": "invalid_grant"}"#)
        );
        assert_eq!(last_words(b"token: {\"a\": 1,\r\n\"b\": 2} then the reason\r\n").as_deref(), Some("token: [redacted] then the reason"));
        // One that never closes takes the one-word lines after it, however
        // many, and leaves the reason.
        assert_eq!(last_words(b"password: \"hunter\r\n2more\r\n").as_deref(), Some("password: [redacted]"));
        let key: Vec<u8> = ["private_key: \"-----BEGIN PRIVATE KEY-----\r\n".to_string()]
            .into_iter()
            .chain((0..20).map(|n| format!("MIIEv{n}QIBADANBgkqhkiG9w0BAQEFAASC\r\n")))
            .chain(["Error: key rejected\r\n".to_string()])
            .collect::<String>()
            .into_bytes();
        assert_eq!(last_words(&key).as_deref(), Some("private_key: [redacted] Error: key rejected"));
        // A key's armor on the line after its label goes too.
        let armored = b"private_key: \"\r\n-----BEGIN PRIVATE KEY-----\r\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\r\n-----END PRIVATE KEY-----\r\nError: key rejected\r\n";
        assert_eq!(last_words(armored).as_deref(), Some("private_key: [redacted] Error: key rejected"));
        // An escaped quote wraps as a plain one does.
        assert_eq!(last_words(b"body: \"{\\\"password\\\":\\\"hunter\r\n2abc\\\"}\" rest\r\n").as_deref(), Some(r#"body: "{\"password\":[redacted]}" rest"#));
        // A value closed on the next line leaves the label after it a
        // phrase's start.
        assert_eq!(last_words(b"auth: \"x\r\nx\" password: hunter2X\r\n").as_deref(), Some("auth: [redacted] password: [redacted]"));
        // Only a value `redact` cuts runs on: an error's own `Unauthorized:`
        // does not take the line after it, whose label is still cut.
        assert_eq!(last_words(b"HTTP 401 Unauthorized: \"x\r\npassword: hunter2\"\r\n").as_deref(), Some("HTTP 401 Unauthorized: \"x password: [redacted]"));
        // An apostrophe in the reason closes nothing.
        assert_eq!(last_words(b"auth: 'chatgpt\r\nError: You've hit your usage limit\r\n").as_deref(), Some("auth: [redacted] Error: You've hit your usage limit"));
        // A scheme of any name, its credential on the next line.
        assert_eq!(last_words(b"proxy refused Authorization: Bot\r\nabc123\r\n").as_deref(), Some("proxy refused Authorization: [redacted]"));
        // An address before the label, cut first, does not let the open
        // quote take the reason either.
        assert_eq!(
            last_words(b"signed in as ada@example.com auth: \"chatgpt\r\nError: Failed to refresh token: 401 Unauthorized\r\nPlease run codex login\r\n").as_deref(),
            Some("signed in as [email] auth: [redacted] Error: Failed to refresh token: 401 Unauthorized Please run codex login")
        );
    }

    #[cfg(unix)]
    #[test]
    fn tail_refuses_symlinked_transcript_file() {
        let dir = tempfile::tempdir().unwrap();
        let secret = dir.path().join("secret.txt");
        std::fs::write(&secret, "top-secret-line\n").unwrap();
        let link = dir.path().join("transcript.jsonl");
        std::os::unix::fs::symlink(&secret, &link).unwrap();

        let tail = Tail::from_offset(link, 0, echo);
        assert!(tail.drain().is_empty(), "Tail must refuse symlinked transcript files");
    }

    fn a_split_multibyte_character_is_not_decoded_until_it_is_whole() {
        let mut s = Streamer::at(0, echo);
        let text = "café\n".as_bytes();
        assert!(s.push(&text[..4]).is_empty());
        let out = s.push(&text[4..]);
        assert!(matches!(&out[0], Payload::Status { text, .. } if text == "café"));
    }

    #[test]
    fn streamer_parses_each_claude_and_codex_record_only_once_with_linear_cursor() {
        let claude_line = r#"{"type":"user","uuid":"u1","timestamp":"2026-11-01T14:00:00Z","message":{"role":"user","content":"hello"}}"#;
        let codex_line = r#"{"type":"event_msg","timestamp":"2026-11-01T14:00:01Z","payload":{"type":"task_started"}}"#;

        let mut claude = Streamer::at(0, crate::harness::claude::transcript::decode_line)
            .marking(Some(crate::harness::claude::transcript::decode_marked));
        let mut batch = String::new();
        for _ in 0..500 {
            batch.push_str(claude_line);
            batch.push('\n');
        }
        // Append an incomplete trailing fragment to verify single trailing drain preserves it.
        batch.push_str(&claude_line[..20]);
        STREAMER_JSON_PARSES.with(|c| c.set(0));
        let records = claude.push_records(batch.as_bytes());
        assert_eq!(records.len(), 500);
        assert_eq!(STREAMER_JSON_PARSES.with(|c| c.get()), 500, "each JSONL line must be parsed exactly once");
        assert_eq!(records[0].1, Some(TurnMark::Opened));
        assert_eq!(records[0].2, "2026-11-01T14:00:00Z");
        // Finish the partial line.
        let mut rest = claude_line.as_bytes()[20..].to_vec();
        rest.push(b'\n');
        let tail_records = claude.push_records(&rest);
        assert_eq!(tail_records.len(), 1);
        assert_eq!(STREAMER_JSON_PARSES.with(|c| c.get()), 501);

        let mut codex = Streamer::at(0, crate::harness::codex::rollout::decode_line)
            .marking(Some(crate::harness::codex::rollout::decode_marked));
        STREAMER_JSON_PARSES.with(|c| c.set(0));
        let codex_records = codex.push_records(format!("{codex_line}\n").as_bytes());
        assert_eq!(codex_records.len(), 1);
        assert_eq!(codex_records[0].1, Some(TurnMark::Opened));
        assert_eq!(STREAMER_JSON_PARSES.with(|c| c.get()), 1);
    }

    #[test]
    fn tui_batch_1() {
        reading_a_tail_and_pointing_it_elsewhere_at_once_never_wait_on_each_other();
        readiness_flips_when_the_session_starts_and_not_before();
        a_cli_that_does_not_announce_its_start_is_never_waited_on_for_one();
        only_the_first_session_start_counts();
        a_reply_is_published_once_whichever_of_stop_and_the_record_lands_first();
        the_same_reply_in_the_next_turn_is_not_mistaken_for_one_already_seen();
        a_turn_is_closed_once_whichever_closer_arrives_first();
        a_turn_a_hook_opened_waits_for_one_prompt();
    }

    #[test]
    fn tui_batch_2() {
        a_boundary_with_no_prompt_behind_it_is_not_a_turn();
        trailing_whitespace_does_not_make_a_reply_look_new();
        records_keep_source_timestamps_and_never_invent_missing_history();
        records_say_where_they_stand_in_their_conversation();
        records_already_logged_elsewhere_are_left_out();
        a_prompt_is_pasted_and_submitted_separately();
        the_enter_waits_for_the_paste_to_be_read_and_no_longer();
    }

    #[test]
    fn tui_batch_3() {
        the_enter_waits_for_the_cli_to_draw_after_reading_the_paste();
        newlines_become_carriage_returns_and_escapes_lose_their_bite();
        a_prompt_ending_in_a_mention_gets_a_space_so_the_picker_does_not_take_the_enter();
        a_prompt_ending_in_a_backslash_gets_a_space_so_the_enter_sends_instead_of_breaking_the_line();
        a_slash_command_is_typed_so_the_palette_opens();
        the_tail_reads_only_what_was_appended();
        a_tail_with_no_file_yet_reads_everything_once_it_is_named();
    }

    #[test]
    fn tui_batch_4() {
        a_cli_s_last_words_are_what_it_printed_less_the_terminal_s_controls();
        a_long_last_word_keeps_its_end_where_the_reason_is();
        a_credential_the_cut_falls_in_is_redacted_whole();
        a_quote_left_open_takes_its_own_line_not_the_reason_after_it();
        a_secret_on_the_line_after_its_label_is_redacted();
        a_value_that_runs_over_lines_goes_whole();
        a_split_multibyte_character_is_not_decoded_until_it_is_whole();
    }
}
