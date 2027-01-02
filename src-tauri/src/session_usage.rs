//! Tokens and estimated cost per tab and per session (PRO-273).
//!
//! A tab's totals are read again from its agents' own transcripts at each
//! turn end (only what was appended since the last read is parsed:
//! `stats::followed`), not added up turn by turn: a count kept by addition drifts when a
//! conversation is read from its start again (#437) or runs while the app is
//! closed, and the reader's acceptance is that the totals *are* the sum of the
//! agent's usage records. The records are counted and priced by the same code
//! as Stats & Usage (`stats::claude_requests`, `stats::codex_requests`), so a
//! request is never counted twice for its streamed content blocks and a Codex
//! cumulative counter is turned into its deltas once, the same way.
//!
//! Totals are kept per model: a tab can change model mid-conversation, and a
//! session's tabs can run different agents. A model the price table does not
//! know keeps its tokens and has no cost (`None`, never zero).
//!
//! The figure is what the tokens would cost at API list prices. On a
//! subscription login nothing is billed per token; the app labels it
//! "API-equivalent" there. Nothing here leaves the machine.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::harness::codex;
use crate::stats::{self, PricedRequest};
use crate::store::index::{self, SessionEntry, TabEntry};

/// One model's share of a tab's conversations.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    /// The model id the agent reported for these requests ("unknown" when it
    /// reported none).
    pub model: String,
    /// Uncached input; cache reads and writes are counted on their own.
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// API list price of these tokens, `None` when the model (or a service
    /// tier one of its requests ran on) has no price.
    pub cost_usd: Option<f64>,
}

/// What a tab's agents have used, kept on its index entry.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabUsage {
    pub models: Vec<ModelUsage>,
    /// When the totals were read.
    pub updated: String,
}

/// Several models' usage summed.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// The priced models' cost. `None` when there are tokens and no model
    /// among them has a price.
    pub cost_usd: Option<f64>,
    /// Models whose tokens are counted above but whose cost is not.
    pub unpriced_models: Vec<String>,
}

const UNKNOWN_MODEL: &str = "unknown";

/// Fold requests into per-model rows. A model's cost is `None` as soon as one
/// of its requests cannot be priced: a partial figure for one model would
/// read as its whole cost.
fn add_requests(models: &mut BTreeMap<String, ModelUsage>, requests: Vec<PricedRequest>) {
    for request in requests {
        let name = request.model.filter(|model| !model.trim().is_empty()).unwrap_or_else(|| UNKNOWN_MODEL.into());
        let row = models.entry(name.clone()).or_insert_with(|| ModelUsage { model: name, cost_usd: Some(0.0), ..Default::default() });
        row.input_tokens = row.input_tokens.saturating_add(request.input);
        row.output_tokens = row.output_tokens.saturating_add(request.output);
        row.cache_read_tokens = row.cache_read_tokens.saturating_add(request.cache_read);
        row.cache_write_tokens = row.cache_write_tokens.saturating_add(request.cache_write);
        row.cost_usd = row.cost_usd.zip(request.cost_usd).map(|(sum, cost)| sum + cost);
    }
}

/// Merge rows of the same model, as a session does with its tabs'.
pub fn merge<'a>(rows: impl IntoIterator<Item = &'a ModelUsage>) -> Vec<ModelUsage> {
    let mut models = BTreeMap::<String, ModelUsage>::new();
    for row in rows {
        match models.get_mut(&row.model) {
            Some(merged) => {
                merged.input_tokens = merged.input_tokens.saturating_add(row.input_tokens);
                merged.output_tokens = merged.output_tokens.saturating_add(row.output_tokens);
                merged.cache_read_tokens = merged.cache_read_tokens.saturating_add(row.cache_read_tokens);
                merged.cache_write_tokens = merged.cache_write_tokens.saturating_add(row.cache_write_tokens);
                merged.cost_usd = merged.cost_usd.zip(row.cost_usd).map(|(a, b)| a + b);
            }
            None => {
                models.insert(row.model.clone(), row.clone());
            }
        }
    }
    let mut merged: Vec<_> = models.into_values().collect();
    // The costliest first, as the popover lists them; unpriced last.
    merged.sort_by(|a, b| b.cost_usd.unwrap_or(-1.0).total_cmp(&a.cost_usd.unwrap_or(-1.0)).then_with(|| a.model.cmp(&b.model)));
    merged
}

