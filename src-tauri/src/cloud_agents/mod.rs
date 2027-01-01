//! Cloud agent tabs (PRO-22): the runtime half of the command mailbox and
//! transcript checkpoints, and the crypto the desktop shares. See
//! `docs/CLOUD-AGENT-TABS.md` and terminalx-saas
//! `cloud-workspace-remote-runtime-contract.md` §11-13.
//!
//! The runtime is the only writer of a tab's transcript. Commands whose
//! replay would be harmful (send, steer, stop, permission decisions) arrive
//! only through the API mailbox and are applied once, with a durable
//! receipt; the live workspace RPC reads tabs and changes their settings.

pub mod api;
pub mod attachments;
pub mod checkpoints;
pub mod crypto;
pub mod keys;
pub mod launch;
pub mod mailbox;
pub mod receipts;
pub mod scheduled;
pub mod slash;
pub mod ticket;

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use serde_json::Value;

use crate::events::Payload;
use crate::remote::collab::{self, Access, Collaboration};
use crate::session::SessionManager;
use crate::sink::EventSink;
use crate::store::index::{self, TabStatus};

pub use receipts::FollowUp;

/// Emitted on the sink when the tab list or a tab's runtime state changed,
/// so the workspace RPC tells attached clients.
pub const TABS_CHANGED: &str = "cloud_agent_tabs_changed";
/// Emitted when the workspace content key rotated, so connected clients
/// fetch the new one (`keys.changed`).
pub const KEYS_CHANGED: &str = "cloud_agent_keys_changed";

/// The workspace the mailbox and checkpoints belong to; part of every AAD.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub organization_id: String,
    pub workspace_id: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingRequest {
    pub request_id: String,
    pub tool_name: String,
    pub input: Value,
    pub options: Vec<String>,
}

/// One agent tab as `session.tabs` and checkpoints describe it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTabInfo {
    pub session_id: String,
    pub tab_id: String,
    pub title: Option<String>,
    pub harness: String,
    /// How the runtime reaches the agent: absent for its CLI in the tab's
    /// terminal; native Codex (#644) moves there when the terminal is opened.
    #[serde(skip_serializing_if = "crate::store::index::AgentTransport::is_default")]
    pub transport: crate::store::index::AgentTransport,
    pub model: String,
    pub effort: Option<String>,
    /// A model or effort asked for that the agent is not running yet
    /// (`harness::settings`); `model` and `effort` are what it is running.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_effort: Option<String>,
    /// The mode the agent is in, and one asked for that waits for a restart.
    pub permission_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_permission_mode: Option<String>,
    /// Effective Claude Fast mode state (`session/5`, PRO-216).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_mode: Option<bool>,
    /// Requested Claude Fast mode awaiting CLI confirmation (`session/5`, PRO-216).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_fast_mode: Option<bool>,
    /// Fast mode credit/availability warning notice (`session/5`, PRO-216).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_mode_notice: Option<String>,
    pub status: TabStatus,
    /// `running`, `exited` (it ran and its process is gone; the saved
    /// conversation resumes on the next send) or `not-started`.
    pub process: &'static str,
    pub pending_permissions: Vec<PendingRequest>,
    pub follow_ups: Vec<FollowUpView>,
    /// Whether this tab's held follow-up queue is paused (`follow-ups/2`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub follow_ups_paused: bool,
    /// Who is driving the tab (contract §21.5), if anyone.
    pub lease: Option<crate::remote::collab::TabLease>,
    /// Set when the tab's agent has no way to sign in (PRO-78): the
    /// organization has no usable login for it and the workspace
    /// configuration sets no key. Absent otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<crate::cloud_grants::SignInRequired>,
    /// Which login the tab's agent started with: `organization` (the
    /// organization's agent login) or `route` (the creator's own model
    /// access), PRO-200. Absent when it started with neither, or has not
    /// started.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login: Option<&'static str>,
    pub last_seq: u64,
    pub created: String,
    pub modified: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message_at: Option<String>,
    pub has_messages: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_created: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_last_message_at: Option<String>,
    pub session_has_messages: bool,
    /// Which history the tab's events are (#1326): a reset rewrites it and
    /// names a new one, and a reader drops what it kept of the old one before
    /// reading on. Absent until the tab's first reset.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<String>,
    /// What the tab's last reset did, for the notice over its chat and its one Undo.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset: Option<ResetNotice>,
}

/// The last reset of a tab (#1326), as a local tab's notice says it:
/// "Reset to turn 2 · 3 files restored", with Undo while it can be undone.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResetNotice {
    /// The turn the chat was reset to; absent after an Undo.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<u64>,
    /// How many files the reset put back, when it put any back.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files_restored: Option<u64>,
    /// The conversation before the reset is kept: `session.reset` with no `endSeq` brings it back.
    pub undoable: bool,
}

impl ResetNotice {
    /// From the fields a reset saves on its tab (`session_reset.rs`); none before the first reset.
    pub fn of(tab: &index::TabEntry) -> Option<Self> {
        tab.unknown.get("resetLogId")?;
        Some(Self {
            turn: tab.unknown.get("resetTurn").and_then(serde_json::Value::as_u64),
            files_restored: tab.unknown.get("resetFilesRestored").and_then(serde_json::Value::as_u64),
            undoable: tab.unknown.get("resetBackupId").and_then(serde_json::Value::as_str).is_some(),
        })
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FollowUpView {
    pub client_command_id: String,
    pub text: String,
    /// Who sent it; empty for one queued before sharing existed.
    pub actor_id: String,
    /// How many images it carries (#1328); absent when none.
    #[serde(skip_serializing_if = "is_zero")]
    pub images: usize,
    /// The names of its other files (#1328); absent when none.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

/// Why a permission decision could not be delivered.
#[derive(Debug)]
pub enum DecisionError {
    /// The request is not waiting (answered, lapsed, or the agent stopped).
    NotPending,
    Failed(anyhow::Error),
}

/// One serialized event ready for a checkpoint projection.
#[derive(Clone)]
pub struct CheckpointEvent {
    /// Compact JSON matching `serde_json::to_value(&event).to_string()` in byte
    /// length and value semantics.
    pub json: Arc<str>,
    /// Event sequence number when present, used to deduplicate an in-memory
    /// fallback held-queue event.
    pub seq: Option<u64>,
}

/// Newest committed events sufficient for a checkpoint projection, oldest first,
/// plus whether valid older events exist before `events[0]`.
pub struct CheckpointEvents {
    pub events: Vec<CheckpointEvent>,
    pub truncated_before: bool,
}

impl CheckpointEvents {
    pub fn from_values(events: Vec<Value>) -> Self {
        let events = events
            .into_iter()
            .map(|value| {
                let seq = value.get("seq").and_then(Value::as_u64);
                let json: Arc<str> = Arc::from(value.to_string());
                CheckpointEvent { json, seq }
            })
            .collect();
        Self { events, truncated_before: false }
    }
}

/// What the mailbox and checkpoints need from the agents. The real one is
/// [`ManagerOps`]; tests stand in for it.
pub trait AgentOps: Send + Sync {
    /// A raw current engine witness, not a launch setting or approval count.
    /// Until ManagerOps and its final writers carry this atomically, Everyone
    /// driving fails closed for that tab.
    #[allow(private_interfaces)] // Dormant v2 witness stays internal, not a public capability.
    fn collaboration_v2_witness(&self, _session_id: &str, _tab_id: &str) -> Option<collab::v2::TabWitness> {
        None
    }
    /// Agent tabs of this workspace, without follow-ups.
    fn tabs(&self) -> Vec<AgentTabInfo>;
    /// One agent tab of this workspace by id, without follow-ups.
    fn tab(&self, tab_id: &str) -> Option<AgentTabInfo> {
        self.tabs().into_iter().find(|tab| tab.tab_id == tab_id)
    }
    /// Owning session id for `tab_id`, without reading transcripts or runtime state.
    fn tab_session_id(&self, tab_id: &str) -> Option<String> {
        self.tab(tab_id).map(|tab| tab.session_id)
    }
    /// Map of `tab_id -> session_id` for every agent tab of this workspace,
    /// without reading transcripts or runtime state.
    fn tab_sessions(&self) -> HashMap<String, String> {
        self.tabs().into_iter().map(|tab| (tab.tab_id, tab.session_id)).collect()
    }
    /// Ordered list of agent tab ids in this workspace, without reading
    /// transcripts or runtime state.
    fn tab_ids(&self) -> Vec<String> {
        self.tabs().into_iter().map(|tab| tab.tab_id).collect()
    }
    fn busy(&self, session_id: &str, tab_id: &str) -> bool;
    /// [`Self::busy`] for a list, which waits for no tab.
    fn busy_now(&self, session_id: &str, tab_id: &str) -> bool {
        self.busy(session_id, tab_id)
    }
    fn send(&self, session_id: &str, tab_id: &str, text: &str) -> Result<()>;
    /// A message with images (PRO-22), handed to the agent as a local
    /// tab's are. An agent host that cannot take images says so.
    fn send_with_images(&self, session_id: &str, tab_id: &str, text: &str, images: Vec<crate::session::ImageInput>) -> Result<()> {
        if images.is_empty() {
            return self.send(session_id, tab_id, text);
        }
        anyhow::bail!("this runtime cannot send images to an agent")
    }
    /// A message with images and files already stored in the session's
    /// attachments folder (PRO-407), handed to the agent as a local tab's
    /// are (`SessionManager::send_pressed`). An agent host that cannot take
    /// files says so.
    fn send_attached(&self, session_id: &str, tab_id: &str, text: &str, images: Vec<crate::session::ImageInput>, files: Vec<crate::events::FileRef>) -> Result<()> {
        if files.is_empty() {
            return self.send_with_images(session_id, tab_id, text, images);
        }
        anyhow::bail!("this runtime cannot send files to an agent")
    }
    /// [`Self::send_attached`] for a member's command (PRO-141): the
    /// transcript records `actor_id`, the leased command's verified sender,
    /// as the message's author. `from_agent`: an agent sent it in their name
    /// (#725). An agent host with no transcript of its own sends it as any other.
    #[allow(clippy::too_many_arguments)]
    fn send_attached_by(&self, session_id: &str, tab_id: &str, text: &str, images: Vec<crate::session::ImageInput>, files: Vec<crate::events::FileRef>, actor_id: &str, from_agent: bool) -> Result<()> {
        let _ = (actor_id, from_agent);
        self.send_attached(session_id, tab_id, text, images, files)
    }
    fn stop(&self, session_id: &str, tab_id: &str) -> Result<()>;
    /// Escape for the tab's running turn (#427): the turn is interrupted, the
    /// agent's process stays, and nothing queued is dropped. False when the
    /// tab has nothing running to interrupt, as for an agent host with no
    /// turns at all.
    fn interrupt(&self, _session_id: &str, _tab_id: &str) -> Result<bool> {
        Ok(false)
    }
    fn respond(&self, session_id: &str, tab_id: &str, request_id: &str, option_id: &str) -> Result<(), DecisionError>;
    /// [`Self::respond`] with the words typed with a denial: on a plan they are the changes asked for.
    /// An agent host that cannot pass them on answers without them.
    fn respond_with_message(&self, session_id: &str, tab_id: &str, request_id: &str, option_id: &str, message: Option<&str>) -> Result<(), DecisionError> {
        let _ = message;
        self.respond(session_id, tab_id, request_id, option_id)
    }
    fn answer(&self, session_id: &str, tab_id: &str, request_id: &str, answers: HashMap<String, String>) -> Result<(), DecisionError>;
    fn configure(&self, session_id: &str, tab_id: &str, settings: &Settings) -> Result<()>;
    fn note(&self, session_id: &str, tab_id: &str, text: &str);
    /// Committed events, oldest first (checkpoint projection).
    fn events(&self, session_id: &str, tab_id: &str) -> Result<Vec<Value>>;
    /// Newest committed events sufficient for a checkpoint projection of at
    /// most `budget` bytes of JSON, oldest first.
    fn events_for_checkpoint(&self, session_id: &str, tab_id: &str, _budget: usize) -> Result<CheckpointEvents> {
        Ok(CheckpointEvents::from_values(self.events(session_id, tab_id)?))
    }
    /// The session a tab belongs to, for the checkpoint projection.
    fn session(&self, _session_id: &str) -> Option<SessionSummary> {
        None
    }
    /// Where the session's agents run: what "inside the project" means for
    /// a file a message mentions.
    fn cwd(&self, _session_id: &str) -> Option<PathBuf> {
        None
    }
}

/// What a checkpoint says about a tab's session. It travels only inside the
/// encrypted projection.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SessionSummary {
    pub title: String,
    pub branch: Option<String>,
}

/// Why `keys.get` handed nothing out.
#[derive(Debug)]
pub enum HandoutRefusal<E> {
    /// The person may not have the key (now).
    Forbidden(E),
    /// Their handout could not be recorded durably.
    HolderNotRecorded,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Settings {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<String>,
}

impl Settings {
    pub fn from_json(value: &Value) -> Result<Self> {
        let text = |name: &str| -> Result<Option<String>> {
            match value.get(name) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(text)) if text.len() <= 200 => Ok(Some(text.clone())),
                Some(_) => Err(anyhow!("{name} must be a short string")),
            }
        };
        // A blank mode says nothing, like an absent one: the tab keeps its own.
        let mode = index::requested_mode(text("mode")?);
        let settings = Self { model: text("model")?, effort: text("effort")?, mode };
        if let Some(mode) = settings.mode.as_deref() {
            if !matches!(mode, "plan" | "manual" | "auto" | "acceptEdits" | "bypassPermissions" | "default") {
                return Err(anyhow!("unknown permission mode {mode}"));
            }
        }
        Ok(settings)
    }

    pub fn is_empty(&self) -> bool {
        self.model.is_none() && self.effort.is_none() && self.mode.is_none()
    }
}

/// [`AgentOps`] over the runtime's [`SessionManager`], limited to the
/// sessions of one project root, or with no root to those of every project
/// the machine knows (`machine/1`, PRO-340).
pub struct ManagerOps {
    pub manager: SessionManager,
    pub root: Option<String>,
}

const LAST_SEQ_TAIL_BYTES: u64 = 64 * 1024;
const LAST_SEQ_CACHE_MAX_ENTRIES: usize = 4096;
const CHECKPOINT_CACHE_MAX_ENTRIES: usize = 256;
const TAIL_ANCHOR_BYTES: usize = 64;

#[derive(Clone, Copy)]
struct LastSeqEntry {
    stamp: crate::store::FileStamp,
    #[cfg(unix)]
    ino: u64,
    last_seq: u64,
    ends_with_newline: bool,
    last_used: u64,
}

#[derive(Default)]
struct LastSeqCache {
    entries: HashMap<PathBuf, LastSeqEntry>,
    tick: u64,
}

impl LastSeqCache {
    fn touch(&mut self, path: &Path, stamp: crate::store::FileStamp) -> Option<u64> {
        let entry = self.entries.get_mut(path)?;
        if entry.stamp != stamp {
            return None;
        }
        self.tick = self.tick.wrapping_add(1);
        entry.last_used = self.tick;
        Some(entry.last_seq)
    }

