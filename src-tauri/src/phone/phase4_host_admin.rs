//! Phase 4 (PRO-641) Phone RPC handlers: Host & Project Admin (`hostAdmin: 1`)
//! and extended `mac.settings` / `mac.setSettings`.
//!
//! Security invariants:
//! - Every request struct enforces `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! - Responses use `camelCase`.
//! - NEVER leak API keys, OAuth tokens, Keychain items, device tokens/public keys,
//!   or raw host absolute paths.
//! - `devices.revoke` refuses revoking the caller's own device (use `pairing.forget`).

use std::path::Path;

use anyhow::{bail, Result};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};

use crate::action_runner::{self, ActionRun, RunOptions};
use crate::agent_accounts::{self, auto_switch, Account, AgentAccounts, Kind as AccountKind};
use crate::local_runtime::mobile::model::{DeviceEntry, DeviceProvenance, DeviceScope, PairingTransport};
use crate::local_runtime::mobile::Grant;
use crate::remote::protocol::RpcError;
use crate::session::SessionManager;
use crate::status::usage::UsageSnapshot;
use crate::store::{self, index, projects};
use crate::workspace_setup::{self, Setup, Status as SetupStatus};

use super::phase3_bots::decode_runtime_err;
use super::registry::DeviceRegistry;
use super::rpc::{no_params, parse_params, MobileConnection, MobileRuntime, PhoneRpcError};

const RPC_TAG_PREFIX: &str = "__phone_rpc_err__:";
const MAX_ACTION_PREVIEW_CHARS: usize = 512;
const MAX_SETUP_LOG_TAIL_BYTES: usize = 16 * 1024;
const ALLOWED_DEFAULT_AGENTS: &[&str] = &["claude", "codex", "antigravity", "gemini", "opencode", "copilot", "kimi"];
const ALLOWED_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn tag_err(code: &'static str, msg: impl Into<String>) -> anyhow::Error {
    anyhow::anyhow!("{RPC_TAG_PREFIX}{code}:{}", msg.into())
}

fn sanitize_text(raw: &str, extra_path: Option<&str>) -> String {
    let mut out = raw.to_string();
    if let Some(p) = extra_path.filter(|s| !s.is_empty()) {
        out = out.replace(p, "<workspace>");
    }
    if let Some(home) = dirs::home_dir() {
        let home_str = home.to_string_lossy();
        if !home_str.is_empty() {
            out = out.replace(home_str.as_ref(), "~");
        }
    }
    if let Ok(root) = store::root() {
        let root_str = root.to_string_lossy();
        if !root_str.is_empty() {
            out = out.replace(root_str.as_ref(), "<terminalx>");
        }
    }
    out
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn tail_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

fn project_basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("Project")
        .to_string()
}

// ---------------------------------------------------------------------------
// Extended `mac.settings` & `mac.setSettings`
// ---------------------------------------------------------------------------

/// Deserialize a tri-state JSON field:
/// - omitted => `None` (no change)
/// - `null`  => `Some(None)` (explicitly clear)
/// - `"foo"` => `Some(Some("foo"))` (set value)
fn deserialize_nullable_string<'de, D>(deserializer: D) -> std::result::Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MacSettingsPatch {
    #[serde(default)]
    pub(crate) native_codex: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pub(crate) default_agent: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pub(crate) default_model: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pub(crate) default_effort: Option<Option<String>>,
    #[serde(default)]
    pub(crate) data_privacy_mode: Option<bool>,
}

