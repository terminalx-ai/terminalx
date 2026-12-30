//! Built-in Google Workspace stdio MCP server (`raccoon mcp-google`) and
//! managed `SKILL.md` / agent MCP config synchronizer for Claude Code & Codex.
//!
//! Exposes 16 Google Workspace tools over newline-delimited JSON-RPC 2.0 on
//! stdin/stdout. Access tokens are read and refreshed directly inside Rust from
//! the OS Keychain (`crate::google_plugin_oauth`) and are never passed into
//! prompts or written to disk.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde_json::{json, Map, Value};

use crate::agent_configs::{claude_json_to_edit, codex_servers_to_edit, edit_codex_servers, kept_own_server, write_back, Homes, Managed};
use crate::google_plugin_oauth;

pub const GOOGLE_MCP_SERVER_NAME: &str = "google-workspace";
const MANAGED_SKILL_MARKER: &str = "<!-- managed-by: terminalx-google-workspace -->";
const BODY_LIMIT: u64 = 2 * 1024 * 1024;

#[cfg(feature = "desktop")]
type CmdResult<T> = std::result::Result<T, String>;

struct GoogleSkillSpec {
    plugin_name: &'static str,
    slug: &'static str,
    title: &'static str,
    description: &'static str,
    tools: &'static [&'static str],
    guidance: &'static str,
}

const GOOGLE_WORKSPACE_SKILLS: &[GoogleSkillSpec] = &[
    GoogleSkillSpec {
        plugin_name: "google-docs",
        slug: "gdocs",
        title: "Google Docs",
        description: "Read, create, and append content to Google Docs via the TerminalX google-workspace MCP server.",
        tools: &["google_list_accounts", "gdocs_get", "gdocs_create", "gdocs_append"],
        guidance: "Use `gdocs_get` with a document URL or ID to read text, `gdocs_create` to draft a new document, and `gdocs_append` to append content. Pass optional `account` (email or label) if the user has multiple Google accounts connected.",
    },
    GoogleSkillSpec {
        plugin_name: "google-sheets",
        slug: "gsheets",
        title: "Google Sheets",
        description: "Read, write, and create Google Sheets spreadsheets via the TerminalX google-workspace MCP server.",
        tools: &["google_list_accounts", "gsheets_read", "gsheets_write", "gsheets_create"],
        guidance: "Use `gsheets_read` with a spreadsheet URL/ID and A1 range (e.g. `Sheet1!A1:Z50`), `gsheets_write` to write a 2D array of values, and `gsheets_create` to create a new spreadsheet.",
    },
    GoogleSkillSpec {
        plugin_name: "google-slides",
        slug: "gslides",
        title: "Google Slides",
        description: "Read and create Google Slides presentations via the TerminalX google-workspace MCP server.",
        tools: &["google_list_accounts", "gslides_get", "gslides_create"],
        guidance: "Use `gslides_get` with a presentation URL or ID to inspect slide text, and `gslides_create` to create a new deck.",
    },
    GoogleSkillSpec {
        plugin_name: "google-drive",
        slug: "gdrive",
        title: "Google Drive",
        description: "Search and inspect Google Drive files and folders via the TerminalX google-workspace MCP server.",
        tools: &["google_list_accounts", "gdrive_search", "gdrive_get_file"],
        guidance: "Use `gdrive_search` with a keyword or Drive query (`q`) to locate files, and `gdrive_get_file` with a file ID or URL to inspect metadata and web links.",
    },
    GoogleSkillSpec {
        plugin_name: "google-calendar",
        slug: "gcalendar",
        title: "Google Calendar",
        description: "List upcoming events and schedule meetings in Google Calendar via the TerminalX google-workspace MCP server.",
        tools: &["google_list_accounts", "gcalendar_list_events", "gcalendar_create_event"],
        guidance: "Use `gcalendar_list_events` with ISO-8601 `timeMin`/`timeMax` timestamps to check schedule availability, and `gcalendar_create_event` to schedule events.",
    },
    GoogleSkillSpec {
        plugin_name: "gmail",
        slug: "gmail",
        title: "Gmail",
        description: "Search messages, read threads, and draft emails in Gmail via the TerminalX google-workspace MCP server.",
        tools: &["google_list_accounts", "gmail_search", "gmail_get_message", "gmail_create_draft"],
        guidance: "Use `gmail_search` with standard Gmail search syntax (`from:`, `is:unread`, `subject:`), `gmail_get_message` to read full body text, and `gmail_create_draft` to compose drafts.",
    },
];

fn encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Extract a Google Docs / Sheets / Slides / Drive resource ID from either a full URL or a bare ID.
pub fn extract_google_id(input: &str) -> String {
    let trimmed = input.trim();
    if let Ok(url) = url::Url::parse(trimmed) {
        let segments: Vec<&str> = url.path_segments().map(|s| s.collect()).unwrap_or_default();
        for (idx, seg) in segments.iter().enumerate() {
            if *seg == "d" || *seg == "folders" {
                if let Some(id) = segments.get(idx + 1) {
                    if !id.is_empty() && *id != "u" {
                        return (*id).to_string();
                    }
                }
            }
        }
        for (key, value) in url.query_pairs() {
            if key == "id" && !value.is_empty() {
                return value.into_owned();
            }
        }
    }
    trimmed.to_string()
}

