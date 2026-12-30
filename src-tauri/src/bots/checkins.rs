//! Bounded, self-scheduled bot check-ins: a bot schedules follow-up checks in
//! one of its chats for a fixed number of attempts at a fixed interval, never
//! infinitely. Persisted atomically in `bot-checkins.json` at the store root.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::{Context, Result};
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{chat, not_found, refused, Bot};
use crate::events::BotMessage;
use crate::session::SessionManager;
use crate::sink::EventSink;
use crate::store::index;

/// Where check-ins are persisted at the store root.
pub const FILE: &str = "bot-checkins.json";
/// Event emitted on the sink whenever check-ins change.
pub const CHANGED_EVENT: &str = "bot_checkins_changed";
const READ_LIMIT: u64 = 4 * 1024 * 1024;

/// Shortest allowed interval between check-ins (30 seconds).
pub const MIN_EVERY_SECONDS: u64 = 30;
/// Longest allowed interval between check-ins (7 days).
pub const MAX_EVERY_SECONDS: u64 = 7 * 24 * 3600;
/// Fewest allowed repetitions.
pub const MIN_TIMES: u32 = 1;
/// Most allowed repetitions so no check-in ever runs forever.
pub const MAX_TIMES: u32 = 20;
/// Most pending check-ins one bot may hold at a time.
pub const MAX_PENDING_PER_BOT: usize = 20;
/// Most pending check-ins one chat session may hold at a time.
pub const MAX_PENDING_PER_SESSION: usize = 5;
/// Most check-in fires allowed for one bot in a rolling hour.
pub const MAX_FIRES_PER_HOUR: usize = 20;
/// Consecutive delivery failures before a check-in is cancelled instead of retrying forever.
pub const MAX_FAILURES: u32 = 3;
/// Backoff in seconds after a transient delivery failure.
pub const RETRY_BACKOFF_SECONDS: i64 = 60;
/// Maximum title length in characters.
pub const MAX_TITLE_CHARS: usize = 120;
/// Maximum stateless prompt length in characters.
pub const MAX_PROMPT_CHARS: usize = 2000;
/// Closed (completed or cancelled) check-ins kept in the file for inspection.
const KEEP_CLOSED: usize = 100;
/// Author id on check-in turns injected by TerminalX.
const APP_AUTHOR: &str = "terminalx";

/// Lifecycle state of a scheduled check-in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckinState {
    Pending,
    Completed,
    Cancelled,
}

impl CheckinState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
        }
    }
}

fn default_silent_on_chat_apps() -> bool {
    true
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// One bounded, self-scheduled check-in for a bot's chat session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotCheckin {
    pub id: String,
    pub bot_id: String,
    pub session_id: String,
    pub tab_id: String,
    pub title: String,
    /// Stateless instruction sent to the bot when the check-in fires; never shown verbatim in chat UI.
    pub prompt: String,
    pub every_seconds: u64,
    pub remaining: u32,
    pub max_times: u32,
    pub next_at: String,
    #[serde(default = "default_silent_on_chat_apps")]
    pub silent_on_chat_apps: bool,
    pub created_at: String,
    pub state: CheckinState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub fail_count: u32,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, Value>,
}

/// Parameters for scheduling a new check-in.
#[derive(Debug, Clone)]
pub struct NewCheckin {
    pub bot_id: String,
    pub session_id: String,
    pub tab_id: String,
    pub title: String,
    pub prompt: String,
    pub every_seconds: u64,
    pub max_times: u32,
    pub silent_on_chat_apps: bool,
}

/// On-disk store for all bots' check-ins and rolling per-bot fire history.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckinStore {
    #[serde(default)]
    pub checkins: Vec<BotCheckin>,
    /// Recent fire timestamps by bot id, pruned to the last hour for rate limiting.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fires: BTreeMap<String, Vec<String>>,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, Value>,
}

