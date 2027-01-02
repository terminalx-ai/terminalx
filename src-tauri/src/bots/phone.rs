//! What a paired phone reads of the bots and does with them (PRO-479).
//!
//! A phone reaches this through its own connection only
//! (`local_runtime::mobile::execute`, method `bots`), admitted from its
//! device record: no process in a bot's session holds one. Its acts are the
//! owner's and go through the very operations the window's are made with
//! (`enforce::call`): an answer is `itemAnswer`, a pause `pause`. Nothing here
//! answers, pauses or resumes by a path of its own.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::Result;
use serde_json::{json, Value};

use super::items::{self, ItemState};
use crate::session::SessionManager;
use crate::store::index::{self, SessionEntry, TabStatus};

/// The most of a bot's role a phone is sent; past it the phone says it was cut.
const ROLE_BYTES: usize = 32 * 1024;
/// How many of a bot's chats a phone lists, newest first.
const CHATS: usize = 30;

/// The operations a phone may make: reads, and the owner's acts (`acts`).
pub const OPERATIONS: [&str; 7] = ["list", "home", "items", "answer", "pause", "resume", "pauseAll"];

/// Whether `operation` changes something, so only a phone allowed to drive sessions may make it.
pub fn acts(operation: &str) -> bool {
    matches!(operation, "answer" | "pause" | "resume" | "pauseAll")
}

/// One phone operation. `params` are the phone's, already checked by the phone RPC for their names.
pub fn call(manager: &SessionManager, operation: &str, params: &Value) -> Result<Value> {
    super::require_enabled()?;
    let id = || params["id"].as_str().ok_or_else(|| super::refused("id must be a string"));
    match operation {
        "list" => list(manager, None),
        "home" => home(manager, id()?),
        "items" => items::listing(&super::get(id()?)?.id),
        "answer" => {
            let mut call = json!({"id": id()?, "number": params["number"]});
            match (params.get("answer").filter(|value| !value.is_null()), params["text"].as_str()) {
                (Some(index), _) => call["answer"] = index.clone(),
                (None, Some(text)) => call["text"] = json!(text),
                (None, None) => return Err(super::refused("Choose an answer, or write one.")),
            }
            if let Some(question) = params["question"].as_str() {
                call["question"] = json!(question);
            }
            // A paired phone allowed to drive is the person (its device grant, checked by the runtime before this):
            // so an answer that approves a run's plan (PRO-476) is theirs, said here rather than left to a default.
            // The question's id it was shown is what `runs::refuse_approval` asks for, and the phone always sends it.
            call[super::BY_PERSON] = json!(true);
            super::enforce::call(manager, "itemAnswer", &call)
        }
        "pause" => super::enforce::call(manager, "pause", &json!({"id": id()?, "from": super::pause::FROM_PHONE})),
        "resume" => super::enforce::call(manager, "resume", &json!({"id": id()?})),
        "pauseAll" => super::enforce::call(manager, "pauseAll", &json!({"from": super::pause::FROM_PHONE})),
        other => Err(super::refused(format!("Unknown bots operation {other}"))),
    }
}

/// The calls a workspace connection makes to the bots that live on this
/// runtime (PRO-482, `bots/1` in `remote::protocol`): the phone's and the
/// window's `list`, `home` and `answer`, for the bots of the person `user`
/// alone. On a cloud workspace other members connect too: a bot moved there
/// is its owner's (`moving::OWNER_USER_KEY`), and nobody else sees it.
pub fn workspace_call(manager: &SessionManager, operation: &str, params: &Value, user: Option<&str>) -> Result<Value> {
    super::require_enabled()?;
    let mine: BTreeSet<String> = super::listing()?.bots.into_iter().filter(|bot| bot.runs_on.here() && super::moving::belongs_to(bot, user)).map(|bot| bot.id).collect();
    match operation {
        "list" => {
            let mut answer = list(manager, Some(&mine))?;
            let keep = |value: &Value| value["botId"].as_str().or_else(|| value["id"].as_str()).is_some_and(|id| mine.contains(id));
            // Only these bots were read. Held once more, for every list there is: one that names no bot goes.
            for list in answer["needsYou"].as_object_mut().into_iter().flat_map(|part| part.values_mut()).filter_map(Value::as_array_mut) {
                list.retain(keep);
            }
            for path in ["/bots/bots", "/team"] {
                if let Some(list) = answer.pointer_mut(path).and_then(Value::as_array_mut) {
                    list.retain(keep);
                }
            }
            answer["bots"]["unreadable"] = json!(0);
            Ok(answer)
        }
        "home" | "answer" => {
            let id = params["id"].as_str().ok_or_else(|| super::refused("id must be a string"))?;
            if !mine.contains(id) {
                return Err(super::refused(format!("No bot of yours has the id {id} here.")));
            }
            call(manager, operation, params)
        }
        other => Err(super::refused(format!("Unknown bots operation {other}"))),
    }
}