impl MacSettingsPatch {
    pub(crate) fn into_call(self) -> Result<Value> {
        let mut obj = serde_json::Map::new();
        if let Some(native_codex) = self.native_codex {
            obj.insert("nativeCodex".into(), json!(native_codex));
        }
        if let Some(default_agent) = self.default_agent {
            if let Some(ref agent) = default_agent {
                let trimmed = agent.trim();
                if !trimmed.is_empty()
                    && !ALLOWED_DEFAULT_AGENTS.contains(&trimmed)
                    && !trimmed.starts_with("acp:")
                {
                    return Err(rpc_err(RpcError::invalid(
                        "defaultAgent must be a supported agent identifier",
                    )));
                }
                obj.insert(
                    "defaultAgent".into(),
                    if trimmed.is_empty() { Value::Null } else { json!(trimmed) },
                );
            } else {
                obj.insert("defaultAgent".into(), Value::Null);
            }
        }
        if let Some(default_model) = self.default_model {
            if let Some(ref model) = default_model {
                let trimmed = model.trim();
                if trimmed.len() > 160 || trimmed.chars().any(char::is_control) {
                    return Err(rpc_err(RpcError::invalid("invalid defaultModel")));
                }
                obj.insert(
                    "defaultModel".into(),
                    if trimmed.is_empty() { Value::Null } else { json!(trimmed) },
                );
            } else {
                obj.insert("defaultModel".into(), Value::Null);
            }
        }
        if let Some(default_effort) = self.default_effort {
            if let Some(ref effort) = default_effort {
                let trimmed = effort.trim();
                if !trimmed.is_empty() && !ALLOWED_EFFORTS.contains(&trimmed) {
                    return Err(rpc_err(RpcError::invalid(
                        "defaultEffort must be one of low, medium, high, xhigh, or max",
                    )));
                }
                obj.insert(
                    "defaultEffort".into(),
                    if trimmed.is_empty() { Value::Null } else { json!(trimmed) },
                );
            } else {
                obj.insert("defaultEffort".into(), Value::Null);
            }
        }
        if let Some(data_privacy_mode) = self.data_privacy_mode {
            obj.insert("dataPrivacyMode".into(), json!(data_privacy_mode));
        }
        Ok(Value::Object(obj))
    }
}

