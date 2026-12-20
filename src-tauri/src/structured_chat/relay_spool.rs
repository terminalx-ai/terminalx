//! `ProviderRelaySpool` (monotonic `seq` + `acked_seq` ring buffer for
//! reconnect / daemon-restart survival) and `CommandOutputHub` (unpersisted
//! in-memory 16 KiB live stdout/stderr tail for running tool commands).
//!
//! Portions adapted from Orca `provider-relay` (MIT License) and t3code
//! `CommandOutputHub` (MIT License).

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::structured_chat::provider::StructuredEvent;

/// Default memory cap for a single session's relay spool (1 MiB).
pub const DEFAULT_SPOOL_MAX_BYTES: usize = 1024 * 1024;
/// Default maximum event count retained in a single session's relay spool.
pub const DEFAULT_SPOOL_MAX_EVENTS: usize = 4096;

/// Exact per-command live stdout/stderr ring tail limit (16 KiB).
pub const COMMAND_OUTPUT_TAIL_BYTES: usize = 16 * 1024;
/// Maximum number of concurrently tracked live command outputs.
pub const MAX_LIVE_COMMANDS: usize = 64;
/// Maximum number of recently finished command tails retained for late readers.
pub const MAX_FINISHED_COMMANDS: usize = 16;

/// One sequenced event stored inside [`ProviderRelaySpool`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpooledEvent {
    pub seq: u64,
    pub ts_ms: u64,
    pub event: StructuredEvent,
}

/// Cursor metadata returned alongside a replay slice.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayResult {
    pub events: Vec<SpooledEvent>,
    /// True if the requested cursor fell behind the oldest retained event due
    /// to ring-buffer eviction.
    pub gap_detected: bool,
    pub oldest_available_seq: Option<u64>,
    pub head_seq: u64,
    pub acked_seq: u64,
}

/// Persistable spool cursor snapshot for restart handoff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpoolCursorSnapshot {
    pub head_seq: u64,
    pub acked_seq: u64,
    pub retained_events: usize,
    pub retained_bytes: usize,
}

/// Full serializable spool state carried across in-place `exec()` handover so
/// in-flight unacknowledged streaming events replay seamlessly without gaps.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpoolHandoverSnapshot {
    pub head_seq: u64,
    pub acked_seq: u64,
    #[serde(default)]
    pub unacked_events: Vec<SpooledEvent>,
}

struct SpoolEntry {
    item: SpooledEvent,
    approx_bytes: usize,
}

struct SpoolState {
    next_seq: u64,
    acked_seq: u64,
    total_bytes: usize,
    max_bytes: usize,
    max_events: usize,
    ring: VecDeque<SpoolEntry>,
}

/// Monotonic `seq` + `acked_seq` ring buffer that lets UI clients and detached
/// `terminalx-serve` daemons reconnect without dropping structured events.
pub struct ProviderRelaySpool {
    state: Mutex<SpoolState>,
}

impl Default for ProviderRelaySpool {
    fn default() -> Self {
        Self::new(DEFAULT_SPOOL_MAX_EVENTS, DEFAULT_SPOOL_MAX_BYTES)
    }
}

impl ProviderRelaySpool {
    pub fn new(max_events: usize, max_bytes: usize) -> Self {
        Self {
            state: Mutex::new(SpoolState {
                next_seq: 1,
                acked_seq: 0,
                total_bytes: 0,
                max_bytes: max_bytes.max(1),
                max_events: max_events.max(1),
                ring: VecDeque::new(),
            }),
        }
    }

    /// Restore a spool whose monotonic sequence continues after `head_seq`.
    pub fn from_cursor(head_seq: u64, acked_seq: u64, max_events: usize, max_bytes: usize) -> Self {
        Self {
            state: Mutex::new(SpoolState {
                next_seq: head_seq.saturating_add(1).max(1),
                acked_seq: acked_seq.min(head_seq),
                total_bytes: 0,
                max_bytes: max_bytes.max(1),
                max_events: max_events.max(1),
                ring: VecDeque::new(),
            }),
        }
    }