    fn insert(&mut self, path: PathBuf, mut entry: LastSeqEntry) {
        if !self.entries.contains_key(&path) && self.entries.len() >= LAST_SEQ_CACHE_MAX_ENTRIES {
            if let Some(oldest) = self.entries.iter().min_by_key(|(_, e)| e.last_used).map(|(k, _)| k.clone()) {
                self.entries.remove(&oldest);
            }
        }
        self.tick = self.tick.wrapping_add(1);
        entry.last_used = self.tick;
        self.entries.insert(path, entry);
    }
}

static LAST_SEQ_CACHE: OnceLock<Mutex<LastSeqCache>> = OnceLock::new();

fn last_seq_cache() -> &'static Mutex<LastSeqCache> {
    LAST_SEQ_CACHE.get_or_init(Default::default)
}

#[derive(serde::Deserialize)]
struct SeqOnly {
    seq: Option<u64>,
}

fn parse_seq_from_line(line: &str) -> Option<u64> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    serde_json::from_str::<SeqOnly>(trimmed).ok().and_then(|v| v.seq)
}

fn scan_last_seq_bytes(bytes: &[u8]) -> Option<u64> {
    let text = String::from_utf8_lossy(bytes);
    for line in text.lines().rev() {
        if let Some(seq) = parse_seq_from_line(line) {
            return Some(seq);
        }
    }
    None
}

/// Read a tab log's last `seq`, reusing an in-memory `(path, FileStamp)` cache
/// so unchanged logs incur zero disk reads and appended logs read only their
/// newly appended tail bytes.
fn cached_last_seq(path: &Path) -> u64 {
    // The newest are not in the file, which does not change when more of them come.
    if crate::store::unsaved::waiting(path).is_some() {
        return crate::store::last_seq(path).unwrap_or(0);
    }
    let stamp = match crate::store::file_stamp(path) {
        Ok(Some(stamp)) => stamp,
        Ok(None) => {
            last_seq_cache().lock().unwrap_or_else(|e| e.into_inner()).entries.remove(path);
            return 0;
        }
        Err(_) => return 0,
    };
    if stamp.len() == 0 {
        last_seq_cache().lock().unwrap_or_else(|e| e.into_inner()).entries.remove(path);
        return 0;
    }
    let prev = {
        let mut cache = last_seq_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(seq) = cache.touch(path, stamp) {
            return seq;
        }
        cache.entries.get(path).copied()
    };

    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            last_seq_cache().lock().unwrap_or_else(|e| e.into_inner()).entries.remove(path);
            return 0;
        }
        Err(_) => return 0,
    };
    let Ok(meta) = file.metadata() else { return 0 };
    let len = meta.len();
    if len == 0 {
        last_seq_cache().lock().unwrap_or_else(|e| e.into_inner()).entries.remove(path);
        return 0;
    }
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };

    let mut resolved: Option<(u64, bool)> = None;
    if let Some(prev) = prev {
        #[cfg(unix)]
        let same_file = ino == prev.ino;
        #[cfg(not(unix))]
        let same_file = true;
        let prev_len = prev.stamp.len();
        if same_file && prev.ends_with_newline && len > prev_len && len - prev_len <= LAST_SEQ_TAIL_BYTES {
            let start = prev_len.saturating_sub(1);
            if file.seek(SeekFrom::Start(start)).is_ok() {
                let mut buf = Vec::with_capacity((len - start) as usize);
                if file.read_to_end(&mut buf).is_ok() && (prev_len == 0 || buf.first() == Some(&b'\n')) {
                    let appended = if prev_len > 0 { &buf[1..] } else { &buf[..] };
                    if let Some(seq) = scan_last_seq_bytes(appended) {
                        resolved = Some((seq, appended.last() == Some(&b'\n')));
                    }
                }
            }
        }
    }

    let (last_seq, ends_with_newline) = match resolved {
        Some(hit) => hit,
        None => {
            let window = len.min(LAST_SEQ_TAIL_BYTES);
            if file.seek(SeekFrom::Start(len - window)).is_err() {
                return 0;
            }
            let mut buf = Vec::with_capacity(window as usize);
            if file.read_to_end(&mut buf).is_err() {
                return 0;
            }
            let ends_with_newline = buf.last() == Some(&b'\n');
            let seq = scan_last_seq_bytes(&buf).unwrap_or(0);
            (seq, ends_with_newline)
        }
    };

    // Only cache if the file did not change while we read it so a concurrent
    // append can never pin a stale `last_seq` under a newer stamp.
    if crate::store::file_stamp(path).ok().flatten() == Some(stamp) {
        last_seq_cache().lock().unwrap_or_else(|e| e.into_inner()).insert(
            path.to_path_buf(),
            LastSeqEntry {
                stamp,
                #[cfg(unix)]
                ino,
                last_seq,
                ends_with_newline,
                last_used: 0,
            },
        );
    }
    last_seq
}

struct CachedCheckpointLog {
    stamp: crate::store::FileStamp,
    #[cfg(unix)]
    ino: u64,
    offset: u64,
    /// Last up to `TAIL_ANCHOR_BYTES` bytes ending at `offset`, verified on
    /// incremental reads so an in-place rewrite with the same inode is caught.
    anchor: Vec<u8>,
    ends_with_newline: bool,
    events: VecDeque<CheckpointEvent>,
    total_bytes: usize,
    budget: usize,
    truncated_before: bool,
    /// Unresolved permission/question asks `(seq, request_id)` inside `events`.
    open_asks: Vec<(u64, String)>,
    unsaved_held: Option<CheckpointEvent>,
    last_used: u64,
}

#[derive(Default)]
struct CheckpointLogCache {
    entries: HashMap<PathBuf, CachedCheckpointLog>,
    tick: u64,
}

impl CheckpointLogCache {
    fn insert(&mut self, path: PathBuf, mut entry: CachedCheckpointLog) {
        if !self.entries.contains_key(&path) && self.entries.len() >= CHECKPOINT_CACHE_MAX_ENTRIES {
            if let Some(oldest) = self.entries.iter().min_by_key(|(_, e)| e.last_used).map(|(k, _)| k.clone()) {
                self.entries.remove(&oldest);
            }
        }
        self.tick = self.tick.wrapping_add(1);
        entry.last_used = self.tick;
        self.entries.insert(path, entry);
    }
}

static CHECKPOINT_LOG_CACHE: OnceLock<Mutex<CheckpointLogCache>> = OnceLock::new();

fn checkpoint_log_cache() -> &'static Mutex<CheckpointLogCache> {
    CHECKPOINT_LOG_CACHE.get_or_init(Default::default)
}

fn update_open_asks(open_asks: &mut Vec<(u64, String)>, event: &crate::events::AgentEvent) {
    match &event.payload {
        Payload::PermissionRequested { request_id, .. } | Payload::QuestionsAsked { request_id, .. } => {
            open_asks.push((event.seq, request_id.clone()));
        }
        Payload::PermissionDecided { request_id, .. } => {
            open_asks.retain(|(_, id)| id != request_id);
        }
        _ => {}
    }
}

fn encode_checkpoint_event(mut event: crate::events::AgentEvent) -> Option<CheckpointEvent> {
    crate::recovery::sanitize(&mut event.payload);
    let seq = Some(event.seq);
    let json = serde_json::to_string(&event).ok()?;
    Some(CheckpointEvent { json: Arc::from(json), seq })
}

fn materialize_checkpoint_events(cached: &CachedCheckpointLog) -> CheckpointEvents {
    let mut events: Vec<CheckpointEvent> = Vec::with_capacity(cached.events.len() + usize::from(cached.unsaved_held.is_some()));
    events.extend(cached.events.iter().cloned());
    if let Some(held) = &cached.unsaved_held {
        if held.seq.is_none_or(|seq| !events.iter().any(|ev| ev.seq == Some(seq))) {
            events.push(held.clone());
        }
    }
    CheckpointEvents { events, truncated_before: cached.truncated_before }
}

fn read_tail_anchor(path: &Path) -> Result<(u64, u64, Vec<u8>, bool)> {
    let mut file = std::fs::File::open(path)?;
    let meta = file.metadata()?;
    let len = meta.len();
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };
    #[cfg(not(unix))]
    let ino = 0u64;
    let take = (len as usize).min(TAIL_ANCHOR_BYTES);
    let mut anchor = vec![0u8; take];
    if take > 0 {
        file.seek(SeekFrom::Start(len - take as u64))?;
        file.read_exact(&mut anchor)?;
    }
    let ends_with_newline = anchor.last() == Some(&b'\n');
    Ok((len, ino, anchor, ends_with_newline))
}

