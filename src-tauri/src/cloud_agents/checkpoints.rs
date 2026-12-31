//! Encrypted transcript checkpoints (contract §12): the newest whole events
//! of each tab, projected, gzipped, encrypted under the workspace content key
//! and uploaded, so a client can read a suspended workspace without waking it.
//!
//! `(epoch, version)` lives in `checkpoints.json`: `version` grows with every
//! upload, and a lost file starts a new epoch at the current runtime
//! generation. Uploads are coalesced while a turn streams and go at once
//! when it settles; a failed upload never blocks the agent.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::api::{CallError, Checkpoint, PutOutcome};
use super::{crypto, now_ms, CheckpointEvent, CheckpointEvents, CloudAgents, Signal};

/// Projection JSON budget before compression.
pub const PROJECTION_BUDGET: usize = 1024 * 1024;
const COALESCE: Duration = Duration::from_secs(5);
const RETRY: Duration = Duration::from_secs(15);
const FINAL_RETRY: Duration = Duration::from_secs(1);

#[derive(Default, Clone, Serialize, Deserialize)]
struct Cursors {
    epoch: u64,
    versions: BTreeMap<String, u64>,
}

struct Dirty {
    urgent: bool,
    not_before: Option<Instant>,
}

pub struct Checkpoints {
    path: PathBuf,
    cursors: Mutex<Cursors>,
    dirty: Mutex<HashMap<String, Dirty>>,
    last_upload: Mutex<HashMap<String, Instant>>,
    /// Removed tabs: whether their checkpoints are deleted yet, and when to
    /// try again. A removed tab never uploads again.
    removed: Mutex<HashMap<String, (bool, Option<Instant>)>>,
    signal: Signal,
}

impl Checkpoints {
    pub fn open(dir: &Path, generation: u64) -> Result<Self> {
        let path = dir.join("checkpoints.json");
        let cursors = match std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice::<Cursors>(&bytes).ok()) {
            Some(cursors) => cursors,
            // Lost: a new epoch larger than any used before (§12).
            None => Cursors { epoch: generation, versions: BTreeMap::new() },
        };
        Ok(Self {
            path,
            cursors: Mutex::new(cursors),
            dirty: Mutex::new(HashMap::new()),
            last_upload: Mutex::new(HashMap::new()),
            removed: Mutex::new(HashMap::new()),
            signal: Signal::default(),
        })
    }

    /// The tab changed. `urgent` uploads now; otherwise at most once per
    /// coalescing window.
    pub fn mark(&self, tab_id: &str, urgent: bool) {
        // A removed tab's late events (its process exiting) upload nothing.
        if self.removed.lock().unwrap().contains_key(tab_id) {
            return;
        }
        let mut dirty = self.dirty.lock().unwrap();
        let entry = dirty.entry(tab_id.to_string()).or_insert(Dirty { urgent: false, not_before: None });
        entry.urgent |= urgent;
        drop(dirty);
        self.signal.raise();
    }

    /// The tab was removed: drop its checkpoints on the server.
    pub fn remove(&self, tab_id: &str) {
        self.removed.lock().unwrap().insert(tab_id.to_string(), (false, None));
        self.dirty.lock().unwrap().remove(tab_id);
        self.signal.raise();
    }

    /// Tabs due for an upload now.
    fn due(&self, now: Instant) -> Vec<String> {
        let last = self.last_upload.lock().unwrap();
        let mut dirty = self.dirty.lock().unwrap();
        let due: Vec<String> = dirty
            .iter()
            .filter(|(tab, entry)| {
                entry.not_before.is_none_or(|at| now >= at)
                    && (entry.urgent || last.get(*tab).is_none_or(|at| now.duration_since(*at) >= COALESCE))
            })
            .map(|(tab, _)| tab.clone())
            .collect();
        for tab in &due {
            dirty.remove(tab);
        }
        due
    }

    /// The next cursor for a tab, persisted before it is used so a version
    /// is never reused.
    fn next_cursor(&self, tab_id: &str) -> Result<(u64, u64)> {
        let mut cursors = self.cursors.lock().unwrap();
        let mut next = cursors.clone();
        let version = next.versions.get(tab_id).copied().unwrap_or(0) + 1;
        next.versions.insert(tab_id.to_string(), version);
        crate::cloud_bootstrap::write_durable(&self.path, &serde_json::to_vec(&next)?)?;
        *cursors = next;
        Ok((cursors.epoch, version))
    }

    /// The server holds a newer cursor than ours: move to a new epoch.
    fn next_epoch(&self, at_least: u64) -> Result<()> {
        let mut cursors = self.cursors.lock().unwrap();
        let next = Cursors { epoch: (cursors.epoch + 1).max(at_least), versions: BTreeMap::new() };
        crate::cloud_bootstrap::write_durable(&self.path, &serde_json::to_vec(&next)?)?;
        *cursors = next;
        Ok(())
    }
}