impl CheckinStore {
    fn trim(&mut self, now: DateTime<Utc>) {
        // Prune fire timestamps older than one hour.
        let cutoff = now - TimeDelta::hours(1);
        for timestamps in self.fires.values_mut() {
            timestamps.retain(|ts| parse_time(ts).is_some_and(|at| at > cutoff));
        }
        self.fires.retain(|_, timestamps| !timestamps.is_empty());

        // Keep all pending check-ins and the newest KEEP_CLOSED closed ones.
        let closed_count = self.checkins.iter().filter(|c| c.state != CheckinState::Pending).count();
        let mut drop_closed = closed_count.saturating_sub(KEEP_CLOSED);
        if drop_closed > 0 {
            self.checkins.retain(|c| {
                if drop_closed > 0 && c.state != CheckinState::Pending {
                    drop_closed -= 1;
                    return false;
                }
                true
            });
        }
    }

    fn fires_in_last_hour(&self, bot_id: &str, now: DateTime<Utc>) -> usize {
        let cutoff = now - TimeDelta::hours(1);
        self.fires
            .get(bot_id)
            .map(|list| list.iter().filter(|ts| parse_time(ts).is_some_and(|at| at > cutoff)).count())
            .unwrap_or(0)
    }

    fn record_fire(&mut self, bot_id: &str, now: DateTime<Utc>) {
        self.fires.entry(bot_id.to_owned()).or_default().push(stamp(now));
    }
}

static LOCK: Mutex<()> = Mutex::new(());

fn path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join(FILE))
}

fn parse_time(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value).ok().map(|at| at.with_timezone(&Utc))
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn clean_line(text: &str, max_chars: usize) -> String {
    let single: String = text
        .chars()
        .map(|c| if c == '\n' || c == '\r' || c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control())
        .collect();
    let collapsed = single.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(max_chars).collect()
}

fn clean_prompt(text: &str) -> String {
    let clean: String = text
        .chars()
        .filter(|c| *c == '\n' || *c == '\t' || !c.is_control())
        .collect();
    clean.trim().chars().take(MAX_PROMPT_CHARS).collect()
}

/// Parse a human duration like `30s`, `5m`, `2h`, `1d`, or `1h30m` into bounded seconds.
pub fn parse_every(raw: &str) -> Result<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(refused("Use a duration like 5m, 1h or 90s (between 30s and 7d)."));
    }
    let mut total: u64 = 0;
    let mut chars = trimmed.chars().peekable();
    let mut any = false;
    while chars.peek().is_some() {
        let mut digits = String::new();
        while let Some(&ch) = chars.peek() {
            if ch.is_ascii_digit() {
                digits.push(ch);
                chars.next();
            } else {
                break;
            }
        }
        if digits.is_empty() {
            return Err(refused(format!(
                "\"{trimmed}\" is not a duration: use something like 5m, 1h or 90s (between 30s and 7d)."
            )));
        }
        let amount: u64 = digits
            .parse()
            .map_err(|_| refused(format!("\"{trimmed}\" is too large: use a duration between 30s and 7d.")))?;
        let unit = chars.next().ok_or_else(|| {
            refused(format!(
                "\"{trimmed}\" needs a unit (s, m, h or d), such as 5m or 90s."
            ))
        })?;
        let mult: u64 = match unit.to_ascii_lowercase() {
            's' => 1,
            'm' => 60,
            'h' => 3600,
            'd' => 86_400,
            _ => {
                return Err(refused(format!(
                    "\"{trimmed}\" uses an unknown unit \"{unit}\": use s, m, h or d."
                )));
            }
        };
        let part = amount
            .checked_mul(mult)
            .ok_or_else(|| refused("That duration is too large: use between 30s and 7d."))?;
        total = total
            .checked_add(part)
            .ok_or_else(|| refused("That duration is too large: use between 30s and 7d."))?;
        any = true;
    }
    if !any || !(MIN_EVERY_SECONDS..=MAX_EVERY_SECONDS).contains(&total) {
        return Err(refused(format!(
            "A check-in interval must be between {MIN_EVERY_SECONDS}s and 7d."
        )));
    }
    Ok(total)
}

/// Read the check-ins store from disk (empty store when the file does not yet exist).
pub fn read() -> Result<CheckinStore> {
    let path = path()?;
    let meta = match std::fs::metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(CheckinStore::default()),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    anyhow::ensure!(
        meta.len() <= READ_LIMIT,
        "{} is larger than {} MB",
        path.display(),
        READ_LIMIT / 1024 / 1024
    );
    let bytes = std::fs::read(&path).with_context(|| format!("read {}", path.display()))?;
    serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display()))
}

