//! Local Unix Domain Socket (and in-process) dispatcher for
//! `terminalx-workspace-rpc/1` (ADR-007 / PRO-614).
//!
//! Provides:
//! - Protocol frame types (`RpcRequestFrame`, `RpcResponseFrame`,
//!   `WorkspaceStreamFrame`, `WireOutboundFrame`) using camelCase JSON fields.
//! - A bounded monotonic `seq` event ring log (`BoundedEventLog`) with
//!   `afterSequence` replay and deterministic `cursorGap` / `snapshotRequired`
//!   detection when old entries have been evicted or the runtime restarted.
//! - A pure-Rust in-process `WorkspaceRpcDispatcher` usable across all
//!   platforms, desktop builds, and headless `--no-default-features`
//!   `terminalx-serve` builds.
//! - A Unix domain socket server (`WorkspaceRpcUdsServer`) and client
//!   (`WorkspaceRpcUdsClient`) under `#[cfg(unix)]` supporting concurrent
//!   newline-delimited JSON-RPC calls and live `afterSequence` subscriptions.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

pub const WORKSPACE_RPC_PROTOCOL: &str = "terminalx-workspace-rpc/1";
pub const DEFAULT_EVENT_LOG_CAPACITY: usize = 2048;
pub const DEFAULT_BROADCAST_CAPACITY: usize = 512;
pub const MAX_UDS_FRAME_BYTES: usize = 2 * 1024 * 1024;
const MAX_IDEMPOTENCY_ENTRIES: usize = 512;

/// Default maximum turn/event count returned on a `tail` hydration slice.
pub const DEFAULT_TAIL_LIMIT: usize = 12;
/// Hard upper bound for caller-supplied `tailLimit` / `maxItems`.
pub const MAX_TAIL_LIMIT: usize = 200;
/// Default maximum serialized payload byte budget for a `tail` hydration slice (24 KiB).
pub const DEFAULT_TAIL_MAX_BYTES: usize = 24_576;
/// Minimum allowed `tailMaxBytes` / `maxBytes` budget.
pub const MIN_TAIL_MAX_BYTES: usize = 256;
/// Hard upper bound for caller-supplied `tailMaxBytes` / `maxBytes` (512 KiB).
pub const MAX_TAIL_MAX_BYTES: usize = 512 * 1024;
/// Domain separation seed for the deterministic transcript hash chain.
pub const TRANSCRIPT_CHAIN_GENESIS_SEED: &str = "terminalx-transcript-chain-v1";