    /// Export the spool's monotonic cursor and all currently retained
    /// unacknowledged events for in-place runtime handover.
    pub fn export_handover(&self) -> SpoolHandoverSnapshot {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let head_seq = guard.next_seq.saturating_sub(1);
        let acked_seq = guard.acked_seq.min(head_seq);
        let unacked_events = guard
            .ring
            .iter()
            .filter(|entry| entry.item.seq > acked_seq && entry.item.seq <= head_seq)
            .map(|entry| entry.item.clone())
            .collect();
        SpoolHandoverSnapshot {
            head_seq,
            acked_seq,
            unacked_events,
        }
    }

    /// Restore a spool from a [`SpoolHandoverSnapshot`], preserving exact
    /// sequence numbers, `acked_seq`, and buffered unacknowledged events
    /// within the configured retention bounds.
    pub fn from_handover(
        snapshot: SpoolHandoverSnapshot,
        max_events: usize,
        max_bytes: usize,
    ) -> Self {
        let max_events = max_events.max(1);
        let max_bytes = max_bytes.max(1);
        let mut events = snapshot.unacked_events;
        events.sort_by_key(|ev| ev.seq);
        events.dedup_by_key(|ev| ev.seq);
        let max_event_seq = events.last().map(|ev| ev.seq).unwrap_or(0);
        let head_seq = snapshot.head_seq.max(max_event_seq);
        let acked_seq = snapshot.acked_seq.min(head_seq);

        let mut ring = VecDeque::new();
        let mut total_bytes: usize = 0;
        for item in events {
            if item.seq <= acked_seq || item.seq > head_seq {
                continue;
            }
            let approx_bytes = serde_json::to_vec(&item).map(|v| v.len()).unwrap_or(64);
            total_bytes = total_bytes.saturating_add(approx_bytes);
            ring.push_back(SpoolEntry { item, approx_bytes });
            while ring.len() > max_events || (ring.len() > 1 && total_bytes > max_bytes) {
                if let Some(evicted) = ring.pop_front() {
                    total_bytes = total_bytes.saturating_sub(evicted.approx_bytes);
                } else {
                    break;
                }
            }
        }

        Self {
            state: Mutex::new(SpoolState {
                next_seq: head_seq.saturating_add(1).max(1),
                acked_seq,
                total_bytes,
                max_bytes,
                max_events,
                ring,
            }),
        }
    }

    /// Append a new structured event, assigning the next monotonic `seq`.
    pub fn push(&self, event: StructuredEvent, ts_ms: u64) -> SpooledEvent {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let seq = guard.next_seq;
        guard.next_seq = guard.next_seq.saturating_add(1);
        let item = SpooledEvent { seq, ts_ms, event };
        let approx_bytes = serde_json::to_vec(&item).map(|v| v.len()).unwrap_or(64);
        guard.total_bytes = guard.total_bytes.saturating_add(approx_bytes);
        guard.ring.push_back(SpoolEntry {
            item: item.clone(),
            approx_bytes,
        });

        while guard.ring.len() > guard.max_events
            || (guard.ring.len() > 1 && guard.total_bytes > guard.max_bytes)
        {
            if let Some(evicted) = guard.ring.pop_front() {
                guard.total_bytes = guard.total_bytes.saturating_sub(evicted.approx_bytes);
            } else {
                break;
            }
        }
        item
    }

    /// Advance `acked_seq` monotonically and prune all retained events up to `seq`.
    pub fn ack(&self, seq: u64) -> SpoolCursorSnapshot {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let head = guard.next_seq.saturating_sub(1);
        let clamped = seq.min(head);
        if clamped > guard.acked_seq {
            guard.acked_seq = clamped;
        }
        while let Some(front) = guard.ring.front() {
            if front.item.seq <= guard.acked_seq {
                let removed = guard.ring.pop_front().unwrap();
                guard.total_bytes = guard.total_bytes.saturating_sub(removed.approx_bytes);
            } else {
                break;
            }
        }
        SpoolCursorSnapshot {
            head_seq: head,
            acked_seq: guard.acked_seq,
            retained_events: guard.ring.len(),
            retained_bytes: guard.total_bytes,
        }
    }

