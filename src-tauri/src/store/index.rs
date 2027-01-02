//! The session index: one entry per session, each holding its tabs.
//!
//! A session is a place (a worktree or a project checkout) with a title; a tab
//! is one conversation with one agent in that place. The index is what the
//! sidebar draws and what resume reads, so it is written **before** any child
//! is spawned — a session whose agent fails to start is still visible.

use crate::paths::Canonical;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

use super::transaction;

#[path = "local_sections.rs"]
pub mod local_sections;

#[path = "workspace_ports.rs"]
pub mod workspace_ports;

#[path = "index_backup.rs"]
mod backup;
pub(super) use backup::readable_at;
pub use backup::{take_notice, ListNotice};

#[path = "index_commit.rs"]
mod commit;

#[path = "index_unsaved.rs"]
mod unsaved;
pub use unsaved::{has_kept, keep_tab_change, on_trouble, save_conversation, save_kept};

const TRANSACTION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The launch mode of any session or tab whose creator did not name one —
/// the desktop, the CLI, the relay, a cloud launch, an automation — and of a
/// stored tab that has none. Only an explicit mode overrides it. The desktop's
/// own new chats name theirs: the reader's last pick, Ask every time until
/// they make one (`FIRST_RUN_PERMISSION_MODE` in packages/portable).
pub const DEFAULT_PERMISSION_MODE: &str = "bypassPermissions";

/// The mode a new chat starts in until the reader picks one (PRO-162): Ask
/// every time. Offered as the starting choice wherever a person opens a new
/// chat form this side cannot read the reader's last pick for (the phone).
/// Mirrors `FIRST_RUN_PERMISSION_MODE` in packages/portable/src/agentSettings.ts.
pub const FIRST_RUN_PERMISSION_MODE: &str = "manual";

/// A requested mode, or the default when none was named. Blank is not a mode.
pub fn permission_mode_or_default(mode: Option<&str>) -> String {
    match mode.map(str::trim) {
        Some(mode) if !mode.is_empty() => mode.to_string(),
        _ => DEFAULT_PERMISSION_MODE.into(),
    }
}

/// A mode as a request carries it: blank is the same as absent, so the
/// caller's own default (`DEFAULT_PERMISSION_MODE` for a new tab, "no change"
/// for a settings update) applies rather than an "unknown mode" refusal.
pub fn requested_mode(mode: Option<String>) -> Option<String> {
    mode.filter(|mode| !mode.trim().is_empty())
}

/// Serde's side of the same rule, for a stored tab whose mode is `null` or
/// blank — written by a build that knew no mode.
fn mode_or_default<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<String, D::Error> {
    let mode: Option<String> = Option::deserialize(d)?;
    Ok(permission_mode_or_default(mode.as_deref()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TabStatus {
    #[default]
    Idle,
    InProgress,
    /// Finished and not yet looked at.
    Completed,
    /// Waiting on the reader (permission or a question).
    Waiting,
}

/// What is in a tab's terminal (#437). A tab follows it: the same tab is an
/// agent's while that agent runs there and a plain terminal when it does not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Front {
    /// The tab's agent, run by the app: running, or started when the tab is
    /// next opened. What every tab was before tabs followed their terminal.
    #[default]
    Agent,
    /// The tab's agent, started by hand in the tab's terminal. The app
    /// follows the conversation that CLI is writing and never restarts it.
    ByHand,
    /// No agent: a shell, and whatever the reader runs in it.
    Terminal,
}

impl Front {
    fn is_agent(&self) -> bool {
        *self == Self::Agent
    }
}

/// A value this build does not know is read as an ordinary agent tab, so an
/// entry a newer build wrote does not cost the reader the whole index.
impl<'de> Deserialize<'de> for Front {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let front: Option<String> = Option::deserialize(d)?;
        Ok(match front.as_deref() {
            Some("by_hand") => Self::ByHand,
            Some("terminal") => Self::Terminal,
            _ => Self::Agent,
        })
    }
}

/// A conversation a tab held before the one it holds now (#437): another
/// agent was started in the tab's terminal, or the same agent was started on
/// something else. Its events stay in the tab's log, under `id`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PastConversation {
    /// What its events are marked with (`Payload::Conversation`); absent for
    /// the conversation the tab began with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default = "default_mode", deserialize_with = "mode_or_default")]
    pub permission_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_max: Option<u64>,
    /// It was started outside the app's own launches (see `Follow::adopted`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub adopted: bool,
    /// When the tab moved on from it.
    #[serde(default)]
    pub ended: String,
}

/// How a tab follows its terminal (#437). Flattened into the tab's entry, and
/// all of it left out for a tab that is simply the agent it was created for,
/// so such an entry is written exactly as before.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Follow {
    #[serde(default, skip_serializing_if = "Front::is_agent")]
    pub front: Front,
    /// The pane the tab lives in when that is not its own (`tab:<id>`): the
    /// shell an agent was first started in by hand. It lasts as long as that
    /// pane does; no pane survives the app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    /// What the tab is called while it is a terminal ("Terminal 2").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_title: Option<String>,
    /// The reader chose the tab's `title`. It is then the tab's name whatever
    /// runs in it, and no conversation renames it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub title_pinned: bool,
    /// Which conversation the tab's events belong to now. Absent for the one
    /// the tab began with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<String>,
    /// The conversation the tab holds was started by hand, not by the app.
    /// Its transcript is the reader's own, as one made in any other terminal
    /// is: the app follows it and may resume it, and never deletes it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub adopted: bool,
    /// The conversations before it, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<PastConversation>,
}

/// Persisted at creation. Missing metadata always means the existing PTY path.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AgentTransport {
    #[default]
    Pty,
    ExperimentalCodexStdio,
    StructuredStdio,
}

impl AgentTransport {
    pub fn is_default(&self) -> bool { *self == Self::Pty }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabEntry {
    pub id: String,
    /// Harness name, kept verbatim so an entry written by a newer build survives.
    pub harness: String,
    #[serde(default, skip_serializing_if = "AgentTransport::is_default")]
    pub transport: AgentTransport,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: Option<String>,
    /// A model the app asked for that the provider has not confirmed yet.
    /// `model` stays what is running until it does (`harness::settings`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_effort: Option<String>,
    /// The mode the agent is in: what its next tool call is judged under.
    #[serde(default = "default_mode", deserialize_with = "mode_or_default")]
    pub permission_mode: String,
    /// A mode the app asked for that waits for the restart that applies it
    /// (`harness::settings`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "crate::harness::settings::RequestPrivacy::is_empty")]
    pub request_privacy: crate::harness::settings::RequestPrivacy,
    /// The harness's own conversation id (Claude session id, Codex thread id).
    #[serde(default)]
    pub provider_session_id: Option<String>,
    #[serde(default)]
    pub status: TabStatus,
    /// A reminder set by the reader, independent of the agent's live status.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub marked_unread: bool,
    pub created: String,
    #[serde(default)]
    pub modified: String,
    /// Context window occupancy as last reported, so the ring survives restart.
    #[serde(default)]
    pub context_used: Option<u64>,
    #[serde(default)]
    pub context_max: Option<u64>,
    /// Provider conversation this tab was forked from. It drives every start
    /// until the fork has a transcript of its own (a tab whose own exists
    /// resumes that), and stays set afterwards so the parent's transcript is
    /// not deleted before the fork has one of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork_from: Option<String>,
    /// The `seq` of the prompt that carried another conversation's context
    /// into this tab (Continue in New Session). Should the CLI never have
    /// taken it, it is the tab's whole brief, and the next launch sends it
    /// again rather than leave the agent without it (#663).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation: Option<u64>,
    /// Its agent was stopped because nothing was using it (#696): showing
    /// the tab does not start it again, its next prompt does. Kept here so
    /// a runtime that starts again knows it too.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub parked: bool,
    /// Tokens and estimated cost of every conversation the tab holds or has
    /// held, by model, as its agents' transcripts said at the last turn end
    /// (PRO-273, `session_usage`). Absent until one is read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<crate::session_usage::TabUsage>,
    #[serde(flatten, default)]
    pub follow: Follow,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, serde_json::Value>,
}

/// A usage limit an agent stopped at ([`TabEntry::usage_limit`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimit {
    /// When it resets, in ms since the epoch, where the provider said so.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at_ms: Option<i64>,
}

impl UsageLimit {
    pub fn holds_at(&self, now_ms: i64) -> bool {
        self.resets_at_ms.is_none_or(|resets| resets > now_ms)
    }
}

/// How long after its time a chat may take to go on. Then nothing says any more that it does: its runtime may have
/// ended. The same number is in packages/portable/src/goesOn.ts.
pub const GOES_ON_GRACE_MS: i64 = 30_000;

/// How long after a chat was cut off it may take until its timer is set, which happens beside the change of its state.
/// The same number is in packages/portable/src/goesOn.ts.
pub const GOES_ON_KNOWN: std::time::Duration = std::time::Duration::from_secs(3);

impl TabEntry {
    /// The terminal pane the tab lives in: its own, unless it took over a
    /// shell's (#437).
    pub fn pane_id(&self) -> String {
        self.follow.pane.clone().unwrap_or_else(|| format!("tab:{}", self.id))
    }

    /// The pane the tab lived in is gone (the app restarted, or the tab was
    /// closed): it has its own from here on, and an agent that was started
    /// by hand went with the terminal it was started in. Its conversation is
    /// the tab's, for the app to resume when the tab is opened. A tab that
    /// was a terminal is still one.
    pub fn lose_pane(&mut self) {
        self.follow.pane = None;
        if self.follow.front == Front::ByHand {
            self.follow.front = Front::Agent;
        }
    }

    /// Whether the tab is a plain terminal now, with no agent in it.
    pub fn is_terminal(&self) -> bool {
        self.follow.front == Front::Terminal
    }

    /// Whether the agent in the tab was started by hand in its terminal.
    pub fn by_hand(&self) -> bool {
        self.follow.front == Front::ByHand
    }

    /// Whether the tab's last turn ended in an error and nobody has looked at it since. It qualifies
    /// [`TabStatus::Completed`], and [`TabStatus::Waiting`] where the failure left its warning in the chat; it says nothing
    /// beside another status. Kept in `unknown` like
    /// [`Self::added_dirs`], so an older app carries it through and the row survives a restart.
    pub fn turn_failed(&self) -> bool {
        matches!(self.status, TabStatus::Completed | TabStatus::Waiting) && self.unknown.get("turnFailed").is_some_and(|failed| failed == true)
    }

    /// Record how the turn ended, with the status it left the tab in.
    pub fn set_turn_failed(&mut self, failed: bool) {
        if failed && matches!(self.status, TabStatus::Completed | TabStatus::Waiting) {
            self.unknown.insert("turnFailed".into(), true.into());
        } else {
            self.unknown.remove("turnFailed");
        }
    }

    /// The usage limit the tab's agent stopped at. It stands until a turn starts, not until it is read: the agent can
    /// do nothing before it resets. Kept in `unknown`, as [`Self::turn_failed`].
    pub fn usage_limit(&self) -> Option<UsageLimit> {
        serde_json::from_value(self.unknown.get("usageLimit")?.clone()).ok()
    }

    pub fn set_usage_limit(&mut self, limit: Option<UsageLimit>) {
        match limit.and_then(|limit| serde_json::to_value(limit).ok()) {
            Some(limit) => { self.unknown.insert("usageLimit".into(), limit); }
            None => { self.unknown.remove("usageLimit"); }
        }
    }

    /// When the chat goes on by itself, in ms: its turn was cut off and its timer runs. Until then it needs nobody.
    /// Only beside [`TabStatus::Waiting`]. Kept in `unknown`, as [`Self::turn_failed`].
    pub fn goes_on_at(&self) -> Option<i64> { self.unknown.get("goesOnAt")?.as_i64() }

    pub fn set_goes_on_at(&mut self, at: Option<i64>) {
        match at {
            Some(at) => { self.unknown.insert("goesOnAt".into(), at.into()); }
            None => { self.unknown.remove("goesOnAt"); }
        }
    }

    /// Whether the chat waits because the runtime ended under its turn, and not because its agent lost the provider: both
    /// leave the same warning. Only beside [`TabStatus::Waiting`]. Kept in `unknown`, as [`Self::turn_failed`].
    pub fn cut_off_by_restart(&self) -> bool {
        self.status == TabStatus::Waiting && self.unknown.get("cutOffByRestart").is_some_and(|cut_off| cut_off == true)
    }

    pub fn set_cut_off_by_restart(&mut self, cut_off: bool) {
        if cut_off { self.unknown.insert("cutOffByRestart".into(), true.into()); } else { self.unknown.remove("cutOffByRestart"); }
    }

    /// Whether the chat waits and goes on by itself, as `goesOnByItself` in packages/portable/src/goesOn.ts says it.
    pub fn goes_on_by_itself(&self, now_ms: i64) -> bool {
        self.status == TabStatus::Waiting && self.goes_on_at().is_some_and(|at| now_ms < at + GOES_ON_GRACE_MS)
    }

    /// Extra directories linked to this tab via `/add-dir` or the `@` menu (PRO-213).
    /// Persisted in `unknown["addedDirs"]` so existing tab serialization stays additive.
    pub fn added_dirs(&self) -> Vec<String> {
        self.unknown
            .get("addedDirs")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Persist the tab's linked directories (PRO-213).
    pub fn set_added_dirs(&mut self, dirs: Vec<String>) {
        if dirs.is_empty() {
            self.unknown.remove("addedDirs");
        } else {
            self.unknown.insert("addedDirs".into(), serde_json::json!(dirs));
        }
    }

    /// Optional per-tab working directory override (e.g. a swarm worker running in
    /// another checkout or worktree). Persisted in `unknown["cwd"]` so tab JSON stays additive.
    pub fn cwd_override(&self) -> Option<&str> {
        self.unknown
            .get("cwd")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    /// Set or clear the tab's working directory override.
    pub fn set_cwd_override(&mut self, cwd: Option<String>) {
        match cwd.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            Some(dir) => {
                self.unknown.insert("cwd".into(), serde_json::Value::String(dir));
            }
            None => {
                self.unknown.remove("cwd");
            }
        }
    }

    /// Effective working directory for this tab: its own override if set,
    /// otherwise the parent session's `cwd`.
    pub fn effective_cwd<'a>(&'a self, session_cwd: &'a str) -> &'a str {
        self.cwd_override().unwrap_or(session_cwd)
    }

    /// Effective Claude Fast mode state as last confirmed by the CLI status line (PRO-216).
    pub fn fast_mode(&self) -> Option<bool> {
        self.unknown.get("fastMode").and_then(|v| v.as_bool())
    }

    pub fn set_fast_mode(&mut self, enabled: Option<bool>) {
        match enabled {
            Some(v) => { self.unknown.insert("fastMode".into(), serde_json::json!(v)); }
            None => { self.unknown.remove("fastMode"); }
        }
    }

    /// Requested Claude Fast mode awaiting CLI confirmation (PRO-216).
    pub fn requested_fast_mode(&self) -> Option<bool> {
        self.unknown.get("requestedFastMode").and_then(|v| v.as_bool())
    }

    pub fn set_requested_fast_mode(&mut self, enabled: Option<bool>) {
        match enabled {
            Some(v) => { self.unknown.insert("requestedFastMode".into(), serde_json::json!(v)); }
            None => { self.unknown.remove("requestedFastMode"); }
        }
    }

    /// Credit warning or refusal notice reported by Claude's `/fast` command (PRO-216).
    pub fn fast_mode_notice(&self) -> Option<String> {
        self.unknown.get("fastModeNotice").and_then(|v| v.as_str()).map(String::from)
    }

    pub fn set_fast_mode_notice(&mut self, notice: Option<String>) {
        match notice.filter(|s| !s.trim().is_empty()) {
            Some(text) => { self.unknown.insert("fastModeNotice".into(), serde_json::json!(text)); }
            None => { self.unknown.remove("fastModeNotice"); }
        }
    }

    /// The conversation the tab holds now, as a record to keep when it moves
    /// on to another.
    pub fn past(&self) -> PastConversation {
        PastConversation {
            id: self.follow.conversation.clone(),
            harness: self.harness.clone(),
            provider_session_id: self.provider_session_id.clone(),
            title: (!self.follow.title_pinned).then(|| self.title.clone()).flatten(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            permission_mode: self.permission_mode.clone(),
            context_used: self.context_used,
            context_max: self.context_max,
            adopted: self.follow.adopted,
            ended: now(),
        }
    }

    /// Every agent conversation the tab holds or has held, as (harness, the
    /// agent's own id for it, whether it was started outside the app).
    pub fn conversations(&self) -> impl Iterator<Item = (&str, &str, bool)> {
        let now = self.provider_session_id.as_deref().map(|id| (self.harness.as_str(), id, self.follow.adopted));
        let before = self.follow.history.iter().filter_map(|past| Some((past.harness.as_str(), past.provider_session_id.as_deref()?, past.adopted)));
        now.into_iter().chain(before)
    }
}

fn default_mode() -> String {
    DEFAULT_PERMISSION_MODE.into()
}

/// The tracker issue a session was started from, enough to link back.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IssueRef {
    pub provider: String,
    pub id: String,
    pub identifier: String,
    pub title: String,
    pub url: String,
}

/// How a session's issue link came about, when it was not started on the
/// issue (#441). Automatic links are shown as such and can be removed.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum IssueLinkSource {
    /// The branch or worktree name carries the issue's number or identifier.
    Branch,
    /// A pull request the session's branch opened closes the issue.
    PullRequest,
    /// The first prompt names the issue.
    Prompt,
    /// Linked by hand.
    Manual,
}

/// What the work status of a session says about its issue (#441).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct IssueWork {
    /// Absent while `issue` is the one the session was started on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<IssueLinkSource>,
    /// Issue URLs unlinked by hand: never linked again automatically.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unlinked: Vec<String>,
    /// "Don't share this session": its work status never leaves this machine.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub private: bool,
}

impl IssueWork {
    pub fn is_empty(&self) -> bool {
        self.link.is_none() && self.unlinked.is_empty() && !self.private
    }
}