fn extract_docs_plain_text(doc: &Value) -> String {
    let mut out = String::new();
    let Some(content) = doc
        .get("body")
        .and_then(|b| b.get("content"))
        .and_then(Value::as_array)
    else {
        return out;
    };
    fn collect_elements(elements: &[Value], out: &mut String) {
        for item in elements {
            if let Some(para) = item.get("paragraph") {
                if let Some(runs) = para.get("elements").and_then(Value::as_array) {
                    for run in runs {
                        if let Some(text) = run
                            .get("textRun")
                            .and_then(|t| t.get("content"))
                            .and_then(Value::as_str)
                        {
                            out.push_str(text);
                        }
                    }
                }
            } else if let Some(table) = item.get("table") {
                if let Some(rows) = table.get("tableRows").and_then(Value::as_array) {
                    for row in rows {
                        if let Some(cells) = row.get("tableCells").and_then(Value::as_array) {
                            for cell in cells {
                                if let Some(cell_content) = cell.get("content").and_then(Value::as_array) {
                                    collect_elements(cell_content, out);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    collect_elements(content, &mut out);
    out
}

fn extract_slides_summary(deck: &Value) -> Value {
    let title = deck.get("title").and_then(Value::as_str).unwrap_or("");
    let slides_out: Vec<Value> = deck
        .get("slides")
        .and_then(Value::as_array)
        .map(|slides| {
            slides
                .iter()
                .enumerate()
                .map(|(idx, slide)| {
                    let mut texts = Vec::new();
                    if let Some(elements) = slide.get("pageElements").and_then(Value::as_array) {
                        for el in elements {
                            if let Some(text_els) = el
                                .pointer("/shape/text/textElements")
                                .and_then(Value::as_array)
                            {
                                let mut chunk = String::new();
                                for te in text_els {
                                    if let Some(s) = te.pointer("/textRun/content").and_then(Value::as_str) {
                                        chunk.push_str(s);
                                    }
                                }
                                let trimmed = chunk.trim();
                                if !trimmed.is_empty() {
                                    texts.push(trimmed.to_string());
                                }
                            }
                        }
                    }
                    json!({
                        "slideNumber": idx + 1,
                        "objectId": slide.get("objectId").and_then(Value::as_str).unwrap_or(""),
                        "text": texts.join("\n"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "presentationId": deck.get("presentationId").and_then(Value::as_str).unwrap_or(""),
        "title": title,
        "slideCount": slides_out.len(),
        "slides": slides_out,
    })
}

fn decode_gmail_body(payload: &Value) -> String {
    if let Some(data) = payload.pointer("/body/data").and_then(Value::as_str) {
        if !data.is_empty() {
            if let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(data) {
                return String::from_utf8_lossy(&bytes).into_owned();
            }
            if let Ok(bytes) = base64::engine::general_purpose::URL_SAFE.decode(data) {
                return String::from_utf8_lossy(&bytes).into_owned();
            }
        }
    }
    if let Some(parts) = payload.get("parts").and_then(Value::as_array) {
        for mime in ["text/plain", "text/html"] {
            for part in parts {
                if part.get("mimeType").and_then(Value::as_str) == Some(mime) {
                    let decoded = decode_gmail_body(part);
                    if !decoded.trim().is_empty() {
                        return decoded;
                    }
                }
            }
        }
        for part in parts {
            let decoded = decode_gmail_body(part);
            if !decoded.trim().is_empty() {
                return decoded;
            }
        }
    }
    String::new()
}

fn gmail_header(payload: &Value, name: &str) -> String {
    payload
        .get("headers")
        .and_then(Value::as_array)
        .and_then(|headers| {
            headers.iter().find_map(|h| {
                let key = h.get("name").and_then(Value::as_str)?;
                if key.eq_ignore_ascii_case(name) {
                    h.get("value").and_then(Value::as_str).map(str::to_string)
                } else {
                    None
                }
            })
        })
        .unwrap_or_default()
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(20))
        .timeout_write(Duration::from_secs(20))
        .build()
}

fn google_api_json(
    method: &str,
    url: &str,
    access_token: &str,
    body: Option<&Value>,
) -> Result<Value> {
    let agent = http_agent();
    let req = agent
        .request(method, url)
        .set("Authorization", &format!("Bearer {access_token}"))
        .set("Accept", "application/json");
    let answer = match body {
        Some(payload) => req
            .set("Content-Type", "application/json")
            .send_string(&serde_json::to_string(payload)?),
        None => req.call(),
    };
    let (status, bytes) = match answer {
        Ok(resp) => {
            let status = resp.status();
            let mut buf = Vec::new();
            let _ = resp.into_reader().take(BODY_LIMIT).read_to_end(&mut buf);
            (status, buf)
        }
        Err(ureq::Error::Status(status, resp)) => {
            let mut buf = Vec::new();
            let _ = resp.into_reader().take(BODY_LIMIT).read_to_end(&mut buf);
            (status, buf)
        }
        Err(ureq::Error::Transport(err)) => {
            bail!("Google API request failed: {}", err.kind())
        }
    };
    if !(200..300).contains(&status) {
        let message = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| format!("HTTP {status}"));
        bail!("Google API error ({status}): {message}");
    }
    if bytes.is_empty() {
        return Ok(json!({ "ok": true }));
    }
    serde_json::from_slice(&bytes).context("Failed to parse Google API JSON response.")
}

fn account_prop() -> Value {
    json!({
        "type": "string",
        "description": "Optional connected Google account email or label (defaults to the first connected account)."
    })
}

/// All 16 Google Workspace MCP tool definitions returned by `tools/list`.
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "google_list_accounts",
            "description": "List connected Google accounts (emails, labels, and granted scopes) available to Google Workspace tools.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "gdocs_get",
            "description": "Read a Google Doc by document ID or docs.google.com URL and return its title and plain text.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "documentId": { "type": "string", "description": "Google Doc ID or full docs.google.com URL." },
                    "account": account_prop()
                },
                "required": ["documentId"]
            }
        }),
        json!({
            "name": "gdocs_create",
            "description": "Create a new Google Doc with a title and optional initial body text.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Title of the new Google Doc." },
                    "content": { "type": "string", "description": "Optional initial body text." },
                    "account": account_prop()
                },
                "required": ["title"]
            }
        }),
        json!({
            "name": "gdocs_append",
            "description": "Append text to the end of an existing Google Doc.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "documentId": { "type": "string", "description": "Google Doc ID or full docs.google.com URL." },
                    "text": { "type": "string", "description": "Text to append to the document." },
                    "account": account_prop()
                },
                "required": ["documentId", "text"]
            }
        }),
        json!({
            "name": "gsheets_read",
            "description": "Read cell values from a Google Sheets spreadsheet by ID/URL and A1 range.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "spreadsheetId": { "type": "string", "description": "Spreadsheet ID or full docs.google.com/spreadsheets URL." },
                    "range": { "type": "string", "description": "A1 notation range, e.g. 'Sheet1!A1:Z50'." },
                    "account": account_prop()
                },
                "required": ["spreadsheetId", "range"]
            }
        }),
        json!({
            "name": "gsheets_write",
            "description": "Write a 2D array of cell values to a Google Sheets range using USER_ENTERED input parsing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "spreadsheetId": { "type": "string", "description": "Spreadsheet ID or URL." },
                    "range": { "type": "string", "description": "Target A1 range, e.g. 'Sheet1!A1:C3'." },
                    "values": {
                        "type": "array",
                        "items": { "type": "array", "items": {} },
                        "description": "Rows of cell values to write."
                    },
                    "account": account_prop()
                },
                "required": ["spreadsheetId", "range", "values"]
            }
        }),
        json!({
            "name": "gsheets_create",
            "description": "Create a new Google Sheets spreadsheet.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Title of the new spreadsheet." },
                    "account": account_prop()
                },
                "required": ["title"]
            }
        }),
        json!({
            "name": "gslides_get",
            "description": "Read a Google Slides presentation by ID or URL and extract slide text.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "presentationId": { "type": "string", "description": "Presentation ID or full docs.google.com/presentation URL." },
                    "account": account_prop()
                },
                "required": ["presentationId"]
            }
        }),
        json!({
            "name": "gslides_create",
            "description": "Create a new Google Slides presentation with a title.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Title of the new presentation." },
                    "account": account_prop()
                },
                "required": ["title"]
            }
        }),
        json!({
            "name": "gdrive_search",
            "description": "Search files and folders in Google Drive.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search term (matches file name) or raw Drive `q` expression when `rawQuery` is true." },
                    "rawQuery": { "type": "boolean", "description": "Treat `query` as a raw Google Drive v3 `q` filter expression." },
                    "pageSize": { "type": "integer", "description": "Maximum number of files to return (1-50, default 15)." },
                    "account": account_prop()
                }
            }
        }),
        json!({
            "name": "gdrive_get_file",
            "description": "Get metadata and web link for a Google Drive file or folder by ID or URL.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fileId": { "type": "string", "description": "Google Drive file ID or URL." },
                    "account": account_prop()
                },
                "required": ["fileId"]
            }
        }),
        json!({
            "name": "gcalendar_list_events",
            "description": "List events from Google Calendar.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "calendarId": { "type": "string", "description": "Calendar ID (default 'primary')." },
                    "timeMin": { "type": "string", "description": "Lower bound RFC3339 timestamp (e.g. '2026-12-10T00:00:00Z')." },
                    "timeMax": { "type": "string", "description": "Upper bound RFC3339 timestamp." },
                    "maxResults": { "type": "integer", "description": "Max events to return (default 15)." },
                    "account": account_prop()
                }
            }
        }),
        json!({
            "name": "gcalendar_create_event",
            "description": "Create a new Google Calendar event.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "calendarId": { "type": "string", "description": "Calendar ID (default 'primary')." },
                    "summary": { "type": "string", "description": "Event title." },
                    "start": { "type": "string", "description": "Start RFC3339 dateTime (e.g. '2026-12-11T10:00:00Z')." },
                    "end": { "type": "string", "description": "End RFC3339 dateTime (e.g. '2026-12-11T10:30:00Z')." },
                    "description": { "type": "string", "description": "Optional event description/agenda." },
                    "attendees": { "type": "array", "items": { "type": "string" }, "description": "Optional attendee email addresses." },
                    "account": account_prop()
                },
                "required": ["summary", "start", "end"]
            }
        }),
        json!({
            "name": "gmail_search",
            "description": "Search Gmail messages using Gmail search syntax and return subjects, senders, dates, and snippets.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Gmail search query (e.g. 'is:unread', 'from:alice@example.com')." },
                    "maxResults": { "type": "integer", "description": "Max messages to return (1-25, default 10)." },
                    "account": account_prop()
                }
            }
        }),
        json!({
            "name": "gmail_get_message",
            "description": "Read a Gmail message's headers and decoded plain-text body by message ID.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "messageId": { "type": "string", "description": "Gmail message ID." },
                    "account": account_prop()
                },
                "required": ["messageId"]
            }
        }),
        json!({
            "name": "gmail_create_draft",
            "description": "Create a Gmail draft message.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Recipient email address(es)." },
                    "subject": { "type": "string", "description": "Email subject line." },
                    "body": { "type": "string", "description": "Plain-text email body." },
                    "cc": { "type": "string", "description": "Optional CC recipient(s)." },
                    "account": account_prop()
                },
                "required": ["to", "subject", "body"]
            }
        }),
    ]
}