fn read_default_launch() -> (Option<String>, Option<String>, Option<String>) {
    let Ok(root) = store::root() else {
        return (None, None, None);
    };
    let Ok(Some(doc)) = store::read_json::<Value>(&root.join("model-loadouts.json")) else {
        return (None, None, None);
    };
    if let Some(launch) = doc.get("defaultLaunch").and_then(Value::as_object) {
        let agent = launch
            .get("agent")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let model = launch
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let effort = launch
            .get("effort")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if agent.is_some() || model.is_some() || effort.is_some() {
            return (agent, model, effort);
        }
    }
    let slots = doc
        .as_array()
        .or_else(|| doc.get("slots").and_then(Value::as_array))
        .or_else(|| doc.get("favouriteModelSlots").and_then(Value::as_array));
    if let Some(slot) = slots.and_then(|arr| arr.iter().find(|s| s.get("isDefault") == Some(&json!(true)))) {
        let agent = slot
            .get("harness")
            .or_else(|| slot.get("agent"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let model = slot
            .get("modelId")
            .or_else(|| slot.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let effort = slot
            .get("effort")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        return (agent, model, effort);
    }
    (None, None, None)
}

fn write_default_launch(
    agent_patch: Option<Option<String>>,
    model_patch: Option<Option<String>>,
    effort_patch: Option<Option<String>>,
) -> Result<()> {
    let root = store::root()?;
    let path = root.join("model-loadouts.json");
    let existing = store::read_json::<Value>(&path)?.unwrap_or_else(|| json!({}));
    let mut doc = match existing {
        Value::Object(map) => map,
        Value::Array(arr) => {
            let mut map = serde_json::Map::new();
            map.insert("slots".into(), Value::Array(arr));
            map
        }
        _ => serde_json::Map::new(),
    };
    let (cur_agent, cur_model, cur_effort) = read_default_launch();
    let next_agent = agent_patch.unwrap_or(cur_agent);
    let next_model = model_patch.unwrap_or(cur_model);
    let next_effort = effort_patch.unwrap_or(cur_effort);

    if next_agent.is_none() && next_model.is_none() && next_effort.is_none() {
        doc.remove("defaultLaunch");
    } else {
        let mut launch = serde_json::Map::new();
        if let Some(a) = next_agent {
            launch.insert("agent".into(), json!(a));
        }
        if let Some(m) = next_model {
            launch.insert("model".into(), json!(m));
        }
        if let Some(e) = next_effort {
            launch.insert("effort".into(), json!(e));
        }
        doc.insert("defaultLaunch".into(), Value::Object(launch));
    }
    store::write_json(&path, &Value::Object(doc))
}

/// Build the extended phone-visible settings snapshot (100% backwards-compatible
/// with callers that only read `nativeCodex`).
pub(crate) fn phone_settings_snapshot(settings: &store::settings::Settings) -> Value {
    let (default_agent, default_model, default_effort) = read_default_launch();
    let privacy = crate::data_privacy::status_current();
    json!({
        "nativeCodex": settings.experimental.native_codex,
        "defaultAgent": default_agent,
        "defaultModel": default_model,
        "defaultEffort": default_effort,
        "dataPrivacyMode": privacy.enabled,
        "dataPrivacyManaged": privacy.managed,
    })
}

/// Apply an extended `setSettings` patch on the local runtime owner.
pub(crate) fn apply_phone_settings_patch(manager: &SessionManager, params: &Value) -> Result<Value> {
    let mut settings = store::settings::load();
    let mut experimental_changed = false;
    let mut settings_changed = false;

    if let Some(val) = params.get("nativeCodex") {
        let native_codex = val
            .as_bool()
            .ok_or_else(|| tag_err("invalid", "nativeCodex must be true or false"))?;
        settings.experimental.native_codex = native_codex;
        experimental_changed = true;
    }

    let agent_patch = params.get("defaultAgent").map(|v| v.as_str().map(str::to_string));
    let model_patch = params.get("defaultModel").map(|v| v.as_str().map(str::to_string));
    let effort_patch = params.get("defaultEffort").map(|v| v.as_str().map(str::to_string));
    if agent_patch.is_some() || model_patch.is_some() || effort_patch.is_some() {
        write_default_launch(agent_patch, model_patch, effort_patch)?;
        settings_changed = true;
    }

    if let Some(val) = params.get("dataPrivacyMode") {
        let enabled = val
            .as_bool()
            .ok_or_else(|| tag_err("invalid", "dataPrivacyMode must be true or false"))?;
        crate::data_privacy::set_preference(enabled)
            .map_err(|err| tag_err("forbidden", err.to_string()))?;
        settings_changed = true;
    }

    if experimental_changed {
        store::settings::save(&settings)?;
        manager
            .sink()
            .emit("experimental_settings_changed", &settings.experimental.clone().supported_only());
    }
    if settings_changed {
        manager.sink().emit("settings_file_changed", &json!({}));
    }

    Ok(phone_settings_snapshot(&settings))
}

// ---------------------------------------------------------------------------
// Actions (`actions.list`, `actions.states`, `actions.run`)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActionsListParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionIdParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActionsRunParams {
    session_id: String,
    action_id: String,
    #[serde(default)]
    restart: Option<bool>,
}

fn sanitize_action_run(run: &ActionRun) -> Value {
    json!({
        "sessionId": run.session_id,
        "actionId": run.action_id,
        "name": run.name,
        "runId": run.pane_id,
        "state": run.state,
        "exitCode": run.exit_code,
        "started": run.started,
        "ended": run.ended,
    })
}

pub(crate) fn actions_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: ActionsListParams = parse_params(params)?;
    let project_path = if let Some(pid) = params.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let proj = projects::by_public_id(pid)
            .map_err(|_| rpc_err(RpcError::not_found("project not found")))?;
        proj.path
    } else if let Some(sid) = params.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let session = index::get(sid)
            .map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
        connection.remember_active_session(sid);
        session.project_path
    } else {
        return Err(rpc_err(RpcError::invalid("sessionId or projectId is required")));
    };

    let canonical = |p: &Path| crate::paths::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let target_canon = canonical(Path::new(&project_path));
    let (all_projects, _) = projects::list().unwrap_or_default();
    let matched = all_projects
        .into_iter()
        .find(|p| canonical(Path::new(&p.path)) == target_canon);

    let project_id = projects::public_id(&project_path);
    let project_name = matched
        .as_ref()
        .map(|p| p.name.clone())
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| project_basename(&project_path));
    let actions: Vec<Value> = matched
        .map(|p| p.actions)
        .unwrap_or_default()
        .into_iter()
        .map(|a| {
            json!({
                "id": a.id,
                "name": a.name,
                "icon": a.icon,
                "commandPreview": truncate_chars(&a.command, MAX_ACTION_PREVIEW_CHARS),
                "runAfterSetup": a.run_after_setup,
                "concurrent": a.concurrent,
                "hidden": a.hidden,
            })
        })
        .collect();

    Ok(json!({
        "projectId": project_id,
        "projectName": project_name,
        "actions": actions,
    }))
}

