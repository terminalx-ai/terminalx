//! Claude Code's own transcript, read as it is written.
//!
//! The CLI appends one JSON record per message to
//! `~/.claude/projects/<encoded cwd>/<session-id>.jsonl`, whether it is driven
//! headless or run interactively in a terminal. A PTY-first tab has no wire
//! protocol to read, so this file **is** the conversation: the tailer follows
//! it from wherever it stood when the CLI was spawned and turns each new
//! record into the app's own payloads.
//!
//! Records are written per message, not per token, so assistant prose lands a
//! message at a time and there are no deltas to preview.
//!
//! The CLI's bookkeeping records (`queue-operation`, `last-prompt`, `mode`,
//! most `attachment`s, …) carry nothing the transcript view would draw and
//! are skipped, as are sidechain (subagent) and meta records.
//!
//! A prompt reaches the file in one of two shapes, and both are the reader
//! speaking (#250): a `user` record when the CLI was idle, and a
//! `queued_command` attachment when it was typed while a turn was running —
//! the CLI hands that one to the model with the next tool result and never
//! writes a `user` record for it.
//!
//! Not every `user` record that starts a turn is the reader's. The CLI starts
//! turns of its own — a scheduled check, a background task reporting in, a
//! message from another agent — and writes each as a prompt nobody typed,
//! often marked meta (#540). Those open a turn without being anybody's
//! message: see [`started_by`].
//!
//! A compaction is two records: a `compact_boundary` saying how far the
//! context shrank, then the summary the model is handed in place of what was
//! folded away. The summary is a `user` record too (`isCompactSummary`), but
//! it is the model's memory of the conversation, not something the reader
//! said, and it starts no turn (#524).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::events::{Payload, ToolResult, ToolType, TurnStatus, Usage};
use crate::harness::settings::{Setting, Signal, Stance};
use crate::harness::tui::TurnMark;

/// The title the CLI gave the conversation from what it is about (an
/// `ai-title` record, which it writes again as the talk moves on): the last
/// one in the file's final stretch, where a recent one always is.
pub fn ai_title(path: &Path) -> Option<String> {
    let text = tail_text(path, 2 * 1024 * 1024)?;
    text.lines()
        .filter(|line| line.contains("\"ai-title\""))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|v| v["type"] == "ai-title")
        .filter_map(|v| v["aiTitle"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(String::from))
        .next_back()
}

/// The first thing the reader typed in the conversation, as it was written.
pub fn first_prompt(path: &Path) -> Option<String> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(path).ok()?.take(512 * 1024).read_to_end(&mut head).ok()?;
    String::from_utf8_lossy(&head)
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|v| v["type"] == "user" && !v["isMeta"].as_bool().unwrap_or(false) && v["isSidechain"].as_bool() != Some(true) && !text_of(&v["message"]["content"]).trim().is_empty())
        .map(|v| text_of(&v["message"]["content"]))
}

fn tail_text(path: &Path, limit: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(limit))).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Where a session's transcript actually is.
///
/// The folder is named for the directory the conversation was *started* in,
/// and the CLI goes on appending to that file when the conversation is
/// resumed from somewhere else: a workspace that was renamed, a path reached
/// through a symlink. So a file that exists under the session's id wins over
/// the path derived from where the checkout is now (#250). With no file
/// anywhere — a conversation that has yet to be written — it is the derived
/// path.
///
/// Within `projects`: the folder of the agent account a tab runs on, or
/// the person's own (`agent_data::locate_claude`, #980).
pub fn locate_in(projects: &Path, cwd: &str, session_id: &str) -> PathBuf {
    let derived = transcript_in(projects, cwd, session_id);
    // An id is a file name here, never a path.
    if derived.exists() || session_id.is_empty() || session_id.contains(['/', '\\']) || session_id.starts_with('.') {
        return derived;
    }
    let name = format!("{session_id}.jsonl");
    let modified = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    std::fs::read_dir(projects)
        .into_iter()
        .flatten()
        .flatten()
        .map(|folder| folder.path().join(&name))
        // A regular file: a link of that name is somebody else's file.
        .filter(|candidate| std::fs::symlink_metadata(candidate).is_ok_and(|m| m.file_type().is_file()))
        // The same conversation in two folders is one the CLI moved on from;
        // the copy it is still writing is the newer.
        .max_by_key(|candidate| modified(candidate))
        .unwrap_or(derived)
}

/// Put a conversation's transcript where the CLI will look for it when it is
/// resumed in `to`.
///
/// `--resume <id>` reads the folder named for the directory it is run in
/// (`~/.claude/projects/<encoded(cwd)>/`). Every distinct working directory —
/// including another worktree of the same repository, a renamed checkout, or a
/// quick chat's scratch folder — maps to its own folder, so the transcript
/// must be placed in `to`'s folder before launching there. `keep_source`
/// leaves the original where it was, for a fork, whose parent goes on being
/// used from there.
///
/// Returns whether anything was put there. A conversation with no file yet,
/// or one that is already in `to`'s folder, needs nothing.
pub fn rehome_in(projects: &Path, from: &str, to: &str, session_id: &str, keep_source: bool) -> std::io::Result<bool> {
    let source = locate_in(projects, from, session_id);
    let target = transcript_in(projects, to, session_id);
    let is_file = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file());
    if source == target || !is_file(&source) || std::fs::symlink_metadata(&target).is_ok() {
        return Ok(false);
    }
    let folder = target.parent().expect("a transcript is in a folder");
    std::fs::create_dir_all(folder)?;
    // What the CLI keeps beside a transcript (subagent logs, tool results) is
    // in a directory named for the conversation.
    let side = source.with_extension("");
    let side_target = target.with_extension("");
    if keep_source {
        std::fs::copy(&source, &target)?;
    } else if std::fs::rename(&source, &target).is_err() {
        // Another volume: copy, then let go of the original.
        std::fs::copy(&source, &target)?;
        let _ = std::fs::remove_file(&source);
    }
    if !keep_source && std::fs::symlink_metadata(&side).is_ok_and(|meta| meta.is_dir()) && std::fs::symlink_metadata(&side_target).is_err() {
        // Best effort: the conversation resumes without it.
        let _ = std::fs::rename(&side, &side_target);
    }
    Ok(true)
}

/// Where the CLI keeps every project's transcripts: `projects` under
/// `CLAUDE_CONFIG_DIR` when that is set, else under `~/.claude`. Reading a
/// transcript and deleting one both go through here, so they cannot disagree
/// about where the CLI wrote.
pub fn projects_root() -> Option<PathBuf> {
    projects_root_from(std::env::var("CLAUDE_CONFIG_DIR").ok().as_deref(), dirs::home_dir().as_deref())
}

pub fn projects_root_from(config_dir: Option<&str>, home: Option<&Path>) -> Option<PathBuf> {
    match config_dir.filter(|dir| !dir.is_empty()) {
        Some(dir) => Some(PathBuf::from(dir).join("projects")),
        None => home.map(|home| home.join(".claude").join("projects")),
    }
}

/// Every record uuid in a session's transcript. A fork copies those records
/// into its own file, so this is what the copy will look like.
///
/// Under `projects`: the transcript root of the account a tab runs on (#980).
pub fn record_uuids_in(projects: &Path, cwd: &str, session_id: &str) -> Option<HashSet<String>> {
    let path = locate_in(projects, cwd, session_id);
    let text = std::fs::read_to_string(path).ok()?;
    Some(uuids_in(&text))
}

fn uuids_in(text: &str) -> HashSet<String> {
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|v| v["uuid"].as_str().map(String::from))
        .collect()
}

/// Longest folder name the CLI writes whole; a longer one is cut here.
const ENCODED_LIMIT: usize = 200;

/// The folder name the CLI gives a working directory under `~/.claude/projects`.
/// Every UTF-16 unit outside `[A-Za-z0-9]` becomes `-`, which is why a
/// dot-folder yields a double dash (and a character outside the BMP two). A
/// name longer than 200 is cut there and given `-` and a base-36 hash of the
/// whole path, as the CLI does: a deep Windows path is often that long. The
/// encoding loses information: two different paths can share a name.
pub fn encoded_cwd(cwd: &str) -> String {
    let name: String = cwd.encode_utf16().map(|unit| match char::from_u32(u32::from(unit)) {
        Some(c) if c.is_ascii_alphanumeric() => c,
        _ => '-',
    }).collect();
    if name.len() <= ENCODED_LIMIT {
        return name;
    }
    // The CLI's string hash: `hash * 31 + unit` over UTF-16 units, in 32 bits.
    let hash = cwd.encode_utf16().fold(0i32, |hash, unit| hash.wrapping_shl(5).wrapping_sub(hash).wrapping_add(i32::from(unit)));
    let mut magnitude = hash.unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(magnitude % 36, 36).unwrap_or('0'));
        magnitude /= 36;
        if magnitude == 0 {
            break;
        }
    }
    format!("{}-{}", &name[..ENCODED_LIMIT], digits.iter().rev().collect::<String>())
}

/// Where the CLI files the transcript of a session started in `cwd`.
pub fn transcript_in(projects: &Path, cwd: &str, session_id: &str) -> PathBuf {
    projects.join(encoded_cwd(cwd)).join(format!("{session_id}.jsonl"))
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| if p["type"] == "text" { p["text"].as_str().map(String::from) } else { None })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// The CLI records a stop as a user turn reading `[Request interrupted by
/// user]`; it is a turn boundary, not something the reader said.
fn interruption(text: &str) -> bool {
    text.starts_with("[Request interrupted by user")
}

/// What a record of Claude Code's `!` shell passthrough holds (#1294): the
/// command (`<bash-input>`), what it printed (`<bash-stdout>`,
/// `<bash-stderr>`, `<bash-exit-code>`), or both in one record. Neither is a
/// prompt: the CLI runs the command itself and starts no model turn for it.
/// `None` for anything else, a message that only mentions the tags among
/// other words included.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShellRecord {
    pub input: bool,
    pub output: bool,
}

/// The record is a shell record only when it is nothing else: the grammar of
/// `shellRecord` in packages/portable/src/harnessText.ts, which draws the
/// chat's shell block, so a prompt the chat shows as a prompt is one here too
/// (#1346). Both read `shellRecordCases.json`.
///
/// Parts come in the CLI's order, each at most once, with only whitespace
/// between them. Output that itself holds its closing tag is kept whole, as
/// stdout and stderr end at the last closing tag of their kind. A linear scan:
/// output can be megabytes.
pub fn shell_record(text: &str) -> Option<ShellRecord> {
    if !text.contains("<bash-") {
        return None;
    }
    let mut at = skip_space(text, 0);
    let mut found = [false; 4];
    for (part, (tag, last)) in [("input", false), ("stdout", true), ("stderr", true), ("exit-code", false)].into_iter().enumerate() {
        let open = format!("<bash-{tag}>");
        if !text[at..].starts_with(&open) {
            continue;
        }
        let close = format!("</bash-{tag}>");
        let from = at + open.len();
        let end = if last { text.rfind(&close).filter(|&end| end >= from)? } else { from + text[from..].find(&close)? };
        if tag == "exit-code" && !exit_code(&text[from..end]) {
            return None;
        }
        found[part] = true;
        at = skip_space(text, end + close.len());
    }
    let [input, stdout, stderr, exit] = found;
    (at == text.len() && found.contains(&true)).then_some(ShellRecord { input, output: stdout || stderr || exit })
}