fn read_checkpoint_tail_cold(
    path: &Path,
    stamp: crate::store::FileStamp,
    cache_budget: usize,
    unsaved_held: Option<CheckpointEvent>,
) -> Result<CachedCheckpointLog> {
    let (len, ino, anchor, ends_with_newline) = read_tail_anchor(path)?;
    let mut lines = crate::summaries::TailLines::open_unbounded(path)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("log");
    let mut kept_rev: Vec<(crate::events::AgentEvent, CheckpointEvent)> = Vec::new();
    let mut total_bytes = 0usize;
    let mut truncated_before = false;
    while let Some(line) = lines.next_line()? {
        if line.trim().is_empty() {
            continue;
        }
        let mut event = match serde_json::from_str::<crate::events::AgentEvent>(&line) {
            Ok(event) => event,
            Err(error) => {
                log::warn!("skipping unreadable log line in {name}: {error}");
                continue;
            }
        };
        crate::recovery::sanitize(&mut event.payload);
        let Ok(json) = serde_json::to_string(&event) else { continue };
        let item_len = json.len() + 1;
        if total_bytes + item_len > cache_budget {
            truncated_before = true;
            break;
        }
        total_bytes += item_len;
        let encoded = CheckpointEvent { json: Arc::from(json), seq: Some(event.seq) };
        kept_rev.push((event, encoded));
    }
    let mut events = VecDeque::with_capacity(kept_rev.len());
    let mut open_asks = Vec::new();
    for (event, encoded) in kept_rev.into_iter().rev() {
        update_open_asks(&mut open_asks, &event);
        events.push_back(encoded);
    }
    #[cfg(not(unix))]
    let _ = ino;
    Ok(CachedCheckpointLog {
        stamp,
        #[cfg(unix)]
        ino,
        offset: len,
        anchor,
        ends_with_newline,
        events,
        total_bytes,
        budget: cache_budget,
        truncated_before,
        open_asks,
        unsaved_held,
        last_used: 0,
    })
}

fn try_incremental_checkpoint_update(
    path: &Path,
    stamp: crate::store::FileStamp,
    cached: &mut CachedCheckpointLog,
) -> Result<bool> {
    if !cached.ends_with_newline || stamp.len() <= cached.offset {
        return Ok(false);
    }
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    let meta = file.metadata()?;
    let new_len = meta.len();
    if new_len <= cached.offset {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.ino() != cached.ino {
            return Ok(false);
        }
    }
    let anchor_len = cached.anchor.len();
    let anchor_start = cached.offset.saturating_sub(anchor_len as u64);
    if cached.offset - anchor_start != anchor_len as u64 {
        return Ok(false);
    }
    file.seek(SeekFrom::Start(anchor_start))?;
    let mut buf = Vec::with_capacity((new_len - anchor_start) as usize);
    file.read_to_end(&mut buf)?;
    if buf.len() < anchor_len || buf[..anchor_len] != cached.anchor[..] {
        return Ok(false);
    }
    let appended = &buf[anchor_len..];
    let text = String::from_utf8_lossy(appended);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("log");
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let mut event = match serde_json::from_str::<crate::events::AgentEvent>(line) {
            Ok(event) => event,
            Err(error) => {
                log::warn!("skipping unreadable log line in {name}: {error}");
                continue;
            }
        };
        crate::recovery::sanitize(&mut event.payload);
        update_open_asks(&mut cached.open_asks, &event);
        if cached.unsaved_held.as_ref().and_then(|ev| ev.seq).is_some_and(|held_seq| event.seq >= held_seq) {
            cached.unsaved_held = None;
        }
        let Ok(json) = serde_json::to_string(&event) else { continue };
        let item_len = json.len() + 1;
        cached.total_bytes += item_len;
        cached.events.push_back(CheckpointEvent { json: Arc::from(json), seq: Some(event.seq) });
        while cached.total_bytes > cached.budget {
            let Some(dropped) = cached.events.pop_front() else { break };
            cached.total_bytes = cached.total_bytes.saturating_sub(dropped.json.len() + 1);
            cached.truncated_before = true;
            if let Some(dropped_seq) = dropped.seq {
                cached.open_asks.retain(|(seq, _)| *seq != dropped_seq);
            }
        }
    }
    let new_anchor_start = buf.len().saturating_sub(TAIL_ANCHOR_BYTES);
    cached.anchor = buf[new_anchor_start..].to_vec();
    cached.ends_with_newline = appended.last() == Some(&b'\n');
    cached.offset = anchor_start + buf.len() as u64;
    cached.stamp = stamp;
    Ok(true)
}

impl ManagerOps {
    fn owns(&self, project_path: &str, machine: Option<&std::collections::HashMap<String, String>>) -> bool {
        match (&self.root, machine) {
            (Some(root), _) => crate::remote::session_target::owns_project(Path::new(root), project_path),
            (None, Some(projects)) => projects.contains_key(project_path),
            (None, None) => crate::remote::machine::ids_by_path().contains_key(project_path),
        }
    }

    fn entries(&self) -> Vec<index::SessionEntry> {
        let machine = self.root.is_none().then(crate::remote::machine::ids_by_path);
        index::matching(|entry| self.owns(&entry.project_path, machine.as_ref())).unwrap_or_default()
    }

    fn find_session_id_for_tab(&self, tab_id: &str) -> Option<String> {
        let machine = self.root.is_none().then(crate::remote::machine::ids_by_path);
        index::with_cached_sessions(|_, _, _, sessions| {
            Ok(sessions
                .iter()
                .find(|entry| {
                    self.owns(&entry.project_path, machine.as_ref())
                        && entry.tabs.iter().any(|tab| tab.id == tab_id)
                })
                .map(|entry| entry.id.clone()))
        })
        .ok()
        .flatten()
    }

    fn build_tab_info(
        &self,
        entry: &index::SessionEntry,
        tab: &index::TabEntry,
        first_in_session: bool,
        pending: &[crate::session::PendingPermission],
        root: Option<&Path>,
    ) -> AgentTabInfo {
        let running = self.manager.is_running_now(&entry.id, &tab.id);
        let (sign_in, login) = self.manager.sign_in_now(&entry.id, tab);
        let last_seq = root
            .and_then(|root| crate::store::log_path_for_tab(root, &entry.id, tab).ok())
            .map(|path| cached_last_seq(&path))
            .unwrap_or(0);
        AgentTabInfo {
            session_id: entry.id.clone(),
            tab_id: tab.id.clone(),
            title: tab_title(first_in_session, tab.title.as_deref(), &entry.title),
            harness: tab.harness.clone(),
            transport: tab.transport,
            model: tab.model.clone(),
            effort: tab.effort.clone(),
            requested_model: tab.requested_model.clone(),
            requested_effort: tab.requested_effort.clone(),
            permission_mode: tab.permission_mode.clone(),
            requested_permission_mode: tab.requested_permission_mode.clone(),
            fast_mode: tab.fast_mode(),
            requested_fast_mode: tab.requested_fast_mode(),
            fast_mode_notice: tab.fast_mode_notice(),
            status: tab.status,
            process: if running {
                "running"
            } else if tab.provider_session_id.is_some() || last_seq > 0 {
                "exited"
            } else {
                "not-started"
            },
            pending_permissions: pending
                .iter()
                .filter(|request| request.session_id == entry.id && request.tab_id == tab.id)
                .map(|request| PendingRequest {
                    request_id: request.request_id.clone(),
                    tool_name: request.tool_name.clone(),
                    input: request.input.clone(),
                    options: request.options.clone(),
                })
                .collect(),
            follow_ups: Vec::new(),
            follow_ups_paused: false,
            lease: None,
            sign_in,
            login,
            last_seq,
            created: tab.created.clone(),
            modified: tab.modified.clone(),
            last_message_at: tab.unknown.get("lastMessageAt").and_then(|value| value.as_str()).map(str::to_owned),
            has_messages: tab.unknown.get("hasMessages").and_then(|value| value.as_bool()).unwrap_or(false),
            session_created: Some(entry.created.clone()),
            session_last_message_at: entry.unknown.get("lastMessageAt").and_then(|value| value.as_str()).map(str::to_owned),
            session_has_messages: entry.unknown.get("hasMessages").and_then(|value| value.as_bool()).unwrap_or(false),
            history: tab.unknown.get("resetLogId").and_then(|value| value.as_str()).map(str::to_owned),
            reset: ResetNotice::of(tab),
        }
    }

    fn has_lapsed_open_ask(&self, session_id: &str, tab_id: &str, open_asks: &[(u64, String)]) -> bool {
        if open_asks.is_empty() {
            return false;
        }
        let pending = self.manager.pending_permissions_now();
        open_asks.iter().any(|(_, request_id)| {
            !pending
                .iter()
                .any(|p| p.session_id == session_id && p.tab_id == tab_id && p.request_id == *request_id)
        })
    }
}

/// What a tab is called before it has a title of its own. A session's first
/// tab goes by the session's title (it is the conversation the session was
/// started with). A tab added later has none until its first message names
/// it, so it reads as its agent and never as a second copy of the first tab.
fn tab_title(first_in_session: bool, own: Option<&str>, session_title: &str) -> Option<String> {
    match own {
        Some(own) => Some(own.to_string()),
        None if first_in_session && !session_title.is_empty() => Some(session_title.to_string()),
        None => None,
    }
}

impl AgentOps for ManagerOps {
    #[allow(private_interfaces)] // Implements the internal witness of the public adapter trait.
    fn collaboration_v2_witness(&self, session: &str, tab: &str) -> Option<collab::v2::TabWitness> {
        self.manager.collaboration_v2_witness(session, tab)
    }

    fn tabs(&self) -> Vec<AgentTabInfo> {
        // Never waits for a tab: a launch holds its lock for seconds, and this
        // answers in order on a connection that carries everything else too.
        let pending = self.manager.pending_permissions_now();
        let root = crate::store::root().ok();
        let mut out = Vec::new();
        for entry in self.entries() {
            for (idx, tab) in entry.tabs.iter().enumerate() {
                out.push(self.build_tab_info(&entry, tab, idx == 0, &pending, root.as_deref()));
            }
        }
        out
    }

    fn tab(&self, tab_id: &str) -> Option<AgentTabInfo> {
        let session_id = self.find_session_id_for_tab(tab_id)?;
        let entry = index::get(&session_id).ok()?;
        if !self.owns(&entry.project_path, None) {
            return None;
        }
        let (idx, tab) = entry.tabs.iter().enumerate().find(|(_, tab)| tab.id == tab_id)?;
        let pending = self.manager.pending_permissions_now();
        let root = crate::store::root().ok();
        Some(self.build_tab_info(&entry, tab, idx == 0, &pending, root.as_deref()))
    }

    fn tab_session_id(&self, tab_id: &str) -> Option<String> {
        self.find_session_id_for_tab(tab_id)
    }

    fn tab_sessions(&self) -> HashMap<String, String> {
        let machine = self.root.is_none().then(crate::remote::machine::ids_by_path);
        index::with_cached_sessions(|_, _, _, sessions| {
            let mut map = HashMap::new();
            for entry in sessions {
                if self.owns(&entry.project_path, machine.as_ref()) {
                    for tab in &entry.tabs {
                        map.insert(tab.id.clone(), entry.id.clone());
                    }
                }
            }
            Ok(map)
        })
        .unwrap_or_default()
    }

