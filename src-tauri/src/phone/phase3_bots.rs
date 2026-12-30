//! Phase 3 (PRO-638) Phone RPC handlers: full Bots authoring & management
//! (`capability: botsManage: 1`).
//!
//! All request structs enforce `#[serde(rename_all = "camelCase", deny_unknown_fields)]`.
//! Responses use `camelCase`. Raw host filesystem paths and chat-app/API secret
//! tokens are NEVER accepted or returned.

use std::path::Path;
use std::time::UNIX_EPOCH;

use anyhow::{bail, Result};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::automations::{AutomationPrecheck, AutomationSchedule};
use crate::automations::sources::AutomationEventTrigger;
use crate::bots::{self, BotAccess, BotAsker, BotError, BotRunsOn};
use crate::bots::duties::{DutyInput, DutyReport, QuietHours};
use crate::local_runtime::mobile::Grant;
use crate::remote::protocol::RpcError;
use crate::session::SessionManager;
use crate::store::bots as bot_store;

use super::rpc::{no_params, parse_params, MobileConnection, PhoneRpcError};

const RPC_TAG_PREFIX: &str = "__phone_rpc_err__:";

fn rpc_err(err: RpcError) -> anyhow::Error {
    anyhow::Error::new(PhoneRpcError(err))
}

fn tag_err(code: &'static str, msg: impl Into<String>) -> anyhow::Error {
    anyhow::anyhow!("{RPC_TAG_PREFIX}{code}:{}", msg.into())
}

pub(super) fn decode_runtime_err(err: anyhow::Error) -> anyhow::Error {
    if err.downcast_ref::<PhoneRpcError>().is_some() {
        return err;
    }
    let msg = err.to_string();
    if let Some(rest) = msg.strip_prefix(RPC_TAG_PREFIX) {
        if let Some((code, body)) = rest.split_once(':') {
            let static_code: &'static str = match code {
                "invalid_params" => "invalid_params",
                "not_found" => "not_found",
                "forbidden" => "forbidden",
                "conflict" => "conflict",
                "unsupported" => "unsupported",
                "backpressure" => "backpressure",
                _ => "unavailable",
            };
            return rpc_err(RpcError::new(static_code, body.to_string()));
        }
    }
    err
}

fn map_bot_err_tagged(err: anyhow::Error) -> anyhow::Error {
    if let Some(bot_err) = bots::refusal(&err) {
        return match bot_err {
            BotError::Off => tag_err("forbidden", bot_err.to_string()),
            BotError::NotFound(_) => tag_err("not_found", bot_err.to_string()),
            BotError::Refused(msg) => {
                let lower = msg.to_ascii_lowercase();
                if lower.contains("changed since you opened it")
                    || lower.contains("changed since")
                    || lower.contains("already running")
                    || lower.contains("modified since")
                {
                    tag_err("conflict", msg.clone())
                } else {
                    tag_err("invalid_params", msg.clone())
                }
            }
        };
    }
    err
}

fn map_bot_err_rpc(err: anyhow::Error) -> anyhow::Error {
    decode_runtime_err(map_bot_err_tagged(err))
}

fn file_mtime_ms(path: &Path) -> Option<u64> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(dur.as_millis()).ok()
}

fn check_expected_mtime(path: &Path, expected_mtime_ms: Option<u64>, label: &str) -> Result<()> {
    if let Some(expected) = expected_mtime_ms {
        let current = file_mtime_ms(path);
        if current != Some(expected) {
            return Err(tag_err(
                "conflict",
                format!("{label} changed since you opened it (mtime mismatch). Reload and try again."),
            ));
        }
    }
    Ok(())
}

/// Strip raw host home directory prefix from a path string so only a relative
/// path (e.g. `ROLE.md`, `MEMORY.md`, `personal/MEMORY.md`) is exposed to mobile.
pub(crate) fn sanitize_bot_rel_path(home: &Path, raw: &str) -> String {
    let p = Path::new(raw);
    if let Ok(rel) = p.strip_prefix(home) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    let home_str = home.to_string_lossy();
    let trimmed = raw.strip_prefix(home_str.as_ref()).unwrap_or(raw);
    let trimmed = trimmed.trim_start_matches(['/', '\\']);
    if Path::new(trimmed).is_absolute() {
        Path::new(trimmed)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string()
    } else {
        trimmed.replace('\\', "/")
    }
}

/// Remove raw `projectPath` from a serialized duty `Automation` object.
pub(crate) fn sanitize_duty_value(mut val: Value) -> Value {
    if let Some(obj) = val.as_object_mut() {
        obj.remove("projectPath");
    }
    val
}

/// Sanitize `bots::memory::View` JSON: strip every absolute host path into a
/// bot-home-relative path, and enrich `role` and each `memory.places[*]` entry
/// with `hash` and `mtimeMs` for optimistic conflict detection.
pub(crate) fn sanitize_memory_view(bot_id: &str, home: &Path, mut val: Value) -> Value {
    if let Some(obj) = val.as_object_mut() {
        obj.insert("botId".into(), json!(bot_id));
        if let Some(role) = obj.get_mut("role").and_then(Value::as_object_mut) {
            if let Some(raw_path) = role.get("path").and_then(Value::as_str).map(str::to_owned) {
                role.insert("path".into(), json!(sanitize_bot_rel_path(home, &raw_path)));
            }
            let mtime = file_mtime_ms(&home.join(bot_store::ROLE_FILE));
            role.insert("mtimeMs".into(), json!(mtime));
        }
        if let Some(memory) = obj.get_mut("memory").and_then(Value::as_object_mut) {
            if let Some(places) = memory.get_mut("places").and_then(Value::as_array_mut) {
                for place in places.iter_mut() {
                    if let Some(pobj) = place.as_object_mut() {
                        let rel = pobj
                            .get("path")
                            .and_then(Value::as_str)
                            .map(|raw| sanitize_bot_rel_path(home, raw))
                            .unwrap_or_else(|| bot_store::MEMORY_FILE.to_string());
                        let text = pobj.get("text").and_then(Value::as_str).unwrap_or_default();
                        let hash = bots::changes::hash_of(text);
                        let mtime = file_mtime_ms(&home.join(&rel));
                        pobj.insert("path".into(), json!(rel));
                        pobj.insert("hash".into(), json!(hash));
                        pobj.insert("mtimeMs".into(), json!(mtime));
                    }
                }
            }
            if let Some(topics) = memory.get_mut("topics").and_then(Value::as_array_mut) {
                for topic in topics.iter_mut() {
                    if let Some(tobj) = topic.as_object_mut() {
                        if let Some(raw_path) = tobj.get("path").and_then(Value::as_str).map(str::to_owned) {
                            tobj.insert("path".into(), json!(sanitize_bot_rel_path(home, &raw_path)));
                        }
                    }
                }
            }
        }
        if let Some(secrets) = obj.get_mut("secrets").and_then(Value::as_array_mut) {
            for item in secrets.iter_mut() {
                if let Some(raw) = item.as_str() {
                    *item = json!(sanitize_bot_rel_path(home, raw));
                }
            }
        }
    }
    val
}