/// `/^-?\d+$/` after JavaScript's `trim`, as the chat reads an exit code.
fn exit_code(text: &str) -> bool {
    let digits = text.trim_matches(js_space);
    let digits = digits.strip_prefix('-').unwrap_or(digits);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn skip_space(text: &str, from: usize) -> usize {
    text.len() - text[from..].trim_start_matches(js_space).len()
}

/// JavaScript's `\s`, which the chat's parser skips: Rust's `char::is_whitespace`
/// differs at U+0085 and U+FEFF.
fn js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// What a local slash command prints (`/model`'s "Set model to …") and the
/// caveat the CLI writes ahead of it. They are `user` records only because
/// that is where the CLI keeps what the model should see next; nobody typed
/// them.
fn command_output(text: &str) -> bool {
    let text = text.trim_start();
    ["<local-command-stdout>", "<local-command-stderr>", "<local-command-caveat>"].iter().any(|tag| text.starts_with(tag))
}

/// What `/model` and `/effort` printed, as a word about the session's
/// settings (#404). The status line is what names the model in use (see
/// `status_settings`); this is the CLI's answer to the command itself, which
/// is how a change the app typed is known to have been taken or turned down.
///
/// The wording is the CLI's (2.1.295):
/// "Set model to `Sonnet 5.5` and saved as your default for new sessions",
/// the same "… with `medium` effort" out of the `/model` picker, and
/// "Set effort level to xhigh (this session only): …". `command` is which
/// command printed it, where the record says; anything it printed that is
/// not one of these is its reason for not doing as asked.
fn command_result(command: Option<(&str, &str)>, stdout: &str, out: &mut Vec<Payload>) {
    let mut say = |signal| out.push(Payload::ProviderSettings { signal });
    let ticked = |text: &str| text.split('`').nth(1).map(str::trim).filter(|word| !word.is_empty()).map(String::from);
    if let Some(rest) = stdout.strip_prefix("Set model to ") {
        say(Signal::Accepted { setting: Setting::Model });
        // The picker sets both at once: "… with `medium` effort".
        if let Some(effort) = rest.rsplit_once(" with ").filter(|(_, tail)| tail.trim_end().ends_with("effort")).and_then(|(_, tail)| ticked(tail)) {
            say(Signal::Current { model: None, effort: Some(effort) });
        }
    } else if let Some(rest) = stdout.strip_prefix("Set effort level to ") {
        // The level it names is the level in force, whatever was asked for
        // (it may have clamped it): that alone settles a matching request.
        let level: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
        if level.is_empty() {
            say(Signal::Accepted { setting: Setting::Effort });
        } else {
            say(Signal::Current { model: None, effort: Some(level) });
        }
    } else if stdout.to_ascii_lowercase().contains("fast mode") {
        let lower = stdout.to_ascii_lowercase();
        let warning = lower.contains("out of credit")
            || lower.contains("credit")
            || lower.contains("not available")
            || lower.contains("unavailable")
            || lower.contains("limit")
            || lower.contains("requires extra usage")
            || lower.contains("enable extra usage")
            || lower.contains("overage");
        if warning {
            say(Signal::FastMode { enabled: false });
            say(Signal::Refused { setting: Setting::FastMode, value: None, message: stdout.trim().to_string() });
        } else if lower.contains("enabled") || lower.contains(" on") || lower.ends_with("on.") {
            say(Signal::FastMode { enabled: true });
        } else if lower.contains("disabled") || lower.contains(" off") || lower.ends_with("off.") {
            say(Signal::FastMode { enabled: false });
        } else if command.is_some_and(|(name, _)| name == "fast") {
            say(Signal::Refused { setting: Setting::FastMode, value: None, message: stdout.trim().to_string() });
        }
    } else {
        let Some((name, args)) = command else { return };
        let setting = match name {
            "model" => Setting::Model,
            "effort" => Setting::Effort,
            "fast" => Setting::FastMode,
            _ => return,
        };
        let value = Some(args.trim()).filter(|args| !args.is_empty()).map(String::from);
        say(Signal::Refused { setting, value, message: stdout.to_string() });
    }
}

/// A command the CLI ran and kept out of the conversation: a `system` record
/// that names the command beside what it printed. `/model` and `/effort` are
/// written this way when they fail.
fn decode_local_command(v: &Value, out: &mut Vec<Payload>) {
    let Some(command) = v["commandRun"]["command"].as_str() else { return };
    if let Some(stdout) = v["content"].as_str().and_then(|content| tagged(content, "local-command-stdout")) {
        command_result(Some((command.trim_start_matches('/'), v["commandRun"]["args"].as_str().unwrap_or(""))), stdout, out);
    }
}

/// The text of a prompt without the wrapper the CLI puts round a large
/// paste: `<pasted_content id="7">`, the text, `</pasted_content id="7">`.
/// The wrapper is the CLI's note to the model; the reader pasted the text.
fn without_paste_wrappers(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = ["<pasted_content id=\"", "</pasted_content"].iter().filter_map(|tag| rest.find(tag)).min() {
        let Some(len) = rest[at..].find('>') else { break };
        let tag = &rest[at..=at + len];
        // Only the CLI's own tag: a short one, on one line.
        if tag.len() > 64 || tag.contains('\n') {
            out.push_str(&rest[..=at]);
            rest = &rest[at + 1..];
            continue;
        }
        let closing = tag.starts_with("</");
        let before = &rest[..at];
        out.push_str(if closing { before.strip_suffix('\n').unwrap_or(before) } else { before });
        rest = &rest[at + len + 1..];
        if !closing {
            rest = rest.strip_prefix('\n').unwrap_or(rest);
        }
    }
    out.push_str(rest);
    out
}

/// A prompt as the reader typed it: a slash command by its name, anything
/// else without the CLI's paste wrappers.
fn as_typed(prompt: String) -> String {
    slash_command(&prompt).unwrap_or_else(|| if prompt.contains("pasted_content") { without_paste_wrappers(&prompt) } else { prompt })
}

fn tagged<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
    let from = text.find(&open)? + open.len();
    let to = from + text[from..].find(&close)?;
    Some(text[from..to].trim())
}

/// A slash command as the reader typed it. The CLI records `/model opus` as
/// `<command-name>/model</command-name> … <command-args>opus</command-args>`;
/// the chat shows what was typed, which is also what the composer published
/// if the command was sent from there.
fn slash_command(text: &str) -> Option<String> {
    let trimmed = text.trim_start();
    if !trimmed.starts_with("<command-name>") && !trimmed.starts_with("<command-message>") {
        return None;
    }
    let name = tagged(trimmed, "command-name").filter(|n| !n.is_empty())?;
    let slash = if name.starts_with('/') { "" } else { "/" };
    Some(match tagged(trimmed, "command-args").filter(|a| !a.is_empty()) {
        Some(args) => format!("{slash}{name} {args}"),
        None => format!("{slash}{name}"),
    })
}

/// Occupancy after one message: the four token counts of that message summed.
/// A running total would double-count the cache.
fn occupancy(usage: &Value) -> Option<u64> {
    let sum: u64 = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"]
        .iter()
        .filter_map(|k| usage.get(k).and_then(|v| v.as_u64()))
        .sum();
    (sum > 0).then_some(sum)
}

/// One transcript record as payloads. Unknown record types yield nothing.
pub fn decode_line(line: &str, skip: &HashSet<String>, out: &mut Vec<Payload>) {
    decode_marked(line, skip, out);
}

/// [`decode_line`], and what the record says about the turn, for the session
/// watcher: a prompt opens one, the reader's or one the CLI started itself;
/// the `turn_duration` record the CLI writes when it prints "Worked for …",
/// or an interruption, ends it. Both come from the one parse of the record.
pub fn decode_marked(line: &str, skip: &HashSet<String>, out: &mut Vec<Payload>) -> Option<TurnMark> {
    if line.trim().is_empty() {
        return None;
    }
    let v = serde_json::from_str::<Value>(line).ok()?;
    decode_value(&v, skip, out)
}

/// Decode an already-parsed Claude transcript JSON value without re-deserializing the line.
pub fn decode_value(v: &Value, skip: &HashSet<String>, out: &mut Vec<Payload>) -> Option<TurnMark> {
    if v["isSidechain"].as_bool().unwrap_or(false) {
        return None;
    }
    if v["uuid"].as_str().is_some_and(|u| skip.contains(u)) {
        return None;
    }
    if v["type"] == "user" {
        // What a compaction leaves the model in place of the conversation
        // (#524). It is a `user` record only because that is how the model
        // is handed it; the CLI folds it behind "Conversation compacted".
        // Nobody typed it and it starts nothing, though it carries the
        // `turnOrigin` of the turn it was written in: so it is read before
        // any record is taken for the start of a turn.
        if v["isCompactSummary"].as_bool() == Some(true) {
            let text = text_of(&v["message"]["content"]);
            if !text.trim().is_empty() {
                out.push(Payload::CompactionSummary { text });
            }
            return None;
        }
        // Kept for the CLI's own transcript view; nobody typed it either.
        if v["isVisibleInTranscriptOnly"].as_bool() == Some(true) {
            return None;
        }
        // Written for the record only: a resumed session's report on a
        // background task the session before left running. The CLI shows the
        // line and starts no turn, so a turn opened here would never close.
        if v["queueTranscriptOnly"].as_bool() == Some(true) {
            if let Some(summary) = tagged(&text_of(&v["message"]["content"]), "summary").filter(|summary| !summary.is_empty()) {
                out.push(Payload::Status { text: summary.into(), handoff: None });
            }
            return None;
        }
        // Ahead of the meta check: a scheduled prompt is written as meta, and
        // dropping it left the CLI working on a turn the tab thought was over.
        if let Some(started_by) = started_by(v) {
            out.push(Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: Some(started_by), initiating_prompt: Some(text_of(&v["message"]["content"])) });
            return Some(TurnMark::Opened);
        }
    }
    if v["isMeta"].as_bool().unwrap_or(false) {
        return None;
    }
    match v["type"].as_str().unwrap_or("") {
        "user" => {
            let before = out.len();
            decode_user(v, out);
            return match out.get(before)? {
                // A `!` command (#1294) opens no turn: no model turn follows it.
                Payload::UserMessage { text, .. } if shell_record(text).is_some() => None,
                Payload::UserMessage { .. } => Some(TurnMark::Opened),
                Payload::TurnCompleted { .. } => Some(TurnMark::Ended),
                _ => None,
            };
        }
        "attachment" => {
            let before = out.len();
            decode_queued_prompt(v, out);
            return (out.len() > before).then_some(TurnMark::Opened);
        }
        // The plan's window ran out: the CLI records the limit as an API
        // error, with the reset time beside it.
        "assistant" if v["isApiErrorMessage"].as_bool() == Some(true) && (v["error"] == "rate_limit" || v["apiError"] == "usage_limit_reached") => {
            let quota = if v["quotaLimits"].is_object() { &v["quotaLimits"] } else { &v["apiErrorParams"]["rate_limit_info"] };
            out.push(Payload::RateLimited {
                status: Some("rejected".into()),
                resets_at: quota["resetsAt"].as_u64().map(|seconds| seconds.saturating_mul(1000)),
                window: quota["rateLimitType"].as_str().map(String::from),
                message: Some(text_of(&v["message"]["content"])),
            });
        }
        "assistant" if v["isApiErrorMessage"].as_bool() == Some(true) || v["error"] == "authentication_failed" => {
            let text = text_of(&v["message"]["content"]);
            let message = if v["error"] == "authentication_failed" && !crate::recovery::sign_in_refused(&text) {
                if text.is_empty() { "authentication_failed".to_string() } else { format!("authentication_failed: {text}") }
            } else {
                text
            };
            out.push(Payload::Error { message, fatal: false, detail: None });
        }
        "assistant" if fills_a_cut_off_turn(v) => {}
        "assistant" => decode_assistant(v, out),
        "system" if matches!(v["subtype"].as_str(), Some("api_error" | "api_retry")) => {
            let status = v["error_status"]
                .as_u64()
                .or_else(|| v["error"]["status"].as_u64())
                .or_else(|| v["apiErrorStatus"].as_u64());
            let raw_message = v["error"]["message"]
                .as_str()
                .or_else(|| v["error"].as_str())
                .or_else(|| v["message"].as_str())
                .unwrap_or("Provider request failed");
            let message = match status {
                Some(code) if !raw_message.contains(&code.to_string()) => format!("HTTP {code}: {raw_message}"),
                _ => raw_message.to_string(),
            };
            let attempt = v["retryAttempt"].as_u64().or_else(|| v["attempt"].as_u64());
            let max_retries = v["maxRetries"].as_u64().or_else(|| v["max_retries"].as_u64());
            // The CLI writes one of these per failed attempt and keeps
            // retrying; only the last attempt (or a repeated 401/auth retry
            // loop at attempt >= 3) ends the turn.
            match (attempt, max_retries) {
                (Some(attempt), Some(max_retries)) => out.push(Payload::ApiRetry { attempt: attempt as u32, max_retries: max_retries as u32, reason: Some(message) }),
                (Some(attempt), None) if v["subtype"] == "api_retry" => out.push(Payload::ApiRetry { attempt: attempt as u32, max_retries: u32::MAX, reason: Some(message) }),
                _ => out.push(Payload::Error { message, fatal: false, detail: None }),
            }
        }
        "system" if v["subtype"] == "compact_boundary" => {
            let meta = &v["compactMetadata"];
            out.push(Payload::ContextCompacted {
                pre_tokens: meta["preTokens"].as_u64(),
                post_tokens: meta["postTokens"].as_u64(),
            });
        }
        "system" if v["subtype"] == "turn_duration" => return Some(TurnMark::Ended),
        "system" if v["subtype"] == "local_command" => decode_local_command(v, out),
        _ => {}
    }
    None
}