    /// Replay all unacknowledged/retained events strictly newer than `since_seq`.
    pub fn replay_since(&self, since_seq: u64) -> ReplayResult {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let head_seq = guard.next_seq.saturating_sub(1);
        let oldest_available_seq = guard.ring.front().map(|e| e.item.seq);
        let expected_next = since_seq.saturating_add(1);
        let gap_detected = match oldest_available_seq {
            Some(oldest) => since_seq < head_seq && oldest > expected_next,
            None => since_seq < head_seq && head_seq > guard.acked_seq,
        };
        let events = guard
            .ring
            .iter()
            .filter(|e| e.item.seq > since_seq)
            .map(|e| e.item.clone())
            .collect();
        ReplayResult {
            events,
            gap_detected,
            oldest_available_seq,
            head_seq,
            acked_seq: guard.acked_seq,
        }
    }

    /// Replay everything after the last acknowledged sequence (`acked_seq`).
    pub fn replay_unacked(&self) -> ReplayResult {
        let acked = self.state.lock().unwrap_or_else(|e| e.into_inner()).acked_seq;
        self.replay_since(acked)
    }

    pub fn snapshot(&self) -> SpoolCursorSnapshot {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        SpoolCursorSnapshot {
            head_seq: guard.next_seq.saturating_sub(1),
            acked_seq: guard.acked_seq,
            retained_events: guard.ring.len(),
            retained_bytes: guard.total_bytes,
        }
    }
}

/// Snapshot of a command's live or recently finished unpersisted output tail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutputSnapshot {
    pub command_key: String,
    pub text: String,
    pub truncated: bool,
    pub total_bytes: usize,
    pub finished: bool,
}

/// Live broadcast frame emitted to active command-output subscribers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutputFrame {
    pub command_key: String,
    pub chunk: String,
    pub truncated: bool,
    pub finished: bool,
}

#[derive(Default)]
struct TailBuffer {
    bytes: Vec<u8>,
    truncated: bool,
    total_bytes: usize,
}

impl TailBuffer {
    fn append(&mut self, chunk: &str, max_bytes: usize) {
        if chunk.is_empty() {
            return;
        }
        let raw = chunk.as_bytes();
        self.total_bytes = self.total_bytes.saturating_add(raw.len());
        self.bytes.extend_from_slice(raw);

        if self.bytes.len() > max_bytes {
            self.truncated = true;
            let mut drop_n = self.bytes.len() - max_bytes;
            // Never split a multi-byte UTF-8 sequence when trimming the front.
            while drop_n < self.bytes.len() && (self.bytes[drop_n] & 0b1100_0000) == 0b1000_0000 {
                drop_n += 1;
            }
            self.bytes.drain(..drop_n);
        }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }
}

struct OutputHubState {
    max_tail_bytes: usize,
    max_live: usize,
    max_finished: usize,
    live: HashMap<String, TailBuffer>,
    live_order: VecDeque<String>,
    finished: HashMap<String, TailBuffer>,
    finished_order: VecDeque<String>,
    channels: HashMap<String, broadcast::Sender<CommandOutputFrame>>,
}

/// In-memory unpersisted live stdout/stderr tail hub for running tool commands.
///
/// Output never bloats the durable transcript log; UI subscribers read the
/// bounded 16 KiB tail while a command runs and switch to persisted final tool
/// output when it settles.
pub struct CommandOutputHub {
    state: Mutex<OutputHubState>,
}

impl Default for CommandOutputHub {
    fn default() -> Self {
        Self::new(
            COMMAND_OUTPUT_TAIL_BYTES,
            MAX_LIVE_COMMANDS,
            MAX_FINISHED_COMMANDS,
        )
    }
}

impl CommandOutputHub {
    pub fn new(max_tail_bytes: usize, max_live: usize, max_finished: usize) -> Self {
        Self {
            state: Mutex::new(OutputHubState {
                max_tail_bytes: max_tail_bytes.max(1),
                max_live: max_live.max(1),
                max_finished: max_finished.max(1),
                live: HashMap::new(),
                live_order: VecDeque::new(),
                finished: HashMap::new(),
                finished_order: VecDeque::new(),
                channels: HashMap::new(),
            }),
        }
    }

    /// Canonical key combining a session/tab key and tool call id.
    pub fn command_key(session_key: &str, call_id: &str) -> String {
        format!("{session_key}:{call_id}")
    }

