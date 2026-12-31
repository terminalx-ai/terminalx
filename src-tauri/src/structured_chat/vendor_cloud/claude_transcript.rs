//! Parser for Claude Cloud session transcripts returned by Claude Code's
//! built-in `mcp__claude-code-remote__list_events` tool.
//!
//! All session content is indented by two spaces, so remote text cannot spoof
//! a top-level header or footer. Unknown first-column lines return `None`
//! rather than guessing whether a running turn has finished.

use serde_json::{json, Value};

const PREAMBLE: &str = "The transcript below is verbatim content from another session";
const STOPPED_MARKER: &str = "[the turn was stopped or failed]";
const NO_MESSAGES_MARKER: &str = "[no messages on this page]";

/// One parsed row from a Claude Cloud transcript page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaudeCloudRow {
    Person { text: String, cut: bool },
    Claude { text: String, cut: bool },
    Call { tool: String, text: String },
    Ended,
    Stopped,
    Other,
}

/// First and last event IDs bounding a non-empty transcript page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageIds {
    pub first: String,
    pub last: String,
}

/// One parsed page of Claude Cloud session events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeCloudPage {
    pub rows: Vec<ClaudeCloudRow>,
    /// True when additional pages exist in the requested direction.
    pub more: bool,
    /// `None` when the page contained no messages.
    pub ids: Option<PageIds>,
}

/// Validate a Claude Cloud session identifier (`session_<alnum>`).
pub fn is_claude_cloud_session_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("session_") else {
        return false;
    };
    (8..=100).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Whether `text` is just a Claude Cloud session ID or URL.
///
/// Passing a bare session link to `claude --cloud=<text>` attaches to that
/// session rather than starting a new one, so new-session starts refuse it.
pub fn names_claude_cloud_session(text: &str) -> bool {
    let trimmed = text.trim();
    let without_prefix = trimmed
        .strip_prefix("https://claude.ai/code/")
        .unwrap_or(trimmed);
    let id_part = without_prefix
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    if !is_claude_cloud_session_id(id_part) {
        return false;
    }
    let rest = &without_prefix[id_part.len()..];
    !rest.chars().any(char::is_whitespace)
}

/// Canonical browser URL for a Claude Cloud session.
pub fn claude_cloud_session_url(session_id: &str) -> String {
    format!("https://claude.ai/code/{session_id}")
}

/// Extract a `session_...` identifier from Claude Code's `View: https://claude.ai/code/...` line.
pub fn extract_session_id_from_screen(plain_text: &str) -> Option<String> {
    const PREFIX: &str = "https://claude.ai/code/";
    let mut search = plain_text;
    while let Some(pos) = search.find(PREFIX) {
        let before = &search[..pos];
        let after = &search[pos + PREFIX.len()..];
        let preceded_by_view = before
            .trim_end()
            .ends_with("View:");
        if preceded_by_view {
            let candidate: String = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if is_claude_cloud_session_id(&candidate) {
                return Some(candidate);
            }
        }
        search = after;
    }
    None
}

/// Parse a footer line: `[no more pages · first <id> · last <id>]` or `[more pages · first <id> · last <id>]`.
fn parse_footer(line: &str) -> Option<(bool, PageIds)> {
    let inner = line.strip_prefix('[')?.strip_suffix(']')?;
    let (more, rest) = if let Some(r) = inner.strip_prefix("no more pages · first ") {
        (false, r)
    } else {
        let r = inner.strip_prefix("more pages · first ")?;
        (true, r)
    };
    let (first, last) = rest.split_once(" · last ")?;
    if !is_valid_event_id(first) || !is_valid_event_id(last) {
        return None;
    }
    Some((
        more,
        PageIds {
            first: first.to_string(),
            last: last.to_string(),
        },
    ))
}