pub(crate) fn actions_states(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: SessionIdParams = parse_params(params)?;
    let sid = params.session_id.trim();
    if sid.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId is required")));
    }
    index::get(sid).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(sid);
    connection
        .call("hostAdmin", json!({ "operation": "actionsStates", "sessionId": sid }))
        .map_err(decode_runtime_err)
}

pub(crate) fn actions_run(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: ActionsRunParams = parse_params(params)?;
    let sid = params.session_id.trim();
    let aid = params.action_id.trim();
    if sid.is_empty() || aid.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId and actionId are required")));
    }
    index::get(sid).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(sid);
    connection
        .call(
            "hostAdmin",
            json!({
                "operation": "actionsRun",
                "sessionId": sid,
                "actionId": aid,
                "restart": params.restart.unwrap_or(false),
            }),
        )
        .map_err(decode_runtime_err)
}

// ---------------------------------------------------------------------------
// Setup Script (`setup.status`, `setup.rerun`)
// ---------------------------------------------------------------------------

fn format_setup_status(
    manager: &SessionManager,
    session_id: &str,
    entry: &index::SessionEntry,
    setup: Option<Setup>,
) -> Value {
    let saved_script = workspace_setup::saved_script(&entry.project_path);
    let has_script = saved_script.as_deref().is_some_and(|s| !s.trim().is_empty());
    let script_preview = saved_script
        .as_deref()
        .map(|s| truncate_chars(s, MAX_ACTION_PREVIEW_CHARS));
    // On another repository's code its hooks and files wait too, with or without a script.
    let can_rerun = (has_script || crate::outside_code::held(entry))
        && !entry.worktree_removed
        && entry.worktree_name.is_some()
        && entry.cwd != entry.project_path;

    let Some(setup) = setup else {
        return json!({
            "sessionId": session_id,
            "hasScript": has_script,
            "scriptPreview": script_preview,
            "status": "none",
            "exitCode": Value::Null,
            "error": Value::Null,
            "hasPane": false,
            "canRerun": can_rerun,
            "logTail": Value::Null,
        });
    };

    let status_label = match setup.status {
        SetupStatus::Pending => "pending",
        SetupStatus::Running => "running",
        SetupStatus::Stopping => "stopping",
        SetupStatus::Stopped => "stopped",
        SetupStatus::Succeeded => "succeeded",
        SetupStatus::Failed => "failed",
    };
    let log_tail = workspace_setup::log(manager, session_id, &setup.pane_id)
        .ok()
        .filter(|s| !s.is_empty())
        .map(|s| {
            let clean = sanitize_text(&s, Some(&entry.cwd));
            tail_bytes(&clean, MAX_SETUP_LOG_TAIL_BYTES)
        });
    let active = matches!(
        setup.status,
        SetupStatus::Pending | SetupStatus::Running | SetupStatus::Stopping
    );

    json!({
        "sessionId": session_id,
        "hasScript": has_script,
        "scriptPreview": script_preview,
        "status": status_label,
        "exitCode": setup.exit_code,
        "error": setup.error.as_deref().map(|e| sanitize_text(e, Some(&entry.cwd))),
        "hasPane": setup.has_pane,
        "canRerun": can_rerun && !active,
        "logTail": log_tail,
    })
}

pub(crate) fn setup_status(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: SessionIdParams = parse_params(params)?;
    let sid = params.session_id.trim();
    if sid.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId is required")));
    }
    index::get(sid).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(sid);
    connection
        .call("hostAdmin", json!({ "operation": "setupStatus", "sessionId": sid }))
        .map_err(decode_runtime_err)
}

pub(crate) fn setup_rerun(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: SessionIdParams = parse_params(params)?;
    let sid = params.session_id.trim();
    if sid.is_empty() {
        return Err(rpc_err(RpcError::invalid("sessionId is required")));
    }
    index::get(sid).map_err(|_| rpc_err(RpcError::not_found("session not found")))?;
    connection.remember_active_session(sid);
    connection
        .call("hostAdmin", json!({ "operation": "setupRerun", "sessionId": sid }))
        .map_err(decode_runtime_err)
}

