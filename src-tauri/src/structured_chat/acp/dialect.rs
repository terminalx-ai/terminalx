//! Dialect & launch-spec contracts for the shared pure-Rust ACP v1/v2 engine.
//!
//! Adapted from Orca's `AcpDialect` / `AcpLaunchSpec` (MIT License) and T3 Code's
//! `AcpAdapterV2Flavor` (MIT License). Generic ACP Registry and local custom ACP
//! agents use [`super::dialects::generic::GenericAcpDialect`] with strict ACP
//! spec compliance and zero vendor workarounds; first-party harnesses override
//! only the hooks their CLI protocol requires.

use std::collections::HashMap;
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::structured_chat::provider::{
    is_accept_edits_permission_mode, is_bypass_permission_mode, is_plan_permission_mode,
    DiscoveredModel, ProviderKind, StructuredEvent, StructuredSessionConfig, SubagentState,
};
use crate::structured_chat::runtime_request::{
    ResponseCapability, RuntimeQuestionItem, RuntimeQuestionOption, RuntimeRequest,
    RuntimeRequestKind, RuntimeRequestResolution, RuntimeRequestStatus,
};

/// How the ACP protocol layer should answer a provider-to-client permission request
/// under the session's active permission mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDisposition {
    /// Surface the request to the user in the UI.
    Ask,
    /// Automatically approve once without prompting.
    AllowOnce,
    /// Automatically approve for the session without prompting.
    AllowAlways,
    /// Automatically reject without prompting.
    Deny,
}

/// How an error on `session/prompt`, `session/resume`, or `session/load` should
/// be handled when a provider drops or poisons its session state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionLossDisposition {
    /// Normal turn error — keep current session ID.
    None,
    /// Session was lost or poisoned (e.g. Antigravity `Corrupted thought signature`
    /// or `Session not found`); clear session ID so the next turn starts cleanly.
    RebuildSession,
}

/// Dialect-classified interactive request produced from an inbound JSON-RPC
/// request (`session/request_permission` or `elicitation/create`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all_fields = "snake_case")] // internal: never stored or sent
pub enum DialectRequest {
    /// User question(s) — never auto-approved even in full-access mode.
    Questions {
        title: String,
        questions: Vec<RuntimeQuestionItem>,
        /// Optional mapping for `interaction_*` permission-style questions
        /// where answering writes `{ outcome: { outcome: "selected", optionId } }`.
        interaction_option_ids: Vec<(String, String)>,
        /// True when the request arrived via `elicitation/create` (`mode: "form"`).
        is_elicitation_form: bool,
        /// Multi-select question IDs that also have a folded `<id>_other` text field.
        folded_other_fields: Vec<String>,
    },
    /// Tool approval request with an optional vendor warning on `allow_always`.
    Approval {
        title: String,
        tool_name: String,
        tool_use_id: Option<String>,
        input: Value,
        options: Vec<Value>,
        allow_always_warning: Option<String>,
    },
}

/// Dialect-mapped custom notification (outside standard `session/update`).
#[derive(Debug, Clone)]
pub enum DialectNotification {
    /// Ignore silently without emitting an unsupported error.
    Ignore,
    /// Emit one or more structured events directly.
    Events(Vec<StructuredEvent>),
}

/// Launch specification for an ACP-speaking CLI.
#[derive(Debug, Clone)]
pub struct AcpLaunchSpec {
    pub provider: ProviderKind,
    pub default_binary: &'static str,
    pub display_name: &'static str,
    pub min_version: Option<(u32, u32, u32)>,
    pub prefer_resume: bool,
    pub reactive_wakeups: bool,
    pub prompt_steers: bool,
    pub usage_ends_model_step: bool,
    pub supports_thinking_levels: bool,
    pub supports_elicitation_forms: bool,
    pub supports_subagents: bool,
    pub supports_openrouter: bool,
    pub supports_ollama_override: bool,
    /// Extra install search directories relative to `$HOME`.
    pub home_install_dirs: &'static [&'static str],
}

/// Per-harness ACP protocol dialect hooks.
pub trait AcpDialect: Send + Sync {
    /// Static launch specification & capability flags for this dialect.
    fn launch_spec(&self) -> AcpLaunchSpec;