/// Phone-safe check-in summary: omits the internal stateless `prompt` so it never leaks to mobile UI.
pub(crate) fn sanitize_checkin(checkin: &super::checkins::BotCheckin) -> Value {
    json!({
        "id": checkin.id,
        "nextAt": checkin.next_at,
        "remaining": checkin.remaining,
        "sessionId": checkin.session_id,
        "reason": checkin.title,
        "state": checkin.state,
    })
}

fn fixes_for_phone(allowed_bots: Option<&[&super::Bot]>) -> (Vec<Value>, usize) {
    let Ok(listed) = super::fixes::listing() else {
        return (Vec::new(), 0);
    };
    let matches_bot = |fix: &super::fixes::BotFix, bot: &super::Bot| {
        fix.bots.iter().any(|name| {
            name.eq_ignore_ascii_case(&bot.id)
                || name.eq_ignore_ascii_case(&bot.slug)
                || name.eq_ignore_ascii_case(&bot.name)
        })
    };
    let mut visible = Vec::new();
    let mut applied = 0usize;
    for fix in listed.fixes {
        if let Some(bots) = allowed_bots {
            if !bots.iter().any(|bot| matches_bot(&fix, bot)) {
                continue;
            }
        }
        if fix.state == super::fixes::BotFixState::Dismissed {
            continue;
        }
        if fix.state == super::fixes::BotFixState::Applied {
            applied += 1;
        }
        if let Ok(val) = serde_json::to_value(&fix) {
            visible.push(val);
        }
    }
    (visible, applied)
}

/// The Bots tab: every bot, what needs the owner across them, and a line on what each is doing.
///
/// `working` is its most recently changed item in progress; with none, what its
/// sessions in a turn are on (PRO-515: a bot whose chat, duty or worker runs
/// is never sent as doing nothing). Sessions that cannot be read leave the item's line alone. `only`: the bots the
/// caller may see, by id; every bot when `None`.
fn list(manager: &SessionManager, only: Option<&BTreeSet<String>>) -> Result<Value> {
    let mut listing = super::listing()?;
    listing.bots.retain(|bot| only.is_none_or(|only| only.contains(&bot.id)));
    let needs_you = items::needs_you(manager, only)?;
    let duties = next_checks();
    let sessions = match index::stored() {
        Ok(stored) => Some(stored),
        Err(error) => {
            log::warn!("read the sessions to say what each bot is doing: {error:#}");
            None
        }
    };
    let empty: &[SessionEntry] = &[];
    let sessions_slice = sessions.as_deref().unwrap_or(empty);
    let team: Vec<Value> = listing
        .bots
        .iter()
        .map(|bot| {
            let working = items::read_cached(&bot.id)
                .ok()
                .and_then(|list| {
                    list.items
                        .iter()
                        .filter(|item| item.state == ItemState::InProgress)
                        .max_by(|a, b| a.modified.cmp(&b.modified))
                        .map(|item| (item.title.clone(), item.modified.clone()))
                })
                .or_else(|| super::pause::running_now(manager, bot, sessions_slice));
            json!({
                "botId": bot.id,
                "working": working.as_ref().map(|(what, _)| what.clone()),
                "workingSince": working.as_ref().map(|(_, since)| since.clone()),
                "nextCheck": duties.get(&bot.id),
                "usageLimit": usage_limit(&bot.id, sessions_slice, chrono::Utc::now().timestamp_millis()),
            })
        })
        .collect();
    let bot_refs: Vec<&super::Bot> = listing.bots.iter().collect();
    let (fixes, applied_fixes_count) = fixes_for_phone(only.map(|_| bot_refs.as_slice()));
    Ok(json!({
        "bots": listing,
        "needsYou": needs_you,
        "team": team,
        "fixes": fixes,
        "appliedFixesCount": applied_fixes_count,
    }))
}