/// Read, mutate, trim, and atomically write the check-ins store under its lock.
fn change<T>(now: DateTime<Utc>, apply: impl FnOnce(&mut CheckinStore) -> Result<T>) -> Result<T> {
    let _held = LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut store = read()?;
    let answer = apply(&mut store)?;
    store.trim(now);
    crate::store::write_json(&path()?, &store)?;
    Ok(answer)
}

fn emit_changed(sink: &dyn EventSink, bot_id: &str) {
    sink.emit(CHANGED_EVENT, &json!({ "botId": bot_id }));
}

/// Schedule a new bounded check-in.
pub fn add(sink: &dyn EventSink, input: NewCheckin, now: DateTime<Utc>) -> Result<BotCheckin> {
    super::require_enabled()?;
    let _bot = super::get(&input.bot_id)?;
    let title = clean_line(&input.title, MAX_TITLE_CHARS);
    if title.is_empty() {
        return Err(refused("A check-in needs a short title."));
    }
    let prompt = clean_prompt(&input.prompt);
    if prompt.is_empty() {
        return Err(refused("A check-in needs a prompt telling the bot what to check."));
    }
    if !(MIN_EVERY_SECONDS..=MAX_EVERY_SECONDS).contains(&input.every_seconds) {
        return Err(refused(format!(
            "A check-in interval must be between {MIN_EVERY_SECONDS}s and 7d."
        )));
    }
    if !(MIN_TIMES..=MAX_TIMES).contains(&input.max_times) {
        return Err(refused(format!(
            "A check-in must run between {MIN_TIMES} and {MAX_TIMES} times."
        )));
    }
    if input.session_id.trim().is_empty() || input.tab_id.trim().is_empty() {
        return Err(refused("A check-in needs a chat session and tab to check back into."));
    }

    let created = change(now, |store| {
        let bot_pending = store
            .checkins
            .iter()
            .filter(|c| c.bot_id == input.bot_id && c.state == CheckinState::Pending)
            .count();
        if bot_pending >= MAX_PENDING_PER_BOT {
            return Err(refused(format!(
                "This bot already has {MAX_PENDING_PER_BOT} pending check-ins: cancel one before adding another."
            )));
        }
        let session_pending = store
            .checkins
            .iter()
            .filter(|c| {
                c.bot_id == input.bot_id
                    && c.session_id == input.session_id
                    && c.state == CheckinState::Pending
            })
            .count();
        if session_pending >= MAX_PENDING_PER_SESSION {
            return Err(refused(format!(
                "This chat already has {MAX_PENDING_PER_SESSION} pending check-ins: cancel one before adding another."
            )));
        }
        let next_at = stamp(now + TimeDelta::seconds(input.every_seconds as i64));
        let checkin = BotCheckin {
            id: format!("chk_{}", uuid::Uuid::now_v7().simple()),
            bot_id: input.bot_id.clone(),
            session_id: input.session_id.clone(),
            tab_id: input.tab_id.clone(),
            title,
            prompt,
            every_seconds: input.every_seconds,
            remaining: input.max_times,
            max_times: input.max_times,
            next_at,
            silent_on_chat_apps: input.silent_on_chat_apps,
            created_at: stamp(now),
            state: CheckinState::Pending,
            last_run_at: None,
            fail_count: 0,
            unknown: BTreeMap::new(),
        };
        store.checkins.push(checkin.clone());
        Ok(checkin)
    })?;
    emit_changed(sink, &created.bot_id);
    Ok(created)
}

/// List check-ins, optionally narrowed by bot, session, and whether closed entries are included.
pub fn list(bot_id: Option<&str>, session_id: Option<&str>, include_closed: bool) -> Result<Vec<BotCheckin>> {
    super::require_enabled()?;
    let store = read()?;
    let mut rows: Vec<BotCheckin> = store
        .checkins
        .into_iter()
        .filter(|c| bot_id.is_none_or(|id| c.bot_id == id))
        .filter(|c| session_id.is_none_or(|id| c.session_id == id))
        .filter(|c| include_closed || c.state == CheckinState::Pending)
        .collect();
    rows.sort_by(|a, b| {
        let rank = |s: CheckinState| if s == CheckinState::Pending { 0 } else { 1 };
        rank(a.state)
            .cmp(&rank(b.state))
            .then_with(|| a.next_at.cmp(&b.next_at))
            .then_with(|| a.created_at.cmp(&b.created_at))
    });
    Ok(rows)
}