// ---------------------------------------------------------------------------
// Agent Accounts (`accounts.list`, `accounts.setDefault`, `accounts.setAutoSwitch`)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountsListParams {
    #[serde(default)]
    provider: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountsSetDefaultParams {
    provider: String,
    account_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutoSwitchPickParam {
    id: String,
    #[serde(rename = "use")]
    used: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountsSetAutoSwitchParams {
    provider: String,
    enabled: bool,
    #[serde(default)]
    threshold: Option<u8>,
    #[serde(default)]
    order: Option<auto_switch::Order>,
    #[serde(default)]
    notify_switch: Option<bool>,
    #[serde(default)]
    notify_none_left: Option<bool>,
    #[serde(default)]
    account_ids: Option<Vec<AutoSwitchPickParam>>,
}

fn validate_provider(provider: &str) -> Result<&'static str> {
    match provider.trim() {
        "claude" => Ok("claude"),
        "codex" => Ok("codex"),
        _ => Err(rpc_err(RpcError::invalid(
            "provider must be \"claude\" or \"codex\"",
        ))),
    }
}

fn rate_limit_for_account(
    snapshot: Option<&UsageSnapshot>,
    provider: &str,
    account: &Account,
) -> (&'static str, Option<f32>, Option<i64>) {
    let Some(snap) = snapshot else {
        return ("unknown", None, None);
    };
    let windows = snap
        .accounts
        .iter()
        .find(|a| a.agent == provider && a.usage.account_id == account.id)
        .map(|a| a.usage.windows.as_slice())
        .or(account.local.then_some(snap.windows.as_slice()));
    let Some(windows) = windows else {
        return ("unknown", None, None);
    };
    let matching: Vec<_> = windows
        .iter()
        .filter(|w| w.agent == provider && !w.stale)
        .collect();
    if matching.is_empty() {
        return ("unknown", None, None);
    }
    let highest = matching
        .iter()
        .map(|w| w.used_percent)
        .fold(f32::NEG_INFINITY, f32::max);
    let next_reset = matching.iter().filter_map(|w| w.resets_at).min();
    let status = if highest >= 99.5 {
        "limited"
    } else if highest >= 80.0 {
        "near_limit"
    } else {
        "ok"
    };
    (status, Some(highest), next_reset)
}

fn format_provider_accounts(view: &AgentAccounts, snapshot: Option<&UsageSnapshot>) -> Value {
    let included: std::collections::HashMap<&str, bool> = view
        .auto_switch
        .accounts
        .iter()
        .map(|a| (a.id.as_str(), a.used))
        .collect();
    let accounts: Vec<Value> = view
        .accounts
        .iter()
        .map(|acct| {
            let (rate_status, highest_pct, next_reset) =
                rate_limit_for_account(snapshot, view.agent, acct);
            let auto_included = included
                .get(acct.id.as_str())
                .copied()
                .unwrap_or(acct.kind == AccountKind::Subscription);
            json!({
                "id": acct.id,
                "provider": view.agent,
                "kind": acct.kind,
                "label": acct.label,
                "email": acct.email,
                "organization": acct.organization,
                "plan": acct.plan,
                "isDefault": acct.is_default,
                "isLocal": acct.local,
                "missing": acct.missing,
                "autoSwitchIncluded": auto_included,
                "rateLimitStatus": rate_status,
                "highestUsedPercent": highest_pct,
                "nextResetAt": next_reset,
            })
        })
        .collect();

    json!({
        "provider": view.agent,
        "defaultAccountId": view.default_account,
        "autoSwitch": {
            "offered": view.auto_switch.offered,
            "enabled": view.auto_switch.setting.enabled,
            "threshold": view.auto_switch.setting.threshold,
            "order": view.auto_switch.setting.order,
            "notifySwitch": view.auto_switch.setting.notify_switch,
            "notifyNoneLeft": view.auto_switch.setting.notify_none_left,
        },
        "accounts": accounts,
    })
}

pub(crate) fn accounts_list(connection: &MobileConnection, params: Value) -> Result<Value> {
    let params: AccountsListParams = parse_params(params)?;
    let providers_to_read: Vec<&'static str> = match params.provider.as_deref() {
        Some(raw) => vec![validate_provider(raw)?],
        None => vec!["claude", "codex"],
    };
    // Best-effort live quota snapshot from runtime owner for rate-limit badges.
    let usage_snapshot: Option<UsageSnapshot> = connection
        .call("hostAdmin", json!({ "operation": "usageSnapshot" }))
        .ok()
        .and_then(|v| serde_json::from_value(v).ok());

    let mut providers = Vec::with_capacity(providers_to_read.len());
    for provider in providers_to_read {
        if let Ok(view) = agent_accounts::list(provider) {
            providers.push(format_provider_accounts(&view, usage_snapshot.as_ref()));
        }
    }
    Ok(json!({ "providers": providers }))
}