/// The automation run that created this ordinary session.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRef {
    pub id: String,
    pub name: String,
    pub run_id: String,
    pub run_number: u64,
}

/// Provenance for a session whose checkout has been deleted. Operationally
/// the session moves to the project checkout, but the sidebar must not imply
/// that its existing transcript was created there.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemovedWorkspace {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    /// HEAD immediately before deletion; absent on records from older versions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// The repository that owned the checkout, including for guest/quick sessions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// The folders it checked out when it was a sparse workspace, so a restore
    /// narrows the new checkout the same way. Absent for a full checkout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sparse_checkout: Option<Vec<String>>,
}

/// The repo a chat's agent is working in: its root, and the branch checked out there.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatLink {
    pub path: String,
    #[serde(default)]
    pub branch: Option<String>,
}

/// What the archive knows of a session beyond whether it is in it (#718).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveMark {
    /// Archived by the idle sweep or an agent, not by a person. Such a session was not
    /// set aside on purpose: whatever lets go of idle sessions (quick chat
    /// retention) still may.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto_archived: bool,
    /// Archived by a person (or an automation) and not brought back by a
    /// person since: an agent that brings it back and archives it again
    /// leaves it set aside on purpose.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub kept_by_person: bool,
    /// When it last came back from the archive. Its idle time counts from
    /// here as well as from its last message, so a session brought back is
    /// not archived again at the next sweep.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unarchived_at: Option<String>,
}

/// What a session belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    /// A session of a project the reader attached.
    #[default]
    Project,
    /// A quick chat: it has no project. It runs in a scratch directory of its
    /// own under the TerminalX home, or in a folder the reader pointed it at,
    /// and has no worktree, branch or base.
    Quick,
}

impl SessionKind {
    fn is_project(&self) -> bool {
        *self == Self::Project
    }
}

/// A kind this build does not know is read as an ordinary session rather than
/// failing the whole index: one entry a newer build wrote must not cost the
/// reader every session they have.
impl<'de> Deserialize<'de> for SessionKind {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let kind: Option<String> = Option::deserialize(d)?;
        Ok(match kind.as_deref() {
            Some("quick") => Self::Quick,
            _ => Self::Project,
        })
    }
}

/// A person's workflow status, independent of what any agent tab is doing.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ManualStatus {
    #[default]
    Backlog,
    InProgress,
    InReview,
    Done,
    Canceled,
}

/// See [`SessionEntry::set_aside`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SetAside {
    /// When it comes back (RFC 3339); `None`, only when it needs the person.
    #[serde(default)]
    pub until: Option<String>,
    pub at: String,
}

impl SetAside {
    /// Whether it lasts beyond `time`. One whose end cannot be read does: not
    /// knowing is no reason to put a session away.
    pub fn lasts_past(&self, time: chrono::DateTime<chrono::Utc>) -> bool {
        self.until.as_deref().and_then(|until| chrono::DateTime::parse_from_rfc3339(until).ok()).is_none_or(|until| until > time)
    }
}

/// The places of the sessions whose set-aside mark comes off when `id` wants
/// the person: the list leaves a session out together with what it started, so
/// the mark that hides it can sit on any of them.
fn set_aside_line(sessions: &[SessionEntry], id: &str) -> Vec<usize> {
    let (mut marked, mut seen) = (Vec::new(), std::collections::HashSet::new());
    let mut next = Some(id);
    while let Some(id) = next.take().filter(|id| seen.insert(*id)) {
        let Some(at) = sessions.iter().position(|session| session.id == id) else { break };
        if sessions[at].set_aside.is_some() { marked.push(at); }
        next = sessions[at].parent.as_ref().map(|parent| parent.session_id.as_str());
    }
    marked
}

/// Take the set-aside mark off `id` and any ancestors it was started from, and
/// save. Most sessions are not set aside: for those the index is only looked at.
pub fn bring_back_now(id: &str) -> Result<Vec<String>> {
    if set_aside_line(&stored()?, id).is_empty() { return Ok(Vec::new()); }
    edit_file(|edit| Ok(set_aside_line(edit.sessions(), id).into_iter().map(|at| {
        let session = edit.session(at);
        session.set_aside = None;
        session.id.clone()
    }).collect()))
}

/// As [`stored_manual_status`]: one that cannot be read is none, and costs nothing else.
fn stored_set_aside<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<SetAside>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(value).ok())
}

/// Stored metadata may come from a newer build. An unknown status must not
/// prevent loading or updating any session. Mutations still use the strict enum.
fn stored_manual_status<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<ManualStatus>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(value).ok())
}

/// The session that started another (PRO-270): `sessions create` run from
/// inside a session, or told `--parent`. It is a record of who started whom
/// and nothing more: it gives the parent no hold over the session, and
/// deleting or archiving the parent leaves both the session and this as
/// they are, so it may name a session that is gone.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParentRef {
    pub session_id: String,
    /// The tab that ran the command, when it is known: `--parent` names a
    /// session only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
}

/// A parent this build cannot read (a newer build's shape) is read as none
/// rather than failing the whole index, as an unknown manual status is.
fn stored_parent<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<ParentRef>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(value).ok())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEntry {
    pub id: String,
    /// Left out of the file for an ordinary session, so its entry is written
    /// exactly as before.
    #[serde(default, skip_serializing_if = "SessionKind::is_project")]
    pub kind: SessionKind,
    /// The project the session belongs to. A quick chat has none: this is
    /// then its scratch directory (see `store::quick`), which is a real,
    /// plain folder, so a build that knows nothing of quick chats reads the
    /// entry as a session in a folder it has no project for. Code that means
    /// "the reader's project" asks [`SessionEntry::project`] instead.
    pub project_path: String,
    /// Where agents run. The worktree for a worktree session, else the project.
    pub cwd: String,
    #[serde(default)]
    pub worktree_name: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    /// Base the worktree forked from, for the first turn's changes baseline.
    #[serde(default)]
    pub base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_base: Option<crate::git::WorktreeBase>,
    #[serde(default)]
    pub worktree_removed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_workspace: Option<RemovedWorkspace>,
    /// The tracker issue the session works on: the one it was started from,
    /// or one linked later (see `issue_work.link`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<IssueRef>,
    #[serde(default, skip_serializing_if = "IssueWork::is_empty")]
    pub issue_work: IssueWork,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation: Option<AutomationRef>,
    pub title: String,
    pub created: String,
    pub modified: String,
    #[serde(default)]
    pub archived: bool,
    /// How it came to be archived, or back (#718). Flattened and left out
    /// while it says nothing, so an entry nobody archived is written exactly
    /// as before.
    #[serde(flatten, default)]
    pub archive: ArchiveMark,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, deserialize_with = "stored_manual_status", skip_serializing_if = "Option::is_none")]
    pub manual_status: Option<ManualStatus>,
    /// The person put it aside until later: the sidebar leaves it out until
    /// then, or until it needs them. Nothing else about it changes.
    #[serde(default, deserialize_with = "stored_set_aside", skip_serializing_if = "Option::is_none")]
    pub set_aside: Option<SetAside>,
    /// What a person chose for Auto PR here; empty, the session follows its project.
    #[serde(default, skip_serializing_if = "crate::issue_pipeline::auto_pr::Choice::is_empty")]
    pub auto_pr: crate::issue_pipeline::auto_pr::Choice,
    #[serde(default)]
    pub tabs: Vec<TabEntry>,
    #[serde(default)]
    pub active_tab: Option<String>,
    /// For a chat (a session in the store's Chats folder): the repo its agent
    /// last worked in, and on which branch, so the chat shows under it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<ChatLink>,
    /// The session that started this one, if one did. Left out of the file
    /// when empty, so an entry nothing started is written exactly as before.
    #[serde(default, deserialize_with = "stored_parent", skip_serializing_if = "Option::is_none")]
    pub parent: Option<ParentRef>,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, serde_json::Value>,
}

/// The key a run's worker is marked with on its entry. Kept among the
/// unknown keys rather than as a field: a build that knows nothing of runs
/// then writes it back untouched, and the limits it stands for stay.
const RUN_WORKER: &str = "runWorker";

/// The key a session started with Orchestrate (PRO-337) is marked with: any run it
/// leads waits for a person's Approve, whatever `orchestrator.requireApproval`
/// says. Kept among the unknown keys for the same reason as [`RUN_WORKER`].
const ORCHESTRATE_START: &str = "orchestrateStart";

impl SessionEntry {
    /// The checkout this session was attached to, retained even if its cwd disappears.
    pub(crate) fn checkout_root(&self) -> Option<&str> {
        self.unknown.get("checkoutRoot").and_then(serde_json::Value::as_str)
    }

    pub(crate) fn set_checkout_root(&mut self, root: Option<&str>) {
        if let Some(root) = root {
            self.unknown.insert("checkoutRoot".into(), serde_json::Value::String(root.into()));
        } else {
            self.unknown.remove("checkoutRoot");
            self.unknown.remove("checkoutIdentity");
        }
    }

    /// Bind a newly attached checkout while Git and the directory are available.
    pub(crate) fn bind_checkout_root(&mut self, root: &str) {
        self.set_checkout_root(Some(root));
        self.unknown.remove("checkoutIdentity");
        if let Some(identity) = crate::git::worktree_identity::WorktreeIdentity::capture(
            Path::new(&self.project_path), Path::new(root),
        ).and_then(|identity| serde_json::to_value(identity).ok()) {
            self.unknown.insert("checkoutIdentity".into(), identity);
        }
    }

    pub(crate) fn checkout_identity(&self) -> Option<crate::git::worktree_identity::WorktreeIdentity> {
        serde_json::from_value(self.unknown.get("checkoutIdentity")?.clone()).ok()
    }
    /// Whether this session was started as an orchestration run's worker
    /// (`orchestration::guard`): it never pushes, merges or deploys.
    pub fn run_worker(&self) -> bool {
        self.unknown.get(RUN_WORKER).is_some_and(|marked| marked == true)
    }

    /// Mark the session as a run's worker. Never unmarked: the limits outlive the run.
    pub fn mark_run_worker(&mut self) {
        self.unknown.insert(RUN_WORKER.into(), serde_json::Value::Bool(true));
    }

    /// Whether this session was started with Orchestrate: a run it leads always asks first.
    pub fn orchestrate_start(&self) -> bool {
        self.unknown.get(ORCHESTRATE_START).is_some_and(|marked| marked == true)
    }

    /// Mark the session as started with Orchestrate. Never unmarked: the person asked to approve its runs.
    pub fn mark_orchestrate_start(&mut self) {
        self.unknown.insert(ORCHESTRATE_START.into(), serde_json::Value::Bool(true));
    }

    /// Whether `session_id` is recorded as having started this session.
    pub fn started_by(&self, session_id: &str) -> bool {
        self.parent.as_ref().is_some_and(|parent| parent.session_id == session_id)
    }

    pub fn is_quick(&self) -> bool {
        self.kind == SessionKind::Quick
    }
    /// The project this session belongs to; `None` for a quick chat.
    pub fn project(&self) -> Option<&str> {
        (!self.is_quick()).then_some(self.project_path.as_str())
    }
    pub fn tab(&self, tab_id: &str) -> Option<&TabEntry> {
        self.tabs.iter().find(|t| t.id == tab_id)
    }
    pub fn tab_mut(&mut self, tab_id: &str) -> Option<&mut TabEntry> {
        self.tabs.iter_mut().find(|t| t.id == tab_id)
    }
}

/// How one workspace's tabs are arranged. A workspace is one checkout, and its
/// tabs are the agent tabs of every session that runs there, its shells and
/// its browser pages: one row, whatever session a tab belongs to.
///
/// A tab is named by its kind and id: `agent:<tab id>`, `terminal:<pane id>`,
/// `browser:<page id>`. The key of a workspace is the window's to choose (the
/// checkout's path, or a quick chat's own id); it is opaque here.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabLayout {
    /// The tabs in the order the reader put them in. A tab not listed comes
    /// after these, oldest first.
    #[serde(default)]
    pub order: Vec<String>,
    /// Tabs kept at the left, drawn as an icon and left open by the bulk closes.
    #[serde(default)]
    pub pinned: Vec<String>,
    /// Tabs that raise no banner, notice or tone.
    #[serde(default)]
    pub muted: Vec<String>,
    /// The reader's own title for a tab. An agent tab's is also its
    /// `TabEntry::title`, so everything that lists a session's tabs shows it.
    #[serde(default)]
    pub titles: BTreeMap<String, String>,
    #[serde(flatten, default)]
    pub unknown: BTreeMap<String, serde_json::Value>,
}

impl TabLayout {
    fn is_empty(&self) -> bool {
        self.order.is_empty() && self.pinned.is_empty() && self.muted.is_empty() && self.titles.is_empty() && self.unknown.is_empty()
    }

    /// Say of `to` what the layout said of `from`. False when it said nothing.
    fn rename(&mut self, from: &str, to: &str) -> bool {
        let mut renamed = false;
        for keys in [&mut self.order, &mut self.pinned, &mut self.muted] {
            if !keys.iter().any(|key| key == from) {
                continue;
            }
            renamed = true;
            // A layout that already names `to` keeps what it says of it.
            if keys.iter().any(|key| key == to) {
                keys.retain(|key| key != from);
            } else {
                for key in keys.iter_mut().filter(|key| *key == from) {
                    *key = to.to_string();
                }
            }
        }
        if let Some(title) = self.titles.remove(from) {
            renamed = true;
            self.titles.entry(to.to_string()).or_insert(title);
        }
        renamed
    }
}

const AGENT_TAB: &str = "agent:";
const SHELL_TAB: &str = "terminal:";

/// An agent tab the reader closed, kept so it can be reopened with its
/// conversation: the entry as it was, and the log that goes with it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClosedTab {
    pub session_id: String,
    pub tab: TabEntry,
    pub closed_at: String,
}

/// How many closed tabs a session keeps; the oldest goes when one more is closed.
pub const CLOSED_TABS_KEPT: usize = 10;

/// What every window needs about tabs beyond the sessions themselves.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabState {
    /// Workspace key to its layout; a workspace nobody arranged has none.
    pub workspaces: BTreeMap<String, TabLayout>,
    /// Closed agent tabs, oldest first.
    pub closed: Vec<ClosedTab>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexFile {
    #[serde(default)]
    sessions: Vec<SessionEntry>,
    /// First port of each checkout's ten-port block. Kept with the sessions,
    /// under the same cross-process transaction lock.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    workspace_ports: BTreeMap<String, u16>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    local_sections: Vec<local_sections::LocalSection>,
    #[serde(default)]
    local_sections_revision: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    local_sections_history: Vec<local_sections::SectionUndoEntry>,
    /// Left out of the file until a workspace is arranged, so an index nobody
    /// reordered is written exactly as before.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    workspace_tabs: BTreeMap<String, TabLayout>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    closed_tabs: Vec<ClosedTab>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sidebar_order: Option<SidebarOrder>,
    #[serde(flatten, default)]
    unknown: BTreeMap<String, serde_json::Value>,
}

fn file_path() -> Result<PathBuf> {
    Ok(super::sessions_dir()?.join("index.json"))
}

