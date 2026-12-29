//! First-party Google Antigravity (`agy acp`) dialect for TerminalX.
//!
//! Covers the Gemini and plan-included Claude/GPT models the account may run,
//! read from the ACP session's `configOptions` and `models`.
//!
//! Incorporates all production hardening discovered in T3 Code (`MIT`), Orca
//! (`MIT`), and Paseo (`Apache-2.0`):
//! - Version floor `>= 1.5.1` (`OPEN_MODEL_ACCESS_RELEASE`); mid-turn prompt
//!   steering `>= 1.5.0`; outdated advisory `< 1.5.15`.
//! - `AGY_CLI_DISABLE_AUTO_UPDATE=true` (never `"1"`) to prevent mid-turn
//!   self-replacement and focus stealing.
//! - Per-instance `GEMINI_HOME` + `AGY_ACP_FORCE_FILE_STORAGE=1` +
//!   `SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0` to bypass `agy 1.5`'s shared OS
//!   keyring collision across multiple accounts.
//! - `fs.writeTextFile = false` so Antigravity keeps native diff edits.
//! - Dual questions (`elicitation/create` forms + `interaction_*` permissions
//!   never auto-approved even in full-access mode) and `agy.security.warning`.
//! - Colon/hyphen effort-family collapsing (`<family>:<level>`, `<family>-<level>`).
//! - Reactive post-settle wakeups, `antigravity/session/child_update` subagents,
//!   relayed `<uuid>:<call-id>` tool-call filtering, `IsDaemon`/recurring-schedule
//!   filtering, retry notice suppression, trailing executor failure detection, and
//!   `Corrupted thought signature` (400) poisoned-session recovery.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Command;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::structured_chat::acp::dialect::{
    extract_thinking_config, flatten_select_options, parse_standard_elicitation_form,
    parse_subagent_state, AcpDialect, AcpLaunchSpec, DialectNotification, DialectRequest,
    PermissionDisposition, SessionLossDisposition,
};
use crate::structured_chat::provider::{
    is_accept_edits_permission_mode, is_bypass_permission_mode, is_plan_permission_mode,
    DiscoveredModel, ProviderKind, StructuredEvent, StructuredSessionConfig,
};
use crate::structured_chat::runtime_request::{RuntimeQuestionItem, RuntimeQuestionOption};

/// `agy acp` 1.5.1 opens all models to every ACP client (older builds allowlist editors).
pub const OPEN_MODEL_ACCESS_RELEASE: (u32, u32, u32) = (1, 5, 1);

/// Ordered thinking/effort levels supported by Antigravity models.
pub const ANTIGRAVITY_EFFORT_LEVELS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max",
];

/// Ambient Google / Antigravity variables scrubbed so an instance's configured
/// auth method is never silently overridden by shell exports.
const SCRUBBED_ENV_KEYS: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "BROWSER",
    "PYTHONUNBUFFERED",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
];

/// Compute the isolated per-instance `GEMINI_HOME` profile directory for an
/// Antigravity account slot using SHA-256 so case-insensitive filesystems never collide.
pub fn antigravity_profile_dir(base_state_dir: &std::path::Path, account_key: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(account_key.as_bytes());
    let key = format!("{:x}", hasher.finalize());
    base_state_dir
        .join("providers")
        .join("antigravity")
        .join(&key[..24])
}

/// Default base directory for isolated Antigravity profiles under TerminalX's
/// home directory (`~/.terminalx/providers/antigravity/<hash>`).
pub fn default_antigravity_profile_dir(account_key: &str) -> PathBuf {
    let base = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".terminalx");
    antigravity_profile_dir(&base, account_key)
}

/// Parse `<family>:<level>` or `<family>-<level>` variant model IDs.
pub fn parse_level_model_id(model_id: &str) -> Option<(&str, char, &str)> {
    for sep in [':', '-'] {
        if let Some((family, level)) = model_id.rsplit_once(sep) {
            if !family.is_empty() && ANTIGRAVITY_EFFORT_LEVELS.contains(&level) {
                return Some((family, sep, level));
            }
        }
    }
    None
}

/// A profile's settings.json: auth.type and the optional gcp project and location, never secrets.
fn profile_settings(auth_method: &str, config: &StructuredSessionConfig) -> String {
    let mut settings = json!({ "auth": { "type": auth_method } });
    let mut gcp = serde_json::Map::new();
    if let Some(proj) = config.gcp_project.as_deref().filter(|s| !s.trim().is_empty()) {
        gcp.insert("project".into(), json!(proj.trim()));
    }
    if let Some(loc) = config.gcp_location.as_deref().filter(|s| !s.trim().is_empty()) {
        gcp.insert("location".into(), json!(loc.trim()));
    }
    if !gcp.is_empty() {
        settings["gcp"] = Value::Object(gcp);
    }
    format!("{settings}\n")
}

/// Leaves a file that already says `text` alone: another `agy` may be
/// starting on the same profile, and would read a file cut short.
fn write_if_changed(path: &std::path::Path, text: &str) {
    if std::fs::read_to_string(path).is_ok_and(|there| there == text) {
        return;
    }
    let _ = std::fs::write(path, text);
}