pub const DEFAULT_CAPABILITIES: &[&str] = &[
    "sessions/1",
    "git/1",
    "files/1",
    "terminal/1",
    "structuredChat/1",
    "events/afterSequence/1",
    "events/tailHashChain/1",
];

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Wire protocol frames (camelCase JSON)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcErrorData {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcErrorData {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcRequestFrame {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcResponseFrame {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcErrorData>,
}

impl RpcResponseFrame {
    pub fn ok(id: impl Into<String>, result: Value) -> Self {
        Self {
            id: id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: impl Into<String>, error: RpcErrorData) -> Self {
        Self {
            id: id.into(),
            ok: false,
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEventEnvelope {
    pub seq: u64,
    pub channel: String,
    pub event_type: String,
    pub payload: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    pub timestamp_ms: u64,
    pub generation: u64,
}

impl WorkspaceEventEnvelope {
    pub fn to_stream_frame(&self) -> WorkspaceStreamFrame {
        WorkspaceStreamFrame::Event {
            seq: self.seq,
            channel: self.channel.clone(),
            event_type: self.event_type.clone(),
            payload: self.payload.clone(),
            event_id: self.event_id.clone(),
            timestamp_ms: self.timestamp_ms,
            generation: self.generation,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WorkspaceStreamFrame {
    Event {
        seq: u64,
        channel: String,
        event_type: String,
        payload: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        timestamp_ms: u64,
        generation: u64,
    },
    CursorGap {
        channel: String,
        requested_after_sequence: u64,
        oldest_available_sequence: u64,
        latest_sequence: u64,
        reason: String,
    },
    ReplayComplete {
        channel: String,
        latest_sequence: u64,
    },
    Heartbeat {
        latest_sequence: u64,
        timestamp_ms: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "frameType", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WireOutboundFrame {
    Response {
        id: String,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<RpcErrorData>,
    },
    Stream {
        subscription_id: String,
        frame: WorkspaceStreamFrame,
    },
}

impl From<RpcResponseFrame> for WireOutboundFrame {
    fn from(response: RpcResponseFrame) -> Self {
        Self::Response {
            id: response.id,
            ok: response.ok,
            result: response.result,
            error: response.error,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayOutcome {
    pub channel: String,
    pub requested_after_sequence: u64,
    pub oldest_available_sequence: u64,
    pub latest_sequence: u64,
    pub cursor_gap: bool,
    pub snapshot_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gap_reason: Option<String>,
    pub events: Vec<WorkspaceEventEnvelope>,
}

/// Request parameters for hash-chained tail-first transcript hydration and
/// backward pagination (`beforeSeq`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailHydrationParams {
    #[serde(default = "default_wildcard_channel")]
    pub channel: String,
    #[serde(default = "default_tail_limit")]
    pub tail_limit: usize,
    #[serde(default = "default_tail_max_bytes")]
    pub tail_max_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_tail_hash: Option<String>,
}

fn default_wildcard_channel() -> String {
    "*".to_string()
}

fn default_tail_limit() -> usize {
    DEFAULT_TAIL_LIMIT
}

fn default_tail_max_bytes() -> usize {
    DEFAULT_TAIL_MAX_BYTES
}

impl Default for TailHydrationParams {
    fn default() -> Self {
        Self {
            channel: "*".to_string(),
            tail_limit: DEFAULT_TAIL_LIMIT,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: None,
            expected_tail_hash: None,
        }
    }
}

/// Response payload for hash-chained tail-first hydration (`mode: "tail"`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailHydrationOutcome {
    pub mode: String,
    pub channel: String,
    pub events: Vec<WorkspaceEventEnvelope>,
    /// Deterministic rolling SHA-256 hash chain over all prior events strictly
    /// before the first event in `events`.
    pub prefix_hash: String,
    /// Deterministic rolling SHA-256 hash chain through the last event in
    /// `events` (equals `prefix_hash` when `events` is empty). When paging
    /// backward with `beforeSeq`, the older page's `tailHash` must equal the
    /// newer page's `prefixHash`.
    pub tail_hash: String,
    /// Exclusive backward pagination cursor to fetch the next older slice.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<u64>,
    pub has_more: bool,
    /// True when backward pagination reached or crossed ring-buffer eviction
    /// so older history is no longer available from the in-memory ring log.
    #[serde(default)]
    pub history_gap: bool,
    pub oldest_available_sequence: u64,
    pub latest_sequence: u64,
    pub total_bytes: usize,
    pub truncated_by_bytes: bool,
    /// True when the single newest matching event alone exceeds `tailMaxBytes`
    /// (`maxBytes`), so zero events were returned to strictly honor the byte cap.
    #[serde(default)]
    pub oversized_item: bool,
    pub prefix_hash_mismatch: bool,
}

// ---------------------------------------------------------------------------
// Deterministic rolling SHA-256 hash chain helpers
// ---------------------------------------------------------------------------

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Genesis hash anchoring an empty transcript chain.
pub fn transcript_chain_genesis_hash() -> String {
    hex_lower(&Sha256::digest(TRANSCRIPT_CHAIN_GENESIS_SEED.as_bytes()))
}

/// Canonical JSON serialization with lexicographically sorted object keys so
/// Rust and TypeScript compute byte-identical hash chains.
pub fn canonical_json_string(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            let mut out = String::from("{");
            for (idx, (k, v)) in sorted.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_else(|_| "\"\"".into()));
                out.push(':');
                out.push_str(&canonical_json_string(v));
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json_string(item));
            }
            out.push(']');
            out
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".into()),
    }
}

/// Advance the rolling SHA-256 chain by one [`WorkspaceEventEnvelope`].
pub fn extend_event_chain_hash(prev_hash: &str, envelope: &WorkspaceEventEnvelope) -> String {
    let canonical_payload = canonical_json_string(&envelope.payload);
    extend_event_chain_hash_with_canonical(prev_hash, envelope, &canonical_payload)
}

fn extend_event_chain_hash_with_canonical(
    prev_hash: &str,
    envelope: &WorkspaceEventEnvelope,
    canonical_payload: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(prev_hash.as_bytes());
    hasher.update(b"|");
    hasher.update(envelope.seq.to_string().as_bytes());
    hasher.update(b"|");
    hasher.update(envelope.channel.as_bytes());
    hasher.update(b"|");
    hasher.update(envelope.event_type.as_bytes());
    hasher.update(b"|");
    hasher.update(canonical_payload.as_bytes());
    hex_lower(&hasher.finalize())
}

// ---------------------------------------------------------------------------
// Bounded monotonic sequence event log
// ---------------------------------------------------------------------------

struct IndexedEventEntry {
    envelope: WorkspaceEventEnvelope,
    /// Cumulative global chain hash through this entry (inclusive).
    global_hash: String,
    /// Cumulative chain hash for each non-wildcard channel prefix matching
    /// `envelope.channel` through this entry (inclusive).
    channel_hashes: Vec<(String, String)>,
}

impl IndexedEventEntry {
    fn hash_for_channel(&self, channel: &str, is_wildcard: bool) -> &str {
        if is_wildcard {
            &self.global_hash
        } else {
            self.channel_hashes
                .iter()
                .find(|(k, _)| k == channel)
                .map(|(_, hash)| hash.as_str())
                .unwrap_or(&self.global_hash)
        }
    }
}

struct EventLogState {
    latest_seq: u64,
    evicted_count: u64,
    evicted_global_latest_seq: u64,
    evicted_global_hash: String,
    evicted_channel_hashes: HashMap<String, String>,
    evicted_channel_latest_seq: HashMap<String, u64>,
    latest_global_hash: String,
    latest_channel_hashes: HashMap<String, String>,
    entries: VecDeque<IndexedEventEntry>,
}

pub struct BoundedEventLog {
    capacity: usize,
    generation: u64,
    state: Mutex<EventLogState>,
    tx: broadcast::Sender<WorkspaceEventEnvelope>,
}

pub fn channel_matches(event_channel: &str, filter: &str) -> bool {
    if filter.is_empty() || filter == "*" {
        return true;
    }
    if event_channel == filter {
        return true;
    }
    event_channel
        .strip_prefix(filter)
        .is_some_and(|rest| rest.starts_with(':'))
}

/// Returns every non-wildcard channel prefix matching `event_channel` under
/// [`channel_matches`] (from broadest ancestor to exact leaf channel).
fn channel_ancestors(event_channel: &str) -> Vec<&str> {
    if event_channel.is_empty() || event_channel == "*" {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (idx, ch) in event_channel.char_indices() {
        if ch == ':' && idx > 0 {
            out.push(&event_channel[..idx]);
        }
    }
    out.push(event_channel);
    out
}

impl BoundedEventLog {
    pub fn new(capacity: usize, generation: u64) -> Self {
        let capacity = capacity.max(1);
        let (tx, _) = broadcast::channel(DEFAULT_BROADCAST_CAPACITY);
        let genesis = transcript_chain_genesis_hash();
        Self {
            capacity,
            generation,
            state: Mutex::new(EventLogState {
                latest_seq: 0,
                evicted_count: 0,
                evicted_global_latest_seq: 0,
                evicted_global_hash: genesis.clone(),
                evicted_channel_hashes: HashMap::new(),
                evicted_channel_latest_seq: HashMap::new(),
                latest_global_hash: genesis,
                latest_channel_hashes: HashMap::new(),
                entries: VecDeque::with_capacity(capacity.min(4096)),
            }),
            tx,
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn latest_seq(&self) -> u64 {
        self.state.lock().unwrap().latest_seq
    }

    pub fn oldest_seq(&self) -> u64 {
        self.state
            .lock()
            .unwrap()
            .entries
            .front()
            .map_or(0, |entry| entry.envelope.seq)
    }

    pub fn len(&self) -> usize {
        self.state.lock().unwrap().entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn subscribe_live(&self) -> broadcast::Receiver<WorkspaceEventEnvelope> {
        self.tx.subscribe()
    }

    pub fn publish(
        &self,
        channel: impl Into<String>,
        event_type: impl Into<String>,
        payload: Value,
        event_id: Option<String>,
    ) -> WorkspaceEventEnvelope {
        let envelope = {
            let mut guard = self.state.lock().unwrap();
            guard.latest_seq += 1;
            let seq = guard.latest_seq;
            let envelope = WorkspaceEventEnvelope {
                seq,
                channel: channel.into(),
                event_type: event_type.into(),
                payload,
                event_id,
                timestamp_ms: now_epoch_ms(),
                generation: self.generation,
            };
            // Precompute cumulative global and ancestor-channel chain hashes once
            // on publish so `hydrate_tail` and eviction are O(1) per hash lookup
            // instead of re-hashing every prefix event on every page request.
            let canonical_payload = canonical_json_string(&envelope.payload);
            let global_hash = extend_event_chain_hash_with_canonical(
                &guard.latest_global_hash,
                &envelope,
                &canonical_payload,
            );
            guard.latest_global_hash = global_hash.clone();

            let ancestors: Vec<String> = channel_ancestors(&envelope.channel)
                .into_iter()
                .map(str::to_owned)
                .collect();
            let mut channel_hashes = Vec::with_capacity(ancestors.len());
            for ancestor in ancestors {
                let prev_channel = guard
                    .latest_channel_hashes
                    .get(&ancestor)
                    .cloned()
                    .unwrap_or_else(transcript_chain_genesis_hash);
                let next_channel = extend_event_chain_hash_with_canonical(
                    &prev_channel,
                    &envelope,
                    &canonical_payload,
                );
                guard
                    .latest_channel_hashes
                    .insert(ancestor.clone(), next_channel.clone());
                channel_hashes.push((ancestor, next_channel));
            }

            guard.entries.push_back(IndexedEventEntry {
                envelope: envelope.clone(),
                global_hash,
                channel_hashes,
            });
            while guard.entries.len() > self.capacity {
                if let Some(evicted) = guard.entries.pop_front() {
                    guard.evicted_global_hash = evicted.global_hash;
                    guard.evicted_global_latest_seq = evicted.envelope.seq;
                    for (ancestor, next_channel) in evicted.channel_hashes {
                        guard.evicted_channel_hashes.insert(ancestor.clone(), next_channel);
                        guard
                            .evicted_channel_latest_seq
                            .insert(ancestor, evicted.envelope.seq);
                    }
                    guard.evicted_count += 1;
                }
            }
            envelope
        };

        let _ = self.tx.send(envelope.clone());
        envelope
    }

    pub fn replay_after(&self, channel: &str, after_sequence: u64) -> ReplayOutcome {
        let guard = self.state.lock().unwrap();
        let latest_sequence = guard.latest_seq;
        let oldest_available_sequence = guard
            .entries
            .front()
            .map_or(0, |entry| entry.envelope.seq);

        if after_sequence > latest_sequence {
            return ReplayOutcome {
                channel: channel.to_string(),
                requested_after_sequence: after_sequence,
                oldest_available_sequence,
                latest_sequence,
                cursor_gap: true,
                snapshot_required: true,
                gap_reason: Some("cursor_ahead".to_string()),
                events: Vec::new(),
            };
        }

        if guard.evicted_count > 0
            && oldest_available_sequence > 1
            && after_sequence.saturating_add(1) < oldest_available_sequence
        {
            return ReplayOutcome {
                channel: channel.to_string(),
                requested_after_sequence: after_sequence,
                oldest_available_sequence,
                latest_sequence,
                cursor_gap: true,
                snapshot_required: true,
                gap_reason: Some("evicted".to_string()),
                events: Vec::new(),
            };
        }

        let events = guard
            .entries
            .iter()
            .filter(|entry| {
                entry.envelope.seq > after_sequence
                    && channel_matches(&entry.envelope.channel, channel)
            })
            .map(|entry| entry.envelope.clone())
            .collect();

        ReplayOutcome {
            channel: channel.to_string(),
            requested_after_sequence: after_sequence,
            oldest_available_sequence,
            latest_sequence,
            cursor_gap: false,
            snapshot_required: false,
            gap_reason: None,
            events,
        }
    }

    /// Return a hash-chained tail-first page (`mode: "tail"`) bounded by both
    /// clamped `tail_limit` (default 12, max 200) and clamped `tail_max_bytes`
    /// (default 24,576 bytes, max 512 KiB), supporting backward pagination via
    /// `before_seq`, explicit eviction `history_gap` reporting, strict byte
    /// enforcement including the newest item (`oversized_item`), and
    /// prefix-hash divergence verification via `expected_tail_hash`.
    pub fn hydrate_tail(&self, params: &TailHydrationParams) -> TailHydrationOutcome {
        let guard = self.state.lock().unwrap();
        let latest_sequence = guard.latest_seq;
        let oldest_available_sequence = guard
            .entries
            .front()
            .map_or(0, |entry| entry.envelope.seq);
        let tail_limit = params.tail_limit.clamp(1, MAX_TAIL_LIMIT);
        let tail_max_bytes = params
            .tail_max_bytes
            .clamp(MIN_TAIL_MAX_BYTES, MAX_TAIL_MAX_BYTES);

        let is_wildcard = params.channel.is_empty() || params.channel == "*";
        let anchor_hash = if is_wildcard {
            guard.evicted_global_hash.clone()
        } else {
            guard
                .evicted_channel_hashes
                .get(&params.channel)
                .cloned()
                .unwrap_or_else(transcript_chain_genesis_hash)
        };
        let evicted_latest_seq = if is_wildcard {
            (guard.evicted_count > 0).then_some(guard.evicted_global_latest_seq)
        } else {
            guard.evicted_channel_latest_seq.get(&params.channel).copied()
        };

        let mut selected_rev: Vec<&IndexedEventEntry> = Vec::with_capacity(tail_limit.min(64));
        let mut total_bytes: usize = 0;
        let mut truncated_by_bytes = false;
        let mut oversized_item = false;
        let mut oversized_newest: Option<&IndexedEventEntry> = None;
        let mut prefix_entry: Option<&IndexedEventEntry> = None;
        let mut page_full = false;

        for entry in guard.entries.iter().rev() {
            if params
                .before_seq
                .is_some_and(|before| entry.envelope.seq >= before)
            {
                continue;
            }
            if !channel_matches(&entry.envelope.channel, &params.channel) {
                continue;
            }
            if page_full {
                prefix_entry = Some(entry);
                break;
            }
            let item_bytes = serde_json::to_vec(&entry.envelope)
                .map(|b| b.len())
                .unwrap_or(0);
            if total_bytes.saturating_add(item_bytes) > tail_max_bytes {
                truncated_by_bytes = true;
                if selected_rev.is_empty() {
                    oversized_item = true;
                    oversized_newest = Some(entry);
                    page_full = true;
                    continue;
                }
                prefix_entry = Some(entry);
                break;
            }
            total_bytes = total_bytes.saturating_add(item_bytes);
            selected_rev.push(entry);
            if selected_rev.len() >= tail_limit {
                page_full = true;
            }
        }

        let (prefix_hash, tail_hash) = if let Some(newest) = oversized_newest {
            let hash = newest.hash_for_channel(&params.channel, is_wildcard).to_owned();
            (hash.clone(), hash)
        } else {
            let prefix_hash = prefix_entry
                .map(|entry| entry.hash_for_channel(&params.channel, is_wildcard).to_owned())
                .unwrap_or(anchor_hash);
            let tail_hash = selected_rev
                .first()
                .map(|newest| newest.hash_for_channel(&params.channel, is_wildcard).to_owned())
                .unwrap_or_else(|| prefix_hash.clone());
            (prefix_hash, tail_hash)
        };

        selected_rev.reverse();
        let events: Vec<WorkspaceEventEnvelope> = selected_rev
            .into_iter()
            .map(|entry| entry.envelope.clone())
            .collect();

        let has_evicted_for_channel = evicted_latest_seq.is_some();
        let crossed_evicted = evicted_latest_seq
            .zip(params.before_seq)
            .is_some_and(|(evicted_seq, before)| before <= evicted_seq.saturating_add(1));

        let has_more = prefix_entry.is_some();
        let history_gap = if oversized_item {
            !has_more && has_evicted_for_channel
        } else {
            has_evicted_for_channel && (!has_more || crossed_evicted)
        };

        let before_seq = if !has_more {
            None
        } else if let Some(newest) = oversized_newest {
            Some(newest.envelope.seq)
        } else {
            events.first().map(|e| e.seq)
        };

        let prefix_hash_mismatch = params
            .expected_tail_hash
            .as_deref()
            .is_some_and(|expected| expected != tail_hash);

        TailHydrationOutcome {
            mode: "tail".to_string(),
            channel: params.channel.clone(),
            events,
            prefix_hash,
            tail_hash,
            before_seq,
            has_more,
            history_gap,
            oldest_available_sequence,
            latest_sequence,
            total_bytes,
            truncated_by_bytes,
            oversized_item,
            prefix_hash_mismatch,
        }
    }
}

// ---------------------------------------------------------------------------
// In-process & UDS RPC dispatcher
// ---------------------------------------------------------------------------

pub type RpcMethodHandler =
    Arc<dyn Fn(&Value) -> Result<Value, RpcErrorData> + Send + Sync + 'static>;

struct IdempotencyStore {
    order: VecDeque<String>,
    entries: HashMap<String, RpcResponseFrame>,
}

impl IdempotencyStore {
    fn new() -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    fn get(&self, key: &str) -> Option<RpcResponseFrame> {
        self.entries.get(key).cloned()
    }

    fn insert(&mut self, key: String, response: RpcResponseFrame) {
        if !self.entries.contains_key(&key) {
            self.order.push_back(key.clone());
        }
        self.entries.insert(key, response);
        while self.order.len() > MAX_IDEMPOTENCY_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
    }
}

fn parse_tail_params(params: &Value) -> TailHydrationParams {
    let channel = params
        .get("channel")
        .and_then(Value::as_str)
        .unwrap_or("*")
        .to_string();
    let tail_limit = params
        .get("tailLimit")
        .or_else(|| params.get("maxItems"))
        .or_else(|| params.get("limit"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, MAX_TAIL_LIMIT))
        .unwrap_or(DEFAULT_TAIL_LIMIT);
    let tail_max_bytes = params
        .get("tailMaxBytes")
        .or_else(|| params.get("maxBytes"))
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(MIN_TAIL_MAX_BYTES, MAX_TAIL_MAX_BYTES))
        .unwrap_or(DEFAULT_TAIL_MAX_BYTES);
    let before_seq = params.get("beforeSeq").and_then(Value::as_u64);
    let expected_tail_hash = params
        .get("expectedTailHash")
        .or_else(|| params.get("expectedPrefixHash"))
        .and_then(Value::as_str)
        .map(ToString::to_string);
    TailHydrationParams {
        channel,
        tail_limit,
        tail_max_bytes,
        before_seq,
        expected_tail_hash,
    }
}

pub struct WorkspaceRpcDispatcher {
    workspace_id: String,
    event_log: Arc<BoundedEventLog>,
    handlers: Mutex<HashMap<String, RpcMethodHandler>>,
    idempotency: Mutex<IdempotencyStore>,
}

impl WorkspaceRpcDispatcher {
    pub fn new(workspace_id: impl Into<String>, capacity: usize, generation: u64) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            event_log: Arc::new(BoundedEventLog::new(capacity, generation)),
            handlers: Mutex::new(HashMap::new()),
            idempotency: Mutex::new(IdempotencyStore::new()),
        }
    }

    pub fn with_defaults(workspace_id: impl Into<String>) -> Self {
        Self::new(workspace_id, DEFAULT_EVENT_LOG_CAPACITY, 1)
    }

    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }

    pub fn event_log(&self) -> Arc<BoundedEventLog> {
        Arc::clone(&self.event_log)
    }

    pub fn publish_event(
        &self,
        channel: impl Into<String>,
        event_type: impl Into<String>,
        payload: Value,
        event_id: Option<String>,
    ) -> WorkspaceEventEnvelope {
        self.event_log.publish(channel, event_type, payload, event_id)
    }

    pub fn register_handler<F>(&self, method: impl Into<String>, handler: F)
    where
        F: Fn(&Value) -> Result<Value, RpcErrorData> + Send + Sync + 'static,
    {
        self.handlers
            .lock()
            .unwrap()
            .insert(method.into(), Arc::new(handler));
    }

    pub fn dispatch(&self, request: RpcRequestFrame) -> RpcResponseFrame {
        let idempotency_key = request
            .client_request_id
            .as_deref()
            .or_else(|| request.params.get("clientRequestId").and_then(Value::as_str))
            .map(|cid| format!("{}:{cid}", request.method));

        if let Some(ref key) = idempotency_key {
            if let Some(mut cached) = self.idempotency.lock().unwrap().get(key) {
                cached.id = request.id;
                return cached;
            }
        }

        let response = match request.method.as_str() {
            "rpc.hello" => RpcResponseFrame::ok(
                request.id,
                json!({
                    "protocol": WORKSPACE_RPC_PROTOCOL,
                    "targetKind": "local",
                    "workspaceId": self.workspace_id,
                    "capabilities": DEFAULT_CAPABILITIES,
                    "generation": self.event_log.generation(),
                    "latestSequence": self.event_log.latest_seq(),
                }),
            ),
            "rpc.ping" => RpcResponseFrame::ok(
                request.id,
                json!({
                    "ok": true,
                    "latestSequence": self.event_log.latest_seq(),
                    "timestampMs": now_epoch_ms(),
                }),
            ),
            "events.replay" | "rpc.replay" => {
                let mode = request
                    .params
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or("full");
                if mode == "tail" {
                    let tail_params = parse_tail_params(&request.params);
                    let outcome = self.event_log.hydrate_tail(&tail_params);
                    match serde_json::to_value(outcome) {
                        Ok(val) => RpcResponseFrame::ok(request.id, val),
                        Err(err) => RpcResponseFrame::err(
                            request.id,
                            RpcErrorData::new("internal_error", err.to_string()),
                        ),
                    }
                } else {
                    let channel = request
                        .params
                        .get("channel")
                        .and_then(Value::as_str)
                        .unwrap_or("*");
                    let after_sequence = request
                        .params
                        .get("afterSequence")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let outcome = self.event_log.replay_after(channel, after_sequence);
                    match serde_json::to_value(outcome) {
                        Ok(val) => RpcResponseFrame::ok(request.id, val),
                        Err(err) => RpcResponseFrame::err(
                            request.id,
                            RpcErrorData::new("internal_error", err.to_string()),
                        ),
                    }
                }
            }
            "events.tail" | "rpc.tail" => {
                let tail_params = parse_tail_params(&request.params);
                let outcome = self.event_log.hydrate_tail(&tail_params);
                match serde_json::to_value(outcome) {
                    Ok(val) => RpcResponseFrame::ok(request.id, val),
                    Err(err) => RpcResponseFrame::err(
                        request.id,
                        RpcErrorData::new("internal_error", err.to_string()),
                    ),
                }
            }
            "rpc.subscribe" => {
                let channel = request
                    .params
                    .get("channel")
                    .and_then(Value::as_str)
                    .unwrap_or("*");
                let after_sequence = request
                    .params
                    .get("afterSequence")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let subscription_id = request
                    .params
                    .get("subscriptionId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("sub-{}", request.id));
                let outcome = self.event_log.replay_after(channel, after_sequence);
                let replay_frames: Vec<WorkspaceStreamFrame> = outcome
                    .events
                    .iter()
                    .map(WorkspaceEventEnvelope::to_stream_frame)
                    .collect();
                let cursor_gap = if outcome.cursor_gap {
                    Some(WorkspaceStreamFrame::CursorGap {
                        channel: outcome.channel.clone(),
                        requested_after_sequence: outcome.requested_after_sequence,
                        oldest_available_sequence: outcome.oldest_available_sequence,
                        latest_sequence: outcome.latest_sequence,
                        reason: outcome
                            .gap_reason
                            .clone()
                            .unwrap_or_else(|| "evicted".to_string()),
                    })
                } else {
                    None
                };
                RpcResponseFrame::ok(
                    request.id,
                    json!({
                        "subscriptionId": subscription_id,
                        "channel": outcome.channel,
                        "latestSequence": outcome.latest_sequence,
                        "cursorGap": cursor_gap,
                        "snapshotRequired": outcome.snapshot_required,
                        "replay": replay_frames,
                    }),
                )
            }
            "rpc.unsubscribe" => {
                let subscription_id = request
                    .params
                    .get("subscriptionId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                RpcResponseFrame::ok(
                    request.id,
                    json!({
                        "unsubscribed": true,
                        "subscriptionId": subscription_id,
                    }),
                )
            }
            "rpc.publish" => {
                let channel = request
                    .params
                    .get("channel")
                    .and_then(Value::as_str)
                    .unwrap_or("sessions");
                let event_type = request
                    .params
                    .get("eventType")
                    .and_then(Value::as_str)
                    .unwrap_or("event");
                let payload = request
                    .params
                    .get("payload")
                    .cloned()
                    .unwrap_or(Value::Null);
                let event_id = request
                    .params
                    .get("eventId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let envelope = self.event_log.publish(channel, event_type, payload, event_id);
                match serde_json::to_value(envelope) {
                    Ok(val) => RpcResponseFrame::ok(request.id, val),
                    Err(err) => RpcResponseFrame::err(
                        request.id,
                        RpcErrorData::new("internal_error", err.to_string()),
                    ),
                }
            }
            other => {
                let handler = self.handlers.lock().unwrap().get(other).cloned();
                match handler {
                    Some(func) => match func(&request.params) {
                        Ok(value) => RpcResponseFrame::ok(request.id, value),
                        Err(err) => RpcResponseFrame::err(request.id, err),
                    },
                    None => RpcResponseFrame::err(
                        request.id,
                        RpcErrorData::new(
                            "method_not_found",
                            format!("Unknown workspace RPC method: {other}"),
                        ),
                    ),
                }
            }
        };

        if let Some(key) = idempotency_key {
            if response.ok {
                self.idempotency.lock().unwrap().insert(key, response.clone());
            }
        }

        response
    }

    pub fn handle_frame_json(&self, raw_json: &str) -> String {
        let response = match serde_json::from_str::<RpcRequestFrame>(raw_json) {
            Ok(request) => self.dispatch(request),
            Err(err) => RpcResponseFrame::err(
                "",
                RpcErrorData::new("invalid_request", format!("Invalid JSON-RPC frame: {err}")),
            ),
        };
        serde_json::to_string(&response).unwrap_or_else(|_| {
            r#"{"id":"","ok":false,"error":{"code":"internal_error","message":"serialization failed"}}"#
                .to_string()
        })
    }
}

// ---------------------------------------------------------------------------
// Unix Domain Socket server & client (`#[cfg(unix)]`)
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod uds {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{UnixListener, UnixStream};
    use tokio::sync::{mpsc, watch};
    use tokio::task::JoinHandle;

    #[derive(Clone)]
    struct ActiveSubscription {
        subscription_id: String,
        channel: String,
        last_sent_seq: u64,
    }

    pub struct WorkspaceRpcUdsServer {
        socket_path: PathBuf,
        shutdown_tx: watch::Sender<bool>,
        accept_task: Option<JoinHandle<()>>,
    }

    impl WorkspaceRpcUdsServer {
        pub fn bind(
            socket_path: impl AsRef<Path>,
            dispatcher: Arc<WorkspaceRpcDispatcher>,
        ) -> std::io::Result<Self> {
            let socket_path = socket_path.as_ref().to_path_buf();
            if socket_path.exists() {
                let _ = std::fs::remove_file(&socket_path);
            }
            if let Some(parent) = socket_path.parent() {
                std::fs::create_dir_all(parent)?;
            }

            let listener = UnixListener::bind(&socket_path)?;
            let _ = std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600));

            let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
            let accept_task = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        changed = shutdown_rx.changed() => {
                            if changed.is_err() || *shutdown_rx.borrow() {
                                break;
                            }
                        }
                        accepted = listener.accept() => {
                            match accepted {
                                Ok((stream, _addr)) => {
                                    let disp = Arc::clone(&dispatcher);
                                    let conn_shutdown = shutdown_rx.clone();
                                    tokio::spawn(async move {
                                        handle_connection(stream, disp, conn_shutdown).await;
                                    });
                                }
                                Err(error) if crate::ipc::is_fatal_accept_error(&error) => break,
                                Err(error) => {
                                    log::warn!("accept on workspace RPC socket: {error}");
                                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                                }
                            }
                        }
                    }
                }
            });

            Ok(Self {
                socket_path,
                shutdown_tx,
                accept_task: Some(accept_task),
            })
        }

        pub fn socket_path(&self) -> &Path {
            &self.socket_path
        }

        pub async fn shutdown(mut self) {
            let _ = self.shutdown_tx.send(true);
            if let Some(handle) = self.accept_task.take() {
                let _ = handle.await;
            }
            let _ = std::fs::remove_file(&self.socket_path);
        }
    }

    impl Drop for WorkspaceRpcUdsServer {
        fn drop(&mut self) {
            let _ = self.shutdown_tx.send(true);
            let _ = std::fs::remove_file(&self.socket_path);
        }
    }

    async fn handle_connection(
        stream: UnixStream,
        dispatcher: Arc<WorkspaceRpcDispatcher>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        let (reader_half, mut writer_half) = stream.into_split();
        let mut lines = BufReader::new(reader_half);
        let (out_tx, mut out_rx) = mpsc::channel::<WireOutboundFrame>(256);

        let writer_task = tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                let Ok(mut json_line) = serde_json::to_string(&frame) else {
                    continue;
                };
                json_line.push('\n');
                if writer_half.write_all(json_line.as_bytes()).await.is_err() {
                    break;
                }
                if writer_half.flush().await.is_err() {
                    break;
                }
            }
        });

        let subscriptions: Arc<Mutex<HashMap<String, ActiveSubscription>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let mut live_rx = dispatcher.event_log().subscribe_live();
        let live_subs = Arc::clone(&subscriptions);
        let live_tx = out_tx.clone();
        let mut live_shutdown = shutdown_rx.clone();
        let forward_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = live_shutdown.changed() => {
                        if changed.is_err() || *live_shutdown.borrow() {
                            break;
                        }
                    }
                    received = live_rx.recv() => {
                        match received {
                            Ok(event) => {
                                let matching: Vec<String> = {
                                    let mut guard = live_subs.lock().unwrap();
                                    let mut ids = Vec::new();
                                    for sub in guard.values_mut() {
                                        if event.seq > sub.last_sent_seq
                                            && channel_matches(&event.channel, &sub.channel)
                                        {
                                            sub.last_sent_seq = event.seq;
                                            ids.push(sub.subscription_id.clone());
                                        }
                                    }
                                    ids
                                };
                                for subscription_id in matching {
                                    let outbound = WireOutboundFrame::Stream {
                                        subscription_id,
                                        frame: event.to_stream_frame(),
                                    };
                                    if live_tx.send(outbound).await.is_err() {
                                        return;
                                    }
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(skipped)) => {
                                let subs_snapshot: Vec<ActiveSubscription> = {
                                    live_subs.lock().unwrap().values().cloned().collect()
                                };
                                for sub in subs_snapshot {
                                    let gap = WireOutboundFrame::Stream {
                                        subscription_id: sub.subscription_id,
                                        frame: WorkspaceStreamFrame::CursorGap {
                                            channel: sub.channel,
                                            requested_after_sequence: sub.last_sent_seq,
                                            oldest_available_sequence: sub.last_sent_seq.saturating_add(skipped),
                                            latest_sequence: sub.last_sent_seq.saturating_add(skipped),
                                            reason: "evicted".to_string(),
                                        },
                                    };
                                    let _ = live_tx.send(gap).await;
                                }
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        });

        let mut buf = String::new();
        loop {
            buf.clear();
            let read_res = tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                    continue;
                }
                res = lines.read_line(&mut buf) => res,
            };

            let bytes = match read_res {
                Ok(0) => break,
                Ok(n) => n,
                Err(_) => break,
            };

            if bytes > MAX_UDS_FRAME_BYTES {
                let err_resp = RpcResponseFrame::err(
                    "",
                    RpcErrorData::new("frame_too_large", "RPC frame exceeds MAX_UDS_FRAME_BYTES"),
                );
                let _ = out_tx.send(WireOutboundFrame::from(err_resp)).await;
                break;
            }

            let trimmed = buf.trim();
            if trimmed.is_empty() {
                continue;
            }

            let parsed = serde_json::from_str::<RpcRequestFrame>(trimmed);
            let request = match parsed {
                Ok(req) => req,
                Err(err) => {
                    let resp = RpcResponseFrame::err(
                        "",
                        RpcErrorData::new("invalid_request", format!("Invalid JSON frame: {err}")),
                    );
                    if out_tx.send(WireOutboundFrame::from(resp)).await.is_err() {
                        break;
                    }
                    continue;
                }
            };

            let method = request.method.clone();
            let response = dispatcher.dispatch(request);

            // Track live subscriptions on this socket so subsequent events stream automatically.
            if response.ok && method == "rpc.subscribe" {
                if let Some(ref result) = response.result {
                    if let (Some(sub_id), Some(channel)) = (
                        result.get("subscriptionId").and_then(Value::as_str),
                        result.get("channel").and_then(Value::as_str),
                    ) {
                        let latest = result
                            .get("latestSequence")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        subscriptions.lock().unwrap().insert(
                            sub_id.to_string(),
                            ActiveSubscription {
                                subscription_id: sub_id.to_string(),
                                channel: channel.to_string(),
                                last_sent_seq: latest,
                            },
                        );
                    }
                }
            } else if response.ok && method == "rpc.unsubscribe" {
                if let Some(sub_id) = response
                    .result
                    .as_ref()
                    .and_then(|r| r.get("subscriptionId"))
                    .and_then(Value::as_str)
                {
                    subscriptions.lock().unwrap().remove(sub_id);
                }
            }

            if out_tx.send(WireOutboundFrame::from(response)).await.is_err() {
                break;
            }
        }

        drop(out_tx);
        forward_task.abort();
        let _ = writer_task.await;
    }

    pub struct WorkspaceRpcUdsClient {
        reader: BufReader<tokio::net::unix::OwnedReadHalf>,
        writer: tokio::net::unix::OwnedWriteHalf,
    }

    impl WorkspaceRpcUdsClient {
        pub async fn connect(socket_path: impl AsRef<Path>) -> std::io::Result<Self> {
            let stream = UnixStream::connect(socket_path).await?;
            let (read_half, write_half) = stream.into_split();
            Ok(Self {
                reader: BufReader::new(read_half),
                writer: write_half,
            })
        }

        pub async fn send_request(&mut self, request: &RpcRequestFrame) -> std::io::Result<()> {
            let mut line = serde_json::to_string(request)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
            line.push('\n');
            self.writer.write_all(line.as_bytes()).await?;
            self.writer.flush().await
        }

        pub async fn read_frame(&mut self) -> std::io::Result<Option<WireOutboundFrame>> {
            let mut line = String::new();
            let n = self.reader.read_line(&mut line).await?;
            if n == 0 {
                return Ok(None);
            }
            let frame = serde_json::from_str::<WireOutboundFrame>(line.trim())
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
            Ok(Some(frame))
        }

        pub async fn call(
            &mut self,
            id: impl Into<String>,
            method: impl Into<String>,
            params: Value,
        ) -> std::io::Result<RpcResponseFrame> {
            let id_str = id.into();
            self.send_request(&RpcRequestFrame {
                id: id_str.clone(),
                method: method.into(),
                params,
                client_request_id: None,
            })
            .await?;

            while let Some(frame) = self.read_frame().await? {
                if let WireOutboundFrame::Response {
                    id,
                    ok,
                    result,
                    error,
                } = frame
                {
                    if id == id_str {
                        return Ok(RpcResponseFrame {
                            id,
                            ok,
                            result,
                            error,
                        });
                    }
                }
            }

            Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "UDS connection closed before RPC response",
            ))
        }
    }
}