/// Cancel a pending check-in. When `bot_scope` is set, refuses to cancel another bot's check-in.
pub fn cancel(sink: &dyn EventSink, id: &str, bot_scope: Option<&str>, now: DateTime<Utc>) -> Result<BotCheckin> {
    super::require_enabled()?;
    let updated = change(now, |store| {
        let Some(entry) = store.checkins.iter_mut().find(|c| c.id == id) else {
            return Err(not_found(id));
        };
        if let Some(scope) = bot_scope {
            if entry.bot_id != scope {
                return Err(refused("A bot can only cancel its own check-ins."));
            }
        }
        match entry.state {
            CheckinState::Pending => {
                entry.state = CheckinState::Cancelled;
                entry.remaining = 0;
            }
            CheckinState::Cancelled => {}
            CheckinState::Completed => {
                return Err(refused("That check-in already finished."));
            }
        }
        Ok(entry.clone())
    })?;
    emit_changed(sink, &updated.bot_id);
    Ok(updated)
}

/// Resolve the target `(session_id, tab_id)` for a bot check-in, falling back to the bot's home chat.
pub fn resolve_target(sink: &dyn EventSink, bot: &Bot, session_id: Option<&str>, tab_id: Option<&str>) -> Result<(String, String)> {
    if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
        let entry = index::get(sid).map_err(|_| refused(format!("No chat session has the id {sid}.")))?;
        if entry.archived {
            return Err(refused("That chat is archived: pick an open chat for the check-in."));
        }
        if chat::acting_bot(&entry).as_deref() != Some(bot.id.as_str()) {
            return Err(refused(format!("That chat does not belong to {}.", bot.name)));
        }
        let chosen_tab = tab_id
            .and_then(|tid| entry.tabs.iter().find(|t| t.id == tid && !t.is_terminal()))
            .or_else(|| entry.tabs.iter().find(|t| !t.is_terminal()))
            .ok_or_else(|| refused("That chat has no agent tab."))?;
        return Ok((entry.id, chosen_tab.id.clone()));
    }
    let home = chat::home_chat(sink, &bot.id)?;
    let tab = home
        .tabs
        .iter()
        .find(|t| !t.is_terminal())
        .ok_or_else(|| refused("The bot's home chat has no agent tab."))?;
    Ok((home.id, tab.id.clone()))
}

/// Deliver a fired check-in into its bot's chat session as a TerminalX message.
fn deliver_to_chat(manager: &SessionManager, bot: &Bot, checkin: &BotCheckin) -> Result<()> {
    let target = index::get(&checkin.session_id)
        .ok()
        .filter(|entry| !entry.archived && chat::acting_bot(entry).as_deref() == Some(bot.id.as_str()))
        .and_then(|entry| {
            entry
                .tabs
                .iter()
                .find(|t| t.id == checkin.tab_id && !t.is_terminal())
                .or_else(|| entry.tabs.iter().find(|t| !t.is_terminal()))
                .map(|t| (entry.id.clone(), t.id.clone()))
        });
    let (session_id, tab_id) = match target {
        Some(pair) => pair,
        None => {
            let home = chat::home_chat(manager.sink().as_ref(), &bot.id)?;
            let tab = home
                .tabs
                .iter()
                .find(|t| !t.is_terminal())
                .map(|t| t.id.clone())
                .ok_or_else(|| anyhow::anyhow!("the home chat has no agent tab"))?;
            (home.id, tab)
        }
    };
    let author = crate::local_sharing::Person {
        user_id: APP_AUTHOR.into(),
        display_name: "TerminalX · check-in".into(),
        email: String::new(),
        email_verified: false,
        organization_ids: Vec::new(),
    };
    let card = BotMessage {
        kind: "checkin".into(),
        from: APP_AUTHOR.into(),
        to: bot.id.clone(),
        to_name: bot.name.clone(),
        title: checkin.title.clone(),
        checkin_id: Some(checkin.id.clone()),
        ..Default::default()
    };
    manager.send_from_bot(&session_id, &tab_id, checkin.prompt.clone(), author, Some(card))?;
    Ok(())
}