/// The tab's projection (schema 1): its settings and state, and the newest
/// whole committed events within `budget` bytes of JSON.
pub fn projection(agents: &CloudAgents, tab_id: &str, budget: usize) -> Result<Value> {
    let tab = agents.tab(tab_id).ok_or_else(|| anyhow!("no such tab"))?;
    let events = agents.ops.events_for_checkpoint(&tab.session_id, tab_id, budget)?;
    let session = agents.ops.session(&tab.session_id);
    let bytes = serialize_projection_bytes(&tab, session.as_ref(), &events, budget)?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Select the newest suffix of `events` whose serialized JSON bytes plus comma
/// separators fit within `budget`, returning `(slice, truncated, bytes)`.
fn slice_for_budget(events: &CheckpointEvents, budget: usize) -> (&[CheckpointEvent], bool, usize) {
    let mut size = 0usize;
    let mut start = events.events.len();
    for event in events.events.iter().rev() {
        let len = event.json.len() + 1;
        if size + len > budget {
            break;
        }
        size += len;
        start -= 1;
    }
    let truncated = events.truncated_before || start > 0;
    (&events.events[start..], truncated, size)
}

/// `session` (title and branch) is additive within schema 1: a reader that
/// does not know it ignores it.
///
/// Serializes directly into JSON bytes using the pre-serialized event JSON so
/// checkpoint uploads never deep-clone or re-serialize every event `Value`.
fn serialize_projection_bytes(
    tab: &super::AgentTabInfo,
    session: Option<&super::SessionSummary>,
    events: &CheckpointEvents,
    budget: usize,
) -> Result<Vec<u8>> {
    let (kept, truncated, kept_bytes) = slice_for_budget(events, budget);
    let mut projection = json!({
        "v": 1,
        "sessionId": tab.session_id,
        "tabId": tab.tab_id,
        "title": tab.title,
        "harness": tab.harness,
        "model": tab.model,
        "effort": tab.effort,
        "permissionMode": tab.permission_mode,
        "status": tab.status,
        "process": tab.process,
        "pendingPermissions": tab.pending_permissions,
        "followUps": tab.follow_ups,
        "lastSeq": tab.last_seq,
        "events": Value::Null,
        "truncated": truncated,
        "updatedAt": now_ms(),
        "created": tab.created,
        "lastMessageAt": tab.last_message_at,
        "hasMessages": tab.has_messages,
        "sessionCreated": tab.session_created,
        "sessionLastMessageAt": tab.session_last_message_at,
        "sessionHasMessages": tab.session_has_messages,
    });
    if let Some(session) = session {
        projection["session"] = json!({ "title": session.title, "branch": session.branch });
    }
    // Asked for and not in force yet (#404, #417); absent when nothing is waiting.
    if let Some(model) = &tab.requested_model {
        projection["requestedModel"] = json!(model);
    }
    if let Some(effort) = &tab.requested_effort {
        projection["requestedEffort"] = json!(effort);
    }
    if let Some(mode) = &tab.requested_permission_mode {
        projection["requestedPermissionMode"] = json!(mode);
    }
    if let Some(fast_mode) = tab.fast_mode {
        projection["fastMode"] = json!(fast_mode);
    }
    if let Some(requested_fast_mode) = tab.requested_fast_mode {
        projection["requestedFastMode"] = json!(requested_fast_mode);
    }
    if let Some(notice) = &tab.fast_mode_notice {
        projection["fastModeNotice"] = json!(notice);
    }
    if tab.follow_ups_paused {
        projection["followUpsPaused"] = json!(true);
    }
    // A reset rewrote the history these events are of (#1326): a reader whose
    // copy is of another drops it before taking these. Absent before the first.
    if let Some(history) = &tab.history {
        projection["history"] = json!(history);
    }
    if let Some(reset) = &tab.reset {
        projection["reset"] = json!(reset);
    }
    let map = projection.as_object().expect("projection root is an object");
    let mut out = Vec::with_capacity(kept_bytes + 1024);
    out.push(b'{');
    let mut first = true;
    for (key, value) in map {
        if !first {
            out.push(b',');
        }
        first = false;
        serde_json::to_writer(&mut out, key)?;
        out.push(b':');
        if key == "events" {
            out.push(b'[');
            for (idx, event) in kept.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                out.extend_from_slice(event.json.as_bytes());
            }
            out.push(b']');
        } else {
            serde_json::to_writer(&mut out, value)?;
        }
    }
    out.push(b'}');
    Ok(out)
}