    /// Build CLI arguments appended after any `config.extra_args`.
    fn build_args(&self, config: &StructuredSessionConfig) -> Vec<String> {
        let _ = config;
        vec!["acp".to_string()]
    }

    /// Scrub ambient credentials and inject dialect-required environment variables.
    fn configure_env(&self, cmd: &mut Command, config: &StructuredSessionConfig) {
        let _ = (cmd, config);
    }

    /// `clientCapabilities` advertised in ACP `initialize`.
    fn client_capabilities(&self) -> Value {
        json!({
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false,
            "elicitation": { "form": {} }
        })
    }

    /// Preferred ACP `protocolVersion` to propose in `initialize` (2 with v1 fallback).
    fn protocol_version(&self) -> u32 {
        2
    }

    /// Choose an ACP `authMethod` to pass to `authenticate` after `initialize`,
    /// or `None` to skip `authenticate` and open the session directly.
    fn select_auth_method(
        &self,
        advertised: &[String],
        config: &StructuredSessionConfig,
    ) -> Option<String> {
        let _ = (advertised, config);
        None
    }

    /// Optional `_meta` object passed on `session/new` / `session/resume`.
    fn session_meta(
        &self,
        init_result: &Value,
        config: &StructuredSessionConfig,
    ) -> Option<Value> {
        let _ = (init_result, config);
        None
    }

    /// Map a TerminalX permission mode (`"default"`, `"acceptEdits"`, `"auto"`,
    /// `"bypassPermissions"`, `"plan"`) onto a native ACP mode ID to pass to
    /// `session/set_mode` / `session/set_config_option`, or `None` to leave as-is.
    fn map_permission_mode(
        &self,
        desired: &str,
        advertised_modes: &[String],
    ) -> Option<String> {
        let trimmed = desired.trim();
        if let Some(exact) = advertised_modes
            .iter()
            .find(|m| m.eq_ignore_ascii_case(trimmed))
        {
            return Some(exact.clone());
        }
        let candidates: &[&str] = if is_bypass_permission_mode(trimmed) {
            &[
                "bypasspermissions",
                "bypass_permissions",
                "bypass-permissions",
                "bypass",
                "yolo",
                "full-access",
                "full_access",
                "full",
            ]
        } else if is_accept_edits_permission_mode(trimmed) {
            &[
                "acceptedits",
                "accept_edits",
                "accept-edits",
                "auto_edit",
                "auto-edit",
                "autoedit",
                "auto-accept-edits",
            ]
        } else if is_plan_permission_mode(trimmed) {
            &["plan", "readonly", "read_only", "read-only"]
        } else if matches!(
            trimmed.to_ascii_lowercase().as_str(),
            "manual" | "ask" | "default"
        ) {
            &["default", "manual", "ask", "agent", "code", "build"]
        } else {
            return None;
        };
        for candidate in candidates {
            if let Some(found) = advertised_modes
                .iter()
                .find(|m| m.trim().eq_ignore_ascii_case(candidate))
            {
                return Some(found.clone());
            }
        }
        None
    }