/// The usage limit that keeps bot `id` from working: one a session of its stopped at, while none of its sessions is at
/// work. Of several, the one that resets last. The desktop's twin is `usageLimitOf` in `src/lib/botStops.ts`.
fn usage_limit(id: &str, sessions: &[index::SessionEntry], now_ms: i64) -> Option<index::UsageLimit> {
    let tabs: Vec<_> = sessions.iter().filter(|entry| !entry.archived && super::chat::acting_bot(entry).as_deref() == Some(id)).flat_map(|entry| &entry.tabs).collect();
    if tabs.iter().any(|tab| tab.status == index::TabStatus::InProgress) {
        return None;
    }
    tabs.iter().filter_map(|tab| tab.usage_limit()).filter(|limit| limit.holds_at(now_ms)).max_by_key(|limit| limit.resets_at_ms.unwrap_or(i64::MAX))
}

/// The soonest next run of each bot's duties that are on, by bot id.
fn next_checks() -> BTreeMap<String, String> {
    let mut next: BTreeMap<String, String> = BTreeMap::new();
    let Ok(automations) = crate::store::automations::list() else { return next };
    for automation in automations.iter().filter(|automation| automation.enabled && !automation.next_run_at.is_empty()) {
        let Some(owner) = super::duties::owner(automation) else { continue };
        let soonest = next.entry(owner.id).or_insert_with(|| automation.next_run_at.clone());
        if automation.next_run_at < *soonest {
            *soonest = automation.next_run_at.clone();
        }
    }
    next
}

/// The bots a session's row on the phone may name, by id: those [`list`] gives it, so a row tells a phone of no bot it
/// could not list. None while Bots is off.
pub fn row_bots() -> BTreeMap<String, super::Bot> {
    if !super::enabled() {
        return BTreeMap::new();
    }
    match super::listing() {
        Ok(listing) => listing.bots.into_iter().map(|bot| (bot.id.clone(), bot)).collect(),
        Err(error) => {
            log::warn!("read the bots to name them on the phone's sessions: {error:#}");
            BTreeMap::new()
        }
    }
}

/// The bot `entry` works for, as its row carries it: whose chat it is (`chat`), or that started it.
pub fn row_bot(bots: &BTreeMap<String, super::Bot>, entry: &SessionEntry) -> Option<Value> {
    let bot = bots.get(&super::chat::acting_bot(entry)?)?;
    Some(json!({"id": bot.id, "name": bot.name, "roleTemplateId": bot.role_template_id, "chat": super::chat::session_bot(entry).is_some()}))
}