fn is_valid_event_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Parse a row header line: `[<label> YYYY-MM-DD HH:MM UTC]` or `[<label> YYYY-MM-DD HH:MM UTC, start only]`.
fn parse_header(line: &str) -> Option<(String, bool)> {
    let inner = line.strip_prefix('[')?.strip_suffix(']')?;
    let (base, cut) = if let Some(b) = inner.strip_suffix(", start only") {
        (b, true)
    } else {
        (inner, false)
    };
    // Must end with " YYYY-MM-DD HH:MM UTC" (21 bytes).
    if base.len() < 22 {
        return None;
    }
    let split_at = base.len() - 21;
    if !base.is_char_boundary(split_at) {
        return None;
    }
    let (label, stamp) = base.split_at(split_at);
    if label.is_empty() || !is_utc_stamp(stamp) {
        return None;
    }
    Some((label.to_string(), cut))
}

fn is_utc_stamp(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 21 {
        return false;
    }
    b[0] == b' '
        && b[1..5].iter().all(u8::is_ascii_digit)
        && b[5] == b'-'
        && b[6..8].iter().all(u8::is_ascii_digit)
        && b[8] == b'-'
        && b[9..11].iter().all(u8::is_ascii_digit)
        && b[11] == b' '
        && b[12..14].iter().all(u8::is_ascii_digit)
        && b[14] == b':'
        && b[15..17].iter().all(u8::is_ascii_digit)
        && &b[17..21] == b" UTC"
}

struct OpenRow {
    label: String,
    cut: bool,
    body: Vec<String>,
}

fn close_row(row: OpenRow) -> ClaudeCloudRow {
    let text = row.body.join("\n").trim().to_string();
    if row.label == STOPPED_MARKER {
        return ClaudeCloudRow::Stopped;
    }
    if row.label == "turn ended" {
        return if text == STOPPED_MARKER {
            ClaudeCloudRow::Stopped
        } else {
            ClaudeCloudRow::Ended
        };
    }
    if let Some(tool) = row.label.strip_prefix("Claude calls ") {
        if !tool.is_empty() && !tool.starts_with(char::is_whitespace) {
            return ClaudeCloudRow::Call {
                tool: tool.to_string(),
                text,
            };
        }
    }
    if row.label == "Claude" {
        return ClaudeCloudRow::Claude { text, cut: row.cut };
    }
    if row.label.ends_with("message to Claude") {
        return ClaudeCloudRow::Person { text, cut: row.cut };
    }
    ClaudeCloudRow::Other
}

/// Parse one transcript page returned by `mcp__claude-code-remote__list_events`.
pub fn parse_claude_cloud_page(text: &str) -> Option<ClaudeCloudPage> {
    let trimmed = text.trim_end_matches(['\r', '\n', ' ', '\t']);
    let mut lines: Vec<&str> = trimmed.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    if lines.is_empty() || !lines.remove(0).starts_with(PREAMBLE) {
        return None;
    }
    let bottom = lines.pop().unwrap_or("");
    if bottom == NO_MESSAGES_MARKER && lines.is_empty() {
        return Some(ClaudeCloudPage {
            rows: Vec::new(),
            more: false,
            ids: None,
        });
    }
    let (more, ids) = parse_footer(bottom)?;
    let mut open: Vec<OpenRow> = Vec::new();
    for line in lines {
        if line.is_empty() {
            if let Some(last) = open.last_mut() {
                last.body.push(String::new());
            }
            continue;
        }
        if let Some(indented) = line.strip_prefix("  ") {
            if let Some(last) = open.last_mut() {
                last.body.push(indented.to_string());
            }
            continue;
        }
        if line == NO_MESSAGES_MARKER {
            continue;
        }
        if line == STOPPED_MARKER {
            open.push(OpenRow {
                label: STOPPED_MARKER.to_string(),
                cut: false,
                body: Vec::new(),
            });
            continue;
        }
        let (label, cut) = parse_header(line)?;
        if label.starts_with("turn ") && label != "turn ended" {
            return None;
        }
        open.push(OpenRow {
            label,
            cut,
            body: Vec::new(),
        });
    }
    Some(ClaudeCloudPage {
        rows: open.into_iter().map(close_row).collect(),
        more,
        ids: Some(ids),
    })
}

