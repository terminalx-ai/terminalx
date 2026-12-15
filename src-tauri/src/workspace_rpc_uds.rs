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

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::broadcast;

pub const WORKSPACE_RPC_PROTOCOL: &str = "terminalx-workspace-rpc/1";
pub const DEFAULT_EVENT_LOG_CAPACITY: usize = 2048;
pub const DEFAULT_BROADCAST_CAPACITY: usize = 512;
pub const MAX_UDS_FRAME_BYTES: usize = 2 * 1024 * 1024;
const MAX_IDEMPOTENCY_ENTRIES: usize = 512;

pub const DEFAULT_CAPABILITIES: &[&str] = &[
    "sessions/1",
    "git/1",
    "files/1",
    "terminal/1",
    "structuredChat/1",
    "events/afterSequence/1",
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

// ---------------------------------------------------------------------------
// Bounded monotonic sequence event log
// ---------------------------------------------------------------------------

struct EventLogState {
    latest_seq: u64,
    evicted_count: u64,
    entries: VecDeque<WorkspaceEventEnvelope>,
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

impl BoundedEventLog {
    pub fn new(capacity: usize, generation: u64) -> Self {
        let capacity = capacity.max(1);
        let (tx, _) = broadcast::channel(DEFAULT_BROADCAST_CAPACITY);
        Self {
            capacity,
            generation,
            state: Mutex::new(EventLogState {
                latest_seq: 0,
                evicted_count: 0,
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
            .map_or(0, |entry| entry.seq)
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
            guard.entries.push_back(envelope.clone());
            while guard.entries.len() > self.capacity {
                guard.entries.pop_front();
                guard.evicted_count += 1;
            }
            envelope
        };

        let _ = self.tx.send(envelope.clone());
        envelope
    }

    pub fn replay_after(&self, channel: &str, after_sequence: u64) -> ReplayOutcome {
        let guard = self.state.lock().unwrap();
        let latest_sequence = guard.latest_seq;
        let oldest_available_sequence = guard.entries.front().map_or(0, |entry| entry.seq);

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
            .filter(|entry| entry.seq > after_sequence && channel_matches(&entry.channel, channel))
            .cloned()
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
}