    /// Decide whether an incoming tool approval request should be auto-answered
    /// under `desired_mode` (`"bypassPermissions"`, `"full-access"`, `"acceptEdits"`, etc.).
    fn permission_auto_disposition(
        &self,
        desired_mode: &str,
        params: &Value,
    ) -> PermissionDisposition {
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

    /// Classify an inbound provider-to-client request (`session/request_permission`
    /// or `elicitation/create`) before falling back to standard ACP handling.
    fn classify_request(&self, method: &str, params: &Value) -> Option<DialectRequest> {
        if method == "elicitation/create" {
            return parse_standard_elicitation_form(params);
        }
        None
    }

    /// Normalize vendor-specific `rawInput` / `rawOutput` field names on
    /// `tool_call` and `tool_call_update` payloads.
    fn normalize_tool_update(&self, update: &mut Value) {
        let _ = update;
    }

    /// Whether a `tool_call` / `tool_call_update` should be surfaced on the parent
    /// timeline (false to filter relayed subagent tool calls).
    fn include_tool_call(&self, call_id: &str, raw_input: &Value) -> bool {
        let _ = (call_id, raw_input);
        true
    }

    /// Handle non-standard JSON-RPC notifications (e.g. `antigravity/session/child_update`).
    fn map_notification(&self, method: &str, params: &Value) -> Option<DialectNotification> {
        let _ = (method, params);
        None
    }

    /// Transform raw `configOptions` + `models` from `session/new` into TerminalX
    /// [`DiscoveredModel`] entries (collapsing effort-variant families if needed).
    fn extract_models(&self, session_result: &Value) -> Vec<DiscoveredModel> {
        extract_standard_acp_models(session_result)
    }

    /// Detect transient provider retry notices emitted as `agent_message_chunk` text.
    fn detect_retry_notice(&self, chunk_text: &str) -> Option<String> {
        let _ = chunk_text;
        None
    }

    /// True when a standalone `agent_message_chunk` is a provider warning error line
    /// (e.g. `⚠ NOT_FOUND (code 404): Requested entity was not found.`) that should be
    /// buffered for `detect_turn_failure_notice` without leaking into streamed chat text.
    fn is_standalone_failure_warning(&self, chunk_text: &str) -> bool {
        let _ = chunk_text;
        false
    }

    /// Detect silent executor failure notices delivered with `stopReason == "end_turn"`.
    fn detect_turn_failure_notice(
        &self,
        last_assistant_text: &str,
        stop_reason: &str,
    ) -> Option<String> {
        let _ = (last_assistant_text, stop_reason);
        None
    }

    /// Check whether a JSON-RPC error indicates a lost or poisoned session.
    fn classify_session_loss(
        &self,
        code: i64,
        message: &str,
        data: Option<&Value>,
    ) -> SessionLossDisposition {
        let _ = (code, data);
        let lower = message.to_ascii_lowercase();
        if lower.contains("session not found") || lower.contains("unknown session") {
            SessionLossDisposition::RebuildSession
        } else {
            SessionLossDisposition::None
        }
    }

    /// Validate that the agent's reported `agentInfo.version` meets minimum
    /// compatibility requirements; returns `Some(warning_or_error)` if incompatible.
    fn check_version_compatibility(&self, reported_version: Option<&str>) -> Option<String> {
        let min = self.launch_spec().min_version?;
        let raw = reported_version?;
        let parsed = parse_semver_triplet(raw)?;
        if parsed < min {
            Some(format!(
                "{} {raw} is below the minimum supported version {}.{}.{}. Please update it.",
                self.launch_spec().display_name,
                min.0,
                min.1,
                min.2
            ))
        } else {
            None
        }
    }
}

/// Extract the first `major.minor.patch` triplet from a version string such as
/// `"1.5.22"`, `"v1.5.1"`, or `"agy_acp_server_1.4.3"`.
pub fn parse_semver_triplet(version: &str) -> Option<(u32, u32, u32)> {
    let trimmed = version.trim();
    let bytes = trimmed.as_bytes();
    for start in 0..bytes.len() {
        if !bytes[start].is_ascii_digit() {
            continue;
        }
        let slice = &trimmed[start..];
        let mut parts = slice.split('.');
        let major = parts.next()?.parse::<u32>().ok()?;
        let minor = parts.next()?.parse::<u32>().ok()?;
        let patch_str: String = parts
            .next()?
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if patch_str.is_empty() {
            continue;
        }
        let patch = patch_str.parse::<u32>().ok()?;
        return Some((major, minor, patch));
    }
    None
}

/// Parse thinking/effort options from ACP `configOptions` where
/// `category == "thought_level"` or `id == "thinking_level"`.
pub fn extract_thinking_config(config_options: &[Value]) -> (Vec<String>, Option<String>) {
    let Some(opt) = config_options.iter().find(|o| {
        o["category"].as_str() == Some("thought_level")
            || o["id"].as_str() == Some("thinking_level")
            || o["id"].as_str() == Some("reasoning_effort")
    }) else {
        return (Vec::new(), None);
    };
    let current = opt["currentValue"].as_str().map(str::to_owned);
    let levels = flatten_select_options(&opt["options"])
        .into_iter()
        .map(|(v, _, _)| v)
        .collect();
    (levels, current)
}

/// Flatten ACP `configOptions[].options` (handling both flat entries and grouped
/// `{ group, name, options: [...] }` entries) into `(value, name, description)`.
pub fn flatten_select_options(options_val: &Value) -> Vec<(String, String, Option<String>)> {
    let Some(arr) = options_val.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in arr {
        if let Some(val) = entry["value"].as_str().filter(|s| !s.trim().is_empty()) {
            let name = entry["name"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(val)
                .to_string();
            let desc = entry["description"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned);
            out.push((val.to_string(), name, desc));
        } else if let Some(group_opts) = entry["options"].as_array() {
            let group_label = entry["name"].as_str().filter(|s| !s.trim().is_empty());
            for sub in group_opts {
                if let Some(val) = sub["value"].as_str().filter(|s| !s.trim().is_empty()) {
                    let base = sub["name"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(val);
                    let name = match group_label {
                        Some(g) if !base.contains(g) => format!("{base} ({g})"),
                        _ => base.to_string(),
                    };
                    let desc = sub["description"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned);
                    out.push((val.to_string(), name, desc));
                }
            }
        }
    }
    out
}

/// Standard ACP `session/new` / `session/resume` model extractor reading
/// `configOptions[id=model|category=model]` first, then legacy `models.availableModels`.
pub fn extract_standard_acp_models(session_result: &Value) -> Vec<DiscoveredModel> {
    let config_options = session_result["configOptions"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let (thinking_levels, default_thinking) = extract_thinking_config(config_options);

    if let Some(model_cfg) = config_options.iter().find(|o| {
        o["id"].as_str() == Some("model") || o["category"].as_str() == Some("model")
    }) {
        let current = model_cfg["currentValue"].as_str();
        let entries = flatten_select_options(&model_cfg["options"]);
        let mut seen = HashMap::<String, usize>::new();
        let mut out = Vec::new();
        for (value, label, description) in entries {
            if seen.contains_key(&value) {
                continue;
            }
            seen.insert(value.clone(), out.len());
            let is_default = current == Some(value.as_str());
            out.push(DiscoveredModel {
                id: value,
                label,
                description,
                efforts: thinking_levels.clone(),
                default_effort: default_thinking.clone(),
                is_default,
            });
        }
        if !out.is_empty() {
            return out;
        }
    }

    // Legacy `models.availableModels` fallback (ACP v1)
    let current_id = session_result["models"]["currentModelId"].as_str();
    let Some(avail) = session_result["models"]["availableModels"].as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in avail {
        let Some(id) = entry["modelId"].as_str().filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let label = entry["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(id)
            .to_string();
        let description = entry["description"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        out.push(DiscoveredModel {
            id: id.to_string(),
            label,
            description,
            efforts: thinking_levels.clone(),
            default_effort: default_thinking.clone(),
            is_default: current_id == Some(id),
        });
    }
    out
}

/// Parse an ACP `elicitation/create` (`mode: "form"`, or omitted `mode` per spec
/// default) JSON Schema request into a [`DialectRequest::Questions`].
pub fn parse_standard_elicitation_form(params: &Value) -> Option<DialectRequest> {
    if let Some(mode) = params.get("mode").and_then(Value::as_str) {
        if mode != "form" {
            return None;
        }
    }
    let props = params["requestedSchema"]["properties"].as_object()?;
    let title = params["message"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Agent question")
        .to_string();

    // Detect `<id>_other` free-text companion fields and fold them into the parent question.
    let mut other_fields = Vec::new();
    for (key, schema) in props {
        if let Some(base) = key.strip_suffix("_other") {
            if props.contains_key(base) && schema["type"].as_str() == Some("string") {
                other_fields.push(base.to_string());
            }
        }
    }

    let mut keys: Vec<&String> = props
        .keys()
        .filter(|k| {
            !k.strip_suffix("_other")
                .is_some_and(|base| other_fields.iter().any(|o| o == base))
        })
        .collect();

    // Numeric-sort `q1, q2, ..., q10` when all keys follow the `q<N>` pattern.
    let all_q_num = !keys.is_empty()
        && keys
            .iter()
            .all(|k| k.strip_prefix('q').and_then(|n| n.parse::<u32>().ok()).is_some());
    if all_q_num {
        keys.sort_by_key(|k| k.strip_prefix('q').and_then(|n| n.parse::<u32>().ok()).unwrap_or(0));
    } else {
        keys.sort();
    }

    let mut questions = Vec::new();
    for (idx, key) in keys.into_iter().enumerate() {
        let field = &props[key];
        let prompt = field["title"]
            .as_str()
            .or_else(|| field["description"].as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(key)
            .to_string();
        let multi_select = field["type"].as_str() == Some("array");
        let enum_values: Vec<String> = if multi_select {
            field["items"]["enum"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        } else {
            field["enum"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        };
        let options = enum_values
            .into_iter()
            .map(|label| RuntimeQuestionOption {
                label,
                description: None,
            })
            .collect::<Vec<_>>();
        let has_other = other_fields.iter().any(|o| o == key);
        let free_text = options.is_empty() || has_other;
        questions.push(RuntimeQuestionItem {
            id: key.clone(),
            prompt,
            header: Some(format!("Question {}", idx + 1)),
            multi_select,
            options,
            free_text,
            secret: false,
        });
    }

    if questions.is_empty() {
        return None;
    }

    Some(DialectRequest::Questions {
        title,
        questions,
        interaction_option_ids: Vec::new(),
        is_elicitation_form: true,
        folded_other_fields: other_fields,
    })
}

/// Returns true when an ACP `tool_call` or `tool_call_update` payload names an
/// interactive `ask_question` / `ask_user_question` tool.
pub fn is_ask_question_tool(update: &Value) -> bool {
    let name = update["name"].as_str().unwrap_or("");
    let title_raw = update["title"].as_str().unwrap_or("");
    matches!(name, "ask_question" | "ask_user_question")
        || title_raw.contains("ask_question")
        || title_raw.contains("ask_user_question")
}

/// Parse an un-elicited ACP `ask_question` / `ask_user_question` tool-call
/// update payload (`args.questions` or `rawInput.questions`) into structured
/// [`RuntimeQuestionItem`] entries so the UI can surface a question card even
/// when an ACP server (such as `agy acp 1.5.x`) pauses the tool in
/// `status: "pending"` without sending `elicitation/create`.
///
/// `known_ask_call` is true when the preceding `tool_call` for the same
/// `toolCallId` already identified this call as `ask_question` /
/// `ask_user_question` (handling updates that omit `name` / `title`).
pub fn parse_tool_ask_questions(
    update: &Value,
    known_ask_call: bool,
) -> Option<(String, Vec<RuntimeQuestionItem>)> {
    if !known_ask_call && !is_ask_question_tool(update) {
        return None;
    }
    let arr = update["rawInput"]["questions"]
        .as_array()
        .or_else(|| update["args"]["questions"].as_array())?;
    let mut questions = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let prompt = item["question"]
            .as_str()
            .or_else(|| item["prompt"].as_str())
            .or_else(|| item["title"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())?
            .to_string();
        let multi_select = item["is_multi_select"]
            .as_bool()
            .or_else(|| item["multiSelect"].as_bool())
            .or_else(|| item["multi_select"].as_bool())
            .unwrap_or(false);
        let header = item["header"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| Some(format!("Question {}", idx + 1)));
        let options = item["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|opt| {
                if let Some(label) = opt.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(RuntimeQuestionOption {
                        label: label.to_string(),
                        description: None,
                    })
                } else {
                    let label = opt["label"]
                        .as_str()
                        .or_else(|| opt["name"].as_str())
                        .or_else(|| opt["value"].as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?;
                    let description = opt["description"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    Some(RuntimeQuestionOption {
                        label: label.to_string(),
                        description,
                    })
                }
            })
            .collect::<Vec<_>>();
        questions.push(RuntimeQuestionItem {
            id: format!("q{}", idx + 1),
            prompt,
            header,
            multi_select,
            options,
            free_text: true,
            secret: false,
        });
    }
    if questions.is_empty() {
        return None;
    }
    let card_title = questions
        .first()
        .map(|q| q.prompt.clone())
        .unwrap_or_else(|| "Agent question".to_string());
    Some((card_title, questions))
}

/// Build a [`RuntimeRequest`] from a [`DialectRequest`].
pub fn build_runtime_request(
    request_id: String,
    session_key: String,
    provider_session_id: String,
    dialect_req: &DialectRequest,
    now_ms: u64,
) -> RuntimeRequest {
    match dialect_req {
        DialectRequest::Questions {
            title, questions, ..
        } => RuntimeRequest {
            request_id,
            session_key,
            kind: RuntimeRequestKind::Question,
            status: RuntimeRequestStatus::Pending,
            capability: ResponseCapability::Live {
                provider_session_id,
            },
            title: title.clone(),
            tool_name: None,
            tool_use_id: None,
            input: json!({}),
            questions: questions.clone(),
            can_allow_session: false,
            created_at_ms: now_ms,
            resolved_at_ms: None,
            cancel_reason: None,
        },
        DialectRequest::Approval {
            title,
            tool_name,
            tool_use_id,
            input,
            options,
            allow_always_warning,
        } => {
            let can_session = options
                .iter()
                .any(|o| o["kind"].as_str() == Some("allow_always"));
            let full_title = match allow_always_warning {
                Some(warn) if !warn.is_empty() => format!("{title} (Warning: {warn})"),
                _ => title.clone(),
            };
            RuntimeRequest {
                request_id,
                session_key,
                kind: RuntimeRequestKind::Approval,
                status: RuntimeRequestStatus::Pending,
                capability: ResponseCapability::Live {
                    provider_session_id,
                },
                title: full_title,
                tool_name: Some(tool_name.clone()),
                tool_use_id: tool_use_id.clone(),
                input: input.clone(),
                questions: Vec::new(),
                can_allow_session: can_session,
                created_at_ms: now_ms,
                resolved_at_ms: None,
                cancel_reason: None,
            }
        }
    }
}

/// Serialize a [`RuntimeRequestResolution`] back into an ACP JSON-RPC response
/// for either `elicitation/create` forms, `interaction_*` permission questions,
/// or standard `session/request_permission`.
pub fn encode_request_response(
    wire_id: Value,
    dialect_req: &DialectRequest,
    resolution: &RuntimeRequestResolution,
) -> Value {
    match dialect_req {
        DialectRequest::Questions {
            is_elicitation_form: true,
            folded_other_fields,
            questions,
            ..
        } => match resolution {
            RuntimeRequestResolution::Answers { answers } => {
                let mut content = serde_json::Map::new();
                for q in questions {
                    if let Some(raw) = answers.get(&q.id).or_else(|| answers.get(&q.prompt)) {
                        let has_other = folded_other_fields.iter().any(|f| f == &q.id);
                        if q.multi_select {
                            let offered: Vec<&str> =
                                q.options.iter().map(|o| o.label.as_str()).collect();
                            let parts: Vec<&str> = raw
                                .split(',')
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .collect();
                            let mut selected = Vec::new();
                            let mut custom = Vec::new();
                            for part in parts {
                                if offered.contains(&part) {
                                    selected.push(Value::String(part.to_string()));
                                } else {
                                    custom.push(part);
                                }
                            }
                            if !selected.is_empty() {
                                content.insert(q.id.clone(), Value::Array(selected));
                            }
                            if has_other && !custom.is_empty() {
                                content.insert(
                                    format!("{}_other", q.id),
                                    Value::String(custom.join("\n")),
                                );
                            }
                        } else if has_other
                            && !q.options.is_empty()
                            && !q.options.iter().any(|o| o.label == *raw)
                        {
                            content.insert(
                                format!("{}_other", q.id),
                                Value::String(raw.clone()),
                            );
                        } else {
                            content.insert(q.id.clone(), Value::String(raw.clone()));
                        }
                    }
                }
                json!({
                    "jsonrpc": "2.0",
                    "id": wire_id,
                    "result": { "action": "accept", "content": Value::Object(content) }
                })
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": wire_id,
                "result": { "action": "cancel" }
            }),
        },
        DialectRequest::Questions {
            is_elicitation_form: false,
            interaction_option_ids,
            ..
        } => {
            let outcome = match resolution {
                RuntimeRequestResolution::Answers { answers } => {
                    let picked = answers.values().next().and_then(|ans| {
                        interaction_option_ids
                            .iter()
                            .find(|(opt_id, label)| opt_id == ans || label == ans)
                            .map(|(opt_id, _)| opt_id.clone())
                    });
                    match picked {
                        Some(option_id) => json!({ "outcome": "selected", "optionId": option_id }),
                        None => json!({ "outcome": "cancelled" }),
                    }
                }
                _ => json!({ "outcome": "cancelled" }),
            };
            json!({
                "jsonrpc": "2.0",
                "id": wire_id,
                "result": { "outcome": outcome }
            })
        }
        DialectRequest::Approval { options, .. } => {
            let outcome = match resolution {
                RuntimeRequestResolution::AllowOnce => {
                    match find_permission_option_id(options, &["allow_once", "allow", "allow_always"])
                    {
                        Some(id) => json!({ "outcome": "selected", "optionId": id }),
                        None => json!({ "outcome": "cancelled" }),
                    }
                }
                RuntimeRequestResolution::AllowSession => {
                    match find_permission_option_id(options, &["allow_always", "allow_once", "allow"])
                    {
                        Some(id) => json!({ "outcome": "selected", "optionId": id }),
                        None => json!({ "outcome": "cancelled" }),
                    }
                }
                RuntimeRequestResolution::Deny { .. }
                | RuntimeRequestResolution::Answers { .. } => {
                    match find_permission_option_id(options, &["reject_once", "reject_always", "deny"])
                    {
                        Some(id) => json!({ "outcome": "selected", "optionId": id }),
                        None => json!({ "outcome": "cancelled" }),
                    }
                }
            };
            json!({
                "jsonrpc": "2.0",
                "id": wire_id,
                "result": { "outcome": outcome }
            })
        }
    }
}

fn is_reject_permission_option(opt: &Value) -> bool {
    let contains_deny_word = |text: &str| {
        let lower = text.trim().to_ascii_lowercase();
        lower == "no"
            || lower.contains("reject")
            || lower.contains("deny")
            || lower.contains("cancel")
            || lower.contains("decline")
            || lower.contains("disallow")
            || lower.contains("abort")
    };
    if let Some(kind) = opt["kind"].as_str().filter(|s| !s.trim().is_empty()) {
        return contains_deny_word(kind);
    }
    opt["optionId"]
        .as_str()
        .is_some_and(contains_deny_word)
        || opt["name"].as_str().is_some_and(contains_deny_word)
}

pub fn find_permission_option_id(options: &[Value], preferred_kinds: &[&str]) -> Option<String> {
    fn non_empty_id(o: &Value) -> Option<&str> {
        o["optionId"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
    }
    // 1. Prefer explicit `kind` match in priority order (case-insensitive).
    for kind in preferred_kinds {
        if let Some(id) = options.iter().find_map(|o| {
            o["kind"]
                .as_str()
                .is_some_and(|k| k.trim().eq_ignore_ascii_case(kind))
                .then(|| non_empty_id(o))
                .flatten()
        }) {
            return Some(id.to_string());
        }
    }
    // 2. Fallback for servers omitting `kind`: match `optionId` or `name` against preferred kinds.
    for kind in preferred_kinds {
        if let Some(id) = options.iter().find_map(|o| {
            let matches_id = o["optionId"]
                .as_str()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case(kind));
            let matches_name = o["name"]
                .as_str()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case(kind));
            (matches_id || matches_name)
                .then(|| non_empty_id(o))
                .flatten()
        }) {
            return Some(id.to_string());
        }
    }
    // 3. For allow resolutions where `kind` is omitted or non-standard, pick the
    //    first non-reject / non-deny option with a valid `optionId`.
    if preferred_kinds
        .iter()
        .any(|k| k.to_ascii_lowercase().starts_with("allow"))
    {
        if let Some(id) = options
            .iter()
            .filter(|o| !is_reject_permission_option(o))
            .find_map(non_empty_id)
        {
            return Some(id.to_string());
        }
    }
    None
}

/// Helper to parse a child subagent state string.
pub fn parse_subagent_state(s: &str) -> SubagentState {
    match s.trim().to_ascii_lowercase().as_str() {
        "working" | "running" | "in_progress" => SubagentState::Working,
        "idle" | "waiting" => SubagentState::Idle,
        "completed" | "done" | "finished" => SubagentState::Completed,
        "failed" | "error" => SubagentState::Failed,
        _ => SubagentState::Stopped,
    }
}