/// Parse JSON tool call input, falling back to an empty object when a page
/// truncated the call body.
pub fn parse_tool_input(text: &str) -> Value {
    serde_json::from_str::<Value>(text)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

/// Extract a user-facing question when Claude invoked `AskUserQuestion` or
/// `ExitPlanMode` and is waiting for an answer on `claude.ai/code`.
pub fn claude_cloud_question(row: &ClaudeCloudRow) -> Option<String> {
    let ClaudeCloudRow::Call { tool, text } = row else {
        return None;
    };
    if tool != "AskUserQuestion" && tool != "ExitPlanMode" {
        return None;
    }
    let input = parse_tool_input(text);
    let questions: Vec<&str> = input
        .get("questions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("question").and_then(Value::as_str))
        .collect();
    if !questions.is_empty() {
        return Some(questions.join("\n"));
    }
    if let Some(plan) = input.get("plan").and_then(Value::as_str) {
        return Some(plan.to_string());
    }
    Some(String::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_validation_and_screen_extraction_handle_valid_and_invalid_inputs() {
        assert!(is_claude_cloud_session_id("session_AbC1234567"));
        assert!(!is_claude_cloud_session_id("session_short"));
        assert!(!is_claude_cloud_session_id("other_AbC1234567"));

        assert!(names_claude_cloud_session(
            "https://claude.ai/code/session_AbC1234567?utm_source=cli"
        ));
        assert!(names_claude_cloud_session("session_AbC1234567"));
        assert!(!names_claude_cloud_session(
            "Check https://claude.ai/code/session_AbC1234567 please"
        ));

        let screen = "Starting cloud session...\nView: https://claude.ai/code/session_XyZ987654321?foo=bar\n";
        assert_eq!(
            extract_session_id_from_screen(screen).as_deref(),
            Some("session_XyZ987654321")
        );
    }

    #[test]
    fn transcript_parser_reads_messages_tool_calls_and_turn_end() {
        let sample = "\
The transcript below is verbatim content from another session.
[User message to Claude 2026-12-28 10:00 UTC]
  Fix the login redirect

[Claude calls Read 2026-12-28 10:01 UTC]
  {\"file_path\":\"src/auth.rs\"}

[Claude 2026-12-28 10:02 UTC]
  Updated the redirect handler.

[turn ended 2026-12-28 10:02 UTC]
[no more pages · first evt_1 · last evt_4]
";
        let page = parse_claude_cloud_page(sample).unwrap();
        assert!(!page.more);
        assert_eq!(
            page.ids,
            Some(PageIds {
                first: "evt_1".to_string(),
                last: "evt_4".to_string(),
            })
        );
        assert_eq!(page.rows.len(), 4);
        assert_eq!(
            page.rows[0],
            ClaudeCloudRow::Person {
                text: "Fix the login redirect".to_string(),
                cut: false,
            }
        );
        assert_eq!(
            page.rows[1],
            ClaudeCloudRow::Call {
                tool: "Read".to_string(),
                text: "{\"file_path\":\"src/auth.rs\"}".to_string(),
            }
        );
        assert_eq!(
            page.rows[2],
            ClaudeCloudRow::Claude {
                text: "Updated the redirect handler.".to_string(),
                cut: false,
            }
        );
        assert_eq!(page.rows[3], ClaudeCloudRow::Ended);
    }

    #[test]
    fn transcript_parser_rejects_unknown_top_level_lines_and_extracts_questions() {
        let bad = "The transcript below is verbatim content from another session.\nUnexpected line\n[no more pages · first e1 · last e2]";
        assert!(parse_claude_cloud_page(bad).is_none());

        let q_row = ClaudeCloudRow::Call {
            tool: "AskUserQuestion".to_string(),
            text: r#"{"questions":[{"question":"Which branch should I push to?"}]}"#.to_string(),
        };
        assert_eq!(
            claude_cloud_question(&q_row).as_deref(),
            Some("Which branch should I push to?")
        );
    }
}