pub(crate) fn accounts_set_default(params: Value) -> Result<Value> {
    let params: AccountsSetDefaultParams = parse_params(params)?;
    let provider = validate_provider(&params.provider)?;
    let project_path = match params.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => Some(
            projects::by_public_id(pid)
                .map_err(|_| rpc_err(RpcError::not_found("project not found")))?
                .path,
        ),
        None => None,
    };
    let account_id = params
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let updated = agent_accounts::set_default(provider, account_id, project_path.as_deref())
        .map_err(|err| rpc_err(RpcError::invalid(sanitize_text(&err.to_string(), None))))?;
    Ok(json!({
        "provider": provider,
        "defaultAccountId": updated.default_account,
        "projectId": params.project_id,
    }))
}

pub(crate) fn accounts_set_auto_switch(params: Value) -> Result<Value> {
    let params: AccountsSetAutoSwitchParams = parse_params(params)?;
    let provider = validate_provider(&params.provider)?;
    if let Some(threshold) = params.threshold {
        if !(auto_switch::MIN_THRESHOLD..=auto_switch::MAX_THRESHOLD).contains(&threshold) {
            return Err(rpc_err(RpcError::invalid(format!(
                "threshold must be between {} and {}",
                auto_switch::MIN_THRESHOLD,
                auto_switch::MAX_THRESHOLD
            ))));
        }
    }

    let current = agent_accounts::list(provider)
        .map_err(|err| rpc_err(RpcError::internal(sanitize_text(&err.to_string(), None))))?;
    let mut setting = current.auto_switch.setting;
    setting.enabled = params.enabled;
    if let Some(threshold) = params.threshold {
        setting.threshold = threshold;
    }
    if let Some(order) = params.order {
        setting.order = order;
    }
    if let Some(notify_switch) = params.notify_switch {
        setting.notify_switch = notify_switch;
    }
    if let Some(notify_none_left) = params.notify_none_left {
        setting.notify_none_left = notify_none_left;
    }
    if let Some(picks) = params.account_ids {
        setting.accounts = picks
            .into_iter()
            .map(|p| auto_switch::Pick { id: p.id, used: p.used })
            .collect();
    }

    let updated = agent_accounts::set_auto_switch(provider, setting)
        .map_err(|err| rpc_err(RpcError::invalid(sanitize_text(&err.to_string(), None))))?;
    Ok(json!({
        "provider": provider,
        "autoSwitch": {
            "offered": updated.auto_switch.offered,
            "enabled": updated.auto_switch.setting.enabled,
            "threshold": updated.auto_switch.setting.threshold,
            "order": updated.auto_switch.setting.order,
            "notifySwitch": updated.auto_switch.setting.notify_switch,
            "notifyNoneLeft": updated.auto_switch.setting.notify_none_left,
        },
    }))
}

// ---------------------------------------------------------------------------
// Paired Devices (`devices.list`, `devices.revoke`)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DevicesRevokeParams {
    device_id: String,
}

fn scope_label(scope: DeviceScope) -> &'static str {
    match scope {
        DeviceScope::Driver => "driver",
        DeviceScope::Viewer => "viewer",
        DeviceScope::Session => "session",
    }
}

fn provenance_label(prov: DeviceProvenance) -> &'static str {
    match prov {
        DeviceProvenance::Explicit => "explicit",
        DeviceProvenance::Automatic => "automatic",
    }
}

fn transport_label(transport: PairingTransport) -> &'static str {
    match transport {
        PairingTransport::Direct => "direct",
        PairingTransport::Relay => "relay",
    }
}

