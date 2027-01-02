//! The deliberately small paired-device application RPC.
//!
//! Hosted services only move ciphertext. This module resolves public session
//! and tab identifiers against local state on every operation, and it never
//! returns a checkout path, pane id, or process handle to the phone.

use crate::paths::Canonical;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose, Engine as _};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::local_runtime::mobile::model::{AccountMirror, DeviceEntry, DeviceProvenance, DeviceScope};
use super::send_ids::{Reply, SendIds, SendKey, ID_REUSED, STILL_SENDING};
use crate::local_runtime::mobile::Repeat;
use super::latest_worker::LatestWorker;
use super::sync_cache::{ConnectionSyncCache, Reader, Stopped, SyncCache, Verified, Wanted, WANTED_EVERY};
use super::wire::{megabytes, ReplyLimits, Transport, Wire};
use super::PhoneHost;
use crate::events::{AgentEvent, Payload};
use crate::store::index::{self, SessionEntry, TabEntry};
use crate::sink::{EventSink, ListenerId};
use crate::{store, summaries};

/// The account this computer's phones were paired under (`account.json`),
/// as the window's pairing registry keeps it.
fn account_mirror() -> Result<Option<AccountMirror>> {
    store::read_json(&store::root()?.join("account.json"))
}

const NOTES_LIMIT: usize = 1_000;
const NOTE_BYTES_LIMIT: usize = 16 * 1024;
const INPUT_BYTES_LIMIT: usize = 64 * 1024;
const ATTACHMENT_BYTES_LIMIT: usize = 5 * 1024 * 1024;
const ATTACHMENT_COUNT_LIMIT: usize = 8;
/// Upper bound for a single resumable chunked mobile upload (2 GiB).
const MAX_RESUMABLE_ATTACHMENT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Maximum concurrent unattached staged uploads per session.
const MAX_STAGED_UPLOADS_PER_SESSION: usize = 32;
/// Maximum total declared bytes across unattached staged uploads in one session (4 GiB).
const MAX_STAGED_BYTES_PER_SESSION: u64 = 4 * 1024 * 1024 * 1024;
/// Maximum raw bytes accepted in a single `attachments.uploadChunk` RPC.
const MAX_UPLOAD_CHUNK_BYTES: usize = 1024 * 1024;
/// Retention window for unfinished `.uploads` staging files before cleanup.
const UPLOAD_STALE_SECS: u64 = 24 * 60 * 60;
const CHAT_MEDIA_TOKEN_CACHE_LIMIT: usize = 512;
const NOTIFICATION_LIMIT: usize = 512;
const TAIL_EVENT_LIMIT: usize = 5_000;
const WORKSPACE_FILES_CACHE_LIMIT: usize = 16;

static NEXT_FS_PEER_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Structured RPC error preserved through `phone::error_response`, so codes
/// such as `path_forbidden`, `not_found`, `conflict`, and `too_large` reach
/// the mobile client intact.
#[derive(Debug)]
pub(crate) struct PhoneRpcError(pub(crate) crate::remote::protocol::RpcError);

impl std::fmt::Display for PhoneRpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0.message)
    }
}

impl std::error::Error for PhoneRpcError {}

pub(super) fn map_rpc<T>(result: std::result::Result<T, crate::remote::protocol::RpcError>) -> Result<T> {
    result.map_err(|error| anyhow::Error::new(PhoneRpcError(error)))
}
// What one encrypted text frame carries on a direct connection: 6 MiB for the
// entire serialized RPC response, including its envelope. No transcript reply
// is larger on any transport; on Relay a page is held to one Relay frame.
const TAIL_RESPONSE_BYTES_LIMIT: usize = Transport::Direct.text_plaintext_limit();
/// How long a connection waits for the runtime to register or check it.
const RUNTIME_CALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Runtime calls block on a local socket for up to two minutes. They run on
/// the blocking pool, so a stalled runtime cannot hold the async workers that
/// Relay's control channel also runs on (#666, #661).
pub(crate) async fn off_runtime<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(work).await.context("a paired-device runtime call stopped")?
}

/// `off_runtime` for a call that may be abandoned: one that changes nothing,
/// or whose result undoes itself when dropped, as a `MobileConnection` does.
async fn off_runtime_within<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::time::timeout(RUNTIME_CALL_TIMEOUT, off_runtime(work)).await.map_err(|_| {
        anyhow!(super::RuntimeUnanswered)
            .context(format!("The local runtime did not answer within {} s.", RUNTIME_CALL_TIMEOUT.as_secs()))
    })?
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MobileNotification {
    seq: u64,
    epoch: String,
    title: String,
    body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tab_id: Option<String>,
    /// What the notice is about (#990), for a phone that chooses which it is sent.
    kind: NoticeKind,
    /// The session's title as the Mac shows it, when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_title: Option<String>,
    /// For a `question` the phone can answer from the notice alone: one
    /// question, one answer from its options. `body` is then the question
    /// exactly, the key `questions.respond` takes it by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    question: Option<QuestionNotice>,
    /// For an `approval`: what `permission.respond` takes besides the option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approval: Option<ApprovalNotice>,
    /// For a `bot_question`. Its `sessionId` and `tabId` name the bot's home
    /// chat, so a phone that does not know the kind opens that chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bot_question: Option<BotQuestionNotice>,
    /// For a `run_approval_gate` (PRO-639): which orchestrator run is waiting
    /// for plan approval.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    run: Option<RunApprovalNotice>,
}

/// The kinds of notice a phone can be sent (#990). A phone's filter names
/// them by these words; one it names that is not here matches nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum NoticeKind {
    Question,
    Approval,
    Finished,
    Failed,
    UsageLimit,
    PrChecksFailed,
    PrMerged,
    /// A bot asks its owner a question on one of its work items (PRO-479).
    BotQuestion,
    /// An orchestrator run is waiting at its plan approval gate (PRO-639).
    RunApprovalGate,
}

impl NoticeKind {
    fn name(self) -> &'static str {
        match self {
            Self::Question => "question",
            Self::Approval => "approval",
            Self::Finished => "finished",
            Self::Failed => "failed",
            Self::UsageLimit => "usage_limit",
            Self::PrChecksFailed => "pr_checks_failed",
            Self::PrMerged => "pr_merged",
            Self::BotQuestion => "bot_question",
            Self::RunApprovalGate => "run_approval_gate",
        }
    }

    /// Whether the notice waits on the person: what `needsMe` sends.
    fn needs_me(self) -> bool {
        matches!(self, Self::Question | Self::Approval | Self::BotQuestion | Self::RunApprovalGate)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionNotice {
    request_id: String,
    options: Vec<QuestionNoticeOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionNoticeOption {
    label: String,
}

/// The option ids an `approval` notice's Allow and Deny answer with
/// (`permission.respond`); a request that offers other ids has no `approval`.
const APPROVAL_ALLOW: &str = "allow";
const APPROVAL_DENY: &str = "deny";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalNotice {
    request_id: String,
}

/// For a `bot_question` (PRO-479): which question of which bot's item, and its
/// answers, so the phone opens it as a sheet or answers it from the notice
/// with `bots.answer`, the way the app answers it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotQuestionNotice {
    bot_id: String,
    number: u64,
    /// The question's id, or when it was asked for one an older build asked: `bots.answer`'s `question`.
    question: String,
    answers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recommended: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunApprovalNotice {
    run_id: String,
}

/// The notices a phone asked for (#990). Kept on the active subscription for
/// live WebSocket delivery and persisted on the paired device entry (`devices.json`)
/// so offline APNs/FCM cloud pushes respect the phone's choices too. No filter
/// sends every notice, as before there were filters.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotificationFilter {
    /// The kinds sent for a session that passes `sessions`; absent, every kind.
    #[serde(default)]
    kinds: Option<Vec<String>>,
    /// Absent, every session.
    #[serde(default)]
    sessions: Option<SessionScope>,
    /// One session's own choice, over `kinds` and `sessions` both.
    #[serde(default)]
    overrides: HashMap<String, SessionOverride>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "scope", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum SessionScope {
    All,
    Only { ids: Vec<String> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum SessionOverride {
    /// Only what waits on the person: questions and approvals.
    NeedsMe,
    /// Every kind, whatever `kinds` and `sessions` say.
    Everything,
    /// Nothing.
    Mute,
}

impl NotificationFilter {
    fn to_persisted(&self) -> crate::local_runtime::mobile::model::DeviceNotificationFilter {
        use crate::local_runtime::mobile::model::{
            DeviceNotificationFilter, DeviceNotificationSessionOverride,
            DeviceNotificationSessionScope,
        };
        DeviceNotificationFilter {
            kinds: self.kinds.clone(),
            sessions: self.sessions.as_ref().map(|scope| match scope {
                SessionScope::All => DeviceNotificationSessionScope::All,
                SessionScope::Only { ids } => {
                    DeviceNotificationSessionScope::Only { ids: ids.clone() }
                }
            }),
            overrides: self
                .overrides
                .iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        match v {
                            SessionOverride::NeedsMe => DeviceNotificationSessionOverride::NeedsMe,
                            SessionOverride::Everything => {
                                DeviceNotificationSessionOverride::Everything
                            }
                            SessionOverride::Mute => DeviceNotificationSessionOverride::Mute,
                        },
                    )
                })
                .collect(),
        }
    }

    fn admits(&self, notification: &MobileNotification) -> bool {
        let session = notification.session_id.as_deref();
        match session.and_then(|id| self.overrides.get(id)) {
            Some(SessionOverride::Mute) => return false,
            Some(SessionOverride::Everything) => return true,
            Some(SessionOverride::NeedsMe) => return notification.kind.needs_me(),
            None => {}
        }
        let in_scope = match &self.sessions {
            // Bots' questions and orchestrator run approval gates are not scoped to a single session.
            _ if matches!(notification.kind, NoticeKind::BotQuestion | NoticeKind::RunApprovalGate) => true,
            None | Some(SessionScope::All) => true,
            Some(SessionScope::Only { ids }) => session.is_some_and(|id| ids.iter().any(|only| only == id)),
        };
        in_scope && self.kinds.as_ref().is_none_or(|kinds| kinds.iter().any(|kind| kind == notification.kind.name()))
    }
}

fn admitted(filter: Option<&NotificationFilter>, notification: &MobileNotification) -> bool {
    filter.is_none_or(|filter| filter.admits(notification))
}

/// What a tab's open turn has met that its end is told by (#990).
#[derive(Debug, Default)]
struct TurnNotes {
    /// Its usage limit was noticed: reported again, it is not news again.
    limited: bool,
    /// A failure met before the turn ended, which an aborted end is down to.
    failure: Option<crate::recovery::RecoveryKind>,
    /// `failure` is a non-fatal error's: the agent's carrying on after it
    /// (`carries_on`) shows the turn got past it, and clears it.
    passing: bool,
}

/// What an agent does only while its turn goes on: after a non-fatal error,
/// the error did not end it.
fn carries_on(payload: &Payload) -> bool {
    matches!(payload, Payload::AssistantText { .. } | Payload::Reasoning { .. } | Payload::ToolCallStarted { .. }
        | Payload::ToolCallCompleted { .. } | Payload::FileEdits { .. } | Payload::ModelRequestStarted)
}

/// The filter a connection's latest `notifications.subscribe` named, and that
/// subscription's id: `notifications.event`, sent to every connection, is
/// held to it too. Unsubscribing that subscription clears it.
type ConnectionFilter = Arc<Mutex<Option<(String, NotificationFilter)>>>;

struct MobileClient {
    device_id: String,
    sender: mpsc::Sender<Value>,
    overflowed: Arc<std::sync::atomic::AtomicBool>,
    health_wake: Arc<tokio::sync::Notify>,
    filter: ConnectionFilter,
    invalidations: Arc<super::Invalidations>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NotificationBroadcast {
    live_clients: usize,
    admitted_clients: usize,
    overflowed_clients: usize,
    live_device_ids: Vec<String>,
}

pub(crate) type OfflinePushTargetChecker =
    Arc<dyn Fn(&[String], &super::cloud_push::CloudPushEvent) -> bool + Send + Sync>;

/// How long after a turn lost its connection it is known whether the chat goes on by itself.
const UNTIL_KNOWN: Duration = if cfg!(test) { Duration::from_millis(300) } else { Duration::from_secs(3) };
/// How often it is looked whether it did.
const LOOK_AGAIN: Duration = if cfg!(test) { Duration::from_millis(50) } else { Duration::from_secs(2) };

pub(crate) struct MobileRuntime {
    sink: OnceLock<Arc<dyn EventSink>>,
    clients: Mutex<HashMap<String, MobileClient>>,
    notifications: Mutex<VecDeque<MobileNotification>>,
    notification_epoch: String,
    notification_seq: std::sync::atomic::AtomicU64,
    /// Questions and permission requests already noticed, by `session/tab`
    /// and request id: an ask published again (a reconciliation) is not news
    /// again. Ids are only a tab's own (ACP's `acp:{n}` and Codex's bare
    /// numbers count from one in each agent process), so a tab's are
    /// forgotten when its next turn starts: a restarted agent asks anew.
    asked: Mutex<VecDeque<(String, String)>>,
    /// What each tab's turn has met since it began, by `session/tab`.
    turns: Mutex<HashMap<String, TurnNotes>>,
    /// Lost connections not told yet, by number: see [`Self::hold`].
    held: Mutex<HashMap<u64, MobileNotification>>,
    /// Pipeline news already sent, by `engine::PhoneNotice::key`. Held in
    /// memory only: news from before `started` is not sent at all, as an
    /// earlier run of the app may have sent it.
    pipeline_notices: Mutex<VecDeque<String>>,
    /// Bots' questions already noticed, by bot, item and question (PRO-479).
    /// Only questions asked since `started` are noticed at all.
    bot_notices: Mutex<VecDeque<String>>,
    /// Orchestrator run approval gates already noticed, by `run_id/state`.
    run_notices: Mutex<VecDeque<String>>,
    /// Whether Bots was on when last looked at: a change tells phones to read
    /// their capabilities again.
    bots_on: std::sync::atomic::AtomicBool,
    started: chrono::DateTime<Utc>,
    notes: Mutex<()>,
    /// Shared by every connection: the retry of a send whose reply was lost
    /// comes over the connection that replaced the one that dropped (#675).
    send_ids: SendIds,
    /// Verified transcript checkpoints shared across reconnecting and concurrent
    /// mobile connections so reconnects resume from SHA-256 midstates instead of
    /// re-reading and re-hashing full JSONL logs from byte 0.
    sync_cache: Arc<SyncCache>,
    /// The desktop's own Codex model list, so a phone choosing a model for a
    /// new session sees what the new-session view offers.
    codex_models: OnceLock<Arc<crate::harness::codex::models::Cache>>,
    /// Metadata-only APNs/FCM cloud push hook fired for published notifications
    /// whenever no live client is attached, any attached client's filter admits it,
    /// or an offline paired device wants it.
    cloud_push: OnceLock<Arc<dyn Fn(super::cloud_push::CloudPushEvent) + Send + Sync>>,
    /// Optional hook to check whether any paired device NOT currently connected
    /// wants a notification (e.g. an offline iPad when a live iPhone muted it).
    offline_push_targets: OnceLock<OfflinePushTargetChecker>,
    /// Host-side workspace transfer job manager (PRO-637): packs and streams
    /// host-to-host without ever sending raw bundles through the phone.
    transfers: Arc<super::phase2_fleet_transfer::TransferManager>,
    /// Host-side full-duplex voice session manager (PRO-642).
    voice: Arc<super::phase4_stats_previews_voice::VoiceSessionManager>,
    /// Bounded latest-frame cache for read-only visual snapshots (PRO-643).
    visual_frames: Arc<super::phase4_stats_previews_voice::VisualFrameCache>,
    /// Local stats usage store (PRO-643).
    stats_store: Arc<crate::stats::StatsUsageStore>,
    /// Optional desktop hook for cloud Team Artifacts (PRO-641).
    team_artifacts_provider: OnceLock<Arc<dyn super::phase4_artifacts_customizations::TeamArtifactProvider>>,
    /// Optional desktop hook for host app updater (PRO-641).
    updater_provider: OnceLock<Arc<dyn super::phase4_host_admin::UpdaterProvider>>,
    /// Optional desktop hook for on-demand visual snapshot capture (PRO-643).
    visual_snapshot_provider: OnceLock<Arc<dyn super::phase4_stats_previews_voice::VisualSnapshotProvider>>,
}

impl MobileRuntime {
    pub(crate) fn new() -> Self {
        Self {
            sink: OnceLock::new(),
            clients: Mutex::new(HashMap::new()),
            notifications: Mutex::new(VecDeque::new()),
            notification_epoch: Uuid::new_v4().to_string(),
            notification_seq: std::sync::atomic::AtomicU64::new(0),
            asked: Mutex::new(VecDeque::new()),
            turns: Mutex::new(HashMap::new()),
            held: Mutex::new(HashMap::new()),
            pipeline_notices: Mutex::new(VecDeque::new()),
            bot_notices: Mutex::new(VecDeque::new()),
            run_notices: Mutex::new(VecDeque::new()),
            bots_on: std::sync::atomic::AtomicBool::new(crate::bots::enabled()),
            started: Utc::now(),
            notes: Mutex::new(()),
            send_ids: SendIds::new(),
            sync_cache: Arc::new(SyncCache::default()),
            codex_models: OnceLock::new(),
            cloud_push: OnceLock::new(),
            offline_push_targets: OnceLock::new(),
            transfers: Arc::new(super::phase2_fleet_transfer::TransferManager::new()),
            voice: Arc::new(super::phase4_stats_previews_voice::VoiceSessionManager::new()),
            visual_frames: Arc::new(super::phase4_stats_previews_voice::VisualFrameCache::new()),
            stats_store: Arc::new(crate::stats::StatsUsageStore::default()),
            team_artifacts_provider: OnceLock::new(),
            updater_provider: OnceLock::new(),
            visual_snapshot_provider: OnceLock::new(),
        }
    }

    pub(super) fn sync_cache(&self) -> Arc<SyncCache> {
        self.sync_cache.clone()
    }

    pub(super) fn transfers(&self) -> &Arc<super::phase2_fleet_transfer::TransferManager> {
        &self.transfers
    }

    pub(super) fn voice(&self) -> &Arc<super::phase4_stats_previews_voice::VoiceSessionManager> {
        &self.voice
    }

    pub(super) fn visual_frames(&self) -> &Arc<super::phase4_stats_previews_voice::VisualFrameCache> {
        &self.visual_frames
    }

    pub(super) fn stats_store(&self) -> &Arc<crate::stats::StatsUsageStore> {
        &self.stats_store
    }

    pub(super) fn team_artifacts_provider(
        &self,
    ) -> Option<&Arc<dyn super::phase4_artifacts_customizations::TeamArtifactProvider>> {
        self.team_artifacts_provider.get()
    }

    pub(super) fn updater_provider(
        &self,
    ) -> Option<&Arc<dyn super::phase4_host_admin::UpdaterProvider>> {
        self.updater_provider.get()
    }

    pub(super) fn visual_snapshot_provider(
        &self,
    ) -> Option<&Arc<dyn super::phase4_stats_previews_voice::VisualSnapshotProvider>> {
        self.visual_snapshot_provider.get()
    }

    pub(crate) fn attach_models(&self, cache: Arc<crate::harness::codex::models::Cache>) {
        let _ = self.codex_models.set(cache);
    }

    pub(crate) fn attach_cloud_push(
        &self,
        sender: Arc<dyn Fn(super::cloud_push::CloudPushEvent) + Send + Sync>,
    ) {
        let _ = self.cloud_push.set(sender);
    }

    pub(crate) fn attach_offline_push_targets(&self, checker: OfflinePushTargetChecker) {
        let _ = self.offline_push_targets.set(checker);
    }

    pub(crate) fn configure(self: &Arc<Self>, sink: Arc<dyn EventSink>) -> Result<()> {
        self.sink.set(sink.clone()).map_err(|_| anyhow!("mobile runtime was already configured"))?;
        // The sidebar's order and the cloud pins: what the phone's Pinned section lists (#1403).
        for event in ["tab_status", "session_created", "session_updated", crate::session_ops::SESSION_DELETED_EVENT, "sidebar_order_changed", store::cloud_pins::CHANGED] {
            let runtime = Arc::downgrade(self);
            sink.listen(event, Box::new(move |_| {
                if let Some(runtime) = runtime.upgrade() { runtime.broadcast_sessions_changed(); }
            }));
        }
        let runtime = Arc::downgrade(self);
        sink.listen(crate::local_runtime::mobile::QUEUE_CHANGED, Box::new(move |_| {
            if let Some(runtime) = runtime.upgrade() { runtime.invalidate(super::Invalidation::MessageQueue); }
        }));
        // The bots (PRO-479 / PRO-638): a phone reads them again when they,
        // their list, brief, memory, suggestions or handoffs change, and is
        // told of each question newly asked of the owner.
        for event in [
            "bots_changed",
            crate::bots::items::EVENT,
            crate::bots::brief::EVENT,
            crate::bots::suggestions::CHANGED_EVENT,
            crate::bots::changes::EVENT,
            crate::bots::handoffs::EVENT,
        ] {
            let runtime = Arc::downgrade(self);
            sink.listen(event, Box::new(move |payload| {
                let Some(runtime) = runtime.upgrade() else { return };
                runtime.invalidate(super::Invalidation::Bots);
                if event != crate::bots::items::EVENT { return; }
                let Some(bot) = serde_json::from_str::<Value>(payload).ok().and_then(|payload| payload["botId"].as_str().map(str::to_owned)) else { return };
                // Off the writer's thread: it announces the change under its list's lock.
                let weak = Arc::downgrade(&runtime);
                let spawned = std::thread::Builder::new().name("bot-notices".into()).spawn(move || {
                    let Some(runtime) = weak.upgrade() else { return };
                    for notification in runtime.bot_notifications(&bot) {
                        runtime.publish(runtime.sink.get().map(|sink| &**sink), notification);
                    }
                });
                if let Err(error) = spawned { log::warn!("notice a bot's questions: {error}"); }
            }));
        }
        // Live Swarm board & Orchestrator Runs (PRO-639): coalesce rapid bursts
        // onto atomic invalidation bits so the 128-message outbound queue never overflows.
        let runtime = Arc::downgrade(self);
        sink.listen(crate::swarm_board::SWARM_BOARD_EVENT, Box::new(move |_| {
            if let Some(runtime) = runtime.upgrade() {
                runtime.invalidate(super::Invalidation::Swarm);
            }
        }));
        let runtime = Arc::downgrade(self);
        sink.listen(crate::orchestration::RUN_EVENT, Box::new(move |payload| {
            let Some(runtime) = runtime.upgrade() else { return };
            runtime.invalidate(super::Invalidation::Runs);
            if let Some(notification) = runtime.run_approval_notification(payload) {
                runtime.publish(runtime.sink.get().map(|sink| &**sink), notification);
            }
        }));
        // Read-only visual snapshot cache fed by desktop browser/simulator frames (PRO-643).
        let runtime = Arc::downgrade(self);
        sink.listen("browser_frame", Box::new(move |payload| {
            if let Some(runtime) = runtime.upgrade() {
                runtime.visual_frames.ingest_browser_frame_payload(payload);
            }
        }));
        #[cfg(feature = "desktop")]
        {
            let runtime = Arc::downgrade(self);
            crate::browser::set_visual_frame_hook(Arc::new(move |page_id, format, data_b64, width, height| {
                if let Some(runtime) = runtime.upgrade() {
                    let mime_type = if format == "png" { "image/png" } else { "image/jpeg" };
                    let raw_size = (data_b64.len() / 4) * 3;
                    runtime.visual_frames.put(super::phase4_stats_previews_voice::CachedVisualFrame {
                        source: super::phase4_stats_previews_voice::VisualSource::Browser,
                        target_id: page_id.to_string(),
                        label: format!("Browser {page_id}"),
                        mime_type: mime_type.into(),
                        width: (width > 0).then_some(width),
                        height: (height > 0).then_some(height),
                        data_base64: data_b64.to_string(),
                        raw_size_bytes: raw_size,
                        captured_at: Utc::now().to_rfc3339(),
                    });
                }
            }));
        }
        let runtime = Arc::downgrade(self);
        sink.listen("simulator_frame", Box::new(move |payload| {
            if let Some(runtime) = runtime.upgrade() {
                runtime.visual_frames.ingest_simulator_frame_payload(payload);
            }
        }));
        // Bots switched on or off: what a phone is offered changes with it.
        for event in ["experimental_settings_changed", "settings_file_changed", "bots_changed"] {
            let runtime = Arc::downgrade(self);
            sink.listen(event, Box::new(move |_| {
                if let Some(runtime) = runtime.upgrade() { runtime.watch_bots_switch(crate::bots::enabled()); }
            }));
        }
        // An issue's pipeline, written: the session list carries where it stands, and
        // its checks failing, its being ready to merge and its merge are news (#990).
        let runtime = Arc::downgrade(self);
        sink.listen(crate::issue_pipeline::host::CHANGED, Box::new(move |payload| {
            let Some(runtime) = runtime.upgrade() else { return };
            // One pending says all a burst of writes would (`Invalidations`).
            runtime.broadcast_sessions_changed();
            let Ok(pipeline) = serde_json::from_str::<crate::issue_pipeline::Pipeline>(payload) else { return };
            // Only a merge or a wait on a person can be news: every other write reads no session.
            use crate::issue_pipeline::{needs_person, State};
            if pipeline.pr.is_none() || !(pipeline.state == State::Merged || needs_person(&pipeline)) { return; }
            let author = index::get(&pipeline.author.session_id).ok().map(|session| session.title);
            let Some(notice) = crate::issue_pipeline::engine::phone_notice(&pipeline, author.as_deref(), Utc::now()) else { return };
            if let Some(notification) = runtime.pipeline_notification(notice, author) {
                runtime.publish(runtime.sink.get().map(|sink| &**sink), notification);
            }
        }));
        Ok(())
    }

    #[cfg(test)]
    fn register_client(&self, id: &str, outbound: mpsc::Sender<Value>, overflowed: Arc<std::sync::atomic::AtomicBool>, filter: ConnectionFilter, invalidations: Arc<super::Invalidations>) {
        self.register_client_with_wake(id, id, outbound, overflowed, Arc::new(tokio::sync::Notify::new()), filter, invalidations);
    }

    #[allow(clippy::too_many_arguments)]
    fn register_client_with_wake(&self, id: &str, device_id: &str, outbound: mpsc::Sender<Value>, overflowed: Arc<std::sync::atomic::AtomicBool>, health_wake: Arc<tokio::sync::Notify>, filter: ConnectionFilter, invalidations: Arc<super::Invalidations>) {
        self.clients.lock().unwrap().insert(id.into(), MobileClient { device_id: device_id.into(), sender: outbound, overflowed, health_wake, filter, invalidations });
    }

    fn unregister_client(&self, id: &str) {
        self.clients.lock().unwrap().remove(id);
    }

    #[cfg(test)]
    pub(crate) fn broadcast_for_test(&self, value: Value) {
        self.broadcast(value);
    }

    fn broadcast(&self, value: Value) {
        self.clients
            .lock()
            .unwrap()
            .retain(|_, client| {
                if client.sender.try_send(value.clone()).is_ok() { true } else {
                    client.overflowed.store(true, std::sync::atomic::Ordering::SeqCst);
                    client.health_wake.notify_waiters();
                    false
                }
            });
    }

    /// `notifications.event` to each connection whose subscription's filter
    /// admits it; to every connection that named none, as before filters.
    /// Returns both how many live mobile connections remain attached after
    /// pruning closed/overflowed clients and how many of them admitted this
    /// notification.
    fn broadcast_notification(&self, notification: &MobileNotification) -> NotificationBroadcast {
        let value = json!({ "method": "notifications.event", "params": notification });
        let mut clients = self.clients.lock().unwrap();
        let mut admitted_clients = 0usize;
        let mut overflowed_clients = 0usize;
        clients.retain(|_, client| {
            if client.sender.is_closed() {
                return false;
            }
            if !admitted(client.filter.lock().unwrap().as_ref().map(|(_, filter)| filter), notification) {
                return true;
            }
            if client.sender.try_send(value.clone()).is_ok() {
                admitted_clients += 1;
                true
            } else {
                overflowed_clients += 1;
                client.overflowed.store(true, std::sync::atomic::Ordering::SeqCst);
                client.health_wake.notify_waiters();
                false
            }
        });
        let live_device_ids: Vec<String> = clients.values().map(|c| c.device_id.clone()).collect();
        NotificationBroadcast {
            live_clients: clients.len(),
            admitted_clients,
            overflowed_clients,
            live_device_ids,
        }
    }

    /// Every connection is told once, however many come before it reads it (#1282).
    fn invalidate(&self, which: super::Invalidation) {
        self.clients.lock().unwrap().retain(|_, client| {
            if client.sender.is_closed() { return false; }
            client.invalidations.raise(which);
            true
        });
    }

    pub(crate) fn broadcast_sessions_changed(&self) {
        self.invalidate(super::Invalidation::Sessions);
    }

    pub(crate) fn broadcast_settings_changed(&self) {
        self.invalidate(super::Invalidation::Settings);
    }

    /// The desktop attached to a runtime: what each phone may be offered
    /// comes from it (#730). A connection admitted by the attachment it
    /// replaced checks that attachment before it sends this, finds it gone
    /// and closes, so its phone connects again and asks afresh; one admitted
    /// by this attachment passes it on, and its phone asks again.
    pub(crate) fn broadcast_capabilities_changed(&self) {
        self.invalidate(super::Invalidation::Capabilities);
    }

    pub(crate) fn capture_agent_event(manager: &Arc<PhoneHost>, payload: &str) {
        let this = &manager.mobile;
        let Ok(event) = serde_json::from_str::<AgentEvent>(payload) else { return };
        // Live transcript events are streamed per subscribed tab via `session.subscribe`;
        // broadcasting unsubscribed `session.event` frames floods every phone's bounded
        // `OUTBOUND_QUEUE` under streaming load and triggers `Fault::FellBehind`.
        this.broadcast_sessions_changed();
        let Some(notification) = this.agent_notification(&event, || index::get(&event.session_id).ok().map(|session| (session.title, session.cwd))) else { return };
        if notification.kind == NoticeKind::Failed && crate::session_recovery::cut_off::connection_lost(&event.payload) {
            return Self::hold(manager, event.session_id, event.tab_id, notification);
        }
        this.publish(manager.sink().map(|sink| &**sink), notification);
    }

    /// Keep back that a turn lost its connection: the chat may go on by itself
    /// in a moment, and then nobody has to come. When it does is known just
    /// after the turn ended. Sent when it does not, when it gives up, and when
    /// that cannot be told: rather one notice too many than none.
    fn hold(manager: &Arc<PhoneHost>, session_id: String, tab_id: String, notification: MobileNotification) {
        let seq = notification.seq;
        manager.mobile.held.lock().unwrap().insert(seq, notification);
        let host = Arc::downgrade(manager);
        let watch = move || {
            let mut goes_on = false;
            std::thread::sleep(UNTIL_KNOWN);
            loop {
                let Some(host) = host.upgrade() else { return };
                let tab = index::get(&session_id).ok().and_then(|session| session.tab(&tab_id).cloned());
                match tab {
                    Some(tab) if tab.goes_on_by_itself(Utc::now().timestamp_millis()) => goes_on = true,
                    // It went on, or a person took it up.
                    Some(tab) if goes_on && tab.status != crate::store::index::TabStatus::Waiting => {
                        host.mobile.held.lock().unwrap().remove(&seq);
                        return;
                    }
                    _ => return host.mobile.release(&host, Some(seq)),
                }
                drop(host);
                std::thread::sleep(LOOK_AGAIN);
            }
        };
        if let Err(error) = std::thread::Builder::new().name("phone-held-notice".into()).spawn(watch) {
            log::warn!("hold a notice for the phone: {error}");
            manager.mobile.release(manager, Some(seq));
        }
    }

    /// Send what is held: the one numbered `seq`, or all of it when the host ends.
    pub(crate) fn release(&self, manager: &PhoneHost, seq: Option<u64>) {
        let mut held: Vec<MobileNotification> = {
            let mut held = self.held.lock().unwrap();
            match seq { Some(seq) => held.remove(&seq).into_iter().collect(), None => std::mem::take(&mut *held).into_values().collect() }
        };
        held.sort_by_key(|notification| notification.seq);
        for mut notification in held {
            // Numbered as it is sent, so a phone that saw later ones does not miss it.
            notification.seq = self.next_seq();
            self.publish(manager.sink().map(|sink| &**sink), notification);
        }
    }

    fn next_seq(&self) -> u64 {
        self.notification_seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
    }

    fn notification(&self, kind: NoticeKind, title: String, body: String, session_id: &str, tab_id: &str, session_title: Option<String>) -> MobileNotification {
        MobileNotification {
            seq: self.next_seq(),
            epoch: self.notification_epoch.clone(),
            title,
            body,
            session_id: Some(session_id.to_string()),
            tab_id: Some(tab_id.to_string()),
            kind,
            session_title,
            question: None,
            approval: None,
            bot_question: None,
            run: None,
        }
    }

    /// The notice an agent event makes, if it makes one (#990). `session` reads
    /// the title and working folder only for an event that makes a notice.
    fn agent_notification(&self, event: &AgentEvent, session: impl FnOnce() -> Option<(String, String)>) -> Option<MobileNotification> {
        let session = std::cell::LazyCell::new(session);
        let tab_key = format!("{}/{}", event.session_id, event.tab_id);
        let (kind, body, question, approval) = match &event.payload {
            Payload::TurnStarted { .. } => {
                self.turns.lock().unwrap().remove(&tab_key);
                self.asked.lock().unwrap().retain(|(tab, _)| *tab != tab_key);
                return None;
            }
            Payload::QuestionsAsked { request_id, questions, .. } => {
                if !self.first_ask(&tab_key, request_id) { return None; }
                let body = match questions.as_slice() {
                    [] => "An agent has a question for you.".to_string(),
                    [one] => collapse_notification_text(&one.question),
                    [first, rest @ ..] => collapse_notification_text(&format!("{} (and {} more)", first.question, rest.len())),
                };
                // Answerable from the notice: one question, one of its options,
                // and the body is its text exactly, which is the answer's key.
                let question = match questions.as_slice() {
                    [one] if !one.multi_select && !one.options.is_empty() && body == one.question => Some(QuestionNotice {
                        request_id: request_id.clone(),
                        options: one.options.iter().map(|option| QuestionNoticeOption { label: option.label.clone() }).collect(),
                    }),
                    _ => None,
                };
                (NoticeKind::Question, body, question, None)
            }
            Payload::PermissionRequested { request_id, tool_name, input, title, description, options, cwd, reason, .. } => {
                if !self.first_ask(&tab_key, request_id) { return None; }
                // Only known shell-command tools expose `input.command` as "Run: ..."; other tools (such as MCP tools
                // whose schema happens to accept a `command` field) keep their own title and are answered in the session.
                let is_shell_tool = matches!(
                    tool_name.trim().to_ascii_lowercase().as_str(),
                    "bash" | "shell" | "shell_command" | "exec" | "exec_command"
                        | "functions.exec_command" | "functions.shell_command"
                        | "local_shell" | "run_command" | "terminal"
                );
                let command = is_shell_tool
                    .then(|| input.get("command").and_then(Value::as_str).filter(|command| !command.trim().is_empty()))
                    .flatten();
                // A tool may override the hook's working folder. Never offer a lock-screen decision
                // when two sources disagree or the notice cannot show the complete call.
                let mut folders = ["cwd", "workdir", "working_directory"].into_iter()
                    .filter_map(|key| input.get(key).and_then(Value::as_str)).chain(cwd.as_deref()).filter(|dir| !dir.is_empty());
                let folder = folders.next();
                let ambiguous = folders.any(|dir| folder.is_some_and(|first| Path::new(dir) != Path::new(first)));
                let shown = command.map(|command| {
                    let other = folder.filter(|dir| session.as_ref().is_none_or(|(_, own)| Path::new(dir) != Path::new(own)));
                    match other {
                        _ if ambiguous => format!("Check the working folder in the session. Run: {command}"),
                        Some(dir) => format!("Run in {dir}: {command}"),
                        None => format!("Run: {command}"),
                    }
                });
                let asked = shown.as_deref().or(title.as_deref()).or(description.as_deref()).map(collapse_notification_text).filter(|text| !text.is_empty());
                let body = asked.unwrap_or_else(|| collapse_notification_text(&format!("{tool_name} wants permission to run.")));
                // Answerable from the notice's Allow and Deny only when the
                // notice shows all of what is allowed: the command, whole and
                // unchanged (not cut short, not folded onto one line). Anything
                // else is answered in the session, where the card shows it all.
                // The phone sends `allow` or `deny`: a request offering both by those ids.
                let offers = |id: &str, kind: crate::events::PermissionOptionKind| options.iter().any(|option| option.id == id && option.kind == kind);
                let answerable = is_shell_tool
                    && shown.as_deref() == Some(body.as_str())
                    && !ambiguous
                    && input.as_object().is_some_and(|fields| fields.iter().all(|(key, value)| match key.as_str() {
                        "command" => true,
                        "description" => value.is_string(),
                        "cwd" | "workdir" | "working_directory" => value.as_str().is_some_and(|dir| !dir.is_empty()),
                        _ => false,
                    }))
                    && reason.as_deref().is_none_or(|text| text.trim().is_empty())
                    && offers(APPROVAL_ALLOW, crate::events::PermissionOptionKind::AllowOnce)
                    && offers(APPROVAL_DENY, crate::events::PermissionOptionKind::Deny);
                let approval = answerable.then(|| ApprovalNotice { request_id: request_id.clone() });
                (NoticeKind::Approval, body, None, approval)
            }
            Payload::GoalUpdated { goal } if goal.status != crate::events::GoalStatus::UsageLimited => {
                if let Some(notes) = self.turns.lock().unwrap().get_mut(&tab_key) { notes.limited = false; }
                return None;
            }
            // A goal's snapshot is published again as the chat reopens: the
            // limit is news once until the tab's next turn, or a goal that
            // moved on, as is a provider's rejection reported again.
            Payload::GoalUpdated { .. } | Payload::RateLimited { .. } => {
                let rejected = matches!(&event.payload, Payload::RateLimited { status, .. } if status.as_deref() == Some("rejected"));
                if matches!(&event.payload, Payload::RateLimited { .. }) && !rejected { return None; }
                let mut turns = self.turns.lock().unwrap();
                let notes = turns.entry(tab_key).or_default();
                if rejected { (notes.failure, notes.passing) = (Some(crate::recovery::RecoveryKind::UsageLimit), false); }
                if std::mem::replace(&mut notes.limited, true) { return None; }
                (NoticeKind::UsageLimit, crate::recovery::RecoveryKind::UsageLimit.message().to_string(), None, None)
            }
            Payload::TurnCompleted { status, final_text, .. } => {
                let met = {
                    let mut turns = self.turns.lock().unwrap();
                    let met = turns.get_mut(&tab_key).and_then(|notes| notes.failure.take());
                    // A noticed limit is kept until the next turn; nothing else outlives this one.
                    if turns.get(&tab_key).is_some_and(|notes| !notes.limited) { turns.remove(&tab_key); }
                    met
                };
                // An abort after an error, a lapsed retry or a refused request
                // is that failure's; one with none was a person stopping it.
                let failure = crate::recovery::failure(&event.payload)
                    .or(met.filter(|_| *status == crate::events::TurnStatus::Aborted));
                let text = final_text.as_deref().map(collapse_notification_text).filter(|text| !text.is_empty());
                match failure {
                    Some(failure) => (NoticeKind::Failed, text.unwrap_or_else(|| failure.message().to_string()), None, None),
                    // Ended well, or stopped by a person: finished, as every
                    // turn's end was before notices had kinds.
                    None => (NoticeKind::Finished, text.unwrap_or_else(|| crate::platform_profile::localize("An agent turn finished on your Mac.")), None, None),
                }
            }
            // An error mid-turn is no notice of its own: the turn it ends says
            // so. A non-fatal one only if nothing the agent did followed it.
            payload if crate::recovery::failure(payload).is_some() => {
                let mut turns = self.turns.lock().unwrap();
                let notes = turns.entry(tab_key).or_default();
                notes.failure = crate::recovery::failure(payload);
                notes.passing = matches!(payload, Payload::Error { fatal: false, .. });
                return None;
            }
            payload if carries_on(payload) => {
                if let Some(notes) = self.turns.lock().unwrap().get_mut(&tab_key) {
                    if notes.passing { (notes.failure, notes.passing) = (None, false); }
                }
                return None;
            }
            _ => return None,
        };
        let session_title = session.as_ref().map(|(title, _)| title.clone()).filter(|title| !title.trim().is_empty());
        let name = session_title.clone().unwrap_or_else(|| "An agent".into());
        let title = match kind {
            NoticeKind::Question => format!("{name} needs your answer"),
            NoticeKind::Approval => format!("{name} needs approval"),
            NoticeKind::Finished => format!("{name} finished"),
            NoticeKind::Failed => format!("{name} stopped on an error"),
            NoticeKind::UsageLimit => format!("{name} reached a usage limit"),
            NoticeKind::PrChecksFailed
            | NoticeKind::PrMerged
            | NoticeKind::BotQuestion
            | NoticeKind::RunApprovalGate => unreachable!("agent events make no pull request, bot, or run notice"),
        };
        let mut notification = self.notification(kind, title, body, &event.session_id, &event.tab_id, session_title);
        notification.question = question;
        notification.approval = approval;
        Some(notification)
    }

    /// The notice for a pipeline's news, once per news (`PhoneNotice::key`),
    /// and only for news since this app started.
    fn pipeline_notification(&self, notice: crate::issue_pipeline::engine::PhoneNotice, author_title: Option<String>) -> Option<MobileNotification> {
        use crate::issue_pipeline::engine::PhoneNoticeKind;
        if notice.at < self.started { return None; }
        {
            let mut sent = self.pipeline_notices.lock().unwrap();
            if sent.contains(&notice.key) { return None; }
            sent.push_back(notice.key);
            while sent.len() > NOTIFICATION_LIMIT { sent.pop_front(); }
        }
        let (kind, title) = match notice.kind {
            PhoneNoticeKind::ChecksFailed => (NoticeKind::PrChecksFailed, format!("Checks failed on {}", notice.pull_request)),
            // It waits on the person as an approval does, and every phone already takes those.
            PhoneNoticeKind::ReadyToMerge => (NoticeKind::Approval, format!("Ready to merge: {}", notice.pull_request)),
            PhoneNoticeKind::Merged => (NoticeKind::PrMerged, format!("{} merged", notice.pull_request)),
        };
        let session_title = author_title.filter(|title| !title.trim().is_empty());
        Some(self.notification(kind, title, collapse_notification_text(&notice.detail), &notice.author.session_id, &notice.author.tab_id, session_title))
    }

    /// Tell every phone to read its capabilities again when Bots was switched
    /// on or off since last looked at (PRO-479).
    fn watch_bots_switch(&self, on: bool) {
        if self.bots_on.swap(on, std::sync::atomic::Ordering::SeqCst) != on {
            self.broadcast_capabilities_changed();
        }
    }

    /// The notices bot `bot_id`'s list makes now: one for each question it
    /// asks its owner that was asked since this app started and has not been
    /// noticed (PRO-479). None while Bots is off.
    fn bot_notifications(&self, bot_id: &str) -> Vec<MobileNotification> {
        if !crate::bots::enabled() { return Vec::new(); }
        let (Ok(bot), Ok(list)) = (crate::bots::get(bot_id), crate::bots::items::read(bot_id)) else { return Vec::new() };
        let chat = crate::bots::phone::home_chat_of(&bot.id);
        let mut notices = Vec::new();
        for item in list.items.iter().filter(|item| item.state == crate::bots::items::ItemState::NeedsYou) {
            let Some(question) = &item.question else { continue };
            let asked = chrono::DateTime::parse_from_rfc3339(&question.asked).ok().map(|at| at.with_timezone(&Utc));
            // Times are kept to the millisecond: one asked as this app started is news.
            if asked.is_none_or(|at| at + chrono::TimeDelta::seconds(1) < self.started) { continue; }
            let named = if question.id.is_empty() { question.asked.clone() } else { question.id.clone() };
            let key = format!("{}/{}/{named}", bot.id, item.number);
            {
                let mut sent = self.bot_notices.lock().unwrap();
                if sent.contains(&key) { continue; }
                sent.push_back(key);
                while sent.len() > NOTIFICATION_LIMIT { sent.pop_front(); }
            }
            notices.push(MobileNotification {
                seq: self.next_seq(),
                epoch: self.notification_epoch.clone(),
                title: format!("{} asks", bot.name),
                body: collapse_notification_text(&question.text),
                session_id: chat.as_ref().map(|(session, _)| session.clone()),
                tab_id: chat.as_ref().map(|(_, tab)| tab.clone()),
                kind: NoticeKind::BotQuestion,
                session_title: None,
                question: None,
                approval: None,
                bot_question: Some(BotQuestionNotice {
                    bot_id: bot.id.clone(),
                    number: item.number,
                    question: named,
                    answers: question.answers.clone(),
                    recommended: question.recommended.filter(|index| *index < question.answers.len()),
                }),
                run: None,
            });
        }
        notices
    }

    /// Notice emitted once when an orchestrator run enters `awaitingApproval`
    /// so mobile devices receive both live notifications and APNs/FCM pushes.
    fn run_approval_notification(&self, payload: &str) -> Option<MobileNotification> {
        let value: Value = serde_json::from_str(payload).ok()?;
        let state = value.get("state").and_then(Value::as_str)?;
        if state != "awaitingApproval" {
            return None;
        }
        let run_id = value.get("id").and_then(Value::as_str).map(str::trim).filter(|id| !id.is_empty())?;
        let key = format!("{run_id}/{state}");
        {
            let mut sent = self.run_notices.lock().unwrap();
            if sent.contains(&key) {
                return None;
            }
            sent.push_back(key);
            while sent.len() > NOTIFICATION_LIMIT {
                sent.pop_front();
            }
        }
        let goal = value
            .get("goal")
            .and_then(Value::as_str)
            .map(collapse_notification_text)
            .filter(|text| !text.is_empty())
            .unwrap_or_else(|| "Open TerminalX to review and approve the plan.".to_string());
        let session_id = value
            .pointer("/lead/sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let tab_id = value
            .pointer("/lead/tabId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let session_title = session_id
            .as_deref()
            .and_then(|id| index::get(id).ok().map(|session| session.title))
            .filter(|title| !title.trim().is_empty());
        Some(MobileNotification {
            seq: self.next_seq(),
            epoch: self.notification_epoch.clone(),
            title: "Run plan needs approval".to_string(),
            body: goal,
            session_id,
            tab_id,
            kind: NoticeKind::RunApprovalGate,
            session_title,
            question: None,
            approval: None,
            bot_question: None,
            run: Some(RunApprovalNotice {
                run_id: run_id.to_string(),
            }),
        })
    }

    /// Whether this is the first notice of this tab's ask by its request id.
    fn first_ask(&self, tab_key: &str, request_id: &str) -> bool {
        let mut asked = self.asked.lock().unwrap();
        if asked.iter().any(|(tab, seen)| tab == tab_key && seen == request_id) { return false; }
        asked.push_back((tab_key.to_string(), request_id.to_string()));
        while asked.len() > NOTIFICATION_LIMIT { asked.pop_front(); }
        true
    }

    /// Kept for `notifications.missedSince`, streamed to subscriptions and
    /// sent to each connection that asked for it.
    fn publish(&self, sink: Option<&dyn EventSink>, notification: MobileNotification) {
        {
            let mut events = self.notifications.lock().unwrap();
            events.push_back(notification.clone());
            while events.len() > NOTIFICATION_LIMIT {
                events.pop_front();
            }
        }
        if let Some(sink) = sink {
            sink.emit("mobile_notification", &notification);
        }
        let broadcast = self.broadcast_notification(&notification);
        if let Some(cloud_push) = self.cloud_push.get() {
            let kind = match notification.kind {
                NoticeKind::Approval | NoticeKind::RunApprovalGate => {
                    super::cloud_push::CloudPushEventKind::Approval
                }
                NoticeKind::Question | NoticeKind::BotQuestion => {
                    super::cloud_push::CloudPushEventKind::Question
                }
                NoticeKind::Finished => super::cloud_push::CloudPushEventKind::Finished,
                NoticeKind::Failed => super::cloud_push::CloudPushEventKind::Failed,
                NoticeKind::UsageLimit => super::cloud_push::CloudPushEventKind::UsageLimit,
                NoticeKind::PrChecksFailed => {
                    super::cloud_push::CloudPushEventKind::PrChecksFailed
                }
                NoticeKind::PrMerged => super::cloud_push::CloudPushEventKind::PrMerged,
            };
            let push_event = super::cloud_push::CloudPushEvent {
                kind,
                notice_kind_name: notification.kind.name(),
                needs_me: notification.kind.needs_me(),
                global_scope: matches!(
                    notification.kind,
                    NoticeKind::BotQuestion | NoticeKind::RunApprovalGate
                ),
                session_id: notification.session_id.clone(),
                tab_id: notification.tab_id.clone(),
                title: notification.title.clone(),
                body: notification.body.clone(),
                session_title: notification.session_title.clone(),
            };
            // Send APNs/FCM cloud push whenever:
            // - no mobile client is connected (`live_clients == 0`), OR
            // - at least one connected client's filter admits this notification, OR
            // - an offline paired device (e.g., an iPad while a live iPhone muted it) wants it.
            // Short-circuit `offline_push_targets` so disk I/O never runs in the common case.
            if broadcast.live_clients == 0
                || broadcast.admitted_clients > 0
                || broadcast.overflowed_clients > 0
                || self
                    .offline_push_targets
                    .get()
                    .is_some_and(|checker| checker(&broadcast.live_device_ids, &push_event))
            {
                cloud_push(push_event);
            }
        }
    }

    fn missed_notifications(&self, epoch: Option<&str>, last_seen_seq: u64, filter: Option<&NotificationFilter>) -> Vec<MobileNotification> {
        self.notifications
            .lock()
            .unwrap()
            .iter()
            .filter(|event| epoch != Some(self.notification_epoch.as_str()) || event.seq > last_seen_seq)
            .filter(|event| admitted(filter, event))
            .cloned()
            .collect()
    }

}

pub(crate) struct MobileConnection {
    id: String,
    device: DeviceEntry,
    owner: Arc<dyn super::Owner>,
    actor: crate::local_runtime::mobile::Actor,
    runtime: Arc<MobileRuntime>,
    outbound: mpsc::Sender<Value>,
    wire: Wire,
    subscriptions: Mutex<HashMap<String, ListenerId>>,
    /// What this connection's latest `notifications.subscribe` asked for.
    notification_filter: ConnectionFilter,
    terminal_subscriptions: Mutex<HashMap<String,String>>,
    /// Parks `"mobile-output"` with zero CPU when no terminal is subscribed and
    /// wakes it immediately on subscribe or close (P-37).
    terminal_wake: (Mutex<()>, std::sync::Condvar),
    /// The request being answered and what its stream produced meanwhile:
    /// held until its reply is on the socket, so a subscription's opening
    /// result always comes before its first item (#1333).
    opening: Mutex<Option<(String, Vec<Value>)>>,
    polling: std::sync::atomic::AtomicBool,
    overflowed: Arc<std::sync::atomic::AtomicBool>,
    health_wake: Arc<tokio::sync::Notify>,
    invalidations: Arc<super::Invalidations>,
    closed: std::sync::atomic::AtomicBool,
    /// This connection's view of `MobileRuntime`'s shared transcript checkpoints,
    /// with per-connection continuation and recent-read heuristics kept isolated (#1283).
    sync_cache: ConnectionSyncCache,
    /// Sends what this connection's latest `sync.prefetch` asked for, on one
    /// thread: a newer request or a stop ends the one under way (#1338).
    prefetch: LatestWorker<PrefetchJob>,
    /// Unique per-connection peer id for `WorkspaceFiles` search cancellation.
    fs_peer_id: u64,
    /// Last session actively opened/viewed on this connection, used when the
    /// mobile Changes / Files surface calls `fs.*` / `git.*` without an
    /// explicit `sessionId` (PRO-609).
    active_session: Mutex<Option<String>>,
    /// Per-root `WorkspaceFiles` instances for path containment and in-flight
    /// `fs.search` cancellation.
    workspace_files: Mutex<HashMap<std::path::PathBuf, Arc<crate::remote::files::WorkspaceFiles>>>,
    /// Per-connection cache of resolved `chat-media:` tokens so multi-chunk
    /// video/document previews do not re-read the tab log file on every chunk.
    chat_media_tokens: Mutex<HashMap<(String, String), String>>,
    #[cfg(unix)]
    authority: Option<Box<dyn Fn() -> Result<()> + Send + Sync>>,
}

impl MobileConnection {
    /// `new`, with the runtime's `register` round trip off the async workers.
    pub(crate) async fn open(manager: &Arc<PhoneHost>, device: &DeviceEntry, outbound: mpsc::Sender<Value>, transport: Transport, forwarded_id: Option<String>) -> Result<Self> {
        let (manager, device) = (manager.clone(), device.clone());
        off_runtime_within(move || Self::new(&manager, &device, manager.mobile.clone(), outbound, transport, forwarded_id)).await
    }

    fn new(manager: &PhoneHost, device: &DeviceEntry, runtime: Arc<MobileRuntime>, outbound: mpsc::Sender<Value>, transport: Transport, forwarded_id: Option<String>) -> Result<Self> {
        let id = Uuid::new_v4().to_string();
        let owner = manager.owner().context("The local runtime is unavailable.")?;
        let attachment = owner.attachment()?;
        let actor = crate::local_runtime::mobile::Actor {
            epoch: attachment.epoch, lease: attachment.lease,
            generation: manager.generation(),
            user_id: account_mirror()?.map(|mirror| mirror.user_id),
        };
        owner.mobile(&actor, "register", json!({"connection":id,"deviceId":device.id,"forwardedId":forwarded_id}))?;
        let overflowed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let health_wake = Arc::new(tokio::sync::Notify::new());
        let notification_filter = ConnectionFilter::default();
        let invalidations = Arc::new(super::Invalidations::default());
        runtime.register_client_with_wake(&id, &device.id, outbound.clone(), overflowed.clone(), health_wake.clone(), notification_filter.clone(), invalidations.clone());
        let sync_cache = ConnectionSyncCache::shared(runtime.sync_cache(), device.id.clone());
        Ok(Self {
            id, device: device.clone(), owner, actor, overflowed, health_wake, notification_filter, invalidations,
            runtime,
            outbound,
            wire: Wire::new(transport),
            subscriptions: Mutex::new(HashMap::new()),
            terminal_subscriptions: Mutex::new(HashMap::new()),
            terminal_wake: (Mutex::new(()), std::sync::Condvar::new()),
            opening: Mutex::new(None),
            polling: std::sync::atomic::AtomicBool::new(false),
            closed: std::sync::atomic::AtomicBool::new(false),
            sync_cache,
            prefetch: LatestWorker::new("mobile-prefetch", run_prefetch),
            fs_peer_id: NEXT_FS_PEER_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            active_session: Mutex::new(None),
            workspace_files: Mutex::new(HashMap::new()),
            chat_media_tokens: Mutex::new(HashMap::new()),
            #[cfg(unix)]
            authority: None,
        })
    }

    pub(super) fn cached_chat_media_token(&self, session_id: &str, token: &str) -> Option<String> {
        self.chat_media_tokens
            .lock()
            .unwrap()
            .get(&(session_id.to_string(), token.to_string()))
            .cloned()
    }

    pub(super) fn cache_chat_media_token(&self, session_id: &str, token: &str, resolved: String) {
        let mut cache = self.chat_media_tokens.lock().unwrap();
        if cache.len() >= CHAT_MEDIA_TOKEN_CACHE_LIMIT {
            cache.clear();
        }
        cache.insert((session_id.to_string(), token.to_string()), resolved);
    }

    pub(super) fn evict_chat_media_token(&self, session_id: &str, token: &str) {
        self.chat_media_tokens
            .lock()
            .unwrap()
            .remove(&(session_id.to_string(), token.to_string()));
    }

    pub(super) fn remember_active_session(&self, session_id: &str) {
        if !session_id.is_empty() {
            *self.active_session.lock().unwrap() = Some(session_id.to_string());
        }
    }

    fn active_session(&self) -> Option<String> {
        self.active_session.lock().unwrap().clone()
    }

    pub(super) fn fs_peer_id(&self) -> u64 {
        self.fs_peer_id
    }

    pub(super) fn files_for_root(&self, root: &Path) -> Arc<crate::remote::files::WorkspaceFiles> {
        let mut cache = self.workspace_files.lock().unwrap();
        if let Some(existing) = cache.get(root) {
            return existing.clone();
        }
        if cache.len() >= WORKSPACE_FILES_CACHE_LIMIT {
            for (_, old) in cache.drain() {
                old.disconnect(self.fs_peer_id);
            }
        }
        let files = Arc::new(crate::remote::files::WorkspaceFiles::new(root.to_path_buf()));
        cache.insert(root.to_path_buf(), files.clone());
        files
    }

    pub(crate) fn wire(&self) -> &Wire {
        &self.wire
    }

    pub(crate) fn invalidations(&self) -> &super::Invalidations {
        &self.invalidations
    }

    pub(super) fn invalidations_arc(&self) -> Arc<super::Invalidations> {
        self.invalidations.clone()
    }

    pub(crate) fn health_notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.health_wake.notified()
    }

    pub(crate) fn has_authority(&self) -> bool {
        #[cfg(unix)]
        {
            self.authority.is_some()
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    pub(crate) fn check_buffer(&self) -> Result<()> {
        if self.overflowed.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(super::Fault::FellBehind.into());
        }
        if self.closed.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(super::Fault::Closed.into());
        }
        #[cfg(unix)]
        if let Some(authority) = &self.authority {
            authority()?;
        }
        Ok(())
    }

    #[cfg(unix)]
    pub(crate) fn require_authority(&mut self, check: impl Fn() -> Result<()> + Send + Sync + 'static) {
        self.authority = Some(Box::new(check));
    }

    pub(crate) fn check(&self, manager: &PhoneHost) -> Result<()> {
        self.check_current(manager)?;
        self.call("check", json!({}))?;
        Ok(())
    }

    /// `check`, with the runtime round trip off the async workers.
    pub(crate) async fn check_off_runtime(self: &Arc<Self>, manager: &PhoneHost) -> Result<()> {
        self.check_current(manager)?;
        let connection = self.clone();
        off_runtime_within(move || connection.call("check", json!({})).map(drop)).await
    }

    pub(crate) async fn output_permit(self: &Arc<Self>, manager: &PhoneHost) -> Result<std::fs::File> {
        self.check_current(manager)?;
        let connection = self.clone();
        off_runtime_within(move || {
            connection.call("check", json!({}))?;
            super::registry::DeviceRegistry.output_permit(&connection.device)
        }).await
    }

    /// Whether this phone's credential is gone from the device registry:
    /// revoked or replaced. `false` when the registry cannot be read.
    pub(crate) async fn credential_revoked(&self) -> bool {
        let device = self.device.clone();
        off_runtime_within(move || super::registry::DeviceRegistry.list())
            .await
            .is_ok_and(|devices| !devices.iter().any(|entry| entry.id == device.id && entry.token == device.token))
    }

    fn check_current(&self, manager: &PhoneHost) -> Result<()> {
        self.check_buffer()?;
        if self.closed.load(std::sync::atomic::Ordering::SeqCst) || self.actor.generation != manager.generation() {
            return Err(super::Fault::Changed.into());
        }
        Ok(())
    }

    pub(super) fn call(&self, method: &str, mut params: Value) -> Result<Value> {
        params.as_object_mut().context("Mobile parameters must be an object.")?.insert("connection".into(), json!(self.id));
        self.owner.mobile(&self.actor, method, params).map_err(outdated)
    }

    pub(crate) fn close(&self) { self.finish(); }

    fn finish(&self) {
        if self
            .closed
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        self.health_wake.notify_waiters();
        {
            let _guard = self.terminal_wake.0.lock().unwrap_or_else(|e| e.into_inner());
            self.terminal_wake.1.notify_all();
        }
        self.prefetch.stop();
        for (_, files) in self.workspace_files.lock().unwrap().drain() {
            files.disconnect(self.fs_peer_id);
        }
        if let Some(sink) = self.runtime.sink.get() {
            for (_, listener) in self.subscriptions.lock().unwrap().drain() {
                sink.unlisten(listener);
            }
        }
        self.runtime.unregister_client(&self.id);
        let (owner, actor, id) = (self.owner.clone(), self.actor.clone(), self.id.clone());
        let close = move || {
            if owner.mobile(&actor, "close", json!({"connection": id})).is_err() { owner.disconnect(); }
        };
        // Closing runs on async workers and in Drop: keep the round trip off them (#666).
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => { runtime.spawn_blocking(close); }
            Err(_) => close(),
        }
    }

    fn stream(&self, request_id: &str, result: Value) {
        if self.closed.load(std::sync::atomic::Ordering::SeqCst) { return; }
        let mut opening = self.opening.lock().unwrap();
        if let Some((id, held)) = opening.as_mut().filter(|(id, _)| id == request_id) {
            // As many as the queue holds: a stream that outruns it falls behind as a queued one would.
            if held.len() >= self.outbound.max_capacity() {
                log::debug!("stream {id} filled before its reply was sent");
                self.overflowed.store(true, std::sync::atomic::Ordering::SeqCst);
                self.health_wake.notify_waiters();
                drop(opening);
                self.finish();
                return;
            }
            held.push(success_response(request_id, result));
            return;
        }
        // Queued under the lock, so a stream released meanwhile keeps its order.
        self.queue(success_response(request_id, result));
    }

    fn queue(&self, message: Value) {
        if let Err(error) = self.outbound.try_send(message) {
            if matches!(error, mpsc::error::TrySendError::Full(_)) {
                self.overflowed.store(true, std::sync::atomic::Ordering::SeqCst);
                self.health_wake.notify_waiters();
            }
            self.finish();
        }
    }

    /// Hold what `request_id`'s stream produces until `opened`: called before
    /// the request is answered.
    pub(crate) fn opening(&self, request_id: &str) {
        *self.opening.lock().unwrap() = Some((request_id.to_string(), Vec::new()));
    }

    /// `request_id`'s reply was sent: what its stream held is queued, in
    /// order, ahead of anything it streams later.
    pub(crate) fn opened(&self, request_id: &str) {
        let mut opening = self.opening.lock().unwrap();
        if opening.as_ref().is_none_or(|(id, _)| id != request_id) { return; }
        let (_, held) = opening.take().expect("checked");
        for message in held {
            if self.closed.load(std::sync::atomic::Ordering::SeqCst) { return; }
            self.queue(message);
        }
    }

    /// A live event already serialized as JSON (`payload`) and parsed once into
    /// `value`, cut down only when `raw_len` exceeds the wire limit (P-37).
    fn stream_event_value(&self, request_id: &str, value: Value, raw_len: usize) -> Result<()> {
        let envelope = stream_event_envelope_len(request_id);
        let budget = self.wire.message_limit().saturating_sub(envelope);
        let event = fit_event_value(value, raw_len, budget)?;
        self.stream(request_id, json!({ "event": event }));
        Ok(())
    }

    pub(super) fn insert_subscription(&self, subscription_id: String, event_id: ListenerId) {
        self.subscriptions.lock().unwrap().insert(subscription_id, event_id);
    }

    pub(super) fn unsubscribe(&self, subscription_id: &str) -> Result<bool> {
        if self.terminal_subscriptions.lock().unwrap().contains_key(subscription_id) {
            let result = self.call("unobserve", json!({"subscriptionId":subscription_id}))?;
            self.terminal_subscriptions.lock().unwrap().remove(subscription_id);
            let _guard = self.terminal_wake.0.lock().unwrap_or_else(|e| e.into_inner());
            self.terminal_wake.1.notify_all();
            return Ok(result["removed"].as_bool().unwrap_or(false));
        }
        let listener = self.subscriptions.lock().unwrap().remove(subscription_id);
        forget_filter(&self.notification_filter, subscription_id);
        if let (Some(sink), Some(listener)) = (self.runtime.sink.get(), listener) {
            sink.unlisten(listener);
            Ok(true)
        } else { Ok(false) }
    }

    fn start_polling(self: &Arc<Self>) -> Result<()> {
        {
            let _guard = self.terminal_wake.0.lock().unwrap_or_else(|e| e.into_inner());
            self.terminal_wake.1.notify_all();
        }
        if self.polling.swap(true, std::sync::atomic::Ordering::SeqCst) { return Ok(()); }
        let weak = Arc::downgrade(self);
        let spawned = std::thread::Builder::new().name("mobile-output".into()).spawn(move || loop {
            let Some(connection) = weak.upgrade() else { return };
            if connection.closed.load(std::sync::atomic::Ordering::SeqCst) { return; }
            // Park with zero CPU wakeups whenever no terminal is subscribed (P-37).
            if connection.terminal_subscriptions.lock().unwrap().is_empty() {
                let mut guard = connection.terminal_wake.0.lock().unwrap_or_else(|e| e.into_inner());
                while !connection.closed.load(std::sync::atomic::Ordering::SeqCst)
                    && connection.terminal_subscriptions.lock().unwrap().is_empty()
                {
                    guard = connection.terminal_wake.1.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                continue;
            }
            let mut got_output = false;
            match connection.call("output", json!({})) {
                Ok(packets) => {
                    for packet in packets.as_array().into_iter().flatten() {
                        let request = connection.terminal_subscriptions.lock().unwrap()
                            .get(packet["subscriptionId"].as_str().unwrap_or_default()).cloned();
                        if let Some(request) = request {
                            got_output = true;
                            if packet.get("cols").is_some() {
                                connection.stream(&request, json!({"type":"resized","cols":packet["cols"],"rows":packet["rows"]}));
                            }
                            if packet["text"].as_str().is_some_and(|text| !text.is_empty()) {
                                connection.stream(&request, json!({"type":"data","chunk":packet["text"]}));
                            }
                        }
                    }
                }
                Err(error) => {
                    let _ = connection.outbound.try_send(json!({"method":"terminal.closed","params":{"message":error.to_string()}}));
                    connection.finish();
                    return;
                }
            }
            let wait = if got_output {
                std::time::Duration::from_millis(50)
            } else {
                std::time::Duration::from_millis(200)
            };
            let guard = connection.terminal_wake.0.lock().unwrap_or_else(|e| e.into_inner());
            if !connection.closed.load(std::sync::atomic::Ordering::SeqCst)
                && !connection.terminal_subscriptions.lock().unwrap().is_empty()
            {
                let _ = connection.terminal_wake.1.wait_timeout(guard, wait);
            }
        });
        if let Err(error) = spawned {
            self.polling.store(false, std::sync::atomic::Ordering::SeqCst);
            self.finish();
            return Err(error.into());
        }
        Ok(())
    }

}

impl Drop for MobileConnection {
    fn drop(&mut self) { self.finish(); }
}

/// Synchronous throughout: callers run it with `off_runtime`.
pub(crate) fn dispatch(
    manager: &PhoneHost,
    connection: &Arc<MobileConnection>,
    request: &Value,
    device: &DeviceEntry,
) -> Option<Result<Value>> {
    if let Err(error) = crate::data_privacy::require_network() { return Some(Err(error)); }
    if let Err(error) = connection.check(manager) { return Some(Err(error)); }
    let method = request.get("method")?.as_str()?;
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    let sink = manager.sink().cloned();
    let result = match method {
        "sync.capabilities" => no_params(&params).map(|_| capabilities_for(connection.owner.build(), crate::bots::enabled())),
        "transport.negotiate" => parse_params(params).map(|params| negotiate(connection, params)),
        "sessions.summaries" => parse_params(params).and_then(|params: SessionSummariesParams| conditional(session_summaries(connection, params.include_archived)?, params.version)),
        "session.sync" => parse_params(params).and_then(|params| session_sync(connection, request_id(request), params)),
        "session.tail" => parse_params(params).and_then(|params| session_tail(connection, request_id(request), params)),
        "sync.prefetch" => parse_params(params).and_then(|params| prefetch(connection, params)),
        "sync.prefetchTargets" => no_params(&params).and_then(|_| prefetch_targets_reply()),
        "session.image" => parse_params(params).and_then(|params: PromptImageParams| {
            let limit = connection.wire.message_limit().min(super::PAIRING_MESSAGE_BYTES_LIMIT);
            let reply = prompt_image_with_limit(&params, limit)?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        }),
        "session.subscribe" => sink
            .as_ref()
            .context("app is unavailable")
            .and_then(|sink| parse_params(params).and_then(|params| subscribe_session(&**sink, connection, request_id(request), params))),
        "session.unsubscribe" | "terminal.unsubscribe" | "notifications.unsubscribe" => {
            parse_params(params).and_then(|params: UnsubscribeParams| Ok(json!({ "removed": connection.unsubscribe(&params.subscription_id)? })))
        }
        "session.send" => {
            require_driver(device).and_then(|_| parse_params(params).and_then(|params| send_session(manager, connection, params)))
        }
        "attachments.uploadInit" => require_driver(device).and_then(|_| {
            parse_params(params).and_then(|params| attachments_upload_init(connection, params))
        }),
        "attachments.uploadChunk" => require_driver(device).and_then(|_| {
            parse_params(params).and_then(|params| attachments_upload_chunk(connection, params))
        }),
        "attachments.uploadFinish" => require_driver(device).and_then(|_| {
            parse_params(params).and_then(|params| attachments_upload_finish(connection, params))
        }),
        "attachments.uploadCancel" => require_driver(device).and_then(|_| {
            parse_params(params).and_then(|params| attachments_upload_cancel(connection, params))
        }),
        "permission.respond" => {
            require_driver(device).and_then(|_| parse_params(params).and_then(|params| respond_permission(connection, params)))
        }
        "questions.respond" => {
            require_driver(device).and_then(|_| parse_params(params).and_then(|params| respond_questions(connection, params)))
        }
        // Session controls (`sessionControls`): the desktop's own operations,
        // which the runtime checks against this device's grant again.
        "session.markRead" => parse_params(params).and_then(|params: TabControlParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call("markRead", params.into_call())?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "session.messageQueue" => parse_params(params).and_then(|params: TabControlParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call("messageQueue", params.into_call())?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "session.tab" => parse_params(params).and_then(|params: TabControlParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call("tab", params.into_call())?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "models.list" => parse_params(params).and_then(|params: ModelsParams| connection.call("models", json!({"refresh": params.refresh}))),
        "session.prepareContinuation" => parse_params(params).and_then(|params: TabControlParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call("prepareContinuation", params.into_call())?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "session.stop" | "session.interrupt" | "session.resendUnsent" | "session.closeTab" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: TabControlParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call(method.trim_start_matches("session."), params.into_call())?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        })),
        "session.setModel" | "session.setEffort" | "session.setMode" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: TabSettingParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call(method.trim_start_matches("session."), params.into_call(method))?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        })),
        "session.continue" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: ContinueParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call("continue", json!({"sessionId": params.session_id, "tabId": params.tab_id, "tab": params.tab, "prompt": params.prompt}))?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        })),
        // Pins (`pin`, #1403): a session's, and a cloud project's, as the Mac's
        // sidebar sets them; the runtime checks this device may drive again.
        // Auto PR (`autoPr`): how it stands, which any phone may read, and a change to it, which takes one that drives.
        "session.autoPr" => parse_params(params).and_then(|params: AutoPrParams| {
            if params.set.is_some() { require_driver(device)?; }
            let mut view = connection.call("autoPr", json!({"sessionId": params.session_id, "projectId": params.project_id, "useWorktree": params.use_worktree, "set": params.set}))?;
            if let Some(note) = view["note"].as_str() {
                let session = params.session_id.as_deref().and_then(|id| index::get(id).ok());
                let roots: Vec<&str> = session.iter().flat_map(|session| [session.cwd.as_str(), session.project_path.as_str()]).collect();
                view["note"] = json!(super::phase2_issues_pipeline::phone_note(note, &roots));
            }
            Ok(view)
        }),
        "sessions.pin" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: PinParams| {
            connection.call("pin", json!({"sessionId": params.session_id, "pinned": params.pinned}))
        })),
        "cloud.pins" => no_params(&params).and_then(|_| cloud_pins_reply()),
        "cloud.pin" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: CloudPinParams| {
            connection.call("cloudPin", json!({"orgId": params.org_id, "identity": params.identity, "pinned": params.pinned}))
        })),
        "chat.list" => parse_params(params).and_then(|params: ChatListParams| {
            let worktree_id = params.worktree_id.clone();
            let reply = list_notes(manager, params)?;
            connection.remember_active_session(&worktree_id);
            Ok(reply)
        }),
        "chat.post" => parse_params(params).and_then(|params: ChatPostParams| {
            let worktree_id = params.worktree_id.clone();
            let reply = post_note(manager, device, params)?;
            connection.remember_active_session(&worktree_id);
            Ok(reply)
        }),
        "chat.promoteToAgent" => {
            require_driver(device).and_then(|_| parse_params(params).and_then(|params| promote_notes(manager, connection, params)))
        }
        "terminal.read" => parse_params(params).and_then(|params: TerminalParams| {
            let worktree_id = params.worktree_id.clone();
            let reply = read_terminal(connection, params)?;
            connection.remember_active_session(&worktree_id);
            Ok(reply)
        }),
        "terminal.open" => {
            require_driver(device).and_then(|_| parse_params(params).and_then(|params: TerminalParams| {
                let worktree_id = params.worktree_id.clone();
                let reply = open_terminal(connection, params)?;
                connection.remember_active_session(&worktree_id);
                Ok(reply)
            }))
        }
        "terminal.subscribe" => parse_params(params).and_then(|params: TerminalSubscribeParams| {
            let worktree_id = params.worktree_id.clone();
            let reply = subscribe_terminal(connection, request_id(request), params)?;
            connection.remember_active_session(&worktree_id);
            Ok(reply)
        }),
        "steerLease.queueInput" => {
            require_driver(device).and_then(|_| parse_params(params).and_then(|params| queue_input(connection, params)))
        }
        "steerLease.release" => parse_params(params).and_then(|params| release_input(connection, params)),
        "sessions.options" => parse_params(params).and_then(|params: SessionOptionsParams| new_session_options(manager, connection.owner.build(), require_driver(device).is_ok(), params.project_id.as_deref())),
        "sessions.create" => {
            require_driver(device).and_then(|_| parse_params(params).and_then(|params| create_session(manager, connection, params)))
        }
        "configuration.resolve" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Params { #[serde(default)] project_id: Option<String> }
            parse_params(params).and_then(|p: Params| connection.call("configuration", json!({"projectId": p.project_id})))
        }
        "mac.settings" => no_params(&params).and_then(|_| connection.call("settings", json!({}))),
        "mac.setSettings" => {
            require_driver(device).and_then(|_| {
                parse_params(params).and_then(|patch: super::phase4_host_admin::MacSettingsPatch| {
                    let call = patch.into_call()?;
                    connection
                        .call("setSettings", call)
                        .map_err(super::phase3_bots::decode_runtime_err)
                })
            })
        }
        // The bots (PRO-479), while Bots is on: reads, and the owner's acts, which
        // the runtime makes through the window's own operations.
        "bots.list" => no_params(&params).and_then(|_| connection.call("bots", json!({"operation": "list"}))),
        "bots.home" | "bots.items" => parse_params(params).and_then(|params: BotParams| {
            connection.call("bots", json!({"operation": method.trim_start_matches("bots."), "id": params.id}))
        }),
        "bots.answer" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: BotAnswerParams| connection.call("bots", params.into_call()))),
        "bots.pause" | "bots.resume" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: BotParams| {
            connection.call("bots", json!({"operation": method.trim_start_matches("bots."), "id": params.id}))
        })),
        "bots.pauseAll" => require_driver(device).and_then(|_| no_params(&params).and_then(|_| connection.call("bots", json!({"operation": "pauseAll"})))),
        "notifications.missedSince" => parse_params(params).map(|params| missed_notifications(manager, params)),
        "notifications.subscribe" => sink
            .as_ref()
            .context("app is unavailable")
            .and_then(|sink| parse_params(params).and_then(|params| subscribe_notifications(&**sink, device, connection, request_id(request), params))),
        "notifications.setPreferences" => parse_params(params).and_then(|params| set_notification_preferences(device, connection, params)),
        // Session files and Git changes inspection (PRO-609): containment and
        // privacy rules are enforced by `WorkspaceFiles` and `WorkspaceGit`.
        "fs.list" | "fs.read" | "fs.stat" | "fs.search" | "fs.cancel" => dispatch_fs(connection, method, params),
        "git.repositories" | "git.status" | "git.workingChanges" | "git.diff" | "git.fileContents" | "git.mediaContent" => dispatch_git(connection, method, params),
        "git.reviewRange" | "git.changesBetween" | "git.log" | "git.branches" | "git.branchBase" | "git.branchDiffSize" => dispatch_git(connection, method, params),
        "git.stage" | "git.unstage" | "git.commit" => require_driver(device).and_then(|_| dispatch_git(connection, method, params)),
        // Session & worktree lifecycle mutations (PRO-629).
        "sessions.rename" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: SessionRenameParams| {
            let reply = connection.call("renameSession", json!({"sessionId": params.session_id, "title": params.title}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "sessions.setStatus" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: SessionSetStatusParams| {
            let reply = connection.call("setStatus", json!({"sessionId": params.session_id, "manualStatus": params.manual_status}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "sessions.setArchived" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: SessionSetArchivedParams| {
            connection.call("setArchived", json!({"sessionId": params.session_id, "archived": params.archived}))
        })),
        "sessions.deletePreflight" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: SessionIdParams| {
            connection.call("deletePreflight", json!({"sessionId": params.session_id}))
        })),
        "sessions.delete" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: SessionDeleteParams| {
            connection.call("deleteSession", json!({"sessionId": params.session_id, "confirmDirty": params.confirm_dirty}))
        })),
        "session.renameTab" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: RenameTabParams| {
            let reply = connection.call("renameTab", json!({"sessionId": params.session_id, "tabId": params.tab_id, "title": params.title}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.reopenTab" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: ReopenTabParams| {
            let reply = connection.call("reopenTab", json!({"sessionId": params.session_id, "tabId": params.tab_id}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.addTab" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: AddTabParams| {
            let reply = connection.call("addTab", json!({
                "sessionId": params.session_id,
                "harness": params.harness,
                "model": params.model,
                "effort": params.effort,
                "permissionMode": params.permission_mode,
                "account": params.account,
            }))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        // Rich composer reads & mutations (PRO-630).
        "session.files" => parse_params(params).and_then(|params: SessionFilesParams| {
            let session_id = params.session_id.clone();
            let reply = session_files(&params)?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "session.commands" => parse_params(params).and_then(|params: SessionCommandsParams| {
            let session_id = params.session_id.clone();
            let reply = session_commands(&params)?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "snippets.list" => no_params(&params).and_then(|_| snippets_list()),
        "snippets.save" => require_driver(device).and_then(|_| parse_params(params).and_then(snippets_save)),
        "snippets.delete" => require_driver(device).and_then(|_| parse_params(params).and_then(snippets_delete)),
        "models.loadouts" => no_params(&params).map(|_| models_loadouts()),
        "session.cancelQueued" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: QueueItemParams| {
            let reply = connection.call("cancelQueued", json!({"sessionId": params.session_id, "tabId": params.tab_id, "itemId": params.item_id}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.editQueued" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: EditQueuedParams| {
            let reply = connection.call("editQueued", json!({"sessionId": params.session_id, "tabId": params.tab_id, "itemId": params.item_id, "text": params.text}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.sendQueuedNow" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: QueueItemParams| {
            let reply = connection.call("sendQueuedNow", json!({"sessionId": params.session_id, "tabId": params.tab_id, "itemId": params.item_id}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.setFastMode" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: SetFastModeParams| {
            let reply = connection.call("setFastMode", json!({"sessionId": params.session_id, "tabId": params.tab_id, "enabled": params.enabled}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        // Transcript tools & checkpoints (PRO-631).
        "session.checkpoints" => parse_params(params).and_then(|params: TabControlParams| {
            let session_id = params.session_id.clone();
            let reply = connection.call("checkpoints", params.into_call())?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "session.mediaPreview" => parse_params(params).and_then(|params: MediaPreviewParams| {
            let session_id = params.session_id.clone();
            let reply = session_media_preview(connection, &params)?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        }),
        "sideQuestion.ask" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: SideQuestionAskParams| {
            let session_id = params.session_id.clone();
            let reply = side_question_ask(params)?;
            connection.remember_active_session(&session_id);
            Ok(reply)
        })),
        "sideQuestion.cancel" => require_driver(device).and_then(|_| parse_params(params).and_then(side_question_cancel)),
        "session.undoTurn" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: UndoTurnParams| {
            let reply = connection.call("undoTurn", json!({"sessionId": params.session_id, "tabId": params.tab_id, "seq": params.seq, "confirmed": params.confirmed}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.keepTurn" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: KeepTurnParams| {
            let reply = connection.call("keepTurn", json!({"sessionId": params.session_id, "tabId": params.tab_id, "seq": params.seq}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.restoreUndo" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: UndoTurnParams| {
            let reply = connection.call("restoreUndo", json!({"sessionId": params.session_id, "tabId": params.tab_id, "seq": params.seq, "confirmed": params.confirmed}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.previewReset" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: PreviewResetParams| {
            let reply = connection.call("previewReset", json!({"sessionId": params.session_id, "tabId": params.tab_id, "endSeq": params.end_seq, "boundary": params.boundary}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.resetChat" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: ResetChatParams| {
            let reply = connection.call("resetChat", json!({"sessionId": params.session_id, "tabId": params.tab_id, "endSeq": params.end_seq, "boundary": params.boundary, "resetFiles": params.reset_files, "confirm": params.confirm}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "session.fork" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: ForkParams| {
            let into = match params.into {
                crate::session_fork::ForkInto::Tab => "tab",
                crate::session_fork::ForkInto::Session => "session",
            };
            let reply = connection.call("fork", json!({"sessionId": params.session_id, "tabId": params.tab_id, "into": into, "atSeq": params.at_seq}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        // Standalone shell terminals (PRO-633).
        "pty.list" => parse_params(params).and_then(|params: SessionIdParams| {
            let reply = connection.call("ptyList", json!({"sessionId": params.session_id}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        }),
        "pty.spawn" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: PtySpawnParams| {
            let reply = connection.call("ptySpawn", json!({"sessionId": params.session_id, "title": params.title, "cols": params.cols, "rows": params.rows}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "pty.resize" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: PtyResizeParams| {
            validate_pty_resize_bounds(params.cols, params.rows)?;
            let reply = connection.call("ptyResize", json!({
                "sessionId": params.session_id,
                "tabId": params.tab_id,
                "cols": params.cols,
                "rows": params.rows,
                "allowSharedResize": params.allow_shared_resize,
            }))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "pty.rename" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: PtyRenameParams| {
            let reply = connection.call("ptyRename", json!({"sessionId": params.session_id, "tabId": params.tab_id, "title": params.title}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        "pty.kill" => require_driver(device).and_then(|_| parse_params(params).and_then(|params: PtyKillParams| {
            let reply = connection.call("ptyKill", json!({"sessionId": params.session_id, "tabId": params.tab_id}))?;
            connection.remember_active_session(&params.session_id);
            Ok(reply)
        })),
        // Phase 2 — PRO-634: PRs, CI Checks & Git Sync (`gitNetworkPr: 1`).
        "pr.info" => super::phase2_pr_git::pr_info(connection, params),
        "pr.checks" => super::phase2_pr_git::pr_checks(connection, params),
        "pr.checkLog" => super::phase2_pr_git::pr_check_log(connection, params),
        "pr.conversation" => super::phase2_pr_git::pr_conversation(connection, params),
        "pr.reviewThreads" => super::phase2_pr_git::pr_review_threads(connection, params),
        "pr.stack" => super::phase2_pr_git::pr_stack(connection, params),
        "git.conflicts" => super::phase2_pr_git::git_conflicts(connection, params),
        "pr.create" => require_driver(device).and_then(|_| super::phase2_pr_git::pr_create(connection, params)),
        "pr.markReady" => require_driver(device).and_then(|_| super::phase2_pr_git::pr_mark_ready(connection, params)),
        "pr.merge" => require_driver(device).and_then(|_| super::phase2_pr_git::pr_merge(connection, params)),
        "pr.comment" => require_driver(device).and_then(|_| super::phase2_pr_git::pr_comment(connection, params)),
        "pr.replyThread" => require_driver(device).and_then(|_| super::phase2_pr_git::pr_reply_thread(connection, params)),
        "pr.setAutopilot" => require_driver(device).and_then(|_| super::phase2_pr_git::pr_set_autopilot(connection, params)),
        "git.push" => require_driver(device).and_then(|_| super::phase2_pr_git::git_push(connection, params)),
        "git.pull" => require_driver(device).and_then(|_| super::phase2_pr_git::git_pull(connection, params)),
        "git.fetch" => require_driver(device).and_then(|_| super::phase2_pr_git::git_fetch(connection, params)),
        "git.checkout" => require_driver(device).and_then(|_| super::phase2_pr_git::git_checkout(connection, params)),
        "git.renameBranch" => require_driver(device).and_then(|_| super::phase2_pr_git::git_rename_branch(connection, params)),
        "git.discard" => require_driver(device).and_then(|_| super::phase2_pr_git::git_discard(connection, params)),
        "git.abortMerge" => require_driver(device).and_then(|_| super::phase2_pr_git::git_abort_merge(connection, params)),
        // Phase 2 — PRO-635: Inline Diff Comments, Reviewed Files (`diffReview: 1`) & Scoped FS Writes (`fsWrite: 1`).
        "review.listComments" => super::phase2_review_fs::review_list_comments(connection, params),
        "review.reviewedFiles" => super::phase2_review_fs::review_reviewed_files(connection, params),
        "review.addComment" => require_driver(device).and_then(|_| super::phase2_review_fs::review_add_comment(connection, device, params)),
        "review.updateComment" => require_driver(device).and_then(|_| super::phase2_review_fs::review_update_comment(connection, params)),
        "review.deleteComment" => require_driver(device).and_then(|_| super::phase2_review_fs::review_delete_comment(connection, params)),
        "review.setFileReviewed" => require_driver(device).and_then(|_| super::phase2_review_fs::review_set_file_reviewed(connection, params)),
        "review.submitToAgent" => require_driver(device).and_then(|_| super::phase2_review_fs::review_submit_to_agent(connection, params)),
        "fs.write" => require_driver(device).and_then(|_| super::phase2_review_fs::fs_write(connection, params)),
        "fs.mkdir" => require_driver(device).and_then(|_| super::phase2_review_fs::fs_mkdir(connection, params)),
        "fs.rename" => require_driver(device).and_then(|_| super::phase2_review_fs::fs_rename(connection, params)),
        "fs.delete" => require_driver(device).and_then(|_| super::phase2_review_fs::fs_delete(connection, params)),
        // Phase 2 — PRO-636: Multi-Tracker Issues & Issue Pipeline (`issuesPipeline: 1`).
        "issues.list" => super::phase2_issues_pipeline::issues_list(connection, params),
        "issues.get" => super::phase2_issues_pipeline::issues_get(connection, params),
        "issues.comments" => super::phase2_issues_pipeline::issues_comments(connection, params),
        "issues.claims" => super::phase2_issues_pipeline::issues_claims(connection, params),
        "issues.options" => super::phase2_issues_pipeline::issues_options(connection, params),
        "issues.projects" => super::phase2_issues_pipeline::issues_projects(params),
        "pipeline.status" => super::phase2_issues_pipeline::pipeline_status(connection, params),
        "issues.create" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::issues_create(connection, params)),
        "issues.update" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::issues_update(connection, params)),
        "issues.comment" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::issues_comment(connection, params)),
        "issues.commentEdit" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::issues_comment_edit(connection, params)),
        "issues.commentDelete" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::issues_comment_delete(connection, params)),
        "pipeline.start" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::pipeline_start(connection, params)),
        "pipeline.pause" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::pipeline_pause(connection, params)),
        "pipeline.resume" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::pipeline_resume(connection, params)),
        "pipeline.cancel" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::pipeline_cancel(connection, params)),
        "pipeline.configure" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::pipeline_configure(connection, params)),
        "pipeline.approvePlan" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::pipeline_approve_plan(connection, params)),
        "pipeline.requestPlanChanges" => require_driver(device).and_then(|_| super::phase2_issues_pipeline::pipeline_request_plan_changes(connection, params)),
        // Phase 2 — PRO-637: SSH Fleet & Workspace Transfer (`multiMachineTransfer: 1`).
        "sshFleet.list" => super::phase2_fleet_transfer::ssh_fleet_list(params),
        "transfer.targets" => super::phase2_fleet_transfer::transfer_targets(connection, params),
        "transfer.status" => super::phase2_fleet_transfer::transfer_status(manager, params),
        "transfer.start" => require_driver(device).and_then(|_| super::phase2_fleet_transfer::transfer_start(manager, connection, params)),
        "transfer.cancel" => require_driver(device).and_then(|_| super::phase2_fleet_transfer::transfer_cancel(manager, params)),
        // Phase 3 — PRO-638: Full Bots Authoring & Management (`botsManage: 1`).
        "bots.templates" => super::phase3_bots::bots_templates(params),
        "bots.suggestions" => super::phase3_bots::bots_suggestions(connection, params),
        "bots.memory" => super::phase3_bots::bots_memory(connection, params),
        "bots.brief" => super::phase3_bots::bots_brief(params),
        "bots.handoffs" => super::phase3_bots::bots_handoffs(params),
        "bots.spend" => super::phase3_bots::bots_spend(params),
        "bots.chatApps" => super::phase3_bots::bots_chat_apps(connection, params),
        "bots.quietHours" => super::phase3_bots::bots_quiet_hours(params),
        "bots.create" => require_driver(device).and_then(|_| super::phase3_bots::bots_create(connection, params)),
        "bots.update" => require_driver(device).and_then(|_| super::phase3_bots::bots_update(connection, params)),
        "bots.delete" => require_driver(device).and_then(|_| super::phase3_bots::bots_delete(connection, params)),
        "bots.move" => require_driver(device).and_then(|_| super::phase3_bots::bots_move(connection, params)),
        "bots.resumeAll" => require_driver(device).and_then(|_| super::phase3_bots::bots_resume_all(connection, params)),
        "bots.writeRole" => require_driver(device).and_then(|_| super::phase3_bots::bots_write_role(connection, params)),
        "bots.writeMemory" => require_driver(device).and_then(|_| super::phase3_bots::bots_write_memory(connection, params)),
        "bots.writeBrief" => require_driver(device).and_then(|_| super::phase3_bots::bots_write_brief(connection, params)),
        "bots.dutyCreate" => require_driver(device).and_then(|_| super::phase3_bots::bots_duty_create(connection, params)),
        "bots.dutyUpdate" => require_driver(device).and_then(|_| super::phase3_bots::bots_duty_update(connection, params)),
        "bots.dutyDelete" => require_driver(device).and_then(|_| super::phase3_bots::bots_duty_delete(connection, params)),
        "bots.dutyToggle" => require_driver(device).and_then(|_| super::phase3_bots::bots_duty_toggle(connection, params)),
        "bots.dutyRunNow" => require_driver(device).and_then(|_| super::phase3_bots::bots_duty_run_now(connection, params)),
        "bots.itemGive" => require_driver(device).and_then(|_| super::phase3_bots::bots_item_give(connection, params)),
        "bots.itemComment" => require_driver(device).and_then(|_| super::phase3_bots::bots_item_comment(connection, params)),
        "bots.itemStop" => require_driver(device).and_then(|_| super::phase3_bots::bots_item_stop(connection, params)),
        "bots.itemResend" => require_driver(device).and_then(|_| super::phase3_bots::bots_item_resend(connection, params)),
        "bots.itemReopen" => require_driver(device).and_then(|_| super::phase3_bots::bots_item_reopen(connection, params)),
        "bots.handoffAction" => require_driver(device).and_then(|_| super::phase3_bots::bots_handoff_action(connection, params)),
        "bots.chatAppUpdate" => require_driver(device).and_then(|_| super::phase3_bots::bots_chat_app_update(connection, params)),
        "bots.setQuietHours" => require_driver(device).and_then(|_| super::phase3_bots::bots_set_quiet_hours(connection, params)),
        "bots.fixDismiss" => require_driver(device).and_then(|_| super::phase3_bots::bots_fix_dismiss(connection, params)),
        "bots.checkInNow" => require_driver(device).and_then(|_| super::phase3_bots::bots_checkin_now(connection, params)),
        "bots.checkInCancel" => require_driver(device).and_then(|_| super::phase3_bots::bots_checkin_cancel(connection, params)),
        // Phase 3 — PRO-639: Live Swarm Board & Orchestrator Runs (`swarmOrchestration: 1`).
        "swarm.overview" => super::phase3_swarm_runs::swarm_overview(connection, params),
        "swarm.board" => super::phase3_swarm_runs::swarm_board(connection, params),
        "swarm.members" => super::phase3_swarm_runs::swarm_members(connection, params),
        "swarm.subscribe" => sink
            .as_ref()
            .context("app is unavailable")
            .and_then(|sink| super::phase3_swarm_runs::swarm_subscribe(&**sink, connection, params)),
        "swarm.unsubscribe" => super::phase3_swarm_runs::swarm_unsubscribe(connection, params),
        "swarm.postMessage" => require_driver(device).and_then(|_| super::phase3_swarm_runs::swarm_post_message(connection, params)),
        "swarm.addWorker" => require_driver(device).and_then(|_| super::phase3_swarm_runs::swarm_add_worker(connection, params)),
        "swarm.switchModel" => require_driver(device).and_then(|_| super::phase3_swarm_runs::swarm_switch_model(connection, params)),
        "swarm.killWorker" => require_driver(device).and_then(|_| super::phase3_swarm_runs::swarm_kill_worker(connection, params)),
        "swarm.setTitle" => require_driver(device).and_then(|_| super::phase3_swarm_runs::swarm_set_title(connection, params)),
        "runs.list" => super::phase3_swarm_runs::runs_list(connection, params),
        "runs.get" => super::phase3_swarm_runs::runs_get(connection, params),
        "runs.pieces" => super::phase3_swarm_runs::runs_pieces(connection, params),
        "runs.create" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_create(connection, params)),
        "runs.approvePlan" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_approve_plan(connection, params)),
        "runs.rejectPlan" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_reject_plan(connection, params)),
        "runs.retryPiece" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_retry_piece(connection, params)),
        "runs.sendBackPiece" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_send_back_piece(connection, params)),
        "runs.takeOverPiece" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_take_over_piece(connection, params)),
        "runs.widenScope" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_widen_scope(connection, params)),
        "runs.merge" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_merge(connection, params)),
        "runs.cancel" => require_driver(device).and_then(|_| super::phase3_swarm_runs::runs_cancel(connection, params)),
        // Phase 3 — PRO-640: Standalone Automations & Resident Personas (`automations: 1`).
        "automations.list" => super::phase3_automations::automations_list(params),
        "automations.get" => super::phase3_automations::automations_get(params),
        "automations.runs" => super::phase3_automations::automations_runs(params),
        "residents.list" => super::phase3_automations::residents_list(params),
        "automations.create" => require_driver(device).and_then(|_| super::phase3_automations::automations_create(connection, params)),
        "automations.update" => require_driver(device).and_then(|_| super::phase3_automations::automations_update(connection, params)),
        "automations.delete" => require_driver(device).and_then(|_| super::phase3_automations::automations_delete(connection, params)),
        "automations.setEnabled" => require_driver(device).and_then(|_| super::phase3_automations::automations_set_enabled(connection, params)),
        "automations.runNow" => require_driver(device).and_then(|_| super::phase3_automations::automations_run_now(connection, params)),
        "residents.update" => require_driver(device).and_then(|_| super::phase3_automations::residents_update(params)),
        "residents.setEnabled" => require_driver(device).and_then(|_| super::phase3_automations::residents_set_enabled(params)),
        // Phase 4 — PRO-641: Artifacts (`artifacts: 1`), Customizations (`customizations: 1`) & Host Admin (`hostAdmin: 1`).
        "artifacts.list" => super::phase4_artifacts_customizations::artifacts_list(connection, params),
        "artifacts.get" => super::phase4_artifacts_customizations::artifacts_get(connection, params),
        "teamArtifacts.list" => super::phase4_artifacts_customizations::team_artifacts_list(&manager.mobile, params),
        "teamArtifacts.get" => super::phase4_artifacts_customizations::team_artifacts_get(&manager.mobile, params),
        "customizations.list" => super::phase4_artifacts_customizations::customizations_list(connection, params),
        "customizations.setEnabled" => require_driver(device).and_then(|_| super::phase4_artifacts_customizations::customizations_set_enabled(params)),
        "mcp.probe" => require_driver(device).and_then(|_| super::phase4_artifacts_customizations::mcp_probe(connection, params)),
        "actions.list" => super::phase4_host_admin::actions_list(connection, params),
        "actions.states" => super::phase4_host_admin::actions_states(connection, params),
        "actions.run" => require_driver(device).and_then(|_| super::phase4_host_admin::actions_run(connection, params)),
        "setup.status" => super::phase4_host_admin::setup_status(connection, params),
        "setup.rerun" => require_driver(device).and_then(|_| super::phase4_host_admin::setup_rerun(connection, params)),
        "accounts.list" => super::phase4_host_admin::accounts_list(connection, params),
        "accounts.setDefault" => require_driver(device).and_then(|_| super::phase4_host_admin::accounts_set_default(params)),
        "accounts.setAutoSwitch" => require_driver(device).and_then(|_| super::phase4_host_admin::accounts_set_auto_switch(params)),
        "devices.list" => super::phase4_host_admin::devices_list(device, params),
        "devices.revoke" => require_driver(device).and_then(|_| super::phase4_host_admin::devices_revoke(connection, device, params)),
        "updater.status" => super::phase4_host_admin::updater_status(&manager.mobile, params),
        "updater.install" => require_driver(device).and_then(|_| super::phase4_host_admin::updater_install(&manager.mobile, params)),
        // Phase 4 — PRO-642: Full-Duplex Voice Mode & Read Aloud TTS (`voiceDuplex: 1`).
        "voice.status" => super::phase4_stats_previews_voice::voice_status(&manager.mobile, params),
        "voice.start" => require_driver(device).and_then(|_| super::phase4_stats_previews_voice::voice_start(&manager.mobile, connection, params)),
        "voice.stop" => require_driver(device).and_then(|_| super::phase4_stats_previews_voice::voice_stop(&manager.mobile, params)),
        "voice.interrupt" => require_driver(device).and_then(|_| super::phase4_stats_previews_voice::voice_interrupt(&manager.mobile, connection, params)),
        "voice.sendAudioChunk" => require_driver(device).and_then(|_| super::phase4_stats_previews_voice::voice_send_audio_chunk(&manager.mobile, params)),
        "voice.ttsSynthesize" => require_driver(device).and_then(|_| super::phase4_stats_previews_voice::voice_tts_synthesize(params)),
        // Phase 4 — PRO-643: Stats, Host Resources (`statsResources: 1`) & Previews/Visual Snapshots (`previewsSnapshots: 1`).
        "stats.usage" => super::phase4_stats_previews_voice::stats_usage(&manager.mobile, params),
        "status.quotas" => super::phase4_stats_previews_voice::status_quotas(connection, params),
        "status.resources" => super::phase4_stats_previews_voice::status_resources(connection, params),
        "status.killProcess" => require_driver(device).and_then(|_| super::phase4_stats_previews_voice::status_kill_process(connection, params)),
        "ports.list" => super::phase4_stats_previews_voice::ports_list(connection, params),
        "visual.snapshot" => super::phase4_stats_previews_voice::visual_snapshot(&manager.mobile, params),
        _ => return None,
    };
    Some(result)
}

/// What this Mac understands beyond the first phone protocol, through
/// `runtime`, the runtime the phone's connection was admitted by. A phone
/// sends a field only to a Mac that names it here: every params type refuses
/// fields it does not know. And it offers a feature only when it is named:
/// one that the app knows and its runtime does not would be offered and then
/// refused (#730), so those are named only as far as the runtime serves them
/// (`local_runtime::mobile::features`).
///
/// `bots` is named only while Settings → Bots is on
/// (`bots_on`): with it off, a phone shows nothing of the bots (PRO-479).
/// Turning it on or off tells every phone to ask again (`watch_bots_switch`).
fn capabilities_for(runtime: &crate::local_runtime::client::Build, bots_on: bool) -> Value {
    // `transcript`, `conditionalLists` and `promptImages` (`session.image`) are this app's own.
    // `notificationFilters`: notices carry a `kind`, and `notifications.subscribe`
    // and `notifications.missedSince` take a `filter` (#990).
    // `pushEncryption`: this app keeps the phone's push key and encrypts to it.
    // `prefetch`: `sync.prefetch` sends the newest part of the most recently
    // active conversations ahead of time, as `session.prefetch` (#1283).
    // `prefetchOpen`: it takes `open`, the conversations on the phone's screen, and sends none of them (#1337).
    // `prefetchTargets`: `sync.prefetchTargets` names the conversations a
    // prefetch would send, so the phone names its checkpoints for those (#1339).
    let mut named = json!({
        "transcript": 1,
        "conditionalLists": 1,
        "promptImages": 1,
        "notificationFilters": 1,
        "pushEncryption": 1,
        "prefetch": 1,
        "prefetchOpen": 1,
        "prefetchTargets": 1,
        "resumableUploads": 1,
        "videoThumbnails": 1,
    });
    // `sendIds`: `session.send` and `chat.post` take a `clientMessageId` (#675).
    // `sessionControls`: stop, interrupt, recovery, settings and continuing in
    // a new tab, as the desktop offers them.
    // `sessionCreate`: `sessions.options` and `sessions.create` start a session
    // as the desktop does. `macSettings`: `mac.settings` and `mac.setSettings`.
    // `terminal`: `terminal.open`, and terminal observations that carry the
    // pane's size, so the phone can emulate the screen and drive it.
    // `closeTab`: `session.closeTab` closes a tab as the desktop's tab strip does.
    // `questions`: `questions.respond` answers an agent's question as the desktop's card does (#979).
    // `bots`: `bots.list`, `bots.home`, `bots.items`, `bots.answer`, `bots.pause`,
    // `bots.resume` and `bots.pauseAll`, and `bot_question` notices (PRO-479).
    // `pin`: `sessions.pin`, `cloud.pins` and `cloud.pin` read and set what the
    // sidebar pins, sessions and cloud projects (#1403).
    for (feature, level) in [
        ("sendIds", 1), ("sessionControls", 1), ("sessionCreate", 1), ("macSettings", 1),
        ("terminal", 1), ("closeTab", 1), ("layeredConfiguration", 1), ("questions", 1),
        ("bots", 1), ("pin", 1), ("messageQueue", 1),
        ("sessionLifecycle", 1), ("composerExtras", 1), ("transcriptTools", 1), ("shellTerminals", 1),
        ("gitNetworkPr", 1), ("diffReview", 1), ("fsWrite", 1), ("issuesPipeline", 1), ("autoPr", 1), ("multiMachineTransfer", 1),
        ("botsManage", 1), ("swarmOrchestration", 1), ("automations", 1),
        ("artifacts", 1), ("customizations", 1), ("hostAdmin", 1), ("voiceDuplex", 1), ("statsResources", 1), ("previewsSnapshots", 1),
    ] {
        if matches!(feature, "bots" | "botsManage") && !bots_on { continue; }
        if runtime.mobile.get(feature).and_then(Value::as_u64).is_some_and(|served| served >= level) {
            named[feature] = json!(level);
        }
    }
    named
}

/// One bot, for a read or a pause.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotParams {
    id: String,
}

/// The owner's answer to a bot's question, from the phone (PRO-479): one of
/// its answers by index, or their own words, to the question they saw.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotAnswerParams {
    id: String,
    number: u64,
    #[serde(default)]
    answer: Option<u64>,
    #[serde(default)]
    text: Option<String>,
    /// The question's id as the phone was shown it (its `asked` time, for one an older build asked).
    #[serde(default)]
    question: Option<String>,
}

impl BotAnswerParams {
    fn into_call(self) -> Value {
        let mut call = json!({"operation": "answer", "id": self.id, "number": self.number});
        match (self.answer, self.text) {
            (Some(index), _) => call["answer"] = json!(index),
            (None, Some(text)) => call["text"] = json!(text),
            (None, None) => {}
        }
        if let Some(question) = self.question { call["question"] = json!(question); }
        call
    }
}

/// What a phone is told when the runtime refuses an operation it does not
/// know: a feature this Mac named and its runtime cannot serve after all.
pub(crate) const OUTDATED: &str = "TerminalX on your Mac needs updating or restarting to do this.";

/// The runtime's refusal of an operation it does not know, said so a person
/// knows what to do (#730). Any other error is left as it is.
fn outdated(error: anyhow::Error) -> anyhow::Error {
    let unknown = error.chain().any(|cause| cause.downcast_ref::<crate::local_runtime::client::Refused>()
        .is_some_and(|refused| refused.message == crate::local_runtime::mobile::UNSUPPORTED));
    if unknown { anyhow!("{}", crate::platform_profile::localize(OUTDATED)) } else { error }
}

/// One tab, for a control that takes nothing else.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PromptImageParams {
    session_id: String,
    tab_id: String,
    /// The image's place on the Mac, as the transcript names it.
    path: String,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    max_bytes: Option<usize>,
}

/// Target raw chunk size when streaming large media files across multiple RPC responses.
/// Kept well inside both Direct and fragmented Relay limits and rounded down to a multiple
/// of 3 so every non-final base64 chunk has no `=` padding.
const MEDIA_CHUNK_TARGET_BYTES: usize = (1024 * 1024 / 3) * 3;

struct MediaChunk {
    bytes: Vec<u8>,
    offset: u64,
    next_offset: u64,
    has_more: bool,
    chunked: bool,
}

fn read_media_chunk(
    mut file: std::fs::File,
    total_size: u64,
    offset: Option<u64>,
    max_bytes: Option<usize>,
    wire_limit: usize,
    envelope_overhead: usize,
) -> Result<MediaChunk> {
    use crate::remote::protocol::RpcError;
    use std::io::{Read, Seek, SeekFrom};

    let effective_limit = wire_limit.min(super::PAIRING_MESSAGE_BYTES_LIMIT);
    let available_b64 = effective_limit.saturating_sub(envelope_overhead.saturating_add(256));
    let raw_from_wire = (available_b64 / 4) * 3;
    if raw_from_wire == 0 && (total_size > 0 || effective_limit < envelope_overhead.saturating_add(256)) {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::new(
            "too_large",
            "Active transport wire limit is too small to carry a media preview chunk.",
        ))));
    }

    let start = offset.unwrap_or(0);
    if start > total_size {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid(
            "Media preview offset exceeds file size.",
        ))));
    }

    let chunked_requested = offset.is_some() || max_bytes.is_some();
    let fits_single = !chunked_requested && total_size <= raw_from_wire as u64;
    let read_limit: usize = if fits_single {
        total_size as usize
    } else {
        let mut target = match max_bytes {
            Some(requested) => requested.max(1).min(raw_from_wire),
            None => raw_from_wire.min(MEDIA_CHUNK_TARGET_BYTES),
        };
        if target >= 3 {
            target = (target / 3) * 3;
        }
        target.max(1).min(raw_from_wire)
    };

    if start > 0 {
        file.seek(SeekFrom::Start(start))?;
    }
    let remaining = total_size.saturating_sub(start).min(read_limit as u64) as usize;
    let mut bytes = Vec::with_capacity(remaining);
    file.take(read_limit as u64).read_to_end(&mut bytes)?;
    let next_offset = start.saturating_add(bytes.len() as u64);
    let has_more = !bytes.is_empty() && next_offset < total_size;
    Ok(MediaChunk {
        bytes,
        offset: start,
        next_offset,
        has_more,
        chunked: !fits_single,
    })
}

/// An image a prompt in this session carried, for the phone to draw where the
/// desktop draws it. Only the session's own attachments are read: any other
/// path, a link out of that folder among them, is refused.
#[cfg(test)]
fn prompt_image(params: &PromptImageParams) -> Result<Value> {
    prompt_image_with_limit(params, super::PAIRING_MESSAGE_BYTES_LIMIT)
}

fn prompt_image_with_limit(params: &PromptImageParams, wire_limit: usize) -> Result<Value> {
    validate_session_tab(&params.session_id, &params.tab_id)?;
    let folder = store::attachments_dir(&params.session_id)?.canonical()?;
    let path = Path::new(&params.path).canonical().map_err(|_| anyhow!("{}", crate::platform_profile::localize("The image is no longer on the Mac.")))?;
    if !path.starts_with(&folder) {
        bail!("That image is not one of this session's attachments.");
    }
    let media_type = match path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("heic") => "image/heic",
        _ => bail!("That attachment is not an image."),
    };
    let file = crate::workspace_file::open(&folder, &path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        bail!("That attachment is not an image.");
    }
    let total_size = meta.len();
    let overhead = 256 + media_type.len();
    let chunk = read_media_chunk(file, total_size, params.offset, params.max_bytes, wire_limit, overhead)?;
    let data = general_purpose::STANDARD.encode(&chunk.bytes);
    let reply = if chunk.chunked {
        json!({
            "mediaType": media_type,
            "sizeBytes": total_size,
            "offset": chunk.offset,
            "nextOffset": chunk.next_offset,
            "hasMore": chunk.has_more,
            "data": data,
        })
    } else {
        json!({ "mediaType": media_type, "data": data })
    };
    let encoded_len = serde_json::to_vec(&reply)?.len();
    if encoded_len + 256 > wire_limit || encoded_len + 256 > super::PAIRING_MESSAGE_BYTES_LIMIT {
        return Err(anyhow::Error::new(PhoneRpcError(crate::remote::protocol::RpcError::new(
            "too_large",
            format!("Encoded prompt image ({}) exceeds the active transport wire limit.", megabytes(encoded_len)),
        ))));
    }
    Ok(reply)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TabControlParams {
    session_id: String,
    tab_id: String,
}
impl TabControlParams {
    fn into_call(self) -> Value { json!({"sessionId": self.session_id, "tabId": self.tab_id}) }
}

/// Auto PR in the chat box (`session.autoPr`): of a session, or of one about to start in a project.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutoPrParams {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    use_worktree: bool,
    #[serde(default)]
    set: Option<crate::issue_pipeline::auto_pr::Choice>,
}

/// Pin or unpin a session on the Mac (`sessions.pin`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PinParams {
    session_id: String,
    pinned: bool,
}

/// Pin or unpin a cloud project on the Mac (`cloud.pin`): by its
/// organization and its repository identity, as the sidebar names it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CloudPinParams {
    org_id: String,
    identity: String,
    pinned: bool,
}

/// The cloud projects pinned on this Mac, per organization (`cloud.pins`).
fn cloud_pins_reply() -> Result<Value> {
    Ok(json!({ "orgs": store::cloud_pins::load()?.orgs }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelsParams {
    #[serde(default)]
    refresh: bool,
}

/// A model, an effort (none for the agent's own default) or a permission mode.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TabSettingParams {
    session_id: String,
    tab_id: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    mode: Option<String>,
}
impl TabSettingParams {
    fn into_call(self, method: &str) -> Value {
        let mut call = json!({"sessionId": self.session_id, "tabId": self.tab_id});
        match method {
            "session.setModel" => call["model"] = json!(self.model.unwrap_or_default()),
            "session.setEffort" => call["effort"] = json!(self.effort),
            _ => call["mode"] = json!(self.mode.unwrap_or_default()),
        }
        call
    }
}

/// "Continue in new session": the source tab, the new tab's agent and
/// settings, and the prompt built from the prepared context.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContinueParams {
    session_id: String,
    tab_id: String,
    tab: ContinueTab,
    prompt: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContinueTab {
    harness: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    permission_mode: Option<String>,
}

fn request_id(request: &Value) -> &str {
    request.get("id").and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn success_response(id: &str, result: Value) -> Value {
    json!({ "id": id, "ok": true, "result": result, "_meta": { "runtimeId": "desktop" } })
}

pub(super) fn parse_params<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T> {
    serde_json::from_value(params).context("invalid paired-device RPC params")
}

pub(super) fn no_params(params: &Value) -> Result<()> {
    if params.as_object().is_some_and(serde_json::Map::is_empty) {
        Ok(())
    } else {
        bail!("this method accepts no params")
    }
}

fn require_driver(device: &DeviceEntry) -> Result<()> {
    if device.scope == DeviceScope::Driver {
        Ok(())
    } else {
        bail!("this paired device is read-only")
    }
}

/// What the Mac's project list calls a session's row: its branch, by the
/// label the reader gave it, or `None` when the branch is only a drawn
/// worktree name (`dc/calm-ember-panda`), which the list leaves for the
/// conversation's title.
fn row_branch(session: &SessionEntry, labels: Option<&std::collections::BTreeMap<String, String>>) -> Option<String> {
    let branch = session.branch.as_deref().filter(|branch| !branch.is_empty())?;
    if let Some(label) = labels.and_then(|labels| labels.get(branch)) {
        return Some(label.clone());
    }
    let name = branch.rsplit('/').next().unwrap_or(branch);
    (!crate::names::is_worktree_name(name)).then(|| branch.to_string())
}

/// The group a paired phone files quick chats under.
const QUICK_CHATS_PROJECT: &str = "Quick chats";

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionSummariesParams {
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    include_archived: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionOptionsParams {
    #[serde(default)]
    project_id: Option<String>,
}

fn session_summaries(connection: &MobileConnection, include_archived: bool) -> Result<Value> {
    summaries_with_row_statuses_filtered(connection.call("rowStatuses", json!({})).unwrap_or(Value::Null), include_archived)
}

/// `row_statuses` maps a session id to its row status; a runtime without them leaves them out.
#[cfg_attr(not(test), allow(dead_code))]
fn summaries_with_row_statuses(row_statuses: Value) -> Result<Value> {
    summaries_with_row_statuses_filtered(row_statuses, false)
}

fn summaries_with_row_statuses_filtered(row_statuses: Value, include_archived: bool) -> Result<Value> {
    let live = store::conversation_titles::backfill_matching(|session| include_archived || !session.archived)?;
    let snippets: HashMap<_, _> = summaries::collect_for_sessions(&live)?
        .into_iter()
        .map(|summary| (summary.session_id.clone(), summary))
        .collect();
    // The names the reader gave branches, by project, as the Mac's project list shows them.
    let labels: HashMap<String, std::collections::BTreeMap<String, String>> =
        store::projects::list()?.0.into_iter().map(|project| (project.path, project.branch_labels)).collect();
    let mut closed_by_session: HashMap<String, Vec<Value>> = HashMap::new();
    if let Ok(tab_state) = index::tab_state() {
        for closed in tab_state.closed {
            closed_by_session.entry(closed.session_id).or_default().push(json!({
                "id": closed.tab.id,
                "title": closed.tab.title,
                "harness": closed.tab.harness,
                "closedAt": closed.closed_at,
            }));
        }
    }
    let ranks = pinned_ranks(&live, &index::sidebar_order()?);
    // Where each session's own pipeline stands; older phones ignore it.
    let mut pipelines = super::phase2_issues_pipeline::pipelines_by_author();
    let bots = crate::bots::phone::row_bots();
    // Soonest active bot check-in per session (sanitized, without internal prompt).
    let mut checkins_by_session: HashMap<String, Value> = HashMap::new();
    if let Ok(pending_checkins) = crate::bots::checkins::list(None, None, false) {
        for checkin in pending_checkins {
            checkins_by_session
                .entry(checkin.session_id.clone())
                .or_insert_with(|| crate::bots::phone::sanitize_checkin(&checkin));
        }
    }
    let mut sessions = Vec::new();
    for session in live {
        let summary = snippets.get(&session.id);
        // The name made for each tab, as the Mac names it (absent for a tab the
        // reader named or one nothing has been made for); older phones ignore it.
        let generated = summaries::generated_tab_titles(&session);
        // A quick chat has no project: its path is a scratch directory named
        // for the session, which would give the phone one group per chat.
        let quick = session.is_quick();
        let automation = session.automation.as_ref().map(|automation| automation.id.clone());
        let project = if quick { QUICK_CHATS_PROJECT.to_string() } else { file_name(&session.project_path) };
        let worktree = session_worktree_label(&session);
        let branch = if quick { None } else { row_branch(&session, labels.get(&session.project_path)) };
        let closed_tabs = closed_by_session.remove(&session.id).unwrap_or_default();
        // One only on by default carries nothing yet, and a phone from before it knew that would show the session as at work.
        let pipeline = pipelines.remove(&session.id).filter(|pipeline| !pipeline.standby).map(|pipeline| super::phase2_issues_pipeline::pipeline_summary(&pipeline, &session.cwd));
        // Match desktop's `conversationTitle` rule (`src/lib/sessions.ts`): multi-tab
        // sessions use `session.title`, while single-tab sessions prefer the tab's title
        // when present so desktop and mobile always show the same session title.
        let own_title = session.title.trim();
        let bot = crate::bots::phone::row_bot(&bots, &session);
        let goes_on: Vec<Option<i64>> = session.tabs.iter().map(|tab| tab.goes_on_at()).collect();
        let failed: Vec<bool> = session.tabs.iter().map(|tab| tab.turn_failed()).collect();
        let display_title = if session.tabs.len() > 1 && !own_title.is_empty() {
            own_title.to_string()
        } else {
            let active_tab = session
                .active_tab
                .as_deref()
                .and_then(|id| session.tabs.iter().find(|tab| tab.id == id))
                .or_else(|| session.tabs.first());
            active_tab
                .and_then(|tab| tab.title.as_deref())
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| session.title.clone())
        };
        let aside = session.set_aside.clone().map(|aside| {
            let said = session.tabs.iter().map(|tab| tab.unknown.get("lastMessageAt").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>();
            (aside, said)
        });
        let mut row = json!({
            "id": session.id,
            "kind": if quick { "quick" } else { "project" },
            "branch": branch,
            "title": display_title,
            "manualStatus": session.manual_status,
            "archived": session.archived,
            "project": project,
            "worktree": worktree,
            "modified": summary.map(|row| row.updated_at.clone()).unwrap_or(session.modified),
            "lastPrompt": summary.and_then(|row| row.last_prompt.clone()),
            "lastReply": summary.and_then(|row| row.last_reply.clone()),
            "issueRef": session.issue.as_ref().map(|issue| issue.identifier.clone()),
            // Pinned on the Mac: the phone lists it in its Pinned section (#1403),
            // at `pinnedRank` while the sidebar is in its custom order. Older phones ignore both.
            "pinned": session.pinned,
            "pinnedRank": ranks.get(&session.id),
            "rowStatus": row_statuses[&session.id],
            "closedTabs": closed_tabs,
            "tabs": session.tabs.into_iter().map(|tab| json!({
                "id": tab.id,
                "title": tab.title,
                "generatedTitle": generated.get(&tab.id),
                "swarmWorker": tab.unknown.get("swarmWorker").and_then(Value::as_str),
                "harness": tab.harness,
                "status": tab.status,
                "markedUnread": tab.marked_unread,
                // When the tab was last active: the phone's list shows it on each tab's row.
                "modified": tab.modified,
            })).collect::<Vec<_>>(),
        });
        // When a tab that was cut off goes on by itself, so the phone calls nobody for it. Left out otherwise.
        for (tab, at) in goes_on.into_iter().enumerate() {
            if let Some(at) = at { row["tabs"][tab]["goesOnAt"] = json!(at); }
        }
        // A tab whose last turn failed, until somebody looks: it may still wait, with its warning, and asks nothing.
        for (tab, _) in failed.into_iter().enumerate().filter(|(_, failed)| *failed) {
            row["tabs"][tab]["turnFailed"] = json!(true);
        }
        // Left out, not null, for a session with none: as an older host answers.
        if let Some(pipeline) = pipeline { row["pipeline"] = pipeline; }
        // The bot it works for, likewise; older phones ignore it.
        if let Some(bot) = bot { row["bot"] = bot; }
        // The phone's front desk leaves an automation's finished runs out, as the desktop's does.
        if let Some(id) = automation { row["automation"] = json!({ "id": id }); }
        if let Some(checkin) = checkins_by_session.remove(&session.id) { row["checkIn"] = checkin; }
        // Put aside by the person, and the session that started this one, whose mark holds for it too: the phone
        // leaves both out by the desktop's rule (`packages/portable/src/setAside.ts`). Older phones ignore them.
        if let Some((aside, said)) = aside {
            row["setAside"] = json!(aside);
            // What was said since then brings it back.
            for (tab, said) in row["tabs"].as_array_mut().into_iter().flatten().zip(said) { tab["lastMessageAt"] = said; }
        }
        if let Some(parent) = &session.parent { row["parentId"] = json!(parent.session_id); }
        sessions.push(row);
    }
    sessions.sort_by(|left, right| {
        right
            .get("modified")
            .and_then(Value::as_str)
            .cmp(&left.get("modified").and_then(Value::as_str))
    });
    Ok(json!({ "sessions": sessions }))
}

/// Where each pinned session stands in the Mac's Pinned group while the
/// sidebar is in its custom (dragged) order, as the sidebar places them
/// (`customSessionOrder`): sessions the saved order does not hold yet first,
/// newest created first, then the saved order. Empty otherwise: the phone
/// lists them by their latest activity then (#1403).
fn pinned_ranks(sessions: &[index::SessionEntry], order: &index::SidebarOrder) -> HashMap<String, usize> {
    if !order.custom { return HashMap::new(); }
    let saved: HashMap<&str, usize> = order.sessions.iter().enumerate().map(|(at, id)| (id.as_str(), at)).collect();
    let mut pinned: Vec<_> = sessions.iter().filter(|session| session.pinned).collect();
    pinned.sort_by(|a, b| {
        let (left, right) = (saved.get(a.id.as_str()), saved.get(b.id.as_str()));
        // `None` (not saved yet) sorts before every saved place, as on the Mac.
        left.cmp(&right).then_with(|| b.created.cmp(&a.created)).then_with(|| a.id.cmp(&b.id))
    });
    pinned.into_iter().enumerate().map(|(rank, session)| (session.id.clone(), rank)).collect()
}

/// What the phone's end of the connection can do (#669). Unknown fields are
/// ignored: a phone newer than this desktop may offer more than it knows.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NegotiateParams {
    #[serde(default)]
    fragments: Option<u64>,
}

fn negotiate(connection: &MobileConnection, params: NegotiateParams) -> Value {
    if connection.wire.negotiate(params.fragments) {
        json!({ "fragments": super::wire::FRAGMENTS_VERSION })
    } else {
        json!({})
    }
}

fn file_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("Project")
        .into()
}

// A content checkpoint, not a maximum event sequence: rewrites, reconciliation,
// truncation and replacement logs must never silently keep stale cached events.
const SYNC_PAGE_EVENTS: usize = 500;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SyncCursor {
    pub offset: usize,
    pub digest: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionSyncParams {
    session_id: String,
    tab_id: String,
    cursor: Option<SyncCursor>,
}

fn conditional(mut value: Value, previous: Option<String>) -> Result<Value> {
    let version = format!("{:x}", Sha256::digest(serde_json::to_vec(&value)?));
    if previous.as_deref() == Some(&version) {
        return Ok(json!({ "notModified": true, "version": version }));
    }
    value["version"] = json!(version);
    Ok(value)
}

fn session_sync(connection: &MobileConnection, request_id: &str, params: SessionSyncParams) -> Result<Value> {
    // Read errors are not deletions. Only an authoritative index absence clears
    // the phone's copy.
    let present = index::stored()?.iter().any(|session|
        session.id == params.session_id && session.tab(&params.tab_id).is_some());
    if !present {
        return Ok(json!({ "deleted": true }));
    }
    connection.remember_active_session(&params.session_id);
    let path = store::log_path(&params.session_id, &params.tab_id)?;
    // The next page of a read this connection is part way through (#1283):
    // the first page reconciled, and a live event asks for another read anyway.
    let continuing = params.cursor.as_ref()
        .is_some_and(|cursor| connection.sync_cache.continuing(&params.session_id, &params.tab_id, cursor));
    if !continuing {
        connection.call("reconcile", json!({"sessionId":params.session_id,"tabId":params.tab_id}))?;
    }
    // Reconciliation publishes to the log. Read canonical file order again:
    // another publisher may have appended between the first read and publish.
    let limits = connection.wire.reply_limits(TAIL_RESPONSE_BYTES_LIMIT);
    synced_page((&connection.sync_cache, Reader::Phone), &path, params.cursor.as_ref(), &params.session_id, &params.tab_id, request_id, limits)
}

/// A `session.sync` page of the log at `path`. A cursor this connection
/// verified before is continued from the bytes appended since, without reading
/// or hashing the log again (#1283); any other, or a log that is not the one
/// verified plus appended lines, is checked against the whole log as before.
/// The page's end is kept as `reader`'s checkpoint, beside the other's.
fn synced_page(reader: (&ConnectionSyncCache, Reader), path: &Path, cursor: Option<&SyncCursor>, session: &str, tab: &str, request_id: &str, limits: ReplyLimits) -> Result<Value> {
    synced_page_while(reader, path, cursor, session, tab, request_id, limits, Wanted::ALWAYS)
}

/// `synced_page`, given up with `Stopped` once it is no longer `wanted`: a
/// prefetch that a newer one replaced stops inside a whole-log read (#1338).
/// Nothing is kept of a page given up.
#[allow(clippy::too_many_arguments)]
fn synced_page_while((cache, reader): (&ConnectionSyncCache, Reader), path: &Path, cursor: Option<&SyncCursor>, session: &str, tab: &str, request_id: &str, limits: ReplyLimits, wanted: Wanted) -> Result<Value> {
    if let Some(cursor) = cursor {
        if let Some(verified) = cache.matching(session, tab, cursor) {
            if let Some(tail) = super::sync_cache::read_after(path, &verified, wanted)? {
                let page = forward_page(verified.hash.clone(), verified.offset, &tail.events, request_id, limits)?;
                cache.store(session, tab, reader, verified.advance(&page, &tail));
                return Ok(page.value);
            }
        }
    }
    let log = super::sync_cache::read_log(path, wanted)?;
    let page = sync_page_state(&log.events, cursor, session, tab, request_id, limits, wanted)?;
    cache.store(session, tab, reader, Verified::of_log(&page, &log));
    Ok(page.value)
}

/// How long the first page of a chat takes and how big it is, on real logs:
/// `TERMINALX_BENCH_LOGS=name=path,... cargo test --release --lib bench_phone_first_page -- --ignored --nocapture`.
/// With `TERMINALX_BENCH_PAGES`, each page is written there for the phone fixture. Nothing a chat says is printed.
#[cfg(test)]
#[test]
#[ignore = "a benchmark on logs named in the environment"]
fn bench_phone_first_page() {
    let logs = std::env::var("TERMINALX_BENCH_LOGS").expect("TERMINALX_BENCH_LOGS");
    for (name, path) in logs.split(',').filter_map(|log| log.split_once('=')) {
        let mut times = Vec::new();
        let mut page = Value::Null;
        for _ in 0..7 {
            let cache = ConnectionSyncCache::default();
            let at = std::time::Instant::now();
            page = synced_page((&cache, Reader::Phone), Path::new(path), None, "s", "t", "bench", ReplyLimits { page: TAIL_RESPONSE_BYTES_LIMIT, single: TAIL_RESPONSE_BYTES_LIMIT }).unwrap();
            times.push(at.elapsed().as_millis());
        }
        times.sort_unstable();
        let bytes = serde_json::to_vec(&page).unwrap();
        println!("{name}: {} ms ({}-{}), {} events, {} KB", times[3], times[0], times[6], page["events"].as_array().unwrap().len(), bytes.len() / 1024);
        if let Ok(dir) = std::env::var("TERMINALX_BENCH_PAGES") { std::fs::write(Path::new(&dir).join(format!("{name}.json")), &bytes).unwrap(); }
    }
}

#[cfg(test)]
fn sync_page(events: &[AgentEvent], cursor: Option<&SyncCursor>, session: &str, tab: &str, request_id: &str, limits: ReplyLimits) -> Result<Value> {
    Ok(sync_page_state(events, cursor, session, tab, request_id, limits, Wanted::ALWAYS)?.value)
}

/// A sync page, and the checkpoint it ends at: its cursor's offset and the
/// hash of every record before it, to continue from.
pub(super) struct SyncedPage {
    pub value: Value,
    pub end: usize,
    pub hash: Sha256,
    pub has_more: bool,
}

/// A new hash over a conversation's records, bound to its identity and protocol generation.
pub(super) fn sync_hash(session: &str, tab: &str) -> Result<Sha256> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(1, session, tab))?);
    Ok(hash)
}

fn hash_events<'a>(hash: &mut Sha256, events: impl IntoIterator<Item = &'a AgentEvent>, wanted: Wanted) -> Result<()> {
    for (index, event) in events.into_iter().enumerate() {
        if index % WANTED_EVERY == 0 { wanted.check()?; }
        hash.update(serde_json::to_vec(event)?);
        hash.update(b"\n");
    }
    Ok(())
}

/// The sync reply's metadata at its largest, for a log of `total` records,
/// so a page leaves room for it. False is longer than true.
fn sync_envelope(request_id: &str, total: usize, limits: ReplyLimits) -> Result<(usize, usize)> {
    let envelope = success_response(request_id, json!({
        "events": [], "reset": false, "hasMore": false, "hasEarlier": false,
        "cursor": SyncCursor { offset: total, digest: "0".repeat(64) },
    }));
    let envelope = serde_json::to_vec(&envelope)?.len();
    let budget = limits.page.checked_sub(envelope).context("transcript request envelope is too large")?;
    let single = limits.single.checked_sub(envelope).context("transcript request envelope is too large")?;
    Ok((budget, single))
}

fn sync_page_state(events: &[AgentEvent], cursor: Option<&SyncCursor>, session: &str, tab: &str, request_id: &str, limits: ReplyLimits, wanted: Wanted) -> Result<SyncedPage> {
    // Hash canonical records with explicit boundaries, including conversation
    // identity and protocol generation. Stable across desktop restarts.
    let mut hash = sync_hash(session, tab)?;
    let offset = cursor.map_or(0, |c| c.offset);
    hash_events(&mut hash, events.iter().take(offset), wanted)?;
    let valid = cursor.is_some_and(|c| c.offset <= events.len()
        && c.digest == format!("{:x}", hash.clone().finalize()));
    if valid {
        return forward_page(hash, offset, &events[offset..], request_id, limits);
    }
    let mut start = events.len();
    let mut turns = 0;
    for event in events.iter().rev().take(SYNC_PAGE_EVENTS) {
        start -= 1;
        if matches!(event.payload, Payload::UserMessage { .. }) { turns += 1; }
        if turns == 20 { break; }
    }
    let (budget, single) = sync_envelope(request_id, events.len(), limits)?;
    // Serialize the candidate reset suffix once and reuse those bytes for
    // budgeting, hashing, and fitting instead of 3-4x re-serialization (P-37).
    let suffix_raw: Vec<Vec<u8>> = events[start..]
        .iter()
        .map(serde_json::to_vec)
        .collect::<std::result::Result<_, _>>()?;
    let keep = sync_raw_count(suffix_raw.iter().rev().map(Vec::len), budget);
    let keep_offset = suffix_raw.len() - keep;
    start += keep_offset;
    let mut hash = sync_hash(session, tab)?;
    hash_events(&mut hash, &events[..start - keep_offset], wanted)?;
    for (index, raw) in suffix_raw.iter().enumerate() {
        if index % WANTED_EVERY == 0 { wanted.check()?; }
        hash.update(raw);
        hash.update(b"\n");
    }
    let page = suffix_raw[keep_offset..]
        .iter()
        .map(|raw| fit_event_from_bytes(raw, single))
        .collect::<Result<Vec<_>>>()?;
    Ok(SyncedPage {
        value: json!({
            "events": page, "reset": true,
            "cursor": SyncCursor { offset: events.len(), digest: format!("{:x}", hash.clone().finalize()) },
            "hasMore": false, "hasEarlier": start > 0,
        }),
        end: events.len(), hash, has_more: false,
    })
}

/// The forward page after a verified checkpoint: `hash` covers the `start`
/// records before it, and `rest` is every record after them. A page is a
/// prefix of `rest`; it cannot skip an oversized event either.
pub(super) fn forward_page(mut hash: Sha256, start: usize, rest: &[AgentEvent], request_id: &str, limits: ReplyLimits) -> Result<SyncedPage> {
    let total = start + rest.len();
    let (budget, single) = sync_envelope(request_id, total, limits)?;
    // Serialize each page event once and reuse its bytes for budgeting,
    // hashing, and fitting (P-37).
    let mut bytes = 0usize;
    let mut page = Vec::new();
    for event in rest.iter().take(SYNC_PAGE_EVENTS) {
        let raw = serde_json::to_vec(event)?;
        let size = raw.len() + usize::from(!page.is_empty());
        if !page.is_empty() && bytes + size > budget {
            break;
        }
        bytes += size;
        hash.update(&raw);
        hash.update(b"\n");
        page.push(fit_event_from_bytes(&raw, single)?);
    }
    let end = start + page.len();
    Ok(SyncedPage {
        value: json!({
            "events": page, "reset": false,
            "cursor": SyncCursor { offset: end, digest: format!("{:x}", hash.clone().finalize()) },
            "hasMore": end < total, "hasEarlier": start > 0,
        }),
        end, hash, has_more: end < total,
    })
}

/// What one `sync.prefetch` sends at most (#1283): the most recently active
/// sessions, the most recently active tabs of each, and bytes in all. Each
/// message is held well under a Relay frame, so a live event waits behind
/// at most one of them.
const PREFETCH_SESSIONS: usize = 8;
const PREFETCH_TABS_PER_SESSION: usize = 3;
const PREFETCH_BYTES: usize = 2 * 1024 * 1024;
const PREFETCH_MESSAGE_BYTES: usize = 256 * 1024;
/// The checkpoints a phone may name: it names those of the conversations it keeps.
const PREFETCH_KNOWN: usize = 256;
/// A conversation the phone read this recently counts as open on its screen,
/// which polls every 15 s, and reads at once when it opens.
const PREFETCH_READING: std::time::Duration = std::time::Duration::from_secs(45);
/// A prefetch message waits until the connection's queue is at least half free, and gives up after this.
const PREFETCH_ROOM_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrefetchParams {
    /// False stops a prefetch under way: the phone went to the background, or the setting was turned off.
    enabled: bool,
    /// The checkpoints of the conversations the phone keeps: those are sent from there.
    #[serde(default)]
    known: Vec<KnownTranscript>,
    /// The conversations open on the phone's screen (#1337): they read for
    /// themselves, and the phone drops a page sent for one, so none is sent.
    /// A phone that names them, even as none, names all of them (#1381); one
    /// that leaves them out is judged by what it read a moment ago.
    #[serde(default)]
    open: Option<Vec<OpenTranscript>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenTranscript {
    session_id: String,
    tab_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KnownTranscript {
    session_id: String,
    tab_id: String,
    cursor: SyncCursor,
}

/// Starts sending, or stops, the newest part of the most recently active
/// conversations (#1283). The phone asks only when its person turned the
/// setting on, and stops it when it goes to the background: it spends the
/// phone's data. Each is a `session.sync` page as the phone would have read
/// it, from the checkpoint the phone named, or the newest part when it named
/// none; a conversation with nothing new is not sent.
fn prefetch(connection: &Arc<MobileConnection>, params: PrefetchParams) -> Result<Value> {
    if !params.enabled {
        connection.prefetch.stop();
        return Ok(json!({ "enabled": false }));
    }
    if params.known.len() > PREFETCH_KNOWN || params.open.as_ref().is_some_and(|open| open.len() > PREFETCH_KNOWN) {
        connection.prefetch.stop();
        bail!("a prefetch names at most {PREFETCH_KNOWN} conversations");
    }
    let open: Option<HashSet<(String, String)>> = params.open
        .map(|open| open.into_iter().map(|open| (open.session_id, open.tab_id)).collect());
    let known: HashMap<(String, String), SyncCursor> = params.known.into_iter()
        .map(|known| ((known.session_id, known.tab_id), known.cursor)).collect();
    // Replaces the one under way, if any: never more than one thread at work for a connection.
    connection.prefetch.submit(PrefetchJob { connection: Arc::downgrade(connection), known, open })?;
    Ok(json!({ "enabled": true, "sessions": PREFETCH_SESSIONS, "bytes": PREFETCH_BYTES }))
}

/// The conversations a `sync.prefetch` started now would send (#1339). A
/// phone keeps more conversations than it can name checkpoints for; it asks
/// this first and names the checkpoints of these, so a conversation it keeps
/// is sent from where its copy ends, not as a newest part it would drop. The
/// list is at most `PREFETCH_SESSIONS` × `PREFETCH_TABS_PER_SESSION` long.
fn prefetch_targets_reply() -> Result<Value> {
    let targets = prefetch_targets(&index::stored()?);
    Ok(json!({ "targets": targets.into_iter().map(|(session, tab)| json!({ "sessionId": session, "tabId": tab })).collect::<Vec<_>>() }))
}

/// What one `sync.prefetch` asked for.
struct PrefetchJob {
    connection: std::sync::Weak<MobileConnection>,
    known: HashMap<(String, String), SyncCursor>,
    /// None from a phone that does not name them.
    open: Option<HashSet<(String, String)>>,
}

/// Sends one `sync.prefetch`'s conversations, until it is done, no longer
/// `wanted`, or the connection closes. Each check comes before an expensive
/// step and before each send, and the log reads and hashes check as they go,
/// so a replaced prefetch reads and sends nothing more.
fn run_prefetch(job: PrefetchJob, wanted: &dyn Fn() -> bool) {
    use std::sync::atomic::Ordering;
    let current = |connection: &MobileConnection| !connection.closed.load(Ordering::SeqCst) && wanted();
    let targets = match index::stored() {
        Ok(sessions) => prefetch_targets(&sessions),
        Err(error) => { log::warn!("prefetch skipped: the session index did not load: {error:#}"); return; }
    };
    let mut sent = 0;
    for (session, tab) in targets {
        let Some(connection) = job.connection.upgrade() else { return };
        if PREFETCH_BYTES - sent < 16 * 1024 || !current(&connection) || !connection.room_for_prefetch(&current) { return; }
        if reading_for_itself(&connection.sync_cache, job.open.as_ref(), &session, &tab) { continue; }
        let after = job.known.get(&(session.clone(), tab.clone()));
        let still = || current(&connection);
        match prefetch_message(&connection, &session, &tab, after, PREFETCH_BYTES - sent, Wanted(&still)) {
            Ok(Some(message)) => {
                let size = serde_json::to_vec(&message).map_or(usize::MAX, |bytes| bytes.len());
                if size > PREFETCH_BYTES - sent || !current(&connection) { return; }
                // Room was made for it; a queue that filled since is left to live events.
                if connection.outbound.try_send(message).is_err() { return; }
                sent += size;
            }
            Ok(None) => {}
            Err(error) if error.is::<Stopped>() => return,
            Err(error) => log::debug!("prefetch of {session}/{tab} skipped: {error:#}"),
        }
        drop(connection);
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Whether the phone reads this conversation for itself, so a prefetch leaves
/// it (#1337): it named it open; or, from a phone that names none, it read
/// it on this connection a moment ago, as one open on screen does. A phone's
/// own list is the whole of it (#1381): one it just closed is sent its new
/// events. The phone drops a page sent for an open one, and the data it
/// spent on that page is wasted.
fn reading_for_itself(cache: &ConnectionSyncCache, open: Option<&HashSet<(String, String)>>, session: &str, tab: &str) -> bool {
    match open {
        Some(open) => open.contains(&(session.to_string(), tab.to_string())),
        None => cache.read_within(session, tab, PREFETCH_READING),
    }
}

/// The conversations a prefetch sends, most recently active first: the
/// newest tabs of the newest sessions that are not archived.
fn prefetch_targets(sessions: &[SessionEntry]) -> Vec<(String, String)> {
    let latest = |session: &&SessionEntry| session.tabs.iter().map(|tab| tab.modified.as_str())
        .chain([session.modified.as_str()]).max().unwrap_or_default().to_string();
    let mut sessions: Vec<_> = sessions.iter().filter(|session| !session.archived).collect();
    sessions.sort_by_cached_key(|session| std::cmp::Reverse(latest(session)));
    sessions.into_iter().take(PREFETCH_SESSIONS).flat_map(|session| {
        let mut tabs: Vec<_> = session.tabs.iter().collect();
        tabs.sort_by(|left, right| right.modified.cmp(&left.modified));
        tabs.into_iter().take(PREFETCH_TABS_PER_SESSION).map(move |tab| (session.id.clone(), tab.id.clone()))
    }).collect()
}

/// One conversation's `session.prefetch`, at most `budget` bytes of page;
/// `None` when the phone's checkpoint is already the end.
fn prefetch_message(connection: &MobileConnection, session: &str, tab: &str, after: Option<&SyncCursor>, budget: usize, wanted: Wanted) -> Result<Option<Value>> {
    let path = store::log_path(session, tab)?;
    // The wrapper around the page, at its largest, is left out of the page's room.
    let wrapper = serde_json::to_vec(&json!({ "method": "session.prefetch", "params": {
        "sessionId": session, "tabId": tab, "page": null,
        "after": SyncCursor { offset: usize::MAX, digest: "0".repeat(64) },
    } }))?.len();
    let limits = connection.wire.reply_limits(TAIL_RESPONSE_BYTES_LIMIT);
    let page_room = limits.page.min(PREFETCH_MESSAGE_BYTES).min(budget);
    let limits = ReplyLimits {
        page: page_room.checked_sub(wrapper).context("no room left for a prefetch")?,
        single: limits.single.min(budget).checked_sub(wrapper).context("no room left for a prefetch")?,
    };
    // Kept apart from the phone reader's checkpoint (#1337): the phone may drop this page.
    let page = synced_page_while((&connection.sync_cache, Reader::Prefetch), &path, after, session, tab, "prefetch", limits, wanted)?;
    if page["reset"] == false && page["events"].as_array().is_some_and(Vec::is_empty) {
        return Ok(None);
    }
    Ok(Some(json!({ "method": "session.prefetch", "params": { "sessionId": session, "tabId": tab, "after": after, "page": page } })))
}

impl MobileConnection {
    /// Waits until at least half the connection's queue is free, so a
    /// prefetch never takes the room a live event needs: a full queue drops
    /// the connection. False when it stopped being wanted, or never freed.
    fn room_for_prefetch(&self, current: &dyn Fn(&MobileConnection) -> bool) -> bool {
        let started = std::time::Instant::now();
        while self.outbound.capacity() * 2 < self.outbound.max_capacity() {
            if !current(self) || started.elapsed() > PREFETCH_ROOM_WAIT { return false; }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        true
    }
}

/// Exact serialized byte length of `success_response(request_id, json!({ "event": null }))`
/// without allocating a JSON DOM or byte vector per streamed event (P-37).
fn stream_event_envelope_len(request_id: &str) -> usize {
    // `{"_meta":{"runtimeId":"desktop"},"id":"` (39) + `","ok":true,"result":{"event":null}}` (36)
    75 + json_escaped_len(request_id)
}

/// How many pre-measured events fill a page. The first is always taken: one
/// larger than a page on its own is the whole page.
fn sync_raw_count(sizes: impl Iterator<Item = usize>, budget: usize) -> usize {
    let mut count = 0;
    let mut bytes = 0;
    for raw_len in sizes {
        let size = raw_len + usize::from(count > 0);
        if count > 0 && bytes + size > budget {
            break;
        }
        bytes += size;
        count += 1;
    }
    count
}

/// The note that ends a string cut short to fit. The phone knows a cut request by how it starts and then offers no
/// Allow (`wasCut` in `mobile/src/ui/ask-reading.ts`): both are checked against `phoneCutNoteCases.json`.
fn cut_note(omitted: usize) -> String {
    crate::platform_profile::localize(&format!("\n\n[Too large to show on mobile: {} not shown. Open this conversation on your Mac to see all of it.]", megabytes(omitted)))
}

/// An event as JSON of at most `budget` bytes (#669), serialized once to
/// measure before parsing only when needed (P-37).
fn fit_event(event: &AgentEvent, budget: usize) -> Result<Value> {
    let raw = serde_json::to_vec(event)?;
    fit_event_from_bytes(&raw, budget)
}

fn fit_event_from_bytes(raw: &[u8], budget: usize) -> Result<Value> {
    let value: Value = serde_json::from_slice(raw)?;
    fit_event_value(value, raw.len(), budget)
}

fn fit_event_value(mut value: Value, size: usize, budget: usize) -> Result<Value> {
    if size <= budget {
        return Ok(value);
    }
    // No cut omits more than the whole event, so no note is longer than this.
    let note = json_escaped_len(&cut_note(size));
    let mut excess = size - budget;
    {
        let mut strings = Vec::new();
        if let Some(payload) = value.get_mut("payload") {
            strings_mut(payload, &mut strings);
        }
        let mut strings: Vec<_> = strings.into_iter().map(|text| (json_escaped_len(text), text)).collect();
        strings.sort_by_key(|(length, _)| std::cmp::Reverse(*length));
        for (length, text) in strings {
            if excess == 0 || length <= note {
                break;
            }
            let keep = length.saturating_sub(excess + note);
            excess = excess.saturating_sub(length - keep - note);
            let end = escaped_prefix_end(text, keep);
            let omitted = text.len() - end;
            text.truncate(end);
            text.push_str(&cut_note(omitted));
        }
    }
    if excess > 0 || serde_json::to_vec(&value)?.len() > budget {
        value["payload"] = json!({
            "type": "status",
            "text": crate::platform_profile::localize(&format!("This item is too large to show on mobile ({}). Open this conversation on your Mac to see it.", megabytes(size))),
        });
    }
    Ok(value)
}

fn strings_mut<'a>(value: &'a mut Value, found: &mut Vec<&'a mut String>) {
    match value {
        Value::String(text) => found.push(text),
        Value::Array(items) => items.iter_mut().for_each(|item| strings_mut(item, found)),
        Value::Object(fields) => fields.values_mut().for_each(|item| strings_mut(item, found)),
        _ => {}
    }
}

/// The bytes `c` takes inside a JSON string, as serde_json writes it.
fn escaped_len(c: char) -> usize {
    match c {
        '"' | '\\' | '\u{8}' | '\t' | '\n' | '\u{c}' | '\r' => 2,
        '\0'..='\u{1f}' => 6,
        c => c.len_utf8(),
    }
}

fn json_escaped_len(text: &str) -> usize {
    text.chars().map(escaped_len).sum()
}

/// Where the longest prefix of `text` that escapes to at most `limit` bytes ends.
fn escaped_prefix_end(text: &str, limit: usize) -> usize {
    let mut used = 0;
    for (index, c) in text.char_indices() {
        used += escaped_len(c);
        if used > limit {
            return index;
        }
    }
    text.len()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionTailParams {
    session_id: String,
    tab_id: String,
    #[serde(default)]
    before: Option<u64>,
    limit: usize,
}

fn session_tail(connection: &MobileConnection, request_id: &str, params: SessionTailParams) -> Result<Value> {
    validate_session_tab(&params.session_id, &params.tab_id)?;
    connection.remember_active_session(&params.session_id);
    if !(1..=20).contains(&params.limit) {
        bail!("tail limit must be between 1 and 20 turns");
    }
    let path = store::log_path(&params.session_id, &params.tab_id)?;
    let limits = connection.wire.reply_limits(TAIL_RESPONSE_BYTES_LIMIT);
    let byte_limit = tail_event_byte_limit(request_id, limits.page)?;
    let single = tail_event_byte_limit(request_id, limits.single)?;
    if params.before.is_none() {
        connection.call("reconcile", json!({"sessionId":params.session_id,"tabId":params.tab_id}))?;
    }
    let (events, has_more) = read_event_tail(&path, params.before, params.limit, byte_limit)?;
    let events = events.iter().map(|event| fit_event(event, single)).collect::<Result<Vec<_>>>()?;
    Ok(json!({ "events": events, "hasMore": has_more }))
}

fn tail_event_byte_limit(request_id: &str, response_limit: usize) -> Result<usize> {
    // `false` is longer than `true`; count the request id after JSON escaping too.
    let envelope = success_response(request_id, json!({ "events": [], "hasMore": false }));
    response_limit.checked_sub(serde_json::to_vec(&envelope)?.len())
        .context("transcript request envelope is too large")
}

fn read_event_tail(path: &Path, before: Option<u64>, turn_limit: usize, byte_limit: usize) -> Result<(Vec<AgentEvent>, bool)> {
    let start_offset = match before {
        Some(cursor) => match crate::session::find_before_offset(path, cursor) {
            Ok(offset) => offset,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), false)),
            Err(_) => None,
        },
        None => None,
    };
    let opened = match start_offset {
        Some(offset) => summaries::TailLines::open_at_offset(path, offset),
        None => summaries::TailLines::open_unbounded(path),
    };
    let mut lines = match opened {
        Ok(lines) => lines,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), false)),
        Err(error) => return Err(error.into()),
    };
    select_event_tail(std::iter::from_fn(|| next_tail_event(&mut lines, before).transpose()), before, turn_limit, byte_limit)
}

/// Read newest first and return a contiguous suffix in sequence order. Limits may split a turn;
/// the first returned sequence remains the exclusive `before` cursor for the
/// next page. Never skip an event to make a page fit: one larger than a page
/// on its own is the whole page, for the caller to cut down if it must.
fn select_event_tail(
    source: impl IntoIterator<Item = Result<AgentEvent>>,
    before: Option<u64>,
    turn_limit: usize,
    byte_limit: usize,
) -> Result<(Vec<AgentEvent>, bool)> {
    let mut events = Vec::new();
    let mut turns = 0usize;
    let mut has_more = false;
    let mut bytes = 0usize;
    for event in source {
        let event = event?;
        if before.is_some_and(|before| event.seq >= before) {
            continue;
        }
        if turns >= turn_limit || events.len() >= TAIL_EVENT_LIMIT {
            has_more = true;
            break;
        }
        let event_bytes = serde_json::to_vec(&event)?.len() + usize::from(!events.is_empty());
        if !events.is_empty() && bytes + event_bytes > byte_limit {
            has_more = true;
            break;
        }
        bytes += event_bytes;
        let is_prompt = matches!(event.payload, Payload::UserMessage { .. });
        events.push(event);
        if is_prompt {
            turns += 1;
        }
    }
    events.reverse();
    Ok((events, has_more))
}

fn next_tail_event(lines: &mut summaries::TailLines, before: Option<u64>) -> Result<Option<AgentEvent>> {
    loop {
        let Some(line) = lines.next_line()? else { return Ok(None) };
        if let Some(cursor) = before {
            if let Some(seq) = crate::session::fast_scan_event_header(line.as_bytes()).0 {
                if seq >= cursor {
                    continue;
                }
            }
        }
        if let Ok(event) = serde_json::from_str(&line) {
            return Ok(Some(event));
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionSubscribeParams {
    tab_id: String,
}

fn subscribe_session(
    sink: &dyn EventSink,
    connection: &Arc<MobileConnection>,
    request_id: &str,
    params: SessionSubscribeParams,
) -> Result<Value> {
    let (session, _) = find_tab(&params.tab_id)?;
    connection.remember_active_session(&session.id);
    let subscription_id = Uuid::new_v4().to_string();
    let stream = Arc::downgrade(connection);
    let response_id = request_id.to_string();
    let session_id = session.id;
    let tab_id = params.tab_id;
    let listener = sink.listen(
        "agent_event",
        Box::new(move |payload| {
            // Cheap pre-filter skips unrelated tabs without parsing JSON, and
            // matching events reuse the already-serialized payload length
            // without round-tripping through `AgentEvent -> Value -> Vec<u8>` (P-37).
            if !payload.contains(&tab_id) || !payload.contains(&session_id) {
                return;
            }
            let Ok(value) = serde_json::from_str::<Value>(payload) else { return };
            if value.get("sessionId").and_then(Value::as_str) == Some(session_id.as_str())
                && value.get("tabId").and_then(Value::as_str) == Some(tab_id.as_str())
            {
                if let Some(stream) = stream.upgrade() {
                    let _ = stream.stream_event_value(&response_id, value, payload.len());
                }
            }
        }),
    );
    connection.insert_subscription(subscription_id.clone(), listener);
    Ok(json!({ "subscriptionId": subscription_id }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnsubscribeParams {
    subscription_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RemoteAttachmentInput {
    media_type: String,
    data: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UploadedAttachmentRef {
    upload_id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    media_type: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionSendParams {
    tab_id: String,
    text: String,
    #[serde(default)]
    attachments: Vec<RemoteAttachmentInput>,
    /// Finalized resumable upload references (`resumableUploads: 1`).
    #[serde(default)]
    uploaded_attachments: Vec<UploadedAttachmentRef>,
    /// The phone's id for this draft; sent only to a Mac with `sendIds` (#675).
    #[serde(default)]
    client_message_id: Option<String>,
    /// The phone shows the Auto PR menu, so a message may start what it says; sent only to a Mac with `autoPr`.
    #[serde(default)]
    auto_pr: bool,
}

fn send_session(manager: &PhoneHost, connection: &MobileConnection, params: SessionSendParams) -> Result<Value> {
    let auto_pr = params.auto_pr;
    send_once(&manager.mobile.send_ids, params, |tab_id, text, attachments, uploaded, message| {
        let (session, _) = find_tab(tab_id)?;
        send_attributed(connection, &session.id, tab_id, text, attachments, uploaded, message, auto_pr)
    })
}

/// A phone's send, once per message id (#675). `owner_send` is the
/// runtime's send, given the id too: a queued send is answered by the
/// runtime on every repeat, since only it knows where that copy is.
fn send_once(
    ids: &SendIds,
    params: SessionSendParams,
    owner_send: impl FnOnce(&str, &str, Vec<RemoteAttachmentInput>, Vec<UploadedAttachmentRef>, Option<&str>) -> Result<OwnerSend>,
) -> Result<Value> {
    let SessionSendParams { tab_id, text, attachments, uploaded_attachments, client_message_id, auto_pr: _ } = params;
    let Some(id) = checked_message_id(client_message_id)? else {
        return Ok(settle(owner_send(&tab_id, &text, attachments, uploaded_attachments, None)?)?.into_value());
    };
    let digest = send_digest(&text, &attachments, &uploaded_attachments);
    let key = SendKey { tab_id: tab_id.clone(), client_message_id: id.clone() };
    ids.once(key, digest, || settle(owner_send(&tab_id, &text, attachments, uploaded_attachments, Some(&id))?))
}

/// The phone's reply to what the runtime made of a send.
fn settle(sent: OwnerSend) -> Result<Reply> {
    // The first copy is being typed to the agent right now. The draft keeps
    // its id, so the next try learns whether it arrived.
    if sent.repeat == Some(Repeat::Delivering) {
        bail!("{}", crate::platform_profile::localize(STILL_SENDING));
    }
    let reply = json!({ "status": "sent", "queued": sent.outcome.queued });
    // A queued copy is dropped if the connection it came over closes before
    // the agent's turn ends, and that is the connection whose drop lost this
    // reply. So a queued reply answers no repeat: each goes to the runtime,
    // which delivers, re-queues or reports that copy instead of adding one.
    Ok(if sent.outcome.queued { Reply::Unsettled(reply) } else { Reply::Settled(reply) })
}

/// The runtime's answer to a send: its outcome and, for a phone message sent
/// again, what it found of the first copy (#675). An older runtime ignores the
/// id and never reports `repeat`; its outcome reads as it always has.
#[derive(Deserialize)]
pub(super) struct OwnerSend {
    #[serde(flatten)]
    pub(super) outcome: crate::session::SendOutcome,
    #[serde(default)]
    repeat: Option<Repeat>,
}

/// The id a phone gave a message (#675): a UUID, held to what fits a key.
fn checked_message_id(id: Option<String>) -> Result<Option<String>> {
    match id {
        Some(id) if !(8..=128).contains(&id.len()) || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') => {
            bail!("invalid client message id")
        }
        id => Ok(id),
    }
}

/// What a send carries, as the agent gets it: trimmed text and every
/// attachment whole. Equal for a repeat, different for any edit.
fn send_digest(
    text: &str,
    attachments: &[RemoteAttachmentInput],
    uploaded_attachments: &[UploadedAttachmentRef],
) -> String {
    let attachments: Vec<_> = attachments
        .iter()
        .map(|attachment| json!([attachment.media_type, attachment.name, attachment.data]))
        .collect();
    let canonical = if uploaded_attachments.is_empty() {
        serde_json::to_vec(&json!([text.trim(), attachments])).expect("a JSON value serializes")
    } else {
        let uploaded: Vec<_> = uploaded_attachments
            .iter()
            .map(|u| json!([u.upload_id, u.media_type, u.name]))
            .collect();
        serde_json::to_vec(&json!([text.trim(), attachments, uploaded])).expect("a JSON value serializes")
    };
    format!("{:x}", Sha256::digest(canonical))
}

/// What the desktop's new-session view lets a person choose, for a phone to
/// choose the same: projects (by an id that is not their path), the agents
/// with their models and efforts, and the permission modes. With `runtime`
/// starting sessions on an agent account (#980), each agent with several
/// accounts also lists them, to a device that may start sessions (`driver`):
/// a read-only phone cannot choose one, so it is not told their labels.
fn new_session_options(
    manager: &PhoneHost,
    runtime: &crate::local_runtime::client::Build,
    driver: bool,
    only_project_id: Option<&str>,
) -> Result<Value> {
    let projects = phone_projects_filtered(only_project_id)?;
    let codex = manager.mobile.codex_models.get().map(|cache| cache.get(false)).unwrap_or_default();
    let models = crate::models::offered(crate::harness::claude::models::get(false), codex);
    let offered: HashSet<String> = projects.iter().filter_map(|project| project["id"].as_str().map(str::to_string)).collect();
    let lists_accounts = driver && serves_accounts(runtime);
    let agents: Vec<Value> = crate::harness::offered().into_iter().map(|agent| {
        let models: Vec<Value> = models.iter().filter(|model| model.harness == agent.id).map(|model| json!({
            "id": model.id, "label": model.label, "isDefault": model.is_default,
            "efforts": model.efforts, "defaultEffort": model.default_effort,
        })).collect();
        let mut entry = json!({"id": agent.id, "name": agent.name, "available": agent.available, "installHint": agent.install_hint,
            "effort": agent.caps.effort, "permissionModes": agent.caps.permission_modes, "models": models});
        // An agent without accounts, or whose index cannot be read, offers no choice: the phone starts it as before accounts.
        // Nor does a runtime that would not start the session on the account chosen (#730): the choice would be lost.
        if let Some(accounts) = lists_accounts.then(|| crate::agent_accounts::list(&agent.id).ok()).flatten().and_then(|view| phone_accounts(&view, &offered)) {
            entry.as_object_mut().expect("an object").extend(accounts.as_object().expect("an object").clone());
        }
        entry
    }).collect();
    // As the desktop labels them (`PERMISSION_MODES`).
    let modes = json!([
        {"id": "plan", "label": "Plan"}, {"id": "manual", "label": "Ask every time"}, {"id": "auto", "label": "Auto"},
        {"id": "acceptEdits", "label": "Accept edits"}, {"id": "bypassPermissions", "label": "Full access"},
    ]);
    // The phone cannot see the mode the reader last picked on the Mac (it is
    // the webview's to keep), so its form opens where a fresh profile's New
    // Session does: Ask every time, never Bypass unasked (PRO-162).
    let mut response = json!({
        "projects": projects,
        "agents": agents,
        "modes": modes,
        "defaultMode": index::FIRST_RUN_PERMISSION_MODE,
        "nativeCodex": store::settings::load().experimental.native_codex,
    });
    if let Some((agent, model, effort)) = default_session_launch() {
        let obj = response.as_object_mut().expect("an object");
        obj.insert("defaultAgent".into(), json!(agent));
        if let Some(model) = model {
            obj.insert("defaultModel".into(), json!(model));
        }
        if let Some(effort) = effort {
            obj.insert("defaultEffort".into(), json!(effort));
        }
    }
    Ok(response)
}

/// The runtime feature that says `create` takes an `account` and starts the
/// session's first tab on it (#980). The phone is listed accounts only when
/// the runtime its connection reaches names it, so a choice is never offered
/// and then dropped by a runtime that starts every session on the defaults.
const SESSION_ACCOUNTS: &str = "sessionAccounts";

fn serves_accounts(runtime: &crate::local_runtime::client::Build) -> bool {
    runtime.mobile.get(SESSION_ACCOUNTS).and_then(Value::as_u64).is_some_and(|served| served >= 1)
}

/// An agent's accounts as a phone sees them (#980, docs/AGENT-ACCOUNTS.md):
/// only when it has more than one, so with one nothing in the reply changes.
/// Each is its id, label and agent, and nothing else: never a token, and no
/// address, plan or organization beyond what its label says. The project
/// defaults are keyed by the projects' public ids (never a path), and only for
/// projects in `offered`.
fn phone_accounts(view: &crate::agent_accounts::AgentAccounts, offered: &HashSet<String>) -> Option<Value> {
    if view.accounts.len() < 2 {
        return None;
    }
    let accounts: Vec<Value> = view.accounts.iter()
        // A sign-in deleted outside the app cannot start a session until it is signed in again on the Mac.
        .filter(|account| !account.missing)
        .map(|account| json!({"id": account.id, "label": account.label, "agent": account.agent}))
        .collect();
    let listed = |id: &str| accounts.iter().any(|account| account["id"] == id);
    let project_defaults: serde_json::Map<String, Value> = view.project_defaults.iter()
        .map(|(path, id)| (store::projects::public_id(path), id))
        .filter(|(project, id)| offered.contains(project) && listed(id))
        .map(|(project, id)| (project, Value::String(id.clone())))
        .collect();
    let default = if listed(&view.default_account) { view.default_account.as_str() } else { crate::agent_accounts::LOCAL };
    Some(json!({"accounts": accounts, "defaultAccount": default, "projectDefaults": project_defaults}))
}

/// The projects a phone may start a session in: not archived, named, and
/// known by an id that is not their path. Chosen icons, colours, mascots and
/// small logos are included (without local filesystem paths) so the phone shows
/// the same project icon (PRO-185).
#[cfg_attr(not(test), allow(dead_code))]
fn phone_projects() -> Result<Vec<Value>> {
    phone_projects_filtered(None)
}

const OPTIONS_BRANCH_LIMIT: usize = 100;
const OPTIONS_OPEN_PR_LIMIT: usize = 50;

/// Which repository a remote names, the same on every computer that has a copy of it, however the URL is
/// spelled. A digest: a phone only compares it, and the URL can hold a name or a token.
fn repository_id(remote_url: &str) -> Option<String> {
    let name = crate::git::normalize_remote(remote_url)?;
    let digest = Sha256::digest(format!("terminalx-repository:{name}").as_bytes());
    Some(digest.iter().take(12).map(|byte| format!("{byte:02x}")).collect())
}

/// [`repository_id`] of each project, by its path. One short Git call each, several at a time: a person can have
/// dozens of projects, and the phone waits for the list.
fn project_repositories(projects: &[&store::projects::Project]) -> HashMap<String, String> {
    const AT_ONCE: usize = 8;
    let read = |project: &store::projects::Project| {
        let chosen = project.repository_settings.remote.as_deref().map(str::trim).filter(|remote| !remote.is_empty());
        let url = |remote: &str| crate::git::run(Path::new(&project.path), &["remote", "get-url", "--", remote]).ok();
        let url = chosen.and_then(url).or_else(|| url("origin"))?;
        Some((project.path.clone(), repository_id(url.trim())?))
    };
    std::thread::scope(|scope| {
        let readers: Vec<_> = projects
            .chunks(projects.len().div_ceil(AT_ONCE).max(1))
            .map(|some| scope.spawn(move || some.iter().filter_map(|project| read(project)).collect::<Vec<_>>()))
            .collect();
        readers.into_iter().flat_map(|reader| reader.join().unwrap_or_default()).collect()
    })
}

fn phone_projects_filtered(only_project_id: Option<&str>) -> Result<Vec<Value>> {
    let (projects, last) = store::projects::list()?;
    let listed: Vec<_> = projects.iter()
        .filter(|project| !project.archived && project.kind == store::projects::ProjectKind::Git)
        .filter(|project| only_project_id.is_none_or(|wanted| store::projects::public_id(&project.path) == wanted))
        .collect();
    let repositories = project_repositories(&listed);
    // Git branches and open GitHub PRs are fetched lazily for one selected project
    // (`sessions.options` with `projectId`) so the initial unfiltered project list
    // returns immediately even with dozens of local repositories.
    let load_git_targets = only_project_id.is_some();
    let gh_ok = load_git_targets && crate::data_privacy::require_network().is_ok() && crate::github::available();
    Ok(projects.iter().filter(|project| !project.archived).filter_map(|project| {
        let public_id = store::projects::public_id(&project.path);
        if let Some(wanted) = only_project_id {
            if public_id != wanted {
                return None;
            }
        }
        let is_git = project.kind == store::projects::ProjectKind::Git;
        let mut obj = serde_json::Map::new();
        obj.insert("id".into(), json!(public_id));
        obj.insert("name".into(), json!(project.name));
        obj.insert("git".into(), json!(is_git));
        if let Some(repository) = repositories.get(&project.path) {
            obj.insert("repository".into(), json!(repository));
        }
        obj.insert("repositorySettings".into(), json!(project.repository_settings));
        obj.insert("lastUsed".into(), json!(last.as_deref() == Some(project.path.as_str())));
        if let Some(icon) = &project.icon {
            obj.insert("icon".into(), json!(icon));
        }
        if let Some(color) = &project.color {
            obj.insert("color".into(), json!(color));
        }
        if let Some(mascot) = &project.mascot {
            obj.insert("mascot".into(), json!(mascot));
        }
        if let Some(logo) = &project.logo {
            if let Some(data_url) = crate::project_icons::logo_data_url_for_phone(std::path::Path::new(logo)) {
                obj.insert("logoDataUrl".into(), json!(data_url));
            }
        }
        if is_git && load_git_targets {
            let repo_path = Path::new(&project.path);
            let default_branch = crate::git::default_branch(repo_path);
            let branches: Vec<Value> = crate::git::list_branches(repo_path)
                .unwrap_or_default()
                .into_iter()
                .take(OPTIONS_BRANCH_LIMIT)
                .map(|branch| {
                    let mut row = json!({
                        "name": branch.name,
                        "current": branch.current,
                        "remote": branch.remote,
                    });
                    if let Some(updated) = branch.updated { row["updated"] = json!(updated); }
                    if let Some(author) = branch.author { row["author"] = json!(author); }
                    row
                })
                .collect();
            let open_prs: Vec<Value> = if gh_ok && crate::git::list_remotes(repo_path).is_ok_and(|remotes| !remotes.is_empty()) {
                crate::github::open_prs(repo_path)
                    .map(|open| {
                        open.prs.into_iter().take(OPTIONS_OPEN_PR_LIMIT).map(|row| json!({
                            "number": row.pr.number,
                            "title": row.pr.title,
                            "head": row.pr.head,
                            "base": row.pr.base,
                            "headLabel": row.head_label,
                            "author": row.pr.author,
                            "isDraft": row.pr.is_draft,
                            "url": row.pr.url,
                        })).collect()
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            obj.insert("defaultBranch".into(), json!(default_branch));
            obj.insert("branches".into(), json!(branches));
            obj.insert("openPrs".into(), json!(open_prs));
        }
        Some(Value::Object(obj))
    }).collect())
}

/// Where a new session's id is remembered for a repeat (#675): never a tab's.
const NEW_SESSION_KEY: &str = "new-session";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionCreateParams {
    #[serde(default)]
    quick: bool,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    use_worktree: bool,
    agent: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    title: Option<String>,
    /// The first message, sent to the new session as the phone sends any.
    text: String,
    /// What the phone's Auto PR menu says for it; absent from one that has no menu, which starts nothing.
    #[serde(default)]
    auto_pr: Option<crate::issue_pipeline::auto_pr::Choice>,
    #[serde(default)]
    attachments: Vec<RemoteAttachmentInput>,
    /// Initial images attached on session creation (PRO-629); shares the exact
    /// 8-item / 5 MiB validation with `session.send`.
    #[serde(default)]
    images: Vec<RemoteAttachmentInput>,
    #[serde(default)]
    client_message_id: Option<String>,
    /// The agent account the session starts on (#980), one `sessions.options` listed. Absent: the project's default, then the agent's.
    #[serde(default)]
    account: Option<String>,
    /// Optional Git base ref for a new worktree (PRO-629).
    #[serde(default)]
    base_ref: Option<String>,
    /// Optional existing Git branch to check out in a new worktree (PRO-629).
    #[serde(default)]
    checkout_branch: Option<String>,
    /// Optional GitHub PR number to check out in a new worktree (PRO-629).
    #[serde(default)]
    checkout_pr: Option<u64>,
    /// Optional tracker issue linked to the new session (PRO-636).
    #[serde(default)]
    issue: Option<crate::store::index::IssueRef>,
}

fn combine_create_attachments(
    attachments: Vec<RemoteAttachmentInput>,
    images: Vec<RemoteAttachmentInput>,
) -> Result<Vec<RemoteAttachmentInput>> {
    for image in &images {
        if !matches!(image.media_type.as_str(), "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
            bail!("unsupported image media type '{}'", image.media_type);
        }
    }
    let mut combined = attachments;
    combined.extend(images);
    // Validate 8-item / 5 MiB limits before creating any session or worktree on disk.
    let _ = validate_attachment_payloads(&combined)?;
    Ok(combined)
}

/// Start a session from the phone, then send it the first message through
/// the phone's own send. With a `clientMessageId`, a repeat after a lost reply
/// finds the session the first try made instead of making another, and its
/// message is answered once as any send is. A first message that could not be
/// sent leaves the session, and says why, for the phone to open and retry.
fn create_session(manager: &PhoneHost, connection: &MobileConnection, params: SessionCreateParams) -> Result<Value> {
    let all_attachments = combine_create_attachments(params.attachments, params.images)?;
    if params.text.trim().is_empty() && all_attachments.is_empty() {
        bail!("A new session needs a first message.");
    }
    let message = checked_message_id(params.client_message_id.clone())?;
    let account = crate::session_ops::requested_account(params.account.as_deref()).map_err(|error| anyhow::anyhow!(error))?;
    // A runtime that does not start sessions on an account would start this one on the defaults instead.
    if account.is_some() && !serves_accounts(connection.owner.build()) {
        bail!("{}", crate::platform_profile::localize(OUTDATED));
    }
    let mut request = json!({"quick": params.quick, "projectId": params.project_id, "useWorktree": params.use_worktree,
        "agent": params.agent, "model": params.model, "effort": params.effort, "mode": params.mode,
        "title": params.title, "prompt": params.text});
    // Only a chosen account or Git target is named, so a start without them asks the runtime exactly what it always did.
    if let Some(account) = account {
        request["account"] = Value::String(account);
    }
    if let Some(base_ref) = params.base_ref.filter(|s| !s.trim().is_empty()) {
        request["baseRef"] = Value::String(base_ref);
    }
    if let Some(checkout_branch) = params.checkout_branch.filter(|s| !s.trim().is_empty()) {
        request["checkoutBranch"] = Value::String(checkout_branch);
    }
    if let Some(checkout_pr) = params.checkout_pr {
        request["checkoutPr"] = json!(checkout_pr);
    }
    if let Some(issue) = params.issue {
        if !matches!(issue.provider.as_str(), "github" | "linear" | "jira") {
            bail!("Unsupported issue provider '{}'.", issue.provider);
        }
        if issue.id.trim().is_empty() || issue.identifier.trim().is_empty() || issue.title.trim().is_empty() {
            bail!("Issue reference must include id, identifier, and title.");
        }
        if !(issue.url.starts_with("https://") || issue.url.starts_with("http://")) {
            bail!("Issue URL must start with https:// or http://.");
        }
        request["issue"] = serde_json::to_value(issue)?;
    }
    if let Some(choice) = params.auto_pr {
        request["autoPr"] = json!(choice);
    }
    let digest = format!("{:x}", Sha256::digest(serde_json::to_vec(&json!([&request, send_digest(&params.text, &all_attachments, &[])]))?));
    let created = create_once(&manager.mobile.send_ids, message.as_deref(), digest, || connection.call("create", request.clone()))?;
    let session_id = created["sessionId"].as_str().context("TerminalX did not say which session it started.")?.to_string();
    let tab_id = created["tabId"].as_str().context("TerminalX did not say which session it started.")?.to_string();
    let first = SessionSendParams { tab_id: tab_id.clone(), text: params.text, attachments: all_attachments, uploaded_attachments: Vec::new(), client_message_id: message, auto_pr: params.auto_pr.is_some() };
    let sent = match send_session(manager, connection, first) {
        Ok(reply) => json!({"sent": reply}),
        Err(error) => json!({"sendError": format!("{error:#}")}),
    };
    let mut reply = json!({"sessionId": session_id, "tabId": tab_id, "title": created["title"], "native": created["native"]});
    reply.as_object_mut().expect("an object").extend(sent.as_object().expect("an object").clone());
    Ok(reply)
}

/// The session a phone's create made, made once per message id (#675): a
/// repeat of the same request gets the first session, and the id with another
/// request is refused. Without an id, each request makes one.
fn create_once(ids: &SendIds, message: Option<&str>, digest: String, create: impl FnOnce() -> Result<Value>) -> Result<Value> {
    match message {
        None => create(),
        Some(id) => {
            let key = SendKey { tab_id: NEW_SESSION_KEY.into(), client_message_id: id.into() };
            ids.once(key, digest, || Ok(Reply::Settled(create()?)))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PermissionRespondParams {
    session_id: String,
    tab_id: String,
    request_id: String,
    option_id: String,
}

fn respond_permission(connection: &MobileConnection, params: PermissionRespondParams) -> Result<Value> {
    connection.call("permission", json!({"sessionId":params.session_id,"tabId":params.tab_id,
        "requestId":params.request_id,"optionId":params.option_id}))
}

/// An agent's question answered from the phone (#979). `answers` is what the
/// desktop's card sends: each question's text to its answer, a multi-select
/// answer being the chosen labels joined with ", ". Empty, it is a skip.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuestionsRespondParams {
    session_id: String,
    tab_id: String,
    request_id: String,
    answers: std::collections::HashMap<String, String>,
}

fn respond_questions(connection: &MobileConnection, params: QuestionsRespondParams) -> Result<Value> {
    connection.call("questions", json!({"sessionId":params.session_id,"tabId":params.tab_id,
        "requestId":params.request_id,"answers":params.answers}))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatNote {
    id: String,
    body: String,
    created_at: i64,
    author: NoteAuthor,
    /// The agent messages this note was sent as, one per tab (#541). That
    /// tab's transcript shows the text as its user message, so a client
    /// leaves the note out of that tab's conversation.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    promoted_to: Vec<NotePromotion>,
    /// The phone's id for the draft this note was posted from (#675). The
    /// same draft posted again finds this note instead of adding another.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotePromotion {
    tab_id: String,
    /// The `seq` of the tab's `UserMessage` that carried the note.
    seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NoteAuthor {
    pub(super) user_id: String,
    pub(super) display_name: String,
}

#[derive(Default, Serialize, Deserialize)]
struct NotesFile {
    #[serde(default)]
    sessions: HashMap<String, Vec<ChatNote>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatListParams {
    version: Option<String>,
    worktree_id: String,
    limit: usize,
}

fn list_notes(manager: &PhoneHost, params: ChatListParams) -> Result<Value> {
    index::get(&params.worktree_id)?;
    if !(1..=100).contains(&params.limit) {
        bail!("chat limit must be between 1 and 100");
    }
    let _guard = manager.mobile.notes.lock().unwrap();
    let mut notes = load_notes()?
        .sessions
        .remove(&params.worktree_id)
        .unwrap_or_default();
    if notes.len() > params.limit {
        notes.drain(..notes.len() - params.limit);
    }
    conditional(json!({ "messages": notes }), params.version)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatPostParams {
    worktree_id: String,
    body: String,
    /// The phone's id for this draft; sent only to a Mac with `sendIds` (#675).
    #[serde(default)]
    client_message_id: Option<String>,
}

fn post_note(manager: &PhoneHost, device: &DeviceEntry, params: ChatPostParams) -> Result<Value> {
    index::get(&params.worktree_id)?;
    let body = validate_note(&params.body)?;
    let client_message_id = checked_message_id(params.client_message_id)?;
    let author = effective_user(device)?;
    let note = ChatNote {
        id: Uuid::now_v7().to_string(),
        body,
        created_at: Utc::now().timestamp_millis(),
        author,
        promoted_to: Vec::new(),
        client_message_id,
    };
    let (note, added) = add_note(&manager.mobile.notes, &params.worktree_id, note)?;
    if added {
        manager.mobile.broadcast(json!({
            "method": "chat.changed",
            "params": { "worktreeId": params.worktree_id },
        }));
    }
    Ok(json!({ "status": "sent", "message": note }))
}

/// Add `note` to its worktree's notes, unless its draft was already posted
/// (#675): then that note, and false. Looked up under the same lock that
/// adds notes, so two tries of one draft cannot both miss each other.
fn add_note(lock: &Mutex<()>, worktree_id: &str, note: ChatNote) -> Result<(ChatNote, bool)> {
    let _guard = lock.lock().unwrap();
    let mut file = load_notes()?;
    let notes = file.sessions.entry(worktree_id.to_string()).or_default();
    if let Some(earlier) = posted_before(notes, &note)? {
        return Ok((earlier.clone(), false));
    }
    notes.push(note.clone());
    if notes.len() > NOTES_LIMIT {
        notes.drain(..notes.len() - NOTES_LIMIT);
    }
    save_notes(&file)?;
    Ok((note, true))
}

/// The note this draft was already posted as, if it was (#675): returned as
/// it is now, promotions included, as if the first reply had arrived. The id
/// with other text is refused rather than answered with the wrong note.
fn posted_before<'a>(notes: &'a [ChatNote], note: &ChatNote) -> Result<Option<&'a ChatNote>> {
    let Some(id) = &note.client_message_id else { return Ok(None) };
    let Some(earlier) = notes.iter().find(|earlier| earlier.client_message_id.as_ref() == Some(id)) else {
        return Ok(None);
    };
    if earlier.body != note.body {
        bail!("{}", crate::platform_profile::localize(ID_REUSED));
    }
    Ok(Some(earlier))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatPromoteParams {
    worktree_id: String,
    tab_id: String,
    message_ids: Vec<String>,
    #[serde(default)]
    attachments: Vec<RemoteAttachmentInput>,
    #[serde(default)]
    uploaded_attachments: Vec<UploadedAttachmentRef>,
}

fn promote_notes(manager: &PhoneHost, connection: &MobileConnection, params: ChatPromoteParams) -> Result<Value> {
    validate_session_tab(&params.worktree_id, &params.tab_id)?;
    if params.message_ids.is_empty() || params.message_ids.len() > 20 {
        bail!("promotion must name between 1 and 20 notes");
    }
    let wanted: HashSet<_> = params.message_ids.iter().collect();
    if wanted.len() != params.message_ids.len() {
        bail!("promotion contains duplicate note ids");
    }
    let _guard = manager.mobile.notes.lock().unwrap();
    let file = load_notes()?;
    let notes = file.sessions.get(&params.worktree_id).cloned().unwrap_or_default();
    let by_id: HashMap<_, _> = notes.into_iter().map(|note| (note.id.clone(), note)).collect();
    let mut text = Vec::new();
    for id in &params.message_ids {
        let note = by_id.get(id).ok_or_else(|| anyhow!("note no longer exists"))?;
        text.push(note.body.clone());
    }
    drop(_guard);
    let outcome = send_attributed(connection, &params.worktree_id, &params.tab_id, &text.join("\n\n"), params.attachments, params.uploaded_attachments, None, false)?.outcome;
    let message = outcome.events.iter().find(|event| matches!(event.payload, Payload::UserMessage { .. }));
    if let Some(message) = message {
        let promotion = NotePromotion { tab_id: params.tab_id.clone(), seq: message.seq };
        // The agent has the message now. Failing to record that must not
        // read as a failed send, or the phone would offer to send it again.
        match record_promotion(manager, &params.worktree_id, &wanted, &promotion) {
            Ok(true) => manager.mobile.broadcast(json!({
                "method": "chat.changed",
                "params": { "worktreeId": params.worktree_id },
            })),
            Ok(false) => {}
            Err(error) => log::warn!("record note promotion for {}: {error:#}", params.worktree_id),
        }
    }
    Ok(json!({ "status": "sent", "queued": outcome.queued }))
}

fn record_promotion(manager: &PhoneHost, worktree_id: &str, ids: &HashSet<&String>, promotion: &NotePromotion) -> Result<bool> {
    let _guard = manager.mobile.notes.lock().unwrap();
    let mut file = load_notes()?;
    let Some(notes) = file.sessions.get_mut(worktree_id) else { return Ok(false) };
    if !mark_promoted(notes, ids, promotion) {
        return Ok(false);
    }
    save_notes(&file)?;
    Ok(true)
}

/// Note on each of `ids` that it went to the agent as `promotion`, replacing
/// an earlier promotion to the same tab so the list stays one per tab. A
/// note trimmed away while the message was sent is skipped.
fn mark_promoted(notes: &mut [ChatNote], ids: &HashSet<&String>, promotion: &NotePromotion) -> bool {
    let mut changed = false;
    for note in notes.iter_mut().filter(|note| ids.contains(&note.id)) {
        note.promoted_to.retain(|earlier| earlier.tab_id != promotion.tab_id);
        note.promoted_to.push(promotion.clone());
        changed = true;
    }
    changed
}

#[allow(clippy::too_many_arguments)]
pub(super) fn send_attributed(
    connection: &MobileConnection,
    session_id: &str,
    tab_id: &str,
    text: &str,
    attachments: Vec<RemoteAttachmentInput>,
    uploaded_attachments: Vec<UploadedAttachmentRef>,
    message: Option<&str>,
    auto_pr: bool,
) -> Result<OwnerSend> {
    validate_session_tab(session_id, tab_id)?;
    connection.remember_active_session(session_id);
    let text = text.trim();
    if text.is_empty() && attachments.is_empty() && uploaded_attachments.is_empty() {
        bail!("message must contain text or an attachment");
    }
    if !text.is_empty() {
        validate_note(text)?;
    }
    if attachments.len().saturating_add(uploaded_attachments.len()) > ATTACHMENT_COUNT_LIMIT {
        bail!("a message may contain at most {ATTACHMENT_COUNT_LIMIT} attachments");
    }
    let (mut images, mut paths, inline_image_bytes) = prepare_attachments(session_id, attachments)?;
    let (up_images, up_paths) =
        prepare_uploaded_attachments(session_id, uploaded_attachments, inline_image_bytes)?;
    images.extend(up_images);
    paths.extend(up_paths);
    let mut prompt = text.to_string();
    for path in paths {
        if !prompt.is_empty() {
            prompt.push(' ');
        }
        prompt.push('@');
        prompt.push_str(&path);
    }
    let mut params = json!({"sessionId":session_id,"tabId":tab_id,"text":text,"prompt":prompt,"images":images});
    if let Some(message) = message {
        params["clientMessageId"] = json!(message);
    }
    if auto_pr {
        params["autoPr"] = json!(true);
    }
    serde_json::from_value(connection.call("send", params)?).context("Invalid owner send result")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachmentUploadInitParams {
    session_id: String,
    #[serde(default)]
    upload_id: Option<String>,
    name: String,
    media_type: String,
    total_bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachmentUploadChunkParams {
    session_id: String,
    upload_id: String,
    offset: u64,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachmentUploadIdParams {
    session_id: String,
    upload_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumableUploadMeta {
    upload_id: String,
    session_id: String,
    name: String,
    media_type: String,
    total_bytes: u64,
    created_at_epoch_secs: u64,
    #[serde(default)]
    finalized_filename: Option<String>,
    /// True once a message send has claimed this finalized upload into the session;
    /// prevents `attachments.uploadCancel` or stale pruning from deleting live files.
    #[serde(default)]
    attached: bool,
}

fn valid_upload_id(id: &str) -> bool {
    (8..=128).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn upload_staging_dir(session_id: &str) -> Result<std::path::PathBuf> {
    let dir = store::attachments_dir(session_id)?.join(".uploads");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn prune_stale_uploads(attachments_dir: &Path, staging_dir: &Path) {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let Ok(entries) = std::fs::read_dir(staging_dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(meta) = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<ResumableUploadMeta>(&bytes).ok())
        else {
            continue;
        };
        if now_secs.saturating_sub(meta.created_at_epoch_secs) > UPLOAD_STALE_SECS {
            // Reclaim orphaned finalized files that were never sent to a session,
            // while leaving live attached session files untouched.
            if !meta.attached {
                if let Some(final_name) = &meta.finalized_filename {
                    let _ = std::fs::remove_file(attachments_dir.join(final_name));
                }
            }
            let _ = std::fs::remove_file(&path);
            let _ = std::fs::remove_file(path.with_extension("part"));
        }
    }
}

fn staged_upload_usage(staging_dir: &Path, exclude_upload_id: &str) -> (usize, u64) {
    let Ok(entries) = std::fs::read_dir(staging_dir) else {
        return (0, 0);
    };
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(meta) = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<ResumableUploadMeta>(&bytes).ok())
        else {
            continue;
        };
        if meta.attached || meta.upload_id == exclude_upload_id {
            continue;
        }
        count = count.saturating_add(1);
        total_bytes = total_bytes.saturating_add(meta.total_bytes);
    }
    (count, total_bytes)
}

fn upload_chunk_size_for_wire(wire_limit: usize) -> usize {
    // Keep each base64-encoded chunk well inside a single encrypted WebSocket frame
    // (256 KiB raw -> ~342 KiB base64 on Relay, up to 512 KiB on Direct LAN).
    let usable = wire_limit.saturating_sub(4096);
    let max_raw = (usable / 4) * 3;
    let target = if wire_limit <= super::wire::Transport::Relay.text_plaintext_limit() {
        256 * 1024
    } else {
        512 * 1024
    };
    max_raw.min(target).clamp(16 * 1024, MAX_UPLOAD_CHUNK_BYTES)
}

fn attachments_upload_init(connection: &MobileConnection, params: AttachmentUploadInitParams) -> Result<Value> {
    use crate::remote::protocol::RpcError;
    let session = index::get(&params.session_id)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::not_found("session not found"))))?;
    connection.remember_active_session(&session.id);

    let media_type = params.media_type.trim();
    if media_type.is_empty()
        || media_type.len() > 127
        || !media_type.bytes().all(|b| b.is_ascii_graphic() || b == b' ')
    {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("invalid attachment type"))));
    }
    if params.name.len() > 255 {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("attachment name is too long"))));
    }
    if crate::attachments::is_reserved(&params.name) {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("this file name is reserved by TerminalX"))));
    }
    if params.total_bytes == 0 {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("attachment must not be empty"))));
    }
    if params.total_bytes > MAX_RESUMABLE_ATTACHMENT_BYTES {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::new(
            "too_large",
            "attachment exceeds the 2 GB maximum size",
        ))));
    }
    let upload_id = match params.upload_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            if !valid_upload_id(id) {
                return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid(
                    "uploadId must be 8-128 letters, digits, '-' or '_'",
                ))));
            }
            id.to_string()
        }
        None => Uuid::now_v7().to_string(),
    };

    let attachments_dir = store::attachments_dir(&session.id)?;
    let staging = upload_staging_dir(&session.id)?;
    prune_stale_uploads(&attachments_dir, &staging);
    let meta_path = staging.join(format!("{upload_id}.json"));
    let part_path = staging.join(format!("{upload_id}.part"));
    let safe_name = safe_attachment_name(Some(&params.name));
    let chunk_bytes = upload_chunk_size_for_wire(connection.wire.message_limit());

    if let Ok(existing_bytes) = std::fs::read(&meta_path) {
        if let Ok(existing) = serde_json::from_slice::<ResumableUploadMeta>(&existing_bytes) {
            if existing.session_id == session.id && existing.total_bytes == params.total_bytes {
                if let Some(final_name) = &existing.finalized_filename {
                    let final_path = attachments_dir.join(final_name);
                    if final_path.is_file() {
                        return Ok(json!({
                            "uploadId": upload_id,
                            "receivedBytes": existing.total_bytes,
                            "totalBytes": existing.total_bytes,
                            "chunkBytes": chunk_bytes,
                            "alreadyComplete": true,
                        }));
                    }
                }
                let received = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0).min(existing.total_bytes);
                return Ok(json!({
                    "uploadId": upload_id,
                    "receivedBytes": received,
                    "totalBytes": existing.total_bytes,
                    "chunkBytes": chunk_bytes,
                    "alreadyComplete": false,
                }));
            }
        }
    }

    let (active_count, active_bytes) = staged_upload_usage(&staging, &upload_id);
    if active_count >= MAX_STAGED_UPLOADS_PER_SESSION
        || active_bytes.saturating_add(params.total_bytes) > MAX_STAGED_BYTES_PER_SESSION
    {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::new(
            "conflict",
            "too many pending uploads in this session; wait for existing uploads to finish or cancel them",
        ))));
    }

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let meta = ResumableUploadMeta {
        upload_id: upload_id.clone(),
        session_id: session.id.clone(),
        name: safe_name,
        media_type: media_type.to_string(),
        total_bytes: params.total_bytes,
        created_at_epoch_secs: now_secs,
        finalized_filename: None,
        attached: false,
    };
    let _ = std::fs::remove_file(&part_path);
    std::fs::File::create(&part_path)?;
    store::write_json(&meta_path, &meta)?;

    Ok(json!({
        "uploadId": upload_id,
        "receivedBytes": 0u64,
        "totalBytes": params.total_bytes,
        "chunkBytes": chunk_bytes,
        "alreadyComplete": false,
    }))
}

fn attachments_upload_chunk(connection: &MobileConnection, params: AttachmentUploadChunkParams) -> Result<Value> {
    use crate::remote::protocol::RpcError;
    use std::io::Write as _;

    let session = index::get(&params.session_id)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::not_found("session not found"))))?;
    connection.remember_active_session(&session.id);

    if !valid_upload_id(&params.upload_id) {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("invalid uploadId"))));
    }
    let staging = upload_staging_dir(&session.id)?;
    let meta_path = staging.join(format!("{}.json", params.upload_id));
    let part_path = staging.join(format!("{}.part", params.upload_id));
    let meta: ResumableUploadMeta = std::fs::read(&meta_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| anyhow::Error::new(PhoneRpcError(RpcError::not_found("upload session not found"))))?;

    if meta.finalized_filename.is_some() {
        return Ok(json!({
            "uploadId": params.upload_id,
            "receivedBytes": meta.total_bytes,
            "totalBytes": meta.total_bytes,
            "complete": true,
        }));
    }

    let decoded = general_purpose::STANDARD
        .decode(&params.data)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::invalid("chunk data is not valid base64"))))?;
    if decoded.len() > MAX_UPLOAD_CHUNK_BYTES {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("upload chunk exceeds maximum chunk size"))));
    }
    let chunk_end = params
        .offset
        .checked_add(decoded.len() as u64)
        .ok_or_else(|| anyhow::Error::new(PhoneRpcError(RpcError::invalid("chunk offset overflow"))))?;
    if chunk_end > meta.total_bytes {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("chunk exceeds declared totalBytes"))));
    }

    let current_len = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    // Idempotent retry: chunk was already written before a disconnect/lost ACK.
    if chunk_end <= current_len {
        return Ok(json!({
            "uploadId": params.upload_id,
            "receivedBytes": current_len,
            "totalBytes": meta.total_bytes,
            "complete": current_len == meta.total_bytes,
        }));
    }
    if params.offset > current_len {
        return Err(anyhow::Error::new(PhoneRpcError(
            RpcError::invalid("upload offset ahead of received bytes")
                .with_data(json!({ "receivedBytes": current_len })),
        )));
    }

    let skip = (current_len - params.offset) as usize;
    let to_write = &decoded[skip..];
    if !to_write.is_empty() {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part_path)?;
        file.write_all(to_write)?;
        file.flush()?;
    }
    let new_len = current_len.saturating_add(to_write.len() as u64);
    Ok(json!({
        "uploadId": params.upload_id,
        "receivedBytes": new_len,
        "totalBytes": meta.total_bytes,
        "complete": new_len == meta.total_bytes,
    }))
}

fn attachments_upload_finish(connection: &MobileConnection, params: AttachmentUploadIdParams) -> Result<Value> {
    use crate::remote::protocol::RpcError;

    let session = index::get(&params.session_id)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::not_found("session not found"))))?;
    connection.remember_active_session(&session.id);

    if !valid_upload_id(&params.upload_id) {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("invalid uploadId"))));
    }
    let attachments_dir = store::attachments_dir(&session.id)?;
    let staging = upload_staging_dir(&session.id)?;
    let meta_path = staging.join(format!("{}.json", params.upload_id));
    let part_path = staging.join(format!("{}.part", params.upload_id));
    let mut meta: ResumableUploadMeta = std::fs::read(&meta_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| anyhow::Error::new(PhoneRpcError(RpcError::not_found("upload session not found"))))?;

    // Idempotent finish if the client retried after a lost ACK.
    if let Some(final_name) = &meta.finalized_filename {
        if attachments_dir.join(final_name).is_file() {
            return Ok(json!({
                "uploadId": meta.upload_id,
                "name": meta.name,
                "mediaType": meta.media_type,
                "sizeBytes": meta.total_bytes,
            }));
        }
    }

    let current_len = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    if current_len != meta.total_bytes {
        return Err(anyhow::Error::new(PhoneRpcError(
            RpcError::invalid("upload is incomplete")
                .with_data(json!({ "receivedBytes": current_len, "totalBytes": meta.total_bytes })),
        )));
    }

    let final_filename = format!("{}-{}", Uuid::now_v7(), meta.name);
    let final_path = attachments_dir.join(&final_filename);
    std::fs::rename(&part_path, &final_path)?;
    meta.finalized_filename = Some(final_filename);
    store::write_json(&meta_path, &meta)?;

    Ok(json!({
        "uploadId": meta.upload_id,
        "name": meta.name,
        "mediaType": meta.media_type,
        "sizeBytes": meta.total_bytes,
    }))
}

fn attachments_upload_cancel(connection: &MobileConnection, params: AttachmentUploadIdParams) -> Result<Value> {
    use crate::remote::protocol::RpcError;

    let session = index::get(&params.session_id)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::not_found("session not found"))))?;
    connection.remember_active_session(&session.id);

    if !valid_upload_id(&params.upload_id) {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("invalid uploadId"))));
    }
    let attachments_dir = store::attachments_dir(&session.id)?;
    let staging = upload_staging_dir(&session.id)?;
    let meta_path = staging.join(format!("{}.json", params.upload_id));
    let part_path = staging.join(format!("{}.part", params.upload_id));
    if let Ok(bytes) = std::fs::read(&meta_path) {
        if let Ok(meta) = serde_json::from_slice::<ResumableUploadMeta>(&bytes) {
            // Never delete an attachment that was already claimed/sent to a session.
            if meta.attached {
                return Ok(json!({ "cancelled": false }));
            }
            if let Some(final_name) = meta.finalized_filename {
                let _ = std::fs::remove_file(attachments_dir.join(final_name));
            }
        }
    }
    let _ = std::fs::remove_file(&part_path);
    let _ = std::fs::remove_file(&meta_path);
    Ok(json!({ "cancelled": true }))
}

fn prepare_uploaded_attachments(
    session_id: &str,
    uploaded: Vec<UploadedAttachmentRef>,
    mut inline_image_bytes_used: usize,
) -> Result<(Vec<crate::session::ImageInput>, Vec<String>)> {
    if uploaded.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let attachments_dir = store::attachments_dir(session_id)?;
    let staging = upload_staging_dir(session_id)?;
    let mut images = Vec::new();
    let mut paths = Vec::new();
    let mut seen_ids = HashSet::new();
    for item in uploaded {
        if !valid_upload_id(&item.upload_id) {
            bail!("invalid uploaded attachment id");
        }
        if !seen_ids.insert(item.upload_id.clone()) {
            continue;
        }
        let meta_path = staging.join(format!("{}.json", item.upload_id));
        let mut meta: ResumableUploadMeta = std::fs::read(&meta_path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .ok_or_else(|| anyhow!("uploaded attachment not found; please upload again"))?;
        if meta.session_id != session_id {
            bail!("uploaded attachment does not belong to this session");
        }
        let final_name = meta
            .finalized_filename
            .clone()
            .ok_or_else(|| anyhow!("uploaded attachment is not finished yet"))?;
        let final_path = attachments_dir.join(&final_name);
        if !final_path.is_file() {
            bail!("uploaded attachment file is missing");
        }
        // Validate any client-supplied override fields against the exact same rules
        // enforced in `attachments.uploadInit` so unvalidated metadata never reaches the runtime.
        let media_type = match item.media_type.as_deref().map(str::trim) {
            Some(mt) => {
                if mt.is_empty()
                    || mt.len() > 127
                    || !mt.bytes().all(|b| b.is_ascii_graphic() || b == b' ')
                {
                    bail!("invalid attachment type");
                }
                mt.to_string()
            }
            None => meta.media_type.clone(),
        };
        let name = match item.name.as_deref() {
            Some(raw_name) => {
                if raw_name.len() > 255 {
                    bail!("attachment name is too long");
                }
                if crate::attachments::is_reserved(raw_name) {
                    bail!("this file name is reserved by TerminalX");
                }
                Some(safe_attachment_name(Some(raw_name)))
            }
            None => Some(meta.name.clone()),
        };

        // Claim this finalized upload so delayed/retried `attachments.uploadCancel`
        // calls can no longer delete the live session attachment file.
        if !meta.attached {
            meta.attached = true;
            let _ = store::write_json(&meta_path, &meta);
        }

        let size = std::fs::metadata(&final_path)?.len();
        let size_usize = usize::try_from(size).ok();
        let fits_combined_inline = size_usize.is_some_and(|s| {
            inline_image_bytes_used
                .checked_add(s)
                .is_some_and(|next| next <= ATTACHMENT_BYTES_LIMIT)
        });
        if matches!(media_type.as_str(), "image/png" | "image/jpeg" | "image/gif" | "image/webp")
            && fits_combined_inline
        {
            let bytes = std::fs::read(&final_path)?;
            inline_image_bytes_used = inline_image_bytes_used.saturating_add(bytes.len());
            images.push(crate::session::ImageInput {
                media_type,
                data: general_purpose::STANDARD.encode(bytes),
                name,
            });
        } else {
            paths.push(final_path.to_string_lossy().into_owned());
        }
    }
    Ok((images, paths))
}

fn prepare_attachments(session_id: &str, attachments: Vec<RemoteAttachmentInput>) -> Result<(Vec<crate::session::ImageInput>, Vec<String>, usize)> {
    let decoded = validate_attachment_payloads(&attachments)?;
    let mut images = Vec::new();
    let mut paths = Vec::new();
    let mut inline_image_bytes = 0usize;
    for (attachment, bytes) in attachments.into_iter().zip(decoded) {
        if matches!(attachment.media_type.as_str(), "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
            inline_image_bytes = inline_image_bytes.saturating_add(bytes.len());
            images.push(crate::session::ImageInput { media_type: attachment.media_type, data: attachment.data, name: attachment.name });
            continue;
        }
        let name = safe_attachment_name(attachment.name.as_deref());
        let path = store::attachments_dir(session_id)?.join(format!("{}-{name}", Uuid::now_v7()));
        std::fs::write(&path, bytes)?;
        paths.push(path.to_string_lossy().into_owned());
    }
    Ok((images, paths, inline_image_bytes))
}

fn validate_attachment_payloads(attachments: &[RemoteAttachmentInput]) -> Result<Vec<Vec<u8>>> {
    if attachments.len() > ATTACHMENT_COUNT_LIMIT {
        bail!("a message may contain at most {ATTACHMENT_COUNT_LIMIT} attachments");
    }
    let mut total = 0usize;
    let mut decoded = Vec::with_capacity(attachments.len());
    for attachment in attachments {
        if attachment.media_type.is_empty() || attachment.media_type.len() > 127 || !attachment.media_type.is_ascii() {
            bail!("invalid attachment type");
        }
        if attachment.name.as_ref().is_some_and(|name| name.len() > 255) {
            bail!("attachment name is too long");
        }
        let bytes = general_purpose::STANDARD
            .decode(&attachment.data)
            .context("attachment is not valid base64")?;
        total = total.checked_add(bytes.len()).context("attachment size overflow")?;
        if total > ATTACHMENT_BYTES_LIMIT {
            bail!("attachments may total at most 5 MB");
        }
        decoded.push(bytes);
    }
    Ok(decoded)
}

fn safe_attachment_name(name: Option<&str>) -> String {
    let name = name
        .and_then(|name| Path::new(name).file_name())
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("attachment");
    name.chars()
        .map(|ch| if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') { ch } else { '_' })
        .collect()
}

fn validate_note(body: &str) -> Result<String> {
    let body = body.trim();
    if body.is_empty() || body.len() > NOTE_BYTES_LIMIT {
        bail!("message must contain 1 to {NOTE_BYTES_LIMIT} bytes");
    }
    Ok(body.into())
}

pub(super) fn effective_user(device: &DeviceEntry) -> Result<NoteAuthor> {
    effective_user_from_mirror(device, account_mirror()?)
}

fn effective_user_from_mirror(device: &DeviceEntry, mirror: Option<AccountMirror>) -> Result<NoteAuthor> {
    let Some(mirror) = mirror else {
        if device.provenance != DeviceProvenance::Explicit || device.bound_user_id.is_some() {
            bail!("host identity is unavailable");
        }
        return Ok(NoteAuthor {
            user_id: device.id.clone(),
            display_name: if device.label.trim().is_empty() {
                "Paired mobile device".into()
            } else {
                device.label.clone()
            },
        });
    };
    if device
        .bound_user_id
        .as_ref()
        .is_some_and(|user_id| user_id != &mirror.user_id)
    {
        bail!("paired-device identity no longer matches the host");
    }
    Ok(NoteAuthor {
        user_id: mirror.user_id,
        display_name: if mirror.display_name.trim().is_empty() {
            mirror.email
        } else {
            mirror.display_name
        },
    })
}

fn notes_path() -> Result<std::path::PathBuf> {
    Ok(store::root()?.join("mobile-notes.json"))
}

fn load_notes() -> Result<NotesFile> {
    Ok(store::read_json(&notes_path()?)?.unwrap_or_default())
}

fn save_notes(file: &NotesFile) -> Result<()> {
    store::write_json(&notes_path()?, file)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalParams {
    worktree_id: String,
    tab_id: String,
}

fn read_terminal(connection: &MobileConnection, params: TerminalParams) -> Result<Value> {
    connection.call("terminalRead", json!({"sessionId":params.worktree_id,"tabId":params.tab_id}))
}

/// Opening a tab's terminal view from the phone, as the desktop's terminal
/// toggle does: the tab's agent is started in its terminal if it is not
/// running, and a native Codex tab moves to Codex's own terminal for good.
fn open_terminal(connection: &MobileConnection, params: TerminalParams) -> Result<Value> {
    connection.call("openTerminal", json!({"sessionId":params.worktree_id,"tabId":params.tab_id}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalSubscribeParams {
    worktree_id: String,
    tab_id: String,
    attach_mode: String,
    client: Value,
    capabilities: Value,
}

fn subscribe_terminal(connection: &Arc<MobileConnection>, request_id: &str, params: TerminalSubscribeParams) -> Result<Value> {
    let result = connection.call("observe",json!({"sessionId":params.worktree_id,"tabId":params.tab_id,
        "attachMode":params.attach_mode,"client":params.client,"capabilities":params.capabilities}))?;
    let id = result["subscriptionId"].as_str().context("Owner returned no terminal subscription.")?.to_string();
    connection.terminal_subscriptions.lock().unwrap().insert(id,request_id.into());
    connection.start_polling()?;
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QueueInputParams {
    worktree_id: String,
    tab_id: String,
    text: String,
}

fn queue_input(connection: &MobileConnection, params: QueueInputParams) -> Result<Value> {
    if params.text.is_empty() || params.text.len() > INPUT_BYTES_LIMIT { bail!("terminal input must contain 1 to {INPUT_BYTES_LIMIT} bytes"); }
    connection.call("input",json!({"sessionId":params.worktree_id,"tabId":params.tab_id,"text":params.text}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseInputParams {
    worktree_id: String,
    tab_id: String,
}

fn release_input(connection: &MobileConnection, params: ReleaseInputParams) -> Result<Value> {
    connection.call("release",json!({"sessionId":params.worktree_id,"tabId":params.tab_id}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MissedNotificationsParams {
    last_seen_seq: u64,
    #[serde(default)]
    epoch: Option<String>,
    #[serde(default)]
    filter: Option<NotificationFilter>,
}

fn missed_notifications(manager: &PhoneHost, params: MissedNotificationsParams) -> Value {
    json!({
        "epoch": manager.mobile.notification_epoch,
        "events": manager
            .mobile
            .missed_notifications(params.epoch.as_deref(), params.last_seen_seq, params.filter.as_ref()),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PushEncryptionParams {
    relay_device_id: String,
    public_key: String,
}

/// Empty, as every phone before filters sends it: every notice.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubscribeNotificationsParams {
    #[serde(default)]
    filter: Option<NotificationFilter>,
    #[serde(default)]
    push_encryption: Option<PushEncryptionParams>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetNotificationPreferencesParams {
    enabled: bool,
    #[serde(default)]
    filter: Option<NotificationFilter>,
    #[serde(default)]
    push_encryption: Option<PushEncryptionParams>,
}

fn persist_push_encryption(device: &DeviceEntry, push_encryption: Option<&PushEncryptionParams>) {
    let Some(push_enc) = push_encryption else { return };
    let relay_device_id = push_enc.relay_device_id.trim();
    let public_key = push_enc.public_key.trim();
    if super::cloud_push::is_safe_opaque_id(relay_device_id)
        && super::cloud_push::decode_curve25519_public_key(public_key).is_some()
    {
        if let Err(err) =
            super::registry::DeviceRegistry.set_push_encryption(&device.id, relay_device_id, public_key)
        {
            log::warn!("failed to save push encryption key for device: {err:#}");
        }
    }
}

fn set_notification_preferences(
    device: &DeviceEntry,
    connection: &Arc<MobileConnection>,
    params: SetNotificationPreferencesParams,
) -> Result<Value> {
    persist_push_encryption(device, params.push_encryption.as_ref());
    let persisted_filter = params.filter.as_ref().map(NotificationFilter::to_persisted);
    if let Err(err) = super::registry::DeviceRegistry.set_notification_preferences(
        &device.id,
        params.enabled,
        persisted_filter,
    ) {
        log::warn!("failed to save notification preferences for device: {err:#}");
    }
    // Keep live `notifications.event` broadcast filtering aligned with the preference:
    // disabling notifications immediately mutes this connection's live notifications.
    let mut slot = connection.notification_filter.lock().unwrap();
    if !params.enabled {
        *slot = Some((
            "preferences-disabled".to_string(),
            NotificationFilter {
                kinds: Some(Vec::new()),
                sessions: Some(SessionScope::All),
                overrides: HashMap::new(),
            },
        ));
    } else if let Some(filter) = params.filter {
        let sub_id = slot
            .as_ref()
            .map(|(id, _)| id.clone())
            .unwrap_or_else(|| "preferences".to_string());
        *slot = Some((sub_id, filter));
    } else if slot.as_ref().is_some_and(|(id, _)| id == "preferences-disabled") {
        *slot = None;
    }
    Ok(json!({ "ok": true }))
}

fn subscribe_notifications(
    sink: &dyn EventSink,
    device: &DeviceEntry,
    connection: &Arc<MobileConnection>,
    request_id: &str,
    params: SubscribeNotificationsParams,
) -> Result<Value> {
    persist_push_encryption(device, params.push_encryption.as_ref());
    if let Err(err) = super::registry::DeviceRegistry.set_notification_preferences(
        &device.id,
        true,
        params.filter.as_ref().map(NotificationFilter::to_persisted),
    ) {
        log::warn!("failed to save notification filter for device: {err:#}");
    }
    let subscription_id = Uuid::new_v4().to_string();
    let stream = Arc::downgrade(connection);
    let response_id = request_id.to_string();
    let listener = listen_notifications(sink, &connection.notification_filter, &subscription_id, params.filter, move |result| {
        if let Some(stream) = stream.upgrade() { stream.stream(&response_id, result); }
    });
    connection.insert_subscription(subscription_id.clone(), listener);
    Ok(json!({ "subscriptionId": subscription_id }))
}

/// A subscription's stream: each notice its filter admits, to `deliver`, and
/// the filter kept as the connection's (`slot`), which `notifications.event`
/// is held to as well.
fn listen_notifications(
    sink: &dyn EventSink,
    slot: &ConnectionFilter,
    subscription_id: &str,
    filter: Option<NotificationFilter>,
    deliver: impl Fn(Value) + Send + Sync + 'static,
) -> ListenerId {
    *slot.lock().unwrap() = filter.clone().map(|filter| (subscription_id.to_string(), filter));
    sink.listen("mobile_notification", Box::new(move |payload| {
        let Ok(event) = serde_json::from_str::<MobileNotification>(payload) else { return };
        if admitted(filter.as_ref(), &event) { deliver(json!({ "event": event })); }
    }))
}

/// The connection's filter, cleared when the subscription that named it ends;
/// a later subscription's is kept.
fn forget_filter(slot: &ConnectionFilter, subscription_id: &str) {
    let mut filter = slot.lock().unwrap();
    if filter.as_ref().is_some_and(|(id, _)| id == subscription_id) { *filter = None; }
}

pub(super) fn validate_session_tab(session_id: &str, tab_id: &str) -> Result<(SessionEntry, TabEntry)> {
    let session = index::get(session_id)?;
    let tab = session
        .tab(tab_id)
        .cloned()
        .ok_or_else(|| anyhow!("tab does not belong to this session"))?;
    Ok((session, tab))
}

fn find_tab(tab_id: &str) -> Result<(SessionEntry, TabEntry)> {
    let mut found = index::matching(|session| session.tab(tab_id).is_some())?
        .into_iter()
        .filter_map(|session| session.tab(tab_id).cloned().map(|tab| (session, tab)));
    let result = found.next().ok_or_else(|| anyhow!("tab not found"))?;
    if found.next().is_some() {
        bail!("tab id is ambiguous");
    }
    Ok(result)
}

fn session_worktree_label(session: &SessionEntry) -> String {
    if session.is_quick() && store::quick::is_scratch(&session.id, &session.cwd) {
        "scratch".to_string()
    } else {
        session
            .worktree_name
            .clone()
            .or_else(|| session.branch.clone())
            .unwrap_or_else(|| file_name(&session.cwd))
    }
}

pub(super) fn canonical_session_root(session: &SessionEntry) -> std::result::Result<std::path::PathBuf, crate::remote::protocol::RpcError> {
    use crate::remote::protocol::RpcError;
    if session.worktree_removed {
        return Err(RpcError::not_found("this session's worktree is no longer available"));
    }
    let root = crate::paths::canonicalize(Path::new(&session.cwd))
        .map_err(|_| RpcError::not_found("this session's directory is no longer available"))?;
    if !root.is_dir() {
        return Err(RpcError::not_found("this session's directory is no longer available"));
    }
    Ok(root)
}

fn session_matches_worktree_label(session: &SessionEntry, label: &str) -> bool {
    session_worktree_label(session) == label
        || session.worktree_name.as_deref() == Some(label)
        || session.branch.as_deref() == Some(label)
}

fn unique_session_by_worktree_label(label: &str) -> Result<Option<(SessionEntry, std::path::PathBuf)>> {
    use crate::remote::protocol::RpcError;
    let sessions = index::stored().map_err(|error| anyhow::Error::new(PhoneRpcError(RpcError::internal(error))))?;
    let mut matches = sessions
        .iter()
        .filter(|session| !session.archived && !session.worktree_removed && session_matches_worktree_label(session, label));
    let Some(first) = matches.next() else {
        return Ok(None);
    };
    if matches.next().is_some() {
        return Ok(None);
    }
    let Ok(root) = canonical_session_root(first) else {
        return Ok(None);
    };
    let hydrated = sessions.whole(first).map_err(|error| anyhow::Error::new(PhoneRpcError(RpcError::internal(error))))?;
    Ok(Some((hydrated, root)))
}

fn extract_session_and_clean_params(params: Value) -> Result<(Option<String>, Value)> {
    use crate::remote::protocol::RpcError;
    let mut map = match params {
        Value::Object(map) => map,
        _ => return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("params must be an object")))),
    };
    let session_id = match map.remove("sessionId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if !id.trim().is_empty() => Some(id),
        Some(_) => {
            return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid(
                "sessionId must be a non-empty string",
            ))));
        }
    };
    Ok((session_id, Value::Object(map)))
}

pub(super) fn resolve_workspace_root(
    connection: &MobileConnection,
    explicit_session_id: Option<&str>,
    preferred_repo: Option<&str>,
) -> Result<std::path::PathBuf> {
    use crate::remote::protocol::RpcError;
    if let Some(session_id) = explicit_session_id {
        let session = index::get(session_id)
            .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::not_found("session not found"))))?;
        return map_rpc(canonical_session_root(&session));
    }
    let preferred = preferred_repo.map(str::trim).filter(|name| !name.is_empty() && *name != ".");
    let active = connection.active_session().and_then(|id| index::get(&id).ok());
    if let Some(session) = active.as_ref() {
        if let Some(label) = preferred {
            if !session_matches_worktree_label(session, label) {
                if let Some((matched, root)) = unique_session_by_worktree_label(label)? {
                    connection.remember_active_session(&matched.id);
                    return Ok(root);
                }
            }
        }
        if let Ok(root) = canonical_session_root(session) {
            return Ok(root);
        }
    }
    if let Some(label) = preferred {
        if let Some((matched, root)) = unique_session_by_worktree_label(label)? {
            connection.remember_active_session(&matched.id);
            return Ok(root);
        }
    }
    Err(anyhow::Error::new(PhoneRpcError(RpcError::not_found(
        "no active session selected; pass sessionId or open a session first",
    ))))
}

fn dispatch_fs(connection: &MobileConnection, method: &str, params: Value) -> Result<Value> {
    let (session_id, clean) = extract_session_and_clean_params(params)?;
    let root = resolve_workspace_root(connection, session_id.as_deref(), None)?;
    let files = connection.files_for_root(&root);
    let result = match method {
        "fs.list" => files.list(&clean),
        "fs.read" => files.read(&clean),
        "fs.stat" => files.stat(&clean),
        "fs.search" => files.search(connection.fs_peer_id, &clean),
        "fs.cancel" => files.cancel(connection.fs_peer_id, &clean),
        _ => unreachable!("only allowed fs methods are dispatched here"),
    };
    map_rpc(result)
}

fn dispatch_git(connection: &MobileConnection, method: &str, params: Value) -> Result<Value> {
    let (session_id, clean) = extract_session_and_clean_params(params)?;
    let preferred_repo = (method == "git.repositories")
        .then(|| clean.get("preferredRepo").and_then(Value::as_str))
        .flatten();
    let root = resolve_workspace_root(connection, session_id.as_deref(), preferred_repo)?;
    let files = connection.files_for_root(&root);
    let git = crate::remote::git::WorkspaceGit::new(root, files);
    let result = git
        .handle_negotiated(method, &clean, false)
        .unwrap_or_else(|| Err(crate::remote::protocol::RpcError::new("method_not_found", format!("unknown method '{method}'"))));
    map_rpc(result)
}

// ---------------------------------------------------------------------------
// Phase 1 Phone RPC params and handlers (PRO-629, PRO-630, PRO-631, PRO-633)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionIdParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionRenameParams {
    session_id: String,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionSetStatusParams {
    session_id: String,
    #[serde(default)]
    manual_status: Option<index::ManualStatus>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionSetArchivedParams {
    session_id: String,
    archived: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionDeleteParams {
    session_id: String,
    #[serde(default)]
    confirm_dirty: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameTabParams {
    session_id: String,
    tab_id: String,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReopenTabParams {
    session_id: String,
    #[serde(default)]
    tab_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddTabParams {
    session_id: String,
    harness: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    account: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionFilesParams {
    session_id: String,
    #[serde(default)]
    query: String,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    include_ignored: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionCommandsParams {
    session_id: String,
    #[serde(default)]
    tab_id: Option<String>,
    #[serde(default)]
    harness: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnippetSaveParams {
    #[serde(default)]
    id: Option<String>,
    name: String,
    #[serde(default)]
    keyword: String,
    body: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnippetDeleteParams {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QueueItemParams {
    session_id: String,
    tab_id: String,
    item_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EditQueuedParams {
    session_id: String,
    tab_id: String,
    item_id: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetFastModeParams {
    session_id: String,
    tab_id: String,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MediaPreviewParams {
    session_id: String,
    path: String,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    max_bytes: Option<usize>,
    #[serde(default)]
    allow_documents: bool,
    #[serde(default)]
    thumbnail: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SideQuestionAskParams {
    session_id: String,
    tab_id: String,
    question: String,
    #[serde(default)]
    context_summary: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SideQuestionCancelParams {
    request_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UndoTurnParams {
    session_id: String,
    tab_id: String,
    seq: u64,
    #[serde(default)]
    confirmed: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeepTurnParams {
    session_id: String,
    tab_id: String,
    seq: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewResetParams {
    session_id: String,
    tab_id: String,
    end_seq: u64,
    #[serde(default)]
    boundary: Option<crate::checkpoints::ResetBoundary>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResetChatParams {
    session_id: String,
    tab_id: String,
    #[serde(default)]
    end_seq: Option<u64>,
    #[serde(default)]
    boundary: Option<crate::checkpoints::ResetBoundary>,
    #[serde(default)]
    reset_files: bool,
    #[serde(default)]
    confirm: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ForkParams {
    session_id: String,
    tab_id: String,
    into: crate::session_fork::ForkInto,
    #[serde(default)]
    at_seq: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PtySpawnParams {
    session_id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    cols: Option<u16>,
    #[serde(default)]
    rows: Option<u16>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PtyResizeParams {
    session_id: String,
    tab_id: String,
    cols: u16,
    rows: u16,
    #[serde(default)]
    allow_shared_resize: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PtyRenameParams {
    session_id: String,
    tab_id: String,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PtyKillParams {
    session_id: String,
    tab_id: String,
}

const SESSION_FILES_DEFAULT_LIMIT: usize = 40;
const SESSION_FILES_MAX_LIMIT: usize = 100;

pub(super) fn is_strictly_relative_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\\') || path.contains('\0') {
        return false;
    }
    Path::new(path)
        .components()
        .all(|component| matches!(component, std::path::Component::Normal(_)))
}

/// The same for a path of this computer's own, such as what is left of one below its root. Windows writes its
/// folders with `\`, which [`is_strictly_relative_path`] refuses in what a phone sends.
pub(super) fn is_strictly_relative(path: &Path) -> bool {
    let parts: Option<Vec<&str>> = path.components().map(|part| part.as_os_str().to_str()).collect();
    parts.is_some_and(|parts| is_strictly_relative_path(&parts.join("/")))
}

fn session_files(params: &SessionFilesParams) -> Result<Value> {
    let session = index::get(&params.session_id)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(crate::remote::protocol::RpcError::not_found("session not found"))))?;
    let root = map_rpc(canonical_session_root(&session))?;
    let limit = params.limit.unwrap_or(SESSION_FILES_DEFAULT_LIMIT).clamp(1, SESSION_FILES_MAX_LIMIT);
    let hits = crate::files::search(&root, &params.query, limit, params.include_ignored)?;
    let files: Vec<Value> = hits
        .into_iter()
        .filter(|hit| is_strictly_relative_path(&hit.path))
        .map(|hit| json!({ "path": hit.path, "name": hit.name, "score": hit.score }))
        .collect();
    Ok(json!({ "files": files }))
}

fn session_commands(params: &SessionCommandsParams) -> Result<Value> {
    let session = index::get(&params.session_id)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(crate::remote::protocol::RpcError::not_found("session not found"))))?;
    let root = map_rpc(canonical_session_root(&session))?;
    let harness = if let Some(tab_id) = params.tab_id.as_deref().filter(|id| !id.trim().is_empty()) {
        session
            .tab(tab_id)
            .ok_or_else(|| anyhow!("tab does not belong to this session"))?
            .harness
            .clone()
    } else if let Some(h) = params.harness.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        h.to_string()
    } else {
        session
            .active_tab
            .as_deref()
            .and_then(|id| session.tab(id))
            .or_else(|| session.tabs.first())
            .map(|t| t.harness.clone())
            .unwrap_or_default()
    };
    let commands: Vec<Value> = match harness.as_str() {
        "claude" => crate::harness::claude::commands::list(&root)
            .unwrap_or_default()
            .into_iter()
            .map(|c| {
                let mut obj = json!({ "name": c.name, "description": c.description, "source": c.source });
                if let Some(hint) = c.argument_hint {
                    obj["argumentHint"] = json!(hint);
                }
                obj
            })
            .collect(),
        "codex" => crate::harness::codex::commands::list(&root)
            .unwrap_or_default()
            .into_iter()
            .map(|c| {
                let mut obj = json!({ "name": c.name, "description": c.description, "source": c.source });
                if let Some(hint) = c.argument_hint {
                    obj["argumentHint"] = json!(hint);
                }
                obj
            })
            .collect(),
        _ => Vec::new(),
    };
    // Strip raw host `path` from Claude subagents before sending to the phone.
    let subagents: Vec<Value> = if harness == "claude" {
        crate::harness::claude::subagents::list(&root)
            .into_iter()
            .map(|agent| json!({ "name": agent.name, "description": agent.description, "source": agent.source }))
            .collect()
    } else {
        Vec::new()
    };
    Ok(json!({ "harness": harness, "commands": commands, "subagents": subagents }))
}

fn snippet_to_phone(record: &store::snippets::PromptSnippetRecord, scope: &str, read_only: bool) -> Value {
    json!({
        "id": record.id,
        "name": record.name,
        "keyword": record.keyword,
        "body": record.body,
        "scope": scope,
        "readOnly": read_only,
        "createdAt": record.created_at,
        "updatedAt": record.updated_at,
    })
}

fn cached_org_snippets() -> Vec<Value> {
    let mut out = Vec::new();
    let from_file = store::root()
        .ok()
        .and_then(|root| store::read_json::<Value>(&root.join("org-snippets.json")).ok().flatten())
        .and_then(|v| v.as_array().cloned().or_else(|| v.get("snippets").and_then(Value::as_array).cloned()));
    let raw = from_file.or_else(|| {
        let root = store::root().ok()?;
        let raw_settings = store::read_json::<Value>(&root.join("settings.json")).ok().flatten()?;
        raw_settings.get("preferences")?.get("orgSnippets")?.as_array().cloned()
    });
    for item in raw.into_iter().flatten() {
        let Some(obj) = item.as_object() else { continue };
        let (Some(id), Some(name), Some(body)) = (
            obj.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
            obj.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
            obj.get("body").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
        ) else {
            continue;
        };
        let keyword = obj
            .get("keyword")
            .and_then(Value::as_str)
            .map(store::snippets::normalize_keyword)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| store::snippets::normalize_keyword(name));
        out.push(json!({
            "id": id,
            "name": name,
            "keyword": keyword,
            "body": body,
            "scope": "organization",
            "readOnly": true,
            "createdAt": obj.get("createdAt").and_then(Value::as_str).unwrap_or(""),
            "updatedAt": obj.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
        }));
    }
    out
}

fn snippets_list() -> Result<Value> {
    let mut snippets: Vec<Value> = store::snippets::list()?
        .iter()
        .map(|record| snippet_to_phone(record, "personal", false))
        .collect();
    snippets.extend(cached_org_snippets());
    Ok(json!({ "snippets": snippets }))
}

fn snippets_save(params: SnippetSaveParams) -> Result<Value> {
    let saved = store::snippets::save(store::snippets::PromptSnippetInput {
        id: params.id,
        name: params.name,
        keyword: params.keyword,
        body: params.body,
    })?;
    Ok(json!({ "snippet": snippet_to_phone(&saved, "personal", false) }))
}

fn snippets_delete(params: SnippetDeleteParams) -> Result<Value> {
    store::snippets::delete(&params.id)?;
    Ok(json!({ "id": params.id, "deleted": true }))
}

fn models_loadouts_from_raw(raw_slots: Option<&[Value]>) -> Value {
    let mut slots: Vec<Value> = vec![Value::Null; 5];
    if let Some(items) = raw_slots {
        for (idx, item) in items.iter().take(5).enumerate() {
            let Some(obj) = item.as_object() else { continue };
            let agent = obj
                .get("agent")
                .or_else(|| obj.get("provider"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let model = obj
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let (Some(agent), Some(model)) = (agent, model) else { continue };
            let effort = obj
                .get("effort")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let fast = agent == "claude" && obj.get("fast").and_then(Value::as_bool).unwrap_or(false);
            slots[idx] = json!({
                "slot": idx + 1,
                "agent": agent,
                "model": model,
                "effort": effort,
                "fast": fast,
            });
        }
    }
    json!({ "slots": slots })
}

fn default_session_slot(loadouts: &Value) -> Option<(String, Option<String>, Option<String>)> {
    let slot = loadouts.get("slots")?.as_array()?.first()?.as_object()?;
    let agent = slot.get("agent")?.as_str()?.trim();
    let model = slot.get("model")?.as_str()?.trim();
    if agent.is_empty() || model.is_empty() {
        return None;
    }
    let effort = slot.get("effort").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    Some((agent.to_string(), Some(model.to_string()), effort))
}

fn default_session_launch() -> Option<(String, Option<String>, Option<String>)> {
    if let Ok(root) = store::root() {
        if let Ok(Some(doc)) = store::read_json::<Value>(&root.join("model-loadouts.json")) {
            let raw_slots = doc
                .as_array()
                .cloned()
                .or_else(|| doc.get("slots").and_then(Value::as_array).cloned())
                .or_else(|| doc.get("favouriteModelSlots").and_then(Value::as_array).cloned());
            if let Some(slot) = default_session_slot(&models_loadouts_from_raw(raw_slots.as_deref())) {
                return Some(slot);
            }
            if let Some(launch) = doc.get("defaultLaunch").and_then(Value::as_object) {
                let agent = launch.get("agent").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
                if let Some(agent) = agent {
                    let model = launch.get("model").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
                    let effort = launch.get("effort").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
                    return Some((agent.to_string(), model, effort));
                }
            }
            return None;
        }
    }
    default_session_slot(&models_loadouts())
}

fn models_loadouts() -> Value {
    let from_file = store::root().ok().and_then(|root| {
        store::read_json::<Value>(&root.join("model-loadouts.json"))
            .ok()
            .flatten()
            .and_then(|v| {
                v.as_array()
                    .cloned()
                    .or_else(|| v.get("slots").and_then(Value::as_array).cloned())
                    .or_else(|| v.get("favouriteModelSlots").and_then(Value::as_array).cloned())
            })
    });
    let raw = from_file.or_else(|| {
        let root = store::root().ok()?;
        let raw_settings = store::read_json::<Value>(&root.join("settings.json")).ok().flatten()?;
        let prefs = raw_settings.get("preferences")?;
        prefs
            .get("favouriteModelSlots")
            .and_then(Value::as_array)
            .cloned()
            .or_else(|| {
                prefs
                    .get("modelLoadouts")
                    .and_then(|v| v.as_array().cloned().or_else(|| v.get("slots").and_then(Value::as_array).cloned()))
            })
    });
    models_loadouts_from_raw(raw.as_deref())
}

fn session_media_preview(connection: &MobileConnection, params: &MediaPreviewParams) -> Result<Value> {
    let limit = connection.wire.message_limit().min(super::PAIRING_MESSAGE_BYTES_LIMIT);
    read_session_media_preview_chunk_inner(
        Some(connection),
        &params.session_id,
        &params.path,
        params.offset,
        params.max_bytes,
        params.allow_documents,
        params.thumbnail,
        limit,
    )
}

pub(super) fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn is_windows_drive_relative(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && !is_windows_drive_path(path)
}

fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                let decoded = ((h << 4) | l) as u8;
                if decoded == 0 {
                    return None;
                }
                out.push(decoded);
                i += 3;
                continue;
            }
        }
        if bytes[i] == 0 {
            return None;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

/// Normalize a media path from chat or mobile: decode local `file:///` URLs (including
/// Windows `file:///C:/...`), and reject null bytes, UNC shares, and drive-relative paths.
pub(super) fn normalize_media_path_input(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let candidate = if let Some(rest_offset) = if lower.starts_with("file://localhost/") {
        Some("file://localhost".len())
    } else if lower.starts_with("file:///") {
        Some("file://".len())
    } else if lower.starts_with("file://") {
        return None;
    } else {
        None
    } {
        let decoded = percent_decode_path(&trimmed[rest_offset..])?;
        if decoded.starts_with('/') && is_windows_drive_path(&decoded[1..]) {
            decoded[1..].to_string()
        } else {
            decoded
        }
    } else {
        trimmed.to_string()
    };
    // Enforce UNC, rooted-backslash, null-byte, and drive-relative rejection AFTER decoding
    // `file:///` URLs so `file:////host/share/...` and `file:///%5c%5chost%5cshare` never
    // reach `canonicalize` or initiate outbound SMB connections.
    if candidate.is_empty()
        || candidate.contains('\0')
        || candidate.starts_with("\\\\")
        || candidate.starts_with("//")
        || candidate.starts_with("/\\")
        || candidate.starts_with("\\/")
        || is_windows_drive_relative(&candidate)
    {
        return None;
    }
    // Reject decoded `file:///C:relative` where a leading slash preceded a drive-relative path.
    if candidate.starts_with('/') && is_windows_drive_relative(&candidate[1..]) {
        return None;
    }
    Some(candidate)
}

/// Strip `base` from `raw_path` using separator-normalized (and Windows drive-case-insensitive)
/// prefix matching, returning only strictly relative paths without traversal segments.
pub(super) fn strip_prefix_cross_platform(raw_path: &str, base: &str) -> Option<String> {
    let raw_norm = raw_path.replace('\\', "/");
    let base_norm = base.replace('\\', "/");
    let base_trimmed = base_norm.trim_end_matches('/');
    if base_trimmed.is_empty() {
        return None;
    }
    let remainder = if is_windows_drive_path(&raw_norm) && is_windows_drive_path(base_trimmed) {
        let raw_drive = raw_norm.as_bytes()[0].to_ascii_lowercase();
        let base_drive = base_trimmed.as_bytes()[0].to_ascii_lowercase();
        if raw_drive != base_drive {
            return None;
        }
        let raw_rest = &raw_norm[1..];
        let base_rest = &base_trimmed[1..];
        #[cfg(windows)]
        let matched = raw_rest
            .to_ascii_lowercase()
            .starts_with(&format!("{}/", base_rest.to_ascii_lowercase()));
        #[cfg(not(windows))]
        let matched = raw_rest.starts_with(&format!("{base_rest}/"));
        if !matched {
            return None;
        }
        &raw_rest[base_rest.len() + 1..]
    } else {
        raw_norm.strip_prefix(&format!("{base_trimmed}/"))?
    };
    let clean = remainder.trim_start_matches('/');
    is_strictly_relative_path(clean).then(|| clean.to_string())
}

pub(super) fn allowed_agent_media_roots() -> Vec<std::path::PathBuf> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let candidates = [
        home.join(".gemini").join("antigravity-cli").join("brain"),
        home.join(".gemini").join("antigravity").join("brain"),
        home.join(".gemini").join("antigravity").join("scratch"),
        home.join(".claude"),
        home.join(".codex"),
    ];
    let mut roots = Vec::new();
    for candidate in candidates {
        if let Ok(canon) = crate::paths::canonicalize(&candidate) {
            let canon_buf = canon.to_path_buf();
            if canon_buf != candidate {
                roots.push(canon_buf);
            }
        }
        if candidate.exists() {
            roots.push(candidate);
        }
    }
    roots
}

pub(super) fn is_forbidden_external_media_path(canonical: &Path) -> bool {
    if let Ok(store_root) = store::root() {
        if let Ok(canon_store) = crate::paths::canonicalize(&store_root) {
            if canonical.starts_with(&canon_store) {
                return true;
            }
        }
        if canonical.starts_with(&store_root) {
            return true;
        }
    }
    for prefix in ["/etc", "/private/etc", "/var/db", "/System"] {
        if canonical.starts_with(prefix) {
            return true;
        }
    }
    let norm_lower = canonical.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    if is_windows_drive_path(&norm_lower) {
        let after_drive = &norm_lower[2..];
        for win_sys in ["/windows", "/programdata", "/program files", "/program files (x86)"] {
            if after_drive == win_sys || after_drive.starts_with(&format!("{win_sys}/")) {
                return true;
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        let home_canon = crate::paths::canonicalize(&home)
            .map(|p| p.to_path_buf())
            .unwrap_or(home);
        for sensitive in [".ssh", ".aws", ".gnupg", ".kube", ".config/gh", "Library/Keychains"] {
            if canonical.starts_with(home_canon.join(sensitive)) {
                return true;
            }
        }
    }
    false
}

/// [`session_transcript_mentions_path`], with the logs read once per connection and file: a video
/// comes in hundreds of parts, and each part asks. Only a yes is kept, for the resolved path, so
/// every other check of the path is made again for each part.
fn session_mentions_media(
    connection: Option<&MobileConnection>,
    session: &index::SessionEntry,
    raw_original: &str,
    raw_normalized: &str,
    canonical: &Path,
) -> bool {
    let key = format!("mentioned:{}", canonical.display());
    if connection.is_some_and(|connection| connection.cached_chat_media_token(&session.id, &key).is_some()) {
        return true;
    }
    let mentioned = session_transcript_mentions_path(session, raw_original, raw_normalized, canonical);
    if let (true, Some(connection)) = (mentioned, connection) {
        connection.cache_chat_media_token(&session.id, &key, String::new());
    }
    mentioned
}

fn session_transcript_mentions_path(
    session: &index::SessionEntry,
    raw_original: &str,
    raw_normalized: &str,
    canonical: &Path,
) -> bool {
    let canon_str = canonical.to_string_lossy();
    let mut needles: Vec<String> = Vec::new();
    for candidate in [raw_original.trim(), raw_normalized.trim(), canon_str.as_ref()] {
        if candidate.is_empty() {
            continue;
        }
        needles.push(candidate.to_string());
        // On macOS, `/tmp` and `/var` canonicalize to `/private/tmp` and `/private/var`,
        // while transcripts record the unprefixed spelling.
        if let Some(unprefixed) = candidate
            .strip_prefix("/private/tmp/")
            .map(|rest| format!("/tmp/{rest}"))
            .or_else(|| {
                candidate
                    .strip_prefix("/private/var/")
                    .map(|rest| format!("/var/{rest}"))
            })
        {
            needles.push(unprefixed);
        }
        if candidate.contains('\\') {
            needles.push(candidate.replace('\\', "\\\\"));
            needles.push(candidate.replace('\\', "/"));
        }
    }
    for tab in &session.tabs {
        let Ok(log_path) = store::log_path(&session.id, &tab.id) else {
            continue;
        };
        let Ok(contents) = std::fs::read(&log_path) else {
            continue;
        };
        // One damaged byte in the log must not hide the files it names.
        let contents = String::from_utf8_lossy(&contents);
        if needles.iter().any(|needle| contents.contains(needle.as_str())) {
            return true;
        }
    }
    false
}

/// Canonical `(tab_id, raw_cwd, canonical_cwd)` entries for tabs that run in
/// their own working directory (such as multi-repo swarm worker tabs).
pub(super) fn session_tab_roots(session: &SessionEntry) -> Vec<(String, String, std::path::PathBuf)> {
    let mut roots = Vec::new();
    for tab in &session.tabs {
        let Some(raw) = tab.cwd_override() else {
            continue;
        };
        let Ok(canon) = crate::paths::canonicalize(Path::new(raw)) else {
            continue;
        };
        if canon.is_dir() {
            roots.push((tab.id.clone(), raw.to_string(), canon.to_path_buf()));
        }
    }
    roots
}

fn contains_ascii_case_insensitive(haystack: &str, needle: &str) -> bool {
    let n = needle.as_bytes();
    let h = haystack.as_bytes();
    if n.is_empty() {
        return true;
    }
    if n.len() > h.len() {
        return false;
    }
    h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}

/// Extract local media/document path hints that include at least one directory separator
/// (e.g. `/repo/e2e-runs/.../clip.mp4`, `file:///.../clip.mp4`, `hive-mind/status.md`)
/// from free-form text or tool output strings in a session's tab logs.
pub(super) fn extract_log_path_hints_from_str(text: &str, out: &mut Vec<String>) {
    if (!text.contains('/') && !text.contains('\\')) || !text.contains('.') {
        return;
    }
    let is_delim = |c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '<' | '>' | '{' | '}' | ',' | ';' | '|' | '='
            )
    };
    let trim_lead = |c: char| matches!(c, '"' | '\'' | '`' | '(' | '[' | '<' | '{');
    let trim_trail = |c: char| {
        matches!(
            c,
            '"' | '\'' | '`' | ')' | ']' | '>' | '}' | '.' | ',' | ';' | ':' | '!' | '?'
        )
    };
    for raw_tok in text.split(is_delim) {
        let tok = raw_tok.trim_start_matches(trim_lead).trim_end_matches(trim_trail);
        if tok.len() < 4 || (!tok.contains('/') && !tok.contains('\\')) || !tok.contains('.') {
            continue;
        }
        if tok.contains('*') || tok.contains('?') || tok.contains('\0') {
            continue;
        }
        let lower = tok.to_ascii_lowercase();
        if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("mailto:")
            || lower.starts_with("data:")
            || lower.starts_with("javascript:")
            || lower.starts_with("tel:")
            || tok.starts_with("//")
            || tok.starts_with("\\\\")
        {
            continue;
        }
        let Some(norm) = normalize_media_path_input(tok) else {
            continue;
        };
        if !norm.contains('/') && !norm.contains('\\') {
            continue;
        }
        if preview_mime_for_path(Path::new(&norm), true).is_some() {
            // Preserve the raw log spelling (including percent-encoded `file:///` URLs)
            // so warm transcript verification matches verbatim.
            out.push(tok.to_string());
        }
    }
}

/// Recursively collect longer media/document path hints from all string values in a parsed log event.
pub(super) fn collect_log_path_hints_from_json(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => extract_log_path_hints_from_str(s, out),
        Value::Array(items) => {
            for item in items {
                collect_log_path_hints_from_json(item, out);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_log_path_hints_from_json(v, out);
            }
        }
        _ => {}
    }
}

pub(super) enum RelativeMediaResolution {
    Found {
        root: std::path::PathBuf,
        canonical: std::path::PathBuf,
        cache_value: String,
    },
    Forbidden,
    NotFound,
}

fn check_direct_under_root(root: &Path, rel: &str) -> RelativeMediaResolution {
    let candidate = root.join(rel);
    if std::fs::symlink_metadata(&candidate).is_err() {
        return RelativeMediaResolution::NotFound;
    }
    let Ok(canonical) = crate::paths::canonicalize(&candidate) else {
        return RelativeMediaResolution::NotFound;
    };
    if canonical
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(crate::artifacts::is_secret_filename)
    {
        return RelativeMediaResolution::Forbidden;
    }
    if !canonical.starts_with(root) {
        return RelativeMediaResolution::Forbidden;
    }
    if canonical.is_file() {
        let canon_buf = canonical.to_path_buf();
        let cache_value = canon_buf.to_string_lossy().into_owned();
        RelativeMediaResolution::Found {
            root: root.to_path_buf(),
            canonical: canon_buf,
            cache_value,
        }
    } else {
        RelativeMediaResolution::NotFound
    }
}

pub(super) fn is_raster_or_video_path(path: &Path) -> bool {
    preview_mime_for_path(path, false).is_some()
}

#[allow(clippy::too_many_arguments)]
fn validate_log_hint_candidate(
    hint: &str,
    hint_tab_id: &str,
    ws_root: &Path,
    session_cwd: &str,
    tab_roots: &[(String, String, std::path::PathBuf)],
    attachment_raw: Option<&Path>,
    attachment_canon: Option<&Path>,
    agent_roots: &[(std::path::PathBuf, std::path::PathBuf)],
    allow_external: bool,
) -> Option<(std::path::PathBuf, std::path::PathBuf, String)> {
    let normalized = normalize_media_path_input(hint)?;
    if normalized.contains('*') || normalized.contains('?') {
        return None;
    }
    let path = Path::new(&normalized);
    if path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(crate::artifacts::is_secret_filename)
    {
        return None;
    }
    let is_abs = path.is_absolute() || is_windows_drive_path(&normalized);

    if is_abs {
        if let Some(att_root) = attachment_canon {
            let att_canon_s = att_root.to_string_lossy();
            let att_raw_s = attachment_raw.map(|p| p.to_string_lossy().into_owned());
            if let Some(rel) = strip_prefix_cross_platform(&normalized, &att_canon_s)
                .or_else(|| att_raw_s.as_deref().and_then(|s| strip_prefix_cross_platform(&normalized, s)))
            {
                if let RelativeMediaResolution::Found { root, canonical, cache_value } =
                    check_direct_under_root(att_root, &rel)
                {
                    return Some((root, canonical, cache_value));
                }
                return None;
            }
        }
        let ws_canon_s = ws_root.to_string_lossy();
        if let Some(rel) = strip_prefix_cross_platform(&normalized, &ws_canon_s)
            .or_else(|| strip_prefix_cross_platform(&normalized, session_cwd))
        {
            if let RelativeMediaResolution::Found { root, canonical, cache_value } =
                check_direct_under_root(ws_root, &rel)
            {
                return Some((root, canonical, cache_value));
            }
            return None;
        }
        for (_, raw_tab_cwd, canon_tab_root) in tab_roots {
            let canon_s = canon_tab_root.to_string_lossy();
            if let Some(rel) = strip_prefix_cross_platform(&normalized, &canon_s)
                .or_else(|| strip_prefix_cross_platform(&normalized, raw_tab_cwd))
            {
                if let RelativeMediaResolution::Found { root, canonical, cache_value } =
                    check_direct_under_root(canon_tab_root, &rel)
                {
                    return Some((root, canonical, cache_value));
                }
                return None;
            }
        }
        if is_raster_or_video_path(path) {
            for (raw_agent, canon_agent) in agent_roots {
                let raw_s = raw_agent.to_string_lossy();
                let canon_s = canon_agent.to_string_lossy();
                if let Some(rel) = strip_prefix_cross_platform(&normalized, &canon_s)
                    .or_else(|| strip_prefix_cross_platform(&normalized, &raw_s))
                {
                    if let RelativeMediaResolution::Found { root, canonical, cache_value } =
                        check_direct_under_root(canon_agent, &rel)
                    {
                        // Re-verify media-only classification on the canonical target so a
                        // symlink like `~/.claude/shot.png -> ~/.claude/settings.json` cannot
                        // bypass document restrictions on `~/.claude` or `~/.codex`.
                        if is_raster_or_video_path(&canonical) {
                            return Some((root, canonical, cache_value));
                        }
                    }
                    return None;
                }
            }
        }
        if !allow_external {
            return None;
        }
        let canonical = crate::paths::canonicalize(path).ok()?;
        let canon_is_raster_or_video = is_raster_or_video_path(&canonical);
        let forbidden_ext = if canon_is_raster_or_video {
            is_forbidden_external_media_path(&canonical)
        } else {
            is_forbidden_external_document_path(&canonical)
        };
        if forbidden_ext
            || canonical
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(crate::artifacts::is_secret_filename)
            || !canonical.is_file()
        {
            return None;
        }
        let parent = crate::paths::canonicalize(canonical.parent()?).ok()?.to_path_buf();
        if !canonical.starts_with(&parent) {
            return None;
        }
        // Preserve the raw log spelling (including percent-encoded `file:///` URLs)
        // so `session_transcript_mentions_path` matches verbatim on warm previews.
        return Some((parent, canonical.to_path_buf(), hint.trim().to_string()));
    }

    let rel = normalized.replace('\\', "/");
    let rel_clean = rel.trim_start_matches("./");
    if !is_strictly_relative_path(rel_clean) {
        return None;
    }
    // Check the hint's owning tab cwd before `session.cwd` so multi-repo worker tabs
    // resolve their own `CLAUDE.md`/`README.md` rather than being shadowed by root.
    for (tid, _, canon_tab_root) in tab_roots {
        if tid == hint_tab_id && canon_tab_root.as_path() != ws_root {
            if let RelativeMediaResolution::Found { root, canonical, cache_value } =
                check_direct_under_root(canon_tab_root, rel_clean)
            {
                return Some((root, canonical, cache_value));
            }
        }
    }
    if let RelativeMediaResolution::Found { root, canonical, cache_value } =
        check_direct_under_root(ws_root, rel_clean)
    {
        return Some((root, canonical, cache_value));
    }
    None
}

fn collect_on_demand_log_hints_for_rel(
    session: &SessionEntry,
    preferred_tab_id: Option<&str>,
    basename: &str,
    rel_lower: &str,
    suffix: &str,
) -> Vec<(String, String)> {
    let mut tab_ids: Vec<&str> = Vec::with_capacity(session.tabs.len());
    if let Some(pref) = preferred_tab_id {
        if session.tabs.iter().any(|t| t.id == pref) {
            tab_ids.push(pref);
        }
    }
    for tab in &session.tabs {
        if Some(tab.id.as_str()) != preferred_tab_id {
            tab_ids.push(&tab.id);
        }
    }
    let encoded_basename = basename.replace(' ', "%20");
    let mut collected: Vec<(String, String)> = Vec::new();
    for tid in tab_ids {
        let Ok(log_path) = store::log_path(&session.id, tid) else {
            continue;
        };
        let Ok(file) = std::fs::File::open(&log_path) else {
            continue;
        };
        let reader = std::io::BufReader::new(file);
        let mut line_hints: Vec<String> = Vec::new();
        for line in std::io::BufRead::lines(reader).map_while(Result::ok) {
            if line.trim().is_empty()
                || (!contains_ascii_case_insensitive(&line, basename)
                    && (encoded_basename == basename
                        || !contains_ascii_case_insensitive(&line, &encoded_basename)))
            {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            line_hints.clear();
            collect_log_path_hints_from_json(&event, &mut line_hints);
            for h in &line_hints {
                let Some(h_norm) = normalize_media_path_input(h) else {
                    continue;
                };
                let h_lower = h_norm.replace('\\', "/").to_ascii_lowercase();
                if h_lower == rel_lower || h_lower.ends_with(suffix) {
                    collected.push((tid.to_string(), h.clone()));
                }
            }
        }
    }
    collected
}

/// Resolve a strictly-relative media/document path within `session` across:
/// 1. Direct `<preferred_tab.cwd>/<rel>` (when the owning tab has its own cwd)
/// 2. Direct `ws_root/<rel>`
/// 3. Session tab log path hints (longer paths ending with `/<rel>` recorded in chat or tool logs)
/// 4. Unique direct match across other session tabs' `cwd`s
/// 5. Bounded breadth-first unique match inside `ws_root` (and `preferred_tab.cwd`)
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_session_relative_media_path(
    session: &SessionEntry,
    ws_root: &Path,
    tab_roots: &[(String, String, std::path::PathBuf)],
    attachment_raw: Option<&Path>,
    attachment_canon: Option<&Path>,
    agent_roots: &[(std::path::PathBuf, std::path::PathBuf)],
    preferred_tab_id: Option<&str>,
    rel: &str,
    indexed_log_hints: Option<&HashMap<String, Vec<(String, String)>>>,
) -> RelativeMediaResolution {
    if rel.contains('*') || rel.contains('?') {
        return RelativeMediaResolution::NotFound;
    }

    // 1. Direct path inside the owning tab's `cwd` first so multi-repo worker tabs
    // resolve their own files before `session.cwd`.
    let preferred_tab_root = preferred_tab_id.and_then(|pref| {
        tab_roots
            .iter()
            .find(|(tid, _, root)| tid == pref && root.as_path() != ws_root)
            .map(|(_, _, root)| root.as_path())
    });
    if let Some(tab_root) = preferred_tab_root {
        match check_direct_under_root(tab_root, rel) {
            RelativeMediaResolution::NotFound => {}
            other => return other,
        }
    }

    // 2. Direct path inside `session.cwd`.
    match check_direct_under_root(ws_root, rel) {
        RelativeMediaResolution::NotFound => {}
        other => return other,
    }

    let basename = match Path::new(rel).file_name().and_then(|n| n.to_str()) {
        Some(name) if !name.is_empty() => name,
        _ => return RelativeMediaResolution::NotFound,
    };
    let rel_lower = rel.to_ascii_lowercase();
    let suffix = format!("/{rel_lower}");

    // 3. Session tab log path hints (prefers owning tab first, newest mentions first,
    // and in-workspace/tab/attachment/agent-root hits before external paths).
    let owned_hints: Vec<(String, String)>;
    let hints: &[(String, String)] = if let Some(map) = indexed_log_hints {
        map.get(&basename.to_ascii_lowercase())
            .map(Vec::as_slice)
            .unwrap_or(&[])
    } else {
        owned_hints = collect_on_demand_log_hints_for_rel(
            session,
            preferred_tab_id,
            basename,
            &rel_lower,
            &suffix,
        );
        &owned_hints
    };

    if !hints.is_empty() {
        for allow_external in [false, true] {
            for own_tab_only in [true, false] {
                if own_tab_only && preferred_tab_id.is_none() {
                    continue;
                }
                for (hint_tid, hint_path) in hints.iter().rev() {
                    let is_own = preferred_tab_id.is_some_and(|pref| pref == hint_tid);
                    if own_tab_only != is_own {
                        continue;
                    }
                    let Some(h_norm) = normalize_media_path_input(hint_path) else {
                        continue;
                    };
                    let h_lower = h_norm.replace('\\', "/").to_ascii_lowercase();
                    if h_lower != rel_lower && !h_lower.ends_with(&suffix) {
                        continue;
                    }
                    if let Some((root, canonical, cache_value)) = validate_log_hint_candidate(
                        hint_path,
                        hint_tid,
                        ws_root,
                        &session.cwd,
                        tab_roots,
                        attachment_raw,
                        attachment_canon,
                        agent_roots,
                        allow_external,
                    ) {
                        return RelativeMediaResolution::Found {
                            root,
                            canonical,
                            cache_value,
                        };
                    }
                }
            }
        }
    }

    // 4. Unique direct match across other session tabs' `cwd`s.
    let mut tab_match: Option<(std::path::PathBuf, std::path::PathBuf, String)> = None;
    let mut tab_ambiguous = false;
    for (tid, _, tab_root) in tab_roots {
        if tab_root.as_path() == ws_root || preferred_tab_id.is_some_and(|p| p == tid) {
            continue;
        }
        match check_direct_under_root(tab_root, rel) {
            RelativeMediaResolution::Forbidden => return RelativeMediaResolution::Forbidden,
            RelativeMediaResolution::Found { root, canonical, cache_value } => {
                if let Some((_, existing, _)) = &tab_match {
                    if *existing != canonical {
                        tab_ambiguous = true;
                        break;
                    }
                } else {
                    tab_match = Some((root, canonical, cache_value));
                }
            }
            RelativeMediaResolution::NotFound => {}
        }
    }
    if !tab_ambiguous {
        if let Some((root, canonical, cache_value)) = tab_match {
            return RelativeMediaResolution::Found {
                root,
                canonical,
                cache_value,
            };
        }
    }

    // 5. Bounded unique workspace search (catches bare filenames created by scripts inside subdirectories).
    let mut search_roots: Vec<&Path> = vec![ws_root];
    if let Some(tab_root) = preferred_tab_root {
        if !tab_root.starts_with(ws_root) {
            search_roots.push(tab_root);
        }
    }
    if let Some((root, canonical)) =
        crate::files::bounded_workspace_unique_search(&search_roots, &rel_lower, &suffix)
    {
        let cache_value = canonical.to_string_lossy().into_owned();
        return RelativeMediaResolution::Found {
            root,
            canonical,
            cache_value,
        };
    }

    RelativeMediaResolution::NotFound
}

pub(super) fn is_forbidden_external_document_path(canonical: &Path) -> bool {
    if is_forbidden_external_media_path(canonical) {
        return true;
    }
    if let Some(home) = dirs::home_dir() {
        let home_canon = crate::paths::canonicalize(&home)
            .map(|p| p.to_path_buf())
            .unwrap_or(home);
        // Never serve documents/configs/credentials out of agent home config roots
        // (`~/.claude`, `~/.codex`) even if referenced in a transcript.
        for agent_config in [".claude", ".codex"] {
            if canonical.starts_with(home_canon.join(agent_config)) {
                return true;
            }
        }
    }
    false
}

fn preview_mime_for_path(path: &Path, allow_documents: bool) -> Option<String> {
    if let Some(mt) = crate::media_types::media_type(path) {
        if (mt.mime.starts_with("image/") && mt.mime != "image/svg+xml")
            || matches!(mt.mime.as_str(), "video/mp4" | "video/quicktime" | "video/webm")
        {
            return Some(mt.mime.clone());
        }
    }
    if !allow_documents {
        return None;
    }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "pdf" => "application/pdf",
        "md" | "markdown" => "text/markdown",
        "txt" | "text" => "text/plain",
        "html" | "htm" => "text/html",
        "json" => "application/json",
        "csv" => "text/csv",
        "svg" => "image/svg+xml",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "rtf" => "application/rtf",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        "aiff" => "audio/aiff",
        "caf" => "audio/x-caf",
        "usdz" => "model/vnd.usdz+zip",
        "excalidraw" => "application/vnd.excalidraw+json",
        _ => return None,
    };
    Some(mime.to_string())
}

#[cfg(test)]
fn read_session_media_preview(session_id: &str, raw_path: &str, wire_limit: usize) -> Result<Value> {
    read_session_media_preview_chunk_inner(None, session_id, raw_path, None, None, false, false, wire_limit)
}

#[cfg(test)]
fn read_session_media_preview_chunk(
    session_id: &str,
    raw_path: &str,
    offset: Option<u64>,
    max_bytes: Option<usize>,
    wire_limit: usize,
) -> Result<Value> {
    read_session_media_preview_chunk_inner(None, session_id, raw_path, offset, max_bytes, false, false, wire_limit)
}

/// Run a thumbnail helper command with a strict deadline so a corrupt or huge video
/// can never stall the phone RPC loop. Returns `Ok(true)` on exit 0, `Ok(false)` on
/// non-zero/timeout, or `Err(NotFound)` when the binary is not installed.
fn run_command_with_timeout(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
) -> std::io::Result<bool> {
    let mut child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status.success());
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(false);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Verify real container magic bytes before invoking any external thumbnailer so
/// playlists (e.g. `ffconcat`, HLS) or text/image payloads masquerading as `.mp4`
/// can never trigger content-sniffed demuxers or arbitrary file reads.
fn has_valid_video_container_magic(canonical: &Path, mime: &str) -> bool {
    use std::io::Read as _;
    let Ok(mut f) = std::fs::File::open(canonical) else {
        return false;
    };
    let mut header = [0u8; 16];
    let Ok(n) = f.read(&mut header) else {
        return false;
    };
    if n < 8 {
        return false;
    }
    match mime {
        "video/mp4" | "video/quicktime" => {
            // ISO BMFF / QuickTime top-level box type at bytes 4..8.
            matches!(
                &header[4..8],
                b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip" | b"pnot"
            )
        }
        "video/webm" => {
            // EBML / Matroska / WebM magic bytes.
            header[0..4] == [0x1A, 0x45, 0xDF, 0xA3]
        }
        _ => false,
    }
}

/// Extract or load a cached lightweight JPEG/PNG poster thumbnail (<= 320px) for a video
/// file on the host so mobile list/chat rows never download full 50–200 MB MP4 files just
/// to display a thumbnail.
fn extract_or_cached_video_thumbnail(canonical: &Path, mime: &str, total_size: u64) -> Option<(String, Vec<u8>)> {
    if !has_valid_video_container_magic(canonical, mime) {
        return None;
    }
    let ffmpeg_demuxer = match mime {
        "video/mp4" | "video/quicktime" => "mov",
        "video/webm" => "matroska",
        _ => return None,
    };

    let mtime_secs = std::fs::metadata(canonical)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(canonical.to_string_lossy().as_bytes());
    hasher.update(total_size.to_le_bytes());
    hasher.update(mtime_secs.to_le_bytes());
    let key = format!("{:x}", hasher.finalize());

    let cache_dir = store::root().ok()?.join("cache").join("video-thumbs");
    let _ = std::fs::create_dir_all(&cache_dir);
    let jpg_cache = cache_dir.join(format!("{key}.jpg"));
    if let Ok(bytes) = std::fs::read(&jpg_cache) {
        if !bytes.is_empty() && bytes.len() <= 256 * 1024 {
            return Some(("image/jpeg".to_string(), bytes));
        }
    }
    let png_cache = cache_dir.join(format!("{key}.png"));
    if let Ok(bytes) = std::fs::read(&png_cache) {
        if !bytes.is_empty() && bytes.len() <= 256 * 1024 {
            return Some(("image/png".to_string(), bytes));
        }
    }

    let thumb_timeout = std::time::Duration::from_secs(5);
    // 1. Try `ffmpeg` with explicit demuxer (`-f mov` / `-f matroska`) and
    // `-protocol_whitelist file` so FFmpeg never sniffs ffconcat/tty/network playlists.
    let tmp_jpg = cache_dir.join(format!("{key}.{}.tmp.jpg", Uuid::now_v7()));
    let mut ffmpeg_missing = false;
    for seek in ["0.5", "0"] {
        let mut cmd = std::process::Command::new("ffmpeg");
        cmd.args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            "file",
            "-f",
            ffmpeg_demuxer,
            "-ss",
            seek,
            "-i",
        ])
        .arg(canonical)
        .args(["-frames:v", "1", "-vf", "scale='min(320,iw)':-2", "-q:v", "6"])
        .arg(&tmp_jpg);
        match run_command_with_timeout(&mut cmd, thumb_timeout) {
            Ok(true) => {
                if let Ok(bytes) = std::fs::read(&tmp_jpg) {
                    if !bytes.is_empty() && bytes.len() <= 256 * 1024 {
                        let _ = std::fs::rename(&tmp_jpg, &jpg_cache);
                        return Some(("image/jpeg".to_string(), bytes));
                    }
                }
            }
            Ok(false) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                ffmpeg_missing = true;
                break;
            }
            Err(_) => {}
        }
        let _ = std::fs::remove_file(&tmp_jpg);
    }
    let _ = std::fs::remove_file(&tmp_jpg);

    // 2. macOS native fallback: QuickLook (`qlmanage -t -s 320`) ONLY when `ffmpeg` is
    // not installed, bounded by the same strict timeout.
    #[cfg(target_os = "macos")]
    if ffmpeg_missing {
        let tmp_dir = cache_dir.join(format!("ql-{}", Uuid::now_v7()));
        if std::fs::create_dir_all(&tmp_dir).is_ok() {
            let mut cmd = std::process::Command::new("/usr/bin/qlmanage");
            cmd.args(["-t", "-s", "320", "-o"]).arg(&tmp_dir).arg(canonical);
            let mut found: Option<Vec<u8>> = None;
            if run_command_with_timeout(&mut cmd, thumb_timeout).is_ok_and(|ok| ok) {
                if let Ok(entries) = std::fs::read_dir(&tmp_dir) {
                    for entry in entries.flatten() {
                        let p = entry.path();
                        if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("png")) {
                            if let Ok(bytes) = std::fs::read(&p) {
                                if !bytes.is_empty() && bytes.len() <= 256 * 1024 {
                                    let _ = std::fs::rename(&p, &png_cache);
                                    found = Some(bytes);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            let _ = std::fs::remove_dir_all(&tmp_dir);
            if let Some(bytes) = found {
                return Some(("image/png".to_string(), bytes));
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    let _ = ffmpeg_missing;

    None
}

#[allow(clippy::too_many_arguments)]
fn read_session_media_preview_chunk_inner(
    connection: Option<&MobileConnection>,
    session_id: &str,
    raw_path: &str,
    offset: Option<u64>,
    max_bytes: Option<usize>,
    allow_documents: bool,
    thumbnail: bool,
    wire_limit: usize,
) -> Result<Value> {
    use crate::remote::protocol::RpcError;

    let trimmed = raw_path.trim();
    let forbidden = || anyhow::Error::new(PhoneRpcError(RpcError::new(
        "path_forbidden",
        "Only media inside this session’s workspace, attachments, or agent artifacts can be previewed.",
    )));
    let session = index::get(session_id)
        .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::not_found("session not found"))))?;

    // Resolve opaque `chat-media:<tab_id>:<seq>:<index>` tokens against the session's own tab
    // logs (cached per connection AFTER full resolution & validation so a failed call never
    // poisons the cache with a tab-less unresolved relative path).
    let is_chat_token = trimmed.starts_with(super::phase4_artifacts_customizations::CHAT_MEDIA_TOKEN_PREFIX);
    let mut preferred_tab_id: Option<String> = None;
    let mut token_from_cache = false;
    let raw_target = if is_chat_token {
        let cached = connection
            .and_then(|c| c.cached_chat_media_token(session_id, trimmed))
            .filter(|cached_path| {
                // Self-heal stale cache entries (including percent-encoded `file:///` URLs)
                // if the target file moved, was deleted, or is not an absolute resolved path.
                let valid = normalize_media_path_input(cached_path).is_some_and(|norm| {
                    let p = Path::new(&norm);
                    (p.is_absolute() || is_windows_drive_path(&norm)) && p.is_file()
                });
                if !valid {
                    if let Some(conn) = connection {
                        conn.evict_chat_media_token(session_id, trimmed);
                    }
                }
                valid
            });
        if let Some(cached) = cached {
            token_from_cache = true;
            cached
        } else {
            let (resolved, tab_id) =
                super::phase4_artifacts_customizations::resolve_chat_media_token_with_tab(&session, trimmed)
                    .ok_or_else(|| anyhow::Error::new(PhoneRpcError(RpcError::not_found(
                        "Chat media item not found.",
                    ))))?;
            preferred_tab_id = Some(tab_id);
            resolved
        }
    } else {
        trimmed.to_string()
    };

    let normalized = normalize_media_path_input(&raw_target).ok_or_else(forbidden)?;
    let path = Path::new(&normalized);
    let is_abs_path = path.is_absolute() || is_windows_drive_path(&normalized);
    let is_raster_or_video = is_raster_or_video_path(path);

    // Enforce secret filename denial across every branch (workspace, attachments, agent roots,
    // and transcript-mentioned external files) before opening or probing any path.
    if path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(crate::artifacts::is_secret_filename)
    {
        return Err(forbidden());
    }

    // A file:// link from the desktop can name a full path. Strip a known root
    // before resolving it, so arbitrary host paths are never probed.
    let attachments = store::attachments_dir(&session.id)?;
    // Desktop attachment links use the resolved session folder, even when
    // the data directory itself was reached through a symlink.
    let attachment_root = crate::paths::canonicalize(&attachments)?;
    let att_canon_str = attachment_root.to_string_lossy();
    let att_raw_str = attachments.to_string_lossy();
    let mut require_canonical_media = false;
    let mut resolved_cache_target: Option<(String, String)> = None;
    let (root, relative, pre_resolved_canonical) = if let Ok(relative) = path.strip_prefix(&attachment_root)
        .or_else(|_| path.strip_prefix(&attachments))
    {
        (attachment_root.to_path_buf(), relative.to_path_buf(), None)
    } else if let Some(rel) = strip_prefix_cross_platform(&normalized, &att_canon_str)
        .or_else(|| strip_prefix_cross_platform(&normalized, &att_raw_str))
    {
        (attachment_root.to_path_buf(), std::path::PathBuf::from(rel), None)
    } else if is_abs_path {
        let ws_root = map_rpc(canonical_session_root(&session))?;
        let ws_canon_str = ws_root.to_string_lossy();
        let tab_roots = session_tab_roots(&session);
        if let Ok(rel) = path.strip_prefix(&ws_root).or_else(|_| path.strip_prefix(&session.cwd)) {
            (ws_root, rel.to_path_buf(), None)
        } else if let Some(rel) = strip_prefix_cross_platform(&normalized, &ws_canon_str)
            .or_else(|| strip_prefix_cross_platform(&normalized, &session.cwd))
        {
            (ws_root, std::path::PathBuf::from(rel), None)
        } else if let Some((tab_root, rel)) = tab_roots.iter().find_map(|(_, raw_cwd, canon_root)| {
            let canon_s = canon_root.to_string_lossy();
            let rel = path
                .strip_prefix(canon_root)
                .ok()
                .map(Path::to_path_buf)
                .or_else(|| path.strip_prefix(raw_cwd).ok().map(Path::to_path_buf))
                .or_else(|| strip_prefix_cross_platform(&normalized, &canon_s).map(std::path::PathBuf::from))
                .or_else(|| strip_prefix_cross_platform(&normalized, raw_cwd).map(std::path::PathBuf::from))?;
            Some((canon_root.clone(), rel))
        }) {
            (tab_root, rel, None)
        } else if is_raster_or_video {
            if let Some((artifact_root, rel)) = allowed_agent_media_roots().into_iter().find_map(|root| {
                let root_str = root.to_string_lossy();
                let rel = path
                    .strip_prefix(&root)
                    .ok()
                    .map(Path::to_path_buf)
                    .or_else(|| strip_prefix_cross_platform(&normalized, &root_str).map(std::path::PathBuf::from))?;
                let canon_root = crate::paths::canonicalize(&root).ok()?;
                Some((canon_root.to_path_buf(), rel))
            }) {
                // Agent media roots (`~/.claude`, `~/.codex`, etc.) only permit canonical raster/video files.
                require_canonical_media = true;
                (artifact_root, rel, None)
            } else {
                // Allow an absolute media file outside the workspace only when the session's
                // own transcript explicitly references it and it is outside sensitive/store paths.
                if normalized.starts_with("\\\\") || normalized.starts_with("//") {
                    return Err(forbidden());
                }
                let canonical_target = crate::paths::canonicalize(path).map_err(|_| forbidden())?;
                // Re-classify on the canonical target so a `.png` symlink pointing into
                // `~/.claude/settings.json` is judged under document restrictions.
                let canon_is_media = is_raster_or_video_path(&canonical_target);
                let is_forbidden_ext = if canon_is_media {
                    is_forbidden_external_media_path(&canonical_target)
                } else {
                    is_forbidden_external_document_path(&canonical_target)
                };
                if is_forbidden_ext
                    || canonical_target
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(crate::artifacts::is_secret_filename)
                    || !session_mentions_media(connection, &session, &raw_target, &normalized, &canonical_target)
                {
                    return Err(forbidden());
                }
                let Some(file_name) = canonical_target.file_name().map(std::path::PathBuf::from) else {
                    return Err(forbidden());
                };
                let Some(parent) = canonical_target.parent() else {
                    return Err(forbidden());
                };
                let parent_root = crate::paths::canonicalize(parent).map_err(|_| forbidden())?;
                if is_chat_token && !token_from_cache {
                    resolved_cache_target = Some((trimmed.to_string(), raw_target.clone()));
                }
                (parent_root.to_path_buf(), file_name, None)
            }
        } else {
            // Documents (`allowDocuments: true`) outside the session workspace or attachments
            // never get blanket access to `~/.claude` or `~/.codex`. They must pass document
            // path restrictions, secret filename checks, and explicit session transcript mention.
            if normalized.starts_with("\\\\") || normalized.starts_with("//") {
                return Err(forbidden());
            }
            let canonical_target = crate::paths::canonicalize(path).map_err(|_| forbidden())?;
            if is_forbidden_external_document_path(&canonical_target)
                || canonical_target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(crate::artifacts::is_secret_filename)
                || !session_mentions_media(connection, &session, &raw_target, &normalized, &canonical_target)
            {
                return Err(forbidden());
            }
            let Some(file_name) = canonical_target.file_name().map(std::path::PathBuf::from) else {
                return Err(forbidden());
            };
            let Some(parent) = canonical_target.parent() else {
                return Err(forbidden());
            };
            let parent_root = crate::paths::canonicalize(parent).map_err(|_| forbidden())?;
            if is_chat_token && !token_from_cache {
                resolved_cache_target = Some((trimmed.to_string(), raw_target.clone()));
            }
            (parent_root.to_path_buf(), file_name, None)
        }
    } else {
        // Reject rooted backslash paths like `\Windows\...` before normalizing relative separators.
        if normalized.starts_with('\\') {
            return Err(forbidden());
        }
        let ws_root = map_rpc(canonical_session_root(&session))?;
        let normalized_rel = normalized.replace('\\', "/");
        let normalized_rel = normalized_rel.trim_start_matches("./").to_string();
        if !is_strictly_relative_path(&normalized_rel) {
            return Err(forbidden());
        }
        // Validate MIME type before scanning logs or subdirectories for relative paths.
        if preview_mime_for_path(Path::new(&normalized_rel), allow_documents).is_none() {
            let message = if allow_documents {
                "Preview an image, video, or supported document (PDF, Markdown, HTML, text, JSON, CSV, SVG, RTF, Excalidraw, Office)."
            } else {
                "Preview a raster image, MP4, M4V, MOV or WebM video."
            };
            return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid(message))));
        }

        let rel_cache_key = if is_chat_token {
            trimmed.to_string()
        } else {
            format!("rel:{normalized_rel}")
        };
        let tab_roots = session_tab_roots(&session);
        let agent_roots: Vec<(std::path::PathBuf, std::path::PathBuf)> = allowed_agent_media_roots()
            .into_iter()
            .filter_map(|r| {
                let c = crate::paths::canonicalize(&r).ok()?.to_path_buf();
                Some((r, c))
            })
            .collect();

        // Check per-connection resolved-path cache for non-token relative paths so multi-chunk
        // video streaming does not re-scan session logs on every chunk.
        let cached_rel_hit = if !is_chat_token {
            connection
                .and_then(|c| c.cached_chat_media_token(session_id, &rel_cache_key))
                .and_then(|cached_path| {
                    let hit = validate_log_hint_candidate(
                        &cached_path,
                        preferred_tab_id.as_deref().unwrap_or(""),
                        &ws_root,
                        &session.cwd,
                        &tab_roots,
                        Some(&attachments),
                        Some(&attachment_root),
                        &agent_roots,
                        true,
                    );
                    if hit.is_none() {
                        if let Some(conn) = connection {
                            conn.evict_chat_media_token(session_id, &rel_cache_key);
                        }
                    }
                    hit
                })
        } else {
            None
        };

        if let Some((resolved_root, resolved_canon, _)) = cached_rel_hit {
            let rel_in_root = resolved_canon
                .strip_prefix(&resolved_root)
                .map_err(|_| forbidden())?
                .to_path_buf();
            (resolved_root, rel_in_root, Some(resolved_canon))
        } else {
            match resolve_session_relative_media_path(
                &session,
                &ws_root,
                &tab_roots,
                Some(&attachments),
                Some(&attachment_root),
                &agent_roots,
                preferred_tab_id.as_deref(),
                &normalized_rel,
                None,
            ) {
                RelativeMediaResolution::Found {
                    root: resolved_root,
                    canonical: resolved_canon,
                    cache_value,
                } => {
                    resolved_cache_target = Some((rel_cache_key, cache_value));
                    let rel_in_root = resolved_canon
                        .strip_prefix(&resolved_root)
                        .map_err(|_| forbidden())?
                        .to_path_buf();
                    (resolved_root, rel_in_root, Some(resolved_canon))
                }
                RelativeMediaResolution::Forbidden => return Err(forbidden()),
                RelativeMediaResolution::NotFound => {
                    return Err(anyhow::Error::new(PhoneRpcError(RpcError::not_found(
                        "Media file not found.",
                    ))));
                }
            }
        }
    };
    if !is_strictly_relative(&relative) {
        return Err(forbidden());
    }
    let mime = preview_mime_for_path(&relative, allow_documents).ok_or_else(|| {
        let message = if allow_documents {
            "Preview an image, video, or supported document (PDF, Markdown, HTML, text, JSON, CSV, SVG, RTF, Excalidraw, Office)."
        } else {
            "Preview a raster image, MP4, M4V, MOV or WebM video."
        };
        anyhow::Error::new(PhoneRpcError(RpcError::invalid(message)))
    })?;
    let canonical = if let Some(canon) = pre_resolved_canonical {
        canon
    } else {
        crate::paths::canonicalize(root.join(&relative))
            .map_err(|_| anyhow::Error::new(PhoneRpcError(RpcError::not_found("Media file not found."))))?
            .to_path_buf()
    };
    if require_canonical_media && !is_raster_or_video_path(&canonical) {
        return Err(forbidden());
    }
    if canonical
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(crate::artifacts::is_secret_filename)
    {
        return Err(forbidden());
    }
    if !canonical.starts_with(&root) {
        return Err(forbidden());
    }
    let file = crate::workspace_file::open(&root, &canonical).map_err(|_| {
        anyhow::Error::new(PhoneRpcError(RpcError::new(
            "path_forbidden",
            "Media file cannot be opened safely within the allowed media root.",
        )))
    })?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::invalid("Target is not a regular file."))));
    }
    // Cache resolved targets only after validation and safe open succeed so failed
    // calls (e.g. missing `allowDocuments` or transient errors) never poison the cache.
    if let Some(conn) = connection {
        if let Some((cache_key, cache_value)) = resolved_cache_target {
            conn.cache_chat_media_token(session_id, &cache_key, cache_value);
        } else if is_chat_token && !token_from_cache {
            conn.cache_chat_media_token(session_id, trimmed, canonical.to_string_lossy().into_owned());
        }
    }
    let total_size = meta.len();
    // Thumbnail mode: for videos, return a small host-extracted JPEG/PNG poster frame
    // (or `thumbnailUnavailable: true`) so mobile NEVER downloads full 50-200 MB videos
    // just to render a list or chat thumbnail.
    if thumbnail && mime.starts_with("video/") {
        if let Some((thumb_mime, thumb_bytes)) = extract_or_cached_video_thumbnail(&canonical, &mime, total_size) {
            let data = general_purpose::STANDARD.encode(&thumb_bytes);
            let reply = json!({
                "path": trimmed,
                "mediaType": thumb_mime,
                "sizeBytes": total_size,
                "data": data,
                "thumbnail": true,
            });
            let encoded_len = serde_json::to_vec(&reply)?.len();
            if encoded_len + 256 <= wire_limit && encoded_len + 256 <= super::PAIRING_MESSAGE_BYTES_LIMIT {
                return Ok(reply);
            }
        }
        return Ok(json!({
            "path": trimmed,
            "mediaType": mime,
            "sizeBytes": total_size,
            "data": "",
            "thumbnail": true,
            "thumbnailUnavailable": true,
        }));
    }
    let media_version = format!("{}-{}", total_size, meta.modified().ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_nanos()).unwrap_or(0));
    let overhead = 256 + trimmed.len().saturating_mul(2) + mime.len();
    let chunk = read_media_chunk(file, total_size, offset, max_bytes, wire_limit, overhead)?;
    let data = general_purpose::STANDARD.encode(&chunk.bytes);
    let reply = if chunk.chunked {
        json!({
            "path": trimmed,
            "mediaType": mime,
            "sizeBytes": total_size,
            "mediaVersion": media_version,
            "offset": chunk.offset,
            "nextOffset": chunk.next_offset,
            "hasMore": chunk.has_more,
            "data": data,
        })
    } else {
        json!({
            "path": trimmed,
            "mediaType": mime,
            "sizeBytes": total_size,
            "data": data,
        })
    };
    let encoded_len = serde_json::to_vec(&reply)?.len();
    if encoded_len + 256 > wire_limit || encoded_len + 256 > super::PAIRING_MESSAGE_BYTES_LIMIT {
        return Err(anyhow::Error::new(PhoneRpcError(RpcError::new(
            "too_large",
            format!("Encoded media preview ({}) exceeds the active transport wire limit.", megabytes(encoded_len)),
        ))));
    }
    Ok(reply)
}

fn validate_side_question_request_id(id: &str) -> Result<String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        bail!("Invalid side question requestId.");
    }
    Ok(trimmed.to_string())
}

fn side_question_ask(params: SideQuestionAskParams) -> Result<Value> {
    let (_session, tab) = validate_session_tab(&params.session_id, &params.tab_id)?;
    let question = params.question.trim();
    if question.is_empty() {
        bail!("Type a side question first.");
    }
    let request_id = match params.request_id.as_deref() {
        Some(raw) => validate_side_question_request_id(raw)?,
        None => Uuid::new_v4().to_string(),
    };
    #[cfg(feature = "desktop")]
    {
        let req = crate::side_question::SideQuestionRequest {
            question: question.to_string(),
            context_summary: params.context_summary,
            // Never accept caller-supplied cwd; `side_question` resolves cwd from the indexed session.
            cwd: None,
            harness: Some(tab.harness),
            model: params.model,
            session_id: Some(params.session_id),
            tab_id: Some(params.tab_id),
            request_id: Some(request_id.clone()),
        };
        let response = tauri::async_runtime::block_on(crate::side_question::ask_side_question(req))
            .map_err(anyhow::Error::msg)?;
        Ok(json!({
            "requestId": request_id,
            "answer": response.answer,
            "harness": response.harness,
            "model": response.model,
            "durationMs": response.duration_ms,
        }))
    }
    #[cfg(not(feature = "desktop"))]
    {
        let _ = (tab, request_id);
        bail!("Side questions require the desktop host runtime.")
    }
}

fn side_question_cancel(params: SideQuestionCancelParams) -> Result<Value> {
    let request_id = validate_side_question_request_id(&params.request_id)?;
    #[cfg(feature = "desktop")]
    {
        crate::side_question::cancel_side_question(request_id.clone());
        Ok(json!({ "requestId": request_id, "cancelled": true }))
    }
    #[cfg(not(feature = "desktop"))]
    {
        let _ = request_id;
        bail!("Side questions require the desktop host runtime.")
    }
}

fn validate_pty_resize_bounds(cols: u16, rows: u16) -> Result<()> {
    use crate::local_runtime::mobile::{PTY_MAX_COLS, PTY_MAX_ROWS, PTY_MIN_COLS, PTY_MIN_ROWS};
    if !(PTY_MIN_COLS..=PTY_MAX_COLS).contains(&cols) {
        bail!("cols must be between {PTY_MIN_COLS} and {PTY_MAX_COLS}");
    }
    if !(PTY_MIN_ROWS..=PTY_MAX_ROWS).contains(&rows) {
        bail!("rows must be between {PTY_MIN_ROWS} and {PTY_MAX_ROWS}");
    }
    Ok(())
}

fn collapse_notification_text(text: &str) -> String {
    let mut out = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if out.chars().count() > 160 {
        out = out.chars().take(159).collect::<String>();
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::phase4_host_admin::MacSettingsPatch;

    /// What a phone is offered with Bots off, as a new install has it: the
    /// tests below do not depend on this computer's own settings.
    fn capabilities(runtime: &crate::local_runtime::client::Build) -> Value {
        capabilities_for(runtime, false)
    }

    fn phone_account(id: &str, label: &str, missing: bool) -> crate::agent_accounts::Account {
        crate::agent_accounts::Account {
            id: id.into(), agent: "claude", kind: crate::agent_accounts::Kind::Subscription, label: label.into(),
            email: Some("person@example.com".into()), plan: Some("Max".into()), organization: Some("Example Org".into()),
            local: id == "local", is_default: id == "local", missing, added_at: Some("2026-11-15T00:00:00Z".into()),
        }
    }

    /// The methods `dispatch` answers, read from its own match: each arm's
    /// names, and whether its handler asks `require_driver` before anything
    /// else. Read from the source, so a handler added without a place on the
    /// gate's lists is caught here, not by a phone (PRO-510).
    fn dispatched_methods() -> Vec<(String, bool)> {
        let source = include_str!("rpc.rs");
        let start = source.find("pub(crate) fn dispatch(").expect("dispatch is defined here");
        let end = start + source[start..].find("        _ => return None,").expect("dispatch ends with its fallback");
        let mut arms: Vec<(Vec<String>, String)> = Vec::new();
        for line in source[start..end].lines() {
            let names = line.trim().split_once("=>").and_then(|(pattern, _)| {
                let names: Vec<String> = pattern.split('|').map(str::trim)
                    .map(|name| name.strip_prefix('"').and_then(|name| name.strip_suffix('"')).map(str::to_owned))
                    .collect::<Option<_>>()?;
                (!names.is_empty() && names.iter().all(|name| !name.is_empty())).then_some(names)
            });
            match (names, arms.last_mut()) {
                (Some(names), _) => arms.push((names, line.to_owned())),
                (None, Some((_, body))) => { body.push('\n'); body.push_str(line); }
                (None, None) => {}
            }
        }
        arms.into_iter()
            .flat_map(|(names, body)| {
                let driver = body.contains("require_driver(device).and_then");
                names.into_iter().map(move |name| (name, driver))
            })
            .collect()
    }

    /// Every method the phone dispatch answers is reachable through the gate
    /// both transports run first (`allowed_method`): a driver reaches each one,
    /// a viewer reaches each read and none whose handler asks for a driver,
    /// and a name no handler answers is refused to both (PRO-510).
    fn every_method_the_dispatch_answers_is_admitted_as_its_handler_asks() {
        use super::super::allowed_method;
        let methods = dispatched_methods();
        let names: HashSet<&str> = methods.iter().map(|(name, _)| name.as_str()).collect();
        // The reading above found the dispatch, not an empty or partial one.
        for known in ["sync.capabilities", "session.send", "bots.list", "bots.pauseAll", "cloud.pin", "notifications.subscribe"] {
            assert!(names.contains(known), "{known} not read from dispatch: {names:?}");
        }
        assert_eq!(names.len(), methods.len(), "a method is answered by two arms");
        assert!(methods.iter().any(|(_, driver)| *driver) && methods.iter().any(|(_, driver)| !*driver));
        // Admitted only to a driver by the gate, though its handler does not ask:
        // a lease is released by the driver that took it (`steerLease.acquire`).
        let driver_by_gate = ["steerLease.release"];
        for (method, driver) in &methods {
            assert!(allowed_method(DeviceScope::Driver, method), "{method} is answered but refused to a driver before its handler");
            if *driver {
                assert!(!allowed_method(DeviceScope::Viewer, method), "{method} asks for a driver but a viewer reaches it");
            } else if !driver_by_gate.contains(&method.as_str()) {
                assert!(allowed_method(DeviceScope::Viewer, method), "{method} is a read but refused to a viewer before its handler");
            }
        }
        for name in driver_by_gate {
            assert!(names.contains(name) && !allowed_method(DeviceScope::Viewer, name), "{name}");
        }
        // Names no handler answers: operations a phone was never given, and methods that never existed.
        for unknown in ["bots.moveExport", "bots.moveImport", "cloud.unpin", "sessions.unpin", "files.read", "bots", ""] {
            assert!(!names.contains(unknown), "{unknown}");
            for scope in [DeviceScope::Viewer, DeviceScope::Driver] {
                assert!(!allowed_method(scope, unknown), "{unknown} is admitted with no handler");
            }
        }
    }

    fn a_phone_is_offered_accounts_only_with_more_than_one_and_never_a_token_or_address() {
        let repo = store::projects::public_id("/repos/raccoon");
        let offered: HashSet<String> = [repo.clone()].into();
        let one = crate::agent_accounts::AgentAccounts { agent: "claude", accounts: vec![phone_account("local", "This Mac's login", false)],
            default_account: "local".into(), project_defaults: Default::default(), auto_switch: Default::default() };
        assert_eq!(phone_accounts(&one, &offered), None, "with one account the reply is as before accounts");

        let several = crate::agent_accounts::AgentAccounts {
            agent: "claude",
            accounts: vec![
                phone_account("local", "This Mac's login", false),
                phone_account("0123456789abcdef", "Work · Max", false),
                phone_account("fedcba9876543210", "Gone", true),
            ],
            default_account: "local".into(),
            project_defaults: [
                ("/repos/raccoon".to_string(), "0123456789abcdef".to_string()),
                ("/repos/archived".to_string(), "0123456789abcdef".to_string()),
            ].into(),
            auto_switch: Default::default(),
        };
        let reply = phone_accounts(&several, &offered).unwrap();
        assert_eq!(reply["defaultAccount"], "local");
        assert_eq!(reply["accounts"], json!([
            {"id": "local", "label": "This Mac's login", "agent": "claude"},
            {"id": "0123456789abcdef", "label": "Work · Max", "agent": "claude"},
        ]));
        // Keyed by the public id a phone knows, never a path, and only for projects it is offered.
        assert_eq!(reply["projectDefaults"], json!({ repo: "0123456789abcdef" }));
        let text = reply.to_string();
        for secret in ["token", "Token", "key", "person@example.com", "Example Org", "/repos/", "plan", "email"] {
            assert!(!text.contains(secret), "{secret} reached the phone: {text}");
        }
        for account in reply["accounts"].as_array().unwrap() {
            let mut keys: Vec<&str> = account.as_object().unwrap().keys().map(String::as_str).collect();
            keys.sort_unstable();
            assert_eq!(keys, ["agent", "id", "label"]);
        }
    }

    /// #730 and #980: accounts are listed only through a runtime that starts the session on the one chosen.
    fn a_phone_is_listed_accounts_only_through_a_runtime_that_starts_on_them() {
        assert!(!serves_accounts(&runtime_of(Some("0.2.22"), None)), "a released runtime starts every session on the defaults");
        assert!(!serves_accounts(&runtime_of(Some("9.0.0"), Some(json!({ "sessionCreate": 1 })))));
        assert!(!serves_accounts(&runtime_of(Some("9.0.0"), Some(json!({ "sessionAccounts": "1" })))));
        assert!(serves_accounts(&runtime_of(Some("9.0.0"), Some(json!({ "sessionCreate": 1, "sessionAccounts": 1 })))));
    }
    use crate::events::TurnStatus;

    fn manual_status_changes_notify_the_phone_and_change_its_summary() {
        let _home = store::temp_home();
        let session: SessionEntry = serde_json::from_value(json!({
            "id":"manual", "projectPath":"/repo", "cwd":"/repo", "title":"Review", "created":"2026-01-01", "modified":"2026-01-01"
        })).unwrap();
        index::save(&[session]).unwrap();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(16));
        let runtime = Arc::new(MobileRuntime::new());
        runtime.configure(sink.clone()).unwrap();
        let (tx, _rx) = mpsc::channel(8);
        let invalidations = Arc::new(crate::phone::Invalidations::default());
        runtime.register_client("phone", tx, Arc::new(std::sync::atomic::AtomicBool::new(false)), ConnectionFilter::default(), invalidations.clone());
        let before = summaries_with_row_statuses(Value::Null).unwrap();
        assert!(before["sessions"][0]["manualStatus"].is_null());
        let patch = crate::session_ops::SessionPatch { manual_status: Some(index::ManualStatus::InReview), ..Default::default() };
        let updated = crate::session_ops::update_session_meta("manual", &patch).unwrap();
        sink.emit("session_updated", &updated);
        assert_eq!(invalidations.take(), [json!({"method":"sessions.changed"})]);
        let after = summaries_with_row_statuses(Value::Null).unwrap();
        assert_eq!(after["sessions"][0]["manualStatus"], "in_review");
        // Only a session that an automation started says so: the phone's front desk leaves its finished work out.
        assert!(after["sessions"][0].get("automation").is_none());
        index::update_session("manual", |session| {
            session.automation = Some(serde_json::from_value(json!({ "id": "nightly", "name": "Nightly", "runId": "r", "runNumber": 1 }))?);
            Ok(())
        }).unwrap();
        assert_eq!(summaries_with_row_statuses(Value::Null).unwrap()["sessions"][0]["automation"], json!({ "id": "nightly" }));
        // Conditional summary reads must also see the metadata change.
        assert_ne!(conditional(before, None).unwrap()["version"], conditional(after, None).unwrap()["version"]);
    }

    /// #1403: each row says whether the Mac pinned it, and where the Pinned
    /// group places it while the sidebar is in its custom order; a change
    /// of either tells the phone to read the list again.
    fn the_phone_summary_carries_pins_and_the_macs_pinned_order() {
        let _home = store::temp_home();
        let session = |id: &str, pinned: bool, created: &str| -> SessionEntry {
            serde_json::from_value(json!({
                "id": id, "projectPath": "/repo", "cwd": "/repo", "title": id, "created": created, "modified": created, "pinned": pinned,
            })).unwrap()
        };
        index::save(&[session("older", true, "2026-01-01T00:00:00Z"), session("loose", false, "2026-01-02T00:00:00Z"), session("newer", true, "2026-01-03T00:00:00Z")]).unwrap();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(16));
        let runtime = Arc::new(MobileRuntime::new());
        runtime.configure(sink.clone()).unwrap();
        let (tx, _rx) = mpsc::channel(8);
        let invalidations = Arc::new(crate::phone::Invalidations::default());
        runtime.register_client("phone", tx, Arc::new(std::sync::atomic::AtomicBool::new(false)), ConnectionFilter::default(), invalidations.clone());
        let rows = || {
            let summaries = summaries_with_row_statuses(Value::Null).unwrap();
            summaries["sessions"].as_array().unwrap().iter()
                .map(|row| (row["id"].as_str().unwrap().to_string(), (row["pinned"].clone(), row["pinnedRank"].clone())))
                .collect::<HashMap<_, _>>()
        };
        // By latest activity: pinned, with no place of their own.
        let plain = rows();
        assert_eq!(plain["older"], (json!(true), Value::Null));
        assert_eq!(plain["newer"], (json!(true), Value::Null));
        assert_eq!(plain["loose"], (json!(false), Value::Null));

        // Custom order, as the sidebar first seeds it: pinned first, newest first.
        let order = index::set_sidebar_order(index::SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
        sink.emit("sidebar_order_changed", &order);
        assert_eq!(invalidations.take(), [json!({"method":"sessions.changed"})]);
        let seeded = rows();
        assert_eq!((&seeded["newer"].1, &seeded["older"].1, &seeded["loose"].1), (&json!(0), &json!(1), &Value::Null));
        // Dragged on the Mac: the phone's Pinned section follows.
        index::set_sidebar_order(index::SidebarOrderPatch { sessions: Some(vec!["older".into(), "newer".into()]), ..Default::default() }).unwrap();
        let dragged = rows();
        assert_eq!((&dragged["older"].1, &dragged["newer"].1), (&json!(0), &json!(1)));

        // Unpinned on the Mac: it leaves the Pinned group, and the phone is told.
        let patch = crate::session_ops::SessionPatch { pinned: Some(false), ..Default::default() };
        let updated = crate::session_ops::update_session_meta("older", &patch).unwrap();
        sink.emit("session_updated", &updated);
        assert_eq!(invalidations.take(), [json!({"method":"sessions.changed"})]);
        let unpinned = rows();
        assert_eq!(unpinned["older"], (json!(false), Value::Null));
        assert_eq!(unpinned["newer"].1, json!(0));

        // Cloud pins are read by `cloud.pins`, and their change is told the same way.
        let pins = store::cloud_pins::set("org-1", "github.com/acme/web", true).unwrap();
        sink.emit(store::cloud_pins::CHANGED, &pins);
        assert_eq!(invalidations.take(), [json!({"method":"sessions.changed"})]);
        assert_eq!(cloud_pins_reply().unwrap(), json!({"orgs": {"org-1": ["github.com/acme/web"]}}));
    }

    fn the_phone_summary_names_a_tab_by_its_generated_title_beside_its_own() {
        let _home = store::temp_home();
        let session = |id: &str, title: &str| -> SessionEntry {
            serde_json::from_value(json!({
                "id": id, "projectPath": "/p", "cwd": "/p", "title": title, "created": "x", "modified": id,
                "tabs": [{ "id": format!("{id}-tab"), "harness": "claude", "created": "x", "title": "You are a worker in a run led" }],
            }))
            .unwrap()
        };
        let made = session("a", "Tabs show the generated title");
        let mut named = session("b", "Tabs show the generated title");
        named.tabs[0].follow.title_pinned = true;
        named.tabs[0].title = Some("Mine".into());
        let untitled = session("c", "New session");
        index::save(&[made, named, untitled]).unwrap();

        let summaries = summaries_with_row_statuses(Value::Null).unwrap();
        let tab = |id: &str| {
            summaries["sessions"].as_array().unwrap().iter().find(|session| session["id"] == id).unwrap()["tabs"][0].clone()
        };
        // The tab's own title still goes, for older phones; the made one beside it.
        assert_eq!(tab("a")["title"], "You are a worker in a run led");
        assert_eq!(tab("a")["generatedTitle"], "Tabs show the generated title");
        // A tab the reader named keeps its name, and one with nothing made yet has none.
        assert_eq!(tab("b")["title"], "Mine");
        assert!(tab("b")["generatedTitle"].is_null());
        assert!(tab("c")["generatedTitle"].is_null());
    }

    fn summaries_date_each_tab_by_its_own_last_activity() {
        let _home = store::temp_home();
        let session: SessionEntry = serde_json::from_value(json!({
            "id": "s", "projectPath": "/p", "cwd": "/p", "title": "t", "created": "2026-01-01T00:00:00Z", "modified": "2026-01-03T00:00:00Z",
            "tabs": [
                { "id": "a", "harness": "claude", "created": "2026-01-01T00:00:00Z", "modified": "2026-01-02T08:00:00Z" },
                { "id": "b", "harness": "codex", "created": "2026-01-01T00:00:00Z", "modified": "2026-01-03T09:30:00Z" },
            ],
        }))
        .unwrap();
        index::save(&[session]).unwrap();
        let tabs = summaries_with_row_statuses(Value::Null).unwrap()["sessions"][0]["tabs"].clone();
        assert_eq!(tabs[0]["modified"], "2026-01-02T08:00:00Z");
        assert_eq!(tabs[1]["modified"], "2026-01-03T09:30:00Z");
    }

    /// The phone leaves a session that was put aside out of its list by the
    /// desktop's rule, which also reads who started a session and when each
    /// tab last had a message.
    fn the_phone_summary_says_what_is_set_aside() {
        let _home = store::temp_home();
        let session = |id: &str, more: Value| -> SessionEntry {
            let mut value = json!({
                "id": id, "projectPath": "/p", "cwd": "/p", "title": id, "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
                "tabs": [{ "id": format!("{id}-tab"), "harness": "claude", "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z" }],
            });
            value["tabs"][0]["lastMessageAt"] = json!("2026-01-01T12:34:56Z");
            value.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            serde_json::from_value(value).unwrap()
        };
        index::save(&[
            session("lead", json!({ "setAside": { "until": null, "at": "2026-01-02T00:00:00Z" } })),
            session("child", json!({ "parent": { "sessionId": "lead" } })),
        ]).unwrap();
        let summaries = summaries_with_row_statuses(Value::Null).unwrap();
        let row = |id: &str| summaries["sessions"].as_array().unwrap().iter().find(|row| row["id"] == id).unwrap().clone();
        assert_eq!(row("lead")["setAside"], json!({ "until": null, "at": "2026-01-02T00:00:00Z" }));
        assert!(row("lead").get("parentId").is_none());
        assert_eq!(row("child")["parentId"], "lead");
        assert!(row("child").get("setAside").is_none(), "left out, not null, for a session that is not set aside");
        assert_eq!(row("lead")["tabs"][0]["lastMessageAt"], "2026-01-01T12:34:56Z");
        assert!(row("child")["tabs"][0].get("lastMessageAt").is_none());
    }

    fn a_prompt_image_is_read_only_from_its_session_attachments() {
        let _home = store::temp_home();
        let session: SessionEntry = serde_json::from_value(json!({
            "id": "s", "projectPath": "/p", "cwd": "/p", "title": "t", "created": "x", "modified": "y",
            "tabs": [{ "id": "t", "harness": "claude", "created": "x" }],
        }))
        .unwrap();
        index::save(&[session]).unwrap();
        let attachments = store::attachments_dir("s").unwrap();
        std::fs::write(attachments.join("shot.png"), b"png-bytes").unwrap();
        let read = |session: &str, path: &Path| prompt_image(&PromptImageParams { session_id: session.into(), tab_id: "t".into(), path: path.to_string_lossy().into_owned(), offset: None, max_bytes: None });

        let image = read("s", &attachments.join("shot.png")).unwrap();
        assert_eq!(image["mediaType"], "image/png");
        assert_eq!(general_purpose::STANDARD.decode(image["data"].as_str().unwrap()).unwrap(), b"png-bytes");
        // Outside the session's attachments, by path or by a way out of the folder: refused.
        let elsewhere = store::root().unwrap().join("secret.png");
        std::fs::write(&elsewhere, b"secret").unwrap();
        assert!(read("s", &elsewhere).is_err());
        assert!(read("s", &attachments.join("../../secret.png")).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&elsewhere, attachments.join("link.png")).unwrap();
            assert!(read("s", &attachments.join("link.png")).is_err(), "a link out of the folder is refused");
        }
        // Not an image, an unknown session, a missing file: refused.
        std::fs::write(attachments.join("notes.txt"), b"text").unwrap();
        assert!(read("s", &attachments.join("notes.txt")).is_err());
        assert!(read("../s", &attachments.join("shot.png")).is_err());
        assert!(read("s", &attachments.join("gone.png")).is_err());
        // A phone may read one, not only a driver.
        assert!(super::super::allowed_method(DeviceScope::Viewer, "session.image"));

        // Large prompt images (> 7 MiB) stream in chunks without a hard size rejection.
        let large_bytes: Vec<u8> = (0..(8 * 1024 * 1024 + 17)).map(|i| (i % 251) as u8).collect();
        let large_path = attachments.join("large.png");
        std::fs::write(&large_path, &large_bytes).unwrap();
        let mut collected = Vec::new();
        let mut offset = None;
        let mut chunks = 0usize;
        loop {
            let reply = prompt_image_with_limit(
                &PromptImageParams {
                    session_id: "s".into(),
                    tab_id: "t".into(),
                    path: large_path.to_string_lossy().into_owned(),
                    offset,
                    max_bytes: None,
                },
                1024 * 1024,
            )
            .unwrap();
            assert_eq!(reply["mediaType"], "image/png");
            collected.extend_from_slice(&general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap());
            chunks += 1;
            if reply["hasMore"].as_bool() != Some(true) {
                break;
            }
            offset = reply["nextOffset"].as_u64();
        }
        assert!(chunks > 1);
        assert_eq!(collected, large_bytes);
    }

    fn a_row_is_named_by_its_branch_as_the_project_list_names_it() {
        let session = |branch: Option<&str>| -> SessionEntry {
            serde_json::from_value(json!({
                "id": "s", "projectPath": "/p", "cwd": "/p", "title": "Fix the login", "created": "x", "modified": "y", "tabs": [],
                "branch": branch,
            }))
            .unwrap()
        };
        let labels: std::collections::BTreeMap<String, String> = [("dc/calm-ember-panda".to_string(), "Login fix".to_string())].into();
        assert_eq!(row_branch(&session(Some("dc/design-tweaks")), None).as_deref(), Some("dc/design-tweaks"));
        // A drawn worktree name is no name: the row takes the conversation's title.
        assert_eq!(row_branch(&session(Some("dc/calm-ember-panda")), None), None);
        assert_eq!(row_branch(&session(Some("calm-ember-panda")), None), None);
        // Unless the reader named the branch.
        assert_eq!(row_branch(&session(Some("dc/calm-ember-panda")), Some(&labels)).as_deref(), Some("Login fix"));
        assert_eq!(row_branch(&session(None), None), None);
        assert_eq!(row_branch(&session(Some("")), None), None);
    }

    fn device(provenance: DeviceProvenance, bound_user_id: Option<&str>) -> DeviceEntry {
        DeviceEntry {
            id: "device-1".into(),
            label: "Paresh's phone".into(),
            platform: "ios".into(),
            token: "token-hash".into(),
            scope: DeviceScope::Driver,
            provenance,
            bound_user_id: bound_user_id.map(str::to_owned),
            binding_generation: 0,
            public_key: String::new(),
            created_at: "2026-09-04T00:00:00Z".into(),
            last_seen_at: None,
            revoked_at: None,
            installation_id: None,
            created_request_id: None,
            fingerprint: None,
            approved_at: None,
            connection: None,
            last_seen_transport: None,
            push_public_key: None,
            notifications_enabled: None,
            notification_filter: None,
            let_in_by: None,
        }
    }

    fn account() -> AccountMirror {
        AccountMirror {
            user_id: "user-1".into(),
            email: "paresh@example.test".into(),
            display_name: "Paresh".into(),
            host_display_name: None,
            binding_generation: 0,
        }
    }

    fn direct() -> ReplyLimits {
        Wire::new(Transport::Direct).reply_limits(TAIL_RESPONSE_BYTES_LIMIT)
    }

    fn relay(fragments: bool) -> ReplyLimits {
        let wire = Wire::new(Transport::Relay);
        if fragments {
            wire.negotiate(Some(super::super::wire::FRAGMENTS_VERSION.into()));
        }
        wire.reply_limits(TAIL_RESPONSE_BYTES_LIMIT)
    }

    fn cursor(page: &Value) -> SyncCursor {
        serde_json::from_value(page["cursor"].clone()).unwrap()
    }

    fn write_log(path: &Path, events: &[AgentEvent]) {
        let text: String = events.iter().map(|event| serde_json::to_string(event).unwrap() + "\n").collect();
        std::fs::write(path, text).unwrap();
    }

    fn append_log(path: &Path, events: &[AgentEvent]) {
        for event in events {
            store::append_line(path, &serde_json::to_string(event).unwrap()).unwrap();
        }
    }

    /// Reads every page from `checkpoint` to the end with the connection's checkpoints, and checks each
    /// page is the one the whole log gives for the same cursor (#1283).
    fn drain_cached(cache: &ConnectionSyncCache, path: &Path, mut checkpoint: Option<SyncCursor>, limits: ReplyLimits) -> (Vec<u64>, SyncCursor, bool) {
        let mut seqs = Vec::new();
        let mut reset = false;
        loop {
            let expected = sync_page(&store::read_lines::<AgentEvent>(path).unwrap(), checkpoint.as_ref(), "session", "tab", "test", limits).unwrap();
            let page = synced_page((cache, Reader::Phone), path, checkpoint.as_ref(), "session", "tab", "test", limits).unwrap();
            assert_eq!(page, expected, "a cached page is the page the whole log gives");
            reset |= page["reset"] == true;
            seqs.extend(page["events"].as_array().unwrap().iter().map(|event| event["seq"].as_u64().unwrap()));
            checkpoint = Some(cursor(&page));
            if page["hasMore"] == false { return (seqs, checkpoint.unwrap(), reset); }
        }
    }

    /// #1338: a prefetch that a newer one replaced stops inside a whole-log
    /// read, parse or hash, at whichever check comes first after it was
    /// replaced, and keeps no checkpoint of the page it gave up.
    fn a_prefetch_read_stops_at_its_next_check_once_it_is_no_longer_wanted() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        write_log(&path, &(1..=1300).map(prompt).collect::<Vec<_>>());
        let read = |cache: &ConnectionSyncCache, cursor: Option<&SyncCursor>, wanted: Wanted| synced_page_while(
            (cache, Reader::Prefetch), &path, cursor, "session", "tab", "prefetch", direct(), wanted);

        // How many checks a whole read and hash makes.
        let checks = AtomicUsize::new(0);
        let counting = || { checks.fetch_add(1, Ordering::SeqCst); true };
        let whole = read(&ConnectionSyncCache::default(), None, Wanted(&counting)).unwrap();
        let total = checks.load(Ordering::SeqCst);
        assert!(total > 1300 / WANTED_EVERY * 2, "the read and the hash both check as they go: {total}");

        // Stopped at each of them in turn: the read ends at that check and keeps nothing.
        for stop_at in 1..=total {
            let checks = AtomicUsize::new(0);
            let wanted = || checks.fetch_add(1, Ordering::SeqCst) + 1 < stop_at;
            let cache = ConnectionSyncCache::default();
            let error = read(&cache, None, Wanted(&wanted)).expect_err("a read no longer wanted stops");
            assert!(error.is::<Stopped>(), "{error:#}");
            assert_eq!(checks.load(Ordering::SeqCst), stop_at, "nothing more is read once it is not wanted");
            assert!(cache.matching("session", "tab", &cursor(&whole)).is_none(), "a page given up leaves no checkpoint");
        }

        // From a checkpoint the prefetch kept: the appended part stops too.
        let cache = ConnectionSyncCache::default();
        let page = read(&cache, None, Wanted::ALWAYS).unwrap();
        append_log(&path, &(1301..=2000).map(prompt).collect::<Vec<_>>());
        let never = || false;
        let error = read(&cache, Some(&cursor(&page)), Wanted(&never)).expect_err("a read no longer wanted stops");
        assert!(error.is::<Stopped>(), "{error:#}");
    }

    fn a_verified_cursor_continues_from_the_appended_bytes_and_any_other_change_reads_the_whole_log() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        let cache = ConnectionSyncCache::default();
        write_log(&path, &(1..=100).map(prompt).collect::<Vec<_>>());
        let (seqs, checkpoint, reset) = drain_cached(&cache, &path, None, direct());
        assert!(reset);
        assert_eq!(seqs, (81..=100).collect::<Vec<_>>());

        // Appended: read from where the checkpoint ends, across pages, and the same as a whole read.
        append_log(&path, &(101..=1300).map(prompt).collect::<Vec<_>>());
        let verified = cache.matching("session", "tab", &checkpoint).expect("the connection kept its checkpoint");
        let tail = super::super::sync_cache::read_after(&path, &verified, Wanted::ALWAYS).unwrap().expect("only lines were appended");
        assert_eq!(tail.events.len(), 1200);
        let (seqs, checkpoint, reset) = drain_cached(&cache, &path, Some(checkpoint), direct());
        assert!(!reset);
        assert_eq!(seqs, (101..=1300).collect::<Vec<_>>());

        // A line still being written is left to the whole read, which skips it, until it ends.
        let partial = serde_json::to_string(&prompt(1301)).unwrap();
        std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(&partial.as_bytes()[..20]).unwrap();
        let verified = cache.matching("session", "tab", &checkpoint).unwrap();
        assert!(super::super::sync_cache::read_after(&path, &verified, Wanted::ALWAYS).unwrap().is_none());
        let (seqs, checkpoint, _) = drain_cached(&cache, &path, Some(checkpoint), direct());
        assert!(seqs.is_empty());
        std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(format!("{}\n", &partial[20..]).as_bytes()).unwrap();
        let (seqs, checkpoint, _) = drain_cached(&cache, &path, Some(checkpoint), direct());
        assert_eq!(seqs, vec![1301]);

        // Rewritten in place under the checkpoint, at the same length: the fingerprint catches it.
        let mut changed = store::read_lines::<AgentEvent>(&path).unwrap();
        let last = changed.len() - 1;
        changed[last] = event(1301, Payload::UserMessage { author: None, bot: None, text: "prompt 9999".into(), images: Vec::new(), files: Vec::new(), baseline: None, queued: false, cwd: None });
        std::fs::OpenOptions::new().write(true).open(&path).unwrap().write_all(
            changed.iter().map(|event| serde_json::to_string(event).unwrap() + "\n").collect::<String>().as_bytes()).unwrap();
        let (_, checkpoint, reset) = drain_cached(&cache, &path, Some(checkpoint), direct());
        assert!(reset, "a changed record is a reset, as it was before the cache");

        // Replaced by a new file, and truncated: both read whole again.
        let replacement = dir.path().join("replacement.jsonl");
        write_log(&replacement, &(1..=50).map(prompt).collect::<Vec<_>>());
        std::fs::rename(&replacement, &path).unwrap();
        let (_, checkpoint, reset) = drain_cached(&cache, &path, Some(checkpoint), direct());
        assert!(reset);
        std::fs::write(&path, b"").unwrap();
        let (seqs, _, reset) = drain_cached(&cache, &path, Some(checkpoint), direct());
        assert!(reset);
        assert!(seqs.is_empty());
    }

    /// What one `session.sync` catch-up costs the Mac, before and after #1283:
    /// `cargo test --lib phone::rpc::tests::sync_cost -- --ignored --nocapture`.
    /// Before, every page read and hashed the whole log; after, a cursor this
    /// connection returned reads only the lines appended since.
    #[test]
    #[ignore = "a measurement, not a check"]
    fn sync_cost() {
        let dir = tempfile::tempdir().unwrap();
        let tool = |seq: u64| event(seq, Payload::AssistantText { block: None, text: "x".repeat(600) });
        for size in [1_000u64, 10_000, 50_000] {
            let path = dir.path().join(format!("log-{size}.jsonl"));
            write_log(&path, &(1..=size).map(|seq| if seq % 10 == 0 { prompt(seq) } else { tool(seq) }).collect::<Vec<_>>());
            let cache = ConnectionSyncCache::default();
            let mut checkpoint = cursor(&synced_page((&cache, Reader::Phone), &path, None, "session", "tab", "test", relay(true)).unwrap());
            let rounds = 20;
            let (mut before, mut after) = (std::time::Duration::ZERO, std::time::Duration::ZERO);
            for n in 0..rounds {
                append_log(&path, &[tool(size + 1 + n)]);
                let started = std::time::Instant::now();
                let old = sync_page(&store::read_lines::<AgentEvent>(&path).unwrap(), Some(&checkpoint), "session", "tab", "test", relay(true)).unwrap();
                before += started.elapsed();
                let started = std::time::Instant::now();
                let new = synced_page((&cache, Reader::Phone), &path, Some(&checkpoint), "session", "tab", "test", relay(true)).unwrap();
                after += started.elapsed();
                assert_eq!(old, new);
                checkpoint = cursor(&new);
            }
            let bytes = std::fs::metadata(&path).unwrap().len();
            println!("{size:>6} events ({:>5.1} MB): one-event catch-up page {:>8.2} ms before, {:>6.3} ms after",
                bytes as f64 / 1e6, before.as_secs_f64() * 1e3 / rounds as f64, after.as_secs_f64() * 1e3 / rounds as f64);
        }
    }

    fn a_checkpoint_is_kept_per_conversation_and_only_for_the_cursor_last_returned() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        let cache = ConnectionSyncCache::default();
        write_log(&path, &(1..=30).map(prompt).collect::<Vec<_>>());
        let first = cursor(&synced_page((&cache, Reader::Phone), &path, None, "session", "tab", "test", direct()).unwrap());
        assert!(cache.matching("session", "tab", &first).is_some());
        assert!(cache.matching("session", "other", &first).is_none());
        append_log(&path, &[prompt(31)]);
        let second = cursor(&synced_page((&cache, Reader::Phone), &path, Some(&first), "session", "tab", "test", direct()).unwrap());
        assert!(cache.matching("session", "tab", &first).is_none());
        // An older cursor is still answered, from the whole log.
        let again = synced_page((&cache, Reader::Phone), &path, Some(&first), "session", "tab", "test", direct()).unwrap();
        assert_eq!(cursor(&again), second);
        assert_eq!(again["events"].as_array().unwrap().len(), 1);
    }

    fn a_page_that_says_there_is_more_is_continued_without_another_reconcile_and_a_prefetch_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        let cache = ConnectionSyncCache::default();
        write_log(&path, &(1..=20).map(prompt).collect::<Vec<_>>());
        let start = cursor(&synced_page((&cache, Reader::Phone), &path, None, "session", "tab", "test", direct()).unwrap());
        assert!(!cache.continuing("session", "tab", &start), "the last page of a read is not continued");
        append_log(&path, &(21..=1200).map(prompt).collect::<Vec<_>>());
        let page = synced_page((&cache, Reader::Phone), &path, Some(&start), "session", "tab", "test", direct()).unwrap();
        assert_eq!(page["hasMore"], true);
        assert!(cache.continuing("session", "tab", &cursor(&page)));
        // A prefetch page that says there is more is no read under way: the phone's next read reconciles.
        let saved = cursor(&sync_page(&(1..=10).map(prompt).collect::<Vec<_>>(), None, "session", "tab", "test", direct()).unwrap());
        let prefetched = synced_page((&cache, Reader::Prefetch), &path, Some(&saved), "session", "tab", "prefetch", direct()).unwrap();
        assert_eq!(prefetched["hasMore"], true);
        assert_ne!(cursor(&prefetched), cursor(&page));
        assert!(!cache.continuing("session", "tab", &cursor(&prefetched)));
        assert!(cache.continuing("session", "tab", &cursor(&page)), "and the phone's own read stays under way");
    }

    /// #1381: a phone that names its open conversations, even as none, is
    /// taken at its word: one it read a moment ago and has since closed is
    /// sent its new events. One that names none is judged as before.
    fn a_named_open_list_replaces_the_recently_read_guess() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        let cache = ConnectionSyncCache::default();
        write_log(&path, &(1..=20).map(prompt).collect::<Vec<_>>());
        // The phone read the conversation a moment ago, then closed it; new events follow.
        drain_cached(&cache, &path, None, direct());
        append_log(&path, &(21..=25).map(prompt).collect::<Vec<_>>());
        let open = |params: Value| -> Option<HashSet<(String, String)>> {
            let params: PrefetchParams = serde_json::from_value(params).unwrap();
            params.open.map(|open| open.into_iter().map(|open| (open.session_id, open.tab_id)).collect())
        };
        let none = open(json!({ "enabled": true, "open": [] }));
        assert_eq!(none, Some(HashSet::new()), "an empty list is a list");
        assert!(!reading_for_itself(&cache, none.as_ref(), "session", "tab"), "a just-closed conversation is prefetched");
        let other = open(json!({ "enabled": true, "open": [{ "sessionId": "session", "tabId": "other" }] }));
        assert!(!reading_for_itself(&cache, other.as_ref(), "session", "tab"));
        assert!(reading_for_itself(&cache, other.as_ref(), "session", "other"), "one named open is left");
        let legacy = open(json!({ "enabled": true }));
        assert_eq!(legacy, None);
        assert!(reading_for_itself(&cache, legacy.as_ref(), "session", "tab"), "a phone that names none keeps the recent-read guess");
    }

    /// #1337: a prefetch for a conversation open on the phone, whose page the
    /// phone drops, leaves the phone reader's checkpoint as it was, so its
    /// next `session.sync` still reads only what was appended; and a prefetch
    /// sends nothing for a conversation the phone reads for itself.
    fn a_prefetch_while_a_transcript_is_open_keeps_its_next_sync_incremental_and_sends_it_nothing() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        let cache = ConnectionSyncCache::default();
        let events: Vec<_> = (1..=300).map(prompt).collect();
        write_log(&path, &events);
        // What the phone saved of this conversation earlier: up to record 200.
        let saved = cursor(&sync_page(&events[..200], None, "session", "tab", "test", direct()).unwrap());
        assert!(!reading_for_itself(&cache, None, "session", "tab"));

        // The transcript opens and reads for itself.
        let (_, open, _) = drain_cached(&cache, &path, None, direct());
        assert!(reading_for_itself(&cache, None, "session", "tab"), "a conversation read a moment ago is open");
        assert!(!reading_for_itself(&cache, None, "session", "other"));
        let named: HashSet<_> = [("session".to_string(), "other".to_string())].into();
        assert!(reading_for_itself(&cache, Some(&named), "session", "other"), "one the phone names open is too");

        // Records are appended; a prefetch from the saved checkpoint runs, and the open screen drops its page.
        append_log(&path, &(301..=310).map(prompt).collect::<Vec<_>>());
        let prefetched = synced_page((&cache, Reader::Prefetch), &path, Some(&saved), "session", "tab", "prefetch", direct()).unwrap();
        assert_eq!(prefetched["reset"], false);
        assert_eq!(prefetched["events"][0]["seq"], 201, "a page from the saved checkpoint");
        assert!(cache.matching("session", "tab", &open).is_some(), "the open reader's checkpoint survives the prefetch");
        assert!(cache.matching("session", "tab", &cursor(&prefetched)).is_some(), "and a phone that keeps the page continues from it");

        // Rewrite the first record in place, at the same length and outside the
        // fingerprint: a whole-log read would see the change and reset, so a
        // page that does not reset was read from the appended bytes alone.
        let bytes = std::fs::read(&path).unwrap();
        let at = bytes.windows(10).position(|window| window == b"\"prompt 1\"").unwrap();
        let mut changed = bytes.clone();
        changed[at + 8] = b'7';
        std::fs::OpenOptions::new().write(true).open(&path).unwrap().write_all(&changed).unwrap();
        let next = synced_page((&cache, Reader::Phone), &path, Some(&open), "session", "tab", "test", direct()).unwrap();
        assert_eq!(next["reset"], false, "the open reader's next sync stays incremental");
        let seqs: Vec<_> = next["events"].as_array().unwrap().iter().map(|event| event["seq"].as_u64().unwrap()).collect();
        assert_eq!(seqs, (301..=310).collect::<Vec<_>>());
    }

    fn a_prefetch_goes_newest_session_first_and_its_newest_tabs_and_skips_archived_ones() {
        let session = |id: &str, modified: &str, tabs: &[(&str, &str)], archived: bool| -> SessionEntry {
            serde_json::from_value(json!({
                "id": id, "projectPath": "/p", "cwd": "/p", "title": id, "created": "x", "modified": modified, "archived": archived,
                "tabs": tabs.iter().map(|(tab, modified)| json!({ "id": tab, "harness": "claude", "created": "x", "modified": modified })).collect::<Vec<_>>(),
            })).unwrap()
        };
        let mut sessions = vec![
            session("old", "2026-11-01", &[("old-1", "2026-11-01")], false),
            session("busy", "2026-11-02", &[("b-1", "2026-11-03"), ("b-2", "2026-11-19"), ("b-3", "2026-11-05"), ("b-4", "2026-11-04")], false),
            session("archived", "2026-11-18", &[("a-1", "2026-11-18")], true),
            session("recent", "2026-11-10", &[("r-1", "2026-11-10")], false),
        ];
        sessions.extend((0..10).map(|n| session(&format!("filler-{n}"), "2026-10-01", &[("f", "2026-10-01")], false)));
        let targets = prefetch_targets(&sessions);
        let ids: Vec<_> = targets.iter().map(|(session, tab)| format!("{session}/{tab}")).collect();
        assert_eq!(&ids[..5], ["busy/b-2", "busy/b-3", "busy/b-4", "recent/r-1", "old/old-1"]);
        assert!(!ids.iter().any(|id| id.starts_with("archived/")));
        assert_eq!(targets.iter().map(|(session, _)| session).collect::<HashSet<_>>().len(), PREFETCH_SESSIONS);
    }

    /// #1339: the phone asks what a prefetch would send before naming its
    /// checkpoints, and is told the very conversations the prefetch sends.
    fn a_phone_is_told_the_conversations_a_prefetch_would_send() {
        let _home = store::temp_home();
        let session = |id: &str, modified: &str, tabs: &[&str], archived: bool| -> SessionEntry {
            serde_json::from_value(json!({
                "id": id, "projectPath": "/p", "cwd": "/p", "title": id, "created": "x", "modified": modified, "archived": archived,
                "tabs": tabs.iter().map(|tab| json!({ "id": tab, "harness": "claude", "created": "x", "modified": modified })).collect::<Vec<_>>(),
            })).unwrap()
        };
        let sessions = vec![
            session("older", "2026-11-01", &["o-1"], false),
            session("newer", "2026-11-02", &["n-1"], false),
            session("archived", "2026-11-03", &["a-1"], true),
        ];
        index::save(&sessions).unwrap();
        let reply = prefetch_targets_reply().unwrap();
        assert_eq!(reply, json!({ "targets": [
            { "sessionId": "newer", "tabId": "n-1" },
            { "sessionId": "older", "tabId": "o-1" },
        ] }));
        let sent: Vec<_> = prefetch_targets(&index::stored().unwrap()).into_iter()
            .map(|(session, tab)| json!({ "sessionId": session, "tabId": tab })).collect();
        assert_eq!(reply["targets"], json!(sent));
    }

    fn sync_cold_unchanged_and_large_gap_are_contiguous() {
        let mut events: Vec<_> = (1..=100).map(prompt).collect();
        let cold = sync_page(&events, None, "session", "tab", "test", direct()).unwrap();
        assert_eq!(cold["events"].as_array().unwrap().len(), 20);
        assert_eq!(cold["reset"], true);
        let mut checkpoint = cursor(&cold);
        let warm = sync_page(&events, Some(&checkpoint), "session", "tab", "test", direct()).unwrap();
        assert_eq!(warm["events"], json!([]));
        assert_eq!(warm["reset"], false);
        events.extend((101..=6200).map(prompt));
        let mut received = Vec::new();
        loop {
            let page = sync_page(&events, Some(&checkpoint), "session", "tab", "test", direct()).unwrap();
            assert_eq!(page["reset"], false);
            received.extend(page["events"].as_array().unwrap().iter().map(|e| e["seq"].as_u64().unwrap()));
            checkpoint = cursor(&page);
            if page["hasMore"] == false { break; }
        }
        assert_eq!(received, (101..=6200).collect::<Vec<_>>());
    }

    fn sync_rewrites_truncations_and_wrong_generation_reset_boundedly() {
        let mut events: Vec<_> = (1..=600).map(prompt).collect();
        let checkpoint = cursor(&sync_page(&events, None, "session", "tab", "test", direct()).unwrap());
        // Same seq/id and length, different content: max-seq cursors miss this.
        events[599].ts = "changed".into();
        for (history, session) in [(&events[..], "session"), (&events[..10], "session"), (&events[..], "other")] {
            let reset = sync_page(history, Some(&checkpoint), session, "tab", "test", direct()).unwrap();
            assert_eq!(reset["reset"], true);
            assert!(reset["events"].as_array().unwrap().len() <= SYNC_PAGE_EVENTS);
        }
        let empty = sync_page(&[], Some(&checkpoint), "session", "tab", "test", direct()).unwrap();
        assert_eq!(empty["events"], json!([]));
        assert_eq!(empty["reset"], true);
    }

    fn sync_pages_bound_the_rpc_response_without_skipping_forward_records() {
        let events: Vec<_> = std::iter::once(prompt(1))
            .chain((2..=17).map(|seq| output(seq, "🦝\n\"".repeat(128 * 1024))))
            .collect();
        let request_id = "\"\n🦝".repeat(20);
        let cold = sync_page(&events, None, "session", "tab", &request_id, direct()).unwrap();
        assert_eq!(cold["reset"], true);
        assert_eq!(cold["hasEarlier"], true);
        assert_eq!(cold["events"].as_array().unwrap().last().unwrap()["seq"], 17);
        assert!(success_response(&request_id, cold).to_string().len() <= TAIL_RESPONSE_BYTES_LIMIT);

        let mut checkpoint = cursor(&sync_page(&[], None, "session", "tab", &request_id, direct()).unwrap());
        let mut received = Vec::new();
        let mut pages = 0;
        loop {
            let page = sync_page(&events, Some(&checkpoint), "session", "tab", &request_id, direct()).unwrap();
            assert_eq!(page["reset"], false);
            assert!(success_response(&request_id, page.clone()).to_string().len() <= TAIL_RESPONSE_BYTES_LIMIT);
            let rows = page["events"].as_array().unwrap();
            assert!(!rows.is_empty());
            let next = cursor(&page);
            assert_eq!(next.offset, checkpoint.offset + rows.len());
            received.extend(rows.iter().map(|event| event["seq"].as_u64().unwrap()));
            checkpoint = next;
            pages += 1;
            if page["hasMore"] == false { break; }
        }
        assert!(pages > 1);
        assert_eq!(received, (1..=17).collect::<Vec<_>>());
    }

    fn sync_sends_an_oversized_event_alone_cut_down_and_advances_past_it() {
        let initial = cursor(&sync_page(&[], None, "session", "tab", "test", direct()).unwrap());
        let events = vec![prompt(1), output(2, "x".repeat(TAIL_RESPONSE_BYTES_LIMIT)), prompt(3)];
        let first = sync_page(&events, Some(&initial), "session", "tab", "test", direct()).unwrap();
        assert_eq!(first["events"].as_array().unwrap().len(), 1);
        assert_eq!(first["hasMore"], true);
        let checkpoint = cursor(&first);
        assert_eq!(checkpoint.offset, 1);
        let second = sync_page(&events, Some(&checkpoint), "session", "tab", "test", direct()).unwrap();
        assert!(success_response("test", second.clone()).to_string().len() <= TAIL_RESPONSE_BYTES_LIMIT);
        let rows = second["events"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["seq"], 2);
        assert_eq!(rows[0]["payload"]["callId"], "call-2");
        let text = rows[0]["payload"]["result"]["text"].as_str().unwrap();
        assert!(text.starts_with("xxxx"));
        assert!(text.ends_with(&crate::platform_profile::localize("not shown. Open this conversation on your Mac to see all of it.]")), "{text}");
        // The cursor covers the whole event: the next page starts after it.
        let third = sync_page(&events, Some(&cursor(&second)), "session", "tab", "test", direct()).unwrap();
        assert_eq!(third["events"][0]["seq"], 3);
        assert_eq!(third["hasMore"], false);
        let reset = sync_page(&events[..2], None, "session", "tab", "test", direct()).unwrap();
        assert_eq!(reset["events"][0]["seq"], 2);
        assert_eq!(reset["hasEarlier"], true);
    }

    /// The conversation from #669: 500 recent events, about 0.8 MiB of JSON,
    /// on a phone with nothing cached. On Relay every reply must fit one
    /// 1 MiB cell message, and the history still loads in full.
    fn a_long_conversation_loads_over_relay_one_frame_at_a_time() {
        let events: Vec<_> = (1..=600).map(|seq| {
            if seq % 25 == 1 { prompt(seq) } else { output(seq, "🦝 tool output \"line\"\n".repeat(80)) }
        }).collect();
        assert!(serde_json::to_vec(&events[100..]).unwrap().len() > 1024 * 1024);
        let request_id = "mobile-1761756316000-42";
        for limits in [relay(false), relay(true)] {
            assert!(limits.page < 1024 * 1024 / 4 * 3);
            let cold = sync_page(&events, None, "session", "tab", request_id, limits).unwrap();
            assert!(success_response(request_id, cold.clone()).to_string().len() <= limits.page);
            assert_eq!(cold["reset"], true);
            assert_eq!(cold["hasEarlier"], true);
            assert_eq!(cold["events"].as_array().unwrap().last().unwrap()["seq"], 600);
            // Load earlier pages back to the first event, each one frame.
            let mut seen: Vec<u64> = cold["events"].as_array().unwrap().iter().map(|event| event["seq"].as_u64().unwrap()).collect();
            let byte_limit = tail_event_byte_limit(request_id, limits.page).unwrap();
            let mut before = Some(seen[0]);
            let source = tail_log(&events);
            loop {
                let (page, more) = read_event_tail(source.path(), before, 20, byte_limit).unwrap();
                let response = success_response(request_id, json!({ "events": page, "hasMore": more })).to_string();
                assert!(response.len() <= limits.page);
                before = Some(page[0].seq);
                seen.splice(0..0, page.iter().map(|event| event.seq));
                if !more { break; }
            }
            assert_eq!(seen, (1..=600).collect::<Vec<_>>());
        }
    }

    fn over_relay_an_event_larger_than_a_page_is_whole_only_when_it_can_be_fragmented() {
        let large = output(2, "y".repeat(2 * 1024 * 1024));
        let events = vec![prompt(1), large.clone()];
        let legacy = sync_page(&events, None, "session", "tab", "test", relay(false)).unwrap();
        assert!(success_response("test", legacy.clone()).to_string().len() <= relay(false).page);
        assert_eq!(legacy["events"].as_array().unwrap().len(), 1);
        assert!(legacy["events"][0]["payload"]["result"]["text"].as_str().unwrap().contains("Too large to show on mobile"));
        let fragmented = sync_page(&events, None, "session", "tab", "test", relay(true)).unwrap();
        assert_eq!(fragmented["events"].as_array().unwrap().len(), 1);
        assert_eq!(fragmented["events"][0], serde_json::to_value(&large).unwrap());
        assert_eq!(fragmented["hasEarlier"], true);
    }

    fn fit_event_cuts_the_longest_strings_on_character_boundaries() {
        let large = event(7, Payload::ToolCallStarted {
            call_id: "call-7".into(),
            name: "Write".into(),
            tool_type: crate::events::ToolType::Other,
            input: json!({ "path": "notes.md", "content": "🦝\"\\\n\u{1}".repeat(40_000), "old": "z".repeat(30_000) }),
            title: Some("Write notes.md".into()),
        });
        let whole = serde_json::to_vec(&large).unwrap().len();
        for budget in [whole, whole - 1, whole / 2, 40_000, 2_000] {
            let fitted = fit_event(&large, budget).unwrap();
            let size = serde_json::to_vec(&fitted).unwrap().len();
            assert!(size <= budget, "{size} > {budget}");
            assert_eq!(fitted["seq"], 7);
            assert_eq!(fitted["id"], "event-7");
            assert_eq!(fitted["payload"]["type"], "tool_call_started");
            assert_eq!(fitted["payload"]["callId"], "call-7");
            assert_eq!(fitted["payload"]["input"]["path"], "notes.md");
            let content = fitted["payload"]["input"]["content"].as_str().unwrap();
            if budget == whole {
                assert_eq!(fitted, serde_json::to_value(&large).unwrap());
            } else {
                assert!(content.ends_with("to see all of it.]"));
                // What is kept is a prefix of the original, cut between characters.
                let kept = &content[..content.find("\n\n[Too large").unwrap()];
                assert!("🦝\"\\\n\u{1}".repeat(40_000).starts_with(kept));
            }
        }
        // The longest string goes first; a small excess leaves the rest alone.
        let fitted = fit_event(&large, whole - 1).unwrap();
        assert_eq!(fitted["payload"]["input"]["old"], "z".repeat(30_000));
    }

    fn fit_event_falls_back_to_a_status_line_when_no_string_is_large() {
        let many = event(9, Payload::ToolCallCompleted {
            call_id: "call-9".into(),
            result: crate::events::ToolResult {
                structured: Some(json!((0..20_000).collect::<Vec<_>>())),
                ..Default::default()
            },
        });
        let fitted = fit_event(&many, 4_096).unwrap();
        assert!(serde_json::to_vec(&fitted).unwrap().len() <= 4_096);
        assert_eq!(fitted["seq"], 9);
        assert_eq!(fitted["payload"]["type"], "status");
        assert!(fitted["payload"]["text"].as_str().unwrap().starts_with("This item is too large to show on mobile"));
        assert!(serde_json::from_value::<AgentEvent>(fitted).is_ok());
    }

    fn conditional_lists_return_only_versions_when_unchanged() {
        let initial = conditional(json!({"messages": [{"body": "synthetic"}]}), None).unwrap();
        let version = initial["version"].as_str().unwrap().to_string();
        let same = conditional(json!({"messages": [{"body": "synthetic"}]}), Some(version.clone())).unwrap();
        assert_eq!(same, json!({"notModified": true, "version": version}));
        assert!(conditional(json!({"messages": []}), Some(version)).unwrap().get("messages").is_some());
    }

    fn synthetic_sync_payload_measurement() {
        // 2,000 turns, six events per turn, no private content.
        let events: Vec<_> = (1..=12000).map(|seq| {
            if seq % 6 == 1 { prompt(seq) }
            else { event(seq, Payload::AssistantText { text: "x".repeat(512), block: None }) }
        }).collect();
        let cold = sync_page(&events, None, "session", "tab", "test", direct()).unwrap();
        let checkpoint = cursor(&cold);
        let warm = sync_page(&events, Some(&checkpoint), "session", "tab", "test", direct()).unwrap();
        let mut changed = events.clone();
        changed.push(prompt(12001));
        let delta = sync_page(&changed, Some(&checkpoint), "session", "tab", "test", direct()).unwrap();
        let (tail, more) = select_event_tail(events.into_iter().rev().map(Ok), None, 20, tail_event_byte_limit("test", TAIL_RESPONSE_BYTES_LIMIT).unwrap()).unwrap();
        let legacy = json!({ "events": tail, "hasMore": more });
        let bytes = |v: &Value| serde_json::to_vec(v).unwrap().len();
        let request = |method: &str, params: Value| bytes(&json!({ "method": method, "params": params }));
        let cold_request = request("session.sync", json!({"sessionId": "session", "tabId": "tab"}));
        let warm_request = request("session.sync", json!({"sessionId": "session", "tabId": "tab", "cursor": checkpoint}));
        let tail_request = request("session.tail", json!({"sessionId": "session", "tabId": "tab", "limit": 20}));
        println!("synthetic transcript result bytes (one page each): legacy={}, cold={}, warm={}, delta={}", bytes(&legacy), bytes(&cold), bytes(&warm), bytes(&delta));
        println!("synthetic request bytes (method + params): legacy={tail_request}, cold={cold_request}, warm={warm_request}, delta={warm_request}");
        assert!(bytes(&warm) * 100 < bytes(&legacy));
        assert!(bytes(&delta) * 50 < bytes(&legacy));
    }

    fn event(seq: u64, payload: Payload) -> AgentEvent {
        AgentEvent {
            id: format!("event-{seq}"),
            session_id: "session".into(),
            tab_id: "tab".into(),
            harness: "codex".into(),
            seq,
            ts: "2026-09-03T00:00:00Z".into(),
            message_ts: Some("2026-09-02T23:59:00Z".into()), prompt_request_id: None,
            subagent: None,
            payload,
        }
    }

    fn prompt(seq: u64) -> AgentEvent {
        event(
            seq,
            Payload::UserMessage { author: None, bot: None,
                text: format!("prompt {seq}"),
                images: Vec::new(),
                files: Vec::new(),
                baseline: None,
                queued: false,
                cwd: None,
            },
        )
    }

    fn paged_tail_keeps_whole_turns_in_sequence_order() {
        let events = vec![
            prompt(1),
            event(2, Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }),
            prompt(3),
            event(4, Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }),
            prompt(5),
            event(6, Payload::TurnCompleted { status: TurnStatus::Ok, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }),
        ];
        let (tail, has_more) = select_event_tail(events.into_iter().rev().map(Ok), None, 2, tail_event_byte_limit("test", TAIL_RESPONSE_BYTES_LIMIT).unwrap()).unwrap();
        assert!(has_more);
        assert_eq!(tail.iter().map(|event| event.seq).collect::<Vec<_>>(), vec![3, 4, 5, 6]);
    }

    fn tail_log(events: &[AgentEvent]) -> tempfile::NamedTempFile {
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new().unwrap();
        for event in events {
            serde_json::to_writer(&mut file, event).unwrap();
            writeln!(file).unwrap();
        }
        file
    }

    fn output(seq: u64, text: String) -> AgentEvent {
        event(seq, Payload::ToolCallCompleted { call_id: format!("call-{seq}"), result: crate::events::ToolResult { text, ..Default::default() } })
    }

    fn tail_counts_serialized_utf8_and_json_escapes_at_the_exact_boundary() {
        let events = vec![prompt(1), output(2, "🦝\n\"\\".repeat(100)), output(3, "tail".into())];
        let file = tail_log(&events);
        let budget = serde_json::to_vec(&events[1]).unwrap().len() + 1 + serde_json::to_vec(&events[2]).unwrap().len();
        let (page, more) = read_event_tail(file.path(), None, 20, budget).unwrap();
        assert_eq!(page.iter().map(|event| event.seq).collect::<Vec<_>>(), vec![2, 3]);
        assert!(more);
        let (page, more) = read_event_tail(file.path(), None, 20, budget - 1).unwrap();
        assert_eq!(page.iter().map(|event| event.seq).collect::<Vec<_>>(), vec![3]);
        assert!(more);
        let (page, more) = read_event_tail(file.path(), Some(2), 20, budget).unwrap();
        assert_eq!(page[0].seq, 1);
        assert!(!more);
        let (page, more) = read_event_tail(file.path(), Some(1), 20, budget).unwrap();
        assert!(page.is_empty());
        assert!(!more);
    }

    fn tail_budget_includes_the_complete_rpc_envelope() {
        let id = "\"\n🦝".repeat(20);
        let budget = tail_event_byte_limit(&id, TAIL_RESPONSE_BYTES_LIMIT).unwrap();
        let overhead = serde_json::to_vec(&output(1, String::new())).unwrap().len();
        let file = tail_log(&[output(1, "x".repeat(budget - overhead))]);
        let (page, more) = read_event_tail(file.path(), None, 20, budget).unwrap();
        assert!(!more);
        assert_eq!(success_response(&id, json!({ "events": page, "hasMore": more })).to_string().len(), TAIL_RESPONSE_BYTES_LIMIT);
        // One byte over: still the whole page, for the caller to cut down.
        let (page, more) = read_event_tail(file.path(), None, 20, budget - 1).unwrap();
        assert_eq!(page.len(), 1);
        assert!(!more);
        let fitted = fit_event(&page[0], budget - 1).unwrap();
        assert!(serde_json::to_vec(&fitted).unwrap().len() < budget);
    }

    fn tail_sends_a_single_oversized_event_alone_without_skipping_it() {
        let events = vec![prompt(1), output(2, "large tool result".repeat(100)), prompt(3)];
        let file = tail_log(&events);
        let (page, more) = read_event_tail(file.path(), None, 20, 1024).unwrap();
        assert_eq!(page.iter().map(|event| event.seq).collect::<Vec<_>>(), vec![3]);
        assert!(more);
        let (page, more) = read_event_tail(file.path(), Some(3), 20, 1024).unwrap();
        assert_eq!(page, vec![events[1].clone()]);
        assert!(more);
        let (page, more) = read_event_tail(file.path(), Some(2), 20, 1024).unwrap();
        assert_eq!(page[0].seq, 1);
        assert!(!more);
        let file = tail_log(&events[..2]);
        let (page, more) = read_event_tail(file.path(), None, 20, 1024).unwrap();
        assert_eq!(page[0].seq, 2);
        assert!(more);
    }

    fn tail_event_limit_can_split_a_single_turn_without_losing_the_prompt() {
        let events: Vec<_> = std::iter::once(prompt(1))
            .chain((2..=TAIL_EVENT_LIMIT as u64 + 1).map(|seq| output(seq, String::new())))
            .collect();
        let file = tail_log(&events);
        let budget = tail_event_byte_limit("test", TAIL_RESPONSE_BYTES_LIMIT).unwrap();
        let (page, more) = read_event_tail(file.path(), None, 20, budget).unwrap();
        assert_eq!(page.len(), TAIL_EVENT_LIMIT);
        assert_eq!(page[0].seq, 2);
        assert!(more);
        let (page, more) = read_event_tail(file.path(), Some(2), 20, budget).unwrap();
        assert_eq!(page[0].seq, 1);
        assert!(!more);
    }

    fn tail_ignores_invalid_lines_and_handles_empty_or_missing_logs() {
        use std::io::Write;
        let mut file = tail_log(&[prompt(1)]);
        writeln!(file, "not an event").unwrap();
        writeln!(file, "{{\"partial\":").unwrap();
        let (page, more) = read_event_tail(file.path(), None, 1, 1024).unwrap();
        assert_eq!(page[0].seq, 1);
        assert!(!more);
        let empty = tempfile::NamedTempFile::new().unwrap();
        let (page, more) = read_event_tail(empty.path(), None, 20, 1024).unwrap();
        assert!(page.is_empty() && !more);
        let missing = empty.path().to_owned();
        drop(empty);
        let (page, more) = read_event_tail(&missing, None, 20, 1024).unwrap();
        assert!(page.is_empty() && !more);
    }

    fn tail_rebounds_events_appended_by_permission_reconciliation() {
        let mut events = vec![prompt(1), output(2, "result".into())];
        let budget = serde_json::to_vec(&events[0]).unwrap().len() + 1 + serde_json::to_vec(&events[1]).unwrap().len();
        events.push(event(3, Payload::PermissionDecided { request_id: "request".into(), tool_use_id: Some("tool".into()), allowed: false, label: "Lapsed".into(), automatic: true }));
        let (page, more) = select_event_tail(events.into_iter().rev().map(Ok), None, usize::MAX, budget).unwrap();
        assert!(more);
        assert_eq!(page.last().unwrap().seq, 3);
        // All returned sequences still form a suffix, so the next cursor cannot
        // jump over an event displaced by the appended decision.
        assert_eq!(page.iter().map(|event| event.seq).collect::<Vec<_>>(), (page[0].seq..=3).collect::<Vec<_>>());
        assert!(serde_json::to_vec(&page).unwrap().len() <= budget + 2);
    }

    #[tokio::test]
    async fn large_history_pages_fit_the_encrypted_websocket_and_preserve_every_cursor() {
        use crate::relay_e2ee::{begin_e2ee_session, E2eeClientHandshake, HostKeypair, PayloadKind};
        use super::super::{pairing_websocket_config, send_encrypted_text};
        use futures_util::StreamExt;
        use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

        // A single turn, larger than both the plaintext and the 10 MiB wire
        // limits. Turn limits alone cannot bound it.
        let events: Vec<_> = std::iter::once(prompt(1))
            .chain((2..=16).map(|seq| output(seq, "x".repeat(1024 * 1024))))
            .collect();
        let file = tail_log(&events);
        let id = "\"\n🦝".repeat(20);
        let budget = tail_event_byte_limit(&id, TAIL_RESPONSE_BYTES_LIMIT).unwrap();
        let key = HostKeypair::from_secret([7; 32]);
        let handshake = E2eeClientHandshake::new(&key.public_key_b64(), "direct", None).unwrap();
        let (ready, mut host) = begin_e2ee_session(&key, handshake.hello().clone(), "direct", None).unwrap();
        let mut phone = handshake.accept_ready(&serde_json::to_string(&ready).unwrap()).unwrap();
        let (host_io, phone_io) = tokio::io::duplex(64 * 1024);
        let mut host_socket = WebSocketStream::from_raw_socket(host_io, Role::Server, Some(pairing_websocket_config())).await;
        let mut phone_socket = WebSocketStream::from_raw_socket(phone_io, Role::Client, Some(pairing_websocket_config())).await;
        let mut before = None;
        let mut seen = Vec::new();
        let mut pages = 0;
        loop {
            let (page, more) = read_event_tail(file.path(), before, 20, budget).unwrap();
            assert!(!page.is_empty());
            assert!(page.windows(2).all(|pair| pair[0].seq < pair[1].seq));
            assert!(page.iter().all(|event| before.is_none_or(|cursor| event.seq < cursor)));
            before = Some(page[0].seq);
            seen.extend(page.iter().rev().map(|event| event.seq));
            let response = success_response(&id, json!({ "events": page, "hasMore": more })).to_string();
            assert!(response.len() <= TAIL_RESPONSE_BYTES_LIMIT);
            let (sent, received) = tokio::join!(send_encrypted_text(&mut host_socket, &mut host, &response), phone_socket.next());
            sent.unwrap();
            let text = received.unwrap().unwrap().into_text().unwrap();
            assert!(text.len() < super::super::PAIRING_MESSAGE_BYTES_LIMIT);
            let frame = general_purpose::STANDARD.decode(text.as_bytes()).unwrap();
            assert_eq!(phone.open(&frame, PayloadKind::Text).unwrap(), response.as_bytes());
            pages += 1;
            if !more { break; }
        }
        assert!(pages > 1);
        assert_eq!(seen, (1..=16).rev().collect::<Vec<_>>());
        // The same encrypted connection remains usable after all the pages.
        let response = success_response("status", json!({ "ready": true })).to_string();
        let (sent, received) = tokio::join!(send_encrypted_text(&mut host_socket, &mut host, &response), phone_socket.next());
        sent.unwrap();
        let text = received.unwrap().unwrap().into_text().unwrap();
        assert_eq!(phone.open(&general_purpose::STANDARD.decode(text.as_bytes()).unwrap(), PayloadKind::Text).unwrap(), response.as_bytes());
    }

    #[tokio::test]
    async fn over_relay_no_frame_exceeds_the_cell_and_an_oversized_reply_fails_alone() {
        use crate::relay_e2ee::{begin_e2ee_session, E2eeClientHandshake, HostKeypair, PayloadKind};
        use super::super::{pairing_websocket_config, send_message, wire::{Reassembly, RELAY_MESSAGE_BYTES_LIMIT}};
        use futures_util::StreamExt;
        use tokio_tungstenite::{tungstenite::{protocol::Role, Message}, WebSocketStream};

        let key = HostKeypair::from_secret([7; 32]);
        let handshake = E2eeClientHandshake::new(&key.public_key_b64(), "direct", None).unwrap();
        let (ready, mut host) = begin_e2ee_session(&key, handshake.hello().clone(), "direct", None).unwrap();
        let mut phone = handshake.accept_ready(&serde_json::to_string(&ready).unwrap()).unwrap();
        let (host_io, phone_io) = tokio::io::duplex(64 * 1024);
        let mut host_socket = WebSocketStream::from_raw_socket(host_io, Role::Server, Some(pairing_websocket_config())).await;
        let mut phone_socket = WebSocketStream::from_raw_socket(phone_io, Role::Client, Some(pairing_websocket_config())).await;
        let wire = Wire::new(Transport::Relay);
        let reply = success_response("request-1", json!({ "events": [], "blob": "🦝 \"x\"\n".repeat(400_000) }));
        let notification = json!({ "method": "session.event", "params": { "blob": "y".repeat(2 * 1024 * 1024) } });
        let small = success_response("request-2", json!({ "ready": true }));

        // A phone that does not reassemble fragments: the reply becomes that
        // request's error, the notification is not sent, and the next message
        // opens in counter order.
        for message in [&reply, &notification, &small] {
            send_message(&mut host_socket, &mut host, message, &wire).await.unwrap();
        }
        let mut texts = Vec::new();
        for _ in 0..2 {
            let text = phone_socket.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(text.len() <= RELAY_MESSAGE_BYTES_LIMIT);
            let opened = phone.open(&general_purpose::STANDARD.decode(text.as_bytes()).unwrap(), PayloadKind::Text).unwrap();
            texts.push(serde_json::from_slice::<Value>(&opened).unwrap());
        }
        assert_eq!(texts[0]["id"], "request-1");
        assert_eq!(texts[0]["error"]["code"], "message_too_large");
        assert_eq!(texts[1], small);

        // Once it does, the same reply crosses whole, in binary fragments.
        assert!(wire.negotiate(Some(super::super::wire::FRAGMENTS_VERSION.into())));
        let receive = async {
            let mut reassembly = Reassembly::default();
            loop {
                let Message::Binary(frame) = phone_socket.next().await.unwrap().unwrap() else { panic!("expected a fragment") };
                assert!(frame.len() <= RELAY_MESSAGE_BYTES_LIMIT);
                if let Some(message) = reassembly.push(&phone.open(&frame, PayloadKind::Binary).unwrap()).unwrap() {
                    return message;
                }
            }
        };
        let (sent, received) = tokio::join!(send_message(&mut host_socket, &mut host, &reply, &wire), receive);
        sent.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&received).unwrap(), reply);
        let (sent, received) = tokio::join!(send_message(&mut host_socket, &mut host, &small, &wire), phone_socket.next());
        sent.unwrap();
        let text = received.unwrap().unwrap().into_text().unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&phone.open(&general_purpose::STANDARD.decode(text.as_bytes()).unwrap(), PayloadKind::Text).unwrap()).unwrap(), small);
    }

    fn notification_text_is_bounded_and_single_line() {
        let text = format!("first\n{}", "word ".repeat(80));
        let collapsed = collapse_notification_text(&text);
        assert!(!collapsed.contains('\n'));
        assert!(collapsed.chars().count() <= 160);
        assert!(collapsed.ends_with('…'));
    }

    /// #979: the answers are a map of text to text and nothing else, and the
    /// method is offered only where the attached runtime serves it.
    fn question_answers_are_closed_and_offered_only_with_a_runtime_that_takes_them() {
        let parsed: QuestionsRespondParams = serde_json::from_value(json!({
            "sessionId": "session", "tabId": "tab", "requestId": "request",
            "answers": { "Which one?": "A, B", "Why?": "Because, well" },
        })).unwrap();
        assert_eq!((parsed.session_id.as_str(), parsed.tab_id.as_str(), parsed.request_id.as_str()), ("session", "tab", "request"));
        assert_eq!(parsed.answers["Which one?"], "A, B");
        let skipped: QuestionsRespondParams = serde_json::from_value(json!({ "sessionId": "s", "tabId": "t", "requestId": "r", "answers": {} })).unwrap();
        assert!(skipped.answers.is_empty(), "Skip is an empty answer set");
        for refused in [
            json!({ "sessionId": "s", "tabId": "t", "requestId": "r" }),
            json!({ "sessionId": "s", "tabId": "t", "requestId": "r", "answers": { "Which one?": ["A", "B"] } }),
            json!({ "sessionId": "s", "tabId": "t", "requestId": "r", "answers": {}, "optionId": "allow" }),
        ] {
            assert!(serde_json::from_value::<QuestionsRespondParams>(refused.clone()).is_err(), "{refused}");
        }
        assert_eq!(capabilities(&current_runtime())["questions"], 1);
        assert!(capabilities(&runtime_of(Some("0.2.22"), None)).get("questions").is_none(), "an older runtime has no such operation: the phone shows the question read-only");
    }

    fn permission_response_params_are_closed_and_session_scoped() {
        let parsed: PermissionRespondParams = serde_json::from_value(json!({
            "sessionId": "session",
            "tabId": "tab",
            "requestId": "request",
            "optionId": "allow",
        }))
        .unwrap();
        assert_eq!(parsed.session_id, "session");
        assert_eq!(parsed.tab_id, "tab");
        assert_eq!(parsed.request_id, "request");
        assert_eq!(parsed.option_id, "allow");
        assert!(serde_json::from_value::<PermissionRespondParams>(json!({
            "sessionId": "session",
            "tabId": "tab",
            "requestId": "request",
            "optionId": "allow",
            "paneId": "not accepted",
        }))
        .is_err());
    }

    fn explicit_pairing_uses_its_authenticated_device_identity_without_an_account() {
        let author = effective_user_from_mirror(&device(DeviceProvenance::Explicit, None), None).unwrap();
        assert_eq!(author.user_id, "device-1");
        assert_eq!(author.display_name, "Paresh's phone");
    }

    fn account_pairing_still_requires_its_bound_account() {
        assert!(effective_user_from_mirror(&device(DeviceProvenance::Automatic, Some("user-1")), None).is_err());
        assert!(effective_user_from_mirror(&device(DeviceProvenance::Automatic, Some("other-user")), Some(account())).is_err());
    }

    fn session_send_attachments_are_optional_for_old_clients() {
        let old: SessionSendParams = serde_json::from_value(json!({
            "tabId": "tab",
            "text": "hello",
        }))
        .unwrap();
        assert!(old.attachments.is_empty());

        let with_attachment: SessionSendParams = serde_json::from_value(json!({
            "tabId": "tab",
            "text": "hello",
            "attachments": [{
                "mediaType": "image/png",
                "data": general_purpose::STANDARD.encode([1, 2, 3]),
                "name": "proof.png",
            }],
        }))
        .unwrap();
        assert_eq!(with_attachment.attachments.len(), 1);
        assert!(validate_attachment_payloads(&with_attachment.attachments).is_ok());
    }

    /// A runtime of this build, as the desktop reads it when attaching.
    fn current_runtime() -> crate::local_runtime::client::Build {
        runtime_of(Some(env!("CARGO_PKG_VERSION")), Some(crate::local_runtime::mobile::features()))
    }

    fn runtime_of(version: Option<&str>, named: Option<Value>) -> crate::local_runtime::client::Build {
        let version = version.map(|version| semver::Version::parse(version).unwrap());
        let mobile = named.unwrap_or_else(|| crate::local_runtime::mobile::released_features(version.as_ref()));
        crate::local_runtime::client::Build { version, mobile: mobile.as_object().unwrap().clone(), handover: None }
    }

    /// #730: the phone is told what the runtime its connection reaches can
    /// serve, not what this app could serve through a runtime of its own build.
    fn a_phone_is_offered_only_what_the_attached_runtime_serves() {
        let released = json!({ "transcript": 1, "conditionalLists": 1, "promptImages": 1, "notificationFilters": 1, "pushEncryption": 1, "prefetch": 1, "prefetchOpen": 1, "prefetchTargets": 1, "resumableUploads": 1, "videoThumbnails": 1, "sendIds": 1, "sessionControls": 1, "sessionCreate": 1, "macSettings": 1, "terminal": 1 });
        let mut every = released.clone();
        every["closeTab"] = json!(1);
        every["layeredConfiguration"] = json!(1);
        every["questions"] = json!(1);
        every["pin"] = json!(1);
        every["messageQueue"] = json!(1);
        every["sessionLifecycle"] = json!(1);
        every["composerExtras"] = json!(1);
        every["transcriptTools"] = json!(1);
        every["shellTerminals"] = json!(1);
        every["gitNetworkPr"] = json!(1);
        every["diffReview"] = json!(1);
        every["fsWrite"] = json!(1);
        every["issuesPipeline"] = json!(1);
        every["autoPr"] = json!(1);
        every["multiMachineTransfer"] = json!(1);
        every["swarmOrchestration"] = json!(1);
        every["automations"] = json!(1);
        every["artifacts"] = json!(1);
        every["customizations"] = json!(1);
        every["hostAdmin"] = json!(1);
        every["voiceDuplex"] = json!(1);
        every["statsResources"] = json!(1);
        every["previewsSnapshots"] = json!(1);
        assert_eq!(capabilities(&current_runtime()), every);
        assert_eq!(capabilities(&runtime_of(Some("0.2.22"), None)), released, "0.2.22 serves those it brought, without naming them; closing a tab, layered configuration, answering questions and pins came later");
        let app_only = json!({ "transcript": 1, "conditionalLists": 1, "promptImages": 1, "notificationFilters": 1, "pushEncryption": 1, "prefetch": 1, "prefetchOpen": 1, "prefetchTargets": 1, "resumableUploads": 1, "videoThumbnails": 1 });
        assert_eq!(capabilities(&runtime_of(Some("0.2.21"), None)), app_only,
            "no terminal, session controls, new sessions, Mac settings or send ids from a 0.2.21 runtime");
        assert_eq!(capabilities(&runtime_of(None, None)), app_only, "nor from one that would not say its version");
        // A runtime that names features is taken at its word, at the level this app knows.
        let named = capabilities(&runtime_of(Some("9.0.0"), Some(json!({ "terminal": 2, "sendIds": 0, "sessionCreate": "1", "futureThing": 1 }))));
        assert_eq!(named, json!({ "transcript": 1, "conditionalLists": 1, "promptImages": 1, "notificationFilters": 1, "pushEncryption": 1, "prefetch": 1, "prefetchOpen": 1, "prefetchTargets": 1, "resumableUploads": 1, "videoThumbnails": 1, "terminal": 1 }));
    }

    /// #730: an operation the runtime does not know reads as what to do about it.
    fn a_runtime_refusing_an_unknown_operation_says_the_mac_needs_updating() {
        use crate::local_runtime::client::Refused;
        let refused = |message: &str| anyhow::Error::from(Refused { code: "internal".into(), message: message.into() });
        assert_eq!(outdated(refused(crate::local_runtime::mobile::UNSUPPORTED)).to_string(), crate::platform_profile::localize(OUTDATED));
        assert_eq!(outdated(refused(crate::local_runtime::mobile::UNSUPPORTED).context("open the terminal")).to_string(), crate::platform_profile::localize(OUTDATED));
        assert_eq!(outdated(refused("The tab is not running.")).to_string(), "internal: The tab is not running.", "any other refusal is left as it is");
        assert_eq!(outdated(anyhow!("timed out")).to_string(), "timed out");
    }

    fn the_terminal_view_is_offered_with_the_requests_it_needs() {
        // A phone shows its Terminal view only to a Mac that names this.
        assert_eq!(capabilities(&current_runtime())["terminal"], 1);
        let open: TerminalParams = serde_json::from_value(json!({ "worktreeId": "worktree", "tabId": "tab" })).unwrap();
        assert_eq!((open.worktree_id.as_str(), open.tab_id.as_str()), ("worktree", "tab"));
        assert!(serde_json::from_value::<TerminalParams>(json!({ "worktreeId": "worktree", "tabId": "tab", "force": true })).is_err());
    }

    fn session_controls_are_named_and_take_only_their_own_fields() {
        // A phone offers the controls only to a Mac that names them.
        assert_eq!(capabilities(&current_runtime())["sessionControls"], 1);
        let tab: TabControlParams = serde_json::from_value(json!({ "sessionId": "s", "tabId": "t" })).unwrap();
        assert_eq!(tab.into_call(), json!({ "sessionId": "s", "tabId": "t" }));
        assert!(serde_json::from_value::<TabControlParams>(json!({ "sessionId": "s", "tabId": "t", "force": true })).is_err());
        let call = |method, value: Value| serde_json::from_value::<TabSettingParams>(value).unwrap().into_call(method);
        assert_eq!(call("session.setModel", json!({ "sessionId": "s", "tabId": "t", "model": "opus" }))["model"], "opus");
        assert_eq!(call("session.setEffort", json!({ "sessionId": "s", "tabId": "t", "effort": null }))["effort"], Value::Null);
        assert_eq!(call("session.setMode", json!({ "sessionId": "s", "tabId": "t", "mode": "plan" }))["mode"], "plan");
        let handoff: ContinueParams = serde_json::from_value(json!({ "sessionId": "s", "tabId": "t", "prompt": "carry on",
            "tab": { "harness": "codex", "model": "", "permissionMode": "auto" } })).unwrap();
        assert_eq!(serde_json::to_value(&handoff.tab).unwrap(), json!({ "harness": "codex", "model": "", "effort": null, "permissionMode": "auto" }));
        assert!(serde_json::from_value::<ContinueParams>(json!({ "sessionId": "s", "tabId": "t", "prompt": "p",
            "tab": { "harness": "codex", "transport": "experimentalCodexStdio" } })).is_err(), "a phone cannot choose a transport");
    }

    fn sends_and_notes_take_a_message_id_only_this_mac_reports_it_understands() {
        // A phone sends the id only after `sync.capabilities` names it (#675).
        assert_eq!(capabilities(&current_runtime())["sendIds"], 1);
        let id = "0b8f6a52-0c1f-4c35-9d0e-1d5d5a7d1c11";
        let send: SessionSendParams = serde_json::from_value(json!({ "tabId": "tab", "text": "hello", "clientMessageId": id })).unwrap();
        assert_eq!(send.client_message_id.as_deref(), Some(id));
        let post: ChatPostParams = serde_json::from_value(json!({ "worktreeId": "worktree", "body": "hello", "clientMessageId": id })).unwrap();
        assert_eq!(post.client_message_id.as_deref(), Some(id));
        // Older phones send neither; other unknown fields are still refused.
        let old: ChatPostParams = serde_json::from_value(json!({ "worktreeId": "worktree", "body": "hello" })).unwrap();
        assert_eq!(old.client_message_id, None);
        assert!(serde_json::from_value::<SessionSendParams>(json!({ "tabId": "tab", "text": "hello", "messageId": id })).is_err());

        assert_eq!(checked_message_id(Some(id.into())).unwrap().as_deref(), Some(id));
        assert_eq!(checked_message_id(None).unwrap(), None);
        for bad in ["short", &"x".repeat(129), "has space in it", "../../etc/passwd"] {
            assert!(checked_message_id(Some(bad.into())).is_err(), "{bad}");
        }
    }

    fn a_send_digest_matches_a_repeat_and_changes_with_any_edit() {
        let attachment = |name: &str, data: &[u8]| RemoteAttachmentInput {
            media_type: "image/png".into(),
            data: general_purpose::STANDARD.encode(data),
            name: Some(name.into()),
        };
        let first = send_digest("Run the tests", &[attachment("a.png", &[1])], &[]);
        // The agent gets trimmed text: surrounding space is the same message.
        assert_eq!(first, send_digest("  Run the tests\n", &[attachment("a.png", &[1])], &[]));
        for edited in [
            send_digest("Run the tests again", &[attachment("a.png", &[1])], &[]),
            send_digest("Run the tests", &[], &[]),
            send_digest("Run the tests", &[attachment("a.png", &[2])], &[]),
            send_digest("Run the tests", &[attachment("b.png", &[1])], &[]),
            send_digest("Run the tests", &[attachment("a.png", &[1]), attachment("a.png", &[1])], &[]),
        ] {
            assert_ne!(first, edited);
        }
    }

    /// What the runtime was asked to send: tab, text, attachment count and id.
    type OwnerCalls = std::cell::RefCell<Vec<(String, String, usize, Option<String>)>>;

    /// A phone send through `send_once`, against a runtime answering
    /// `answer` as its JSON would read. Records what the runtime was asked.
    fn sends(ids: &SendIds, calls: &OwnerCalls, text: &str, id: Option<&str>, answer: Value) -> Result<Value> {
        let params: SessionSendParams = serde_json::from_value(json!({
            "tabId": "tab", "text": text, "clientMessageId": id,
            "attachments": [{ "mediaType": "image/png", "data": general_purpose::STANDARD.encode([1]), "name": "a.png" }],
        })).unwrap();
        send_once(ids, params, |tab_id, text, attachments, _uploaded, message| {
            calls.borrow_mut().push((tab_id.into(), text.into(), attachments.len(), message.map(str::to_owned)));
            Ok(serde_json::from_value(answer)?)
        })
    }

    fn a_phone_starting_a_session_again_after_a_lost_reply_gets_the_first_one() {
        let dir = tempfile::tempdir().unwrap();
        let ids = SendIds::at(dir.path().join("sends.json"));
        let made = std::cell::Cell::new(0);
        let create = || { made.set(made.get() + 1); Ok(json!({ "sessionId": format!("session-{}", made.get()), "tabId": "tab" })) };
        let first = create_once(&ids, Some("draft-0001"), "request".into(), create).unwrap();
        assert_eq!(create_once(&ids, Some("draft-0001"), "request".into(), create).unwrap(), first);
        assert_eq!(made.get(), 1);
        // The id with another request is refused, and makes nothing.
        assert_eq!(create_once(&ids, Some("draft-0001"), "another request".into(), create).unwrap_err().to_string(), crate::platform_profile::localize(ID_REUSED));
        assert_eq!(made.get(), 1);
        // A create that failed made nothing to answer with: the next try makes one.
        assert!(create_once(&ids, Some("draft-0002"), "request".into(), || bail!("Codex is not installed on this Mac.")).is_err());
        assert_eq!(create_once(&ids, Some("draft-0002"), "request".into(), create).unwrap()["sessionId"], "session-2");
        // An id never names a tab's send: the same draft id's message to the new tab is its own.
        assert!(ids.once(SendKey { tab_id: "tab".into(), client_message_id: "draft-0001".into() }, "message".into(), || Ok(Reply::Settled(json!({"status":"sent"})))).is_ok());
        // Without an id every request makes a session.
        create_once(&ids, None, "request".into(), create).unwrap();
        create_once(&ids, None, "request".into(), create).unwrap();
        assert_eq!(made.get(), 4);
    }

    fn a_phone_names_projects_by_id_and_never_sends_a_path() {
        let named = capabilities(&current_runtime());
        assert_eq!((named["sessionCreate"].clone(), named["macSettings"].clone()), (json!(1), json!(1)));
        let create: SessionCreateParams = serde_json::from_value(json!({ "projectId": "abc", "useWorktree": true, "agent": "codex", "model": "gpt-5", "effort": "high", "mode": "auto", "title": "Fix it", "text": "Fix the login", "clientMessageId": "0b8f6a52-0c1f-4c35-9d0e-1d5d5a7d1c11" })).unwrap();
        assert_eq!((create.project_id.as_deref(), create.use_worktree, create.agent.as_str()), (Some("abc"), true, "codex"));
        for path in [json!({ "projectPath": "/Users/me/repo" }), json!({ "cwd": "/tmp" }), json!({ "worktreePath": "/tmp/wt" })] {
            let mut params = json!({ "quick": true, "agent": "codex", "text": "hi" });
            params.as_object_mut().unwrap().extend(path.as_object().unwrap().clone());
            assert!(serde_json::from_value::<SessionCreateParams>(params).is_err(), "a phone cannot name a folder");
        }
        // PRO-629: Git targets and initial images are accepted in `sessions.create`.
        let with_git: SessionCreateParams = serde_json::from_value(json!({
            "projectId": "abc", "useWorktree": true, "agent": "claude", "text": "Review PR",
            "baseRef": "main", "images": [{ "mediaType": "image/png", "data": general_purpose::STANDARD.encode([1, 2, 3]), "name": "shot.png" }]
        })).unwrap();
        assert_eq!(with_git.base_ref.as_deref(), Some("main"));
        assert_eq!(with_git.images.len(), 1);
        assert!(serde_json::from_value::<MacSettingsPatch>(json!({ "nativeCodex": true, "linearApiKey": "lin_secret" })).is_err());

        let _home = store::temp_home();
        let root = store::root().unwrap();
        for name in ["repo", "old"] { std::fs::create_dir_all(root.join(name)).unwrap(); }
        let repo = store::projects::add(root.join("repo").to_str().unwrap()).unwrap();
        let old = store::projects::add(root.join("old").to_str().unwrap()).unwrap();
        store::projects::update(&old.path, store::projects::ProjectPatch { archived: Some(true), ..Default::default() }).unwrap();
        store::projects::update(&repo.path, store::projects::ProjectPatch { repository_settings: Some(store::projects::RepositorySettings { files_to_copy: vec![".env*".into()], ..Default::default() }), ..Default::default() }).unwrap();
        let projects = phone_projects().unwrap();
        assert_eq!(projects, vec![json!({ "id": store::projects::public_id(&repo.path), "name": "repo", "git": false, "repositorySettings": {"filesToCopy": [".env*"]}, "lastUsed": false })]);
        assert!(!serde_json::to_string(&projects).unwrap().contains(&root.to_string_lossy().into_owned()));
        assert_eq!(store::projects::by_public_id(projects[0]["id"].as_str().unwrap()).unwrap().path, repo.path);

        // PRO-185: chosen project icon and colour reach the phone without exposing local paths.
        store::projects::update(&repo.path, store::projects::ProjectPatch {
            icon: Some(Some(store::projects::ProjectIcon::Emoji { value: "🚀".into() })),
            color: Some(Some("blue".into())),
            ..Default::default()
        }).unwrap();
        let with_icon = phone_projects().unwrap();
        assert_eq!(with_icon[0]["icon"], json!({"kind": "emoji", "value": "🚀"}));
        assert_eq!(with_icon[0]["color"], json!("blue"));
        assert!(!serde_json::to_string(&with_icon).unwrap().contains(&root.to_string_lossy().into_owned()));

        let logo_file = root.join("tiny.png");
        std::fs::write(&logo_file, [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).unwrap();
        store::projects::update(&repo.path, store::projects::ProjectPatch {
            logo: Some(Some(logo_file.to_string_lossy().into_owned())),
            ..Default::default()
        }).unwrap();
        let with_logo = phone_projects().unwrap();
        assert!(with_logo[0]["logoDataUrl"].as_str().unwrap().starts_with("data:image/png;base64,"));
        assert!(!serde_json::to_string(&with_logo).unwrap().contains(&root.to_string_lossy().into_owned()));
    }

    fn a_send_the_agent_has_is_answered_again_without_sending() {
        let dir = tempfile::tempdir().unwrap();
        let ids = SendIds::at(dir.path().join("sends.json"));
        let calls = std::cell::RefCell::new(Vec::new());
        let sent = json!({ "status": "sent", "queued": false });
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": false, "events": [] })).unwrap(), sent);
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": false, "events": [] })).unwrap(), sent);
        assert_eq!(*calls.borrow(), vec![("tab".into(), "Ship it".into(), 1, Some("draft-0001".into()))]);
        // The same id with another message is refused before the runtime sees it.
        assert_eq!(sends(&ids, &calls, "Ship it now", Some("draft-0001"), json!({ "queued": false, "events": [] })).unwrap_err().to_string(), crate::platform_profile::localize(ID_REUSED));
        // Without an id (an older phone) every send goes through.
        sends(&ids, &calls, "Ship it", None, json!({ "queued": false, "events": [] })).unwrap();
        sends(&ids, &calls, "Ship it", None, json!({ "queued": false, "events": [] })).unwrap();
        assert_eq!(calls.borrow()[1..], [("tab".into(), "Ship it".into(), 1, None), ("tab".into(), "Ship it".into(), 1, None)]);
    }

    fn a_queued_send_goes_to_the_runtime_on_every_repeat_until_it_is_delivered() {
        let dir = tempfile::tempdir().unwrap();
        let ids = SendIds::at(dir.path().join("sends.json"));
        let calls = std::cell::RefCell::new(Vec::new());
        let queued = json!({ "status": "sent", "queued": true });
        // The agent's turn is open, and the reply saying so is lost.
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": true, "events": [] })).unwrap(), queued);
        // Not answered from here: the runtime is asked, with the id, and finds
        // the copy queued under the dropped connection.
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": true, "events": [], "repeat": "requeued" })).unwrap(), queued);
        // An older runtime knows no ids, and queues it again: as on a Mac
        // before #675, never lost.
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": true, "events": [] })).unwrap(), queued);
        // Being typed to the agent right now: not known yet, so not sent.
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": true, "events": [], "repeat": "delivering" })).unwrap_err().to_string(), crate::platform_profile::localize(STILL_SENDING));
        // Delivered: that settles it, and later repeats are answered here.
        let sent = json!({ "status": "sent", "queued": false });
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": false, "events": [], "repeat": "delivered" })).unwrap(), sent);
        assert_eq!(sends(&ids, &calls, "Ship it", Some("draft-0001"), json!({ "queued": false, "events": [] })).unwrap(), sent);
        assert_eq!(calls.borrow().len(), 5);
        assert!(calls.borrow().iter().all(|call| *call == ("tab".into(), "Ship it".into(), 1, Some("draft-0001".into()))));
    }

    fn a_note_posted_again_adds_nothing_and_returns_the_first() {
        let _home = store::temp_home();
        let lock = Mutex::new(());
        let note = |id: &str, body: &str, client: Option<&str>| ChatNote {
            id: id.into(),
            body: body.into(),
            created_at: 1,
            author: NoteAuthor { user_id: "user-1".into(), display_name: "Paresh".into() },
            promoted_to: Vec::new(),
            client_message_id: client.map(str::to_owned),
        };
        let saved = || load_notes().unwrap().sessions.remove("worktree").unwrap_or_default().into_iter().map(|note| note.id).collect::<Vec<_>>();

        let (first, added) = add_note(&lock, "worktree", note("note-1", "Deploying at 5", Some("draft-1"))).unwrap();
        assert!(added);
        let (again, added) = add_note(&lock, "worktree", note("note-2", "Deploying at 5", Some("draft-1"))).unwrap();
        assert!(!added);
        assert_eq!(again.id, first.id);
        assert_eq!(saved(), vec!["note-1"]);

        // Another draft, a phone that sends no id, or another worktree: added.
        assert!(add_note(&lock, "worktree", note("note-3", "Deploying at 5", Some("draft-2"))).unwrap().1);
        assert!(add_note(&lock, "worktree", note("note-4", "Deploying at 5", None)).unwrap().1);
        assert!(add_note(&lock, "worktree", note("note-5", "Deploying at 5", None)).unwrap().1);
        assert!(add_note(&lock, "elsewhere", note("note-6", "Deploying at 5", Some("draft-1"))).unwrap().1);
        // The id with other text: refused, and nothing written.
        assert_eq!(add_note(&lock, "worktree", note("note-7", "Deploying at 6", Some("draft-1"))).unwrap_err().to_string(), crate::platform_profile::localize(ID_REUSED));
        assert_eq!(saved(), vec!["note-1", "note-3", "note-4", "note-5"]);
    }

    fn a_note_posted_again_is_found_with_its_promotions_and_not_added_twice() {
        let note = |id: &str, body: &str, client: Option<&str>| ChatNote {
            id: id.into(),
            body: body.into(),
            created_at: 1,
            author: NoteAuthor { user_id: "user-1".into(), display_name: "Paresh".into() },
            promoted_to: Vec::new(),
            client_message_id: client.map(str::to_owned),
        };
        let mut first = note("note-1", "Deploying at 5", Some("draft-1"));
        first.promoted_to.push(NotePromotion { tab_id: "claude".into(), seq: 4 });
        let notes = vec![note("note-0", "Deploying at 5", None), first];

        let repeat = note("note-2", "Deploying at 5", Some("draft-1"));
        let found = posted_before(&notes, &repeat).unwrap().expect("the note posted first");
        assert_eq!(found.id, "note-1");
        assert_eq!(found.promoted_to, vec![NotePromotion { tab_id: "claude".into(), seq: 4 }]);

        // A new draft, or a phone that sends no id, adds a note as before.
        assert!(posted_before(&notes, &note("note-3", "Deploying at 5", Some("draft-2"))).unwrap().is_none());
        assert!(posted_before(&notes, &note("note-4", "Deploying at 5", None)).unwrap().is_none());
        // The same id with other text is refused, not answered with this note.
        let error = posted_before(&notes, &note("note-5", "Deploying at 6", Some("draft-1"))).unwrap_err();
        assert_eq!(error.to_string(), crate::platform_profile::localize(ID_REUSED));

        // Older phones list notes too; one posted without an id carries no new key.
        assert_eq!(serde_json::to_value(&notes[0]).unwrap().get("clientMessageId"), None);
        assert_eq!(serde_json::to_value(&notes[1]).unwrap()["clientMessageId"], "draft-1");
    }

    fn notes_saved_before_promotions_were_recorded_still_load_and_list_unchanged() {
        let saved: NotesFile = serde_json::from_value(json!({ "sessions": { "worktree": [{
            "id": "note-1",
            "body": "hello",
            "createdAt": 1,
            "author": { "userId": "user-1", "displayName": "Paresh" },
        }] } }))
        .unwrap();
        let note = &saved.sessions["worktree"][0];
        assert!(note.promoted_to.is_empty());
        // Old phones read `chat.list` too; a note never sent carries no new key.
        assert_eq!(serde_json::to_value(note).unwrap().get("promotedTo"), None);
    }

    fn promoting_notes_records_one_promotion_per_tab() {
        let note = |id: &str| ChatNote {
            id: id.into(),
            body: format!("{id} body"),
            created_at: 1,
            author: NoteAuthor { user_id: "user-1".into(), display_name: "Paresh".into() },
            promoted_to: Vec::new(),
            client_message_id: None,
        };
        let mut notes = vec![note("a"), note("b"), note("c")];
        let (a, c, gone) = ("a".to_string(), "c".to_string(), "gone".to_string());
        let promotion = |tab_id: &str, seq| NotePromotion { tab_id: tab_id.into(), seq };

        assert!(mark_promoted(&mut notes, &HashSet::from([&a, &c]), &promotion("claude", 4)));
        assert!(mark_promoted(&mut notes, &HashSet::from([&a]), &promotion("codex", 9)));
        assert!(mark_promoted(&mut notes, &HashSet::from([&a]), &promotion("claude", 12)));
        assert_eq!(notes[0].promoted_to, vec![promotion("codex", 9), promotion("claude", 12)]);
        assert!(notes[1].promoted_to.is_empty());
        assert_eq!(notes[2].promoted_to, vec![promotion("claude", 4)]);
        assert_eq!(
            serde_json::to_value(&notes[2]).unwrap()["promotedTo"],
            json!([{ "tabId": "claude", "seq": 4 }]),
        );

        // A note trimmed away while its message was being sent is skipped.
        assert!(!mark_promoted(&mut notes, &HashSet::from([&gone]), &promotion("claude", 20)));
    }

    fn remote_attachments_are_type_count_and_size_bounded() {
        let attachment = |media_type: &str, data: String| RemoteAttachmentInput {
            media_type: media_type.into(),
            data,
            name: Some("image.png".into()),
        };
        assert!(validate_attachment_payloads(&[attachment("application/pdf", general_purpose::STANDARD.encode([1]))]).is_ok());
        assert!(validate_attachment_payloads(&[attachment("", general_purpose::STANDARD.encode([1]))]).is_err());
        let too_many = (0..=ATTACHMENT_COUNT_LIMIT)
            .map(|_| attachment("image/png", general_purpose::STANDARD.encode([1])))
            .collect::<Vec<_>>();
        assert!(validate_attachment_payloads(&too_many).is_err());
        assert!(validate_attachment_payloads(&[attachment(
            "image/png",
            general_purpose::STANDARD.encode(vec![0; ATTACHMENT_BYTES_LIMIT + 1]),
        )])
        .is_err());
        assert_eq!(safe_attachment_name(Some("../../design brief.pdf")), "design_brief.pdf");
    }

    // ---- notification kinds and filters (#990) ----------------------------------

    fn titled() -> Option<String> { Some("Fix login".into()) }
    fn named_session() -> Option<(String, String)> { Some(("Fix login".into(), "/repo".into())) }

    fn notice(runtime: &MobileRuntime, payload: Payload) -> Option<MobileNotification> {
        runtime.agent_notification(&event(1, payload), named_session)
    }

    fn ended(status: TurnStatus, final_text: Option<&str>, auth_failed: bool) -> Payload {
        Payload::TurnCompleted { status, final_text: final_text.map(str::to_string), usage: None, duration_ms: None, head: None, auth_failed, detail: None }
    }

    fn asked(request_id: &str, questions: Vec<crate::events::Question>) -> Payload {
        Payload::QuestionsAsked { request_id: request_id.into(), tool_use_id: "tool".into(), questions }
    }

    fn question(text: &str, options: &[&str], multi_select: bool) -> crate::events::Question {
        crate::events::Question {
            question: text.into(), header: None, multi_select, free_text: false, secret: false,
            options: options.iter().map(|label| crate::events::QuestionOption { label: label.to_string(), description: None }).collect(),
        }
    }

    fn permission(request_id: &str, title: Option<&str>) -> Payload {
        Payload::PermissionRequested {
            request_id: request_id.into(), tool_use_id: "tool".into(), tool_name: "Bash".into(), input: json!({"command": "ls"}),
            cwd: None, title: title.map(str::to_string), description: None, reason: None, agent_id: None, agent_type: None,
            options: vec![
                crate::events::PermissionOption { id: "allow".into(), label: "Allow".into(), kind: crate::events::PermissionOptionKind::AllowOnce },
                crate::events::PermissionOption { id: "deny".into(), label: "Deny".into(), kind: crate::events::PermissionOptionKind::Deny },
            ],
        }
    }

    fn limited(status: &str) -> Payload {
        Payload::RateLimited { status: Some(status.into()), resets_at: None, window: None, message: None }
    }

    /// A turn that lost its connection, told to a host whose tab is left as `tab` says a moment later.
    fn lost(tab: impl Fn(&mut crate::store::index::TabEntry)) -> (Arc<PhoneHost>, crate::store::TempHome) {
        let home = crate::store::temp_home();
        let cwd = crate::store::root().unwrap();
        index::save(&[session_entry("session", "tab", &cwd, None, None)]).unwrap();
        let host = Arc::new(PhoneHost::new(|| 0));
        let ended = Payload::TurnCompleted { status: TurnStatus::Error, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: Some("API Error: Connection error.".into()) };
        MobileRuntime::capture_agent_event(&host, &serde_json::to_string(&event(1, ended)).unwrap());
        assert!(sent(&host).is_empty(), "held until it is known whether it goes on");
        leave(tab);
        (host, home)
    }

    fn leave(tab: impl Fn(&mut crate::store::index::TabEntry)) {
        index::update_tab("session", "tab", |entry| { tab(entry); Ok(()) }).unwrap();
    }

    fn sent(host: &PhoneHost) -> Vec<NoticeKind> { host.mobile.notifications.lock().unwrap().iter().map(|notification| notification.kind).collect() }

    fn becomes(host: &PhoneHost, expected: &[NoticeKind], why: &str) {
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while sent(host) != expected && std::time::Instant::now() < until { std::thread::sleep(Duration::from_millis(20)); }
        assert_eq!(sent(host), expected, "{why}");
    }

    fn goes_on(tab: &mut crate::store::index::TabEntry) {
        tab.status = crate::store::index::TabStatus::Waiting;
        tab.set_goes_on_at(Some(Utc::now().timestamp_millis() + 60_000));
    }

    #[test]
    fn a_phone_is_not_called_for_a_chat_that_goes_on_by_itself() {
        use crate::store::index::TabStatus;
        let (host, _home) = lost(goes_on);
        std::thread::sleep(UNTIL_KNOWN * 3);
        assert!(sent(&host).is_empty(), "it goes on");
        leave(|tab| { tab.status = TabStatus::InProgress; tab.set_goes_on_at(None); });
        std::thread::sleep(LOOK_AGAIN * 6);
        assert!(sent(&host).is_empty(), "it went on");
        assert!(host.mobile.held.lock().unwrap().is_empty());
    }

    #[test]
    fn a_phone_is_called_when_nothing_goes_on_or_nobody_can_say() {
        use crate::store::index::TabStatus;
        let (host, _home) = lost(|tab| tab.status = TabStatus::Waiting);
        becomes(&host, &[NoticeKind::Failed], "nothing goes on");
        drop(_home);
        let (host, _home) = lost(goes_on);
        std::thread::sleep(UNTIL_KNOWN * 2);
        leave(|tab| tab.set_goes_on_at(None));
        becomes(&host, &[NoticeKind::Failed], "it gave up, or was told not to go on");
        drop(_home);
        let (host, _home) = lost(|tab| { goes_on(tab); tab.set_goes_on_at(Some(1)); });
        becomes(&host, &[NoticeKind::Failed], "its time has long passed");
        drop(_home);
        let (host, _home) = lost(|_| {});
        index::save(&[]).unwrap();
        becomes(&host, &[NoticeKind::Failed], "the tab is not there to be asked");
    }

    #[test]
    fn what_is_held_is_sent_when_the_host_ends_and_a_phone_that_saw_later_ones_gets_it() {
        let (host, _home) = lost(goes_on);
        MobileRuntime::capture_agent_event(&host, &serde_json::to_string(&event(2, asked("q", vec![question("Which?", &["A"], false)]))).unwrap());
        assert_eq!(sent(&host), [NoticeKind::Question], "a question is never held");
        let seen = host.mobile.notifications.lock().unwrap().back().unwrap().seq;
        host.mobile.release(&host, None);
        assert_eq!(sent(&host), [NoticeKind::Question, NoticeKind::Failed]);
        let missed = host.mobile.missed_notifications(Some(host.mobile.notification_epoch.as_str()), seen, None);
        assert_eq!(missed.iter().map(|notification| notification.kind).collect::<Vec<_>>(), [NoticeKind::Failed]);
        std::thread::sleep(UNTIL_KNOWN * 2);
        assert_eq!(sent(&host).len(), 2, "once");
    }

    #[test]
    fn a_turn_that_failed_otherwise_is_told_at_once() {
        let _home = crate::store::temp_home();
        let host = Arc::new(PhoneHost::new(|| 0));
        MobileRuntime::capture_agent_event(&host, &serde_json::to_string(&event(1, ended(TurnStatus::Error, Some("boom"), false))).unwrap());
        assert_eq!(sent(&host), [NoticeKind::Failed]);
    }

    fn goal(status: crate::events::GoalStatus) -> Payload {
        Payload::GoalUpdated { goal: crate::events::Goal { objective: "Ship".into(), status, token_budget: None, tokens_used: 1 } }
    }

    fn each_agent_event_makes_a_notice_of_its_kind_named_by_its_session() {
        let runtime = MobileRuntime::new();
        let finished = notice(&runtime, ended(TurnStatus::Ok, Some("All\n done."), false)).unwrap();
        assert_eq!((finished.kind, finished.title.as_str(), finished.body.as_str()), (NoticeKind::Finished, "Fix login finished", "All done."));
        assert_eq!(finished.session_title.as_deref(), Some("Fix login"));
        assert_eq!((finished.session_id.as_deref(), finished.tab_id.as_deref()), (Some("session"), Some("tab")));

        let failed = notice(&runtime, ended(TurnStatus::Error, Some("boom"), false)).unwrap();
        assert_eq!((failed.kind, failed.title.as_str(), failed.body.as_str()), (NoticeKind::Failed, "Fix login stopped on an error", "boom"));
        let signed_out = notice(&runtime, ended(TurnStatus::Ok, None, true)).unwrap();
        assert_eq!((signed_out.kind, signed_out.body.as_str()), (NoticeKind::Failed, crate::recovery::RecoveryKind::SignedOut.message()));
        let aborted_signed_out = notice(&runtime, ended(TurnStatus::Aborted, None, true)).unwrap();
        assert_eq!(aborted_signed_out.kind, NoticeKind::Failed, "aborted by an error");
        let stopped = notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap();
        assert_eq!((stopped.kind, stopped.body.as_str()), (NoticeKind::Finished, crate::platform_profile::localize("An agent turn finished on your Mac.").as_str()), "stopped by the person: a turn's end, as an old phone was always told");
        // An error mid-turn is told by the turn it ends, which an abort is down to.
        assert!(notice(&runtime, Payload::Error { message: "Connection write failed: broken pipe".into(), fatal: false, detail: None }).is_none());
        let errored = notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap();
        assert_eq!((errored.kind, errored.body.as_str()), (NoticeKind::Failed, crate::recovery::RecoveryKind::Disconnected.message()), "aborted by an error, not by the person: told in the error's allowlisted words");
        assert_eq!(notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap().kind, NoticeKind::Finished, "the error was that turn's, not the next one's");
        // A non-fatal error the agent went on past: a person's stop later is still theirs.
        assert!(notice(&runtime, Payload::Error { message: "Connection write failed: broken pipe".into(), fatal: false, detail: None }).is_none());
        assert!(notice(&runtime, Payload::ModelRequestStarted).is_none());
        assert_eq!(notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap().kind, NoticeKind::Finished, "stopped by the person after the agent carried on");
        // A fatal one stays the turn's, whatever follows it.
        assert!(notice(&runtime, Payload::Error { message: "Connection write failed: broken pipe".into(), fatal: true, detail: None }).is_none());
        assert!(notice(&runtime, Payload::ModelRequestStarted).is_none());
        assert_eq!(notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap().kind, NoticeKind::Failed, "a fatal error ended it");
        assert!(notice(&runtime, Payload::ApiRetry { attempt: 3, max_retries: 3, reason: Some("overloaded".into()) }).is_none());
        assert_eq!(notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap().kind, NoticeKind::Failed, "retries ran out");
        assert!(notice(&runtime, Payload::ApiRetry { attempt: 1, max_retries: 3, reason: None }).is_none());
        assert_eq!(notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap().kind, NoticeKind::Finished, "a retry that may still succeed is no failure");

        let answerable = notice(&runtime, asked("q1", vec![question("Which database?", &["Postgres", "SQLite"], false)])).unwrap();
        assert_eq!((answerable.kind, answerable.title.as_str(), answerable.body.as_str()), (NoticeKind::Question, "Fix login needs your answer", "Which database?"));
        assert_eq!(serde_json::to_value(&answerable).unwrap()["question"], json!({"requestId": "q1", "options": [{"label": "Postgres"}, {"label": "SQLite"}]}));
        assert!(notice(&runtime, asked("q1", vec![question("Which database?", &["Postgres"], false)])).is_none(), "the same ask published again is not news");
        for (id, questions) in [
            ("q2", vec![question("Which?", &["A", "B"], true)]),
            ("q3", vec![question("Which?", &[], false)]),
            ("q4", vec![question("One?", &["A"], false), question("Two?", &["B"], false)]),
            ("q5", vec![question("Which  database?", &["A"], false)]),
        ] {
            let unanswerable = notice(&runtime, asked(id, questions)).unwrap();
            assert_eq!(unanswerable.kind, NoticeKind::Question);
            assert!(unanswerable.question.is_none(), "{id}: not answerable from the notice alone");
        }

        let approval = notice(&runtime, permission("p1", Some("Run ls"))).unwrap();
        assert_eq!((approval.kind, approval.title.as_str(), approval.body.as_str()), (NoticeKind::Approval, "Fix login needs approval", "Run: ls"), "the command itself, not the request's title");
        assert_eq!(serde_json::to_value(&approval).unwrap()["approval"], json!({"requestId": "p1"}));
        for (id, folder, expected, allowed) in [
            ("own", "/repo/", "Run: ls", true),
            ("other", "/other", "Run in /other: ls", true),
            ("folded", "/two  spaces", "Run in /two spaces: ls", false),
        ] {
            let mut ask = permission(id, None);
            if let Payload::PermissionRequested { cwd, .. } = &mut ask { *cwd = Some(folder.into()); }
            let shown = notice(&runtime, ask).unwrap();
            assert_eq!(shown.body, expected);
            assert_eq!(shown.approval.is_some(), allowed);
        }
        // Allow and Deny only where the notice shows all that is allowed.
        let asking = |id: &str, input: Value, title: Option<&str>, options: Vec<crate::events::PermissionOption>| {
            let Payload::PermissionRequested { tool_use_id, tool_name, cwd, description, reason, .. } = permission(id, None) else { unreachable!() };
            Payload::PermissionRequested { request_id: id.into(), tool_use_id, tool_name, input, cwd, title: title.map(str::to_string), description, reason, agent_id: None, agent_type: None, options }
        };
        let Payload::PermissionRequested { options: allow_deny, .. } = permission("p0", None) else { unreachable!() };
        let tool_folder = notice(&runtime, asking("tool", json!({"command":"ls", "workdir":"/elsewhere"}), None, allow_deny.clone())).unwrap();
        assert_eq!(tool_folder.body, "Run in /elsewhere: ls");
        let conflict = notice(&runtime, asking("conflict", json!({"command":"ls", "cwd":"/repo", "workdir":"/elsewhere"}), None, allow_deny.clone())).unwrap();
        assert!(conflict.approval.is_none());
        let long = "x".repeat(200);
        let cut_short = notice(&runtime, asking("p2", json!({"command": long}), None, allow_deny.clone())).unwrap();
        assert!(cut_short.body.ends_with('…') && cut_short.approval.is_none(), "a command cut short is answered in the session");
        let folded = notice(&runtime, asking("p3", json!({"command": "cd /tmp\nrm -rf build"}), None, allow_deny.clone())).unwrap();
        assert_eq!((folded.body.as_str(), folded.approval.is_none()), ("Run: cd /tmp rm -rf build", true), "a command folded onto one line is not what runs");
        let no_command = notice(&runtime, asking("p4", json!({"file_path": "/src/main.rs"}), Some("Edit main.rs"), allow_deny.clone())).unwrap();
        assert_eq!((no_command.body.as_str(), no_command.approval.is_none()), ("Edit main.rs", true), "an edit's notice does not show the change");
        assert_eq!(notice(&runtime, asking("p5", json!({}), None, allow_deny.clone())).unwrap().body, "Bash wants permission to run.");
        // Other ids (OpenCode's `once`/`reject`): still a notice, with no Allow and Deny to answer it.
        let other_ids = vec![
            crate::events::PermissionOption { id: "once".into(), label: "Allow once".into(), kind: crate::events::PermissionOptionKind::AllowOnce },
            crate::events::PermissionOption { id: "reject".into(), label: "Deny".into(), kind: crate::events::PermissionOptionKind::Deny },
        ];
        let unanswerable = notice(&runtime, asking("p6", json!({"command": "ls"}), None, other_ids)).unwrap();
        assert_eq!((unanswerable.kind, unanswerable.approval), (NoticeKind::Approval, None));
        // Non-shell tools (e.g. MCP tools) with a `command` field never masquerade as "Run: ..." or offer lock-screen Allow.
        let mut mcp_ask = asking("p7", json!({"command": "status", "description": "prod"}), None, allow_deny.clone());
        if let Payload::PermissionRequested { tool_name, .. } = &mut mcp_ask { *tool_name = "mcp__ssh__exec".into(); }
        let mcp_notice = notice(&runtime, mcp_ask).unwrap();
        assert_eq!((mcp_notice.body.as_str(), mcp_notice.approval), ("mcp__ssh__exec wants permission to run.", None));
        let bad_desc = notice(&runtime, asking("p8", json!({"command": "ls", "description": {"nested": true}}), None, allow_deny.clone())).unwrap();
        assert!(bad_desc.approval.is_none(), "non-string description must not allow lock-screen approval");

        assert!(notice(&runtime, limited("allowed_warning")).is_none(), "a warning is not a limit");
        let limit = notice(&runtime, limited("rejected")).unwrap();
        assert_eq!((limit.kind, limit.title.as_str()), (NoticeKind::UsageLimit, "Fix login reached a usage limit"));
        assert!(notice(&runtime, limited("rejected")).is_none(), "the same limit is noticed once");
        // An old phone was told of every turn's end, and still is: this one stopped on the limit.
        let after_limit = notice(&runtime, ended(TurnStatus::Aborted, None, false)).unwrap();
        assert_eq!((after_limit.kind, after_limit.body.as_str()), (NoticeKind::Failed, crate::recovery::RecoveryKind::UsageLimit.message()));
        assert!(notice(&runtime, limited("rejected")).is_none(), "reported again before the next turn: noticed already");
        assert!(notice(&runtime, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: None, initiating_prompt: None }).is_none());
        assert_eq!(notice(&runtime, goal(crate::events::GoalStatus::UsageLimited)).unwrap().kind, NoticeKind::UsageLimit, "a new turn may reach it again");
        assert!(notice(&runtime, goal(crate::events::GoalStatus::UsageLimited)).is_none());
        assert!(notice(&runtime, goal(crate::events::GoalStatus::Active)).is_none());
        assert!(notice(&runtime, Payload::ModelRequestStarted).is_none());

        let untitled = MobileRuntime::new().agent_notification(&event(1, ended(TurnStatus::Ok, None, false)), || None).unwrap();
        assert_eq!(untitled.title, "An agent finished");
        assert!(serde_json::to_value(&untitled).unwrap().get("sessionTitle").is_none());
        let wire = serde_json::to_value(&finished).unwrap();
        assert_eq!(wire["kind"], "finished");
        assert!(wire.get("question").is_none() && wire.get("approval").is_none());
    }

    fn each_tab_asks_by_its_own_request_ids_and_a_new_turn_asks_anew() {
        let runtime = MobileRuntime::new();
        let in_tab = |tab: &str, payload: Payload| AgentEvent { tab_id: tab.into(), ..event(1, payload) };
        let started = || Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: None, initiating_prompt: None };
        // ACP and Codex number their asks per agent process: two tabs' first asks share an id.
        for payload in [|| asked("acp:1", vec![question("Which?", &["A"], false)]), || permission("1", None)] {
            assert!(runtime.agent_notification(&in_tab("one", payload()), named_session).is_some());
            assert!(runtime.agent_notification(&in_tab("two", payload()), named_session).is_some(), "another tab's ask with the same id is news");
            assert!(runtime.agent_notification(&in_tab("two", payload()), named_session).is_none(), "the same ask published again is not");
            assert!(runtime.agent_notification(&AgentEvent { session_id: "other".into(), ..in_tab("one", payload()) }, named_session).is_some(), "nor is a tab of the same id in another session the same");
        }
        // The agent restarted: a new turn, its ids from one again.
        assert!(runtime.agent_notification(&in_tab("one", started()), named_session).is_none());
        assert!(runtime.agent_notification(&in_tab("one", permission("1", None)), named_session).is_some(), "a new turn's ask is news");
        assert!(runtime.agent_notification(&in_tab("two", permission("1", None)), named_session).is_none(), "another tab's turn goes on");
    }

    fn a_pull_request_notice_is_sent_once_for_its_session() {
        use crate::issue_pipeline::engine::{PhoneNotice, PhoneNoticeKind};
        let runtime = MobileRuntime::new();
        let author = crate::issue_pipeline::SessionRef { session_id: "session".into(), tab_id: "tab".into() };
        let failed = PhoneNotice { key: "p:needsYou:1".into(), kind: PhoneNoticeKind::ChecksFailed, pull_request: "Open a pull request".into(), detail: "Failed: test.".into(), author: author.clone(), at: Utc::now() };
        let notification = runtime.pipeline_notification(failed.clone(), titled()).unwrap();
        assert_eq!((notification.kind, notification.title.as_str(), notification.body.as_str()), (NoticeKind::PrChecksFailed, "Checks failed on Open a pull request", "Failed: test."));
        assert_eq!((notification.session_id.as_deref(), notification.tab_id.as_deref(), notification.session_title.as_deref()), (Some("session"), Some("tab"), Some("Fix login")));
        assert_eq!(serde_json::to_value(&notification).unwrap()["kind"], "pr_checks_failed");
        assert!(runtime.pipeline_notification(failed, titled()).is_none(), "the same news announced again");
        let ready = PhoneNotice { key: "p:readyToMerge:1111111".into(), kind: PhoneNoticeKind::ReadyToMerge, pull_request: "Open a pull request".into(), detail: "Reviewed, checks passed.".into(), author: author.clone(), at: Utc::now() };
        let notification = runtime.pipeline_notification(ready.clone(), titled()).unwrap();
        assert_eq!((notification.kind, notification.title.as_str(), notification.body.as_str()), (NoticeKind::Approval, "Ready to merge: Open a pull request", "Reviewed, checks passed."));
        assert!(notification.kind.needs_me() && notification.approval.is_none(), "waits on the person, with nothing to allow or deny from the notice");
        assert!(runtime.pipeline_notification(ready, titled()).is_none(), "the same commit, ready again");
        let merged = PhoneNotice { key: "p:merged:2".into(), kind: PhoneNoticeKind::Merged, pull_request: "Open a pull request".into(), detail: "TerminalX merged pull request #7.".into(), author, at: Utc::now() };
        let notification = runtime.pipeline_notification(merged.clone(), titled()).unwrap();
        assert_eq!((notification.kind, notification.title.as_str()), (NoticeKind::PrMerged, "Open a pull request merged"));
        assert_eq!(serde_json::to_value(&notification).unwrap()["kind"], "pr_merged");
        // The app restarted inside the window the pipeline still calls it news: sent before, if at all.
        let restarted = MobileRuntime::new();
        let earlier = PhoneNotice { at: restarted.started - chrono::TimeDelta::minutes(2), ..merged };
        assert!(restarted.pipeline_notification(earlier.clone(), titled()).is_none(), "news from before this app started");
        assert!(restarted.pipeline_notification(PhoneNotice { at: restarted.started, ..earlier }, titled()).is_some(), "news since is sent");
    }

    fn of(kind: NoticeKind, session: &str) -> MobileNotification {
        MobileNotification { seq: 1, epoch: "e".into(), title: "t".into(), body: "b".into(), session_id: Some(session.into()), tab_id: Some("tab".into()), kind, session_title: None, question: None, approval: None, bot_question: None, run: None }
    }

    fn filter(value: Value) -> NotificationFilter {
        serde_json::from_value(value).unwrap()
    }

    const KINDS: [NoticeKind; 7] = [NoticeKind::Question, NoticeKind::Approval, NoticeKind::Finished, NoticeKind::Failed, NoticeKind::UsageLimit, NoticeKind::PrChecksFailed, NoticeKind::PrMerged];

    fn a_filter_sends_by_kind_scope_and_each_session_override() {
        assert!(KINDS.iter().all(|kind| admitted(None, &of(*kind, "a"))), "no filter: everything");
        assert!(KINDS.iter().all(|kind| admitted(Some(&filter(json!({}))), &of(*kind, "a"))), "an empty filter: everything");

        let kinds = filter(json!({ "kinds": ["question", "pr_merged", "someday_kind"] }));
        let sent: Vec<_> = KINDS.into_iter().filter(|kind| kinds.admits(&of(*kind, "a"))).collect();
        assert_eq!(sent, [NoticeKind::Question, NoticeKind::PrMerged], "an unknown kind is ignored");
        assert!(!KINDS.iter().any(|kind| filter(json!({ "kinds": [] })).admits(&of(*kind, "a"))));

        let only = filter(json!({ "sessions": { "scope": "only", "ids": ["a"] } }));
        assert!(only.admits(&of(NoticeKind::Finished, "a")));
        assert!(!only.admits(&of(NoticeKind::Finished, "b")));
        assert!(filter(json!({ "sessions": { "scope": "all" } })).admits(&of(NoticeKind::Finished, "b")));

        let overrides = filter(json!({
            "kinds": ["finished"],
            "sessions": { "scope": "only", "ids": ["a", "muted"] },
            "overrides": { "muted": "mute", "loud": "everything", "asks": "needsMe" },
        }));
        assert!(!KINDS.iter().any(|kind| overrides.admits(&of(*kind, "muted"))), "mute sends nothing, in scope or not");
        assert!(KINDS.iter().all(|kind| overrides.admits(&of(*kind, "loud"))), "everything, whatever kinds and scope say");
        let asks: Vec<_> = KINDS.into_iter().filter(|kind| overrides.admits(&of(*kind, "asks"))).collect();
        assert_eq!(asks, [NoticeKind::Question, NoticeKind::Approval], "needsMe: questions and approvals, out of scope too");
        let plain: Vec<_> = KINDS.into_iter().filter(|kind| overrides.admits(&of(*kind, "a"))).collect();
        assert_eq!(plain, [NoticeKind::Finished]);
        assert!(!overrides.admits(&of(NoticeKind::Finished, "b")), "out of scope, no override");
    }

    fn subscribing_with_empty_params_still_takes_everything_and_unknown_fields_are_refused() {
        let empty: SubscribeNotificationsParams = parse_params(json!({})).unwrap();
        assert!(empty.filter.is_none());
        let filtered: SubscribeNotificationsParams = parse_params(json!({ "filter": { "kinds": ["question"] } })).unwrap();
        assert_eq!(filtered.filter, Some(filter(json!({ "kinds": ["question"] }))));
        assert!(parse_params::<SubscribeNotificationsParams>(json!({ "since": 3 })).is_err());
        assert!(parse_params::<SubscribeNotificationsParams>(json!({ "filter": { "machines": [] } })).is_err());
        assert!(parse_params::<SubscribeNotificationsParams>(json!({ "filter": { "sessions": { "scope": "only", "ids": [], "extra": 1 } } })).is_err());
        assert!(parse_params::<SubscribeNotificationsParams>(json!({ "filter": { "sessions": { "scope": "some" } } })).is_err());
        assert!(parse_params::<SubscribeNotificationsParams>(json!({ "filter": { "overrides": { "a": "loud" } } })).is_err());
        let missed: MissedNotificationsParams = parse_params(json!({ "lastSeenSeq": 0 })).unwrap();
        assert!(missed.filter.is_none(), "missedSince as before");
        assert!(parse_params::<MissedNotificationsParams>(json!({ "lastSeenSeq": 0, "filters": {} })).is_err());
    }

    fn missed_notices_and_each_connection_are_held_to_its_filter() {
        let runtime = MobileRuntime::new();
        let (old_tx, mut old_rx) = mpsc::channel(16);
        let (new_tx, mut new_rx) = mpsc::channel(16);
        runtime.register_client("old", old_tx, Default::default(), ConnectionFilter::default(), Default::default());
        let chosen = ConnectionFilter::default();
        *chosen.lock().unwrap() = Some(("subscription".into(), filter(json!({ "kinds": ["question"] }))));
        runtime.register_client("new", new_tx, Default::default(), chosen, Default::default());
        let ask = runtime.agent_notification(&event(1, asked("q", vec![question("Which?", &["A"], false)])), named_session).unwrap();
        let end = runtime.agent_notification(&event(2, ended(TurnStatus::Ok, None, false)), named_session).unwrap();
        runtime.publish(None, ask);
        runtime.publish(None, end);
        let kinds = |rx: &mut mpsc::Receiver<Value>| std::iter::from_fn(|| rx.try_recv().ok()).map(|message| {
            assert_eq!(message["method"], "notifications.event");
            message["params"]["kind"].as_str().unwrap().to_string()
        }).collect::<Vec<_>>();
        assert_eq!(kinds(&mut old_rx), ["question", "finished"], "a phone that chose nothing gets everything");
        assert_eq!(kinds(&mut new_rx), ["question"]);

        let all = runtime.missed_notifications(None, 0, None);
        assert_eq!(all.iter().map(|n| n.kind).collect::<Vec<_>>(), [NoticeKind::Question, NoticeKind::Finished]);
        let chosen = filter(json!({ "kinds": ["finished"] }));
        let missed = runtime.missed_notifications(Some(&runtime.notification_epoch), 0, Some(&chosen));
        assert_eq!(missed.iter().map(|n| n.kind).collect::<Vec<_>>(), [NoticeKind::Finished]);
        assert!(runtime.missed_notifications(Some(&runtime.notification_epoch), missed[0].seq, Some(&chosen)).is_empty());
    }

    fn a_subscription_streams_only_what_its_filter_admits_until_it_ends() {
        let sink = crate::sink::BroadcastSink::new(16);
        let runtime = MobileRuntime::new();
        let slot = ConnectionFilter::default();
        let (tx, mut client) = mpsc::channel(16);
        runtime.register_client("phone", tx, Default::default(), slot.clone(), Default::default());
        let streamed = Arc::new(Mutex::new(Vec::new()));
        let heard = streamed.clone();
        let listener = listen_notifications(&sink, &slot, "first", Some(filter(json!({ "kinds": ["question"] }))), move |result| {
            heard.lock().unwrap().push(result["event"]["kind"].as_str().unwrap().to_string());
        });
        let publish = |payload: Payload| {
            let notification = runtime.agent_notification(&event(1, payload), named_session).unwrap();
            runtime.publish(Some(&sink), notification);
        };
        let pushed = |client: &mut mpsc::Receiver<Value>| std::iter::from_fn(|| client.try_recv().ok())
            .map(|message| message["params"]["kind"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        publish(asked("q", vec![question("Which?", &["A"], false)]));
        publish(ended(TurnStatus::Ok, None, false));
        assert_eq!(*streamed.lock().unwrap(), ["question"], "the stream is held to the subscription's filter");
        assert_eq!(pushed(&mut client), ["question"], "and so is notifications.event to its connection");

        // A later subscription's filter is not undone by the first one ending.
        let _second = listen_notifications(&sink, &slot, "second", Some(filter(json!({ "kinds": ["finished"] }))), |_| {});
        forget_filter(&slot, "first");
        assert_eq!(slot.lock().unwrap().as_ref().map(|(id, _)| id.as_str()), Some("second"));
        forget_filter(&slot, "second");
        assert!(slot.lock().unwrap().is_none(), "its own subscription ended: the connection's filter is cleared");
        sink.unlisten(listener);
        publish(asked("q2", vec![question("Which?", &["A"], false)]));
        publish(ended(TurnStatus::Ok, None, false));
        assert_eq!(*streamed.lock().unwrap(), ["question"], "nothing more on an ended stream");
        assert_eq!(pushed(&mut client), ["question", "finished"], "no filter: everything, as before filters");
    }

    fn a_pipeline_written_merged_reaches_the_phone_once() {
        let _home = crate::store::temp_home();
        let sink: Arc<dyn EventSink> = Arc::new(crate::sink::BroadcastSink::new(16));
        let runtime = Arc::new(MobileRuntime::new());
        runtime.configure(sink.clone()).unwrap();
        let (tx, mut client) = mpsc::channel(16);
        runtime.register_client("phone", tx, Default::default(), ConnectionFilter::default(), Default::default());
        let now = Utc::now().to_rfc3339();
        let pipeline = |state: &str, events: Value| json!({
            "id": "p1", "created": now, "modified": now, "projectPath": "/workspace", "branch": "raccoon/7", "author": { "sessionId": "session", "tabId": "tab" },
            "stage": "merge", "state": state, "maxRounds": 3,
            "pr": { "number": 7, "url": "https://github.com/acme/api/pull/7", "base": "main" },
            "issue": { "provider": "github", "id": "7", "identifier": "#7", "title": "Fix login", "url": "https://github.com/acme/api/issues/7" },
            "events": events,
        });
        let merged = json!([{ "at": now, "stage": "merge", "kind": "merged", "message": "TerminalX merged pull request #7." }]);
        let write = |pipeline: Value| sink.emit(crate::issue_pipeline::host::CHANGED, &pipeline);
        write(pipeline("readyToMerge", json!([])));
        write(pipeline("merged", merged.clone()));
        write(pipeline("merged", merged));
        let sent: Vec<Value> = std::iter::from_fn(|| client.try_recv().ok()).filter(|message| message["method"] == "notifications.event").collect();
        assert_eq!(sent.len(), 1, "one notice for one merge, written twice: {sent:?}");
        let notice = &sent[0]["params"];
        assert_eq!((notice["kind"].as_str(), notice["title"].as_str(), notice["body"].as_str()), (Some("pr_merged"), Some("Fix login merged"), Some("TerminalX merged pull request #7.")));
        assert_eq!((notice["sessionId"].as_str(), notice["tabId"].as_str()), (Some("session"), Some("tab")));
        assert_eq!(runtime.missed_notifications(None, 0, None).len(), 1, "kept for a phone that missed it");
    }

    fn a_phone_is_told_this_mac_filters_notices() {
        assert_eq!(capabilities(&current_runtime())["notificationFilters"], 1);
    }

    /// PRO-479: the bots are offered only through a runtime that serves them and
    /// only while Bots is on; their params are closed, and only reads are open
    /// to a phone that cannot drive.
    fn bots_are_offered_only_while_on_and_their_params_are_closed() {
        assert_eq!(capabilities_for(&current_runtime(), true)["bots"], 1);
        assert!(capabilities_for(&current_runtime(), false).get("bots").is_none(), "with Bots off a phone shows nothing of them");
        assert!(capabilities_for(&runtime_of(Some("0.2.22"), None), true).get("bots").is_none(), "an older runtime has no such operation");
        let answer: BotAnswerParams = serde_json::from_value(json!({"id": "b1", "number": 4, "answer": 0, "question": "q1"})).unwrap();
        assert_eq!(answer.into_call(), json!({"operation": "answer", "id": "b1", "number": 4, "answer": 0, "question": "q1"}));
        let typed: BotAnswerParams = serde_json::from_value(json!({"id": "b1", "number": 4, "text": "File it"})).unwrap();
        assert_eq!(typed.into_call(), json!({"operation": "answer", "id": "b1", "number": 4, "text": "File it"}));
        for refused in [json!({"number": 4, "answer": 0}), json!({"id": "b1", "answer": 0}), json!({"id": "b1", "number": 4, "answer": 0, "by": "bot"})] {
            assert!(serde_json::from_value::<BotAnswerParams>(refused.clone()).is_err(), "{refused}");
        }
        assert!(serde_json::from_value::<BotParams>(json!({"id": "b1", "operation": "delete"})).is_err());
    }

    /// PRO-479: a bot's question is sent whatever the session scope says, under the questions a phone chose.
    fn a_bots_question_is_sent_by_kind_and_needs_the_person() {
        let asked = of(NoticeKind::BotQuestion, "home-chat");
        assert!(filter(json!({ "kinds": ["bot_question"], "sessions": { "scope": "only", "ids": ["other"] } })).admits(&asked), "not one session's");
        assert!(!filter(json!({ "kinds": ["question"] })).admits(&asked), "a phone that does not name the kind is not sent it");
        assert!(filter(json!({ "overrides": { "home-chat": "needsMe" } })).admits(&asked));
        assert!(!filter(json!({ "overrides": { "home-chat": "mute" } })).admits(&asked), "the home chat muted mutes its bot's questions");
        assert_eq!(NoticeKind::BotQuestion.name(), "bot_question");
    }

    /// PRO-479: one notice per question asked since the app started, with what the phone answers it by.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn each_new_bot_question_is_noticed_once() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let sink = crate::sink::BroadcastSink::new(64);
        let runtime = MobileRuntime::new();
        let bot = crate::bots::chat::hire(&sink, "cto", "Atlas").unwrap();
        let new = crate::bots::items::NewItem { title: "Move macOS CI".into(), summary: String::new(), done_means: Vec::new(), start: true, asked_by: None, added_by: None };
        crate::bots::items::add(&sink, &bot, &crate::bots::items::By::Bot { session: None }, new).unwrap();
        assert!(runtime.bot_notifications(&bot.id).is_empty(), "nothing asked");
        let item = crate::bots::items::ask(&sink, &bot, 1, "Approve the plan and start the run?", &["Approve and start".into(), "Not now".into()], Some(0)).unwrap();
        let notices = runtime.bot_notifications(&bot.id);
        assert_eq!(notices.len(), 1);
        let notice = &notices[0];
        assert_eq!((notice.kind, notice.title.as_str(), notice.body.as_str()), (NoticeKind::BotQuestion, "Atlas asks", "Approve the plan and start the run?"));
        let (home, tab) = crate::bots::phone::home_chat_of(&bot.id).unwrap();
        assert_eq!((notice.session_id.as_deref(), notice.tab_id.as_deref()), (Some(home.as_str()), Some(tab.as_str())), "an older phone opens the chat it came from");
        assert_eq!(notice.bot_question, Some(BotQuestionNotice {
            bot_id: bot.id.clone(), number: 1, question: item.question.unwrap().id,
            answers: vec!["Approve and start".into(), "Not now".into()], recommended: Some(0),
        }));
        let wire = serde_json::to_value(notice).unwrap();
        assert_eq!((wire["kind"].as_str(), wire["botQuestion"]["botId"].as_str()), (Some("bot_question"), Some(bot.id.as_str())));
        assert!(runtime.bot_notifications(&bot.id).is_empty(), "noticed once");
        // A question asked again is news again.
        crate::bots::items::ask(&sink, &bot, 1, "Start, but ask before merging?", &["Yes".into(), "No".into()], None).unwrap();
        assert_eq!(runtime.bot_notifications(&bot.id).len(), 1);
        // With Bots off, nothing.
        crate::bots::items::ask(&sink, &bot, 1, "Third time?", &["Yes".into(), "No".into()], None).unwrap();
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        assert!(runtime.bot_notifications(&bot.id).is_empty());
    }

    /// PRO-479: phones read their capabilities again when Bots is switched, and only then.
    fn switching_bots_tells_phones_to_ask_again() {
        let runtime = MobileRuntime::new();
        let (sender, _receiver) = mpsc::channel(4);
        let invalidations = Arc::new(super::super::Invalidations::default());
        runtime.register_client("c", sender, Arc::default(), Arc::default(), invalidations.clone());
        let was = runtime.bots_on.load(std::sync::atomic::Ordering::SeqCst);
        runtime.watch_bots_switch(was);
        assert!(invalidations.take().is_empty(), "no change, nothing to ask");
        runtime.watch_bots_switch(!was);
        assert_eq!(invalidations.take(), vec![json!({ "method": "sync.capabilitiesChanged" })]);
        runtime.invalidate(super::super::Invalidation::Bots);
        assert_eq!(invalidations.take(), vec![json!({ "method": "bots.changed" })]);
    }

    #[test]
    fn stream_event_envelope_len_matches_serialized_success_response() {
        for id in ["", "req-1", "a\"b\\c\n", "uuid-1234-5678"] {
            let expected = serde_json::to_vec(&success_response(id, json!({ "event": null })))
                .unwrap()
                .len();
            assert_eq!(stream_event_envelope_len(id), expected, "id={id:?}");
        }
    }

    #[test]
    fn phone_rpc_batch_1() {
        every_method_the_dispatch_answers_is_admitted_as_its_handler_asks();
        a_phone_is_offered_accounts_only_with_more_than_one_and_never_a_token_or_address();
        a_phone_is_listed_accounts_only_through_a_runtime_that_starts_on_them();
        manual_status_changes_notify_the_phone_and_change_its_summary();
        the_phone_summary_carries_pins_and_the_macs_pinned_order();
        the_phone_summary_names_a_tab_by_its_generated_title_beside_its_own();
        summaries_date_each_tab_by_its_own_last_activity();
        the_phone_summary_says_what_is_set_aside();
        a_prompt_image_is_read_only_from_its_session_attachments();
        a_row_is_named_by_its_branch_as_the_project_list_names_it();
        a_prefetch_read_stops_at_its_next_check_once_it_is_no_longer_wanted();
        a_verified_cursor_continues_from_the_appended_bytes_and_any_other_change_reads_the_whole_log();
        a_checkpoint_is_kept_per_conversation_and_only_for_the_cursor_last_returned();
    }

    #[test]
    fn phone_rpc_batch_2() {
        a_page_that_says_there_is_more_is_continued_without_another_reconcile_and_a_prefetch_is_not();
        a_named_open_list_replaces_the_recently_read_guess();
        a_prefetch_while_a_transcript_is_open_keeps_its_next_sync_incremental_and_sends_it_nothing();
        a_prefetch_goes_newest_session_first_and_its_newest_tabs_and_skips_archived_ones();
        a_phone_is_told_the_conversations_a_prefetch_would_send();
        sync_cold_unchanged_and_large_gap_are_contiguous();
        sync_rewrites_truncations_and_wrong_generation_reset_boundedly();
        sync_pages_bound_the_rpc_response_without_skipping_forward_records();
        sync_sends_an_oversized_event_alone_cut_down_and_advances_past_it();
        a_long_conversation_loads_over_relay_one_frame_at_a_time();
        over_relay_an_event_larger_than_a_page_is_whole_only_when_it_can_be_fragmented();
        fit_event_cuts_the_longest_strings_on_character_boundaries();
    }

    #[test]
    fn the_note_on_a_cut_string_is_the_one_the_phone_looks_for() {
        let cases: Value = serde_json::from_str(include_str!("../../../packages/portable/src/phoneCutNoteCases.json")).unwrap();
        for case in cases["notes"].as_array().unwrap() {
            let note = cut_note(case["omitted"].as_u64().unwrap() as usize);
            assert_eq!(note, crate::platform_profile::localize(case["note"].as_str().unwrap()));
            assert!(note.contains(cases["starts"].as_str().unwrap()), "{note}");
        }
    }

    #[test]
    fn phone_rpc_batch_3() {
        fit_event_falls_back_to_a_status_line_when_no_string_is_large();
        conditional_lists_return_only_versions_when_unchanged();
        synthetic_sync_payload_measurement();
        paged_tail_keeps_whole_turns_in_sequence_order();
        tail_counts_serialized_utf8_and_json_escapes_at_the_exact_boundary();
        tail_budget_includes_the_complete_rpc_envelope();
        tail_sends_a_single_oversized_event_alone_without_skipping_it();
        tail_event_limit_can_split_a_single_turn_without_losing_the_prompt();
        tail_ignores_invalid_lines_and_handles_empty_or_missing_logs();
        tail_rebounds_events_appended_by_permission_reconciliation();
        notification_text_is_bounded_and_single_line();
        question_answers_are_closed_and_offered_only_with_a_runtime_that_takes_them();
    }

    #[test]
    fn phone_rpc_batch_4() {
        permission_response_params_are_closed_and_session_scoped();
        explicit_pairing_uses_its_authenticated_device_identity_without_an_account();
        account_pairing_still_requires_its_bound_account();
        session_send_attachments_are_optional_for_old_clients();
        a_phone_is_offered_only_what_the_attached_runtime_serves();
        a_runtime_refusing_an_unknown_operation_says_the_mac_needs_updating();
        the_terminal_view_is_offered_with_the_requests_it_needs();
        session_controls_are_named_and_take_only_their_own_fields();
        sends_and_notes_take_a_message_id_only_this_mac_reports_it_understands();
        a_send_digest_matches_a_repeat_and_changes_with_any_edit();
        a_phone_starting_a_session_again_after_a_lost_reply_gets_the_first_one();
        a_phone_names_projects_by_id_and_never_sends_a_path();
    }

    #[test]
    fn phone_rpc_batch_5() {
        a_send_the_agent_has_is_answered_again_without_sending();
        a_queued_send_goes_to_the_runtime_on_every_repeat_until_it_is_delivered();
        a_note_posted_again_adds_nothing_and_returns_the_first();
        a_note_posted_again_is_found_with_its_promotions_and_not_added_twice();
        notes_saved_before_promotions_were_recorded_still_load_and_list_unchanged();
        promoting_notes_records_one_promotion_per_tab();
        remote_attachments_are_type_count_and_size_bounded();
        each_agent_event_makes_a_notice_of_its_kind_named_by_its_session();
        each_tab_asks_by_its_own_request_ids_and_a_new_turn_asks_anew();
        a_pull_request_notice_is_sent_once_for_its_session();
        a_filter_sends_by_kind_scope_and_each_session_override();
        subscribing_with_empty_params_still_takes_everything_and_unknown_fields_are_refused();
    }

    #[test]
    fn phone_rpc_batch_6() {
        missed_notices_and_each_connection_are_held_to_its_filter();
        a_subscription_streams_only_what_its_filter_admits_until_it_ends();
        a_pipeline_written_merged_reaches_the_phone_once();
        a_phone_is_told_this_mac_filters_notices();
        bots_are_offered_only_while_on_and_their_params_are_closed();
        a_bots_question_is_sent_by_kind_and_needs_the_person();
        switching_bots_tells_phones_to_ask_again();
    }

    struct WorkspaceStubOwner {
        build: crate::local_runtime::client::Build,
    }

    impl super::super::Owner for WorkspaceStubOwner {
        fn attachment(&self) -> Result<crate::local_runtime::client::AttachmentIdentity> {
            Ok(crate::local_runtime::client::AttachmentIdentity {
                epoch: "epoch".into(),
                lease: "lease".into(),
            })
        }
        fn mobile(
            &self,
            _: &crate::local_runtime::mobile::Actor,
            _: &str,
            _: Value,
        ) -> Result<Value> {
            Ok(json!({}))
        }
        fn build(&self) -> &crate::local_runtime::client::Build {
            &self.build
        }
        fn disconnect(&self) {}
    }

    fn init_git_repo(dir: &Path) {
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(dir)
                .args(args)
                .env("GIT_AUTHOR_NAME", "Tester")
                .env("GIT_AUTHOR_EMAIL", "tester@example.com")
                .env("GIT_COMMITTER_NAME", "Tester")
                .env("GIT_COMMITTER_EMAIL", "tester@example.com")
                .output()
                .expect("git command runs");
            assert!(
                output.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.name", "Tester"]);
        run(&["config", "user.email", "tester@example.com"]);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("README.md"), "# Demo Repo\n").unwrap();
        std::fs::write(dir.join("src/lib.rs"), "pub fn answer() -> u32 {\n    41\n}\n").unwrap();
        std::fs::write(dir.join("sub/hello.txt"), "hello world\n").unwrap();
        run(&["add", "-A"]);
        run(&["commit", "-m", "Initial commit"]);
    }

    /// `path` as a link names it: with `/` between folders, and before a drive letter.
    fn file_url(path: &Path) -> String {
        let path = path.to_string_lossy().replace('\\', "/");
        format!("file://{}{path}", if path.starts_with('/') { "" } else { "/" })
    }

    fn test_phone_connection(scope: DeviceScope) -> (Arc<PhoneHost>, Arc<MobileConnection>, DeviceEntry) {
        let host = Arc::new(PhoneHost::new(|| 0));
        host.set_owner(Some(Arc::new(WorkspaceStubOwner {
            build: crate::local_runtime::client::Build::default(),
        })));
        let mut dev = device(DeviceProvenance::Explicit, None);
        dev.scope = scope;
        let (tx, _rx) = mpsc::channel(16);
        let connection = Arc::new(
            MobileConnection::new(&host, &dev, host.mobile.clone(), tx, Transport::Direct, None).unwrap(),
        );
        (host, connection, dev)
    }

    fn session_entry(id: &str, tab_id: &str, cwd: &Path, worktree_name: Option<&str>, branch: Option<&str>) -> SessionEntry {
        serde_json::from_value(json!({
            "id": id,
            "projectPath": cwd.to_string_lossy(),
            "cwd": cwd.to_string_lossy(),
            "worktreeName": worktree_name,
            "branch": branch,
            "title": id,
            "created": "2026-01-01T00:00:00Z",
            "modified": "2026-01-01T00:00:00Z",
            "tabs": [{ "id": tab_id, "harness": "claude", "created": "2026-01-01T00:00:00Z" }],
        }))
        .unwrap()
    }

    fn dispatch_req(
        host: &PhoneHost,
        connection: &Arc<MobileConnection>,
        dev: &DeviceEntry,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        let request = json!({ "id": "req-1", "method": method, "params": params });
        dispatch(host, connection, &request, dev).expect("method is handled by dispatch")
    }

    #[test]
    fn phone_files_and_git_read_and_write_rpc_end_to_end() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo_dir = workspace.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        init_git_repo(&repo_dir);
        // Modify a tracked file and add an untracked file.
        std::fs::write(repo_dir.join("src/lib.rs"), "pub fn answer() -> u32 {\n    42\n}\n").unwrap();
        std::fs::write(repo_dir.join("notes.txt"), "untracked note\n").unwrap();
        let outside = workspace.path().join("outside.txt");
        std::fs::write(&outside, "top-secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, repo_dir.join("escape-link")).unwrap();

        index::save(&[session_entry("sess-1", "tab-1", &repo_dir, Some("feat/mobile-rpc"), Some("main"))]).unwrap();

        // Viewer can execute all read-only fs.* and git.* RPCs.
        let (host, viewer_conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        let listed = dispatch_req(&host, &viewer_conn, &viewer, "fs.list", json!({ "sessionId": "sess-1", "path": "" })).unwrap();
        let entries = listed["entries"].as_array().unwrap();
        assert!(entries.iter().any(|entry| entry["name"] == "README.md" && entry["kind"] == "file"));
        assert!(entries.iter().any(|entry| entry["name"] == "src" && entry["kind"] == "directory"));
        #[cfg(unix)]
        assert!(entries.iter().any(|entry| entry["name"] == "escape-link" && entry["escapes"] == true));

        let read = dispatch_req(&host, &viewer_conn, &viewer, "fs.read", json!({ "sessionId": "sess-1", "path": "README.md" })).unwrap();
        assert_eq!(read["text"], "# Demo Repo\n");
        assert_eq!(read["eof"], true);

        let stat = dispatch_req(&host, &viewer_conn, &viewer, "fs.stat", json!({ "sessionId": "sess-1", "path": "README.md", "etag": true })).unwrap();
        assert_eq!(stat["kind"], "file");
        assert!(stat["etag"].as_str().is_some_and(|tag| !tag.is_empty()));

        let search = dispatch_req(
            &host,
            &viewer_conn,
            &viewer,
            "fs.search",
            json!({ "sessionId": "sess-1", "searchId": "search-0001", "query": "hello" }),
        )
        .unwrap();
        assert_eq!(search["hits"].as_array().unwrap().len(), 1);
        assert_eq!(search["hits"][0]["path"], "sub/hello.txt");

        let cancelled = dispatch_req(
            &host,
            &viewer_conn,
            &viewer,
            "fs.cancel",
            json!({ "sessionId": "sess-1", "searchId": "search-0001" }),
        )
        .unwrap();
        assert_eq!(cancelled["cancelled"], false);

        let repos = dispatch_req(&host, &viewer_conn, &viewer, "git.repositories", json!({ "sessionId": "sess-1" })).unwrap();
        assert_eq!(repos["repositories"][0]["repo"], ".");
        assert_eq!(repos["repositories"][0]["branch"], "main");

        let working = dispatch_req(&host, &viewer_conn, &viewer, "git.workingChanges", json!({ "sessionId": "sess-1", "repo": "." })).unwrap();
        let head = working["head"].as_str().unwrap().to_string();
        let changed = working["files"].as_array().unwrap();
        assert!(changed.iter().any(|file| file["path"] == "src/lib.rs" && file["status"] == "modified"));
        assert!(changed.iter().any(|file| file["path"] == "notes.txt" && file["status"] == "added"));

        let contents = dispatch_req(
            &host,
            &viewer_conn,
            &viewer,
            "git.fileContents",
            json!({ "sessionId": "sess-1", "repo": ".", "path": "src/lib.rs", "base": head }),
        )
        .unwrap();
        assert!(contents["before"].as_str().unwrap().contains("41"));
        assert!(contents["after"].as_str().unwrap().contains("42"));

        let status = dispatch_req(&host, &viewer_conn, &viewer, "git.status", json!({ "sessionId": "sess-1", "repo": "." })).unwrap();
        assert_eq!(status["repository"], true);
        assert_eq!(status["dirty"], true);

        let diff = dispatch_req(&host, &viewer_conn, &viewer, "git.diff", json!({ "sessionId": "sess-1", "repo": "." })).unwrap();
        assert!(diff["diff"].as_str().unwrap().contains("-    41"));
        assert!(diff["diff"].as_str().unwrap().contains("+    42"));

        let log = dispatch_req(&host, &viewer_conn, &viewer, "git.log", json!({ "sessionId": "sess-1", "repo": ".", "limit": 5 })).unwrap();
        assert_eq!(log["commits"].as_array().unwrap().len(), 1);
        assert_eq!(log["commits"][0]["subject"], "Initial commit");

        let branches = dispatch_req(&host, &viewer_conn, &viewer, "git.branches", json!({ "sessionId": "sess-1", "repo": "." })).unwrap();
        assert_eq!(branches["current"], "main");

        // Viewer is forbidden from write git.* methods at both gate and dispatch layers.
        for write_method in ["git.stage", "git.unstage", "git.commit"] {
            assert!(!super::super::allowed_method(DeviceScope::Viewer, write_method), "{write_method}");
            assert!(super::super::allowed_method(DeviceScope::Driver, write_method), "{write_method}");
            assert!(dispatch_req(&host, &viewer_conn, &viewer, write_method, json!({ "sessionId": "sess-1", "repo": "." })).is_err());
        }
        // Phase 2 security policy update (PRO-634 & PRO-635):
        // Viewer remains strictly read-only (refuses all mutating git.* and fs.* write calls),
        // while Driver is explicitly permitted for scoped network git sync & worktree-confined fs writes.
        for driver_write in ["git.push", "git.fetch", "git.pull", "fs.write", "fs.delete", "fs.rename", "fs.mkdir"] {
            assert!(!super::super::allowed_method(DeviceScope::Viewer, driver_write), "{driver_write} must stay forbidden for Viewer");
            assert!(super::super::allowed_method(DeviceScope::Driver, driver_write), "{driver_write} must be allowed for Driver");
        }

        // Driver can stage, unstage, and commit locally.
        let (driver_host, driver_conn, driver) = test_phone_connection(DeviceScope::Driver);
        dispatch_req(&driver_host, &driver_conn, &driver, "git.stage", json!({ "sessionId": "sess-1", "repo": ".", "paths": ["notes.txt"] })).unwrap();
        let staged = dispatch_req(&driver_host, &driver_conn, &driver, "git.status", json!({ "sessionId": "sess-1", "repo": "." })).unwrap();
        assert!(staged["files"].as_array().unwrap().iter().any(|f| f["path"] == "notes.txt" && f["index"] == "A"));

        dispatch_req(&driver_host, &driver_conn, &driver, "git.unstage", json!({ "sessionId": "sess-1", "repo": ".", "paths": ["notes.txt"] })).unwrap();
        let unstaged = dispatch_req(&driver_host, &driver_conn, &driver, "git.status", json!({ "sessionId": "sess-1", "repo": "." })).unwrap();
        assert!(unstaged["files"].as_array().unwrap().iter().any(|f| f["path"] == "notes.txt" && f["index"] == "?"));

        let committed = dispatch_req(
            &driver_host,
            &driver_conn,
            &driver,
            "git.commit",
            json!({
                "sessionId": "sess-1",
                "repo": ".",
                "message": "Add notes",
                "paths": ["notes.txt"],
                "author": { "name": "Mobile User", "email": "mobile@example.com" }
            }),
        )
        .unwrap();
        assert!(committed["commit"].as_str().is_some_and(|sha| !sha.is_empty()));
        let after_log = dispatch_req(&driver_host, &driver_conn, &driver, "git.log", json!({ "sessionId": "sess-1", "repo": ".", "limit": 5 })).unwrap();
        assert_eq!(after_log["commits"].as_array().unwrap().len(), 2);
        assert_eq!(after_log["commits"][0]["subject"], "Add notes");
    }

    #[test]
    fn phone_files_and_git_reject_path_escapes_and_unknown_sessions() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo_dir = workspace.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        init_git_repo(&repo_dir);
        let outside = workspace.path().join("secret.txt");
        std::fs::write(&outside, "secret-data").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, repo_dir.join("escape-link")).unwrap();

        let mut removed = session_entry("sess-removed", "tab-r", &repo_dir, Some("removed-wt"), Some("main"));
        removed.worktree_removed = true;
        index::save(&[
            session_entry("sess-1", "tab-1", &repo_dir, Some("wt-1"), Some("main")),
            removed,
        ])
        .unwrap();

        let (host, conn, driver) = test_phone_connection(DeviceScope::Driver);
        let head = dispatch_req(&host, &conn, &driver, "git.workingChanges", json!({ "sessionId": "sess-1", "repo": "." }))
            .unwrap()["head"]
            .as_str()
            .unwrap()
            .to_string();

        let assert_error_code = |method: &str, params: Value, expected_code: &str| {
            let err = dispatch_req(&host, &conn, &driver, method, params).unwrap_err();
            let reply = super::super::error_response("req-1", &err);
            assert_eq!(
                reply["error"]["code"], expected_code,
                "expected {expected_code} for {method}, got {reply}"
            );
        };

        // Lexical traversal and absolute paths rejected with path_forbidden.
        for bad in ["../secret.txt", "src/../../secret.txt", "/etc/passwd"] {
            assert_error_code("fs.read", json!({ "sessionId": "sess-1", "path": bad }), "path_forbidden");
            assert_error_code("fs.stat", json!({ "sessionId": "sess-1", "path": bad }), "path_forbidden");
            assert_error_code("fs.list", json!({ "sessionId": "sess-1", "path": bad }), "path_forbidden");
            assert_error_code("git.fileContents", json!({ "sessionId": "sess-1", "repo": ".", "path": bad, "base": head }), "path_forbidden");
            assert_error_code("git.diff", json!({ "sessionId": "sess-1", "repo": ".", "path": bad }), "path_forbidden");
            assert_error_code("git.mediaContent", json!({ "sessionId": "sess-1", "repo": ".", "path": bad }), "path_forbidden");
            assert_error_code("git.stage", json!({ "sessionId": "sess-1", "repo": ".", "paths": [bad] }), "path_forbidden");
        }
        #[cfg(unix)]
        {
            assert_error_code("fs.read", json!({ "sessionId": "sess-1", "path": "escape-link" }), "path_forbidden");
            assert_error_code("fs.stat", json!({ "sessionId": "sess-1", "path": "escape-link" }), "path_forbidden");
            assert_error_code("fs.list", json!({ "sessionId": "sess-1", "path": "escape-link" }), "path_forbidden");
            assert_error_code("git.fileContents", json!({ "sessionId": "sess-1", "repo": ".", "path": "escape-link", "base": head }), "path_forbidden");
            assert_error_code("git.mediaContent", json!({ "sessionId": "sess-1", "repo": ".", "path": "escape-link" }), "path_forbidden");
        }

        // No active session and no sessionId -> rejected cleanly with not_found.
        assert_error_code("fs.list", json!({ "path": "" }), "not_found");
        assert_error_code("git.workingChanges", json!({ "repo": "." }), "not_found");

        // Remember sess-1 as active, then verify unknown/removed/invalid sessionId NEVER falls back.
        conn.remember_active_session("sess-1");
        assert_error_code("fs.list", json!({ "sessionId": "does-not-exist", "path": "" }), "not_found");
        assert_error_code("git.workingChanges", json!({ "sessionId": "does-not-exist", "repo": "." }), "not_found");
        assert_error_code("fs.list", json!({ "sessionId": "sess-removed", "path": "" }), "not_found");
        assert_error_code("fs.list", json!({ "sessionId": "", "path": "" }), "invalid_params");
        assert_error_code("fs.list", json!({ "sessionId": 42, "path": "" }), "invalid_params");
    }

    #[test]
    fn phone_changes_and_files_resolve_active_session_without_session_id() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo1 = workspace.path().join("repo-one");
        let repo2 = workspace.path().join("repo-two");
        std::fs::create_dir_all(&repo1).unwrap();
        std::fs::create_dir_all(&repo2).unwrap();
        init_git_repo(&repo1);
        init_git_repo(&repo2);
        std::fs::write(repo1.join("only-in-one.txt"), "one\n").unwrap();
        std::fs::write(repo2.join("only-in-two.txt"), "two\n").unwrap();

        index::save(&[
            session_entry("sess-1", "tab-1", &repo1, Some("wt-one"), Some("feat/one")),
            session_entry("sess-2", "tab-2", &repo2, Some("wt-two"), Some("feat/two")),
        ])
        .unwrap();

        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);

        // Opening session 1 via session.markRead sets the active session.
        dispatch_req(&host, &conn, &viewer, "session.markRead", json!({ "sessionId": "sess-1", "tabId": "tab-1" })).unwrap();
        let list1 = dispatch_req(&host, &conn, &viewer, "fs.list", json!({ "path": "" })).unwrap();
        assert!(list1["entries"].as_array().unwrap().iter().any(|e| e["name"] == "only-in-one.txt"));
        let changes1 = dispatch_req(&host, &conn, &viewer, "git.workingChanges", json!({ "repo": "." })).unwrap();
        assert!(changes1["files"].as_array().unwrap().iter().any(|f| f["path"] == "only-in-one.txt"));

        // Switching to session 2 via chat.list switches the active session.
        dispatch_req(&host, &conn, &viewer, "chat.list", json!({ "worktreeId": "sess-2", "limit": 10 })).unwrap();
        let list2 = dispatch_req(&host, &conn, &viewer, "fs.list", json!({ "path": "" })).unwrap();
        assert!(list2["entries"].as_array().unwrap().iter().any(|e| e["name"] == "only-in-two.txt"));

        // On a fresh connection with no active session yet, git.repositories with unique preferredRepo binds it.
        let (host2, fresh_conn, viewer2) = test_phone_connection(DeviceScope::Viewer);
        let repos = dispatch_req(&host2, &fresh_conn, &viewer2, "git.repositories", json!({ "preferredRepo": "wt-two" })).unwrap();
        assert_eq!(repos["repositories"][0]["repo"], ".");
        let list_fresh = dispatch_req(&host2, &fresh_conn, &viewer2, "fs.list", json!({ "path": "" })).unwrap();
        assert!(list_fresh["entries"].as_array().unwrap().iter().any(|e| e["name"] == "only-in-two.txt"));
    }

    #[test]
    fn phase1_capabilities_and_viewer_vs_driver_scope_enforcement() {
        use super::super::allowed_method;

        let _home = crate::store::temp_home();
        // Current runtime advertises all four Phase 1 capabilities.
        let caps = capabilities(&current_runtime());
        for flag in ["sessionLifecycle", "composerExtras", "transcriptTools", "shellTerminals"] {
            assert_eq!(caps[flag], 1, "missing capability {flag}");
            assert!(
                capabilities(&runtime_of(Some("0.2.22"), None)).get(flag).is_none(),
                "older runtime must not advertise {flag}"
            );
        }

        // All 13 dead stubs removed in PRO-633 are denied for both Viewer and Driver.
        for dead in [
            "presence.join", "presence.leave", "presence.heartbeat", "presence.list",
            "session.status", "session.roster", "session.tabs.list",
            "terminal.send", "terminal.control.get", "terminal.control.acquire", "terminal.control.release",
            "steerLease.get", "steerLease.acquire",
        ] {
            assert!(!allowed_method(DeviceScope::Viewer, dead), "{dead} must be denied for viewer");
            assert!(!allowed_method(DeviceScope::Driver, dead), "{dead} must be denied for driver");
        }

        // Phase 1 Viewer methods are admitted to both Viewer and Driver.
        for viewer_method in [
            "session.files", "session.commands", "snippets.list", "models.loadouts",
            "session.checkpoints", "session.mediaPreview", "pty.list",
        ] {
            assert!(allowed_method(DeviceScope::Viewer, viewer_method), "{viewer_method} must be allowed for viewer");
            assert!(allowed_method(DeviceScope::Driver, viewer_method), "{viewer_method} must be allowed for driver");
        }

        // Phase 1 Driver methods are admitted ONLY to Driver and strictly refused to Viewer.
        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        for driver_method in [
            "sessions.rename", "sessions.setStatus", "sessions.setArchived",
            "sessions.deletePreflight", "sessions.delete",
            "session.renameTab", "session.reopenTab", "session.addTab",
            "snippets.save", "snippets.delete",
            "session.cancelQueued", "session.editQueued", "session.sendQueuedNow", "session.setFastMode",
            "sideQuestion.ask", "sideQuestion.cancel",
            "session.undoTurn", "session.keepTurn", "session.restoreUndo",
            "session.previewReset", "session.resetChat", "session.fork",
            "pty.spawn", "pty.resize", "pty.rename", "pty.kill",
        ] {
            assert!(!allowed_method(DeviceScope::Viewer, driver_method), "{driver_method} must be refused to viewer");
            assert!(allowed_method(DeviceScope::Driver, driver_method), "{driver_method} must be allowed for driver");
            let err = dispatch_req(&host, &conn, &viewer, driver_method, json!({})).unwrap_err();
            assert!(
                err.to_string().contains("read-only"),
                "{driver_method} must enforce require_driver at dispatch, got: {err}"
            );
        }
    }

    #[test]
    fn phase1_summaries_archived_closed_tabs_and_options_git_branches() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("alpha");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        std::process::Command::new("git")
            .args(["checkout", "-q", "-b", "feat/mobile-parity"])
            .current_dir(&repo)
            .status()
            .unwrap();
        let project = store::projects::add(repo.to_str().unwrap()).unwrap();

        let mut active = session_entry("s-active", "t-1", &repo, None, Some("feat/mobile-parity"));
        active.manual_status = Some(index::ManualStatus::InProgress);
        let mut archived = session_entry("s-archived", "t-2", &repo, None, None);
        archived.archived = true;
        archived.manual_status = Some(index::ManualStatus::Done);
        index::save(&[active, archived]).unwrap();
        // Close a tab with a provider id so it stays reopenable in closedTabs.
        index::update_tab("s-active", "t-1", |tab| {
            tab.provider_session_id = Some("00000000-0000-0000-0000-000000000001".into());
            tab.title = Some("Closed conversation".into());
            Ok(())
        })
        .unwrap();
        crate::session_ops::close_tab_entry("s-active", "t-1").unwrap();

        // Default `includeArchived = false` hides archived sessions; `includeArchived = true` includes them.
        let default_list = summaries_with_row_statuses_filtered(Value::Null, false).unwrap();
        let default_ids: Vec<&str> = default_list["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(default_ids, vec!["s-active"]);
        assert_eq!(default_list["sessions"][0]["archived"], false);
        assert_eq!(default_list["sessions"][0]["manualStatus"], "in_progress");
        assert_eq!(default_list["sessions"][0]["closedTabs"].as_array().unwrap().len(), 1);
        assert_eq!(default_list["sessions"][0]["closedTabs"][0]["id"], "t-1");

        let with_archived = summaries_with_row_statuses_filtered(Value::Null, true).unwrap();
        let all_ids: HashSet<&str> = with_archived["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert!(all_ids.contains("s-active") && all_ids.contains("s-archived"));
        let arch_row = with_archived["sessions"].as_array().unwrap().iter().find(|s| s["id"] == "s-archived").unwrap();
        assert_eq!(arch_row["archived"], true);
        assert_eq!(arch_row["manualStatus"], "done");

        // Initial unfiltered `sessions.options` omits per-repo branches/PRs so listing many repos never times out.
        let summary_projects = phone_projects_filtered(None).unwrap();
        let summary = summary_projects.iter().find(|item| item["id"] == store::projects::public_id(&project.path)).unwrap();
        assert_eq!(summary["git"], true);
        assert!(summary.get("branches").is_none());
        assert!(summary.get("openPrs").is_none());

        // `sessions.options` scoped to one project returns git branches & defaultBranch without leaking host paths.
        let projects = phone_projects_filtered(Some(&store::projects::public_id(&project.path))).unwrap();
        assert_eq!(projects.len(), 1);
        let p = &projects[0];
        assert_eq!(p["git"], true);
        assert!(p["branches"].as_array().unwrap().iter().any(|b| b["name"] == "feat/mobile-parity"));
        assert!(p["openPrs"].is_array());
        let serialized = serde_json::to_string(&projects).unwrap();
        assert!(!serialized.contains(repo.to_str().unwrap()), "options leaked host path: {serialized}");
    }

    #[test]
    fn a_phone_can_tell_the_same_repository_from_one_with_the_same_name() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        for (folder, remote) in [("one/api", Some("https://someone:s3cret@github.com/Acme/Api.git")), ("two/api", Some("git@github.com:acme/api.git")), ("three/api", Some("git@github.com:other/api.git")), ("four/api", None)] {
            let repo = workspace.path().join(folder);
            std::fs::create_dir_all(&repo).unwrap();
            init_git_repo(&repo);
            if let Some(remote) = remote {
                crate::git::run(&repo, &["remote", "add", "origin", remote]).unwrap();
            }
            store::projects::add(repo.to_str().unwrap()).unwrap();
        }
        let projects = phone_projects_filtered(None).unwrap();
        let of = |folder: &str| {
            let (stored, _) = store::projects::list().unwrap();
            let path = &stored.iter().find(|project| project.path.replace('\\', "/").ends_with(folder)).unwrap().path;
            projects.iter().find(|row| row["id"] == store::projects::public_id(path)).unwrap().get("repository").cloned()
        };
        assert!(of("one/api").is_some());
        assert_eq!(of("one/api"), of("two/api"));
        assert_ne!(of("one/api"), of("three/api"));
        assert_eq!(of("four/api"), None);
        let said = serde_json::to_string(&projects).unwrap().to_lowercase();
        for private in ["s3cret", "someone", "acme"] {
            assert!(!said.contains(private), "{said}");
        }
    }

    #[test]
    fn session_rows_carry_their_own_pipeline_without_paths_secrets_or_history() {
        use crate::issue_pipeline::{store as pipelines, Pipeline};
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("alpha");
        std::fs::create_dir_all(&repo).unwrap();
        index::save(&[session_entry("s-author", "t-1", &repo, None, None), session_entry("s-reviewer", "t-2", &repo, None, None), session_entry("s-plain", "t-3", &repo, None, None)]).unwrap();
        let row = |id: &str| {
            let list = summaries_with_row_statuses_filtered(Value::Null, false).unwrap();
            list["sessions"].as_array().unwrap().iter().find(|row| row["id"] == id).cloned().unwrap()
        };
        // None yet: the row is an older host's, so a phone keeps its own lanes.
        assert!(row("s-author").get("pipeline").is_none());

        let pipeline = |id: &str, created: &str, state: Value| -> Pipeline {
            let mut value = json!({
                "id": id, "projectPath": repo.to_string_lossy(), "branch": "raccoon/433-fix",
                "author": { "sessionId": "s-author", "tabId": "t-1" }, "reviewer": { "sessionId": "s-reviewer", "tabId": "t-2" },
                "stage": "merge", "maxRounds": 3, "created": created, "modified": created,
            });
            value.as_object_mut().unwrap().extend(state.as_object().unwrap().clone());
            serde_json::from_value(value).unwrap()
        };
        let token = format!("ghp_{}", "a1B2".repeat(9));
        let note = format!("Pushing the branch did not work: fatal: {}/.git and /opt/private/tools/hook.sh refused {token} {}", repo.display(), "very ".repeat(200));
        // Stored newest first, so the newest `created` wins and not the last written.
        pipelines::insert(&pipeline("new", "2026-10-12T00:00:00.000Z", json!({
            "state": "needsYou", "reason": { "kind": "checksFailed", "names": ["test"] }, "note": note,
            "pr": { "number": 7, "url": "https://github.com/acme/widgets/pull/7", "base": "main" },
            "events": [{ "at": "2026-10-12T00:00:00.000Z", "stage": "merge", "kind": "needsYou", "message": "history" }],
        }))).unwrap();
        pipelines::insert(&pipeline("old", "2026-10-01T00:00:00.000Z", json!({ "state": "merged" }))).unwrap();

        let carried = row("s-author")["pipeline"].clone();
        assert_eq!((carried["state"].as_str(), carried["stage"].as_str()), (Some("needsYou"), Some("merge")));
        assert_eq!(carried["reason"], json!({ "kind": "checksFailed" }));
        assert_eq!(carried["pr"], json!({ "number": 7, "url": "https://github.com/acme/widgets/pull/7" }));
        assert!(carried.get("answered").is_none() && carried.get("events").is_none() && carried.get("projectPath").is_none(), "{carried}");
        let said = carried["note"].as_str().unwrap();
        assert!(said.starts_with("Pushing the branch did not work: fatal: "), "{said}");
        for hidden in [repo.to_str().unwrap(), "/opt/private", token.as_str()] {
            assert!(!said.contains(hidden), "{hidden} in {said}");
        }
        assert!(said.chars().count() <= 281, "{}", said.chars().count());
        // Only the author's row: a reviewer in its own session has none, nor has any other.
        assert!(row("s-reviewer").get("pipeline").is_none() && row("s-plain").get("pipeline").is_none());

        // Its id is what the phone approves a plan by.
        assert_eq!(carried["id"], "new");

        // Answered: at work again, with the stop it was answered out of.
        crate::store::write_json(&store::root().unwrap().join("issue-pipelines.json"), &json!({ "pipelines": [pipeline("new", "2026-10-12T00:00:00.000Z", json!({ "state": "working", "answered": { "kind": "localChecksFailed" } }))] })).unwrap();
        let answered = row("s-author")["pipeline"].clone();
        assert_eq!(answered, json!({ "id": "new", "state": "working", "stage": "merge", "answered": { "kind": "localChecksFailed" } }));

        // Failed checks being fixed: how far, and none of what failed.
        crate::store::write_json(&store::root().unwrap().join("issue-pipelines.json"), &json!({ "pipelines": [pipeline("new", "2026-10-12T00:00:00.000Z", json!({
            "state": "working", "fixChecks": true, "ciFix": { "round": 2, "maxRounds": 3, "phase": "fixing", "commit": "abc", "checks": ["secret check"], "fingerprint": "f" },
        }))] })).unwrap();
        assert_eq!(row("s-author")["pipeline"]["ciFix"], json!({ "round": 2, "maxRounds": 3, "phase": "fixing" }));

        // On by default and waiting for work: no row says so, as a phone from before it would show the session as at work.
        // No reviewer: one that has a reviewer is no longer waiting, whatever its stage.
        let standing = |stage: &str, standby: bool| crate::store::write_json(&store::root().unwrap().join("issue-pipelines.json"), &json!({ "pipelines": [pipeline("new", "2026-10-12T00:00:00.000Z", json!({ "state": "working", "stage": stage, "standby": standby, "reviewer": null }))] })).unwrap();
        standing("work", true);
        assert!(row("s-author").get("pipeline").is_none());
        standing("work", false);
        assert_eq!(row("s-author")["pipeline"]["state"], "working");
        // One an older build stored as waiting although it had gone on is at work.
        standing("merge", true);
        assert_eq!(row("s-author")["pipeline"]["state"], "working");
    }

    /// A tab that goes on by itself says when, for the phone to call nobody meanwhile; any other says nothing of it.
    #[test]
    fn a_session_row_says_when_a_tab_goes_on_by_itself() {
        let _home = store::temp_home();
        let folder = tempfile::tempdir().unwrap();
        let mut cut_off = session_entry("cut-off", "t-1", folder.path(), None, None);
        cut_off.tabs[0].unknown.insert("goesOnAt".into(), json!(1_798_636_800_000_i64));
        index::save(&[cut_off, session_entry("plain", "t-2", folder.path(), None, None)]).unwrap();
        let list = summaries_with_row_statuses_filtered(Value::Null, false).unwrap();
        let tab = |id: &str| list["sessions"].as_array().unwrap().iter().find(|row| row["id"] == id).unwrap()["tabs"][0].clone();
        assert_eq!(tab("cut-off")["goesOnAt"], 1_798_636_800_000_i64);
        assert!(tab("plain").get("goesOnAt").is_none(), "an older phone is sent nothing new");
    }

    /// A tab whose last turn failed says so beside either status it may be left in, and no longer once it was read.
    #[test]
    fn a_session_row_says_which_tab_ended_in_an_error() {
        use crate::store::index::TabStatus;
        let _home = store::temp_home();
        let folder = tempfile::tempdir().unwrap();
        let entry = |id: &str, status: TabStatus| {
            let mut entry = session_entry(id, &format!("{id}-t"), folder.path(), None, None);
            entry.tabs[0].status = status;
            entry.tabs[0].set_turn_failed(id != "asks");
            entry
        };
        index::save(&[entry("waits", TabStatus::Waiting), entry("ended", TabStatus::Completed), entry("asks", TabStatus::Waiting), entry("idle", TabStatus::Idle)]).unwrap();
        let failed = |id: &str| {
            let list = summaries_with_row_statuses_filtered(Value::Null, false).unwrap();
            list["sessions"].as_array().unwrap().iter().find(|row| row["id"] == id).unwrap()["tabs"][0].get("turnFailed").cloned()
        };
        assert_eq!((failed("waits"), failed("ended")), (Some(json!(true)), Some(json!(true))));
        assert_eq!((failed("asks"), failed("idle")), (None, None), "left out, as an older host answers");
        index::set_tabs_unread(&[index::UnreadTab { session_id: "waits".into(), tab_id: "waits-t".into() }], false).unwrap();
        assert_eq!(failed("waits"), None);
    }

    /// A row names the bot its session works for, to a phone that is given that bot in its list of bots: none while
    /// Bots is off or once the bot is gone, and never a field an older phone would not know what to do with.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_session_row_names_the_bot_it_works_for() {
        let _home = store::temp_home();
        let bots = |on: bool| {
            let mut settings = store::settings::load();
            settings.experimental.bots = on;
            store::settings::save(&settings).unwrap();
        };
        bots(true);
        let sink = crate::sink::BroadcastSink::new(16);
        let atlas = crate::bots::create(&sink, "cto", "Atlas").unwrap();
        let folder = tempfile::tempdir().unwrap();
        let entry = |id: &str, key: &str, bot: &str| {
            let mut entry = session_entry(id, &format!("{id}-t"), folder.path(), None, None);
            if !key.is_empty() { entry.unknown.insert(key.into(), json!({"id": bot})); }
            entry
        };
        index::save(&[entry("started", "botStarted", &atlas.id), entry("chat", "bot", &atlas.id), entry("gone", "botStarted", "no-such-bot"), entry("plain", "", "")]).unwrap();
        let row = |id: &str| {
            let list = summaries_with_row_statuses_filtered(Value::Null, false).unwrap();
            list["sessions"].as_array().unwrap().iter().find(|row| row["id"] == id).cloned().unwrap()
        };
        assert_eq!(row("started")["bot"], json!({"id": atlas.id, "name": "Atlas", "roleTemplateId": "cto", "chat": false}));
        assert_eq!(row("chat")["bot"]["chat"], true);
        for id in ["gone", "plain"] {
            assert!(row(id).get("bot").is_none(), "{id}");
        }
        bots(false);
        assert!(row("started").get("bot").is_none(), "a phone is told of no bot while Bots is off");
    }

    #[test]
    fn phase1_create_images_validation_matches_send_limits() {
        let one_byte = general_purpose::STANDARD.encode([0x89u8, 0x50, 0x4e, 0x47]);
        let img = |media: &str| RemoteAttachmentInput { media_type: media.into(), data: one_byte.clone(), name: Some("a.png".into()) };

        // 8 images total succeeds; 9 fails.
        assert!(combine_create_attachments(vec![], (0..8).map(|_| img("image/png")).collect()).is_ok());
        assert!(combine_create_attachments(vec![img("image/png")], (0..8).map(|_| img("image/png")).collect()).is_err());

        // Non-image media type in `images` is rejected.
        assert!(combine_create_attachments(vec![], vec![img("application/pdf")]).is_err());

        // > 5 MiB total payload is rejected.
        let oversized = RemoteAttachmentInput {
            media_type: "image/png".into(),
            data: general_purpose::STANDARD.encode(vec![0u8; ATTACHMENT_BYTES_LIMIT + 1]),
            name: Some("huge.png".into()),
        };
        assert!(combine_create_attachments(vec![], vec![oversized]).is_err());
    }

    #[test]
    fn phase1_composer_files_commands_snippets_and_loadouts() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("composer-repo");
        std::fs::create_dir_all(repo.join("src/nested")).unwrap();
        std::fs::create_dir_all(repo.join(".claude/agents")).unwrap();
        std::fs::write(repo.join("src/nested/main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(repo.join(".claude/agents/reviewer.md"), "---\nname: reviewer\ndescription: Reviews code\n---\nBody\n").unwrap();
        init_git_repo(&repo);

        index::save(&[session_entry("s-comp", "t-comp", &repo, None, None)]).unwrap();
        let (host, conn_v, viewer) = test_phone_connection(DeviceScope::Viewer);
        let (_, conn_d, driver) = test_phone_connection(DeviceScope::Driver);

        // `session.files` returns strictly relative paths and never leaks checkout path.
        let files = dispatch_req(&host, &conn_v, &viewer, "session.files", json!({ "sessionId": "s-comp", "query": "main", "limit": 10 })).unwrap();
        let hits = files["files"].as_array().unwrap();
        assert!(hits.iter().any(|f| f["path"] == "src/nested/main.rs"));
        let files_json = files.to_string();
        assert!(!files_json.contains(repo.to_str().unwrap()), "session.files leaked host path: {files_json}");

        // `session.commands` returns subagents without exposing host filesystem `path`.
        let cmds = dispatch_req(&host, &conn_v, &viewer, "session.commands", json!({ "sessionId": "s-comp", "tabId": "t-comp" })).unwrap();
        assert_eq!(cmds["harness"], "claude");
        let subagents = cmds["subagents"].as_array().unwrap();
        let reviewer = subagents.iter().find(|a| a["name"] == "reviewer").expect("expected reviewer subagent");
        assert_eq!(reviewer["description"], "Reviews code");
        assert!(reviewer.get("path").is_none(), "subagent must never leak host path");
        assert!(!cmds.to_string().contains(repo.to_str().unwrap()), "session.commands leaked host path");

        // `snippets.list` / `snippets.save` / `snippets.delete` (Driver write, Viewer read + org cached snippets).
        let home_root = store::root().unwrap();
        store::write_json(&home_root.join("org-snippets.json"), &json!({
            "snippets": [
                { "id": "org-1", "name": "Org review", "keyword": "org-review", "body": "Check {{file}}" }
            ]
        })).unwrap();
        store::write_json(&home_root.join("model-loadouts.json"), &json!({
            "slots": [
                { "agent": "claude", "model": "claude-sonnet-4-6", "effort": "high", "fast": true },
                null,
                { "agent": "codex", "model": "gpt-5.4", "effort": "medium", "fast": true }
            ]
        })).unwrap();

        let saved = dispatch_req(&host, &conn_d, &driver, "snippets.save", json!({
            "name": "Fix tests", "keyword": ";fix-tests", "body": "Fix failing tests in {{module}}"
        })).unwrap();
        let snippet_id = saved["snippet"]["id"].as_str().unwrap().to_string();
        assert_eq!(saved["snippet"]["keyword"], "fix-tests");
        assert_eq!(saved["snippet"]["scope"], "personal");
        assert_eq!(saved["snippet"]["readOnly"], false);

        // Viewer cannot save or delete snippets, but can list both personal and org snippets.
        assert!(dispatch_req(&host, &conn_v, &viewer, "snippets.save", json!({ "name": "Nope", "body": "No" })).is_err());
        assert!(dispatch_req(&host, &conn_v, &viewer, "snippets.delete", json!({ "id": snippet_id })).is_err());
        let listed = dispatch_req(&host, &conn_v, &viewer, "snippets.list", json!({})).unwrap();
        let arr = listed["snippets"].as_array().unwrap();
        assert!(arr.iter().any(|s| s["id"] == snippet_id && s["scope"] == "personal" && s["readOnly"] == false));
        assert!(arr.iter().any(|s| s["id"] == "org-1" && s["scope"] == "organization" && s["readOnly"] == true));

        // Path-traversal snippet id rejected.
        assert!(dispatch_req(&host, &conn_d, &driver, "snippets.delete", json!({ "id": "../escape" })).is_err());
        let deleted = dispatch_req(&host, &conn_d, &driver, "snippets.delete", json!({ "id": snippet_id })).unwrap();
        assert_eq!(deleted["deleted"], true);

        // `models.loadouts` returns fixed 5-slot normalized array (`fast` only allowed on Claude).
        let loadouts = dispatch_req(&host, &conn_v, &viewer, "models.loadouts", json!({})).unwrap();
        let slots = loadouts["slots"].as_array().unwrap();
        assert_eq!(slots.len(), 5);
        assert_eq!(slots[0], json!({ "slot": 1, "agent": "claude", "model": "claude-sonnet-4-6", "effort": "high", "fast": true }));
        // `sessions.options` advertises Slot 1 as the default starting agent, model, and effort.
        let session_opts = dispatch_req(&host, &conn_v, &viewer, "sessions.options", json!({})).unwrap();
        assert_eq!(session_opts["defaultAgent"], "claude");
        assert_eq!(session_opts["defaultModel"], "claude-sonnet-4-6");
        assert_eq!(session_opts["defaultEffort"], "high");
        // When Slot 1 is empty, `sessions.options` falls back to desktop's `defaultLaunch`.
        store::write_json(&home_root.join("model-loadouts.json"), &json!({
            "slots": [null, null, null, null, null],
            "defaultLaunch": { "agent": "codex", "model": "gpt-5.4", "effort": "medium" }
        })).unwrap();
        let fallback_opts = dispatch_req(&host, &conn_v, &viewer, "sessions.options", json!({})).unwrap();
        assert_eq!(fallback_opts["defaultAgent"], "codex");
        assert_eq!(fallback_opts["defaultModel"], "gpt-5.4");
        assert_eq!(fallback_opts["defaultEffort"], "medium");
        // Agent-only `defaultLaunch` (no pinned model) still advertises `defaultAgent`.
        store::write_json(&home_root.join("model-loadouts.json"), &json!({
            "slots": [null, null, null, null, null],
            "defaultLaunch": { "agent": "codex", "model": null, "effort": null }
        })).unwrap();
        let agent_only_opts = dispatch_req(&host, &conn_v, &viewer, "sessions.options", json!({})).unwrap();
        assert_eq!(agent_only_opts["defaultAgent"], "codex");
        assert!(agent_only_opts.get("defaultModel").is_none());
        assert!(agent_only_opts.get("defaultEffort").is_none());
        assert!(slots[1].is_null());
        assert_eq!(slots[2], json!({ "slot": 3, "agent": "codex", "model": "gpt-5.4", "effort": "medium", "fast": false }));
        assert!(slots[3].is_null());
        assert!(slots[4].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn media_preview_accepts_both_spellings_of_a_symlinked_attachment_root() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let storage = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(storage.path(), store::root().unwrap().join("attachments")).unwrap();
        index::save(&[session_entry("s-media", "t-media", workspace.path(), None, None)]).unwrap();

        let folder = store::attachments_dir("s-media").unwrap();
        let original = folder.join("photo.png");
        std::fs::write(&original, b"picture").unwrap();
        let resolved = crate::paths::canonicalize(&original).unwrap();
        assert_ne!(original, resolved);
        for path in [original, resolved] {
            let reply = read_session_media_preview("s-media", path.to_str().unwrap(), 4096).unwrap();
            assert_eq!(general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap(), b"picture");
        }

        let other = store::attachments_dir("other").unwrap().join("photo.png");
        std::fs::write(&other, b"other").unwrap();
        let other = crate::paths::canonicalize(&other).unwrap();
        let escape = folder.join("escape.png");
        std::os::unix::fs::symlink(&other, &escape).unwrap();
        for path in [other, escape] {
            let err = read_session_media_preview("s-media", path.to_str().unwrap(), 4096).unwrap_err();
            assert_eq!(super::super::error_response("1", &err)["error"]["code"], "path_forbidden");
        }
    }

    #[test]
    fn a_file_outside_the_workspace_is_looked_up_in_the_transcript_once_per_connection() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let (repo, outside) = (workspace.path().join("repo"), workspace.path().join("outside"));
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        index::save(&[session_entry("s-once", "t-once", &repo, None, None)]).unwrap();
        let (video, other) = (outside.join("clip.mp4"), outside.join("other.mp4"));
        std::fs::write(&video, b"01234567").unwrap();
        std::fs::write(&other, b"private").unwrap();
        let log = store::log_path("s-once", "t-once").unwrap();
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        // One damaged byte in the log does not hide what it names.
        let mut named = json!({ "path": video.to_str().unwrap() }).to_string().into_bytes();
        named.extend_from_slice(b"\n\xFF\n");
        std::fs::write(&log, named).unwrap();
        let part = |connection: &MobileConnection, path: &Path, offset: u64| {
            read_session_media_preview_chunk_inner(Some(connection), "s-once", path.to_str().unwrap(), Some(offset), Some(4), false, false, 4096)
        };

        let (_host, connection, _viewer) = test_phone_connection(DeviceScope::Viewer);
        let mut reply = part(&connection, &video, 0).unwrap();
        let mut bytes = general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap();
        assert_eq!(reply["hasMore"], true, "the file must need another part");
        // Without the log, only what this connection already looked up can be read.
        std::fs::write(&log, b"").unwrap();
        // A part is rounded down to whole groups of three bytes, so each one says where the next begins.
        while reply["hasMore"] == true {
            reply = part(&connection, &video, reply["nextOffset"].as_u64().unwrap()).unwrap();
            bytes.extend(general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap());
        }
        assert_eq!(bytes, b"01234567");
        assert!(part(&connection, &other, 0).is_err());
        let (_other_host, another, _other_viewer) = test_phone_connection(DeviceScope::Viewer);
        assert!(part(&another, &video, 0).is_err());
    }

    #[test]
    fn an_uploads_record_is_replaced_and_never_rewritten_in_place() {
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        index::save(&[session_entry("s-record", "t-record", repo.path(), None, None)]).unwrap();
        let (host, connection, driver) = test_phone_connection(DeviceScope::Driver);
        let call = |method: &str, params: Value| dispatch_req(&host, &connection, &driver, method, params).unwrap();
        let started = call("attachments.uploadInit", json!({ "sessionId": "s-record", "name": "note.txt", "mediaType": "text/plain", "totalBytes": 3 }));
        let upload = started["uploadId"].as_str().unwrap();
        let record = upload_staging_dir("s-record").unwrap().join(format!("{upload}.json"));
        let before = std::fs::read(&record).unwrap();
        // A second name of the same file: it changes with a write in place, and not when the file is replaced.
        let second_name = repo.path().join("second-name");
        std::fs::hard_link(&record, &second_name).unwrap();
        call("attachments.uploadChunk", json!({ "sessionId": "s-record", "uploadId": upload, "offset": 0, "data": general_purpose::STANDARD.encode(b"abc") }));
        call("attachments.uploadFinish", json!({ "sessionId": "s-record", "uploadId": upload }));
        assert_ne!(std::fs::read(&record).unwrap(), before);
        assert_eq!(std::fs::read(&second_name).unwrap(), before);
    }

    #[test]
    fn one_damaged_byte_costs_the_phone_its_line_and_not_the_chat() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        write_log(&path, &(1..=3).map(prompt).collect::<Vec<_>>());
        let mut bytes = std::fs::read(&path).unwrap();
        let at = bytes.windows(8).position(|part| part == b"prompt 2").unwrap();
        bytes[at] = 0xFF;
        std::fs::write(&path, bytes).unwrap();
        let log = super::super::sync_cache::read_log(&path, Wanted::ALWAYS).unwrap();
        assert_eq!(log.events.iter().map(|event| event.seq).collect::<Vec<_>>(), [1, 3]);
    }

    #[test]
    fn media_ranges_are_seekable_versioned_and_bounded_on_relay() {
        let _home = store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let path = repo.path().join("clip.mp4");
        let bytes: Vec<u8> = (0..900_000).map(|n| (n % 251) as u8).collect();
        std::fs::write(&path, &bytes).unwrap();
        index::save(&[session_entry("s-ranges", "t-ranges", repo.path(), None, None)]).unwrap();
        let first = read_session_media_preview_chunk("s-ranges", "clip.mp4", Some(0), Some(256 * 1024), 64 * 1024).unwrap();
        assert!(first["hasMore"].as_bool().unwrap());
        assert!(first["nextOffset"].as_u64().unwrap() < 64 * 1024);
        assert!(serde_json::to_vec(&first).unwrap().len() + 256 <= 64 * 1024);
        let tail = read_session_media_preview_chunk("s-ranges", "clip.mp4", Some(880_000), Some(256 * 1024), 64 * 1024).unwrap();
        assert_eq!(tail["mediaVersion"], first["mediaVersion"]);
        assert_eq!(general_purpose::STANDARD.decode(tail["data"].as_str().unwrap()).unwrap(), bytes[880_000..]);
        assert_eq!(tail["hasMore"], false);
        std::fs::write(&path, b"replacement").unwrap();
        let changed = read_session_media_preview_chunk("s-ranges", "clip.mp4", Some(0), Some(128), 4096).unwrap();
        assert_ne!(changed["mediaVersion"], first["mediaVersion"]);
        for (name, mime) in [("report.pdf", "application/pdf"), ("voice.mp3", "audio/mpeg"), ("model.usdz", "model/vnd.usdz+zip")] {
            std::fs::write(repo.path().join(name), b"fixture").unwrap();
            let reply = read_session_media_preview_chunk_inner(None, "s-ranges", name, Some(0), Some(128), true, false, 4096).unwrap();
            assert_eq!(reply["mediaType"], mime);
        }
    }

    #[test]
    fn phase1_media_preview_enforces_path_confinement_and_wire_limits() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("media-repo");
        let outside = workspace.path().join("outside");
        std::fs::create_dir_all(repo.join("out")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let png = b"\x89PNG\r\n\x1a\nfake-png-bytes";
        std::fs::write(repo.join("out/chart.png"), png).unwrap();
        std::fs::write(repo.join("out/notes.txt"), b"not an image").unwrap();
        std::fs::write(repo.join("out/script.svg"), b"<svg/>").unwrap();
        std::fs::write(outside.join("secret.png"), png).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("secret.png"), repo.join("out/leak.png")).unwrap();

        index::save(&[session_entry("s-media", "t-media", &repo, None, None)]).unwrap();
        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);

        // Valid relative raster image succeeds.
        let ok = dispatch_req(&host, &conn, &viewer, "session.mediaPreview", json!({ "sessionId": "s-media", "path": "out/chart.png" })).unwrap();
        assert_eq!(ok["mediaType"], "image/png");
        assert_eq!(ok["sizeBytes"], png.len());
        assert_eq!(general_purpose::STANDARD.decode(ok["data"].as_str().unwrap()).unwrap(), png);

        // Desktop links can name workspace files and this session's own attachments.
        let attachments = store::attachments_dir("s-media").unwrap();
        for (path, mime) in [
            (repo.join("out/demo.MP4"), "video/mp4"),
            (repo.join("out/demo.mov"), "video/quicktime"),
            (attachments.join("demo.webm"), "video/webm"),
            (attachments.join("photo.jpg"), "image/jpeg"),
        ] {
            std::fs::write(&path, b"media").unwrap();
            let reply = read_session_media_preview("s-media", path.to_str().unwrap(), 4096).unwrap();
            assert_eq!(reply["mediaType"], mime);
            assert_eq!(reply["sizeBytes"], 5);
        }
        let other = store::attachments_dir("other-session").unwrap().join("clip.mp4");
        std::fs::write(&other, b"private").unwrap();
        assert!(read_session_media_preview("s-media", other.to_str().unwrap(), 4096).is_err());
        assert!(read_session_media_preview("s-media", "out/demo.MP4", 128).is_err());

        // Traversal, unrelated absolute paths, and symlink escape are rejected.
        for bad in ["../outside/secret.png", "/etc/passwd", outside.join("secret.png").to_str().unwrap()] {
            let err = dispatch_req(&host, &conn, &viewer, "session.mediaPreview", json!({ "sessionId": "s-media", "path": bad })).unwrap_err();
            assert_eq!(super::super::error_response("1", &err)["error"]["code"], "path_forbidden", "bad={bad}");
        }
        // External media explicitly referenced in this session's transcript is allowed.
        let ext_video = outside.join("demo-outside.mp4");
        std::fs::write(&ext_video, b"mp4ok").unwrap();
        let log_path = store::log_path("s-media", "t-media").unwrap();
        if let Some(parent) = log_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&log_path, format!("{{\"path\":\"{}\"}}\n", ext_video.display())).unwrap();
        let ext_ok = read_session_media_preview("s-media", ext_video.to_str().unwrap(), 4096).unwrap();
        assert_eq!(ext_ok["mediaType"], "video/mp4");
        assert_eq!(ext_ok["sizeBytes"], 5);
        #[cfg(unix)]
        {
            let err = dispatch_req(&host, &conn, &viewer, "session.mediaPreview", json!({ "sessionId": "s-media", "path": "out/leak.png" })).unwrap_err();
            assert_eq!(super::super::error_response("1", &err)["error"]["code"], "path_forbidden");
        }

        // Non-image and SVG rejected with `invalid_params`.
        for non_img in ["out/notes.txt", "out/script.svg"] {
            let err = dispatch_req(&host, &conn, &viewer, "session.mediaPreview", json!({ "sessionId": "s-media", "path": non_img })).unwrap_err();
            assert_eq!(super::super::error_response("1", &err)["error"]["code"], "invalid_params", "non_img={non_img}");
        }

        // > 5 MiB media files are no longer rejected: they stream cleanly in chunks within the wire limit.
        let huge_payload: Vec<u8> = (0..(6 * 1024 * 1024 + 5)).map(|i| (i % 251) as u8).collect();
        std::fs::write(repo.join("out/huge.png"), &huge_payload).unwrap();
        let mut assembled = Vec::new();
        let mut next_offset: Option<u64> = None;
        let mut chunk_count = 0usize;
        loop {
            let mut params = json!({ "sessionId": "s-media", "path": "out/huge.png" });
            if let Some(off) = next_offset {
                params["offset"] = json!(off);
            }
            let reply = dispatch_req(&host, &conn, &viewer, "session.mediaPreview", params).unwrap();
            assert_eq!(reply["mediaType"], "image/png");
            assert_eq!(reply["sizeBytes"], huge_payload.len());
            assembled.extend_from_slice(&general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap());
            chunk_count += 1;
            if reply["hasMore"].as_bool() != Some(true) {
                break;
            }
            next_offset = reply["nextOffset"].as_u64();
        }
        assert!(chunk_count > 1);
        assert_eq!(assembled, huge_payload);

        // Tight wire budget (e.g. non-fragmented Relay limit) chunks cleanly instead of failing.
        let mut relay_assembled = Vec::new();
        let mut relay_offset: Option<u64> = None;
        let mut relay_chunks = 0usize;
        loop {
            let reply = read_session_media_preview_chunk("s-media", "out/chart.png", relay_offset, None, 600).unwrap();
            relay_assembled.extend_from_slice(&general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap());
            relay_chunks += 1;
            if reply["hasMore"].as_bool() != Some(true) {
                break;
            }
            relay_offset = reply["nextOffset"].as_u64();
        }
        assert!(relay_chunks >= 1);
        assert_eq!(relay_assembled, png);

        // Impossibly tiny wire budget (cannot fit even the JSON envelope) still fails cleanly with `too_large`.
        let err = read_session_media_preview("s-media", "out/chart.png", 128).unwrap_err();
        assert_eq!(super::super::error_response("1", &err)["error"]["code"], "too_large");
    }

    #[test]
    fn phase1_pty_and_side_question_strict_param_guards() {
        // `pty.spawn` never accepts a caller-supplied `cwd`.
        assert!(serde_json::from_value::<PtySpawnParams>(json!({ "sessionId": "s1", "cwd": "/tmp" })).is_err());
        assert!(serde_json::from_value::<PtySpawnParams>(json!({ "sessionId": "s1", "title": "Build", "cols": 80, "rows": 24 })).is_ok());

        // `pty.resize` enforces cols 20..=300 and rows 5..=120.
        assert!(validate_pty_resize_bounds(20, 5).is_ok());
        assert!(validate_pty_resize_bounds(300, 120).is_ok());
        assert!(validate_pty_resize_bounds(19, 24).is_err());
        assert!(validate_pty_resize_bounds(301, 24).is_err());
        assert!(validate_pty_resize_bounds(80, 4).is_err());
        assert!(validate_pty_resize_bounds(80, 121).is_err());

        // `sideQuestion.ask` never accepts a caller-supplied `cwd`.
        assert!(serde_json::from_value::<SideQuestionAskParams>(json!({
            "sessionId": "s1", "tabId": "t1", "question": "What does this do?", "cwd": "/etc"
        })).is_err());
        assert!(serde_json::from_value::<SideQuestionAskParams>(json!({
            "sessionId": "s1", "tabId": "t1", "question": "What does this do?", "requestId": "req-1"
        })).is_ok());
        assert!(validate_side_question_request_id("../bad").is_err());
        assert!(validate_side_question_request_id("req_123-abc").is_ok());
    }

    // -----------------------------------------------------------------------
    // Phase 2 Tests (PRO-634, PRO-635, PRO-636, PRO-637)
    // -----------------------------------------------------------------------

    #[test]
    fn phase2_capabilities_and_viewer_vs_driver_scope_enforcement() {
        use super::super::allowed_method;

        let _home = crate::store::temp_home();
        // Current runtime advertises all five Phase 2 capabilities.
        let caps = capabilities(&current_runtime());
        for flag in [
            "gitNetworkPr",
            "diffReview",
            "fsWrite",
            "issuesPipeline",
            "multiMachineTransfer",
        ] {
            assert_eq!(caps[flag], 1, "missing Phase 2 capability {flag}");
            assert!(
                capabilities(&runtime_of(Some("0.2.22"), None)).get(flag).is_none(),
                "older runtime must not advertise {flag}"
            );
        }

        // All 17 Phase 2 Viewer methods are allowed for both Viewer and Driver.
        let viewer_methods = [
            "pr.info", "pr.checks", "pr.checkLog", "pr.conversation", "pr.reviewThreads", "pr.stack",
            "git.conflicts",
            "review.listComments", "review.reviewedFiles",
            "issues.list", "issues.get", "issues.comments", "issues.claims", "issues.options", "issues.projects", "pipeline.status",
            "sshFleet.list", "transfer.targets", "transfer.status",
        ];
        for method in viewer_methods {
            assert!(allowed_method(DeviceScope::Viewer, method), "{method} must be allowed for Viewer");
            assert!(allowed_method(DeviceScope::Driver, method), "{method} must be allowed for Driver");
        }

        // All 32 Phase 2 Driver methods are allowed ONLY for Driver and strictly refused to Viewer.
        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        let driver_methods = [
            "pr.create", "pr.markReady", "pr.merge", "pr.comment", "pr.replyThread", "pr.setAutopilot",
            "git.push", "git.pull", "git.fetch", "git.checkout", "git.renameBranch", "git.discard", "git.abortMerge",
            "review.addComment", "review.updateComment", "review.deleteComment", "review.setFileReviewed", "review.submitToAgent",
            "fs.write", "fs.mkdir", "fs.rename", "fs.delete",
            "issues.create", "issues.update", "issues.comment", "issues.commentEdit", "issues.commentDelete",
            "pipeline.start", "pipeline.pause", "pipeline.resume", "pipeline.cancel", "pipeline.configure",
            "pipeline.approvePlan", "pipeline.requestPlanChanges",
            "transfer.start", "transfer.cancel",
        ];
        for method in driver_methods {
            assert!(!allowed_method(DeviceScope::Viewer, method), "{method} must be refused to Viewer");
            assert!(allowed_method(DeviceScope::Driver, method), "{method} must be allowed for Driver");
            let err = dispatch_req(&host, &conn, &viewer, method, json!({})).unwrap_err();
            assert!(
                err.to_string().contains("read-only"),
                "{method} must enforce require_driver at dispatch, got: {err}"
            );
        }
    }

    #[test]
    fn phase2_pr_check_log_pagination_ansi_strip_and_byte_cap() {
        use super::super::phase2_pr_git::{slice_check_log, strip_ansi_escapes, CHECK_LOG_MAX_BYTES};

        // ANSI stripping cleans CSI and OSC escape codes while keeping UTF-8 intact.
        let colored = "\x1b[31mFAIL\x1b[0m \x1b]0;title\x07test_café\n\x1b[32mPASS\x1b[0m ok";
        assert_eq!(strip_ansi_escapes(colored), "FAIL test_café\nPASS ok");

        // Forward pagination with offsetLines / maxLines / nextOffset.
        let raw = (0..10).map(|i| format!("\x1b[33mline-{i}\x1b[0m")).collect::<Vec<_>>().join("\n");
        let page1 = slice_check_log(&raw, false, Some(0), Some(4), None, true, CHECK_LOG_MAX_BYTES);
        assert_eq!(page1["offsetLines"], 0);
        assert_eq!(page1["returnedLines"], 4);
        assert_eq!(page1["totalLines"], 10);
        assert_eq!(page1["nextOffset"], 4);
        assert_eq!(page1["truncated"], true);
        assert_eq!(page1["text"], "line-0\nline-1\nline-2\nline-3");

        let page2 = slice_check_log(&raw, false, Some(4), Some(10), None, true, CHECK_LOG_MAX_BYTES);
        assert_eq!(page2["offsetLines"], 4);
        assert_eq!(page2["returnedLines"], 6);
        assert!(page2["nextOffset"].is_null());
        assert_eq!(page2["lines"][0], "line-4");
        assert_eq!(page2["lines"][5], "line-9");

        // Tail mode returns last N lines and preserves ANSI when stripAnsi=false.
        let tailed = slice_check_log(&raw, false, None, None, Some(2), false, CHECK_LOG_MAX_BYTES);
        assert_eq!(tailed["offsetLines"], 8);
        assert_eq!(tailed["returnedLines"], 2);
        assert!(tailed["text"].as_str().unwrap().contains("\x1b[33m"));

        // Strict byte cap bounds payload well under Relay frame limit.
        let capped = slice_check_log(&raw, false, Some(0), Some(100), None, true, 20);
        assert!(capped["text"].as_str().unwrap().len() <= 20);
        assert_eq!(capped["truncated"], true);
        assert!(capped["nextOffset"].as_u64().is_some());
    }

    #[test]
    fn phase2_git_sync_protected_branch_force_push_and_conflicts() {
        use super::super::phase2_pr_git::is_protected_branch;

        assert!(is_protected_branch("main", None));
        assert!(is_protected_branch("master", None));
        assert!(is_protected_branch("MAIN", None));
        assert!(is_protected_branch("refs/heads/main", None));
        assert!(is_protected_branch("develop", Some("develop")));
        assert!(!is_protected_branch("feat/mobile-p2", Some("main")));

        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let bare = workspace.path().join("origin.git");
        let repo = workspace.path().join("repo");
        std::fs::create_dir_all(&bare).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        assert!(std::process::Command::new("git").args(["init", "--bare", "-b", "main"]).current_dir(&bare).status().unwrap().success());
        init_git_repo(&repo);
        assert!(std::process::Command::new("git").args(["remote", "add", "origin", bare.to_str().unwrap()]).current_dir(&repo).status().unwrap().success());
        assert!(std::process::Command::new("git").args(["push", "-u", "origin", "main"]).current_dir(&repo).status().unwrap().success());

        index::save(&[session_entry("sess-git", "tab-git", &repo, None, Some("main"))]).unwrap();
        let (host, conn, driver) = test_phone_connection(DeviceScope::Driver);

        // Force and force-with-lease push against `main` MUST be rejected with `forbidden`.
        for params in [
            json!({ "sessionId": "sess-git", "branch": "main", "force": true }),
            json!({ "sessionId": "sess-git", "branch": "main", "forceWithLease": true }),
        ] {
            let err = dispatch_req(&host, &conn, &driver, "git.push", params).unwrap_err();
            let reply = super::super::error_response("req-1", &err);
            assert_eq!(reply["error"]["code"], "forbidden", "expected forbidden: {reply}");
        }

        // Checkout new branch, rename it, push to bare origin, fetch, pull.
        let co = dispatch_req(&host, &conn, &driver, "git.checkout", json!({ "sessionId": "sess-git", "branch": "feat/initial", "create": true })).unwrap();
        assert_eq!(co["branch"], "feat/initial");

        let renamed = dispatch_req(&host, &conn, &driver, "git.renameBranch", json!({ "sessionId": "sess-git", "newName": "feat/renamed" })).unwrap();
        assert_eq!(renamed["oldName"], "feat/initial");
        assert_eq!(renamed["newName"], "feat/renamed");

        std::fs::write(repo.join("feature.txt"), "hello\n").unwrap();
        assert!(std::process::Command::new("git").args(["add", "feature.txt"]).current_dir(&repo).status().unwrap().success());
        assert!(std::process::Command::new("git").args(["commit", "-m", "Add feature"]).current_dir(&repo).status().unwrap().success());

        let pushed = dispatch_req(&host, &conn, &driver, "git.push", json!({ "sessionId": "sess-git", "branch": "feat/renamed" })).unwrap();
        assert_eq!(pushed["branch"], "feat/renamed");
        assert_eq!(pushed["pushed"], true);

        let fetched = dispatch_req(&host, &conn, &driver, "git.fetch", json!({ "sessionId": "sess-git" })).unwrap();
        assert_eq!(fetched["repo"], ".");

        let pulled = dispatch_req(&host, &conn, &driver, "git.pull", json!({ "sessionId": "sess-git" })).unwrap();
        assert_eq!(pulled["repo"], ".");

        // `git.discard` restores modified tracked files and rejects traversal paths.
        std::fs::write(repo.join("README.md"), "dirty edit\n").unwrap();
        let bad_discard = dispatch_req(&host, &conn, &driver, "git.discard", json!({ "sessionId": "sess-git", "paths": ["../outside.txt"] })).unwrap_err();
        assert_eq!(super::super::error_response("1", &bad_discard)["error"]["code"], "path_forbidden");
        let discarded = dispatch_req(&host, &conn, &driver, "git.discard", json!({ "sessionId": "sess-git", "paths": ["README.md"] })).unwrap();
        assert_eq!(discarded["discarded"], json!(["README.md"]));
        assert_eq!(std::fs::read_to_string(repo.join("README.md")).unwrap(), "# Demo Repo\n");

        // Create a real merge conflict, inspect via `git.conflicts`, and abort via `git.abortMerge`.
        std::fs::write(repo.join("README.md"), "# Feature version\n").unwrap();
        assert!(std::process::Command::new("git").args(["commit", "-am", "Feature README"]).current_dir(&repo).status().unwrap().success());
        assert!(std::process::Command::new("git").args(["checkout", "main"]).current_dir(&repo).status().unwrap().success());
        std::fs::write(repo.join("README.md"), "# Main version\n").unwrap();
        assert!(std::process::Command::new("git").args(["commit", "-am", "Main README"]).current_dir(&repo).status().unwrap().success());
        let merge_status = std::process::Command::new("git").args(["merge", "feat/renamed"]).current_dir(&repo).status().unwrap();
        assert!(!merge_status.success(), "expected merge conflict");

        let conflicts = dispatch_req(&host, &conn, &driver, "git.conflicts", json!({ "sessionId": "sess-git", "path": "README.md" })).unwrap();
        assert_eq!(conflicts["operation"], "merge");
        assert!(conflicts["merge"]["conflicted"].as_array().unwrap().iter().any(|p| p == "README.md"));
        assert_eq!(conflicts["conflictFile"]["path"], "README.md");
        assert!(!conflicts.to_string().contains(repo.to_str().unwrap()), "git.conflicts leaked host path");

        let aborted = dispatch_req(&host, &conn, &driver, "git.abortMerge", json!({ "sessionId": "sess-git" })).unwrap();
        assert_eq!(aborted["aborted"], "merge");
        let after = dispatch_req(&host, &conn, &driver, "git.conflicts", json!({ "sessionId": "sess-git" })).unwrap();
        assert!(after["operation"].is_null());
        assert!(after["merge"].is_null());
    }

    struct SendCaptureOwner {
        build: crate::local_runtime::client::Build,
        sent_prompts: Mutex<Vec<String>>,
    }

    impl super::super::Owner for SendCaptureOwner {
        fn attachment(&self) -> Result<crate::local_runtime::client::AttachmentIdentity> {
            Ok(crate::local_runtime::client::AttachmentIdentity {
                epoch: "epoch".into(),
                lease: "lease".into(),
            })
        }
        fn mobile(
            &self,
            _: &crate::local_runtime::mobile::Actor,
            method: &str,
            params: Value,
        ) -> Result<Value> {
            if method == "send" {
                if let Some(prompt) = params["prompt"].as_str() {
                    self.sent_prompts.lock().unwrap().push(prompt.to_string());
                }
                return Ok(json!({ "queued": false, "events": [] }));
            }
            Ok(json!({}))
        }
        fn build(&self) -> &crate::local_runtime::client::Build {
            &self.build
        }
        fn disconnect(&self) {}
    }

    #[test]
    fn phase2_review_comments_reviewed_files_and_submit_to_agent() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("review-repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        index::save(&[session_entry("sess-rev", "tab-rev", &repo, None, Some("main"))]).unwrap();

        let owner = Arc::new(SendCaptureOwner {
            build: crate::local_runtime::client::Build::default(),
            sent_prompts: Mutex::new(Vec::new()),
        });
        let host = Arc::new(PhoneHost::new(|| 0));
        host.set_owner(Some(owner.clone()));
        let mut dev_driver = device(DeviceProvenance::Explicit, None);
        dev_driver.scope = DeviceScope::Driver;
        let (tx, _rx) = mpsc::channel(16);
        let conn_d = Arc::new(
            MobileConnection::new(&host, &dev_driver, host.mobile.clone(), tx, Transport::Direct, None).unwrap(),
        );

        // Path traversal in review comments & reviewed files is rejected.
        let bad_comment = dispatch_req(&host, &conn_d, &dev_driver, "review.addComment", json!({
            "sessionId": "sess-rev", "path": "../outside.rs", "side": "after",
            "startLine": 1, "endLine": 1, "lineText": "x", "note": "nope"
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &bad_comment)["error"]["code"], "path_forbidden");

        let bad_reviewed = dispatch_req(&host, &conn_d, &dev_driver, "review.setFileReviewed", json!({
            "sessionId": "sess-rev", "path": "/etc/passwd", "reviewed": true
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &bad_reviewed)["error"]["code"], "path_forbidden");

        // Add comment, list it, update it (and reject stale revision).
        let added = dispatch_req(&host, &conn_d, &dev_driver, "review.addComment", json!({
            "sessionId": "sess-rev", "path": "src/lib.rs", "side": "after",
            "startLine": 2, "endLine": 2, "lineText": "    41", "note": "Return 42 instead"
        })).unwrap();
        let cid = added["comment"]["id"].as_str().unwrap().to_string();
        let rev1 = added["comment"]["revision"].as_u64().unwrap();
        assert_eq!(added["pendingCount"], 1);

        let listed = dispatch_req(&host, &conn_d, &dev_driver, "review.listComments", json!({ "sessionId": "sess-rev" })).unwrap();
        assert_eq!(listed["comments"].as_array().unwrap().len(), 1);
        assert_eq!(listed["pendingCount"], 1);

        let updated = dispatch_req(&host, &conn_d, &dev_driver, "review.updateComment", json!({
            "sessionId": "sess-rev", "id": cid, "revision": rev1, "note": "Please return 42 instead"
        })).unwrap();
        let rev2 = updated["comment"]["revision"].as_u64().unwrap();
        assert!(rev2 > rev1);

        let stale = dispatch_req(&host, &conn_d, &dev_driver, "review.updateComment", json!({
            "sessionId": "sess-rev", "id": cid, "revision": rev1, "note": "Stale edit"
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &stale)["error"]["code"], "conflict");

        // Mark file reviewed and unreviewed.
        let marked = dispatch_req(&host, &conn_d, &dev_driver, "review.setFileReviewed", json!({
            "sessionId": "sess-rev", "path": "src/lib.rs", "reviewed": true, "fingerprint": "abc123"
        })).unwrap();
        assert_eq!(marked["files"].as_array().unwrap().len(), 1);
        assert_eq!(marked["files"][0]["path"], "src/lib.rs");
        let read_rev = dispatch_req(&host, &conn_d, &dev_driver, "review.reviewedFiles", json!({ "sessionId": "sess-rev" })).unwrap();
        assert_eq!(read_rev["files"].as_array().unwrap().len(), 1);

        // Submit pending comments to agent: formats prompt, sends to owner, marks sent.
        let submitted = dispatch_req(&host, &conn_d, &dev_driver, "review.submitToAgent", json!({
            "sessionId": "sess-rev", "tabId": "tab-rev"
        })).unwrap();
        assert_eq!(submitted["submittedCount"], 1);
        assert_eq!(submitted["pendingCount"], 0);
        let prompts = owner.sent_prompts.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        assert!(prompts[0].contains("src/lib.rs"));
        assert!(prompts[0].contains("Please return 42 instead"));
        drop(prompts);

        // Delete comment with latest revision.
        let latest_rev = submitted["comments"][0]["revision"].as_u64().unwrap();
        let deleted = dispatch_req(&host, &conn_d, &dev_driver, "review.deleteComment", json!({
            "sessionId": "sess-rev", "id": cid, "revision": latest_rev
        })).unwrap();
        assert_eq!(deleted["deletedId"], cid);
        assert_eq!(deleted["comments"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn phase2_fs_write_confinement_optimistic_mtime_and_security_invariants() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("fs-repo");
        let outside = workspace.path().join("outside");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        init_git_repo(&repo);
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, "do-not-touch").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, repo.join("escape-file")).unwrap();
            std::os::unix::fs::symlink(&outside, repo.join("escape-dir")).unwrap();
        }

        index::save(&[session_entry("sess-fs", "tab-fs", &repo, None, Some("main"))]).unwrap();
        let (host, conn_d, driver) = test_phone_connection(DeviceScope::Driver);
        let (_, conn_v, viewer) = test_phone_connection(DeviceScope::Viewer);

        let assert_code = |method: &str, params: Value, expected: &str| {
            let err = dispatch_req(&host, &conn_d, &driver, method, params).unwrap_err();
            let reply = super::super::error_response("req-fs", &err);
            assert_eq!(reply["error"]["code"], expected, "method={method} reply={reply}");
            // Never leak raw host paths in errors!
            assert!(
                !reply.to_string().contains(repo.to_str().unwrap())
                    && !reply.to_string().contains(outside.to_str().unwrap()),
                "error leaked raw host path: {reply}"
            );
        };

        // 1. Viewer scope is ALWAYS rejected on all fs write methods.
        for method in ["fs.write", "fs.mkdir", "fs.rename", "fs.delete"] {
            let err = dispatch_req(&host, &conn_v, &viewer, method, json!({ "sessionId": "sess-fs" })).unwrap_err();
            assert!(err.to_string().contains("read-only"), "{method}: {err}");
        }

        // 2. Path traversal (`../`, absolute paths) ALWAYS rejected with `path_forbidden`.
        for bad in ["../outside/pwn.txt", "src/../../outside/pwn.txt", "/tmp/pwn.txt", outside.join("pwn.txt").to_str().unwrap()] {
            assert_code("fs.write", json!({ "sessionId": "sess-fs", "path": bad, "text": "x" }), "path_forbidden");
            assert_code("fs.mkdir", json!({ "sessionId": "sess-fs", "path": bad }), "path_forbidden");
            assert_code("fs.rename", json!({ "sessionId": "sess-fs", "from": bad, "to": "README.md" }), "path_forbidden");
            assert_code("fs.rename", json!({ "sessionId": "sess-fs", "from": "README.md", "to": bad }), "path_forbidden");
            assert_code("fs.delete", json!({ "sessionId": "sess-fs", "path": bad }), "path_forbidden");
        }

        // 3. Symlink escape outside worktree ALWAYS rejected with `path_forbidden`.
        #[cfg(unix)]
        {
            assert_code("fs.write", json!({ "sessionId": "sess-fs", "path": "escape-file", "text": "pwned" }), "path_forbidden");
            assert_code("fs.write", json!({ "sessionId": "sess-fs", "path": "escape-dir/pwn.txt", "text": "pwned" }), "path_forbidden");
            assert_code("fs.mkdir", json!({ "sessionId": "sess-fs", "path": "escape-dir/sub" }), "path_forbidden");
            assert_code("fs.rename", json!({ "sessionId": "sess-fs", "from": "README.md", "to": "escape-dir/moved.md" }), "path_forbidden");
            assert_eq!(std::fs::read_to_string(&secret).unwrap(), "do-not-touch");
        }

        // 4. Oversized payload rejected with `too_large`.
        let huge = "a".repeat(super::super::phase2_review_fs::FS_WRITE_MAX_BYTES + 1);
        assert_code("fs.write", json!({ "sessionId": "sess-fs", "path": "big.txt", "text": huge }), "too_large");

        // 5. Optimistic `expectedMtimeMs` concurrency & CRUD happy path.
        let created = dispatch_req(&host, &conn_d, &driver, "fs.write", json!({
            "sessionId": "sess-fs", "path": "nested/new.txt", "text": "v1\n",
            "expectedMtimeMs": null, "createParents": true
        })).unwrap();
        assert_eq!(created["path"], "nested/new.txt");
        let mtime1 = created["mtimeMs"].as_u64().expect("mtimeMs returned");
        assert!(!created.to_string().contains(repo.to_str().unwrap()));

        // Creating again with `expectedMtimeMs: null` returns `conflict`.
        assert_code("fs.write", json!({
            "sessionId": "sess-fs", "path": "nested/new.txt", "text": "v2\n", "expectedMtimeMs": null
        }), "conflict");

        // Stale `expectedMtimeMs` returns `conflict`.
        assert_code("fs.write", json!({
            "sessionId": "sess-fs", "path": "nested/new.txt", "text": "v2\n", "expectedMtimeMs": mtime1.saturating_sub(5_000)
        }), "conflict");

        // Matching `expectedMtimeMs` succeeds.
        let updated = dispatch_req(&host, &conn_d, &driver, "fs.write", json!({
            "sessionId": "sess-fs", "path": "nested/new.txt", "text": "v2\n", "expectedMtimeMs": mtime1
        })).unwrap();
        assert_eq!(updated["size"], 3);
        assert_eq!(std::fs::read_to_string(repo.join("nested/new.txt")).unwrap(), "v2\n");

        // `fs.mkdir`, `fs.rename`, `fs.delete` inside worktree.
        let mk = dispatch_req(&host, &conn_d, &driver, "fs.mkdir", json!({ "sessionId": "sess-fs", "path": "a/b/c", "recursive": true })).unwrap();
        assert_eq!(mk["path"], "a/b/c");
        assert_eq!(mk["created"], true);

        let ren = dispatch_req(&host, &conn_d, &driver, "fs.rename", json!({ "sessionId": "sess-fs", "from": "nested/new.txt", "to": "a/b/c/moved.txt" })).unwrap();
        assert_eq!(ren["from"], "nested/new.txt");
        assert_eq!(ren["to"], "a/b/c/moved.txt");

        let del = dispatch_req(&host, &conn_d, &driver, "fs.delete", json!({ "sessionId": "sess-fs", "path": "a", "recursive": true })).unwrap();
        assert_eq!(del["path"], "a");
        assert_eq!(del["deleted"], true);
        assert!(!repo.join("a").exists());
    }

    #[test]
    fn phase2_issues_pipeline_and_sessions_create_issue() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("issues-repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let proj = store::projects::add(repo.to_str().unwrap()).unwrap();
        let proj_id = store::projects::public_id(&proj.path);

        // `sessions.create` accepts `issue` param and rejects unknown fields.
        let create_with_issue: SessionCreateParams = serde_json::from_value(json!({
            "projectId": proj_id,
            "useWorktree": true,
            "agent": "claude",
            "text": "Fix PRO-636",
            "issue": {
                "provider": "linear",
                "id": "uuid-636",
                "identifier": "PRO-636",
                "title": "Multi-tracker issues",
                "url": "https://linear.app/procyon/issue/PRO-636"
            }
        })).unwrap();
        assert_eq!(create_with_issue.issue.as_ref().unwrap().identifier, "PRO-636");

        // Index a session linked to an issue and test `issues.claims`.
        let mut linked = session_entry("sess-iss", "tab-iss", &repo, None, Some("feat/pro-636"));
        linked.project_path = proj.path.clone();
        linked.issue = create_with_issue.issue;
        index::save(&[linked]).unwrap();

        let (host, conn_d, driver) = test_phone_connection(DeviceScope::Driver);
        let (_, conn_v, viewer) = test_phone_connection(DeviceScope::Viewer);

        let claims = dispatch_req(&host, &conn_v, &viewer, "issues.claims", json!({ "provider": "linear", "projectId": proj_id })).unwrap();
        assert_eq!(claims["available"], true);
        let arr = claims["claims"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["issue"]["identifier"], "PRO-636");
        assert_eq!(arr[0]["sessionId"], "sess-iss");
        assert!(!claims.to_string().contains(&proj.path), "claims leaked host path");

        // Jira writes are permitted through RPC (fail with `forbidden` when Jira is not connected, never `unsupported`).
        crate::issues::jira::with_jira_credentials(None, || {
            for (method, params) in [
                ("issues.create", json!({ "provider": "jira", "title": "New Jira issue", "teamId": "ENG" })),
                ("issues.update", json!({ "provider": "jira", "id": "ENG-1", "title": "Updated Jira issue" })),
                ("issues.comment", json!({ "provider": "jira", "id": "ENG-1", "body": "Jira comment" })),
                ("issues.commentEdit", json!({ "provider": "jira", "id": "ENG-1", "commentId": "10", "body": "Edited" })),
                ("issues.commentDelete", json!({ "provider": "jira", "id": "ENG-1", "commentId": "10" })),
            ] {
                let err = dispatch_req(&host, &conn_d, &driver, method, params).unwrap_err();
                assert_eq!(super::super::error_response("1", &err)["error"]["code"], "forbidden", "{method}");
            }
        });

        // A new project is in Trial: a phone cannot turn automatic merge on for it, and the refusal changes nothing.
        let before = store::projects::issue_pipeline_settings(&proj.path).unwrap();
        assert!(before.in_trial());
        let held = dispatch_req(&host, &conn_d, &driver, "pipeline.configure", json!({ "projectId": proj_id, "autoMerge": true, "maxRounds": 5 })).unwrap_err();
        let held = super::super::error_response("1", &held);
        assert_eq!((held["error"]["code"].as_str(), held["error"]["message"].as_str()), (Some("conflict"), Some("This project is in Trial. Leave Trial first.")));
        assert_eq!(store::projects::issue_pipeline_settings(&proj.path).unwrap(), before);
        let other = dispatch_req(&host, &conn_d, &driver, "pipeline.configure", json!({ "projectId": proj_id, "maxRounds": 4 })).unwrap();
        assert_eq!(other["settings"]["fixChecks"], json!({ "enabled": true, "maxRounds": 3, "rerunFirst": true }), "what the app does unless the project turns it off, always said");
        assert_eq!((&other["settings"]["trial"], &other["settings"]["autoMerge"], &other["settings"]["maxRounds"]), (&json!(true), &json!(false), &json!(4)));
        store::projects::leave_trial(&proj.path).unwrap();

        // `pipeline.configure` updates project settings cleanly via `projectId` and `pipeline.status` never leaks `projectPath`.
        let configured = dispatch_req(&host, &conn_d, &driver, "pipeline.configure", json!({
            "projectId": proj_id,
            "enabled": true,
            "autoMerge": true,
            "maxRounds": 3,
            "mergeMethod": "squash"
        })).unwrap();
        assert_eq!(configured["settings"]["enabled"], true);
        assert_eq!(configured["settings"]["autoMerge"], true);
        assert_eq!(configured["settings"]["maxRounds"], 3);
        assert_eq!(configured["settings"]["mergeMethod"], "squash");

        let status = dispatch_req(&host, &conn_v, &viewer, "pipeline.status", json!({ "projectId": proj_id })).unwrap();
        assert_eq!(status["settings"]["enabled"], true);
        assert!(!status.to_string().contains(&proj.path), "pipeline.status leaked host path");
    }

    #[test]
    fn phase2_ssh_fleet_and_host_to_host_transfer() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("transfer-repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        index::save(&[session_entry("sess-tx", "tab-tx", &repo, None, Some("main"))]).unwrap();

        // Write a paired machine fixture containing sensitive host SSH paths that MUST NOT leak.
        let home_root = store::root().unwrap();
        store::write_json(&home_root.join("machines.json"), &json!({
            "v": 1,
            "machines": [{
                "machineId": "mach-linux-1",
                "name": "GPU Box",
                "os": "linux",
                "version": "0.2.60",
                "publicKeyB64": "AAAA",
                "directEndpoints": [],
                "route": "auto",
                "pairedAt": 1700000000000i64,
                "lastSeenAt": 1700000001000i64,
                "ssh": {
                    "target": "dev@gpu.example.internal",
                    "sshPort": 2222,
                    "identityFile": "/Users/secret/.ssh/id_ed25519",
                    "remotePort": 6768,
                    "configPath": "/Users/secret/.ssh/custom_config"
                }
            }]
        })).unwrap();

        let (host, conn_d, driver) = test_phone_connection(DeviceScope::Driver);
        let (_, conn_v, viewer) = test_phone_connection(DeviceScope::Viewer);

        // `sshFleet.list` returns paired machines without leaking raw host identity/config paths.
        let fleet = dispatch_req(&host, &conn_v, &viewer, "sshFleet.list", json!({ "includeDiscovered": false })).unwrap();
        let fleet_str = fleet.to_string();
        assert_eq!(fleet["pairedMachines"].as_array().unwrap().len(), 1);
        assert_eq!(fleet["pairedMachines"][0]["machineId"], "mach-linux-1");
        assert_eq!(fleet["pairedMachines"][0]["hasSsh"], true);
        assert_eq!(fleet["pairedMachines"][0]["sshTarget"], "dev@gpu.example.internal");
        assert!(!fleet_str.contains("/Users/secret"), "sshFleet.list leaked host path: {fleet_str}");

        // `transfer.targets` lists target without leaking session cwd.
        let targets = dispatch_req(&host, &conn_v, &viewer, "transfer.targets", json!({ "sessionId": "sess-tx" })).unwrap();
        assert_eq!(targets["sourceProjectName"], "transfer-repo");
        assert_eq!(targets["sourceBranch"], "main");
        assert_eq!(targets["targets"][0]["id"], "mach-linux-1");
        assert_eq!(targets["targets"][0]["kind"], "ssh_machine");
        assert!(!targets.to_string().contains(repo.to_str().unwrap()), "transfer.targets leaked host path");

        // `transfer.start` executes on host (never streams raw bundle to phone) & `transfer.status` / `transfer.cancel` track it.
        let started = dispatch_req(&host, &conn_d, &driver, "transfer.start", json!({
            "sessionId": "sess-tx",
            "targetId": "mach-linux-1",
            "includeConversation": true
        })).unwrap();
        let tid = started["transfer"]["transferId"].as_str().unwrap().to_string();
        assert_eq!(started["transfer"]["targetId"], "mach-linux-1");
        assert_eq!(started["transfer"]["projectName"], "transfer-repo");
        assert!(started["transfer"].get("dataB64").is_none(), "raw bundle must never be sent to phone");
        assert!(!started.to_string().contains(repo.to_str().unwrap()), "transfer.start leaked host path");

        let status = dispatch_req(&host, &conn_v, &viewer, "transfer.status", json!({ "transferId": tid })).unwrap();
        assert_eq!(status["transfer"]["transferId"], tid);

        // Invalid transferId rejected.
        let bad_cancel = dispatch_req(&host, &conn_d, &driver, "transfer.cancel", json!({ "transferId": "../bad" })).unwrap_err();
        assert_eq!(super::super::error_response("1", &bad_cancel)["error"]["code"], "invalid_params");

        let cancelled = dispatch_req(&host, &conn_d, &driver, "transfer.cancel", json!({ "transferId": tid })).unwrap();
        assert_eq!(cancelled["transferId"], tid);
    }

    // -----------------------------------------------------------------------
    // Phase 3 Tests (PRO-638, PRO-639, PRO-640)
    // -----------------------------------------------------------------------

    struct RealRuntimeOwner {
        manager: crate::session::SessionManager,
        lifetime: Arc<crate::local_runtime::Lifetime>,
        lease: String,
        build: crate::local_runtime::client::Build,
    }

    impl super::super::Owner for RealRuntimeOwner {
        fn attachment(&self) -> Result<crate::local_runtime::client::AttachmentIdentity> {
            Ok(crate::local_runtime::client::AttachmentIdentity {
                epoch: self.lifetime.epoch().into(),
                lease: self.lease.clone(),
            })
        }
        fn mobile(
            &self,
            actor: &crate::local_runtime::mobile::Actor,
            method: &str,
            mut params: Value,
        ) -> Result<Value> {
            params["actor"] = serde_json::to_value(actor)?;
            crate::local_runtime::mobile::execute(&self.manager, &self.lifetime, method, params)
        }
        fn build(&self) -> &crate::local_runtime::client::Build {
            &self.build
        }
        fn disconnect(&self) {}
    }

    fn real_phone_fixture(
        scope: DeviceScope,
    ) -> (
        Arc<PhoneHost>,
        Arc<MobileConnection>,
        DeviceEntry,
        crate::session::SessionManager,
        Arc<crate::sink::BroadcastSink>,
        mpsc::Receiver<Value>,
    ) {
        let root = store::root().unwrap();
        let dev_id = format!("dev-p3-{}", Uuid::new_v4());
        let mut dev = device(DeviceProvenance::Explicit, None);
        dev.id = dev_id.clone();
        dev.scope = scope;
        let scope_str = match scope {
            DeviceScope::Driver => "driver",
            DeviceScope::Viewer => "viewer",
            DeviceScope::Session => "session",
        };
        store::write_json(
            &root.join("devices.json"),
            &json!({
                "devices": [{
                    "id": dev_id,
                    "label": "Test Phone",
                    "platform": "ios",
                    "token": dev.token,
                    "scope": scope_str,
                    "provenance": "explicit",
                    "bindingGeneration": 0,
                    "createdAt": index::now()
                }]
            }),
        )
        .unwrap();

        let sink = Arc::new(crate::sink::BroadcastSink::new(256));
        let manager = crate::session::SessionManager::new(
            sink.clone(),
            Arc::new(crate::sink::NoObserver),
            Arc::new(crate::harness::host::Host::new()),
            Arc::new(crate::pty::Terminals::new()),
            Arc::new(Default::default()),
            Arc::new(Default::default()),
            crate::hooks::prepare_control().unwrap(),
        );
        let lifetime = crate::local_runtime::Lifetime::new(std::time::Duration::from_secs(60));
        let lease = lifetime.hold().unwrap();
        let owner = Arc::new(RealRuntimeOwner {
            manager: manager.clone(),
            lifetime,
            lease,
            build: current_runtime(),
        });
        let host = Arc::new(PhoneHost::new(|| 0));
        host.configure(sink.clone()).unwrap();
        host.set_owner(Some(owner));
        let (tx, rx) = mpsc::channel(super::super::OUTBOUND_QUEUE);
        let conn = Arc::new(
            MobileConnection::new(&host, &dev, host.mobile.clone(), tx, Transport::Direct, None).unwrap(),
        );
        (host, conn, dev, manager, sink, rx)
    }

    #[test]
    fn phase3_capabilities_and_viewer_vs_driver_scope_enforcement() {
        use super::super::allowed_method;

        let _home = crate::store::temp_home();
        // Current runtime advertises swarmOrchestration and automations unconditionally,
        // and botsManage ONLY when Bots is switched on.
        let caps_off = capabilities_for(&current_runtime(), false);
        assert!(caps_off.get("botsManage").is_none(), "botsManage must be hidden when Bots is off");
        assert_eq!(caps_off["swarmOrchestration"], 1);
        assert_eq!(caps_off["automations"], 1);

        let caps_on = capabilities_for(&current_runtime(), true);
        assert_eq!(caps_on["botsManage"], 1);
        assert_eq!(caps_on["swarmOrchestration"], 1);
        assert_eq!(caps_on["automations"], 1);

        for flag in ["botsManage", "swarmOrchestration", "automations"] {
            assert!(
                capabilities_for(&runtime_of(Some("0.2.22"), None), true).get(flag).is_none(),
                "older runtime must not advertise {flag}"
            );
        }

        // All 20 Phase 3 Viewer methods are allowed for both Viewer and Driver.
        let viewer_methods = [
            "bots.templates", "bots.suggestions", "bots.memory", "bots.brief",
            "bots.handoffs", "bots.spend", "bots.chatApps", "bots.quietHours",
            "swarm.overview", "swarm.board", "swarm.members", "swarm.subscribe", "swarm.unsubscribe",
            "runs.list", "runs.get", "runs.pieces",
            "automations.list", "automations.get", "automations.runs", "residents.list",
        ];
        for method in viewer_methods {
            assert!(allowed_method(DeviceScope::Viewer, method), "{method} must be allowed for Viewer");
            assert!(allowed_method(DeviceScope::Driver, method), "{method} must be allowed for Driver");
        }

        // All 42 Phase 3 Driver methods are strictly refused to Viewer at allowlist AND dispatch.
        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        let driver_methods = [
            "bots.create", "bots.update", "bots.delete", "bots.move", "bots.resumeAll",
            "bots.writeRole", "bots.writeMemory", "bots.writeBrief",
            "bots.dutyCreate", "bots.dutyUpdate", "bots.dutyDelete", "bots.dutyToggle", "bots.dutyRunNow",
            "bots.itemGive", "bots.itemComment", "bots.itemStop", "bots.itemResend", "bots.itemReopen",
            "bots.handoffAction", "bots.chatAppUpdate", "bots.setQuietHours",
            "bots.fixDismiss", "bots.checkInNow", "bots.checkInCancel",
            "swarm.postMessage", "swarm.addWorker", "swarm.switchModel", "swarm.killWorker", "swarm.setTitle",
            "runs.create", "runs.approvePlan", "runs.rejectPlan", "runs.retryPiece",
            "runs.sendBackPiece", "runs.takeOverPiece", "runs.widenScope", "runs.merge", "runs.cancel",
            "automations.create", "automations.update", "automations.delete",
            "automations.setEnabled", "automations.runNow",
            "residents.update", "residents.setEnabled",
        ];
        for method in driver_methods {
            assert!(!allowed_method(DeviceScope::Viewer, method), "{method} must be refused to Viewer");
            assert!(allowed_method(DeviceScope::Driver, method), "{method} must be allowed for Driver");
            let err = dispatch_req(&host, &conn, &viewer, method, json!({})).unwrap_err();
            assert!(
                err.to_string().contains("read-only"),
                "{method} must enforce require_driver at dispatch, got: {err}"
            );
        }
    }

    #[test]
    fn phase3_bots_authoring_conflicts_and_redaction_round_trip() {
        let _home = store::temp_home();
        let mut settings = store::settings::load();
        settings.experimental.bots = true;
        store::settings::save(&settings).unwrap();

        let (host, conn_d, driver, _mgr, _sink, _rx) = real_phone_fixture(DeviceScope::Driver);
        let home_str = store::root().unwrap().to_string_lossy().to_string();

        // 1. Templates listing
        let templates = dispatch_req(&host, &conn_d, &driver, "bots.templates", json!({})).unwrap();
        assert!(templates["templates"].as_array().unwrap().len() >= 5);

        // 2. Create bot with custom quiet hours
        let created = dispatch_req(&host, &conn_d, &driver, "bots.create", json!({
            "roleTemplateId": "cto",
            "name": "Nova",
            "quietHours": { "from": "22:00", "to": "07:00" }
        })).unwrap();
        let bot_id = created["bot"]["id"].as_str().unwrap().to_string();
        assert_eq!(created["bot"]["name"], "Nova");
        assert_eq!(created["quietHours"]["from"], "22:00");

        // 3. Quiet hours read & update
        let qh = dispatch_req(&host, &conn_d, &driver, "bots.quietHours", json!({ "id": bot_id })).unwrap();
        assert_eq!(qh["quietHours"]["from"], "22:00");
        let qh_cleared = dispatch_req(&host, &conn_d, &driver, "bots.setQuietHours", json!({
            "id": bot_id, "quietHours": null
        })).unwrap();
        assert!(qh_cleared["quietHours"].is_null());

        // 4. Memory read: zero host path leaks + hash & mtimeMs present
        let mem = dispatch_req(&host, &conn_d, &driver, "bots.memory", json!({ "id": bot_id })).unwrap();
        assert!(!mem.to_string().contains(&home_str), "bots.memory leaked host path: {mem}");
        assert_eq!(mem["role"]["path"], "ROLE.md");
        let role_hash = mem["role"]["hash"].as_str().unwrap().to_string();

        // 5. Role write with optimistic conflict detection
        let stale_role = dispatch_req(&host, &conn_d, &driver, "bots.writeRole", json!({
            "id": bot_id, "text": "# Updated Role\n", "expectedHash": "wrong-hash"
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &stale_role)["error"]["code"], "conflict");

        let ok_role = dispatch_req(&host, &conn_d, &driver, "bots.writeRole", json!({
            "id": bot_id, "text": "# Updated Role\n", "expectedHash": role_hash
        })).unwrap();
        assert!(ok_role["hash"].as_str().is_some());

        // 6. Memory full edit + optimistic conflict detection
        let mem_written = dispatch_req(&host, &conn_d, &driver, "bots.writeMemory", json!({
            "id": bot_id, "place": "bot", "text": "- 2026-12-11 Ship Phase 3\n"
        })).unwrap();
        let mem_hash = mem_written["hash"].as_str().unwrap().to_string();
        let stale_mem = dispatch_req(&host, &conn_d, &driver, "bots.writeMemory", json!({
            "id": bot_id, "place": "bot", "text": "overwrite", "expectedHash": "stale-hash"
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &stale_mem)["error"]["code"], "conflict");
        let mem_written2 = dispatch_req(&host, &conn_d, &driver, "bots.writeMemory", json!({
            "id": bot_id, "place": "bot", "text": "- 2026-12-11 Ship Phase 3 cleanly\n", "expectedHash": mem_hash
        })).unwrap();
        assert!(mem_written2["text"].as_str().unwrap().contains("cleanly"));

        // 7. Team brief read & write with optimistic conflict detection
        let brief1 = dispatch_req(&host, &conn_d, &driver, "bots.brief", json!({})).unwrap();
        let brief_hash = brief1["hash"].as_str().unwrap().to_string();
        let brief_saved = dispatch_req(&host, &conn_d, &driver, "bots.writeBrief", json!({
            "text": "Always run tests before merging.", "expectedHash": brief_hash
        })).unwrap();
        assert_eq!(brief_saved["text"].as_str().unwrap().trim(), "Always run tests before merging.");
        let stale_brief = dispatch_req(&host, &conn_d, &driver, "bots.writeBrief", json!({
            "text": "Stale edit", "expectedHash": "stale-brief-hash"
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &stale_brief)["error"]["code"], "conflict");

        // 8. Duties CRUD (sanitized: zero projectPath)
        let now_iso = Utc::now().to_rfc3339();
        let duty_created = dispatch_req(&host, &conn_d, &driver, "bots.dutyCreate", json!({
            "id": bot_id,
            "input": {
                "name": "Daily standup",
                "prompt": "Summarize merged PRs.",
                "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0, "timezone": "UTC", "dtstart": now_iso },
                "enabled": false
            }
        })).unwrap();
        let duty_id = duty_created["duty"]["id"].as_str().unwrap().to_string();
        assert!(duty_created["duty"].get("projectPath").is_none(), "duty leaked projectPath");
        assert!(!duty_created.to_string().contains(&home_str));

        let duty_toggled = dispatch_req(&host, &conn_d, &driver, "bots.dutyToggle", json!({
            "id": bot_id, "dutyId": duty_id, "enabled": true
        })).unwrap();
        assert_eq!(duty_toggled["duty"]["enabled"], true);

        let duty_deleted = dispatch_req(&host, &conn_d, &driver, "bots.dutyDelete", json!({
            "id": bot_id, "dutyId": duty_id
        })).unwrap();
        assert_eq!(duty_deleted["deleted"], true);

        // 9. Chat apps (redacted, zero tokens), spend, handoffs, resumeAll, delete
        let apps = dispatch_req(&host, &conn_d, &driver, "bots.chatApps", json!({ "id": bot_id })).unwrap();
        assert_eq!(apps["botId"], bot_id);
        assert!(apps["services"].as_array().unwrap().len() >= 2);
        let spend = dispatch_req(&host, &conn_d, &driver, "bots.spend", json!({ "id": bot_id })).unwrap();
        assert_eq!(spend["bots"].as_array().unwrap().len(), 1);
        let handoffs = dispatch_req(&host, &conn_d, &driver, "bots.handoffs", json!({ "id": bot_id })).unwrap();
        assert!(handoffs["handoffs"].is_array());
        let resumed = dispatch_req(&host, &conn_d, &driver, "bots.resumeAll", json!({})).unwrap();
        assert!(resumed["bots"].is_array());
        let deleted = dispatch_req(&host, &conn_d, &driver, "bots.delete", json!({ "id": bot_id })).unwrap();
        assert_eq!(deleted["deleted"], true);
    }

    #[test]
    fn phase3_swarm_board_pagination_coalescing_and_runs_sanitization() {
        let _home = store::temp_home();
        let (host, conn_d, driver, manager, sink, _rx) = real_phone_fixture(DeviceScope::Driver);

        // Seed the coordinator session/tab in the index so live model switching validates against it.
        let coord_session: SessionEntry = serde_json::from_value(json!({
            "id": "sess-swarm-1",
            "projectPath": "/Users/secret/private-workspace",
            "cwd": "/Users/secret/private-workspace",
            "title": "Phase 3 Swarm",
            "created": "2026-01-01T00:00:00Z",
            "modified": "2026-01-01T00:00:00Z",
            "tabs": [{
                "id": "tab-coord-1",
                "harness": "claude",
                "model": "claude-opus-4-6",
                "created": "2026-01-01T00:00:00Z"
            }]
        }))
        .unwrap();
        index::save(&[coord_session]).unwrap();

        // Create a swarm via SwarmHost and bind it to a session.
        let swarm_host = manager.swarm_host();
        let snap = swarm_host
            .manager()
            .create_swarm_with_options(
                "Phase 3 Swarm",
                "Ship live swarm mobile parity",
                "/Users/secret/private-workspace",
                Some("gemini-4-neon".into()),
                Some("sess-swarm-1".into()),
                Some("tab-coord-1".into()),
            )
            .unwrap();
        let swarm_id = snap.swarm_id.clone();

        // `swarm.overview` resolves by sessionId and strips raw host paths.
        let overview = dispatch_req(&host, &conn_d, &driver, "swarm.overview", json!({ "sessionId": "sess-swarm-1" })).unwrap();
        assert_eq!(overview["swarm"]["swarmId"], swarm_id);
        assert!(!overview.to_string().contains("/Users/secret/private-workspace"));

        // `swarm.setTitle` updates title cleanly.
        let renamed = dispatch_req(&host, &conn_d, &driver, "swarm.setTitle", json!({
            "swarmId": swarm_id, "title": "Renamed Swarm"
        })).unwrap();
        assert_eq!(renamed["title"], "Renamed Swarm");

        // Post 5 messages and verify cursor pagination (`since` + `limit` + `hasMore` + `nextSince`).
        for i in 1..=5 {
            dispatch_req(&host, &conn_d, &driver, "swarm.postMessage", json!({
                "swarmId": swarm_id,
                "text": format!("msg-{i}"),
                "channel": if i % 2 == 0 { "even" } else { "odd" }
            })).unwrap();
        }
        let page1 = dispatch_req(&host, &conn_d, &driver, "swarm.board", json!({
            "swarmId": swarm_id, "since": 0, "limit": 2
        })).unwrap();
        assert_eq!(page1["messages"].as_array().unwrap().len(), 2);
        assert_eq!(page1["hasMore"], true);
        let cursor1 = page1["nextSince"].as_u64().unwrap();
        let page2 = dispatch_req(&host, &conn_d, &driver, "swarm.board", json!({
            "swarmId": swarm_id, "since": cursor1, "limit": 10
        })).unwrap();
        assert_eq!(page2["messages"].as_array().unwrap().len(), 3);
        assert_eq!(page2["hasMore"], false);

        // `swarm.members` & `swarm.switchModel`
        let members = dispatch_req(&host, &conn_d, &driver, "swarm.members", json!({ "swarmId": swarm_id })).unwrap();
        assert_eq!(members["members"].as_array().unwrap().len(), 1);
        assert!(members["members"][0].get("worktreePath").is_none());
        let switched = dispatch_req(&host, &conn_d, &driver, "swarm.switchModel", json!({
            "swarmId": swarm_id, "name": "coordinator", "model": "claude-sonnet-4-6"
        })).unwrap();
        assert_eq!(switched["member"]["desiredModel"], "claude-sonnet-4-6");

        // `swarm.subscribe` + rapid burst coalescing: 250 swarm events + 150 run events
        // MUST collapse into exactly 1 `swarm.changed` and 1 `runs.changed` without
        // ever overflowing the 128-message outbound queue!
        let _ = conn_d.invalidations().take();
        let sub = dispatch_req(&host, &conn_d, &driver, "swarm.subscribe", json!({ "swarmId": swarm_id })).unwrap();
        let sub_id = sub["subscriptionId"].as_str().unwrap().to_string();
        assert_eq!(sub["swarmId"], swarm_id);

        let event_sink: &dyn crate::sink::EventSink = sink.as_ref();
        for i in 0..250 {
            event_sink.emit(crate::swarm_board::SWARM_BOARD_EVENT, &json!({ "swarmId": swarm_id, "seq": i }));
        }
        for i in 0..150 {
            event_sink.emit(crate::orchestration::RUN_EVENT, &json!({ "id": format!("run-{i}") }));
        }
        assert!(conn_d.check_buffer().is_ok(), "rapid swarm/run bursts must never overflow outbound queue");
        let coalesced = conn_d.invalidations().take();
        let methods: Vec<&str> = coalesced.iter().filter_map(|v| v["method"].as_str()).collect();
        assert_eq!(methods, vec!["swarm.changed", "runs.changed"]);

        let unsub = dispatch_req(&host, &conn_d, &driver, "swarm.unsubscribe", json!({ "subscriptionId": sub_id })).unwrap();
        assert_eq!(unsub["removed"], true);

        // `runs.list` & `runs.get` (missing sessionId returns null)
        let runs = dispatch_req(&host, &conn_d, &driver, "runs.list", json!({})).unwrap();
        assert!(runs["runs"].is_array());
        let none_run = dispatch_req(&host, &conn_d, &driver, "runs.get", json!({ "sessionId": "sess-no-run" })).unwrap();
        assert!(none_run["run"].is_null());
    }

    #[test]
    fn phase3_automations_and_residents_round_trip() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("auto-repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let proj = store::projects::add(repo.to_str().unwrap()).unwrap();
        let proj_id = store::projects::public_id(&proj.path);

        let (host, conn_d, driver, _mgr, _sink, _rx) = real_phone_fixture(DeviceScope::Driver);
        let now_iso = Utc::now().to_rfc3339();

        // Create standalone automation via opaque `projectId` (never raw `projectPath`).
        let created = dispatch_req(&host, &conn_d, &driver, "automations.create", json!({
            "input": {
                "name": "Nightly audit",
                "enabled": false,
                "projectId": proj_id,
                "harness": "claude",
                "prompt": "Check for regressions.",
                "workspace": "newWorktree",
                "schedule": {
                    "kind": "preset",
                    "preset": "daily",
                    "hour": 2,
                    "minute": 30,
                    "timezone": "UTC",
                    "dtstart": now_iso
                }
            }
        })).unwrap();
        let auto_id = created["automation"]["id"].as_str().unwrap().to_string();
        assert_eq!(created["automation"]["name"], "Nightly audit");
        assert_eq!(created["automation"]["projectId"], proj_id);
        assert_eq!(created["automation"]["projectName"], "auto-repo");
        assert!(created["automation"].get("projectPath").is_none());
        assert!(!created.to_string().contains(&proj.path));

        // List, get, runs, setEnabled, update, delete
        let listed = dispatch_req(&host, &conn_d, &driver, "automations.list", json!({})).unwrap();
        assert_eq!(listed["automations"].as_array().unwrap().len(), 1);
        let fetched = dispatch_req(&host, &conn_d, &driver, "automations.get", json!({ "id": auto_id })).unwrap();
        assert_eq!(fetched["automation"]["id"], auto_id);
        let runs = dispatch_req(&host, &conn_d, &driver, "automations.runs", json!({ "id": auto_id })).unwrap();
        assert!(runs["runs"].as_array().unwrap().is_empty());

        let toggled = dispatch_req(&host, &conn_d, &driver, "automations.setEnabled", json!({
            "id": auto_id, "enabled": true
        })).unwrap();
        assert_eq!(toggled["automation"]["enabled"], true);

        // The phone's form has no Autopilot switches: a save without them leaves the saved ones on.
        crate::store::automations::update(&auto_id, |value| {
            value.pipeline = Some(crate::issue_pipeline::LaunchOptions { auto_merge: true, resolve_conflicts: true, ..Default::default() });
            Ok(())
        }).unwrap();
        let mut edit = json!({
            "name": "Nightly audit, renamed", "enabled": true, "projectId": proj_id, "harness": "claude", "prompt": "Check for regressions.",
            "workspace": "newWorktree",
            "schedule": { "kind": "preset", "preset": "daily", "hour": 2, "minute": 30, "timezone": "UTC", "dtstart": now_iso }
        });
        let renamed = dispatch_req(&host, &conn_d, &driver, "automations.update", json!({ "id": auto_id, "input": edit })).unwrap();
        assert_eq!(renamed["automation"]["name"], "Nightly audit, renamed");
        assert_eq!(renamed["automation"]["pipeline"]["autoMerge"], true);
        assert_eq!(renamed["automation"]["pipeline"]["resolveConflicts"], true);
        edit["pipeline"] = Value::Null;
        let cleared = dispatch_req(&host, &conn_d, &driver, "automations.update", json!({ "id": auto_id, "input": edit })).unwrap();
        assert!(cleared["automation"].get("pipeline").is_none_or(Value::is_null), "said outright, off is off");

        let deleted = dispatch_req(&host, &conn_d, &driver, "automations.delete", json!({ "id": auto_id })).unwrap();
        assert_eq!(deleted["deleted"], true);

        // Residents list, setEnabled, update
        let res_list = dispatch_req(&host, &conn_d, &driver, "residents.list", json!({})).unwrap();
        assert!(res_list["residents"].as_array().unwrap().len() >= 2);
        let res_id = res_list["residents"][0]["id"].as_str().unwrap().to_string();
        let res_off = dispatch_req(&host, &conn_d, &driver, "residents.setEnabled", json!({
            "id": res_id, "enabled": false
        })).unwrap();
        assert_eq!(res_off["resident"]["enabled"], false);
        let res_upd = dispatch_req(&host, &conn_d, &driver, "residents.update", json!({
            "id": res_id, "name": "Steward Prime", "enabled": true
        })).unwrap();
        assert_eq!(res_upd["resident"]["name"], "Steward Prime");
        assert_eq!(res_upd["resident"]["enabled"], true);
    }

    #[test]
    fn phase4_capabilities_and_viewer_vs_driver_scope_enforcement() {
        use super::super::allowed_method;

        let _home = crate::store::temp_home();
        let caps = capabilities_for(&current_runtime(), false);
        for flag in [
            "artifacts",
            "customizations",
            "hostAdmin",
            "voiceDuplex",
            "statsResources",
            "previewsSnapshots",
        ] {
            assert_eq!(caps[flag], 1, "current runtime must advertise {flag}: 1");
            assert!(
                capabilities_for(&runtime_of(Some("0.2.22"), None), true).get(flag).is_none(),
                "older runtime must not advertise {flag}"
            );
        }

        // All 17 Phase 4 Viewer methods are allowed for both Viewer and Driver.
        let viewer_methods = [
            "artifacts.list",
            "artifacts.get",
            "teamArtifacts.list",
            "teamArtifacts.get",
            "customizations.list",
            "actions.list",
            "actions.states",
            "setup.status",
            "accounts.list",
            "devices.list",
            "updater.status",
            "voice.status",
            "stats.usage",
            "status.quotas",
            "status.resources",
            "ports.list",
            "visual.snapshot",
        ];
        for method in viewer_methods {
            assert!(allowed_method(DeviceScope::Viewer, method), "{method} must be allowed for Viewer");
            assert!(allowed_method(DeviceScope::Driver, method), "{method} must be allowed for Driver");
        }

        // All 14 Phase 4 Driver methods are strictly refused to Viewer at allowlist AND dispatch.
        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        let driver_methods = [
            "customizations.setEnabled",
            "mcp.probe",
            "actions.run",
            "setup.rerun",
            "accounts.setDefault",
            "accounts.setAutoSwitch",
            "devices.revoke",
            "updater.install",
            "voice.start",
            "voice.stop",
            "voice.interrupt",
            "voice.sendAudioChunk",
            "voice.ttsSynthesize",
            "status.killProcess",
        ];
        for method in driver_methods {
            assert!(!allowed_method(DeviceScope::Viewer, method), "{method} must be refused to Viewer");
            assert!(allowed_method(DeviceScope::Driver, method), "{method} must be allowed for Driver");
            let err = dispatch_req(&host, &conn, &viewer, method, json!({})).unwrap_err();
            assert!(
                err.to_string().contains("read-only"),
                "{method} must enforce require_driver at dispatch, got: {err}"
            );
        }

        // Verify deny_unknown_fields on Phase 4 request structs.
        let (host_d, conn_d, driver) = test_phone_connection(DeviceScope::Driver);
        assert!(dispatch_req(&host_d, &conn_d, &driver, "artifacts.list", json!({ "sessionId": "s1", "bogus": 1 })).is_err());
        assert!(dispatch_req(&host_d, &conn_d, &driver, "voice.status", json!({ "unknownField": true })).is_err());
        assert!(dispatch_req(&host_d, &conn_d, &driver, "status.killProcess", json!({ "processId": "x", "extra": 1 })).is_err());
    }

    #[test]
    fn phase4_artifacts_and_customizations_round_trip_and_redaction() {
        let _home = store::temp_home();
        let home_str = store::root().unwrap().to_string_lossy().to_string();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("art-repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let repo_str = repo.to_string_lossy().to_string();
        let proj = store::projects::add(&repo_str).unwrap();

        let session_id = "sess-p4-artifacts";
        let now = Utc::now().to_rfc3339();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": session_id,
            "projectPath": proj.path,
            "cwd": proj.path,
            "title": "Artifacts Session",
            "created": now,
            "modified": now,
        })).unwrap();
        index::save(&[entry]).unwrap();

        // Publish a small HTML artifact and an oversized (> 512 KiB) text artifact.
        crate::artifacts::publish_bytes(
            session_id,
            "report.html",
            b"<html><body><h1>Hello</h1></body></html>",
            Some("Preview Report"),
            None,
            None,
        ).unwrap();
        let huge_text = vec![b'A'; 600 * 1024];
        crate::artifacts::publish_bytes(
            session_id,
            "huge.txt",
            &huge_text,
            Some("Huge Log"),
            None,
            None,
        ).unwrap();

        let (host, conn_d, driver, _mgr, _sink, _rx) = real_phone_fixture(DeviceScope::Driver);

        // `artifacts.list`: sanitized relative paths, zero raw host paths.
        let listed = dispatch_req(&host, &conn_d, &driver, "artifacts.list", json!({ "sessionId": session_id })).unwrap();
        assert_eq!(listed["artifacts"].as_array().unwrap().len(), 2);
        assert!(!listed.to_string().contains(&home_str), "artifacts.list leaked host home path");
        assert!(!listed.to_string().contains(&repo_str), "artifacts.list leaked repo path");

        // `artifacts.get` for HTML returns inline text + strict sandboxCsp.
        let html = dispatch_req(&host, &conn_d, &driver, "artifacts.get", json!({
            "sessionId": session_id, "slug": "preview-report"
        })).unwrap();
        assert_eq!(html["truncated"], false);
        assert_eq!(html["kind"], "html");
        assert!(html["sandboxCsp"].as_str().unwrap().contains("default-src 'none'"));
        assert!(html["text"].as_str().unwrap().contains("<h1>Hello</h1>"));
        assert!(!html.to_string().contains(&home_str));

        // `artifacts.get` for oversized artifact caps inline payload <= 512 KiB cleanly.
        let huge = dispatch_req(&host, &conn_d, &driver, "artifacts.get", json!({
            "sessionId": session_id, "slug": "huge-log"
        })).unwrap();
        assert_eq!(huge["truncated"], true);
        assert!(huge["text"].is_null());
        assert_eq!(huge["inlineLimitBytes"], 512 * 1024);

        // Team artifacts cache round-trip + 512 KiB truncation check.
        store::write_json(
            &store::root().unwrap().join("team-artifacts-cache.json"),
            &json!({
                "orgId": "org_1",
                "artifacts": [
                    {
                        "id": "ta-1",
                        "slug": "runbook",
                        "title": "Deploy Runbook",
                        "orgId": "org_1",
                        "kind": "markdown",
                        "contentType": "text/markdown",
                        "latestVersion": 1,
                        "isTemplate": true,
                        "updatedAt": "2026-12-11T00:00:00Z",
                        "versions": [{ "version": 1, "sizeBytes": 12, "createdAt": "2026-12-11T00:00:00Z", "content": "# Runbook\n" }]
                    },
                    {
                        "id": "ta-big",
                        "slug": "big-doc",
                        "title": "Big Doc",
                        "orgId": "org_1",
                        "kind": "text",
                        "contentType": "text/plain",
                        "latestVersion": 1,
                        "isTemplate": false,
                        "updatedAt": "2026-12-11T00:00:00Z",
                        "versions": [{ "version": 1, "sizeBytes": 600000, "createdAt": "2026-12-11T00:00:00Z", "content": "x".repeat(600 * 1024) }]
                    }
                ]
            }),
        ).unwrap();
        let team_list = dispatch_req(&host, &conn_d, &driver, "teamArtifacts.list", json!({})).unwrap();
        assert_eq!(team_list["available"], true);
        assert_eq!(team_list["artifacts"].as_array().unwrap().len(), 2);
        let team_doc = dispatch_req(&host, &conn_d, &driver, "teamArtifacts.get", json!({ "artifactId": "ta-1" })).unwrap();
        assert_eq!(team_doc["truncated"], false);
        assert_eq!(team_doc["text"], "# Runbook\n");
        let team_big = dispatch_req(&host, &conn_d, &driver, "teamArtifacts.get", json!({ "artifactId": "ta-big" })).unwrap();
        assert_eq!(team_big["truncated"], true);
        assert!(team_big["text"].is_null());

        // Customizations: seed MCP servers with secrets & raw paths and assert ZERO leakage!
        store::write_json(
            &store::root().unwrap().join("mcp-servers.json"),
            &json!({
                "servers": [
                    {
                        "id": "srv-http",
                        "name": "Linear MCP",
                        "target": "https://user:pass@mcp.linear.app/sse?api_key=sk-secret-9999",
                        "auth": "bearer",
                        "agents": { "claudeCode": true, "codex": false },
                        "env": { "SECRET_API_KEY": "super-secret-env-value" }
                    },
                    {
                        "id": "srv-stdio",
                        "name": "Local Tool",
                        "target": "/Users/secretuser/private/bin/my-mcp --token=leaked-arg",
                        "auth": "none",
                        "agents": { "claudeCode": true, "codex": true },
                        "env": { "OAUTH_TOKEN": "oauth-secret-1234" }
                    }
                ],
                "secrets": ["local/srv-http"]
            }),
        ).unwrap();

        let cust = dispatch_req(&host, &conn_d, &driver, "customizations.list", json!({})).unwrap();
        let cust_text = cust.to_string();
        for forbidden in [
            "sk-secret-9999",
            "super-secret-env-value",
            "oauth-secret-1234",
            "leaked-arg",
            "user:pass",
            "/Users/secretuser/private",
            &home_str,
        ] {
            assert!(!cust_text.contains(forbidden), "customizations.list leaked {forbidden}: {cust_text}");
        }
        let mcp_servers = cust["mcpServers"].as_array().unwrap();
        let http_srv = mcp_servers.iter().find(|s| s["id"] == "local/srv-http").unwrap();
        assert_eq!(http_srv["targetDisplay"], "https://mcp.linear.app/sse");
        assert_eq!(http_srv["hasSecret"], true);
        let stdio_srv = mcp_servers.iter().find(|s| s["id"] == "local/srv-stdio").unwrap();
        assert_eq!(stdio_srv["targetDisplay"], "my-mcp");
        assert!(cust["tokenBudget"]["budgetLimitTokens"].as_u64().unwrap() > 0);

        // Toggle skill, plugin, and builtin MCP + probe builtin MCP.
        let t_plugin = dispatch_req(&host, &conn_d, &driver, "customizations.setEnabled", json!({
            "kind": "plugin", "id": "google-docs", "enabled": true
        })).unwrap();
        assert_eq!(t_plugin["updated"], true);
        let t_mcp = dispatch_req(&host, &conn_d, &driver, "customizations.setEnabled", json!({
            "kind": "mcp", "id": "builtin/terminalx", "enabled": false
        })).unwrap();
        assert_eq!(t_mcp["enabled"], false);
        let probed = dispatch_req(&host, &conn_d, &driver, "mcp.probe", json!({ "id": "builtin/terminalx" })).unwrap();
        assert_eq!(probed["servers"][0]["health"], "disabled");
    }

    #[test]
    fn phase4_host_admin_extended_settings_accounts_devices_actions_setup_updater() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("admin-repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let repo_str = repo.to_string_lossy().to_string();
        let proj = store::projects::add(&repo_str).unwrap();
        let proj_id = store::projects::public_id(&proj.path);

        let session_id = "sess-p4-admin";
        let now = Utc::now().to_rfc3339();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": session_id,
            "projectPath": proj.path,
            "cwd": proj.path,
            "title": "Admin Session",
            "created": now,
            "modified": now,
        })).unwrap();
        index::save(&[entry]).unwrap();

        let (host, conn_d, driver, _mgr, _sink, _rx) = real_phone_fixture(DeviceScope::Driver);

        // 1. Extended `mac.settings` & backwards-compatible `mac.setSettings`.
        let s0 = dispatch_req(&host, &conn_d, &driver, "mac.settings", json!({})).unwrap();
        assert!(s0.get("nativeCodex").is_some());
        assert_eq!(s0["dataPrivacyMode"], false);

        // Legacy nativeCodex-only caller still works 100%.
        let s1 = dispatch_req(&host, &conn_d, &driver, "mac.setSettings", json!({ "nativeCodex": true })).unwrap();
        assert_eq!(s1["nativeCodex"], true);

        // Extended fields: defaultAgent, defaultModel, defaultEffort.
        let s2 = dispatch_req(&host, &conn_d, &driver, "mac.setSettings", json!({
            "defaultAgent": "claude",
            "defaultModel": "claude-sonnet-4-6",
            "defaultEffort": "high"
        })).unwrap();
        assert_eq!(s2["nativeCodex"], true);
        assert_eq!(s2["defaultAgent"], "claude");
        assert_eq!(s2["defaultModel"], "claude-sonnet-4-6");
        assert_eq!(s2["defaultEffort"], "high");

        // Explicit null clears defaultEffort while keeping others.
        let s3 = dispatch_req(&host, &conn_d, &driver, "mac.setSettings", json!({
            "defaultEffort": null
        })).unwrap();
        assert_eq!(s3["defaultAgent"], "claude");
        assert!(s3["defaultEffort"].is_null());

        // 2. Actions list/states & Setup status.
        let actions = dispatch_req(&host, &conn_d, &driver, "actions.list", json!({ "projectId": proj_id })).unwrap();
        assert_eq!(actions["projectId"], proj_id);
        assert!(!actions.to_string().contains(&repo_str));
        let states = dispatch_req(&host, &conn_d, &driver, "actions.states", json!({ "sessionId": session_id })).unwrap();
        assert!(states["runs"].as_array().unwrap().is_empty());
        let setup = dispatch_req(&host, &conn_d, &driver, "setup.status", json!({ "sessionId": session_id })).unwrap();
        assert_eq!(setup["status"], "none");
        assert_eq!(setup["hasScript"], false);

        // 3. Accounts list (redacted), setDefault, setAutoSwitch.
        let accts = dispatch_req(&host, &conn_d, &driver, "accounts.list", json!({})).unwrap();
        assert_eq!(accts["providers"].as_array().unwrap().len(), 2);
        let acct_json = accts.to_string();
        assert!(!acct_json.contains("token") && !acct_json.contains("apiKeyValue"));
        let set_def = dispatch_req(&host, &conn_d, &driver, "accounts.setDefault", json!({
            "provider": "claude", "accountId": "local"
        })).unwrap();
        assert_eq!(set_def["defaultAccountId"], "local");
        let set_auto = dispatch_req(&host, &conn_d, &driver, "accounts.setAutoSwitch", json!({
            "provider": "claude", "enabled": true, "threshold": 85, "order": "inOrder"
        })).unwrap();
        assert_eq!(set_auto["autoSwitch"]["enabled"], true);
        assert_eq!(set_auto["autoSwitch"]["threshold"], 85);
        assert!(dispatch_req(&host, &conn_d, &driver, "accounts.setAutoSwitch", json!({
            "provider": "claude", "enabled": true, "threshold": 10
        })).is_err());

        // 4. Devices list & revoke (refuses revoking self, revokes another device safely).
        let other = DeviceEntry {
            id: "dev-other-ipad".into(),
            label: "iPad Pro".into(),
            platform: "ios".into(),
            scope: DeviceScope::Viewer,
            provenance: DeviceProvenance::Explicit,
            bound_user_id: None,
            binding_generation: 0,
            installation_id: None,
            created_request_id: None,
            token: "secret-device-token-hash".into(),
            public_key: "secret-public-key".into(),
            fingerprint: Some("ABCD-1234".into()),
            created_at: Utc::now().to_rfc3339(),
            approved_at: Some(Utc::now().to_rfc3339()),
            last_seen_at: None,
            last_seen_transport: None,
            push_public_key: None,
            notifications_enabled: None,
            notification_filter: None,
            let_in_by: None,
            revoked_at: None,
            connection: None,
        };
        super::super::registry::DeviceRegistry.add(other).unwrap();
        let listed_devs = dispatch_req(&host, &conn_d, &driver, "devices.list", json!({})).unwrap();
        assert!(!listed_devs.to_string().contains("secret-device-token-hash"));
        assert!(!listed_devs.to_string().contains("secret-public-key"));
        assert!(listed_devs["devices"].as_array().unwrap().iter().any(|d| d["id"] == driver.id && d["isCurrent"] == true));
        assert!(listed_devs["devices"].as_array().unwrap().iter().any(|d| d["id"] == "dev-other-ipad" && d["isCurrent"] == false));

        // Refuses self-revoke via `devices.revoke`.
        let self_err = dispatch_req(&host, &conn_d, &driver, "devices.revoke", json!({ "deviceId": driver.id })).unwrap_err();
        assert_eq!(super::super::error_response("1", &self_err)["error"]["code"], "invalid_params");

        // Revokes other paired device cleanly.
        let revoked = dispatch_req(&host, &conn_d, &driver, "devices.revoke", json!({ "deviceId": "dev-other-ipad" })).unwrap();
        assert_eq!(revoked["revoked"], true);
        let after_revoke = dispatch_req(&host, &conn_d, &driver, "devices.list", json!({})).unwrap();
        assert!(!after_revoke["devices"].as_array().unwrap().iter().any(|d| d["id"] == "dev-other-ipad"));

        // 5. Updater status & install.
        let upd = dispatch_req(&host, &conn_d, &driver, "updater.status", json!({})).unwrap();
        assert_eq!(upd["currentVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(upd["channel"], "stable");
        let inst_err = dispatch_req(&host, &conn_d, &driver, "updater.install", json!({})).unwrap_err();
        assert_eq!(super::super::error_response("1", &inst_err)["error"]["code"], "unavailable");
    }

    #[test]
    fn phase4_voice_duplex_bounds_barge_in_and_tts_synthesis() {
        let _home = store::temp_home();
        let session_id = "sess-p4-voice";
        let now = Utc::now().to_rfc3339();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": session_id,
            "projectPath": "/tmp/voice-proj",
            "cwd": "/tmp/voice-proj",
            "title": "Voice Session",
            "created": now,
            "modified": now,
        })).unwrap();
        index::save(&[entry]).unwrap();

        let (host, conn_d, driver, _mgr, _sink, _rx) = real_phone_fixture(DeviceScope::Driver);

        // 1. Idle status
        let st0 = dispatch_req(&host, &conn_d, &driver, "voice.status", json!({})).unwrap();
        assert_eq!(st0["active"], false);
        assert_eq!(st0["state"], "idle");
        assert_eq!(st0["maxChunkBytes"], 128 * 1024);

        // 2. Start duplex session
        let started = dispatch_req(&host, &conn_d, &driver, "voice.start", json!({
            "sessionId": session_id,
            "sampleRateHz": 16000,
            "bargeInEnabled": true,
            "vadMode": "hands_free"
        })).unwrap();
        let vid = started["voiceSessionId"].as_str().unwrap().to_string();
        assert_eq!(started["state"], "listening");

        // 3. Reject oversized PCM16 chunk (> 128 KiB) with `too_large`
        let oversized = general_purpose::STANDARD.encode(vec![0u8; 128 * 1024 + 2]);
        let over_err = dispatch_req(&host, &conn_d, &driver, "voice.sendAudioChunk", json!({
            "voiceSessionId": vid, "seq": 1, "pcm16Base64": oversized
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &over_err)["error"]["code"], "too_large");

        // Reject odd PCM16 length with `invalid_params`
        let odd_err = dispatch_req(&host, &conn_d, &driver, "voice.sendAudioChunk", json!({
            "voiceSessionId": vid, "seq": 1, "pcm16Base64": general_purpose::STANDARD.encode([1u8, 2, 3])
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &odd_err)["error"]["code"], "invalid_params");

        // 4. Send loud PCM16 chunk (~250ms at 16kHz = 4000 samples = 8000 bytes) while agentSpeaking=true -> triggers barge-in!
        let loud_samples: Vec<u8> = (0..4000)
            .flat_map(|i| {
                let s: i16 = if i % 2 == 0 { 16_000 } else { -16_000 };
                s.to_le_bytes()
            })
            .collect();
        let chunk_res = dispatch_req(&host, &conn_d, &driver, "voice.sendAudioChunk", json!({
            "voiceSessionId": vid,
            "seq": 1,
            "pcm16Base64": general_purpose::STANDARD.encode(&loud_samples),
            "agentSpeaking": true
        })).unwrap();
        assert_eq!(chunk_res["acceptedBytes"], 8000);
        assert_eq!(chunk_res["bargeInDetected"], true);
        assert_eq!(chunk_res["state"], "interrupted");

        // 5. Manual interrupt & stop
        let int_res = dispatch_req(&host, &conn_d, &driver, "voice.interrupt", json!({
            "voiceSessionId": vid, "reason": "user_tap"
        })).unwrap();
        assert_eq!(int_res["interrupted"], true);

        let stop_res = dispatch_req(&host, &conn_d, &driver, "voice.stop", json!({
            "voiceSessionId": vid, "flush": true
        })).unwrap();
        assert_eq!(stop_res["stopped"], true);
        assert_eq!(stop_res["state"], "idle");

        // 6. TTS synthesize sanitizes markdown/code blocks & produces timed chunks
        let tts = dispatch_req(&host, &conn_d, &driver, "voice.ttsSynthesize", json!({
            "text": "## Summary\nAll tests passed!\n```rust\nfn main() {}\n```\nReady to merge.",
            "rate": 1.25
        })).unwrap();
        assert_eq!(tts["fallbackMode"], "device_tts");
        assert!(!tts["chunks"].as_array().unwrap().is_empty());
        assert!(tts["totalEstimatedDurationMs"].as_u64().unwrap() > 0);
        assert!(!tts["spokenText"].as_str().unwrap().contains("```"));
    }

    #[test]
    fn phase4_stats_resources_strict_kill_invariant_ports_and_visual_snapshot() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("stats-repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);
        let repo_str = repo.to_string_lossy().to_string();
        let proj = store::projects::add(&repo_str).unwrap();
        store::projects::update(
            &proj.path,
            store::projects::ProjectPatch {
                preview_urls: Some(vec![store::projects::PreviewUrlEntry {
                    id: "web".into(),
                    name: "Web App".into(),
                    url: "http://127.0.0.1:$TERMINALX_PORT".into(),
                }]),
                ..Default::default()
            },
        )
        .unwrap();

        let session_id = "sess-p4-stats";
        let now = Utc::now().to_rfc3339();
        let entry: index::SessionEntry = serde_json::from_value(json!({
            "id": session_id,
            "projectPath": proj.path,
            "cwd": proj.path,
            "title": "Stats Session",
            "created": now,
            "modified": now,
        })).unwrap();
        index::save(&[entry]).unwrap();

        let (host, conn_d, driver, manager, sink, _rx) = real_phone_fixture(DeviceScope::Driver);

        // 1. `stats.usage` & `status.quotas`
        let usage = dispatch_req(&host, &conn_d, &driver, "stats.usage", json!({})).unwrap();
        assert!(usage.get("totalTokens").is_some());
        assert!(usage["daily"].is_array());
        let quotas = dispatch_req(&host, &conn_d, &driver, "status.quotas", json!({})).unwrap();
        assert!(quotas["windows"].is_array());

        // 2. STRICT `status.killProcess` security invariant:
        //    Raw OS PIDs, arbitrary strings, and forged handles MUST be rejected!
        for bad_id in [
            "1".to_string(),
            "99999".to_string(),
            std::process::id().to_string(),
            "pid:12345".to_string(),
        ] {
            let err = dispatch_req(&host, &conn_d, &driver, "status.killProcess", json!({
                "processId": bad_id, "confirmed": true
            })).unwrap_err();
            assert_eq!(
                super::super::error_response("1", &err)["error"]["code"],
                "forbidden",
                "raw/untracked pid {bad_id} must be forbidden"
            );
        }
        let forged_handle = super::super::phase4_stats_previews_voice::encode_process_handle("tab:untracked-ghost-pane");
        let forged_err = dispatch_req(&host, &conn_d, &driver, "status.killProcess", json!({
            "processId": forged_handle, "confirmed": true
        })).unwrap_err();
        assert_eq!(super::super::error_response("1", &forged_err)["error"]["code"], "not_found");

        // Spawn a real TerminalX-tracked standalone shell pane and verify it appears sanitized
        // in `status.resources` (zero raw `cwd` or `pid`) and can be confirmed-killed via its handle!
        let spawned = dispatch_req(&host, &conn_d, &driver, "pty.spawn", json!({
            "sessionId": session_id, "title": "Tracked Sleep"
        })).unwrap();
        let shell_tab = spawned["tab"]["tabId"].as_str().unwrap().to_string();
        assert!(!shell_tab.is_empty());

        let res = dispatch_req(&host, &conn_d, &driver, "status.resources", json!({})).unwrap();
        let res_str = res.to_string();
        assert!(!res_str.contains(&repo_str), "status.resources leaked workspace path: {res_str}");
        let procs = res["processes"].as_array().unwrap();
        let tracked = procs
            .iter()
            .find(|p| p["sessionId"] == session_id)
            .expect("spawned terminal pane should appear in status.resources");
        assert!(tracked.get("pid").is_none(), "status.resources must not expose raw OS pid");
        assert!(tracked.get("cwd").is_none(), "status.resources must not expose raw cwd");
        let proc_handle = tracked["processId"].as_str().unwrap().to_string();
        assert!(proc_handle.starts_with("txp_"));

        // Clean up the spawned pane through the tracked manager handle.
        manager.terminals().kill(&format!("{session_id}:{shell_tab}"));

        // 3. `ports.list` expands configured previewUrls with `$TERMINALX_PORT` and leaks zero paths.
        let ports = dispatch_req(&host, &conn_d, &driver, "ports.list", json!({ "sessionId": session_id })).unwrap();
        assert!(!ports.to_string().contains(&repo_str));
        assert!(
            ports["ports"].as_array().unwrap().iter().any(|p| p["source"] == "preview_url" && p["label"] == "Web App"),
            "expected expanded preview_url entry in ports.list: {ports}"
        );

        // 4. `visual.snapshot`: empty -> valid JPEG frame -> oversized (> 512 KiB) frame capped!
        let empty_snap = dispatch_req(&host, &conn_d, &driver, "visual.snapshot", json!({})).unwrap();
        assert_eq!(empty_snap["available"], false);

        let event_sink: &dyn crate::sink::EventSink = sink.as_ref();
        let small_b64 = general_purpose::STANDARD.encode(b"\xff\xd8\xff\xe0small-jpeg-bytes");
        event_sink.emit("browser_frame", &json!({
            "pageId": "bp-demo",
            "data": small_b64,
            "width": 1280,
            "height": 800
        }));
        let snap1 = dispatch_req(&host, &conn_d, &driver, "visual.snapshot", json!({ "source": "browser" })).unwrap();
        assert_eq!(snap1["available"], true);
        assert_eq!(snap1["source"], "browser");
        assert_eq!(snap1["targetId"], "bp-demo");
        assert_eq!(snap1["truncated"], false);
        assert_eq!(snap1["dataBase64"], small_b64);

        // Oversized frame (> 512 KiB base64) MUST be capped (truncated: true, dataBase64: null).
        let huge_b64 = "A".repeat(600 * 1024);
        event_sink.emit("simulator_frame", &json!({
            "deviceKey": "ios:SIM-1",
            "platform": "ios",
            "deviceId": "SIM-1",
            "mime": "image/jpeg",
            "data": huge_b64,
            "width": 1179,
            "height": 2556
        }));
        let snap_big = dispatch_req(&host, &conn_d, &driver, "visual.snapshot", json!({ "source": "simulator" })).unwrap();
        assert_eq!(snap_big["available"], true);
        assert_eq!(snap_big["truncated"], true);
        assert!(snap_big["dataBase64"].is_null());
        assert_eq!(snap_big["inlineLimitBytes"], 512 * 1024);
    }

    #[test]
    fn cloud_push_fires_for_disconnected_and_admitted_live_clients_and_respects_mute_filter() {
        let runtime = Arc::new(MobileRuntime::new());
        let pushed = Arc::new(Mutex::new(Vec::<super::super::cloud_push::CloudPushEvent>::new()));
        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        runtime.configure(sink.clone()).unwrap();
        {
            let pushed = pushed.clone();
            runtime.attach_cloud_push(Arc::new(move |event| {
                pushed.lock().unwrap().push(event);
            }));
        }

        // 1. No live mobile clients attached: cloud push fires immediately.
        let notice = runtime.notification(
            NoticeKind::Approval,
            "Agent needs approval".into(),
            "Run: git push".into(),
            "sess-1",
            "tab-1",
            None,
        );
        runtime.publish(Some(sink.as_ref()), notice);
        assert_eq!(pushed.lock().unwrap().len(), 1);
        assert_eq!(pushed.lock().unwrap()[0].kind, super::super::cloud_push::CloudPushEventKind::Approval);

        // 2. Live mobile client attached whose filter admits approval (e.g., backgrounded
        //    iOS socket or sibling device like an iPad): BOTH WebSocket AND cloud push fire.
        let (tx, mut rx) = mpsc::channel(8);
        let filter: ConnectionFilter = Arc::new(Mutex::new(Some((
            "sub-1".into(),
            NotificationFilter {
                kinds: Some(vec!["approval".into(), "question".into()]),
                sessions: Some(SessionScope::All),
                overrides: HashMap::new(),
            },
        ))));
        runtime.register_client(
            "phone-1",
            tx,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            filter.clone(),
            Arc::new(super::super::Invalidations::default()),
        );
        let notice2 = runtime.notification(
            NoticeKind::Question,
            "Agent needs your answer".into(),
            "Deploy now?".into(),
            "sess-1",
            "tab-1",
            None,
        );
        runtime.publish(Some(sink.as_ref()), notice2);
        assert!(rx.try_recv().is_ok(), "live WebSocket client receives the notification");
        assert_eq!(
            pushed.lock().unwrap().len(),
            2,
            "cloud push also fires so backgrounded sockets and sibling devices are notified immediately"
        );
        assert_eq!(pushed.lock().unwrap()[1].kind, super::super::cloud_push::CloudPushEventKind::Question);

        // 3. Every connected client explicitly muted/filtered out this notification:
        //    neither WebSocket nor cloud push bypasses the user's filter.
        let muted_notice = runtime.notification(
            NoticeKind::Finished,
            "Agent finished".into(),
            "Done".into(),
            "sess-1",
            "tab-1",
            None,
        );
        runtime.publish(Some(sink.as_ref()), muted_notice);
        assert!(rx.try_recv().is_err(), "filtered notice is not sent over WebSocket");
        assert_eq!(
            pushed.lock().unwrap().len(),
            2,
            "cloud push does not bypass explicit mute/kind filters when live clients rejected it"
        );

        // 4. Orchestrator run entering `awaitingApproval` publishes `run_approval_gate`
        //    and triggers cloud push with `Approval` (deduplicated per run/state).
        runtime.unregister_client("phone-1");
        let run_payload = json!({
            "id": "run-42",
            "state": "awaitingApproval",
            "goal": "Ship mobile push notifications",
            "lead": { "sessionId": "sess-lead", "tabId": "tab-lead" }
        });
        let event_sink: &dyn EventSink = sink.as_ref();
        event_sink.emit(crate::orchestration::RUN_EVENT, &run_payload);
        event_sink.emit(crate::orchestration::RUN_EVENT, &run_payload);
        let events = pushed.lock().unwrap();
        assert_eq!(events.len(), 3, "run_approval_gate triggers once and deduplicates repeats");
        assert_eq!(events[2].kind, super::super::cloud_push::CloudPushEventKind::Approval);
        assert_eq!(events[2].session_id.as_deref(), Some("sess-lead"));
        assert_eq!(events[2].tab_id.as_deref(), Some("tab-lead"));
        drop(events);

        // 5. When a live client rejects a notice, an offline paired device
        //    (via `attach_offline_push_targets`) still triggers cloud push.
        let offline_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        {
            let offline_calls = offline_calls.clone();
            runtime.attach_offline_push_targets(Arc::new(move |live_ids, event| {
                offline_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                live_ids == ["phone-1"] && event.notice_kind_name == "finished"
            }));
        }
        let (tx2, mut rx2) = mpsc::channel(8);
        runtime.register_client(
            "phone-1",
            tx2,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            filter,
            Arc::new(super::super::Invalidations::default()),
        );
        let offline_notice = runtime.notification(
            NoticeKind::Finished,
            "Agent finished".into(),
            "Offline iPad wants this".into(),
            "sess-2",
            "tab-2",
            None,
        );
        runtime.publish(Some(sink.as_ref()), offline_notice);
        assert!(rx2.try_recv().is_err(), "live phone-1 still does not receive filtered WS notice");
        assert_eq!(offline_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(
            pushed.lock().unwrap().len(),
            4,
            "cloud push fires for offline sibling device even when live phone-1 filtered it"
        );
    }

    #[test]
    fn phase4_artifacts_get_streams_large_images_videos_and_utf8_text_in_chunks() {
        let _home = store::temp_home();
        let home_str = store::root().unwrap().to_string_lossy().to_string();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("chunk-repo");
        std::fs::create_dir_all(&repo).unwrap();
        let session_id = "sess-p4-chunked";
        index::save(&[session_entry(session_id, "tab-chunk", &repo, None, None)]).unwrap();

        let big_png: Vec<u8> = (0..(640 * 1024 + 17)).map(|i| (i % 251) as u8).collect();
        let big_mp4: Vec<u8> = (0..(700 * 1024 + 11)).map(|i| ((i * 7) % 241) as u8).collect();
        let big_md = "Heading ✨ 日本語 line — 0123456789\n".repeat(18_000);
        assert!(big_md.len() > 512 * 1024);

        crate::artifacts::publish_bytes(
            session_id,
            "shot.png",
            &big_png,
            Some("Huge Screenshot"),
            Some("tab-chunk"),
            Some("Claude Code"),
        )
        .unwrap();
        crate::artifacts::publish_bytes(
            session_id,
            "demo.mp4",
            &big_mp4,
            Some("Simulator Video"),
            Some("tab-chunk"),
            Some("Claude Code"),
        )
        .unwrap();
        crate::artifacts::publish_bytes(
            session_id,
            "notes.md",
            big_md.as_bytes(),
            Some("Big Notes"),
            Some("tab-chunk"),
            Some("Claude Code"),
        )
        .unwrap();

        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);

        // Legacy call (no `chunked`, no `offset`) still truncates cleanly at 512 KiB.
        let legacy = dispatch_req(
            &host,
            &conn,
            &viewer,
            "artifacts.get",
            json!({ "sessionId": session_id, "slug": "simulator-video" }),
        )
        .unwrap();
        assert_eq!(legacy["truncated"], true);
        assert_eq!(legacy["kind"], "video");
        assert!(legacy["dataBase64"].is_null());

        // Chunked binary streaming reassembles both >512 KiB PNG and >512 KiB MP4 cleanly.
        for (slug, expected_kind, expected_bytes) in [
            ("huge-screenshot", "image", big_png.as_slice()),
            ("simulator-video", "video", big_mp4.as_slice()),
        ] {
            let mut assembled = Vec::new();
            let mut offset: Option<u64> = None;
            let mut chunks = 0usize;
            loop {
                let mut params = json!({
                    "sessionId": session_id,
                    "slug": slug,
                    "chunked": true,
                    "maxBytes": 120_000,
                });
                if let Some(off) = offset {
                    params["offset"] = json!(off);
                }
                let reply = dispatch_req(&host, &conn, &viewer, "artifacts.get", params).unwrap();
                assert!(!reply.to_string().contains(&home_str));
                assert_eq!(reply["truncated"], false);
                assert_eq!(reply["kind"], expected_kind);
                assert_eq!(reply["sizeBytes"], expected_bytes.len() as u64);
                let decoded = general_purpose::STANDARD
                    .decode(reply["dataBase64"].as_str().unwrap())
                    .unwrap();
                assembled.extend_from_slice(&decoded);
                chunks += 1;
                if reply["hasMore"].as_bool() != Some(true) {
                    assert_eq!(reply["nextOffset"], expected_bytes.len() as u64);
                    break;
                }
                offset = reply["nextOffset"].as_u64();
            }
            assert!(chunks > 1, "{slug} should stream in multiple chunks");
            assert_eq!(assembled, expected_bytes);
        }

        // Chunked UTF-8 text streaming preserves multi-byte characters across chunk boundaries.
        let mut assembled_text = String::new();
        let mut offset: Option<u64> = None;
        let mut text_chunks = 0usize;
        loop {
            let mut params = json!({
                "sessionId": session_id,
                "slug": "big-notes",
                "chunked": true,
                "maxBytes": 100_001,
            });
            if let Some(off) = offset {
                params["offset"] = json!(off);
            }
            let reply = dispatch_req(&host, &conn, &viewer, "artifacts.get", params).unwrap();
            assert_eq!(reply["truncated"], false);
            assert_eq!(reply["sizeBytes"], big_md.len() as u64);
            assembled_text.push_str(reply["text"].as_str().unwrap());
            text_chunks += 1;
            if reply["hasMore"].as_bool() != Some(true) {
                break;
            }
            offset = reply["nextOffset"].as_u64();
        }
        assert!(text_chunks > 1);
        assert_eq!(assembled_text, big_md);
    }

    #[test]
    fn phase4_artifacts_list_unifies_chat_items_and_source_seq_without_path_leaks() {
        let _home = store::temp_home();
        let home_str = store::root().unwrap().to_string_lossy().to_string();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("unified-repo");
        let outside = workspace.path().join("outside-evidence");
        std::fs::create_dir_all(repo.join("out")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let repo_str = repo.to_string_lossy().to_string();
        let outside_str = outside.to_string_lossy().to_string();

        let session_id = "sess-p4-unified";
        let tab_id = "tab-main";
        index::save(&[session_entry(session_id, tab_id, &repo, None, None)]).unwrap();

        let attachments = store::attachments_dir(session_id).unwrap();
        let user_img = attachments.join("user-shot.png");
        let user_pdf = attachments.join("design-brief.pdf");
        let tool_img = attachments.join("tool-capture.png");
        let ws_video = repo.join("out/june-google-e2e-simulator.mp4");
        let ws_md = repo.join("out/summary.md");
        let ws_webm = repo.join("out/final-only.webm");
        let ext_video = outside.join("external-demo.mp4");

        std::fs::write(&user_img, b"\x89PNG\r\n\x1a\nuser-shot").unwrap();
        std::fs::write(&user_pdf, b"%PDF-1.7\nuser-brief").unwrap();
        std::fs::write(&tool_img, b"\x89PNG\r\n\x1a\ntool-cap").unwrap();
        std::fs::write(&ws_video, b"mp4-simulator-bytes").unwrap();
        std::fs::write(&ws_md, b"# Summary\nAll green.\n").unwrap();
        std::fs::write(&ws_webm, b"webm-bytes").unwrap();
        std::fs::write(&ext_video, b"ext-mp4-bytes").unwrap();

        // Publish v1 and v2 of an artifact so `sourceSeq` prefers latest version (v2).
        crate::artifacts::publish_bytes(
            session_id,
            "report.html",
            b"<h1>v1</h1>",
            Some("E2E Report"),
            Some(tab_id),
            Some("Claude Code"),
        )
        .unwrap();
        crate::artifacts::publish_bytes(
            session_id,
            "report.html",
            b"<h1>v2</h1>",
            Some("E2E Report"),
            Some(tab_id),
            Some("Claude Code"),
        )
        .unwrap();

        let log_path = store::log_path(session_id, tab_id).unwrap();
        if let Some(parent) = log_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let log_lines = [
            json!({
                "id": "e1",
                "sessionId": session_id,
                "tabId": tab_id,
                "harness": "claude",
                "seq": 1,
                "ts": "2026-12-27T10:00:01Z",
                "payload": {
                    "type": "user_message",
                    "text": format!("Check {} and ../outside/secret.png and /etc/passwd and C:\\Users\\alice\\.ssh\\id_rsa.txt", ws_md.display()),
                    "images": [{ "url": user_img.to_string_lossy(), "mediaType": "image/png", "name": "user-shot.png" }],
                    "files": [{ "path": user_pdf.to_string_lossy(), "name": "design-brief.pdf", "mediaType": "application/pdf", "size": 19 }]
                }
            }),
            json!({
                "id": "e2",
                "sessionId": session_id,
                "tabId": tab_id,
                "harness": "claude",
                "seq": 2,
                "ts": "2026-12-27T10:00:02Z",
                "payload": {
                    "type": "tool_call_started",
                    "callId": "artifact:e2e-report:v1",
                    "name": "terminalx.artifact.publish",
                    "toolType": "other",
                    "input": { "slug": "e2e-report", "version": 1 }
                }
            }),
            json!({
                "id": "e3",
                "sessionId": session_id,
                "tabId": tab_id,
                "harness": "claude",
                "seq": 3,
                "ts": "2026-12-27T10:00:03Z",
                "payload": {
                    "type": "assistant_text",
                    "text": format!(
                        "Recorded [Simulator Run](out/june-google-e2e-simulator.mp4) and repeated `out/june-google-e2e-simulator.mp4` plus [External]({})",
                        file_url(&ext_video)
                    )
                }
            }),
            json!({
                "id": "e4",
                "sessionId": session_id,
                "tabId": tab_id,
                "harness": "claude",
                "seq": 4,
                "ts": "2026-12-27T10:00:04Z",
                "payload": {
                    "type": "tool_call_completed",
                    "callId": "call-tool-shot",
                    "result": {
                        "text": format!("Captured screenshot in {}", repo.display()),
                        "images": [{ "url": tool_img.to_string_lossy(), "mediaType": "image/png", "name": "tool-capture.png" }]
                    }
                }
            }),
            json!({
                "id": "e5",
                "sessionId": session_id,
                "tabId": tab_id,
                "harness": "claude",
                "seq": 5,
                "ts": "2026-12-27T10:00:05Z",
                "payload": {
                    "type": "tool_call_started",
                    "callId": "artifact:e2e-report:v2",
                    "name": "terminalx.artifact.publish",
                    "toolType": "other",
                    "input": { "slug": "e2e-report", "version": 2 }
                }
            }),
            json!({
                "id": "e6",
                "sessionId": session_id,
                "tabId": tab_id,
                "harness": "claude",
                "seq": 6,
                "ts": "2026-12-27T10:00:06Z",
                "payload": {
                    "type": "turn_completed",
                    "status": "ok",
                    "finalText": "Done! Same `out/june-google-e2e-simulator.mp4` and bonus `out/final-only.webm`."
                }
            }),
        ];
        let joined = log_lines
            .iter()
            .map(|v| serde_json::to_string(v).unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        // One damaged byte at the start hides none of the files named after it.
        std::fs::write(&log_path, [b"{\"seq\":0,\"text\":\"\xFF\"}\n".as_slice(), joined.as_bytes(), b"\n"].concat()).unwrap();

        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        let listed = dispatch_req(
            &host,
            &conn,
            &viewer,
            "artifacts.list",
            json!({ "sessionId": session_id }),
        )
        .unwrap();

        // CRITICAL SECURITY INVARIANT: ZERO raw host paths anywhere in `artifacts.list`.
        let serialized = listed.to_string();
        for (idx, forbidden) in [
            home_str.as_str(),
            repo_str.as_str(),
            outside_str.as_str(),
            "/Users/",
            "C:\\",
            "/etc/passwd",
            "id_rsa",
        ]
        .into_iter()
        .enumerate()
        {
            assert!(
                !serialized.contains(forbidden),
                "artifacts.list leaked forbidden host path pattern #{idx}"
            );
        }

        // Published artifact carries `sourceSeq` for v2 and `sourceSender = "agent"`.
        let arts = listed["artifacts"].as_array().unwrap();
        assert_eq!(arts.len(), 1);
        assert_eq!(arts[0]["slug"], "e2e-report");
        assert_eq!(arts[0]["sourceSeq"], 5);
        assert_eq!(arts[0]["sourceSender"], "agent");

        // `chatItems` includes both user and agent items, deduplicates repeated mentions,
        // and skips forbidden paths.
        let chat_items = listed["chatItems"].as_array().unwrap();
        let find_by_filename = |name: &str| {
            chat_items
                .iter()
                .filter(|item| item["filename"] == name)
                .collect::<Vec<_>>()
        };

        let sim_items = find_by_filename("june-google-e2e-simulator.mp4");
        assert_eq!(sim_items.len(), 1, "repeated mention in same message and turn must deduplicate");
        assert_eq!(sim_items[0]["sender"], "agent");
        assert_eq!(sim_items[0]["kind"], "video");
        assert_eq!(sim_items[0]["contentType"], "video/mp4");
        assert_eq!(sim_items[0]["title"], "Simulator Run");
        assert_eq!(sim_items[0]["seq"], 3);
        assert_eq!(sim_items[0]["sizeBytes"], 19);
        assert_eq!(sim_items[0]["id"], sim_items[0]["previewPath"]);
        assert!(sim_items[0]["previewPath"].as_str().unwrap().starts_with("chat-media:tab-main:3:"));

        let user_shot_item = find_by_filename("user-shot.png");
        assert_eq!(user_shot_item.len(), 1);
        assert_eq!(user_shot_item[0]["sender"], "user");
        assert_eq!(user_shot_item[0]["kind"], "image");
        assert_eq!(user_shot_item[0]["seq"], 1);

        let user_pdf_item = find_by_filename("design-brief.pdf");
        assert_eq!(user_pdf_item.len(), 1);
        assert_eq!(user_pdf_item[0]["sender"], "user");
        assert_eq!(user_pdf_item[0]["kind"], "pdf");

        let user_md_item = find_by_filename("summary.md");
        assert_eq!(user_md_item.len(), 1);
        assert_eq!(user_md_item[0]["sender"], "user");
        assert_eq!(user_md_item[0]["kind"], "markdown");

        let tool_shot_item = find_by_filename("tool-capture.png");
        assert_eq!(tool_shot_item.len(), 1);
        assert_eq!(tool_shot_item[0]["sender"], "agent");
        assert_eq!(tool_shot_item[0]["seq"], 4);

        let ext_item = find_by_filename("external-demo.mp4");
        assert_eq!(ext_item.len(), 1);
        assert_eq!(ext_item[0]["sender"], "agent");
        assert_eq!(ext_item[0]["title"], "External");
        assert_eq!(ext_item[0]["sizeBytes"], 13);

        let webm_item = find_by_filename("final-only.webm");
        assert_eq!(webm_item.len(), 1);
        assert_eq!(webm_item[0]["sender"], "agent");
        assert_eq!(webm_item[0]["seq"], 6);

        // `session.mediaPreview` resolves opaque `chat-media:` tokens cleanly without leaking host paths.
        for (item, expected_mime, expected_bytes, allow_docs) in [
            (sim_items[0], "video/mp4", b"mp4-simulator-bytes".as_slice(), false),
            (user_shot_item[0], "image/png", b"\x89PNG\r\n\x1a\nuser-shot".as_slice(), false),
            (ext_item[0], "video/mp4", b"ext-mp4-bytes".as_slice(), false),
            (user_pdf_item[0], "application/pdf", b"%PDF-1.7\nuser-brief".as_slice(), true),
        ] {
            let token = item["previewPath"].as_str().unwrap();
            let preview = dispatch_req(
                &host,
                &conn,
                &viewer,
                "session.mediaPreview",
                json!({
                    "sessionId": session_id,
                    "path": token,
                    "allowDocuments": allow_docs,
                }),
            )
            .unwrap();
            assert_eq!(preview["path"], token, "mediaPreview must echo opaque token, never host path");
            assert_eq!(preview["mediaType"], expected_mime);
            assert_eq!(
                general_purpose::STANDARD.decode(preview["data"].as_str().unwrap()).unwrap(),
                expected_bytes
            );
            assert!(!preview.to_string().contains(&home_str));
            assert!(!preview.to_string().contains(&repo_str));
            assert!(!preview.to_string().contains(&outside_str));
        }

        // PDF token without `allowDocuments: true` is still rejected with `invalid_params`.
        let pdf_token = user_pdf_item[0]["previewPath"].as_str().unwrap();
        let err = dispatch_req(
            &host,
            &conn,
            &viewer,
            "session.mediaPreview",
            json!({ "sessionId": session_id, "path": pdf_token }),
        )
        .unwrap_err();
        assert_eq!(super::super::error_response("1", &err)["error"]["code"], "invalid_params");

        // Bogus / cross-tab `chat-media:` tokens fail with `not_found`.
        for bogus in ["chat-media:other-tab:1:0", "chat-media:tab-main:999:0", "chat-media:tab-main:1:99"] {
            let err = dispatch_req(
                &host,
                &conn,
                &viewer,
                "session.mediaPreview",
                json!({ "sessionId": session_id, "path": bogus }),
            )
            .unwrap_err();
            assert_eq!(super::super::error_response("1", &err)["error"]["code"], "not_found");
        }
    }

    #[test]
    fn a_path_below_a_root_is_read_with_this_computers_separators_and_never_leaves_it() {
        let below = Path::new("out").join("clips").join("demo.mp4");
        assert!(is_strictly_relative(&below) && is_strictly_relative(Path::new("demo.mp4")));
        for bad in ["", "..", "../demo.mp4", "out/../../demo.mp4", "/etc/demo.mp4"] {
            assert!(!is_strictly_relative(Path::new(bad)), "{bad}");
        }
        #[cfg(windows)]
        for bad in [r"C:\demo.mp4", "C:demo.mp4", r"\\server\share\demo.mp4", r"\demo.mp4", r"out\..\..\demo.mp4"] {
            assert!(!is_strictly_relative(Path::new(bad)), "{bad}");
        }
        // There it is a letter of the name, and what a phone sends has none.
        #[cfg(unix)]
        assert!(!is_strictly_relative(Path::new(r"out\demo.mp4")));
    }

    #[test]
    fn phase1_media_preview_supports_allow_documents_and_windows_paths() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("docs-repo");
        let outside = workspace.path().join("outside");
        std::fs::create_dir_all(repo.join("out")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        std::fs::write(repo.join("out/spec.pdf"), b"%PDF-1.7\nhello").unwrap();
        std::fs::write(repo.join("out/readme.md"), b"# Readme\n").unwrap();
        std::fs::write(repo.join("out/notes.txt"), b"plain text").unwrap();
        std::fs::write(repo.join("out/page.html"), b"<h1>hi</h1>").unwrap();
        std::fs::write(repo.join("out/data.json"), b"{\"ok\":true}").unwrap();
        std::fs::write(repo.join("out/table.csv"), b"a,b\n1,2\n").unwrap();
        std::fs::write(repo.join("out/icon.svg"), b"<svg/>").unwrap();
        std::fs::write(repo.join("out/video.mp4"), b"mp4data").unwrap();
        std::fs::write(outside.join("secret.png"), b"\x89PNG").unwrap();

        index::save(&[session_entry("s-docs", "t-docs", &repo, None, None)]).unwrap();
        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);

        // Default (`allowDocuments` omitted or false) rejects documents & SVG with `invalid_params`.
        for doc_path in ["out/spec.pdf", "out/readme.md", "out/notes.txt", "out/icon.svg"] {
            let err = dispatch_req(
                &host,
                &conn,
                &viewer,
                "session.mediaPreview",
                json!({ "sessionId": "s-docs", "path": doc_path }),
            )
            .unwrap_err();
            assert_eq!(super::super::error_response("1", &err)["error"]["code"], "invalid_params");
        }

        // With `allowDocuments: true`, all supported document MIME types preview cleanly.
        std::fs::write(repo.join("out/brief.docx"), b"PK\x03\x04docx").unwrap();
        std::fs::write(repo.join("out/deck.pptx"), b"PK\x03\x04pptx").unwrap();
        std::fs::write(repo.join("out/sheet.xlsx"), b"PK\x03\x04xlsx").unwrap();
        std::fs::write(repo.join("out/memo.rtf"), b"{\\rtf1 hi}").unwrap();
        std::fs::write(repo.join("out/arch.excalidraw"), b"{\"type\":\"excalidraw\"}").unwrap();
        for (doc_path, expected_mime) in [
            ("out/spec.pdf", "application/pdf"),
            ("out/readme.md", "text/markdown"),
            ("out/notes.txt", "text/plain"),
            ("out/page.html", "text/html"),
            ("out/data.json", "application/json"),
            ("out/table.csv", "text/csv"),
            ("out/icon.svg", "image/svg+xml"),
            ("out/brief.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            ("out/deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
            ("out/sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            ("out/memo.rtf", "application/rtf"),
            ("out/arch.excalidraw", "application/vnd.excalidraw+json"),
        ] {
            let reply = dispatch_req(
                &host,
                &conn,
                &viewer,
                "session.mediaPreview",
                json!({ "sessionId": "s-docs", "path": doc_path, "allowDocuments": true }),
            )
            .unwrap();
            assert_eq!(reply["mediaType"], expected_mime, "path={doc_path}");
            assert!(!reply["data"].as_str().unwrap().is_empty());
        }

        // Security: secret filenames are refused everywhere (even in workspace or when transcript-mentioned).
        std::fs::write(repo.join("out/auth.json"), b"{\"token\":\"nope\"}").unwrap();
        std::fs::write(repo.join("out/.credentials.json"), b"{\"secret\":\"nope\"}").unwrap();
        let ext_blocked = outside.join("credentials.json");
        std::fs::write(&ext_blocked, b"{\"apiKey\":\"secret\"}").unwrap();
        let log_path = store::log_path("s-docs", "t-docs").unwrap();
        if let Some(parent) = log_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(
            &log_path,
            format!(
                "{{\"id\":\"e1\",\"seq\":1,\"sessionId\":\"s-docs\",\"tabId\":\"t-docs\",\"ts\":\"2026-12-27T00:00:00Z\",\"payload\":{{\"type\":\"assistant_text\",\"text\":\"Check --input=/Volumes/Private/report.pdf and url=file:///Volumes/Private/spec.pdf and {}\"}}}}\n",
                ext_blocked.display()
            ),
        )
        .unwrap();
        for (idx, blocked_path) in [
            "out/auth.json".to_string(),
            "out/.credentials.json".to_string(),
            ext_blocked.to_string_lossy().into_owned(),
        ]
        .into_iter()
        .enumerate()
        {
            let err = dispatch_req(
                &host,
                &conn,
                &viewer,
                "session.mediaPreview",
                json!({ "sessionId": "s-docs", "path": blocked_path, "allowDocuments": true }),
            )
            .unwrap_err();
            assert_eq!(
                super::super::error_response("1", &err)["error"]["code"],
                "path_forbidden",
                "blocked filename case #{idx} must be denied"
            );
        }

        // Security: `allowDocuments: true` never grants read access to `~/.claude` or `~/.codex` configs/credentials.
        if let Some(home) = dirs::home_dir() {
            for (idx, agent_path) in [
                home.join(".codex").join("auth.json"),
                home.join(".claude").join(".credentials.json"),
                home.join(".claude").join("settings.json"),
            ]
            .into_iter()
            .enumerate()
            {
                assert!(
                    is_forbidden_external_document_path(&agent_path),
                    "agent config case #{idx} must be forbidden for document preview"
                );
                let err = dispatch_req(
                    &host,
                    &conn,
                    &viewer,
                    "session.mediaPreview",
                    json!({
                        "sessionId": "s-docs",
                        "path": agent_path.to_string_lossy(),
                        "allowDocuments": true
                    }),
                )
                .unwrap_err();
                assert_eq!(
                    super::super::error_response("1", &err)["error"]["code"],
                    "path_forbidden",
                    "agent config case #{idx} must be denied over RPC"
                );
            }
        }

        // Security: `artifacts.list` redacts `key=value` absolute paths and `file://` URLs in snippets.
        let listed_docs = dispatch_req(
            &host,
            &conn,
            &viewer,
            "artifacts.list",
            json!({ "sessionId": "s-docs" }),
        )
        .unwrap();
        assert!(
            !listed_docs.to_string().contains("/Volumes/Private"),
            "artifacts.list leaked =prefixed private host path"
        );

        // Windows relative backslash separator resolves cleanly inside workspace.
        let win_rel = dispatch_req(
            &host,
            &conn,
            &viewer,
            "session.mediaPreview",
            json!({ "sessionId": "s-docs", "path": r"out\video.mp4" }),
        )
        .unwrap();
        assert_eq!(win_rel["mediaType"], "video/mp4");
        assert_eq!(
            general_purpose::STANDARD.decode(win_rel["data"].as_str().unwrap()).unwrap(),
            b"mp4data"
        );

        // `file://` URL pointing to local workspace file resolves cleanly.
        let video_url = file_url(&repo.join("out/video.mp4"));
        let from_url = dispatch_req(
            &host,
            &conn,
            &viewer,
            "session.mediaPreview",
            json!({ "sessionId": "s-docs", "path": video_url }),
        )
        .unwrap();
        assert_eq!(from_url["mediaType"], "video/mp4");

        // Windows traversal, UNC shares (including `file:///` encoded variants), rooted backslash, and unrelated Windows drive paths are forbidden.
        for bad in [
            r"..\outside\secret.png",
            r"\Windows\System32\drivers\etc\hosts.txt",
            r"\\server\share\video.mp4",
            "file://server/share/video.mp4",
            "file:////attacker.com/share/clip.mp4",
            "file:///%5c%5cattacker.com%5cshare%5cclip.mp4",
            "file://localhost//attacker.com/share/clip.mp4",
            "file:///C:relative/clip.mp4",
            r"C:\Users\other\secret.png",
            "file:///C:/Users/other/secret.png",
            "C:relative.png",
        ] {
            let err = dispatch_req(
                &host,
                &conn,
                &viewer,
                "session.mediaPreview",
                json!({ "sessionId": "s-docs", "path": bad, "allowDocuments": true }),
            )
            .unwrap_err();
            assert_eq!(
                super::super::error_response("1", &err)["error"]["code"],
                "path_forbidden",
                "bad={bad}"
            );
        }

        // Pure cross-platform Windows path normalization and drive prefix stripping unit checks.
        assert_eq!(
            normalize_media_path_input("file:///C:/Users/Dev/Repo/out/clip.mp4").as_deref(),
            Some("C:/Users/Dev/Repo/out/clip.mp4")
        );
        assert_eq!(
            normalize_media_path_input("file:///C:/Users/Dev/My%20Videos/clip.mp4").as_deref(),
            Some("C:/Users/Dev/My Videos/clip.mp4")
        );
        assert!(normalize_media_path_input("file://server/share/clip.mp4").is_none());
        assert!(normalize_media_path_input("file:////attacker.com/share/clip.mp4").is_none());
        assert!(normalize_media_path_input("file:///%5c%5cattacker.com%5cshare%5cclip.mp4").is_none());
        assert!(normalize_media_path_input("file://localhost//attacker.com/share/clip.mp4").is_none());
        assert!(normalize_media_path_input("file:///C:relative/clip.mp4").is_none());
        assert!(normalize_media_path_input(r"\\server\share\clip.mp4").is_none());
        assert!(normalize_media_path_input("C:relative.mp4").is_none());
        assert!(is_windows_drive_path(r"C:\Users\Dev\clip.mp4"));
        assert!(is_windows_drive_path("D:/Videos/clip.mp4"));
        assert_eq!(
            strip_prefix_cross_platform("C:/Users/Dev/Repo/out/clip.mp4", r"C:\Users\Dev\Repo").as_deref(),
            Some("out/clip.mp4")
        );
        assert_eq!(
            strip_prefix_cross_platform(r"c:\Users\Dev\Repo\out\clip.mp4", r"C:\Users\Dev\Repo").as_deref(),
            Some("out/clip.mp4")
        );
        assert!(
            strip_prefix_cross_platform(r"C:\Users\Dev\Repo\..\secret.png", r"C:\Users\Dev\Repo").is_none()
        );
    }

    #[test]
    fn artifacts_list_deduplicates_across_messages_and_tabs_and_video_thumbnail_never_streams_full_video() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("repo");
        std::fs::create_dir_all(repo.join("demos")).unwrap();
        let big_video = repo.join("demos/05-connected-calendar.mp4");
        // Write a non-playable 6 MiB dummy video so thumbnail extraction falls back cleanly
        // and proves `thumbnail: true` never sends raw multi-MB video bytes.
        std::fs::write(&big_video, vec![0x11u8; 6 * 1024 * 1024]).unwrap();
        std::fs::write(repo.join("SUMMARY-REPORT.md"), "# Summary\nAll good.\n").unwrap();

        let session_id = "sess-dedup-thumb";
        let mut entry = session_entry(session_id, "tab-1", &repo, None, None);
        let mut tab2 = entry.tabs[0].clone();
        tab2.id = "tab-2".into();
        tab2.title = Some("@worker-1".into());
        entry.tabs.push(tab2);
        index::save(&[entry]).unwrap();

        // Mention the same video and markdown report across multiple messages and both tabs.
        let tab1_lines = [
            json!({
                "seq": 1,
                "ts": "2026-12-28T05:00:00Z",
                "payload": { "type": "assistant_text", "text": "See demos/05-connected-calendar.mp4 and SUMMARY-REPORT.md" }
            }),
            json!({
                "seq": 2,
                "ts": "2026-12-28T05:05:00Z",
                "payload": { "type": "assistant_text", "text": "Updated demos/05-connected-calendar.mp4 and SUMMARY-REPORT.md" }
            }),
        ];
        let tab2_lines = [
            json!({
                "seq": 1,
                "ts": "2026-12-28T05:03:00Z",
                "payload": { "type": "user_message", "text": "Swarm worker: inspect SUMMARY-REPORT.md and demos/05-connected-calendar.mp4" }
            }),
        ];
        let write_log = |tab_id: &str, lines: &[Value]| {
            let p = store::log_path(session_id, tab_id).unwrap();
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            let content = lines.iter().map(|v| serde_json::to_string(v).unwrap()).collect::<Vec<_>>().join("\n");
            std::fs::write(p, format!("{content}\n")).unwrap();
        };
        write_log("tab-1", &tab1_lines);
        write_log("tab-2", &tab2_lines);

        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        let listed = dispatch_req(
            &host,
            &conn,
            &viewer,
            "artifacts.list",
            json!({ "sessionId": session_id }),
        )
        .unwrap();
        let chat_items = listed["chatItems"].as_array().unwrap();
        assert_eq!(chat_items.len(), 2, "duplicate mentions across messages/tabs must deduplicate to 2 unique files");

        let video_item = chat_items.iter().find(|i| i["filename"] == "05-connected-calendar.mp4").unwrap();
        assert_eq!(video_item["seq"], 2, "deduplication must keep the newest mention");
        let token = video_item["previewPath"].as_str().unwrap();

        // Thumbnail request for a 6 MiB video must NEVER return raw video bytes or chunked video data.
        let thumb = dispatch_req(
            &host,
            &conn,
            &viewer,
            "session.mediaPreview",
            json!({ "sessionId": session_id, "path": token, "thumbnail": true }),
        )
        .unwrap();
        assert_eq!(thumb["thumbnail"], true);
        assert!(thumb.get("hasMore").is_none());
        assert!(thumb["data"].as_str().unwrap().len() <= 350_000, "thumbnail payload must remain small");
        // Token resolution must now be cached on the connection for subsequent chunks.
        assert!(conn.cached_chat_media_token(session_id, token).is_some());

        // Security: a fake `.mp4` containing an `ffconcat` playlist pointing to a secret file
        // must be rejected by container magic validation and strict demuxer flags, never rendered.
        let secret_outside = workspace.path().join("host-secret.txt");
        std::fs::write(&secret_outside, b"TOP_SECRET_HOST_TOKEN_12345").unwrap();
        let ffconcat_mp4 = repo.join("demos/evil-playlist.mp4");
        std::fs::write(
            &ffconcat_mp4,
            format!("ffconcat version 1.0\nfile '{}'\n", secret_outside.display()),
        )
        .unwrap();
        let evil_thumb = dispatch_req(
            &host,
            &conn,
            &viewer,
            "session.mediaPreview",
            json!({ "sessionId": session_id, "path": "demos/evil-playlist.mp4", "thumbnail": true }),
        )
        .unwrap();
        assert_eq!(evil_thumb["thumbnail"], true);
        assert_eq!(evil_thumb["thumbnailUnavailable"], true);
        assert_eq!(evil_thumb["data"], "");
    }

    #[test]
    fn resumable_chunked_attachment_upload_survives_pause_resume_and_exceeds_5mb() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let repo = workspace.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();

        let session_id = "sess-upload";
        index::save(&[session_entry(session_id, "tab-up", &repo, None, None)]).unwrap();

        let (host, conn, driver) = test_phone_connection(DeviceScope::Driver);
        let viewer = DeviceEntry { scope: DeviceScope::Viewer, ..driver.clone() };

        // View-only devices cannot initiate uploads (both at wire allowlist and RPC dispatch).
        assert!(!super::super::allowed_method(DeviceScope::Viewer, "attachments.uploadInit"));
        assert!(!super::super::allowed_method(DeviceScope::Viewer, "attachments.uploadChunk"));
        assert!(!super::super::allowed_method(DeviceScope::Viewer, "attachments.uploadFinish"));
        assert!(!super::super::allowed_method(DeviceScope::Viewer, "attachments.uploadCancel"));
        let forbidden = dispatch_req(
            &host,
            &conn,
            &viewer,
            "attachments.uploadInit",
            json!({
                "sessionId": session_id,
                "name": "demo.mp4",
                "mediaType": "video/mp4",
                "totalBytes": 100
            }),
        )
        .unwrap_err();
        assert!(forbidden.to_string().contains("read-only"), "got: {forbidden}");

        // Zero-byte uploads must be rejected cleanly.
        let empty_err = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadInit",
            json!({
                "sessionId": session_id,
                "name": "empty.mp4",
                "mediaType": "video/mp4",
                "totalBytes": 0,
            }),
        )
        .unwrap_err();
        assert_eq!(super::super::error_response("1", &empty_err)["error"]["code"], "invalid_params");

        // Build a 6 MiB video payload (strictly larger than the old 5 MiB limit).
        let total_len: usize = 6 * 1024 * 1024 + 123;
        let payload: Vec<u8> = (0..total_len).map(|i| ((i * 31) % 251) as u8).collect();
        let upload_id = "upload-video-6mb-0001";

        let init = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadInit",
            json!({
                "sessionId": session_id,
                "uploadId": upload_id,
                "name": "screen-recording.mp4",
                "mediaType": "video/mp4",
                "totalBytes": total_len,
            }),
        )
        .unwrap();
        assert_eq!(init["uploadId"], upload_id);
        assert_eq!(init["receivedBytes"], 0);
        assert_eq!(init["alreadyComplete"], false);
        let chunk_bytes = init["chunkBytes"].as_u64().unwrap() as usize;
        assert!((16 * 1024..=MAX_UPLOAD_CHUNK_BYTES).contains(&chunk_bytes));

        // Upload the first half, then simulate disconnect + reconnect resume.
        let midpoint = chunk_bytes * 5;
        let mut offset = 0usize;
        while offset < midpoint {
            let end = (offset + chunk_bytes).min(midpoint);
            let res = dispatch_req(
                &host,
                &conn,
                &driver,
                "attachments.uploadChunk",
                json!({
                    "sessionId": session_id,
                    "uploadId": upload_id,
                    "offset": offset,
                    "data": general_purpose::STANDARD.encode(&payload[offset..end]),
                }),
            )
            .unwrap();
            assert_eq!(res["receivedBytes"], end as u64);
            offset = end;
        }

        // Duplicate chunk retry after lost ACK is idempotent.
        let dup = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadChunk",
            json!({
                "sessionId": session_id,
                "uploadId": upload_id,
                "offset": 0,
                "data": general_purpose::STANDARD.encode(&payload[0..chunk_bytes]),
            }),
        )
        .unwrap();
        assert_eq!(dup["receivedBytes"], midpoint as u64);

        // Offset mismatch error must preserve `data.receivedBytes` through `phone::error_response`
        // so the mobile uploader can rewind and resume over a real socket.
        let mismatch_err = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadChunk",
            json!({
                "sessionId": session_id,
                "uploadId": upload_id,
                "offset": midpoint + 4096,
                "data": general_purpose::STANDARD.encode(b"ahead"),
            }),
        )
        .unwrap_err();
        let mismatch_wire = super::super::error_response("req-offset", &mismatch_err);
        assert_eq!(mismatch_wire["error"]["code"], "invalid_params");
        assert_eq!(mismatch_wire["error"]["data"]["receivedBytes"], midpoint as u64);

        // Incomplete finish must also preserve `data.receivedBytes` through `phone::error_response`.
        let incomplete_err = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadFinish",
            json!({ "sessionId": session_id, "uploadId": upload_id }),
        )
        .unwrap_err();
        let incomplete_wire = super::super::error_response("req-fin", &incomplete_err);
        assert_eq!(incomplete_wire["error"]["data"]["receivedBytes"], midpoint as u64);

        // Resume after disconnect: `uploadInit` returns exact `receivedBytes`.
        let resumed = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadInit",
            json!({
                "sessionId": session_id,
                "uploadId": upload_id,
                "name": "screen-recording.mp4",
                "mediaType": "video/mp4",
                "totalBytes": total_len,
            }),
        )
        .unwrap();
        assert_eq!(resumed["receivedBytes"], midpoint as u64);
        assert_eq!(resumed["alreadyComplete"], false);

        // Finish remaining chunks from resumed offset.
        offset = resumed["receivedBytes"].as_u64().unwrap() as usize;
        while offset < total_len {
            let end = (offset + chunk_bytes).min(total_len);
            let res = dispatch_req(
                &host,
                &conn,
                &driver,
                "attachments.uploadChunk",
                json!({
                    "sessionId": session_id,
                    "uploadId": upload_id,
                    "offset": offset,
                    "data": general_purpose::STANDARD.encode(&payload[offset..end]),
                }),
            )
            .unwrap();
            assert_eq!(res["receivedBytes"], end as u64);
            assert_eq!(res["complete"], end == total_len);
            offset = end;
        }

        // Finalize (and verify idempotent second finish call).
        let finished = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadFinish",
            json!({ "sessionId": session_id, "uploadId": upload_id }),
        )
        .unwrap();
        assert_eq!(finished["sizeBytes"], total_len as u64);
        assert_eq!(finished["name"], "screen-recording.mp4");
        let finished_again = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadFinish",
            json!({ "sessionId": session_id, "uploadId": upload_id }),
        )
        .unwrap();
        assert_eq!(finished_again["sizeBytes"], total_len as u64);

        // Invalid override metadata in UploadedAttachmentRef must be rejected.
        assert!(
            prepare_uploaded_attachments(
                session_id,
                vec![UploadedAttachmentRef {
                    upload_id: upload_id.into(),
                    name: Some("terminalx.json".into()),
                    media_type: Some("video/mp4".into()),
                }],
                0,
            )
            .is_err()
        );
        assert!(
            prepare_uploaded_attachments(
                session_id,
                vec![UploadedAttachmentRef {
                    upload_id: upload_id.into(),
                    name: Some("ok.mp4".into()),
                    media_type: Some("bad\n\r/type".into()),
                }],
                0,
            )
            .is_err()
        );

        // Verify `prepare_uploaded_attachments` resolves the 6 MiB video to an attachment path
        // whose exact bytes match `payload`.
        let (images, paths) = prepare_uploaded_attachments(
            session_id,
            vec![UploadedAttachmentRef {
                upload_id: upload_id.into(),
                name: Some("screen-recording.mp4".into()),
                media_type: Some("video/mp4".into()),
            }],
            0,
        )
        .unwrap();
        assert!(images.is_empty());
        assert_eq!(paths.len(), 1);
        assert_eq!(std::fs::read(&paths[0]).unwrap(), payload);

        // Security: once attached to a session send, `attachments.uploadCancel` must NOT delete
        // the live finalized attachment file from disk.
        let post_attach_cancel = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadCancel",
            json!({ "sessionId": session_id, "uploadId": upload_id }),
        )
        .unwrap();
        assert_eq!(post_attach_cancel["cancelled"], false);
        assert!(Path::new(&paths[0]).is_file(), "attached file must remain intact on disk");

        // Combined inline image budget: if `inline_image_bytes_used` is already near 5 MiB,
        // an additional uploaded image must spill to `@path` instead of exceeding 5 MiB inline.
        let img_id = "upload-img-budget-0003";
        let img_bytes = vec![0x89u8; 4096];
        dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadInit",
            json!({
                "sessionId": session_id,
                "uploadId": img_id,
                "name": "shot.png",
                "mediaType": "image/png",
                "totalBytes": img_bytes.len(),
            }),
        )
        .unwrap();
        dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadChunk",
            json!({
                "sessionId": session_id,
                "uploadId": img_id,
                "offset": 0,
                "data": general_purpose::STANDARD.encode(&img_bytes),
            }),
        )
        .unwrap();
        dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadFinish",
            json!({ "sessionId": session_id, "uploadId": img_id }),
        )
        .unwrap();
        let (spilled_images, spilled_paths) = prepare_uploaded_attachments(
            session_id,
            vec![UploadedAttachmentRef {
                upload_id: img_id.into(),
                name: None,
                media_type: None,
            }],
            ATTACHMENT_BYTES_LIMIT - 100,
        )
        .unwrap();
        assert!(spilled_images.is_empty(), "image pushing combined inline bytes past 5 MiB must spill to path");
        assert_eq!(spilled_paths.len(), 1);

        // Verify cancel removes staging files cleanly.
        let cancel_id = "upload-cancel-0002";
        dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadInit",
            json!({
                "sessionId": session_id,
                "uploadId": cancel_id,
                "name": "clip.mp4",
                "mediaType": "video/mp4",
                "totalBytes": 4096,
            }),
        )
        .unwrap();
        let cancelled = dispatch_req(
            &host,
            &conn,
            &driver,
            "attachments.uploadCancel",
            json!({ "sessionId": session_id, "uploadId": cancel_id }),
        )
        .unwrap();
        assert_eq!(cancelled["cancelled"], true);
    }

    #[test]
    fn resolves_bare_filenames_subrepo_tab_cwds_and_filters_missing_chat_artifacts() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path().join("multi-repo-ws");
        let outside = workspace.path().join("outside");
        let run1_videos = ws.join("e2e-runs/run-1/videos");
        let run2_videos = ws.join("e2e-runs/run-2/videos");
        let app_server = ws.join("app-server");
        let app_ios = ws.join("app-ios");
        std::fs::create_dir_all(&run1_videos).unwrap();
        std::fs::create_dir_all(&run2_videos).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(ws.join("hive")).unwrap();
        std::fs::create_dir_all(ws.join("archive/old")).unwrap();
        std::fs::create_dir_all(app_server.join("contract")).unwrap();
        std::fs::create_dir_all(&app_ios).unwrap();
        std::fs::create_dir_all(ws.join("out")).unwrap();

        let nav_mp4 = run1_videos.join("01-navigation.mp4");
        let auto_mp4 = run2_videos.join("auto-01-core-flows.mp4");
        let script_mp4 = run2_videos.join("script-only-clip.mp4");
        let summary_md = ws.join("e2e-runs/run-1/SUMMARY-REPORT.md");
        let hive_status = ws.join("hive/status.md");
        let old_status = ws.join("archive/old/status.md");
        let root_claude = ws.join("CLAUDE.md");
        let server_claude = app_server.join("CLAUDE.md");
        let ios_claude = app_ios.join("CLAUDE.md");
        let server_contract = app_server.join("contract/README.md");
        let secret_file = ws.join("e2e-runs/run-2/credentials.json");
        let external_spaced_mp4 = outside.join("my clip.mp4");

        std::fs::write(&nav_mp4, b"\x00\x00\x00\x14ftypqt  nav-bytes").unwrap();
        std::fs::write(&auto_mp4, b"\x00\x00\x00\x14ftypqt  auto-bytes").unwrap();
        std::fs::write(&script_mp4, b"\x00\x00\x00\x14ftypqt  script-bytes").unwrap();
        std::fs::write(&summary_md, b"# Summary Report\n").unwrap();
        std::fs::write(&hive_status, b"# Hive Status\n").unwrap();
        std::fs::write(&old_status, b"# Old Status\n").unwrap();
        // Root workspace ALSO has a CLAUDE.md so we verify tab.cwd_override() takes precedence over session.cwd.
        std::fs::write(&root_claude, b"# Root Guide\n").unwrap();
        std::fs::write(&server_claude, b"# Server Guide\n").unwrap();
        std::fs::write(&ios_claude, b"# iOS Guide\n").unwrap();
        std::fs::write(&server_contract, b"# Contract Readme\n").unwrap();
        std::fs::write(&secret_file, b"{\"secret\":true}").unwrap();
        std::fs::write(&external_spaced_mp4, b"\x00\x00\x00\x14ftypqt  space-clip").unwrap();

        let outside_img = outside.join("leak.png");
        std::fs::write(&outside_img, b"\x89PNG\r\n\x1a\nleak").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside_img, ws.join("out/escape.png")).unwrap();

        // Security: symlink with a `.png` extension pointing to a non-secret `.json` inside
        // `~/.claude` or `~/.codex` (if one exists on this machine) or to a secret file.
        #[cfg(unix)]
        let disguised_secret_png = {
            let link = outside.join("disguised-secret.png");
            std::os::unix::fs::symlink(&secret_file, &link).unwrap();
            link
        };
        #[cfg(unix)]
        let disguised_agent_doc_png: Option<std::path::PathBuf> = dirs::home_dir().and_then(|home| {
            let target = [
                home.join(".claude").join("settings.json"),
                home.join(".codex").join("config.toml"),
                home.join(".codex").join("auth.json"),
            ]
            .into_iter()
            .find(|p| p.is_file())?;
            let link = outside.join("disguised-agent-doc.png");
            std::os::unix::fs::symlink(&target, &link).ok()?;
            Some(link)
        });

        let session_id = "sess-demo-scenarios";
        let mut entry = session_entry(session_id, "tab-main", &ws, None, None);
        let mut server_tab = entry.tabs[0].clone();
        server_tab.id = "tab-server".into();
        server_tab.title = Some("@fix-server".into());
        server_tab.set_cwd_override(Some(app_server.to_string_lossy().into_owned()));
        let mut ios_tab = entry.tabs[0].clone();
        ios_tab.id = "tab-ios".into();
        ios_tab.title = Some("@fix-ios".into());
        ios_tab.set_cwd_override(Some(app_ios.to_string_lossy().into_owned()));
        entry.tabs.push(server_tab);
        entry.tabs.push(ios_tab);
        index::save(&[entry]).unwrap();

        let write_log = |tab_id: &str, lines: &[Value]| {
            let p = store::log_path(session_id, tab_id).unwrap();
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            let content = lines
                .iter()
                .map(|v| serde_json::to_string(v).unwrap())
                .collect::<Vec<_>>()
                .join("\n");
            std::fs::write(p, format!("{content}\n")).unwrap();
        };

        let external_spaced_url = file_url(&external_spaced_mp4).replace(' ', "%20");
        #[cfg(unix)]
        let disguised_mentions = {
            let mut s = format!(" [DisguisedSecret](file://{})", disguised_secret_png.display());
            if let Some(ref agent_link) = disguised_agent_doc_png {
                s.push_str(&format!(" [DisguisedAgent](file://{})", agent_link.display()));
            }
            s
        };
        #[cfg(not(unix))]
        let disguised_mentions = String::new();

        // Main tab mirrors Demo scenarios testing: bare filenames before/after file:// links,
        // tool output containing full video path followed by bare filename in assistant_text,
        // BFS-only bare filename, ambiguous `status.md` disambiguated by `hive/status.md`,
        // percent-encoded external file:// URL, glob wildcard, nonexistent file, and secret filename.
        write_log(
            "tab-main",
            &[
                json!({
                    "seq": 1,
                    "ts": "2026-12-28T10:00:01Z",
                    "payload": {
                        "type": "assistant_text",
                        "text": "Recorded `01-navigation.mp4`, glob `screenshots/recheck-*.png`, missing `missing-key.txt`, and `deleted-video.mp4`."
                    }
                }),
                json!({
                    "seq": 2,
                    "ts": "2026-12-28T10:01:00Z",
                    "payload": {
                        "type": "assistant_text",
                        "text": format!(
                            "Full link: [01-navigation.mp4]({}) and [SUMMARY-REPORT.md]({}) and [Spaced Clip]({}). Checked `hive/status.md`.{}",
                            file_url(&nav_mp4),
                            file_url(&summary_md),
                            external_spaced_url,
                            disguised_mentions
                        )
                    }
                }),
                json!({
                    "seq": 3,
                    "ts": "2026-12-28T10:02:00Z",
                    "payload": {
                        "type": "tool_call_completed",
                        "callId": "call-rec-1",
                        "result": {
                            "exitCode": 0,
                            "text": format!("Recording completed.\nWrote video to: {}\n", auto_mp4.display())
                        }
                    }
                }),
                json!({
                    "seq": 4,
                    "ts": "2026-12-28T10:03:00Z",
                    "payload": {
                        "type": "assistant_text",
                        "text": "Recorded proof video (`auto-01-core-flows.mp4`), helper clip (`script-only-clip.mp4`), updated `SUMMARY-REPORT.md`, `status.md`, `contract/README.md`, and ignored `credentials.json`."
                    }
                }),
            ],
        );

        write_log(
            "tab-server",
            &[json!({
                "seq": 1,
                "ts": "2026-12-28T10:01:30Z",
                "payload": {
                    "type": "assistant_text",
                    "text": "Read `CLAUDE.md` and edited `contract/README.md`."
                }
            })],
        );

        let (host, conn, viewer) = test_phone_connection(DeviceScope::Viewer);
        let listed = dispatch_req(
            &host,
            &conn,
            &viewer,
            "artifacts.list",
            json!({ "sessionId": session_id }),
        )
        .unwrap();

        let ws_str = ws.to_string_lossy().to_string();
        assert!(!listed.to_string().contains(&ws_str), "artifacts.list must never leak workspace path");

        let chat_items = listed["chatItems"].as_array().unwrap();
        let names: Vec<&str> = chat_items
            .iter()
            .filter_map(|i| i["filename"].as_str())
            .collect();

        // Real files resolve and deduplicate cleanly; globs, missing files, and secrets are omitted.
        assert_eq!(
            names.iter().filter(|&&n| n == "01-navigation.mp4").count(),
            1,
            "bare mention and file:// link for 01-navigation.mp4 must collapse into one row; got {names:?}"
        );
        assert_eq!(
            names.iter().filter(|&&n| n == "SUMMARY-REPORT.md").count(),
            1,
            "bare mention and file:// link for SUMMARY-REPORT.md must collapse into one row; got {names:?}"
        );
        assert!(names.contains(&"auto-01-core-flows.mp4"), "tool-logged bare video must appear; got {names:?}");
        assert!(names.contains(&"script-only-clip.mp4"), "unique subdir video must appear; got {names:?}");
        assert!(names.contains(&"status.md"), "status.md must appear; got {names:?}");
        assert!(names.contains(&"CLAUDE.md"), "subrepo tab CLAUDE.md must appear; got {names:?}");
        assert!(names.contains(&"README.md"), "subrepo contract/README.md must appear; got {names:?}");
        assert!(names.contains(&"my clip.mp4"), "percent-encoded external file:// clip must appear; got {names:?}");
        assert!(!names.contains(&"recheck-*.png"), "glob wildcard must never appear in chatItems");
        assert!(!names.contains(&"missing-key.txt"), "missing file must never appear in chatItems");
        assert!(!names.contains(&"deleted-video.mp4"), "missing video must never appear in chatItems");
        assert!(!names.contains(&"credentials.json"), "secret file must never appear in chatItems");
        assert!(!names.contains(&"disguised-secret.png"), "symlink to secret file must never appear in chatItems");
        assert!(!names.contains(&"disguised-agent-doc.png"), "symlink to ~/.claude/.codex doc must never appear in chatItems");

        // Every single item in `artifacts.list` must preview cleanly BOTH on the warm connection
        // AND on a brand-new cold connection (without relying on `artifacts.list` pre-caching).
        let (host_cold, conn_cold, viewer_cold) = test_phone_connection(DeviceScope::Viewer);
        for item in chat_items {
            let token = item["previewPath"].as_str().unwrap();
            let kind = item["kind"].as_str().unwrap();
            let allow_docs = kind != "image" && kind != "video";
            assert!(item["sizeBytes"].as_u64().unwrap_or(0) > 0, "item {item} must carry real sizeBytes");

            for (label, h, c, v) in [("warm", &host, &conn, &viewer), ("cold", &host_cold, &conn_cold, &viewer_cold)] {
                let preview = dispatch_req(
                    h,
                    c,
                    v,
                    "session.mediaPreview",
                    json!({ "sessionId": session_id, "path": token, "allowDocuments": allow_docs }),
                )
                .unwrap_or_else(|e| panic!("{label} preview failed for {item}: {e}"));
                assert_eq!(preview["path"], token);
                assert!(!preview.to_string().contains(&ws_str));
            }
        }

        // Verify tab-server's CLAUDE.md token served app-server/CLAUDE.md (not root ws/CLAUDE.md or app-ios/CLAUDE.md),
        // AND verify that a failed cold preview (e.g. allowDocuments: false) does NOT poison the token cache with
        // a tab-less relative path on subsequent retry with allowDocuments: true.
        let claude_item = chat_items.iter().find(|i| i["filename"] == "CLAUDE.md").unwrap();
        let claude_token = claude_item["previewPath"].as_str().unwrap();
        let (host_retry, conn_retry, viewer_retry) = test_phone_connection(DeviceScope::Viewer);
        let first_fail = dispatch_req(
            &host_retry,
            &conn_retry,
            &viewer_retry,
            "session.mediaPreview",
            json!({
                "sessionId": session_id,
                "path": claude_token,
                "allowDocuments": false
            }),
        )
        .unwrap_err();
        assert_eq!(super::super::error_response("1", &first_fail)["error"]["code"], "invalid_params");
        assert!(
            conn_retry.cached_chat_media_token(session_id, claude_token).is_none(),
            "failed cold chat-media preview must not cache an unresolved tab-less path"
        );
        let claude_retry = dispatch_req(
            &host_retry,
            &conn_retry,
            &viewer_retry,
            "session.mediaPreview",
            json!({
                "sessionId": session_id,
                "path": claude_token,
                "allowDocuments": true
            }),
        )
        .unwrap();
        assert_eq!(
            general_purpose::STANDARD.decode(claude_retry["data"].as_str().unwrap()).unwrap(),
            b"# Server Guide\n"
        );
        // Warm cache from `artifacts.list` must also serve app-server/CLAUDE.md (not root CLAUDE.md).
        let claude_warm = dispatch_req(
            &host,
            &conn,
            &viewer,
            "session.mediaPreview",
            json!({
                "sessionId": session_id,
                "path": claude_token,
                "allowDocuments": true
            }),
        )
        .unwrap();
        assert_eq!(
            general_purpose::STANDARD.decode(claude_warm["data"].as_str().unwrap()).unwrap(),
            b"# Server Guide\n"
        );

        // Verify percent-encoded external `file://` URL works on BOTH warm (`artifacts.list` cache) and cold connections.
        let spaced_item = chat_items.iter().find(|i| i["filename"] == "my clip.mp4").unwrap();
        let spaced_token = spaced_item["previewPath"].as_str().unwrap();
        for (label, h, c, v) in [("warm", &host, &conn, &viewer), ("cold", &host_cold, &conn_cold, &viewer_cold)] {
            let reply = dispatch_req(
                h,
                c,
                v,
                "session.mediaPreview",
                json!({ "sessionId": session_id, "path": spaced_token }),
            )
            .unwrap_or_else(|e| panic!("{label} preview failed for percent-encoded external clip: {e}"));
            assert_eq!(
                general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap(),
                b"\x00\x00\x00\x14ftypqt  space-clip"
            );
        }

        // Chat thumbnail & tap path (direct relative / bare filenames, no chat-media token):
        for (raw_path, allow_docs, expected) in [
            ("auto-01-core-flows.mp4", false, b"\x00\x00\x00\x14ftypqt  auto-bytes".as_slice()),
            ("01-navigation.mp4", false, b"\x00\x00\x00\x14ftypqt  nav-bytes".as_slice()),
            ("script-only-clip.mp4", false, b"\x00\x00\x00\x14ftypqt  script-bytes".as_slice()),
            ("SUMMARY-REPORT.md", true, b"# Summary Report\n".as_slice()),
            ("status.md", true, b"# Hive Status\n".as_slice()),
            ("contract/README.md", true, b"# Contract Readme\n".as_slice()),
        ] {
            let reply = dispatch_req(
                &host_cold,
                &conn_cold,
                &viewer_cold,
                "session.mediaPreview",
                json!({ "sessionId": session_id, "path": raw_path, "allowDocuments": allow_docs }),
            )
            .unwrap_or_else(|e| panic!("direct chat preview failed for {raw_path}: {e}"));
            assert_eq!(reply["path"], raw_path);
            assert_eq!(
                general_purpose::STANDARD.decode(reply["data"].as_str().unwrap()).unwrap(),
                expected,
                "wrong bytes for {raw_path}"
            );
            assert!(!reply.to_string().contains(&ws_str));
        }

        // Video thumbnail request for bare filename succeeds without `not_found`.
        let thumb_reply = dispatch_req(
            &host_cold,
            &conn_cold,
            &viewer_cold,
            "session.mediaPreview",
            json!({ "sessionId": session_id, "path": "auto-01-core-flows.mp4", "thumbnail": true }),
        )
        .unwrap();
        assert_eq!(thumb_reply["thumbnail"], true);
        assert_eq!(thumb_reply["sizeBytes"], b"\x00\x00\x00\x14ftypqt  auto-bytes".len() as u64);

        // Truly missing files return `not_found`.
        for missing in ["missing-key.txt", "deleted-video.mp4", "screenshots/recheck-*.png"] {
            let err = dispatch_req(
                &host_cold,
                &conn_cold,
                &viewer_cold,
                "session.mediaPreview",
                json!({ "sessionId": session_id, "path": missing, "allowDocuments": true }),
            )
            .unwrap_err();
            assert_eq!(
                super::super::error_response("1", &err)["error"]["code"],
                "not_found",
                "expected not_found for {missing}"
            );
        }

        // Security: escaping symlink, symlink extension confusion (`.png` -> secret or `~/.claude`/`.codex`),
        // and secret filename remain `path_forbidden`.
        #[cfg(unix)]
        {
            let err = dispatch_req(
                &host_cold,
                &conn_cold,
                &viewer_cold,
                "session.mediaPreview",
                json!({ "sessionId": session_id, "path": "out/escape.png" }),
            )
            .unwrap_err();
            assert_eq!(super::super::error_response("1", &err)["error"]["code"], "path_forbidden");

            let secret_link_err = dispatch_req(
                &host_cold,
                &conn_cold,
                &viewer_cold,
                "session.mediaPreview",
                json!({
                    "sessionId": session_id,
                    "path": disguised_secret_png.to_string_lossy(),
                    "allowDocuments": true
                }),
            )
            .unwrap_err();
            assert_eq!(super::super::error_response("1", &secret_link_err)["error"]["code"], "path_forbidden");

            if let Some(ref agent_link) = disguised_agent_doc_png {
                let agent_doc_err = dispatch_req(
                    &host_cold,
                    &conn_cold,
                    &viewer_cold,
                    "session.mediaPreview",
                    json!({
                        "sessionId": session_id,
                        "path": agent_link.to_string_lossy(),
                        "allowDocuments": true
                    }),
                )
                .unwrap_err();
                assert_eq!(super::super::error_response("1", &agent_doc_err)["error"]["code"], "path_forbidden");
            }
        }
        let secret_err = dispatch_req(
            &host_cold,
            &conn_cold,
            &viewer_cold,
            "session.mediaPreview",
            json!({ "sessionId": session_id, "path": "credentials.json", "allowDocuments": true }),
        )
        .unwrap_err();
        assert_eq!(super::super::error_response("1", &secret_err)["error"]["code"], "path_forbidden");
    }

    #[test]
    fn a_reconnecting_connection_reuses_the_runtimes_sync_cache() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        index::save(&[session_entry("reconn-sess", "tab-1", workspace.path(), None, None)]).unwrap();
        let path = store::log_path("reconn-sess", "tab-1").unwrap();
        write_log(&path, &(1..=40).map(prompt).collect::<Vec<_>>());

        let (host, conn1, dev) = test_phone_connection(DeviceScope::Driver);
        let first = dispatch_req(
            &host,
            &conn1,
            &dev,
            "session.sync",
            json!({ "sessionId": "reconn-sess", "tabId": "tab-1" }),
        )
        .unwrap();
        let checkpoint = cursor(&first);
        assert!(conn1.sync_cache.matching("reconn-sess", "tab-1", &checkpoint).is_some());
        drop(conn1);

        // Reconnect as a brand-new MobileConnection on the same MobileRuntime.
        let (tx, _rx) = mpsc::channel(16);
        let conn2 = Arc::new(
            MobileConnection::new(&host, &dev, host.mobile.clone(), tx, Transport::Direct, None).unwrap(),
        );
        assert!(
            conn2.sync_cache.matching("reconn-sess", "tab-1", &checkpoint).is_some(),
            "reconnecting connection must reuse MobileRuntime's verified checkpoint"
        );
        assert!(
            !conn2.sync_cache.read_within("reconn-sess", "tab-1", PREFETCH_READING),
            "reconnecting connection must not inherit dead connection's open-tab read state"
        );
        assert!(
            !conn2.sync_cache.continuing("reconn-sess", "tab-1", &checkpoint),
            "reconnecting connection must reconcile instead of inheriting continuation"
        );
        append_log(&path, &[prompt(41)]);
        let expected = sync_page(
            &store::read_lines::<AgentEvent>(&path).unwrap(),
            Some(&checkpoint),
            "reconn-sess",
            "tab-1",
            "req-1",
            conn2.wire.reply_limits(TAIL_RESPONSE_BYTES_LIMIT),
        )
        .unwrap();
        let after = dispatch_req(
            &host,
            &conn2,
            &dev,
            "session.sync",
            json!({ "sessionId": "reconn-sess", "tabId": "tab-1", "cursor": checkpoint }),
        )
        .unwrap();
        assert_eq!(after, expected, "reconnected cached page must equal whole-log sync");
        assert_eq!(after["reset"], false);
        let seqs: Vec<u64> = after["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["seq"].as_u64().unwrap())
            .collect();
        assert_eq!(seqs, vec![41]);
    }

    #[test]
    fn a_reconnecting_connection_safely_resets_when_log_is_truncated_rewritten_or_replaced_while_offline() {
        use std::io::Write;
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        index::save(&[session_entry("mut-sess", "tab-1", workspace.path(), None, None)]).unwrap();
        let path = store::log_path("mut-sess", "tab-1").unwrap();
        write_log(&path, &(1..=80).map(prompt).collect::<Vec<_>>());

        let (host, conn1, dev) = test_phone_connection(DeviceScope::Driver);
        let initial = dispatch_req(
            &host,
            &conn1,
            &dev,
            "session.sync",
            json!({ "sessionId": "mut-sess", "tabId": "tab-1" }),
        )
        .unwrap();
        let mut checkpoint = cursor(&initial);
        drop(conn1);

        let reconnect = |host: &Arc<PhoneHost>, dev: &DeviceEntry| {
            let (tx, _rx) = mpsc::channel(16);
            Arc::new(
                MobileConnection::new(host, dev, host.mobile.clone(), tx, Transport::Direct, None).unwrap(),
            )
        };

        // 1. Rewritten in place at the same length within the 4 KiB fingerprint: must miss and reset.
        let mut changed = store::read_lines::<AgentEvent>(&path).unwrap();
        let last = changed.len() - 1;
        changed[last] = event(
            80,
            Payload::UserMessage {
                author: None,
                bot: None,
                text: "prompt 99".into(),
                images: Vec::new(),
                files: Vec::new(),
                baseline: None,
                queued: false,
                cwd: None,
            },
        );
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .write_all(
                changed
                    .iter()
                    .map(|e| serde_json::to_string(e).unwrap() + "\n")
                    .collect::<String>()
                    .as_bytes(),
            )
            .unwrap();
        let conn2 = reconnect(&host, &dev);
        let rewritten = dispatch_req(
            &host,
            &conn2,
            &dev,
            "session.sync",
            json!({ "sessionId": "mut-sess", "tabId": "tab-1", "cursor": checkpoint }),
        )
        .unwrap();
        assert_eq!(rewritten["reset"], true, "in-place rewrite must miss fingerprint and reset");
        checkpoint = cursor(&rewritten);
        drop(conn2);

        // 2. Replaced atomically via rename (new inode, even longer than before): must miss and reset.
        let replacement = workspace.path().join("rotated.jsonl");
        write_log(&replacement, &(100..=200).map(prompt).collect::<Vec<_>>());
        std::fs::rename(&replacement, &path).unwrap();
        let conn3 = reconnect(&host, &dev);
        let replaced = dispatch_req(
            &host,
            &conn3,
            &dev,
            "session.sync",
            json!({ "sessionId": "mut-sess", "tabId": "tab-1", "cursor": checkpoint }),
        )
        .unwrap();
        assert_eq!(replaced["reset"], true, "rotated file with new inode must reset");
        checkpoint = cursor(&replaced);
        drop(conn3);

        // 3. Truncated in place (shorter file): must miss and reset cleanly.
        write_log(&path, &(1..=5).map(prompt).collect::<Vec<_>>());
        let conn4 = reconnect(&host, &dev);
        let truncated = dispatch_req(
            &host,
            &conn4,
            &dev,
            "session.sync",
            json!({ "sessionId": "mut-sess", "tabId": "tab-1", "cursor": checkpoint }),
        )
        .unwrap();
        assert_eq!(truncated["reset"], true, "truncated file must reset");
        assert_eq!(truncated["events"].as_array().unwrap().len(), 5);
        checkpoint = cursor(&truncated);
        drop(conn4);

        // 4. Partial trailing line written while disconnected: skips partial line via whole-log fallback,
        // then resumes incrementally once the line completes.
        let partial = serde_json::to_string(&prompt(6)).unwrap();
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(&partial.as_bytes()[..16])
            .unwrap();
        let conn5 = reconnect(&host, &dev);
        let mid_write = dispatch_req(
            &host,
            &conn5,
            &dev,
            "session.sync",
            json!({ "sessionId": "mut-sess", "tabId": "tab-1", "cursor": checkpoint }),
        )
        .unwrap();
        assert_eq!(mid_write["reset"], false);
        assert!(mid_write["events"].as_array().unwrap().is_empty());
        drop(conn5);

        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(format!("{}\n", &partial[16..]).as_bytes())
            .unwrap();
        let conn6 = reconnect(&host, &dev);
        let finished = dispatch_req(
            &host,
            &conn6,
            &dev,
            "session.sync",
            json!({ "sessionId": "mut-sess", "tabId": "tab-1", "cursor": checkpoint }),
        )
        .unwrap();
        assert_eq!(finished["reset"], false);
        let seqs: Vec<u64> = finished["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["seq"].as_u64().unwrap())
            .collect();
        assert_eq!(seqs, vec![6]);
    }

    #[test]
    fn concurrent_devices_share_runtime_sync_cache_without_clobbering_cursors_or_per_connection_state() {
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        index::save(&[session_entry("shared-sess", "tab-1", workspace.path(), None, None)]).unwrap();
        let path = store::log_path("shared-sess", "tab-1").unwrap();
        write_log(&path, &(1..=30).map(prompt).collect::<Vec<_>>());

        let (host, conn_a, dev_a) = test_phone_connection(DeviceScope::Driver);
        let mut dev_b = dev_a.clone();
        dev_b.id = "device-b".into();
        let (tx_b, _rx_b) = mpsc::channel(16);
        let conn_b = Arc::new(
            MobileConnection::new(&host, &dev_b, host.mobile.clone(), tx_b, Transport::Direct, None).unwrap(),
        );

        // Device A syncs at 30 events; Device B has NOT read this tab yet.
        let page_a1 = dispatch_req(
            &host,
            &conn_a,
            &dev_a,
            "session.sync",
            json!({ "sessionId": "shared-sess", "tabId": "tab-1" }),
        )
        .unwrap();
        let cur_a = cursor(&page_a1);
        assert!(conn_a.sync_cache.read_within("shared-sess", "tab-1", PREFETCH_READING));
        assert!(
            !conn_b.sync_cache.read_within("shared-sess", "tab-1", PREFETCH_READING),
            "Device A's recent-read heuristic must not leak into Device B"
        );

        // Append more events so Device A gets a multi-page `hasMore` continuation while Device B stays at 30.
        append_log(&path, &(31..=1250).map(prompt).collect::<Vec<_>>());
        let page_a2 = dispatch_req(
            &host,
            &conn_a,
            &dev_a,
            "session.sync",
            json!({ "sessionId": "shared-sess", "tabId": "tab-1", "cursor": cur_a }),
        )
        .unwrap();
        assert_eq!(page_a2["hasMore"], true);
        let cur_a2 = cursor(&page_a2);
        assert!(conn_a.sync_cache.continuing("shared-sess", "tab-1", &cur_a2));
        assert!(
            !conn_b.sync_cache.continuing("shared-sess", "tab-1", &cur_a2),
            "Device A's pagination continuation must stay isolated from Device B"
        );

        // Device B syncs from scratch (cold reset -> lands at 1250): must NOT clobber Device A's mid-pagination cursor.
        let page_b1 = dispatch_req(
            &host,
            &conn_b,
            &dev_b,
            "session.sync",
            json!({ "sessionId": "shared-sess", "tabId": "tab-1" }),
        )
        .unwrap();
        let cur_b = cursor(&page_b1);
        assert_ne!(cur_a2, cur_b);
        assert!(
            conn_a.sync_cache.matching("shared-sess", "tab-1", &cur_a2).is_some(),
            "Device B syncing at a different offset must not clobber Device A's checkpoint"
        );
        assert!(
            conn_b.sync_cache.matching("shared-sess", "tab-1", &cur_b).is_some(),
            "Device B's own checkpoint must also remain cached"
        );

        // Concurrent reconnects from both devices syncing the same tab in parallel threads.
        append_log(&path, &[prompt(1251)]);
        let host_a = host.clone();
        let host_b = host.clone();
        let dev_a2 = dev_a.clone();
        let dev_b2 = dev_b.clone();
        let expected_b = sync_page(
            &store::read_lines::<AgentEvent>(&path).unwrap(),
            Some(&cur_b),
            "shared-sess",
            "tab-1",
            "req-1",
            conn_b.wire.reply_limits(TAIL_RESPONSE_BYTES_LIMIT),
        )
        .unwrap();
        let t1 = std::thread::spawn(move || {
            let (tx, _rx) = mpsc::channel(16);
            let conn = Arc::new(
                MobileConnection::new(&host_a, &dev_a2, host_a.mobile.clone(), tx, Transport::Direct, None).unwrap(),
            );
            let page = dispatch_req(
                &host_a,
                &conn,
                &dev_a2,
                "session.sync",
                json!({ "sessionId": "shared-sess", "tabId": "tab-1", "cursor": cur_a2 }),
            )
            .unwrap();
            assert_eq!(page["reset"], false);
            assert!(!page["events"].as_array().unwrap().is_empty());
        });
        let t2 = std::thread::spawn(move || {
            let (tx, _rx) = mpsc::channel(16);
            let conn = Arc::new(
                MobileConnection::new(&host_b, &dev_b2, host_b.mobile.clone(), tx, Transport::Direct, None).unwrap(),
            );
            let page = dispatch_req(
                &host_b,
                &conn,
                &dev_b2,
                "session.sync",
                json!({ "sessionId": "shared-sess", "tabId": "tab-1", "cursor": cur_b }),
            )
            .unwrap();
            assert_eq!(page, expected_b);
        });
        t1.join().unwrap();
        t2.join().unwrap();
    }

    #[test]
    fn shared_sync_cache_bounds_memory_under_many_tabs_and_devices() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        write_log(&path, &(1..=10).map(prompt).collect::<Vec<_>>());

        let shared = Arc::new(SyncCache::default());
        let conn = ConnectionSyncCache::shared(shared.clone(), "device-0");
        for i in 0..(super::super::sync_cache::ENTRIES * 3) {
            let sid = format!("sess-{i}");
            let _ = synced_page((&conn, Reader::Phone), &path, None, &sid, "tab-1", "test", direct()).unwrap();
        }
        assert!(
            shared.entry_count() <= super::super::sync_cache::ENTRIES,
            "shared SyncCache must bound conversation count: {}",
            shared.entry_count()
        );
        assert!(
            conn.local_entry_count() <= super::super::sync_cache::ENTRIES,
            "per-connection state must bound conversation count: {}",
            conn.local_entry_count()
        );

        // Many distinct devices syncing the same conversation must also stay bounded per tab.
        for d in 0..(super::super::sync_cache::SLOTS_PER_ENTRY * 3) {
            let dev_cache = ConnectionSyncCache::shared(shared.clone(), format!("dev-{d}"));
            let _ = synced_page((&dev_cache, Reader::Phone), &path, None, "hot-sess", "hot-tab", "test", direct()).unwrap();
            let _ = synced_page((&dev_cache, Reader::Prefetch), &path, None, "hot-sess", "hot-tab", "test", direct()).unwrap();
        }
        assert!(
            shared.slot_count("hot-sess", "hot-tab") <= super::super::sync_cache::SLOTS_PER_ENTRY,
            "shared SyncCache must bound per-tab checkpoint slots: {}",
            shared.slot_count("hot-sess", "hot-tab")
        );
    }

    /// End-to-end reconnect benchmark on real `MobileConnection` + `MobileRuntime`:
    /// `cargo test --release --locked --lib phone::rpc::tests::reconnect_sync_cost -- --ignored --nocapture`
    #[test]
    #[ignore = "a measurement, not a check"]
    fn reconnect_sync_cost() {
        use std::io::Write;
        let _home = store::temp_home();
        let workspace = tempfile::tempdir().unwrap();
        let tool = |seq: u64| event(seq, Payload::AssistantText { block: None, text: "x".repeat(600) });

        let make_conn = |host: &Arc<PhoneHost>, dev: &DeviceEntry, transport: Transport| {
            let (tx, _rx) = mpsc::channel(64);
            Arc::new(
                MobileConnection::new(host, dev, host.mobile.clone(), tx, transport, None).unwrap(),
            )
        };

        // 1. Single-tab reconnect `session.sync` for 1k / 10k / 50k events.
        for size in [1_000u64, 10_000, 50_000] {
            let sid = format!("bench-{size}");
            index::save(&[session_entry(&sid, "tab-1", workspace.path(), None, None)]).unwrap();
            let path = store::log_path(&sid, "tab-1").unwrap();
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            {
                let mut out = std::io::BufWriter::new(std::fs::File::create(&path).unwrap());
                for seq in 1..=size {
                    let ev = if seq % 10 == 0 { prompt(seq) } else { tool(seq) };
                    serde_json::to_writer(&mut out, &ev).unwrap();
                    out.write_all(b"\n").unwrap();
                }
                out.flush().unwrap();
            }

            let (host, conn1, dev) = test_phone_connection(DeviceScope::Driver);
            let initial = dispatch_req(
                &host,
                &conn1,
                &dev,
                "session.sync",
                json!({ "sessionId": sid, "tabId": "tab-1" }),
            )
            .unwrap();
            let mut checkpoint = cursor(&initial);
            drop(conn1);

            let rounds = 10u64;
            let mut total = std::time::Duration::ZERO;
            for n in 0..rounds {
                append_log(&path, &[tool(size + 1 + n)]);
                let conn = make_conn(&host, &dev, Transport::Direct);
                let started = std::time::Instant::now();
                let page = dispatch_req(
                    &host,
                    &conn,
                    &dev,
                    "session.sync",
                    json!({ "sessionId": sid, "tabId": "tab-1", "cursor": checkpoint }),
                )
                .unwrap();
                total += started.elapsed();
                assert_eq!(page["reset"], false);
                assert_eq!(page["events"].as_array().unwrap().len(), 1);
                checkpoint = cursor(&page);
                drop(conn);
            }
            let bytes = std::fs::metadata(&path).unwrap().len();
            println!(
                "reconnect session.sync {size:>6} events ({:>5.1} MB): {:>8.3} ms avg over {rounds} reconnects",
                bytes as f64 / 1e6,
                total.as_secs_f64() * 1e3 / rounds as f64
            );
        }

        // 2. 24-tab reconnect `sync.prefetch` storm (8 sessions x 3 tabs, 50,000 events each).
        let template_path = workspace.path().join("template-50k.jsonl");
        {
            let mut out = std::io::BufWriter::new(std::fs::File::create(&template_path).unwrap());
            for seq in 1..=50_000u64 {
                let ev = if seq % 10 == 0 { prompt(seq) } else { tool(seq) };
                serde_json::to_writer(&mut out, &ev).unwrap();
                out.write_all(b"\n").unwrap();
            }
            out.flush().unwrap();
        }
        let mut sessions = Vec::new();
        let mut targets = Vec::new();
        for s in 0..PREFETCH_SESSIONS {
            let sid = format!("storm-s{s}");
            let mut tabs = Vec::new();
            for t in 0..PREFETCH_TABS_PER_SESSION {
                let tid = format!("t{t}");
                tabs.push(json!({ "id": tid, "harness": "claude", "created": "2026-01-01T00:00:00Z" }));
                let path = store::log_path(&sid, &tid).unwrap();
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent).unwrap();
                }
                std::fs::copy(&template_path, &path).unwrap();
                targets.push((sid.clone(), tid));
            }
            sessions.push(
                serde_json::from_value::<SessionEntry>(json!({
                    "id": sid,
                    "projectPath": workspace.path().to_string_lossy(),
                    "cwd": workspace.path().to_string_lossy(),
                    "title": sid,
                    "created": "2026-01-01T00:00:00Z",
                    "modified": "2026-01-01T00:00:00Z",
                    "tabs": tabs,
                }))
                .unwrap(),
            );
        }
        index::save(&sessions).unwrap();

        let (host, conn1, dev) = test_phone_connection(DeviceScope::Driver);
        let mut known = Vec::with_capacity(targets.len());
        for (sid, tid) in &targets {
            let msg = prefetch_message(&conn1, sid, tid, None, PREFETCH_BYTES, Wanted::ALWAYS)
                .unwrap()
                .expect("cold prefetch returns page");
            known.push((sid.clone(), tid.clone(), cursor(&msg["params"]["page"])));
        }
        drop(conn1);

        let conn2 = make_conn(&host, &dev, Transport::Direct);
        let started = std::time::Instant::now();
        for (sid, tid, cur) in &known {
            let msg = prefetch_message(&conn2, sid, tid, Some(cur), PREFETCH_BYTES, Wanted::ALWAYS).unwrap();
            assert!(msg.is_none(), "unchanged tab sends nothing");
        }
        let storm_elapsed = started.elapsed();
        let total_mb = std::fs::metadata(&template_path).unwrap().len() as f64 * targets.len() as f64 / 1e6;
        println!(
            "reconnect sync.prefetch 24x50k tabs ({total_mb:>5.1} MB total): {:>8.3} ms ({:.3} ms/tab)",
            storm_elapsed.as_secs_f64() * 1e3,
            storm_elapsed.as_secs_f64() * 1e3 / targets.len() as f64
        );
        drop(conn2);

        // 3. Bad conditions: dropped mid-stream (200 appended events), truncated/replaced file, 2 concurrent devices.
        let (sid_bad, tid_bad) = (&targets[0].0, &targets[0].1);
        let bad_path = store::log_path(sid_bad, tid_bad).unwrap();
        let mut bad_cur = known[0].2.clone();
        append_log(&bad_path, &(50_001..=50_200).map(tool).collect::<Vec<_>>());
        let conn_mid = make_conn(&host, &dev, Transport::Direct);
        let started = std::time::Instant::now();
        let mut drained = 0usize;
        loop {
            let page = dispatch_req(
                &host,
                &conn_mid,
                &dev,
                "session.sync",
                json!({ "sessionId": sid_bad, "tabId": tid_bad, "cursor": bad_cur }),
            )
            .unwrap();
            assert_eq!(page["reset"], false);
            drained += page["events"].as_array().unwrap().len();
            bad_cur = cursor(&page);
            if page["hasMore"] == false {
                break;
            }
        }
        println!(
            "bad-condition dropped mid-stream (+200 events on 50k log): {:>8.3} ms ({drained} events drained)",
            started.elapsed().as_secs_f64() * 1e3
        );
        drop(conn_mid);

        // Truncated/replaced file between reconnects: must safely reset.
        let replacement = workspace.path().join("replaced.jsonl");
        write_log(&replacement, &(1..=50).map(prompt).collect::<Vec<_>>());
        std::fs::rename(&replacement, &bad_path).unwrap();
        let conn_trunc = make_conn(&host, &dev, Transport::Direct);
        let started = std::time::Instant::now();
        let reset_page = dispatch_req(
            &host,
            &conn_trunc,
            &dev,
            "session.sync",
            json!({ "sessionId": sid_bad, "tabId": tid_bad, "cursor": bad_cur }),
        )
        .unwrap();
        println!(
            "bad-condition replaced/truncated log fallback: {:>8.3} ms (reset={})",
            started.elapsed().as_secs_f64() * 1e3,
            reset_page["reset"]
        );
        assert_eq!(reset_page["reset"], true);
        drop(conn_trunc);

        // Concurrent reconnects from 2 devices across remaining 50k-event tabs.
        let mut dev_b = dev.clone();
        dev_b.id = "phone-b".into();
        let host_a = host.clone();
        let host_b = host.clone();
        let known_a = known[1..13].to_vec();
        let known_b = known[13..24].to_vec();
        let dev_a = dev.clone();
        let started = std::time::Instant::now();
        let t1 = std::thread::spawn(move || {
            let conn = make_conn(&host_a, &dev_a, Transport::Direct);
            for (sid, tid, cur) in &known_a {
                assert!(prefetch_message(&conn, sid, tid, Some(cur), PREFETCH_BYTES, Wanted::ALWAYS).unwrap().is_none());
            }
        });
        let t2 = std::thread::spawn(move || {
            let conn = make_conn(&host_b, &dev_b, Transport::Direct);
            for (sid, tid, cur) in &known_b {
                assert!(prefetch_message(&conn, sid, tid, Some(cur), PREFETCH_BYTES, Wanted::ALWAYS).unwrap().is_none());
            }
        });
        t1.join().unwrap();
        t2.join().unwrap();
        println!(
            "bad-condition 2 concurrent devices reconnecting (23x50k tabs): {:>8.3} ms",
            started.elapsed().as_secs_f64() * 1e3
        );
    }
}