#[cfg(test)]
thread_local! {
    /// How often this thread read the index, for tests of what must not (PRO-468).
    pub(crate) static TEST_READS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    pub(crate) static TEST_WRITES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// Called once, after this thread's next read of the file for the cache.
    static TEST_AFTER_READ: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    /// Called once, when this thread's next change is made and not saved yet.
    pub(crate) static TEST_BEFORE_SAVE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    /// How often this thread read and parsed `index.json` from disk (cache misses).
    pub(crate) static TEST_DISK_READS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// How many sessions this thread copied out of the shared index to read them.
    pub(crate) static TEST_COPIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn count_copies(sessions: usize) {
    TEST_COPIES.with(|copies| copies.set(copies.get() + sessions));
}

/// Pre-serialized compact JSON slices for `IndexFile`: one slice per session
/// plus the shared suffix after `{"sessions":[]`. Single-session and tail-only
/// mutators re-serialize only the touched parts and stitch byte-for-byte
/// identical compact JSON.
#[derive(Clone)]
struct SerializedIndex {
    sessions: Vec<std::sync::Arc<[u8]>>,
    tail: std::sync::Arc<[u8]>,
    total_len: usize,
}

impl SerializedIndex {
    const EMPTY_PREFIX: &'static [u8] = b"{\"sessions\":[]";

    fn serialize_tail(file: &mut IndexFile) -> Result<Option<std::sync::Arc<[u8]>>> {
        let sessions = std::mem::take(&mut file.sessions);
        let tail_full = serde_json::to_vec(&*file);
        file.sessions = sessions;
        let tail_full = tail_full?;
        if !tail_full.starts_with(Self::EMPTY_PREFIX) {
            return Ok(None);
        }
        Ok(Some(std::sync::Arc::from(&tail_full[Self::EMPTY_PREFIX.len()..])))
    }

    fn build(file: &mut IndexFile) -> Result<Option<Self>> {
        let Some(tail) = Self::serialize_tail(file)? else {
            return Ok(None);
        };
        let mut sessions = Vec::with_capacity(file.sessions.len());
        let mut body_len = 0usize;
        for session in &file.sessions {
            let encoded = serde_json::to_vec(session)?;
            body_len += encoded.len();
            sessions.push(std::sync::Arc::from(encoded));
        }
        let commas = sessions.len().saturating_sub(1);
        let total_len = Self::EMPTY_PREFIX.len() + body_len + commas + tail.len();
        Ok(Some(Self { sessions, tail, total_len }))
    }

    /// These slices after `dirty`, or `None` when they are no longer those of
    /// `file` and all of it has to be written out again.
    fn with_delta(&self, file: &mut IndexFile, dirty: &Dirty) -> Result<Option<Self>> {
        if dirty.all || self.sessions.len() != file.sessions.len() {
            return Ok(None);
        }
        let mut sessions = self.sessions.clone();
        let mut total_len = self.total_len;
        for &at in &dirty.sessions {
            let Some(session) = file.sessions.get(at) else {
                return Ok(None);
            };
            let encoded = serde_json::to_vec(session)?;
            total_len = total_len - sessions[at].len() + encoded.len();
            sessions[at] = std::sync::Arc::from(encoded);
        }
        let tail = if dirty.rest {
            let Some(new_tail) = Self::serialize_tail(file)? else {
                return Ok(None);
            };
            total_len = total_len - self.tail.len() + new_tail.len();
            new_tail
        } else {
            std::sync::Arc::clone(&self.tail)
        };
        Ok(Some(Self { sessions, tail, total_len }))
    }

    /// Whether `bytes` are what [`Self::stitch`] would write, without writing it.
    fn matches(&self, bytes: &[u8]) -> bool {
        if bytes.len() != self.total_len { return false; }
        let Some(mut rest) = bytes.strip_prefix(b"{\"sessions\":[") else { return false };
        for (at, session) in self.sessions.iter().enumerate() {
            if at > 0 {
                let Some(after) = rest.strip_prefix(b",") else { return false };
                rest = after;
            }
            let Some(after) = rest.strip_prefix(&session[..]) else { return false };
            rest = after;
        }
        rest.strip_prefix(b"]").is_some_and(|tail| *tail == self.tail[..])
    }

    fn stitch(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(self.total_len);
        bytes.extend_from_slice(b"{\"sessions\":[");
        for (i, session) in self.sessions.iter().enumerate() {
            if i > 0 {
                bytes.push(b',');
            }
            bytes.extend_from_slice(session);
        }
        bytes.push(b']');
        bytes.extend_from_slice(&self.tail);
        debug_assert_eq!(bytes.len(), self.total_len);
        bytes
    }
}

/// What a commit changed, so that saving it writes out only that again and
/// keeps every lookup that still fits. [`commit::Edit`] fills it in by itself.
#[derive(Default)]
struct Dirty {
    /// Anything may have changed, the order and the number of sessions too.
    all: bool,
    /// The places of the sessions that changed. None moved, and none has another id.
    sessions: std::collections::BTreeSet<usize>,
    /// What the file holds beside the sessions.
    rest: bool,
    /// Which log belongs to a tab.
    logs: bool,
    ports: PortsIndex,
}

/// The lookup of port blocks after a commit.
#[derive(Default)]
enum PortsIndex {
    #[default]
    Same,
    New(std::sync::Arc<std::sync::OnceLock<workspace_ports::WorkspacePortsIndex>>),
    /// Built again when somebody asks.
    Gone,
}

impl Dirty {
    fn all() -> Self {
        Self { all: true, ..Self::default() }
    }

    fn any(&self) -> bool {
        self.all || self.rest || !self.sessions.is_empty()
    }
}

/// What the disk held when a snapshot was cached, to tell without parsing
/// whether it still does ([`working_copy_at`]).
#[derive(Clone)]
enum Content {
    /// As another process wrote it.
    Bytes(std::sync::Arc<[u8]>),
    /// As this one wrote it: also what the next save starts from. The rest of
    /// such a snapshot was tidied ([`tidy`]) before it was written.
    Slices(std::sync::Arc<SerializedIndex>),
}

impl Content {
    fn matches(&self, bytes: &[u8]) -> bool {
        match self {
            Self::Bytes(known) => known[..] == *bytes,
            Self::Slices(known) => known.matches(bytes),
        }
    }
}

struct CachedIndex {
    path: PathBuf,
    stamp: Option<super::FileStamp>,
    snapshot: Snapshot,
}

/// The index at one moment, with the lookups that fit it.
#[derive(Clone)]
struct Snapshot {
    file: std::sync::Arc<IndexFile>,
    by_id: std::sync::Arc<std::collections::HashMap<String, usize>>,
    ports_index: std::sync::Arc<std::sync::OnceLock<workspace_ports::WorkspacePortsIndex>>,
    content: Content,
}

static INDEX_CACHE: std::sync::LazyLock<std::sync::Mutex<Option<CachedIndex>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

fn build_id_map(sessions: &[SessionEntry]) -> std::collections::HashMap<String, usize> {
    sessions.iter().enumerate().map(|(i, s)| (s.id.clone(), i)).collect()
}

type IndexLookup = (std::sync::Arc<IndexFile>, std::sync::Arc<std::collections::HashMap<String, usize>>);

fn load_cached() -> Result<IndexLookup> {
    let snapshot = load_cached_full()?;
    Ok((snapshot.file, snapshot.by_id))
}

fn load_cached_full() -> Result<Snapshot> {
    Ok(load_cached_with_stamp_at(&file_path()?)?.0)
}

fn load_cached_with_stamp_at(path: &Path) -> Result<(Snapshot, Option<super::FileStamp>)> {
    #[cfg(test)]
    TEST_READS.with(|reads| reads.set(reads.get() + 1));
    let stamp = super::file_stamp(path).ok().flatten();
    if stamp.is_some() {
        let guard = INDEX_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref().filter(|cached| cached.path == path && cached.stamp == stamp) {
            return Ok((cached.snapshot.clone(), stamp));
        }
    }
    #[cfg(test)]
    TEST_DISK_READS.with(|reads| reads.set(reads.get() + 1));
    let (parsed, bytes) = backup::read(path)?;
    #[cfg(test)]
    if let Some(hook) = TEST_AFTER_READ.with(|hook| hook.borrow_mut().take()) { hook(); }
    // The stamp of a damaged file does not stand for the copy that is shown in its place.
    let stamp = stamp.filter(|_| bytes.is_some());
    let snapshot = Snapshot {
        by_id: std::sync::Arc::new(build_id_map(&parsed.sessions)),
        file: std::sync::Arc::new(parsed),
        ports_index: Default::default(),
        content: Content::Bytes(bytes.unwrap_or_default().into()),
    };
    // Replaced while it was read, it is not known which of the two this is.
    // Kept under the new one's stamp, the old list would be shown until the
    // next save.
    if stamp.is_some() && super::file_stamp(path).ok().flatten() == stamp {
        let mut guard = INDEX_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(CachedIndex { path: path.to_path_buf(), stamp, snapshot: snapshot.clone() });
    }
    // For the same reason with the stamp from before: at worst the caller
    // looks once more than it had to.
    Ok((snapshot, stamp))
}

#[cfg(test)]
fn load_file() -> Result<IndexFile> {
    load_file_at(&file_path()?)
}

/// A copy of the whole index, to change. A reader borrows from [`load_cached`].
#[cfg(test)]
fn load_file_at(path: &Path) -> Result<IndexFile> {
    let file = load_cached_with_stamp_at(path)?.0.file;
    count_copies(file.sessions.len());
    Ok((*file).clone())
}

/// A legacy runtime checks its replacement before transferring its terminals.
/// Read the owning home's last published tab states without opening the store.
#[cfg(unix)]
pub(crate) fn active_structured_turn(home: &Path) -> Result<bool> {
    let file = load_file_uncached_at(&home.join("sessions/index.json"))?;
    Ok(file.sessions.iter().flat_map(|session| &session.tabs).any(|tab| {
        tab.transport == AgentTransport::StructuredStdio
            && matches!(tab.status, TabStatus::InProgress | TabStatus::Waiting)
    }))
}

fn load_file_uncached_at(path: &Path) -> Result<IndexFile> {
    #[cfg(test)]
    {
        TEST_READS.with(|reads| reads.set(reads.get() + 1));
        TEST_DISK_READS.with(|reads| reads.set(reads.get() + 1));
    }
    Ok(super::read_json::<IndexFile>(path)?.unwrap_or_default())
}

/// Counts the index's writes in this process, so a watcher (the work status
/// publisher, #441) can tell something changed without reading the file.
static REVISION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn revision() -> u64 {
    REVISION.load(std::sync::atomic::Ordering::Relaxed)
}

/// What a commit starts from.
struct Base {
    stamp: Option<super::FileStamp>,
    /// The cached snapshot the working copy is a copy of, when it is one.
    snapshot: Option<Snapshot>,
}

/// The index as it stands on the disk, to change under the write lock. A stamp
/// is not enough here: another process may have saved twice within one tick of
/// the clock, and building on what it replaced would undo its change. The bytes
/// are read and compared instead, which costs far less than parsing them.
fn working_copy_at(path: &Path) -> Result<(IndexFile, Base)> {
    #[cfg(test)]
    TEST_READS.with(|reads| reads.set(reads.get() + 1));
    let stamp = super::file_stamp(path)?;
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    if bytes.is_empty() {
        // One that lost all its content gets its last good copy back first.
        if let Some(file) = backup::emptied(path)? { return Ok((file, Base { stamp: super::file_stamp(path)?, snapshot: None })); }
        return Ok((IndexFile::default(), Base { stamp, snapshot: None }));
    }
    let cached = INDEX_CACHE.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        .filter(|cached| cached.path == path).map(|cached| cached.snapshot.clone());
    if let Some(snapshot) = cached.filter(|snapshot| snapshot.content.matches(&bytes)) {
        return Ok(((*snapshot.file).clone(), Base { stamp, snapshot: Some(snapshot) }));
    }
    #[cfg(test)]
    TEST_DISK_READS.with(|reads| reads.set(reads.get() + 1));
    // Not set aside when it cannot be read, as a plain reader does: that would
    // write a new list over real data.
    let file = serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display()))?;
    Ok((file, Base { stamp, snapshot: None }))
}

/// Drop what refers to sessions that are gone.
fn tidy(file: &mut IndexFile) {
    if let Some(order) = &mut file.sidebar_order {
        reconcile_sidebar_sessions(&mut order.sessions, &file.sessions);
    }
    if !file.local_sections.is_empty() {
        local_sections::prune(file);
    }
    if !file.closed_tabs.is_empty() {
        // A closed tab goes with its session: there is nothing left to reopen it into.
        let IndexFile { sessions, closed_tabs, .. } = file;
        let live_ids: std::collections::HashSet<&str> = sessions.iter().map(|session| session.id.as_str()).collect();
        closed_tabs.retain(|closed| live_ids.contains(closed.session_id.as_str()));
    }
}