    /// Append a live stdout/stderr chunk to the command's unpersisted 16 KiB tail.
    pub fn append(&self, command_key: &str, chunk: &str) -> CommandOutputSnapshot {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let max_tail = guard.max_tail_bytes;
        let max_live = guard.max_live;

        // Touch LRU order.
        if let Some(pos) = guard.live_order.iter().position(|k| k == command_key) {
            guard.live_order.remove(pos);
        }
        guard.live_order.push_back(command_key.to_string());

        let buf = guard.live.entry(command_key.to_string()).or_default();
        buf.append(chunk, max_tail);
        let snapshot = CommandOutputSnapshot {
            command_key: command_key.to_string(),
            text: buf.text(),
            truncated: buf.truncated,
            total_bytes: buf.total_bytes,
            finished: false,
        };

        // Evict oldest live command if over capacity.
        while guard.live.len() > max_live {
            if let Some(oldest) = guard.live_order.pop_front() {
                guard.live.remove(&oldest);
                guard.channels.remove(&oldest);
            } else {
                break;
            }
        }

        if let Some(tx) = guard.channels.get(command_key) {
            let _ = tx.send(CommandOutputFrame {
                command_key: command_key.to_string(),
                chunk: chunk.to_string(),
                truncated: snapshot.truncated,
                finished: false,
            });
        }
        snapshot
    }

    /// Move a live command tail into the bounded recently-finished cache.
    pub fn finish(&self, command_key: &str) -> Option<CommandOutputSnapshot> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let max_finished = guard.max_finished;
        if let Some(pos) = guard.live_order.iter().position(|k| k == command_key) {
            guard.live_order.remove(pos);
        }
        let buf = guard.live.remove(command_key)?;
        let snapshot = CommandOutputSnapshot {
            command_key: command_key.to_string(),
            text: buf.text(),
            truncated: buf.truncated,
            total_bytes: buf.total_bytes,
            finished: true,
        };

        if let Some(pos) = guard.finished_order.iter().position(|k| k == command_key) {
            guard.finished_order.remove(pos);
        }
        guard.finished_order.push_back(command_key.to_string());
        guard.finished.insert(command_key.to_string(), buf);

        while guard.finished.len() > max_finished {
            if let Some(oldest) = guard.finished_order.pop_front() {
                guard.finished.remove(&oldest);
            } else {
                break;
            }
        }

