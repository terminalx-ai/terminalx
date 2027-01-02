//! Recovery messages are an allowlist: provider diagnostics never become UI text.
use crate::events::{Payload, TurnStatus};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
/// `Tool` is no longer raised (#400): a failed tool is a row in the transcript,
/// not a state of the session. It stays for the logs that recorded it and for
/// the text a failed tool's result is replaced with.
///
/// `Unsent` is a launch finding the CLI never took the tab's last prompt
/// (#663): the conversation starts without it, and the reader can send it
/// again. It is never what an error classifies as.
pub enum RecoveryKind { Capacity, UsageLimit, ContextLimit, Tool, Timeout, DeliveryUnconfirmed, Unsent, Disconnected, PermissionExpired, SignedOut, Failed }

/// True when provider/CLI text reports reaching the model's context window limit.
pub fn is_context_limit(message: &str) -> bool {
    let text = message.to_ascii_lowercase();
    if [
        "prompt is too long",
        "context_length_exceeded",
        "context length exceeded",
        "context-length-exceeded",
        "maximum context length",
        "conversation is too long",
        "input is too long",
        "context limit",
    ]
    .iter()
    .any(|s| text.contains(s))
    {
        return true;
    }
    if text.contains("context window") && ["full", "exceeded", "limit", "out of room"].iter().any(|w| text.contains(w)) {
        return true;
    }
    text.contains("exceeds") && text.contains("context")
}

impl RecoveryKind {
    /// The app's own guess, or a report of something that ends no turn: the
    /// agent may be at work all the while.
    pub fn is_guess(self) -> bool {
        matches!(self, Self::Timeout | Self::DeliveryUnconfirmed | Self::PermissionExpired | Self::Tool)
    }

    pub fn classify(message: &str) -> Self {
        let text = message.to_ascii_lowercase();
        // The agent's own sign-in lapsed: nothing works again until the user
        // signs in, so retrying first only fails the same way.
        if ["run /login", "authentication_failed", "oauth token has expired", "run codex login", "agent is signed out"].iter().any(|s| text.contains(s)) {
            Self::SignedOut
        } else if is_context_limit(&text) {
            // Classify context overflow before UsageLimit so phrases like
            // "context window limit reached" unlock "Compact in place" instead
            // of being misclassified as a plan quota limit or generic error.
            Self::ContextLimit
        } else
        // The user's own plan ran out, not the provider: retrying before the
        // reset fails the same way.
        if ["usage limit", "usage_limit", "hit your", "limit reached", "quota"].iter().any(|s| text.contains(s)) {
            Self::UsageLimit
        } else if ["capacity", "overloaded", "rate limit", "rate_limit", "too many requests", "429", "529"].iter().any(|s| text.contains(s)) {
            Self::Capacity
        } else if ["timeout", "timed out", "no progress"].iter().any(|s| text.contains(s)) {
            Self::Timeout
        } else if ["network", "disconnect", "connection", "broken pipe", "closed", "eof",
            // As the agents name it without the word: "Unable to connect to API (ECONNRESET)". Twin of `classifyRecovery` in recovery.ts.
            "econnreset", "econnrefused", "enotfound", "enetunreach", "unable to connect", "could not connect", "fetch failed", "socket hang up", "error sending request"].iter().any(|s| text.contains(s)) {
            Self::Disconnected
        } else { Self::Failed }
    }
    pub fn message(self) -> &'static str {
        match self {
            Self::Capacity => "The provider is at capacity. Retry or choose another available model.",
            Self::UsageLimit => "Your plan's usage limit is reached. Wait for it to reset, or continue on another model.",
            Self::ContextLimit => "This chat reached the model's context limit. Compact the conversation to free up room here, or continue in a new session.",
            Self::Tool => "A tool or command failed. Review its outcome before continuing.",
            Self::Timeout => "No progress was confirmed before the timeout. The process outcome is unknown.",
            Self::DeliveryUnconfirmed => "Prompt delivery could not be confirmed. Check the terminal: if your message is still in the agent's input, press Enter there to send it. To resend instead, stop the session, then press Up in the composer to recall your message.",
            Self::Unsent => "The agent never received your last prompt. Resend it, or send something new.",
            Self::Disconnected => "The connection was lost. The process outcome is unknown.",
            Self::PermissionExpired => "The permission request expired. Check the terminal for a new request or stop the session.",
            Self::SignedOut => "The agent is signed out, or its sign-in expired. Sign in again, then retry.",
            Self::Failed => "The agent encountered an error. Review the conversation before continuing.",
        }
    }
}

/// What "Continue here" sends, and what a tab switched to another account
/// after hitting its usage limit is sent so its work goes on (#981).
pub const CONTINUE_PROMPT: &str = "continue";

/// The most of an agent's own words the chat shows under an error, in characters.
pub const DETAIL_CHARS: usize = 240;

/// The agent's own words for a failure before it ever worked (#667): a launch
/// that was refused, or a CLI that exited during startup. The chat shows them
/// under the allowlisted message, so "update Codex" or "unauthorized (401)"
/// is in sight without opening the terminal. Mid-turn provider text never
/// gets here: the tab's own diagnostics keep that.
///
/// Only the last line, as plain text, with what looks like a credential, an
/// address, a URL's path or a home folder cut out, and at most
/// [`DETAIL_CHARS`]. Reading its own result back gives the same result.
pub fn detail(text: &str) -> Option<String> {
    let plain = plain_text(text);
    let line = plain.lines().map(str::trim).rfind(|line| !line.is_empty())?;
    let line = redact(line);
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    if line.chars().count() <= DETAIL_CHARS {
        return Some(line.to_string());
    }
    Some(line.chars().take(DETAIL_CHARS - 1).chain(std::iter::once('…')).collect())
}

/// Why a tool or command failed, for the person and the agents that read the
/// chat: "permission denied" and "no such file" ask for different things.
///
/// A short failure whole. Of a longer one the first line, where a refusal says
/// its reason, and the last two, where a command does. Each line is cut as
/// [`detail`] cuts its own. Reading its own result back gives the same result.
fn tool_failure(text: &str) -> Option<String> {
    let lines: Vec<String> = plain_text(text).lines().filter_map(detail).collect();
    match lines.as_slice() {
        [] => None,
        short if short.len() <= 4 => Some(short.join("\n")),
        [first, .., before, last] => Some([first, "…", before, last].join("\n")),
        _ => None,
    }
}

/// What a terminal shows, without its escape sequences or control bytes.
/// A carriage return ends a line, as it does on screen.
fn plain_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                // CSI: parameters up to the final byte.
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC and the other strings: up to BEL or ESC \.
                Some(']' | 'P' | '_' | '^' | 'X') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\r' | '\n' => out.push('\n'),
            '\t' => out.push(' '),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// The words that make a name a credential's: `password`, `api_key`,
/// `refresh_token`, `Set-Cookie`, `OPENAI_API_KEY`.
pub(crate) const CREDENTIAL_WORDS: &str = "token|secret|password|passwd|passphrase|api[_-]?key|apikey|credential|auth|cookie|private[_-]?key";

/// The words a bare `key:` label has to end in to count: `Unauthorized:` or
/// `auth.json:` is an error's own words, `password:` is not.
pub(crate) const CREDENTIAL_ENDS: &str = "token|secret|password|passwd|passphrase|api[_-]?key|apikey|credentials?|auth|authorization|cookie|private[_-]?key";

/// Cut from one line what must not reach a chat: credentials, addresses, a
/// URL's userinfo, path and query, and the account folder in a path. Run
/// until nothing more is cut: what one rule leaves (`[email]`, `~`) can make
/// the next label read as the start of a phrase, so the result read back is
/// the same result.
pub(crate) fn redact(line: &str) -> String {
    let mut line = line.to_string();
    for _ in 0..4 {
        let next = redact_once(&line);
        if next == line {
            break;
        }
        line = next;
    }
    line
}