/// Trigger one pending check-in immediately, decrementing `remaining` and advancing `next_at`.
pub fn run_now(manager: &SessionManager, id: &str, bot_scope: Option<&str>, now: DateTime<Utc>) -> Result<BotCheckin> {
    let sink = manager.sink();
    run_now_with(sink.as_ref(), id, bot_scope, now, |bot, checkin| deliver_to_chat(manager, bot, checkin))
}

/// Testable core of [`run_now`] with injectable message delivery.
pub(crate) fn run_now_with(
    sink: &dyn EventSink,
    id: &str,
    bot_scope: Option<&str>,
    now: DateTime<Utc>,
    deliver: impl FnOnce(&Bot, &BotCheckin) -> Result<()>,
) -> Result<BotCheckin> {
    super::require_enabled()?;
    let store = read()?;
    let Some(existing) = store.checkins.iter().find(|c| c.id == id).cloned() else {
        return Err(not_found(id));
    };
    if let Some(scope) = bot_scope {
        if existing.bot_id != scope {
            return Err(refused("A bot can only run its own check-ins."));
        }
    }
    if existing.state != CheckinState::Pending || existing.remaining == 0 {
        return Err(refused("That check-in is no longer pending."));
    }
    let bot = super::get(&existing.bot_id)?;
    if bot.paused.is_some() {
        return Err(refused(format!("{} is paused: resume it before running a check-in.", bot.name)));
    }
    if !bot.runs_on.here() {
        return Err(refused(format!("{} runs on {}, not here.", bot.name, bot.runs_on.label())));
    }

    // Claim and advance atomically before delivery so no concurrent tick double-fires.
    let claimed = claim_fire(&existing.id, now, false)?;
    if let Err(error) = deliver(&bot, &claimed) {
        let _ = restore_after_failure(&existing.id, &existing, now);
        emit_changed(sink, &existing.bot_id);
        return Err(error);
    }
    emit_changed(sink, &claimed.bot_id);
    Ok(claimed)
}

/// Atomically decrement `remaining`, advance `next_at` (or mark `Completed`), and record the fire.
fn claim_fire(id: &str, now: DateTime<Utc>, enforce_rate_limit: bool) -> Result<BotCheckin> {
    change(now, |store| {
        let Some(idx) = store.checkins.iter().position(|c| c.id == id) else {
            return Err(not_found(id));
        };
        let bot_id = store.checkins[idx].bot_id.clone();
        if enforce_rate_limit && store.fires_in_last_hour(&bot_id, now) >= MAX_FIRES_PER_HOUR {
            return Err(refused("Hourly check-in limit reached."));
        }
        let entry = &mut store.checkins[idx];
        if entry.state != CheckinState::Pending || entry.remaining == 0 {
            return Err(refused("That check-in is no longer pending."));
        }
        entry.remaining = entry.remaining.saturating_sub(1);
        entry.last_run_at = Some(stamp(now));
        entry.fail_count = 0;
        if entry.remaining == 0 {
            entry.state = CheckinState::Completed;
        } else {
            entry.next_at = stamp(now + TimeDelta::seconds(entry.every_seconds as i64));
        }
        let updated = entry.clone();
        store.record_fire(&bot_id, now);
        Ok(updated)
    })
}

/// Roll back a failed delivery with bounded backoff so transient failures retry up to [`MAX_FAILURES`].
fn restore_after_failure(id: &str, before: &BotCheckin, now: DateTime<Utc>) -> Result<()> {
    change(now, |store| {
        if let Some(entry) = store.checkins.iter_mut().find(|c| c.id == id) {
            let fails = before.fail_count.saturating_add(1);
            entry.fail_count = fails;
            if fails >= MAX_FAILURES {
                entry.state = CheckinState::Cancelled;
                entry.remaining = 0;
            } else {
                entry.state = CheckinState::Pending;
                entry.remaining = before.remaining;
                entry.next_at = stamp(now + TimeDelta::seconds(RETRY_BACKOFF_SECONDS));
            }
            if let Some(list) = store.fires.get_mut(&before.bot_id) {
                let target = stamp(now);
                if let Some(pos) = list.iter().rposition(|ts| *ts == target) {
                    list.remove(pos);
                }
            }
        }
        Ok(())
    })
}