        if let Some(tx) = guard.channels.remove(command_key) {
            let _ = tx.send(CommandOutputFrame {
                command_key: command_key.to_string(),
                chunk: String::new(),
                truncated: snapshot.truncated,
                finished: true,
            });
        }
        Some(snapshot)
    }

    /// Read the current tail snapshot for a live or recently finished command.
    pub fn snapshot(&self, command_key: &str) -> Option<CommandOutputSnapshot> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(buf) = guard.live.get(command_key) {
            return Some(CommandOutputSnapshot {
                command_key: command_key.to_string(),
                text: buf.text(),
                truncated: buf.truncated,
                total_bytes: buf.total_bytes,
                finished: false,
            });
        }
        guard.finished.get(command_key).map(|buf| CommandOutputSnapshot {
            command_key: command_key.to_string(),
            text: buf.text(),
            truncated: buf.truncated,
            total_bytes: buf.total_bytes,
            finished: true,
        })
    }

    /// Subscribe to live chunks for a command key.
    pub fn subscribe(&self, command_key: &str) -> broadcast::Receiver<CommandOutputFrame> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let tx = guard
            .channels
            .entry(command_key.to_string())
            .or_insert_with(|| broadcast::channel(64).0);
        tx.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_spool_replays_after_acked_seq_and_prunes_acknowledged_entries() {
        let spool = ProviderRelaySpool::new(16, 64 * 1024);
        let e1 = spool.push(
            StructuredEvent::TokenDelta {
                text: "Hel".into(),
                block_id: Some("b1".into()),
            },
            10,
        );
        let e2 = spool.push(
            StructuredEvent::TokenDelta {
                text: "lo".into(),
                block_id: Some("b1".into()),
            },
            20,
        );
        let e3 = spool.push(
            StructuredEvent::TokenDelta {
                text: "!".into(),
                block_id: Some("b1".into()),
            },
            30,
        );
        assert_eq!((e1.seq, e2.seq, e3.seq), (1, 2, 3));

        // Reconnect from seq=1 sees 2 and 3 with no gap.
        let r1 = spool.replay_since(1);
        assert!(!r1.gap_detected);
        assert_eq!(r1.events.len(), 2);
        assert_eq!(r1.events[0].seq, 2);
        assert_eq!(r1.events[1].seq, 3);

        // Ack through seq=2 prunes 1 and 2, retaining only 3.
        let cursor = spool.ack(2);
        assert_eq!(cursor.acked_seq, 2);
        assert_eq!(cursor.head_seq, 3);
        assert_eq!(cursor.retained_events, 1);

        let unacked = spool.replay_unacked();
        assert!(!unacked.gap_detected);
        assert_eq!(unacked.events.len(), 1);
        assert_eq!(unacked.events[0].seq, 3);

        // A stale client asking from seq=0 now sees gap_detected = true.
        let stale = spool.replay_since(0);
        assert!(stale.gap_detected);
        assert_eq!(stale.oldest_available_seq, Some(3));
    }

    #[test]
    fn relay_spool_evicts_oldest_when_bounded_and_reports_gap() {
        let spool = ProviderRelaySpool::new(2, 64 * 1024);
        for i in 1..=5 {
            spool.push(
                StructuredEvent::Status {
                    text: format!("step {i}"),
                },
                i * 10,
            );
        }
        let replay = spool.replay_since(1);
        assert!(replay.gap_detected);
        assert_eq!(replay.oldest_available_seq, Some(4));
        assert_eq!(replay.events.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![4, 5]);
    }

    #[test]
    fn command_output_hub_enforces_16kib_utf8_safe_truncation() {
        let hub = CommandOutputHub::default();
        let key = CommandOutputHub::command_key("s1:t1", "call-1");

        // Write 20 KiB of ASCII + multi-byte UTF-8 emojis.
        let prefix = "A".repeat(8 * 1024);
        let middle = "🦀".repeat(2048); // 8 KiB (4 bytes each)
        let suffix = "Z".repeat(4 * 1024);

        hub.append(&key, &prefix);
        hub.append(&key, &middle);
        let snap = hub.append(&key, &suffix);

        assert!(snap.truncated);
        assert!(snap.text.len() <= COMMAND_OUTPUT_TAIL_BYTES);
        assert_eq!(snap.total_bytes, prefix.len() + middle.len() + suffix.len());
        assert!(snap.text.ends_with(&suffix));
        // Valid UTF-8 string preserved with zero panic or replacement chars.
        assert!(!snap.text.contains('\u{FFFD}'));

        let finished = hub.finish(&key).expect("finished snapshot");
        assert!(finished.finished);
        assert_eq!(finished.text, snap.text);
        assert!(hub.snapshot(&key).unwrap().finished);
    }

    #[test]
    fn relay_spool_handover_snapshot_preserves_cursor_and_replays_unacked_events_without_gaps() {
        let spool = ProviderRelaySpool::new(32, 64 * 1024);
        for i in 1..=5u64 {
            spool.push(
                StructuredEvent::TokenDelta {
                    text: format!("chunk-{i}"),
                    block_id: Some("b1".into()),
                },
                i * 100,
            );
        }
        let cursor = spool.ack(2);
        assert_eq!((cursor.head_seq, cursor.acked_seq, cursor.retained_events), (5, 2, 3));

        let exported = spool.export_handover();
        assert_eq!(exported.head_seq, 5);
        assert_eq!(exported.acked_seq, 2);
        assert_eq!(
            exported.unacked_events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3, 4, 5]
        );

        let wire = serde_json::to_string(&exported).unwrap();
        let decoded: SpoolHandoverSnapshot = serde_json::from_str(&wire).unwrap();
        let restored = ProviderRelaySpool::from_handover(decoded, 32, 64 * 1024);

        let replay = restored.replay_unacked();
        assert!(!replay.gap_detected);
        assert_eq!(replay.head_seq, 5);
        assert_eq!(replay.acked_seq, 2);
        assert_eq!(
            replay.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3, 4, 5]
        );

        let e6 = restored.push(
            StructuredEvent::TokenDelta {
                text: "chunk-6".into(),
                block_id: Some("b1".into()),
            },
            600,
        );
        assert_eq!(e6.seq, 6);

        let after_2 = restored.replay_since(2);
        assert!(!after_2.gap_detected);
        assert_eq!(
            after_2.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3, 4, 5, 6]
        );
    }
}