/// Build, seal and upload one tab's checkpoint.
pub fn upload(agents: &CloudAgents, tab_id: &str) -> Result<(), CallError> {
    let transient = |error: anyhow::Error| CallError::Transient(error);
    let (Some(api), Some(identity)) = (agents.api.as_ref(), agents.identity.as_ref()) else { return Ok(()) };
    if !super::api::valid_tab_id(tab_id) {
        return Ok(());
    }
    let (key_id, key) = agents.keys.current().ok_or_else(|| transient(anyhow!("no workspace content key")))?;
    // Removed meanwhile: nothing to upload.
    let Some(tab) = agents.tab(tab_id) else { return Ok(()) };
    let events = agents.ops.events_for_checkpoint(&tab.session_id, tab_id, PROJECTION_BUDGET).map_err(transient)?;
    let session = agents.ops.session(&tab.session_id);
    // Halve the event budget until the compressed ciphertext fits.
    let mut budget = PROJECTION_BUDGET;
    let packed = loop {
        let bytes = serialize_projection_bytes(&tab, session.as_ref(), &events, budget).map_err(transient)?;
        let packed = crypto::gzip(&bytes).map_err(transient)?;
        if packed.len() + 16 <= crypto::MAX_CHECKPOINT_CIPHERTEXT || budget < 4096 {
            break packed;
        }
        budget /= 2;
    };
    for attempt in 0..2 {
        let (epoch, version) = agents.checkpoints.next_cursor(tab_id).map_err(transient)?;
        let aad = crypto::checkpoint_aad(&identity.organization_id, &identity.workspace_id, tab_id, epoch, version, crypto::CHECKPOINT_SCHEMA, &key_id);
        let iv = crypto::random_bytes::<{ crypto::IV_LEN }>();
        let ciphertext = crypto::seal_raw(&key, &iv, &packed, &aad).map_err(transient)?;
        let checkpoint = Checkpoint {
            epoch,
            version,
            schema_version: crypto::CHECKPOINT_SCHEMA,
            key_id: key_id.clone(),
            iv: crypto::b64(&iv),
            sha256: crypto::sha256_hex(&ciphertext),
            ciphertext: crypto::b64(&ciphertext),
        };
        match api.put_checkpoint(tab_id, &checkpoint)? {
            PutOutcome::Stored => return Ok(()),
            PutOutcome::Stale | PutOutcome::Conflict if attempt == 0 => {
                agents.checkpoints.next_epoch(agents.generation()).map_err(transient)?;
            }
            PutOutcome::TabLimit => {
                log::warn!("checkpoint {tab_id}: the workspace already has checkpoints for 64 tabs");
                return Ok(());
            }
            other => return Err(transient(anyhow!("checkpoint {tab_id}: {other:?}"))),
        }
    }
    Ok(())
}