fn required_str<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Missing required argument '{key}'."))
}

fn optional_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn execute_tool(name: &str, args: &Value) -> Result<Value> {
    if name == "google_list_accounts" {
        let accounts = google_plugin_oauth::list_account_views()?;
        return Ok(json!({ "accounts": accounts }));
    }

    let account_hint = optional_str(args, "account");
    let (email, token) = google_plugin_oauth::get_valid_access_token(account_hint)?;

    match name {
        "gdocs_get" => {
            let id = extract_google_id(required_str(args, "documentId")?);
            let url = format!("https://docs.googleapis.com/v1/documents/{}", encode_segment(&id));
            let doc = google_api_json("GET", &url, &token, None)?;
            Ok(json!({
                "account": email,
                "documentId": doc.get("documentId").and_then(Value::as_str).unwrap_or(&id),
                "title": doc.get("title").and_then(Value::as_str).unwrap_or(""),
                "text": extract_docs_plain_text(&doc),
            }))
        }
        "gdocs_create" => {
            let title = required_str(args, "title")?;
            let created = google_api_json(
                "POST",
                "https://docs.googleapis.com/v1/documents",
                &token,
                Some(&json!({ "title": title })),
            )?;
            let doc_id = created
                .get("documentId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(content) = optional_str(args, "content") {
                if !doc_id.is_empty() {
                    let batch_url = format!(
                        "https://docs.googleapis.com/v1/documents/{}:batchUpdate",
                        encode_segment(&doc_id)
                    );
                    let _ = google_api_json(
                        "POST",
                        &batch_url,
                        &token,
                        Some(&json!({
                            "requests": [{
                                "insertText": {
                                    "location": { "index": 1 },
                                    "text": content,
                                }
                            }]
                        })),
                    )?;
                }
            }
            Ok(json!({
                "account": email,
                "documentId": doc_id,
                "title": title,
                "url": format!("https://docs.google.com/document/d/{doc_id}/edit"),
            }))
        }
        "gdocs_append" => {
            let id = extract_google_id(required_str(args, "documentId")?);
            let text = required_str(args, "text")?;
            let batch_url = format!(
                "https://docs.googleapis.com/v1/documents/{}:batchUpdate",
                encode_segment(&id)
            );
            google_api_json(
                "POST",
                &batch_url,
                &token,
                Some(&json!({
                    "requests": [{
                        "insertText": {
                            "endOfSegmentLocation": { "segmentId": "" },
                            "text": text,
                        }
                    }]
                })),
            )?;
            Ok(json!({ "account": email, "documentId": id, "appended": true }))
        }
        "gsheets_read" => {
            let id = extract_google_id(required_str(args, "spreadsheetId")?);
            let range = required_str(args, "range")?;
            let url = format!(
                "https://sheets.googleapis.com/v4/spreadsheets/{}/values/{}",
                encode_segment(&id),
                encode_segment(range)
            );
            let mut data = google_api_json("GET", &url, &token, None)?;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("account".into(), json!(email));
            }
            Ok(data)
        }
        "gsheets_write" => {
            let id = extract_google_id(required_str(args, "spreadsheetId")?);
            let range = required_str(args, "range")?;
            let values = args
                .get("values")
                .and_then(Value::as_array)
                .ok_or_else(|| anyhow!("Missing required array argument 'values'."))?;
            let url = format!(
                "https://sheets.googleapis.com/v4/spreadsheets/{}/values/{}?valueInputOption=USER_ENTERED",
                encode_segment(&id),
                encode_segment(range)
            );
            let mut data = google_api_json(
                "PUT",
                &url,
                &token,
                Some(&json!({ "range": range, "majorDimension": "ROWS", "values": values })),
            )?;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("account".into(), json!(email));
            }
            Ok(data)
        }
        "gsheets_create" => {
            let title = required_str(args, "title")?;
            let created = google_api_json(
                "POST",
                "https://sheets.googleapis.com/v4/spreadsheets",
                &token,
                Some(&json!({ "properties": { "title": title } })),
            )?;
            let id = created
                .get("spreadsheetId")
                .and_then(Value::as_str)
                .unwrap_or("");
            Ok(json!({
                "account": email,
                "spreadsheetId": id,
                "title": title,
                "url": created.get("spreadsheetUrl").and_then(Value::as_str).unwrap_or(""),
            }))
        }
        "gslides_get" => {
            let id = extract_google_id(required_str(args, "presentationId")?);
            let url = format!(
                "https://slides.googleapis.com/v1/presentations/{}",
                encode_segment(&id)
            );
            let deck = google_api_json("GET", &url, &token, None)?;
            let mut summary = extract_slides_summary(&deck);
            if let Some(obj) = summary.as_object_mut() {
                obj.insert("account".into(), json!(email));
            }
            Ok(summary)
        }
        "gslides_create" => {
            let title = required_str(args, "title")?;
            let created = google_api_json(
                "POST",
                "https://slides.googleapis.com/v1/presentations",
                &token,
                Some(&json!({ "title": title })),
            )?;
            let id = created
                .get("presentationId")
                .and_then(Value::as_str)
                .unwrap_or("");
            Ok(json!({
                "account": email,
                "presentationId": id,
                "title": title,
                "url": format!("https://docs.google.com/presentation/d/{id}/edit"),
            }))
        }
        "gdrive_search" => {
            let page_size = args
                .get("pageSize")
                .and_then(Value::as_u64)
                .unwrap_or(15)
                .clamp(1, 50);
            let raw_query = args.get("rawQuery").and_then(Value::as_bool).unwrap_or(false);
            let q = match optional_str(args, "query") {
                Some(q) if raw_query => q.to_string(),
                Some(q) => {
                    let escaped = q.replace('\\', "\\\\").replace('\'', "\\'");
                    format!("name contains '{escaped}' and trashed = false")
                }
                None => "trashed = false".to_string(),
            };
            let mut url = url::Url::parse("https://www.googleapis.com/drive/v3/files")?;
            url.query_pairs_mut()
                .append_pair("q", &q)
                .append_pair("pageSize", &page_size.to_string())
                .append_pair("orderBy", "modifiedTime desc")
                .append_pair("fields", "files(id,name,mimeType,modifiedTime,webViewLink)");
            let mut data = google_api_json("GET", url.as_str(), &token, None)?;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("account".into(), json!(email));
            }
            Ok(data)
        }
        "gdrive_get_file" => {
            let id = extract_google_id(required_str(args, "fileId")?);
            let mut url = url::Url::parse(&format!(
                "https://www.googleapis.com/drive/v3/files/{}",
                encode_segment(&id)
            ))?;
            url.query_pairs_mut()
                .append_pair("fields", "id,name,mimeType,size,modifiedTime,webViewLink,owners(emailAddress,displayName)");
            let mut data = google_api_json("GET", url.as_str(), &token, None)?;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("account".into(), json!(email));
            }
            Ok(data)
        }
        "gcalendar_list_events" => {
            let cal_id = optional_str(args, "calendarId").unwrap_or("primary");
            let max_results = args
                .get("maxResults")
                .and_then(Value::as_u64)
                .unwrap_or(15)
                .clamp(1, 50);
            let mut url = url::Url::parse(&format!(
                "https://www.googleapis.com/calendar/v3/calendars/{}/events",
                encode_segment(cal_id)
            ))?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs
                    .append_pair("singleEvents", "true")
                    .append_pair("orderBy", "startTime")
                    .append_pair("maxResults", &max_results.to_string());
                if let Some(min) = optional_str(args, "timeMin") {
                    pairs.append_pair("timeMin", min);
                }
                if let Some(max) = optional_str(args, "timeMax") {
                    pairs.append_pair("timeMax", max);
                }
            }
            let data = google_api_json("GET", url.as_str(), &token, None)?;
            let events: Vec<Value> = data
                .get("items")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .map(|ev| {
                            json!({
                                "id": ev.get("id").and_then(Value::as_str).unwrap_or(""),
                                "summary": ev.get("summary").and_then(Value::as_str).unwrap_or("(No title)"),
                                "start": ev.get("start"),
                                "end": ev.get("end"),
                                "htmlLink": ev.get("htmlLink").and_then(Value::as_str).unwrap_or(""),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({ "account": email, "calendarId": cal_id, "events": events }))
        }
        "gcalendar_create_event" => {
            let cal_id = optional_str(args, "calendarId").unwrap_or("primary");
            let summary = required_str(args, "summary")?;
            let start = required_str(args, "start")?;
            let end = required_str(args, "end")?;
            let mut payload = json!({
                "summary": summary,
                "start": { "dateTime": start },
                "end": { "dateTime": end },
            });
            if let Some(desc) = optional_str(args, "description") {
                payload["description"] = json!(desc);
            }
            if let Some(attendees) = args.get("attendees").and_then(Value::as_array) {
                let list: Vec<Value> = attendees
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|addr| json!({ "email": addr.trim() }))
                    .collect();
                if !list.is_empty() {
                    payload["attendees"] = json!(list);
                }
            }
            let url = format!(
                "https://www.googleapis.com/calendar/v3/calendars/{}/events",
                encode_segment(cal_id)
            );
            let created = google_api_json("POST", &url, &token, Some(&payload))?;
            Ok(json!({
                "account": email,
                "id": created.get("id").and_then(Value::as_str).unwrap_or(""),
                "summary": summary,
                "htmlLink": created.get("htmlLink").and_then(Value::as_str).unwrap_or(""),
            }))
        }
        "gmail_search" => {
            let max_results = args
                .get("maxResults")
                .and_then(Value::as_u64)
                .unwrap_or(10)
                .clamp(1, 25);
            let mut url = url::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/messages")?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("maxResults", &max_results.to_string());
                if let Some(q) = optional_str(args, "query") {
                    pairs.append_pair("q", q);
                }
            }
            let listed = google_api_json("GET", url.as_str(), &token, None)?;
            let mut summaries = Vec::new();
            if let Some(msgs) = listed.get("messages").and_then(Value::as_array) {
                for item in msgs {
                    let Some(id) = item.get("id").and_then(Value::as_str) else { continue };
                    let meta_url = format!(
                        "https://gmail.googleapis.com/gmail/v1/users/me/messages/{}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date",
                        encode_segment(id)
                    );
                    if let Ok(msg) = google_api_json("GET", &meta_url, &token, None) {
                        let payload = msg.get("payload").unwrap_or(&Value::Null);
                        summaries.push(json!({
                            "id": id,
                            "threadId": msg.get("threadId").and_then(Value::as_str).unwrap_or(""),
                            "subject": gmail_header(payload, "Subject"),
                            "from": gmail_header(payload, "From"),
                            "date": gmail_header(payload, "Date"),
                            "snippet": msg.get("snippet").and_then(Value::as_str).unwrap_or(""),
                        }));
                    }
                }
            }
            Ok(json!({ "account": email, "messages": summaries }))
        }
        "gmail_get_message" => {
            let id = required_str(args, "messageId")?;
            let url = format!(
                "https://gmail.googleapis.com/gmail/v1/users/me/messages/{}?format=full",
                encode_segment(id)
            );
            let msg = google_api_json("GET", &url, &token, None)?;
            let payload = msg.get("payload").unwrap_or(&Value::Null);
            Ok(json!({
                "account": email,
                "id": id,
                "threadId": msg.get("threadId").and_then(Value::as_str).unwrap_or(""),
                "subject": gmail_header(payload, "Subject"),
                "from": gmail_header(payload, "From"),
                "to": gmail_header(payload, "To"),
                "date": gmail_header(payload, "Date"),
                "body": decode_gmail_body(payload),
            }))
        }
        "gmail_create_draft" => {
            let to = required_str(args, "to")?;
            let subject = required_str(args, "subject")?;
            let body = required_str(args, "body")?;
            let mut mime = format!("To: {to}\r\nSubject: {subject}\r\n");
            if let Some(cc) = optional_str(args, "cc") {
                mime.push_str(&format!("Cc: {cc}\r\n"));
            }
            mime.push_str("Content-Type: text/plain; charset=\"UTF-8\"\r\n\r\n");
            mime.push_str(body);
            let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mime.as_bytes());
            let created = google_api_json(
                "POST",
                "https://gmail.googleapis.com/gmail/v1/users/me/drafts",
                &token,
                Some(&json!({ "message": { "raw": raw } })),
            )?;
            Ok(json!({
                "account": email,
                "draftId": created.get("id").and_then(Value::as_str).unwrap_or(""),
                "messageId": created.pointer("/message/id").and_then(Value::as_str).unwrap_or(""),
            }))
        }
        other => bail!("Unknown Google Workspace tool: {other}"),
    }
}