/// Write `file`, which is what `base` was with the changes `dirty` names.
fn save_file_at(path: &Path, mut file: IndexFile, base: Base, dirty: Dirty) -> Result<()> {
    // After a change to everything, nothing that fitted before is known to fit.
    let known = base.snapshot.filter(|_| !dirty.all);
    let slices = known.as_ref().and_then(|known| match &known.content {
        Content::Slices(slices) => Some(slices),
        Content::Bytes(_) => None,
    });
    if slices.is_none() || dirty.rest { tidy(&mut file); }
    let slices = match slices.map(|slices| slices.with_delta(&mut file, &dirty)).transpose()?.flatten() {
        Some(slices) => Some(slices),
        None => SerializedIndex::build(&mut file)?,
    };
    let bytes = match &slices {
        Some(slices) => slices.stitch(),
        None => serde_json::to_vec(&file)?,
    };
    super::write_atomic_bytes(path, &bytes, false)?;
    backup::keep(path, &file, &bytes);
    #[cfg(test)]
    TEST_WRITES.with(|writes| writes.set(writes.get() + 1));
    let post_stamp = super::file_stamp(path).ok().flatten();
    if dirty.all || dirty.logs {
        super::sync_log_path_cache_from_index(path, post_stamp, &file.sessions, &file.closed_tabs);
    } else {
        super::refresh_log_path_cache_stamp(path, base.stamp, post_stamp);
    }
    let by_id = known.as_ref().map(|known| std::sync::Arc::clone(&known.by_id));
    let ports_index = match dirty.ports {
        PortsIndex::Same => known.map(|known| known.ports_index),
        PortsIndex::New(index) => Some(index),
        PortsIndex::Gone => None,
    };
    let snapshot = Snapshot {
        by_id: by_id.unwrap_or_else(|| std::sync::Arc::new(build_id_map(&file.sessions))),
        file: std::sync::Arc::new(file),
        ports_index: ports_index.unwrap_or_default(),
        content: slices.map_or_else(|| Content::Bytes(bytes.into()), |slices| Content::Slices(slices.into())),
    };
    *INDEX_CACHE.lock().unwrap_or_else(|e| e.into_inner()) =
        post_stamp.map(|stamp| CachedIndex { path: path.to_path_buf(), stamp: Some(stamp), snapshot });
    REVISION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

// Pin the index path across lock, read, and write so a background writer
// outliving a test cannot commit to a subsequent test's TERMINALX_HOME.
#[cfg(test)]
fn with_locked_path<R>(f: impl FnOnce(&Path) -> Result<R>) -> Result<R> {
    let path = file_path()?;
    transaction::run(&path.with_extension("lock"), TRANSACTION_TIMEOUT, || f(&path))
}

/// Acquire the cross-process session/section index transaction lock without
/// rewriting `index.json` or tripping the single-store `ACTIVE` guard, so
/// cross-store role updates (`set_portfolio_manager`) serialize strictly with
/// locked section/session authorization checks before taking their own store lock.
pub(crate) fn with_transaction_lock<R>(f: impl FnOnce() -> Result<R>) -> Result<R> {
    let path = file_path()?;
    let _lock = transaction::write_lock(&path.with_extension("lock"), TRANSACTION_TIMEOUT)?;
    f()
}

/// Read the latest committed sessions and local sections directly from disk,
/// bypassing `INDEX_CACHE`. Callers holding [`with_transaction_lock`] use this
/// so authorization never observes a stale cached snapshot.
pub(crate) fn load_sessions_and_sections_uncached(
) -> Result<(Vec<SessionEntry>, Vec<local_sections::LocalSection>)> {
    let path = file_path()?;
    let file = load_file_uncached_at(&path)?;
    Ok((file.sessions, file.local_sections))
}

#[cfg(test)]
fn with_file_lock<R>(f: impl FnOnce() -> Result<R>) -> Result<R> {
    with_locked_path(|_| f())
}

/// Change anything in the index. What changes only some sessions or only what
/// is kept beside them goes through [`edit_file`] or [`try_session`]: they
/// write out, and copy to go back to, no more than that.
fn update_file<R>(f: impl FnOnce(&mut IndexFile) -> Result<R>) -> Result<R> {
    let path = file_path()?;
    commit::whole(&path, &path.with_extension("lock"), TRANSACTION_TIMEOUT, f)
}

/// Change what `f` asks its [`commit::Edit`] for, and nothing else. When it
/// asks for nothing, nothing is saved.
fn edit_file<R>(f: impl FnOnce(&mut commit::Edit) -> Result<R>) -> Result<R> {
    let path = file_path()?;
    commit::edit(&path, &path.with_extension("lock"), TRANSACTION_TIMEOUT, f)
}

/// Whether this version can read `bytes` as the sessions' index.
pub(crate) fn readable(bytes: &[u8]) -> bool {
    serde_json::from_slice::<IndexFile>(bytes).is_ok()
}

/// A copy of every session, each with its message times, which are a file per
/// session to look at. With thousands of sessions that is megabytes and
/// thousands of file system calls for each caller, so this is for those that
/// need all of it. To look something up, use [`stored`], [`matching`],
/// [`find`] or [`get`].
pub fn load() -> Result<Vec<SessionEntry>> {
    matching(|_| true)
}

/// The sessions as the index holds them, shared instead of copied. It stays as
/// it was read when the index changes.
///
/// What [`super::message_activity`] knows (`lastMessageAt`, `hasMessages`) is
/// not on them, or is out of date: whoever needs it, or hands a session on,
/// takes it from [`matching`], [`find`], [`get`] or [`load`].
#[derive(Clone)]
pub struct Stored {
    file: std::sync::Arc<IndexFile>,
    by_id: std::sync::Arc<std::collections::HashMap<String, usize>>,
}

impl std::ops::Deref for Stored {
    type Target = [SessionEntry];
    fn deref(&self) -> &[SessionEntry] {
        &self.file.sessions
    }
}

impl Stored {
    /// Look up one stored session by id in O(1), without cloning or reading
    /// message-activity sidecars.
    pub fn by_id(&self, session_id: &str) -> Option<&SessionEntry> {
        self.by_id.get(session_id).and_then(|&at| self.file.sessions.get(at))
    }

    /// Copies of the sessions `wanted` picks, in their order, each complete.
    pub fn pick(&self, mut wanted: impl FnMut(&SessionEntry) -> bool) -> Result<Vec<SessionEntry>> {
        self.complete(self.iter().filter(|session| wanted(session)).cloned().collect())
    }

    /// A complete copy of one of these sessions.
    pub fn whole(&self, session: &SessionEntry) -> Result<SessionEntry> {
        Ok(self.complete(vec![session.clone()])?.remove(0))
    }

    fn complete(&self, mut sessions: Vec<SessionEntry>) -> Result<Vec<SessionEntry>> {
        #[cfg(test)]
        count_copies(sessions.len());
        super::message_activity::project(&mut sessions)?;
        Ok(sessions)
    }
}

pub fn stored() -> Result<Stored> {
    let (file, by_id) = load_cached()?;
    Ok(Stored { file, by_id })
}

/// One stored session by its id, without reading message-activity sidecars.
/// Use [`find`] or [`get`] when the caller reads `lastMessageAt`/`hasMessages`
/// or hands the session on to a client.
pub fn find_stored(session_id: &str) -> Result<Option<SessionEntry>> {
    let found = stored()?.by_id(session_id).cloned();
    #[cfg(test)]
    if found.is_some() {
        count_copies(1);
    }
    Ok(found)
}

/// What a start has to put right on a tab of a runtime that is gone.
#[derive(Default)]
struct Orphan {
    /// It says that its agent is at work, or waits for somebody, and no longer does.
    idle: bool,
    /// It has a time to go on by itself, which ended with the runtime.
    timer: bool,
    pane: bool,
    /// Its session, if set aside, comes back.
    ended: bool,
}

impl Orphan {
    fn of(
        session_id: &str,
        tab: &TabEntry,
        tabs: &std::collections::HashSet<(String, String)>,
        panes: &std::collections::HashSet<String>,
        waiting: &std::collections::HashSet<(String, String)>,
        may_go_on: &std::collections::HashSet<(String, String)>,
    ) -> Self {
        let pane = (tab.follow.pane.is_some() || tab.follow.front == Front::ByHand) && !panes.contains(&tab.pane_id());
        let key = (session_id.to_owned(), tab.id.clone());
        if tabs.contains(&key) {
            return Self { pane, ..Self::default() };
        }
        let over = matches!(tab.status, TabStatus::InProgress | TabStatus::Waiting);
        let waits = waiting.contains(&key);
        Self { idle: over && !waits, timer: tab.goes_on_at().is_some(), pane, ended: over && (waits || !may_go_on.contains(&key)) }
    }

    fn changes(&self) -> bool { self.idle || self.timer || self.pane }

    fn settle(&self, tab: &mut TabEntry) {
        if self.timer { tab.set_goes_on_at(None); }
        // A failed turn nobody has looked at is still news.
        if self.idle { tab.status = if tab.turn_failed() { TabStatus::Completed } else { TabStatus::Idle }; }
        if self.pane { tab.lose_pane(); }
    }
}

/// Reset tabs that were mid-turn or held a terminal pane before a restart,
/// except those handed over in `tabs` / `panes`. Those in `waiting` still wait
/// for somebody, and a session whose turn `may_go_on` stays set aside for now.
/// Returns whether any session changed. When none needs it, returns
/// immediately from [`stored`] without taking the write lock or rewriting
/// `index.json`.
pub(crate) fn idle_orphaned_tabs_except(
    tabs: &std::collections::HashSet<(String, String)>,
    panes: &std::collections::HashSet<String>,
    waiting: &std::collections::HashSet<(String, String)>,
    may_go_on: &std::collections::HashSet<(String, String)>,
) -> Result<bool> {
    let orphan = |session: &str, tab: &TabEntry| Orphan::of(session, tab, tabs, panes, waiting, may_go_on);
    // The places of the sessions with a tab to put right, and of those whose set-aside mark comes off.
    let dirty = |sessions: &[SessionEntry]| {
        let (mut changed, mut back) = (Vec::new(), std::collections::BTreeSet::new());
        for (at, session) in sessions.iter().enumerate() {
            let found: Vec<Orphan> = session.tabs.iter().map(|tab| orphan(&session.id, tab)).collect();
            if found.iter().any(Orphan::changes) { changed.push(at); }
            if found.iter().any(|tab| tab.ended) { back.extend(set_aside_line(sessions, &session.id)); }
        }
        (changed, back)
    };
    let nothing = |(changed, back): &(Vec<usize>, std::collections::BTreeSet<usize>)| changed.is_empty() && back.is_empty();
    if nothing(&dirty(&stored()?)) {
        return Ok(false);
    }
    edit_file(|edit| {
        let found = dirty(edit.sessions());
        if nothing(&found) {
            return Ok(false);
        }
        for at in found.0 {
            let session = edit.session(at);
            let id = session.id.clone();
            for tab in session.tabs.iter_mut() { orphan(&id, tab).settle(tab); }
        }
        for at in found.1 {
            edit.session(at).set_aside = None;
        }
        Ok(true)
    })
}

/// The sessions `wanted` picks, in their order and complete. `wanted` sees them
/// as [`stored`] does; only the picked ones are copied.
pub fn matching(wanted: impl FnMut(&SessionEntry) -> bool) -> Result<Vec<SessionEntry>> {
    stored()?.pick(wanted)
}

/// Raw working-directory strings for every indexed session, read from
/// `INDEX_CACHE` without cloning full [`SessionEntry`]s or projecting message
/// activity.
pub(crate) fn session_cwds() -> Result<Vec<String>> {
    let (file, _) = load_cached()?;
    Ok(file.sessions.iter().map(|session| session.cwd.clone()).collect())
}

/// Visit the raw cached session entries without cloning [`SessionEntry`]s or
/// projecting message activity, along with the index path, its current
/// [`super::FileStamp`], and the in-process index [`revision`].
pub(crate) fn with_cached_sessions<R>(
    f: impl FnOnce(&Path, Option<super::FileStamp>, u64, &[SessionEntry]) -> Result<R>,
) -> Result<R> {
    let path = file_path()?;
    // Sample `revision()` before reading the file stamp so a concurrent in-process
    // write can only force one harmless refresh, never pair stale entries with a
    // newer revision.
    let rev = revision();
    let (snapshot, stamp) = load_cached_with_stamp_at(&path)?;
    f(&path, stamp, rev, &snapshot.file.sessions)
}

/// Replace the sessions. What the file holds besides them (tab layouts,
/// closed tabs, fields a newer build wrote) is kept. Everything outside
/// tests goes through [`update`]; tests lay an index down with this.
#[cfg(test)]
pub fn save(sessions: &[SessionEntry]) -> Result<()> {
    // The sessions are written whatever the file held before, as they always were.
    with_locked_path(|path| {
        let stamp = super::file_stamp(path).ok().flatten();
        let mut file = load_file_at(path).unwrap_or_default();
        file.sessions = sessions.to_vec();
        save_file_at(path, file, Base { stamp, snapshot: None }, Dirty::all())
    })
}

#[cfg(test)]
#[path = "index_transaction_tests.rs"]
mod transaction_tests;

#[cfg(test)]
#[path = "index_read_tests.rs"]
mod read_tests;

/// Apply `f` to the whole index under the write lock and persist it.
pub fn update<R>(f: impl FnOnce(&mut Vec<SessionEntry>) -> Result<R>) -> Result<R> {
    update_file(|file| f(&mut file.sessions))
}

pub fn tab_state() -> Result<TabState> {
    let file = load_cached()?.0;
    Ok(TabState { workspaces: file.workspace_tabs.clone(), closed: file.closed_tabs.clone() })
}

/// Sidebar arrangement is independent of activity and of whether custom order
/// is currently displayed. Revision guards windows against delayed replies.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SidebarOrder {
    pub custom: bool,
    pub sessions: Vec<String>,
    pub projects: Vec<String>,
    pub revision: u64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SidebarOrderPatch {
    pub custom: Option<bool>,
    pub sessions: Option<Vec<String>>,
    pub projects: Option<Vec<String>>,
}

/// Only the named rows move. Filtered, folded, archived and other groups' rows
/// retain their slots; simultaneous edits to different groups cannot erase one another.
fn merge_sidebar_order(saved: &mut Vec<String>, requested: Vec<String>) {
    let mut unique = std::collections::HashSet::new();
    saved.retain(|id| unique.insert(id.clone()));
    let mut seen = std::collections::HashSet::new();
    let requested: Vec<_> = requested.into_iter().filter(|id| seen.insert(id.clone())).collect();
    let missing: Vec<_> = requested.iter().filter(|id| !unique.contains(*id)).cloned().collect();
    saved.splice(0..0, missing);
    let mut next = requested.iter();
    for id in saved.iter_mut() {
        if seen.contains(id) {
            *id = next.next().expect("one slot per requested row").clone();
        }
    }
}

fn reconcile_sidebar_sessions(saved: &mut Vec<String>, sessions: &[SessionEntry]) {
    let mut seen = std::collections::HashSet::new();
    let existing: std::collections::HashSet<_> = sessions.iter().map(|s| &s.id).collect();
    saved.retain(|id| existing.contains(id) && seen.insert(id.clone()));
    let mut new: Vec<_> = sessions.iter().filter(|s| !seen.contains(&s.id)).collect();
    new.sort_by(|a, b| b.created.cmp(&a.created).then(a.id.cmp(&b.id)));
    saved.splice(0..0, new.into_iter().map(|s| s.id.clone()));
}

/// Project groups include attached projects and repositories still represented by
/// conversations, including archives and linked chats. Forget only vanished groups.
fn sidebar_projects(sessions: &[SessionEntry], attached: &[super::projects::Project]) -> Result<Vec<String>> {
    let chats = super::root()?.join("Chats");
    let chats = chats.canonical().unwrap_or(chats).to_string_lossy().trim_end_matches('/').to_string();
    let mut groups: BTreeMap<String, (bool, String, bool)> = attached.iter()
        .filter(|p| p.path.trim_end_matches('/') != chats)
        .map(|p| (p.path.trim_end_matches('/').to_string(), (p.pinned, p.last_opened.clone().unwrap_or_default(), false)))
        .collect();
    for session in sessions.iter().filter(|s| !s.is_quick()) {
        let path = if session.project_path.trim_end_matches('/') == chats {
            let Some(link) = &session.link else { continue };
            &link.path
        } else { &session.project_path };
        let group = groups.entry(path.trim_end_matches('/').to_string()).or_default();
        if !session.archived {
            let time = sidebar_message_time(session);
            if !group.2 || time > group.1 { group.1 = time; }
            group.2 = true;
        }
    }
    let mut groups: Vec<_> = groups.into_iter().collect();
    groups.sort_by(|(a, av), (b, bv)| bv.0.cmp(&av.0).then(bv.1.cmp(&av.1)).then(a.cmp(b)));
    Ok(groups.into_iter().map(|(path, _)| path).collect())
}

fn sidebar_message_time(session: &SessionEntry) -> String {
    super::message_activity::last_message_at(session)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|| session.created.clone())
}

fn reconcile_sidebar_projects(saved: &mut Vec<String>, current: &[String]) {
    let current: std::collections::HashSet<_> = current.iter().collect();
    let mut seen = std::collections::HashSet::new();
    saved.retain(|id| current.contains(id) && seen.insert(id.clone()));
    let mut new: Vec<_> = current.into_iter().filter(|id| !seen.contains(*id)).cloned().collect();
    new.sort();
    saved.splice(0..0, new);
}

pub fn sidebar_order() -> Result<SidebarOrder> {
    let file = load_cached()?.0;
    let Some(mut order) = file.sidebar_order.clone() else { return Ok(SidebarOrder::default()) };
    match super::projects::list() {
        Ok((attached, _)) => {
            let projects = sidebar_projects(&file.sessions, &attached)?;
            reconcile_sidebar_projects(&mut order.projects, &projects);
        }
        // An unavailable project catalog must not hide or prune the saved order.
        Err(error) => log::warn!("read sidebar projects; keeping saved order: {error:#}"),
    }
    Ok(order)
}

pub fn set_sidebar_order(patch: SidebarOrderPatch) -> Result<SidebarOrder> {
    edit_file(|edit| {
        let file = edit.rest();
        // Read after acquiring the index lock so a waiting drop sees newly attached projects.
        let attached = super::projects::list()?.0;
        // Seed only once, in this transaction, so enabling custom order keeps the
        // pin/message ordering already on screen and cannot overwrite another window.
        if file.sidebar_order.is_none() {
            let mut sessions = file.sessions.clone();
            super::message_activity::project(&mut sessions)?;
            // Section members are absent from the main project list, so their
            // activity must not reshuffle that list when custom order is enabled.
            let sectioned: std::collections::HashSet<_> = file.local_sections.iter().flat_map(|section| &section.sessions).collect();
            let main_sessions: Vec<_> = sessions.iter().filter(|session| !sectioned.contains(&session.id)).cloned().collect();
            let projects = sidebar_projects(&main_sessions, &attached)?;
            sessions.sort_by_cached_key(|s| (std::cmp::Reverse(s.pinned), std::cmp::Reverse(sidebar_message_time(s)), s.id.clone()));
            file.sidebar_order = Some(SidebarOrder { sessions: sessions.into_iter().map(|s| s.id).collect(), projects, ..Default::default() });
        }
        let projects = sidebar_projects(&file.sessions, &attached)?;
        let project_ids: std::collections::HashSet<_> = projects.iter().collect();
        let session_ids: std::collections::HashSet<_> = file.sessions.iter().map(|s| &s.id).collect();
        let order = file.sidebar_order.as_mut().expect("initialized above");
        reconcile_sidebar_sessions(&mut order.sessions, &file.sessions);
        reconcile_sidebar_projects(&mut order.projects, &projects);
        if let Some(custom) = patch.custom { order.custom = custom; }
        if let Some(mut sessions) = patch.sessions {
            sessions.retain(|id| session_ids.contains(id));
            merge_sidebar_order(&mut order.sessions, sessions);
        }
        if let Some(mut projects) = patch.projects {
            projects.retain(|id| project_ids.contains(id));
            merge_sidebar_order(&mut order.projects, projects);
        }
        order.revision = order.revision.saturating_add(1);
        Ok(order.clone())
    })
}

/// Save how a workspace's tabs are arranged; an empty layout forgets it.
///
/// Each session's own `tabs` are put in the same relative order, so whatever
/// lists a session's tabs without knowing about layouts (the CLI, a phone, a
/// paired device) shows them the way the strip does. Returns the sessions
/// whose tabs moved. No session's `modified` changes: arranging tabs is not
/// activity, and must not reorder the sidebar.
pub fn set_tab_layout(workspace: &str, mut layout: TabLayout) -> Result<Vec<SessionEntry>> {
    let mut seen = std::collections::HashSet::new();
    layout.order.retain(|key| seen.insert(key.clone()));
    edit_file(|edit| {
        let rank: std::collections::HashMap<&str, usize> =
            layout.order.iter().enumerate().filter_map(|(at, key)| key.strip_prefix(AGENT_TAB).map(|id| (id, at))).collect();
        let place = |tab: &TabEntry| rank.get(tab.id.as_str()).copied().unwrap_or(usize::MAX);
        let out_of_place: Vec<usize> = edit.sessions().iter().enumerate()
            .filter(|(_, session)| !session.tabs.is_sorted_by_key(place)).map(|(at, _)| at).collect();
        let moved = out_of_place.into_iter().map(|at| {
            let session = edit.session(at);
            // Stable: tabs the layout does not name keep their places after the ones it does.
            session.tabs.sort_by_key(place);
            session.clone()
        }).collect();
        let layouts = &mut edit.rest().workspace_tabs;
        if layout.is_empty() {
            layouts.remove(workspace);
        } else {
            layouts.insert(workspace.to_string(), layout);
        }
        Ok(moved)
    })
}

/// Explicit legacy layout cleanup. Window startup must retain owner shells.
#[cfg_attr(not(test), expect(dead_code, reason = "Preserve the explicit layout maintenance API; desktop attachment must not call it."))]
pub fn forget_shell_tabs() -> Result<()> {
    edit_file(|edit| {
        let shell = |key: &String| key.starts_with(SHELL_TAB);
        let names_one = |layout: &TabLayout| {
            layout.order.iter().chain(&layout.pinned).chain(&layout.muted).chain(layout.titles.keys()).any(shell)
        };
        if !edit.file().workspace_tabs.values().any(names_one) { return Ok(()); }
        let layouts = &mut edit.rest().workspace_tabs;
        for layout in layouts.values_mut() {
            layout.order.retain(|key| !shell(key));
            layout.pinned.retain(|key| !shell(key));
            layout.muted.retain(|key| !shell(key));
            layout.titles.retain(|key, _| !shell(key));
        }
        layouts.retain(|_, layout| !layout.is_empty());
        Ok(())
    })
}

/// A shell became an agent's tab (#437), under the tab's own id. What the
/// reader arranged for the shell (its place in the row, a pin, a mute, a
/// title) is the tab's from here on. Returns whether any layout named it.
pub fn shell_became_tab(pane: &str, tab_id: &str) -> Result<bool> {
    edit_file(|edit| {
        let (shell, tab) = (format!("{SHELL_TAB}{pane}"), format!("{AGENT_TAB}{tab_id}"));
        // Most agents start in a tab nobody arranged: nothing is written for them.
        if !edit.file().workspace_tabs.values().any(|layout| layout.clone().rename(&shell, &tab)) { return Ok(false); }
        for layout in edit.rest().workspace_tabs.values_mut() { layout.rename(&shell, &tab); }
        Ok(true)
    })
}

/// Take an agent tab out of its session. With `keep` it stays reopenable;
/// returns the tabs (session id, tab id) whose logs nothing refers to any
/// more: this one when it is not kept, and the closed tabs it pushed out.
pub fn close_tab(session_id: &str, tab_id: &str, keep: bool) -> Result<Vec<(String, String)>> {
    edit_file(|edit| {
        let session = edit.session_by_id(session_id).ok_or_else(|| anyhow!("session {session_id} not found"))?;
        let Some(at) = session.tabs.iter().position(|tab| tab.id == tab_id) else {
            return Ok(Vec::new());
        };
        session.modified = now();
        let tab = session.tabs.remove(at);
        if session.active_tab.as_deref() == Some(tab_id) {
            session.active_tab = session.tabs.last().map(|t| t.id.clone());
        }
        if !keep {
            return Ok(vec![(session_id.to_string(), tab.id)]);
        }
        let closed_tabs = edit.closed_tabs();
        closed_tabs.push(ClosedTab { session_id: session_id.to_string(), tab, closed_at: now() });
        let mine = closed_tabs.iter().filter(|closed| closed.session_id == session_id).count();
        let mut over = mine.saturating_sub(CLOSED_TABS_KEPT);
        let mut dropped = Vec::new();
        closed_tabs.retain(|closed| {
            if over == 0 || closed.session_id != session_id {
                return true;
            }
            over -= 1;
            dropped.push((closed.session_id.clone(), closed.tab.id.clone()));
            false
        });
        Ok(dropped)
    })
}

/// Whether this tab was closed and is still kept, with its log, by a session that goes on.
pub fn is_closed_tab(session_id: &str, tab_id: &str) -> Result<bool> {
    Ok(load_cached()?.0.closed_tabs.iter().any(|closed| closed.session_id == session_id && closed.tab.id == tab_id))
}

/// Put a closed tab back into its session, as its active tab. Its log and the
/// agent's own conversation were never touched, so it resumes where it was.
pub fn reopen_tab(session_id: &str, tab_id: &str) -> Result<TabEntry> {
    edit_file(|edit| {
        let at = edit.file().closed_tabs.iter()
            .position(|closed| closed.session_id == session_id && closed.tab.id == tab_id)
            .ok_or_else(|| anyhow!("tab {tab_id} is not a closed tab of session {session_id}"))?;
        if edit.position(session_id).is_none() { return Err(anyhow!("session {session_id} not found")); }
        let mut tab = edit.closed_tabs().remove(at).tab;
        // Nothing ran while it was closed, and the pane it lived in went with it.
        tab.status = TabStatus::Idle;
        tab.lose_pane();
        let session = edit.session_by_id(session_id).expect("looked up above");
        session.tabs.retain(|other| other.id != tab.id);
        session.tabs.push(tab.clone());
        session.active_tab = Some(tab.id.clone());
        session.modified = now();
        Ok(tab)
    })
}