pub(crate) fn devices_list(current_device: &DeviceEntry, params: Value) -> Result<Value> {
    no_params(&params)?;
    let list = DeviceRegistry
        .list()
        .map_err(|err| rpc_err(RpcError::internal(sanitize_text(&err.to_string(), None))))?;
    let devices: Vec<Value> = list
        .into_iter()
        .filter(|entry| entry.scope != DeviceScope::Session)
        .map(|entry| {
            let platform = match entry.platform.trim() {
                "ios" => Some("ios"),
                "android" => Some("android"),
                _ => None,
            };
            let name = if entry.label.trim().is_empty() {
                "Paired device".to_string()
            } else {
                entry.label.clone()
            };
            json!({
                "id": entry.id,
                "name": name,
                "platform": platform,
                "scope": scope_label(entry.scope),
                "provenance": provenance_label(entry.provenance),
                "fingerprint": entry.fingerprint,
                "pairedAt": entry.created_at,
                "lastSeenAt": entry.last_seen_at,
                "lastSeenTransport": entry.last_seen_transport.map(transport_label),
                "isCurrent": entry.id == current_device.id,
            })
        })
        .collect();
    Ok(json!({
        "currentDeviceId": current_device.id,
        "devices": devices,
    }))
}

pub(crate) fn devices_revoke(
    connection: &MobileConnection,
    current_device: &DeviceEntry,
    params: Value,
) -> Result<Value> {
    let params: DevicesRevokeParams = parse_params(params)?;
    let target_id = params.device_id.trim();
    if target_id.is_empty() {
        return Err(rpc_err(RpcError::invalid("deviceId is required")));
    }
    if target_id == current_device.id {
        return Err(rpc_err(RpcError::invalid(
            "Use pairing.forget to unpair this device; devices.revoke only revokes another paired device",
        )));
    }
    let revoked = DeviceRegistry
        .revoke(target_id)
        .map_err(|err| rpc_err(RpcError::internal(sanitize_text(&err.to_string(), None))))?;
    if revoked.is_none() {
        return Err(rpc_err(RpcError::not_found("paired device not found")));
    }
    // Best-effort runtime fencing so any live connection from the revoked device drops immediately.
    let _ = connection.call("hostAdmin", json!({ "operation": "revokeOtherDevice", "deviceId": target_id }));
    Ok(json!({
        "deviceId": target_id,
        "revoked": true,
    }))
}

// ---------------------------------------------------------------------------
// Host App Updater (`updater.status`, `updater.install`)
// ---------------------------------------------------------------------------

/// Hook allowing desktop builds to bridge `updater.status` / `updater.install`
/// to `tauri_plugin_updater` while keeping headless builds clean and warning-free.
pub(crate) trait UpdaterProvider: Send + Sync {
    fn status(&self, channel: &str, check_now: bool) -> Result<Value>;
    fn install(&self, channel: &str, update_id: Option<&str>) -> Result<Value>;
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdaterStatusParams {
    #[serde(default)]
    check_now: Option<bool>,
    #[serde(default)]
    channel: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdaterInstallParams {
    #[serde(default)]
    update_id: Option<String>,
    #[serde(default)]
    channel: Option<String>,
}

fn resolve_update_channel(requested: Option<&str>) -> Result<String> {
    let channel = match requested.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ch) => ch.to_string(),
        None => store::settings::load()
            .preferences
            .get("updateChannel")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| matches!(*s, "stable" | "beta"))
            .unwrap_or("stable")
            .to_string(),
    };
    if !matches!(channel.as_str(), "stable" | "beta") {
        return Err(rpc_err(RpcError::invalid(
            "channel must be \"stable\" or \"beta\"",
        )));
    }
    Ok(channel)
}

pub(crate) fn updater_status(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: UpdaterStatusParams = parse_params(params)?;
    let channel = resolve_update_channel(params.channel.as_deref())?;
    let check_now = params.check_now.unwrap_or(false);

    if crate::data_privacy::enabled() {
        return Ok(json!({
            "currentVersion": env!("CARGO_PKG_VERSION"),
            "channel": channel,
            "platform": std::env::consts::OS,
            "supported": cfg!(feature = "desktop"),
            "state": "idle",
            "availableVersion": Value::Null,
            "updateId": Value::Null,
            "lastCheckedAt": Value::Null,
            "error": crate::data_privacy::MESSAGE,
        }));
    }

    if let Some(provider) = runtime.updater_provider() {
        return provider
            .status(&channel, check_now)
            .map_err(|err| rpc_err(RpcError::internal(sanitize_text(&err.to_string(), None))));
    }

    let supported = cfg!(feature = "desktop");
    Ok(json!({
        "currentVersion": env!("CARGO_PKG_VERSION"),
        "channel": channel,
        "platform": std::env::consts::OS,
        "supported": supported,
        "state": if supported { "idle" } else { "unsupported" },
        "availableVersion": Value::Null,
        "updateId": Value::Null,
        "lastCheckedAt": Value::Null,
        "error": Value::Null,
    }))
}