pub fn total<'a>(rows: impl IntoIterator<Item = &'a ModelUsage>) -> Totals {
    let mut totals = Totals::default();
    let (mut cost, mut priced, mut tokens) = (0.0, false, false);
    for row in rows {
        totals.input_tokens = totals.input_tokens.saturating_add(row.input_tokens);
        totals.output_tokens = totals.output_tokens.saturating_add(row.output_tokens);
        totals.cache_read_tokens = totals.cache_read_tokens.saturating_add(row.cache_read_tokens);
        totals.cache_write_tokens = totals.cache_write_tokens.saturating_add(row.cache_write_tokens);
        tokens |= row.input_tokens > 0 || row.output_tokens > 0 || row.cache_read_tokens > 0 || row.cache_write_tokens > 0;
        match row.cost_usd {
            Some(value) => {
                cost += value;
                priced = true;
            }
            None => {
                if !totals.unpriced_models.contains(&row.model) {
                    totals.unpriced_models.push(row.model.clone());
                }
            }
        }
    }
    // Nothing used costs nothing; tokens with no price at all have no cost.
    totals.cost_usd = (priced || !tokens).then_some(cost);
    totals
}

/// The transcript files of one Claude conversation: its own, and those of the
/// subagents it ran (`<id>/subagents/*.jsonl` beside it), whose requests are
/// spent on its behalf.
fn claude_files(transcript: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let has_main = transcript.is_file();
    if has_main {
        files.push(transcript.to_path_buf());
    }
    if !has_main && !transcript.parent().is_some_and(Path::is_dir) {
        return files;
    }
    let side_dir = transcript.with_extension("");
    if !side_dir.is_dir() {
        return files;
    }
    let subagents = side_dir.join("subagents");
    let mut more: Vec<PathBuf> = std::fs::read_dir(&subagents)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl") && path.is_file())
        .collect();
    more.sort();
    files.extend(more);
    files
}

/// Codex rollout `id`: in the managed home of the added account the tab runs
/// on first (#980), whose `sessions` is shared with the default managed
/// home, then the default managed home and the person's own.
fn codex_rollout(tab: &TabEntry, id: &str) -> Option<PathBuf> {
    [crate::agent_data::codex_account_home_of(tab), crate::agent_data::codex_managed_root(), codex::home::user_root()]
        .into_iter()
        .flatten()
        .find_map(|home| codex::home::find_rollout(&home, id))
}

/// Where a tab's agents keep their transcripts. Tests point it at fixtures.
pub trait Transcripts {
    fn claude(&self, cwd: &str, id: &str) -> Option<PathBuf>;
    fn codex(&self, id: &str) -> Option<PathBuf>;
}

/// The agents' own folders for one tab, as the app runs it: those of the
/// agent account it runs on (#980), then the person's own, where every
/// account's shared `projects` and `sessions` lead.
pub struct AgentHomes<'t>(pub &'t TabEntry);

impl Transcripts for AgentHomes<'_> {
    fn claude(&self, cwd: &str, id: &str) -> Option<PathBuf> {
        crate::agent_data::locate_claude(self.0, cwd, id)
    }
    fn codex(&self, id: &str) -> Option<PathBuf> {
        codex_rollout(self.0, id)
    }
}


/// Record UUIDs inherited from a Claude fork's parent conversation so the fork
/// does not double-count parent tokens/cost — both while `fork_from` is still
/// set and after `fork_from` is cleared once the fork has its own transcript.
fn inherited_fork_uuids(cwd: &str, tab: &TabEntry, id: &str, homes: &dyn Transcripts) -> HashSet<String> {
    let mut skip = HashSet::new();
    if tab.provider_session_id.as_deref() != Some(id) {
        return skip;
    }
    if let Some(parent) = tab.fork_from.as_deref() {
        if let Some(uuids) = homes.claude(cwd, parent).and_then(|path| stats::claude_uuids(&path).ok()) {
            skip.extend(uuids);
        }
    }
    if let Some(arr) = tab.unknown.get("forkInheritedUuids").and_then(Value::as_array) {
        for uuid in arr.iter().filter_map(Value::as_str) {
            skip.insert(uuid.to_string());
        }
    }
    skip
}