/// A bot's home on the phone: its record, its list, its chats, its duties and its role.
fn home(manager: &SessionManager, id: &str) -> Result<Value> {
    let bot = super::get(id)?;
    let list = items::listing(&bot.id)?;
    let pending_checkins = super::checkins::list(Some(&bot.id), None, false).unwrap_or_default();
    let active_checkin = pending_checkins.first().map(sanitize_checkin);
    let mut checkins_by_session: BTreeMap<String, Value> = BTreeMap::new();
    for checkin in &pending_checkins {
        checkins_by_session
            .entry(checkin.session_id.clone())
            .or_insert_with(|| sanitize_checkin(checkin));
    }
    let chats: Vec<Value> = chats_of(&bot.id)
        .iter()
        .take(CHATS)
        .map(|entry| {
            let mut row = chat(manager, entry);
            if let Some(ci) = checkins_by_session.get(&entry.id) {
                row["checkIn"] = ci.clone();
            }
            row
        })
        .collect();
    let (fixes, applied_fixes_count) = fixes_for_phone(Some(&[&bot]));
    let duties: Vec<Value> = super::duties::duties_of(&bot.id)?
        .iter()
        .map(|duty| {
            json!({
                "id": duty.id,
                "name": duty.name,
                "enabled": duty.enabled,
                "schedule": duty.schedule,
                "events": duty.event_trigger.is_some() || duty.issue_trigger.is_some(),
                "nextRunAt": duty.next_run_at,
                "lastRunAt": duty.last_run_at,
                "lastOutcome": duty.last_outcome,
            })
        })
        .collect();
    let role = match super::role_read(&bot.id) {
        Ok(text) => {
            let cut = text.len() > ROLE_BYTES;
            json!({"text": if cut { truncate(&text, ROLE_BYTES) } else { text }, "cut": cut})
        }
        Err(error) => json!({"unreadable": format!("{error:#}")}),
    };
    let mut out = json!({
        "bot": bot,
        "items": list,
        "chats": chats,
        "duties": duties,
        "role": role,
        "fixes": fixes,
        "appliedFixesCount": applied_fixes_count,
    });
    if let Some(checkin) = active_checkin {
        out["checkIn"] = checkin;
    }
    Ok(out)
}

/// The bot's chats and bot-started sessions that are not archived, the home chat first and then the newest.
fn chats_of(id: &str) -> Vec<SessionEntry> {
    let mut chats: Vec<SessionEntry> = index::stored()
        .map(|sessions| {
            sessions
                .iter()
                .filter(|entry| !entry.archived && super::chat::acting_bot(entry).as_deref() == Some(id))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    chats.sort_by(|a, b| b.modified.cmp(&a.modified));
    // The newest home chat is the home chat (`chat::home_chat`).
    if let Some(at) = chats.iter().enumerate().filter(|(_, entry)| is_home(entry)).max_by(|a, b| a.1.created.cmp(&b.1.created)).map(|(at, _)| at) {
        let home = chats.remove(at);
        chats.insert(0, home);
    }
    chats
}

fn is_home(entry: &SessionEntry) -> bool {
    super::chat::session_bot(entry).is_some_and(|reference| reference.home)
}

fn chat(manager: &SessionManager, entry: &SessionEntry) -> Value {
    let now = chrono::Utc::now().timestamp_millis();
    let tab = entry.active_tab.as_deref().and_then(|id| entry.tabs.iter().find(|tab| tab.id == id)).or(entry.tabs.first());
    json!({
        "sessionId": entry.id,
        "tabId": tab.map(|tab| tab.id.clone()),
        "title": shown_title(entry),
        "modified": entry.modified,
        "home": is_home(entry),
        "duty": entry.automation.is_some(),
        // At work, or about to go on by itself, as its row says. An agent whose turn is over still has its program, and
        // a turn that an ended runtime left open has none.
        "running": entry.tabs.iter().any(|tab| (tab.status == TabStatus::InProgress && manager.is_running(&entry.id, &tab.id)) || tab.goes_on_by_itself(now)),
    })
}

/// The name a chat is listed by: one still called "Chat with …" goes by what its tab is about, as in the window
/// (`botChatTitle` in `src/components/bots/BotChatRow.tsx`).
fn shown_title(entry: &SessionEntry) -> &str {
    let tab = entry.active_tab.as_deref().and_then(|id| entry.tab(id)).or(entry.tabs.first());
    let about = tab.and_then(|tab| tab.title.as_deref()).map(str::trim).filter(|title| !title.is_empty());
    match about {
        Some(about) if super::chat::is_default_chat_title(entry) => about,
        _ => &entry.title,
    }
}

/// The bot's home chat as it is, never made or brought back here: a notice
/// opens the chat a question came from, and a read changes nothing.
pub fn home_chat_of(id: &str) -> Option<(String, String)> {
    let entry = chats_of(id).into_iter().next().filter(is_home)?;
    let tab = entry.active_tab.clone().or_else(|| entry.tabs.first().map(|tab| tab.id.clone()))?;
    Some((entry.id, tab))
}

fn truncate(text: &str, bytes: usize) -> String {
    let mut end = bytes.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

#[cfg(test)]
#[path = "phone_tests.rs"]
mod tests;