pub fn get(session_id: &str) -> Result<SessionEntry> {
    find(session_id)?.ok_or_else(|| anyhow!("session {session_id} not found"))
}

/// One session by its id, or `None` when the index was read and has no such
/// session: for whoever must tell that from an index that cannot be read.
pub fn find(session_id: &str) -> Result<Option<SessionEntry>> {
    let sessions = stored()?;
    sessions.by_id(session_id).map(|session| sessions.whole(session)).transpose()
}

/// The logs a session's tabs were reset to, by tab.
fn snapshot_session_reset_logs(session: &SessionEntry) -> Vec<(&str, &serde_json::Value)> {
    session.tabs.iter().filter_map(|tab| tab.unknown.get("resetLogId").map(|log| (tab.id.as_str(), log))).collect()
}

pub fn update_session<R>(session_id: &str, f: impl FnOnce(&mut SessionEntry) -> Result<R>) -> Result<R> {
    try_session(session_id, |s| {
        s.modified = now();
        f(s)
    })?
    .ok_or_else(|| anyhow!("session {session_id} not found"))
}

/// Apply `f` to one session, or say `None` when there is no such session.
/// Unlike [`update_session`], it does not say the session was modified, and
/// unlike [`update`], it copies none of the others.
pub(super) fn try_session<R>(session_id: &str, f: impl FnOnce(&mut SessionEntry) -> Result<R>) -> Result<Option<R>> {
    let path = file_path()?;
    commit::one(&path, &path.with_extension("lock"), TRANSACTION_TIMEOUT, session_id, f)
}

/// Mark a tab's agent as stopped for sitting idle, or as in use again
/// ([`TabEntry::parked`]). Neither is something done in the session, so
/// neither changes when it was last modified.
pub fn set_parked(session_id: &str, tab_id: &str, parked: bool) -> Result<()> {
    try_session(session_id, |session| {
        if let Some(tab) = session.tab_mut(tab_id) { tab.parked = parked; }
        Ok(())
    })
    .map(|_| ())
}