/// The mark alone.
#[cfg(test)]
fn turn_mark(line: &str) -> Option<TurnMark> {
    decode_marked(line, &HashSet::new(), &mut Vec::new())
}

fn decode_user(v: &Value, out: &mut Vec<Payload>) {
    let content = &v["message"]["content"];
    let parts = content.as_array().cloned().unwrap_or_default();
    let results: Vec<&Value> = parts.iter().filter(|p| p["type"] == "tool_result").collect();
    if !results.is_empty() {
        // The CLI records how the call was let through, or not, on the
        // record that carries its result: one record, one call's decision.
        let decision = &v["permissionDecision"];
        let safety_check = if results.len() == 1 { super::mapper::safety_check_note(decision) } else { None };
        // A read-only command TerminalX ran itself reaches the transcript as
        // its PermissionRequest hook's rejection (PRO-330). The CLI writes
        // both the error flag and the deciding hook, so a model cannot make
        // another result read as one; show it as the command's own result.
        let ran_by_terminalx = results.len() == 1 && decision["decision"] == "reject" && decision["source"] == "hook" && decision["reasonCode"] == "hook:PermissionRequest";
        for r in results {
            let text = text_of(&r["content"]);
            let is_error = r["is_error"].as_bool().unwrap_or(false);
            let result = match crate::harness::read_only::ran_result(&text).filter(|_| ran_by_terminalx && is_error) {
                Some((status, output)) => ToolResult { text: output, is_error: status != 0, exit_code: Some(status), ..Default::default() },
                None => ToolResult { text, is_error, safety_check: safety_check.clone(), ..Default::default() },
            };
            out.push(Payload::ToolCallCompleted { call_id: r["tool_use_id"].as_str().unwrap_or("").to_string(), result });
        }
        return;
    }
    let prompt = text_of(content);
    if prompt.trim().is_empty() {
        return;
    }
    if interruption(&prompt) {
        out.push(Payload::TurnCompleted { status: TurnStatus::Aborted, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None });
        return;
    }
    if command_output(&prompt) {
        // Nobody said it, but `/model` and `/effort` say here what they did.
        if let Some(stdout) = tagged(&prompt, "local-command-stdout") {
            command_result(None, stdout, out);
        }
        return;
    }
    // The paths of attached files went to the model after the typed text
    // (PRO-290): the chat shows them as files again.
    let (text, files) = crate::attachments::split_block(&as_typed(prompt));
    out.push(Payload::UserMessage { author: None, bot: None, text, images: Vec::new(), files, baseline: None, queued: false, cwd: v["cwd"].as_str().map(String::from) });
}

/// What started a turn when the prompt in a `user` record is not the
/// reader's, in the words the chat shows for it (#540).
///
/// The CLI says whose a prompt is in `turnOrigin` (2.1.278 on): `human` for
/// the reader's; `scheduled` for a `/loop` wakeup or a scheduled task,
/// written as meta; `task_notification` for a background task reporting in,
/// whose text is the `<task-notification>` markup; `peer` for another
/// agent or channel message, also meta; `sdk` for a non-interactive run. Some records
/// name only `origin.kind` (a task notification as `task-notification`), and
/// the oldest name neither: those are the reader's, as is `unknown` when
/// the CLI cannot attribute a prompt.
///
/// The `scheduled_task_fire` system record that comes before a scheduled
/// prompt does not open its turn. It can land ahead of the `turn_duration`
/// of the turn before (2.1.295–2.1.303 wrote it so in a quarter of the fires
/// on record), and would have that turn's end close this one.
fn started_by(v: &Value) -> Option<String> {
    let content = &v["message"]["content"];
    if content.as_array().is_some_and(|parts| parts.iter().any(|p| p["type"] == "tool_result")) {
        return None;
    }
    let origin = v["turnOrigin"].as_str().or_else(|| v["origin"]["kind"].as_str())?;
    Some(match origin {
        "human" | "unknown" => return None,
        "scheduled" => "Scheduled check".into(),
        // The CLI's own summary: "Background command "…" completed (exit
        // code 0)", "Agent "…" finished", "Monitor event: …".
        "task_notification" | "task-notification" => {
            tagged(&text_of(content), "summary").filter(|summary| !summary.is_empty()).unwrap_or("A background task reported in").into()
        }
        "peer" => "Message from a peer or channel".into(),
        "sdk" => "Prompt from the Agent SDK".into(),
        _ => "Started by the agent".into(),
    })
}

/// Who put the prompt a `UserPromptSubmit` frame is about where it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptSource {
    /// The reader, in the CLI's own input or the app typing into it.
    Reader,
    /// The CLI itself, starting a turn nobody prompted (#540).
    Agent,
    /// An event being handed to the CLI, heard before the CLI has taken it.
    /// No turn has started.
    Enqueued,
}

/// Whose prompt a `UserPromptSubmit` frame is about. Claude Code's schema
/// names it in `source` (2.1.304): `user` from its input; `loop_wakeup`,
/// `schedule_wakeup`, `system` and `sdk` for turns it starts itself; and
/// `poll_event` for an event it has yet to take. It also says payloads may
/// leave the field out while it rolls out, and 2.1.304 did, for a `/loop`
/// wakeup: a frame without it is taken to be the reader's, as every prompt
/// was before it, and the transcript's record is what says otherwise.
pub fn prompt_source(frame: &Value) -> PromptSource {
    match frame["source"].as_str() {
        None | Some("user") => PromptSource::Reader,
        Some("poll_event") => PromptSource::Enqueued,
        Some(_) => PromptSource::Agent,
    }
}

/// The model and effort in a status line frame: the JSON the CLI hands its
/// `statusLine` command, which it runs again whenever either changes — from
/// `/model <name>`, from the `/model` picker, from `/effort`, or at startup
/// with whatever it resolved its default to. `model.id` is the full id and
/// `effort.level` the level in force (2.1.295); a CLI that sends neither
/// reports nothing.
pub fn status_settings(frame: &Value) -> Option<Signal> {
    Signal::current(frame["model"]["id"].as_str(), frame["effort"]["level"].as_str())
}

/// Effective Fast mode state from a Claude Code status line frame (`fast_mode`, PRO-216).
pub fn status_fast_mode(frame: &Value) -> Option<Signal> {
    frame["fast_mode"].as_bool().map(|enabled| Signal::FastMode { enabled })
}

pub fn status_context_max(frame: &Value) -> Option<u64> {
    frame["context_window"]["context_window_size"].as_u64().filter(|&size| size > 0)
}

/// The permission mode a hook frame says the CLI is in (#417).
///
/// Nothing is sent when the reader cycles the mode with Shift+Tab: the status
/// line is run again but does not carry the mode, and the transcript's own
/// `permission-mode` record is written some time later. What does carry it,
/// as `permission_mode`, is every hook that fires around work — the next
/// prompt, the next tool call — and that is before the mode is used to judge
/// anything (2.1.295). `SessionStart` has no such field.
///
/// A frame from inside a subagent is not read: an agent can be defined with
/// a mode of its own, which is not the session's.
pub fn hook_permissions(frame: &Value) -> Option<Signal> {
    if frame.get("agent_id").is_some_and(|id| !id.is_null()) {
        return None;
    }
    let mode = frame["permission_mode"].as_str().map(str::trim).filter(|mode| !mode.is_empty())?;
    Some(Signal::Permissions { stance: Stance::Mode { mode: mode.into() } })
}

/// A prompt typed while a turn was running. The CLI queues it, hands it to
/// the model alongside the next tool result, and records it as a
/// `queued_command` attachment instead of a `user` record — so this is the
/// only place a prompt typed into the terminal mid-turn is ever written.
///
/// The same attachment carries things nobody typed: a background task
/// reporting in (`commandMode: "task-notification"`) and a message from
/// another agent (`origin.kind: "peer"`, marked meta). Those stay out.
fn decode_queued_prompt(v: &Value, out: &mut Vec<Payload>) {
    let a = &v["attachment"];
    if a["type"] != "queued_command" || a["commandMode"] != "prompt" || a["isMeta"].as_bool().unwrap_or(false) {
        return;
    }
    // Older CLIs wrote no origin at all on a typed prompt.
    if !matches!(a["origin"]["kind"].as_str(), None | Some("human")) {
        return;
    }
    let prompt = text_of(&a["prompt"]);
    if prompt.trim().is_empty() || command_output(&prompt) {
        return;
    }
    // The paths of attached files went to the model after the typed text
    // (PRO-290): the chat shows them as files again.
    let (text, files) = crate::attachments::split_block(&as_typed(prompt));
    out.push(Payload::UserMessage { author: None, bot: None, text, images: Vec::new(), files, baseline: None, queued: false, cwd: v["cwd"].as_str().map(String::from) });
}

/// The line the CLI writes itself in place of the answer a cut-off turn never
/// got, when it takes the conversation up again. Nobody said it. Whatever else
/// the CLI says for itself (`<synthetic>`) tells the reader something and stays.
fn fills_a_cut_off_turn(v: &Value) -> bool {
    let message = &v["message"];
    message["model"] == "<synthetic>"
        && message["content"].as_array().is_some_and(|parts| matches!(parts.as_slice(), [only] if only["type"] == "text" && only["text"] == "No response requested."))
}