/// Scheduler tick: fire every pending check-in whose `next_at <= now` when its bot is active and idle.
pub fn tick(manager: &SessionManager, now: DateTime<Utc>) -> usize {
    let sink = manager.sink();
    tick_with(
        sink.as_ref(),
        now,
        |session_id, tab_id| manager.turn_open(session_id, tab_id),
        |bot, checkin| deliver_to_chat(manager, bot, checkin),
    )
}

/// Testable core of [`tick`] with injectable busy-check and message delivery.
pub(crate) fn tick_with(
    sink: &dyn EventSink,
    now: DateTime<Utc>,
    is_turn_open: impl Fn(&str, &str) -> bool,
    mut deliver: impl FnMut(&Bot, &BotCheckin) -> Result<()>,
) -> usize {
    if !super::enabled() {
        return 0;
    }
    let Ok(store) = read() else { return 0 };
    let due: Vec<BotCheckin> = store
        .checkins
        .iter()
        .filter(|c| c.state == CheckinState::Pending && c.remaining > 0)
        .filter(|c| parse_time(&c.next_at).is_some_and(|at| at <= now))
        .cloned()
        .collect();
    if due.is_empty() {
        return 0;
    }
    let mut fired = 0usize;
    let mut changed_bots: Vec<String> = Vec::new();
    for checkin in due {
        let bot = match crate::store::bots::get(&checkin.bot_id) {
            Ok(Some(bot)) => bot,
            Ok(None) => {
                // Bot was deleted: cancel orphaned check-in so it never lingers.
                let _ = change(now, |store| {
                    if let Some(entry) = store.checkins.iter_mut().find(|c| c.id == checkin.id) {
                        entry.state = CheckinState::Cancelled;
                        entry.remaining = 0;
                    }
                    Ok(())
                });
                changed_bots.push(checkin.bot_id.clone());
                continue;
            }
            Err(_) => continue,
        };
        if bot.paused.is_some() || !bot.runs_on.here() {
            continue;
        }
        if is_turn_open(&checkin.session_id, &checkin.tab_id) {
            continue;
        }
        let claimed = match claim_fire(&checkin.id, now, true) {
            Ok(claimed) => claimed,
            Err(_) => continue,
        };
        match deliver(&bot, &claimed) {
            Ok(()) => {
                fired += 1;
                changed_bots.push(bot.id.clone());
            }
            Err(error) => {
                log::warn!("bot check-in {} for {} could not be delivered: {error:#}", checkin.id, bot.id);
                let _ = restore_after_failure(&checkin.id, &checkin, now);
                changed_bots.push(bot.id.clone());
            }
        }
    }
    changed_bots.sort();
    changed_bots.dedup();
    for bot_id in changed_bots {
        emit_changed(sink, &bot_id);
    }
    fired
}

/// Remove all check-ins belonging to a deleted bot.
pub fn forget_bot(sink: &dyn EventSink, bot_id: &str) -> Result<()> {
    let removed = change(Utc::now(), |store| {
        let before = store.checkins.len();
        store.checkins.retain(|c| c.bot_id != bot_id);
        store.fires.remove(bot_id);
        Ok(store.checkins.len() != before)
    })?;
    if removed {
        emit_changed(sink, bot_id);
    }
    Ok(())
}

/// Schedule a new bounded check-in at a Unix timestamp in seconds.
#[doc(hidden)]
pub fn add_at_unix(sink: &dyn EventSink, input: NewCheckin, now_unix: i64) -> Result<BotCheckin> {
    let now = DateTime::from_timestamp(now_unix, 0).context("invalid timestamp")?;
    add(sink, input, now)
}

/// Cancel a pending check-in at a Unix timestamp in seconds.
#[doc(hidden)]
pub fn cancel_at_unix(sink: &dyn EventSink, id: &str, bot_scope: Option<&str>, now_unix: i64) -> Result<BotCheckin> {
    let now = DateTime::from_timestamp(now_unix, 0).context("invalid timestamp")?;
    cancel(sink, id, bot_scope, now)
}