/// Strip any accidental raw token/secret fields from a chat-apps response.
pub(crate) fn sanitize_chat_apps_view(bot_id: &str, mut val: Value) -> Value {
    if let Some(obj) = val.as_object_mut() {
        obj.insert("botId".into(), json!(bot_id));
        if let Some(services) = obj.get_mut("services").and_then(Value::as_array_mut) {
            for svc in services.iter_mut() {
                if let Some(sobj) = svc.as_object_mut() {
                    sobj.remove("token");
                    sobj.remove("botToken");
                    sobj.remove("appToken");
                    sobj.remove("signingSecret");
                    sobj.remove("secret");
                }
            }
        }
    }
    val
}

fn brief_file_path() -> Result<std::path::PathBuf> {
    Ok(crate::store::root()?.join(bots::brief::DIR).join(bots::brief::FILE))
}

fn enrich_brief_view(mut val: Value) -> Value {
    let mtime = brief_file_path().ok().and_then(|p| file_mtime_ms(&p));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("mtimeMs".into(), json!(mtime));
    }
    val
}

// ---------------------------------------------------------------------------
// Strict camelCase + deny_unknown_fields Request Parameter Structs
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotIdParams {
    id: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OptionalBotIdParams {
    #[serde(default)]
    id: Option<String>,
}

fn given<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotCreateParams {
    role_template_id: String,
    name: String,
    #[serde(default)]
    role_title: Option<String>,
    #[serde(default)]
    harness: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default, deserialize_with = "given")]
    effort: Option<Option<String>>,
    #[serde(default)]
    access: Option<BotAccess>,
    #[serde(default)]
    reports_to: Option<String>,
    #[serde(default)]
    works_in: Option<Vec<String>>,
    #[serde(default)]
    role_text: Option<String>,
    #[serde(default, deserialize_with = "given")]
    quiet_hours: Option<Option<QuietHoursParam>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotUpdatePatchParams {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    role_title: Option<String>,
    #[serde(default)]
    harness: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default, deserialize_with = "given")]
    effort: Option<Option<String>>,
    #[serde(default)]
    access: Option<BotAccess>,
    #[serde(default)]
    runs_on: Option<BotRunsOn>,
    #[serde(default)]
    reports_to: Option<String>,
    #[serde(default)]
    works_in: Option<Vec<String>>,
    #[serde(default)]
    who_can_ask: Option<Vec<BotAsker>>,
    #[serde(default)]
    if_modified: Option<String>,
    #[serde(default)]
    memory_off: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotUpdateParams {
    id: String,
    patch: BotUpdatePatchParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotMoveParams {
    id: String,
    destination: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotWriteRoleParams {
    id: String,
    text: String,
    #[serde(default)]
    expected_hash: Option<String>,
    #[serde(default)]
    expected_mtime_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotWriteMemoryParams {
    id: String,
    #[serde(default)]
    place: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    add_note: Option<String>,
    #[serde(default)]
    forget_line: Option<String>,
    #[serde(default)]
    forget_index: Option<usize>,
    #[serde(default)]
    undo_change: Option<String>,
    #[serde(default)]
    expected_hash: Option<String>,
    #[serde(default)]
    expected_mtime_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotWriteBriefParams {
    text: String,
    #[serde(default)]
    expected_hash: Option<String>,
    #[serde(default)]
    expected_mtime_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PhoneDutyInput {
    name: String,
    prompt: String,
    schedule: AutomationSchedule,
    #[serde(default)]
    precheck: Option<AutomationPrecheck>,
    #[serde(default)]
    reports_to: DutyReport,
    #[serde(default)]
    enabled: bool,
    #[serde(default, deserialize_with = "given")]
    wake: Option<Option<AutomationEventTrigger>>,
    #[serde(default)]
    focus: Option<String>,
}

impl PhoneDutyInput {
    fn into_duty_input(self) -> DutyInput {
        DutyInput {
            name: self.name,
            prompt: self.prompt,
            schedule: self.schedule,
            precheck: self.precheck,
            reports_to: self.reports_to,
            enabled: self.enabled,
            wake: self.wake,
            focus: self.focus,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotDutyCreateParams {
    id: String,
    input: PhoneDutyInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotDutyUpdateParams {
    id: String,
    duty_id: String,
    input: PhoneDutyInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotDutyIdParams {
    id: String,
    duty_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotDutyToggleParams {
    id: String,
    duty_id: String,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotItemGiveParams {
    id: String,
    title: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    start: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotItemCommentParams {
    id: String,
    number: u64,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotItemNumberParams {
    id: String,
    number: u64,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum BotHandoffActionParams {
    Stop {
        number: u64,
    },
    Resend {
        message: String,
    },
    HandItem {
        id: String,
        to: String,
        number: u64,
        #[serde(default)]
        note: String,
        #[serde(default)]
        due: String,
    },
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum BotChatAppUpdateParams {
    AlsoSends {
        id: String,
        services: Vec<String>,
    },
    Link {
        id: String,
        service: String,
    },
    Unlink {
        id: String,
        service: String,
        chat: String,
    },
    Connect {
        id: String,
        service: String,
        #[serde(default)]
        token: Option<String>,
        #[serde(default)]
        bot_token: Option<String>,
        #[serde(default)]
        app_token: Option<String>,
    },
    Disconnect {
        id: String,
        service: String,
    },
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuietHoursParam {
    from: String,
    to: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotSetQuietHoursParams {
    id: String,
    quiet_hours: Option<QuietHoursParam>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotFixDismissParams {
    #[serde(default)]
    id: Option<String>,
    fix_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotCheckInActionParams {
    id: String,
    #[serde(default)]
    check_in_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

// ---------------------------------------------------------------------------
// Phone RPC Dispatch Handlers (called from `phone/rpc.rs`)
// ---------------------------------------------------------------------------

fn call_runtime(connection: &MobileConnection, operation: &str, payload: Value) -> Result<Value> {
    connection
        .call("botsManage", json!({ "operation": operation, "payload": payload }))
        .map_err(decode_runtime_err)
}

// --- Viewer (8) ---

pub(super) fn bots_templates(params: Value) -> Result<Value> {
    no_params(&params)?;
    bots::require_enabled().map_err(map_bot_err_rpc)?;
    let templates = bots::role_templates().map_err(map_bot_err_rpc)?;
    Ok(json!({ "templates": templates }))
}

pub(super) fn bots_suggestions(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotIdParams = parse_params(params)?;
    call_runtime(connection, "suggestions", json!({ "id": p.id }))
}

pub(super) fn bots_memory(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotIdParams = parse_params(params)?;
    call_runtime(connection, "memory", json!({ "id": p.id }))
}

pub(super) fn bots_brief(params: Value) -> Result<Value> {
    no_params(&params)?;
    let view = bots::brief::view().map_err(map_bot_err_rpc)?;
    Ok(enrich_brief_view(view))
}

pub(super) fn bots_handoffs(params: Value) -> Result<Value> {
    let p: OptionalBotIdParams = parse_params(params)?;
    bots::require_enabled().map_err(map_bot_err_rpc)?;
    let bot_id = match p.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            let bot = bots::get(id).map_err(map_bot_err_rpc)?;
            Some(bot.id)
        }
        None => None,
    };
    bots::handoffs::listing(bot_id.as_deref()).map_err(map_bot_err_rpc)
}

pub(super) fn bots_spend(params: Value) -> Result<Value> {
    let p: OptionalBotIdParams = parse_params(params)?;
    bots::require_enabled().map_err(map_bot_err_rpc)?;
    let day = crate::stats::today();
    let target_bots = match p.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => vec![bots::get(id).map_err(map_bot_err_rpc)?],
        None => bots::listing().map_err(map_bot_err_rpc)?.bots,
    };
    let mut rows = Vec::with_capacity(target_bots.len());
    let mut total_usd = 0.0_f64;
    for bot in target_bots {
        let usd = bots::spent_today(&bot.id).map_err(map_bot_err_rpc)?;
        total_usd += usd;
        rows.push(json!({
            "botId": bot.id,
            "name": bot.name,
            "usd": usd,
        }));
    }
    Ok(json!({
        "day": day,
        "totalUsd": total_usd,
        "bots": rows,
    }))
}

pub(super) fn bots_chat_apps(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotIdParams = parse_params(params)?;
    call_runtime(connection, "chatApps", json!({ "id": p.id }))
}

pub(super) fn bots_quiet_hours(params: Value) -> Result<Value> {
    let p: BotIdParams = parse_params(params)?;
    bots::require_enabled().map_err(map_bot_err_rpc)?;
    let bot = bots::get(&p.id).map_err(map_bot_err_rpc)?;
    let settings = bots::duties::settings(&bot.id);
    Ok(json!({
        "botId": bot.id,
        "quietHours": settings.quiet_hours.map(|q| json!({ "from": q.from, "to": q.to })),
    }))
}

// --- Driver (21) ---

pub(super) fn bots_create(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotCreateParams = parse_params(params)?;
    let mut patch = serde_json::Map::new();
    if let Some(role_title) = p.role_title {
        patch.insert("roleTitle".into(), json!(role_title));
    }
    if let Some(harness) = p.harness {
        patch.insert("harness".into(), json!(harness));
    }
    if let Some(model) = p.model {
        patch.insert("model".into(), json!(model));
    }
    if let Some(effort) = p.effort {
        patch.insert("effort".into(), json!(effort));
    }
    if let Some(access) = p.access {
        patch.insert("access".into(), json!(access));
    }
    if let Some(reports_to) = p.reports_to {
        patch.insert("reportsTo".into(), json!(reports_to));
    }
    if let Some(works_in) = p.works_in {
        patch.insert("worksIn".into(), json!(works_in));
    }
    let quiet_hours = p.quiet_hours.map(|opt| {
        opt.map(|q| json!({ "from": q.from, "to": q.to }))
    });
    call_runtime(
        connection,
        "create",
        json!({
            "roleTemplateId": p.role_template_id,
            "name": p.name,
            "patch": if patch.is_empty() { Value::Null } else { Value::Object(patch) },
            "roleText": p.role_text,
            "hasQuietHours": quiet_hours.is_some(),
            "quietHours": quiet_hours.flatten(),
        }),
    )
}

pub(super) fn bots_update(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotUpdateParams = parse_params(params)?;
    let mut patch = serde_json::Map::new();
    if let Some(name) = p.patch.name {
        patch.insert("name".into(), json!(name));
    }
    if let Some(role_title) = p.patch.role_title {
        patch.insert("roleTitle".into(), json!(role_title));
    }
    if let Some(harness) = p.patch.harness {
        patch.insert("harness".into(), json!(harness));
    }
    if let Some(model) = p.patch.model {
        patch.insert("model".into(), json!(model));
    }
    if let Some(effort) = p.patch.effort {
        patch.insert("effort".into(), json!(effort));
    }
    if let Some(access) = p.patch.access {
        patch.insert("access".into(), json!(access));
    }
    if let Some(runs_on) = p.patch.runs_on {
        patch.insert("runsOn".into(), json!(runs_on));
    }
    if let Some(reports_to) = p.patch.reports_to {
        patch.insert("reportsTo".into(), json!(reports_to));
    }
    if let Some(works_in) = p.patch.works_in {
        patch.insert("worksIn".into(), json!(works_in));
    }
    if let Some(who_can_ask) = p.patch.who_can_ask {
        patch.insert("whoCanAsk".into(), json!(who_can_ask));
    }
    if let Some(if_modified) = p.patch.if_modified {
        patch.insert("ifModified".into(), json!(if_modified));
    }
    if let Some(memory_off) = p.patch.memory_off {
        patch.insert("memoryOff".into(), json!(memory_off));
    }
    call_runtime(
        connection,
        "update",
        json!({ "id": p.id, "patch": Value::Object(patch) }),
    )
}

pub(super) fn bots_delete(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotIdParams = parse_params(params)?;
    call_runtime(connection, "delete", json!({ "id": p.id }))
}

pub(super) fn bots_move(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotMoveParams = parse_params(params)?;
    call_runtime(
        connection,
        "move",
        json!({ "id": p.id, "destination": p.destination }),
    )
}

pub(super) fn bots_resume_all(connection: &MobileConnection, params: Value) -> Result<Value> {
    no_params(&params)?;
    call_runtime(connection, "resumeAll", json!({}))
}

pub(super) fn bots_write_role(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotWriteRoleParams = parse_params(params)?;
    call_runtime(
        connection,
        "writeRole",
        json!({
            "id": p.id,
            "text": p.text,
            "expectedHash": p.expected_hash,
            "expectedMtimeMs": p.expected_mtime_ms,
        }),
    )
}

pub(super) fn bots_write_memory(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotWriteMemoryParams = parse_params(params)?;
    let action_count = usize::from(p.text.is_some())
        + usize::from(p.add_note.is_some())
        + usize::from(p.forget_line.is_some())
        + usize::from(p.undo_change.is_some());
    if action_count != 1 {
        return Err(rpc_err(RpcError::invalid(
            "bots.writeMemory requires exactly one of text, addNote, forgetLine, or undoChange",
        )));
    }
    call_runtime(
        connection,
        "writeMemory",
        json!({
            "id": p.id,
            "place": p.place,
            "text": p.text,
            "addNote": p.add_note,
            "forgetLine": p.forget_line,
            "forgetIndex": p.forget_index,
            "undoChange": p.undo_change,
            "expectedHash": p.expected_hash,
            "expectedMtimeMs": p.expected_mtime_ms,
        }),
    )
}

pub(super) fn bots_write_brief(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotWriteBriefParams = parse_params(params)?;
    call_runtime(
        connection,
        "writeBrief",
        json!({
            "text": p.text,
            "expectedHash": p.expected_hash,
            "expectedMtimeMs": p.expected_mtime_ms,
        }),
    )
}

pub(super) fn bots_duty_create(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotDutyCreateParams = parse_params(params)?;
    let input = p.input.into_duty_input();
    let input_val = duty_input_to_json(&input)?;
    call_runtime(connection, "dutyCreate", json!({ "id": p.id, "input": input_val }))
}

pub(super) fn bots_duty_update(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotDutyUpdateParams = parse_params(params)?;
    let input = p.input.into_duty_input();
    let input_val = duty_input_to_json(&input)?;
    call_runtime(
        connection,
        "dutyUpdate",
        json!({ "id": p.id, "dutyId": p.duty_id, "input": input_val }),
    )
}

fn duty_input_to_json(input: &DutyInput) -> Result<Value> {
    let mut obj = serde_json::Map::new();
    obj.insert("name".into(), json!(input.name));
    obj.insert("prompt".into(), json!(input.prompt));
    obj.insert("schedule".into(), serde_json::to_value(&input.schedule)?);
    if let Some(precheck) = &input.precheck {
        obj.insert("precheck".into(), serde_json::to_value(precheck)?);
    }
    obj.insert("reportsTo".into(), serde_json::to_value(&input.reports_to)?);
    obj.insert("enabled".into(), json!(input.enabled));
    if let Some(wake) = &input.wake {
        obj.insert("wake".into(), serde_json::to_value(wake)?);
    }
    if let Some(focus) = &input.focus {
        obj.insert("focus".into(), json!(focus));
    }
    Ok(Value::Object(obj))
}

pub(super) fn bots_duty_delete(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotDutyIdParams = parse_params(params)?;
    call_runtime(connection, "dutyDelete", json!({ "id": p.id, "dutyId": p.duty_id }))
}

pub(super) fn bots_duty_toggle(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotDutyToggleParams = parse_params(params)?;
    call_runtime(
        connection,
        "dutyToggle",
        json!({ "id": p.id, "dutyId": p.duty_id, "enabled": p.enabled }),
    )
}

pub(super) fn bots_duty_run_now(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotDutyIdParams = parse_params(params)?;
    call_runtime(connection, "dutyRunNow", json!({ "id": p.id, "dutyId": p.duty_id }))
}

pub(super) fn bots_item_give(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotItemGiveParams = parse_params(params)?;
    call_runtime(
        connection,
        "itemGive",
        json!({ "id": p.id, "title": p.title, "summary": p.summary, "start": p.start }),
    )
}

pub(super) fn bots_item_comment(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotItemCommentParams = parse_params(params)?;
    call_runtime(
        connection,
        "itemComment",
        json!({ "id": p.id, "number": p.number, "text": p.text }),
    )
}

pub(super) fn bots_item_stop(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotItemNumberParams = parse_params(params)?;
    call_runtime(connection, "itemStop", json!({ "id": p.id, "number": p.number }))
}

pub(super) fn bots_item_resend(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotItemNumberParams = parse_params(params)?;
    call_runtime(connection, "itemResend", json!({ "id": p.id, "number": p.number }))
}

pub(super) fn bots_item_reopen(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotItemNumberParams = parse_params(params)?;
    call_runtime(connection, "itemReopen", json!({ "id": p.id, "number": p.number }))
}

pub(super) fn bots_handoff_action(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotHandoffActionParams = parse_params(params)?;
    let payload = match p {
        BotHandoffActionParams::Stop { number } => json!({ "action": "stop", "number": number }),
        BotHandoffActionParams::Resend { message } => json!({ "action": "resend", "message": message }),
        BotHandoffActionParams::HandItem { id, to, number, note, due } => json!({
            "action": "handItem",
            "id": id,
            "to": to,
            "number": number,
            "note": note,
            "due": due,
        }),
    };
    call_runtime(connection, "handoffAction", payload)
}

pub(super) fn bots_chat_app_update(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotChatAppUpdateParams = parse_params(params)?;
    let payload = match p {
        BotChatAppUpdateParams::AlsoSends { id, services } => {
            json!({ "id": id, "action": "alsoSends", "services": services })
        }
        BotChatAppUpdateParams::Link { id, service } => {
            json!({ "id": id, "action": "link", "service": service })
        }
        BotChatAppUpdateParams::Unlink { id, service, chat } => {
            json!({ "id": id, "action": "unlink", "service": service, "chat": chat })
        }
        BotChatAppUpdateParams::Connect { id, service, token, bot_token, app_token } => json!({
            "id": id,
            "action": "connect",
            "service": service,
            "token": token,
            "botToken": bot_token,
            "appToken": app_token,
        }),
        BotChatAppUpdateParams::Disconnect { id, service } => {
            json!({ "id": id, "action": "disconnect", "service": service })
        }
    };
    call_runtime(connection, "chatAppUpdate", payload)
}

pub(super) fn bots_set_quiet_hours(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotSetQuietHoursParams = parse_params(params)?;
    let qh = p.quiet_hours.map(|q| json!({ "from": q.from, "to": q.to }));
    call_runtime(connection, "setQuietHours", json!({ "id": p.id, "quietHours": qh }))
}

pub(super) fn bots_fix_dismiss(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotFixDismissParams = parse_params(params)?;
    call_runtime(connection, "fixDismiss", json!({ "id": p.id, "fixId": p.fix_id }))
}

pub(super) fn bots_checkin_now(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotCheckInActionParams = parse_params(params)?;
    call_runtime(
        connection,
        "checkInNow",
        json!({ "id": p.id, "checkInId": p.check_in_id, "sessionId": p.session_id }),
    )
}

pub(super) fn bots_checkin_cancel(connection: &MobileConnection, params: Value) -> Result<Value> {
    let p: BotCheckInActionParams = parse_params(params)?;
    call_runtime(
        connection,
        "checkInCancel",
        json!({ "id": p.id, "checkInId": p.check_in_id, "sessionId": p.session_id }),
    )
}

// ---------------------------------------------------------------------------
// Local Runtime Owner Execution (called from `local_runtime/mobile.rs`)
// ---------------------------------------------------------------------------

pub(crate) fn runtime_execute(
    manager: &SessionManager,
    grant: &Grant,
    params: &Value,
) -> Result<Value> {
    let operation = params["operation"]
        .as_str()
        .ok_or_else(|| tag_err("invalid_params", "operation must be a string"))?;
    let payload = &params["payload"];

    let is_read = matches!(operation, "suggestions" | "memory" | "chatApps");
    if !is_read {
        grant.driver()?;
    }
    bots::require_enabled().map_err(map_bot_err_tagged)?;

    let str_field = |key: &str| -> Result<&str> {
        payload[key]
            .as_str()
            .ok_or_else(|| tag_err("invalid_params", format!("{key} must be a string")))
    };

    match operation {
        // --- Viewer reads ---
        "suggestions" => {
            let id = str_field("id")?;
            let mut out = bots::enforce::call(manager, "suggestions", &json!({ "id": id }))
                .map_err(map_bot_err_tagged)?;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("botId".into(), json!(id));
            }
            Ok(out)
        }
        "memory" => {
            let id = str_field("id")?;
            let bot = bots::get(id).map_err(map_bot_err_tagged)?;
            let home = bots::home(&bot)
                .ok_or_else(|| tag_err("unavailable", "bot home folder is unavailable"))?;
            let raw = bots::enforce::call(manager, "memoryView", &json!({ "id": bot.id }))
                .map_err(map_bot_err_tagged)?;
            Ok(sanitize_memory_view(&bot.id, &home, raw))
        }
        "chatApps" => {
            let id = str_field("id")?;
            let raw = bots::enforce::call(manager, "chatApps", &json!({ "id": id }))
                .map_err(map_bot_err_tagged)?;
            Ok(sanitize_chat_apps_view(id, raw))
        }

        // --- Driver mutations ---
        "create" => {
            let role_template_id = str_field("roleTemplateId")?;
            let name = str_field("name")?;
            let created = bots::enforce::call(
                manager,
                "create",
                &json!({ "roleTemplateId": role_template_id, "name": name }),
            )
            .map_err(map_bot_err_tagged)?;
            let bot_id = created["bot"]["id"]
                .as_str()
                .or_else(|| created["id"].as_str())
                .ok_or_else(|| tag_err("unavailable", "created bot missing id"))?
                .to_string();

            if let Some(patch) = payload.get("patch").filter(|v| v.is_object()) {
                bots::enforce::call(
                    manager,
                    "update",
                    &json!({ "id": bot_id, "patch": patch, bots::BY_PERSON: true }),
                )
                .map_err(map_bot_err_tagged)?;
            }
            if let Some(role_text) = payload.get("roleText").and_then(Value::as_str) {
                bots::enforce::call(
                    manager,
                    "roleWrite",
                    &json!({ "id": bot_id, "text": role_text }),
                )
                .map_err(map_bot_err_tagged)?;
            }
            let mut quiet_hours = Value::Null;
            if payload.get("hasQuietHours").and_then(Value::as_bool).unwrap_or(false) {
                let qh_res = bots::enforce::call(
                    manager,
                    "quietHours",
                    &json!({ "id": bot_id, "quietHours": payload["quietHours"] }),
                )
                .map_err(map_bot_err_tagged)?;
                quiet_hours = qh_res.get("quietHours").cloned().unwrap_or(Value::Null);
            }
            let bot = bots::get(&bot_id).map_err(map_bot_err_tagged)?;
            let home_chat = bots::phone::home_chat_of(&bot.id)
                .map(|(session_id, tab_id)| json!({ "sessionId": session_id, "tabId": tab_id }));
            Ok(json!({
                "bot": bot,
                "homeChat": home_chat,
                "quietHours": quiet_hours,
            }))
        }
        "update" => {
            let id = str_field("id")?;
            let patch = payload["patch"].clone();
            let bot = bots::enforce::call(
                manager,
                "update",
                &json!({ "id": id, "patch": patch, bots::BY_PERSON: true }),
            )
            .map_err(map_bot_err_tagged)?;
            Ok(json!({ "bot": bot }))
        }
        "delete" => {
            let id = str_field("id")?;
            bots::enforce::call(manager, "delete", &json!({ "id": id }))
                .map_err(map_bot_err_tagged)?;
            Ok(json!({ "id": id, "deleted": true }))
        }
        "move" => {
            let id = str_field("id")?;
            let destination = str_field("destination")?.trim();
            if destination.is_empty() {
                return Err(tag_err("invalid_params", "destination must not be empty"));
            }
            let bot = if destination == "thisMac" {
                bots::enforce::call(manager, "moveBack", &json!({ "id": id }))
                    .map_err(map_bot_err_tagged)?
            } else {
                bots::enforce::call(
                    manager,
                    "moveOut",
                    &json!({ "id": id, "to": destination }),
                )
                .map_err(map_bot_err_tagged)?
            };
            Ok(json!({ "bot": bot, "destination": destination }))
        }
        "resumeAll" => {
            bots::enforce::call(manager, "resumeAll", &json!({})).map_err(map_bot_err_tagged)
        }
        "writeRole" => {
            let id = str_field("id")?;
            let text = str_field("text")?;
            let bot = bots::get(id).map_err(map_bot_err_tagged)?;
            let home = bots::home(&bot)
                .ok_or_else(|| tag_err("unavailable", "bot home folder is unavailable"))?;
            let role_path = home.join(bot_store::ROLE_FILE);
            let expected_mtime = payload.get("expectedMtimeMs").and_then(Value::as_u64);
            check_expected_mtime(&role_path, expected_mtime, "ROLE.md")?;

            let mut req = json!({ "id": bot.id, "text": text });
            if let Some(expected_hash) = payload.get("expectedHash").and_then(Value::as_str) {
                req["expected"] = json!(expected_hash);
            }
            let updated_bot =
                bots::enforce::call(manager, "roleWrite", &req).map_err(map_bot_err_tagged)?;
            let read_back = bots::role_read(&bot.id).map_err(map_bot_err_tagged)?;
            let hash = bots::changes::hash_of(&read_back);
            let mtime = file_mtime_ms(&role_path);
            Ok(json!({
                "bot": updated_bot,
                "hash": hash,
                "mtimeMs": mtime,
            }))
        }
        "writeMemory" => {
            let id = str_field("id")?;
            let bot = bots::get(id).map_err(map_bot_err_tagged)?;
            let place_key = payload
                .get("place")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(bots::memory::BOT_PLACE);
            let place = bots::memory::Place::parse(&bot, place_key).map_err(map_bot_err_tagged)?;
            let home = bots::home(&bot)
                .ok_or_else(|| tag_err("unavailable", "bot home folder is unavailable"))?;
            let mem_path = home.join(place.memory_file());

            let changes_val = if let Some(text) = payload.get("text").and_then(Value::as_str) {
                let expected_mtime = payload.get("expectedMtimeMs").and_then(Value::as_u64);
                check_expected_mtime(&mem_path, expected_mtime, &place.memory_file())?;
                let expected_hash = payload.get("expectedHash").and_then(Value::as_str);
                let recorded = bots::memory::write_memory(
                    manager.sink().as_ref(),
                    &bot,
                    &place,
                    text,
                    bots::OWNER,
                    bots::changes::Source::of("phone"),
                    expected_hash,
                )
                .map_err(map_bot_err_tagged)?;
                serde_json::to_value(bots::memory::shown(&recorded))?
            } else if let Some(note) = payload.get("addNote").and_then(Value::as_str) {
                bots::enforce::call(
                    manager,
                    "memoryAdd",
                    &json!({ "id": bot.id, "place": place.key(), "text": note }),
                )
                .map_err(map_bot_err_tagged)?
            } else if let Some(line) = payload.get("forgetLine").and_then(Value::as_str) {
                bots::enforce::call(
                    manager,
                    "memoryForget",
                    &json!({
                        "id": bot.id,
                        "place": place.key(),
                        "line": line,
                        "index": payload["forgetIndex"],
                    }),
                )
                .map_err(map_bot_err_tagged)?
            } else if let Some(change_id) = payload.get("undoChange").and_then(Value::as_str) {
                let single = bots::enforce::call(
                    manager,
                    "memoryUndo",
                    &json!({ "id": bot.id, "change": change_id }),
                )
                .map_err(map_bot_err_tagged)?;
                json!([single])
            } else {
                return Err(tag_err(
                    "invalid_params",
                    "bots.writeMemory requires text, addNote, forgetLine, or undoChange",
                ));
            };

            let read_text = std::fs::read_to_string(&mem_path).unwrap_or_default();
            let hash = bots::changes::hash_of(&read_text);
            let mtime = file_mtime_ms(&mem_path);
            Ok(json!({
                "botId": bot.id,
                "place": place.key(),
                "hash": hash,
                "mtimeMs": mtime,
                "text": read_text,
                "changes": changes_val,
            }))
        }
        "writeBrief" => {
            let text = str_field("text")?;
            let path = brief_file_path()?;
            let expected_mtime = payload.get("expectedMtimeMs").and_then(Value::as_u64);
            check_expected_mtime(&path, expected_mtime, "BRIEF.md")?;
            let expected_hash = payload.get("expectedHash").and_then(Value::as_str);
            let view = bots::brief::write(manager.sink().as_ref(), text, expected_hash)
                .map_err(map_bot_err_tagged)?;
            Ok(enrich_brief_view(view))
        }
        "dutyCreate" => {
            let id = str_field("id")?;
            let duty = bots::enforce::call(
                manager,
                "dutySave",
                &json!({ "id": id, "input": payload["input"] }),
            )
            .map_err(map_bot_err_tagged)?;
            Ok(json!({ "duty": sanitize_duty_value(duty) }))
        }
        "dutyUpdate" => {
            let id = str_field("id")?;
            let duty_id = str_field("dutyId")?;
            let duty = bots::enforce::call(
                manager,
                "dutySave",
                &json!({ "id": id, "dutyId": duty_id, "input": payload["input"] }),
            )
            .map_err(map_bot_err_tagged)?;
            Ok(json!({ "duty": sanitize_duty_value(duty) }))
        }
        "dutyDelete" => {
            let id = str_field("id")?;
            let duty_id = str_field("dutyId")?;
            bots::enforce::call(
                manager,
                "dutyDelete",
                &json!({ "id": id, "dutyId": duty_id }),
            )
            .map_err(map_bot_err_tagged)?;
            Ok(json!({ "id": id, "dutyId": duty_id, "deleted": true }))
        }
        "dutyToggle" => {
            let id = str_field("id")?;
            let duty_id = str_field("dutyId")?;
            let enabled = payload["enabled"]
                .as_bool()
                .ok_or_else(|| tag_err("invalid_params", "enabled must be a boolean"))?;
            let duty = bots::enforce::call(
                manager,
                "dutySwitch",
                &json!({ "id": id, "dutyId": duty_id, "on": enabled }),
            )
            .map_err(map_bot_err_tagged)?;
            Ok(json!({ "duty": sanitize_duty_value(duty) }))
        }
        "dutyRunNow" => {
            let id = str_field("id")?;
            let duty_id = str_field("dutyId")?;
            let run = bots::enforce::call(
                manager,
                "dutyRun",
                &json!({ "id": id, "dutyId": duty_id }),
            )
            .map_err(map_bot_err_tagged)?;
            Ok(json!({ "run": run }))
        }
        "itemGive" => {
            let id = str_field("id")?;
            let title = str_field("title")?;
            let summary = payload["summary"].as_str().unwrap_or_default();
            let start = payload["start"].as_bool().unwrap_or(false);
            let bot = bots::get(id).map_err(map_bot_err_tagged)?;
            let (_, acted) = bots::items::give(manager, &bot, title, summary, start)
                .map_err(map_bot_err_tagged)?;
            Ok(acted)
        }
        "itemComment" => {
            let id = str_field("id")?;
            let number = payload["number"]
                .as_u64()
                .ok_or_else(|| tag_err("invalid_params", "number must be a positive integer"))?;
            let text = str_field("text")?;
            bots::enforce::call(
                manager,
                "itemComment",
                &json!({ "id": id, "number": number, "text": text }),
            )
            .map_err(map_bot_err_tagged)
        }
        "itemStop" => {
            let id = str_field("id")?;
            let number = payload["number"]
                .as_u64()
                .ok_or_else(|| tag_err("invalid_params", "number must be a positive integer"))?;
            bots::enforce::call(manager, "itemStop", &json!({ "id": id, "number": number }))
                .map_err(map_bot_err_tagged)
        }
        "itemResend" => {
            let id = str_field("id")?;
            let number = payload["number"]
                .as_u64()
                .ok_or_else(|| tag_err("invalid_params", "number must be a positive integer"))?;
            bots::enforce::call(manager, "itemResend", &json!({ "id": id, "number": number }))
                .map_err(map_bot_err_tagged)
        }
        "itemReopen" => {
            let id = str_field("id")?;
            let number = payload["number"]
                .as_u64()
                .ok_or_else(|| tag_err("invalid_params", "number must be a positive integer"))?;
            bots::enforce::call(manager, "itemReopen", &json!({ "id": id, "number": number }))
                .map_err(map_bot_err_tagged)
        }
        "handoffAction" => {
            let action = str_field("action")?;
            match action {
                "stop" => {
                    let number = payload["number"]
                        .as_u64()
                        .ok_or_else(|| tag_err("invalid_params", "number must be a positive integer"))?;
                    let mut out = bots::enforce::call(
                        manager,
                        "handoffStop",
                        &json!({ "number": number }),
                    )
                    .map_err(map_bot_err_tagged)?;
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("action".into(), json!("stop"));
                    }
                    Ok(out)
                }
                "resend" => {
                    let message = str_field("message")?;
                    let delivery = bots::enforce::call(
                        manager,
                        "handoffResend",
                        &json!({ "message": message }),
                    )
                    .map_err(map_bot_err_tagged)?;
                    Ok(json!({ "action": "resend", "delivery": delivery }))
                }
                "handItem" => {
                    let id = str_field("id")?;
                    let to = str_field("to")?;
                    let number = payload["number"]
                        .as_u64()
                        .ok_or_else(|| tag_err("invalid_params", "number must be a positive integer"))?;
                    let note = payload["note"].as_str().unwrap_or_default();
                    let due = payload["due"].as_str().unwrap_or_default();
                    let mut out = bots::enforce::call(
                        manager,
                        "itemHand",
                        &json!({ "id": id, "to": to, "number": number, "note": note, "due": due }),
                    )
                    .map_err(map_bot_err_tagged)?;
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("action".into(), json!("handItem"));
                    }
                    Ok(out)
                }
                other => Err(tag_err("invalid_params", format!("unknown handoff action '{other}'"))),
            }
        }
        "chatAppUpdate" => {
            let id = str_field("id")?;
            let action = str_field("action")?;
            let raw = match action {
                "alsoSends" => bots::enforce::call(
                    manager,
                    "chatAppAlsoSends",
                    &json!({ "id": id, "services": payload["services"] }),
                )
                .map_err(map_bot_err_tagged)?,
                "link" => {
                    let service = str_field("service")?;
                    bots::enforce::call(
                        manager,
                        "chatAppLink",
                        &json!({ "id": id, "service": service }),
                    )
                    .map_err(map_bot_err_tagged)?
                }
                "unlink" => {
                    let service = str_field("service")?;
                    let chat = str_field("chat")?;
                    bots::enforce::call(
                        manager,
                        "chatAppUnlink",
                        &json!({ "id": id, "service": service, "chat": chat }),
                    )
                    .map_err(map_bot_err_tagged)?
                }
                "connect" => {
                    let service = str_field("service")?;
                    let values = json!({
                        "token": payload["token"],
                        "botToken": payload["botToken"],
                        "appToken": payload["appToken"],
                    });
                    bots::chat_apps::connect(id, service, &values).map_err(map_bot_err_tagged)?;
                    bots::enforce::call(manager, "chatApps", &json!({ "id": id }))
                        .map_err(map_bot_err_tagged)?
                }
                "disconnect" => {
                    let service = str_field("service")?;
                    bots::chat_apps::disconnect(id, service).map_err(map_bot_err_tagged)?;
                    bots::enforce::call(manager, "chatApps", &json!({ "id": id }))
                        .map_err(map_bot_err_tagged)?
                }
                other => {
                    return Err(tag_err(
                        "invalid_params",
                        format!("unknown chatAppUpdate action '{other}'"),
                    ));
                }
            };
            Ok(sanitize_chat_apps_view(id, raw))
        }
        "setQuietHours" => {
            let id = str_field("id")?;
            let qh_opt: Option<QuietHours> = match payload.get("quietHours") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| tag_err("invalid_params", format!("invalid quietHours: {e}")))?,
                ),
            };
            let res = bots::enforce::call(
                manager,
                "quietHours",
                &json!({ "id": id, "quietHours": qh_opt }),
            )
            .map_err(map_bot_err_tagged)?;
            Ok(json!({
                "botId": id,
                "quietHours": res.get("quietHours").cloned().unwrap_or(Value::Null),
            }))
        }
        "fixDismiss" => {
            let fix_id = str_field("fixId")?;
            let fix = bots::fixes::dismiss(manager.sink().as_ref(), fix_id)
                .map_err(map_bot_err_tagged)?;
            Ok(json!({
                "fixId": fix.id,
                "dismissed": true,
            }))
        }
        "checkInNow" | "checkInCancel" => {
            let bot_id = str_field("id")?;
            let bot = bots::get(bot_id).map_err(map_bot_err_tagged)?;
            let session_id = payload.get("sessionId").and_then(Value::as_str);
            let checkin_id = match payload
                .get("checkInId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(explicit) => explicit.to_string(),
                None => bots::checkins::list(Some(&bot.id), session_id, false)
                    .map_err(map_bot_err_tagged)?
                    .into_iter()
                    .next()
                    .map(|c| c.id)
                    .ok_or_else(|| tag_err("not_found", "No active check-in found for this bot."))?,
            };
            let now = chrono::Utc::now();
            if operation == "checkInNow" {
                let updated = bots::checkins::run_now(manager, &checkin_id, Some(&bot.id), now)
                    .map_err(map_bot_err_tagged)?;
                let check_in = (updated.state == bots::checkins::CheckinState::Pending)
                    .then(|| bots::phone::sanitize_checkin(&updated));
                Ok(json!({ "ok": true, "checkIn": check_in }))
            } else {
                bots::checkins::cancel(manager.sink().as_ref(), &checkin_id, Some(&bot.id), now)
                    .map_err(map_bot_err_tagged)?;
                Ok(json!({ "ok": true, "checkIn": Value::Null }))
            }
        }
        other => bail!("unsupported botsManage operation '{other}'"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_structs_reject_unknown_fields() {
        assert!(serde_json::from_value::<BotCreateParams>(json!({
            "roleTemplateId": "cto",
            "name": "Atlas",
            "extra": 1
        }))
        .is_err());
        assert!(serde_json::from_value::<BotWriteRoleParams>(json!({
            "id": "bot-1",
            "text": "hello",
            "unknownField": true
        }))
        .is_err());
        assert!(serde_json::from_value::<BotWriteBriefParams>(json!({
            "text": "brief",
            "bogus": 42
        }))
        .is_err());
        assert!(serde_json::from_value::<BotHandoffActionParams>(json!({
            "action": "stop",
            "number": 1,
            "extra": "nope"
        }))
        .is_err());
        assert!(serde_json::from_value::<BotChatAppUpdateParams>(json!({
            "action": "link",
            "id": "bot-1",
            "service": "slack",
            "leak": true
        }))
        .is_err());
    }

    #[test]
    fn sanitize_memory_view_strips_all_absolute_host_paths() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        std::fs::write(home.join("ROLE.md"), "role content").unwrap();
        std::fs::write(home.join("MEMORY.md"), "- note 1\n").unwrap();
        let raw = json!({
            "role": {
                "path": home.join("ROLE.md").to_string_lossy(),
                "text": "role content",
                "hash": "abc",
            },
            "memory": {
                "places": [{
                    "key": "bot",
                    "path": home.join("MEMORY.md").to_string_lossy(),
                    "text": "- note 1\n",
                    "lines": ["- note 1"],
                }],
                "topics": [{
                    "place": "bot",
                    "name": "arch",
                    "path": home.join("memory/arch.md").to_string_lossy(),
                    "lines": 3,
                }]
            },
            "secrets": [home.join("ROLE.md").to_string_lossy()]
        });
        let sanitized = sanitize_memory_view("bot-123", home, raw);
        let serialized = sanitized.to_string();
        assert!(!serialized.contains(home.to_string_lossy().as_ref()));
        assert_eq!(sanitized["botId"], "bot-123");
        assert_eq!(sanitized["role"]["path"], "ROLE.md");
        assert!(sanitized["role"]["mtimeMs"].as_u64().is_some());
        assert_eq!(sanitized["memory"]["places"][0]["path"], "MEMORY.md");
        assert!(sanitized["memory"]["places"][0]["hash"].as_str().is_some());
        assert!(sanitized["memory"]["places"][0]["mtimeMs"].as_u64().is_some());
        assert_eq!(sanitized["memory"]["topics"][0]["path"], "memory/arch.md");
        assert_eq!(sanitized["secrets"][0], "ROLE.md");
    }

    #[test]
    fn sanitize_chat_apps_never_leaks_tokens() {
        let raw = json!({
            "services": [
                {
                    "service": "slack",
                    "connected": true,
                    "state": "connected",
                    "token": "xoxb-secret-token",
                    "botToken": "xoxb-secret-token",
                    "appToken": "xapp-secret-token",
                    "signingSecret": "sign-secret",
                    "account": { "name": "Acme" },
                    "links": []
                }
            ],
            "alsoSendsTo": ["slack"],
            "activity": []
        });
        let sanitized = sanitize_chat_apps_view("bot-1", raw);
        let text = sanitized.to_string();
        assert!(!text.contains("xoxb-secret-token"));
        assert!(!text.contains("xapp-secret-token"));
        assert!(!text.contains("sign-secret"));
        assert_eq!(sanitized["services"][0]["connected"], true);
        assert_eq!(sanitized["services"][0]["account"]["name"], "Acme");
    }

    #[test]
    fn optimistic_mtime_guard_reports_conflict_code() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("ROLE.md");
        std::fs::write(&file, "v1").unwrap();
        let actual = file_mtime_ms(&file).unwrap();
        assert!(check_expected_mtime(&file, Some(actual), "ROLE.md").is_ok());
        let err = check_expected_mtime(&file, Some(actual.saturating_sub(5000)), "ROLE.md").unwrap_err();
        let decoded = decode_runtime_err(err);
        let rpc = decoded.downcast_ref::<PhoneRpcError>().expect("PhoneRpcError");
        assert_eq!(rpc.0.code, "conflict");
    }
}