/// An archive's final checkpoint (contract §10.3): stop taking new work,
/// then upload every tab's newest transcript, the running turn's committed
/// part included, retrying until `deadline`. True when every upload was
/// stored (or there was nothing to upload).
pub fn final_checkpoint(agents: &CloudAgents, deadline: Instant) -> bool {
    agents.quiesce();
    // A pipeline's step writes down what it did when it is done: a push or a
    // pull request cut off before that would be looked for again after the
    // stop. None begins from the poller now. Half of the time is kept for the
    // transcripts, which are what this checkpoint is for.
    let settle = Instant::now() + deadline.saturating_duration_since(Instant::now()) / 2;
    while crate::issue_pipeline::engine::under_way() > 0 && Instant::now() < settle {
        std::thread::sleep(Duration::from_millis(50));
    }
    super::ticket::flush_disk();
    let mut pending: Vec<String> = agents.ops.tab_ids();
    loop {
        pending.retain(|tab_id| {
            // Taken before the upload, as `due` does: an event marked while
            // it is on its way stays dirty for the regular flush.
            agents.checkpoints.dirty.lock().unwrap().remove(tab_id);
            match upload(agents, tab_id) {
                Ok(()) => {
                    agents.checkpoints.last_upload.lock().unwrap().insert(tab_id.clone(), Instant::now());
                    false
                }
                Err(error) => {
                    log::warn!("final checkpoint of {tab_id}: {error}");
                    true
                }
            }
        });
        let now = Instant::now();
        let out_of_time = now + FINAL_RETRY >= deadline;
        // An agent in a turn went on working meanwhile, and the stop that
        // follows waits for nothing it wrote.
        if pending.is_empty() || out_of_time { super::ticket::flush_disk(); }
        if pending.is_empty() {
            return true;
        }
        if out_of_time {
            // Left for the regular flush, should the runtime keep running.
            for tab_id in pending {
                agents.checkpoints.mark(&tab_id, false);
            }
            return false;
        }
        std::thread::sleep(FINAL_RETRY);
    }
}

pub fn run(agents: &CloudAgents) {
    loop {
        agents.checkpoints.signal.wait(Duration::from_secs(1));
        flush(agents, Instant::now());
    }
}

/// Upload every due tab and delete removed ones.
pub fn flush(agents: &CloudAgents, now: Instant) {
    let removed: Vec<String> = agents
        .checkpoints
        .removed
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, (deleted, retry))| !deleted && retry.is_none_or(|at| now >= at))
        .map(|(tab, _)| tab.clone())
        .collect();
    for tab_id in removed {
        let Some(api) = &agents.api else { break };
        let outcome = api.delete_checkpoint(&tab_id);
        let mut pending = agents.checkpoints.removed.lock().unwrap();
        match outcome {
            Ok(()) => {
                pending.insert(tab_id, (true, None));
            }
            Err(error) => {
                log::warn!("delete checkpoints of {tab_id}: {error}");
                pending.insert(tab_id, (false, Some(now + RETRY)));
            }
        }
    }
    for tab_id in agents.checkpoints.due(now) {
        match upload(agents, &tab_id) {
            Ok(()) => {
                agents.checkpoints.last_upload.lock().unwrap().insert(tab_id, now);
            }
            Err(error) => {
                log::warn!("upload checkpoint of {tab_id}: {error}");
                agents
                    .checkpoints
                    .dirty
                    .lock()
                    .unwrap()
                    .entry(tab_id)
                    .or_insert(Dirty { urgent: false, not_before: None })
                    .not_before = Some(now + RETRY);
            }
        }
    }
}