    fn tab_ids(&self) -> Vec<String> {
        let machine = self.root.is_none().then(crate::remote::machine::ids_by_path);
        index::with_cached_sessions(|_, _, _, sessions| {
            let mut ids = Vec::new();
            for entry in sessions {
                if self.owns(&entry.project_path, machine.as_ref()) {
                    for tab in &entry.tabs {
                        ids.push(tab.id.clone());
                    }
                }
            }
            Ok(ids)
        })
        .unwrap_or_default()
    }

    fn session(&self, session_id: &str) -> Option<SessionSummary> {
        let entry = index::get(session_id).ok().filter(|entry| self.owns(&entry.project_path, None))?;
        Some(SessionSummary { title: entry.title, branch: entry.branch })
    }

    fn cwd(&self, session_id: &str) -> Option<PathBuf> {
        index::get(session_id).ok().map(|entry| PathBuf::from(entry.cwd))
    }

    fn busy(&self, session_id: &str, tab_id: &str) -> bool {
        // A tab left `waiting` by a lapsed request after a restart has no
        // process and no turn: it is not busy, and a prompt goes straight in.
        // Nor is a native Codex, ACP or OpenCode tab still running whose turn
        // ended on a failure it shows, a refused sign-in say (#644): nothing
        // would end that wait, and what was queued behind it never went.
        // Moving off an organization route (PRO-310), or about to: the next
        // message waits for the agent on the next login.
        self.manager.turn_open(session_id, tab_id)
            || self.manager.switching_route(session_id, tab_id)
            || (self.manager.is_running(session_id, tab_id)
                && matches!(self.manager.status_of(session_id, tab_id), TabStatus::InProgress | TabStatus::Waiting)
                && !self.manager.waits_only_on_recovery(session_id, tab_id))
    }

    fn busy_now(&self, session_id: &str, tab_id: &str) -> bool {
        self.manager.busy_now(session_id, tab_id)
    }

    fn send(&self, session_id: &str, tab_id: &str, text: &str) -> Result<()> {
        self.manager.send(session_id, tab_id, text.to_string(), Vec::new()).map(|_| ())
    }

    fn send_with_images(&self, session_id: &str, tab_id: &str, text: &str, images: Vec<crate::session::ImageInput>) -> Result<()> {
        self.manager.send(session_id, tab_id, text.to_string(), images).map(|_| ())
    }

    fn send_attached(&self, session_id: &str, tab_id: &str, text: &str, images: Vec<crate::session::ImageInput>, files: Vec<crate::events::FileRef>) -> Result<()> {
        self.manager.send_pressed(session_id, tab_id, text.to_string(), images, None, files).map(|_| ())
    }

    fn send_attached_by(&self, session_id: &str, tab_id: &str, text: &str, images: Vec<crate::session::ImageInput>, files: Vec<crate::events::FileRef>, actor_id: &str, from_agent: bool) -> Result<()> {
        let text = text.to_string();
        // A paired computer's live command names no person, but is its owner's all the same.
        match (actor_id.is_empty(), from_agent) {
            (true, true) => self.manager.send_pressed(session_id, tab_id, text, images, None, files),
            (true, false) => self.manager.send_from_person(session_id, tab_id, text, images, None, files, None),
            (false, _) => self.manager.send_from_member(session_id, tab_id, text, images, files, actor_id, !from_agent),
        }
        .map(|_| ())
    }

    fn interrupt(&self, session_id: &str, tab_id: &str) -> Result<bool> {
        self.manager.interrupt(session_id, tab_id)
    }

    fn stop(&self, session_id: &str, tab_id: &str) -> Result<()> {
        match self.manager.stop(session_id, tab_id) {
            // A stop racing another stop is the same stop.
            Err(error) if error.to_string().contains("already in progress") => Ok(()),
            other => other,
        }
    }

    fn respond(&self, session_id: &str, tab_id: &str, request_id: &str, option_id: &str) -> Result<(), DecisionError> {
        self.respond_with_message(session_id, tab_id, request_id, option_id, None)
    }

    fn respond_with_message(&self, session_id: &str, tab_id: &str, request_id: &str, option_id: &str, message: Option<&str>) -> Result<(), DecisionError> {
        if !self.manager.pending_permissions().iter().any(|p| p.session_id == session_id && p.tab_id == tab_id && p.request_id == request_id) {
            return Err(DecisionError::NotPending);
        }
        self.manager.respond_permission_with_message(session_id, tab_id, request_id, option_id, message).map_err(classify_decision)
    }

    fn answer(&self, session_id: &str, tab_id: &str, request_id: &str, answers: HashMap<String, String>) -> Result<(), DecisionError> {
        self.manager.answer_questions(session_id, tab_id, request_id, answers).map_err(classify_decision)
    }

    fn configure(&self, session_id: &str, tab_id: &str, settings: &Settings) -> Result<()> {
        let entry = index::get(session_id)?;
        let tab = entry.tab(tab_id).ok_or_else(|| anyhow!("no such tab"))?;
        // Against what was last asked for, not only what is running: the
        // same choice sent again while it is still on its way is not new.
        let asked_model = tab.requested_model.as_deref().unwrap_or(&tab.model);
        if let Some(model) = settings.model.as_deref().filter(|model| *model != asked_model) {
            self.manager.set_model(session_id, tab_id, model)?;
        }
        let asked_effort = tab.requested_effort.as_deref().or(tab.effort.as_deref());
        // An agent with no effort setting is sent one by clients that set
        // everything at once; that is not a reason to refuse the rest.
        let has_effort = crate::harness::HarnessId::parse(&tab.harness).settings().effort != crate::harness::settings::Apply::Unsupported;
        if let Some(effort) = settings.effort.as_deref().filter(|effort| has_effort && Some(*effort) != asked_effort) {
            self.manager.set_effort(session_id, tab_id, Some(effort))?;
        }
        let asked_mode = tab.requested_permission_mode.as_deref().unwrap_or(&tab.permission_mode);
        if let Some(mode) = settings.mode.as_deref().filter(|mode| *mode != asked_mode) {
            self.manager.set_permission_mode(session_id, tab_id, mode)?;
        }
        Ok(())
    }

    fn note(&self, session_id: &str, tab_id: &str, text: &str) {
        if let Err(error) = self.manager.publish_external(session_id, tab_id, Payload::Status { text: text.to_string(), handoff: None }) {
            log::warn!("note in {tab_id}: {error:#}");
        }
    }

    fn events(&self, session_id: &str, tab_id: &str) -> Result<Vec<Value>> {
        let events = self.manager.load_events(session_id, tab_id)?;
        Ok(events.into_iter().filter_map(|event| serde_json::to_value(event).ok()).collect())
    }

    fn events_for_checkpoint(&self, session_id: &str, tab_id: &str, budget: usize) -> Result<CheckpointEvents> {
        let path = match (crate::store::root(), index::get(session_id)) {
            (Ok(root), Ok(entry)) => match entry.tab(tab_id) {
                Some(tab) => crate::store::log_path_for_tab(&root, session_id, tab)?,
                None => return Ok(CheckpointEvents::from_values(self.events(session_id, tab_id)?)),
            },
            _ => crate::store::log_path(session_id, tab_id)?,
        };
        let cache_budget = budget.max(checkpoints::PROJECTION_BUDGET);

        // Take ownership of any existing entry while doing disk I/O outside the lock.
        let mut entry = checkpoint_log_cache().lock().unwrap_or_else(|e| e.into_inner()).entries.remove(&path);

        for attempt in 0..2 {
            // While entries wait to be saved the file does not tell what is in the chat: it stays as it was while they
            // come, and gets those that went up already once it can be written. Nothing read then is kept.
            let whole = crate::store::unsaved::waiting(&path).is_none();
            if !whole {
                entry = None;
            }
            let stamp = crate::store::file_stamp(&path)?;
            let Some(stamp) = stamp else {
                if !whole {
                    return Ok(CheckpointEvents::from_values(self.events(session_id, tab_id)?));
                }
                // Missing log file: reconcile once so any cold held-queue event is observed.
                let fallback = match self.manager.reconcile_history(session_id, tab_id) {
                    Ok(ev) => ev.and_then(encode_checkpoint_event),
                    Err(_) => return Ok(CheckpointEvents::from_values(self.events(session_id, tab_id)?)),
                };
                let events = fallback.into_iter().collect();
                return Ok(CheckpointEvents { events, truncated_before: false });
            };

            let updated = match entry.take() {
                Some(mut cached) if cached.budget >= budget || !cached.truncated_before => {
                    if cached.stamp == stamp || try_incremental_checkpoint_update(&path, stamp, &mut cached)? {
                        Some(cached)
                    } else {
                        None
                    }
                }
                _ => None,
            };

            let cached = match updated {
                Some(cached) => cached,
                None => {
                    // Cold load, truncation, rotation, or larger requested budget:
                    // reconcile history and read only the tail window backwards.
                    let fallback = match self.manager.reconcile_history(session_id, tab_id) {
                        Ok(ev) => ev.and_then(encode_checkpoint_event),
                        Err(_) => return Ok(CheckpointEvents::from_values(self.events(session_id, tab_id)?)),
                    };
                    let Some(fresh_stamp) = crate::store::file_stamp(&path)? else {
                        return Ok(CheckpointEvents { events: fallback.into_iter().collect(), truncated_before: false });
                    };
                    read_checkpoint_tail_cold(&path, fresh_stamp, cache_budget, fallback)?
                }
            };

            // If any permission/question ask in our tail window is no longer live
            // on the runtime, retire it via `reconcile_history` and absorb the
            // newly appended `PermissionDecided` event once.
            if attempt == 0 && self.has_lapsed_open_ask(session_id, tab_id, &cached.open_asks) {
                let _ = self.manager.reconcile_history(session_id, tab_id);
                entry = Some(cached);
                continue;
            }

            let out = materialize_checkpoint_events(&cached);
            if whole && crate::store::unsaved::waiting(&path).is_none() && crate::store::file_stamp(&path).ok().flatten() == Some(cached.stamp) {
                checkpoint_log_cache().lock().unwrap_or_else(|e| e.into_inner()).insert(path, cached);
            }
            return Ok(out);
        }

        // Unreachable in practice; fall back to full scan if loop exited unexpectedly.
        Ok(CheckpointEvents::from_values(self.events(session_id, tab_id)?))
    }
}

fn classify_decision(error: anyhow::Error) -> DecisionError {
    let text = error.to_string();
    if text.contains("no longer open") || text.contains("stopped waiting") || text.contains("lapsed") {
        DecisionError::NotPending
    } else {
        DecisionError::Failed(error)
    }
}

/// A wake-up flag the background loops wait on.
#[derive(Default)]
pub struct Signal {
    raised: Mutex<bool>,
    changed: Condvar,
}

impl Signal {
    pub fn raise(&self) {
        *self.raised.lock().unwrap() = true;
        self.changed.notify_all();
    }

    /// Wait until raised or `timeout`; true when raised. Clears the flag.
    pub fn wait(&self, timeout: Duration) -> bool {
        let guard = self.raised.lock().unwrap();
        let (mut guard, _) = self.changed.wait_timeout_while(guard, timeout, |raised| !*raised).unwrap();
        std::mem::take(&mut *guard)
    }
}

pub struct CloudAgents {
    pub ops: Arc<dyn AgentOps>,
    pub keys: keys::Keys,
    pub receipts: receipts::Receipts,
    pub follow_ups: receipts::FollowUps,
    /// Images uploaded for a message that has not been typed yet.
    pub attachments: attachments::Attachments,
    /// Present when the runtime has an API to lease from and upload to.
    pub identity: Option<Identity>,
    pub api: Option<Arc<dyn api::MailboxApi>>,
    pub checkpoints: checkpoints::Checkpoints,
    sink: Option<Arc<dyn EventSink>>,
    /// Attached clients; the mailbox polls faster while any is attached.
    attached: AtomicUsize,
    pub poll: Signal,
    /// Tabs with follow-ups to try sending (their turn may have ended).
    dispatch: Mutex<Vec<String>>,
    dispatch_signal: Signal,
    generation: AtomicU64,
    /// Set while an archive waits for the final checkpoint (contract §10.3):
    /// no command is leased and no follow-up typed until it is lifted.
    quiesced: AtomicBool,
    /// Roles and tab leases, shared with the workspace RPC (PRO-30). Absent
    /// in tests without one: actors then have the role the API stamped.
    collab: OnceLock<Arc<Collaboration>>,
    dir: PathBuf,
    holders_lock: Mutex<()>,
    /// Held while the content key rotates or is handed out.
    rotation_lock: Mutex<()>,
}