#[cfg(unix)]
pub use uds::{WorkspaceRpcUdsClient, WorkspaceRpcUdsServer};

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn hello_and_custom_namespace_handlers_work_in_process() {
        let dispatcher = WorkspaceRpcDispatcher::with_defaults("ws-local-1");
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);

        dispatcher.register_handler("sessions.list", move |_params| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            Ok(json!([{ "id": "s-1", "title": "Main", "status": "idle" }]))
        });

        let hello = dispatcher.dispatch(RpcRequestFrame {
            id: "req-1".to_string(),
            method: "rpc.hello".to_string(),
            params: json!({}),
            client_request_id: None,
        });
        assert!(hello.ok);
        let result = hello.result.unwrap();
        assert_eq!(result["protocol"], WORKSPACE_RPC_PROTOCOL);
        assert_eq!(result["targetKind"], "local");
        assert_eq!(result["workspaceId"], "ws-local-1");

        // Idempotency cache prevents re-executing duplicate clientRequestId
        let first = dispatcher.dispatch(RpcRequestFrame {
            id: "req-2".to_string(),
            method: "sessions.list".to_string(),
            params: json!({}),
            client_request_id: Some("idem-1".to_string()),
        });
        let replay = dispatcher.dispatch(RpcRequestFrame {
            id: "req-3".to_string(),
            method: "sessions.list".to_string(),
            params: json!({}),
            client_request_id: Some("idem-1".to_string()),
        });
        assert!(first.ok && replay.ok);
        assert_eq!(replay.id, "req-3");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let unknown = dispatcher.dispatch(RpcRequestFrame {
            id: "req-4".to_string(),
            method: "unknown.method".to_string(),
            params: json!({}),
            client_request_id: None,
        });
        assert!(!unknown.ok);
        assert_eq!(unknown.error.unwrap().code, "method_not_found");
    }

    #[test]
    fn bounded_event_log_assigns_monotonic_seq_replays_and_detects_gaps() {
        let log = BoundedEventLog::new(3, 1);

        let e1 = log.publish("sessions:s-1", "delta", json!({ "n": 1 }), None);
        let e2 = log.publish("sessions:s-1", "delta", json!({ "n": 2 }), None);
        let e3 = log.publish("git", "status", json!({ "clean": true }), None);
        assert_eq!((e1.seq, e2.seq, e3.seq), (1, 2, 3));

        // Exact replay without gap
        let replay = log.replay_after("sessions:s-1", 1);
        assert!(!replay.cursor_gap);
        assert!(!replay.snapshot_required);
        assert_eq!(replay.events.len(), 1);
        assert_eq!(replay.events[0].seq, 2);

        // Push 2 more events -> evicts seq 1 and seq 2 (oldest retained is seq 3)
        let e4 = log.publish("sessions:s-1", "delta", json!({ "n": 4 }), None);
        let e5 = log.publish("sessions:s-1", "delta", json!({ "n": 5 }), None);
        assert_eq!((e4.seq, e5.seq), (4, 5));
        assert_eq!(log.oldest_seq(), 3);
        assert_eq!(log.len(), 3);

        // Requesting afterSequence = 1 misses seq 2 -> cursorGap + snapshotRequired
        let evicted_gap = log.replay_after("sessions:s-1", 1);
        assert!(evicted_gap.cursor_gap);
        assert!(evicted_gap.snapshot_required);
        assert_eq!(evicted_gap.gap_reason.as_deref(), Some("evicted"));
        assert_eq!(evicted_gap.oldest_available_sequence, 3);
        assert_eq!(evicted_gap.latest_sequence, 5);

        // Requesting afterSequence = 2 is exact boundary (next is 3, which IS retained!) -> no gap
        let boundary = log.replay_after("sessions:s-1", 2);
        assert!(!boundary.cursor_gap);
        assert_eq!(boundary.events.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![4, 5]);

        // Requesting afterSequence > latest_seq (e.g. runtime restarted) -> cursor_ahead gap
        let ahead = log.replay_after("sessions:s-1", 99);
        assert!(ahead.cursor_gap);
        assert!(ahead.snapshot_required);
        assert_eq!(ahead.gap_reason.as_deref(), Some("cursor_ahead"));
    }

    #[test]
    fn json_frame_serialization_uses_camel_case_fields() {
        let gap = WorkspaceStreamFrame::CursorGap {
            channel: "sessions:s-1".to_string(),
            requested_after_sequence: 4,
            oldest_available_sequence: 10,
            latest_sequence: 12,
            reason: "evicted".to_string(),
        };
        let encoded = serde_json::to_value(&gap).unwrap();
        assert_eq!(encoded["kind"], "cursorGap");
        assert_eq!(encoded["requestedAfterSequence"], 4);
        assert_eq!(encoded["oldestAvailableSequence"], 10);
        assert_eq!(encoded["latestSequence"], 12);

        let outbound = WireOutboundFrame::Stream {
            subscription_id: "sub-1".to_string(),
            frame: gap,
        };
        let outbound_json = serde_json::to_value(&outbound).unwrap();
        assert_eq!(outbound_json["frameType"], "stream");
        assert_eq!(outbound_json["subscriptionId"], "sub-1");

        let dispatcher = WorkspaceRpcDispatcher::with_defaults("ws-json");
        let malformed = dispatcher.handle_frame_json("{not valid json");
        let parsed: RpcResponseFrame = serde_json::from_str(&malformed).unwrap();
        assert!(!parsed.ok);
        assert_eq!(parsed.error.unwrap().code, "invalid_request");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uds_server_handles_rpc_after_sequence_replay_and_live_streaming() {
        let temp_dir = tempfile::tempdir().unwrap();
        let socket_path = temp_dir.path().join("workspace-rpc.sock");

        let dispatcher = Arc::new(WorkspaceRpcDispatcher::new("ws-uds", 4, 2));
        dispatcher.register_handler("git.status", |_params| {
            Ok(json!({
                "branch": "revamp/phase-3",
                "ahead": 1,
                "behind": 0,
                "clean": true,
                "staged": [],
                "unstaged": [],
                "untracked": []
            }))
        });

        // Pre-publish 2 events before client connects
        dispatcher.publish_event("structuredChat:s-1", "delta", json!({ "text": "one" }), None);
        dispatcher.publish_event("structuredChat:s-1", "delta", json!({ "text": "two" }), None);

        let server = WorkspaceRpcUdsServer::bind(&socket_path, Arc::clone(&dispatcher)).unwrap();
        let mut client = WorkspaceRpcUdsClient::connect(&socket_path).await.unwrap();

        // 1. rpc.hello over UDS
        let hello = client.call("1", "rpc.hello", json!({})).await.unwrap();
        assert!(hello.ok);
        assert_eq!(hello.result.as_ref().unwrap()["protocol"], WORKSPACE_RPC_PROTOCOL);
        assert_eq!(hello.result.as_ref().unwrap()["generation"], 2);

        // 2. git.status over UDS
        let status = client.call("2", "git.status", json!({})).await.unwrap();
        assert!(status.ok);
        assert_eq!(status.result.as_ref().unwrap()["branch"], "revamp/phase-3");

        // 3. rpc.subscribe with afterSequence: 1 -> replays seq 2, then streams live seq 3
        let sub = client
            .call(
                "3",
                "rpc.subscribe",
                json!({
                    "subscriptionId": "sub-chat",
                    "channel": "structuredChat:s-1",
                    "afterSequence": 1
                }),
            )
            .await
            .unwrap();
        assert!(sub.ok);
        let sub_res = sub.result.unwrap();
        assert_eq!(sub_res["snapshotRequired"], false);
        let replay = sub_res["replay"].as_array().unwrap();
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0]["seq"], 2);

        // Publish live event seq 3 -> arrives as WireOutboundFrame::Stream
        dispatcher.publish_event(
            "structuredChat:s-1",
            "delta",
            json!({ "text": "three" }),
            Some("ev-3".to_string()),
        );

        let pushed = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            client.read_frame(),
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap();

        match pushed {
            WireOutboundFrame::Stream {
                subscription_id,
                frame:
                    WorkspaceStreamFrame::Event {
                        seq,
                        channel,
                        payload,
                        event_id,
                        ..
                    },
            } => {
                assert_eq!(subscription_id, "sub-chat");
                assert_eq!(seq, 3);
                assert_eq!(channel, "structuredChat:s-1");
                assert_eq!(payload["text"], "three");
                assert_eq!(event_id.as_deref(), Some("ev-3"));
            }
            other => panic!("unexpected frame: {other:?}"),
        }

        drop(client);
        server.shutdown().await;
    }

    #[test]
    fn tail_first_hydration_enforces_limit_byte_budget_backward_cursor_and_hash_chain() {
        let dispatcher = WorkspaceRpcDispatcher::new("ws-tail", 128, 1);

        // Publish 25 turns on a chat channel.
        for i in 1..=25u64 {
            dispatcher.publish_event(
                "structuredChat:s-big",
                "turn",
                json!({ "turn": i, "text": format!("Message #{i}") }),
                None,
            );
        }

        // 1. Default tail hydration returns newest 12 items (seq 14..=25) + prefixHash + beforeSeq=14.
        let tail_resp = dispatcher.dispatch(RpcRequestFrame {
            id: "tail-1".into(),
            method: "events.replay".into(),
            params: json!({
                "mode": "tail",
                "channel": "structuredChat:s-big",
            }),
            client_request_id: None,
        });
        assert!(tail_resp.ok);
        let page1: TailHydrationOutcome =
            serde_json::from_value(tail_resp.result.unwrap()).unwrap();
        assert_eq!(page1.mode, "tail");
        assert_eq!(page1.events.len(), DEFAULT_TAIL_LIMIT);
        assert_eq!(page1.events.first().unwrap().seq, 14);
        assert_eq!(page1.events.last().unwrap().seq, 25);
        assert_eq!(page1.before_seq, Some(14));
        assert!(page1.has_more);
        assert!(!page1.truncated_by_bytes);
        assert!(!page1.prefix_hash_mismatch);

        // 2. Page backward with beforeSeq=14 and expectedTailHash=page1.prefix_hash -> exact hash match!
        let older_resp = dispatcher.dispatch(RpcRequestFrame {
            id: "tail-2".into(),
            method: "events.tail".into(),
            params: json!({
                "channel": "structuredChat:s-big",
                "beforeSeq": page1.before_seq,
                "expectedTailHash": page1.prefix_hash,
            }),
            client_request_id: None,
        });
        assert!(older_resp.ok);
        let page2: TailHydrationOutcome =
            serde_json::from_value(older_resp.result.unwrap()).unwrap();
        assert_eq!(page2.events.len(), 12);
        assert_eq!(page2.events.first().unwrap().seq, 2);
        assert_eq!(page2.events.last().unwrap().seq, 13);
        assert_eq!(page2.tail_hash, page1.prefix_hash);
        assert!(!page2.prefix_hash_mismatch);
        assert_eq!(page2.before_seq, Some(2));
        assert!(page2.has_more);

        // 3. Final backward page returns seq 1 with prefix_hash == genesis and has_more == false.
        let oldest_resp = dispatcher.dispatch(RpcRequestFrame {
            id: "tail-3".into(),
            method: "events.tail".into(),
            params: json!({
                "channel": "structuredChat:s-big",
                "beforeSeq": page2.before_seq,
                "expectedTailHash": page2.prefix_hash,
            }),
            client_request_id: None,
        });
        let page3: TailHydrationOutcome =
            serde_json::from_value(oldest_resp.result.unwrap()).unwrap();
        assert_eq!(page3.events.len(), 1);
        assert_eq!(page3.events[0].seq, 1);
        assert_eq!(page3.tail_hash, page2.prefix_hash);
        assert_eq!(page3.prefix_hash, transcript_chain_genesis_hash());
        assert!(!page3.has_more);
        assert_eq!(page3.before_seq, None);

        // 4. Tampered / diverged expectedTailHash triggers prefix_hash_mismatch = true.
        let diverged_resp = dispatcher.dispatch(RpcRequestFrame {
            id: "tail-4".into(),
            method: "events.tail".into(),
            params: json!({
                "channel": "structuredChat:s-big",
                "beforeSeq": page1.before_seq,
                "expectedTailHash": "0000000000000000000000000000000000000000000000000000000000000000",
            }),
            client_request_id: None,
        });
        let diverged: TailHydrationOutcome =
            serde_json::from_value(diverged_resp.result.unwrap()).unwrap();
        assert!(diverged.prefix_hash_mismatch);
    }

    #[test]
    fn tail_first_hydration_respects_24kib_byte_budget_while_always_making_progress() {
        let log = BoundedEventLog::new(64, 1);
        let big_body = "x".repeat(8_000);
        for i in 1..=6u64 {
            log.publish(
                "structuredChat:s-bytes",
                "turn",
                json!({ "turn": i, "body": big_body }),
                None,
            );
        }

        // Default 24,576 byte budget fits at most 3 items (~8KB each = ~24KB), fewer than tailLimit=12.
        let page = log.hydrate_tail(&TailHydrationParams {
            channel: "structuredChat:s-bytes".into(),
            tail_limit: DEFAULT_TAIL_LIMIT,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: None,
            expected_tail_hash: None,
        });
        assert!(page.truncated_by_bytes);
        assert!(page.events.len() <= 3 && !page.events.is_empty());
        assert!(page.total_bytes <= DEFAULT_TAIL_MAX_BYTES);
        assert!(page.has_more);

        // A single newest item larger than tailMaxBytes strictly honors the byte
        // budget and reports `oversized_item: true` + `truncated_by_bytes: true`.
        let huge_log = BoundedEventLog::new(8, 1);
        huge_log.publish(
            "structuredChat:s-huge",
            "turn",
            json!({ "body": "y".repeat(30_000) }),
            None,
        );
        let huge_page = huge_log.hydrate_tail(&TailHydrationParams {
            channel: "structuredChat:s-huge".into(),
            tail_limit: DEFAULT_TAIL_LIMIT,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: None,
            expected_tail_hash: None,
        });
        assert!(huge_page.events.is_empty());
        assert_eq!(huge_page.total_bytes, 0);
        assert!(huge_page.truncated_by_bytes);
        assert!(huge_page.oversized_item);
        assert!(!huge_page.has_more);
        assert_eq!(huge_page.before_seq, None);
    }

    #[test]
    fn eviction_preserves_ancestor_channel_hash_continuity_and_reports_history_gap() {
        let log = BoundedEventLog::new(5, 1);
        let mut all_envelopes = Vec::new();
        for i in 1..=10u64 {
            let chan = if i % 2 == 0 {
                "structuredChat:s-parent:tab-a"
            } else {
                "structuredChat:s-parent:tab-b"
            };
            all_envelopes.push(log.publish(
                chan,
                "turn",
                json!({ "turn": i, "content": format!("Msg {i}") }),
                None,
            ));
        }

        // Compute expected rolling hash over ALL 10 events on parent channel `structuredChat:s-parent`.
        let mut expected_hash_through_5 = transcript_chain_genesis_hash();
        for env in &all_envelopes[..5] {
            expected_hash_through_5 = extend_event_chain_hash(&expected_hash_through_5, env);
        }
        let mut expected_hash_through_7 = expected_hash_through_5.clone();
        for env in &all_envelopes[5..7] {
            expected_hash_through_7 = extend_event_chain_hash(&expected_hash_through_7, env);
        }
        let mut expected_hash_through_10 = expected_hash_through_7.clone();
        for env in &all_envelopes[7..10] {
            expected_hash_through_10 = extend_event_chain_hash(&expected_hash_through_10, env);
        }

        // 1. Tail on parent channel `structuredChat:s-parent` (limit 3 -> seq 8..=10).
        let page1 = log.hydrate_tail(&TailHydrationParams {
            channel: "structuredChat:s-parent".into(),
            tail_limit: 3,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: None,
            expected_tail_hash: None,
        });
        assert_eq!(page1.events.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![8, 9, 10]);
        assert_eq!(page1.prefix_hash, expected_hash_through_7);
        assert_eq!(page1.tail_hash, expected_hash_through_10);
        assert!(page1.has_more);
        assert!(!page1.history_gap);
        assert_eq!(page1.before_seq, Some(8));

        // 2. Page backward to retained boundary (seq 6..=7): hash chains cleanly AND reports historyGap=true, hasMore=false!
        let page2 = log.hydrate_tail(&TailHydrationParams {
            channel: "structuredChat:s-parent".into(),
            tail_limit: 3,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: page1.before_seq,
            expected_tail_hash: Some(page1.prefix_hash.clone()),
        });
        assert_eq!(page2.events.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![6, 7]);
        assert_eq!(page2.prefix_hash, expected_hash_through_5);
        assert_eq!(page2.tail_hash, page1.prefix_hash);
        assert!(!page2.prefix_hash_mismatch);
        assert!(page2.history_gap);
        assert!(!page2.has_more);
        assert_eq!(page2.before_seq, None);

        // 3. Requesting beforeSeq inside evicted range returns empty + historyGap=true + hasMore=false.
        let evicted_page = log.hydrate_tail(&TailHydrationParams {
            channel: "structuredChat:s-parent".into(),
            tail_limit: 3,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: Some(6),
            expected_tail_hash: None,
        });
        assert!(evicted_page.events.is_empty());
        assert!(evicted_page.history_gap);
        assert!(!evicted_page.has_more);
        assert_eq!(evicted_page.before_seq, None);

        // 4. Broadest ancestor `structuredChat` also preserved hash continuity across eviction.
        let root_page = log.hydrate_tail(&TailHydrationParams {
            channel: "structuredChat".into(),
            tail_limit: 5,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: None,
            expected_tail_hash: None,
        });
        assert_eq!(root_page.tail_hash, expected_hash_through_10);
        assert!(root_page.history_gap);
        assert!(!root_page.has_more);
    }

    #[test]
    fn tail_params_clamp_max_items_and_max_bytes_to_safe_bounds() {
        let dispatcher = WorkspaceRpcDispatcher::new("ws-clamp", 512, 1);
        for i in 1..=250u64 {
            dispatcher.publish_event("structuredChat:s-many", "turn", json!({ "n": i }), None);
        }

        // Excessive caller maxItems=10_000 and maxBytes=100_000_000 are clamped safely to MAX_TAIL_LIMIT (200).
        let resp = dispatcher.dispatch(RpcRequestFrame {
            id: "clamp-1".into(),
            method: "events.tail".into(),
            params: json!({
                "channel": "structuredChat:s-many",
                "maxItems": 10_000,
                "maxBytes": 100_000_000,
            }),
            client_request_id: None,
        });
        assert!(resp.ok);
        let page: TailHydrationOutcome = serde_json::from_value(resp.result.unwrap()).unwrap();
        assert_eq!(page.events.len(), MAX_TAIL_LIMIT);
        assert!(page.total_bytes <= MAX_TAIL_MAX_BYTES);
        assert!(page.has_more);
    }

    #[test]
    fn precomputed_chain_hashes_match_bruteforce_across_wildcard_and_channel_pagination() {
        let log = BoundedEventLog::new(256, 1);
        let mut all = Vec::new();
        for i in 1..=60u64 {
            let chan = if i % 3 == 0 {
                "structuredChat:s-alpha:tab-1"
            } else if i % 3 == 1 {
                "structuredChat:s-alpha:tab-2"
            } else {
                "git:status"
            };
            all.push(log.publish(chan, "delta", json!({ "seq": i }), None));
        }

        // Brute-force full wildcard chain hash and verify back-scroll matches page by page.
        let mut expected_global = transcript_chain_genesis_hash();
        for env in &all {
            expected_global = extend_event_chain_hash(&expected_global, env);
        }

        let mut before_seq = None;
        let mut expected_tail = Some(expected_global);
        let mut seen = 0usize;
        loop {
            let page = log.hydrate_tail(&TailHydrationParams {
                channel: "*".into(),
                tail_limit: 7,
                tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
                before_seq,
                expected_tail_hash: expected_tail.clone(),
            });
            assert!(!page.prefix_hash_mismatch, "chain hash mismatch on wildcard page");
            seen += page.events.len();
            if !page.has_more {
                assert_eq!(page.prefix_hash, transcript_chain_genesis_hash());
                break;
            }
            before_seq = page.before_seq;
            expected_tail = Some(page.prefix_hash);
        }
        assert_eq!(seen, 60);

        // Verify ancestor channel chain hash continuity.
        let mut expected_alpha = transcript_chain_genesis_hash();
        for env in all.iter().filter(|e| channel_matches(&e.channel, "structuredChat:s-alpha")) {
            expected_alpha = extend_event_chain_hash(&expected_alpha, env);
        }
        let alpha_page = log.hydrate_tail(&TailHydrationParams {
            channel: "structuredChat:s-alpha".into(),
            tail_limit: 5,
            tail_max_bytes: DEFAULT_TAIL_MAX_BYTES,
            before_seq: None,
            expected_tail_hash: Some(expected_alpha),
        });
        assert!(!alpha_page.prefix_hash_mismatch);
        assert_eq!(alpha_page.events.len(), 5);
    }
}