/// The levels `model` itself takes. `thought_level` lists those of the
/// session's current model only, and models differ: `agy` 1.6.1 offers `xhigh`
/// for Gemini 4 Neon and not for Gemini 4 Carbon. Its older
/// `models.availableModels` names every pair (`gemini-4-carbon-high`), so a
/// model's levels are read there. `None` when that list does not know the model.
fn listed_levels(session_result: &Value, model: &str) -> Option<Vec<String>> {
    let listed: Vec<&str> = session_result["models"]["availableModels"]
        .as_array()?
        .iter()
        .filter_map(|entry| entry["modelId"].as_str())
        .collect();
    let levels: Vec<String> = ANTIGRAVITY_EFFORT_LEVELS
        .iter()
        .filter(|level| {
            listed.iter().any(|id| {
                parse_level_model_id(id).is_some_and(|(family, _, named)| family == model && named == **level)
            })
        })
        .map(|level| (*level).to_string())
        .collect();
    // Listed under its bare name alone, a model has no levels to choose from.
    (!levels.is_empty() || listed.contains(&model)).then_some(levels)
}

fn family_display_label(name: &str, sep: char, level: &str) -> String {
    // Strip trailing "(High)" / "(Medium)" parentheticals first.
    if let Some(idx) = name.rfind('(') {
        if name.ends_with(')') && idx > 0 {
            let trimmed = name[..idx].trim_end();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    let suffix = format!("{sep}{level}");
    if sep == ':' {
        if let Some(stripped) = name.strip_suffix(&suffix) {
            return stripped.to_string();
        }
    }
    name.to_string()
}

fn is_relayed_subagent_tool_call_id(call_id: &str) -> bool {
    // Pattern: `<uuid>:<call-id>` (36-char UUID followed by `:`)
    let Some((prefix, rest)) = call_id.split_once(':') else {
        return false;
    };
    if rest.is_empty() || prefix.len() != 36 {
        return false;
    }
    let bytes = prefix.as_bytes();
    bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && prefix
            .bytes()
            .enumerate()
            .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit())
}

/// Structured classification for Antigravity ACP provider failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AntigravityErrorKind {
    /// Poisoned thought signature (HTTP 400) — session state must be rebuilt.
    CorruptedThoughtSignature,
    /// Provider rejected the request payload (HTTP 400 / `INVALID_ARGUMENT` /
    /// `invalid_request_error`), commonly from long history or oversized
    /// parallel tool calls.
    InvalidRequest,
    /// Authentication or API key failure.
    Auth,
    /// Model context window exceeded.
    ContextLimit,
    /// Model or entity not found (HTTP 404 / placeholder model).
    NotFound,
    /// Any other API or executor error.
    Other,
}

/// Structured provider failure extracted from an Antigravity ACP error or warning.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StructuredProviderError {
    pub kind: AntigravityErrorKind,
    pub status_code: Option<u16>,
    pub provider_status: Option<String>,
    pub message: String,
}

fn is_corrupted_thought_signature(text: &str) -> bool {
    text.contains("Corrupted thought signature")
        && (text.contains("INVALID_ARGUMENT")
            || text.contains("code 400")
            || text.contains("Error 400"))
}

fn is_placeholder_model_error(text: &str) -> bool {
    text.contains("MODEL_PLACEHOLDER_") || text.contains("unknown placeholder model")
}

fn is_entity_not_found_error(text: &str) -> bool {
    text.contains("Requested entity was not found")
        || (text.contains("NOT_FOUND")
            && (text.contains("code 404") || text.contains("Error 404")))
}