/// Who was handed the current workspace content key.
#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyHolders {
    key_id: String,
    users: Vec<String>,
}

impl CloudAgents {
    /// Open the state under `<dir>` (created 0700). `api` and `identity`
    /// are absent for a runtime without a cloud identity: tabs and keys
    /// still work, nothing is leased or uploaded.
    pub fn open(
        dir: &Path,
        ops: Arc<dyn AgentOps>,
        sink: Option<Arc<dyn EventSink>>,
        api: Option<(Arc<dyn api::MailboxApi>, Identity)>,
        generation: u64,
    ) -> Result<Arc<Self>> {
        crate::cloud_bootstrap::ensure_private_dir(dir)?;
        let now = now_ms();
        let (api, identity) = match api {
            Some((api, identity)) => (Some(api), Some(identity)),
            None => (None, None),
        };
        Ok(Arc::new(Self {
            ops,
            keys: keys::Keys::open(dir, now).context("open the workspace content keys")?,
            receipts: receipts::Receipts::open(dir).context("open the receipt store")?,
            follow_ups: receipts::FollowUps::open(dir).context("open the follow-up queue")?,
            attachments: attachments::Attachments::open(dir).context("open the attachment store")?,
            identity,
            api,
            checkpoints: checkpoints::Checkpoints::open(dir, generation)?,
            sink,
            attached: AtomicUsize::new(0),
            poll: Signal::default(),
            dispatch: Mutex::new(Vec::new()),
            dispatch_signal: Signal::default(),
            generation: AtomicU64::new(generation),
            quiesced: AtomicBool::new(false),
            collab: OnceLock::new(),
            dir: dir.to_path_buf(),
            holders_lock: Mutex::new(()),
            rotation_lock: Mutex::new(()),
        }))
    }

    /// Use the workspace RPC's roles and leases, and keep notes next to the
    /// rest of the agent state.
    pub fn share_collaboration(&self, collab: Arc<Collaboration>) {
        let _admission = collab.enter_admission();
        if let Err(error) = collab.runtime_policy.bind(&self.dir, self.generation()) {
            log::error!("bind collaboration policy store: {error:#}");
        }
        drop(_admission);
        collab.store_notes_in(&self.dir.join("notes"));
        let _ = self.collab.set(collab);
    }

    pub fn collab(&self) -> Option<&Arc<Collaboration>> {
        self.collab.get()
    }

    /// `keys.get`: check `allowed` and hand out the keys under the rotation
    /// lock, after durably recording `user` as a holder of the current key
    /// (`key-holders.json`), so a person removed while the runtime was down
    /// still triggers a rotation (§21.5). No record, no key (review N3).
    pub fn hand_out_key<E>(
        &self,
        user: Option<&str>,
        allowed: impl FnOnce() -> Result<(), E>,
    ) -> std::result::Result<Value, HandoutRefusal<E>> {
        let _rotation = self.rotation_lock.lock().unwrap();
        allowed().map_err(HandoutRefusal::Forbidden)?;
        if let Some(user) = user {
            self.note_key_holder(user).map_err(|error| {
                log::error!("record who holds the workspace content key: {error:#}");
                HandoutRefusal::HolderNotRecorded
            })?;
        }
        Ok(self.keys.handout(now_ms()))
    }

    /// Record that `user` was handed the current workspace content key,
    /// durably in `key-holders.json`. A new key starts a new record.
    pub fn note_key_holder(&self, user: &str) -> Result<()> {
        let Some((key_id, _)) = self.keys.current() else { return Ok(()) };
        let _guard = self.holders_lock.lock().unwrap();
        let mut record = self.holders_record();
        if record.key_id != key_id {
            record = KeyHolders { key_id, users: Vec::new() };
        }
        if record.users.iter().any(|known| known == user) {
            return Ok(());
        }
        record.users.push(user.to_string());
        let bytes = serde_json::to_vec(&record)?;
        crate::cloud_bootstrap::write_durable(&self.holders_path(), &bytes)
    }

    fn holders_path(&self) -> PathBuf {
        self.dir.join("key-holders.json")
    }

    /// The people the current key was handed to (across restarts).
    pub fn key_holders(&self) -> Vec<String> {
        let Some((key_id, _)) = self.keys.current() else { return Vec::new() };
        let record = self.holders_record();
        if record.key_id == key_id {
            record.users
        } else {
            Vec::new()
        }
    }

    fn holders_record(&self) -> KeyHolders {
        std::fs::read(self.dir.join("key-holders.json")).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    /// What a mailbox actor may do now (contract §21.4-21.5).
    pub fn actor_access(&self, actor: &api::Actor) -> Access {
        let stamped = if self.collab.get().is_some_and(|collab| collab.runtime_policy.is_v2()) {
            actor.role.as_ref().and_then(|role| serde_json::from_value(serde_json::Value::String(role.clone())).ok())
                .zip(actor.can_approve).map(|(role, can_approve)| Access { role, can_approve })
        } else { collab::stamped_access(actor.role.as_deref(), actor.can_approve) };
        match self.collab.get() {
            Some(collab) => collab.actor_access(&actor.authority, &actor.user_id, stamped),
            None => stamped.unwrap_or(if actor.authority == "manage" { Access::MANAGER } else { Access::NONE }),
        }
    }

    /// What `text` would make the agent's CLI do by itself (a slash command,
    /// a `!` shell command, a file from outside the project) that this
    /// person may not ask for (PRO-88). `harness` is the tab's agent.
    pub fn slash_refusal(&self, access: Access, session_id: &str, harness: &str, text: &str) -> Option<slash::Refusal> {
        if access.can_configure() {
            return None;
        }
        slash::check(text, harness, self.ops.cwd(session_id).as_deref()).err()
    }

    /// Why a queued follow-up may not be typed any more, as the note its
    /// transcript gets: its sender no longer drives, or it is a slash or
    /// shell command and they no longer approve. One queued before sharing
    /// existed, or before the API listed anyone, is kept.
    fn follow_up_refusal(&self, tab_id: &str, follow_up: &FollowUp) -> Option<&'static str> {
        if let Some(collab) = self.collab.get() {
            let witness = self.ops.collaboration_v2_witness(&follow_up.session_id, tab_id);
            if collab.runtime_policy.admit(&follow_up.actor_id, follow_up.policy_stamp.as_ref(), collab::v2::Action::Drive, witness.as_ref()).is_err() {
                return Some("Dropped a queued message whose collaboration policy or tab safety changed.");
            }
        }
        let access = match self.collab.get() {
            Some(collab) if collab.known() && !follow_up.actor_id.is_empty() => collab.access_of(Some(&follow_up.actor_id)),
            _ => return None,
        };
        if !access.can_drive() {
            return Some("Dropped a queued message from a person who no longer has driver access.");
        }
        if access.can_configure() {
            return None;
        }
        // A tab that is gone has no CLI to name: nothing but prose passes.
        // (`ops.tab`, not `self.tab`: this runs while the queue is locked.)
        let harness = self.ops.tab(tab_id).map(|tab| tab.harness).unwrap_or_default();
        self.slash_refusal(access, &follow_up.session_id, &harness, &follow_up.text)
            .map(|_| "Dropped a queued command from a person who can no longer approve permissions.")
    }

    fn follow_up_allowed(&self, tab_id: &str, follow_up: &FollowUp) -> bool {
        self.follow_up_refusal(tab_id, follow_up).is_none()
    }

    /// Drop queued follow-ups their sender may no longer send, saying so in
    /// their transcripts (contract §21.5). False when the queue could not
    /// be rewritten.
    pub fn revalidate_follow_ups(&self) -> bool {
        let dropped = match self.follow_ups.retain(|tab_id, follow_up| self.follow_up_allowed(tab_id, follow_up)) {
            Ok(dropped) => dropped,
            Err(error) => {
                log::warn!("revalidate queued follow-ups: {error:#}");
                return false;
            }
        };
        for (tab_id, follow_up) in dropped {
            let why = self.follow_up_refusal(&tab_id, &follow_up).unwrap_or("Dropped a queued message its sender may no longer send.");
            self.ops.note(&follow_up.session_id, &tab_id, why);
            self.attachments.remove(&follow_up.images);
            self.changed(Some(&tab_id), true);
        }
        true
    }

    pub fn state_dir(data_dir: &Path) -> PathBuf {
        data_dir.join("cloud-agent")
    }

    /// Where this state lives (created 0700), for stores kept beside it.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Stop taking new work: leave commands in the mailbox and follow-ups
    /// queued. The running turn is not interrupted.
    pub fn quiesce(&self) {
        self.quiesced.store(true, Ordering::SeqCst);
    }

    /// The archive did not stop this runtime after all (it failed or was
    /// undone): take work again.
    pub fn resume_work(&self) {
        if self.quiesced.swap(false, Ordering::SeqCst) {
            self.poll.raise();
            self.dispatch_signal.raise();
        }
    }

    pub fn quiesced(&self) -> bool {
        self.quiesced.load(Ordering::SeqCst)
    }