/// Read state is not conversation activity: preserve its dashboard position.
#[cfg(test)]
fn set_tab_unread(session_id: &str, tab_id: &str, unread: bool) -> Result<()> {
    set_tabs_unread(&[UnreadTab { session_id: session_id.into(), tab_id: tab_id.into() }], unread).map(|_| ())
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadTab {
    pub session_id: String,
    pub tab_id: String,
}

/// Validate and save the entire read operation under one index transaction.
/// Unchanged rows cause neither a write nor a notification; errors save nothing.
pub fn set_tabs_unread(tabs: &[UnreadTab], unread: bool) -> Result<Vec<SessionEntry>> {
    if tabs.is_empty() { return Ok(Vec::new()); }
    let mut requested: std::collections::HashMap<&str, std::collections::HashSet<&str>> = std::collections::HashMap::new();
    for tab in tabs {
        requested.entry(&tab.session_id).or_default().insert(&tab.tab_id);
    }
    edit_file(|edit| {
        let mut matched = Vec::with_capacity(requested.len());
        for (session_id, tab_ids) in requested {
            matched.push((edit.position(session_id).ok_or_else(|| anyhow!("session {session_id} not found"))?, tab_ids));
        }
        // The changed rows are returned in the order the index has them.
        matched.sort_unstable_by_key(|(at, _)| *at);
        let mut changed = Vec::new();
        for (at, mut tab_ids) in matched {
            let session = edit.session(at);
            let mut dirty = false;
            for tab in &mut session.tabs {
                if !tab_ids.remove(tab.id.as_str()) { continue; }
                let ended = tab.status == TabStatus::Completed || tab.turn_failed();
                if tab.marked_unread != unread || (!unread && ended) {
                    tab.marked_unread = unread;
                    if !unread && ended {
                        tab.status = TabStatus::Idle;
                        tab.set_turn_failed(false);
                    }
                    dirty = true;
                }
            }
            if let Some(missing) = tab_ids.into_iter().next() { return Err(anyhow!("tab {missing} not found")); }
            if dirty { changed.push(session.clone()); }
        }
        // Projected here, so that a failure cannot be reported for a change
        // that was saved all the same.
        super::message_activity::project(&mut changed)?;
        Ok(changed)
    })
}

pub fn update_tab<R>(session_id: &str, tab_id: &str, f: impl FnOnce(&mut TabEntry) -> Result<R>) -> Result<R> {
    update_session(session_id, |s| {
        let t = s.tab_mut(tab_id).ok_or_else(|| anyhow!("tab {tab_id} not found"))?;
        t.modified = now();
        f(t)
    })
}

/// Keep with a tab when it goes on by itself, as `at` says it, and say whether that is new. Both are looked at under the
/// index's lock: what another thread is saving cannot be read before that, and a change made meanwhile would be missed.
/// Of two changes at once, the last one to write says what is so by then.
pub fn keep_goes_on_at(session_id: &str, tab_id: &str, at: impl FnOnce() -> Option<i64>) -> Result<bool> {
    let new = try_session(session_id, |session| {
        let Some(tab) = session.tab_mut(tab_id) else { return Ok(false) };
        let at = at();
        if tab.goes_on_at() == at { return Ok(false); }
        tab.set_goes_on_at(at);
        tab.modified = now();
        session.modified = now();
        Ok(true)
    })?;
    Ok(new.unwrap_or(false))
}

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Worktree names taken by sessions that still hold (or lazily expect) one.
pub fn claimed_worktree_names(sessions: &[SessionEntry]) -> Vec<String> {
    sessions
        .iter()
        .filter(|s| !s.worktree_removed)
        .filter_map(|s| s.worktree_name.clone())
        .collect()
}

/// Retarget a session after its checkout is deleted while recording where
/// the transcript was produced. All worktree-deletion entry points use this
/// transition so none can silently file historical sessions under main.
pub fn mark_workspace_removed(session: &mut SessionEntry, project_branch: Option<String>) {
    if session.removed_workspace.is_none() {
        let name = session
            .worktree_name
            .clone()
            .or_else(|| {
                PathBuf::from(&session.cwd)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| "Removed workspace".into());
        session.removed_workspace = Some(RemovedWorkspace {
            path: session.cwd.clone(),
            name,
            branch: session.branch.clone(),
            ..Default::default()
        });
    }
    session.cwd = session.project_path.clone();
    session.set_checkout_root(None);
    session.worktree_name = None;
    session.worktree_removed = true;
    // A quick chat that was pointed at the workspace goes back to its scratch
    // directory, which is on no branch: the project's is not its own.
    session.branch = if session.is_quick() { None } else { project_branch };
    session.base_ref = None;
    for tab in &mut session.tabs {
        tab.status = TabStatus::Idle;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str) -> SessionEntry {
        SessionEntry {
            auto_pr: Default::default(),
            id: id.into(),
            kind: SessionKind::Project,
            project_path: "/p".into(),
            cwd: "/p".into(),
            worktree_name: None,
            branch: None,
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: "t".into(),
            created: now(),
            modified: now(),
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: Default::default(), set_aside: None,
            tabs: vec![],
            active_tab: None,
            link: None,
            parent: None,
            unknown: BTreeMap::new(),
        }
    }

    #[test]
    fn a_session_set_aside_survives_the_index_and_one_that_is_not_is_written_as_before() {
        let entry = |set_aside: serde_json::Value| -> SessionEntry {
            let mut value = serde_json::json!({"id":"s","projectPath":"/repos/shop","cwd":"/repos/shop","title":"Sort the orders","created":"2026-10-12T10:00:00Z","modified":"2026-10-12T10:00:00Z"});
            if !set_aside.is_null() { value["setAside"] = set_aside; }
            serde_json::from_value(value).unwrap()
        };
        let plain = serde_json::to_value(entry(serde_json::Value::Null)).unwrap();
        assert!(plain.get("setAside").is_none());
        for kept in [serde_json::json!({"until":"2026-10-13T09:00:00Z","at":"2026-10-12T20:00:00Z"}), serde_json::json!({"until":null,"at":"2026-10-12T20:00:00Z"})] {
            assert_eq!(serde_json::to_value(entry(kept.clone())).unwrap()["setAside"], kept);
        }
        // From a newer build, or damaged: the session itself stays.
        for odd in [serde_json::json!("later"), serde_json::json!({"until": 5}), serde_json::json!([])] {
            assert_eq!(entry(odd).set_aside, None);
        }
    }

    fn manual_status_defaults_and_survives_index_updates() {
        let _home = crate::store::temp_home();
        let mut legacy = serde_json::to_value(entry("one")).unwrap();
        legacy.as_object_mut().unwrap().remove("manualStatus");
        let legacy: SessionEntry = serde_json::from_value(legacy).unwrap();
        assert_eq!(legacy.manual_status, None);
        save(&[legacy, entry("two")]).unwrap();
        for (status, wire) in [(ManualStatus::Backlog, "backlog"), (ManualStatus::InProgress, "in_progress"), (ManualStatus::InReview, "in_review"), (ManualStatus::Done, "done"), (ManualStatus::Canceled, "canceled")] {
            let patch = crate::session_ops::SessionPatch { manual_status: Some(status), ..Default::default() };
            assert!(!patch.is_empty());
            crate::session_ops::update_session_meta("one", &patch).unwrap();
            // An unrelated metadata edit must retain the manual status.
            crate::session_ops::update_session_meta("one", &crate::session_ops::SessionPatch { title: Some("renamed".into()), ..Default::default() }).unwrap();
            let saved = load().unwrap();
            assert_eq!(saved[0].manual_status, Some(status));
            assert_eq!(serde_json::to_value(&saved[0]).unwrap()["manualStatus"], wire);
            assert!(!saved[0].archived);
            assert_eq!(saved[1].manual_status, None);
        }
        assert!(serde_json::from_value::<crate::session_ops::SessionPatch>(serde_json::json!({"manualStatus":"broken"})).is_err());
    }

    fn an_unknown_manual_status_does_not_cost_the_index_or_block_writes() {
        let _home = crate::store::temp_home();
        let mut rows = Vec::new();
        for (id, value) in [("future", serde_json::json!("triage")), ("null", serde_json::Value::Null), ("malformed", serde_json::json!(42)), ("known", serde_json::json!("in_review"))] {
            let mut row = serde_json::to_value(entry(id)).unwrap();
            row["manualStatus"] = value;
            rows.push(row);
        }
        std::fs::write(file_path().unwrap(), serde_json::to_vec(&serde_json::json!({
            "sessions": rows,
            "localSections": [{"id":"release", "name":"Release", "sessions":["future", "known"]}],
            "localSectionsRevision": 17
        })).unwrap()).unwrap();
        let loaded = load().expect("a newer build's status must not hide every session");
        assert_eq!(loaded.len(), 4);
        assert!(loaded[..3].iter().all(|session| session.manual_status.is_none()));
        assert_eq!(loaded[3].manual_status, Some(ManualStatus::InReview));
        let sections = local_sections::load().unwrap();
        crate::session_ops::update_session_meta("future", &crate::session_ops::SessionPatch { title: Some("renamed".into()), ..Default::default() }).unwrap();
        assert_eq!(get("future").unwrap().title, "renamed");
        save(&load().unwrap()).unwrap();
        assert_eq!(load().unwrap().len(), 4);
        assert_eq!(get("known").unwrap().manual_status, Some(ManualStatus::InReview));
        assert_eq!(get("future").unwrap().manual_status, None);
        assert_eq!(local_sections::load().unwrap(), sections, "status edits preserve section membership and revision");
    }

    fn tab(id: &str) -> TabEntry {
        serde_json::from_value(serde_json::json!({"id": id, "harness": "claude", "created": "x"})).unwrap()
    }

    fn layout(order: &[&str]) -> TabLayout {
        TabLayout { order: order.iter().map(|key| key.to_string()).collect(), ..Default::default() }
    }

    fn tab_ids(session_id: &str) -> Vec<String> {
        get(session_id).unwrap().tabs.into_iter().map(|tab| tab.id).collect()
    }

    fn sidebar_order_survives_updates_and_new_sessions_lead_even_while_off() {
        let _home = crate::store::temp_home();
        let mut sessions = vec![entry("a"), entry("b"), entry("c")];
        for session in &mut sessions { session.created = "2026-01-01".into(); session.project_path = if session.id == "b" { "/b" } else { "/a" }.into(); }
        save(&sessions).unwrap();
        assert_eq!(sidebar_order().unwrap(), SidebarOrder::default());
        let saved = set_sidebar_order(SidebarOrderPatch {
            custom: Some(true), sessions: Some(vec!["c".into(), "a".into(), "b".into(), "c".into(), "gone".into()]),
            projects: Some(vec!["/b".into(), "/a".into()]),
        }).unwrap();
        assert_eq!(saved.sessions, ["c", "a", "b"]);
        assert_eq!(sidebar_order().unwrap(), saved);
        set_sidebar_order(SidebarOrderPatch { custom: Some(false), ..Default::default() }).unwrap();
        update_session("b", |session| { session.modified = "later".into(); Ok(()) }).unwrap();
        assert_eq!(sidebar_order().unwrap().sessions, saved.sessions);
        update(|sessions| { let mut new = entry("new"); new.project_path = "/a".into(); sessions.push(new); Ok(()) }).unwrap();
        assert_eq!(sidebar_order().unwrap().sessions, ["new", "c", "a", "b"]);
        // A filtered drop preserves the unseen rows and another group's order.
        set_sidebar_order(SidebarOrderPatch { sessions: Some(vec!["b".into(), "c".into()]), ..Default::default() }).unwrap();
        let restored = set_sidebar_order(SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
        assert_eq!(restored.sessions, ["new", "b", "a", "c"]);
        assert_eq!(restored.projects, ["/b", "/a"]);
        assert!(restored.revision > saved.revision);
        assert_eq!(get("a").unwrap().modified, sessions[0].modified);
        update(|sessions| { sessions.retain(|s| s.id != "a"); Ok(()) }).unwrap();
        assert_eq!(sidebar_order().unwrap().sessions, ["new", "b", "c"]);
    }

    fn sidebar_seeds_project_order_from_sessions_outside_personal_sections() {
        let _home = crate::store::temp_home();
        let mut sessions = vec![entry("a"), entry("b"), entry("sectioned")];
        for (session, (path, created)) in sessions.iter_mut().zip([
            ("/a", "2026-01-01T00:00:00Z"), ("/b", "2026-02-01T00:00:00Z"), ("/a", "2026-03-01T00:00:00Z"),
        ]) {
            session.project_path = path.into();
            session.created = created.into();
        }
        save(&sessions).unwrap();
        local_sections::edit(local_sections::SectionEdit::Create {
            name: "Release".into(), emoji: None, session_ids: vec!["sectioned".into()],
        }).unwrap();
        let order = set_sidebar_order(SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
        assert_eq!(order.projects, ["/b", "/a"]);
        assert_eq!(order.sessions, ["sectioned", "b", "a"]);
    }

    fn sidebar_order_and_section_memberships_survive_each_others_writes() {
        use local_sections::SectionEdit;
        let _home = crate::store::temp_home();
        save(&[entry("a"), entry("b")]).unwrap();
        let order = set_sidebar_order(SidebarOrderPatch {
            custom: Some(true), sessions: Some(vec!["b".into(), "a".into()]), ..Default::default()
        }).unwrap();
        let sections = local_sections::edit(SectionEdit::Create {
            name: "Release".into(), emoji: None, session_ids: vec!["a".into(), "b".into()],
        }).unwrap();
        let id = &sections.sections[0].id;
        assert_eq!(sidebar_order().unwrap(), order);
        local_sections::insert_session(&entry("new"), Some(id)).unwrap();
        assert_eq!(sidebar_order().unwrap().sessions, ["new", "b", "a"]);
        set_sidebar_order(SidebarOrderPatch { sessions: Some(vec!["a".into(), "new".into(), "b".into()]), ..Default::default() }).unwrap();
        assert_eq!(local_sections::load().unwrap().sections[0].sessions, ["a", "b", "new"]);
        update(|sessions| { sessions.retain(|session| session.id != "b"); Ok(()) }).unwrap();
        assert_eq!(sidebar_order().unwrap().sessions, ["a", "new"]);
        assert_eq!(local_sections::load().unwrap().sections[0].sessions, ["a", "new"]);
    }

    fn sidebar_order_remains_readable_when_the_project_catalog_is_unavailable() {
        let _home = crate::store::temp_home();
        let projects_path = crate::store::root().unwrap().join("projects.json");
        let projects = serde_json::json!({ "projects": [{ "path": "/attached", "name": "Attached" }] });
        crate::store::write_json(&projects_path, &projects).unwrap();
        save(&[entry("a"), entry("b")]).unwrap();
        let saved = set_sidebar_order(SidebarOrderPatch {
            custom: Some(true), sessions: Some(vec!["b".into(), "a".into()]),
            projects: Some(vec!["/attached".into(), "/p".into()]),
        }).unwrap();
        let index_before = std::fs::read(file_path().unwrap()).unwrap();
        std::fs::write(&projects_path, b"{invalid").unwrap();
        assert_eq!(sidebar_order().unwrap(), saved);
        std::fs::remove_file(&projects_path).unwrap();
        std::fs::create_dir(&projects_path).unwrap();
        assert_eq!(sidebar_order().unwrap(), saved);
        assert_eq!(std::fs::read(file_path().unwrap()).unwrap(), index_before);
        std::fs::remove_dir(&projects_path).unwrap();
        crate::store::write_json(&projects_path, &serde_json::json!({ "projects": [] })).unwrap();
        let restored = sidebar_order().unwrap();
        assert_eq!(restored.projects, ["/p"]);
        assert_eq!(restored.sessions, saved.sessions);
        assert!(restored.custom);
    }

    fn sidebar_project_reorder_keeps_other_groups_and_index_fields() {
        let _home = crate::store::temp_home();
        let mut sessions = vec![entry("a"), entry("hidden"), entry("b")];
        for session in &mut sessions { session.project_path = format!("/{}", session.id); }
        save(&sessions).unwrap();
        set_tab_layout("/a", layout(&["agent:tab"])).unwrap();
        set_sidebar_order(SidebarOrderPatch { projects: Some(vec!["/a".into(), "/hidden".into(), "/b".into()]), ..Default::default() }).unwrap();
        set_sidebar_order(SidebarOrderPatch { projects: Some(vec!["/b".into(), "/a".into(), "/a".into()]), ..Default::default() }).unwrap();
        assert_eq!(sidebar_order().unwrap().projects, ["/b", "/hidden", "/a"]);
        assert_eq!(tab_state().unwrap().workspaces["/a"].order, ["agent:tab"]);
        assert_eq!(load().unwrap().len(), 3);
    }

    #[test]
    fn when_a_tab_goes_on_is_saved_only_when_it_is_new() {
        let _home = crate::store::temp_home();
        let mut session = entry("s1");
        session.tabs = vec![tab("t1")];
        save(&[session]).unwrap();
        let keeps = |at| {
            let before = TEST_WRITES.with(|writes| writes.get());
            let new = keep_goes_on_at("s1", "t1", || at).unwrap();
            (new, TEST_WRITES.with(|writes| writes.get()) - before, get("s1").unwrap().tab("t1").unwrap().goes_on_at())
        };
        assert_eq!(keeps(None), (false, 0, None));
        assert_eq!(keeps(Some(5)), (true, 1, Some(5)));
        assert_eq!(keeps(Some(5)), (false, 0, Some(5)));
        assert_eq!(keeps(None), (true, 1, None));
        // One that is gone needs no time.
        assert!(!keep_goes_on_at("s1", "closed", || Some(5)).unwrap());
        assert!(!keep_goes_on_at("gone", "t1", || Some(5)).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn sidebar_recognizes_the_canonical_chats_directory() {
        let _home = crate::store::temp_home();
        let root = crate::store::root().unwrap();
        let real = crate::store::ensure_dir(root.join("chat-target")).unwrap();
        std::os::unix::fs::symlink(&real, root.join("Chats")).unwrap();
        let mut chat = entry("chat");
        chat.project_path = real.canonical().unwrap().to_string_lossy().into_owned();
        chat.link = Some(ChatLink { path: "/linked".into(), branch: None });
        save(&[chat]).unwrap();
        let order = set_sidebar_order(SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
        assert_eq!(order.projects, ["/linked"]);
        assert_eq!(sidebar_order().unwrap().projects, ["/linked"]);
    }

    fn sidebar_starts_in_display_order_and_reconciles_projects_before_filtered_drops() {
        let _home = crate::store::temp_home();
        let mut sessions = vec![entry("pinned"), entry("newest"), entry("active")];
        for session in &mut sessions {
            session.project_path = if session.id == "newest" { "/b" } else { "/z" }.into();
            session.created = "2026-01-01T00:00:00Z".into();
        }
        sessions[0].pinned = true;
        sessions[1].created = "2026-02-01T00:00:00Z".into();
        sessions[2].unknown.insert("lastMessageAt".into(), "2026-03-01T00:00:00Z".into());
        crate::store::write_json(&crate::store::root().unwrap().join("projects.json"), &serde_json::json!({
            "projects": [{ "path": "/b", "name": "B", "pinned": true }, { "path": "/z", "name": "Z" }]
        })).unwrap();
        save(&sessions).unwrap();
        let first = set_sidebar_order(SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
        assert_eq!(first.sessions, ["pinned", "active", "newest"]);
        assert_eq!(first.projects, ["/b", "/z"]);
        update(|sessions| { let mut new = entry("fresh"); new.project_path = "/new".into(); sessions.push(new); Ok(()) }).unwrap();
        let reordered = set_sidebar_order(SidebarOrderPatch { projects: Some(vec!["/z".into(), "/b".into(), "/gone".into()]), ..Default::default() }).unwrap();
        assert_eq!(reordered.projects, ["/new", "/z", "/b"]);
        update(|sessions| { sessions.retain(|s| s.id != "fresh"); Ok(()) }).unwrap();
        assert_eq!(sidebar_order().unwrap().projects, ["/z", "/b"]);
        set_sidebar_order(SidebarOrderPatch { custom: Some(false), ..Default::default() }).unwrap();
        let restored = set_sidebar_order(SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
        assert_eq!(restored.sessions, first.sessions);
        assert_eq!(restored.projects, ["/z", "/b"]);
    }

    fn a_tab_layout_is_saved_and_puts_each_sessions_tabs_in_the_same_order() {
        let _home = crate::store::temp_home();
        let (mut a, mut b) = (entry("a"), entry("b"));
        a.tabs = vec![tab("a1"), tab("a2"), tab("a3")];
        b.tabs = vec![tab("b1"), tab("b2")];
        a.modified = "before".into();
        save(&[a, b]).unwrap();

        // One order for the whole workspace: tabs of two sessions interleaved, with a shell between them.
        let mut wanted = layout(&["agent:b2", "agent:a3", "terminal:a:1", "agent:a1", "agent:b1", "agent:a3"]);
        wanted.pinned = vec!["agent:b2".into()];
        wanted.titles.insert("browser:p1".into(), "Docs".into());
        let moved = set_tab_layout("/p", wanted).unwrap();

        assert_eq!(moved.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        // A tab the layout does not name (a2) keeps its place after the ones it does.
        assert_eq!(tab_ids("a"), ["a3", "a1", "a2"]);
        assert_eq!(tab_ids("b"), ["b2", "b1"]);
        // Arranging tabs is not activity.
        assert_eq!(get("a").unwrap().modified, "before");

        let saved = &tab_state().unwrap().workspaces["/p"];
        assert_eq!(saved.order, ["agent:b2", "agent:a3", "terminal:a:1", "agent:a1", "agent:b1"], "a key listed twice is kept once");
        assert_eq!(saved.pinned, ["agent:b2"]);
        assert_eq!(saved.titles["browser:p1"], "Docs");

        // Saving the same order again moves nothing.
        assert!(set_tab_layout("/p", saved.clone()).unwrap().is_empty());
        // An empty layout forgets the workspace.
        set_tab_layout("/p", TabLayout::default()).unwrap();
        assert!(tab_state().unwrap().workspaces.is_empty());
        assert_eq!(tab_ids("a"), ["a3", "a1", "a2"], "the sessions keep the order they were given");
    }

    fn writing_sessions_keeps_the_layouts_and_an_untouched_index_gains_no_field() {
        let _home = crate::store::temp_home();
        save(&[entry("a")]).unwrap();
        let text = std::fs::read_to_string(file_path().unwrap()).unwrap();
        assert!(!text.contains("workspaceTabs") && !text.contains("closedTabs"));

        set_tab_layout("/p", layout(&["agent:t1"])).unwrap();
        // Every other write of the index goes through these two.
        save(&[entry("a"), entry("b")]).unwrap();
        update_session("a", |s| {
            s.title = "renamed".into();
            Ok(())
        })
        .unwrap();
        assert_eq!(tab_state().unwrap().workspaces["/p"].order, ["agent:t1"]);
        assert_eq!(load().unwrap().len(), 2);
    }

    fn a_layout_field_a_newer_build_wrote_survives() {
        let _home = crate::store::temp_home();
        let raw = r#"{"sessions":[],"futureTop":1,"workspaceTabs":{"/p":{"order":["agent:t1"],"groups":[["agent:t1"]]}}}"#;
        std::fs::write(file_path().unwrap(), raw).unwrap();
        save(&[entry("a")]).unwrap();
        let stored: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(file_path().unwrap()).unwrap()).unwrap();
        assert_eq!(stored["futureTop"], 1);
        assert_eq!(stored["workspaceTabs"]["/p"]["groups"][0][0], "agent:t1");
    }

    fn shell_tabs_are_forgotten_when_the_app_starts() {
        let _home = crate::store::temp_home();
        save(&[entry("a")]).unwrap();
        let mut mixed = layout(&["terminal:a:1", "agent:t1", "browser:p1"]);
        mixed.pinned = vec!["terminal:a:1".into(), "browser:p1".into()];
        mixed.muted = vec!["terminal:a:1".into()];
        mixed.titles.insert("terminal:a:1".into(), "server".into());
        set_tab_layout("/p", mixed).unwrap();
        set_tab_layout("/q", layout(&["terminal:b:1"])).unwrap();

        forget_shell_tabs().unwrap();

        let state = tab_state().unwrap();
        let kept = &state.workspaces["/p"];
        assert_eq!(kept.order, ["agent:t1", "browser:p1"]);
        assert_eq!(kept.pinned, ["browser:p1"]);
        assert!(kept.muted.is_empty() && kept.titles.is_empty());
        assert!(!state.workspaces.contains_key("/q"), "a layout of shells alone is gone");
    }

    /// A shell an agent is started in becomes that agent's tab (#437), and
    /// what the reader arranged for the shell goes with it.
    fn a_shell_that_became_a_tab_keeps_its_place_pin_mute_and_title() {
        let _home = crate::store::temp_home();
        save(&[entry("a")]).unwrap();
        let mut arranged = layout(&["agent:t1", "terminal:a:1", "browser:p1", "terminal:a:2"]);
        arranged.pinned = vec!["terminal:a:1".into()];
        arranged.muted = vec!["terminal:a:1".into()];
        arranged.titles.insert("terminal:a:1".into(), "dev server".into());
        set_tab_layout("/p", arranged).unwrap();
        set_tab_layout("/q", layout(&["terminal:b:1"])).unwrap();

        assert!(shell_became_tab("a:1", "typed").unwrap());

        let state = tab_state().unwrap();
        let now = &state.workspaces["/p"];
        assert_eq!(now.order, ["agent:t1", "agent:typed", "browser:p1", "terminal:a:2"]);
        assert_eq!(now.pinned, ["agent:typed"]);
        assert_eq!(now.muted, ["agent:typed"]);
        assert_eq!(now.titles.get("agent:typed").map(String::as_str), Some("dev server"));
        assert!(!now.titles.contains_key("terminal:a:1"));
        assert_eq!(state.workspaces["/q"].order, ["terminal:b:1"], "another workspace's shells are not touched");
        // The app starts again: the other shells are forgotten, and the tab is still where the shell stood.
        forget_shell_tabs().unwrap();
        assert_eq!(tab_state().unwrap().workspaces["/p"].order, ["agent:t1", "agent:typed", "browser:p1"]);
        // A shell no layout names changes nothing, and a layout that already names the tab keeps its own word.
        assert!(!shell_became_tab("a:9", "other").unwrap());
        let mut both = layout(&["agent:typed", "terminal:a:3"]);
        both.titles.insert("agent:typed".into(), "mine".into());
        both.titles.insert("terminal:a:3".into(), "older".into());
        set_tab_layout("/p", both).unwrap();
        assert!(shell_became_tab("a:3", "typed").unwrap());
        let now = &tab_state().unwrap().workspaces["/p"];
        assert_eq!(now.order, ["agent:typed"]);
        assert_eq!(now.titles.get("agent:typed").map(String::as_str), Some("mine"));
    }

    /// The pane a tab lived in is killed when the tab is closed (#437): it
    /// comes back in a pane of its own, with its conversation for the app to
    /// resume, and one that was a terminal is still a terminal.
    fn a_reopened_tab_does_not_come_back_to_the_pane_it_lived_in() {
        let _home = crate::store::temp_home();
        let mut a = entry("a");
        let mut typed = tab("typed");
        typed.follow = Follow { front: Front::ByHand, pane: Some("a:1".into()), title_pinned: true, ..Default::default() };
        let mut shell = tab("shell");
        shell.follow = Follow { front: Front::Terminal, pane: Some("a:2".into()), terminal_title: Some("Terminal 2".into()), ..Default::default() };
        a.tabs = vec![typed, shell, tab("t3")];
        save(&[a]).unwrap();

        close_tab("a", "typed", true).unwrap();
        close_tab("a", "shell", true).unwrap();
        let typed = reopen_tab("a", "typed").unwrap();
        assert_eq!((typed.follow.front, typed.follow.pane.as_deref(), typed.follow.title_pinned), (Front::Agent, None, true));
        assert_eq!(typed.pane_id(), "tab:typed");
        let shell = reopen_tab("a", "shell").unwrap();
        assert_eq!((shell.follow.front, shell.follow.pane.as_deref(), shell.follow.terminal_title.as_deref()), (Front::Terminal, None, Some("Terminal 2")));
        assert_eq!(get("a").unwrap().tab("typed").unwrap().follow.pane, None);
    }

    fn a_closed_tab_is_kept_and_comes_back_as_it_was() {
        let _home = crate::store::temp_home();
        let mut a = entry("a");
        let mut talked = tab("t1");
        talked.provider_session_id = Some("conversation".into());
        talked.title = Some("Fix login".into());
        talked.status = TabStatus::Completed;
        a.tabs = vec![talked, tab("t2")];
        a.active_tab = Some("t1".into());
        save(&[a]).unwrap();

        assert!(close_tab("a", "t1", true).unwrap().is_empty(), "nothing of a kept tab is deleted");
        let session = get("a").unwrap();
        assert_eq!(tab_ids("a"), ["t2"]);
        assert_eq!(session.active_tab.as_deref(), Some("t2"));
        let closed = tab_state().unwrap().closed;
        assert_eq!(closed.len(), 1);
        assert_eq!((closed[0].session_id.as_str(), closed[0].tab.id.as_str()), ("a", "t1"));

        let back = reopen_tab("a", "t1").unwrap();
        assert_eq!(back.provider_session_id.as_deref(), Some("conversation"));
        assert_eq!(back.title.as_deref(), Some("Fix login"));
        assert_eq!(back.status, TabStatus::Idle);
        let session = get("a").unwrap();
        assert_eq!(tab_ids("a"), ["t2", "t1"]);
        assert_eq!(session.active_tab.as_deref(), Some("t1"));
        assert!(tab_state().unwrap().closed.is_empty());
        assert!(reopen_tab("a", "t1").is_err(), "it can be reopened once");

        // A tab with nothing to bring back is simply removed, and says so.
        assert_eq!(close_tab("a", "t2", false).unwrap(), [("a".to_string(), "t2".to_string())]);
        assert!(tab_state().unwrap().closed.is_empty());
        // Closing a tab that is already gone is not an error.
        assert!(close_tab("a", "t2", true).unwrap().is_empty());
    }

    fn a_session_keeps_its_last_closed_tabs_and_they_go_with_it() {
        let _home = crate::store::temp_home();
        let (mut a, mut b) = (entry("a"), entry("b"));
        a.tabs = (0..CLOSED_TABS_KEPT + 2).map(|n| tab(&format!("a{n}"))).collect();
        b.tabs = vec![tab("b0")];
        save(&[a, b]).unwrap();
        close_tab("b", "b0", true).unwrap();

        let mut dropped = Vec::new();
        for n in 0..CLOSED_TABS_KEPT + 2 {
            dropped.extend(close_tab("a", &format!("a{n}"), true).unwrap());
        }
        // The two oldest of this session made room; another session's is not touched.
        assert_eq!(dropped, [("a".to_string(), "a0".to_string()), ("a".to_string(), "a1".to_string())]);
        let closed = tab_state().unwrap().closed;
        assert_eq!(closed.iter().filter(|c| c.session_id == "a").count(), CLOSED_TABS_KEPT);
        assert!(closed.iter().any(|c| c.session_id == "b"));

        update(|sessions| {
            sessions.retain(|s| s.id != "a");
            Ok(())
        })
        .unwrap();
        let closed = tab_state().unwrap().closed;
        assert_eq!(closed.iter().map(|c| c.session_id.as_str()).collect::<Vec<_>>(), ["b"]);
    }

    fn unknown_fields_survive_a_round_trip() {
        let _home = crate::store::temp_home();
        let raw = r#"{"sessions":[{"id":"a","projectPath":"/p","cwd":"/p","title":"t","created":"x","modified":"y","futureField":{"deep":true},"tabs":[{"id":"t1","harness":"claude","created":"x","extra":1}]}]}"#;
        std::fs::write(file_path().unwrap(), raw).unwrap();
        let loaded = load().unwrap();
        assert_eq!(loaded[0].unknown["futureField"]["deep"], true);
        assert_eq!(loaded[0].tabs[0].unknown["extra"], 1);
        save(&loaded).unwrap();
        let stored: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(file_path().unwrap()).unwrap()).unwrap();
        assert_eq!(stored["sessions"][0]["futureField"]["deep"], true);
        assert_eq!(stored["sessions"][0]["tabs"][0]["extra"], 1);
    }

    fn transport_is_opt_in_and_survives_persistence_without_migrating_legacy_tabs() {
        let _home = crate::store::temp_home();
        let session: SessionEntry = serde_json::from_value(serde_json::json!({
            "id":"transport", "projectPath":"/p", "cwd":"/p", "title":"transport", "created":"x", "modified":"x",
            "tabs":[
                {"id":"legacy", "harness":"codex", "created":"x", "providerSessionId":"existing-thread"},
                {"id":"experimental", "harness":"codex", "created":"x", "transport":"experimentalCodexStdio"}
            ]
        })).unwrap();
        save(&[session]).unwrap();
        let loaded = load().unwrap();
        assert_eq!(loaded[0].tabs[0].transport, AgentTransport::Pty);
        assert_eq!(loaded[0].tabs[0].provider_session_id.as_deref(), Some("existing-thread"));
        assert_eq!(loaded[0].tabs[1].transport, AgentTransport::ExperimentalCodexStdio);
        let legacy = serde_json::to_value(&loaded[0].tabs[0]).unwrap();
        assert!(legacy.get("transport").is_none());
        let experimental = serde_json::to_value(&loaded[0].tabs[1]).unwrap();
        assert_eq!(experimental["transport"], "experimentalCodexStdio");
    }

    fn tabs_without_a_permission_mode_use_the_product_default() {
        let tab: TabEntry = serde_json::from_value(serde_json::json!({
            "id": "t1",
            "harness": "claude",
            "created": "x"
        }))
        .unwrap();

        assert_eq!(tab.permission_mode, DEFAULT_PERMISSION_MODE);

        // Blank or null is no mode either; a named one is kept as it is.
        for (stored, expected) in [(serde_json::json!(""), DEFAULT_PERMISSION_MODE), (serde_json::Value::Null, DEFAULT_PERMISSION_MODE), (serde_json::json!("manual"), "manual"), (serde_json::json!("plan"), "plan")] {
            let tab: TabEntry = serde_json::from_value(serde_json::json!({"id": "t1", "harness": "claude", "created": "x", "permissionMode": stored})).unwrap();
            assert_eq!(tab.permission_mode, expected);
        }
        assert_eq!(permission_mode_or_default(None), "bypassPermissions");
        assert_eq!(permission_mode_or_default(Some("  ")), "bypassPermissions");
        assert_eq!(permission_mode_or_default(Some("acceptEdits")), "acceptEdits");
        assert_eq!(requested_mode(Some(" ".into())), None);
        assert_eq!(requested_mode(None), None);
        assert_eq!(requested_mode(Some("plan".into())), Some("plan".into()));
    }

    fn the_first_run_mode_is_ask_every_time_on_both_sides() {
        // The desktop's new chats and the phone's form must open in the same mode.
        let portable = include_str!("../../../packages/portable/src/agentSettings.ts");
        assert!(portable.contains(&format!("export const FIRST_RUN_PERMISSION_MODE = \"{FIRST_RUN_PERMISSION_MODE}\";")), "agentSettings.ts and index.rs disagree on the first-run mode");
        assert_eq!(FIRST_RUN_PERMISSION_MODE, "manual");
        assert_ne!(FIRST_RUN_PERMISSION_MODE, DEFAULT_PERMISSION_MODE);
    }

    fn a_tab_that_only_ever_ran_its_own_agent_is_written_as_before_and_what_it_follows_round_trips() {
        let plain: TabEntry = serde_json::from_value(serde_json::json!({ "id": "t1", "harness": "claude", "created": "x" })).unwrap();
        assert_eq!(plain.follow, Follow::default());
        assert_eq!(plain.pane_id(), "tab:t1");
        let written = serde_json::to_value(&plain).unwrap();
        for field in ["front", "pane", "terminalTitle", "titlePinned", "conversation", "adopted", "history"] {
            assert!(written.get(field).is_none(), "{field} was written for a tab that follows nothing");
        }

        let mut followed = plain.clone();
        followed.provider_session_id = Some("first".into());
        followed.follow.history.push(followed.past());
        followed.follow = Follow { front: Front::ByHand, pane: Some("s1:a".into()), terminal_title: Some("Terminal 2".into()), title_pinned: true, conversation: Some("c2".into()), adopted: true, history: followed.follow.history };
        assert_eq!(followed.pane_id(), "s1:a");
        let written = serde_json::to_value(&followed).unwrap();
        assert_eq!((written["front"].as_str(), written["pane"].as_str(), written["conversation"].as_str()), (Some("by_hand"), Some("s1:a"), Some("c2")));
        assert_eq!(written["history"][0]["providerSessionId"], "first");
        // The first conversation has no id of its own: its events are the unmarked ones.
        assert!(written["history"][0].get("id").is_none());
        assert_eq!(serde_json::from_value::<TabEntry>(written).unwrap(), followed);
        followed.provider_session_id = Some("second".into());
        assert_eq!(followed.conversations().collect::<Vec<_>>(), [("claude", "second", true), ("claude", "first", false)]);

        // A front this build has never heard of is an ordinary agent tab, not a lost index.
        let newer: TabEntry = serde_json::from_value(serde_json::json!({ "id": "t1", "harness": "claude", "created": "x", "front": "hologram" })).unwrap();
        assert_eq!(newer.follow.front, Front::Agent);
    }

    fn a_quick_chat_is_stored_with_its_kind_and_an_ordinary_session_is_written_as_before() {
        let _home = crate::store::temp_home();
        let mut quick = entry("quick");
        quick.kind = SessionKind::Quick;
        quick.project_path = "/home/.raccoon/quick/quick".into();
        quick.cwd = quick.project_path.clone();
        save(&[entry("ordinary"), quick.clone()]).unwrap();

        let stored: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(file_path().unwrap()).unwrap()).unwrap();
        // An ordinary entry gains no field, so nothing changes for it on disk.
        assert!(stored["sessions"][0].get("kind").is_none());
        assert_eq!(stored["sessions"][1]["kind"], "quick");
        // The path an older build requires is still there, and is a real one.
        assert_eq!(stored["sessions"][1]["projectPath"], "/home/.raccoon/quick/quick");

        let loaded = load().unwrap();
        assert_eq!(loaded[0].kind, SessionKind::Project);
        assert_eq!(loaded[0].project(), Some("/p"));
        assert_eq!(loaded[1], quick);
        assert!(loaded[1].is_quick());
        assert_eq!(loaded[1].project(), None);
    }

    /// What a build from before quick chats does with the index: it has no
    /// `kind` field, requires `projectPath`, and keeps what it does not know.
    fn an_older_build_reads_a_quick_chat_as_a_session_and_keeps_its_kind() {
        #[derive(Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OldEntry {
            id: String,
            project_path: String,
            cwd: String,
            title: String,
            #[serde(flatten, default)]
            unknown: BTreeMap<String, serde_json::Value>,
        }
        #[derive(Serialize, Deserialize)]
        struct OldIndex {
            sessions: Vec<OldEntry>,
        }
        let _home = crate::store::temp_home();
        let mut quick = entry("quick");
        quick.kind = SessionKind::Quick;
        save(&[quick.clone()]).unwrap();

        let text = std::fs::read_to_string(file_path().unwrap()).unwrap();
        let old: OldIndex = serde_json::from_str(&text).expect("an older build must still parse the index");
        assert_eq!(old.sessions[0].project_path, "/p");
        assert_eq!(old.sessions[0].unknown["kind"], "quick");

        // It rewrites the index (a rename, say): the session is still a quick chat afterwards.
        std::fs::write(file_path().unwrap(), serde_json::to_string(&old).unwrap()).unwrap();
        assert_eq!(load().unwrap()[0].kind, SessionKind::Quick);
    }

    /// PRO-270: the field is additive in both directions.
    fn a_parent_is_stored_only_where_there_is_one_and_older_and_newer_indexes_both_load() {
        let _home = crate::store::temp_home();
        // An index written before the field existed loads with it empty.
        let before = r#"{"sessions":[{"id":"old","projectPath":"/p","cwd":"/p","title":"t","created":"x","modified":"y"}]}"#;
        std::fs::write(file_path().unwrap(), before).unwrap();
        assert_eq!(load().unwrap()[0].parent, None);

        // A session nothing started is written exactly as before; one that was started says by whom.
        let mut worker = entry("worker");
        worker.parent = Some(ParentRef { session_id: "lead".into(), tab_id: Some("lead-tab".into()) });
        let mut named = entry("named");
        named.parent = Some(ParentRef { session_id: "lead".into(), tab_id: None });
        save(&[entry("lead"), worker.clone(), named.clone()]).unwrap();
        let text = std::fs::read_to_string(file_path().unwrap()).unwrap();
        let written: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(written["sessions"][0].get("parent").is_none());
        assert_eq!(written["sessions"][1]["parent"], serde_json::json!({"sessionId": "lead", "tabId": "lead-tab"}));
        assert_eq!(written["sessions"][2]["parent"], serde_json::json!({"sessionId": "lead"}));
        let loaded = load().unwrap();
        assert_eq!((&loaded[1].parent, &loaded[2].parent), (&worker.parent, &named.parent));
        assert!(loaded[1].started_by("lead") && !loaded[1].started_by("worker") && !loaded[0].started_by("lead"));

        // The previous release knows nothing of the field: it still reads
        // every session, and what it writes back keeps the parent.
        #[derive(Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OldEntry {
            id: String,
            project_path: String,
            cwd: String,
            title: String,
            #[serde(flatten, default)]
            unknown: BTreeMap<String, serde_json::Value>,
        }
        #[derive(Serialize, Deserialize)]
        struct OldIndex {
            sessions: Vec<OldEntry>,
            #[serde(flatten, default)]
            unknown: BTreeMap<String, serde_json::Value>,
        }
        let mut old: OldIndex = serde_json::from_str(&text).expect("the previous release must still parse the index");
        assert_eq!(old.sessions.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(), ["lead", "worker", "named"]);
        old.sessions[1].title = "renamed by the previous release".into();
        std::fs::write(file_path().unwrap(), serde_json::to_string(&old).unwrap()).unwrap();
        let back = load().unwrap();
        assert_eq!(back.len(), 3);
        assert_eq!((back[1].title.as_str(), &back[1].parent, &back[2].parent), ("renamed by the previous release", &worker.parent, &named.parent));

        // Deleting the lead clears nothing: the record outlives it.
        update(|sessions| { sessions.retain(|session| session.id != "lead"); Ok(()) }).unwrap();
        assert!(load().unwrap().iter().all(|session| session.started_by("lead")));
    }

    fn a_parent_this_build_cannot_read_does_not_cost_the_whole_index() {
        let _home = crate::store::temp_home();
        let mut rows = Vec::new();
        for (id, value) in [("text", serde_json::json!("lead")), ("null", serde_json::Value::Null), ("number", serde_json::json!(7)), ("partial", serde_json::json!({"tabId": "t"})), ("known", serde_json::json!({"sessionId": "lead", "since": "a newer build's field"}))] {
            let mut row = serde_json::to_value(entry(id)).unwrap();
            row["parent"] = value;
            rows.push(row);
        }
        std::fs::write(file_path().unwrap(), serde_json::to_vec(&serde_json::json!({"sessions": rows})).unwrap()).unwrap();
        let loaded = load().unwrap();
        assert_eq!(loaded.len(), 5);
        assert!(loaded[..4].iter().all(|session| session.parent.is_none()));
        assert_eq!(loaded[4].parent, Some(ParentRef { session_id: "lead".into(), tab_id: None }));
    }

    fn a_kind_this_build_does_not_know_does_not_cost_the_whole_index() {
        let _home = crate::store::temp_home();
        let raw = r#"{"sessions":[{"id":"a","kind":"hologram","projectPath":"/p","cwd":"/p","title":"t","created":"x","modified":"y"},{"id":"b","kind":null,"projectPath":"/p","cwd":"/p","title":"t","created":"x","modified":"y"}]}"#;
        std::fs::write(file_path().unwrap(), raw).unwrap();
        let loaded = load().unwrap();
        assert_eq!(loaded.len(), 2);
        assert!(loaded.iter().all(|session| session.kind == SessionKind::Project));
    }

    fn a_quick_chat_whose_borrowed_workspace_is_removed_goes_back_to_no_branch() {
        let mut session = entry("quick");
        session.kind = SessionKind::Quick;
        session.project_path = "/home/.raccoon/quick/quick".into();
        session.cwd = "/p/.raccoon/worktrees/feature-one".into();
        session.branch = Some("raccoon/feature-one".into());
        mark_workspace_removed(&mut session, Some("main".into()));
        assert_eq!(session.cwd, "/home/.raccoon/quick/quick");
        assert_eq!(session.branch, None);
    }

    fn update_session_touches_modified() {
        let _home = crate::store::temp_home();
        save(&[entry("a")]).unwrap();
        update_session("a", |s| {
            s.title = "renamed".into();
            Ok(())
        })
        .unwrap();
        assert_eq!(get("a").unwrap().title, "renamed");
        assert!(get("zzz").is_err());
    }

    fn removed_workspace_transition_preserves_provenance_and_transcripts() {
        let mut session = entry("removed");
        session.cwd = "/p/.raccoon/worktrees/feature-one".into();
        session.worktree_name = Some("feature-one".into());
        session.branch = Some("raccoon/feature-one".into());
        session.base_ref = Some("base-sha".into());
        session.tabs.push(TabEntry { marked_unread: false, transport: Default::default(),
            id: "tab-one".into(),
            harness: "codex".into(),
            title: None,
            model: "gpt-5".into(),
            effort: None, requested_model: None, requested_effort: None, requested_permission_mode: None, request_privacy: Default::default(),
            permission_mode: DEFAULT_PERMISSION_MODE.into(),
            provider_session_id: Some("provider-session".into()),
            status: TabStatus::InProgress,
            created: "now".into(),
            modified: "now".into(),
            context_used: None,
            context_max: None,
            fork_from: None, continuation: None, parked: false, usage: None,
            follow: Follow::default(),
            unknown: BTreeMap::new(),
        });

        mark_workspace_removed(&mut session, Some("main".into()));

        assert_eq!(session.cwd, "/p");
        assert_eq!(session.branch.as_deref(), Some("main"));
        assert_eq!(session.worktree_name, None);
        assert!(session.worktree_removed);
        assert_eq!(session.tabs.len(), 1);
        assert_eq!(
            session.tabs[0].provider_session_id.as_deref(),
            Some("provider-session")
        );
        assert_eq!(session.tabs[0].status, TabStatus::Idle);
        assert_eq!(
            session.removed_workspace,
            Some(RemovedWorkspace {
                path: "/p/.raccoon/worktrees/feature-one".into(),
                name: "feature-one".into(),
                branch: Some("raccoon/feature-one".into()),
                ..Default::default()
            })
        );
        assert!(claimed_worktree_names(&[session]).is_empty());
    }

    fn removed_workspace_transition_names_sessions_opened_in_an_existing_checkout() {
        let mut session = entry("external");
        session.cwd = "/worktrees/existing-feature".into();
        session.branch = Some("feature/existing".into());

        mark_workspace_removed(&mut session, Some("main".into()));

        assert_eq!(
            session.removed_workspace,
            Some(RemovedWorkspace {
                path: "/worktrees/existing-feature".into(),
                name: "existing-feature".into(),
                branch: Some("feature/existing".into()),
                ..Default::default()
            })
        );
    }
    fn unread_reminders_round_trip_per_tab_without_changing_activity_or_live_status() {
        let _home = crate::store::temp_home();
        let mut session = entry("s");
        session.modified = "2026-10-01T00:00:00Z".into();
        let mut working = tab("working");
        working.status = TabStatus::InProgress;
        let mut done = tab("done");
        done.status = TabStatus::Completed;
        session.tabs = vec![working, done];
        save(&[session.clone()]).unwrap();
        assert!(!get("s").unwrap().tabs[0].marked_unread, "old entries default to read");
        set_tab_unread("s", "working", true).unwrap();
        let stored: IndexFile = serde_json::from_str(&std::fs::read_to_string(file_path().unwrap()).unwrap()).unwrap();
        let saved = &stored.sessions[0];
        assert!(saved.tabs[0].marked_unread);
        assert!(!saved.tabs[1].marked_unread);
        assert_eq!(saved.tabs[0].status, TabStatus::InProgress);
        assert_eq!(saved.modified, session.modified);
        assert_eq!(saved.tabs[0].modified, session.tabs[0].modified);
        set_tab_unread("s", "working", false).unwrap();
        set_tab_unread("s", "done", false).unwrap();
        let saved = get("s").unwrap();
        assert!(!saved.tabs[0].marked_unread);
        assert_eq!(saved.tabs[0].status, TabStatus::InProgress);
        assert_eq!(saved.tabs[1].status, TabStatus::Idle);
        assert!(set_tab_unread("s", "missing", true).is_err());
        assert!(!get("s").unwrap().tabs.iter().any(|tab| tab.marked_unread));
    }


    #[test]
    fn unread_batch_persists_once_and_skips_unchanged_rows() {
        let _home = crate::store::temp_home();
        let mut first = entry("first");
        let mut done = tab("done");
        done.status = TabStatus::Completed;
        let mut working = tab("working");
        working.status = TabStatus::InProgress;
        working.marked_unread = true;
        first.tabs = vec![done, working];
        let mut second = entry("second");
        let mut waiting = tab("waiting");
        waiting.status = TabStatus::Waiting;
        waiting.marked_unread = true;
        second.tabs = vec![waiting];
        let mut unchanged = entry("unchanged");
        unchanged.tabs = vec![tab("read")];
        save(&[first.clone(), second.clone(), unchanged.clone()]).unwrap();
        let target = |session: &str, tab: &str| UnreadTab { session_id: session.into(), tab_id: tab.into() };
        let targets = vec![target("second", "waiting"), target("first", "done"), target("first", "working"), target("first", "done"), target("unchanged", "read")];
        let reads = TEST_READS.with(|count| count.get());
        let writes = TEST_WRITES.with(|count| count.get());
        let changed = set_tabs_unread(&targets, false).unwrap();
        assert_eq!(TEST_READS.with(|count| count.get()), reads + 1);
        assert_eq!(TEST_WRITES.with(|count| count.get()), writes + 1);
        assert_eq!(changed.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), vec!["first", "second"]);
        let stored: IndexFile = serde_json::from_str(&std::fs::read_to_string(file_path().unwrap()).unwrap()).unwrap();
        assert_eq!(stored.sessions[0].tabs[0].status, TabStatus::Idle);
        assert_eq!(stored.sessions[0].tabs[1].status, TabStatus::InProgress);
        assert_eq!(stored.sessions[1].tabs[0].status, TabStatus::Waiting);
        for (saved, original) in stored.sessions.iter().zip([&first, &second, &unchanged]) {
            assert_eq!(saved.modified, original.modified);
            for (saved, original) in saved.tabs.iter().zip(&original.tabs) {
                assert_eq!(saved.modified, original.modified);
                assert!(!saved.marked_unread);
            }
        }
        assert_eq!(serde_json::to_value(&stored.sessions[2]).unwrap(), serde_json::to_value(&unchanged).unwrap());
        assert!(set_tabs_unread(&targets, false).unwrap().is_empty());
        assert!(set_tabs_unread(&[], true).unwrap().is_empty());
        assert_eq!(TEST_WRITES.with(|count| count.get()), writes + 1);
        // A bad target must not persist earlier changes from the same batch.
        assert!(set_tabs_unread(&[target("first", "working"), target("second", "missing")], true).is_err());
        assert!(set_tabs_unread(&[target("first", "working"), target("missing", "tab")], true).is_err());
        assert_eq!(TEST_WRITES.with(|count| count.get()), writes + 1);
        assert!(!get("first").unwrap().tabs[1].marked_unread);
        set_tab_unread("first", "working", true).unwrap();
        assert!(get("first").unwrap().tabs[1].marked_unread);
        assert_eq!(TEST_WRITES.with(|count| count.get()), writes + 2);
    }

    /// A session made while another thread reads the index is there for everybody afterwards.
    #[test]
    fn a_read_that_a_write_overtakes_does_not_hide_what_was_written() {
        let _home = crate::store::temp_home();
        let entry = |id: &str| -> SessionEntry {
            serde_json::from_value(serde_json::json!({ "id": id, "projectPath": "/p", "cwd": "/p", "title": "t", "created": "x", "modified": "y", "tabs": [] })).unwrap()
        };
        let read_while = |writes: Vec<SessionEntry>| {
            *INDEX_CACHE.lock().unwrap() = None;
            TEST_AFTER_READ.with(|hook| *hook.borrow_mut() = Some(Box::new(move || save(&writes).unwrap())));
            load().unwrap()
        };
        // The very first one, before there is a file, and one more.
        assert!(read_while(vec![entry("a")]).is_empty());
        assert_eq!(get("a").unwrap().id, "a");
        assert_eq!(read_while(vec![entry("a"), entry("b")]).len(), 1);
        assert_eq!(get("b").unwrap().id, "b");
    }

    #[test]
    fn store_index_batch_1() {
        manual_status_defaults_and_survives_index_updates();
        an_unknown_manual_status_does_not_cost_the_index_or_block_writes();
        sidebar_order_survives_updates_and_new_sessions_lead_even_while_off();
        sidebar_seeds_project_order_from_sessions_outside_personal_sections();
        sidebar_order_and_section_memberships_survive_each_others_writes();
        sidebar_order_remains_readable_when_the_project_catalog_is_unavailable();
        sidebar_project_reorder_keeps_other_groups_and_index_fields();
        sidebar_starts_in_display_order_and_reconciles_projects_before_filtered_drops();
    }

    #[test]
    fn store_index_batch_2() {
        a_tab_layout_is_saved_and_puts_each_sessions_tabs_in_the_same_order();
        writing_sessions_keeps_the_layouts_and_an_untouched_index_gains_no_field();
        a_layout_field_a_newer_build_wrote_survives();
        shell_tabs_are_forgotten_when_the_app_starts();
        a_shell_that_became_a_tab_keeps_its_place_pin_mute_and_title();
        a_reopened_tab_does_not_come_back_to_the_pane_it_lived_in();
        a_closed_tab_is_kept_and_comes_back_as_it_was();
        a_session_keeps_its_last_closed_tabs_and_they_go_with_it();
    }

    #[test]
    fn store_index_batch_3() {
        unknown_fields_survive_a_round_trip();
        transport_is_opt_in_and_survives_persistence_without_migrating_legacy_tabs();
        tabs_without_a_permission_mode_use_the_product_default();
        the_first_run_mode_is_ask_every_time_on_both_sides();
        a_tab_that_only_ever_ran_its_own_agent_is_written_as_before_and_what_it_follows_round_trips();
        a_quick_chat_is_stored_with_its_kind_and_an_ordinary_session_is_written_as_before();
        an_older_build_reads_a_quick_chat_as_a_session_and_keeps_its_kind();
        a_parent_is_stored_only_where_there_is_one_and_older_and_newer_indexes_both_load();
    }

    #[test]
    fn store_index_batch_4() {
        a_parent_this_build_cannot_read_does_not_cost_the_whole_index();
        a_kind_this_build_does_not_know_does_not_cost_the_whole_index();
        a_quick_chat_whose_borrowed_workspace_is_removed_goes_back_to_no_branch();
        update_session_touches_modified();
        removed_workspace_transition_preserves_provenance_and_transcripts();
        removed_workspace_transition_names_sessions_opened_in_an_existing_checkout();
        unread_reminders_round_trip_per_tab_without_changing_activity_or_live_status();
    }

    #[test]
    fn corrupt_index_on_load_is_quarantined_and_returns_empty_without_data_loss() {
        let _home = crate::store::temp_home();
        let cases: &[(&str, &[u8])] = &[
            ("zero", b""),
            ("nul", &[0u8; 24]),
            ("truncated", b"{\"sessions\":[{\"id\":\"a\""),
            ("malformed", b"{corrupt"),
        ];
        for (label, payload) in cases {
            let p = file_path().unwrap();
            std::fs::write(&p, payload).unwrap();
            let loaded = load().unwrap();
            assert!(loaded.is_empty(), "{label}: load() should fall back to empty");
            assert!(!p.exists(), "{label}: corrupt index.json should be quarantined");
            let backups: Vec<_> = std::fs::read_dir(p.parent().unwrap())
                .unwrap()
                .flatten()
                .map(|e| e.path())
                .filter(|entry| {
                    entry
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("index.json.corrupt.") && n.ends_with(".bak"))
                })
                .collect();
            assert!(!backups.is_empty(), "{label}: backup must exist");
            assert!(
                backups.iter().any(|b| std::fs::read(b).unwrap() == *payload),
                "{label}: backup must preserve exact corrupt bytes"
            );
        }
    }

    #[test]
    fn session_cwds_matches_load_cwds_across_empty_updates_and_removals() {
        let _home = crate::store::temp_home();
        assert!(session_cwds().unwrap().is_empty());
        assert_eq!(session_cwds().unwrap(), load().unwrap().into_iter().map(|s| s.cwd).collect::<Vec<_>>());

        let mut a = entry("a");
        a.cwd = "/workspace/alpha".into();
        let mut b = entry("b");
        b.cwd = "/workspace/beta".into();
        let mut c = entry("c");
        c.cwd = "/workspace/alpha".into();
        save(&[a, b, c]).unwrap();

        let expected: Vec<String> = load().unwrap().into_iter().map(|s| s.cwd).collect();
        assert_eq!(session_cwds().unwrap(), expected);
        assert_eq!(expected, vec!["/workspace/alpha", "/workspace/beta", "/workspace/alpha"]);

        update(|sessions| {
            sessions.retain(|s| s.id != "b");
            Ok(())
        })
        .unwrap();
        let expected_after: Vec<String> = load().unwrap().into_iter().map(|s| s.cwd).collect();
        assert_eq!(session_cwds().unwrap(), expected_after);
        assert_eq!(expected_after, vec!["/workspace/alpha", "/workspace/alpha"]);

        // External deletion of index.json immediately clears session_cwds().
        std::fs::remove_file(file_path().unwrap()).unwrap();
        assert!(session_cwds().unwrap().is_empty());
        assert!(load().unwrap().is_empty());
    }

    #[test]
    fn with_cached_sessions_tracks_stamp_revision_and_matches_load() {
        let _home = crate::store::temp_home();
        let (initial_ids, initial_stamp) = with_cached_sessions(|_, stamp, _, sessions| {
            Ok((sessions.iter().map(|s| (s.id.clone(), s.cwd.clone())).collect::<Vec<_>>(), stamp))
        })
        .unwrap();
        assert!(initial_ids.is_empty());
        assert!(initial_stamp.is_none());

        let mut a = entry("a");
        a.cwd = "/workspace/alpha".into();
        let mut b = entry("b");
        b.cwd = "/workspace/beta".into();
        save(&[a, b]).unwrap();

        let (pairs, stamp1, rev1) = with_cached_sessions(|_, stamp, rev, sessions| {
            Ok((
                sessions.iter().map(|s| (s.id.clone(), s.cwd.clone())).collect::<Vec<_>>(),
                stamp,
                rev,
            ))
        })
        .unwrap();
        assert!(stamp1.is_some());
        assert_eq!(
            pairs,
            vec![("a".into(), "/workspace/alpha".into()), ("b".into(), "/workspace/beta".into())]
        );

        update(|sessions| {
            sessions.retain(|s| s.id != "b");
            Ok(())
        })
        .unwrap();
        let (pairs2, stamp2, rev2) = with_cached_sessions(|_, stamp, rev, sessions| {
            Ok((
                sessions.iter().map(|s| (s.id.clone(), s.cwd.clone())).collect::<Vec<_>>(),
                stamp,
                rev,
            ))
        })
        .unwrap();
        assert!(stamp2.is_some());
        assert!(rev2 > rev1);
        assert_eq!(pairs2, vec![("a".into(), "/workspace/alpha".into())]);

        // External deletion clears entries and drops stamp to None immediately.
        std::fs::remove_file(file_path().unwrap()).unwrap();
        let (pairs3, stamp3) = with_cached_sessions(|_, stamp, _, sessions| {
            Ok((sessions.iter().map(|s| s.id.clone()).collect::<Vec<_>>(), stamp))
        })
        .unwrap();
        assert!(pairs3.is_empty());
        assert!(stamp3.is_none());
    }

    #[test]
    fn update_file_reuses_index_cache_and_reloads_on_external_write() {
        let _home = crate::store::temp_home();
        let mut s = entry("s1");
        s.tabs = vec![tab("t1")];
        save(&[s]).unwrap();

        // Prime LOG_PATH_CACHE so we also verify pure status updates keep it warm.
        let root = crate::store::root().unwrap();
        assert_eq!(crate::store::log_path_in(&root, "s1", "t1").unwrap(), root.join("sessions/s1/t1.jsonl"));

        TEST_DISK_READS.with(|c| c.set(0));
        crate::store::TEST_LOG_PATH_PARSES.with(|c| c.set(0));
        update_tab("s1", "t1", |t| {
            t.status = TabStatus::InProgress;
            Ok(())
        })
        .unwrap();
        update_session("s1", |s| {
            s.title = "updated-title".into();
            Ok(())
        })
        .unwrap();
        update(|sessions| {
            sessions[0].pinned = true;
            Ok(())
        })
        .unwrap();
        assert_eq!(TEST_DISK_READS.with(|c| c.get()), 0, "locked updates must reuse warm INDEX_CACHE");
        assert_eq!(crate::store::log_path_in(&root, "s1", "t1").unwrap(), root.join("sessions/s1/t1.jsonl"));
        assert_eq!(
            crate::store::TEST_LOG_PATH_PARSES.with(|c| c.get()),
            0,
            "index updates must keep LOG_PATH_CACHE warm without disk re-parses"
        );

        // Changing `resetLogId` via `update_tab` updates `LOG_PATH_CACHE` in memory without re-parsing.
        let reset_id = "33333333-3333-4333-8333-333333333333";
        update_tab("s1", "t1", |t| {
            t.unknown.insert("resetLogId".into(), serde_json::json!(reset_id));
            Ok(())
        })
        .unwrap();
        assert_eq!(
            crate::store::log_path_in(&root, "s1", "t1").unwrap(),
            root.join(format!("sessions/s1/t1.reset-{reset_id}.jsonl"))
        );
        assert_eq!(crate::store::TEST_LOG_PATH_PARSES.with(|c| c.get()), 0);

        // Simulate another process modifying `index.json` externally via atomic write.
        let path = file_path().unwrap();
        let mut raw: serde_json::Value = crate::store::read_json(&path).unwrap().unwrap();
        raw["sessions"][0]["title"] = serde_json::json!("external-title");
        raw["sessions"].as_array_mut().unwrap().push(serde_json::to_value(entry("external")).unwrap());
        crate::store::write_json(&path, &raw).unwrap();

        TEST_DISK_READS.with(|c| c.set(0));
        update_tab("s1", "t1", |t| {
            t.status = TabStatus::Completed;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            TEST_DISK_READS.with(|c| c.get()),
            1,
            "external file modification must invalidate INDEX_CACHE immediately under index.lock"
        );
        let sessions = load().unwrap();
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].title, "external-title");
        assert_eq!(sessions[0].tabs[0].status, TabStatus::Completed);
        assert_eq!(sessions[1].id, "external");
    }

    #[test]
    fn update_tab_skips_workspace_ports_relocate_while_cwd_rename_relocates() {
        let _home = crate::store::temp_home();
        let mut a = entry("a");
        a.cwd = "/repo/a".into();
        a.tabs = vec![tab("t1")];
        save(&[a]).unwrap();
        let ports_a = workspace_ports::environment("/repo/a").unwrap();
        assert_eq!(ports_a.len(), 2);

        workspace_ports::TEST_RELOCATE_CALLS.with(|c| c.set(0));
        update_tab("a", "t1", |t| {
            t.status = TabStatus::InProgress;
            Ok(())
        })
        .unwrap();
        update_session("a", |s| {
            s.title = "metadata-only".into();
            Ok(())
        })
        .unwrap();
        assert_eq!(
            workspace_ports::TEST_RELOCATE_CALLS.with(|c| c.get()),
            0,
            "tab and metadata-only updates must not run workspace_ports::relocate"
        );

        update_session("a", |s| {
            s.cwd = "/repo/a-moved".into();
            Ok(())
        })
        .unwrap();
        assert_eq!(workspace_ports::TEST_RELOCATE_CALLS.with(|c| c.get()), 1);
        assert_eq!(workspace_ports::environment("/repo/a-moved").unwrap(), ports_a);
        assert!(workspace_ports::environment("/repo/a").unwrap().is_empty());
    }

    #[test]
    fn closed_tabs_retain_removes_orphaned_entries_preserving_live_order() {
        let _home = crate::store::temp_home();
        let sessions: Vec<_> = (0..100).map(|i| entry(&format!("s{i:03}"))).collect();
        let closed: Vec<_> = (0..500)
            .map(|c| ClosedTab {
                session_id: format!("s{:03}", c % 100),
                tab: tab(&format!("c{c:03}")),
                closed_at: now(),
            })
            .collect();
        update_file(|file| {
            file.sessions = sessions;
            file.closed_tabs = closed;
            Ok(())
        })
        .unwrap();
        assert_eq!(tab_state().unwrap().closed.len(), 500);

        // Remove all odd-numbered sessions; only even-numbered closed tabs must survive in original order.
        update(|sessions| {
            sessions.retain(|s| s.id[1..].parse::<usize>().unwrap() % 2 == 0);
            Ok(())
        })
        .unwrap();
        let kept = tab_state().unwrap().closed;
        assert_eq!(kept.len(), 250);
        let expected_ids: Vec<String> = (0..500).filter(|c| (c % 100) % 2 == 0).map(|c| format!("c{c:03}")).collect();
        let actual_ids: Vec<String> = kept.into_iter().map(|c| c.tab.id).collect();
        assert_eq!(actual_ids, expected_ids);
    }

    #[test]
    fn incremental_serialized_index_matches_full_serde_json_byte_for_byte() {
        let _home = crate::store::temp_home();
        let mut a = entry("a");
        a.cwd = "/repo/a".into();
        a.tabs = vec![tab("t1")];
        let mut b = entry("b");
        b.cwd = "/repo/b".into();
        b.tabs = vec![tab("t2")];
        save(&[a, b]).unwrap();
        let _ = workspace_ports::environment("/repo/a").unwrap();
        set_tab_layout("/repo/a", layout(&["agent:t1"])).unwrap();
        set_sidebar_order(SidebarOrderPatch { custom: Some(true), ..Default::default() }).unwrap();
        update_file(|file| {
            file.unknown.insert("futureKey".into(), serde_json::json!({"nested": [1, 2, 3]}));
            Ok(())
        })
        .unwrap();

        // Exercise single-session update, tail-only update, and sessions+tail update.
        update_tab("a", "t1", |t| {
            t.status = TabStatus::InProgress;
            Ok(())
        })
        .unwrap();
        let on_disk = std::fs::read(file_path().unwrap()).unwrap();
        let parsed: IndexFile = serde_json::from_slice(&on_disk).unwrap();
        assert_eq!(on_disk, serde_json::to_vec(&parsed).unwrap());

        update_session("a", |s| {
            s.cwd = "/repo/a-renamed".into();
            Ok(())
        })
        .unwrap();
        let on_disk = std::fs::read(file_path().unwrap()).unwrap();
        let parsed: IndexFile = serde_json::from_slice(&on_disk).unwrap();
        assert_eq!(on_disk, serde_json::to_vec(&parsed).unwrap());

        close_tab("b", "t2", true).unwrap();
        let on_disk = std::fs::read(file_path().unwrap()).unwrap();
        let parsed: IndexFile = serde_json::from_slice(&on_disk).unwrap();
        assert_eq!(on_disk, serde_json::to_vec(&parsed).unwrap());
    }

    #[test]
    fn concurrent_update_tab_and_workspace_ports_stay_consistent() {
        let _home = crate::store::temp_home();
        let sessions: Vec<_> = (0..32)
            .map(|i| {
                let mut s = entry(&format!("s{i:02}"));
                s.cwd = format!("/repo/ws-{}", i % 4);
                s.tabs = vec![tab(&format!("t{i:02}"))];
                s
            })
            .collect();
        save(&sessions).unwrap();
        let expected = workspace_ports::environment("/repo/ws-0").unwrap();
        assert_eq!(expected.len(), 2);

        std::thread::scope(|scope| {
            for worker in 0..4 {
                let expected = expected.clone();
                scope.spawn(move || {
                    if worker < 2 {
                        let sid = format!("s{worker:02}");
                        let tid = format!("t{worker:02}");
                        for step in 0..10 {
                            update_tab(&sid, &tid, |t| {
                                t.status = if step % 2 == 0 { TabStatus::InProgress } else { TabStatus::Idle };
                                t.title = Some(format!("w{worker}-{step}"));
                                Ok(())
                            })
                            .unwrap();
                        }
                    } else {
                        for _ in 0..25 {
                            assert_eq!(workspace_ports::environment("/repo/ws-0").unwrap(), expected);
                            assert_eq!(workspace_ports::ports("/repo/ws-0").unwrap().len(), 10);
                        }
                    }
                });
            }
        });

        assert_eq!(get("s00").unwrap().tabs[0].title.as_deref(), Some("w0-9"));
        assert_eq!(get("s01").unwrap().tabs[0].title.as_deref(), Some("w1-9"));
        assert_eq!(workspace_ports::environment("/repo/ws-0").unwrap(), expected);
    }
}