pub(crate) fn updater_install(runtime: &MobileRuntime, params: Value) -> Result<Value> {
    let params: UpdaterInstallParams = parse_params(params)?;
    let channel = resolve_update_channel(params.channel.as_deref())?;
    if crate::data_privacy::enabled() {
        return Err(rpc_err(RpcError::forbidden(crate::data_privacy::MESSAGE)));
    }
    if let Some(provider) = runtime.updater_provider() {
        return provider
            .install(&channel, params.update_id.as_deref())
            .map_err(|err| rpc_err(RpcError::internal(sanitize_text(&err.to_string(), None))));
    }
    Err(rpc_err(RpcError::new(
        "unavailable",
        "Host app updates are only available when running the TerminalX desktop app.",
    )))
}

// ---------------------------------------------------------------------------
// Runtime Owner Entrypoint (`local_runtime::mobile::execute` -> `"hostAdmin"`)
// ---------------------------------------------------------------------------

pub(crate) fn runtime_execute(
    manager: &SessionManager,
    grant: &Grant,
    params: &Value,
) -> Result<Value> {
    let op = params
        .get("operation")
        .and_then(Value::as_str)
        .ok_or_else(|| tag_err("invalid", "operation is required"))?;

    match op {
        "actionsStates" => {
            let sid = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| tag_err("invalid", "sessionId is required"))?;
            let runs = action_runner::states(manager, sid)
                .map_err(|err| tag_err("internal", sanitize_text(&err.to_string(), None)))?;
            let items: Vec<Value> = runs.iter().map(sanitize_action_run).collect();
            Ok(json!({ "sessionId": sid, "runs": items }))
        }
        "actionsRun" => {
            grant.driver()?;
            let sid = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| tag_err("invalid", "sessionId is required"))?;
            let aid = params
                .get("actionId")
                .and_then(Value::as_str)
                .ok_or_else(|| tag_err("invalid", "actionId is required"))?;
            let restart = params
                .get("restart")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let outcome = action_runner::run(manager, sid, aid, RunOptions { restart })
                .map_err(|err| tag_err("invalid", sanitize_text(&err.to_string(), None)))?;
            Ok(json!({
                "sessionId": sid,
                "started": outcome.started,
                "run": sanitize_action_run(&outcome.run),
            }))
        }
        "setupStatus" => {
            let sid = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| tag_err("invalid", "sessionId is required"))?;
            let entry = index::get(sid)
                .map_err(|_| tag_err("not_found", "session not found"))?;
            let current = workspace_setup::current(manager, sid)
                .map_err(|err| tag_err("internal", sanitize_text(&err.to_string(), Some(&entry.cwd))))?;
            Ok(format_setup_status(manager, sid, &entry, current))
        }
        "setupRerun" => {
            grant.driver()?;
            let sid = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| tag_err("invalid", "sessionId is required"))?;
            let entry = index::get(sid)
                .map_err(|_| tag_err("not_found", "session not found"))?;
            let setup = workspace_setup::start(manager, sid, true)
                .map_err(|err| tag_err("invalid", sanitize_text(&err.to_string(), Some(&entry.cwd))))?;
            Ok(format_setup_status(manager, sid, &entry, setup))
        }
        "usageSnapshot" => Ok(serde_json::to_value(manager.usage_snapshot())?),
        "revokeOtherDevice" => {
            grant.driver()?;
            let target_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or_else(|| tag_err("invalid", "deviceId is required"))?;
            manager.mobile.retire_device(target_id);
            Ok(json!({ "revoked": true }))
        }
        other => bail!("Unsupported hostAdmin operation: {other}"),
    }
}