    pub fn set_generation(&self, generation: u64) {
        let _admission = self.collab.get().map(|collab| collab.enter_admission());
        let previous = self.generation.fetch_max(generation, Ordering::SeqCst);
        if generation > previous {
            if let Some(collab) = self.collab.get() { collab.runtime_policy.set_generation(generation); }
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn client_attached(&self) {
        self.attached.fetch_add(1, Ordering::SeqCst);
        self.poll.raise();
    }

    pub fn client_detached(&self) {
        // Never below zero: a detach that arrives twice must not wrap the count.
        let mut current = self.attached.load(Ordering::SeqCst);
        while current > 0 {
            match self.attached.compare_exchange(current, current - 1, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => break,
                Err(now) => current = now,
            }
        }
    }

    pub fn attached(&self) -> usize {
        self.attached.load(Ordering::SeqCst)
    }

    fn enrich_tab(&self, tab: &mut AgentTabInfo, now: u64) {
        tab.follow_ups = self
            .follow_ups
            .list(&tab.tab_id)
            .into_iter()
            .map(|follow_up| FollowUpView {
                images: follow_up.images.len(),
                files: follow_up.files.iter().map(|file| file.name.clone()).collect(),
                client_command_id: follow_up.client_command_id,
                text: follow_up.text,
                actor_id: follow_up.actor_id,
            })
            .collect();
        tab.follow_ups_paused = self.follow_ups.is_paused(&tab.tab_id);
        if let Some(collab) = self.collab.get() {
            // Busy as the mailbox and the workspace RPC judge a lease.
            let busy = self.ops.busy_now(&tab.session_id, &tab.tab_id);
            tab.lease = collab.lease(&tab.tab_id, now, busy);
        }
    }

    /// Tabs with their queued follow-ups.
    pub fn tabs(&self) -> Vec<AgentTabInfo> {
        let mut tabs = self.ops.tabs();
        let now = if self.collab.get().is_some() { now_ms() } else { 0 };
        for tab in &mut tabs {
            self.enrich_tab(tab, now);
        }
        tabs
    }

    pub fn tab(&self, tab_id: &str) -> Option<AgentTabInfo> {
        let mut tab = self.ops.tab(tab_id)?;
        let now = if self.collab.get().is_some() { now_ms() } else { 0 };
        self.enrich_tab(&mut tab, now);
        Some(tab)
    }

    /// Something about the tabs changed: tell clients, refresh checkpoints.
    pub fn changed(&self, tab_id: Option<&str>, urgent: bool) {
        if let Some(sink) = &self.sink {
            sink.emit(TABS_CHANGED, &serde_json::json!({ "tabId": tab_id }));
        }
        if let Some(tab_id) = tab_id {
            self.checkpoints.mark(tab_id, urgent);
        }
    }

    /// Retire the current key for a new one: new checkpoints are sealed
    /// with it and connected clients are told to fetch it.
    pub fn rotate_key(&self) -> Result<String> {
        let _rotation = self.rotation_lock.lock().unwrap();
        let key_id = self.keys.rotate(now_ms())?;
        if let Some(sink) = &self.sink {
            sink.emit(KEYS_CHANGED, &serde_json::json!({ "currentKeyId": key_id }));
        }
        for tab_id in self.ops.tab_ids() {
            self.checkpoints.mark(&tab_id, true);
        }
        Ok(key_id)
    }

    /// One part of an image or, with `file`, another file (PRO-407) `owner`
    /// attaches to a message they are about to send (`session.attach`). Uploads nobody sent within a day are dropped
    /// first, except those a queued message still waits for.
    #[allow(clippy::too_many_arguments)]
    pub fn attach_part(&self, owner: &str, id: &str, offset: u64, bytes: &[u8], media_type: &str, name: Option<&str>, file: bool, last: bool) -> Result<u64, attachments::AttachError> {
        if offset == 0 {
            self.prune_attachments();
        }
        self.attachments.write_part(owner, id, offset, bytes, media_type, name, file, last, now_ms())
    }

    /// Drop uploads nobody sent within a day, except those a queued message
    /// still waits for. Also run on a timer (`start`), so uploads left by
    /// messages that never arrived do not fill the store for good.
    pub fn prune_attachments(&self) {
        let waiting: Vec<String> = self.follow_ups.tabs().iter().flat_map(|tab_id| self.follow_ups.list(tab_id)).flat_map(|follow_up| follow_up.images).collect();
        self.attachments.prune(now_ms(), &waiting);
    }

    /// A tab's turn may have ended: send its next follow-up if so.
    pub fn nudge_follow_ups(&self, tab_id: &str) {
        let mut pending = self.dispatch.lock().unwrap();
        if !pending.iter().any(|pending| pending == tab_id) {
            pending.push(tab_id.to_string());
        }
        drop(pending);
        self.dispatch_signal.raise();
    }

    /// Send the next follow-up of each nudged tab whose turn has ended.
    /// Returns how many were sent.
    pub fn dispatch_follow_ups(&self) -> usize {
        if self.quiesced() {
            return 0;
        }
        let tabs: Vec<String> = std::mem::take(&mut *self.dispatch.lock().unwrap());
        let mut sent = 0;
        for tab_id in tabs {
            let _admission = self.collab.get().map(|collab| collab.enter_admission());
            if self.follow_ups.is_paused(&tab_id) {
                continue;
            }
            let Some(next) = self.follow_ups.list(&tab_id).into_iter().next() else { continue };
            if self.ops.busy(&next.session_id, &tab_id) {
                continue;
            }
            // Checked again right before it is typed: the sender's access
            // may have changed while it waited.
            // Never typed while it may not be; if the queue cannot be
            // rewritten it waits for the next nudge rather than spinning.
            if !self.follow_up_allowed(&tab_id, &next) {
                if self.revalidate_follow_ups() {
                    self.nudge_follow_ups(&tab_id);
                }
                continue;
            }
            // Taken durably before it is typed: a crash in between loses
            // the follow-up rather than sending it twice.
            match self.follow_ups.pop(&tab_id) {
                Ok(Some(follow_up)) => {
                    // Its images were checked when it was queued; if they are
                    // gone since, it is not sent without them.
                    let permit = self.collab.get().map(|collab| collab::v2::Permit::new(collab.clone(), &follow_up.actor_id, follow_up.policy_stamp.clone(), collab::v2::Action::Drive));
                    match self.attachments.load(&follow_up.actor_id, &follow_up.images) {
                        Ok(images) => {
                            let send = || self.ops.send_attached_by(&follow_up.session_id, &tab_id, &follow_up.text, images, follow_up.files.clone(), &follow_up.actor_id, follow_up.from_agent);
                            let result = match permit { Some(permit) => permit.with(send), None => send() };
                            if let Err(error) = result {
                                log::warn!("send follow-up {}: {error:#}", follow_up.client_command_id);
                                self.ops.note(&follow_up.session_id, &tab_id, &format!("A queued message could not be sent: {error:#}"));
                            }
                        }
                        Err(_) => self.ops.note(&follow_up.session_id, &tab_id, "A queued message was not sent: its images are no longer on the workspace. Send it again."),
                    }
                    self.attachments.remove(&follow_up.images);
                    sent += 1;
                    self.changed(Some(&tab_id), true);
                }
                Ok(None) => {}
                Err(error) => log::warn!("take follow-up of {tab_id}: {error:#}"),
            }
        }
        sent
    }

    /// Start the background loops: follow-up dispatch, the mailbox and
    /// checkpoint uploads. Listens to the sink for turn and status changes.
    pub fn start(self: &Arc<Self>) {
        if let Some(sink) = &self.sink {
            let weak = Arc::downgrade(self);
            sink.listen(
                "tab_status",
                Box::new(move |payload| {
                    #[derive(serde::Deserialize)]
                    #[serde(rename_all = "camelCase")]
                    struct Status {
                        tab_id: String,
                        status: TabStatus,
                    }
                    let (Some(agents), Ok(status)) = (weak.upgrade(), serde_json::from_str::<Status>(payload)) else { return };
                    // Listeners run on the emitting thread, under the tab's
                    // lock: only queue work here.
                    // Any change may end a turn; the dispatcher checks.
                    let _ = status.status;
                    agents.nudge_follow_ups(&status.tab_id);
                    agents.changed(Some(&status.tab_id), true);
                }),
            );
            let weak = Arc::downgrade(self);
            sink.listen(
                "agent_event",
                Box::new(move |payload| {
                    #[derive(serde::Deserialize)]
                    #[serde(rename_all = "camelCase")]
                    struct Event {
                        tab_id: String,
                        payload: Tagged,
                    }
                    #[derive(serde::Deserialize)]
                    struct Tagged {
                        #[serde(rename = "type")]
                        kind: String,
                    }
                    let (Some(agents), Ok(event)) = (weak.upgrade(), serde_json::from_str::<Event>(payload)) else { return };
                    match event.payload.kind.as_str() {
                        "delta" | "usage_update" | "model_request_started" => {}
                        // A turn can end with the tab's status unchanged: one
                        // that failed while it waited on an ask stays waiting
                        // on the failure (#644). Its end nudges as well.
                        "turn_completed" => {
                            agents.nudge_follow_ups(&event.tab_id);
                            agents.checkpoints.mark(&event.tab_id, true)
                        }
                        "permission_requested" | "questions_asked" | "permission_decided" => {
                            agents.checkpoints.mark(&event.tab_id, true)
                        }
                        _ => agents.checkpoints.mark(&event.tab_id, false),
                    }
                }),
            );
        }
        // Follow-ups accepted before a restart go out once their tab is idle.
        for tab_id in self.follow_ups.tabs() {
            self.nudge_follow_ups(&tab_id);
        }
        let agents = self.clone();
        let _ = std::thread::Builder::new().name("cloud-follow-ups".into()).spawn(move || {
            // Old uploads go at start and then about hourly, whether or not anyone uploads again.
            let mut pruned: Option<std::time::Instant> = None;
            loop {
                if pruned.is_none_or(|at| at.elapsed() >= ATTACHMENT_PRUNE_EVERY) {
                    agents.prune_attachments();
                    pruned = Some(std::time::Instant::now());
                }
                agents.dispatch_signal.wait(Duration::from_secs(5));
                agents.dispatch_follow_ups();
            }
        });
        if self.api.is_some() {
            let agents = self.clone();
            let _ = std::thread::Builder::new().name("cloud-mailbox".into()).spawn(move || mailbox::run(&agents));
            let agents = self.clone();
            let _ = std::thread::Builder::new().name("cloud-checkpoints".into()).spawn(move || checkpoints::run(&agents));
        }
    }

    /// After a runtime restart: turns that were running died with the
    /// previous process. Say so in their transcripts instead of letting
    /// them look like they are still going.
    ///
    /// A workspace restored from a saved state can come back with the same
    /// turn marked running more than once; the transcript says it once. A turn
    /// whose agent was already told it was stopped (the stop signal landed
    /// before the runtime went down) is not told again.
    pub fn mark_interrupted_turns(&self, tabs: &[(String, String)]) {
        for (session_id, tab_id) in tabs {
            let already_said = self.ops.events(session_id, tab_id).ok().is_some_and(|events| {
                let said = |event: &serde_json::Value| {
                    event["payload"]["type"] == "status"
                        && (event["payload"]["text"] == INTERRUPTED_TURN_NOTICE
                            || event["payload"]["text"] == crate::structured_chat::STOPPED_TURN_NOTICE)
                };
                // What a turn's end leaves behind says nothing new to the reader.
                let quiet = |event: &serde_json::Value| {
                    matches!(event["payload"]["type"].as_str(), Some("turn_completed" | "turn_checkpoint" | "recovery" | "background_tasks_changed"))
                };
                events.iter().rev().find(|event| !quiet(event)).is_some_and(said)
            });
            if already_said {
                continue;
            }
            self.ops.note(session_id, tab_id, INTERRUPTED_TURN_NOTICE);
            self.changed(Some(tab_id), true);
        }
    }
}

const ATTACHMENT_PRUNE_EVERY: Duration = Duration::from_secs(60 * 60);

const INTERRUPTED_TURN_NOTICE: &str = "The workspace runtime restarted and the agent process running this turn ended. \
     Its saved conversation resumes when you send the next message.";

/// Tabs of `root` that were mid-turn when the index was last written; call
/// before `idle_orphaned_tabs` resets them.
pub fn interrupted_tabs(root: &str) -> Vec<(String, String)> {
    index::load()
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| crate::remote::session_target::owns_project(Path::new(root), &entry.project_path))
        .flat_map(|entry| {
            let session_id = entry.id.clone();
            entry
                .tabs
                .into_iter()
                .filter(|tab| matches!(tab.status, TabStatus::InProgress | TabStatus::Waiting))
                .map(move |tab| (session_id.clone(), tab.id))
        })
        .collect()
}

/// The workspace's members, for the turns that go on by themselves. Before
/// they are listed, and under a collaboration policy, which admits each
/// message by itself, nobody's does.
pub struct Members(pub std::sync::Weak<CloudAgents>);

impl crate::session_recovery::owner::MemberRights for Members {
    fn known(&self) -> bool { self.0.upgrade().is_some_and(|agents| agents.collab.get().is_some_and(|collab| collab.known())) }

    fn may_drive(&self, user: &str, tab: &str) -> bool {
        let Some(agents) = self.0.upgrade() else { return false };
        agents.collab.get().is_some_and(|collab| collab.known() && !collab.runtime_policy.is_v2()
            && collab.access_of(Some(user)).can_drive() && collab.held_by_other(tab, user, now_ms(), false).is_none())
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as u64).unwrap_or(0)
}

#[cfg(test)]
mod tab_title_tests {
    use super::tab_title;