/// Run a pending check-in immediately at a Unix timestamp in seconds with injectable delivery.
#[doc(hidden)]
pub fn run_now_at_unix(
    sink: &dyn EventSink,
    id: &str,
    bot_scope: Option<&str>,
    now_unix: i64,
    deliver: impl FnOnce(&Bot, &BotCheckin) -> Result<()>,
) -> Result<BotCheckin> {
    let now = DateTime::from_timestamp(now_unix, 0).context("invalid timestamp")?;
    run_now_with(sink, id, bot_scope, now, deliver)
}

/// Run one scheduler tick at a Unix timestamp in seconds with injectable busy-check and delivery.
#[doc(hidden)]
pub fn tick_at_unix(
    sink: &dyn EventSink,
    now_unix: i64,
    is_turn_open: impl Fn(&str, &str) -> bool,
    deliver: impl FnMut(&Bot, &BotCheckin) -> Result<()>,
) -> usize {
    let Some(now) = DateTime::from_timestamp(now_unix, 0) else {
        return 0;
    };
    tick_with(sink, now, is_turn_open, deliver)
}

/// Window / runtime operations for bot check-ins.
pub fn runtime_call(manager: &SessionManager, operation: &str, params: &Value) -> Option<Result<Value>> {
    if !matches!(operation, "checkinsList" | "checkinAdd" | "checkinRunNow" | "checkinCancel") {
        return None;
    }
    let now = Utc::now();
    Some(super::require_enabled().and_then(|()| match operation {
        "checkinsList" => {
            let bot_id = params["id"].as_str().or_else(|| params["botId"].as_str());
            let session_id = params["sessionId"].as_str();
            let include_closed = params["includeClosed"].as_bool().unwrap_or(false);
            let checkins = list(bot_id, session_id, include_closed)?;
            Ok(json!({ "checkins": checkins }))
        }
        "checkinAdd" => {
            let bot_id = params["id"]
                .as_str()
                .or_else(|| params["botId"].as_str())
                .ok_or_else(|| refused("id must be a bot's id"))?;
            let bot = super::get(bot_id)?;
            let title = params["title"].as_str().unwrap_or_default().to_owned();
            let prompt = params["prompt"].as_str().unwrap_or_default().to_owned();
            let every_seconds = if let Some(secs) = params["everySeconds"].as_u64() {
                secs
            } else if let Some(raw) = params["every"].as_str() {
                parse_every(raw)?
            } else {
                return Err(refused("everySeconds or every is required."));
            };
            let max_times = params["maxTimes"]
                .as_u64()
                .or_else(|| params["times"].as_u64())
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| refused("times must be a positive integer."))?;
            let silent_on_chat_apps = params["silentOnChatApps"].as_bool().unwrap_or(true);
            let (session_id, tab_id) = resolve_target(
                manager.sink().as_ref(),
                &bot,
                params["sessionId"].as_str(),
                params["tabId"].as_str(),
            )?;
            let created = add(
                manager.sink().as_ref(),
                NewCheckin {
                    bot_id: bot.id,
                    session_id,
                    tab_id,
                    title,
                    prompt,
                    every_seconds,
                    max_times,
                    silent_on_chat_apps,
                },
                now,
            )?;
            Ok(json!({ "checkin": created }))
        }
        "checkinRunNow" => {
            let id = params["checkinId"]
                .as_str()
                .or_else(|| params["id"].as_str())
                .ok_or_else(|| refused("checkinId is required."))?;
            let bot_scope = params["botId"].as_str();
            let updated = run_now(manager, id, bot_scope, now)?;
            Ok(json!({ "checkin": updated }))
        }
        "checkinCancel" => {
            let id = params["checkinId"]
                .as_str()
                .or_else(|| params["id"].as_str())
                .ok_or_else(|| refused("checkinId is required."))?;
            let bot_scope = params["botId"].as_str();
            let updated = cancel(manager.sink().as_ref(), id, bot_scope, now)?;
            Ok(json!({ "checkin": updated }))
        }
        _ => unreachable!(),
    }))
}

#[cfg(test)]
#[path = "checkins_tests.rs"]
mod tests;