/// Read a tab's usage from every conversation it holds or has held. `None`
/// when none of them is an agent's whose usage can be read (a terminal, an
/// agent without usage records), so such a tab carries nothing rather than
/// zeros.
pub fn read_tab(cwd: &str, tab: &TabEntry, homes: &dyn Transcripts) -> Option<TabUsage> {
    let mut models = BTreeMap::new();
    let mut readable = false;
    for (harness, id, _) in tab.conversations() {
        match harness {
            "claude" => {
                let Some(transcript) = homes.claude(cwd, id) else { continue };
                readable = true;
                // A fork's file opens with its parent's records, uuids and
                // all: the parent counts them.
                let skip = inherited_fork_uuids(cwd, tab, id, homes);
                for file in claude_files(&transcript) {
                    match stats::claude_requests(&file, &skip) {
                        Ok(requests) => add_requests(&mut models, requests),
                        Err(error) => log::warn!("session usage: read {}: {error:#}", file.display()),
                    }
                }
            }
            "codex" => {
                let Some(rollout) = homes.codex(id) else { continue };
                readable = true;
                match stats::codex_requests(&rollout) {
                    Ok(requests) => add_requests(&mut models, requests),
                    Err(error) => log::warn!("session usage: read {}: {error:#}", rollout.display()),
                }
            }
            _ => {}
        }
    }
    readable.then(|| TabUsage { models: merge(models.values()), updated: index::now() })
}

/// Timestamped request usage read from a tab's transcripts for hourly
/// quota-pace attribution.
#[derive(Debug, Clone, PartialEq)]
pub struct TimedTabRequest {
    pub harness: String,
    pub timestamp_ms: i64,
    pub model: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost_usd: Option<f64>,
}