    #[test]
    fn only_a_sessions_first_tab_goes_by_the_sessions_title() {
        // The first tab, before its conversation names it.
        assert_eq!(tab_title(true, None, "echo:hello from alice").as_deref(), Some("echo:hello from alice"));
        // A tab added later is not a second copy of the first: no title until its first message.
        assert_eq!(tab_title(false, None, "echo:hello from alice"), None);
        // A title of its own always wins.
        assert_eq!(tab_title(false, Some("Fix the build"), "echo:hello from alice").as_deref(), Some("Fix the build"));
        assert_eq!(tab_title(true, Some("Echo:hello from alice"), "echo:hello from alice").as_deref(), Some("Echo:hello from alice"));
        assert_eq!(tab_title(true, None, ""), None);
    }
}

#[cfg(test)]
mod tabs_and_checkpoints_tests {
    use super::*;
    use crate::cloud_agents::api::{Ack, AckOutcome, CallError, Checkpoint, Leased, MailboxApi, PutOutcome};
    use crate::events::{AgentEvent, Payload};
    use crate::harness::host::Host;
    use crate::pty;
    use crate::session::SessionManager;
    use crate::sink::{BroadcastSink, NoObserver};
    use crate::store::{self, index};
    use serde_json::json;
    use std::io::Write;
    use std::time::Instant;

    #[derive(Default)]
    struct CapturingApi {
        stored: Mutex<Vec<(String, Checkpoint)>>,
    }

    impl MailboxApi for CapturingApi {
        fn lease(&self, _: &str, _: u32) -> std::result::Result<Leased, CallError> {
            Ok(Leased { leases: Vec::new(), outcome_unknown: Vec::new() })
        }
        fn ack(&self, _: &str, _: &str, _: &Ack) -> std::result::Result<AckOutcome, CallError> {
            Ok(AckOutcome::Settled)
        }
        fn put_checkpoint(&self, tab_id: &str, checkpoint: &Checkpoint) -> std::result::Result<PutOutcome, CallError> {
            self.stored.lock().unwrap().push((tab_id.to_string(), checkpoint.clone()));
            Ok(PutOutcome::Stored)
        }
        fn delete_checkpoint(&self, _: &str) -> std::result::Result<(), CallError> {
            Ok(())
        }
    }

    fn make_manager() -> SessionManager {
        SessionManager::new(
            Arc::new(BroadcastSink::new(64)),
            Arc::new(NoObserver),
            Arc::new(Host::new()),
            Arc::new(pty::Terminals::new()),
            Arc::default(),
            Arc::default(),
            crate::hooks::prepare_control().unwrap(),
        )
    }

    fn make_event(session_id: &str, tab_id: &str, seq: u64, payload: Payload) -> AgentEvent {
        AgentEvent {
            id: format!("ev-{seq}"),
            session_id: session_id.to_string(),
            tab_id: tab_id.to_string(),
            harness: "claude".into(),
            seq,
            ts: "2026-12-31T12:00:00Z".into(),
            message_ts: None,
            prompt_request_id: None,
            payload,
            subagent: None,
        }
    }

    fn write_events(path: &Path, events: &[AgentEvent]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let mut f = std::io::BufWriter::new(std::fs::File::create(path).unwrap());
        for ev in events {
            serde_json::to_writer(&mut f, ev).unwrap();
            f.write_all(b"\n").unwrap();
        }
        f.flush().unwrap();
    }

    fn append_events(path: &Path, events: &[AgentEvent]) {
        let mut f = std::io::BufWriter::new(std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap());
        for ev in events {
            serde_json::to_writer(&mut f, ev).unwrap();
            f.write_all(b"\n").unwrap();
        }
        f.flush().unwrap();
    }

    /// Reference full-scan projection matching the pre-optimization `project()` semantics.
    fn full_scan_projection(agents: &CloudAgents, tab_id: &str, budget: usize) -> Value {
        let tab = agents.tabs().into_iter().find(|t| t.tab_id == tab_id).unwrap();
        let events = agents.ops.events(&tab.session_id, tab_id).unwrap();
        let session = agents.ops.session(&tab.session_id);
        let mut kept = Vec::new();
        let mut size = 0;
        for event in events.iter().rev() {
            let len = event.to_string().len() + 1;
            if size + len > budget {
                break;
            }
            size += len;
            kept.push(event.clone());
        }
        let truncated = kept.len() < events.len();
        kept.reverse();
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
            "events": kept,
            "truncated": truncated,
            "updatedAt": 0,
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
        if let Some(history) = &tab.history {
            projection["history"] = json!(history);
        }
        if let Some(reset) = &tab.reset {
            projection["reset"] = json!(reset);
        }
        projection
    }

    fn strip_updated_at(mut value: Value) -> Value {
        if let Some(obj) = value.as_object_mut() {
            obj.insert("updatedAt".into(), json!(0));
        }
        value
    }

    fn decrypt_checkpoint(agents: &CloudAgents, tab_id: &str, cp: &Checkpoint) -> Value {
        let identity = agents.identity.as_ref().unwrap();
        let key = agents.keys.get(&cp.key_id).unwrap();
        let ciphertext = crypto::unb64(&cp.ciphertext).unwrap();
        assert_eq!(crypto::sha256_hex(&ciphertext), cp.sha256);
        let aad = crypto::checkpoint_aad(
            &identity.organization_id,
            &identity.workspace_id,
            tab_id,
            cp.epoch,
            cp.version,
            cp.schema_version,
            &cp.key_id,
        );
        let packed = crypto::open_raw(&key, &crypto::unb64(&cp.iv).unwrap(), &ciphertext, &aad).unwrap();
        serde_json::from_slice(&crypto::gunzip(&packed, 4 << 20).unwrap()).unwrap()
    }

    fn setup_agents(sessions: &[index::SessionEntry], root: &Path) -> (Arc<CloudAgents>, Arc<CapturingApi>) {
        index::save(sessions).unwrap();
        let manager = make_manager();
        let ops = Arc::new(ManagerOps { manager, root: Some(root.to_string_lossy().into_owned()) });
        let api = Arc::new(CapturingApi::default());
        let state_dir = root.join("cloud-state");
        let agents = CloudAgents::open(
            &state_dir,
            ops,
            None,
            Some((api.clone(), Identity { organization_id: "org_t".into(), workspace_id: "ws_t".into() })),
            1,
        )
        .unwrap();
        (agents, api)
    }

    #[test]
    fn single_tab_lookup_matches_tabs_on_every_field_and_fast_accessors_agree() {
        let _home = store::temp_home();
        let ws = tempfile::tempdir().unwrap();
        let other_ws = tempfile::tempdir().unwrap();
        let now = index::now();
        let reset_id = uuid::Uuid::new_v4().to_string();
        let sessions: Vec<index::SessionEntry> = vec![
            serde_json::from_value(json!({
                "id": "s-1",
                "projectPath": ws.path(),
                "cwd": ws.path(),
                "title": "Alpha session",
                "branch": "feat/alpha",
                "created": now,
                "modified": now,
                "tabs": [
                    {
                        "id": "tab-a1",
                        "harness": "claude",
                        "model": "claude-sonnet-4-6",
                        "effort": "high",
                        "requestedModel": "claude-opus-4-6",
                        "permissionMode": "manual",
                        "created": now,
                        "modified": now,
                    },
                    {
                        "id": "tab-a2",
                        "title": "Second tab title",
                        "harness": "codex",
                        "model": "gpt-5",
                        "permissionMode": "auto",
                        "created": now,
                        "modified": now,
                        "resetLogId": reset_id,
                        "resetTurn": 2,
                        "resetFilesRestored": 3,
                        "resetBackupId": "bk-1",
                    }
                ]
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "id": "s-outside",
                "projectPath": other_ws.path(),
                "cwd": other_ws.path(),
                "title": "Outside session",
                "created": now,
                "modified": now,
                "tabs": [{
                    "id": "tab-out",
                    "harness": "claude",
                    "model": "claude-sonnet-4-6",
                    "permissionMode": "manual",
                    "created": now,
                    "modified": now,
                }]
            }))
            .unwrap(),
        ];

        let p1 = store::log_path("s-1", "tab-a1").unwrap();
        write_events(&p1, &[make_event("s-1", "tab-a1", 7, Payload::AssistantText { text: "hello".into(), block: None })]);
        let p2 = store::root().unwrap().join("sessions/s-1").join(format!("tab-a2.reset-{reset_id}.jsonl"));
        write_events(&p2, &[make_event("s-1", "tab-a2", 19, Payload::AssistantText { text: "reset history".into(), block: None })]);

        let (agents, _) = setup_agents(&sessions, ws.path());
        let all = agents.tabs();
        assert_eq!(all.len(), 2);

        for expected in &all {
            let direct = agents.tab(&expected.tab_id).expect("direct tab lookup must find tab");
            assert_eq!(&direct, expected, "tab({}) must match tabs() on every field", expected.tab_id);
            assert_eq!(agents.ops.tab_session_id(&expected.tab_id).as_deref(), Some(expected.session_id.as_str()));
        }
        assert!(agents.tab("tab-out").is_none(), "tabs outside workspace root are hidden");
        assert!(agents.tab("missing-tab").is_none());
        assert_eq!(agents.ops.tab_ids(), vec!["tab-a1".to_string(), "tab-a2".to_string()]);
        let map = agents.ops.tab_sessions();
        assert_eq!(map.get("tab-a1").map(String::as_str), Some("s-1"));
        assert_eq!(map.get("tab-a2").map(String::as_str), Some("s-1"));
        assert!(!map.contains_key("tab-out"));
    }

    #[test]
    fn cached_last_seq_tracks_append_truncation_replacement_corrupt_tail_and_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tab.jsonl");

        // Missing file -> 0.
        assert_eq!(cached_last_seq(&path), 0);

        // Initial write.
        let initial: Vec<AgentEvent> = (1..=10)
            .map(|seq| make_event("s1", "t1", seq, Payload::AssistantText { text: format!("m-{seq}"), block: None }))
            .collect();
        write_events(&path, &initial);
        assert_eq!(cached_last_seq(&path), 10);
        // Warm cache hit.
        assert_eq!(cached_last_seq(&path), 10);

        // External append (incremental fast path).
        append_events(&path, &[make_event("s1", "t1", 11, Payload::AssistantText { text: "m-11".into(), block: None })]);
        assert_eq!(cached_last_seq(&path), 11);

        // Corrupted trailing line falls back cleanly to previous valid seq.
        {
            let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(b"{\"seq\":999,\"truncated_json\":\n").unwrap();
        }
        assert_eq!(cached_last_seq(&path), 11);

        // Incomplete line (no newline) followed by completion.
        {
            let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(br#"{"seq":12,"#).unwrap();
        }
        assert_eq!(cached_last_seq(&path), 11);
        {
            let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(b"\"ok\":true}\n").unwrap();
        }
        assert_eq!(cached_last_seq(&path), 12);

        // Truncation to a shorter log.
        write_events(&path, &[make_event("s1", "t1", 3, Payload::AssistantText { text: "short".into(), block: None })]);
        assert_eq!(cached_last_seq(&path), 3);

        // Atomic replacement (new inode) with a larger file.
        let tmp = dir.path().join("tab.jsonl.new");
        let replacement: Vec<AgentEvent> = (1..=25)
            .map(|seq| make_event("s1", "t1", seq, Payload::AssistantText { text: format!("replaced-{seq}"), block: None }))
            .collect();
        write_events(&tmp, &replacement);
        std::fs::rename(&tmp, &path).unwrap();
        assert_eq!(cached_last_seq(&path), 25);

        // Empty file -> 0.
        std::fs::write(&path, b"").unwrap();
        assert_eq!(cached_last_seq(&path), 0);

        // Removed file -> 0.
        std::fs::remove_file(&path).unwrap();
        assert_eq!(cached_last_seq(&path), 0);
    }