/// Handle a single JSON-RPC 2.0 MCP message line.
pub fn handle_message(line: &str) -> Option<Value> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let request: Value = match serde_json::from_str(trimmed) {
        Ok(val) => val,
        Err(err) => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": format!("Parse error: {err}") }
            }));
        }
    };
    let id = request.get("id").cloned();
    let method = request.get("method").and_then(Value::as_str).unwrap_or("");

    // Notifications (no id) get no JSON-RPC response.
    let id = id?;

    let response = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-06-18",
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": GOOGLE_MCP_SERVER_NAME,
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }
        }),
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": tool_definitions() }
        }),
        "tools/call" => {
            let params = request.get("params").unwrap_or(&Value::Null);
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").unwrap_or(&Value::Null);
            match execute_tool(tool_name, args) {
                Ok(result) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string_pretty(&result).unwrap_or_else(|_| result.to_string())
                        }],
                        "isError": false
                    }
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": err.to_string() }],
                        "isError": true
                    }
                }),
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {other}") }
        }),
    };
    Some(response)
}

pub fn serve_stdio<R: BufRead, W: Write>(mut reader: R, mut writer: W) -> io::Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        if let Some(resp) = handle_message(&line) {
            let encoded = serde_json::to_string(&resp)
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
            writeln!(writer, "{encoded}")?;
            writer.flush()?;
        }
    }
    Ok(())
}