fn decode_assistant(v: &Value, out: &mut Vec<Payload>) {
    for p in v["message"]["content"].as_array().into_iter().flatten() {
        match p["type"].as_str().unwrap_or("") {
            "text" => {
                let t = p["text"].as_str().unwrap_or("");
                if !t.trim().is_empty() {
                    out.push(Payload::AssistantText { block: None, text: t.to_string() });
                }
            }
            "thinking" => {
                let t = p["thinking"].as_str().unwrap_or("");
                if !t.trim().is_empty() {
                    out.push(Payload::Reasoning { block: None, text: t.to_string() });
                }
            }
            "tool_use" => {
                let name = p["name"].as_str().unwrap_or("tool").to_string();
                let input = p["input"].clone();
                let call_id = p["id"].as_str().unwrap_or("").to_string();
                let title = Some(super::mapper::tool_title(&name, &input));
                let edits = super::mapper::file_edits_from_input(&name, &input);
                out.push(Payload::ToolCallStarted { call_id: call_id.clone(), tool_type: ToolType::from_tool_name(&name), input, title, name });
                if let Some(edits) = edits {
                    out.push(Payload::FileEdits { call_id: Some(call_id), edits });
                }
            }
            _ => {}
        }
    }
    if let Some(used) = v["message"]["usage"].as_object().and_then(|_| occupancy(&v["message"]["usage"])) {
        // The record names the model that answered; `<synthetic>` is the CLI speaking for itself.
        let model = v["message"]["model"].as_str().filter(|m| m.starts_with("claude-")).map(String::from);
        out.push(Payload::UsageUpdate(Usage { context_used: Some(used), model, ..Default::default() }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Values from the CLI's own encoder, run on the same paths.
    fn a_folder_name_is_the_one_the_cli_gives_including_a_long_one() {
        assert_eq!(encoded_cwd("/Users/a/my.app"), "-Users-a-my-app");
        assert_eq!(encoded_cwd("/home/a/\u{1F600}x"), "-home-a---x");
        let long = format!("C:\\work\\{}app", "deeply-nested-folder\\".repeat(10));
        let encoded = encoded_cwd(&long);
        assert_eq!(encoded.len(), 207);
        assert!(encoded.ends_with("-dee-9ryhmj"), "{encoded}");
    }

    fn the_conversations_title_and_opening_prompt_are_read_from_its_file() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/harness/claude/fixtures/manual_compact.jsonl");
        assert_eq!(ai_title(&path).as_deref(), Some("Pong reply"));
        assert!(first_prompt(&path).is_some_and(|prompt| !prompt.trim().is_empty()));
    }
    use crate::harness::tui::Streamer;

    const FIXTURE: &str = r#"{"type":"queue-operation","timestamp":"2026-09-02T02:41:16.631Z","sessionId":"s"}
{"parentUuid":null,"isSidechain":false,"type":"user","uuid":"u1","timestamp":"2026-09-02T02:41:18.686Z","userType":"external","cwd":"/tmp/x","sessionId":"s","message":{"role":"user","content":[{"type":"text","text":"Add multiply"}]}}
{"parentUuid":"u1","isSidechain":false,"type":"assistant","uuid":"a1","timestamp":"2026-09-02T02:41:23.156Z","cwd":"/tmp/x","sessionId":"s","message":{"id":"m1","role":"assistant","content":[{"type":"thinking","thinking":"hmm"}]}}
{"parentUuid":"a1","isSidechain":false,"type":"assistant","uuid":"a2","timestamp":"2026-09-02T02:41:23.158Z","cwd":"/tmp/x","sessionId":"s","message":{"id":"m1","role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":"Looking first."}],"usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":5}}}
{"parentUuid":"a2","isSidechain":false,"type":"assistant","uuid":"a3","timestamp":"2026-09-02T02:41:24.816Z","cwd":"/tmp/x","sessionId":"s","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"cat src/math.js"}}]}}
{"parentUuid":"a3","isSidechain":false,"type":"user","uuid":"u2","timestamp":"2026-09-02T02:41:26.219Z","cwd":"/tmp/x","sessionId":"s","message":{"role":"user","content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"export const x = 1;"}]}}
{"parentUuid":"u2","isSidechain":true,"type":"assistant","uuid":"a4b","timestamp":"2026-09-02T02:41:29.000Z","cwd":"/tmp/x","sessionId":"s","message":{"id":"m9","role":"assistant","content":[{"type":"text","text":"subagent chatter"}]}}
{"parentUuid":"u2","isSidechain":false,"type":"assistant","uuid":"a4","timestamp":"2026-09-02T02:41:30.000Z","cwd":"/tmp/x","sessionId":"s","message":{"id":"m2","role":"assistant","content":[{"type":"tool_use","id":"toolu_2","name":"Write","input":{"file_path":"/tmp/x/math.js","content":"export const y = 2;"}}]}}
{"type":"last-prompt","sessionId":"s"}
{"parentUuid":"a4","isSidechain":false,"type":"user","uuid":"u3","timestamp":"2026-09-02T02:45:00.000Z","cwd":"/tmp/x","sessionId":"s","message":{"role":"user","content":"Thanks, now add divide"}}
{"parentUuid":"u3","isSidechain":false,"type":"user","uuid":"u4","timestamp":"2026-09-02T02:45:02.000Z","cwd":"/tmp/x","sessionId":"s","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}
"#;

    fn kinds(p: &[Payload]) -> Vec<&'static str> {
        p.iter()
            .map(|x| match x {
                Payload::UserMessage { .. } => "user",
                Payload::AssistantText { .. } => "text",
                Payload::Reasoning { .. } => "thinking",
                Payload::ToolCallStarted { .. } => "tool",
                Payload::FileEdits { .. } => "edits",
                Payload::ToolCallCompleted { .. } => "result",
                Payload::UsageUpdate(_) => "usage",
                Payload::TurnCompleted { .. } => "end",
                Payload::ContextCompacted { .. } => "compacted",
                Payload::CompactionSummary { .. } => "summary",
                Payload::TurnStarted { started_by: Some(_), .. } => "started",
                _ => "other",
            })
            .collect()
    }

    /// As the CLI 2.1 wrote it when it resumed a conversation whose turn a restart had cut off.
    fn the_line_that_fills_a_cut_off_turn_is_nobodys_answer() {
        let read = |model: &str, text: &str, more: &str| {
            let line = format!(
                r#"{{"parentUuid":"u1","isSidechain":false,"type":"assistant","uuid":"a1","timestamp":"2026-09-02T02:41:23.156Z","cwd":"/tmp/x","sessionId":"s","message":{{"id":"m1","model":"{model}","role":"assistant","stop_reason":"stop_sequence","stop_sequence":"","type":"message","usage":{{"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}},"content":[{{"type":"text","text":"{text}"}}]}}{more}}}"#
            );
            let mut out = Vec::new();
            decode_line(&line, &Default::default(), &mut out);
            out
        };
        let filler = "No response requested.";
        assert_eq!(kinds(&read("<synthetic>", filler, r#","isApiErrorMessage":false"#)), Vec::<&str>::new());
        // The same words from a model are its answer.
        assert!(matches!(&read("claude-opus-5-5", filler, "")[0], Payload::AssistantText { text, .. } if text == filler));
        // Every other line the CLI says for itself is still shown.
        for said in ["No response requested. Try again.", "The conversation could not be compacted.", "Login expired"] {
            assert!(matches!(&read("<synthetic>", said, "")[0], Payload::AssistantText { text, .. } if text == said), "{said}");
        }
        assert!(matches!(&read("<synthetic>", "API Error: 500", r#","isApiErrorMessage":true"#)[0], Payload::Error { message, .. } if message == "API Error: 500"));
    }

    /// The whole file at once and the same file in awkward chunks — one of
    /// which splits a record mid-line — must decode identically.
    fn streams_the_same_payloads_however_the_file_is_chunked() {
        let mut whole = Streamer::at(0, decode_line);
        let expected = kinds(&whole.push(FIXTURE.as_bytes()));
        assert_eq!(expected, vec!["user", "thinking", "text", "usage", "tool", "result", "tool", "edits", "user", "end"]);
        assert_eq!(whole.offset(), FIXTURE.len() as u64);

        // Cut inside the fourth record, so a line arrives across two chunks.
        let cut = FIXTURE.find("Looking first").unwrap() + 4;
        let mut split = Streamer::at(0, decode_line);
        let mut got = split.push(&FIXTURE.as_bytes()[..cut]);
        got.extend(split.push(&FIXTURE.as_bytes()[cut..]));
        assert_eq!(kinds(&got), expected);
        assert_eq!(split.offset(), FIXTURE.len() as u64);
    }

    fn a_trailing_fragment_is_held_until_its_newline() {
        let one_and_a_half = FIXTURE.find("\"a1\"").unwrap();
        let mut s = Streamer::at(0, decode_line);
        assert_eq!(kinds(&s.push(&FIXTURE.as_bytes()[..one_and_a_half])), vec!["user"]);
        assert_eq!(kinds(&s.push(&FIXTURE.as_bytes()[one_and_a_half..])).len(), 9);
    }

    fn decodes_prose_tools_and_occupancy() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(FIXTURE.as_bytes());
        assert!(matches!(&p[0], Payload::UserMessage { text, .. } if text == "Add multiply"));
        assert!(matches!(&p[3], Payload::UsageUpdate(u) if u.context_used == Some(105) && u.model.as_deref() == Some("claude-opus-5-5")));
        assert!(matches!(&p[4], Payload::ToolCallStarted { tool_type: ToolType::Shell, name, .. } if name == "Bash"));
        assert!(matches!(&p[7], Payload::FileEdits { edits, .. } if edits[0].path == "/tmp/x/math.js"));
        assert!(matches!(&p[8], Payload::UserMessage { text, .. } if text == "Thanks, now add divide"));
        assert!(matches!(&p[9], Payload::TurnCompleted { status: TurnStatus::Aborted, .. }));
    }

    /// A file the installed CLI wrote itself, running interactively in a PTY:
    /// one turn, then a second after `--resume` reopened the same session.
    /// Everything between the two prompts is the CLI's own bookkeeping.
    fn decodes_a_real_interactive_session_including_its_resume() {
        const REAL: &str = include_str!("fixtures/interactive_session.jsonl");
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(REAL.as_bytes());
        // The redacted `thinking` blocks the CLI writes carry no text, so they
        // draw nothing; `mode`, `last-prompt` and the rest are bookkeeping.
        assert_eq!(kinds(&p), vec!["user", "usage", "text", "usage", "user", "usage", "text", "usage"]);
        assert!(matches!(&p[0], Payload::UserMessage { text, .. } if text == "Reply with exactly: pong"));
        assert!(matches!(&p[2], Payload::AssistantText { text, .. } if text == "pong"));
        assert!(matches!(&p[4], Payload::UserMessage { text, .. } if text == "Reply with exactly: second"));
        assert!(matches!(&p[6], Payload::AssistantText { text, .. } if text == "second"));
    }

    /// The same file, read for what it says about its turns: each prompt
    /// opens one and each `turn_duration` ends it. The bookkeeping records
    /// and the replies in between say nothing either way.
    fn marks_where_a_real_sessions_turns_open_and_end() {
        const REAL: &str = include_str!("fixtures/interactive_session.jsonl");
        let marks: Vec<TurnMark> = REAL.lines().filter_map(turn_mark).collect();
        assert_eq!(marks, vec![TurnMark::Opened, TurnMark::Ended, TurnMark::Opened, TurnMark::Ended]);

        // A tail keeps the last mark of what it read, and hands it over once.
        let mut s = Streamer::at(0, decode_line).marking(Some(decode_marked));
        let first_end = REAL.find(r#""subtype":"turn_duration""#).unwrap();
        s.push(&REAL.as_bytes()[..first_end]);
        assert_eq!(s.take_mark(), Some(TurnMark::Opened));
        assert_eq!(s.take_mark(), None);
        s.push(&REAL.as_bytes()[first_end..]);
        assert_eq!(s.take_mark(), Some(TurnMark::Ended));

        // A tool's result is a `user` record too and opens nothing, a
        // subagent's records are not this turn's, and an interruption ends
        // the turn as surely as finishing it does.
        let marks: Vec<TurnMark> = FIXTURE.lines().filter_map(turn_mark).collect();
        assert_eq!(marks, vec![TurnMark::Opened, TurnMark::Opened, TurnMark::Ended]);
    }

    /// A forked tab's log already holds the parent conversation, and the CLI
    /// writes a copy of it into the fork's own file. The copy keeps each
    /// record's uuid, which is what tells it apart from what is new.
    fn a_forks_copy_of_the_parent_conversation_is_not_logged_again() {
        let carried = uuids_in(FIXTURE);
        assert!(carried.contains("u1") && carried.contains("a2"));
        let mut s = Streamer::skipping(0, decode_line, carried);
        assert!(s.push(FIXTURE.as_bytes()).is_empty(), "every record was carried over");

        let fresh = "{\"type\":\"user\",\"uuid\":\"u9\",\"message\":{\"content\":\"after the fork\"}}\n";
        assert!(matches!(&s.push(fresh.as_bytes())[0], Payload::UserMessage { text, .. } if text == "after the fork"));
    }

    /// The records below are the shapes Claude Code 2.1.283–2.1.287 wrote in
    /// real interactive sessions, cut down to the keys the decoder reads and
    /// with the text replaced.
    fn queued(prompt: &str, mode: &str, attachment_extra: &str) -> String {
        format!(
            r#"{{"parentUuid":"a1","isSidechain":false,"attachment":{{"type":"queued_command","prompt":"{prompt}","source_uuid":"q1","commandMode":"{mode}"{attachment_extra}}},"type":"attachment","uuid":"q-{mode}","userType":"external","cwd":"/tmp/x","sessionId":"s","version":"2.1.287"}}"#
        )
    }

    /// #250. A prompt typed into the terminal while a turn is running is
    /// never written as a `user` record: the CLI queues it and records a
    /// `queued_command` attachment when it hands it to the model. Decoding
    /// only `user` records left it out of the chat altogether.
    fn a_prompt_typed_while_a_turn_was_running_is_a_prompt() {
        let typed = queued("also check the tests", "prompt", r#","origin":{"kind":"human"},"humanTurn":true"#);
        let mut out = Vec::new();
        let mark = decode_marked(&typed, &HashSet::new(), &mut out);
        assert!(matches!(out.as_slice(), [Payload::UserMessage { text, queued: false, baseline: None, cwd: Some(cwd), .. }] if text == "also check the tests" && cwd == "/tmp/x"));
        assert_eq!(mark, Some(TurnMark::Opened));

        // An older CLI wrote no origin on what the reader typed.
        let mut out = Vec::new();
        decode_line(&queued("no origin", "prompt", ""), &HashSet::new(), &mut out);
        assert!(matches!(out.as_slice(), [Payload::UserMessage { text, .. }] if text == "no origin"));

        // A fork's copy of it is history like any other record.
        let mut out = Vec::new();
        decode_line(&typed, &HashSet::from(["q-prompt".to_string()]), &mut out);
        assert!(out.is_empty());
    }

    /// The same attachment carries what nobody typed: a background task
    /// reporting in, and another agent's message. Neither is the reader's.
    fn what_was_queued_by_something_other_than_the_reader_is_not_a_prompt() {
        for record in [
            queued("<task-notification>done</task-notification>", "task-notification", r#","origin":{"kind":"task-notification"}"#),
            queued("<task-notification>done</task-notification>", "task-notification", ""),
            queued("from another agent", "prompt", r#","origin":{"kind":"peer"},"isMeta":true"#),
            queued("from another agent", "prompt", r#","origin":{"kind":"peer"}"#),
            queued("   ", "prompt", r#","origin":{"kind":"human"}"#),
            r#"{"type":"attachment","uuid":"h1","attachment":{"type":"hook_success","content":"ok"}}"#.to_string(),
        ] {
            let mut out = Vec::new();
            assert_eq!(decode_marked(&record, &HashSet::new(), &mut out), None, "{record}");
            assert!(out.is_empty(), "{record}");
        }
    }

    /// The records Claude Code 2.1.295–2.1.303 wrote around a turn it started
    /// itself on a schedule (#540), cut down to the keys the decoder reads and
    /// with the text replaced. As in a quarter of the fires on record, the
    /// fire lands ahead of the end of the turn before it.
    const SCHEDULED_TURN: &str = concat!(
        r#"{"type":"system","subtype":"scheduled_task_fire","content":"Claude resuming /loop wakeup (Oct 9 6:50pm)","isMeta":false,"isSidechain":false,"uuid":"fire","cwd":"/tmp/x","sessionId":"s","taskId":"t1","version":"2.1.302"}"#,
        "\n",
        r#"{"type":"system","subtype":"stop_hook_summary","hookCount":1,"isSidechain":false,"uuid":"hooks","cwd":"/tmp/x","sessionId":"s","version":"2.1.302"}"#,
        "\n",
        r#"{"type":"system","subtype":"turn_duration","durationMs":418000,"isMeta":false,"isSidechain":false,"uuid":"before","cwd":"/tmp/x","sessionId":"s","version":"2.1.302"}"#,
        "\n",
        r#"{"type":"user","isMeta":true,"turnOrigin":"scheduled","promptSource":"system","scheduledTaskId":"t1","isSidechain":false,"uuid":"sched","userType":"external","cwd":"/tmp/x","sessionId":"s","version":"2.1.302","message":{"role":"user","content":"Report the job's status"}}"#,
        "\n",
        r#"{"type":"assistant","isSidechain":false,"uuid":"s1","cwd":"/tmp/x","sessionId":"s","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"toolu_s1","name":"Bash","input":{"command":"date -u"}}]}}"#,
        "\n",
        r#"{"type":"user","isSidechain":false,"uuid":"s2","cwd":"/tmp/x","sessionId":"s","message":{"role":"user","content":[{"tool_use_id":"toolu_s1","type":"tool_result","content":"Mon Oct 20 08:05:00 UTC 2026"}]}}"#,
        "\n",
        r#"{"type":"assistant","isSidechain":false,"uuid":"s3","cwd":"/tmp/x","sessionId":"s","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"No decision is needed from you right now."}]}}"#,
        "\n",
        r#"{"type":"system","subtype":"turn_duration","durationMs":12000,"isMeta":false,"isSidechain":false,"uuid":"after","cwd":"/tmp/x","sessionId":"s","version":"2.1.302"}"#,
        "\n",
    );

    /// A `user` record the CLI wrote for a turn it started itself, in the
    /// shape 2.1.287–2.1.303 wrote for `turn_origin`, text replaced.
    fn started_record(turn_origin: &str, extra: &str, content: &str) -> String {
        format!(r#"{{"type":"user","turnOrigin":"{turn_origin}","promptSource":"system"{extra},"isSidechain":false,"uuid":"o-{turn_origin}","userType":"external","cwd":"/tmp/x","sessionId":"s","message":{{"role":"user","content":"{content}"}}}}"#)
    }

    const NOTIFICATION: &str = r#"<task-notification>\n<task-id>b3a8zex3u</task-id>\n<tool-use-id>toolu_015J</tool-use-id>\n<output-file>/tmp/x/tasks/b3a8zex3u.output</output-file>\n<status>completed</status>\n<summary>Background command \"Watch the CI run\" completed (exit code 0)</summary>\n</task-notification>"#;

    fn started_by_of(line: &str) -> (Vec<Payload>, Option<TurnMark>) {
        let mut out = Vec::new();
        let mark = decode_marked(line, &HashSet::new(), &mut out);
        (out, mark)
    }

    fn said(payloads: &[Payload]) -> Vec<String> {
        payloads.iter().filter_map(|p| match p { Payload::TurnStarted { started_by: Some(by), prompt_seq: None, .. } => Some(by.clone()), _ => None }).collect()
    }

    /// #1294. Claude Code's records of a `!` command are drawn (the chat makes
    /// one shell block of them) and open no turn; a prompt that only mentions
    /// the tags is the reader's prompt as ever.
    fn a_shell_command_is_drawn_and_opens_no_turn() {
        let record = |content: &str| serde_json::json!({ "type": "user", "uuid": "u", "message": { "role": "user", "content": content } }).to_string();
        for content in ["<bash-input> git status</bash-input>", "<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>", "<bash-input>ls</bash-input>\n<bash-stdout>a</bash-stdout><bash-stderr></bash-stderr>"] {
            let mut out = Vec::new();
            assert_eq!(decode_marked(&record(content), &HashSet::new(), &mut out), None, "{content}");
            assert!(matches!(&out[..], [Payload::UserMessage { text, .. }] if text == content), "{content}");
        }
        assert_eq!(turn_mark(&record("why does <bash-input>ls</bash-input> show up?")), Some(TurnMark::Opened));
        assert_eq!(shell_record("<bash-input>ls</bash-input>"), Some(ShellRecord { input: true, output: false }));
        assert_eq!(shell_record("<bash-stdout></bash-stdout><bash-stderr>x</bash-stderr>"), Some(ShellRecord { input: false, output: true }));
        assert_eq!(shell_record("<bash-input>ls</bash-input> please"), None);
    }

    /// #1346. The chat draws a shell block for exactly the records that open
    /// no turn here: both read the portable parser's cases.
    fn shell_records_agree_with_every_portable_case() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("../../../../packages/portable/src/shellRecordCases.json")).unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let record = &case["record"];
            let expected = (!record.is_null()).then(|| ShellRecord {
                input: !record["command"].is_null(),
                output: ["stdout", "stderr", "exitCode"].iter().any(|part| !record[*part].is_null()),
            });
            assert_eq!(shell_record(case["text"].as_str().unwrap()), expected, "{}", case["name"]);
        }
    }

    /// #1346. A prompt shaped like a shell record but holding the reader's
    /// words is the reader's prompt: it opens a turn.
    fn a_prompt_shaped_like_a_shell_record_opens_a_turn() {
        let record = |content: &str| serde_json::json!({ "type": "user", "uuid": "u", "message": { "role": "user", "content": content } }).to_string();
        for content in [
            "<bash-input>pwd</bash-input> please explain <bash-stdout>ok</bash-stdout>",
            "<bash-stderr>x</bash-stderr><bash-stdout>y</bash-stdout>",
            "<bash-input>ls</bash-stdout>",
        ] {
            assert_eq!(turn_mark(&record(content)), Some(TurnMark::Opened), "{content}");
        }
    }

    fn a_huge_shell_shaped_record_is_read_in_linear_time() {
        let started = std::time::Instant::now();
        assert_eq!(shell_record(&format!("<bash-stdout>{}x", "</bash-stdout>".repeat(200_000))), None);
        assert_eq!(shell_record(&format!("<bash-input>{}", "</bash-input><bash-stdout>".repeat(100_000))), None);
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    /// #540. A scheduled turn is written as a meta prompt, which was dropped
    /// with every other meta record: nothing opened the turn, and the tab
    /// sent the reader's next message as though the CLI were idle. It opens
    /// one turn and closes it, and is nobody's message.
    fn a_scheduled_turn_opens_and_closes_one_turn_with_no_message() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(SCHEDULED_TURN.as_bytes());
        assert_eq!(kinds(&p), ["started", "tool", "result", "text"]);
        assert_eq!(said(&p), ["Scheduled check"]);
        assert!(!p.iter().any(|p| matches!(p, Payload::UserMessage { .. })), "the scheduled prompt is not drawn as the reader's");

        // The turn before ends, this one opens at its prompt and not at the
        // fire, and ends at its own `turn_duration`.
        let marks: Vec<TurnMark> = SCHEDULED_TURN.lines().filter_map(turn_mark).collect();
        assert_eq!(marks, [TurnMark::Ended, TurnMark::Opened, TurnMark::Ended]);
        let opener = SCHEDULED_TURN.lines().find(|line| turn_mark(line) == Some(TurnMark::Opened)).unwrap();
        assert!(opener.contains(r#""uuid":"sched""#), "{opener}");

        // A fork's copy of it is history, as any record is.
        let mut forked = Streamer::skipping(0, decode_line, uuids_in(SCHEDULED_TURN));
        assert!(forked.push(SCHEDULED_TURN.as_bytes()).is_empty());
    }

    /// A background task reporting in is written as a `user` record that is
    /// not meta and whose text is the notification's markup. It used to be
    /// decoded as the reader's message; it opens a turn, and the chat is told
    /// the CLI's own summary of it.
    fn a_background_task_reporting_in_opens_a_turn_and_is_not_a_message() {
        let origin = r#","origin":{"kind":"task-notification","producer":"session-task","runId":"0mv1-a20b"}"#;
        let (p, mark) = started_by_of(&started_record("task_notification", origin, NOTIFICATION));
        assert_eq!(said(&p), [r#"Background command "Watch the CI run" completed (exit code 0)"#]);
        assert_eq!(p.len(), 1);
        assert_eq!(mark, Some(TurnMark::Opened));

        // 2.1.295–2.1.303 also wrote some with the origin alone.
        let bare = started_record("task_notification", origin, NOTIFICATION).replace(r#""turnOrigin":"task_notification","#, "");
        assert!(!bare.contains("turnOrigin"));
        assert_eq!(said(&started_by_of(&bare).0), [r#"Background command "Watch the CI run" completed (exit code 0)"#]);
        // A notification with no summary still says what it is.
        let (p, _) = started_by_of(&started_record("task_notification", origin, "<task-notification><task-id>b1</task-id></task-notification>"));
        assert_eq!(said(&p), ["A background task reported in"]);
    }

    /// A resumed session reports a background task the one before left
    /// running, for the record only (`queueTranscriptOnly`): the CLI shows the
    /// line and stays idle. Opening a turn for it left the tab "Working" with
    /// nothing running.
    fn a_report_written_for_the_record_only_is_a_line_and_opens_no_turn() {
        let content = r#"<task-notification>\n<task-id>bn60s1dtw</task-id>\n<status>stopped</status>\n<summary>Background shell command didn't finish before the previous session ended</summary>\n</task-notification>"#;
        let origin = r#","origin":{"kind":"task-notification"},"queueSkipAttachments":true,"queueTranscriptOnly":true"#;
        let line = started_record("task_notification", origin, content).replace(r#""turnOrigin":"task_notification","#, "");
        let (p, mark) = started_by_of(&line);
        assert_eq!(mark, None);
        assert!(matches!(p.as_slice(), [Payload::Status { text, handoff: None }] if text == "Background shell command didn't finish before the previous session ended"), "{p:?}");
    }

    fn every_turn_the_cli_starts_itself_opens_one_and_the_reader_s_prompts_are_still_theirs() {
        for (origin, extra, expected) in [
            ("peer", r#","isMeta":true,"origin":{"kind":"peer","from":"a003","name":"fork"}"#, "Message from a peer or channel"),
            ("sdk", "", "Prompt from the Agent SDK"),
            ("scheduled", "", "Scheduled check"),
            ("coordinator", "", "Started by the agent"),
        ] {
            let (p, mark) = started_by_of(&started_record(origin, extra, "a prompt nobody typed"));
            assert_eq!(said(&p), [expected], "{origin}");
            let serialized = serde_json::to_value(&p[0]).unwrap();
            assert_eq!(serialized["initiatingPrompt"], "a prompt nobody typed", "{origin}");
            assert_eq!(mark, Some(TurnMark::Opened), "{origin}");
        }

        // The reader's, however the CLI came by it: typed, held until a turn
        // was over (2.1.287 on), or written before there was any origin.
        for record in [
            r#"{"type":"user","turnOrigin":"unknown","isMeta":false,"uuid":"unknown","message":{"role":"user","content":"typed"}}"#,
            r#"{"type":"user","turnOrigin":"human","promptSource":"typed","origin":{"kind":"human"},"uuid":"h1","cwd":"/tmp/x","message":{"role":"user","content":"typed"}}"#,
            r#"{"type":"user","turnOrigin":"human","promptSource":"queued","origin":{"kind":"human"},"uuid":"h2","cwd":"/tmp/x","message":{"role":"user","content":"typed"}}"#,
            r#"{"type":"user","promptSource":"typed","origin":{"kind":"human"},"uuid":"h3","cwd":"/tmp/x","message":{"role":"user","content":"typed"}}"#,
            r#"{"type":"user","uuid":"h4","cwd":"/tmp/x","message":{"role":"user","content":"typed"}}"#,
        ] {
            let (p, mark) = started_by_of(record);
            assert!(matches!(p.as_slice(), [Payload::UserMessage { text, .. }] if text == "typed"), "{record}");
            assert_eq!(mark, Some(TurnMark::Opened), "{record}");
        }

        // A tool's result is never a turn's start, whatever it carries.
        let result = r#"{"type":"user","turnOrigin":"scheduled","uuid":"r1","message":{"role":"user","content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"ok"}]}}"#;
        let (p, mark) = started_by_of(result);
        assert_eq!(kinds(&p), ["result"]);
        assert_eq!(mark, None);
        // Other meta records are still nothing.
        assert_eq!(started_by_of(r#"{"type":"user","isMeta":true,"uuid":"m1","message":{"role":"user","content":"<local-command-caveat>x</local-command-caveat>"}}"#), (Vec::new(), None));
    }

    fn initiating_text_parts_survive_without_becoming_a_reader_message() {
        for origin in ["sdk", "peer", "scheduled", "task_notification"] {
            let record = serde_json::json!({
                "type": "user", "turnOrigin": origin, "isMeta": true,
                "message": { "content": [{ "type": "text", "text": "First line" }, { "type": "text", "text": "Second line" }] }
            });
            let (payloads, mark) = started_by_of(&record.to_string());
            assert_eq!(mark, Some(TurnMark::Opened));
            assert!(matches!(payloads.as_slice(), [Payload::TurnStarted { initiating_prompt: Some(text), .. }] if text == "First line\nSecond line"));
        }
    }

    /// The source Claude Code 2.1.304 names on `UserPromptSubmit`.
    fn a_prompt_hook_says_whose_prompt_it_is() {
        let source = |source: Option<&str>| {
            let mut frame = serde_json::json!({"hook_event_name": "UserPromptSubmit", "prompt": "p"});
            if let Some(source) = source {
                frame["source"] = source.into();
            }
            prompt_source(&frame)
        };
        assert_eq!(source(None), PromptSource::Reader, "before the field: every prompt was the reader's");
        assert_eq!(source(Some("user")), PromptSource::Reader);
        for agent in ["loop_wakeup", "schedule_wakeup", "system", "sdk"] {
            assert_eq!(source(Some(agent)), PromptSource::Agent, "{agent}");
        }
        assert_eq!(source(Some("poll_event")), PromptSource::Enqueued);
    }

    /// A slash command reads as it was typed, which is what the composer
    /// shows for one sent from there; what the command printed is not a
    /// message from anybody.
    fn a_slash_command_reads_as_typed_and_its_output_is_not_a_prompt() {
        let user = |content: &str| format!(r#"{{"parentUuid":"a1","isSidechain":false,"type":"user","uuid":"c1","userType":"external","cwd":"/tmp/x","sessionId":"s","message":{{"role":"user","content":"{content}"}}}}"#);
        let decode = |line: String| {
            let mut out = Vec::new();
            decode_line(&line, &HashSet::new(), &mut out);
            out
        };
        let typed = |line: String| match decode(line).as_slice() {
            [Payload::UserMessage { text, .. }] => text.clone(),
            other => panic!("{other:?}"),
        };
        assert_eq!(typed(user(r"<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args></command-args>")), "/model");
        assert_eq!(typed(user(r"<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>opus</command-args>")), "/model opus");
        assert_eq!(typed(user(r"<command-message>review is running…</command-message>\n<command-name>review</command-name>\n<command-args>the last commit</command-args>")), "/review the last commit");
        // Prose that merely mentions a tag is prose.
        assert_eq!(typed(user("what does <command-name> mean?")), "what does <command-name> mean?");

        assert!(decode(user(r"<local-command-stdout>Compacted the conversation</local-command-stdout>")).is_empty());
        assert!(decode(user(r"<local-command-stderr>no such model</local-command-stderr>")).is_empty());
        assert!(decode(user(r"<local-command-caveat>Caveat: the messages below were generated by the user while running local commands.</local-command-caveat>")).is_empty());
    }

    /// Everything Claude Code 2.1.295 wrote for `/model sonnet`, `/effort
    /// high`, a pick in the `/model` picker, a move of the `/effort` slider,
    /// `/model default`, and two `/model` commands it turned down — captured
    /// from a real interactive session, whole, with only the working
    /// directory replaced.
    const COMMANDS: &str = include_str!("fixtures/model_and_effort_commands.jsonl");

    fn signals(payloads: &[Payload]) -> Vec<Signal> {
        payloads
            .iter()
            .filter_map(|p| match p {
                Payload::ProviderSettings { signal } => Some(signal.clone()),
                _ => None,
            })
            .collect()
    }

    /// #404. The commands read as typed, as before; what they printed is
    /// still nobody's message, and now says what became of the change.
    fn what_model_and_effort_commands_printed_says_what_became_of_them() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(COMMANDS.as_bytes());
        let typed: Vec<&str> = p.iter().filter_map(|p| match p { Payload::UserMessage { text, .. } => Some(text.as_str()), _ => None }).collect();
        assert_eq!(typed, ["/model sonnet", "/effort high", "/model", "/effort", "/model default"]);
        assert_eq!(p.len(), typed.len() + signals(&p).len(), "nothing else is drawn");

        let effort = |level: &str| Signal::Current { model: None, effort: Some(level.into()) };
        let refused = |value: &str, message: &str| Signal::Refused { setting: Setting::Model, value: Some(value.into()), message: message.into() };
        assert_eq!(
            signals(&p),
            [
                // /model sonnet
                Signal::Accepted { setting: Setting::Model },
                // /effort high
                effort("high"),
                // The /model picker: Opus, and the effort chosen beside it.
                Signal::Accepted { setting: Setting::Model },
                effort("medium"),
                // The /effort slider, with no argument typed.
                effort("xhigh"),
                // /model default
                Signal::Accepted { setting: Setting::Model },
                // /model claude-haiku-5-5 and /model nonsense-model, both
                // turned down (this capture had no working credentials).
                refused("claude-haiku-5-5", "Authentication failed. Please check your API credentials."),
                refused("nonsense-model", "Authentication failed. Please check your API credentials."),
            ]
        );
        // None of it opens or ends a turn but the commands themselves.
        let marks = COMMANDS.lines().filter_map(turn_mark).count();
        assert_eq!(marks, typed.len());
    }

    fn a_command_result_is_read_for_what_it_says_and_no_more() {
        let result = |command: Option<(&str, &str)>, stdout: &str| {
            let mut out = Vec::new();
            command_result(command, stdout, &mut out);
            signals(&out)
        };
        // Another command's output is not about the settings, whoever ran it.
        assert!(result(None, "Compacted the conversation").is_empty());
        assert!(result(Some(("compact", "")), "Compacted the conversation").is_empty());
        // A failure only counts where the record says which command failed.
        assert!(result(None, "Model 'x' not found").is_empty());
        assert_eq!(
            result(Some(("effort", "ultra")), "Invalid effort level: ultra"),
            [Signal::Refused { setting: Setting::Effort, value: Some("ultra".into()), message: "Invalid effort level: ultra".into() }]
        );
        // A level this app has no name for is reported as it is. The level
        // printed is the answer: asking for one and being given another must
        // not read as the one asked for.
        assert_eq!(result(None, "Set effort level to ultra (this session only): More"), [Signal::Current { model: None, effort: Some("ultra".into()) }]);
        assert_eq!(result(None, "Set effort level to (auto)"), [Signal::Accepted { setting: Setting::Effort }]);
        // "with" in a model's name is not an effort.
        assert_eq!(result(None, "Set model to `Opus with tools`"), [Signal::Accepted { setting: Setting::Model }]);
    }

    /// The status line frames of the same session: the CLI ran its status
    /// command again after each change, the picker's and the slider's
    /// included, and at startup with the default it had resolved.
    fn a_status_line_frame_names_the_model_and_effort_in_force() {
        const FRAMES: &str = include_str!("fixtures/status_line.jsonl");
        let read: Vec<Signal> = FRAMES.lines().filter_map(|line| status_settings(&serde_json::from_str(line).unwrap())).collect();
        let now = |model: &str, effort: &str| Signal::Current { model: Some(model.into()), effort: Some(effort.into()) };
        assert_eq!(
            read,
            [
                now("claude-opus-5-5", "medium"),
                now("claude-sonnet-5-5", "medium"),
                now("claude-sonnet-5-5", "high"),
                now("claude-opus-5-5", "medium"),
                now("claude-opus-5-5", "xhigh"),
            ]
        );
        // An older CLI's frame carries no effort, and one with neither says nothing.
        let old = serde_json::json!({"model": {"id": "claude-opus-5", "display_name": "Opus 5"}, "rate_limits": {}});
        assert_eq!(status_settings(&old), Some(Signal::Current { model: Some("claude-opus-5".into()), effort: None }));
        assert_eq!(status_settings(&serde_json::json!({"rate_limits": {}})), None);

        // Recorded status_line.jsonl frames also report effective fast_mode (PRO-216).
        let fast_states: Vec<Signal> = FRAMES.lines().filter_map(|line| status_fast_mode(&serde_json::from_str(line).unwrap())).collect();
        assert_eq!(fast_states, vec![Signal::FastMode { enabled: false }; 5]);
        assert_eq!(status_fast_mode(&serde_json::json!({"fast_mode": true})), Some(Signal::FastMode { enabled: true }));
        assert_eq!(status_fast_mode(&old), None);
    }

    #[test]
    fn fast_mode_command_output_and_credit_warning_are_decoded_from_transcript() {
        let decode = |cmd: Option<(&str, &str)>, stdout: &str| {
            let mut out = Vec::new();
            command_result(cmd, stdout, &mut out);
            out.into_iter()
                .filter_map(|p| match p {
                    Payload::ProviderSettings { signal } => Some(signal),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(decode(Some(("fast", "on")), "Fast mode ON — responses will use extra usage."), [Signal::FastMode { enabled: true }]);
        assert_eq!(decode(Some(("fast", "off")), "Fast mode disabled."), [Signal::FastMode { enabled: false }]);
        assert_eq!(
            decode(Some(("fast", "on")), "Fast mode is off: your extra usage is out of credits."),
            [
                Signal::FastMode { enabled: false },
                Signal::Refused {
                    setting: Setting::FastMode,
                    value: None,
                    message: "Fast mode is off: your extra usage is out of credits.".into(),
                },
            ]
        );
    }

    /// Claude Code 2.1.295, started with `--permission-mode manual` and taken
    /// round its Shift+Tab cycle twice with a prompt after each press: the
    /// hook frames it sent, whole but for the paths.
    const MODE_FRAMES: &str = include_str!("fixtures/permission_mode_hooks.jsonl");

    fn a_hook_frame_names_the_permission_mode_in_force() {
        let read: Vec<(String, Option<String>)> = MODE_FRAMES
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .map(|frame| {
                let mode = hook_permissions(&frame["payload"]).map(|signal| match signal {
                    Signal::Permissions { stance: Stance::Mode { mode } } => mode,
                    other => panic!("{other:?}"),
                });
                (frame["event"].as_str().unwrap().to_string(), mode)
            })
            .collect();
        let prompt = |mode: &str| ("UserPromptSubmit".to_string(), Some(mode.to_string()));
        assert_eq!(
            read,
            [
                ("SessionStart".to_string(), None),
                prompt("acceptEdits"),
                prompt("plan"),
                prompt("auto"),
                // What the CLI takes as `manual` it reports as `default`.
                prompt("default"),
                prompt("acceptEdits"),
                prompt("plan"),
                prompt("auto"),
                ("SessionEnd".to_string(), None),
            ]
        );
    }

    fn a_frame_from_a_subagent_or_with_no_mode_says_nothing() {
        let tool = |extra: Value| {
            let mut frame = serde_json::json!({"hook_event_name": "PreToolUse", "tool_name": "Bash", "permission_mode": "bypassPermissions"});
            frame.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            hook_permissions(&frame)
        };
        assert!(tool(serde_json::json!({})).is_some());
        assert_eq!(tool(serde_json::json!({"agent_id": "a1b2", "agent_type": "Explore"})), None);
        assert_eq!(hook_permissions(&serde_json::json!({"hook_event_name": "Stop", "permission_mode": " "})), None);
        assert_eq!(hook_permissions(&serde_json::json!({"hook_event_name": "SessionStart"})), None);
    }

    /// #250. The CLI files a transcript under the folder the conversation
    /// began in and keeps writing there when it is resumed from another. A
    /// renamed workspace derives a folder the CLI never wrote to, the tab
    /// followed a file that did not exist, and nothing the transcript said —
    /// the reader's own prompts included — reached the chat.
    fn a_resumed_conversation_is_followed_where_the_cli_keeps_it() {
        let config = tempfile::tempdir().unwrap();
        let home = &config.path().join("projects");
        let (began, now) = ("/Users/dev/repo/.raccoon/worktrees/eager-moss-panda", "/Users/dev/repo/.raccoon/worktrees/cloud-vm");

        // Nothing written yet: a new conversation goes where the CLI will put it.
        let derived = transcript_in(home, now, "abc");
        assert_eq!(locate_in(home, now, "abc"), derived);

        let kept = transcript_in(home, began, "abc");
        std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
        std::fs::write(&kept, "{}\n").unwrap();
        std::fs::write(kept.with_file_name("other.jsonl"), "{}\n").unwrap();
        assert_eq!(locate_in(home, now, "abc"), kept, "the file that exists, not the one the folder's name derives");
        assert_eq!(locate_in(home, began, "abc"), kept);
        assert_eq!(locate_in(home, now, "missing"), transcript_in(home, now, "missing"));

        // Once the CLI does write under the new folder, that is the one.
        std::fs::create_dir_all(derived.parent().unwrap()).unwrap();
        std::fs::write(&derived, "{}\n").unwrap();
        assert_eq!(locate_in(home, now, "abc"), derived);

        // A link of the conversation's name is not the conversation.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&kept, kept.with_file_name("linked.jsonl")).unwrap();
            assert_eq!(locate_in(home, now, "linked"), transcript_in(home, now, "linked"));
        }

        // An id is a file name; it is never used to walk somewhere else.
        for id in ["../other", "a/b", "", ".."] {
            assert_eq!(locate_in(home, now, id), transcript_in(home, now, id));
        }
    }

    fn a_transcript_follows_its_conversation_to_an_unrelated_directory() {
        let config = tempfile::tempdir().unwrap();
        let home = &config.path().join("projects");
        let (scratch, project) = ("/Users/dev/.raccoon/quick/0198", "/Users/dev/code/api");
        // Nothing written yet: nothing to carry.
        assert!(!rehome_in(home, scratch, project, "abc", false).unwrap());

        let began = transcript_in(home, scratch, "abc");
        std::fs::create_dir_all(began.with_extension("")).unwrap();
        std::fs::write(&began, "{\"type\":\"user\"}\n").unwrap();
        std::fs::write(began.with_extension("").join("subagent.jsonl"), "{}\n").unwrap();

        // A fork leaves its parent where the parent is still used from.
        assert!(rehome_in(home, scratch, "/Users/dev/.raccoon/quick/0199", "abc", true).unwrap());
        assert!(began.exists());
        assert_eq!(std::fs::read_to_string(transcript_in(home, "/Users/dev/.raccoon/quick/0199", "abc")).unwrap(), "{\"type\":\"user\"}\n");
        std::fs::remove_file(transcript_in(home, "/Users/dev/.raccoon/quick/0199", "abc")).unwrap();

        // A move takes the file, and what the CLI kept beside it, along.
        assert!(rehome_in(home, scratch, project, "abc", false).unwrap());
        let moved = transcript_in(home, project, "abc");
        assert_eq!(std::fs::read_to_string(&moved).unwrap(), "{\"type\":\"user\"}\n");
        assert!(moved.with_extension("").join("subagent.jsonl").exists());
        assert!(!began.exists());
        assert_eq!(locate_in(home, project, "abc"), moved);

        // Already where it is wanted, or asked for under a name that is a path: nothing happens.
        assert!(!rehome_in(home, scratch, project, "abc", false).unwrap());
        assert!(!rehome_in(home, project, project, "abc", false).unwrap());
        assert!(!rehome_in(home, project, scratch, "../abc", false).unwrap());
        assert!(moved.exists());

        // What is already in the destination is never overwritten.
        std::fs::create_dir_all(began.parent().unwrap()).unwrap();
        std::fs::write(&began, "other\n").unwrap();
        assert!(!rehome_in(home, project, scratch, "abc", false).unwrap());
        assert_eq!(std::fs::read_to_string(&began).unwrap(), "other\n");
    }

    /// The CLI wraps a large paste in a tag of its own. The reader pasted
    /// the text, and a composer send of the same text has to match it.
    fn a_pasted_prompt_reads_without_the_cli_s_wrapper() {
        let user = |content: &str| format!(r#"{{"type":"user","uuid":"p1","cwd":"/tmp/x","message":{{"role":"user","content":"{content}"}}}}"#);
        let typed = |line: String| {
            let mut out = Vec::new();
            decode_line(&line, &HashSet::new(), &mut out);
            match out.as_slice() {
                [Payload::UserMessage { text, .. }] => text.clone(),
                other => panic!("{other:?}"),
            }
        };
        // The shape Claude Code 2.1.285 writes: the closing tag repeats the id.
        assert_eq!(typed(user(r#"<pasted_content id=\"6997\">\nYou are reviewing\na long paste\n</pasted_content id=\"6997\">"#)), "You are reviewing\na long paste");
        assert_eq!(typed(user(r#"see this:\n<pasted_content id=\"1\">\nfirst\n</pasted_content>\nand this:\n<pasted_content id=\"2\">\nsecond\n</pasted_content id=\"2\">\nthanks"#)), "see this:\nfirst\nand this:\nsecond\nthanks");
        // Prose about the tag, and a tag that never closes, are left alone.
        assert_eq!(typed(user("what is pasted_content for?")), "what is pasted_content for?");
        assert_eq!(typed(user(r#"a <pasted_content id=\"3 that never ends"#)), r#"a <pasted_content id="3 that never ends"#);
    }

    /// #524. `/compact` typed into Claude Code 2.1.304 in a real interactive
    /// session: a turn, the command, then `/exit`. Cut down to the records
    /// the decoder reads (the request dumps, attachments and other tools'
    /// hooks of the machine it ran on are left out) with the paths replaced.
    const MANUAL_COMPACT: &str = include_str!("fixtures/manual_compact.jsonl");

    fn prompts(payloads: &[Payload]) -> Vec<&str> {
        payloads.iter().filter_map(|p| match p { Payload::UserMessage { text, .. } => Some(text.as_str()), _ => None }).collect()
    }

    fn a_manual_compact_draws_the_compaction_and_its_summary_is_nobodys_prompt() {
        let mut s = Streamer::at(0, decode_line);
        let p = s.push(MANUAL_COMPACT.as_bytes());
        assert_eq!(kinds(&p), ["user", "tool", "usage", "result", "text", "usage", "user", "compacted", "summary", "user", "user"]);
        // 2.1.304 writes the command twice, as typed before the compaction
        // and as the command it ran after it, so a `/compact` typed once is
        // read as two prompts. That is the CLI's doing and not settled here;
        // what this asserts is that the summary between them is no prompt.
        assert_eq!(prompts(&p), ["Reply with exactly: pong", "/compact", "/compact", "/exit"]);
        assert!(matches!(&p[7], Payload::ContextCompacted { pre_tokens: Some(61848), post_tokens: Some(20261) }));
        assert!(matches!(&p[8], Payload::CompactionSummary { text } if text.starts_with("This session is being continued from a previous conversation") && text.contains("Reply with exactly: pong")));

        // The prompt opens a turn and `turn_duration` ends it; the commands
        // open theirs. The summary says nothing about any of them.
        let marks: Vec<TurnMark> = MANUAL_COMPACT.lines().filter_map(turn_mark).collect();
        assert_eq!(marks, [TurnMark::Opened, TurnMark::Ended, TurnMark::Opened, TurnMark::Opened, TurnMark::Opened]);
        let summary = MANUAL_COMPACT.lines().find(|line| line.contains(r#""isCompactSummary":true"#)).unwrap();
        assert_eq!(turn_mark(summary), None);
    }

    /// The shapes Claude Code 2.1.300 wrote when it compacted a session of
    /// this repository's while it sat idle (the session #524 was seen in),
    /// cut down to the keys the decoder reads and with the text replaced.
    /// The turn had ended an hour before; nothing was running.
    const IDLE_COMPACTION: &str = concat!(
        r#"{"type":"user","uuid":"p1","cwd":"/tmp/x","origin":{"kind":"human"},"promptSource":"typed","message":{"role":"user","content":"Open an issue for the banner"}}"#, "\n",
        r#"{"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"text","text":"Opened #523."}]}}"#, "\n",
        r#"{"type":"system","subtype":"stop_hook_summary","uuid":"h1","hookCount":1,"hookInfos":[],"level":"suggestion"}"#, "\n",
        r#"{"type":"system","subtype":"turn_duration","uuid":"d1","durationMs":41800,"isMeta":false}"#, "\n",
        r#"{"type":"last-prompt","lastPrompt":"Open an issue for the banner"}"#, "\n",
        r#"{"type":"system","subtype":"compact_boundary","uuid":"b1","content":"Conversation compacted","level":"info","isMeta":false,"compactMetadata":{"trigger":"auto","preTokens":219942,"postTokens":13790,"durationMs":50572},"version":"2.1.300"}"#, "\n",
        r#"{"type":"user","uuid":"s1","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request and Intent:\n   Open an issue for the false banner.\n\n6. All user messages:\n   - \"Open an issue for the banner\""},"version":"2.1.300"}"#, "\n",
        r#"{"type":"attachment","uuid":"x1","attachment":{"type":"hook_success","hookEvent":"SessionStart","content":""}}"#, "\n",
        r#"{"type":"system","subtype":"informational","uuid":"i1","content":"Compacted while idle, before the prompt cache expired","level":"info","isMeta":false}"#, "\n",
    );

    fn a_compaction_while_idle_opens_no_turn() {
        let mut s = Streamer::at(0, decode_line).marking(Some(decode_marked));
        let p = s.push(IDLE_COMPACTION.as_bytes());
        assert_eq!(kinds(&p), ["user", "text", "compacted", "summary"]);
        assert!(prompts(&p) == ["Open an issue for the banner"], "the summary is no prompt");
        assert!(matches!(&p[2], Payload::ContextCompacted { pre_tokens: Some(219942), post_tokens: Some(13790) }));
        assert!(matches!(&p[3], Payload::CompactionSummary { text } if text.contains("Open an issue for the false banner")));

        // The last word on the turn is that it ended; the compaction after
        // it opens nothing for the watcher to wait on (#523).
        assert_eq!(s.take_mark(), Some(TurnMark::Ended));
        let marks: Vec<TurnMark> = IDLE_COMPACTION.lines().filter_map(turn_mark).collect();
        assert_eq!(marks, [TurnMark::Opened, TurnMark::Ended]);

        // A tail that was already past the turn's end reads the compaction
        // and hands over no mark at all.
        let compaction = IDLE_COMPACTION.find(r#""subtype":"compact_boundary""#).map(|at| IDLE_COMPACTION[..at].rfind('\n').unwrap() + 1).unwrap();
        let mut later = Streamer::at(0, decode_line).marking(Some(decode_marked));
        assert_eq!(kinds(&later.push(&IDLE_COMPACTION.as_bytes()[compaction..])), ["compacted", "summary"]);
        assert_eq!(later.take_mark(), None);

        // The reader's next prompt is the next turn, as ever.
        let next = r#"{"type":"user","uuid":"p2","cwd":"/tmp/x","origin":{"kind":"human"},"message":{"role":"user","content":"How is it going?"}}"#;
        assert_eq!(turn_mark(next), Some(TurnMark::Opened));
    }

    /// The shapes 2.1.303 wrote when it compacted in the middle of a turn,
    /// between a tool's result and the model carrying on, cut down the same
    /// way.
    fn a_compaction_mid_turn_neither_opens_nor_ends_the_turn() {
        let records = [
            r#"{"type":"user","uuid":"p1","cwd":"/tmp/x","origin":{"kind":"human"},"message":{"role":"user","content":"Run the suite"}}"#,
            r#"{"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"cargo test"}}]}}"#,
            r#"{"type":"user","uuid":"r1","message":{"role":"user","content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"test result: ok"}]}}"#,
            r#"{"type":"system","subtype":"compact_boundary","uuid":"b1","content":"Conversation compacted","level":"info","isMeta":false,"compactMetadata":{"trigger":"auto","preTokens":967378,"postTokens":23550,"durationMs":61,"precomputed":true},"version":"2.1.303"}"#,
            r#"{"type":"user","uuid":"s1","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n1. Primary Request and Intent:\n   Run the suite."},"version":"2.1.303"}"#,
            r#"{"type":"assistant","uuid":"a2","message":{"role":"assistant","content":[{"type":"text","text":"The suite passes."}]}}"#,
        ];
        let mut out = Vec::new();
        let marks: Vec<TurnMark> = records.iter().filter_map(|line| decode_marked(line, &HashSet::new(), &mut out)).collect();
        assert_eq!(kinds(&out), ["user", "tool", "result", "compacted", "summary", "text"]);
        assert_eq!(marks, [TurnMark::Opened]);
    }

    fn what_the_cli_keeps_for_its_transcript_view_is_never_a_prompt() {
        for record in [
            // Kept for the CLI's own view with no summary flag: nothing to draw.
            r#"{"type":"user","uuid":"v1","isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"shown under ctrl+o"}}"#,
            // A summary with nothing in it.
            r#"{"type":"user","uuid":"v2","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"  "}}"#,
        ] {
            let mut out = Vec::new();
            assert_eq!(decode_marked(record, &HashSet::new(), &mut out), None, "{record}");
            assert!(out.is_empty(), "{record}");
        }
        // A summary written as parts reads as its text, and a fork's copy of
        // it is history like any other record.
        let parts = r#"{"type":"user","uuid":"v3","isCompactSummary":true,"message":{"role":"user","content":[{"type":"text","text":"This session is being continued"}]}}"#;
        let mut out = Vec::new();
        decode_line(parts, &HashSet::new(), &mut out);
        assert!(matches!(out.as_slice(), [Payload::CompactionSummary { text }] if text == "This session is being continued"));
        let mut out = Vec::new();
        decode_line(parts, &HashSet::from(["v3".to_string()]), &mut out);
        assert!(out.is_empty());
    }

    /// The CLI stamps a summary with the origin of the turn it was written
    /// in: 2.1.295 and 2.1.303 wrote `"turnOrigin":"human"` on two of the
    /// summaries on record. One written during a turn the CLI started itself
    /// (#540) is the compaction's all the same, and starts no turn.
    fn a_summary_starts_no_turn_whatever_turn_it_was_written_in() {
        for origin in ["human", "scheduled", "task_notification", "peer", "sdk"] {
            let record = format!(r#"{{"type":"user","uuid":"s-{origin}","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"turnOrigin":"{origin}","message":{{"role":"user","content":"This session is being continued from a previous conversation that ran out of context."}},"version":"2.1.303"}}"#);
            let mut out = Vec::new();
            assert_eq!(decode_marked(&record, &HashSet::new(), &mut out), None, "{origin}");
            assert_eq!(kinds(&out), ["summary"], "{origin}");
        }
    }

    fn the_projects_root_follows_claude_config_dir() {
        let home = Path::new("/Users/me");
        assert_eq!(projects_root_from(None, Some(home)), Some(PathBuf::from("/Users/me/.claude/projects")));
        assert_eq!(projects_root_from(Some(""), Some(home)), Some(PathBuf::from("/Users/me/.claude/projects")));
        assert_eq!(projects_root_from(Some("/opt/claude"), Some(home)), Some(PathBuf::from("/opt/claude/projects")));
        assert_eq!(projects_root_from(Some("/opt/claude"), None), Some(PathBuf::from("/opt/claude/projects")));
        assert_eq!(projects_root_from(None, None), None);
    }

    fn encodes_the_project_folder_like_the_cli() {
        let p = transcript_in(Path::new("/h/.claude/projects"), "/Users/dev/code/ai/raccoon-e2e/.raccoon/worktrees/sly-ochre-hare", "abc");
        assert_eq!(p, Path::new("/h/.claude/projects/-Users-dev-code-ai-raccoon-e2e--raccoon-worktrees-sly-ochre-hare/abc.jsonl"));
    }

    /// PRO-330: a read-only command TerminalX ran itself is recorded as its
    /// PermissionRequest hook's rejection, as Claude Code 2.1.322 writes it.
    /// The row shows the command's own output and status; the same text in
    /// any other result, which a command or model could print, stays as is.
    fn a_command_terminalx_ran_shows_its_own_result() {
        let report = "TerminalX approved this read-only command and ran it itself, without a shell. Exit status: 1.\nDirectory: /w\nThe CLI shows this as a blocked call because TerminalX answered in its place. The command did run, and this is its result: do not run it again.\n\nOutput:\ngrep: absent\n";
        let result = |is_error: bool, decision: serde_json::Value| {
            let record = serde_json::json!({
                "type": "user", "uuid": "r1", "sourceToolAssistantUUID": "a1",
                "message": {"role": "user", "content": [{"tool_use_id": "toolu_1", "type": "tool_result", "content": report, "is_error": is_error}]},
                "toolUseResult": format!("Error: {report}"),
                "permissionDecision": decision,
            });
            let mut out = Vec::new();
            decode_line(&record.to_string(), &HashSet::new(), &mut out);
            match out.as_slice() {
                [Payload::ToolCallCompleted { call_id, result }] if call_id == "toolu_1" => result.clone(),
                other => panic!("one result: {other:?}"),
            }
        };
        let hook = serde_json::json!({"decision": "reject", "source": "hook", "reasonType": "hook", "reasonCode": "hook:PermissionRequest"});
        let ran = result(true, hook.clone());
        assert_eq!((ran.text.as_str(), ran.is_error, ran.exit_code), ("grep: absent\n", true, Some(1)));
        for (is_error, decision) in [
            (false, hook),
            (true, serde_json::json!({"decision": "reject", "source": "user"})),
            (true, serde_json::json!({"decision": "accept", "source": "config", "reasonType": "classifier"})),
        ] {
            let kept = result(is_error, decision.clone());
            assert_eq!((kept.text.as_str(), kept.exit_code), (report, None), "{decision}");
        }
    }

    /// #775: the CLI records on a result how the call was let through. Its
    /// own safety check, approved through TerminalX's card (2.1.309 and
    /// 2.1.319 write it so), is said on the call's row; a call its mode let
    /// through says nothing.
    fn a_result_says_which_of_claudes_checks_held_the_call() {
        let result = |decision: serde_json::Value| {
            let record = serde_json::json!({
                "type": "user", "uuid": "r1", "sourceToolAssistantUUID": "a1",
                "message": {"role": "user", "content": [{"tool_use_id": "toolu_1", "type": "tool_result", "content": "2", "is_error": false}]},
                "toolUseResult": {"stdout": "2", "stderr": "", "interrupted": false},
                "permissionDecision": decision,
            });
            let mut out = Vec::new();
            decode_line(&record.to_string(), &HashSet::new(), &mut out);
            match out.as_slice() {
                [Payload::ToolCallCompleted { call_id, result }] if call_id == "toolu_1" => result.safety_check.clone(),
                other => panic!("one result: {other:?}"),
            }
        };
        let passed = serde_json::json!({"decision": "accept", "source": "hook", "reasonType": "hook", "reasonCode": "safetyCheck", "circuitBreaker": "dangerousRemoval"});
        assert_eq!(result(passed).as_deref(), Some("Approved past Claude's dangerous-removal check"));
        // As the issue's run recorded it: no decision word at all.
        assert_eq!(result(serde_json::json!({"circuitBreaker": "dangerousRemoval", "reasonCode": "safetyCheck"})).as_deref(), Some("Held by Claude's dangerous-removal check"));
        let stopped = serde_json::json!({"decision": "reject", "source": "config", "reasonType": "safetyCheck", "reasonCode": "subcommands:bashMiss:no-rule-match+safetyCheck", "circuitBreaker": "dangerousRemoval"});
        assert_eq!(result(stopped).as_deref(), Some("Stopped at Claude's dangerous-removal check"));
        assert_eq!(result(serde_json::json!({"decision": "reject", "source": "config", "reasonType": "safetyCheck"})).as_deref(), Some("Stopped at Claude's safety check"), "2.1.301 names no check");
        assert_eq!(result(serde_json::json!({"decision": "accept", "source": "config", "reasonType": "mode"})), None, "bypass let it through");
        assert_eq!(result(serde_json::json!({"decision": "accept", "source": "user_temporary"})), None, "the reader allowed it in a mode that asks");
        assert_eq!(result(serde_json::Value::Null), None, "an older CLI records nothing");
        assert_eq!(result(serde_json::json!({"decision": "accept", "circuitBreaker": "some_newer_guard"})).as_deref(), Some("Approved past Claude's some-newer-guard check"));
    }

    #[test]
    fn claude_transcript_batch_1() {
        a_folder_name_is_the_one_the_cli_gives_including_a_long_one();
        the_conversations_title_and_opening_prompt_are_read_from_its_file();
        streams_the_same_payloads_however_the_file_is_chunked();
        a_trailing_fragment_is_held_until_its_newline();
        decodes_prose_tools_and_occupancy();
        decodes_a_real_interactive_session_including_its_resume();
        marks_where_a_real_sessions_turns_open_and_end();
        a_forks_copy_of_the_parent_conversation_is_not_logged_again();
        a_prompt_typed_while_a_turn_was_running_is_a_prompt();
        what_was_queued_by_something_other_than_the_reader_is_not_a_prompt();
    }

    #[test]
    fn claude_transcript_batch_2() {
        a_shell_command_is_drawn_and_opens_no_turn();
        shell_records_agree_with_every_portable_case();
        a_prompt_shaped_like_a_shell_record_opens_a_turn();
        a_huge_shell_shaped_record_is_read_in_linear_time();
        a_scheduled_turn_opens_and_closes_one_turn_with_no_message();
        a_background_task_reporting_in_opens_a_turn_and_is_not_a_message();
        a_report_written_for_the_record_only_is_a_line_and_opens_no_turn();
        every_turn_the_cli_starts_itself_opens_one_and_the_reader_s_prompts_are_still_theirs();
        initiating_text_parts_survive_without_becoming_a_reader_message();
        a_prompt_hook_says_whose_prompt_it_is();
    }

    #[test]
    fn claude_transcript_batch_3() {
        a_slash_command_reads_as_typed_and_its_output_is_not_a_prompt();
        what_model_and_effort_commands_printed_says_what_became_of_them();
        a_command_result_is_read_for_what_it_says_and_no_more();
        a_status_line_frame_names_the_model_and_effort_in_force();
        a_hook_frame_names_the_permission_mode_in_force();
        a_frame_from_a_subagent_or_with_no_mode_says_nothing();
        a_resumed_conversation_is_followed_where_the_cli_keeps_it();
        a_transcript_follows_its_conversation_to_an_unrelated_directory();
        a_pasted_prompt_reads_without_the_cli_s_wrapper();
        a_manual_compact_draws_the_compaction_and_its_summary_is_nobodys_prompt();
    }

    #[test]
    fn claude_transcript_batch_4() {
        a_compaction_while_idle_opens_no_turn();
        a_compaction_mid_turn_neither_opens_nor_ends_the_turn();
        what_the_cli_keeps_for_its_transcript_view_is_never_a_prompt();
        a_summary_starts_no_turn_whatever_turn_it_was_written_in();
        the_projects_root_follows_claude_config_dir();
        encodes_the_project_folder_like_the_cli();
        a_command_terminalx_ran_shows_its_own_result();
        a_result_says_which_of_claudes_checks_held_the_call();
        the_line_that_fills_a_cut_off_turn_is_nobodys_answer();
    }
}