    #[test]
    fn a_checkpoint_holds_what_waits_to_be_saved_once_and_goes_on_from_the_file_after_that() {
        let _home = store::temp_home();
        let ws = tempfile::tempdir().unwrap();
        let now = index::now();
        let session = serde_json::from_value(json!({
            "id": "s-kept", "projectPath": ws.path(), "cwd": ws.path(), "title": "Kept", "created": now, "modified": now,
            "tabs": [{ "id": "tab-kept", "harness": "claude", "model": "", "permissionMode": "manual", "created": now, "modified": now }],
        })).unwrap();
        let said = |seq| make_event("s-kept", "tab-kept", seq, Payload::AssistantText { text: format!("part {seq}"), block: None });
        let path = store::log_path("s-kept", "tab-kept").unwrap();
        write_events(&path, &[said(1), said(2)]);
        let (agents, _) = setup_agents(&[session], ws.path());
        let seqs = || agents.ops.events_for_checkpoint("s-kept", "tab-kept", usize::MAX).unwrap().events.iter().filter_map(|event| event.seq).collect::<Vec<_>>();
        assert_eq!((seqs(), cached_last_seq(&path)), (vec![1, 2], 2));
        for seq in 3..=4 {
            store::unsaved::keep(&path, &serde_json::to_string(&said(seq)).unwrap(), true);
            assert_eq!((seqs(), cached_last_seq(&path)), ((1..=seq).collect(), seq));
        }
        store::unsaved::save_log(&path).unwrap();
        assert!(store::unsaved::waiting(&path).is_none());
        assert_eq!((seqs(), cached_last_seq(&path)), (vec![1, 2, 3, 4], 4));
    }

    #[test]
    fn checkpoint_projection_and_upload_match_full_scan_across_small_large_appended_and_truncated_logs() {
        let _home = store::temp_home();
        let ws = tempfile::tempdir().unwrap();
        let now = index::now();
        let sessions: Vec<index::SessionEntry> = vec![
            serde_json::from_value(json!({
                "id": "s-cp",
                "projectPath": ws.path(),
                "cwd": ws.path(),
                "title": "Checkpoint parity",
                "branch": "main",
                "created": now,
                "modified": now,
                "tabs": [
                    {
                        "id": "tab-small",
                        "harness": "claude",
                        "model": "claude-sonnet-4-6",
                        "permissionMode": "manual",
                        "created": now,
                        "modified": now,
                    },
                    {
                        "id": "tab-large",
                        "harness": "claude",
                        "model": "claude-sonnet-4-6",
                        "permissionMode": "manual",
                        "created": now,
                        "modified": now,
                    }
                ]
            }))
            .unwrap(),
        ];

        let p_small = store::log_path("s-cp", "tab-small").unwrap();
        write_events(
            &p_small,
            &[
                make_event("s-cp", "tab-small", 1, serde_json::from_value(json!({ "type": "user_message", "text": "hi", "queued": false })).unwrap()),
                make_event("s-cp", "tab-small", 2, Payload::AssistantText { text: "hello".into(), block: None }),
                make_event("s-cp", "tab-small", 3, serde_json::from_value(json!({ "type": "turn_completed", "status": "ok" })).unwrap()),
            ],
        );

        // Large log exceeding PROJECTION_BUDGET (1 MiB): ~3500 events * ~450 bytes ≈ 1.5 MiB.
        let p_large = store::log_path("s-cp", "tab-large").unwrap();
        let pad = "a".repeat(320);
        let large_events: Vec<AgentEvent> = (1..=3500)
            .map(|seq| make_event("s-cp", "tab-large", seq, Payload::AssistantText { text: format!("ev-{seq} {pad}"), block: None }))
            .collect();
        write_events(&p_large, &large_events);

        let (agents, api) = setup_agents(&sessions, ws.path());

        // 1. Small log: projection matches full scan (both full budget and tight budget and 0 budget).
        for budget in [checkpoints::PROJECTION_BUDGET, 200, 0] {
            let actual = strip_updated_at(checkpoints::projection(&agents, "tab-small", budget).unwrap());
            let expected = full_scan_projection(&agents, "tab-small", budget);
            assert_eq!(actual, expected, "small log mismatch at budget={budget}");
        }

        // 2. Large log cold: projection & upload match full scan with exact truncation boundary.
        let actual_large = strip_updated_at(checkpoints::projection(&agents, "tab-large", checkpoints::PROJECTION_BUDGET).unwrap());
        let expected_large = full_scan_projection(&agents, "tab-large", checkpoints::PROJECTION_BUDGET);
        assert_eq!(actual_large["truncated"], json!(true));
        assert_eq!(actual_large, expected_large, "large log cold projection must match full scan");

        // 3. Large log incremental append (+15 events, popping old events from front of window).
        let extra: Vec<AgentEvent> = (3501..=3515)
            .map(|seq| make_event("s-cp", "tab-large", seq, Payload::AssistantText { text: format!("appended-{seq} {pad}"), block: None }))
            .collect();
        append_events(&p_large, &extra);
        let actual_appended = strip_updated_at(checkpoints::projection(&agents, "tab-large", checkpoints::PROJECTION_BUDGET).unwrap());
        let expected_appended = full_scan_projection(&agents, "tab-large", checkpoints::PROJECTION_BUDGET);
        assert_eq!(actual_appended, expected_appended, "appended large log must match full scan");
        assert_eq!(actual_appended["events"].as_array().unwrap().last().unwrap()["seq"], json!(3515));

        // 4. Upload decrypted payload matches full scan.
        checkpoints::upload(&agents, "tab-large").unwrap();
        let (_, cp) = api.stored.lock().unwrap().last().unwrap().clone();
        let decrypted = strip_updated_at(decrypt_checkpoint(&agents, "tab-large", &cp));
        assert_eq!(decrypted, expected_appended, "uploaded checkpoint payload must match full scan");

        // 5. Truncation of large log to 3 events resets `truncated` back to false and matches full scan.
        write_events(
            &p_large,
            &[
                make_event("s-cp", "tab-large", 1, Payload::AssistantText { text: "after trunc 1".into(), block: None }),
                make_event("s-cp", "tab-large", 2, Payload::AssistantText { text: "after trunc 2".into(), block: None }),
                make_event("s-cp", "tab-large", 3, Payload::AssistantText { text: "after trunc 3".into(), block: None }),
            ],
        );
        let actual_trunc = strip_updated_at(checkpoints::projection(&agents, "tab-large", checkpoints::PROJECTION_BUDGET).unwrap());
        let expected_trunc = full_scan_projection(&agents, "tab-large", checkpoints::PROJECTION_BUDGET);
        assert_eq!(actual_trunc["truncated"], json!(false));
        assert_eq!(actual_trunc, expected_trunc, "truncated log must match full scan");

        // 6. final_checkpoint uploads every tab with payloads matching full scan.
        api.stored.lock().unwrap().clear();
        assert!(checkpoints::final_checkpoint(&agents, Instant::now() + Duration::from_secs(30)));
        let stored = api.stored.lock().unwrap().clone();
        assert_eq!(stored.len(), 2);
        for (tab_id, cp) in stored {
            let decrypted = strip_updated_at(decrypt_checkpoint(&agents, &tab_id, &cp));
            let expected = full_scan_projection(&agents, &tab_id, checkpoints::PROJECTION_BUDGET);
            assert_eq!(decrypted, expected, "final_checkpoint payload for {tab_id} must match full scan");
        }
    }

    #[test]
    fn checkpoint_retires_lapsed_open_ask_even_on_warm_cached_log() {
        let _home = store::temp_home();
        let ws = tempfile::tempdir().unwrap();
        let now = index::now();
        let sessions: Vec<index::SessionEntry> = vec![
            serde_json::from_value(json!({
                "id": "s-ask",
                "projectPath": ws.path(),
                "cwd": ws.path(),
                "title": "Ask lapse test",
                "created": now,
                "modified": now,
                "tabs": [{
                    "id": "tab-ask",
                    "harness": "claude",
                    "model": "claude-sonnet-4-6",
                    "permissionMode": "manual",
                    "created": now,
                    "modified": now,
                }]
            }))
            .unwrap(),
        ];

        let p = store::log_path("s-ask", "tab-ask").unwrap();
        write_events(&p, &[make_event("s-ask", "tab-ask", 1, Payload::AssistantText { text: "starting".into(), block: None })]);
        let (agents, _) = setup_agents(&sessions, ws.path());

        // Populate warm cache.
        let warm = checkpoints::projection(&agents, "tab-ask", checkpoints::PROJECTION_BUDGET).unwrap();
        assert_eq!(warm["events"].as_array().unwrap().len(), 1);

        // Append an open permission request whose live runtime has no pending ask -> must retire as Lapsed.
        append_events(
            &p,
            &[make_event(
                "s-ask",
                "tab-ask",
                2,
                serde_json::from_value(json!({
                    "type": "permission_requested",
                    "requestId": "req-lapsed",
                    "toolUseId": "tu-1",
                    "toolName": "Bash",
                    "input": { "command": "echo hi" },
                    "options": []
                }))
                .unwrap(),
            )],
        );
        let after = strip_updated_at(checkpoints::projection(&agents, "tab-ask", checkpoints::PROJECTION_BUDGET).unwrap());
        let events = after["events"].as_array().unwrap();
        assert!(
            events.iter().any(|ev| ev["payload"]["type"] == "permission_decided" && ev["payload"]["requestId"] == "req-lapsed"),
            "warm checkpoint must retire lapsed open asks: {events:?}"
        );
        let expected = full_scan_projection(&agents, "tab-ask", checkpoints::PROJECTION_BUDGET);
        assert_eq!(after, expected);
    }

    #[test]
    fn concurrent_append_and_tabs_broadcast_stays_monotonic() {
        let _home = store::temp_home();
        let ws = tempfile::tempdir().unwrap();
        let now = index::now();
        let sessions: Vec<index::SessionEntry> = (0..5)
            .map(|i| {
                serde_json::from_value(json!({
                    "id": format!("s-conc-{i}"),
                    "projectPath": ws.path(),
                    "cwd": ws.path(),
                    "title": format!("Conc {i}"),
                    "created": now,
                    "modified": now,
                    "tabs": [{
                        "id": format!("tab-conc-{i}"),
                        "harness": "claude",
                        "model": "claude-sonnet-4-6",
                        "permissionMode": "manual",
                        "created": now,
                        "modified": now,
                    }]
                }))
                .unwrap()
            })
            .collect();
        let p0 = store::log_path("s-conc-0", "tab-conc-0").unwrap();
        write_events(&p0, &[make_event("s-conc-0", "tab-conc-0", 1, Payload::AssistantText { text: "init".into(), block: None })]);
        let (agents, _) = setup_agents(&sessions, ws.path());

        let done = Arc::new(AtomicBool::new(false));
        let done_w = done.clone();
        let p_w = p0.clone();
        let writer = std::thread::spawn(move || {
            for seq in 2..=60u64 {
                append_events(&p_w, &[make_event("s-conc-0", "tab-conc-0", seq, Payload::AssistantText { text: format!("tick {seq}"), block: None })]);
                std::thread::sleep(Duration::from_millis(1));
            }
            done_w.store(true, Ordering::Release);
        });

        let mut last = 1u64;
        while !done.load(Ordering::Acquire) {
            let tabs = agents.tabs();
            let seq = tabs.iter().find(|t| t.tab_id == "tab-conc-0").unwrap().last_seq;
            assert!(seq >= last, "tabs() last_seq regressed: {seq} < {last}");
            let single = agents.tab("tab-conc-0").unwrap().last_seq;
            assert!(single >= seq, "tab() last_seq regressed: {single} < {seq}");
            last = single;
        }
        writer.join().unwrap();
        assert_eq!(agents.tab("tab-conc-0").unwrap().last_seq, 60);
    }
}