/// What `redact_once` cuts with, in order: `before`, bare labels, `after`,
/// then long opaque runs.
struct Rules {
    before: [(regex::Regex, &'static str); 7],
    label: regex::Regex,
    after: [(regex::Regex, &'static str); 2],
    opaque: regex::Regex,
}

fn redact_once(line: &str) -> String {
    use regex::Regex;
    use std::sync::OnceLock;
    static RULES: OnceLock<Rules> = OnceLock::new();
    let rules = RULES.get_or_init(|| {
        let pattern = |text: &str| Regex::new(text).expect("valid pattern");
        let (words, ends) = (CREDENTIAL_WORDS, CREDENTIAL_ENDS);
        // A value: escaped JSON's `\"…\"`; quoted, escaped quotes and all; an
        // object or a list, two levels deep and with its strings, whole; one
        // of those left open, as a line cut short leaves it, to the end of
        // the line; an auth scheme and its credential (`Bearer abc`,
        // `` `Bearer abc` ``), or the `[redacted]` the Bearer rule left; or
        // bare, up to a space, a comma or a semicolon.
        let string = r#""(?:[^"\\]|\\.)*""#;
        let escaped = r#"\\"(?:[^"\\]|\\[^"])*\\""#;
        let quoted = format!(r"{string}|'(?:[^'\\]|\\.)*'");
        let nested = format!(r#"\{{(?:{string}|[^{{}}"]|\{{(?:{string}|[^{{}}"])*\}})*\}}|\[(?:{string}|[^\[\]"]|\[(?:{string}|[^\[\]"])*\])*\]"#);
        let open = r#"\\?["'{\[].*"#;
        let bare = r#"[^\s,;{\["'][^\s,;]*"#;
        let schemed = format!(r"[`<(]?(?:bearer|basic|token|digest|negotiate|oauth|apikey|ssws|ntlm)\s+(?:\[redacted\][`>)]?|{bare})");
        let value = format!("{escaped}|{quoted}|{nested}|{open}|{schemed}|{bare}");
        // A cookie's `name=value` pairs, a value quoted or left open.
        let cookie_value = format!(r#"(?:{string}|["'].*|[^\s,;"']*)"#);
        let cookie = format!(r#"[^\s,;"'=]+(?:={cookie_value})?(?:;\s*[^\s,;"'=]+={cookie_value})*"#);
        // A flag's value that looks like a secret, with a digit or a mark in
        // it: `--password hunter2`, not `--with-api-key or`.
        let mark = "0-9_+/=@#$%^&*!~.";
        let secretish = format!(r#"(?:[{mark}][^\s,;]*|[^\s,;{{\["'{mark}-][^\s,;{mark}]*[{mark}][^\s,;]*)"#);
        Rules {
            before: [
                // Scheme and host only.
                (pattern(r#"(?i)\b([a-z][a-z0-9+.-]*)://(?:[^\s/@()<>"']*@)?([^\s/?#()<>"']+)[^\s()<>"']*"#), "$1://$2"),
                // A Bearer or Basic credential wherever it is, the quote or
                // the backslash that ends it left in place.
                (pattern(r#"(?i)\b(bearer|basic)\s+[^\s,;"'`\\]+"#), "$1 [redacted]"),
                // An `Authorization` value is a scheme, whatever it is, and
                // the credential after it.
                (pattern(&format!(r#"(?i)(["']?)\b((?:proxy-)?authorization)(["']?\s*[=:]\s*)({escaped}|{quoted}|{nested}|{open}|[`<(]?[a-z][a-z0-9._~+/-]*\s+(?:\[redacted\][`>)]?|{bare})|{bare})"#)), "$1$2$3[redacted]"),
                // A cookie is secret whole: every `name=value` pair of it.
                (pattern(&format!(r#"(?i)(["']?)\b((?:set-)?cookie)(["']?\s*[=:]\s*)({escaped}|{quoted}|{nested}|{open}|{schemed}|{cookie})"#)), "$1$2$3[redacted]"),
                // A quoted key is a key, never prose: any name with a
                // credential word in it, `"key": "value"`, `"key" = "value"`,
                // `"key" => "value"` and escaped JSON's `\"key\":\"value\"`.
                (pattern(&format!(r#"(?i)(\\?["'])([a-z0-9_.-]*(?:{words})[a-z0-9_.-]*)(\\?["']\s*(?:=>|[:=])\s*)({value})"#)), "$1$2$3[redacted]"),
                // `key=value` and `key => value`, for any name with a
                // credential word in it.
                (pattern(&format!(r"(?i)\b([a-z0-9_.-]*(?:{words})[a-z0-9_.-]*)(\s*=>?\s*)({value})")), "$1$2[redacted]"),
                // `--password hunter2`, a flag and its value.
                (pattern(&format!(r#"(?i)(\s|^)(--?[a-z0-9_-]*(?:{words})[a-z0-9_-]*)(\s+)({quoted}|["'].*|{secretish})"#)), "$1$2$3[redacted]"),
            ],
            // `key: value`, cut only where a phrase starts (`cut_labels`).
            label: pattern(&format!(r"(?i)\b([a-z0-9_.-]*(?:{ends}))(\s*:\s*)({value})")),
            after: [
                (pattern(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[email]"),
                (pattern(r"(?i)(?:/Users|/home)/[^/\s]+|/root\b|\b[a-z]:\\Users\\[^\\\s]+"), "~"),
            ],
            // A long run of letters and digits together is a token, a key or an id.
            opaque: pattern(r"[A-Za-z0-9_\-+=.]{24,}"),
        }
    });
    let mut line = line.to_string();
    for (pattern, replacement) in &rules.before {
        line = pattern.replace_all(&line, *replacement).into_owned();
    }
    line = cut_labels(&rules.label, &line);
    for (pattern, replacement) in &rules.after {
        line = pattern.replace_all(&line, *replacement).into_owned();
    }
    rules
        .opaque
        .replace_all(&line, |found: &regex::Captures| {
            let text = &found[0];
            if text.bytes().any(|b| b.is_ascii_digit()) && text.bytes().any(|b| b.is_ascii_alphabetic()) { "[redacted]".to_string() } else { text.to_string() }
        })
        .into_owned()
}

/// Cut `key: value` where a phrase starts: at the start of the line, after a
/// mark (`refused: password: hunter2`, `[redacted] secret: s3`) or after a
/// colon and a space; not after a word (`Failed to refresh token: 401
/// Unauthorized`) or a path's `::` (`codex_core::auth: Failed to refresh`).
/// The text before is read, not taken, so a value just cut still starts the
/// next phrase; and a label passed over is passed over by its key only, so
/// one in its value (`refresh token: id_token: …`) is still read.
fn cut_labels(label: &regex::Regex, line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let (mut kept, mut from) = (0, 0);
    while from < line.len() {
        let Some(found) = label.captures_at(line, from) else { break };
        let (whole, key) = (found.get(0).expect("the match"), found.get(1).expect("the key"));
        if starts_a_phrase(&line[..whole.start()]) {
            out.push_str(&line[kept..whole.start()]);
            out.push_str(key.as_str());
            out.push_str(&found[2]);
            out.push_str("[redacted]");
            kept = whole.end();
            from = whole.end();
        } else {
            from = key.end();
        }
    }
    out.push_str(&line[kept..]);
    out
}

fn starts_a_phrase(before: &str) -> bool {
    let trimmed = before.trim_end();
    match trimmed.chars().next_back() {
        None => true,
        Some(':') => trimmed.len() < before.len(),
        Some(c) => !(c.is_ascii_alphanumeric() || "_.-".contains(c)),
    }
}

/// Whether an agent's own words say its provider refused its sign-in (#667):
/// a 401, "unauthorized", "sign in again", a token that could not be
/// refreshed. Only for words that are the agent's own about its account —
/// what a CLI printed as it exited during startup, or a Codex turn's error,
/// which is about its model request — never a tool's output, where a 401 is
/// that tool's. A refresh that failed for want of a network is not a refusal.
pub fn sign_in_refused(text: &str) -> bool {
    use std::sync::OnceLock;
    static STATUS_401: OnceLock<regex::Regex> = OnceLock::new();
    let text = plain_text(text).to_ascii_lowercase();
    if RecoveryKind::classify(&text) == RecoveryKind::SignedOut {
        return true;
    }
    // 401 as a status, not a line number (`app.rs:401:9`) or a version.
    let status = STATUS_401.get_or_init(|| regex::Regex::new(r"\(401\)|\b(?:status|http|code|error|returned|response)(?: code)?[\s:=]*401\b").expect("valid pattern"));
    const REFUSED: &[&str] = &[
        "unauthorized", "unauthenticated", "invalid_grant", "invalid api key", "invalid_api_key", "invalid_token", "not logged in", "not signed in",
        "sign in again", "sign-in again", "log in again", "login again", "re-authenticate", "reauthenticate", "token expired", "token has expired",
        "token is expired", "token_expired", "token was revoked", "token has been revoked", "token_revoked", "refresh token was already used",
        "refresh_token_reused", "authentication failed", "authentication_error",
    ];
    if status.is_match(&text) || REFUSED.iter().any(|marker| text.contains(marker)) {
        return true;
    }
    const REFRESH: &[&str] = &["refresh token", "token refresh", "could not be refreshed", "failed to refresh", "refresh failed", "please log in", "please sign in", "login required", "sign-in required", "sign in required"];
    const UNREACHED: &[&str] = &[
        "connection refused", "connection reset", "connection closed", "timed out", "timeout", "dns", "error sending request", "network", "could not resolve",
        "failed to lookup", "name resolution", "tls", "certificate", "handshake", "too many requests", "429", "500", "502", "503", "504", "unavailable", "proxy",
    ];
    REFRESH.iter().any(|marker| text.contains(marker)) && !UNREACHED.iter().any(|marker| text.contains(marker))
}

/// What a CLI printed as it exited before it ever worked (#667), read from
/// the end of its pane's output: the line to show, and whether it says the
/// provider refused the agent's sign-in.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EarlyExit {
    pub detail: Option<String>,
    pub sign_in_refused: bool,
    /// Claude Code does not work in the chosen mode as root. The conversation
    /// it was to resume is whole.
    pub mode_refused: bool,
}

impl EarlyExit {
    /// The last lines are the error and a hint after it, not the screen a
    /// TUI may have drawn before.
    const LINES: usize = 3;
    const BYTES: usize = 8 * 1024;

    pub fn read(output: &[u8]) -> Self {
        Self::said(&String::from_utf8_lossy(&output[output.len().saturating_sub(Self::BYTES)..]))
    }

    /// The same, of text the agent wrote (a protocol error, its stderr).
    pub fn said(text: &str) -> Self {
        let plain = plain_text(text);
        let lines: Vec<&str> = plain.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
        let tail = lines[lines.len().saturating_sub(Self::LINES)..].join("\n");
        Self { detail: detail(&tail), sign_in_refused: sign_in_refused(&tail), mode_refused: crate::harness::claude::root::refused_bypass(&tail) }
    }

    /// What it leaves the tab needing.
    pub fn recovery(&self) -> RecoveryKind {
        if self.sign_in_refused {
            RecoveryKind::SignedOut
        } else if self.detail.as_deref().is_some_and(is_context_limit) {
            RecoveryKind::ContextLimit
        } else {
            RecoveryKind::Failed
        }
    }
}

/// Compute a stable fingerprint of meaningful terminal screen content, stripping
/// ANSI escape sequences, spinner glyphs, and ticking elapsed-time counters so
/// spinner-only redraws never mask a genuinely stalled turn.
pub fn semantic_screen_fingerprint(raw: &str) -> u64 {
    let plain = plain_text(raw);
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut feed = |b: u8| {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100_0000_01b3);
    };
    let mut in_word = false;
    for token in plain.split_whitespace() {
        // Strip common Braille/block/ASCII spinner glyphs and lone elapsed
        // counters (e.g. "12s", "1m", "00:42", "(45s)") that tick without real
        // semantic progress.
        let cleaned: String = token
            .chars()
            .filter(|c| !matches!(
                c,
                '\u{2800}'..='\u{28FF}'
                    | '◐' | '◓' | '◑' | '◒'
                    | '◴' | '◷' | '◶' | '◵'
                    | '◰' | '◳' | '◲' | '◱'
                    | '✶' | '✸' | '✹' | '✺' | '✻' | '✼' | '✽' | '✢' | '✳' | '✴' | '·'
            ))
            .collect();
        if cleaned.is_empty() || matches!(cleaned.as_str(), "|" | "/" | "-" | "\\") {
            continue;
        }
        let core = cleaned.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | '.'));
        if is_elapsed_timer_token(core) {
            continue;
        }
        if in_word {
            feed(b' ');
        }
        for b in cleaned.bytes() {
            feed(b);
        }
        in_word = true;
    }
    hash
}

fn is_elapsed_timer_token(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    // Match "12s", "1m", "2h", "450ms", "1m23s", or "01:23".
    if token.contains(':') && token.bytes().all(|b| b.is_ascii_digit() || b == b':') {
        return token.bytes().any(|b| b.is_ascii_digit());
    }
    let mut seen_digit = false;
    let mut saw_unit = false;
    let bytes = token.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            seen_digit = true;
            i += 1;
        } else if seen_digit && bytes[i] == b'm' && bytes.get(i + 1) == Some(&b's') {
            saw_unit = true;
            i += 2;
        } else if seen_digit && matches!(bytes[i], b's' | b'm' | b'h') {
            saw_unit = true;
            i += 1;
        } else {
            return false;
        }
    }
    seen_digit && saw_unit
}

/// Returns true when an existing JSONL transcript/rollout file is empty or
/// corrupted (contains no valid JSON object records, or has trailing invalid
/// non-JSON garbage that causes `--resume` to crash on startup).
pub fn is_corrupted_jsonl(path: &std::path::Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return true;
    };
    let mut valid_objects = 0usize;
    let mut invalid_lines = 0usize;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<serde_json::Value>(trimmed) {
            Ok(serde_json::Value::Object(_)) => valid_objects += 1,
            _ => invalid_lines += 1,
        }
    }
    valid_objects == 0 || invalid_lines > 0
}

/// How long closing a tab waits for its agent to exit before it gives up
/// and leaves the tab open (PRO-291).
pub const CLOSE_WAIT_SECS: u64 = 10;

/// Why a tab is still open after its close: its agent did not exit in time.
pub fn close_timed_out(agent: &str) -> String {
    format!("{agent} didn't stop within {CLOSE_WAIT_SECS} seconds")
}

/// Whether a stop's error says the agent's exit was never confirmed, the
/// words every stop path uses for it.
pub fn exit_unconfirmed(message: &str) -> bool {
    message.contains("exit could not be confirmed")
}

/// What a new tab whose agent exited while starting says (PRO-291), by the
/// program's own name (`claude`, `codex`): the reason on the first line, and the agent's own last line, when it left
/// one, on the second. The app shows the two apart.
pub fn startup_failure(agent: &str, exit: &EarlyExit) -> String {
    match &exit.detail {
        Some(detail) => format!("{agent} exited while starting\n{detail}"),
        None => format!("{agent} exited while starting"),
    }
}

/// How long the session watcher waits before it says anything about a turn.
#[derive(Debug, Clone, Copy)]
pub struct Patience {
    /// Silence interval for legacy PTY tabs, structured agents that never took
    /// the turn up, and turns no live structured process owns.
    pub stall: std::time::Duration,
    /// How long the hooks get to close a turn the transcript says has ended.
    pub settle: std::time::Duration,
}

impl Patience {
    pub const DEFAULT: Self = Self { stall: std::time::Duration::from_secs(300), settle: std::time::Duration::from_secs(10) };
}

/// Silence is an unknown outcome, never proof that a command failed or exited.
pub fn is_stale(working: bool, quiet: std::time::Duration, limit: Option<std::time::Duration>) -> bool {
    working && limit.is_some_and(|limit| quiet >= limit)
}

/// What a chat waits for that a restart cut off, in the words of its notice (`CutOffTurnNotice`), in place of those of
/// a lost connection, whose warning it leaves.
pub const CUT_OFF_BY_RESTART: &str = "A restart cut this answer off.";

/// Restore attention after a restart without resurrecting a running claim.
pub const SESSION_CLOSED_MESSAGE: &str = "Session closed. Untracked or remote commands may still be running; verify their outcome before continuing.";

pub fn from_history(events: &[crate::events::AgentEvent]) -> Option<RecoveryKind> {
    let (recovery, open) = replay(events);
    recovery.or(open.then_some(RecoveryKind::Disconnected))
}

/// Whether the log's last turn never ended, as far as the log says.
pub fn turn_left_open(events: &[crate::events::AgentEvent]) -> bool { replay(events).1 }

fn replay(events: &[crate::events::AgentEvent]) -> (Option<RecoveryKind>, bool) {
    let mut recovery = None;
    let mut open = false;
    // The messages of which it is not known whether they arrived.
    let mut unconfirmed = std::collections::HashSet::new();
    // A lost connection was taken down, so the turn it was about is over,
    // though nothing in the log ended it. Only the agent's own work after it,
    // or a wait for it, says that the turn went on.
    let mut let_go = false;
    for event in events.iter().filter(|event| event.subagent.is_none()) {
        let ran = is_timeout_clearing_progress(&event.payload) || matches!(event.payload, Payload::Recovery { kind: Some(RecoveryKind::Timeout) });
        if let_go && ran { open = true; let_go = false; }
        match &event.payload {
            Payload::Recovery { kind: None } if recovery == Some(RecoveryKind::Disconnected) => { open = false; recovery = None; let_go = true; }
            // Older logs raised one for every failed tool, mid-turn (#400).
            Payload::Recovery { kind } => recovery = kind.filter(|kind| *kind != RecoveryKind::Tool)
                .map(|kind| if kind == RecoveryKind::Unsent && !unconfirmed.is_empty() { RecoveryKind::DeliveryUnconfirmed } else { kind }),
            Payload::UserMessage { queued: false, .. } => { open = true; recovery = None; unconfirmed.clear(); }
            Payload::TurnStarted { .. } => { open = true; recovery = None; unconfirmed.clear(); }
            // Native submission is acknowledged before turn/started. That
            // interval is already an accepted turn, even after a crash.
            Payload::PromptAbsorbed { .. } if !open => { open = true; recovery = None; unconfirmed.clear(); }
            // Looked at since: it certainly never arrived.
            Payload::PromptWithdrawn { prompt_seq, unconfirmed: false } => { unconfirmed.remove(prompt_seq); }
            Payload::PromptWithdrawn { prompt_seq, unconfirmed: true } => {
                unconfirmed.insert(*prompt_seq);
                if !open && recovery.is_none() { recovery = Some(RecoveryKind::DeliveryUnconfirmed); }
            }
            Payload::TurnCompleted { status, auth_failed, .. } => {
                open = false;
                let_go = false;
                if *status == TurnStatus::Ok && !*auth_failed {
                    recovery = None;
                }
            }
            Payload::Status { text, .. } if text == SESSION_CLOSED_MESSAGE => { open = false; recovery = None; unconfirmed.clear(); let_go = false; }
            // Another conversation took the tab's terminal (#437): whatever
            // was owed to the one before is not owed by this one.
            Payload::Conversation { .. } => { open = false; recovery = None; unconfirmed.clear(); let_go = false; }
            Payload::PermissionDecided { label, .. } if label == "Lapsed" => recovery = Some(RecoveryKind::PermissionExpired),
            payload if recovery == Some(RecoveryKind::Timeout) && is_timeout_clearing_progress(payload) => {
                recovery = None;
            }
            _ => {}
        }
    }
    (recovery, open)
}

/// Real agent progress that disproves a prior silence/timeout warning when
/// replaying a tab's event history.
fn is_timeout_clearing_progress(payload: &Payload) -> bool {
    use crate::events::Delta;
    matches!(
        payload,
        Payload::ToolCallStarted { .. }
            | Payload::ToolCallCompleted { .. }
            | Payload::AssistantText { .. }
            | Payload::Reasoning { .. }
            | Payload::FileEdits { .. }
            | Payload::ModelRequestStarted
            | Payload::Delta(
                Delta::TextDelta { .. } | Delta::ThinkingDelta { .. } | Delta::InputDelta { .. }
            )
    )
}

/// Claude refreshes a rejected login before its second attempt, and on a dead
/// login gives up after that. A 401/auth failure still retried at attempt >= 3
/// is a blind retry loop that will never clear without re-authentication
/// (PRO-610).
pub const AUTH_RETRY_LOOP_THRESHOLD: u32 = 3;

/// Whether a provider `ApiRetry` indicates a stuck 401 / auth retry loop that
/// should be aborted immediately and transitioned to `RecoveryKind::SignedOut`.
pub fn is_auth_retry_loop(attempt: u32, reason: Option<&str>) -> bool {
    attempt >= AUTH_RETRY_LOOP_THRESHOLD && reason.is_some_and(sign_in_refused)
}

/// What a turn that ended in an error ended on: by the agent's own last words, or where it has none by the reason
/// that came with the end.
fn ended_on(final_text: Option<&str>, detail: Option<&str>) -> RecoveryKind {
    RecoveryKind::classify([final_text, detail].into_iter().flatten().find(|said| !said.trim().is_empty()).unwrap_or_default())
}

/// What ends a turn or stops the agent getting any further. A tool or command
/// that failed is neither: the agent reads the result and carries on, and a
/// turn that ends badly says so itself.
pub fn failure(payload: &Payload) -> Option<RecoveryKind> {
    match payload {
        Payload::Error { message, .. } => Some(RecoveryKind::classify(message)),
        // The agent said its provider refused its sign-in, in whatever words (#667).
        Payload::TurnCompleted { auth_failed: true, .. } => Some(RecoveryKind::SignedOut),
        Payload::TurnCompleted { status: TurnStatus::Error, final_text, detail, .. } => Some(ended_on(final_text.as_deref(), detail.as_deref())),
        // Some providers emit rate-limit warnings while requests still succeed.
        Payload::RateLimited { status, .. } if status.as_deref() == Some("rejected") => Some(RecoveryKind::UsageLimit),
        // Break Claude's blind 401/auth retry loop at attempt >= 3 instead of
        // waiting for max_retries exhaustion (PRO-610).
        Payload::ApiRetry { attempt, reason, .. } if is_auth_retry_loop(*attempt, reason.as_deref()) => Some(RecoveryKind::SignedOut),
        Payload::ApiRetry { attempt, max_retries, reason } if attempt >= max_retries => Some(
            if reason.as_deref().is_some_and(sign_in_refused) {
                RecoveryKind::SignedOut
            } else {
                RecoveryKind::classify(reason.as_deref().unwrap_or(""))
            },
        ),
        _ => None,
    }
}

pub fn diagnose(path: &std::path::Path, payload: &Payload) {
    if let Ok(line) = serde_json::to_string(payload) {
        append_diagnostic(path, &line);
    }
}

/// Private transport evidence, never a chat event or a lifecycle signal.
pub(crate) fn diagnose_codex_stdio(path: &std::path::Path, detail: serde_json::Value) {
    let line = serde_json::json!({
        "type": "codex_stdio_diagnostic",
        "ts": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "detail": detail,
    });
    append_diagnostic(path, &line.to_string());
}

/// One stage of a composer prompt's way into a PTY-first CLI: `ready`,
/// `body_written`, `submit_written`, then `accepted` or `unconfirmed`.
///
/// Counts and timings only. `seq` is the prompt's own event number in this
/// tab's log; nothing here is the prompt, a path, a command or an id that
/// means anything outside the tab, so the lines can be quoted in a report.
pub fn diagnose_delivery(path: &std::path::Path, seq: u64, stage: &str, elapsed: std::time::Duration, detail: serde_json::Value) {
    let mut line = serde_json::json!({
        "type": "prompt_delivery",
        "ts": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "seq": seq,
        "stage": stage,
        "elapsed_ms": elapsed.as_millis() as u64,
    });
    if let (Some(line), serde_json::Value::Object(detail)) = (line.as_object_mut(), detail) {
        line.extend(detail);
    }
    log::info!("prompt delivery: {line}");
    append_diagnostic(path, &line.to_string());
}

/// One step of a composer send, by the clocks that saw it (#727): `received`
/// (the runtime took the send, with when the window says Send was pressed),
/// `delivered` (the agent took the prompt) and `shown` (the window drew the
/// message as sent). Lines of one send share its `seq`; together they say
/// which step a slow send spent its time in.
///
/// Times and counts only, as for [`diagnose_delivery`].
pub fn diagnose_send(path: &std::path::Path, seq: u64, stage: &str, detail: serde_json::Value) {
    let mut line = serde_json::json!({
        "type": "send_timing",
        "ts": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "seq": seq,
        "stage": stage,
    });
    if let (Some(line), serde_json::Value::Object(detail)) = (line.as_object_mut(), detail) {
        line.extend(detail);
    }
    log::info!("send timing: {line}");
    append_diagnostic(path, &line.to_string());
}

/// Fixed opener labels and elapsed time only, safe to include in bug reports.
pub fn diagnose_stall(path: &std::path::Path, opener: Option<(&'static str, &'static str)>, quiet: std::time::Duration) {
    let (source, kind) = opener.unwrap_or(("unknown", "unknown"));
    let line = serde_json::json!({
        "type": "session_stall",
        "ts": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "opener_source": source,
        "opener_kind": kind,
        "quiet_ms": quiet.as_millis() as u64,
    });
    log::info!("session stall: {line}");
    append_diagnostic(path, &line.to_string());
}

pub(crate) fn append_diagnostic(path: &std::path::Path, line: &str) {
    // Two bounded private files. Diagnostic failures never affect work.
    const LIMIT: u64 = 1024 * 1024;
    static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writing = WRITING.lock().unwrap_or_else(|error| error.into_inner());
    if line.len() as u64 >= LIMIT { return; }
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() + line.len() as u64 + 1 > LIMIT)
        && std::fs::rename(path, path.with_extension("jsonl.1")).is_err() { return; }
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)] {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(mut file) = options.open(path) {
        let _ = writeln!(file, "{line}");
    }
}

pub fn sanitize(payload: &mut Payload) {
    match payload {
        Payload::Error { message, detail, .. } => {
            *message = RecoveryKind::classify(message).message().into();
            *detail = detail.as_deref().and_then(self::detail);
        }
        Payload::TurnCompleted { status: TurnStatus::Error, final_text, auth_failed, detail, .. } => {
            let kind = if *auth_failed { RecoveryKind::SignedOut } else { ended_on(final_text.as_deref(), detail.as_deref()) };
            *final_text = Some(kind.message().into());
            *detail = detail.as_deref().and_then(self::detail);
        }
        Payload::ToolCallCompleted { result, .. } if result.is_error => {
            result.text = tool_failure(&result.text).unwrap_or_else(|| RecoveryKind::Tool.message().into());
            result.structured = None;
            result.images.clear();
        }
        Payload::ApiRetry { reason, .. } => {
            *reason = reason.as_ref().map(|s| {
                let kind = if sign_in_refused(s) { RecoveryKind::SignedOut } else { RecoveryKind::classify(s) };
                kind.message().into()
            });
        }
        Payload::RateLimited { message, status, window, .. } => {
            let rejected = status.as_deref() == Some("rejected");
            *message = Some(if rejected { RecoveryKind::UsageLimit } else { RecoveryKind::Capacity }.message().into());
            *status = status.as_ref().map(|s| if s == "rejected" { "rejected".into() } else { "limited".into() });
            // The reset time and the window name are shown; both are kept to known values.
            *window = window.as_ref().filter(|w| matches!(w.as_str(), "five_hour" | "seven_day")).cloned();
        }
        Payload::PermissionDenied { message, .. } => *message = "Permission was denied. Review the request before continuing.".into(),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn diagnostics_rotate_and_failed_writes_do_not_block_work() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tab.diagnostics.jsonl");
        std::fs::write(&path, vec![b'x'; 1024 * 1024]).unwrap();
        append_diagnostic(&path, "{\"v\":1}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"v\":1}\n");
        assert_eq!(std::fs::metadata(path.with_extension("jsonl.1")).unwrap().len(), 1024 * 1024);
        append_diagnostic(dir.path(), "a directory is not a log");
        append_diagnostic(&path, &"x".repeat(1024 * 1024));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"v\":1}\n");
    }

    fn codex_sign_in_screen_is_a_signed_out_recovery_after_persistence_and_rereading() {
        let mut payload = Payload::Error { message: crate::harness::codex::pty::SIGN_IN_REQUIRED.into(), fatal: false, detail: None };
        // The live event and a subsequent transcript read both sanitize.
        for _ in 0..2 {
            sanitize(&mut payload);
            assert_eq!(failure(&payload), Some(RecoveryKind::SignedOut));
            assert!(matches!(&payload, Payload::Error { message, .. } if message == RecoveryKind::SignedOut.message()));
        }
    }

    fn classifications_do_not_echo_diagnostics() {
        for (raw, expected) in [
            ("at capacity token=secret /Users/private", RecoveryKind::Capacity),
            ("request timed out API_KEY=secret", RecoveryKind::Timeout),
            ("connection closed https://secret", RecoveryKind::Disconnected),
            ("API Error: Unable to connect to API (ECONNRESET)", RecoveryKind::Disconnected),
            ("getaddrinfo ENOTFOUND api.example.com", RecoveryKind::Disconnected),
            ("TypeError: fetch failed", RecoveryKind::Disconnected),
            ("socket hang up", RecoveryKind::Disconnected),
            ("Unable to connect: 429 too many requests", RecoveryKind::Capacity),
            ("failed /home/private", RecoveryKind::Failed),
        ] {
            assert_eq!(RecoveryKind::classify(raw), expected);
            let mut p = Payload::Error { message: raw.into(), fatal: false, detail: None };
            sanitize(&mut p);
            assert!(matches!(p, Payload::Error { message, .. } if message == expected.message()));
        }
    }

    fn a_startup_failure_says_why_on_one_line_and_the_agents_words_on_the_next() {
        let exit = EarlyExit::read(b"Welcome\r\n\x1b[31mError: ~/.claude/settings.json line 14: Unexpected token }\x1b[0m\r\n");
        let text = startup_failure("Claude Code", &exit);
        let (reason, detail) = text.split_once('\n').expect("two lines");
        assert_eq!(reason, "Claude Code exited while starting");
        assert!(detail.contains("settings.json line 14: Unexpected token }"), "{detail}");
        // An exit that printed nothing gives the reason alone.
        assert_eq!(startup_failure("Codex", &EarlyExit::default()), "Codex exited while starting");
        // The agent's words are redacted as every detail is.
        let secret = startup_failure("Codex", &EarlyExit::said("error: OPENAI_API_KEY=sk-abc123def is invalid"));
        assert!(!secret.contains("sk-abc123def"), "{secret}");
    }

    fn a_close_that_timed_out_names_the_agent_and_the_wait() {
        assert_eq!(close_timed_out("Codex"), "Codex didn't stop within 10 seconds");
        for said in ["Local process exit could not be confirmed. Retry Stop before resuming.", "Agent exit could not be confirmed. Its conversation stayed in its original folder."] {
            assert!(exit_unconfirmed(said), "{said}");
        }
        assert!(!exit_unconfirmed("Stop is already in progress."));
        assert!(!exit_unconfirmed("tab not found"));
    }

    #[test]
    fn recovery_batch_1() {
        diagnostics_rotate_and_failed_writes_do_not_block_work();
        codex_sign_in_screen_is_a_signed_out_recovery_after_persistence_and_rereading();
        classifications_do_not_echo_diagnostics();
        a_startup_failure_says_why_on_one_line_and_the_agents_words_on_the_next();
        a_close_that_timed_out_names_the_agent_and_the_wait();
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use crate::events::*;
    fn event(payload: Payload) -> AgentEvent {
        AgentEvent { id: "e".into(), session_id: "s".into(), tab_id: "t".into(), harness: "codex".into(), seq: 1, ts: String::new(), message_ts: None, prompt_request_id: None, subagent: None, payload }
    }
    fn silence_only_pauses_work_and_never_expires_a_permission() {
        use std::time::Duration;
        let stall = Some(Patience::DEFAULT.stall);
        assert!(!is_stale(true, Duration::from_secs(299), stall));
        assert!(is_stale(true, Duration::from_secs(300), stall));
        assert!(!is_stale(false, Duration::from_secs(3600), stall));
        assert!(!is_stale(true, Duration::from_secs(3600), None));
    }
    fn unconfirmed_withdrawal_does_not_restore_a_legacy_unsent_claim() {
        let events = vec![
            event(Payload::UserMessage { author: None, bot: None, text: "possibly delivered".into(), images: vec![], files: Vec::new(), baseline: None, queued: true, cwd: None }),
            event(Payload::PromptWithdrawn { prompt_seq: 1, unconfirmed: true }),
            event(Payload::Recovery { kind: Some(RecoveryKind::Unsent) }),
        ];
        assert_eq!(from_history(&events), Some(RecoveryKind::DeliveryUnconfirmed));
        // Looked at since: this very message certainly never arrived.
        let settled = |prompt_seq| [&events[..2], &[event(Payload::PromptWithdrawn { prompt_seq, unconfirmed: false }), event(Payload::Recovery { kind: Some(RecoveryKind::Unsent) })]].concat();
        assert_eq!(from_history(&settled(1)), Some(RecoveryKind::Unsent));
        assert_eq!(from_history(&settled(2)), Some(RecoveryKind::DeliveryUnconfirmed), "another message says nothing about this one");
    }

    fn restore_failure_stop_and_unknown_delivery() {
        let mut events = vec![event(Payload::Recovery { kind: Some(RecoveryKind::Capacity) })];
        assert_eq!(from_history(&events), Some(RecoveryKind::Capacity));
        events.push(event(Payload::Recovery { kind: None }));
        assert_eq!(from_history(&events), None);
        events.push(event(Payload::UserMessage { author: None, bot: None, text: "Continue".into(), images: vec![], files: Vec::new(), baseline: None, queued: false, cwd: None }));
        assert_eq!(from_history(&events), Some(RecoveryKind::Disconnected));
        events.push(event(Payload::Status { text: SESSION_CLOSED_MESSAGE.into(), handoff: None }));
        assert_eq!(from_history(&events), None);
        events.push(event(Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }));
        assert_eq!(from_history(&events), None);
    }
    #[test]
    fn a_lost_connection_that_was_taken_down_does_not_come_back_at_the_next_opening() {
        let asked = || event(Payload::UserMessage { author: None, bot: None, text: "p".into(), images: vec![], files: Vec::new(), baseline: None, queued: false, cwd: None });
        let warned = |kind| event(Payload::Recovery { kind });
        let said = || event(Payload::AssistantText { text: "on it".into(), block: None });
        let lost = [asked(), warned(Some(RecoveryKind::Disconnected)), warned(None)];
        assert_eq!(from_history(&lost), None);
        // The agent went on after all, and then the runtime ended under it.
        assert_eq!(from_history(&[&lost[..], &[said()]].concat()), Some(RecoveryKind::Disconnected));
        assert_eq!(from_history(&[&lost[..], &[warned(Some(RecoveryKind::Timeout)), said(), warned(None)]].concat()), Some(RecoveryKind::Disconnected));
        // A guess that was taken back says nothing about the turn, which still ran.
        assert_eq!(from_history(&[asked(), warned(Some(RecoveryKind::Timeout)), warned(None)]), Some(RecoveryKind::Disconnected));
    }
    /// A tab follows its terminal (#437): what was owed to the conversation
    /// it held before is not owed by the one that took its place.
    fn another_conversation_in_the_tab_starts_with_nothing_to_recover() {
        let moved_on = Payload::Conversation { id: Some("c2".into()), harness: "codex".into(), resumed: false };
        let lapsed = event(Payload::PermissionDecided { request_id: "r".into(), tool_use_id: None, allowed: false, label: "Lapsed".into(), automatic: true });
        assert_eq!(from_history(&[lapsed.clone(), event(moved_on.clone())]), None);
        let unfinished = event(Payload::UserMessage { author: None, bot: None, text: "p".into(), images: vec![], files: Vec::new(), baseline: None, queued: false, cwd: None });
        assert_eq!(from_history(std::slice::from_ref(&unfinished)), Some(RecoveryKind::Disconnected));
        assert_eq!(from_history(&[unfinished, event(moved_on.clone())]), None);
        // What goes wrong in the new one is its own.
        assert_eq!(from_history(&[event(moved_on), lapsed]), Some(RecoveryKind::PermissionExpired));
    }

    fn a_tool_failure_an_older_log_recorded_is_not_restored() {
        let events = vec![event(Payload::Recovery { kind: Some(RecoveryKind::Tool) })];
        assert_eq!(from_history(&events), None);
    }
    fn expired_permission_has_recovery_instead_of_working() {
        let events = vec![event(Payload::PermissionDecided { request_id: "r".into(), tool_use_id: None, allowed: false, label: "Lapsed".into(), automatic: true })];
        assert_eq!(from_history(&events), Some(RecoveryKind::PermissionExpired));
    }
    fn a_tool_is_never_a_session_failure_and_failed_details_are_protected() {
        assert_eq!(failure(&Payload::ToolCallCompleted { call_id: "done".into(), result: ToolResult::default() }), None);
        let mut failed = Payload::ToolCallCompleted { call_id: "failed".into(), result: ToolResult { text: "TOKEN=secret /Users/private".into(), is_error: true, structured: Some(serde_json::json!({"request": "secret"})), ..Default::default() } };
        assert_eq!(failure(&failed), None);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("diagnostics.jsonl");
        diagnose(&path, &failed);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(std::fs::read_to_string(path).unwrap().contains("TOKEN=secret"));
        sanitize(&mut failed);
        let public = serde_json::to_string(&failed).unwrap();
        assert!(!public.contains("secret"));
        assert!(!public.contains("/Users"));
    }
    #[test]
    fn a_failed_tool_keeps_its_reason_without_secrets() {
        let kept = |text: &str| {
            let mut payload = Payload::ToolCallCompleted { call_id: "c".into(), result: ToolResult { text: text.into(), is_error: true, ..Default::default() } };
            sanitize(&mut payload);
            let once = payload.clone();
            sanitize(&mut payload);
            assert_eq!(payload, once, "read back, it stays as it is");
            let Payload::ToolCallCompleted { result, .. } = payload else { unreachable!() };
            result.text
        };
        assert_eq!(kept("This bot may only read. `gh pr merge` was not run."), "This bot may only read. `gh pr merge` was not run.");
        assert_eq!(kept("Exit code 1\n\x1b[31mcat: missing: No such file or directory\x1b[0m\n"), "Exit code 1\ncat: missing: No such file or directory");
        let long: String = (1..=40).map(|line| format!("line {line}\n")).collect();
        assert_eq!(kept(&long), "line 1\n…\nline 39\nline 40");
        let secret = kept("fatal: https://me:hunter2@example.com/private?token=abc\nAuthorization: Bearer abcdef0123456789\nPASSWORD=hunter2 in /Users/someone/work");
        for hidden in ["hunter2", "abcdef0123456789", "token=abc", "someone"] { assert!(!secret.contains(hidden), "sanitization failed for expected redaction token: {hidden}"); }
        assert!(kept(&"x ".repeat(5_000)).chars().count() <= DETAIL_CHARS);
        assert_eq!(kept(" \n"), RecoveryKind::Tool.message(), "nothing was said");
    }
    fn a_turn_that_ends_in_an_error_is_a_failure_and_one_that_ends_well_is_not() {
        let end = |status, final_text: Option<&str>| Payload::TurnCompleted { status, final_text: final_text.map(Into::into), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None };
        assert_eq!(failure(&end(TurnStatus::Ok, None)), None);
        assert_eq!(failure(&end(TurnStatus::Aborted, None)), None);
        assert_eq!(failure(&end(TurnStatus::Error, Some("exited"))), Some(RecoveryKind::Failed));
        assert_eq!(failure(&end(TurnStatus::Error, Some("connection closed"))), Some(RecoveryKind::Disconnected));
    }
    /// A chat over pipes reports a failed turn twice, as an error and as the turn's end. The end has no last words, only
    /// the reason, and says no other thing than the error did.
    #[test]
    fn a_turn_that_ends_without_last_words_failed_for_the_reason_it_gives() {
        use crate::structured_chat::{provider::StructuredEvent, structured_event_to_payloads};
        for (reason, kind) in [
            ("API Error: Connection error.", RecoveryKind::Disconnected),
            ("You've hit your usage limit.", RecoveryKind::UsageLimit),
            ("Prompt is too long", RecoveryKind::ContextLimit),
            ("Overloaded", RecoveryKind::Capacity),
            ("exited", RecoveryKind::Failed),
        ] {
            let mut payloads = structured_event_to_payloads(&StructuredEvent::TurnFailed { turn_id: None, message: reason.into(), recoverable: true });
            assert_eq!(payloads.iter().filter_map(failure).collect::<Vec<_>>(), [kind, kind], "{reason}");
            payloads.iter_mut().for_each(sanitize);
            assert_eq!(payloads.iter().filter_map(failure).collect::<Vec<_>>(), [kind, kind], "{reason}, as it is kept");
        }
    }
    fn a_retry_with_attempts_left_is_not_a_failure() {
        assert_eq!(failure(&Payload::ApiRetry { attempt: 2, max_retries: 10, reason: Some("overloaded".into()) }), None);
        let mut payloads = Vec::new();
        crate::harness::claude::transcript::decode_line(r#"{"type":"system","subtype":"api_error","error":{"message":"Overloaded"},"retryInMs":1000,"retryAttempt":2,"maxRetries":10}"#, &Default::default(), &mut payloads);
        crate::harness::codex::rollout::decode_line(r#"{"type":"event_msg","payload":{"type":"stream_error","message":"Reconnecting... 2/5"}}"#, &Default::default(), &mut payloads);
        assert_eq!(payloads.len(), 2);
        assert!(payloads.iter().all(|payload| failure(payload).is_none()), "{payloads:?}");
        // The last attempt, and an error with no attempts to count, still are.
        payloads.clear();
        crate::harness::claude::transcript::decode_line(r#"{"type":"system","subtype":"api_error","error":{"message":"Overloaded"},"retryAttempt":10,"maxRetries":10}"#, &Default::default(), &mut payloads);
        crate::harness::claude::transcript::decode_line(r#"{"type":"system","subtype":"api_error","error":{"message":"Overloaded"}}"#, &Default::default(), &mut payloads);
        crate::harness::codex::rollout::decode_line(r#"{"type":"event_msg","payload":{"type":"stream_error","message":"Reconnecting... 5/5"}}"#, &Default::default(), &mut payloads);
        crate::harness::codex::rollout::decode_line(r#"{"type":"event_msg","payload":{"type":"error","message":"stream disconnected before completion"}}"#, &Default::default(), &mut payloads);
        assert_eq!(payloads.iter().map(failure).collect::<Vec<_>>(), vec![Some(RecoveryKind::Capacity), Some(RecoveryKind::Capacity), Some(RecoveryKind::Failed), Some(RecoveryKind::Disconnected)]);
    }
    fn warning_limits_are_not_terminal_but_rejected_requests_are() {
        assert_eq!(failure(&Payload::RateLimited { status: Some("allowed_warning".into()), resets_at: None, window: None, message: None }), None);
        assert_eq!(failure(&Payload::RateLimited { status: Some("rejected".into()), resets_at: None, window: None, message: None }), Some(RecoveryKind::UsageLimit));
        assert_eq!(failure(&Payload::ApiRetry { attempt: 3, max_retries: 3, reason: Some("capacity".into()) }), Some(RecoveryKind::Capacity));
    }
    fn a_spent_plan_keeps_its_reset_time_and_window_but_not_the_provider_text() {
        let line = r#"{"type":"assistant","isApiErrorMessage":true,"error":"rate_limit","apiError":"usage_limit_reached","apiErrorStatus":429,"quotaLimits":{"status":"rejected","resetsAt":1791745200,"rateLimitType":"seven_day"},"message":{"content":[{"type":"text","text":"You've hit your weekly limit · resets Oct 11 at 11pm (Asia/Dubai)"}]}}"#;
        let mut payloads = Vec::new();
        crate::harness::claude::transcript::decode_line(line, &Default::default(), &mut payloads);
        assert_eq!(failure(&payloads[0]), Some(RecoveryKind::UsageLimit));
        sanitize(&mut payloads[0]);
        let Payload::RateLimited { status, resets_at, window, message } = &payloads[0] else { panic!("{:?}", payloads[0]) };
        assert_eq!((status.as_deref(), *resets_at, window.as_deref()), (Some("rejected"), Some(1_791_745_200_000), Some("seven_day")));
        assert_eq!(message.as_deref(), Some(RecoveryKind::UsageLimit.message()));
        // The same words from a provider that only gives text still land on the right kind.
        assert_eq!(RecoveryKind::classify("You've hit your weekly limit · resets Oct 11"), RecoveryKind::UsageLimit);
        assert_eq!(RecoveryKind::classify("rate limit exceeded, retry later"), RecoveryKind::Capacity);
    }
    fn a_lapsed_sign_in_is_its_own_kind_and_keeps_no_provider_text() {
        let mut payloads = Vec::new();
        crate::harness::claude::transcript::decode_line(r#"{"type":"assistant","isApiErrorMessage":true,"error":"authentication_failed","message":{"content":[{"type":"text","text":"Login expired · Please run /login"}]}}"#, &Default::default(), &mut payloads);
        assert_eq!(failure(&payloads[0]), Some(RecoveryKind::SignedOut));
        sanitize(&mut payloads[0]);
        assert!(!serde_json::to_string(&payloads[0]).unwrap().contains("Please run"));
        for text in ["Invalid API key · Please run /login", "Not logged in · Please run /login", "Your access token could not be refreshed. Please run codex login", "API Error: 401 OAuth token has expired"] {
            assert_eq!(RecoveryKind::classify(text), RecoveryKind::SignedOut, "{text}");
        }
        // Another service's 401 is that tool's failure, not the agent's sign-in.
        for text in ["GitHub API 401 Unauthorized", "POST /login failed with status 401", "error: 401 from the MCP server", "token expired for the deploy hook", "gh: not logged in to github.com", "Invalid API key for Linear"] {
            assert_ne!(RecoveryKind::classify(text), RecoveryKind::SignedOut, "{text}");
        }
        // Its own text, read back (a sanitized log, the sidebar), is the same kind.
        assert_eq!(RecoveryKind::classify(RecoveryKind::SignedOut.message()), RecoveryKind::SignedOut);
        assert_eq!(serde_json::to_value(RecoveryKind::SignedOut).unwrap(), "signed_out");
    }
    /// #667, seen 2026-10-29 with codex 0.159.1: a revoked org login fails
    /// the TUI's bootstrap in about 2 s.
    const CODEX_REVOKED: &str = "account/read failed during TUI bootstrap: account/read failed: workspace routing discovery unauthorized (401) (code -32603)";

    fn a_codex_that_exits_at_startup_refused_is_a_sign_in_and_says_why() {
        // As the pane has it: colours, an alternate screen left, CRLF.
        let output = format!("\x1b[?1049h\x1b[2J\x1b[H\x1b[1mCodex\x1b[0m\r\n\x1b[?1049l\x1b[31m{CODEX_REVOKED}\x1b[0m\r\n");
        let exit = EarlyExit::read(output.as_bytes());
        assert!(exit.sign_in_refused);
        assert_eq!(exit.detail.as_deref(), Some(CODEX_REVOKED));
        assert_eq!(exit.recovery(), RecoveryKind::SignedOut);
        for text in [
            "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
            "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
            "Error: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header",
            "Not logged in. Run `codex login` first.",
            "Token refresh failed",
            // Claude Code's own words for the same.
            "Invalid API key · Please run /login",
            "Not logged in · Please run /login",
            "API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"OAuth token has expired.\"}}",
        ] {
            assert!(EarlyExit::read(text.as_bytes()).sign_in_refused, "{text}");
        }
    }

    fn a_network_failure_or_a_crash_at_startup_is_not_a_sign_in() {
        for text in [
            "account/read failed during TUI bootstrap: account/read failed: workspace routing discovery failed: error sending request for url (https://chatgpt.com/backend-api/wham/accounts/check): connection refused (code -32603)",
            "failed to refresh token: error sending request: connection reset by peer",
            "token refresh failed: 503 Service Unavailable",
            "stream error: 429 Too Many Requests",
            "thread 'main' panicked at codex-rs/tui/src/app.rs:401:9: index out of bounds",
            "error: unexpected argument '--no-daemon' found",
            "codex-cli 0.401.2",
        ] {
            let exit = EarlyExit::read(text.as_bytes());
            assert!(!exit.sign_in_refused, "{text}");
            assert_eq!(exit.recovery(), RecoveryKind::Failed);
            assert!(exit.detail.is_some());
        }
        assert_eq!(EarlyExit::read(b"\x1b[2J\r\n  \r\n"), EarlyExit::default());
    }

    fn a_detail_is_the_last_line_with_secrets_addresses_and_homes_cut_out() {
        assert_eq!(
            detail("error: unexpected argument '--no-daemon' found\n\nUsage: codex [OPTIONS] [PROMPT]\n").as_deref(),
            Some("Usage: codex [OPTIONS] [PROMPT]")
        );
        let cut = detail("401 for ada@example.com: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0 api_key=sk-proj-abc OPENAI_API_KEY='x y' at https://user:pw@chatgpt.com/backend-api/wham?token=s3cret in /Users/ada/.codex and /home/ada/x, id 0a1b2c3d4e5f6a7b8c9d0e1f2a3b").unwrap();
        for secret in ["ada@example.com", "eyJ", "sk-proj", "'x y'", "user:pw", "backend-api", "s3cret", "/Users/ada", "/home/ada", "0a1b2c3d4e5f"] {
            assert!(!cut.contains(secret), "{secret} in {cut}");
        }
        assert!(cut.starts_with("401 for [email]: Authorization: [redacted] api_key=[redacted] OPENAI_API_KEY=[redacted] at https://chatgpt.com in ~/.codex and ~/x, id [redacted]"), "{cut}");
        // Short secrets, said as `key: value` or JSON, go too.
        for (said, shown) in [
            ("refused: password: hunter2", "refused: password: [redacted]"),
            (r#"{"refresh_token": "abc", "error": "invalid_grant"}"#, r#"{"refresh_token": [redacted], "error": "invalid_grant"}"#),
            (r#"{"password":"x"}"#, r#"{"password":[redacted]}"#),
            (r#"{"token": "ab\"cd"}"#, r#"{"token": [redacted]}"#),
            (r#"{"credentials": {"access_token": "x"}, "error": "e"}"#, r#"{"credentials": [redacted], "error": "e"}"#),
            (r#""private_key": "-----BEGIN""#, r#""private_key": [redacted]"#),
            ("proxy said Bearer abc", "proxy said Bearer [redacted]"),
            ("X-Api-Key: abc", "X-Api-Key: [redacted]"),
            ("session_cookie: abc", "session_cookie: [redacted]"),
            ("token=abc}def", "token=[redacted]"),
            // A quoted key is a key wherever its credential word is, escaped
            // JSON's among them.
            (r#"{"secret_key": "hunter2"}"#, r#"{"secret_key": [redacted]}"#),
            (r#"{"secretAccessKey": "x", "tokenValue": "y", "password_value": "z"}"#, r#"{"secretAccessKey": [redacted], "tokenValue": [redacted], "password_value": [redacted]}"#),
            (r#"{"passphrase": "hunter2"}"#, r#"{"passphrase": [redacted]}"#),
            (r#"body: "{\"password\":\"hunter2\"}""#, r#"body: "{\"password\":[redacted]}""#),
            (r#""password" = "hunter2X""#, r#""password" = [redacted]"#),
            (r#"'password'="Token hunter2X""#, "'password'=[redacted]"),
            // An `Authorization` value goes with its scheme, whatever the
            // scheme, as a `key=value` with a scheme does.
            ("Authorization: Token abc123", "Authorization: [redacted]"),
            ("Authorization: OAuth abc123", "Authorization: [redacted]"),
            ("Authorization: SSWS abc123, next", "Authorization: [redacted], next"),
            ("Authorization=Bearer abc123", "Authorization=[redacted]"),
            ("{Authorization=Bearer abc123, user=ada}", "{Authorization=[redacted], user=ada}"),
            ("auth_header=Basic dXNlcjpwYXNz", "auth_header=[redacted]"),
            ("secret=`Bearer abc`", "secret=[redacted]"),
            (r#"token: \"Bearer abc\""#, "token: [redacted]"),
            ("password=<Basic dXNlcjpwYXNz>", "password=[redacted]"),
            // A cookie, every pair of it, whatever shape its value has.
            ("Cookie: lang=en; sid=s3cr3t", "Cookie: [redacted]"),
            (r#"Cookie: sid="abc"; lang=en"#, "Cookie: [redacted]"),
            (r#"Cookie: sid="abc"#, "Cookie: [redacted]"),
            ("Set-Cookie: sid=abc; Path=/; HttpOnly", "Set-Cookie: [redacted]; HttpOnly"),
            ("Cookie=Bearer abc", "Cookie=[redacted]"),
            (r#"cookie={"sid":"abc"}"#, "cookie=[redacted]"),
            (r#"Cookie=["abc"]"#, "Cookie=[redacted]"),
            (r#"cookie=\"sid=abc\""#, "cookie=[redacted]"),
            // What one rule leaves makes the next label a phrase's start.
            ("login for ada@example.com password: hunter2", "login for [email] password: [redacted]"),
            // A value just cut starts the next phrase; a label passed over
            // still lets one in its value be read.
            (r#"token: "abc" secret: hunter2"#, "token: [redacted] secret: [redacted]"),
            (r#"Failed to refresh token: id_token: {hunter2X"}"#, "Failed to refresh token: id_token: [redacted]"),
            // `=>`, and an escaped quote left open.
            (r#"{"token" => "abc"}"#, r#"{"token" => [redacted]}"#),
            (r#"{\"api_key\":\"Bearer abc123"#, r#"{\"api_key\":[redacted]"#),
            (r#"Cookie=\"abc123"#, "Cookie=[redacted]"),
            (r"token=\'Bearer abc\'", "token=[redacted]"),
            // The Bearer rule leaves a quote that closes a value in place.
            (r#""Authorization": "Bearer $MY_TOKEN"). Only variables listed"#, r#""Authorization": [redacted]). Only variables listed"#),
            // A flag and its value.
            ("Command failed: codex login --password hunter2 --verbose", "Command failed: codex login --password [redacted] --verbose"),
            // An object or a list goes whole, strings and all, and one left
            // open, or a quote left open, goes to the end of the line.
            (r#"token={"value":"abc123"} then"#, "token=[redacted] then"),
            (r#"token={"v":"a}b"} then"#, "token=[redacted] then"),
            ("secret=[1, 2, 3] then", "secret=[redacted] then"),
            (r#""tokens": 1, "token": ["a b", "c"]"#, r#""tokens": [redacted], "token": [redacted]"#),
            (r#"auth: {"user": "x", "pw": {"v": "y"}}"#, "auth: [redacted]"),
            (r#"auth: {"user": "x", "pw": "y""#, "auth: [redacted]"),
            (r#"refused: password: "hunter2"#, "refused: password: [redacted]"),
            (r#"{"refresh_token": "abc\""#, r#"{"refresh_token": [redacted]"#),
            ("token='abc def", "token=[redacted]"),
            (r#"Cookie: "sid=abc"#, "Cookie: [redacted]"),
        ] {
            assert_eq!(detail(said).as_deref(), Some(shown), "{said}");
            assert_eq!(detail(shown).as_deref(), Some(shown), "read back: {shown}");
        }
        // An error's own words stay: a label that only starts with a
        // credential word, and one inside a phrase, as Codex's own
        // `Failed to refresh token: ` and `failed to load auth: ` are.
        for said in [
            "token refresh failed: invalid_grant",
            r#"HTTP 401 Unauthorized: {"error":{"message":"Your token has been revoked"}}"#,
            "failed to read ~/.codex/auth.json: No such file or directory",
            "Failed to authenticate: API Error: 401",
            "apiKeyHelper: command not found",
            "Failed to refresh token: 401 Unauthorized",
            r#"Failed to refresh token: {"error":"invalid_grant","error_description":"refresh token revoked"}"#,
            "failed to load auth: No such file or directory",
            "ERROR codex_core::auth: Failed to refresh token: refresh_token_reused",
            // A flag that takes no value keeps the word after it.
            "Choose one login credential source: --with-api-key or --with-access-token.",
            r#"{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 100000 > 64000"}}"#,
        ] {
            assert_eq!(detail(said).as_deref(), Some(said), "{said}");
        }
        // Bounded, and the same when read back (as `sanitize` does).
        let long = detail(&"word ".repeat(200)).unwrap();
        assert_eq!(long.chars().count(), DETAIL_CHARS);
        assert!(long.ends_with('…'));
        for text in [long.as_str(), cut.as_str(), CODEX_REVOKED] {
            let once = detail(text).unwrap();
            assert_eq!(detail(&once).as_deref(), Some(once.as_str()));
        }
        // What TerminalX says of a Codex too old for an isolated launch is shown whole.
        let old = "TerminalX requires Codex's --no-daemon option to keep each session isolated. Update Codex to a version with this option (0.164.0 is verified), then retry. No agent was started.";
        assert_eq!(detail(old).as_deref(), Some(old));
    }

    fn a_refused_turn_keeps_its_kind_and_its_detail_through_sanitizing() {
        let refused = Payload::TurnCompleted { status: TurnStatus::Error, final_text: Some("exited".into()), usage: None, duration_ms: None, head: None, auth_failed: true, detail: Some(CODEX_REVOKED.into()) };
        assert_eq!(failure(&refused), Some(RecoveryKind::SignedOut));
        let mut public = refused.clone();
        sanitize(&mut public);
        let Payload::TurnCompleted { final_text, detail, auth_failed, .. } = &public else { unreachable!() };
        assert_eq!(final_text.as_deref(), Some(RecoveryKind::SignedOut.message()));
        assert_eq!(detail.as_deref(), Some(CODEX_REVOKED));
        assert!(*auth_failed);
        // A detail set anywhere is bounded and redacted on the way out.
        let mut error = Payload::Error { message: "Codex is not installed".into(), fatal: false, detail: Some("token=hunter2 at /Users/ada".into()) };
        sanitize(&mut error);
        assert!(matches!(&error, Payload::Error { detail: Some(detail), .. } if detail == "token=[redacted] at ~"), "{error:?}");
        // The wire: `authFailed` and `detail`, which an older log has neither of.
        let wire = serde_json::to_value(&public).unwrap();
        assert_eq!((wire["authFailed"].as_bool(), wire["detail"].as_str()), (Some(true), Some(CODEX_REVOKED)));
        let old: Payload = serde_json::from_value(serde_json::json!({"type": "turn_completed", "status": "error"})).unwrap();
        assert!(matches!(old, Payload::TurnCompleted { auth_failed: false, detail: None, .. }));
    }

    fn provider_capacity_records_reach_recovery() {
        let mut payloads = Vec::new();
        crate::harness::claude::transcript::decode_line(r#"{"type":"assistant","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"The model is at capacity. TOKEN=secret"}]}}"#, &Default::default(), &mut payloads);
        assert_eq!(failure(&payloads[0]), Some(RecoveryKind::Capacity));
        sanitize(&mut payloads[0]);
        assert!(!serde_json::to_string(&payloads[0]).unwrap().contains("secret"));
    }

    #[test]
    fn claude_401_retry_loop_breaker_aborts_at_attempt_3_and_transitions_to_signed_out() {
        // Attempts 1 and 2 are allowed so Claude can refresh a rotated token.
        assert!(!is_auth_retry_loop(1, Some("HTTP 401: Unauthorized")));
        assert!(!is_auth_retry_loop(2, Some("HTTP 401: Unauthorized")));
        assert_eq!(
            failure(&Payload::ApiRetry { attempt: 2, max_retries: 10, reason: Some("HTTP 401: Unauthorized".into()) }),
            None
        );

        // Attempt >= 3 on 401 / auth failure breaks the retry loop immediately even with retries left.
        assert!(is_auth_retry_loop(3, Some("HTTP 401: Unauthorized")));
        assert!(is_auth_retry_loop(4, Some("authentication_failed")));
        assert_eq!(
            failure(&Payload::ApiRetry { attempt: 3, max_retries: 10, reason: Some("HTTP 401: Unauthorized".into()) }),
            Some(RecoveryKind::SignedOut)
        );

        // Non-auth retries (e.g. 429 capacity) do NOT trip the auth retry-loop breaker.
        assert!(!is_auth_retry_loop(3, Some("429 overloaded")));
        assert_eq!(
            failure(&Payload::ApiRetry { attempt: 3, max_retries: 10, reason: Some("429 overloaded".into()) }),
            None
        );

        // End-to-end Claude stream-json `system/api_retry` decoding -> SignedOut recovery.
        let mut payloads = Vec::new();
        crate::harness::claude::transcript::decode_line(
            r#"{"type":"system","subtype":"api_retry","attempt":3,"error_status":401,"error":"authentication_failed","max_retries":10}"#,
            &Default::default(),
            &mut payloads,
        );
        assert_eq!(payloads.len(), 1);
        assert_eq!(failure(&payloads[0]), Some(RecoveryKind::SignedOut));
        sanitize(&mut payloads[0]);
        assert!(matches!(
            &payloads[0],
            Payload::ApiRetry { reason: Some(reason), .. } if reason == RecoveryKind::SignedOut.message()
        ));

        // Legacy `system/api_error` with `error.status = 401` and `retryAttempt >= 3` also trips.
        let mut legacy = Vec::new();
        crate::harness::claude::transcript::decode_line(
            r#"{"type":"system","subtype":"api_error","retryAttempt":3,"maxRetries":10,"error":{"status":401,"message":"Invalid bearer token"}}"#,
            &Default::default(),
            &mut legacy,
        );
        assert_eq!(legacy.len(), 1);
        assert_eq!(failure(&legacy[0]), Some(RecoveryKind::SignedOut));
    }

    #[test]
    fn recovery_batch_lifecycle_tests_1() {
        silence_only_pauses_work_and_never_expires_a_permission();
        unconfirmed_withdrawal_does_not_restore_a_legacy_unsent_claim();
        restore_failure_stop_and_unknown_delivery();
        another_conversation_in_the_tab_starts_with_nothing_to_recover();
        a_tool_failure_an_older_log_recorded_is_not_restored();
        expired_permission_has_recovery_instead_of_working();
    }

    #[test]
    fn recovery_batch_lifecycle_tests_2() {
        a_tool_is_never_a_session_failure_and_failed_details_are_protected();
        a_turn_that_ends_in_an_error_is_a_failure_and_one_that_ends_well_is_not();
        a_retry_with_attempts_left_is_not_a_failure();
        warning_limits_are_not_terminal_but_rejected_requests_are();
        a_spent_plan_keeps_its_reset_time_and_window_but_not_the_provider_text();
        a_lapsed_sign_in_is_its_own_kind_and_keeps_no_provider_text();
    }

    #[test]
    fn context_limit_classification_and_sanitization_unblocks_compact_in_place() {
        for raw in [
            "Prompt is too long",
            "context_length_exceeded: max 200000 tokens",
            "Your context window limit reached",
            // Codex 0.180.
            "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
            "This conversation is too long; please compact",
            "Input exceeds the model's context window",
        ] {
            assert_eq!(RecoveryKind::classify(raw), RecoveryKind::ContextLimit, "{raw}");
            let mut err = Payload::Error { message: raw.into(), fatal: false, detail: None };
            sanitize(&mut err);
            assert!(
                matches!(&err, Payload::Error { message, .. } if message == RecoveryKind::ContextLimit.message() && is_context_limit(message)),
                "sanitized error must keep context-limit wording: {err:?}"
            );
            let mut done = Payload::TurnCompleted {
                status: TurnStatus::Error,
                final_text: Some(raw.into()),
                usage: None,
                duration_ms: None,
                head: None,
                auth_failed: false,
                detail: None,
            };
            sanitize(&mut done);
            assert_eq!(failure(&done), Some(RecoveryKind::ContextLimit));
            assert!(
                matches!(&done, Payload::TurnCompleted { final_text: Some(msg), .. } if msg == RecoveryKind::ContextLimit.message()),
                "sanitized turn_completed must preserve ContextLimit: {done:?}"
            );
        }
    }

    #[test]
    fn semantic_screen_fingerprint_ignores_ansi_spinners_and_timers_but_detects_real_growth() {
        let frame1 = "\x1b[2K\r\x1b[33m⠋\x1b[0m Thinking... (12s)";
        let frame2 = "\x1b[2K\r\x1b[33m⠙\x1b[0m Thinking... (13s)";
        let frame3 = "\x1b[2K\r\x1b[33m⠹\x1b[0m Thinking... (01:24)";
        assert_eq!(semantic_screen_fingerprint(frame1), semantic_screen_fingerprint(frame2));
        assert_eq!(semantic_screen_fingerprint(frame1), semantic_screen_fingerprint(frame3));

        let real_progress = "\x1b[2K\rCompiling raccoon v0.2.45\n\x1b[33m⠸\x1b[0m Thinking... (14s)";
        assert_ne!(semantic_screen_fingerprint(frame1), semantic_screen_fingerprint(real_progress));
    }

    #[test]
    fn from_history_clears_timeout_on_subsequent_progress_but_keeps_real_failures() {
        let timeout = event(Payload::Recovery { kind: Some(RecoveryKind::Timeout) });
        let done_ok = event(Payload::TurnCompleted {
            status: TurnStatus::Ok,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
            detail: None,
        });

        for progress in [
            Payload::ToolCallStarted {
                call_id: "c1".into(),
                name: "Bash".into(),
                tool_type: ToolType::Shell,
                input: serde_json::json!({}),
                title: None,
            },
            Payload::ToolCallCompleted { call_id: "c1".into(), result: ToolResult::default() },
            Payload::AssistantText { block: None, text: "still running".into() },
            Payload::Reasoning { block: None, text: "thinking".into() },
            Payload::Delta(Delta::TextDelta {
                block: BlockRef { message_id: "m1".into(), index: 0 },
                text: "chunk".into(),
            }),
            Payload::Delta(Delta::ThinkingDelta {
                block: BlockRef { message_id: "m1".into(), index: 0 },
                text: "plan".into(),
            }),
        ] {
            assert_eq!(
                from_history(&[timeout.clone(), event(progress.clone())]),
                None,
                "progress must clear Timeout in history: {progress:?}"
            );
        }
        assert_eq!(from_history(&[timeout.clone(), done_ok]), None);

        // Real failures like SignedOut / Failed stay intact unless explicitly cleared.
        let signed_out = event(Payload::Recovery { kind: Some(RecoveryKind::SignedOut) });
        assert_eq!(
            from_history(&[
                signed_out.clone(),
                event(Payload::ToolCallCompleted { call_id: "c1".into(), result: ToolResult::default() }),
            ]),
            Some(RecoveryKind::SignedOut)
        );

        // A clean TurnCompleted (Ok, !auth_failed) clears transient mid-turn recovery
        // such as PermissionExpired or Capacity so a finished session never stays stuck
        // in Needs attention on reload; errored / auth-failed / aborted turns keep it.
        let lapsed = event(Payload::PermissionDecided {
            request_id: "r1".into(),
            tool_use_id: None,
            allowed: false,
            label: "Lapsed".into(),
            automatic: true,
        });
        let done_ok = event(Payload::TurnCompleted {
            status: TurnStatus::Ok,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
            detail: None,
        });
        let done_auth_failed = event(Payload::TurnCompleted {
            status: TurnStatus::Ok,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: true,
            detail: None,
        });
        let done_aborted = event(Payload::TurnCompleted {
            status: TurnStatus::Aborted,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
            detail: None,
        });
        assert_eq!(from_history(&[lapsed.clone(), done_ok]), None);
        assert_eq!(from_history(&[lapsed, done_aborted]), Some(RecoveryKind::PermissionExpired));
        assert_eq!(from_history(&[signed_out, done_auth_failed]), Some(RecoveryKind::SignedOut));
    }

    #[test]
    fn corrupted_jsonl_detector_flags_empty_and_truncated_files() {
        let dir = tempfile::tempdir().unwrap();
        let valid = dir.path().join("valid.jsonl");
        std::fs::write(&valid, "{\"type\":\"user\",\"text\":\"hi\"}\n{\"type\":\"assistant\"}\n").unwrap();
        assert!(!is_corrupted_jsonl(&valid));

        let empty = dir.path().join("empty.jsonl");
        std::fs::write(&empty, "\n   \n").unwrap();
        assert!(is_corrupted_jsonl(&empty));

        let truncated = dir.path().join("truncated.jsonl");
        std::fs::write(&truncated, "{\"type\":\"user\"}\n{\"type\":\"assistant\", \"broken\": ").unwrap();
        assert!(is_corrupted_jsonl(&truncated));
    }

    #[test]
    fn recovery_batch_lifecycle_tests_3() {
        a_codex_that_exits_at_startup_refused_is_a_sign_in_and_says_why();
        a_network_failure_or_a_crash_at_startup_is_not_a_sign_in();
        a_detail_is_the_last_line_with_secrets_addresses_and_homes_cut_out();
        a_refused_turn_keeps_its_kind_and_its_detail_through_sanitizing();
        provider_capacity_records_reach_recovery();
    }
}