/// Entrypoint for `raccoon mcp-google` invoked before Tauri starts.
pub fn run_google_mcp_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("mcp-google") {
        return None;
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    match serve_stdio(stdin.lock(), stdout.lock()) {
        Ok(()) => Some(0),
        Err(err) if err.kind() == io::ErrorKind::BrokenPipe => Some(0),
        Err(err) => {
            let _ = writeln!(io::stderr(), "raccoon mcp-google: {err}");
            Some(1)
        }
    }
}

fn render_skill_markdown(spec: &GoogleSkillSpec) -> String {
    let tool_list = spec
        .tools
        .iter()
        .map(|tool| format!("- `{tool}`"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "---\nname: {}\ndescription: {}\n---\n{}\n\n# {}\n\n{}\n\n## Available MCP Tools (`google-workspace`)\n\n{}\n",
        spec.slug, spec.description, MANAGED_SKILL_MARKER, spec.title, spec.guidance, tool_list
    )
}

fn is_managed_skill_file(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .map(|text| text.contains(MANAGED_SKILL_MARKER))
        .unwrap_or(false)
}

fn sync_skill_root(skills_root: &Path, enabled: &HashSet<&str>) -> Result<()> {
    for spec in GOOGLE_WORKSPACE_SKILLS {
        let dir = skills_root.join(spec.slug);
        let file = dir.join("SKILL.md");
        if enabled.contains(spec.plugin_name) {
            if file.exists() && !is_managed_skill_file(&file) {
                // Never overwrite a user's own unmanaged skill.
                continue;
            }
            std::fs::create_dir_all(&dir)?;
            let desired = render_skill_markdown(spec);
            if std::fs::read_to_string(&file).ok().as_deref() != Some(desired.as_str()) {
                std::fs::write(&file, desired)?;
            }
        } else if file.exists() && is_managed_skill_file(&file) {
            let _ = std::fs::remove_file(&file);
            let _ = std::fs::remove_dir(&dir);
        }
    }
    Ok(())
}

/// Whether an entry under our name is one this app wrote. Every version has written the same thing: its own program
/// with the one argument `mcp-google`. The program's path changes with an update or a move, and Linux adds
/// ` (deleted)` to it while the app is replaced under a running one, so its file name decides.
fn is_our_server(command: Option<&str>, args: Option<Vec<Option<&str>>>, exe: &Path) -> bool {
    let Some(command) = command else { return false };
    if args.as_deref() != Some(&[Some("mcp-google")][..]) {
        return false;
    }
    let file = command.trim_end_matches(" (deleted)").rsplit(['/', '\\']).next().unwrap_or_default().to_ascii_lowercase();
    command == exe.to_string_lossy() || matches!(file.strip_suffix(".exe").unwrap_or(&file), "raccoon" | "terminalx")
}

/// What the person is told about a server of their own under our name.
fn own_server_note(homes: &Homes, path: &Path, agent: &str, enable: bool) -> String {
    if enable {
        kept_own_server(homes, path, GOOGLE_MCP_SERVER_NAME, agent)
    } else {
        format!("The server named “{GOOGLE_MCP_SERVER_NAME}” in {} is your own, so it was kept.", homes.pretty(path))
    }
}

fn sync_claude_mcp_entry(homes: &Homes, exe: &Path, enable: bool) -> Result<Option<String>> {
    let mut root: Map<String, Value> = match claude_json_to_edit(homes)? {
        Some(root) => root,
        None if !enable => return Ok(None),
        None => Map::new(),
    };

    let servers_val = root
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(servers) = servers_val.as_object_mut() else {
        return Ok(None);
    };

    let existing = servers.get(GOOGLE_MCP_SERVER_NAME);
    if let Some(entry) = existing {
        let args = entry.get("args").and_then(Value::as_array).map(|args| args.iter().map(Value::as_str).collect());
        if !is_our_server(entry.get("command").and_then(Value::as_str), args, exe) {
            return Ok(Some(own_server_note(homes, &homes.claude_json, "Claude Code", enable)));
        }
    }
    if enable {
        let desired = json!({
            "type": "stdio",
            "command": exe.to_string_lossy(),
            "args": ["mcp-google"],
        });
        if existing == Some(&desired) {
            return Ok(None);
        }
        servers.insert(GOOGLE_MCP_SERVER_NAME.to_string(), desired);
    } else if servers.remove(GOOGLE_MCP_SERVER_NAME).is_none() {
        return Ok(None);
    }

    write_back(homes, &homes.claude_json, &serde_json::to_vec_pretty(&Value::Object(root))?)?;
    Ok(None)
}

fn sync_codex_mcp_entry(homes: &Homes, exe: &Path, enable: bool) -> Result<Option<String>> {
    let servers = codex_servers_to_edit(homes)?;
    if let Some(entry) = servers.get(GOOGLE_MCP_SERVER_NAME) {
        let args = entry.get("args").and_then(toml::Value::as_array).map(|args| args.iter().map(toml::Value::as_str).collect());
        if !is_our_server(entry.get("command").and_then(toml::Value::as_str), args, exe) {
            return Ok(Some(own_server_note(homes, &homes.codex_toml(), "Codex", enable)));
        }
    }
    let name = GOOGLE_MCP_SERVER_NAME.to_string();
    if enable {
        let server = Managed::Command { command: exe.to_string_lossy().into_owned(), args: vec!["mcp-google".to_string()], env: BTreeMap::new(), passed: Vec::new() };
        edit_codex_servers(homes, &[(name, server)], &BTreeSet::new())?;
    } else {
        edit_codex_servers(homes, &[], &BTreeSet::from([name]))?;
    }
    Ok(None)
}

/// Synchronize managed Google Workspace `SKILL.md` files and the `google-workspace`
/// stdio MCP entry for both Claude Code and Codex, in the folders `homes` names.
/// Returns what the person should know: a server of their own that was kept in place of the plugin's.
pub fn sync_runtime_in(homes: &Homes, exe: &Path, enabled_plugins: &[String]) -> Result<Vec<String>> {
    let enabled: HashSet<&str> = enabled_plugins.iter().map(String::as_str).collect();
    let any_google_enabled = GOOGLE_WORKSPACE_SKILLS
        .iter()
        .any(|spec| enabled.contains(spec.plugin_name));

    // Both files are read before anything is written: one with a mistake in it stops here, with nothing half done.
    claude_json_to_edit(homes)?;
    codex_servers_to_edit(homes)?;
    sync_skill_root(&homes.claude_dir.join("skills"), &enabled)?;
    sync_skill_root(&homes.codex_dir.join("skills"), &enabled)?;
    let claude = sync_claude_mcp_entry(homes, exe, any_google_enabled)?;
    let codex = sync_codex_mcp_entry(homes, exe, any_google_enabled)?;
    Ok(claude.into_iter().chain(codex).collect())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn google_plugin_sync_runtime(enabled_plugins: Vec<String>) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>> {
        let exe: PathBuf = std::env::current_exe().context("Could not determine TerminalX binary path.")?;
        sync_runtime_in(&Homes::current()?, &exe, &enabled_plugins)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_google_ids_from_urls_and_bare_strings() {
        assert_eq!(
            extract_google_id("https://docs.google.com/document/d/1AbC-dEf_123/edit#heading=h.1"),
            "1AbC-dEf_123"
        );
        assert_eq!(
            extract_google_id("https://docs.google.com/spreadsheets/d/sheet_999/edit?gid=0"),
            "sheet_999"
        );
        assert_eq!(
            extract_google_id("https://drive.google.com/drive/folders/folder_42"),
            "folder_42"
        );
        assert_eq!(
            extract_google_id("https://drive.google.com/open?id=file_77"),
            "file_77"
        );
        assert_eq!(extract_google_id("raw_id_123"), "raw_id_123");
    }

    #[test]
    fn extracts_docs_and_slides_text_cleanly() {
        let doc = json!({
            "body": {
                "content": [
                    { "paragraph": { "elements": [{ "textRun": { "content": "Hello " } }, { "textRun": { "content": "Docs\n" } }] } }
                ]
            }
        });
        assert_eq!(extract_docs_plain_text(&doc), "Hello Docs\n");

        let deck = json!({
            "presentationId": "p1",
            "title": "Q4 Deck",
            "slides": [{
                "objectId": "s1",
                "pageElements": [{ "shape": { "text": { "textElements": [{ "textRun": { "content": "Agenda\n" } }] } } }]
            }]
        });
        let summary = extract_slides_summary(&deck);
        assert_eq!(summary["slideCount"], 1);
        assert_eq!(summary["slides"][0]["text"], "Agenda");
    }

    #[test]
    fn handles_mcp_initialize_ping_and_tools_list() {
        let init = handle_message(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#).unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], GOOGLE_MCP_SERVER_NAME);

        let ping = handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#).unwrap();
        assert_eq!(ping["id"], 2);

        let listed = handle_message(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#).unwrap();
        let tools = listed["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 16);
        assert!(tools.iter().any(|t| t["name"] == "gdocs_get"));
        assert!(tools.iter().any(|t| t["name"] == "gsheets_read"));
        assert!(tools.iter().any(|t| t["name"] == "gmail_search"));
        assert!(handle_message(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).is_none());
    }

    #[test]
    fn syncs_managed_skills_and_mcp_configs_without_touching_user_skills() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let exe = Path::new("/opt/terminalx/raccoon");

        // Pre-populate an unmanaged user skill for gsheets to verify we never overwrite it.
        let user_skill_dir = home.join(".claude").join("skills").join("gsheets");
        std::fs::create_dir_all(&user_skill_dir).unwrap();
        std::fs::write(user_skill_dir.join("SKILL.md"), "# User Custom Sheets Skill").unwrap();

        // Enable google-docs and google-sheets.
        sync_runtime_in(&Homes::in_home(home), exe, &["google-docs".into(), "google-sheets".into()]).unwrap();

        let gdocs_claude = home.join(".claude").join("skills").join("gdocs").join("SKILL.md");
        let gdocs_codex = home.join(".codex").join("skills").join("gdocs").join("SKILL.md");
        assert!(gdocs_claude.is_file());
        assert!(gdocs_codex.is_file());
        assert!(std::fs::read_to_string(&gdocs_claude).unwrap().contains("gdocs_get"));

        // User's custom unmanaged gsheets skill is untouched.
        assert_eq!(
            std::fs::read_to_string(user_skill_dir.join("SKILL.md")).unwrap(),
            "# User Custom Sheets Skill"
        );

        // Both Claude and Codex MCP configs contain google-workspace -> mcp-google.
        let claude_json: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(claude_json["mcpServers"]["google-workspace"]["args"][0], "mcp-google");
        let codex_toml: toml::Table =
            std::fs::read_to_string(home.join(".codex").join("config.toml")).unwrap().parse().unwrap();
        assert_eq!(
            codex_toml["mcp_servers"]["google-workspace"]["args"][0].as_str(),
            Some("mcp-google")
        );

        // Disabling all Google plugins removes managed gdocs skills & MCP entries, while keeping the user's custom gsheets skill.
        sync_runtime_in(&Homes::in_home(home), exe, &[]).unwrap();
        assert!(!gdocs_claude.exists());
        assert!(!gdocs_codex.exists());
        assert!(user_skill_dir.join("SKILL.md").is_file());
        let claude_after: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap()).unwrap();
        assert!(claude_after["mcpServers"].get("google-workspace").is_none());
    }

    #[test]
    fn writes_only_into_the_folders_that_are_set() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let claude = dir.path().join("claude-work");
        let codex = dir.path().join("codex-work");
        std::fs::create_dir_all(&home).unwrap();
        let homes = Homes::at(home.clone(), Some(claude.clone()), Some(codex.clone()), dir.path().join("backups"));

        sync_runtime_in(&homes, Path::new("/opt/terminalx/raccoon"), &["google-docs".to_string()]).unwrap();
        assert!(claude.join("skills/gdocs/SKILL.md").is_file());
        assert!(codex.join("skills/gdocs/SKILL.md").is_file());
        let json: Value = serde_json::from_str(&std::fs::read_to_string(claude.join(".claude.json")).unwrap()).unwrap();
        assert!(json["mcpServers"].get("google-workspace").is_some());
        let config: toml::Table = std::fs::read_to_string(codex.join("config.toml")).unwrap().parse().unwrap();
        assert!(config["mcp_servers"].get("google-workspace").is_some());

        sync_runtime_in(&homes, Path::new("/opt/terminalx/raccoon"), &[]).unwrap();
        assert!(!claude.join("skills/gdocs/SKILL.md").exists());
        assert!(!codex.join("skills/gdocs/SKILL.md").exists());
        let json: Value = serde_json::from_str(&std::fs::read_to_string(claude.join(".claude.json")).unwrap()).unwrap();
        assert!(json["mcpServers"].get("google-workspace").is_none());
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0, "the standard folders are left alone");
    }

    #[test]
    fn a_settings_file_with_a_mistake_stops_the_sync_and_keeps_every_byte() {
        let claude_broken = "{\"projects\": {\"mine\": 1},,}\n";
        let codex_broken = "model = \"mine\"\n[mcp_servers\nkey = \"secret-value\"\n";
        for (claude, codex, named) in [(claude_broken, "model = \"mine\"\n", ".claude.json"), ("{\"mine\": 1}\n", codex_broken, "config.toml")] {
            let dir = tempfile::tempdir().unwrap();
            let homes = Homes::in_home(dir.path());
            std::fs::create_dir_all(&homes.codex_dir).unwrap();
            std::fs::write(&homes.claude_json, claude).unwrap();
            std::fs::write(homes.codex_toml(), codex).unwrap();

            for plugins in [vec!["google-docs".to_string()], Vec::new()] {
                let error = format!("{:#}", sync_runtime_in(&homes, Path::new("/opt/terminalx/raccoon"), &plugins).unwrap_err());
                assert!(error.contains(named) && error.contains("left as it is"), "{error}");
                assert!(!error.contains("secret-value"), "{error}");
            }
            assert_eq!(std::fs::read_to_string(&homes.claude_json).unwrap(), claude);
            assert_eq!(std::fs::read_to_string(homes.codex_toml()).unwrap(), codex);
            assert!(!homes.claude_dir.join("skills").exists(), "nothing is half done");
        }
    }

    #[test]
    fn empty_settings_files_count_as_new_ones() {
        let dir = tempfile::tempdir().unwrap();
        let homes = Homes::in_home(dir.path());
        std::fs::create_dir_all(&homes.codex_dir).unwrap();
        std::fs::write(&homes.claude_json, "\n").unwrap();
        std::fs::write(homes.codex_toml(), "").unwrap();
        sync_runtime_in(&homes, Path::new("/opt/terminalx/raccoon"), &["google-docs".to_string()]).unwrap();
        assert!(std::fs::read_to_string(&homes.claude_json).unwrap().contains("mcpServers"));
        assert!(std::fs::read_to_string(homes.codex_toml()).unwrap().contains("mcp_servers"));
    }
    #[test]
    fn a_persons_own_google_workspace_server_is_kept_and_they_are_told() {
        let exe = Path::new("/opt/terminalx/raccoon");
        // Another program, another address, and another program that happens to take the same argument.
        for (claude, codex) in [
            (r#"{"command":"uvx","args":["workspace-mcp"]}"#, "command = \"uvx\"\nargs = [\"workspace-mcp\"]"),
            (r#"{"type":"http","url":"https://tools.example/mcp"}"#, "url = \"https://tools.example/mcp\""),
            (r#"{"command":"npx","args":["mcp-google"]}"#, "command = \"npx\"\nargs = [\"mcp-google\"]"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let homes = Homes::in_home(dir.path());
            std::fs::create_dir_all(&homes.codex_dir).unwrap();
            let claude = format!("{{\"mcpServers\":{{\"google-workspace\":{claude}}}}}\n");
            let codex = format!("# mine\n[mcp_servers.google-workspace]\n{codex}\n");
            std::fs::write(&homes.claude_json, &claude).unwrap();
            std::fs::write(homes.codex_toml(), &codex).unwrap();

            let told = sync_runtime_in(&homes, exe, &["google-docs".to_string()]).unwrap();
            assert_eq!(told.len(), 2, "{told:?}");
            assert!(told[0].contains(".claude.json") && told[0].contains("Claude Code uses yours"), "{told:?}");
            assert!(told[1].contains("config.toml") && told[1].contains("Codex uses yours"), "{told:?}");
            let told = sync_runtime_in(&homes, exe, &[]).unwrap();
            assert_eq!(told.iter().filter(|note| note.contains("is your own, so it was kept")).count(), 2, "{told:?}");
            assert_eq!(std::fs::read_to_string(&homes.claude_json).unwrap(), claude);
            assert_eq!(std::fs::read_to_string(homes.codex_toml()).unwrap(), codex);
        }
    }

    #[test]
    fn an_entry_an_older_app_wrote_is_brought_up_to_date_and_removed() {
        let exe = Path::new("/opt/terminalx/raccoon");
        for old in ["/Applications/TerminalX.app/Contents/MacOS/raccoon", "C:\\Programs\\TerminalX\\Raccoon.exe", "/tmp/.mount_a1/usr/bin/raccoon (deleted)", "/usr/bin/terminalx"] {
            let dir = tempfile::tempdir().unwrap();
            let homes = Homes::in_home(dir.path());
            std::fs::create_dir_all(&homes.codex_dir).unwrap();
            std::fs::write(&homes.claude_json, json!({ "mcpServers": { "google-workspace": { "type": "stdio", "command": old, "args": ["mcp-google"] } } }).to_string()).unwrap();
            std::fs::write(homes.codex_toml(), format!("[mcp_servers.google-workspace]\ncommand = '{old}'\nargs = [\"mcp-google\"]\n")).unwrap();

            assert!(sync_runtime_in(&homes, exe, &["google-docs".to_string()]).unwrap().is_empty(), "{old}");
            let claude: Value = serde_json::from_str(&std::fs::read_to_string(&homes.claude_json).unwrap()).unwrap();
            assert_eq!(claude["mcpServers"]["google-workspace"]["command"], "/opt/terminalx/raccoon", "{old}");
            assert_eq!(codex_servers_to_edit(&homes).unwrap()["google-workspace"]["command"].as_str(), Some("/opt/terminalx/raccoon"), "{old}");

            assert!(sync_runtime_in(&homes, exe, &[]).unwrap().is_empty(), "{old}");
            let claude: Value = serde_json::from_str(&std::fs::read_to_string(&homes.claude_json).unwrap()).unwrap();
            assert!(claude["mcpServers"].get("google-workspace").is_none(), "{old}");
            assert!(codex_servers_to_edit(&homes).unwrap().is_empty(), "{old}");
        }
    }
}