fn contains_word_token(haystack: &str, token: &str) -> bool {
    let bytes = haystack.as_bytes();
    let token_len = token.len();
    let mut start = 0;
    while let Some(offset) = haystack[start..].find(token) {
        let idx = start + offset;
        let before_ok = idx == 0 || !(bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_');
        let after = idx + token_len;
        let after_ok = after == bytes.len() || !(bytes[after].is_ascii_alphanumeric() || bytes[after] == b'_');
        if before_ok && after_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn contains_http_status_400(lower: &str) -> bool {
    for prefix in [
        "code 400",
        "code: 400",
        "code:400",
        "error 400",
        "error: 400",
        "error:400",
        "http 400",
        "http: 400",
        "http:400",
        "status 400",
        "status: 400",
        "status:400",
        "status code 400",
        "status_code 400",
        "status_code: 400",
        "status_code:400",
        "400 bad request",
    ] {
        let mut start = 0;
        while let Some(offset) = lower[start..].find(prefix) {
            let idx = start + offset;
            let before_ok = idx == 0 || !lower.as_bytes()[idx - 1].is_ascii_alphanumeric();
            let after = idx + prefix.len();
            let after_ok = after == lower.len() || !lower.as_bytes()[after].is_ascii_digit();
            if before_ok && after_ok {
                return true;
            }
            start = idx + 1;
        }
    }
    false
}

fn is_auth_failure(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "api key not valid",
        "invalid api key",
        "please pass a valid api key",
        "unauthenticated",
        "authentication_failed",
        "oauth token has expired",
        "run /login",
        "agent is signed out",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn is_context_limit_failure(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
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
    .any(|needle| lower.contains(needle))
    {
        return true;
    }
    if lower.contains("context window")
        && ["full", "exceeded", "limit"]
            .iter()
            .any(|word| lower.contains(word))
    {
        return true;
    }
    lower.contains("exceeds") && lower.contains("context")
}

/// True when provider text represents an HTTP 400 / `INVALID_ARGUMENT` /
/// `invalid_request_error` payload rejection, distinct from auth failures,
/// context-window overflow, and poisoned thought-signature rebuild errors.
pub fn is_invalid_request_error(text: &str) -> bool {
    if is_corrupted_thought_signature(text)
        || is_auth_failure(text)
        || is_context_limit_failure(text)
    {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    contains_word_token(&lower, "invalid_argument")
        || lower.contains("request contains an invalid argument")
        || contains_word_token(&lower, "invalid_request_error")
        || contains_http_status_400(&lower)
}

fn normalize_single_line(raw: &str, max_chars: usize) -> String {
    let stripped = raw.trim().strip_prefix('⚠').unwrap_or(raw).trim();
    let collapsed = stripped
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        collapsed
            .chars()
            .take(max_chars.saturating_sub(1))
            .chain(std::iter::once('…'))
            .collect()
    }
}

/// Preserve structured HTTP 400 / `INVALID_ARGUMENT` details in a consistent,
/// bounded single-line notice so downstream recovery classification and UI
/// cards always recognize it cleanly.
pub fn format_invalid_request_notice(raw: &str) -> String {
    let clean = normalize_single_line(raw, 512);
    if clean.is_empty() {
        return "INVALID_ARGUMENT (code 400): Request contains an invalid argument.".to_string();
    }
    let lower = clean.to_ascii_lowercase();
    let has_invalid_arg = contains_word_token(&lower, "invalid_argument");
    let has_invalid_req = contains_word_token(&lower, "invalid_request_error");
    let has_code_400 = contains_http_status_400(&lower);

    if (has_invalid_arg || has_invalid_req) && has_code_400 {
        return clean;
    }
    if has_invalid_arg {
        let detail = clean
            .split_once(':')
            .map(|(_, rest)| rest.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean);
        return normalize_single_line(&format!("INVALID_ARGUMENT (code 400): {detail}"), 512);
    }
    if has_invalid_req {
        let detail = clean
            .split_once(':')
            .map(|(_, rest)| rest.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean);
        return normalize_single_line(&format!("invalid_request_error (code 400): {detail}"), 512);
    }
    normalize_single_line(&format!("INVALID_ARGUMENT (code 400): {clean}"), 512)
}

fn extract_http_status_code(text: &str) -> Option<u16> {
    if let Some((_, rest)) = text.split_once(" (code ") {
        if let Some((code_str, _)) = rest.split_once("):") {
            if let Ok(code) = code_str.parse::<u16>() {
                if (400..=599).contains(&code) {
                    return Some(code);
                }
            }
        }
    }
    let lower = text.to_ascii_lowercase();
    if contains_http_status_400(&lower) {
        return Some(400);
    }
    None
}

fn extract_provider_status(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    if contains_word_token(&lower, "invalid_request_error") {
        return Some("invalid_request_error".to_string());
    }
    for code in API_ERROR_STATUS_CODES {
        if contains_word_token(&lower, &code.to_ascii_lowercase()) {
            return Some((*code).to_string());
        }
    }
    None
}

/// Classify a provider error or warning line into a structured failure record.
pub fn classify_provider_error(text: &str) -> StructuredProviderError {
    if is_corrupted_thought_signature(text) {
        return StructuredProviderError {
            kind: AntigravityErrorKind::CorruptedThoughtSignature,
            status_code: Some(400),
            provider_status: Some("INVALID_ARGUMENT".to_string()),
            message: normalize_single_line(text, 512),
        };
    }
    if is_auth_failure(text) {
        return StructuredProviderError {
            kind: AntigravityErrorKind::Auth,
            status_code: extract_http_status_code(text),
            provider_status: extract_provider_status(text),
            message: normalize_single_line(text, 512),
        };
    }
    if is_context_limit_failure(text) {
        return StructuredProviderError {
            kind: AntigravityErrorKind::ContextLimit,
            status_code: extract_http_status_code(text),
            provider_status: extract_provider_status(text),
            message: normalize_single_line(text, 512),
        };
    }
    if is_invalid_request_error(text) {
        let lower = text.to_ascii_lowercase();
        let status = if contains_word_token(&lower, "invalid_request_error") {
            "invalid_request_error"
        } else {
            "INVALID_ARGUMENT"
        };
        return StructuredProviderError {
            kind: AntigravityErrorKind::InvalidRequest,
            status_code: Some(400),
            provider_status: Some(status.to_string()),
            message: format_invalid_request_notice(text),
        };
    }
    if is_placeholder_model_error(text) || is_entity_not_found_error(text) {
        return StructuredProviderError {
            kind: AntigravityErrorKind::NotFound,
            status_code: Some(404),
            provider_status: Some("NOT_FOUND".to_string()),
            message: normalize_single_line(text, 512),
        };
    }
    StructuredProviderError {
        kind: AntigravityErrorKind::Other,
        status_code: extract_http_status_code(text),
        provider_status: extract_provider_status(text),
        message: normalize_single_line(text, 512),
    }
}

fn is_bare_invalid_request_line(line: &str) -> bool {
    let trimmed = line.trim();
    if !is_invalid_request_error(trimmed) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    // Require a provider diagnostic prefix with structured error delimiter (`:`, `(`)
    // so ordinary concluding prose mentioning "INVALID_ARGUMENT" or "HTTP 400" is never
    // misclassified as a failed turn.
    lower.starts_with("invalid_argument:")
        || lower.starts_with("invalid_argument (")
        || lower.starts_with("invalid_request_error:")
        || lower.starts_with("invalid_request_error (")
        || lower.starts_with("request contains an invalid argument")
        || ((lower.starts_with("error 400:") || lower.starts_with("http 400:"))
            && (lower.contains("invalid") || lower.contains("argument") || lower.contains("payload")))
}

const API_ERROR_STATUS_CODES: &[&str] = &[
    "NOT_FOUND",
    "INVALID_ARGUMENT",
    "PERMISSION_DENIED",
    "RESOURCE_EXHAUSTED",
    "INTERNAL",
    "UNAVAILABLE",
    "DEADLINE_EXCEEDED",
    "FAILED_PRECONDITION",
    "UNAUTHENTICATED",
    "ABORTED",
];

/// Detect `agy acp` API status error warnings emitted as assistant text chunks
/// (e.g. `NOT_FOUND (code 404): Requested entity was not found.`,
/// `INVALID_ARGUMENT (code 400): ...`, `INTERNAL (code 500): ...`).
fn is_api_error_warning_line(warning: &str) -> bool {
    if is_corrupted_thought_signature(warning)
        || is_bare_invalid_request_line(warning)
        || is_placeholder_model_error(warning)
        || is_entity_not_found_error(warning)
    {
        return true;
    }
    let Some((status, rest)) = warning.split_once(" (code ") else {
        return false;
    };
    API_ERROR_STATUS_CODES.contains(&status)
        && rest.split_once("):").is_some_and(|(code_str, _)| {
            code_str
                .parse::<u16>()
                .is_ok_and(|code| (400..=599).contains(&code))
        })
}

pub struct AntigravityDialect;

impl AcpDialect for AntigravityDialect {
    fn launch_spec(&self) -> AcpLaunchSpec {
        AcpLaunchSpec {
            provider: ProviderKind::Antigravity,
            default_binary: "agy",
            display_name: "Antigravity",
            min_version: Some(OPEN_MODEL_ACCESS_RELEASE),
            prefer_resume: true,
            reactive_wakeups: true,
            prompt_steers: true,
            usage_ends_model_step: true,
            supports_thinking_levels: true,
            supports_elicitation_forms: true,
            supports_subagents: true,
            supports_openrouter: false,
            supports_ollama_override: false,
            home_install_dirs: &[".local/bin"],
        }
    }

    fn build_args(&self, config: &StructuredSessionConfig) -> Vec<String> {
        let args = vec!["acp".to_string()];
        // If an explicit isolated profile directory is set for non-local accounts,
        // `GEMINI_HOME` handles isolation without breaking `agy` Go flag parsing.
        let _ = config;
        args
    }

    fn configure_env(&self, cmd: &mut Command, config: &StructuredSessionConfig) {
        for key in SCRUBBED_ENV_KEYS {
            cmd.env_remove(key);
        }

        let auth_method = config
            .auth_method
            .as_deref()
            .unwrap_or("oauth-personal");

        // Isolate non-local accounts into per-instance `GEMINI_HOME` + file storage.
        // For `local`, reuse the user's host `~/.gemini` unless explicit override auth is set.
        let use_isolated_home = config.account_key != "local"
            || matches!(auth_method, "gemini-api-key" | "agent-platform" | "oauth-business");

        if use_isolated_home {
            let profile_dir = default_antigravity_profile_dir(&config.account_key);
            let _ = std::fs::create_dir_all(&profile_dir);
            write_if_changed(&profile_dir.join("settings.json"), &profile_settings(auth_method, config));
            cmd.env("GEMINI_HOME", &profile_dir);
            cmd.env("AGY_ACP_FORCE_FILE_STORAGE", "1");
            if auth_method == "oauth-personal" {
                // `agy 1.5` ignores `AGY_ACP_FORCE_FILE_STORAGE` unless `SSH_CONNECTION` is set.
                cmd.env("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 0");
            }
        }

        // Inject API key only for the explicitly configured key-based method
        // (reading from the 0600 profile secret file when not passed inline).
        let resolved_key = config
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                if matches!(auth_method, "gemini-api-key" | "agent-platform") {
                    crate::agent_accounts::antigravity_login::read_saved_api_key(
                        &config.account_key,
                    )
                } else {
                    None
                }
            });
        if let Some(key) = resolved_key {
            match auth_method {
                "gemini-api-key" => {
                    cmd.env("GEMINI_API_KEY", key);
                }
                "agent-platform" => {
                    cmd.env("GOOGLE_API_KEY", key);
                }
                _ => {}
            }
        }

        // Must be `"true"` (not `"1"`) so `agy` never self-updates mid-turn.
        cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
        cmd.env("PYTHONUNBUFFERED", "1");
    }

    fn client_capabilities(&self) -> Value {
        // Advertising `writeTextFile: true` causes Antigravity to drop native
        // diff edits in favor of whole-file `client_edit_file` rewrites.
        json!({
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false,
            "elicitation": { "form": {} }
        })
    }

    fn select_auth_method(
        &self,
        advertised: &[String],
        config: &StructuredSessionConfig,
    ) -> Option<String> {
        let desired = config.auth_method.as_deref().unwrap_or("oauth-personal");
        if advertised.iter().any(|m| m == desired) {
            Some(desired.to_string())
        } else {
            None
        }
    }

    fn session_meta(
        &self,
        init_result: &Value,
        config: &StructuredSessionConfig,
    ) -> Option<Value> {
        let append = config
            .system_prompt_append
            .as_deref()
            .filter(|s| !s.trim().is_empty())?;
        let supported = init_result["agentCapabilities"]["_meta"]["antigravity"]["systemPrompt"]
            ["append"]
            .as_bool()
            .unwrap_or(false);
        if supported {
            Some(json!({ "antigravity": { "systemPrompt": { "append": append } } }))
        } else {
            None
        }
    }

    fn map_permission_mode(
        &self,
        desired: &str,
        advertised_modes: &[String],
    ) -> Option<String> {
        // Map Bypass / Turbo to native `turbo` or `auto` when advertised so edits
        // and safe commands run without permission round-trips, while keeping
        // `permission_auto_disposition` as the client-side auto-approval guard so
        // live mid-session bypass toggling works in both directions.
        let lower = desired.trim().to_ascii_lowercase();
        if is_bypass_permission_mode(&lower) {
            for candidate in ["turbo", "auto"] {
                if advertised_modes.iter().any(|m| m == candidate) {
                    return Some(candidate.to_string());
                }
            }
        }
        if lower == "auto" && advertised_modes.iter().any(|m| m == "auto") {
            return Some("auto".to_string());
        }
        if is_accept_edits_permission_mode(&lower)
            && advertised_modes.iter().any(|m| m == "accept-edits")
        {
            return Some("accept-edits".to_string());
        }
        if is_plan_permission_mode(&lower) && advertised_modes.iter().any(|m| m == "plan") {
            return Some("plan".to_string());
        }
        if advertised_modes.is_empty() || advertised_modes.iter().any(|m| m == "default") {
            Some("default".to_string())
        } else {
            None
        }
    }

    fn permission_auto_disposition(
        &self,
        desired_mode: &str,
        params: &Value,
    ) -> PermissionDisposition {
        // NEVER auto-approve `interaction_*` user questions, even in bypass/full-access mode!
        if params["toolCall"]["toolCallId"]
            .as_str()
            .is_some_and(|id| id.starts_with("interaction_"))
        {
            return PermissionDisposition::Ask;
        }
        if is_bypass_permission_mode(desired_mode) {
            return PermissionDisposition::AllowOnce;
        }
        if is_accept_edits_permission_mode(desired_mode) {
            let kind = params["toolCall"]["kind"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if matches!(kind.as_str(), "read" | "search" | "edit" | "write") {
                return PermissionDisposition::AllowOnce;
            }
        }
        PermissionDisposition::Ask
    }

    fn classify_request(&self, method: &str, params: &Value) -> Option<DialectRequest> {
        if method == "elicitation/create" {
            return parse_standard_elicitation_form(params);
        }
        if method != "session/request_permission" {
            return None;
        }
        let tool_call = &params["toolCall"];
        let tool_call_id = tool_call["toolCallId"].as_str().unwrap_or("");
        let options = params["options"].as_array().cloned().unwrap_or_default();

        // 1. Legacy `interaction_*` questions on formless servers.
        if tool_call_id.starts_with("interaction_") && !options.is_empty() {
            let question_text = tool_call["title"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Choose an option")
                .to_string();
            let mut interaction_option_ids = Vec::new();
            let mut q_options = Vec::new();
            for opt in &options {
                if let Some(opt_id) = opt["optionId"].as_str().filter(|s| !s.trim().is_empty()) {
                    let label = opt["name"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(opt_id)
                        .to_string();
                    interaction_option_ids.push((opt_id.to_string(), label.clone()));
                    q_options.push(RuntimeQuestionOption {
                        label,
                        description: None,
                    });
                }
            }
            return Some(DialectRequest::Questions {
                title: question_text.clone(),
                questions: vec![RuntimeQuestionItem {
                    id: tool_call_id.to_string(),
                    prompt: question_text,
                    header: Some("Question".to_string()),
                    multi_select: false,
                    options: q_options,
                    free_text: false,
                    secret: false,
                }],
                interaction_option_ids,
                is_elicitation_form: false,
                folded_other_fields: Vec::new(),
            });
        }

        // 2. Standard tool approval with `agy.security.warning` metadata extraction.
        let warning = options.iter().find_map(|opt| {
            let meta = &opt["_meta"]["agy.security.warning"];
            meta["message"]
                .as_str()
                .or_else(|| meta["title"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(512).collect::<String>())
        });
        let tool_name = tool_call["title"]
            .as_str()
            .or_else(|| tool_call["kind"].as_str())
            .unwrap_or("tool action")
            .to_string();
        Some(DialectRequest::Approval {
            title: format!("Allow {tool_name}?"),
            tool_name,
            tool_use_id: (!tool_call_id.is_empty()).then(|| tool_call_id.to_string()),
            input: tool_call
                .get("rawInput")
                .cloned()
                .unwrap_or_else(|| json!({})),
            options,
            allow_always_warning: warning,
        })
    }

    fn normalize_tool_update(&self, update: &mut Value) {
        if let Some(raw_in) = update.get("rawInput").and_then(Value::as_object).cloned() {
            let command = raw_in
                .get("CommandLine")
                .or_else(|| raw_in.get("command_line"))
                .or_else(|| raw_in.get("commandLine"))
                .and_then(Value::as_str);
            let cwd = raw_in
                .get("Cwd")
                .or_else(|| raw_in.get("WorkingDirectory"))
                .or_else(|| raw_in.get("working_dir"))
                .or_else(|| raw_in.get("workingDir"))
                .or_else(|| raw_in.get("cwd"))
                .and_then(Value::as_str);
            if let Some(cmd) = command {
                let mut normalized = serde_json::Map::new();
                normalized.insert("command".into(), json!(cmd));
                if let Some(dir) = cwd {
                    normalized.insert("cwd".into(), json!(dir));
                }
                if let Some(summary) = raw_in
                    .get("toolSummary")
                    .or_else(|| raw_in.get("description"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    normalized.insert("description".into(), json!(summary));
                }
                if let Some(daemon) = raw_in.get("IsDaemon").and_then(Value::as_bool) {
                    normalized.insert("isDaemon".into(), json!(daemon));
                }
                update["rawInput"] = Value::Object(normalized);
            }
        }
        if let Some(raw_out) = update.get("rawOutput").and_then(Value::as_object).cloned() {
            let stdout = raw_out
                .get("combinedOutput")
                .or_else(|| raw_out.get("combined_output"))
                .and_then(Value::as_str);
            let exit_code = raw_out
                .get("exitCode")
                .or_else(|| raw_out.get("exit_code"))
                .and_then(Value::as_i64);
            if stdout.is_some() || exit_code.is_some() {
                let mut normalized = serde_json::Map::new();
                if let Some(s) = stdout {
                    normalized.insert("stdout".into(), json!(s));
                }
                if let Some(code) = exit_code {
                    normalized.insert("exitCode".into(), json!(code));
                }
                update["rawOutput"] = Value::Object(normalized);
            }
        }
    }

    fn include_tool_call(&self, call_id: &str, raw_input: &Value) -> bool {
        let _ = raw_input;
        // Filter out relayed `<child-uuid>:<call-id>` subagent calls from parent timeline.
        !is_relayed_subagent_tool_call_id(call_id)
    }

    fn map_notification(&self, method: &str, params: &Value) -> Option<DialectNotification> {
        if method != "antigravity/session/child_update" {
            return None;
        }
        let child_id = params["childSessionId"]
            .as_str()
            .filter(|s| !s.trim().is_empty())?;
        let label = params["label"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        match params["type"].as_str() {
            Some("status") => {
                let state = parse_subagent_state(params["state"].as_str().unwrap_or("working"));
                let tokens = params["tokens"].as_u64().filter(|t| *t > 0);
                let error = params["error"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(512).collect());
                Some(DialectNotification::Events(vec![
                    StructuredEvent::SubagentUpdate {
                        child_id: child_id.to_string(),
                        label,
                        state,
                        tokens,
                        error,
                    },
                ]))
            }
            Some("update") => Some(DialectNotification::Events(vec![
                StructuredEvent::SubagentUpdate {
                    child_id: child_id.to_string(),
                    label,
                    state: crate::structured_chat::provider::SubagentState::Working,
                    tokens: None,
                    error: None,
                },
            ])),
            _ => Some(DialectNotification::Ignore),
        }
    }

    fn extract_models(&self, session_result: &Value) -> Vec<DiscoveredModel> {
        let config_options = session_result["configOptions"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let (thinking_levels, default_thinking) = extract_thinking_config(config_options);

        // Gather raw entries from `configOptions[id=model]` or fallback `models.availableModels`.
        type RawModelEntry = (String, String, Option<String>);
        let (raw_entries, current_raw): (Vec<RawModelEntry>, Option<String>) =
            if let Some(model_cfg) = config_options.iter().find(|o| {
                o["id"].as_str() == Some("model") || o["category"].as_str() == Some("model")
            }) {
                (
                    flatten_select_options(&model_cfg["options"]),
                    model_cfg["currentValue"].as_str().map(str::to_owned),
                )
            } else if let Some(avail) = session_result["models"]["availableModels"].as_array() {
                let list = avail
                    .iter()
                    .filter_map(|m| {
                        let id = m["modelId"].as_str()?.trim();
                        if id.is_empty() {
                            return None;
                        }
                        let name = m["name"]
                            .as_str()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or(id);
                        let desc = m["description"]
                            .as_str()
                            .filter(|s| !s.trim().is_empty())
                            .map(str::to_owned);
                        Some((id.to_string(), name.to_string(), desc))
                    })
                    .collect();
                (
                    list,
                    session_result["models"]["currentModelId"]
                        .as_str()
                        .map(str::to_owned),
                )
            } else {
                return Vec::new();
            };

        // Collapse colon (`<family>:<level>`) and hyphen (`<family>-<level>` when `<family>` is
        // not itself listed) variants into unified `(model, efforts)` picker rows.
        let raw_ids: std::collections::HashSet<&str> =
            raw_entries.iter().map(|(id, _, _)| id.as_str()).collect();
        let mut family_levels: HashMap<String, Vec<String>> = HashMap::new();
        for (id, _, _) in &raw_entries {
            if let Some((family, sep, level)) = parse_level_model_id(id) {
                if sep == ':' || !raw_ids.contains(family) {
                    let levels = family_levels.entry(family.to_string()).or_default();
                    if !levels.iter().any(|l| l == level) {
                        levels.push(level.to_string());
                    }
                }
            }
        }

        let current_family = current_raw
            .as_deref()
            .and_then(|c| parse_level_model_id(c).map(|(f, _, _)| f))
            .or(current_raw.as_deref());

        let mut seen = BTreeMap::<String, usize>::new();
        let mut out = Vec::new();
        for (id, name, description) in &raw_entries {
            if let Some((family, sep, level)) = parse_level_model_id(id) {
                let collapse = (sep == ':' || !raw_ids.contains(family))
                    && family_levels
                        .get(family)
                        .is_some_and(|lvls| lvls.len() > 1);
                if collapse {
                    if !seen.contains_key(family) {
                        seen.insert(family.to_string(), out.len());
                        let mut ordered_efforts: Vec<String> = ANTIGRAVITY_EFFORT_LEVELS
                            .iter()
                            .filter(|l| {
                                family_levels
                                    .get(family)
                                    .is_some_and(|lvls| lvls.iter().any(|x| x == *l))
                            })
                            .map(|l| (*l).to_string())
                            .collect();
                        if ordered_efforts.is_empty() {
                            ordered_efforts = thinking_levels.clone();
                        }
                        let default_eff = default_thinking
                            .clone()
                            .or_else(|| {
                                ordered_efforts
                                    .iter()
                                    .find(|e| e.as_str() == "high")
                                    .cloned()
                            })
                            .or_else(|| ordered_efforts.first().cloned());
                        out.push(DiscoveredModel {
                            id: family.to_string(),
                            label: family_display_label(name, sep, level),
                            description: description.clone(),
                            efforts: ordered_efforts,
                            default_effort: default_eff,
                            is_default: current_family == Some(family),
                        });
                    }
                    continue;
                }
            }

            if !seen.contains_key(id) {
                seen.insert(id.clone(), out.len());
                let efforts = listed_levels(session_result, id).unwrap_or_else(|| thinking_levels.clone());
                let default_effort = default_thinking
                    .clone()
                    .filter(|level| efforts.contains(level))
                    .or_else(|| efforts.iter().find(|level| *level == "high").cloned())
                    .or_else(|| efforts.first().cloned());
                out.push(DiscoveredModel {
                    id: id.clone(),
                    label: name.clone(),
                    description: description.clone(),
                    efforts,
                    default_effort,
                    is_default: current_raw.as_deref() == Some(id.as_str())
                        || current_family == Some(id.as_str()),
                });
            }
        }
        out
    }

    fn detect_retry_notice(&self, chunk_text: &str) -> Option<String> {
        let trimmed = chunk_text.trim();
        if trimmed == "⚠ Model produced invalid output." {
            Some("Model produced invalid output.".to_string())
        } else {
            None
        }
    }

    fn is_standalone_failure_warning(&self, chunk_text: &str) -> bool {
        let trimmed = chunk_text.trim();
        !trimmed.contains('\n')
            && trimmed
                .strip_prefix('⚠')
                .map(str::trim)
                .is_some_and(is_api_error_warning_line)
    }

    fn detect_turn_failure_notice(
        &self,
        last_assistant_text: &str,
        stop_reason: &str,
    ) -> Option<String> {
        if stop_reason != "end_turn" {
            return None;
        }
        let trimmed = last_assistant_text.trim();
        if trimmed.is_empty() {
            return None;
        }
        for needle in [
            "agent executor error:",
            "failed to construct executor:",
            "Failed to rebuild agent:",
            "API key not valid. Please pass a valid API key.",
            "Agent execution error: failed to create Gemini client:",
        ] {
            if let Some(pos) = trimmed.find(needle) {
                let line = trimmed[pos..].lines().next().unwrap_or(needle).trim();
                return Some(line.to_string());
            }
        }
        if let Some(last_line) = trimmed.lines().rev().find(|l| !l.trim().is_empty()) {
            if let Some(warning) = last_line.trim().strip_prefix('⚠').map(str::trim) {
                if is_api_error_warning_line(warning) {
                    if is_invalid_request_error(warning) {
                        return Some(format_invalid_request_notice(warning));
                    }
                    return Some(warning.to_string());
                }
            } else if is_bare_invalid_request_line(last_line) {
                return Some(format_invalid_request_notice(last_line));
            }
        }
        None
    }

    fn classify_session_loss(
        &self,
        code: i64,
        message: &str,
        data: Option<&Value>,
    ) -> SessionLossDisposition {
        let data_text = data
            .and_then(|d| {
                d.as_str()
                    .map(str::to_owned)
                    .or_else(|| d["details"].as_str().map(str::to_owned))
            })
            .unwrap_or_default();
        let combined = format!("{message}\n{data_text}\ncode {code}");
        if combined.contains("Session not found:")
            || combined.contains("Failed to rebuild agent:")
            || is_corrupted_thought_signature(&combined)
            || is_placeholder_model_error(&combined)
            || is_entity_not_found_error(&combined)
        {
            SessionLossDisposition::RebuildSession
        } else {
            SessionLossDisposition::None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_http_400_invalid_argument_errors_separately_from_auth_and_context_limit() {
        for msg in [
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            "INVALID_ARGUMENT: Request contains an invalid argument.",
            "Error 400: Request contains an invalid argument.",
            "HTTP 400 Bad Request: oversized tool call batch",
            "invalid_request_error: tool_use block payload rejected",
            "status code 400: malformed function declaration",
        ] {
            assert!(is_invalid_request_error(msg));
            let classified = classify_provider_error(msg);
            assert_eq!(classified.kind, AntigravityErrorKind::InvalidRequest);
            assert_eq!(classified.status_code, Some(400));
            assert!(classified.provider_status.is_some());
            assert!(classified.message.contains("400"));
        }

        // Non-400 or unrelated numbers must not misclassify as invalid_request.
        for non_400 in [
            "Listening on port 4000",
            "INTERNAL (code 500): transient backend issue",
            "RESOURCE_EXHAUSTED (code 429): rate limited",
            "code 4001: custom diagnostic",
        ] {
            assert!(!is_invalid_request_error(non_400));
        }

        // Auth failures stay Auth, never InvalidRequest.
        let auth = classify_provider_error("INVALID_ARGUMENT (code 400): API key not valid. Please pass a valid API key.");
        assert_eq!(auth.kind, AntigravityErrorKind::Auth);
        assert!(!is_invalid_request_error("UNAUTHENTICATED (code 401): run /login"));

        // Context overflow stays ContextLimit, never InvalidRequest.
        let ctx = classify_provider_error("invalid_request_error (code 400): prompt is too long: 210000 tokens");
        assert_eq!(ctx.kind, AntigravityErrorKind::ContextLimit);
        assert!(!is_invalid_request_error("Error 400: context_length_exceeded"));

        // Poisoned thought signature stays CorruptedThoughtSignature for session rebuild.
        let sig = classify_provider_error("INVALID_ARGUMENT (code 400): Corrupted thought signature");
        assert_eq!(sig.kind, AntigravityErrorKind::CorruptedThoughtSignature);
    }

    #[test]
    fn preserves_structured_invalid_request_details_in_dialect_hooks() {
        let dialect = AntigravityDialect;

        // Standalone warning chunks are buffered cleanly rather than streamed as chat prose.
        assert!(dialect.is_standalone_failure_warning(
            "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument."
        ));
        assert!(dialect.is_standalone_failure_warning(
            "⚠ INVALID_ARGUMENT: Request contains an invalid argument."
        ));
        assert!(dialect.is_standalone_failure_warning(
            "⚠ invalid_request_error: parallel tool calls exceeded limit"
        ));
        assert!(!dialect.is_standalone_failure_warning(
            "Explaining how HTTP 400 errors work in REST APIs."
        ));

        // End-turn detection preserves structured INVALID_ARGUMENT (code 400) details.
        let exact = dialect
            .detect_turn_failure_notice(
                "Partial reply\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
                "end_turn",
            )
            .expect("should detect warning notice");
        assert_eq!(
            exact,
            "INVALID_ARGUMENT (code 400): Request contains an invalid argument."
        );

        let normalized = dialect
            .detect_turn_failure_notice(
                "⚠ Error 400: Request contains an invalid argument.",
                "end_turn",
            )
            .expect("should detect Error 400 warning");
        assert!(normalized.starts_with("INVALID_ARGUMENT (code 400):"));
        assert!(normalized.contains("Request contains an invalid argument."));

        let bare = dialect
            .detect_turn_failure_notice(
                "invalid_request_error: tool payload exceeded schema",
                "end_turn",
            )
            .expect("should detect bare invalid_request_error line");
        assert_eq!(
            bare,
            "invalid_request_error (code 400): tool payload exceeded schema"
        );

        // Normal prose discussing 400 errors must not trigger a false turn failure.
        assert!(dialect
            .detect_turn_failure_notice(
                "I fixed the HTTP 400 INVALID_ARGUMENT handler and added unit tests.",
                "end_turn",
            )
            .is_none());
    }

    #[test]
    fn session_loss_rebuilds_only_poisoned_signature_not_general_invalid_request() {
        let dialect = AntigravityDialect;
        assert_eq!(
            dialect.classify_session_loss(
                -32603,
                "INVALID_ARGUMENT (code 400): Corrupted thought signature",
                None,
            ),
            SessionLossDisposition::RebuildSession
        );
        assert_eq!(
            dialect.classify_session_loss(
                -32603,
                "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
                None,
            ),
            SessionLossDisposition::None
        );
    }

    #[test]
    fn a_profile_keeps_its_project_and_is_not_rewritten_with_what_it_says() {
        let auth = crate::agent_accounts::antigravity_login::AntigravityAuthConfig {
            auth_method: crate::agent_accounts::antigravity_login::AntigravityAuthMethod::AgentPlatform,
            gcp_project: Some(" example-project ".into()),
            gcp_location: Some("europe-west1".into()),
            ..Default::default()
        };
        let config = crate::structured_chat::acp::discovery::discovery_config(&ProviderKind::Antigravity, "local", "/bin/agy".into(), "/tmp".into(), Some(auth));
        let text = profile_settings("agent-platform", &config);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({
            "auth": { "type": "agent-platform" }, "gcp": { "project": "example-project", "location": "europe-west1" }
        }));

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("settings.json");
        write_if_changed(&file, &text);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        // The same text leaves the file alone, as its date shows.
        let long_ago = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(long_ago).unwrap();
        write_if_changed(&file, &text);
        assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), long_ago);
        write_if_changed(&file, "{}\n");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}\n");
    }
}