/// Read requests on `tab` with `timestamp_ms >= since_ms`, skipping transcript
/// files whose modification time predates `since_ms` so idle sessions cost only
/// a metadata stat.
pub fn read_tab_requests_since(
    cwd: &str,
    tab: &TabEntry,
    homes: &dyn Transcripts,
    since_ms: i64,
) -> Vec<TimedTabRequest> {
    let cutoff = (since_ms > 0)
        .then(|| std::time::UNIX_EPOCH + std::time::Duration::from_millis(since_ms as u64));
    let written_since = |file: &Path| match (cutoff, std::fs::metadata(file).and_then(|m| m.modified())) {
        (Some(since), Ok(modified)) => modified >= since,
        _ => true,
    };
    let mut out = Vec::new();
    for (harness, id, _) in tab.conversations() {
        match harness {
            "claude" => {
                let Some(transcript) = homes.claude(cwd, id) else { continue };
                let files: Vec<PathBuf> = claude_files(&transcript)
                    .into_iter()
                    .filter(|f| written_since(f))
                    .collect();
                if files.is_empty() {
                    continue;
                }
                let skip = inherited_fork_uuids(cwd, tab, id, homes);
                for file in files {
                    if let Ok(requests) = stats::claude_requests_since(&file, &skip, since_ms) {
                        for req in requests {
                            out.push(TimedTabRequest {
                                harness: "claude".into(),
                                timestamp_ms: req.timestamp_ms,
                                model: req.model,
                                input_tokens: req.input,
                                output_tokens: req.output,
                                cache_read_tokens: req.cache_read,
                                cache_write_tokens: req.cache_write,
                                cost_usd: req.cost_usd,
                            });
                        }
                    }
                }
            }
            "codex" => {
                let Some(rollout) = homes.codex(id).filter(|r| written_since(r)) else { continue };
                if let Ok(requests) = stats::codex_requests_since(&rollout, since_ms) {
                    for req in requests {
                        out.push(TimedTabRequest {
                            harness: "codex".into(),
                            timestamp_ms: req.timestamp_ms,
                            model: req.model,
                            input_tokens: req.input,
                            output_tokens: req.output,
                            cache_read_tokens: req.cache_read,
                            cache_write_tokens: req.cache_write,
                            cost_usd: req.cost_usd,
                        });
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// What a tab's conversations spent on local `day`, at Stats' prices
/// (PRO-468: a bot's spend today). Read from the same files as [`read_tab`];
/// a file not written since the day began holds none of its requests, and is
/// not read.
pub fn spent_on_day(cwd: &str, tab: &TabEntry, homes: &dyn Transcripts, day: &str) -> f64 {
    let began = stats::day_began(day);
    let written_since = |file: &std::path::Path| match (began, std::fs::metadata(file).and_then(|meta| meta.modified())) {
        (Some(began), Ok(modified)) => modified >= began,
        // Unknown either way: read it.
        _ => true,
    };
    let mut spent = 0.0;
    for (harness, id, _) in tab.conversations() {
        match harness {
            "claude" => {
                let Some(transcript) = homes.claude(cwd, id) else { continue };
                let skip = inherited_fork_uuids(cwd, tab, id, homes);
                for file in claude_files(&transcript).into_iter().filter(|file| written_since(file)) {
                    match stats::claude_cost_on(&file, &skip, day) {
                        Ok(cost) => spent += cost,
                        Err(error) => log::warn!("spend on {day}: read {}: {error:#}", file.display()),
                    }
                }
            }
            "codex" => {
                let Some(rollout) = homes.codex(id).filter(|rollout| written_since(rollout)) else { continue };
                match stats::codex_cost_on(&rollout, day) {
                    Ok(cost) => spent += cost,
                    Err(error) => log::warn!("spend on {day}: read {}: {error:#}", rollout.display()),
                }
            }
            _ => {}
        }
    }
    spent
}

/// Read a tab's usage again and keep it on its entry. Returns the session as
/// it is now when the totals changed, for the windows to be told.
pub fn refresh_tab(session_id: &str, tab_id: &str) -> anyhow::Result<Option<SessionEntry>> {
    refresh(session_id, tab_id, Context::default())
}

fn refresh(session_id: &str, tab_id: &str, context: Context) -> anyhow::Result<Option<SessionEntry>> {
    let session = index::get(session_id)?;
    let Some(tab) = session.tabs.iter().find(|tab| tab.id == tab_id) else { return Ok(None) };
    let usage = read_tab(tab.effective_cwd(&session.cwd), tab, &AgentHomes(tab));
    store(session_id, tab_id, usage, context)
}

/// Read every tab of a session again (`sessions usage`, the header's
/// popover), outside the index lock. Returns the session, and whether any
/// tab's totals moved.
pub fn refresh_session(session_id: &str) -> anyhow::Result<(SessionEntry, bool)> {
    let session = index::get(session_id)?;
    let (mut latest, mut changed) = (session.clone(), false);
    for tab in &session.tabs {
        if let Some(usage) = read_tab(tab.effective_cwd(&session.cwd), tab, &AgentHomes(tab)) {
            if let Some(updated) = store(session_id, &tab.id, Some(usage), Context::default())? {
                latest = updated;
                changed = true;
            }
        }
    }
    Ok((latest, changed))
}

/// How full a turn left the context window, and how much that holds. `None`
/// where its agent did not say, which leaves what is kept.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Context {
    pub used: Option<u64>,
    pub max: Option<u64>,
}

/// What came for a tab while its totals were being read.
#[derive(Default)]
struct Pending {
    /// Another turn ended since the read began.
    again: bool,
    context: Context,
}

/// Tabs whose totals are being read.
static PENDING: std::sync::Mutex<BTreeMap<(String, String), Pending>> = std::sync::Mutex::new(BTreeMap::new());

/// Read a tab's totals again off the caller's thread, after a turn end, and
/// keep them together with the `context` that turn left: the list of chats is
/// written whole, so once for both. Turn ends that come while a read is under
/// way (a conversation read from its start ends many at once) make one more
/// read, not one each. `changed` is told the session when the totals moved.
pub fn schedule(session_id: &str, tab_id: &str, mut context: Context, changed: impl Fn(SessionEntry) + Send + 'static) {
    let key = (session_id.to_string(), tab_id.to_string());
    {
        let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(waiting) = pending.get_mut(&key) {
            waiting.again = true;
            waiting.context = Context { used: context.used.or(waiting.context.used), max: context.max.or(waiting.context.max) };
            return;
        }
        pending.insert(key.clone(), Pending::default());
    }
    std::thread::spawn(move || loop {
        match refresh(&key.0, &key.1, context) {
            Ok(Some(entry)) => changed(entry),
            Ok(None) => {}
            Err(error) => log::warn!("session usage {}/{}: {error:#}", key.0, key.1),
        }
        let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        let Some(next) = pending.get_mut(&key).filter(|waiting| waiting.again).map(std::mem::take) else {
            pending.remove(&key);
            break;
        };
        context = next.context;
    });
}

/// Keep a tab's totals and its context, in one write, and in none when both
/// are kept already. Returns the session when the totals moved.
fn store(session_id: &str, tab_id: &str, usage: Option<TabUsage>, context: Context) -> anyhow::Result<Option<SessionEntry>> {
    let moved = |tab: &TabEntry| usage.as_ref().is_some_and(|usage| tab.usage.as_ref().is_none_or(|kept| kept.models != usage.models));
    let filled = |tab: &TabEntry| (context.used.is_some() && tab.context_used != context.used) || (context.max.is_some() && tab.context_max != context.max);
    // Asked first: the write takes the whole list of chats, under a lock every chat waits for.
    if !index::get(session_id)?.tab(tab_id).is_some_and(|tab| moved(tab) || filled(tab)) {
        return Ok(None);
    }
    index::update_session(session_id, |session| {
        let Some(tab) = session.tab_mut(tab_id) else { return Ok(None) };
        if filled(tab) {
            tab.context_used = context.used.or(tab.context_used);
            tab.context_max = context.max.or(tab.context_max);
            tab.modified = index::now();
        }
        if !moved(tab) {
            return Ok(None);
        }
        // Not `modified`: totals read again are not the tab changing.
        tab.usage.clone_from(&usage);
        Ok(Some(session.clone()))
    })
}

/// A session's estimated cost, as `sessions list` gives it: its tabs' priced
/// models summed, and the models that sum leaves out. The cost is `None`
/// before anything was read, or when there are tokens and nothing is priced.
pub fn estimated_cost(session: &SessionEntry) -> (Option<f64>, Vec<String>) {
    if session.tabs.iter().all(|tab| tab.usage.is_none()) {
        return (None, Vec::new());
    }
    let sum = total(session.tabs.iter().filter_map(|tab| tab.usage.as_ref()).flat_map(|usage| &usage.models));
    (sum.cost_usd, sum.unpriced_models)
}

/// `sessions usage <session> --json`: each tab's models and total, the
/// session's models merged, and its total.
pub fn session_json(session: &SessionEntry) -> Value {
    let tabs: Vec<Value> = session
        .tabs
        .iter()
        .filter_map(|tab| {
            let usage = tab.usage.as_ref()?;
            Some(json!({
                "tabId": tab.id,
                "title": tab.title,
                "agent": tab.harness,
                "models": usage.models,
                "total": total(&usage.models),
                "updated": usage.updated,
            }))
        })
        .collect();
    let models = merge(session.tabs.iter().filter_map(|tab| tab.usage.as_ref()).flat_map(|usage| &usage.models));
    json!({
        "sessionId": session.id,
        "title": session.title,
        "tabs": tabs,
        "models": models,
        "total": total(&models),
        "estimate": true,
    })
}

/// Add `estimatedCostUsd` and `estimatedCostUnpricedModels` to a session
/// entry as `sessions list` and `sessions show` return it.
pub fn with_cost(session: &SessionEntry) -> Value {
    let mut value = serde_json::to_value(session).unwrap_or(Value::Null);
    if let Value::Object(map) = &mut value {
        let (cost, unpriced) = estimated_cost(session);
        map.insert("estimatedCostUsd".into(), json!(cost));
        // The models whose tokens the cost leaves out: a cost with names here
        // is partial.
        map.insert("estimatedCostUnpricedModels".into(), json!(unpriced));
    }
    value
}

#[cfg(test)]
#[path = "session_usage_tests.rs"]
mod tests;
