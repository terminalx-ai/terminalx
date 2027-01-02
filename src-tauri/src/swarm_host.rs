//! Live Swarm Host Runtime: Worker Tab Spawning, Turn-Completion Auto-Park & Event-Driven Wake Pump (PRO-623).
//!
//! Bridges the pure-Rust [`SwarmManager`](crate::swarm_board::SwarmManager) board/state machine
//! with [`SessionManager`](crate::session::SessionManager) (or a mock [`SwarmSessionDriver`] in tests):
//! - Auto-registers a calling tab as `@coordinator` using its active harness and model (never hardcoding models).
//! - Spawns real live child worker tabs in the coordinator's session, binding `(session_id, tab_id)` and
//!   dispatching the initial assignment brief.
//! - Enforces configurable member cap (`orchestrator.swarm_max_members`, default 6, range 2..=16).
//! - Reacts to turn completion (`on_turn_completed`) to auto-park idle `Working` members (or halt members
//!   that ended without reading a delivered wake) and pumps coalesced wakes to idle parked members.
//! - Cancels active turns on worker kill and cleans up isolated worktrees.
//! - Compatible with both Desktop (`desktop` feature) and headless `terminalx-serve` (`--no-default-features`).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, RwLock, Weak};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};

use crate::session_recovery::cut_off::Cause;
use crate::session_recovery::{AutoResumeEntry, AutoResumeStatus};
use crate::store::index::AgentTransport;
use crate::swarm_board::{
    normalize_handle, normalize_swarm_agent, normalize_swarm_effort, parse_machine_target_token,
    parse_machine_target_value, HeldWakeReason, KilledWorker, MemberBoardRead, PostMessageOptions,
    PublishedSwarmOverview, SwarmBoardMessage, SwarmHostStats, SwarmMachineKind,
    SwarmMachineTarget, SwarmManager, SwarmMember, SwarmMemberState, SwarmOverviewInput, SwarmPlan,
    SwarmPlanTask, SwarmMeta, SwarmSnapshot, SwarmSummary, SwarmThread, SwarmTurnOutcome, SwarmWakeMode,
    SwarmWorkspaceMode, WorkerWorkspaceRequest, SWARM_BOARD_EVENT,
};

/// How long a killed worker's agent is given to exit before its worktree is kept instead.
const WORKER_EXIT_WAIT: Duration = Duration::from_secs(10);
/// How long after a worker was killed its agent is still stopped on a device that was away. A
/// stop ends whatever runs in the chat, and by then that may be a person's own turn.
const STOP_LATE_WITHIN_HOURS: i64 = 1;
/// How long after a failed wake it is tried again; after the last one it is only told.
const WAKE_RETRY_AFTER: [Duration; 3] = [Duration::from_secs(10), Duration::from_secs(30), Duration::from_secs(120)];
/// After a start, how long agents that outlived it are given to be known as running again.
const SETTLE_AFTER: Duration = Duration::from_secs(20);
/// How long a cloud workspace's runtime waits to be told its members before it judges whose turns were cut off.
pub(crate) const MEMBERS_KNOWN_WITHIN: Duration = Duration::from_secs(300);
/// How much longer it waits to hear which turns go on by themselves: for the members, then a minute
/// in which transcripts are read.
const TAKEN_UP_WITHIN: Duration = Duration::from_secs(MEMBERS_KNOWN_WITHIN.as_secs() + 60);
/// A message that ends a cut-off turn's timer starts a turn itself. Has none begun by then, it went nowhere.
const MESSAGE_STARTS_WITHIN: Duration = Duration::from_secs(60);
/// How long an agent that is being stopped may count as busy for it.
const STOPS_WITHIN: Duration = Duration::from_secs(15);
/// A turn cut off longer ago than this is put right without a word: its swarm may be long over.
const CUT_OFF_WITHIN_HOURS: i64 = 12;
/// The tries to wake one member that failed, one after another.
#[derive(Default)]
struct FailedWakes {
    /// Only the first and the timed ones: every post and turn end tries too, and a few of those at
    /// once must not use up the tries that are spaced out.
    counted: usize,
    /// The next timed try, while one is to come.
    next: Option<uuid::Uuid>,
}

/// Who writes on the board what no member did.
const HOST_HANDLE: &str = "terminalx";

/// Whether `member` was killed too long ago to be stopped now. Its last activity is the kill:
/// nothing a device says of a killed worker is taken for its own. Unknown or in the future is no
/// "long ago": it is stopped then.
fn killed_long_ago(member: &SwarmMember, now: chrono::DateTime<chrono::Utc>) -> bool {
    let killed = member.last_active_at.as_deref().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
    killed.is_some_and(|at| now.signed_duration_since(at) > chrono::Duration::hours(STOP_LATE_WITHIN_HOURS))
}

/// Whether `member` was last at work less than `hours` ago. Unknown is no.
fn active_within(member: &SwarmMember, now: chrono::DateTime<chrono::Utc>, hours: i64) -> bool {
    let active = member.last_active_at.as_deref().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
    active.is_some_and(|at| now.signed_duration_since(at) < chrono::Duration::hours(hours))
}

/// Deep-link URL identifying a live swarm board inside TerminalX.
pub fn swarm_url(swarm_id: &str) -> String {
    format!("terminalx://swarm/{swarm_id}")
}

/// Format the initial prompt dispatched to a newly spawned swarm worker tab.
pub fn worker_dispatch_prompt(name: &str, brief: &str, isolated_worktree: Option<&str>) -> String {
    worker_dispatch_prompt_with_workspace(name, brief, isolated_worktree, true)
}

/// Format the initial worker prompt, distinguishing an isolated branch worktree
/// from a shared target workspace directory that differs from the coordinator tab's cwd (S4).
pub fn worker_dispatch_prompt_with_workspace(
    name: &str,
    brief: &str,
    workspace_dir: Option<&str>,
    is_isolated_branch: bool,
) -> String {
    let base = format!(
        "You are swarm member {name}. Coordinator is @coordinator. Work only in your assigned paths.\n{}",
        brief.trim()
    );
    match workspace_dir.map(str::trim).filter(|p| !p.is_empty()) {
        Some(path) if is_isolated_branch => format!("{base}\nIsolated worktree directory: {path}"),
        Some(path) => format!("{base}\nTarget workspace directory: {path}"),
        None => base,
    }
}

/// What a worker on this computer is told after its brief. Nothing it only writes in its chat is
/// seen by the coordinator; a worker elsewhere is told its own way, since its answers are relayed.
const REPORT_ON_THE_BOARD: &str = "@coordinator sees only what you post on the board, not this chat. When you are finished, call post_message with a short report that begins with [done] @coordinator. If you are stuck, post what you need, beginning with [blocked] @coordinator. If you tried and could not do it, say what you tried and what stands now, beginning with [failed] @coordinator. Then call swarm_wait and end your turn.";

/// The same in short, with each message that wakes it.
const REPORT_AGAIN: &str = "When you stop, post your report on the board: begin it with [done] @coordinator, with [blocked] @coordinator if you are stuck, or with [failed] @coordinator if you could not do it.";

/// Posted for a worker on this computer that did not get to the end of its turn.
const STOPPED_AND_OFF: &str = "@coordinator My turn was stopped before it finished, and I was taken off the team.";
const STOPPED: &str = "@coordinator My turn was stopped before it finished. Send me a message if I should go on.";
const CUT_OFF: &str = "@coordinator My turn was cut off before it finished: TerminalX was started again. Send me a message and I go on.";
const LOST_CONNECTION: &str = "@coordinator My turn was cut off before it finished: the connection was lost. Send me a message and I go on.";

const LIMIT_NOT_OVER: &str = "@coordinator I reached my usage limit and do not go on by myself any more. Send me a message if I should go on.";

/// Posted for a worker on this computer whose agent is signed out.
const SIGNED_OUT: &str = "@coordinator I am signed out and cannot go on. Once somebody has signed in again, I go on by myself. Give my work to somebody else if it cannot wait.";
/// Sent to an agent once its sign-in works again.
const SIGNED_IN_AGAIN: &str = "You were signed out, and are signed in again. Go on where you stopped.";
/// How often a sign-in made outside a chat is looked for, while somebody waits for it.
const LOOK_FOR_SIGN_INS: Duration = Duration::from_secs(60);

/// Whether a timer that ended for this reason may be followed by a turn at once: a person wrote, or the chat moves to
/// another account, where it goes on by itself once its agent has started again.
fn turn_may_follow(reason: Option<&str>) -> bool {
    matches!(reason, Some("manual_resume" | "superseded" | "account_switched"))
}

/// Posted for a worker on this computer that reached its plan's limit and goes on at `until`.
fn limit_line(until: i64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(until).unwrap_or_default().with_timezone(&chrono::Local);
    let today = at.date_naive() == chrono::Local::now().date_naive();
    format!("@coordinator I reached my usage limit. I go on at {}. Give my work to somebody else if it cannot wait.", at.format(if today { "%H:%M" } else { "%a %H:%M" }))
}

/// Posted for a worker on this computer whose turn ended before it had put anything on the board.
const ENDED_WITHOUT_A_REPORT: &str = "@coordinator My turn ended and I have posted no report. What I did stands only in my chat. Send me a message if you need one.";

/// Why nothing can be done with a worker on another machine: only the app's window reaches those.
fn no_way_to_machines(what: &str, name: &str) -> String {
    format!("cannot {what} '@{name}': this TerminalX has no connection to other machines")
}

/// The swarm member cap: `requested`, else the project/global setting, within its range.
fn configured_max_members(project_path: Option<&str>, requested: Option<u32>) -> u32 {
    requested
        .unwrap_or_else(|| {
            crate::store::settings::load()
                .orchestrator
                .resolved_swarm_for_project(project_path)
                .max_members
        })
        .clamp(
            crate::store::settings::MIN_SWARM_MAX_MEMBERS,
            crate::store::settings::MAX_SWARM_MAX_MEMBERS,
        )
}

/// Format the wake prompt dispatched to a parked swarm member when new relevant messages arrive.
pub fn wake_prompt(through: u64) -> String {
    format!(
        "Swarm wake through sequence {through}. Read the board, respond to relevant messages, and continue your assigned work."
    )
}

/// [`wake_prompt`] for `member` on this computer. A worker hears again how it reports: it was told once, with its first
/// brief, and an agent that condenses a long conversation can lose that.
fn local_wake_prompt(member: &str, through: u64) -> String {
    let wake = wake_prompt(through);
    if member == "coordinator" { wake } else { format!("{wake} {REPORT_AGAIN}") }
}

/// Said where a team is led from a cloud VM or a server: only an app knows other machines.
const NO_APP_HERE: &str = "This team runs on a machine without the app, so its agents work there only.";

/// Whether an app can answer for this runtime: one started it, or is connected to it now. One that
/// is started and has its window closed counts too, and is waited for.
fn app_can_answer() -> bool {
    std::env::var("TERMINALX_LOCAL_DESKTOP").as_deref() == Ok("1") || crate::local_runtime::stream::desktop_attached()
}

/// Ask the app's window about other machines. Without an app nobody would answer, so that is said
/// at once and not after the whole wait.
fn ask_the_app(
    sink: &dyn crate::sink::EventSink,
    app: bool,
    action: &str,
    params: serde_json::Value,
    timeout: Duration,
) -> std::result::Result<serde_json::Value, crate::control::ControlError> {
    if !app {
        return Err(crate::control::ControlError::new("no_app", NO_APP_HERE, None::<String>));
    }
    crate::cloud_control::call_event(sink, "fleet_control_request", action, params, timeout)
}

/// Whether a call to a device starts a session there.
fn creates_session(method: &str) -> bool {
    method == "session.create" || method.ends_with(".sessions.create")
}

/// Why a call to a device failed. A create that was not answered in time can still have started
/// the worker, which no swarm then owns: only the person can find it.
fn remote_call_error(method: &str, error: &crate::control::ControlError) -> anyhow::Error {
    if creates_session(method) && error.code == "window_unavailable" {
        return anyhow!(
            "{} The device may have started the worker all the same: look for its chat there, and close it before you add the worker again.",
            error.message
        );
    }
    anyhow!("{}", error.message)
}

/// The longest wake sent to a worker on another device, in bytes. A device refuses a longer message
/// as a whole, and those with an older version keep this limit whatever this one would take.
const REMOTE_WAKE_BYTES: usize = 48 * 1024;
const _: () = assert!(REMOTE_WAKE_BYTES <= crate::cloud_agents::mailbox::MAX_TEXT);

/// `text`, cut to `max` bytes together with a note of how many characters were left out.
fn clipped_for_remote(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.len() <= max {
        return text.to_owned();
    }
    let note = |left: usize| format!("\n[{left} more characters were left out. Ask @coordinator for the rest.]");
    let room = max.saturating_sub(note(text.chars().count()).len());
    let (kept, left) = text.split_at(text.floor_char_boundary(room));
    format!("{kept}{}", note(left.chars().count()))
}

/// The prompt that brings `member`, on another device, its unread `messages` up to `through`, and
/// the place on the board it really reaches. It holds as many whole messages as fit; the rest stays
/// unread and comes with the next wake. Only a message that is too long by itself is cut.
///
/// The same messages always give the same words: a device knows by them what it was sent before.
fn remote_wake_prompt(member: &str, messages: &[SwarmBoardMessage], through: u64) -> (String, u64) {
    // Its own reports are on the board too; it wrote those. What the host says is for the coordinator.
    let for_it: Vec<_> = messages.iter().filter(|msg| msg.sender != member && msg.sender != HOST_HANDLE).collect();
    let prompt = |through: u64, lines: &[String], later: usize| {
        let mut all = vec![format!("Swarm wake through sequence {through} ({} new board message(s) for @{member}):", lines.len())];
        all.extend_from_slice(lines);
        if later > 0 {
            all.push(format!("{later} more message(s) for you did not fit in here and come after this turn."));
        }
        all.push("Continue your assigned work and begin your report with [done], with [blocked] if you are stuck, or with [failed] if you could not do it.".to_string());
        all.join("\n")
    };
    let start = |msg: &SwarmBoardMessage| format!("#{} @{}: ", msg.seq, msg.sender);
    let mut lines: Vec<String> = for_it.iter().map(|msg| format!("{}{}", start(msg), msg.text.trim())).collect();
    let whole = prompt(through, &lines, 0);
    if whole.len() <= REMOTE_WAKE_BYTES {
        return (whole, through);
    }
    // What stands around the messages, with room for the longest numbers it can name.
    let around = prompt(through, &[], for_it.len()).len() + for_it.len().to_string().len();
    let mut room = REMOTE_WAKE_BYTES.saturating_sub(around);
    let fitting = lines
        .iter()
        .take_while(|line| {
            let fits = line.len() < room;
            room = room.saturating_sub(line.len() + 1);
            fits
        })
        .count();
    if fitting == 0 {
        let start = start(for_it[0]);
        let max = REMOTE_WAKE_BYTES.saturating_sub(around + 1 + start.len());
        lines[0] = format!("{start}{}", clipped_for_remote(&for_it[0].text, max));
    }
    let sent = fitting.max(1);
    let reached = if sent == for_it.len() { through } else { for_it[sent - 1].seq };
    (prompt(reached, &lines[..sent], for_it.len() - sent), reached)
}

/// `text` without the marks the board acts on: an error's words, or what a failed turn had said,
/// must neither wake a member nor count as a finished task.
pub(crate) fn plain_for_board(text: &str) -> String {
    text.replace('@', "").replace('[', "(").replace(']', ")")
}

/// What a worker's failed turn puts on the board, wherever it ran. The failure ends the worker,
/// and the coordinator would else wait for a report that never comes.
pub(crate) fn failed_turn_report(why: &str) -> String {
    let why = plain_for_board(why.trim());
    let why = if why.is_empty() { "no reason was given" } else { why.as_str() };
    format!("@coordinator My turn failed, and I was taken off the team: {why}")
}

/// Parse a string workspace mode (`"inherit"`, `"share"`, `"branch"`), defaulting to `Inherit`.
pub fn parse_workspace_mode(raw: Option<&str>) -> Result<SwarmWorkspaceMode> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(SwarmWorkspaceMode::Inherit),
        Some(s) if s.eq_ignore_ascii_case("inherit") => Ok(SwarmWorkspaceMode::Inherit),
        Some(s) if s.eq_ignore_ascii_case("share") => Ok(SwarmWorkspaceMode::Share),
        Some(s) if s.eq_ignore_ascii_case("branch") => Ok(SwarmWorkspaceMode::Branch),
        Some(other) => bail!("invalid workspace_mode '{other}': expected inherit, share, or branch"),
    }
}

/// Metadata of an existing TerminalX agent tab inspected by [`SwarmHost`].
#[derive(Clone, Debug, Default)]
pub struct TabMeta {
    pub session_id: String,
    pub tab_id: String,
    pub harness: String,
    pub model: String,
    pub cwd: String,
    pub permission_mode: Option<String>,
    pub transport: AgentTransport,
    pub title: Option<String>,
}

/// Request to spawn a new child agent tab for a swarm worker.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnWorkerTabRequest {
    pub session_id: String,
    pub worker_name: String,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub transport: AgentTransport,
    pub permission_mode: Option<String>,
    pub worktree_path: Option<String>,
}

/// Resolve the proper [`AgentTransport`] for a swarm worker targeting `harness`.
///
/// When the worker targets a different harness than the coordinator (or no coordinator
/// transport is known), starts from `AgentTransport::Pty` and runs
/// [`crate::session_ops::select_default_chat_transport`] so each target harness receives
/// its own transport (e.g. `StructuredStdio`, `ExperimentalCodexStdio`, or `Pty`) instead
/// of blindly copying the coordinator's transport.
pub fn resolve_worker_transport(
    harness: &str,
    permission_mode: Option<&str>,
    coordinator_harness: Option<&str>,
    coordinator_transport: Option<AgentTransport>,
) -> AgentTransport {
    let target = harness.trim();
    let target_harness = if target.is_empty() { "claude" } else { target };
    let same_harness = coordinator_harness
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .is_some_and(|ch| ch.eq_ignore_ascii_case(target_harness));
    if same_harness {
        if let Some(transport) = coordinator_transport {
            if transport != AgentTransport::ExperimentalCodexStdio
                || target_harness.eq_ignore_ascii_case("codex")
            {
                return transport;
            }
        }
    }
    let mut probe = crate::session_ops::NewTab {
        harness: target_harness.to_string(),
        transport: AgentTransport::Pty,
        model: String::new(),
        effort: None,
        permission_mode: permission_mode.map(str::to_owned),
    };
    crate::session_ops::select_default_chat_transport(&mut probe, false);
    probe.transport
}

/// Binding returned by [`SwarmRemoteDispatcher::spawn_remote_worker`] once a remote host
/// has provisioned a worker tab.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkerBinding {
    pub session_id: String,
    pub tab_id: String,
    pub machine_target: SwarmMachineTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
}

/// Request sent to [`SwarmRemoteDispatcher::spawn_remote_worker`] to launch a worker on
/// a non-local target (`machine:<id>`, `ssh:<host>`, `cloud:<org>:<ws>`, `cloud-vm:<id>`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkerSpawnRequest {
    pub swarm_id: String,
    pub worker_name: String,
    pub role: String,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub workspace_mode: SwarmWorkspaceMode,
    pub brief: String,
    pub initial_prompt: String,
    /// The coordinator's permission mode, as a local worker gets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    pub machine_target: SwarmMachineTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
}

/// What the chat of a worker on another device can take now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemoteTabState {
    Free,
    /// In a turn, or waiting for an answer.
    Busy,
    /// Its device does not answer.
    Away,
    /// Its cloud VM is stopped: a message waits until somebody starts it.
    Asleep,
    /// Its device answers and does not have the chat, or no longer shares it.
    Gone,
}

/// Extension hook enabling [`SwarmHost`] to spawn, wake, inspect, and cancel workers on
/// remote paired machines, SSH hosts, or cloud workspaces.
pub trait SwarmRemoteDispatcher: Send + Sync {
    fn spawn_remote_worker(&self, req: &RemoteWorkerSpawnRequest) -> Result<RemoteWorkerBinding>;

    fn send_remote_prompt(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
        prompt: String,
    ) -> Result<()>;

    fn cancel_remote_turn(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
    ) -> Result<()>;

    fn is_remote_busy(&self, target: &SwarmMachineTarget, session_id: &str, tab_id: &str) -> bool;

    /// [`Self::is_remote_busy`], telling a worker that works from one no message can reach.
    fn remote_tab_state(&self, target: &SwarmMachineTarget, session_id: &str, tab_id: &str) -> RemoteTabState {
        if self.is_remote_busy(target, session_id, tab_id) { RemoteTabState::Busy } else { RemoteTabState::Free }
    }

    /// [`Self::send_remote_prompt`] for board messages. `delivery` names them by swarm, member
    /// and place on the board, so a device that got them already can tell when they come again.
    fn send_remote_wake(
        &self,
        target: &SwarmMachineTarget,
        session_id: &str,
        tab_id: &str,
        prompt: String,
        delivery: &str,
    ) -> Result<()> {
        let _ = delivery;
        self.send_remote_prompt(target, session_id, tab_id, prompt)
    }

    /// Update model and/or effort on an existing remote worker tab without recreating it.
    fn configure_remote_tab(
        &self,
        _target: &SwarmMachineTarget,
        _session_id: &str,
        _tab_id: &str,
        _model: Option<&str>,
        _effort: Option<&str>,
    ) -> Result<()> {
        Ok(())
    }

    fn resolve_auto_target(&self, required_agent: Option<&str>) -> Result<SwarmMachineTarget> {
        let _ = required_agent;
        Ok(SwarmMachineTarget::default())
    }
}

/// Runtime adapter connecting [`SwarmHost`] to live agent tabs (`SessionManager` in production,
/// deterministic mock driver in tests).
pub trait SwarmSessionDriver: Send + Sync {
    /// Read metadata for an existing `(session_id, tab_id)`.
    fn tab_meta(&self, session_id: &str, tab_id: &str) -> Result<TabMeta>;

    /// Create a new live child tab inside `req.session_id` and return its new `tab_id`.
    fn create_worker_tab(&self, req: &SpawnWorkerTabRequest) -> Result<String>;

    /// Dispatch a prompt to `(session_id, tab_id)`.
    fn send_prompt(&self, session_id: &str, tab_id: &str, prompt: String) -> Result<()>;
    fn send_swarm_wake(&self, session_id: &str, tab_id: &str, prompt: String) -> Result<()> {
        self.send_prompt(session_id, tab_id, prompt)
    }

    /// Cancel/stop any running turn on `(session_id, tab_id)`.
    fn cancel_turn(&self, session_id: &str, tab_id: &str) -> Result<()>;

    /// Return `true` when `(session_id, tab_id)` is currently executing a turn or has pending work.
    fn is_tab_busy(&self, session_id: &str, tab_id: &str) -> bool;

    /// Whether `(session_id, tab_id)` waits to go on by itself with a turn that was cut off.
    fn goes_on_by_itself(&self, _session_id: &str, _tab_id: &str) -> bool {
        false
    }

    /// When `(session_id, tab_id)` goes on by itself after its plan's limit, in milliseconds since
    /// 1970. [`Self::goes_on_by_itself`] holds then too.
    fn goes_on_after_limit(&self, _session_id: &str, _tab_id: &str) -> Option<i64> {
        None
    }

    /// The sign-in a tab's agent uses: its kind and its account. Two tabs with the same one are signed out together.
    fn sign_in_of(&self, _session_id: &str, _tab_id: &str) -> Option<String> {
        None
    }

    /// When the sign-in a tab's agent uses was last written, where that can be told without asking anybody.
    fn signed_in_at(&self, _session_id: &str, _tab_id: &str) -> Option<std::time::SystemTime> {
        None
    }

    /// Send to an agent that was signed out. One that still runs holds on to the sign-in it began with, so it starts anew.
    fn send_after_sign_in(&self, session_id: &str, tab_id: &str, prompt: String) -> Result<()> {
        self.send_swarm_wake(session_id, tab_id, prompt)
    }

    /// Apply a model update to a live bound tab.
    fn set_tab_model(&self, _session_id: &str, _tab_id: &str, _model: &str) -> Result<()> {
        Ok(())
    }

    /// Apply an effort update to a live bound tab.
    fn set_tab_effort(&self, _session_id: &str, _tab_id: &str, _effort: Option<&str>) -> Result<()> {
        Ok(())
    }

    /// Stop `(session_id, tab_id)`'s agent and wait up to `within` for it to end: `Ok(true)`
    /// once it has, `Ok(false)` while it still runs at the deadline.
    fn stop_and_wait(&self, session_id: &str, tab_id: &str, within: Duration) -> Result<bool> {
        self.cancel_turn(session_id, tab_id)?;
        let deadline = Instant::now() + within;
        loop {
            if !self.is_tab_busy(session_id, tab_id) {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

impl SwarmSessionDriver for crate::session::SessionManager {
    fn tab_meta(&self, session_id: &str, tab_id: &str) -> Result<TabMeta> {
        let entry = crate::store::index::get(session_id)?;
        let tab = entry
            .tab(tab_id)
            .ok_or_else(|| anyhow!("tab '{tab_id}' not found in session '{session_id}'"))?;
        Ok(TabMeta {
            session_id: entry.id.clone(),
            tab_id: tab.id.clone(),
            harness: tab.harness.clone(),
            model: tab.model.clone(),
            cwd: tab.effective_cwd(&entry.cwd).to_string(),
            permission_mode: Some(tab.permission_mode.clone()),
            transport: tab.transport,
            title: (!entry.title.trim().is_empty()).then(|| entry.title.clone()),
        })
    }

    fn create_worker_tab(&self, req: &SpawnWorkerTabRequest) -> Result<String> {
        let target_harness = req
            .agent
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| req.harness.trim());
        let target_harness = if target_harness.is_empty() {
            "claude"
        } else {
            target_harness
        };
        let offered = crate::harness::offered();
        let known_harness = offered
            .iter()
            .find(|h| h.id.eq_ignore_ascii_case(target_harness))
            .ok_or_else(|| {
                anyhow!(
                    "worker agent '{target_harness}' is not an offered/configured harness on this host"
                )
            })?;
        let canonical_harness = known_harness.id.clone();
        let same_harness = canonical_harness.eq_ignore_ascii_case(req.harness.trim());
        let initial_transport = if !same_harness
            && req.transport == AgentTransport::ExperimentalCodexStdio
            && !canonical_harness.eq_ignore_ascii_case("codex")
        {
            AgentTransport::Pty
        } else {
            req.transport
        };
        let mut new_tab = crate::session_ops::NewTab {
            harness: canonical_harness,
            transport: initial_transport,
            model: req.model.clone(),
            effort: req.effort.clone(),
            permission_mode: req.permission_mode.clone(),
        };
        if !same_harness || new_tab.transport == AgentTransport::Pty {
            crate::session_ops::select_default_chat_transport(&mut new_tab, false);
        }
        // Titled `@name`, marked as the worker's, and in the background: the
        // coordinator's tab stays the session's active one.
        // Set the worker's actual working directory before dispatch and fail if
        // the requested directory cannot be resolved or applied.
        let worktree = req
            .worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty());
        let added = self.add_swarm_worker_tab_with_cwd(
            &req.session_id,
            &new_tab,
            &req.worker_name,
            worktree,
        )?;
        if let Ok(session) = crate::store::index::get(&req.session_id) {
            self.sink().emit("session_updated", &session);
        }
        Ok(added.id)
    }

    fn send_prompt(&self, session_id: &str, tab_id: &str, prompt: String) -> Result<()> {
        self.send(session_id, tab_id, prompt, Vec::new())?;
        Ok(())
    }

    fn send_swarm_wake(&self, session_id: &str, tab_id: &str, prompt: String) -> Result<()> {
        self.send_from_swarm_wake(session_id, tab_id, prompt)?;
        Ok(())
    }

    fn cancel_turn(&self, session_id: &str, tab_id: &str) -> Result<()> {
        self.stop(session_id, tab_id)
    }

    fn is_tab_busy(&self, session_id: &str, tab_id: &str) -> bool {
        self.is_tab_busy(session_id, tab_id)
    }

    fn goes_on_by_itself(&self, session_id: &str, tab_id: &str) -> bool {
        self.auto_resume().cut_off_goes_on(session_id, tab_id) || self.goes_on_after_limit(session_id, tab_id).is_some()
    }

    fn goes_on_after_limit(&self, session_id: &str, tab_id: &str) -> Option<i64> {
        self.auto_resume().get(session_id, tab_id).filter(|timer| timer.cut_off.is_none() && timer.status.is_pending()).map(|timer| timer.resume_at_ms)
    }

    fn sign_in_of(&self, session_id: &str, tab_id: &str) -> Option<String> {
        let entry = crate::store::index::get(session_id).ok()?;
        let tab = entry.tab(tab_id)?;
        Some(format!("{}\n{}", tab.harness, crate::session_ops::tab_running_account(tab).unwrap_or(crate::agent_accounts::LOCAL)))
    }

    fn signed_in_at(&self, session_id: &str, tab_id: &str) -> Option<std::time::SystemTime> {
        let entry = crate::store::index::get(session_id).ok()?;
        let tab = entry.tab(tab_id)?;
        crate::agent_accounts::sign_in_written_at(&tab.harness, crate::session_ops::tab_running_account(tab).unwrap_or(crate::agent_accounts::LOCAL))
    }

    fn send_after_sign_in(&self, session_id: &str, tab_id: &str, prompt: String) -> Result<()> {
        self.stop(session_id, tab_id)?;
        self.send_swarm_wake(session_id, tab_id, prompt)
    }

    fn set_tab_model(&self, session_id: &str, tab_id: &str, model: &str) -> Result<()> {
        self.set_model(session_id, tab_id, model)
    }

    fn set_tab_effort(&self, session_id: &str, tab_id: &str, effort: Option<&str>) -> Result<()> {
        self.set_effort(session_id, tab_id, effort)
    }

    /// Its agent's process has exited: the tab runs none, and the process it ran is gone.
    fn stop_and_wait(&self, session_id: &str, tab_id: &str, within: Duration) -> Result<bool> {
        let process = self.agent_process(session_id, tab_id);
        self.stop(session_id, tab_id)?;
        let deadline = Instant::now() + within;
        loop {
            let ended = !self.is_running(session_id, tab_id)
                && process.as_ref().is_none_or(|process| !process.alive());
            if ended {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Parameters for spawning a swarm worker via [`SwarmHost::spawn_worker`].
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpawnWorkerInput {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_mode: Option<SwarmWorkspaceMode>,
    pub brief: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_target: Option<SwarmMachineTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_slice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// Optional explicit cap override (defaults to `settings.orchestrator.swarm_max_members`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_members: Option<u32>,
    /// Optional explicit `(session_id, tab_id)` if already created externally.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    /// Optional workspace to work in: a worktree of the swarm's repository (default: its root).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// `branch` mode only: the ref the worker's branch starts from (default `origin/main`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
}

/// Result of [`SwarmHost::wait_and_pump`].
#[derive(Clone, Debug)]
pub enum SwarmWaitOutcome {
    /// The member is parked until relevant board messages arrive.
    Parked(Box<SwarmMember>),
    /// The member had unread delivered messages; its cursor now covers them and it is not parked.
    Unread(MemberBoardRead),
}

/// Live Swarm Host coordinating [`SwarmManager`] with real agent tabs.
pub struct SwarmHost {
    manager: Arc<SwarmManager>,
    driver: Arc<dyn SwarmSessionDriver>,
    remote_dispatcher: RwLock<Option<Arc<dyn SwarmRemoteDispatcher>>>,
    fleet_relay: RwLock<Option<Arc<crate::fleet::FleetSwarmRelay>>>,
    /// One lock for each swarm: a device that does not answer holds up its own swarm only.
    pump_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Held while a remote turn end is checked, posted and written down, so that the same one
    /// sent twice at once is posted once. Never held during a call to a device.
    report_lock: Mutex<()>,
    /// The chats, by swarm and tab, whose waiting messages the board said cannot arrive, so that
    /// it is said once for each time a device goes away.
    told_unreachable: Mutex<HashMap<(String, String), RemoteTabState>>,
    /// By swarm and member, how often waking it has failed since its last turn that ended well.
    failed_wakes: Mutex<HashMap<(String, String), FailedWakes>>,
    /// The runtime has just started, and [`Self::settle_after_restart`] is still to come.
    settling: std::sync::atomic::AtomicBool,
    /// By swarm and member, whose coordinator was told that it is signed out, since its last turn that ended well.
    told_signed_out: Mutex<HashSet<(String, String)>>,
    /// By sign-in, when the one that was last tried had been written.
    tried_sign_ins: Mutex<HashMap<String, std::time::SystemTime>>,
    /// Sign-ins that work, as a turn that ended well has shown: who was signed out with one and found no place goes on
    /// once there is one.
    working_sign_ins: Mutex<HashSet<String>>,
    /// Somebody looks for new sign-ins ([`Self::watch_sign_ins`]).
    watching_sign_ins: std::sync::atomic::AtomicBool,
    /// Itself, for what it does later by itself. Unset, nothing happens later.
    me: OnceLock<Weak<SwarmHost>>,
}

impl std::fmt::Debug for SwarmHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SwarmHost")
            .field("manager", &self.manager)
            .finish()
    }
}

impl SwarmHost {
    /// Construct a [`SwarmHost`] with an explicit [`SwarmManager`] and [`SwarmSessionDriver`].
    pub fn new(manager: Arc<SwarmManager>, driver: Arc<dyn SwarmSessionDriver>) -> Self {
        Self {
            manager,
            driver,
            remote_dispatcher: RwLock::new(None),
            fleet_relay: RwLock::new(None),
            pump_locks: Mutex::new(HashMap::new()),
            report_lock: Mutex::new(()),
            told_unreachable: Mutex::new(HashMap::new()),
            failed_wakes: Mutex::new(HashMap::new()),
            settling: std::sync::atomic::AtomicBool::new(false),
            told_signed_out: Mutex::new(HashSet::new()),
            tried_sign_ins: Mutex::new(HashMap::new()),
            working_sign_ins: Mutex::new(HashSet::new()),
            watching_sign_ins: std::sync::atomic::AtomicBool::new(false),
            me: OnceLock::new(),
        }
    }

    /// Install or replace the [`SwarmRemoteDispatcher`] used for non-local and `auto` targets.
    pub fn set_remote_dispatcher(&self, dispatcher: Arc<dyn SwarmRemoteDispatcher>) {
        let mut slot = self
            .remote_dispatcher
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *slot = Some(dispatcher);
    }

    /// Builder-style helper to attach a [`SwarmRemoteDispatcher`] at construction time.
    pub fn with_remote_dispatcher(self, dispatcher: Arc<dyn SwarmRemoteDispatcher>) -> Self {
        self.set_remote_dispatcher(dispatcher);
        self
    }

    fn remote_dispatcher(&self) -> Option<Arc<dyn SwarmRemoteDispatcher>> {
        self.remote_dispatcher
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Open the default `$TERMINALX_HOME/swarms` store wired to a live [`SessionManager`],
    /// forwarding every [`SwarmBoardEvent`] onto `sessions.sink()` (`swarm_board_event`)
    /// and bridging remote fleet telemetry & RPC calls over `fleet_control_request`.
    pub fn open_for_session_manager(sessions: crate::session::SessionManager) -> Arc<Self> {
        let manager = Arc::new(SwarmManager::open_default_or_fallback());
        let sink = sessions.sink().clone();
        manager.set_event_sink(move |event| {
            sink.emit(SWARM_BOARD_EVENT, &event);
        });
        let local_root = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        let local_agents: Vec<String> = crate::harness::catalog()
            .into_iter()
            .filter(|h| h.available)
            .map(|h| h.id)
            .collect();
        let transport = Arc::new(crate::fleet::ProductionHostRpcTransport::new(
            local_root,
            "This computer",
            local_agents,
        ));
        let candidates_sink = sessions.sink().clone();
        transport.set_remote_candidates_provider(move || {
            let reply = ask_the_app(
                &*candidates_sink,
                app_can_answer(),
                "candidates",
                serde_json::json!({}),
                Duration::from_secs(20),
            )
            .map_err(|e| anyhow!("{}", e.message))?;
            let cloud_allowed = crate::cloud_control::enabled();
            let remotes: Vec<crate::fleet::FleetHostCandidate> = reply
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            serde_json::from_value::<crate::fleet::FleetHostCandidate>(item.clone()).ok()
                        })
                        .filter(|c| cloud_allowed || c.kind != crate::fleet::FleetHostKind::CloudVm)
                        .collect()
                })
                .unwrap_or_default();
            Ok(remotes)
        });
        let rpc_sink = sessions.sink().clone();
        transport.set_remote_rpc_handler(move |target_token, method, params| {
            let app = app_can_answer();
            // Without an app the switch below cannot be turned on there: its words would mislead.
            if !app {
                bail!(NO_APP_HERE);
            }
            if (target_token.starts_with("cloud:") || method.starts_with("cloud."))
                && !crate::cloud_control::enabled()
            {
                bail!(
                    "Cloud workspace control is disabled in Settings; enable it before dispatching swarm workers to cloud workspaces."
                );
            }
            let timeout = if creates_session(method) {
                Duration::from_secs(120)
            } else {
                Duration::from_secs(45)
            };
            ask_the_app(
                &*rpc_sink,
                app,
                "rpc",
                serde_json::json!({
                    "targetToken": target_token,
                    "method": method,
                    "params": params,
                }),
                timeout,
            )
            .map_err(|e| remote_call_error(method, &e))
        });
        let relay = Arc::new(crate::fleet::FleetSwarmRelay::new(transport));
        let host = Self::new(manager, Arc::new(sessions)).with_remote_dispatcher(relay.clone());
        *host.fleet_relay.write().unwrap_or_else(|e| e.into_inner()) = Some(relay);
        let host = Arc::new(host);
        let _ = host.me.set(Arc::downgrade(&host));
        host
    }

    /// Relay a remote worker turn completion back onto its swarm board and pump idle wakes.
    ///
    /// `turn_seq` is the seq of the event that ended the turn. The window sends a turn end again
    /// when it did not hear that the first was taken; with its seq, that one is not posted again.
    pub fn notify_remote_turn_completed(
        &self,
        session_id: &str,
        tab_id: &str,
        summary: Option<&str>,
        failed: bool,
        error: Option<&str>,
        turn_seq: Option<u64>,
    ) -> Result<Option<crate::fleet::RelayedTurnResult>> {
        let relay = self
            .fleet_relay
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let Some(relay) = relay else {
            return Ok(None);
        };
        let reporting = self.report_lock.lock().unwrap_or_else(|e| e.into_inner());
        let Some((swarm_id, worker_name)) = self.manager.lookup_member_by_tab(session_id, tab_id) else {
            return Ok(None);
        };
        if let Some(seq) = turn_seq {
            let member = self
                .manager
                .get_member(&swarm_id, &worker_name)?
                .filter(|m| self.manager.remote_turn_reported(&swarm_id, &m.id, tab_id, seq));
            if let Some(member) = member {
                // Answered as taken, so the window does not send it once more.
                return Ok(Some(crate::fleet::RelayedTurnResult {
                    posted_message: None,
                    member,
                    detected_done: false,
                    detected_blocked: false,
                    mentioned_coordinator: false,
                }));
            }
        }
        let outcome = if failed {
            SwarmTurnOutcome::Failed(
                error
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("remote worker turn failed")
                    .to_string(),
            )
        } else {
            SwarmTurnOutcome::Completed
        };
        let result = relay.relay_turn_completion(
            &self.manager,
            &swarm_id,
            &worker_name,
            summary.unwrap_or_default(),
            outcome,
        )?;
        if let Some(seq) = turn_seq {
            // Before the pump, which can take longer than the window waits for its answer.
            if let Err(err) = self.manager.record_remote_turn(&swarm_id, &result.member.id, tab_id, seq) {
                log::warn!("record the turn end of '@{worker_name}': {err:#}");
            }
        }
        drop(reporting);
        self.pump_skipping(&swarm_id, self.held_since_restart(&swarm_id));
        Ok(Some(result))
    }

    /// Access the underlying persistent [`SwarmManager`].
    pub fn manager(&self) -> &Arc<SwarmManager> {
        &self.manager
    }

    /// Resolve an existing member bound to `(session_id, tab_id)`, or auto-register the tab
    /// as `@coordinator` using its active harness and model (AntiMatter V2 `Host::ensure()`).
    pub fn ensure_coordinator(
        &self,
        session_id: &str,
        tab_id: &str,
        title: Option<&str>,
        goal: Option<&str>,
    ) -> Result<(SwarmSnapshot, String)> {
        self.ensure_coordinator_with_root(session_id, tab_id, title, goal, None)
    }

    /// Resolve or auto-register `@coordinator`, optionally targeting another worktree directory (`root_dir`, S4).
    pub fn ensure_coordinator_with_root(
        &self,
        session_id: &str,
        tab_id: &str,
        title: Option<&str>,
        goal: Option<&str>,
        root_dir: Option<&str>,
    ) -> Result<(SwarmSnapshot, String)> {
        if let Some((swarm_id, member_name)) =
            self.manager.lookup_member_by_tab(session_id, tab_id)
        {
            let snap = self.manager.get_swarm_team(&swarm_id)?;
            if let Some(raw) = root_dir.map(str::trim).filter(|s| !s.is_empty()) {
                let base_cwd = self
                    .driver
                    .tab_meta(session_id, tab_id)
                    .ok()
                    .map(|m| m.cwd);
                let resolved = std::path::PathBuf::from(crate::swarm_board::validated_swarm_root(
                    raw,
                    base_cwd.as_deref(),
                )?);
                if !snap.root_dir.trim().is_empty()
                    && !crate::swarm_board::swarm_roots_match(
                        &snap.root_dir,
                        &resolved.to_string_lossy(),
                        base_cwd.as_deref(),
                    )
                {
                    bail!(
                        "tab ({session_id}/{tab_id}) is already bound to swarm '{swarm_id}' at '{}', which conflicts with requested root_dir '{}'",
                        snap.root_dir,
                        resolved.display()
                    );
                }
            }
            return Ok((snap, member_name));
        }

        let meta = self.driver.tab_meta(session_id, tab_id)?;
        let resolved_root_dir = match root_dir.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => crate::swarm_board::validated_swarm_root(
                raw,
                (!meta.cwd.trim().is_empty()).then_some(meta.cwd.as_str()),
            )?,
            None => meta.cwd.clone(),
        };
        let orch = crate::store::settings::load().orchestrator;
        let project_swarm = orch.resolved_swarm_for_project(Some(&resolved_root_dir));
        let resolved_model = if !meta.model.trim().is_empty() {
            Some(meta.model.trim().to_string())
        } else {
            project_swarm
                .coordinator_model
                .map(|m| m.trim().to_string())
                .filter(|m| !m.is_empty())
        };
        let resolved_title = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| meta.title.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or("Swarm");
        let resolved_goal = goal
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(resolved_title);

        let snap = self.manager.register_or_get_coordinator(
            session_id,
            tab_id,
            resolved_root_dir,
            resolved_title,
            resolved_goal,
            resolved_model,
        )?;
        let coord_agent = (!meta.harness.trim().is_empty())
            .then(|| meta.harness.trim().to_string())
            .or_else(|| project_swarm.coordinator_agent.clone());
        let coord_effort = project_swarm.coordinator_effort.clone();
        let _ = self.manager.set_member_agent_and_effort_if_unset(
            &snap.swarm_id,
            "coordinator",
            coord_agent.clone(),
            coord_effort,
        );
        if let Some(harness) = coord_agent {
            let _ = self.manager.update_host_stats(&snap.swarm_id, |stats| {
                if stats.adapter.is_none() {
                    stats.adapter = Some(harness);
                }
            });
        }
        let refreshed = self
            .manager
            .get_swarm_snapshot(&snap.swarm_id)
            .unwrap_or(snap);
        Ok((refreshed, "coordinator".to_string()))
    }

    /// Start a consecutive Swarm task for `(session_id, tab_id)`, validating inputs first,
    /// stopping running workers cleanly when `force` is true, and superseding any prior coordinator swarm.
    #[allow(clippy::too_many_arguments)]
    pub fn start_new_task_coordinator(
        &self,
        session_id: &str,
        tab_id: &str,
        root_dir: impl Into<String>,
        title: impl Into<String>,
        goal: impl Into<String>,
        coordinator_model: Option<String>,
        force: bool,
    ) -> Result<SwarmSnapshot> {
        let session_id = session_id.trim();
        let tab_id = tab_id.trim();
        if session_id.is_empty() || tab_id.is_empty() {
            bail!("session_id and tab_id are required to start a coordinator task");
        }
        let raw_root = root_dir.into();
        let title = title.into();
        let goal = goal.into();
        if title.trim().is_empty() {
            bail!("swarm title cannot be empty");
        }
        if goal.trim().is_empty() {
            bail!("swarm goal cannot be empty");
        }

        let meta = self.driver.tab_meta(session_id, tab_id).ok();
        let base_cwd = meta
            .as_ref()
            .map(|m| m.cwd.trim())
            .filter(|c| !c.is_empty());
        let resolved_root_dir = match raw_root.trim() {
            "" => base_cwd.unwrap_or_default().to_string(),
            raw => crate::swarm_board::validated_swarm_root(raw, base_cwd)?,
        };

        let orch = crate::store::settings::load().orchestrator;
        let project_swarm = orch.resolved_swarm_for_project(
            (!resolved_root_dir.is_empty()).then_some(resolved_root_dir.as_str()),
        );
        let resolved_coord_model = coordinator_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                project_swarm
                    .coordinator_model
                    .map(|m| m.trim().to_string())
                    .filter(|m| !m.is_empty())
            })
            .or_else(|| {
                meta.as_ref()
                    .map(|m| m.model.trim().to_string())
                    .filter(|s| !s.is_empty())
            });

        if force {
            if let Some((existing_swarm_id, member_name)) =
                self.manager.lookup_member_by_tab(session_id, tab_id)
            {
                if member_name != "coordinator" {
                    bail!(
                        "tab ({session_id}/{tab_id}) is already bound to '@{member_name}' in swarm '{existing_swarm_id}'"
                    );
                }
                let prev = self.manager.get_swarm_meta(&existing_swarm_id)?;
                for m in prev
                    .workers
                    .iter()
                    .filter(|w| w.name != "coordinator" && w.is_live())
                {
                    self.stop_worker(m).map_err(|e| {
                        anyhow!(
                            "failed to stop running worker '@{}' in swarm '{existing_swarm_id}' before starting new task: {e}",
                            m.name
                        )
                    })?;
                }
            }
        }

        let snap = self.manager.start_new_task_on_coordinator(
            session_id,
            tab_id,
            resolved_root_dir,
            title,
            goal,
            resolved_coord_model,
            force,
        )?;
        let coord_agent = meta
            .as_ref()
            .map(|m| m.harness.trim())
            .filter(|h| !h.is_empty())
            .map(str::to_owned)
            .or_else(|| project_swarm.coordinator_agent.clone());
        let coord_effort = project_swarm.coordinator_effort.clone();
        let _ = self.manager.set_member_agent_and_effort_if_unset(
            &snap.swarm_id,
            "coordinator",
            coord_agent.clone(),
            coord_effort,
        );
        if let Some(harness) = coord_agent {
            let _ = self.manager.update_host_stats(&snap.swarm_id, |stats| {
                if stats.adapter.is_none() {
                    stats.adapter = Some(harness);
                }
            });
        }
        Ok(self
            .manager
            .get_swarm_snapshot(&snap.swarm_id)
            .unwrap_or(snap))
    }

    /// Switch a live member's `model`, `agent` (harness), and/or `effort`, applying the
    /// change to its bound runtime tab (recreating the tab when switching providers) before
    /// committing board roster metadata.
    pub fn switch_model(
        &self,
        swarm_id: &str,
        name: &str,
        model: Option<String>,
        agent: Option<String>,
        effort: Option<String>,
    ) -> Result<SwarmMember> {
        let handle = normalize_handle(name);
        let next_agent = match agent.as_deref() {
            Some(raw) => normalize_swarm_agent(raw)?,
            None => None,
        };
        let next_effort = match effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(normalize_swarm_effort(raw)?),
            None => None,
        };
        let next_model = model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let existing = self.manager.get_member(swarm_id, &handle)?;

        let mut confirmed_model: Option<String> = None;
        if let Some(member) = existing.as_ref() {
            if member.is_live() {
                if !member.machine_target.kind.is_local() {
                    let Some(dispatcher) = self.remote_dispatcher() else {
                        bail!("{}", no_way_to_machines("change the model or agent of", &handle));
                    };
                    if let (Some(sid), Some(tid)) = (member.session_id.as_deref(), member.tab_id.as_deref()) {
                        let current_harness = member.agent.as_deref().unwrap_or("");
                        let switching_agent = next_agent
                            .as_deref()
                            .is_some_and(|target| !current_harness.eq_ignore_ascii_case(target));
                        if switching_agent {
                            let target_harness = next_agent.clone().unwrap_or_default();
                            let permission_mode = self.coordinator_permission_mode(swarm_id)?;
                            dispatcher.cancel_remote_turn(&member.machine_target, sid, tid)?;
                            let brief = member.brief.clone().unwrap_or_default();
                            let remote_req = RemoteWorkerSpawnRequest {
                                swarm_id: swarm_id.to_string(),
                                worker_name: member.name.clone(),
                                role: member.role.clone(),
                                harness: target_harness,
                                model: next_model.clone().unwrap_or_default(),
                                effort: next_effort.clone(),
                                workspace_mode: member.workspace_mode,
                                brief: brief.clone(),
                                initial_prompt: format!(
                                    "You are continuing as '@{}' in swarm '{}' after switching provider. Resume your assigned work: {}",
                                    member.name, swarm_id, brief
                                ),
                                permission_mode: Some(permission_mode),
                                machine_target: member.machine_target.clone(),
                                project: self.manager.remote_project(swarm_id, &member.id),
                                cwd: member.worktree_path.clone(),
                                base_ref: None,
                            };
                            // The old agent is stopped first, so that two never work in one folder.
                            let binding = match dispatcher.spawn_remote_worker(&remote_req) {
                                Ok(binding) => binding,
                                Err(err) => return Err(self.keep_after_failed_switch(swarm_id, member, err)),
                            };
                            if let Err(bind_err) = self.manager.bind_remote_worker_if_member_id(
                                swarm_id,
                                &member.name,
                                &member.id,
                                binding.session_id.clone(),
                                binding.tab_id.clone(),
                                binding.machine_target.clone(),
                                binding.worktree_path.clone(),
                            ) {
                                self.stop_unowned_worker(dispatcher.as_ref(), swarm_id, &member.id, &binding);
                                return Err(bind_err);
                            }
                            if let Some(ref m) = next_model {
                                confirmed_model = Some(m.clone());
                            }
                        } else {
                            dispatcher.configure_remote_tab(
                                &member.machine_target,
                                sid,
                                tid,
                                next_model.as_deref(),
                                next_effort.as_deref(),
                            )?;
                            if let Some(ref m) = next_model {
                                confirmed_model = Some(m.clone());
                            }
                        }
                    }
                } else if let (Some(sid), Some(tid)) = (member.session_id.as_deref(), member.tab_id.as_deref()) {
                    let meta = self.driver.tab_meta(sid, tid)?;
                    let current_harness = member
                        .agent
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(meta.harness.as_str());
                    let switching_agent = next_agent
                        .as_deref()
                        .is_some_and(|target| !current_harness.eq_ignore_ascii_case(target));
                    if switching_agent {
                        let target_harness = next_agent.clone().unwrap_or_default();
                        let stopped = self.driver.stop_and_wait(sid, tid, WORKER_EXIT_WAIT)?;
                        if !stopped {
                            bail!(
                                "worker '@{handle}' did not stop before provider switch; aborting to avoid concurrent agents on the same workspace"
                            );
                        }
                        let transport = resolve_worker_transport(
                            &target_harness,
                            meta.permission_mode.as_deref(),
                            Some(current_harness),
                            Some(meta.transport),
                        );
                        let new_tab_id = self.driver.create_worker_tab(&SpawnWorkerTabRequest {
                            session_id: sid.to_string(),
                            worker_name: member.name.clone(),
                            harness: target_harness.clone(),
                            agent: Some(target_harness),
                            transport,
                            model: next_model.clone().unwrap_or_default(),
                            effort: next_effort.clone(),
                            permission_mode: meta.permission_mode,
                            worktree_path: member.worktree_path.clone(),
                        })?;
                        if let Err(bind_err) = self.manager.bind_member_tab_if_member_id(
                            swarm_id,
                            &member.name,
                            &member.id,
                            sid,
                            new_tab_id.clone(),
                        ) {
                            let _ = self.driver.cancel_turn(sid, &new_tab_id);
                            return Err(bind_err);
                        }
                        // Resume the worker on the replacement tab and reconcile lifecycle on send failure
                        // so an active worker is never stranded in `Working` after a provider switch.
                        let brief = member.brief.clone().unwrap_or_default();
                        let resume_prompt = if brief.trim().is_empty() {
                            format!(
                                "You are continuing as '@{}' in swarm '{}' after switching provider. Call `read_board` and resume your assigned work.",
                                member.name, swarm_id
                            )
                        } else {
                            format!(
                                "You are continuing as '@{}' in swarm '{}' after switching provider. Call `read_board` and resume your assigned work: {}",
                                member.name, swarm_id, brief
                            )
                        };
                        if let Err(send_err) = self.driver.send_prompt(sid, &new_tab_id, resume_prompt) {
                            let _ = self.manager.on_turn_finished(
                                swarm_id,
                                &member.name,
                                SwarmTurnOutcome::Failed(format!("provider switch resume failed: {send_err:#}")),
                            );
                            return Err(send_err);
                        }
                        if let Some(ref m) = next_model {
                            confirmed_model = Some(m.clone());
                        }
                    } else {
                        if let Some(ref m) = next_model {
                            self.driver.set_tab_model(sid, tid, m)?;
                            confirmed_model = Some(m.clone());
                        }
                        if next_effort.is_some() {
                            self.driver.set_tab_effort(sid, tid, next_effort.as_deref())?;
                        }
                    }
                }
            }
        }

        let mut updated = self.manager.switch_model_with_options(
            swarm_id,
            name,
            next_model,
            next_agent,
            next_effort,
        )?;
        if let Some(applied) = confirmed_model {
            if let Ok(confirmed) = self.manager.set_applied_model(swarm_id, name, applied) {
                updated = confirmed;
            }
        }
        Ok(updated)
    }

    /// Spawn a new worker in `swarm_id`, enforcing the configurable member cap, preparing
    /// its workspace, creating a real live child tab (or dispatching remotely when targeting a
    /// non-local host), and sending its initial brief.
    pub fn spawn_worker(&self, swarm_id: &str, input: SpawnWorkerInput) -> Result<SwarmMember> {
        let snap = self.manager.get_swarm_meta(swarm_id)?;
        let orch = crate::store::settings::load().orchestrator;
        let project_swarm = orch.resolved_swarm_for_project(
            (!snap.root_dir.trim().is_empty()).then_some(snap.root_dir.as_str()),
        );
        let max_members = configured_max_members(
            (!snap.root_dir.trim().is_empty()).then_some(snap.root_dir.as_str()),
            input.max_members,
        );

        let coordinator = snap.workers.iter().find(|m| m.name == "coordinator");
        let coord_meta = coordinator
            .and_then(|c| c.session_id.as_deref().zip(c.tab_id.as_deref()))
            .and_then(|(sid, tid)| self.driver.tab_meta(sid, tid).ok());

        let workspace_mode = match input.workspace_mode {
            Some(mode) => mode,
            None => parse_workspace_mode(Some(&project_swarm.workspace_mode))
                .unwrap_or(SwarmWorkspaceMode::Inherit),
        };

        // Agent resolution: explicit request -> project/global swarm_worker_agent -> coordinator harness.
        let explicit_agent = match input.agent.as_deref() {
            Some(raw) => normalize_swarm_agent(raw)?,
            None => None,
        };
        let coord_harness = coord_meta
            .as_ref()
            .map(|m| m.harness.trim().to_string())
            .filter(|h| !h.is_empty())
            .or_else(|| {
                coordinator
                    .and_then(|c| c.agent.as_deref())
                    .map(str::trim)
                    .filter(|h| !h.is_empty())
                    .map(str::to_owned)
            });
        let resolved_agent = explicit_agent
            .clone()
            .or_else(|| {
                project_swarm
                    .worker_agent
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .or_else(|| coord_harness.clone())
            .unwrap_or_else(|| "claude".to_string());

        // Effort resolution: explicit request -> project/global swarm_worker_effort (only when
        // compatible with resolved agent) -> coordinator effort (only when same agent as coordinator).
        let same_agent_as_coord = coord_harness
            .as_deref()
            .is_none_or(|ch| ch.eq_ignore_ascii_case(&resolved_agent));
        let use_project_worker_model = explicit_agent.is_none()
            || project_swarm
                .worker_agent
                .as_deref()
                .is_some_and(|wa| wa.eq_ignore_ascii_case(&resolved_agent));
        let resolved_effort = match input.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(normalize_swarm_effort(raw)?),
            None => {
                let from_project = if use_project_worker_model {
                    project_swarm
                        .worker_effort
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(normalize_swarm_effort)
                        .transpose()?
                } else {
                    None
                };
                from_project.or_else(|| {
                    if same_agent_as_coord {
                        coordinator.and_then(|c| c.effort.clone())
                    } else {
                        None
                    }
                })
            }
        };

        // Model resolution: explicit request -> project/global swarm_worker_model (when compatible
        // with resolved agent) -> coordinator tab/member model (only when using the same agent).
        let resolved_model = input
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                if use_project_worker_model {
                    project_swarm
                        .worker_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                } else {
                    None
                }
            })
            .or_else(|| {
                if same_agent_as_coord {
                    coord_meta
                        .as_ref()
                        .map(|m| m.model.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            coordinator
                                .map(|c| c.effective_model().trim().to_string())
                                .filter(|s| !s.is_empty())
                        })
                } else {
                    None
                }
            })
            .unwrap_or_default();

        // Machine target resolution: explicit -> project/global default_target -> local.
        // `auto` resolves via SwarmRemoteDispatcher::resolve_auto_target (falling back to Local).
        let requested_target = match input.machine_target {
            Some(target) => target,
            None => match project_swarm.default_target.as_deref() {
                Some(token) => parse_machine_target_token(token)?,
                None => SwarmMachineTarget::default(),
            },
        };
        let resolved_target = if requested_target.kind == SwarmMachineKind::Auto {
            match self.remote_dispatcher() {
                Some(dispatcher) => {
                    let chosen = dispatcher.resolve_auto_target(Some(&resolved_agent))?;
                    if chosen.kind == SwarmMachineKind::Auto {
                        SwarmMachineTarget::default()
                    } else {
                        chosen
                    }
                }
                None => SwarmMachineTarget::default(),
            }
        } else {
            requested_target
        };

        let explicit_binding = input
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .zip(
                input
                    .tab_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
            );

        if !resolved_target.kind.is_local()
            && explicit_binding.is_none()
            && self.remote_dispatcher().is_none()
        {
            bail!("{}", no_way_to_machines("start", input.name.trim()));
        }

        let brief_clean = input.brief.trim().to_string();
        let explicit_cwd = input
            .cwd
            .as_deref()
            .map(str::trim)
            .is_some_and(|c| !c.is_empty());
        if !resolved_target.kind.is_local()
            && explicit_binding.is_none()
            && workspace_mode == SwarmWorkspaceMode::Branch
            && explicit_cwd
        {
            bail!(
                "worker '@{}' cannot have both workspace 'branch' and a cwd on another device: leave cwd out to give it its own worktree there, or use workspace 'share' to work in that folder",
                input.name.trim()
            );
        }
        let remote_mode = if resolved_target.kind.is_local() || explicit_binding.is_some() {
            String::new()
        } else {
            self.coordinator_permission_mode(swarm_id)?
        };
        let mut member = self.manager.add_worker_configured(
            swarm_id,
            input.name,
            input.role.unwrap_or_default(),
            Some(resolved_agent.clone()),
            resolved_model.clone(),
            resolved_effort.clone(),
            workspace_mode,
            brief_clean.clone(),
            Some(resolved_target.clone()),
            input.owned_slice,
            input.thread_id,
            &WorkerWorkspaceRequest {
                cwd: input.cwd.clone(),
                base_ref: input.base_ref.clone(),
            },
            Some(max_members as usize),
        )?;

        if let Some((sid, tid)) = explicit_binding {
            member = self
                .manager
                .bind_member_tab(swarm_id, &member.name, sid, tid)?;
        } else if !resolved_target.kind.is_local() {
            let dispatcher = self.remote_dispatcher().ok_or_else(|| {
                anyhow!(
                    "{}",
                    no_way_to_machines("start", &member.name)
                )
            })?;
            let initial_prompt = worker_dispatch_prompt_with_workspace(
                &member.name,
                &brief_clean,
                input.cwd.as_deref(),
                workspace_mode == SwarmWorkspaceMode::Branch,
            );
            let remote_req = RemoteWorkerSpawnRequest {
                swarm_id: swarm_id.to_string(),
                worker_name: member.name.clone(),
                role: member.role.clone(),
                harness: resolved_agent.clone(),
                model: member.effective_model().to_string(),
                effort: resolved_effort.clone(),
                workspace_mode,
                brief: brief_clean.clone(),
                initial_prompt,
                permission_mode: Some(remote_mode),
                machine_target: resolved_target.clone(),
                project: input.project.clone(),
                cwd: input.cwd.clone(),
                base_ref: input.base_ref.clone(),
            };
            let spawned_member_id = member.id.clone();
            if let Err(err) = self.manager.mark_brief_delivered(swarm_id, &member.name) {
                log::warn!("mark the brief of '@{}' as delivered: {err:#}", member.name);
            }
            if let Err(err) = self.manager.set_remote_project(swarm_id, &spawned_member_id, input.project.clone()) {
                log::warn!("remember the project of '@{}': {err:#}", member.name);
            }
            match dispatcher.spawn_remote_worker(&remote_req) {
                Ok(binding) => {
                    match self.manager.bind_remote_worker_if_member_id(
                        swarm_id,
                        &member.name,
                        &spawned_member_id,
                        binding.session_id.clone(),
                        binding.tab_id.clone(),
                        binding.machine_target.clone(),
                        binding.worktree_path.clone(),
                    ) {
                        Ok(bound) => member = bound,
                        Err(bind_err) => {
                            self.stop_unowned_worker(dispatcher.as_ref(), swarm_id, &spawned_member_id, &binding);
                            return Err(bind_err);
                        }
                    }
                }
                Err(err) => {
                    let _ = self.manager.record_host_tool_event(
                        swarm_id,
                        true,
                        Some(&format!(
                            "remote spawn for worker '@{}' failed: {err:#}",
                            member.name
                        )),
                    );
                    let _ = self
                        .manager
                        .kill_worker_if_member_id(swarm_id, &member.name, &spawned_member_id);
                    return Err(err);
                }
            }
        } else if let Some(target_session_id) = input
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| coordinator.and_then(|c| c.session_id.clone()))
        {
            let permission_mode = coord_meta
                .as_ref()
                .and_then(|m| m.permission_mode.clone());
            let transport = resolve_worker_transport(
                &resolved_agent,
                permission_mode.as_deref(),
                coord_harness.as_deref(),
                coord_meta.as_ref().map(|m| m.transport),
            );
            // A `branch` worker gets its own worktree; a worker given an explicit `cwd` is
            // pointed at it; otherwise a worker shares the swarm's target root when that is not
            // the coordinator's own workspace.
            let (worker_workspace, is_isolated_branch) = match workspace_mode {
                SwarmWorkspaceMode::Branch => (member.worktree_path.clone(), true),
                SwarmWorkspaceMode::Inherit | SwarmWorkspaceMode::Share if explicit_cwd => {
                    (member.worktree_path.clone(), false)
                }
                SwarmWorkspaceMode::Inherit | SwarmWorkspaceMode::Share => {
                    let target_root = snap.root_dir.trim();
                    let differs_from_coord = !target_root.is_empty()
                        && coord_meta
                            .as_ref()
                            .is_none_or(|m| m.cwd.trim() != target_root);
                    if differs_from_coord {
                        (Some(target_root.to_string()), false)
                    } else {
                        (None, false)
                    }
                }
            };

            let spawn_req = SpawnWorkerTabRequest {
                session_id: target_session_id.clone(),
                worker_name: member.name.clone(),
                harness: resolved_agent.clone(),
                agent: Some(resolved_agent),
                model: member.effective_model().to_string(),
                effort: resolved_effort,
                transport,
                permission_mode,
                worktree_path: worker_workspace.clone(),
            };

            match self.driver.create_worker_tab(&spawn_req) {
                Ok(child_tab_id) => {
                    member = self.manager.bind_member_tab(
                        swarm_id,
                        &member.name,
                        &target_session_id,
                        &child_tab_id,
                    )?;
                    let prompt = format!(
                        "{}\n\n{REPORT_ON_THE_BOARD}",
                        worker_dispatch_prompt_with_workspace(
                            &member.name,
                            &brief_clean,
                            worker_workspace.as_deref(),
                            is_isolated_branch,
                        )
                    );
                    if let Err(err) =
                        self.driver
                            .send_prompt(&target_session_id, &child_tab_id, prompt)
                    {
                        let _ = self.manager.record_host_tool_event(
                            swarm_id,
                            true,
                            Some(&format!("dispatch worker '@{}' failed: {err:#}", member.name)),
                        );
                        let _ = self.manager.kill_worker_then(swarm_id, &member.name, |member| self.stop_worker(member));
                        return Err(err);
                    }
                    // It has its brief: the board's copy would wake it for that once more.
                    if let Err(err) = self.manager.mark_brief_delivered(swarm_id, &member.name) {
                        log::warn!("mark the brief of '@{}' as delivered: {err:#}", member.name);
                    }
                }
                Err(err) => {
                    let _ = self.manager.record_host_tool_event(
                        swarm_id,
                        true,
                        Some(&format!(
                            "spawn tab for worker '@{}' failed: {err:#}",
                            member.name
                        )),
                    );
                    let _ = self
                        .manager
                        .kill_worker_if_member_id(swarm_id, &member.name, &member.id);
                    return Err(err);
                }
            }
        }

        // Pump in case any parked `Anything` members should wake on the brief message.
        self.pump(swarm_id);

        Ok(member)
    }

    /// Atomically validate and spawn a batch of sharded workers (`n` homogeneous copies or
    /// `tasks[]` slices), enforcing handle validity, non-collision, and the active member cap
    /// before launching tabs, and cleaning up partial spawns on failure.
    pub fn spawn_sharded_workers(
        &self,
        swarm_id: &str,
        inputs: Vec<SpawnWorkerInput>,
    ) -> Result<Vec<SwarmMember>> {
        if inputs.is_empty() {
            bail!("sharded worker spawn requires at least one worker");
        }
        let snap = self.manager.get_swarm_meta(swarm_id)?;
        let requested_cap = inputs.iter().filter_map(|i| i.max_members).next();
        let max_members = configured_max_members(
            (!snap.root_dir.trim().is_empty()).then_some(snap.root_dir.as_str()),
            requested_cap,
        );
        let live_count = snap
            .workers
            .iter()
            .filter(|m| {
                m.is_live() && (m.name == "coordinator" || m.state == SwarmMemberState::Working)
            })
            .count();
        if live_count + inputs.len() > max_members as usize {
            bail!(
                "Swarm member limit reached ({live_count} active + {} requested > {max_members}). Wait for workers to finish, kill one, or raise orchestrator.swarmMaxMembers.",
                inputs.len()
            );
        }

        let mut seen = HashSet::new();
        for input in &inputs {
            let handle = crate::swarm_board::validate_handle(&input.name)?;
            if !seen.insert(handle.clone()) {
                bail!("duplicate worker name '@{handle}' in sharded spawn");
            }
            if snap
                .workers
                .iter()
                .any(|m| m.name == handle && m.is_live())
            {
                bail!("worker '@{handle}' already exists in swarm '{swarm_id}'");
            }
            if input.brief.trim().is_empty() {
                bail!("worker '@{handle}' brief cannot be empty");
            }
        }

        let mut spawned = Vec::with_capacity(inputs.len());
        for input in inputs {
            match self.spawn_worker(swarm_id, input) {
                Ok(member) => spawned.push(member),
                Err(err) => {
                    for prior in &spawned {
                        let _ = self.manager.kill_worker_if_member_id_then(
                            swarm_id,
                            &prior.name,
                            &prior.id,
                            |member| self.stop_worker(member),
                        );
                    }
                    return Err(err);
                }
            }
        }
        Ok(spawned)
    }

    /// Permanently kill a worker, cancel any active turn on its bound tab, and clean up its worktree.
    /// The turn is stopped before the worktree is checked, so the worker cannot write there
    /// after the check found it empty.
    pub fn kill_worker(&self, swarm_id: &str, name: &str) -> Result<SwarmMember> {
        self.kill_worker_reported(swarm_id, name).map(|killed| killed.member)
    }

    /// [`Self::kill_worker`], saying which worktree was kept: one whose worker could not be
    /// stopped, or did not exit within [`WORKER_EXIT_WAIT`], is never removed.
    pub fn kill_worker_reported(&self, swarm_id: &str, name: &str) -> Result<KilledWorker> {
        let handle = normalize_handle(name);
        if handle == "coordinator" {
            bail!("cannot kill the swarm coordinator");
        }
        self.manager.kill_worker_then(swarm_id, &handle, |member| self.stop_worker(member))
    }

    /// Stop an agent a device started for a worker that was taken off the swarm meanwhile. When
    /// the device does not answer, it is stopped once it does, as for any killed worker.
    fn stop_unowned_worker(
        &self,
        dispatcher: &dyn SwarmRemoteDispatcher,
        swarm_id: &str,
        member_id: &str,
        binding: &RemoteWorkerBinding,
    ) {
        let (sid, tid) = (binding.session_id.as_str(), binding.tab_id.as_str());
        let Err(err) = dispatcher.cancel_remote_turn(&binding.machine_target, sid, tid) else {
            return;
        };
        match self
            .manager
            .remember_unstopped_worker(swarm_id, member_id, sid, tid, binding.machine_target.clone())
        {
            Ok(true) => log::warn!("a remote worker nobody owns could not be stopped yet: {err:#}"),
            Ok(false) => log::warn!("a remote worker nobody owns could not be stopped, and will not be: {err:#}"),
            Err(save) => log::warn!("a remote worker nobody owns could not be stopped ({err:#}), nor remembered: {save:#}"),
        }
    }

    /// The device did not start the new provider's agent, and the old one is stopped by then.
    /// Its chat is still there and a message starts it again, so the worker is parked: left
    /// as working, no message would ever be sent to it. Returns the error that says so.
    fn keep_after_failed_switch(&self, swarm_id: &str, member: &SwarmMember, err: anyhow::Error) -> anyhow::Error {
        if member.wake_mode == SwarmWakeMode::Working {
            if let Err(park) = self.manager.on_turn_finished(swarm_id, &member.name, SwarmTurnOutcome::Completed) {
                log::warn!("park '@{}' after a failed provider switch: {park:#}", member.name);
            }
        }
        anyhow!(
            "the new agent did not start on the device: {err:#}. '@{name}' was stopped and keeps its earlier chat and provider: post to @{name} to let it go on, or switch again",
            name = member.name
        )
    }

    /// Stop a killed worker's agent and wait for it to end; why it may still run otherwise.
    fn stop_worker(&self, member: &SwarmMember) -> std::result::Result<(), String> {
        let Some((sid, tid)) = member.session_id.as_deref().zip(member.tab_id.as_deref()) else {
            return Ok(());
        };
        if !member.machine_target.kind.is_local() {
            let Some(dispatcher) = self.remote_dispatcher() else {
                let why = no_way_to_machines("stop", &member.name);
                log::warn!("killed remote swarm worker '@{}': {why}", member.name);
                return Err(why);
            };
            if let Err(err) = dispatcher.cancel_remote_turn(&member.machine_target, sid, tid) {
                let why = format!("its remote agent could not be stopped: {err:#}");
                log::warn!("killed remote swarm worker '@{}': {why}", member.name);
                return Err(why);
            }
            let deadline = Instant::now() + WORKER_EXIT_WAIT;
            loop {
                if !dispatcher.is_remote_busy(&member.machine_target, sid, tid) {
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    let why = format!(
                        "its remote agent did not exit within {}s",
                        WORKER_EXIT_WAIT.as_secs()
                    );
                    log::warn!("killed remote swarm worker '@{}': {why}", member.name);
                    return Err(why);
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        let why = match self.driver.stop_and_wait(sid, tid, WORKER_EXIT_WAIT) {
            Ok(true) => return Ok(()),
            Ok(false) => format!("its agent did not exit within {}s", WORKER_EXIT_WAIT.as_secs()),
            Err(err) => format!("its agent could not be stopped: {err:#}"),
        };
        log::warn!("killed swarm worker '@{}': {why}", member.name);
        Err(why)
    }

    /// Post a board message and immediately pump wakes for any idle concerned members.
    pub fn post_message_and_pump(
        &self,
        swarm_id: &str,
        author: &str,
        text: String,
        options: PostMessageOptions,
    ) -> Result<SwarmBoardMessage> {
        let message = self
            .manager
            .post_message_with_options(swarm_id, author, text, options)?;
        self.pump(swarm_id);
        Ok(message)
    }

    /// Park a member in `Mentions` or `Anything` mode and pump in case a concurrent message
    /// already matched and the member's tab is idle.
    pub fn park_and_pump(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        mode: SwarmWakeMode,
    ) -> Result<SwarmMember> {
        let member = match self.manager.park(swarm_id, name, since, mode) {
            Ok(member) => member,
            Err(err)
                if format!("{err:#}").contains(crate::swarm_board::ERR_READ_REQUIRED_BEFORE_PARK) =>
            {
                // S8: Only auto-catch-up when there are no unread messages after `since` that
                // mention the member or @all; never silently drop unread messages.
                let unread = self.manager.read_board(swarm_id, Some(since), None, None)?;
                let handle = name.trim().trim_start_matches('@').to_ascii_lowercase();
                let has_unread_for_member = unread.iter().any(|m| {
                    m.sender != handle
                        && (m.mentions.iter().any(|t| t == &handle || t == "all")
                            || mode == SwarmWakeMode::Anything)
                });
                if has_unread_for_member {
                    return Err(err);
                }
                let _ = self.manager.read_for_member(swarm_id, name, since, Some(0))?;
                self.manager.park(swarm_id, name, since, mode)?
            }
            Err(err) => return Err(err),
        };
        self.pump(swarm_id);
        Ok(member)
    }

    /// `swarm_wait`: park `name`, first reading any delivered wake it has not read. When that
    /// read finds messages, the member is not parked and gets them back to act on; calling
    /// again then parks it. Never fails just because `read_board` was skipped.
    pub fn wait_and_pump(
        &self,
        swarm_id: &str,
        name: &str,
        since: u64,
        mode: SwarmWakeMode,
    ) -> Result<SwarmWaitOutcome> {
        if let Some(read) = self.manager.catch_up_before_park(swarm_id, name)? {
            if !read.messages.is_empty() {
                return Ok(SwarmWaitOutcome::Unread(read));
            }
        }
        self.park_and_pump(swarm_id, name, since, mode)
            .map(|member| SwarmWaitOutcome::Parked(Box::new(member)))
    }

    /// Handle completion of a tab's agent turn: auto-parks idle `Working` swarm members
    /// (or halts members that ended without reading a delivered wake) and pumps pending wakes.
    pub fn on_turn_completed(
        &self,
        session_id: &str,
        tab_id: &str,
        err_msg: Option<&str>,
    ) -> Result<Option<SwarmMember>> {
        let outcome = match err_msg {
            Some(err) => SwarmTurnOutcome::Failed(err.to_string()),
            None => SwarmTurnOutcome::Completed,
        };
        self.on_turn_finished(session_id, tab_id, outcome)
    }

    /// [`Self::on_turn_completed`] with the full outcome, so a stopped turn is not a failure.
    ///
    /// The pump that follows skips a member parked quietly (after a stop or a failed wake
    /// turn), so an idle tab is not re-woken in a tight loop. There is no delayed retry: a
    /// wake kept for it goes out with the next pump (a new post or another turn ending),
    /// and its next clean turn rescans for anything still unread.
    pub fn on_turn_finished(
        &self,
        session_id: &str,
        tab_id: &str,
        outcome: SwarmTurnOutcome,
    ) -> Result<Option<SwarmMember>> {
        let Some((swarm_id, member_name)) =
            self.manager.lookup_member_by_tab(session_id, tab_id)
        else {
            return Ok(None);
        };
        if matches!(outcome, SwarmTurnOutcome::SignedOut(_)) {
            if let Some(sign_in) = self.driver.sign_in_of(session_id, tab_id) {
                self.working_sign_ins.lock().unwrap_or_else(|e| e.into_inner()).remove(&sign_in);
            }
            self.manager.hold_signed_out(&swarm_id, &member_name)?;
            let told = self.told_signed_out.lock().unwrap_or_else(|e| e.into_inner()).insert((swarm_id.clone(), member_name.clone()));
            if told && member_name != "coordinator" {
                self.post_for(&swarm_id, &member_name, SIGNED_OUT);
            }
            self.watch_sign_ins();
            // Its place is free for another.
            self.pump(&swarm_id);
            return Ok(None);
        }
        // Cut off, and it goes on by itself: its turn is not over. Should it not go on after all,
        // the end of its timer says so.
        if matches!(outcome, SwarmTurnOutcome::Failed(_)) && self.driver.goes_on_by_itself(session_id, tab_id) {
            self.manager.keep_at_work(&swarm_id, &member_name)?;
            if let Some(until) = self.driver.goes_on_after_limit(session_id, tab_id) {
                self.waits_for_limit(&swarm_id, &member_name, until);
                // Its timer may have ended since it was read, and whoever heard of that saw nobody wait yet.
                if self.driver.goes_on_after_limit(session_id, tab_id).is_none() {
                    self.manager.wait_for_limit(&swarm_id, &member_name, None)?;
                    self.look_again(session_id, tab_id);
                }
            }
            return Ok(None);
        }
        if let Err(err) = self.manager.wait_for_limit(&swarm_id, &member_name, None) {
            log::warn!("note that '@{member_name}' waits for no limit: {err:#}");
        }
        // The same end can be told twice at once; the first takes the worker off, and is posted.
        let reporting = self.report_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.manager.lookup_member_by_tab(session_id, tab_id).is_none() {
            return Ok(None);
        }
        let ended_well = outcome == SwarmTurnOutcome::Completed;
        let failed = matches!(outcome, SwarmTurnOutcome::Failed(_));
        let stopped = matches!(outcome, SwarmTurnOutcome::Stopped { .. });
        // One that called swarm_wait has nothing to say; one whose turn just ended may have forgotten.
        let parked_itself = self
            .manager
            .get_member(&swarm_id, &member_name)?
            .is_some_and(|m| m.wake_mode != SwarmWakeMode::Working);
        if let SwarmTurnOutcome::Failed(why) = &outcome {
            if member_name != "coordinator" {
                if let Err(err) = self.manager.post_message(&swarm_id, &member_name, failed_turn_report(why)) {
                    log::warn!("say that the turn of '@{member_name}' failed: {err:#}");
                }
            }
        }
        let (updated, parked_quietly) = self
            .manager
            .on_turn_finished_detailed(&swarm_id, &member_name, outcome)?;
        if ended_well && !updated.is_live() && member_name != "coordinator" {
            // It never read the message it was woken for, so it is not woken again.
            let report = failed_turn_report("it ended without reading the message it was sent");
            if let Err(err) = self.manager.post_message(&swarm_id, &member_name, report) {
                log::warn!("say that '@{member_name}' was taken off: {err:#}");
            }
        }
        if member_name != "coordinator" && updated.machine_target.kind.is_local() {
            // Nothing posted since it was last sent a message. The line itself counts as its post,
            // so it is said once. With more messages waiting its work is not over yet.
            // Not again until it has posted something itself: the coordinator may answer the line,
            // which wakes the worker, which has nothing to say, and so on without end.
            let told = updated.last_post_seq > 0
                && self
                    .manager
                    .read_board(&swarm_id, None, None, Some(&[updated.last_post_seq]))
                    .is_ok_and(|posts| posts.iter().any(|post| post.text == ENDED_WITHOUT_A_REPORT));
            let silent = ended_well
                && !told
                && updated.is_live()
                && (updated.last_post_seq == 0 || !parked_itself && updated.last_post_seq <= updated.last_nudged_seq)
                && !self.manager.has_unread_wake(&swarm_id, &member_name);
            let line = match (stopped, silent) {
                (true, _) => Some(if updated.is_live() { STOPPED } else { STOPPED_AND_OFF }),
                (false, true) => Some(ENDED_WITHOUT_A_REPORT),
                (false, false) => None,
            };
            if let Some(line) = line {
                self.post_for(&swarm_id, &member_name, line);
            }
        }
        if ended_well || stopped {
            // A turn ran, so the last restart holds it no more.
            if let Err(err) = self.manager.release_held_wake(&swarm_id, &member_name, Some(HeldWakeReason::Restart)) {
                log::warn!("note that '@{member_name}' goes on: {err:#}");
            }
            self.failed_wakes.lock().unwrap_or_else(|e| e.into_inner()).remove(&(swarm_id.clone(), member_name.clone()));
            if ended_well {
                // A person, or another account, let it go on.
                if let Err(err) = self.manager.release_held_wake(&swarm_id, &member_name, Some(HeldWakeReason::SignedOut)) {
                    log::warn!("note that '@{member_name}' is signed in again: {err:#}");
                }
                self.told_signed_out.lock().unwrap_or_else(|e| e.into_inner()).remove(&(swarm_id.clone(), member_name.clone()));
            }
        } else if failed && parked_quietly && self.manager.has_unread_wake(&swarm_id, &member_name) {
            // The coordinator's own turn failed over messages it has not read.
            self.wake_failed(&swarm_id, &member_name, true);
        }
        drop(reporting);
        let mut skip = HashSet::new();
        if parked_quietly {
            skip.insert(updated.name.clone());
        }
        self.pump_skipping(&swarm_id, skip);
        Ok(Some(updated))
    }

    /// A member met its plan's limit and goes on at `until`. Its coordinator is told once, so that it
    /// can give the work to another; what others write to it meanwhile goes out after its turn.
    fn waits_for_limit(&self, swarm_id: &str, name: &str, until: i64) {
        match self.manager.wait_for_limit(swarm_id, name, Some(until)) {
            Ok(true) if name != "coordinator" => self.post_for(swarm_id, name, &limit_line(until)),
            Ok(_) => {}
            Err(err) => log::warn!("note that '@{name}' waits for its limit: {err:#}"),
        }
        // Its place is free for another.
        self.pump(swarm_id);
    }

    /// A turn of this chat ended well, so its sign-in works: whoever was signed out with the same one goes on.
    pub fn sign_in_works(&self, session_id: &str, tab_id: &str) {
        if let Some(sign_in) = self.driver.sign_in_of(session_id, tab_id) {
            self.working_sign_ins.lock().unwrap_or_else(|e| e.into_inner()).insert(sign_in.clone());
            // The chat's own turn is over; what it says of itself is told by the end of that turn.
            self.go_on_signed_in(&sign_in, usize::MAX, Some(tab_id));
        }
    }

    /// Send at most `at_most` members that were signed out with `sign_in` back to work. Returns whether any was
    /// tried: with no place free none is, and [`Self::look_for_sign_ins`] comes back to it.
    fn go_on_signed_in(&self, sign_in: &str, at_most: usize, but: Option<&str>) -> bool {
        let (mut left, mut tried) = (at_most, false);
        for (swarm_id, member) in self.manager.signed_out_members() {
            let Some((sid, tid)) = member.session_id.as_deref().zip(member.tab_id.as_deref()) else { continue };
            if left == 0 || but == Some(tid) || self.driver.sign_in_of(sid, tid).as_deref() != Some(sign_in) || self.driver.is_tab_busy(sid, tid) {
                continue;
            }
            let root = self.manager.swarm_root_dir(&swarm_id).ok().filter(|root| !root.trim().is_empty());
            let through = match self.manager.back_to_work(&swarm_id, &member.name, configured_max_members(root.as_deref(), None) as usize) {
                Ok(Some(through)) => through,
                Ok(None) => continue,
                Err(err) => {
                    log::warn!("set '@{}' to work after a sign-in: {err:#}", member.name);
                    continue;
                }
            };
            tried = true;
            let prompt = if through == 0 { SIGNED_IN_AGAIN.to_string() } else { format!("{SIGNED_IN_AGAIN} {}", local_wake_prompt(&member.name, through)) };
            if let Err(err) = self.driver.send_after_sign_in(sid, tid, prompt) {
                log::warn!("let '@{}' go on after a sign-in: {err:#}", member.name);
                if let Err(err) = self.manager.hold_signed_out(&swarm_id, &member.name) {
                    log::warn!("hold '@{}' again: {err:#}", member.name);
                }
                // It is not started every minute in vain. The next one may do better.
                self.working_sign_ins.lock().unwrap_or_else(|e| e.into_inner()).remove(sign_in);
                continue;
            }
            left -= 1;
        }
        tried
    }

    /// Look for new sign-ins for as long as somebody waits for one.
    fn watch_sign_ins(&self) {
        use std::sync::atomic::Ordering;
        let Some(me) = self.me.get().cloned() else { return };
        if self.watching_sign_ins.swap(true, Ordering::SeqCst) { return }
        let watch = std::thread::Builder::new().name("sign-ins".into()).spawn(move || loop {
            std::thread::sleep(LOOK_FOR_SIGN_INS);
            let Some(host) = me.upgrade() else { return };
            if host.look_for_sign_ins() { continue }
            host.watching_sign_ins.store(false, Ordering::SeqCst);
            // Somebody may have been signed out just now, and found this one still looking.
            if host.manager.signed_out_members().is_empty() || host.watching_sign_ins.swap(true, Ordering::SeqCst) { return }
        });
        if watch.is_err() { self.watching_sign_ins.store(false, Ordering::SeqCst); }
    }

    /// Whether a sign-in was written since it was refused: then one agent tries it, and the others follow
    /// once its turn ends well, or later, as places get free. Returns whether somebody waits.
    fn look_for_sign_ins(&self) -> bool {
        let mut waiting: HashMap<String, (chrono::DateTime<chrono::Utc>, String, String)> = HashMap::new();
        for (_, member) in self.manager.signed_out_members() {
            let Some((sid, tid)) = member.session_id.zip(member.tab_id) else { continue };
            let Some(sign_in) = self.driver.sign_in_of(&sid, &tid) else { continue };
            let since = member.held_wake.and_then(|held| chrono::DateTime::parse_from_rfc3339(&held.since).ok()).map_or_else(chrono::Utc::now, |since| since.to_utc());
            let last = waiting.entry(sign_in).or_insert((since, sid, tid));
            last.0 = last.0.max(since);
        }
        let working = {
            let mut working = self.working_sign_ins.lock().unwrap_or_else(|e| e.into_inner());
            working.retain(|sign_in| waiting.contains_key(sign_in));
            working.clone()
        };
        for (sign_in, (since, sid, tid)) in &waiting {
            if working.contains(sign_in) {
                self.go_on_signed_in(sign_in, usize::MAX, None);
                continue;
            }
            let Some(written) = self.driver.signed_in_at(sid, tid).filter(|at| chrono::DateTime::<chrono::Utc>::from(*at) > *since) else { continue };
            let tried = self.tried_sign_ins.lock().unwrap_or_else(|e| e.into_inner()).get(sign_in) == Some(&written);
            if !tried && self.go_on_signed_in(sign_in, 1, None) {
                self.tried_sign_ins.lock().unwrap_or_else(|e| e.into_inner()).insert(sign_in.clone(), written);
            }
        }
        !waiting.is_empty()
    }

    /// Settle a member whose timer is gone, unless a turn has begun by then.
    fn look_again(&self, session_id: &str, tab_id: &str) {
        let Some(me) = self.me.get().cloned() else { return };
        let (sid, tid) = (session_id.to_string(), tab_id.to_string());
        std::thread::spawn(move || {
            std::thread::sleep(MESSAGE_STARTS_WITHIN);
            if let Some(host) = me.upgrade() { host.did_not_go_on(&sid, &tid, LIMIT_NOT_OVER); }
        });
    }

    /// The timer of a chat that waits for its plan's limit was set, moved, or came to an end.
    pub fn limit_timer(self: &Arc<Self>, entry: &AutoResumeEntry) {
        let host = Arc::clone(self);
        let entry = entry.clone();
        std::thread::spawn(move || {
            let (sid, tid) = (&entry.session_id, &entry.tab_id);
            let Some((swarm_id, name)) = host.manager.lookup_member_by_tab(sid, tid) else { return };
            // Only one that was seen to wait: until its turn's end is told, it is at work.
            let waits = host
                .manager
                .get_member(&swarm_id, &name)
                .ok()
                .flatten()
                .is_some_and(|m| m.limit_until.is_some());
            if !waits || entry.status == AutoResumeStatus::Dispatching { return; }
            let until = host.driver.goes_on_after_limit(sid, tid);
            if let Err(err) = host.manager.wait_for_limit(&swarm_id, &name, until) {
                log::warn!("note how long '@{name}' waits for its limit: {err:#}");
            }
            if until.is_none() && matches!(entry.status, AutoResumeStatus::Cancelled | AutoResumeStatus::Failed) {
                host.cut_off_timer(&entry);
            }
        });
    }

    /// Post `line` for a member, without counting what it has not read as read.
    fn post_for(&self, swarm_id: &str, name: &str, line: &str) {
        let options = PostMessageOptions { tags: vec![crate::swarm_board::REMOTE_RELAY_TAG.to_string()], ..Default::default() };
        if let Err(err) = self.manager.post_message_with_options(swarm_id, name, line, options) {
            log::warn!("say how the turn of '@{name}' ended: {err:#}");
        }
    }

    /// Waking `name` failed: try again later, and after the last try say so, once. `turn` when the
    /// message arrived and the turn it started failed. Returns whether something was said now.
    ///
    /// A try that was reported as failed may have arrived all the same. Before each new one the
    /// member's read mark is asked, and the pump asks whether its chat is busy, so what arrived is
    /// not sent again; in between, a member here is only told once more to read the board.
    fn wake_failed(&self, swarm_id: &str, name: &str, turn: bool) -> bool {
        let (again, waits, next) = {
            let mut failed = self.failed_wakes.lock().unwrap_or_else(|e| e.into_inner());
            let tries = failed.entry((swarm_id.to_string(), name.to_string())).or_default();
            let again = tries.counted > 0;
            let mut next = None;
            if tries.next.is_none() {
                if let Some(&after) = WAKE_RETRY_AFTER.get(tries.counted) {
                    let id = uuid::Uuid::new_v4();
                    tries.next = Some(id);
                    next = Some((id, after));
                }
                tries.counted += 1;
            }
            (again, tries.next.is_some(), next)
        };
        if turn && again {
            self.manager.forgive_failed_turn(swarm_id, name);
        }
        if let (Some((id, after)), Some(me)) = (next, self.me.get().cloned()) {
            let (swarm_id, name) = (swarm_id.to_string(), name.to_string());
            std::thread::spawn(move || {
                std::thread::sleep(after);
                if let Some(host) = me.upgrade() {
                    host.wake_is_due(&swarm_id, &name, id);
                }
            });
        }
        if waits {
            return false;
        }
        match self.manager.hold_wake(swarm_id, name, HeldWakeReason::Undelivered) {
            // The coordinator cannot be told that it does not wake; its row on the board says it.
            Ok(Some(_)) if name != "coordinator" => {
                let text = format!(
                    "@coordinator {name} could not be woken in {} tries, so a message for it still waits. Look at its chat, or give its task to another worker.",
                    WAKE_RETRY_AFTER.len() + 1
                );
                if let Err(err) = self.manager.post_message(swarm_id, HOST_HANDLE, text) {
                    log::warn!("say that '@{name}' could not be woken: {err:#}");
                }
                true
            }
            Ok(_) => false,
            Err(err) => {
                log::warn!("note that '@{name}' could not be woken: {err:#}");
                false
            }
        }
    }

    /// The time of the timed try `id` has come. Nothing is done when `name` was woken since.
    fn wake_is_due(&self, swarm_id: &str, name: &str, id: uuid::Uuid) -> usize {
        let due = {
            let failed = self.failed_wakes.lock().unwrap_or_else(|e| e.into_inner());
            failed.get(&(swarm_id.to_string(), name.to_string())).is_some_and(|tries| tries.next == Some(id))
        };
        if due { self.try_wake_again(swarm_id, name) } else { 0 }
    }

    /// Send what `name` has still not read. Returns the number of wakes delivered.
    fn try_wake_again(&self, swarm_id: &str, name: &str) -> usize {
        if let Some(tries) = self.failed_wakes.lock().unwrap_or_else(|e| e.into_inner()).get_mut(&(swarm_id.to_string(), name.to_string())) {
            tries.next = None;
        }
        match self.manager.requeue_unread(swarm_id, name) {
            Ok(true) => self.pump(swarm_id),
            Ok(false) => 0,
            Err(err) => {
                log::warn!("wake '@{name}' again: {err:#}");
                0
            }
        }
    }

    /// Say, once for each wait, that messages wait because enough members are at work. Returns
    /// whether something was said now.
    fn tell_waiting_for_a_place(&self, swarm_id: &str, max_members: usize, idle: &HashSet<String>) -> bool {
        let mut said = false;
        for name in self.manager.waiting_for_a_place(swarm_id, max_members) {
            if !idle.contains(&name) {
                continue;
            }
            let sender = match self.manager.hold_wake(swarm_id, &name, HeldWakeReason::NoPlace) {
                Ok(Some(sender)) => sender,
                Ok(None) => continue,
                Err(err) => {
                    log::warn!("note that '@{name}' waits for a place: {err:#}");
                    continue;
                }
            };
            // The waiting one's name without the @: that would be a mention of it.
            let text = format!("@{sender} Your message for {name} waits: {max_members} members are at work, as many as may be at once. It goes out when one of them ends its turn.");
            if let Err(err) = self.manager.post_message(swarm_id, HOST_HANDLE, text) {
                log::warn!("say that '@{name}' waits for a place: {err:#}");
            }
            said = true;
        }
        said
    }

    /// The timer of a turn that was cut off, in any chat, was set or came to an end.
    pub fn cut_off_timer(self: &Arc<Self>, entry: &AutoResumeEntry) {
        let host = Arc::clone(self);
        let (sid, tid) = (entry.session_id.clone(), entry.tab_id.clone());
        let line = match (entry.status, entry.cancel_reason.as_deref()) {
            (AutoResumeStatus::Armed, _) => {
                std::thread::spawn(move || host.goes_on_soon(&sid, &tid));
                return;
            }
            (AutoResumeStatus::Cancelled, Some("user_cancelled" | "session_stopped" | "tab_closed")) => STOPPED,
            (AutoResumeStatus::Cancelled | AutoResumeStatus::Failed, _) => match entry.cut_off.as_ref().map(|cut_off| cut_off.cause) {
                Some(Cause::Disconnected) => LOST_CONNECTION,
                Some(Cause::Restarted) => CUT_OFF,
                None => LIMIT_NOT_OVER,
            },
            // Sent, it is a turn like any other. Out of tries, its end is told where it is seen.
            _ => return,
        };
        let message = turn_may_follow(entry.cancel_reason.as_deref());
        std::thread::spawn(move || {
            if message {
                std::thread::sleep(MESSAGE_STARTS_WITHIN);
            } else {
                let until = Instant::now() + STOPS_WITHIN;
                while host.driver.is_tab_busy(&sid, &tid) && Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
            // Right after a start, settling may have passed it already, or tell of it itself.
            let until = Instant::now() + SETTLE_AFTER + TAKEN_UP_WITHIN;
            while host.settling.load(std::sync::atomic::Ordering::SeqCst) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(250));
            }
            host.did_not_go_on(&sid, &tid, line);
        });
    }

    /// A member's turn was cut off and goes on by itself.
    fn goes_on_soon(&self, session_id: &str, tab_id: &str) {
        let Some((swarm_id, name)) = self.manager.lookup_member_by_tab(session_id, tab_id) else { return };
        if let Err(err) = self.manager.keep_at_work(&swarm_id, &name) {
            log::warn!("keep '@{name}' at work until it goes on: {err:#}");
        }
    }

    /// A member that was to go on by itself does not. It stands at work with no turn, where no
    /// message would reach it: park it, and say `line` for it, once.
    fn did_not_go_on(&self, session_id: &str, tab_id: &str, line: &str) {
        let Some((swarm_id, name)) = self.manager.lookup_member_by_tab(session_id, tab_id) else { return };
        let reporting = self.report_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.driver.is_tab_busy(session_id, tab_id) || self.driver.goes_on_by_itself(session_id, tab_id) {
            return;
        }
        match self.manager.park_cut_off(&swarm_id, &name, true) {
            Ok(true) => {
                // Its row speaks of a start of the app.
                if line != CUT_OFF {
                    if let Err(err) = self.manager.release_held_wake(&swarm_id, &name, Some(HeldWakeReason::Restart)) {
                        log::warn!("note why '@{name}' stands still: {err:#}");
                    }
                }
                if name != "coordinator" {
                    self.post_for(&swarm_id, &name, line);
                }
            }
            Ok(false) => {}
            Err(err) => log::warn!("park '@{name}', which does not go on: {err:#}"),
        }
        drop(reporting);
        // Not itself: whoever stopped it does not want it at work again at once.
        let mut skip = self.held_since_restart(&swarm_id);
        skip.insert(name);
        self.pump_skipping(&swarm_id, skip);
    }

    /// [`Self::settle_after_restart`] once agents that outlived the start are known again, and it
    /// is known which cut-off turns go on by themselves: then the sender of `taken_up` is dropped.
    pub fn settle_after_restart_soon(&self, taken_up: std::sync::mpsc::Receiver<()>) {
        let Some(me) = self.me.get().cloned() else { return };
        self.settling.store(true, std::sync::atomic::Ordering::SeqCst);
        std::thread::spawn(move || {
            std::thread::sleep(SETTLE_AFTER);
            let _ = taken_up.recv_timeout(TAKEN_UP_WITHIN);
            if let Some(host) = me.upgrade() {
                host.settle_after_restart();
            }
        });
    }

    /// Put right the members on this computer that stood at work, or were being woken, when the
    /// runtime ended: nothing else tells their coordinator, and no message would reach them.
    ///
    /// One that goes on by itself stays at work and is not told: its turn is not over. Nobody else
    /// is woken. Their rows say it, and what waits goes out once a person writes.
    pub fn settle_after_restart(&self) {
        for swarm in self.manager.list_swarms() {
            let swarm_id = swarm.swarm_id;
            let on_their_way: HashSet<String> =
                self.manager.take_uncertain_deliveries(&swarm_id).into_iter().map(|wake| wake.member).collect();
            if swarm.superseded_by.is_some() {
                continue;
            }
            let Ok(snap) = self.manager.get_swarm_meta(&swarm_id) else { continue };
            let mut cut_off = false;
            let mut coordinator_goes_on = false;
            for member in snap.workers.iter().filter(|m| m.is_live() && m.machine_target.kind.is_local()) {
                let Some((sid, tid)) = member.session_id.as_deref().zip(member.tab_id.as_deref()) else { continue };
                let at_work = member.wake_mode == SwarmWakeMode::Working;
                let waited = on_their_way.contains(&member.name) || self.manager.has_unread_wake(&swarm_id, &member.name);
                if !(at_work || waited) || self.driver.is_tab_busy(sid, tid) {
                    continue;
                }
                if self.driver.goes_on_by_itself(sid, tid) {
                    coordinator_goes_on |= member.name == "coordinator";
                    // What it has not read comes after that turn.
                    let kept = if at_work {
                        self.manager.keep_at_work(&swarm_id, &member.name)
                    } else {
                        self.manager.requeue_unread(&swarm_id, &member.name).map(|_| ())
                    };
                    if let Err(err) = kept {
                        log::warn!("keep '@{}' at work until it goes on: {err:#}", member.name);
                    }
                    continue;
                }
                let recent = active_within(member, chrono::Utc::now(), CUT_OFF_WITHIN_HOURS);
                let done = if at_work {
                    self.manager.park_cut_off(&swarm_id, &member.name, recent)
                } else if recent {
                    self.manager
                        .requeue_unread(&swarm_id, &member.name)
                        .and_then(|waits| self.manager.hold_wake(&swarm_id, &member.name, HeldWakeReason::Restart).map(|_| waits))
                } else {
                    Ok(false)
                };
                match done {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(err) => {
                        log::warn!("put '@{}' right after a restart: {err:#}", member.name);
                        continue;
                    }
                }
                if at_work && recent && member.name != "coordinator" {
                    self.post_for(&swarm_id, &member.name, CUT_OFF);
                    cut_off = true;
                }
            }
            if cut_off && !coordinator_goes_on {
                // The line waits for it. One that outlived the start and works reads it by itself.
                if let Err(err) = self.manager.hold_wake(&swarm_id, "coordinator", HeldWakeReason::Restart) {
                    log::warn!("note what waits for the coordinator of '{swarm_id}': {err:#}");
                }
            }
        }
        self.settling.store(false, std::sync::atomic::Ordering::SeqCst);
        if !self.manager.signed_out_members().is_empty() { self.watch_sign_ins(); }
    }

    /// The permission mode of the coordinator's tab, which a worker on another device starts in.
    /// Refused when it cannot be read: the device's own default may ask for nothing.
    fn coordinator_permission_mode(&self, swarm_id: &str) -> Result<String> {
        let tab = self
            .manager
            .get_member(swarm_id, "coordinator")?
            .and_then(|c| c.session_id.zip(c.tab_id))
            .and_then(|(sid, tid)| self.driver.tab_meta(&sid, &tid).ok());
        match tab {
            // A tab that names no mode gives its worker the one that asks for everything.
            Some(tab) => Ok(tab.permission_mode.unwrap_or_else(|| "manual".to_string())),
            None => bail!("a worker on another device starts in its coordinator's permission mode, and this swarm's coordinator has no open chat to take it from"),
        }
    }

    /// A device answers again: stop the workers killed while it was away, then deliver what
    /// waits for the ones on it. Returns the number of wakes delivered.
    pub fn resume_remote_workers(&self) -> usize {
        let swarms: Vec<SwarmMeta> = self
            .manager
            .list_swarms()
            .into_iter()
            .filter_map(|swarm| self.manager.get_swarm_meta(&swarm.swarm_id).ok())
            .filter(|meta| {
                meta.workers
                    .iter()
                    .any(|m| !m.machine_target.kind.is_local() && (m.is_live() || m.stop_pending))
            })
            .collect();
        // Each swarm on a thread of its own: a device that hangs holds up its own swarm only.
        std::thread::scope(|scope| {
            let resuming: Vec<_> = swarms
                .iter()
                .map(|meta| scope.spawn(move || self.resume_swarm(meta)))
                .collect();
            resuming.into_iter().map(|swarm| swarm.join().unwrap_or(0)).sum()
        })
    }

    fn resume_swarm(&self, snap: &SwarmMeta) -> usize {
        for member in snap.workers.iter().filter(|m| m.stop_pending) {
            let late = killed_long_ago(member, chrono::Utc::now());
            if !late && self.stop_worker(member).is_err() {
                continue;
            }
            // Before the line: it is written once, whatever happens to it.
            if let Err(err) = self.manager.set_stop_pending(&snap.swarm_id, &member.id, false) {
                log::warn!("record the stop of '@{}': {err:#}", member.name);
                continue;
            }
            if late {
                // Its name without the @: that would be a mention, and wake others whose names
                // begin with it.
                let text = format!(
                    "The worker {} was taken off more than an hour ago, while its device was away. Nothing was stopped there now, since somebody may have gone on in that chat. If its work still runs, stop it there.",
                    member.name
                );
                if let Err(err) = self.manager.post_message(&snap.swarm_id, HOST_HANDLE, text) {
                    log::warn!("say that '@{}' was not stopped: {err:#}", member.name);
                }
            }
        }
        self.pump_skipping(&snap.swarm_id, self.held_since_restart(&snap.swarm_id))
    }

    /// The members on this computer that a start of the app must not set to work. A device that
    /// connects, or a report that came from one meanwhile, is no person who writes.
    fn held_since_restart(&self, swarm_id: &str) -> HashSet<String> {
        let settling = self.settling.load(std::sync::atomic::Ordering::SeqCst);
        let Ok(snap) = self.manager.get_swarm_meta(swarm_id) else { return HashSet::new() };
        snap.workers
            .into_iter()
            .filter(|m| m.machine_target.kind.is_local())
            .filter(|m| settling || m.held_wake.as_ref().is_some_and(|held| held.reason == HeldWakeReason::Restart))
            .map(|m| m.name)
            .collect()
    }

    /// A person writes in a member's own chat: it goes on, whatever held it. What waits for it
    /// arrives after that turn.
    pub fn person_wrote(&self, session_id: &str, tab_id: &str) {
        let Some((swarm_id, name)) = self.manager.lookup_member_by_tab(session_id, tab_id) else { return };
        // Right after a start it may still stand at the turn that was cut off. This turn would then
        // be taken for that one, and a worker that ends it with the old message unread be taken off.
        if self.settling.load(std::sync::atomic::Ordering::SeqCst) && !self.driver.is_tab_busy(session_id, tab_id) {
            if let Err(err) = self.manager.park_cut_off(&swarm_id, &name, true) {
                log::warn!("put '@{name}' right before a person's message: {err:#}");
            }
        }
        if let Err(err) = self.manager.release_held_wake(&swarm_id, &name, None) {
            log::warn!("note that '@{name}' goes on: {err:#}");
        }
    }

    /// Say on the board, once, that what waits for `name` cannot reach it. Nobody would know
    /// otherwise: the coordinator waits for an answer to a message that was never read. Returns
    /// whether it was said now.
    fn tell_unreachable(&self, swarm_id: &str, name: &str, tab_id: &str, target: &SwarmMachineTarget, state: RemoteTabState) -> bool {
        let key = (swarm_id.to_string(), tab_id.to_string());
        let mut told = self.told_unreachable.lock().unwrap_or_else(|e| e.into_inner());
        let device = target.label.as_deref().map(str::trim).filter(|label| !label.is_empty()).unwrap_or("its device");
        // The worker's name without the @: that would be a mention of it.
        let text = match state {
            RemoteTabState::Free | RemoteTabState::Busy => {
                told.remove(&key);
                return false;
            }
            RemoteTabState::Away => format!("@coordinator A message for {name} waits: {device} does not answer. It goes out when the device is back."),
            RemoteTabState::Asleep => format!("@coordinator The cloud VM of {name} is asleep. The message for {name} waits until somebody starts it."),
            RemoteTabState::Gone => format!("@coordinator A message for {name} cannot arrive: its chat is closed on {device}, or no longer shared with this computer. Take it off the team, or add another worker for its task."),
        };
        if told.insert(key, state) == Some(state) {
            return false;
        }
        drop(told);
        if let Err(err) = self.manager.post_message(swarm_id, HOST_HANDLE, text) {
            log::warn!("say that '@{name}' cannot be reached: {err:#}");
        }
        true
    }

    /// Event-driven wake pump: leases coalesced wakes for idle bound members in deterministic
    /// name order, dispatches the wake prompt, and acknowledges or re-queues each lease.
    ///
    /// Returns the number of wakes successfully delivered in this pass.
    pub fn pump(&self, swarm_id: &str) -> usize {
        self.pump_skipping_detailed(swarm_id, HashSet::new()).0.len()
    }

    /// Detailed wake pump returning `(delivered_members, deferred_or_failed_members)`
    /// so remote transport wake tracking acknowledges ONLY genuinely delivered recipients.
    pub fn pump_detailed(&self, swarm_id: &str) -> (Vec<String>, Vec<String>) {
        self.pump_skipping_detailed(swarm_id, HashSet::new())
    }

    /// Post a message to `swarm_id` and return the committed message plus each pending
    /// wake recipient paired with its actual pending sequence number BEFORE pumping, so
    /// callers can register in-flight wakes atomically against each worker's real sequence.
    pub fn post_message_for_tracked_pump(
        &self,
        swarm_id: &str,
        author: &str,
        text: String,
        opts: crate::swarm_board::PostMessageOptions,
    ) -> Result<(crate::swarm_board::SwarmBoardMessage, Vec<(String, u64)>)> {
        let message = self
            .manager
            .post_message_with_options(swarm_id, author, text, opts)?;
        let pending_members = self.manager.pending_wake_sequences(swarm_id);
        Ok((message, pending_members))
    }

    /// [`Self::pump`] that leaves the named members' wakes queued for a later pass.
    fn pump_skipping(&self, swarm_id: &str, skip: HashSet<String>) -> usize {
        self.pump_skipping_detailed(swarm_id, skip).0.len()
    }

    fn pump_skipping_detailed(&self, swarm_id: &str, skip: HashSet<String>) -> (Vec<String>, Vec<String>) {
        let pump_lock = self
            .pump_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(swarm_id.to_string())
            .or_default()
            .clone();
        let _guard = pump_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut delivered_members: Vec<String> = Vec::new();
        let mut failed_this_pass = skip;
        let team = self.manager.get_swarm_meta(swarm_id).ok();
        let signed_out: HashSet<String> =
            team.iter().flat_map(|team| &team.workers).filter(|m| m.is_signed_out()).map(|m| m.name.clone()).collect();
        let root_for_cap = team.map(|team| team.root_dir).filter(|root| !root.trim().is_empty());
        // A finished worker woken again runs again, so it needs a slot under the cap.
        let max_members = configured_max_members(root_for_cap.as_deref(), None) as usize;

        loop {
            // Read before the board's lock is taken: a turn that ends holds its tab's lock
            // while it looks its member up on the board.
            let dispatcher = self.remote_dispatcher();
            let pending_targets = self.manager.pending_wake_targets(swarm_id);
            let mut target_by_member: HashMap<String, SwarmMachineTarget> =
                HashMap::with_capacity(pending_targets.len());
            let mut idle: HashSet<String> = HashSet::new();
            let mut told = false;
            for (name, sid, tid, target) in pending_targets {
                let busy = if signed_out.contains(&name) {
                    // Refused again, it would read nothing. Its row counts what waits.
                    if let Err(err) = self.manager.hold_wake(swarm_id, &name, HeldWakeReason::SignedOut) {
                        log::warn!("note what waits for '@{name}': {err:#}");
                    }
                    true
                } else if target.kind.is_local() {
                    // A message now would take the place of the turn that goes on by itself.
                    self.driver.is_tab_busy(&sid, &tid) || self.driver.goes_on_by_itself(&sid, &tid)
                } else if let Some(ref d) = dispatcher {
                    let state = d.remote_tab_state(&target, &sid, &tid);
                    told |= self.tell_unreachable(swarm_id, &name, &tid, &target, state);
                    state != RemoteTabState::Free
                } else {
                    false
                };
                target_by_member.insert(name.clone(), target);
                if busy {
                    // Track busy/deferred recipients so transport wake recovery never drops them.
                    failed_this_pass.insert(name);
                } else if !failed_this_pass.contains(&name) {
                    idle.insert(name);
                }
            }
            if told {
                // What was said can wake the coordinator: look at who waits again.
                continue;
            }
            let wake = self
                .manager
                .take_wake_within(swarm_id, max_members, |member| idle.contains(&member.name));

            let Some(mut wake) = wake else {
                if self.tell_waiting_for_a_place(swarm_id, max_members, &idle) {
                    continue;
                }
                break;
            };
            let pending_through = wake.through;

            let Some((sid, tid)) = wake.session_id.clone().zip(wake.tab_id.clone()) else {
                let _ = self.manager.ack_wake(swarm_id, &wake, false);
                failed_this_pass.insert(wake.member);
                continue;
            };

            let target = target_by_member
                .remove(&wake.member)
                .or_else(|| self.manager.member_machine_target(swarm_id, &wake.member))
                .unwrap_or_default();
            let dispatch_result = if target.kind.is_local() {
                self.driver.send_swarm_wake(&sid, &tid, local_wake_prompt(&wake.member, wake.through))
            } else if let Some(ref d) = dispatcher {
                // Remote workers do not share the coordinator's local board store, so peek
                // their scoped unread messages WITHOUT advancing `last_read_seq`; commit the
                // delivered range only after dispatch succeeds.
                let (member_id, since_seq) = self
                    .manager
                    .member_cursor(swarm_id, &wake.member)
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                match self.manager.begin_remote_wake(swarm_id, &member_id, &tid, since_seq, wake.through) {
                    Ok(through) => wake.through = through,
                    Err(err) => log::warn!("record what is sent to '@{}': {err:#}", wake.member),
                }
                let remote_prompt = match self.manager.peek_for_member(swarm_id, &wake.member, since_seq, wake.through, usize::MAX) {
                    Ok(messages) if !messages.is_empty() => {
                        // Named and counted as read only as far as it really goes.
                        let (prompt, reached) = remote_wake_prompt(&wake.member, &messages, wake.through);
                        wake.through = reached;
                        prompt
                    }
                    _ => wake_prompt(wake.through),
                };
                let delivery = format!("{swarm_id} {member_id} {since_seq}-{}", wake.through);
                d.send_remote_wake(&target, &sid, &tid, remote_prompt, &delivery)
            } else {
                Err(anyhow!(
                    "{}",
                    no_way_to_machines("send a message to", &wake.member)
                ))
            };
            match dispatch_result {
                Ok(()) => {
                    if !target.kind.is_local() {
                        // Through the wake itself: a message it was woken for can be one it may no
                        // longer see, and would else count as unread when its turn ends.
                        let _ = self.manager.advance_read_cursor(swarm_id, &wake.member, wake.through);
                    }
                    if let Err(err) = self.manager.ack_wake(swarm_id, &wake, true) {
                        log::warn!(
                            "swarm ack_wake(true) failed for '@{}' in '{swarm_id}': {err:#}",
                            wake.member
                        );
                        failed_this_pass.insert(wake.member);
                    } else {
                        if wake.member != "coordinator" {
                            self.failed_wakes.lock().unwrap_or_else(|e| e.into_inner()).remove(&(swarm_id.to_string(), wake.member.clone()));
                        }
                        delivered_members.push(wake.member);
                    }
                }
                Err(err) => {
                    log::warn!(
                        "swarm wake dispatch failed for '@{}': {err:#}",
                        wake.member
                    );
                    let _ = self.manager.update_host_stats(swarm_id, |stats| {
                        stats.errors.push(format!(
                            "wake dispatch failed for '@{}': {err:#}",
                            wake.member
                        ));
                    });
                    // All that waits, not only what was sent.
                    wake.through = pending_through;
                    let _ = self.manager.ack_wake(swarm_id, &wake, false);
                    self.wake_failed(swarm_id, &wake.member, false);
                    failed_this_pass.insert(wake.member);
                }
            }
        }

        let mut failed_list: Vec<String> = failed_this_pass.into_iter().collect();
        failed_list.sort();
        (delivered_members, failed_list)
    }

    /// Dispatch a typed `runtime.session.swarm` operation (shared by desktop Tauri IPC
    /// and headless runtime control calls).
    pub fn dispatch_runtime_call(
        &self,
        operation: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value> {
        use serde_json::{from_value, to_value};
        match operation {
            "create" => {
                let title = params["title"]
                    .as_str()
                    .ok_or_else(|| anyhow!("title is required"))?;
                let goal = params["goal"]
                    .as_str()
                    .ok_or_else(|| anyhow!("goal is required"))?;
                let root_dir = match params["rootDir"].as_str().map(str::trim).unwrap_or_default() {
                    "" => String::new(),
                    raw => crate::swarm_board::validated_swarm_root(raw, None)?,
                };
                let coordinator_agent = params["coordinatorAgent"]
                    .as_str()
                    .map(str::to_owned);
                let coordinator_model = params["coordinatorModel"]
                    .as_str()
                    .map(str::to_owned);
                let coordinator_effort = params["coordinatorEffort"]
                    .as_str()
                    .map(str::to_owned);
                let session_id = params["sessionId"].as_str().map(str::to_owned);
                let tab_id = params["tabId"].as_str().map(str::to_owned);
                let new_task = params["newTask"].as_bool().unwrap_or(false);
                let force = params["force"].as_bool().unwrap_or(false);
                let snap = match (
                    session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                    tab_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                ) {
                    (Some(s), Some(t)) if new_task => self.start_new_task_coordinator(
                        s,
                        t,
                        root_dir,
                        title,
                        goal,
                        coordinator_model.clone(),
                        force,
                    )?,
                    (Some(s), Some(t)) => self.manager.register_or_get_coordinator(
                        s,
                        t,
                        root_dir,
                        title,
                        goal,
                        coordinator_model.clone(),
                    )?,
                    _ => self.manager.create_swarm_with_options(
                        title,
                        goal,
                        root_dir,
                        coordinator_model.clone(),
                        session_id,
                        tab_id,
                    )?,
                };
                if coordinator_agent.is_some() || coordinator_effort.is_some() {
                    let _ = self.manager.switch_model_with_options(
                        &snap.swarm_id,
                        "coordinator",
                        coordinator_model,
                        coordinator_agent,
                        coordinator_effort,
                    )?;
                }
                // The team this tab already leads may have a long board.
                Ok(to_value(self.manager.get_swarm_page(&snap.swarm_id, None, crate::swarm_board::BOARD_PAGE_BYTES)?)?)
            }
            "remoteTurnCompleted" => {
                let session_id = params["sessionId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("sessionId is required"))?;
                let tab_id = params["tabId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("tabId is required"))?;
                let summary = params["summary"].as_str();
                let failed = params["failed"].as_bool().unwrap_or(false);
                let error = params["error"].as_str();
                let turn_seq = params["turnSeq"].as_u64();
                let relayed = self.notify_remote_turn_completed(
                    session_id,
                    tab_id,
                    summary,
                    failed,
                    error,
                    turn_seq,
                )?;
                Ok(to_value(serde_json::json!({
                    "relayed": relayed.is_some(),
                    "result": relayed,
                }))?)
            }
            "resumeRemoteWorkers" => {
                Ok(serde_json::json!({ "delivered": self.resume_remote_workers() }))
            }
            "list" => {
                let list: Vec<SwarmSummary> = self.manager.list_swarms();
                Ok(to_value(list)?)
            }
            "getSnapshot" | "get" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let snap: SwarmSnapshot = if params["withMessages"].as_bool() == Some(false) {
                    self.manager.get_swarm_team(swarm_id)?
                } else {
                    self.manager.get_swarm_page(swarm_id, params["before"].as_u64(), crate::swarm_board::BOARD_PAGE_BYTES)?
                };
                Ok(to_value(snap)?)
            }
            "addWorker" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let workspace_mode: Option<SwarmWorkspaceMode> =
                    match params.get("workspaceMode") {
                        Some(v) if !v.is_null() => Some(from_value(v.clone())?),
                        _ => None,
                    };
                let machine_target: Option<SwarmMachineTarget> = match params
                    .get("machineTarget")
                    .or_else(|| params.get("machine_target"))
                    .or_else(|| params.get("machine"))
                {
                    Some(v) if !v.is_null() => Some(parse_machine_target_value(v)?),
                    _ => None,
                };
                let input = SpawnWorkerInput {
                    name: params["name"]
                        .as_str()
                        .ok_or_else(|| anyhow!("name is required"))?
                        .to_string(),
                    role: params["role"].as_str().map(str::to_owned),
                    agent: params
                        .get("agent")
                        .or_else(|| params.get("harness"))
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                    model: params["model"].as_str().map(str::to_owned),
                    effort: params["effort"].as_str().map(str::to_owned),
                    workspace_mode,
                    brief: params["brief"]
                        .as_str()
                        .ok_or_else(|| anyhow!("brief is required"))?
                        .to_string(),
                    machine_target,
                    project: params["project"].as_str().map(str::to_owned),
                    owned_slice: params["ownedSlice"].as_str().map(str::to_owned),
                    thread_id: params["threadId"].as_str().map(str::to_owned),
                    max_members: None,
                    session_id: params["sessionId"].as_str().map(str::to_owned),
                    tab_id: params["tabId"].as_str().map(str::to_owned),
                    cwd: params["cwd"].as_str().map(str::to_owned),
                    base_ref: params["baseRef"].as_str().map(str::to_owned),
                };
                let member = self.spawn_worker(swarm_id, input)?;
                Ok(to_value(member)?)
            }
            "switchModel" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let name = params["name"]
                    .as_str()
                    .ok_or_else(|| anyhow!("name is required"))?;
                let model = params["model"].as_str().map(str::to_owned);
                let agent = params
                    .get("agent")
                    .or_else(|| params.get("harness"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned);
                let effort = params["effort"].as_str().map(str::to_owned);
                let member = self.switch_model(swarm_id, name, model, agent, effort)?;
                Ok(to_value(member)?)
            }
            "postMessage" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let author = params["author"]
                    .as_str()
                    .ok_or_else(|| anyhow!("author is required"))?;
                let text = params["text"]
                    .as_str()
                    .ok_or_else(|| anyhow!("text is required"))?
                    .to_string();
                let tags: Vec<String> = match params.get("tags") {
                    Some(v) if !v.is_null() => from_value(v.clone())?,
                    _ => Vec::new(),
                };
                let opts = PostMessageOptions {
                    thread_id: params["threadId"].as_str().map(str::to_owned),
                    reply_to_seq: params["replyToSeq"].as_u64(),
                    tags,
                    channel: params["channel"].as_str().map(str::to_owned),
                    is_control: false,
                };
                let msg = self.post_message_and_pump(swarm_id, author, text, opts)?;
                Ok(to_value(msg)?)
            }
            "readBoard" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let since = params["since"].as_u64();
                let limit = params["limit"].as_u64().map(|n| n as usize);
                let seqs: Option<Vec<u64>> = match params.get("seqs") {
                    Some(v) if !v.is_null() => Some(from_value(v.clone())?),
                    _ => None,
                };
                let member = params["member"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let mut messages = match (member, seqs.as_deref()) {
                    (Some(m), None) => self
                        .manager
                        .read_for_member(swarm_id, m, since.unwrap_or(0), limit)?
                        .messages,
                    _ => self
                        .manager
                        .read_board(swarm_id, since, limit, seqs.as_deref())?,
                };
                if let Some(ch) = params["channel"]
                    .as_str()
                    .map(crate::swarm_board::normalize_channel)
                    .filter(|c| !c.is_empty())
                {
                    messages.retain(|msg| {
                        msg.channel
                            .as_deref()
                            .map(crate::swarm_board::normalize_channel)
                            .as_deref()
                            == Some(ch.as_str())
                    });
                }
                Ok(to_value(messages)?)
            }
            "markRead" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let up_to_seq = params["upToSeq"].as_u64();
                let member = params["member"].as_str();
                let seq = self.manager.mark_read(swarm_id, up_to_seq, member)?;
                Ok(to_value(seq)?)
            }
            "updatePlan" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let goal = params["goal"].as_str().map(str::to_owned);
                let tasks: Option<Vec<SwarmPlanTask>> = match params.get("tasks") {
                    Some(v) if !v.is_null() => Some(from_value(v.clone())?),
                    _ => None,
                };
                let threads: Option<Vec<SwarmThread>> = match params.get("threads") {
                    Some(v) if !v.is_null() => Some(from_value(v.clone())?),
                    _ => None,
                };
                let plan: SwarmPlan = self.manager.update_plan(swarm_id, goal, tasks, threads)?;
                Ok(to_value(plan)?)
            }
            "updateMemberState" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let name = params["name"]
                    .as_str()
                    .ok_or_else(|| anyhow!("name is required"))?;
                let state: SwarmMemberState = from_value(params["state"].clone())?;
                let member = self.manager.update_member_state(swarm_id, name, state)?;
                Ok(to_value(member)?)
            }
            "killWorker" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let name = params["name"]
                    .as_str()
                    .ok_or_else(|| anyhow!("name is required"))?;
                let killed = self.kill_worker_reported(swarm_id, name)?;
                let mut member = to_value(killed.member)?;
                if let (Some(path), Some(object)) = (killed.kept_worktree, member.as_object_mut()) {
                    object.insert("keptWorktree".into(), serde_json::Value::String(path));
                }
                Ok(member)
            }
            "publishOverview" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let overview: SwarmOverviewInput = from_value(params["overview"].clone())?;
                let published: PublishedSwarmOverview =
                    self.manager.publish_overview(swarm_id, overview)?;
                Ok(to_value(published)?)
            }
            "getOverview" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let overview = self.manager.get_overview(swarm_id)?;
                Ok(to_value(overview)?)
            }
            "hostStats" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let stats: SwarmHostStats = self.manager.get_host_stats(swarm_id)?;
                Ok(to_value(stats)?)
            }
            "setTitle" => {
                let swarm_id = params["swarmId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("swarmId is required"))?;
                let title = params["title"]
                    .as_str()
                    .ok_or_else(|| anyhow!("title is required"))?;
                let plan: SwarmPlan = self.manager.set_title(swarm_id, title)?;
                Ok(to_value(plan)?)
            }
            other => bail!("unknown swarm operation '{other}'"),
        }
    }
}

/// Hook called by [`crate::session::SessionManager`] when a tab's agent turn completes.
///
/// Runs off the caller's thread when the tab belongs to a live swarm so wake dispatches
/// never re-enter `TabRuntime` locks synchronously.
pub fn on_turn_completed(
    sessions: &crate::session::SessionManager,
    session_id: &str,
    tab_id: &str,
    outcome: SwarmTurnOutcome,
) {
    // Ended because TerminalX ends, not by anybody's choice: the member stays at work, and is put
    // right at the next start, when its coordinator can be told.
    if sessions.accepting_work().is_err() {
        return;
    }
    let Some(host) = sessions.swarm_host_if_loaded() else {
        return;
    };
    if outcome == SwarmTurnOutcome::Completed && !host.manager().signed_out_members().is_empty() {
        let (host, sid, tid) = (host.clone(), session_id.to_string(), tab_id.to_string());
        std::thread::spawn(move || host.sign_in_works(&sid, &tid));
    }
    if host
        .manager()
        .lookup_member_by_tab(session_id, tab_id)
        .is_none()
    {
        return;
    }
    let sid = session_id.to_string();
    let tid = tab_id.to_string();
    let auto_resume = sessions.auto_resume();
    std::thread::spawn(move || {
        // Whether a lost connection is the end of the turn is being found out.
        auto_resume.wait_until_decided(&sid, &tid);
        if let Err(err) = host.on_turn_finished(&sid, &tid, outcome) {
            log::warn!("swarm on_turn_completed failed for tab {tid}: {err:#}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

    struct MockSessionDriver {
        tabs: Mutex<HashMap<(String, String), TabMeta>>,
        busy: Mutex<HashMap<(String, String), bool>>,
        dispatched: Mutex<Vec<(String, String, String)>>,
        cancelled: Mutex<Vec<(String, String)>>,
        next_tab_id: AtomicU64,
        fail_next_send: AtomicBool,
        fail_create_worker_named: Mutex<Option<String>>,
        /// Runs on every cancel, before the cancel returns: what a worker does until it is stopped.
        on_cancel: Mutex<Option<Box<dyn Fn() + Send>>>,
        /// Every stop fails: the worker's agent could not be told to stop.
        fail_cancel: AtomicBool,
        /// A stop is taken, but the worker keeps running.
        keeps_running: AtomicBool,
        /// Runs on every busy check, before it answers: what reading a tab's state waits on.
        on_busy: Mutex<Option<Box<dyn Fn() + Send>>>,
        /// The tabs that wait to go on by themselves with a turn that was cut off.
        goes_on: Mutex<HashSet<String>>,
        limits: Mutex<HashMap<String, i64>>,
        /// The next timer that is read ends right after.
        limit_ends_when_read: AtomicBool,
        /// The account of each tab; one that is not named here has the same as the others.
        accounts: Mutex<HashMap<String, String>>,
        signed_in_at: Mutex<Option<std::time::SystemTime>>,
    }

    impl MockSessionDriver {
        fn new() -> Self {
            Self {
                tabs: Mutex::new(HashMap::new()),
                busy: Mutex::new(HashMap::new()),
                dispatched: Mutex::new(Vec::new()),
                cancelled: Mutex::new(Vec::new()),
                next_tab_id: AtomicU64::new(1),
                fail_next_send: AtomicBool::new(false),
                fail_create_worker_named: Mutex::new(None),
                on_cancel: Mutex::new(None),
                fail_cancel: AtomicBool::new(false),
                keeps_running: AtomicBool::new(false),
                on_busy: Mutex::new(None),
                goes_on: Mutex::new(HashSet::new()),
                limits: Mutex::new(HashMap::new()),
                limit_ends_when_read: AtomicBool::new(false),
                accounts: Mutex::new(HashMap::new()),
                signed_in_at: Mutex::new(None),
            }
        }

        fn set_limit(&self, tab_id: &str, until: Option<i64>) {
            let mut limits = self.limits.lock().unwrap();
            match until { Some(until) => { limits.insert(tab_id.to_string(), until); } None => { limits.remove(tab_id); } }
        }

        fn set_goes_on(&self, tab_id: &str, goes_on: bool) {
            let mut tabs = self.goes_on.lock().unwrap();
            if goes_on { tabs.insert(tab_id.to_string()); } else { tabs.remove(tab_id); }
        }

        fn insert_tab(&self, meta: TabMeta, busy: bool) {
            let key = (meta.session_id.clone(), meta.tab_id.clone());
            self.tabs.lock().unwrap().insert(key.clone(), meta);
            self.busy.lock().unwrap().insert(key, busy);
        }

        fn set_busy(&self, session_id: &str, tab_id: &str, busy: bool) {
            self.busy
                .lock()
                .unwrap()
                .insert((session_id.to_string(), tab_id.to_string()), busy);
        }

        fn dispatched_prompts(&self) -> Vec<(String, String, String)> {
            self.dispatched.lock().unwrap().clone()
        }

        fn cancelled_tabs(&self) -> Vec<(String, String)> {
            self.cancelled.lock().unwrap().clone()
        }
    }

    impl SwarmSessionDriver for MockSessionDriver {
        fn tab_meta(&self, session_id: &str, tab_id: &str) -> Result<TabMeta> {
            self.tabs
                .lock()
                .unwrap()
                .get(&(session_id.to_string(), tab_id.to_string()))
                .cloned()
                .ok_or_else(|| anyhow!("mock tab {session_id}/{tab_id} not found"))
        }

        fn create_worker_tab(&self, req: &SpawnWorkerTabRequest) -> Result<String> {
            if self
                .fail_create_worker_named
                .lock()
                .unwrap()
                .as_deref()
                == Some(req.worker_name.as_str())
            {
                bail!("simulated tab creation failure for {}", req.worker_name);
            }
            let n = self.next_tab_id.fetch_add(1, Ordering::SeqCst);
            let tab_id = format!("tab-worker-{n}");
            let meta = TabMeta {
                session_id: req.session_id.clone(),
                tab_id: tab_id.clone(),
                harness: req.harness.clone(),
                model: req.model.clone(),
                cwd: req.worktree_path.clone().unwrap_or_default(),
                permission_mode: req.permission_mode.clone(),
                transport: req.transport,
                title: Some(format!("@{}", req.worker_name)),
            };
            self.insert_tab(meta, false);
            Ok(tab_id)
        }

        fn send_prompt(&self, session_id: &str, tab_id: &str, prompt: String) -> Result<()> {
            if self.fail_next_send.swap(false, Ordering::SeqCst) {
                bail!("transient dispatch failure");
            }
            self.dispatched.lock().unwrap().push((
                session_id.to_string(),
                tab_id.to_string(),
                prompt,
            ));
            self.set_busy(session_id, tab_id, true);
            Ok(())
        }

        fn cancel_turn(&self, session_id: &str, tab_id: &str) -> Result<()> {
            if self.fail_cancel.load(Ordering::SeqCst) {
                bail!("the agent did not take the stop");
            }
            if let Some(on_cancel) = self.on_cancel.lock().unwrap().as_ref() {
                on_cancel();
            }
            self.cancelled
                .lock()
                .unwrap()
                .push((session_id.to_string(), tab_id.to_string()));
            if !self.keeps_running.load(Ordering::SeqCst) {
                self.set_busy(session_id, tab_id, false);
            }
            Ok(())
        }

        fn is_tab_busy(&self, session_id: &str, tab_id: &str) -> bool {
            if let Some(on_busy) = self.on_busy.lock().unwrap().as_ref() {
                on_busy();
            }
            self.busy
                .lock()
                .unwrap()
                .get(&(session_id.to_string(), tab_id.to_string()))
                .copied()
                .unwrap_or(false)
        }

        fn goes_on_by_itself(&self, _session_id: &str, tab_id: &str) -> bool {
            self.goes_on.lock().unwrap().contains(tab_id) || self.limits.lock().unwrap().contains_key(tab_id)
        }

        fn goes_on_after_limit(&self, _session_id: &str, tab_id: &str) -> Option<i64> {
            let mut limits = self.limits.lock().unwrap();
            if self.limit_ends_when_read.swap(false, Ordering::SeqCst) { return limits.remove(tab_id); }
            limits.get(tab_id).copied()
        }

        fn sign_in_of(&self, _session_id: &str, tab_id: &str) -> Option<String> {
            Some(self.accounts.lock().unwrap().get(tab_id).cloned().unwrap_or_default())
        }

        fn signed_in_at(&self, _session_id: &str, _tab_id: &str) -> Option<std::time::SystemTime> {
            *self.signed_in_at.lock().unwrap()
        }
    }

    /// A coordinator tab plus one worker, with the coordinator parked and idle.
    fn host_with_parked_coordinator(
        tmp: &tempfile::TempDir,
    ) -> (SwarmHost, Arc<SwarmManager>, Arc<MockSessionDriver>, String) {
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-1".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-model-v1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                permission_mode: None,
                transport: AgentTransport::StructuredStdio,
                title: None,
            },
            true,
        );
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let (snap, _) = host
            .ensure_coordinator("sess-1", "tab-coord", Some("Swarm"), Some("Goal"))
            .unwrap();
        host.spawn_worker(
            &snap.swarm_id,
            SpawnWorkerInput {
                name: "backend".into(),
                brief: "Backend slice".into(),
                workspace_mode: Some(SwarmWorkspaceMode::Inherit),
                max_members: Some(4),
                ..Default::default()
            },
        )
        .unwrap();
        driver.set_busy("sess-1", "tab-coord", false);
        host.on_turn_completed("sess-1", "tab-coord", None).unwrap();
        (host, mgr, driver, snap.swarm_id)
    }

    fn prompts_to_coordinator(driver: &MockSessionDriver) -> usize {
        driver
            .dispatched_prompts()
            .iter()
            .filter(|(_, tab, _)| tab == "tab-coord")
            .count()
    }

    /// A turn that ends looks its member up on the board while its tab's lock is held, so the
    /// pump never waits on a tab while it holds the board's lock.
    #[test]
    fn the_pump_reads_tab_states_before_it_takes_the_board_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let host = Arc::new(host);
        let tab = Arc::new(Mutex::new(()));
        let (asked, asking) = std::sync::mpsc::channel::<()>();
        {
            let tab = tab.clone();
            let asked = Mutex::new(asked);
            let first = AtomicBool::new(true);
            *driver.on_busy.lock().unwrap() = Some(Box::new(move || {
                if first.swap(false, Ordering::SeqCst) {
                    let _ = asked.lock().unwrap().send(());
                    drop(tab.lock().unwrap());
                }
            }));
        }
        let held = tab.lock().unwrap();
        let pump = {
            let (host, swarm_id) = (host.clone(), swarm_id.clone());
            std::thread::spawn(move || {
                host.post_message_and_pump(&swarm_id, "backend", "@coordinator look".into(), PostMessageOptions::default())
                    .map(|_| ())
            })
        };
        asking.recv_timeout(std::time::Duration::from_secs(10)).expect("the pump asked whether the tab is busy");
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = done.send(mgr.lookup_member_by_tab("sess-1", "tab-coord"));
        });
        let looked_up = finished.recv_timeout(std::time::Duration::from_secs(5));
        drop(held);
        pump.join().unwrap().unwrap();
        assert!(looked_up.is_ok(), "the board was free while the pump waited on the tab");
    }

    #[test]
    fn stopped_wake_turn_is_not_rewoken_and_unread_arrives_with_the_next_post() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);

        let first = host
            .post_message_and_pump(
                &swarm_id,
                "backend",
                "@coordinator need a decision".into(),
                PostMessageOptions::default(),
            )
            .unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 1);

        // The person presses Stop before the coordinator reads the board.
        driver.set_busy("sess-1", "tab-coord", false);
        let parked = host
            .on_turn_finished("sess-1", "tab-coord", SwarmTurnOutcome::Stopped { as_error: None })
            .unwrap()
            .unwrap();
        assert!(parked.is_live());
        assert_eq!(parked.state, SwarmMemberState::Waiting);
        assert_eq!(parked.wake_mode, SwarmWakeMode::Mentions);
        assert_eq!(prompts_to_coordinator(&driver), 1, "a stop must not re-wake the tab");
        assert!(mgr.get_host_stats(&swarm_id).unwrap().errors.is_empty());

        // The next mention wakes it, and the stopped turn's message is still unread.
        let next = host
            .post_message_and_pump(
                &swarm_id,
                "backend",
                "@coordinator also this".into(),
                PostMessageOptions::default(),
            )
            .unwrap();
        let prompts = driver.dispatched_prompts();
        assert_eq!(prompts_to_coordinator(&driver), 2);
        assert_eq!(prompts.last().unwrap().2, wake_prompt(next.seq));
        let read = mgr
            .read_for_member(&swarm_id, "coordinator", parked.last_read_seq, None)
            .unwrap();
        assert!(read.messages.iter().any(|m| m.seq == first.seq));
    }

    #[test]
    fn failed_wake_turn_is_not_rewoken_immediately() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        host.post_message_and_pump(
            &swarm_id,
            "backend",
            "@coordinator need a decision".into(),
            PostMessageOptions::default(),
        )
        .unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 1);

        driver.set_busy("sess-1", "tab-coord", false);
        let parked = host
            .on_turn_completed("sess-1", "tab-coord", Some("overloaded"))
            .unwrap()
            .unwrap();
        assert!(parked.is_live());
        assert_eq!(prompts_to_coordinator(&driver), 1, "an idle tab must not be re-woken in a loop");
        assert!(mgr
            .lookup_member_by_tab("sess-1", "tab-coord")
            .is_some());
    }

    #[test]
    fn wake_queued_during_a_stopped_turn_is_delivered_after_the_next_clean_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, _mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);

        // The person is chatting with the coordinator when a worker reports in.
        driver.set_busy("sess-1", "tab-coord", true);
        let report = host
            .post_message_and_pump(
                &swarm_id,
                "backend",
                "@coordinator done".into(),
                PostMessageOptions::default(),
            )
            .unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 0);

        // They press Stop: the queued wake is kept but not sent straight away.
        driver.set_busy("sess-1", "tab-coord", false);
        host.on_turn_finished(
            "sess-1",
            "tab-coord",
            SwarmTurnOutcome::Stopped { as_error: None },
        )
        .unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 0);

        // Their next turn ends cleanly: the kept wake goes out.
        host.on_turn_completed("sess-1", "tab-coord", None).unwrap();
        let prompts = driver.dispatched_prompts();
        assert_eq!(prompts_to_coordinator(&driver), 1);
        assert_eq!(prompts.last().unwrap().2, wake_prompt(report.seq));
    }

    #[test]
    fn failed_final_wake_is_delivered_after_the_next_clean_typed_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, _mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let report = host
            .post_message_and_pump(
                &swarm_id,
                "backend",
                "@coordinator final report".into(),
                PostMessageOptions::default(),
            )
            .unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 1);

        // The wake turn hits an overload error; no worker posts again.
        driver.set_busy("sess-1", "tab-coord", false);
        host.on_turn_completed("sess-1", "tab-coord", Some("overloaded"))
            .unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 1);

        // The person types a turn that ends cleanly without reading the board.
        host.on_turn_completed("sess-1", "tab-coord", None).unwrap();
        let prompts = driver.dispatched_prompts();
        assert_eq!(prompts_to_coordinator(&driver), 2);
        assert_eq!(prompts.last().unwrap().2, wake_prompt(report.seq));
    }

    #[test]
    fn full_lifecycle_coordinator_add_worker_wake_pump_auto_park_and_kill() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-1".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "coord-model-v1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                permission_mode: Some("bypassPermissions".into()),
                transport: AgentTransport::StructuredStdio,
                title: Some("Swarm Coordinator".into()),
            },
            true,
        );

        let host = SwarmHost::new(mgr.clone(), driver.clone());

        // 1. Coordinator auto-registers from its active tab.
        let (snap, who) = host
            .ensure_coordinator("sess-1", "tab-coord", Some("Parity Swarm"), Some("Ship V2"))
            .unwrap();
        assert_eq!(who, "coordinator");
        assert_eq!(snap.workers.len(), 1);
        assert_eq!(snap.workers[0].effective_model(), "coord-model-v1");

        // 2. Coordinator adds worker -> creates real child tab inheriting harness & model, dispatches brief.
        let worker = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "backend".into(),
                    brief: "Implement src-tauri/src/swarm_host.rs".into(),
                    workspace_mode: Some(SwarmWorkspaceMode::Inherit),
                    max_members: Some(4),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(worker.name, "backend");
        assert_eq!(worker.effective_model(), "coord-model-v1");
        assert_eq!(worker.session_id.as_deref(), Some("sess-1"));
        let worker_tab = worker.tab_id.clone().expect("child tab id bound");

        let prompts = driver.dispatched_prompts();
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0].0, "sess-1");
        assert_eq!(prompts[0].1, worker_tab);
        assert!(prompts[0].2.starts_with(
            "You are swarm member backend. Coordinator is @coordinator. Work only in your assigned paths.\nImplement src-tauri/src/swarm_host.rs"
        ));

        // 3. Coordinator finishes its turn -> auto-parks in Mentions mode.
        driver.set_busy("sess-1", "tab-coord", false);
        let coord_after = host
            .on_turn_completed("sess-1", "tab-coord", None)
            .unwrap()
            .unwrap();
        assert_eq!(coord_after.wake_mode, SwarmWakeMode::Mentions);
        assert_eq!(coord_after.state, SwarmMemberState::Waiting);

        // 4. Worker posts `@coordinator` -> pump immediately wakes idle coordinator!
        let msg = host
            .post_message_and_pump(
                &snap.swarm_id,
                "backend",
                "@coordinator [done] swarm_host.rs ready for review".into(),
                PostMessageOptions::default(),
            )
            .unwrap();
        let prompts = driver.dispatched_prompts();
        assert_eq!(prompts.len(), 2);
        assert_eq!(prompts[1].0, "sess-1");
        assert_eq!(prompts[1].1, "tab-coord");
        assert_eq!(prompts[1].2, wake_prompt(msg.seq));

        // Coordinator is now Working with last_nudged_seq == msg.seq.
        let mid_snap = mgr.get_swarm_snapshot(&snap.swarm_id).unwrap();
        let coord = mid_snap.workers.iter().find(|m| m.name == "coordinator").unwrap();
        assert_eq!(coord.wake_mode, SwarmWakeMode::Working);
        assert_eq!(coord.last_nudged_seq, msg.seq);

        // 5. Coordinator reads board (advancing last_read_seq) and ends turn -> auto-parks cleanly!
        let read = mgr
            .read_for_member(&snap.swarm_id, "coordinator", 0, None)
            .unwrap();
        assert_eq!(read.head, msg.seq);
        driver.set_busy("sess-1", "tab-coord", false);
        let coord_parked = host
            .on_turn_completed("sess-1", "tab-coord", None)
            .unwrap()
            .unwrap();
        assert_eq!(coord_parked.wake_mode, SwarmWakeMode::Mentions);
        assert_eq!(coord_parked.state, SwarmMemberState::Waiting);

        // 6. Worker finishes its turn -> auto-parks cleanly.
        driver.set_busy("sess-1", &worker_tab, false);
        let worker_parked = host
            .on_turn_completed("sess-1", &worker_tab, None)
            .unwrap()
            .unwrap();
        assert_eq!(worker_parked.wake_mode, SwarmWakeMode::Mentions);
        assert_eq!(worker_parked.state, SwarmMemberState::Waiting);

        // 7. Coordinator kills worker -> marks KILLED and cancels active turn on worker tab.
        let killed = host.kill_worker(&snap.swarm_id, "backend").unwrap();
        assert_eq!(killed.state, SwarmMemberState::Killed);
        assert!(!killed.is_live());
        assert_eq!(
            driver.cancelled_tabs(),
            vec![("sess-1".to_string(), worker_tab)]
        );
    }

    #[test]
    fn member_cap_is_enforced_and_freed_after_kill() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s1".into(),
                tab_id: "t0".into(),
                harness: "codex".into(),
                model: "test-model".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = SwarmHost::new(mgr, driver);
        let (snap, _) = host
            .ensure_coordinator("s1", "t0", Some("Cap"), Some("Cap goal"))
            .unwrap();

        // Cap = 2 (coordinator + 1 worker)
        host.spawn_worker(
            &snap.swarm_id,
            SpawnWorkerInput {
                name: "w1".into(),
                brief: "First worker".into(),
                max_members: Some(2),
                ..Default::default()
            },
        )
        .unwrap();

        let err = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "w2".into(),
                    brief: "Second worker".into(),
                    max_members: Some(2),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert!(err.to_string().contains("limit reached"), "{err}");

        // After w1 finishes (a done report) and parks (Waiting), it no longer consumes a
        // running slot, so w2 succeeds.
        host.manager()
            .post_message(&snap.swarm_id, "w1", "@coordinator [done] first worker finished")
            .unwrap();
        host.manager()
            .update_member_state(&snap.swarm_id, "w1", SwarmMemberState::Waiting)
            .unwrap();
        let w2 = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "w2".into(),
                    brief: "Second worker".into(),
                    max_members: Some(2),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(w2.name, "w2");

        // Killing w2 also frees its slot.
        host.kill_worker(&snap.swarm_id, "w2").unwrap();
        let w3 = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "w3".into(),
                    brief: "Third worker".into(),
                    max_members: Some(2),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(w3.name, "w3");
    }

    #[test]
    fn busy_tab_defers_wake_and_failed_dispatch_requeues_without_advancing_cursor() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s1".into(),
                tab_id: "t-coord".into(),
                harness: "claude".into(),
                model: "m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            true, // Coordinator is currently busy!
        );
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let (snap, _) = host
            .ensure_coordinator("s1", "t-coord", Some("Defer"), Some("Goal"))
            .unwrap();
        let w = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "w1".into(),
                    brief: "Do work".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let w_tab = w.tab_id.unwrap();

        // Coordinator parks while still finishing its turn (busy = true).
        host.park_and_pump(&snap.swarm_id, "coordinator", 0, SwarmWakeMode::Mentions)
            .unwrap();

        // Worker posts @coordinator while coordinator tab is busy -> deferred, not dispatched yet!
        let msg = host
            .post_message_and_pump(
                &snap.swarm_id,
                "w1",
                "@coordinator update ready".into(),
                PostMessageOptions::default(),
            )
            .unwrap();
        assert_eq!(
            driver.dispatched_prompts().len(),
            1,
            "only initial worker dispatch so far"
        );

        // Next send fails transiently -> lease released and re-queued without advancing last_nudged_seq.
        driver.set_busy("s1", "t-coord", false);
        driver.fail_next_send.store(true, Ordering::SeqCst);
        let delivered = host.pump(&snap.swarm_id);
        assert_eq!(delivered, 0);
        let snap_after_fail = mgr.get_swarm_snapshot(&snap.swarm_id).unwrap();
        let coord = snap_after_fail
            .workers
            .iter()
            .find(|m| m.name == "coordinator")
            .unwrap();
        assert_eq!(coord.last_nudged_seq, 0);
        assert_eq!(coord.wake_mode, SwarmWakeMode::Mentions);

        // On turn completion of worker (or next pump), wake is delivered cleanly!
        driver.set_busy("s1", &w_tab, false);
        host.on_turn_completed("s1", &w_tab, None).unwrap();
        let prompts = driver.dispatched_prompts();
        assert_eq!(prompts.len(), 2);
        assert_eq!(prompts[1].1, "t-coord");
        assert_eq!(prompts[1].2, wake_prompt(msg.seq));
    }

    #[test]
    fn swarm_wait_reads_an_unread_delivered_wake_instead_of_failing() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let posted = host
            .post_message_and_pump(
                &swarm_id,
                "backend",
                "@coordinator need a decision".into(),
                PostMessageOptions::default(),
            )
            .unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 1, "the wake was delivered");

        // The coordinator calls swarm_wait without read_board first.
        let outcome = host
            .wait_and_pump(&swarm_id, "coordinator", 0, SwarmWakeMode::Mentions)
            .unwrap();
        let SwarmWaitOutcome::Unread(read) = outcome else {
            panic!("expected the unread messages back, got {outcome:?}");
        };
        assert!(read.messages.iter().any(|m| m.seq == posted.seq));
        let coord = mgr
            .get_swarm_snapshot(&swarm_id)
            .unwrap()
            .workers
            .into_iter()
            .find(|m| m.name == "coordinator")
            .unwrap();
        assert!(coord.last_read_seq >= posted.seq, "the read cursor covers them");

        // Called again, it parks.
        let again = host
            .wait_and_pump(&swarm_id, "coordinator", 0, SwarmWakeMode::Mentions)
            .unwrap();
        let SwarmWaitOutcome::Parked(member) = again else {
            panic!("expected a park, got {again:?}");
        };
        assert_eq!(member.wake_mode, SwarmWakeMode::Mentions);
        assert_eq!(member.wait_since, posted.seq);
    }

    #[test]
    fn member_cap_skips_workers_parked_after_a_done_report() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s1".into(),
                tab_id: "t0".into(),
                harness: "claude".into(),
                model: "m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let (snap, _) = host
            .ensure_coordinator("s1", "t0", Some("Cap"), Some("Cap goal"))
            .unwrap();
        let spawn = |name: &str| {
            host.spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: name.into(),
                    brief: format!("{name} work"),
                    max_members: Some(2),
                    ..Default::default()
                },
            )
        };
        let w1 = spawn("w1").unwrap();
        let w1_tab = w1.tab_id.clone().unwrap();

        // Parked but not finished: still holds its slot.
        host.post_message_and_pump(&snap.swarm_id, "w1", "@coordinator question".into(), PostMessageOptions::default())
            .unwrap();
        driver.set_busy("s1", &w1_tab, false);
        host.on_turn_completed("s1", &w1_tab, None).unwrap();
        let err = spawn("w2").unwrap_err();
        assert!(err.to_string().contains("limit reached"), "{err}");

        // Parked after a done report: finished, the slot is free.
        host.post_message_and_pump(&snap.swarm_id, "w1", "@coordinator [done] all shipped".into(), PostMessageOptions::default())
            .unwrap();
        let w2 = spawn("w2").unwrap();
        assert_eq!(w2.name, "w2");
        // The finished worker is still on the roster, untouched.
        let w1_after = mgr
            .get_swarm_snapshot(&snap.swarm_id)
            .unwrap()
            .workers
            .into_iter()
            .find(|m| m.name == "w1")
            .unwrap();
        assert!(w1_after.is_live());
        // A third worker is refused again: w2 is running.
        assert!(spawn("w3").unwrap_err().to_string().contains("limit reached"));
    }

    fn git_in(dir: &std::path::Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().expect("git runs");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A git repository with one commit, or `None` without git.
    fn git_repo(tmp: &std::path::Path) -> Option<std::path::PathBuf> {
        let repo = tmp.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let ok = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["init", "-q"])
            .status()
            .is_ok_and(|s| s.success());
        if !ok {
            return None;
        }
        git_in(&repo, &["config", "user.email", "test@terminalx.dev"]);
        git_in(&repo, &["config", "user.name", "TerminalX Test"]);
        git_in(&repo, &["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join("README.md"), "one\n").unwrap();
        git_in(&repo, &["add", "README.md"]);
        git_in(&repo, &["commit", "-q", "-m", "one"]);
        Some(repo)
    }

    /// A host whose coordinator tab (`s1`/`t0`) is idle and works in `cwd`.
    fn host_with_coordinator(
        tmp: &tempfile::TempDir,
        cwd: &std::path::Path,
    ) -> (SwarmHost, Arc<SwarmManager>, Arc<MockSessionDriver>, String) {
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s1".into(),
                tab_id: "t0".into(),
                harness: "claude".into(),
                model: "m1".into(),
                cwd: cwd.to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let (snap, _) = host
            .ensure_coordinator("s1", "t0", Some("Swarm"), Some("Goal"))
            .unwrap();
        (host, mgr, driver, snap.swarm_id)
    }

    #[test]
    fn killing_a_worker_stops_its_turn_before_its_worktree_is_checked() {
        let tmp = tempfile::tempdir().unwrap();
        let Some(repo) = git_repo(tmp.path()) else { return };
        let (host, _mgr, driver, swarm_id) = host_with_coordinator(&tmp, &repo);
        let worker = host
            .spawn_worker(
                &swarm_id,
                SpawnWorkerInput {
                    name: "w".into(),
                    brief: "Work".into(),
                    workspace_mode: Some(SwarmWorkspaceMode::Branch),
                    base_ref: Some("HEAD".into()),
                    max_members: Some(4),
                    ..Default::default()
                },
            )
            .unwrap();
        let wt = std::path::PathBuf::from(worker.worktree_path.clone().unwrap());
        assert!(wt.join("README.md").exists());

        // The worker keeps writing until its turn is stopped.
        let late = wt.join("late.txt");
        *driver.on_cancel.lock().unwrap() = Some(Box::new(move || {
            let _ = std::fs::write(&late, "late\n");
        }));
        host.kill_worker(&swarm_id, "w").unwrap();
        assert_eq!(driver.cancelled_tabs().len(), 1, "the worker's turn was stopped");
        assert!(wt.join("late.txt").exists(), "what it wrote before it stopped is kept");
    }

    /// A Branch worker of the swarm in `repo`, with its worktree.
    fn branch_worker(host: &SwarmHost, swarm_id: &str) -> std::path::PathBuf {
        let worker = host
            .spawn_worker(
                swarm_id,
                SpawnWorkerInput {
                    name: "w".into(),
                    brief: "Work".into(),
                    workspace_mode: Some(SwarmWorkspaceMode::Branch),
                    base_ref: Some("HEAD".into()),
                    max_members: Some(4),
                    ..Default::default()
                },
            )
            .unwrap();
        let wt = std::path::PathBuf::from(worker.worktree_path.unwrap());
        assert!(wt.join("README.md").exists());
        wt
    }

    #[test]
    fn a_worker_whose_stop_fails_keeps_its_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let Some(repo) = git_repo(tmp.path()) else { return };
        let (host, mgr, driver, swarm_id) = host_with_coordinator(&tmp, &repo);
        let wt = branch_worker(&host, &swarm_id);
        driver.fail_cancel.store(true, Ordering::SeqCst);
        let _ = host.kill_worker(&swarm_id, "w");
        assert!(wt.join("README.md").exists(), "a worker that may still run keeps its worktree");
        let snap = mgr.get_swarm_snapshot(&swarm_id).unwrap();
        assert_eq!(snap.workers.iter().find(|m| m.name == "w").unwrap().state, SwarmMemberState::Killed);
    }

    #[test]
    fn a_worker_still_running_after_its_stop_keeps_its_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let Some(repo) = git_repo(tmp.path()) else { return };
        let (host, _mgr, driver, swarm_id) = host_with_coordinator(&tmp, &repo);
        let wt = branch_worker(&host, &swarm_id);
        driver.keeps_running.store(true, Ordering::SeqCst);
        host.kill_worker(&swarm_id, "w").unwrap();
        assert_eq!(driver.cancelled_tabs().len(), 1, "it was asked to stop");
        assert!(wt.join("README.md").exists(), "a worker that did not exit keeps its worktree");
    }

    /// The coordinator can take the work over only when it hears where it is.
    #[test]
    fn a_stopped_workers_worktree_with_work_in_it_is_named_with_the_reason() {
        let stopped = |work: &dyn Fn(&std::path::Path)| {
            let tmp = tempfile::tempdir().unwrap();
            let repo = git_repo(tmp.path())?;
            let (host, _mgr, _driver, swarm_id) = host_with_coordinator(&tmp, &repo);
            let wt = branch_worker(&host, &swarm_id);
            work(&wt);
            let killed = host.kill_worker_reported(&swarm_id, "w").unwrap();
            assert!(killed.still_running.is_none());
            assert_eq!(killed.kept_worktree.is_some(), wt.exists());
            assert!(killed.kept_worktree.is_none_or(|path| std::path::Path::new(&path) == wt));
            Some(killed.kept_because)
        };
        let Some(nothing) = stopped(&|_| {}) else { return };
        assert_eq!(nothing, None);
        let write = |wt: &std::path::Path| std::fs::write(wt.join("new.txt"), "x").unwrap();
        assert_eq!(stopped(&write), Some(Some("it has files that are not committed")));
        let commit = |wt: &std::path::Path| {
            write(wt);
            git_in(wt, &["add", "new.txt"]);
            git_in(wt, &["commit", "-q", "-m", "work"]);
        };
        assert_eq!(stopped(&commit), Some(Some("it has commits that are on no other branch")));
    }

    /// A swarm's root accepts the top of a git work tree as well as non-git folders (including
    /// multi-repo parent directories), while rejecting subdirectories nested inside a git repo,
    /// bare repos / `.git` directories, and missing/non-directory paths on every route that sets it.
    #[test]
    fn swarm_root_accepts_git_top_and_non_git_dirs_and_rejects_nested_or_bare_git_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let Some(repo) = git_repo(tmp.path()) else { return };
        let plain = tmp.path().join("plain");
        let multi_repo_parent = tmp.path().join("june");
        let child_repo = multi_repo_parent.join("june-server");
        let bare_repo = tmp.path().join("bare.git");
        let dot_git = repo.join(".git");
        let inside = repo.join("sub");
        let file = tmp.path().join("not-a-dir.txt");
        std::fs::create_dir_all(&plain).unwrap();
        std::fs::create_dir_all(&child_repo).unwrap();
        git_in(&child_repo, &["init", "-q"]);
        std::fs::create_dir_all(&bare_repo).unwrap();
        git_in(&bare_repo, &["init", "--bare", "-q"]);
        std::fs::create_dir_all(&inside).unwrap();
        std::fs::write(&file, "x").unwrap();
        let (host, _mgr, driver, _swarm_id) = host_with_coordinator(&tmp, &repo);
        driver.insert_tab(
            TabMeta {
                session_id: "s2".into(),
                tab_id: "t2".into(),
                harness: "claude".into(),
                model: "m1".into(),
                cwd: repo.to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        for root in [&inside, &bare_repo, &dot_git, &file, &tmp.path().join("missing")] {
            let root = root.to_string_lossy().into_owned();
            assert!(host.ensure_coordinator_with_root("s2", "t2", Some("S"), Some("G"), Some(&root)).is_err(), "{root}");
            let create = |extra: serde_json::Value| {
                let mut params = serde_json::json!({"title": "S", "goal": "G", "rootDir": root});
                params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
                host.dispatch_runtime_call("create", params)
            };
            assert!(create(serde_json::json!({})).is_err(), "{root}");
            assert!(create(serde_json::json!({"sessionId": "s3", "tabId": "t3"})).is_err(), "{root}");
        }
        for allowed in [&repo, &plain, &multi_repo_parent] {
            let created = host
                .dispatch_runtime_call(
                    "create",
                    serde_json::json!({"title": "S", "goal": "G", "rootDir": allowed.to_string_lossy()}),
                )
                .unwrap_or_else(|e| panic!("expected {} to be allowed: {e:#}", allowed.display()));
            assert!(!created["rootDir"].as_str().unwrap().is_empty());
        }
        host.ensure_coordinator_with_root("s2", "t2", Some("S"), Some("G"), Some(&multi_repo_parent.to_string_lossy())).unwrap();
    }

    #[test]
    fn a_spawn_counts_the_slot_of_a_wake_already_leased_to_a_finished_worker() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, _driver, swarm_id) = host_with_coordinator(&tmp, tmp.path());
        let spawn = |name: &str| {
            host.spawn_worker(
                &swarm_id,
                SpawnWorkerInput {
                    name: name.into(),
                    brief: format!("{name} work"),
                    max_members: Some(2),
                    ..Default::default()
                },
            )
        };
        spawn("alpha").unwrap();
        let done = mgr.post_message(&swarm_id, "alpha", "[done] shipped").unwrap();
        mgr.park(&swarm_id, "alpha", done.seq, SwarmWakeMode::Mentions).unwrap();
        mgr.post_message(&swarm_id, "coordinator", "@alpha one more thing").unwrap();

        // The wake path takes the last slot for the finished worker...
        let wake = mgr.take_wake_within(&swarm_id, 2, |m| m.name == "alpha").expect("room for alpha");
        assert_eq!(wake.member, "alpha");
        // ...so a spawn at the same moment finds none.
        let err = spawn("beta").unwrap_err();
        assert!(err.to_string().contains("limit reached"), "{err}");
        let roster = mgr.get_swarm_snapshot(&swarm_id).unwrap().workers;
        assert!(roster.iter().all(|m| m.name != "beta"), "no worker was added");
    }

    #[test]
    fn swarm_wait_hands_back_a_bounded_batch_and_keeps_the_rest_unread() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let before = prompts_to_coordinator(&driver);
        let posted: Vec<u64> = (0..150)
            .map(|n| {
                mgr.post_message(&swarm_id, "backend", format!("@coordinator update {n}"))
                    .unwrap()
                    .seq
            })
            .collect();
        let last = *posted.last().unwrap();
        host.pump(&swarm_id);
        assert_eq!(prompts_to_coordinator(&driver), before + 1, "one wake covers them all");

        let cursor = || {
            mgr.get_swarm_snapshot(&swarm_id)
                .unwrap()
                .workers
                .into_iter()
                .find(|m| m.name == "coordinator")
                .unwrap()
                .last_read_seq
        };
        let SwarmWaitOutcome::Unread(first) = host
            .wait_and_pump(&swarm_id, "coordinator", 0, SwarmWakeMode::Mentions)
            .unwrap()
        else {
            panic!("expected the unread messages back");
        };
        assert!(!first.messages.is_empty() && first.messages.len() <= 100, "{}", first.messages.len());
        assert!(first.more, "the caller is told more follow");
        assert!(cursor() < last, "what was not returned stays unread");

        let SwarmWaitOutcome::Unread(second) = host
            .wait_and_pump(&swarm_id, "coordinator", 0, SwarmWakeMode::Mentions)
            .unwrap()
        else {
            panic!("expected the rest back");
        };
        assert!(!second.more, "nothing follows the rest");
        let returned: Vec<u64> = first.messages.iter().chain(&second.messages).map(|m| m.seq).collect();
        let unique: HashSet<u64> = returned.iter().copied().collect();
        assert_eq!(unique.len(), returned.len(), "none is returned twice");
        assert!(posted.iter().all(|seq| unique.contains(seq)), "every message is returned");
        assert!(cursor() >= last);

        let again = host
            .wait_and_pump(&swarm_id, "coordinator", 0, SwarmWakeMode::Mentions)
            .unwrap();
        assert!(matches!(again, SwarmWaitOutcome::Parked(_)), "{again:?}");
    }

    #[test]
    fn worker_tab_uses_requested_worktree_as_effective_cwd_and_fails_on_invalid_dir() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let checkout_a = tmp.path().join("checkout-a");
        let checkout_b = tmp.path().join("checkout-b");
        std::fs::create_dir_all(&checkout_a).unwrap();
        std::fs::create_dir_all(&checkout_b).unwrap();

        let canon_a = crate::paths::canonicalize(&checkout_a)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let canon_b = crate::paths::canonicalize(&checkout_b)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        // Create a real session rooted in checkout A.
        let session: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "sess-cwd-test",
            "title": "Checkout A",
            "projectPath": canon_a,
            "cwd": canon_a,
            "tabs": [{
                "id": "t-coord",
                "harness": "claude",
                "title": "Coordinator",
                "model": "claude-opus-4-6",
                "permissionMode": "default",
                "created": "2026-01-01T00:00:00Z",
                "modified": "2026-01-01T00:00:00Z"
            }],
            "activeTab": "t-coord",
            "created": "2026-01-01T00:00:00Z",
            "modified": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        crate::store::index::save(&[session]).unwrap();

        let new_tab = crate::session_ops::NewTab {
            harness: "claude".into(),
            transport: crate::store::index::AgentTransport::default(),
            model: "claude-opus-4-6".into(),
            effort: None,
            permission_mode: Some("default".into()),
        };

        // Creating a worker targeting checkout B sets its effective cwd to B, not A.
        let worker_tab = crate::session_ops::add_swarm_worker_tab_entry_with_cwd(
            "sess-cwd-test",
            &new_tab,
            "worker-b",
            Some(&checkout_b.to_string_lossy()),
        )
        .unwrap();
        let stored = crate::store::index::get("sess-cwd-test").unwrap();
        let persisted_worker = stored.tab(&worker_tab.id).unwrap();
        let persisted_coord = stored.tab("t-coord").unwrap();
        assert_eq!(persisted_coord.effective_cwd(&stored.cwd), canon_a);
        assert_eq!(persisted_worker.effective_cwd(&stored.cwd), canon_b);
        assert_ne!(
            persisted_worker.effective_cwd(&stored.cwd),
            persisted_coord.effective_cwd(&stored.cwd)
        );

        // Requesting an invalid/nonexistent worker directory fails instead of silently falling back to A.
        let missing = tmp.path().join("does-not-exist");
        let err = crate::session_ops::add_swarm_worker_tab_entry_with_cwd(
            "sess-cwd-test",
            &new_tab,
            "worker-bad",
            Some(&missing.to_string_lossy()),
        )
        .unwrap_err();
        assert!(
            err.contains("could not be resolved") || err.contains("does not exist"),
            "it has to say that the folder is not there"
        );
    }

    #[test]
    fn bound_coordinator_rejects_conflicting_root_dir_and_allows_matching_root() {
        let tmp = tempfile::tempdir().unwrap();
        let checkout_a = tmp.path().join("checkout-a");
        let checkout_b = tmp.path().join("checkout-b");
        std::fs::create_dir_all(&checkout_a).unwrap();
        std::fs::create_dir_all(&checkout_b).unwrap();
        // A swarm's root is the top of a git work tree.
        git_in(&checkout_a, &["init", "-q"]);
        git_in(&checkout_b, &["init", "-q"]);

        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s1".into(),
                tab_id: "t-coord".into(),
                harness: "claude".into(),
                model: "m1".into(),
                cwd: checkout_a.to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = SwarmHost::new(mgr.clone(), driver);

        // Bind tab to checkout A.
        let (snap_a, member) = host
            .ensure_coordinator_with_root(
                "s1",
                "t-coord",
                Some("Swarm A"),
                Some("Goal A"),
                Some(&checkout_a.to_string_lossy()),
            )
            .unwrap();
        assert_eq!(member, "coordinator");

        // Re-entering with None or the same root A succeeds and returns the existing swarm.
        let (same_none, _) = host
            .ensure_coordinator_with_root("s1", "t-coord", None, None, None)
            .unwrap();
        assert_eq!(same_none.swarm_id, snap_a.swarm_id);

        let (same_a, _) = host
            .ensure_coordinator_with_root(
                "s1",
                "t-coord",
                None,
                None,
                Some(&checkout_a.to_string_lossy()),
            )
            .unwrap();
        assert_eq!(same_a.swarm_id, snap_a.swarm_id);

        // Requesting a conflicting root B on the bound tab is rejected by both SwarmHost and SwarmManager.
        let host_err = host
            .ensure_coordinator_with_root(
                "s1",
                "t-coord",
                Some("Swarm B"),
                Some("Goal B"),
                Some(&checkout_b.to_string_lossy()),
            )
            .unwrap_err();
        assert!(
            host_err.to_string().contains("conflicts with requested root_dir"),
            "unexpected host error: {host_err}"
        );

        let mgr_err = mgr
            .register_or_get_coordinator(
                "s1",
                "t-coord",
                checkout_b.to_string_lossy().into_owned(),
                "Swarm B",
                "Goal B",
                None,
            )
            .unwrap_err();
        assert!(
            mgr_err.to_string().contains("conflicts with requested root_dir"),
            "unexpected manager error: {mgr_err}"
        );
    }

    #[test]
    fn ensure_coordinator_with_root_rejects_relative_root_when_cwd_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s-rel".into(),
                tab_id: "t-coord".into(),
                harness: "claude".into(),
                model: "m1".into(),
                cwd: String::new(),
                ..Default::default()
            },
            false,
        );
        let host = SwarmHost::new(mgr.clone(), driver);

        let err = host
            .ensure_coordinator_with_root(
                "s-rel",
                "t-coord",
                Some("Relative"),
                Some("Goal"),
                Some("."),
            )
            .unwrap_err();
        assert!(
            err.to_string().contains("relative root_dir"),
            "expected explicit relative root rejection when base cwd is empty, got: {err}"
        );
    }

    #[test]
    fn spawn_sharded_workers_enforces_cap_and_rolls_back_mid_batch_failures() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s-batch".into(),
                tab_id: "t-coord".into(),
                harness: "claude".into(),
                model: "m1".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                ..Default::default()
            },
            false,
        );
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let (snap, _) = host
            .ensure_coordinator("s-batch", "t-coord", Some("Batch"), Some("Goal"))
            .unwrap();

        // 1. Pre-rejects when coordinator (1 active) + 2 requested > max_members (2).
        let cap_err = host
            .spawn_sharded_workers(
                &snap.swarm_id,
                vec![
                    SpawnWorkerInput {
                        name: "slice-1".into(),
                        brief: "First".into(),
                        max_members: Some(2),
                        ..Default::default()
                    },
                    SpawnWorkerInput {
                        name: "slice-2".into(),
                        brief: "Second".into(),
                        max_members: Some(2),
                        ..Default::default()
                    },
                ],
            )
            .unwrap_err();
        assert!(cap_err.to_string().contains("Swarm member limit reached"), "{cap_err}");
        assert!(driver.dispatched_prompts().is_empty(), "cap check must fail before any tab dispatch");

        // 2. Mid-batch failure on slice-2 rolls back slice-1 (killed + turn cancelled).
        *driver.fail_create_worker_named.lock().unwrap() = Some("slice-2".into());
        let batch_err = host
            .spawn_sharded_workers(
                &snap.swarm_id,
                vec![
                    SpawnWorkerInput {
                        name: "slice-1".into(),
                        brief: "First".into(),
                        max_members: Some(4),
                        ..Default::default()
                    },
                    SpawnWorkerInput {
                        name: "slice-2".into(),
                        brief: "Second".into(),
                        max_members: Some(4),
                        ..Default::default()
                    },
                ],
            )
            .unwrap_err();
        assert!(batch_err.to_string().contains("slice-2"), "{batch_err}");

        let after_rollback = mgr.get_swarm_snapshot(&snap.swarm_id).unwrap();
        let slice_1 = after_rollback
            .workers
            .iter()
            .find(|m| m.name == "slice-1")
            .expect("slice-1 entry retained in killed history");
        assert_eq!(slice_1.state, SwarmMemberState::Killed);
        assert!(after_rollback.workers.iter().all(|m| m.name == "coordinator" || !m.is_live()));
        let cancelled = driver.cancelled_tabs();
        assert_eq!(cancelled.len(), 1);
        assert_eq!(cancelled[0].1, slice_1.tab_id.as_deref().unwrap());
    }

    #[test]
    fn start_new_task_coordinator_validates_stops_workers_on_force_and_resolves_project_defaults() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let Some(repo_a) = git_repo(tmp.path()) else { return };
        let repo_a_str = crate::paths::canonicalize(&repo_a)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        // Save per-project Swarm overrides for repo-a.
        let mut cfg = crate::store::settings::load();
        cfg.orchestrator.swarm_coordinator_model = Some("global-coord".into());
        cfg.orchestrator.projects.insert(
            repo_a_str.clone(),
            crate::store::settings::ProjectOrchestratorSettings {
                swarm_coordinator_model: Some("project-coord".into()),
                swarm_worker_model: Some("project-worker".into()),
                swarm_workspace_mode: Some("share".into()),
                swarm_max_members: Some(4),
                ..Default::default()
            },
        );
        crate::store::settings::save(&cfg).unwrap();

        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "s-seq".into(),
                tab_id: "t-coord".into(),
                harness: "claude".into(),
                model: "tab-fallback-model".into(),
                cwd: repo_a_str.clone(),
                ..Default::default()
            },
            false,
        );
        let host = SwarmHost::new(mgr.clone(), driver.clone());

        // Validation error (empty goal) does not stop active workers when force=true.
        // Empty root_dir falls back to tab_meta.cwd and uses project-coord over tab-fallback-model.
        let t1 = host
            .start_new_task_coordinator("s-seq", "t-coord", "", "Task 1", "Initial goal", None, false)
            .unwrap();
        assert_eq!(t1.root_dir, crate::swarm_board::validated_swarm_root(&repo_a_str, None).unwrap());
        let t1_coord = t1.workers.iter().find(|w| w.name == "coordinator").unwrap();
        assert_eq!(t1_coord.effective_model(), "project-coord");

        // Spawn worker without explicit model/workspace -> inherits per-project overrides.
        let w1 = host
            .spawn_worker(
                &t1.swarm_id,
                SpawnWorkerInput {
                    name: "w1".into(),
                    brief: "Work slice 1".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(w1.effective_model(), "project-worker");
        assert_eq!(w1.workspace_mode, SwarmWorkspaceMode::Share);

        // force=true with invalid empty goal fails BEFORE stopping w1.
        let invalid = host.start_new_task_coordinator("s-seq", "t-coord", "", "Task 2", "  ", None, true);
        assert!(invalid.is_err());
        assert!(driver.cancelled_tabs().is_empty());

        // force=true with valid Task 2 stops w1, kills t1, and starts t2 via dispatch_runtime_call.
        let t2_val = host
            .dispatch_runtime_call(
                "create",
                serde_json::json!({
                    "sessionId": "s-seq",
                    "tabId": "t-coord",
                    "title": "Task 2",
                    "goal": "Second consecutive task",
                    "newTask": true,
                    "force": true,
                }),
            )
            .unwrap();
        let t2: SwarmSnapshot = serde_json::from_value(t2_val).unwrap();
        assert_ne!(t2.swarm_id, t1.swarm_id);
        assert_eq!(driver.cancelled_tabs().len(), 1);
        assert_eq!(driver.cancelled_tabs()[0].1, w1.tab_id.unwrap());
        assert_eq!(
            mgr.get_swarm_snapshot(&t1.swarm_id).unwrap().superseded_by.as_deref(),
            Some(t2.swarm_id.as_str())
        );
    }

    type OnSpawn = Box<dyn Fn() -> Result<()> + Send>;

    struct MockRemoteDispatcher {
        auto_target: Mutex<SwarmMachineTarget>,
        auto_calls: Mutex<Vec<Option<String>>>,
        spawned: Mutex<Vec<RemoteWorkerSpawnRequest>>,
        prompts: Mutex<Vec<(SwarmMachineTarget, String, String, String)>>,
        cancelled: Mutex<Vec<(SwarmMachineTarget, String, String)>>,
        busy: Mutex<HashMap<(String, String), bool>>,
        next_id: AtomicU64,
        /// The device cannot be reached: every call to it fails, and it counts as busy.
        offline: AtomicBool,
        /// The device answers, but no longer has any of the chats.
        gone: AtomicBool,
        /// The device is a cloud VM that is stopped.
        asleep: AtomicBool,
        /// Which board messages each prompt carried.
        deliveries: Mutex<Vec<String>>,
        /// Runs on every busy check, before it answers: what a device that hangs holds up.
        on_busy: Mutex<Option<Box<dyn Fn() + Send>>>,
        /// Runs while the device starts a worker; an error is the device refusing it.
        on_spawn: Mutex<Option<OnSpawn>>,
    }

    impl MockRemoteDispatcher {
        fn new(auto_target: SwarmMachineTarget) -> Self {
            Self {
                auto_target: Mutex::new(auto_target),
                auto_calls: Mutex::new(Vec::new()),
                spawned: Mutex::new(Vec::new()),
                prompts: Mutex::new(Vec::new()),
                cancelled: Mutex::new(Vec::new()),
                busy: Mutex::new(HashMap::new()),
                next_id: AtomicU64::new(1),
                offline: AtomicBool::new(false),
                gone: AtomicBool::new(false),
                asleep: AtomicBool::new(false),
                deliveries: Mutex::new(Vec::new()),
                on_busy: Mutex::new(None),
                on_spawn: Mutex::new(None),
            }
        }

        fn set_busy(&self, session_id: &str, tab_id: &str, busy: bool) {
            self.busy
                .lock()
                .unwrap()
                .insert((session_id.to_string(), tab_id.to_string()), busy);
        }

        fn reach(&self) -> Result<()> {
            if self.offline.load(Ordering::SeqCst) {
                bail!("Target host is not connected.");
            }
            Ok(())
        }
    }

    impl SwarmRemoteDispatcher for MockRemoteDispatcher {
        fn spawn_remote_worker(&self, req: &RemoteWorkerSpawnRequest) -> Result<RemoteWorkerBinding> {
            self.spawned.lock().unwrap().push(req.clone());
            if let Some(on_spawn) = self.on_spawn.lock().unwrap().as_ref() {
                on_spawn()?;
            }
            let n = self.next_id.fetch_add(1, Ordering::SeqCst);
            let sid = format!("remote-sess-{n}");
            let tid = format!("remote-tab-{n}");
            self.set_busy(&sid, &tid, true);
            Ok(RemoteWorkerBinding {
                session_id: sid,
                tab_id: tid,
                machine_target: req.machine_target.clone(),
                worktree_path: Some(format!("/remote/worktrees/{}", req.worker_name)),
            })
        }

        fn send_remote_prompt(
            &self,
            target: &SwarmMachineTarget,
            session_id: &str,
            tab_id: &str,
            prompt: String,
        ) -> Result<()> {
            self.reach()?;
            if prompt.len() > crate::cloud_agents::mailbox::MAX_TEXT {
                bail!("payload-invalid");
            }
            self.prompts.lock().unwrap().push((
                target.clone(),
                session_id.to_string(),
                tab_id.to_string(),
                prompt,
            ));
            self.set_busy(session_id, tab_id, true);
            Ok(())
        }

        fn cancel_remote_turn(
            &self,
            target: &SwarmMachineTarget,
            session_id: &str,
            tab_id: &str,
        ) -> Result<()> {
            self.reach()?;
            self.cancelled.lock().unwrap().push((
                target.clone(),
                session_id.to_string(),
                tab_id.to_string(),
            ));
            self.set_busy(session_id, tab_id, false);
            Ok(())
        }

        fn is_remote_busy(
            &self,
            _target: &SwarmMachineTarget,
            session_id: &str,
            tab_id: &str,
        ) -> bool {
            if let Some(on_busy) = self.on_busy.lock().unwrap().as_ref() {
                on_busy();
            }
            self.reach().is_err()
                || self
                    .busy
                    .lock()
                    .unwrap()
                    .get(&(session_id.to_string(), tab_id.to_string()))
                    .copied()
                    .unwrap_or(false)
        }

        fn remote_tab_state(&self, target: &SwarmMachineTarget, session_id: &str, tab_id: &str) -> RemoteTabState {
            let busy = self.is_remote_busy(target, session_id, tab_id);
            if self.reach().is_err() {
                RemoteTabState::Away
            } else if self.gone.load(Ordering::SeqCst) {
                RemoteTabState::Gone
            } else if self.asleep.load(Ordering::SeqCst) {
                RemoteTabState::Asleep
            } else if busy {
                RemoteTabState::Busy
            } else {
                RemoteTabState::Free
            }
        }

        fn send_remote_wake(
            &self,
            target: &SwarmMachineTarget,
            session_id: &str,
            tab_id: &str,
            prompt: String,
            delivery: &str,
        ) -> Result<()> {
            self.deliveries.lock().unwrap().push(delivery.to_string());
            self.send_remote_prompt(target, session_id, tab_id, prompt)
        }

        fn resolve_auto_target(&self, required_agent: Option<&str>) -> Result<SwarmMachineTarget> {
            self.auto_calls
                .lock()
                .unwrap()
                .push(required_agent.map(str::to_owned));
            Ok(self.auto_target.lock().unwrap().clone())
        }
    }

    #[test]
    fn heterogeneous_workers_resolve_distinct_transports_and_fallback_settings() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let root_str = tmp.path().to_string_lossy().into_owned();

        let mut cfg = crate::store::settings::load();
        cfg.orchestrator.swarm_worker_agent = Some("antigravity".into());
        cfg.orchestrator.swarm_worker_model = Some("gemini-3-pro".into());
        cfg.orchestrator.swarm_worker_effort = Some("high".into());
        crate::store::settings::save(&cfg).unwrap();

        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        // Coordinator runs codex on ExperimentalCodexStdio; workers targeting other
        // harnesses must never blindly inherit ExperimentalCodexStdio.
        driver.insert_tab(
            TabMeta {
                session_id: "sess-hetero".into(),
                tab_id: "tab-coord".into(),
                harness: "codex".into(),
                model: "gpt-5.4".into(),
                cwd: root_str,
                permission_mode: Some("bypassPermissions".into()),
                transport: AgentTransport::ExperimentalCodexStdio,
                title: Some("Hetero Swarm".into()),
            },
            false,
        );

        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let (snap, _) = host
            .ensure_coordinator("sess-hetero", "tab-coord", Some("Hetero"), Some("Mixed agents"))
            .unwrap();

        // 1. Omitted agent/effort inherits swarm_worker_agent ("antigravity") + swarm_worker_effort ("high").
        let w_default = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "agy-default".into(),
                    brief: "Run ACP analysis".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(w_default.agent.as_deref(), Some("antigravity"));
        assert_eq!(w_default.effort.as_deref(), Some("high"));
        assert_eq!(w_default.effective_model(), "gemini-3-pro");
        let agy_tab = driver
            .tab_meta("sess-hetero", w_default.tab_id.as_deref().unwrap())
            .unwrap();
        assert_eq!(agy_tab.harness, "antigravity");
        assert_eq!(agy_tab.transport, AgentTransport::StructuredStdio);

        // 2. Explicit claude worker with xhigh effort resolves StructuredStdio (never ExperimentalCodexStdio).
        let w_claude = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "claude-eng".into(),
                    agent: Some("claude".into()),
                    model: Some("claude-opus-4-6".into()),
                    effort: Some("xhigh".into()),
                    brief: "Implement backend".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(w_claude.agent.as_deref(), Some("claude"));
        assert_eq!(w_claude.effort.as_deref(), Some("xhigh"));
        let claude_tab = driver
            .tab_meta("sess-hetero", w_claude.tab_id.as_deref().unwrap())
            .unwrap();
        assert_eq!(claude_tab.harness, "claude");
        assert_eq!(claude_tab.transport, AgentTransport::StructuredStdio);

        // 3. Explicit codex worker matching coordinator keeps ExperimentalCodexStdio.
        let w_codex = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "codex-eng".into(),
                    agent: Some("codex".into()),
                    model: Some("gpt-5.4".into()),
                    effort: Some("max".into()),
                    brief: "Write tests".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let codex_tab = driver
            .tab_meta("sess-hetero", w_codex.tab_id.as_deref().unwrap())
            .unwrap();
        assert_eq!(codex_tab.harness, "codex");
        assert_eq!(codex_tab.transport, AgentTransport::ExperimentalCodexStdio);

        // 4. Switching agent + effort + model on live worker updates member state.
        let switched = host
            .switch_model(
                &snap.swarm_id,
                "claude-eng",
                Some("claude-sonnet-4-6".into()),
                Some("claude".into()),
                Some("medium".into()),
            )
            .unwrap();
        assert_eq!(switched.desired_model, "claude-sonnet-4-6");
        assert_eq!(switched.effort.as_deref(), Some("medium"));
    }

    #[test]
    fn remote_dispatcher_handles_auto_resolution_spawn_wake_and_cancel() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let driver = Arc::new(MockSessionDriver::new());
        driver.insert_tab(
            TabMeta {
                session_id: "sess-local".into(),
                tab_id: "tab-coord".into(),
                harness: "claude".into(),
                model: "claude-opus-4-6".into(),
                cwd: tmp.path().to_string_lossy().into_owned(),
                permission_mode: None,
                transport: AgentTransport::StructuredStdio,
                title: Some("Remote Swarm".into()),
            },
            false,
        );

        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let (snap, _) = host
            .ensure_coordinator("sess-local", "tab-coord", Some("Fleet"), Some("Dispatch remotely"))
            .unwrap();

        // Without a remote dispatcher, non-local targets fail with a clear error.
        let err = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "remote-fail".into(),
                    brief: "Should fail without dispatcher".into(),
                    machine_target: Some(parse_machine_target_token("machine:mac-studio").unwrap()),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert!(format!("{err:#}").contains("no connection to other machines"), "{err:#}");

        // Without a remote dispatcher, `auto` falls back to Local and creates a local tab.
        let local_fallback = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "auto-local".into(),
                    brief: "Fallback to local".into(),
                    machine_target: Some(parse_machine_target_token("auto").unwrap()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(local_fallback.machine_target.kind, SwarmMachineKind::Local);
        assert!(local_fallback.tab_id.is_some());

        // Install a mock remote dispatcher whose `auto` resolves to `machine:mac-studio`.
        let remote_target = parse_machine_target_token("machine:mac-studio").unwrap();
        let dispatcher = Arc::new(MockRemoteDispatcher::new(remote_target.clone()));
        host.set_remote_dispatcher(dispatcher.clone());

        let tabs_before = driver.tabs.lock().unwrap().len();
        let remote_worker = host
            .spawn_worker(
                &snap.swarm_id,
                SpawnWorkerInput {
                    name: "gpu-worker".into(),
                    agent: Some("codex".into()),
                    model: Some("gpt-5.4".into()),
                    effort: Some("high".into()),
                    workspace_mode: Some(SwarmWorkspaceMode::Branch),
                    brief: "Run remote build".into(),
                    machine_target: Some(parse_machine_target_token("auto").unwrap()),
                    project: Some("repo-remote".into()),
                    ..Default::default()
                },
            )
            .unwrap();

        // Local driver was NOT used for the remote worker.
        assert_eq!(driver.tabs.lock().unwrap().len(), tabs_before);
        assert_eq!(remote_worker.machine_target, remote_target);
        assert_eq!(remote_worker.agent.as_deref(), Some("codex"));
        assert_eq!(remote_worker.effort.as_deref(), Some("high"));
        assert_eq!(
            remote_worker.worktree_path.as_deref(),
            Some("/remote/worktrees/gpu-worker")
        );
        assert_eq!(
            dispatcher.auto_calls.lock().unwrap().as_slice(),
            &[Some("codex".to_string())]
        );
        {
            let spawned = dispatcher.spawned.lock().unwrap();
            assert_eq!(spawned.len(), 1);
            assert_eq!(spawned[0].worker_name, "gpu-worker");
            assert_eq!(spawned[0].harness, "codex");
            assert_eq!(spawned[0].model, "gpt-5.4");
            assert_eq!(spawned[0].effort.as_deref(), Some("high"));
            assert_eq!(spawned[0].project.as_deref(), Some("repo-remote"));
            assert!(spawned[0].initial_prompt.contains("Run remote build"));
        }

        // Park the remote worker; while remote busy=true, posting a mention must NOT wake yet.
        let rsid = remote_worker.session_id.clone().unwrap();
        let rtid = remote_worker.tab_id.clone().unwrap();
        let head = mgr.get_swarm_snapshot(&snap.swarm_id).unwrap().messages.last().unwrap().seq;
        mgr.read_for_member(&snap.swarm_id, "gpu-worker", 0, None).unwrap();
        host.park_and_pump(&snap.swarm_id, "gpu-worker", head, SwarmWakeMode::Mentions)
            .unwrap();
        host.post_message_and_pump(
            &snap.swarm_id,
            "coordinator",
            "@gpu-worker check status".into(),
            PostMessageOptions::default(),
        )
        .unwrap();
        assert!(dispatcher.prompts.lock().unwrap().is_empty(), "busy remote worker must not be woken yet");

        // Mark remote worker idle -> pump dispatches wake via send_remote_prompt.
        dispatcher.set_busy(&rsid, &rtid, false);
        let delivered = host.pump(&snap.swarm_id);
        assert_eq!(delivered, 1);
        {
            let prompts = dispatcher.prompts.lock().unwrap();
            assert_eq!(prompts.len(), 1);
            assert_eq!(prompts[0].0, remote_target);
            assert!(prompts[0].3.contains("Swarm wake through sequence"));
        }

        // Killing the remote worker cancels the turn via cancel_remote_turn (not local driver).
        let cancelled_local_before = driver.cancelled_tabs().len();
        let killed = host.kill_worker(&snap.swarm_id, "gpu-worker").unwrap();
        assert_eq!(killed.state, SwarmMemberState::Killed);
        assert_eq!(driver.cancelled_tabs().len(), cancelled_local_before);
        assert_eq!(dispatcher.cancelled.lock().unwrap().len(), 1);
        assert_eq!(dispatcher.cancelled.lock().unwrap()[0].0, remote_target);
    }

    /// No device: reports are handed to the relay by the tests themselves.
    struct NoTransport;

    impl crate::fleet::RemoteHostRpcTransport for NoTransport {
        fn list_host_candidates(&self) -> Result<Vec<crate::fleet::FleetHostCandidate>> {
            Ok(Vec::new())
        }
        fn host_resources(&self, _target_token: &str) -> Result<serde_json::Value> {
            bail!("no device")
        }
        fn rpc_call(&self, _target_token: &str, _method: &str, _params: serde_json::Value) -> Result<serde_json::Value> {
            bail!("no device")
        }
    }

    /// A swarm whose coordinator runs here, in `acceptEdits`, and whose workers can run on a device.
    struct RemoteSwarm {
        host: Arc<SwarmHost>,
        driver: Arc<MockSessionDriver>,
        device: Arc<MockRemoteDispatcher>,
        swarm_id: String,
        _tmp: tempfile::TempDir,
    }

    impl RemoteSwarm {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
            let driver = Arc::new(MockSessionDriver::new());
            driver.insert_tab(
                TabMeta {
                    session_id: "sess-local".into(),
                    tab_id: "tab-coord".into(),
                    harness: "claude".into(),
                    model: "claude-opus-4-6".into(),
                    cwd: tmp.path().to_string_lossy().into_owned(),
                    permission_mode: Some("acceptEdits".into()),
                    transport: AgentTransport::StructuredStdio,
                    title: None,
                },
                false,
            );
            let device = Arc::new(MockRemoteDispatcher::new(parse_machine_target_token("machine:dev-server").unwrap()));
            let host = Arc::new(SwarmHost::new(mgr, driver.clone()).with_remote_dispatcher(device.clone()));
            *host.fleet_relay.write().unwrap() = Some(Arc::new(crate::fleet::FleetSwarmRelay::new(Arc::new(NoTransport))));
            let (snap, _) = host
                .ensure_coordinator("sess-local", "tab-coord", Some("Fleet"), Some("Work on a device"))
                .unwrap();
            Self { host, driver, device, swarm_id: snap.swarm_id, _tmp: tmp }
        }

        fn input(name: &str) -> SpawnWorkerInput {
            SpawnWorkerInput {
                name: name.into(),
                brief: format!("BRIEF of {name}"),
                machine_target: Some(parse_machine_target_token("machine:dev-server").unwrap()),
                ..Default::default()
            }
        }

        fn add(&self, name: &str) -> SwarmMember {
            self.host.spawn_worker(&self.swarm_id, Self::input(name)).unwrap()
        }

        fn post(&self, text: impl Into<String>) {
            self.host
                .post_message_and_pump(&self.swarm_id, "coordinator", text.into(), PostMessageOptions::default())
                .unwrap();
        }

        /// The app started again, with the same board on disk and the same device.
        fn restarted(self) -> Self {
            let mgr = Arc::new(SwarmManager::with_root(self._tmp.path().join("swarms")).unwrap());
            let host = Arc::new(SwarmHost::new(mgr, self.driver.clone()).with_remote_dispatcher(self.device.clone()));
            *host.fleet_relay.write().unwrap() = Some(Arc::new(crate::fleet::FleetSwarmRelay::new(Arc::new(NoTransport))));
            Self { host, ..self }
        }

        /// The worker's turn on the device ends with `report`.
        fn report(&self, member: &SwarmMember, report: &str) {
            let (sid, tid) = (member.session_id.as_deref().unwrap(), member.tab_id.as_deref().unwrap());
            self.device.set_busy(sid, tid, false);
            self.host.notify_remote_turn_completed(sid, tid, Some(report), false, None, None).unwrap();
        }

        fn prompts(&self) -> Vec<String> {
            self.device.prompts.lock().unwrap().iter().map(|sent| sent.3.clone()).collect()
        }

        /// Posts `count` long messages for `w1` that nothing sends yet.
        fn pile_up(&self, count: usize) {
            for n in 0..count {
                let text = format!("@w1 START-{n}. {} END-{n}.", "y".repeat(5_000));
                self.host.manager().post_message(&self.swarm_id, "coordinator", text).unwrap();
            }
        }

        /// Ends the worker's turns until nothing more is sent to it.
        fn work_off(&self, member: &SwarmMember) {
            for _ in 0..100 {
                let sent = self.prompts().len();
                self.report(member, "did that part");
                if self.prompts().len() == sent {
                    return;
                }
            }
            panic!("the messages never end");
        }

        /// Every one of the `count` messages of [`Self::pile_up`] arrived whole, once and in order.
        fn assert_all_arrived(&self, count: usize) {
            let sent = self.prompts().join("\n");
            let places: Vec<_> = (0..count)
                .flat_map(|n| [format!("START-{n}."), format!("END-{n}.")])
                .map(|mark| {
                    assert_eq!(sent.matches(&mark).count(), 1, "{mark}");
                    sent.find(&mark).unwrap()
                })
                .collect();
            assert!(places.is_sorted());
        }

        fn member(&self, name: &str) -> SwarmMember {
            let snap = self.host.manager().get_swarm_snapshot(&self.swarm_id).unwrap();
            snap.workers.into_iter().find(|m| m.name == name).unwrap()
        }
    }

    #[test]
    fn a_message_posted_while_a_remote_worker_runs_reaches_it_after_its_turn() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.post("@w1 EXTRA step");
        assert!(swarm.prompts().is_empty(), "its turn still runs");

        swarm.report(&worker, "first report");
        let prompts = swarm.prompts();
        assert_eq!(prompts.len(), 1, "{prompts:?}");
        assert!(prompts[0].contains("EXTRA step"));
        assert!(!prompts[0].contains("BRIEF of w1"), "the brief was its first prompt: {}", prompts[0]);
        assert!(!prompts[0].contains("first report"), "it wrote that itself: {}", prompts[0]);

        swarm.report(&worker, "second report");
        assert_eq!(swarm.prompts().len(), 1, "nothing new was posted for it");
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Waiting);
    }

    #[test]
    fn a_remote_worker_gets_the_coordinators_permission_mode() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        swarm.add("w1");
        swarm
            .host
            .switch_model(&swarm.swarm_id, "w1", None, Some("codex".into()), None)
            .unwrap();

        let modes: Vec<_> = swarm.device.spawned.lock().unwrap().iter().map(|req| req.permission_mode.clone()).collect();
        assert_eq!(modes, [Some("acceptEdits".to_string()), Some("acceptEdits".to_string())], "at its start and after a provider switch");
    }

    #[test]
    fn a_remote_worker_is_not_started_when_its_coordinators_mode_is_unknown() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        swarm.add("w1");
        swarm.driver.tabs.lock().unwrap().clear();

        let added = swarm.host.spawn_worker(&swarm.swarm_id, RemoteSwarm::input("w2")).unwrap_err();
        assert!(format!("{added:#}").contains("permission mode"), "{added:#}");
        let switched = swarm.host.switch_model(&swarm.swarm_id, "w1", None, Some("codex".into()), None).unwrap_err();
        assert!(format!("{switched:#}").contains("permission mode"), "{switched:#}");
        assert_eq!(swarm.device.spawned.lock().unwrap().len(), 1);
        assert!(swarm.device.cancelled.lock().unwrap().is_empty(), "the worker it had keeps running");
    }

    #[test]
    fn a_remote_worker_woken_for_a_message_it_may_no_longer_see_is_kept() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.host.manager().set_member_channels(&swarm.swarm_id, "w1", Some(vec!["ops".into()])).unwrap();
        swarm.report(&worker, "ready");
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm
            .host
            .post_message_and_pump(
                &swarm.swarm_id,
                "coordinator",
                "@w1 in a channel".into(),
                PostMessageOptions { channel: Some("ops".into()), ..Default::default() },
            )
            .unwrap();
        swarm.host.manager().archive_channel(&swarm.swarm_id, "ops").unwrap();
        swarm.device.offline.store(false, Ordering::SeqCst);
        swarm.host.resume_remote_workers();
        assert_eq!(swarm.prompts().len(), 1, "it was woken");

        swarm.report(&worker, "done with it");
        assert!(swarm.member("w1").is_live());
    }

    #[test]
    fn a_remote_worker_is_refused_both_an_own_branch_and_a_given_folder() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let err = swarm
            .host
            .spawn_worker(
                &swarm.swarm_id,
                SpawnWorkerInput {
                    workspace_mode: Some(SwarmWorkspaceMode::Branch),
                    cwd: Some("/work/alpha".into()),
                    ..RemoteSwarm::input("w1")
                },
            )
            .unwrap_err();

        assert!(format!("{err:#}").contains("leave cwd out"), "{err:#}");
        assert!(swarm.device.spawned.lock().unwrap().is_empty());
        let snap = swarm.host.manager().get_swarm_snapshot(&swarm.swarm_id).unwrap();
        assert!(snap.workers.iter().all(|m| m.name != "w1"), "nothing is left of it on the board");
    }

    #[test]
    fn a_worker_killed_while_its_device_is_away_is_stopped_when_the_device_answers() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        swarm.add("w1");
        swarm.device.offline.store(true, Ordering::SeqCst);

        let killed = swarm.host.kill_worker_reported(&swarm.swarm_id, "w1").unwrap();
        assert_eq!(killed.member.state, SwarmMemberState::Killed);
        assert!(killed.still_running.is_some_and(|why| why.contains("not connected")));
        assert!(swarm.member("w1").stop_pending);
        let taken = swarm.host.spawn_worker(&swarm.swarm_id, RemoteSwarm::input("w1")).unwrap_err();
        assert!(format!("{taken:#}").contains("may still be running"), "{taken:#}");
        swarm.host.resume_remote_workers();
        assert!(swarm.member("w1").stop_pending, "the device is still away");

        swarm.device.offline.store(false, Ordering::SeqCst);
        swarm.host.resume_remote_workers();
        assert_eq!(swarm.device.cancelled.lock().unwrap().len(), 1);
        assert!(!swarm.member("w1").stop_pending);
        swarm.host.resume_remote_workers();
        assert_eq!(swarm.device.cancelled.lock().unwrap().len(), 1, "stopped once");
        swarm.add("w1");
    }

    /// A stop has no eyes: by then a person may work in the chat, and it would
    /// cut their turn off. It is said on the board instead.
    #[test]
    fn a_worker_killed_long_before_its_device_answers_is_not_stopped_and_the_board_says_so() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        let (sid, tid) = (worker.session_id.clone().unwrap(), worker.tab_id.clone().unwrap());
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm.host.kill_worker_reported(&swarm.swarm_id, "w1").unwrap();
        swarm.host.manager().set_last_active_for_tests(&swarm.swarm_id, "w1", chrono::Utc::now() - chrono::Duration::hours(2));
        // A person goes on in the chat; what the device says of it does not make the kill younger.
        swarm.device.set_busy(&sid, &tid, true);
        swarm.host.notify_remote_turn_completed(&sid, &tid, Some("theirs"), false, None, Some(9)).unwrap();
        let said = || -> Vec<SwarmBoardMessage> {
            let snap = swarm.host.manager().get_swarm_snapshot(&swarm.swarm_id).unwrap();
            snap.messages.into_iter().filter(|m| m.sender == HOST_HANDLE).collect()
        };

        swarm.device.offline.store(false, Ordering::SeqCst);
        swarm.host.resume_remote_workers();
        swarm.host.resume_remote_workers();
        assert!(swarm.device.cancelled.lock().unwrap().is_empty(), "their turn goes on");
        assert!(!swarm.member("w1").stop_pending);
        assert_eq!(said().len(), 1, "said once: {:?}", said());
        assert!(said()[0].text.starts_with("The worker w1 was taken off") && said()[0].text.contains("stop it there"), "{:?}", said());
        assert!(said()[0].mentions.is_empty() && !said()[0].text.contains('@'), "it wakes nobody, not w1-2 either");
        // Its name is free again.
        assert!(swarm.add("w1").is_live());
    }

    #[test]
    fn a_worker_killed_minutes_before_its_device_answers_is_stopped_though_it_is_busy() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.device.set_busy(worker.session_id.as_deref().unwrap(), worker.tab_id.as_deref().unwrap(), true);
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm.host.kill_worker_reported(&swarm.swarm_id, "w1").unwrap();
        swarm.host.manager().set_last_active_for_tests(&swarm.swarm_id, "w1", chrono::Utc::now() - chrono::Duration::minutes(10));
        swarm.device.offline.store(false, Ordering::SeqCst);
        swarm.host.resume_remote_workers();
        assert_eq!(swarm.device.cancelled.lock().unwrap().len(), 1);
        assert!(!swarm.member("w1").stop_pending);
        let snap = swarm.host.manager().get_swarm_snapshot(&swarm.swarm_id).unwrap();
        assert!(snap.messages.iter().all(|m| m.sender != HOST_HANDLE));
    }

    #[test]
    fn only_a_kill_known_to_be_old_is_too_late_to_stop() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let mut member = swarm.add("w1");
        let now = chrono::Utc::now();
        for (ago, late) in [(chrono::Duration::minutes(59), false), (chrono::Duration::minutes(61), true), (chrono::Duration::hours(-3), false)] {
            member.last_active_at = Some((now - ago).to_rfc3339());
            assert_eq!(killed_long_ago(&member, now), late, "{ago}");
        }
        for unknown in [None, Some("yesterday".to_string())] {
            member.last_active_at = unknown;
            assert!(!killed_long_ago(&member, now), "stopped, as before");
        }
    }

    #[test]
    fn a_turn_end_sent_twice_is_posted_once() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        let (sid, tid) = (worker.session_id.clone().unwrap(), worker.tab_id.clone().unwrap());
        swarm.device.set_busy(&sid, &tid, false);
        let ends = |seq: u64, report: &str| {
            let params = serde_json::json!({ "sessionId": sid, "tabId": tid, "summary": report, "turnSeq": seq });
            swarm.host.dispatch_runtime_call("remoteTurnCompleted", params).unwrap()
        };
        let reports = || -> Vec<String> {
            let snap = swarm.host.manager().get_swarm_snapshot(&swarm.swarm_id).unwrap();
            snap.messages.into_iter().filter(|m| m.sender == "w1").map(|m| m.text).collect()
        };

        ends(7, "first");
        assert_eq!(ends(7, "first")["relayed"], true, "taken, so the window stops sending it");
        assert_eq!(reports(), ["first"]);
        ends(12, "second");
        assert_eq!(reports(), ["first", "second"]);

        let reopened = SwarmManager::with_root(swarm._tmp.path().join("swarms")).unwrap();
        assert!(reopened.remote_turn_reported(&swarm.swarm_id, &worker.id, &tid, 12), "also after a restart");
        assert!(!reopened.remote_turn_reported(&swarm.swarm_id, &worker.id, &tid, 13));
        assert!(!reopened.remote_turn_reported(&swarm.swarm_id, &worker.id, "another-tab", 3));
    }

    #[test]
    fn killing_a_worker_again_whose_device_never_answers_frees_its_name() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        swarm.add("w1");
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm.host.kill_worker_reported(&swarm.swarm_id, "w1").unwrap();
        let taken = swarm.host.spawn_worker(&swarm.swarm_id, RemoteSwarm::input("w1")).unwrap_err();
        assert!(format!("{taken:#}").contains("kill '@w1' again"), "{taken:#}");

        let forgotten = swarm.host.kill_worker_reported(&swarm.swarm_id, "w1").unwrap();
        assert!(forgotten.still_running.is_some(), "its agent may still run, and the answer says so");
        assert!(!forgotten.member.stop_pending);
        assert!(!swarm.member("w1").stop_pending);

        swarm.device.offline.store(false, Ordering::SeqCst);
        assert!(swarm.add("w1").is_live());
    }

    #[test]
    fn a_worker_killed_while_its_device_starts_it_is_stopped_when_the_device_answers() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let (host, device, swarm_id) = (swarm.host.clone(), swarm.device.clone(), swarm.swarm_id.clone());
        *swarm.device.on_spawn.lock().unwrap() = Some(Box::new(move || -> Result<()> {
            host.kill_worker(&swarm_id, "w1")?;
            device.offline.store(true, Ordering::SeqCst);
            Ok(())
        }));
        swarm.host.spawn_worker(&swarm.swarm_id, RemoteSwarm::input("w1")).unwrap_err();
        *swarm.device.on_spawn.lock().unwrap() = None;
        assert!(swarm.member("w1").stop_pending);

        swarm.device.offline.store(false, Ordering::SeqCst);
        swarm.host.resume_remote_workers();
        let cancelled = swarm.device.cancelled.lock().unwrap().clone();
        assert_eq!(cancelled.len(), 1);
        assert_eq!(cancelled[0].1, "remote-sess-1");
        assert!(!swarm.member("w1").stop_pending);
    }

    #[test]
    fn without_an_app_the_answer_about_other_machines_comes_at_once() {
        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        let mut asked = sink.subscribe();
        let started = Instant::now();
        let refused = ask_the_app(&*sink, false, "rpc", serde_json::json!({}), Duration::from_secs(120)).unwrap_err();
        assert!(asked.try_recv().is_err(), "nobody is there to be asked");
        // Nothing was started anywhere, so nobody is sent to look for it.
        assert_eq!(remote_call_error("machine.sessions.create", &refused).to_string(), NO_APP_HERE);

        // Auto takes the machine the team is led from.
        let agents = vec!["codex".to_string()];
        let transport = Arc::new(crate::fleet::ProductionHostRpcTransport::new(std::env::temp_dir(), "This computer", agents));
        let to = sink.clone();
        transport.set_remote_candidates_provider(move || {
            ask_the_app(&*to, false, "candidates", serde_json::json!({}), Duration::from_secs(20)).map_err(|e| anyhow!("{}", e.message))?;
            Ok(Vec::new())
        });
        let candidates = crate::fleet::RemoteHostRpcTransport::list_host_candidates(&*transport).unwrap();
        assert_eq!(candidates.iter().map(|c| c.target_token.as_str()).collect::<Vec<_>>(), ["local"]);
        assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());

        // With one it is asked, and waited for.
        let late = ask_the_app(&*sink, true, "rpc", serde_json::json!({}), Duration::from_millis(20)).unwrap_err();
        assert_eq!(late.code, "window_unavailable");
        assert_eq!(&*asked.try_recv().unwrap().event, "fleet_control_request");
    }

    #[test]
    fn a_create_the_device_did_not_answer_says_the_worker_may_run_there() {
        let unanswered = crate::control::ControlError::new("window_unavailable", "No answer in time.", None::<String>);
        let refused = crate::control::ControlError::new("fleet_error", "No such project.", None::<String>);

        assert!(remote_call_error("machine.sessions.create", &unanswered).to_string().contains("may have started"));
        assert_eq!(remote_call_error("machine.sessions.create", &refused).to_string(), "No such project.");
        assert_eq!(remote_call_error("machine.send", &unanswered).to_string(), "No answer in time.");
    }

    #[test]
    fn a_failed_provider_switch_leaves_a_worker_that_can_go_on() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let input = SpawnWorkerInput { project: Some("alpha".into()), ..RemoteSwarm::input("w1") };
        let before = swarm.host.spawn_worker(&swarm.swarm_id, input).unwrap();
        let switch = || swarm.host.switch_model(&swarm.swarm_id, "w1", None, Some("codex".into()), None);
        *swarm.device.on_spawn.lock().unwrap() = Some(Box::new(|| -> Result<()> { bail!("codex is not installed") }));

        let failed = format!("{:#}", switch().unwrap_err());
        assert!(failed.contains("codex is not installed") && failed.contains("post to @w1"), "{failed}");
        let kept = swarm.member("w1");
        assert_eq!(kept.state, SwarmMemberState::Waiting);
        assert_eq!((&kept.agent, &kept.tab_id), (&before.agent, &before.tab_id));
        swarm.post("@w1 go on");
        assert_eq!(swarm.prompts().len(), 1, "its earlier chat is sent to again");

        *swarm.device.on_spawn.lock().unwrap() = None;
        switch().unwrap();
        let projects: Vec<_> = swarm.device.spawned.lock().unwrap().iter().map(|req| req.project.clone()).collect();
        assert_eq!(projects, vec![Some("alpha".to_string()); 3], "the device is told the project each time");
    }

    #[test]
    fn a_message_posted_while_a_device_is_away_goes_out_when_it_answers() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm.post("@w1 while away");
        assert!(swarm.prompts().is_empty());

        swarm.device.offline.store(false, Ordering::SeqCst);
        let resumed = swarm
            .host
            .dispatch_runtime_call("resumeRemoteWorkers", serde_json::json!({}))
            .unwrap();
        assert_eq!(resumed["delivered"], 1);
        assert!(swarm.prompts()[0].contains("while away"));
    }

    fn said_by_the_host(swarm: &RemoteSwarm) -> Vec<String> {
        let board = swarm.host.manager().read_board(&swarm.swarm_id, None, None, None).unwrap();
        board.into_iter().filter(|m| m.sender == HOST_HANDLE).map(|m| m.text).collect()
    }

    #[test]
    fn the_board_says_once_that_a_message_waits_for_a_device_that_is_away() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm.post("@w1 while away");
        swarm.post("@w1 and this");
        swarm.host.pump(&swarm.swarm_id);
        let said = said_by_the_host(&swarm);
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("@coordinator") && said[0].contains("w1") && !said[0].contains("@w1"), "{said:?}");

        // Back, and away once more: that is news again.
        swarm.device.offline.store(false, Ordering::SeqCst);
        swarm.host.resume_remote_workers();
        assert!(swarm.prompts()[0].contains("while away") && swarm.prompts()[0].contains("and this"));
        assert!(!swarm.prompts()[0].contains("does not answer"), "the notice is not for the worker");
        swarm.report(&worker, "ready again");
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm.post("@w1 later");
        assert_eq!(said_by_the_host(&swarm).len(), 2);
    }

    #[test]
    fn the_board_says_once_that_a_message_waits_for_a_vm_that_is_asleep() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        swarm.device.asleep.store(true, Ordering::SeqCst);
        swarm.post("@w1 are you there");
        swarm.host.pump(&swarm.swarm_id);
        assert!(swarm.prompts().is_empty());
        let said = said_by_the_host(&swarm);
        assert!(said.len() == 1 && said[0].contains("is asleep") && !said[0].contains("@w1"), "{said:?}");
        // Started by somebody: the message was kept.
        swarm.device.asleep.store(false, Ordering::SeqCst);
        swarm.host.pump(&swarm.swarm_id);
        assert!(swarm.prompts()[0].contains("are you there"));
    }

    #[test]
    fn the_board_says_that_a_worker_whose_chat_is_closed_gets_no_message_and_nothing_is_sent() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        swarm.device.gone.store(true, Ordering::SeqCst);
        swarm.post("@w1 are you there");
        swarm.host.pump(&swarm.swarm_id);
        assert!(swarm.prompts().is_empty());
        let said = said_by_the_host(&swarm);
        assert!(said.len() == 1 && said[0].contains("closed"), "{said:?}");
        // Shared again: the message was kept.
        swarm.device.gone.store(false, Ordering::SeqCst);
        swarm.host.pump(&swarm.swarm_id);
        assert!(swarm.prompts()[0].contains("are you there"));
    }

    #[test]
    fn messages_are_named_by_their_place_on_the_board_and_keep_the_name_when_sent_again() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        // Free when asked, and gone when the message goes: the answer never comes.
        let device = swarm.device.clone();
        struct Flaky(Arc<MockRemoteDispatcher>, AtomicBool);
        impl SwarmRemoteDispatcher for Flaky {
            fn spawn_remote_worker(&self, req: &RemoteWorkerSpawnRequest) -> Result<RemoteWorkerBinding> { self.0.spawn_remote_worker(req) }
            fn send_remote_prompt(&self, target: &SwarmMachineTarget, sid: &str, tid: &str, prompt: String) -> Result<()> { self.0.send_remote_prompt(target, sid, tid, prompt) }
            fn cancel_remote_turn(&self, target: &SwarmMachineTarget, sid: &str, tid: &str) -> Result<()> { self.0.cancel_remote_turn(target, sid, tid) }
            fn is_remote_busy(&self, target: &SwarmMachineTarget, sid: &str, tid: &str) -> bool { self.0.is_remote_busy(target, sid, tid) }
            fn send_remote_wake(&self, target: &SwarmMachineTarget, sid: &str, tid: &str, prompt: String, delivery: &str) -> Result<()> {
                if self.1.swap(false, Ordering::SeqCst) {
                    self.0.deliveries.lock().unwrap().push(delivery.to_string());
                    bail!("No answer in time.");
                }
                self.0.send_remote_wake(target, sid, tid, prompt, delivery)
            }
        }
        swarm.host.set_remote_dispatcher(Arc::new(Flaky(device, AtomicBool::new(true))));

        swarm.post("@w1 again");
        swarm.host.pump(&swarm.swarm_id);
        swarm.report(&worker, "did it");
        swarm.post("@w1 again");
        let named = swarm.device.deliveries.lock().unwrap().clone();
        assert_eq!(named.len(), 3, "{named:?}");
        assert_eq!(named[0], named[1], "the same message, sent again");
        assert_ne!(named[1], named[2], "the same words, posted twice, arrive twice");
        assert_eq!(swarm.prompts().len(), 2);
    }

    /// A device that takes each message once, by its name and words, and whose answer to the first is lost.
    struct LostAnswer {
        device: Arc<MockRemoteDispatcher>,
        taken: Mutex<HashSet<(String, String)>>,
        lose: AtomicBool,
        /// Runs once a message is taken, before the answer.
        on_taken: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    }

    impl SwarmRemoteDispatcher for LostAnswer {
        fn spawn_remote_worker(&self, req: &RemoteWorkerSpawnRequest) -> Result<RemoteWorkerBinding> { self.device.spawn_remote_worker(req) }
        fn send_remote_prompt(&self, target: &SwarmMachineTarget, sid: &str, tid: &str, prompt: String) -> Result<()> { self.device.send_remote_prompt(target, sid, tid, prompt) }
        fn cancel_remote_turn(&self, target: &SwarmMachineTarget, sid: &str, tid: &str) -> Result<()> { self.device.cancel_remote_turn(target, sid, tid) }
        fn is_remote_busy(&self, target: &SwarmMachineTarget, sid: &str, tid: &str) -> bool { self.device.is_remote_busy(target, sid, tid) }
        fn send_remote_wake(&self, target: &SwarmMachineTarget, sid: &str, tid: &str, prompt: String, delivery: &str) -> Result<()> {
            if self.taken.lock().unwrap().insert((delivery.to_string(), prompt.clone())) {
                self.device.send_remote_wake(target, sid, tid, prompt, delivery)?;
            }
            if let Some(on_taken) = self.on_taken.lock().unwrap().take() {
                on_taken();
            }
            if self.lose.swap(false, Ordering::SeqCst) {
                bail!("No answer in time.");
            }
            Ok(())
        }
    }

    impl LostAnswer {
        fn of(swarm: &RemoteSwarm, lose: bool) -> Arc<Self> {
            let lost = Arc::new(Self { device: swarm.device.clone(), taken: Mutex::default(), lose: AtomicBool::new(lose), on_taken: Mutex::new(None) });
            swarm.host.set_remote_dispatcher(lost.clone());
            lost
        }
    }

    #[test]
    fn a_worker_whose_device_took_a_message_without_an_answer_waits_after_that_turn_and_gets_the_next() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        LostAnswer::of(&swarm, true);

        swarm.post("@w1 first task");
        assert_eq!(swarm.prompts().len(), 1, "the device has it");
        // Its turn ends, and the message goes out again: the device knows it, and starts no turn.
        swarm.report(&worker, "did the first");
        swarm.host.pump(&swarm.swarm_id);
        assert_eq!(swarm.prompts().len(), 1, "it is not done twice");
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Waiting);
        assert_ne!(swarm.member("w1").wake_mode, SwarmWakeMode::Working, "no end of a turn would come");

        swarm.post("@w1 second task");
        let prompts = swarm.prompts();
        assert_eq!(prompts.len(), 2, "{prompts:?}");
        assert!(prompts[1].contains("second task") && !prompts[1].contains("first task"), "{}", prompts[1]);
        assert_eq!(swarm.member("w1").wake_mode, SwarmWakeMode::Working);
        swarm.report(&worker, "did the second");
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Waiting);
    }

    #[test]
    fn a_message_posted_before_an_unanswered_one_is_settled_goes_out_after_it_and_alone() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        LostAnswer::of(&swarm, true);

        swarm.post("@w1 first task");
        swarm.post("@w1 second task");
        assert_eq!(swarm.prompts().len(), 1, "the first still runs");
        swarm.report(&worker, "did the first");
        let prompts = swarm.prompts();
        assert_eq!(prompts.len(), 2, "{prompts:?}");
        assert!(prompts[1].contains("second task") && !prompts[1].contains("first task"), "{}", prompts[1]);
        swarm.report(&worker, "did the second");
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Waiting);
        assert_eq!(swarm.prompts().len(), 2);
    }

    #[test]
    fn a_worker_whose_turn_ends_before_its_device_answers_the_message_waits() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        let lost = LostAnswer::of(&swarm, false);
        let (manager, swarm_id) = (swarm.host.manager().clone(), swarm.swarm_id.clone());
        // As the window's report does; its pump waits for the one that sends.
        *lost.on_taken.lock().unwrap() = Some(Box::new(move || {
            manager.on_turn_finished(&swarm_id, "w1", SwarmTurnOutcome::Completed).unwrap();
        }));
        swarm.post("@w1 quick task");
        let (sid, tid) = (worker.session_id.as_deref().unwrap(), worker.tab_id.as_deref().unwrap());
        swarm.device.set_busy(sid, tid, false);
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Waiting);
        swarm.post("@w1 next task");
        assert_eq!(swarm.prompts().len(), 2);
    }

    #[test]
    fn the_coordinator_hears_that_a_workers_turn_failed_on_its_device() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        let (sid, tid) = (worker.session_id.as_deref().unwrap(), worker.tab_id.as_deref().unwrap());
        swarm.host.notify_remote_turn_completed(sid, tid, Some("[done] nearly"), true, Some("@w1 usage limit reached"), Some(4)).unwrap();
        let board = swarm.host.manager().read_board(&swarm.swarm_id, None, None, None).unwrap();
        let report = board.iter().find(|m| m.sender == "w1").expect("a turn that failed is reported");
        assert!(report.mentions.iter().any(|m| m == "coordinator") && report.text.contains("usage limit reached") && report.text.contains("nearly"), "{}", report.text);
        assert!(!report.is_done && !report.tags.iter().any(|tag| tag == "done"), "a failed turn is not a finished task");
        assert_eq!(report.mentions, ["coordinator"], "an error's words mention nobody");
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Killed);
    }

    #[test]
    fn the_coordinator_hears_that_a_workers_turn_failed_on_this_computer() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let here = |name: &str| {
            let input = SpawnWorkerInput { machine_target: None, ..RemoteSwarm::input(name) };
            let member = swarm.host.spawn_worker(&swarm.swarm_id, input).unwrap();
            (member.session_id.unwrap(), member.tab_id.unwrap())
        };
        let by = |name: &str| {
            let board = swarm.host.manager().read_board(&swarm.swarm_id, None, None, None).unwrap();
            board.into_iter().filter(|m| m.sender == name).collect::<Vec<_>>()
        };
        let (sid, tid) = here("w1");
        // Parked, so that the report wakes it.
        swarm.host.on_turn_completed("sess-local", "tab-coord", None).unwrap();
        let before = swarm.driver.dispatched_prompts().len();
        for _ in 0..2 {
            swarm.host.on_turn_completed(&sid, &tid, Some("usage limit reached, [done] @w2")).unwrap();
        }
        let said = by("w1");
        assert_eq!(said.len(), 1, "told once: {said:?}");
        assert!(said[0].text.contains("usage limit reached") && !said[0].is_done, "{}", said[0].text);
        assert_eq!(said[0].mentions, ["coordinator"]);
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Killed);
        assert_eq!(swarm.driver.dispatched_prompts().len(), before + 1, "the coordinator is woken for it");

        // Woken, and ended without reading why: taken off too, and told.
        let (sid, tid) = here("deaf");
        swarm.host.on_turn_completed(&sid, &tid, None).unwrap();
        swarm.driver.set_busy(&sid, &tid, false);
        swarm.post("@deaf are you there");
        swarm.host.on_turn_completed(&sid, &tid, None).unwrap();
        assert_eq!(swarm.member("deaf").state, SwarmMemberState::Killed);
        let said = by("deaf");
        assert_eq!(said.len(), 2, "{said:?}");
        assert_eq!(said[0].text, ENDED_WITHOUT_A_REPORT, "its first turn ended in silence");
        assert!(said[1].text.contains("without reading"), "{said:?}");

        // Stopped by a person: no failure, but the coordinator would wait for its report.
        let (sid, tid) = here("w2");
        swarm.host.on_turn_finished(&sid, &tid, SwarmTurnOutcome::Stopped { as_error: Some("stopped".into()) }).unwrap();
        assert_eq!(by("w2").into_iter().map(|m| m.text).collect::<Vec<_>>(), [STOPPED_AND_OFF]);
        // Taken off by the coordinator: what its agent says as it ends is no failure either.
        let (sid, tid) = here("w3");
        swarm.host.kill_worker(&swarm.swarm_id, "w3").unwrap();
        swarm.host.on_turn_completed(&sid, &tid, Some("exited")).unwrap();
        assert!(by("w3").is_empty());
    }

    #[test]
    fn a_worker_on_this_computer_is_told_to_report_on_the_board() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let prompts = driver.dispatched_prompts();
        let first = &prompts[0].2;
        assert!(first.contains("Backend slice"), "{first}");
        assert!(first.ends_with(REPORT_ON_THE_BOARD), "{first}");

        // And again with each message: hours later it may have lost what it was told at the start.
        let (sid, tid) = mgr.get_swarm_team(&swarm_id).unwrap().workers.into_iter().find(|m| m.name == "backend")
            .and_then(|m| m.session_id.zip(m.tab_id)).unwrap();
        driver.set_busy(&sid, &tid, false);
        host.on_turn_completed(&sid, &tid, None).unwrap();
        let next = host.post_message_and_pump(&swarm_id, "user", "@backend one more thing".into(), PostMessageOptions::default()).unwrap();
        let (_, tab, woken) = driver.dispatched_prompts().last().unwrap().clone();
        assert_eq!(tab, tid);
        assert_eq!(woken, format!("{} {REPORT_AGAIN}", wake_prompt(next.seq)));

        // One elsewhere has no board to post on: what it answers is relayed.
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        swarm.add("w1");
        let sent = swarm.device.spawned.lock().unwrap()[0].initial_prompt.clone();
        assert!(sent.contains("BRIEF of w1") && !sent.contains("post_message"), "{sent}");
    }

    #[test]
    fn a_done_report_wakes_the_coordinator_though_it_names_nobody() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, _mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let post = |text: &str| host.post_message_and_pump(&swarm_id, "backend", text.into(), PostMessageOptions::default()).unwrap();
        post("half way there");
        assert_eq!(prompts_to_coordinator(&driver), 0, "a plain post wakes nobody");
        let done = post("[done] shipped");
        assert_eq!(prompts_to_coordinator(&driver), 1);
        assert_eq!(driver.dispatched_prompts().last().unwrap().2, wake_prompt(done.seq));
    }

    #[test]
    fn the_coordinator_hears_once_that_a_worker_ended_without_a_report() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        let said = || {
            let board = mgr.read_board(&swarm_id, None, None, None).unwrap();
            board.into_iter().filter(|m| m.sender == "backend" && m.text == ENDED_WITHOUT_A_REPORT).count()
        };
        driver.set_busy("sess-1", &tab, false);
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        assert_eq!(said(), 1);
        assert_eq!(prompts_to_coordinator(&driver), 1, "the coordinator is woken for it");
        let parked = mgr.get_swarm_snapshot(&swarm_id).unwrap().workers.into_iter().find(|m| m.name == "backend").unwrap();
        assert!(parked.is_live(), "it stays on the team");

        host.on_turn_completed("sess-1", &tab, None).unwrap();
        assert_eq!(said(), 1, "said once");

        // Woken and read; then its turn ends, or it goes to wait by itself.
        let turn = |waits: bool| {
            host.post_message_and_pump(&swarm_id, "coordinator", "@backend anything new?".into(), PostMessageOptions::default()).unwrap();
            mgr.read_for_member(&swarm_id, "backend", 0, None).unwrap();
            if waits {
                mgr.park(&swarm_id, "backend", 0, SwarmWakeMode::Mentions).unwrap();
            }
            driver.set_busy("sess-1", &tab, false);
            host.on_turn_completed("sess-1", &tab, None).unwrap();
        };
        turn(false);
        assert_eq!(said(), 1, "an answer to the line does not bring the next line");
        let posts = |text: &str| host.post_message_and_pump(&swarm_id, "backend", text.into(), PostMessageOptions::default()).unwrap();
        posts("Half of it works.");
        turn(true);
        assert_eq!(said(), 1, "to wait in silence is its choice");
        turn(false);
        assert_eq!(said(), 2, "it had reported in between, so this silence is news");
        turn(false);
        assert_eq!(said(), 2);
    }

    #[test]
    fn a_line_posted_for_a_worker_keeps_what_arrived_during_its_turn_unread() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend one more thing".into(), PostMessageOptions::default()).unwrap();
        driver.set_busy("sess-1", &tab, false);
        host.on_turn_finished("sess-1", &tab, SwarmTurnOutcome::Stopped { as_error: None }).unwrap();
        let board = mgr.read_board(&swarm_id, None, None, None).unwrap();
        assert!(board.iter().any(|m| m.text == STOPPED), "{board:?}");
        let to_worker = driver.dispatched_prompts().into_iter().filter(|(_, to, _)| *to == tab).count();
        assert_eq!(to_worker, 2, "its brief, and the wake for the message");
    }

    #[test]
    fn a_wake_that_fails_is_tried_again_and_told_once_after_the_last_try() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        host.post_message_and_pump(&swarm_id, "backend", "[done] first".into(), PostMessageOptions::default()).unwrap();
        mgr.read_for_member(&swarm_id, "coordinator", 0, None).unwrap();
        driver.set_busy("sess-1", "tab-coord", false);
        host.on_turn_completed("sess-1", "tab-coord", None).unwrap();
        driver.set_busy("sess-1", &tab, false);
        host.on_turn_completed("sess-1", &tab, None).unwrap();

        let said = || {
            let board = mgr.read_board(&swarm_id, None, None, None).unwrap();
            board.into_iter().filter(|m| m.sender == HOST_HANDLE).count()
        };
        let held = || {
            let snap = mgr.get_swarm_snapshot(&swarm_id).unwrap();
            snap.workers.into_iter().find(|m| m.name == "backend").unwrap().held_wake
        };
        driver.fail_next_send.store(true, Ordering::SeqCst);
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend go on".into(), PostMessageOptions::default()).unwrap();
        // Each post tries as well. Those tries come at once, and use up none of the spaced ones.
        for _ in 0..WAKE_RETRY_AFTER.len() + 2 {
            driver.fail_next_send.store(true, Ordering::SeqCst);
            host.post_message_and_pump(&swarm_id, "coordinator", "@backend and this".into(), PostMessageOptions::default()).unwrap();
        }
        let unread = 1 + WAKE_RETRY_AFTER.len() as u64 + 2;
        for _ in 0..WAKE_RETRY_AFTER.len() {
            assert_eq!((said(), held()), (0, None), "still being tried");
            driver.fail_next_send.store(true, Ordering::SeqCst);
            host.try_wake_again(&swarm_id, "backend");
        }
        assert_eq!(said(), 1);
        assert_eq!(held().map(|h| (h.unread, h.reason)), Some((unread, HeldWakeReason::Undelivered)));

        // It works again: delivered, and no longer noted. What has been read is not sent again.
        let sent = driver.dispatched_prompts().len();
        host.try_wake_again(&swarm_id, "backend");
        assert_eq!(driver.dispatched_prompts().iter().skip(sent).filter(|(_, to, _)| *to == tab).count(), 1);
        assert_eq!(held(), None);
        mgr.read_for_member(&swarm_id, "backend", 0, None).unwrap();
        driver.set_busy("sess-1", &tab, false);
        assert_eq!(host.try_wake_again(&swarm_id, "backend"), 0);
        assert_eq!(said(), 1, "told once");
    }

    #[test]
    fn a_timed_try_does_nothing_once_the_member_was_woken() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, _mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        driver.set_busy("sess-1", &tab, false);
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        let key = (swarm_id.clone(), "backend".to_string());
        let next = || host.failed_wakes.lock().unwrap().get(&key).and_then(|tries| tries.next);

        driver.fail_next_send.store(true, Ordering::SeqCst);
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend go on".into(), PostMessageOptions::default()).unwrap();
        let old = next().expect("a timed try is to come");
        host.pump(&swarm_id);
        assert_eq!(next(), None, "woken in between");
        assert_eq!(host.wake_is_due(&swarm_id, "backend", old), 0);
    }

    #[test]
    fn trying_the_coordinator_again_never_takes_it_off() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        host.post_message_and_pump(&swarm_id, "backend", "@coordinator need a decision".into(), PostMessageOptions::default()).unwrap();
        for _ in 0..=WAKE_RETRY_AFTER.len() {
            driver.set_busy("sess-1", "tab-coord", false);
            host.on_turn_completed("sess-1", "tab-coord", Some("overloaded")).unwrap();
            host.try_wake_again(&swarm_id, "coordinator");
        }
        assert!(prompts_to_coordinator(&driver) > crate::swarm_board::COORDINATOR_MAX_FAILED_TURNS as usize);
        let snap = mgr.get_swarm_snapshot(&swarm_id).unwrap();
        assert!(snap.workers.iter().any(|m| m.name == "coordinator" && m.is_live()));
    }

    #[test]
    fn a_restart_in_the_middle_of_a_turn_is_told_and_leaves_the_worker_reachable() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, _mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        drop(host);

        // Started again: the board is read from disk, and the worker's agent is gone.
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let said = || {
            let board = mgr.read_board(&swarm_id, None, None, None).unwrap();
            board.into_iter().filter(|m| m.sender == "backend").map(|m| m.text).collect::<Vec<_>>()
        };
        driver.set_busy("sess-1", &tab, true);
        host.settle_after_restart();
        assert!(said().is_empty(), "an agent that outlived the restart goes on");

        driver.set_busy("sess-1", &tab, false);
        host.settle_after_restart();
        host.settle_after_restart();
        assert_eq!(said(), [CUT_OFF]);
        assert_eq!(prompts_to_coordinator(&driver), 0, "a start of the app starts no agent");
        let held = |name: &str| {
            let snap = mgr.get_swarm_snapshot(&swarm_id).unwrap();
            snap.workers.into_iter().find(|m| m.name == name).unwrap().held_wake.map(|held| held.reason)
        };
        assert_eq!((held("coordinator"), held("backend")), (Some(HeldWakeReason::Restart), Some(HeldWakeReason::Restart)));
        // A device that connects starts nobody here either.
        assert_eq!(host.held_since_restart(&swarm_id), HashSet::from(["coordinator".to_string(), "backend".to_string()]));
        assert_eq!(host.pump_skipping(&swarm_id, host.held_since_restart(&swarm_id)), 0);
        assert_eq!(prompts_to_coordinator(&driver), 0);

        // The person writes in the coordinator's chat: its row is free, and after that turn it hears what waits.
        host.person_wrote("sess-1", "tab-coord");
        assert_eq!((held("coordinator"), held("backend")), (None, Some(HeldWakeReason::Restart)));
        host.on_turn_completed("sess-1", "tab-coord", None).unwrap();
        assert_eq!(prompts_to_coordinator(&driver), 1);
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend go on".into(), PostMessageOptions::default()).unwrap();
        assert_eq!(driver.dispatched_prompts().last().unwrap().1, tab, "a message reaches it again");
    }

    /// A worker woken for a message it had not read yet when the app closed, and the app started again.
    fn cut_off_before_it_read(tmp: &tempfile::TempDir) -> (SwarmHost, Arc<SwarmManager>, Arc<MockSessionDriver>, String, String) {
        let (host, _mgr, driver, swarm_id) = host_with_parked_coordinator(tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        driver.set_busy("sess-1", &tab, false);
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend look at this".into(), PostMessageOptions::default()).unwrap();
        drop(host);
        driver.set_busy("sess-1", &tab, false);
        driver.set_busy("sess-1", "tab-coord", false);
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        host.settling.store(true, Ordering::SeqCst);
        (host, mgr, driver, swarm_id, tab)
    }

    #[test]
    fn a_person_who_writes_right_after_a_start_does_not_cost_the_worker_its_place() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tab) = cut_off_before_it_read(&tmp);
        let backend = || mgr.get_swarm_snapshot(&swarm_id).unwrap().workers.into_iter().find(|m| m.name == "backend").unwrap();
        let sent = || driver.dispatched_prompts().iter().filter(|(_, to, _)| *to == tab).count();
        assert_eq!(backend().wake_mode, SwarmWakeMode::Working, "as the board was left");

        // An agent that outlived the start is at that turn still.
        driver.set_busy("sess-1", &tab, true);
        host.person_wrote("sess-1", &tab);
        assert_eq!(backend().wake_mode, SwarmWakeMode::Working);

        driver.set_busy("sess-1", &tab, false);
        host.person_wrote("sess-1", &tab);
        assert_eq!((backend().wake_mode, backend().held_wake), (SwarmWakeMode::Mentions, None));
        let before = sent();
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        assert!(backend().is_live(), "it answered the person, and did not read the board");
        assert_eq!(sent(), before + 1, "the message it never read comes after that turn");
    }

    #[test]
    fn a_worker_that_read_the_board_in_a_persons_turn_is_not_woken_for_it_again() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tab) = cut_off_before_it_read(&tmp);
        host.settle_after_restart();
        host.person_wrote("sess-1", &tab);
        mgr.read_for_member(&swarm_id, "backend", 0, None).unwrap();
        let sent = || driver.dispatched_prompts().iter().filter(|(_, to, _)| *to == tab).count();
        let before = sent();
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        assert_eq!(sent(), before, "there is nothing new to read");
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend and this".into(), PostMessageOptions::default()).unwrap();
        assert_eq!(sent(), before + 1, "a new message still wakes it");
    }

    fn member(mgr: &SwarmManager, swarm_id: &str, name: &str) -> SwarmMember {
        mgr.get_swarm_snapshot(swarm_id).unwrap().workers.into_iter().find(|m| m.name == name).unwrap()
    }

    /// What stands on the board in the name of the workers.
    fn said_by_workers(mgr: &SwarmManager, swarm_id: &str) -> Vec<String> {
        let board = mgr.read_board(swarm_id, None, None, None).unwrap();
        board.into_iter().filter(|m| m.sender != "coordinator" && m.sender != HOST_HANDLE).map(|m| m.text).collect()
    }

    #[test]
    fn agents_that_go_on_by_themselves_after_a_restart_are_not_told_as_cut_off() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, _mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        for name in ["frontend", "docs"] {
            let input = SpawnWorkerInput { name: name.into(), brief: "A slice".into(), workspace_mode: Some(SwarmWorkspaceMode::Inherit), max_members: Some(4), ..Default::default() };
            host.spawn_worker(&swarm_id, input).unwrap();
        }
        drop(host);
        let mgr = Arc::new(SwarmManager::with_root(tmp.path().join("swarms")).unwrap());
        let host = SwarmHost::new(mgr.clone(), driver.clone());
        let names = ["backend", "frontend", "docs"];
        let tabs = names.map(|name| member(&mgr, &swarm_id, name).tab_id.unwrap());
        for tab in &tabs {
            driver.set_busy("sess-1", tab, false);
            driver.set_goes_on(tab, true);
        }
        // Long after the first ones could have begun again: the third still waits its turn.
        host.settle_after_restart();
        assert_eq!(said_by_workers(&mgr, &swarm_id), Vec::<String>::new());
        for name in names {
            let member = member(&mgr, &swarm_id, name);
            assert_eq!((member.wake_mode, member.held_wake), (SwarmWakeMode::Working, None), "{name} keeps its place");
        }
        assert_eq!(member(&mgr, &swarm_id, "coordinator").held_wake, None);

        // One of them does not go on after all, and only that one is told.
        driver.set_goes_on(&tabs[0], false);
        host.settle_after_restart();
        assert_eq!(said_by_workers(&mgr, &swarm_id), [CUT_OFF]);
        assert_eq!(member(&mgr, &swarm_id, "docs").wake_mode, SwarmWakeMode::Working);
    }

    #[test]
    fn an_agent_that_goes_on_by_itself_gets_what_it_never_read_after_that_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tab) = cut_off_before_it_read(&tmp);
        driver.set_goes_on(&tab, true);
        host.settle_after_restart();
        let sent = || driver.dispatched_prompts().iter().filter(|(_, to, _)| *to == tab).count();
        let before = sent();
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend and this".into(), PostMessageOptions::default()).unwrap();
        assert_eq!(sent(), before, "a message would take the place of its turn");

        driver.set_goes_on(&tab, false);
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        assert!(member(&mgr, &swarm_id, "backend").is_live(), "it was cut off before it could read");
        assert_eq!(sent(), before + 1);
    }

    #[test]
    fn an_agent_told_not_to_go_on_is_parked_and_that_is_said_once() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        driver.set_busy("sess-1", &tab, false);
        driver.set_goes_on(&tab, true);
        host.did_not_go_on("sess-1", &tab, STOPPED);
        assert_eq!(said_by_workers(&mgr, &swarm_id), Vec::<String>::new(), "its timer was set anew");

        driver.set_goes_on(&tab, false);
        host.did_not_go_on("sess-1", &tab, STOPPED);
        host.did_not_go_on("sess-1", &tab, STOPPED);
        assert_eq!(said_by_workers(&mgr, &swarm_id), [STOPPED]);
        let backend = member(&mgr, &swarm_id, "backend");
        assert_eq!((backend.is_live(), backend.wake_mode, backend.held_wake), (true, SwarmWakeMode::Mentions, None));
        assert_eq!(prompts_to_coordinator(&driver), 1, "whoever waits for it hears of it");
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend go on".into(), PostMessageOptions::default()).unwrap();
        assert_eq!(driver.dispatched_prompts().last().unwrap().1, tab, "a message reaches it again");
    }

    #[test]
    fn a_lost_connection_costs_an_agent_its_place_only_when_it_does_not_go_on() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        driver.set_busy("sess-1", &tab, false);
        // Cut off three times, and each time it goes on.
        driver.set_goes_on(&tab, true);
        for _ in 0..3 {
            host.on_turn_completed("sess-1", &tab, Some("the connection was lost")).unwrap();
        }
        assert_eq!(said_by_workers(&mgr, &swarm_id), Vec::<String>::new());
        let backend = member(&mgr, &swarm_id, "backend");
        assert_eq!((backend.is_live(), backend.wake_mode), (true, SwarmWakeMode::Working));

        // Out of tries.
        driver.set_goes_on(&tab, false);
        host.on_turn_completed("sess-1", &tab, Some("the connection was lost")).unwrap();
        host.on_turn_completed("sess-1", &tab, Some("the connection was lost")).unwrap();
        assert_eq!(said_by_workers(&mgr, &swarm_id), [failed_turn_report("the connection was lost")]);
        assert!(!member(&mgr, &swarm_id, "backend").is_live());
    }

    #[test]
    fn an_agent_at_its_usage_limit_stays_in_the_team_and_gets_its_messages_after_that_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        let until = chrono::Utc::now().timestamp_millis() + 3 * 60 * 60 * 1000;
        driver.set_busy("sess-1", &tab, false);
        driver.set_limit(&tab, Some(until));
        // The same end can be told twice.
        for _ in 0..2 { host.on_turn_completed("sess-1", &tab, Some("You've hit your usage limit.")).unwrap(); }
        let backend = member(&mgr, &swarm_id, "backend");
        assert_eq!((backend.is_live(), backend.limit_until), (true, Some(until)));
        assert_eq!(said_by_workers(&mgr, &swarm_id), [limit_line(until)], "said once, with the time");
        assert_eq!(prompts_to_coordinator(&driver), 1, "its coordinator hears of it");

        // It holds no place: with room for one, another worker is woken.
        let input = SpawnWorkerInput { name: "docs".into(), brief: "A slice".into(), workspace_mode: Some(SwarmWorkspaceMode::Inherit), max_members: Some(4), ..Default::default() };
        host.spawn_worker(&swarm_id, input).unwrap();
        let docs = member(&mgr, &swarm_id, "docs").tab_id.unwrap();
        host.on_turn_completed("sess-1", &docs, None).unwrap();
        assert!(mgr.waiting_for_a_place(&swarm_id, 1).is_empty());

        // A message waits for the turn that goes on by itself.
        let sent = || driver.dispatched_prompts().iter().filter(|(_, to, _)| *to == tab).count();
        let before = sent();
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend and this".into(), PostMessageOptions::default()).unwrap();
        assert_eq!(sent(), before, "not before its time");
        driver.set_limit(&tab, None);
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        assert_eq!(member(&mgr, &swarm_id, "backend").limit_until, None);
        assert_eq!(sent(), before + 1, "once, after it");
    }

    /// Three workers and their coordinator, all idle: `backend` and `docs` on one account, `other` on another.
    fn a_team_with_two_sign_ins(tmp: &tempfile::TempDir) -> (SwarmHost, Arc<SwarmManager>, Arc<MockSessionDriver>, String, HashMap<&'static str, String>) {
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(tmp);
        for name in ["docs", "other"] {
            let input = SpawnWorkerInput { name: name.into(), brief: "A slice".into(), workspace_mode: Some(SwarmWorkspaceMode::Inherit), max_members: Some(4), ..Default::default() };
            host.spawn_worker(&swarm_id, input).unwrap();
        }
        let tabs: HashMap<_, _> = ["backend", "docs", "other"].map(|name| (name, member(&mgr, &swarm_id, name).tab_id.unwrap())).into();
        driver.accounts.lock().unwrap().insert(tabs["other"].clone(), "another".into());
        for tab in tabs.values() { driver.set_busy("sess-1", tab, false); }
        (host, mgr, driver, swarm_id, tabs)
    }

    fn signed_out(host: &SwarmHost, tab: &str) {
        host.on_turn_finished("sess-1", tab, SwarmTurnOutcome::SignedOut("Please run /login".into())).unwrap();
    }

    fn prompts_to(driver: &MockSessionDriver, tab: &str) -> Vec<String> {
        driver.dispatched_prompts().into_iter().filter(|(_, to, _)| to == tab).map(|(_, _, prompt)| prompt).collect()
    }

    #[test]
    fn an_agent_that_is_signed_out_stays_in_the_team_and_is_not_woken() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tabs) = a_team_with_two_sign_ins(&tmp);
        let before = said_by_workers(&mgr, &swarm_id).len();
        // The same end can be told twice.
        for _ in 0..2 { signed_out(&host, &tabs["backend"]); }
        let backend = member(&mgr, &swarm_id, "backend");
        assert_eq!((backend.is_live(), backend.state), (true, SwarmMemberState::Waiting));
        assert_eq!(backend.held_wake.map(|held| (held.reason, held.unread)), Some((HeldWakeReason::SignedOut, 0)));
        assert_eq!(said_by_workers(&mgr, &swarm_id)[before..], [SIGNED_OUT], "its coordinator is told once");

        let sent = prompts_to(&driver, &tabs["backend"]).len();
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend and this".into(), PostMessageOptions::default()).unwrap();
        host.pump(&swarm_id);
        // Neither does a start of the app wake it, or give another reason.
        host.settle_after_restart();
        host.pump(&swarm_id);
        assert_eq!(prompts_to(&driver, &tabs["backend"]).len(), sent, "nobody is woken in vain");
        assert_eq!(member(&mgr, &swarm_id, "backend").held_wake.map(|held| (held.reason, held.unread)), Some((HeldWakeReason::SignedOut, 1)));
    }

    #[test]
    fn a_turn_that_ends_well_brings_back_everybody_on_that_account_and_nobody_else() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tabs) = a_team_with_two_sign_ins(&tmp);
        for tab in tabs.values() { signed_out(&host, tab); }
        host.post_message_and_pump(&swarm_id, "coordinator", "@backend and this".into(), PostMessageOptions::default()).unwrap();
        let sent: HashMap<_, _> = tabs.iter().map(|(name, tab)| (*name, prompts_to(&driver, tab).len())).collect();

        // A chat of its own, outside the team.
        host.sign_in_works("sess-9", "tab-elsewhere");
        for (name, more) in [("backend", 1), ("docs", 1), ("other", 0)] { assert_eq!(prompts_to(&driver, &tabs[name]).len(), sent[name] + more, "{name}"); }
        let last = |name: &str| prompts_to(&driver, &tabs[name]).pop().unwrap();
        assert!(last("backend").starts_with(SIGNED_IN_AGAIN) && last("backend").contains(REPORT_AGAIN), "{}", last("backend"));
        assert_eq!(last("docs"), SIGNED_IN_AGAIN, "nothing waits for it, and it was in the middle of its work");
        for (name, state, held) in [("backend", SwarmMemberState::Working, false), ("docs", SwarmMemberState::Working, false), ("other", SwarmMemberState::Waiting, true)] {
            let member = member(&mgr, &swarm_id, name);
            assert_eq!((member.state, member.held_wake.is_some()), (state, held), "{name}");
        }
        // A second one finds nobody to bring back.
        host.sign_in_works("sess-9", "tab-elsewhere");
        assert_eq!(prompts_to(&driver, &tabs["backend"]).len(), sent["backend"] + 1);
        // It ends its turn as any other does, with what it was sent read.
        driver.set_busy("sess-1", &tabs["docs"], false);
        host.on_turn_finished("sess-1", &tabs["docs"], SwarmTurnOutcome::Completed).unwrap();
        assert!(member(&mgr, &swarm_id, "docs").is_live());
    }

    #[test]
    fn a_new_sign_in_is_tried_by_one_agent_first() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tabs) = a_team_with_two_sign_ins(&tmp);
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        *driver.signed_in_at.lock().unwrap() = Some(past);
        for name in ["backend", "docs"] { signed_out(&host, &tabs[name]); }
        let sent = || prompts_to(&driver, &tabs["backend"]).len() + prompts_to(&driver, &tabs["docs"]).len();
        let before = sent();
        assert!(host.look_for_sign_ins(), "somebody waits");
        assert_eq!(sent(), before, "that sign-in is the one that was refused");

        *driver.signed_in_at.lock().unwrap() = Some(std::time::SystemTime::now() + Duration::from_secs(1));
        for _ in 0..2 { host.look_for_sign_ins(); }
        assert_eq!(sent(), before + 1, "one, and once");
        // Refused again: the others stay, and the coordinator does not hear the same once more.
        let told = said_by_workers(&mgr, &swarm_id).len();
        let tried = if member(&mgr, &swarm_id, "backend").held_wake.is_none() { "backend" } else { "docs" };
        driver.set_busy("sess-1", &tabs[tried], false);
        signed_out(&host, &tabs[tried]);
        host.look_for_sign_ins();
        assert_eq!((sent(), said_by_workers(&mgr, &swarm_id).len()), (before + 1, told));

        *driver.signed_in_at.lock().unwrap() = Some(std::time::SystemTime::now() + Duration::from_secs(2));
        host.look_for_sign_ins();
        assert_eq!(sent(), before + 2);
        host.sign_in_works("sess-1", &tabs[tried]);
        for name in ["backend", "docs"] { driver.set_busy("sess-1", &tabs[name], false); }
        for name in ["backend", "docs"] { host.on_turn_finished("sess-1", &tabs[name], SwarmTurnOutcome::Completed).unwrap(); }
        assert!(!host.look_for_sign_ins(), "nobody waits any more");
    }

    fn most_at_work(members: u32) {
        let mut settings = crate::store::settings::load();
        settings.orchestrator.swarm_max_members = members;
        crate::store::settings::save(&settings).unwrap();
    }

    #[test]
    fn a_new_sign_in_is_tried_once_a_full_team_has_a_place() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tabs) = a_team_with_two_sign_ins(&tmp);
        most_at_work(2);
        // `docs` and `other` are at work, which is as many as may be.
        signed_out(&host, &tabs["backend"]);
        let sent = || prompts_to(&driver, &tabs["backend"]).len();
        let before = sent();
        *driver.signed_in_at.lock().unwrap() = Some(std::time::SystemTime::now() + Duration::from_secs(1));
        for _ in 0..2 { assert!(host.look_for_sign_ins()); }
        assert_eq!(sent(), before, "no place is free");

        most_at_work(6);
        for _ in 0..2 { host.look_for_sign_ins(); }
        assert_eq!(sent(), before + 1, "it was not taken for tried");
        assert_eq!(member(&mgr, &swarm_id, "backend").held_wake, None);
    }

    #[test]
    fn who_had_no_place_when_the_sign_in_worked_goes_on_once_there_is_one() {
        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let (host, _mgr, driver, _swarm_id, tabs) = a_team_with_two_sign_ins(&tmp);
        most_at_work(2);
        signed_out(&host, &tabs["backend"]);
        let sent = || prompts_to(&driver, &tabs["backend"]).len();
        let before = sent();
        // No file tells of this sign-in, as for Claude Code on a Mac.
        host.sign_in_works("sess-9", "tab-elsewhere");
        host.look_for_sign_ins();
        assert_eq!(sent(), before, "no place is free");

        most_at_work(6);
        host.look_for_sign_ins();
        assert_eq!(sent(), before + 1);
        // Refused once more, that sign-in does not work any longer.
        driver.set_busy("sess-1", &tabs["backend"], false);
        signed_out(&host, &tabs["backend"]);
        host.look_for_sign_ins();
        assert_eq!(sent(), before + 1);
    }

    #[test]
    fn an_agent_that_cannot_be_started_leaves_the_new_sign_in_to_the_next() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tabs) = a_team_with_two_sign_ins(&tmp);
        for name in ["backend", "docs"] { signed_out(&host, &tabs[name]); }
        let sent = || prompts_to(&driver, &tabs["backend"]).len() + prompts_to(&driver, &tabs["docs"]).len();
        let before = sent();
        *driver.signed_in_at.lock().unwrap() = Some(std::time::SystemTime::now() + Duration::from_secs(1));
        driver.fail_next_send.store(true, Ordering::SeqCst);
        host.look_for_sign_ins();
        assert_eq!(sent(), before + 1);
        let held = ["backend", "docs"].into_iter().filter(|name| member(&mgr, &swarm_id, name).is_signed_out()).count();
        assert_eq!(held, 1, "the one that could not be started still waits");
    }

    #[test]
    fn a_coordinator_that_is_signed_out_is_not_given_up_and_reads_what_came_meanwhile() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, _) = a_team_with_two_sign_ins(&tmp);
        for _ in 0..crate::swarm_board::COORDINATOR_MAX_FAILED_TURNS + 1 { signed_out(&host, "tab-coord"); }
        let lead = member(&mgr, &swarm_id, "coordinator");
        assert!(lead.is_live());
        assert_eq!(lead.held_wake.map(|held| held.reason), Some(HeldWakeReason::SignedOut));
        let before = prompts_to_coordinator(&driver);
        host.post_message_and_pump(&swarm_id, "other", "@coordinator [done] Ready".into(), PostMessageOptions::default()).unwrap();
        assert_eq!(prompts_to_coordinator(&driver), before);
        host.sign_in_works("sess-9", "tab-elsewhere");
        assert_eq!(prompts_to_coordinator(&driver), before + 1);
        assert_eq!(member(&mgr, &swarm_id, "coordinator").held_wake, None);
    }

    #[test]
    fn an_agent_whose_timer_ends_while_it_is_noted_does_not_wait_for_ever() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        driver.set_busy("sess-1", &tab, false);
        driver.set_limit(&tab, Some(chrono::Utc::now().timestamp_millis() + 60 * 60 * 1000));
        driver.limit_ends_when_read.store(true, Ordering::SeqCst);
        host.on_turn_completed("sess-1", &tab, Some("You've hit your usage limit.")).unwrap();
        assert_eq!(member(&mgr, &swarm_id, "backend").limit_until, None);
        // What happens once nothing has begun: it can be written to again.
        host.did_not_go_on("sess-1", &tab, LIMIT_NOT_OVER);
        assert_ne!(member(&mgr, &swarm_id, "backend").wake_mode, SwarmWakeMode::Working);
        assert_eq!(said_by_workers(&mgr, &swarm_id).last().map(String::as_str), Some(LIMIT_NOT_OVER));
    }

    #[test]
    fn an_agent_that_changes_its_account_is_not_said_to_have_given_up() {
        for reason in ["account_switched", "superseded", "manual_resume"] { assert!(turn_may_follow(Some(reason)), "{reason}"); }
        for reason in [Some("user_cancelled"), Some("session_stopped"), Some("restart_requires_confirmation"), None] { assert!(!turn_may_follow(reason), "{reason:?}"); }
    }

    #[test]
    fn an_agent_whose_limit_has_no_known_time_is_taken_off_as_before() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let (_, tab, _) = driver.dispatched_prompts()[0].clone();
        driver.set_busy("sess-1", &tab, false);
        host.on_turn_completed("sess-1", &tab, Some("You've hit your usage limit.")).unwrap();
        assert!(!member(&mgr, &swarm_id, "backend").is_live());
    }

    #[test]
    fn a_person_who_writes_while_an_agent_waits_to_go_on_takes_the_place_of_that_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, mgr, driver, swarm_id, tab) = cut_off_before_it_read(&tmp);
        // Its turn before the restart ended without a report, which was said then.
        let told = said_by_workers(&mgr, &swarm_id);
        driver.set_goes_on(&tab, true);
        host.settle_after_restart();
        let sent = || driver.dispatched_prompts().iter().filter(|(_, to, _)| *to == tab).count();
        let before = sent();

        // The message ends the timer first, then the host hears of it, then the turn begins.
        driver.set_goes_on(&tab, false);
        host.person_wrote("sess-1", &tab);
        driver.set_busy("sess-1", &tab, true);
        host.did_not_go_on("sess-1", &tab, CUT_OFF);
        assert_eq!(said_by_workers(&mgr, &swarm_id), told);
        assert_eq!(sent(), before, "the person's turn is the only one");

        driver.set_busy("sess-1", &tab, false);
        host.on_turn_completed("sess-1", &tab, None).unwrap();
        assert!(member(&mgr, &swarm_id, "backend").is_live());
        assert_eq!(sent(), before + 1, "what it never read comes once, after that turn");
    }

    #[test]
    fn only_a_turn_cut_off_lately_is_told_after_a_restart() {
        let now = chrono::Utc::now();
        let tmp = tempfile::tempdir().unwrap();
        let (_host, mgr, _driver, swarm_id) = host_with_parked_coordinator(&tmp);
        let mut member = mgr.get_swarm_snapshot(&swarm_id).unwrap().workers.remove(0);
        let mut at = |hours: i64| {
            member.last_active_at = Some((now - chrono::Duration::hours(hours)).to_rfc3339());
            active_within(&member, now, CUT_OFF_WITHIN_HOURS)
        };
        assert!(at(1) && at(CUT_OFF_WITHIN_HOURS - 1));
        assert!(!at(CUT_OFF_WITHIN_HOURS + 1));
        member.last_active_at = None;
        assert!(!active_within(&member, now, CUT_OFF_WITHIN_HOURS));
    }

    #[test]
    fn a_long_message_reaches_a_remote_worker_whole_or_says_what_is_missing() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        swarm.post(format!("@w1 {} END-OF-MESSAGE", "y".repeat(5_000)));
        assert!(swarm.prompts()[0].contains("END-OF-MESSAGE"));

        // Too long by itself: it arrives cut, and the one after it arrives too.
        swarm.report(&worker, "ready again");
        swarm.host.manager().post_message(&swarm.swarm_id, "coordinator", format!("@w1 {}", "é".repeat(100_000))).unwrap();
        swarm.post("@w1 and then this");
        let cut = swarm.prompts()[1].clone();
        let left: usize = cut.split_once("é\n[").unwrap().1.split_once(" more characters were left out. Ask @coordinator for the rest.]").unwrap().0.parse().unwrap();
        assert_eq!(cut.matches('é').count() + left, 100_000);
        assert!(!cut.contains("and then this"));
        swarm.report(&worker, "read it");
        assert!(swarm.prompts()[2].contains("and then this"));
    }

    #[test]
    fn a_message_of_many_byte_characters_is_whole_up_to_the_last_byte_that_fits() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");
        swarm.post("@w1 ");
        let around = swarm.prompts()[0].len();
        let filled = |bytes: usize| format!("@w1 {}{}", "x".repeat(bytes % 4), "😀".repeat(bytes / 4));

        swarm.report(&worker, "ready again");
        // The space after the name is trimmed when nothing follows it.
        swarm.post(filled(REMOTE_WAKE_BYTES - around - 1));
        let whole = swarm.prompts()[1].clone();
        assert_eq!(whole.len(), REMOTE_WAKE_BYTES);
        assert!(!whole.contains("left out"));

        swarm.report(&worker, "and again");
        swarm.post(filled(REMOTE_WAKE_BYTES - around));
        let cut = swarm.prompts()[2].clone();
        assert!(cut.len() <= REMOTE_WAKE_BYTES && cut.contains("more characters were left out"), "{}", cut.len());
    }

    #[test]
    fn many_messages_reach_a_remote_worker_in_several_wakes_that_each_fit() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        // More than twenty, and far more than one prompt may hold.
        swarm.pile_up(40);
        swarm.work_off(&worker);
        swarm.assert_all_arrived(40);

        let prompts = swarm.prompts();
        let (last, before) = prompts.split_last().unwrap();
        assert!(before.iter().all(|prompt| prompt.contains("come after this turn")), "it knows that this is not all");
        assert!(!last.contains("come after this turn"));
        // Each is named by exactly what it carried, one after the other.
        let mut read = None;
        for (delivery, prompt) in swarm.device.deliveries.lock().unwrap().iter().zip(&prompts) {
            let (since, through) = delivery.rsplit(' ').next().unwrap().split_once('-').unwrap();
            assert!(read.is_none_or(|read| read == since), "{delivery}");
            let last_message = prompt.lines().rfind(|line| line.starts_with('#')).unwrap();
            assert!(last_message.starts_with(&format!("#{through} ")), "{delivery}");
            read = Some(through.to_string());
        }
        assert_eq!(swarm.member("w1").state, SwarmMemberState::Waiting);
    }

    #[test]
    fn a_part_of_many_messages_that_got_no_answer_is_known_when_it_comes_again() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        LostAnswer::of(&swarm, true);
        swarm.pile_up(30);
        swarm.report(&worker, "ready");
        assert_eq!(swarm.prompts().len(), 1, "the device has the first part");
        // More is posted before the part goes out again, which must not change its name or words.
        swarm.post("@w1 one more");
        swarm.work_off(&worker);
        swarm.assert_all_arrived(30);
        assert_eq!(swarm.prompts().join("\n").matches("one more").count(), 1);
        let named = swarm.device.deliveries.lock().unwrap().clone();
        assert_eq!(named.iter().collect::<HashSet<_>>().len(), named.len(), "nothing was taken twice: {named:?}");
    }

    #[test]
    fn a_remote_worker_whose_messages_were_refused_as_too_long_gets_them_after_an_update() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.device.offline.store(true, Ordering::SeqCst);
        swarm.report(&worker, "ready");
        swarm.pile_up(30);
        // What the version before left on disk: all of it as one message on its way.
        let manager = swarm.host.manager();
        let member = swarm.member("w1");
        let head = manager.get_swarm_snapshot(&swarm.swarm_id).unwrap().messages.last().unwrap().seq;
        manager.begin_remote_wake(&swarm.swarm_id, &member.id, member.tab_id.as_deref().unwrap(), member.last_read_seq, head).unwrap();

        let swarm = swarm.restarted();
        swarm.device.offline.store(false, Ordering::SeqCst);
        assert_eq!(swarm.host.resume_remote_workers(), 1);
        swarm.post("@w1 one more");
        swarm.work_off(&worker);
        swarm.assert_all_arrived(30);
        assert!(swarm.prompts().last().unwrap().contains("one more"));
    }

    #[test]
    fn a_device_that_hangs_holds_up_its_own_swarm_only() {
        let _home = crate::store::temp_home();
        let swarm = RemoteSwarm::new();
        let worker = swarm.add("w1");
        swarm.report(&worker, "ready");

        // A second swarm, with a worker on this computer.
        swarm.driver.insert_tab(
            TabMeta { session_id: "sess-two".into(), tab_id: "tab-two".into(), harness: "claude".into(), cwd: swarm._tmp.path().to_string_lossy().into_owned(), ..Default::default() },
            false,
        );
        let (other, _) = swarm.host.ensure_coordinator("sess-two", "tab-two", Some("Other"), Some("Work here")).unwrap();
        let local = swarm
            .host
            .spawn_worker(&other.swarm_id, SpawnWorkerInput { name: "near".into(), brief: "Work here".into(), ..Default::default() })
            .unwrap();
        let (sid, tid) = (local.session_id.unwrap(), local.tab_id.unwrap());
        swarm.host.manager().read_for_member(&other.swarm_id, "near", 0, None).unwrap();
        swarm.driver.set_busy(&sid, &tid, false);
        swarm.host.on_turn_completed(&sid, &tid, None).unwrap();

        let (asked, was_asked) = std::sync::mpsc::channel::<()>();
        let (release, released) = std::sync::mpsc::channel::<()>();
        *swarm.device.on_busy.lock().unwrap() = Some(Box::new(move || {
            let _ = asked.send(());
            let _ = released.recv_timeout(Duration::from_secs(20));
        }));
        let (host, hanging) = (swarm.host.clone(), swarm.swarm_id.clone());
        let stuck = std::thread::spawn(move || {
            host.post_message_and_pump(&hanging, "coordinator", "@w1 hello".into(), PostMessageOptions::default()).unwrap();
        });
        was_asked.recv_timeout(Duration::from_secs(10)).expect("the device is asked");

        let (host, other_id) = (swarm.host.clone(), other.swarm_id.clone());
        let (done, finished) = std::sync::mpsc::channel();
        let free = std::thread::spawn(move || {
            host.post_message_and_pump(&other_id, "coordinator", "@near hello".into(), PostMessageOptions::default()).unwrap();
            let _ = done.send(());
        });
        let waited = finished.recv_timeout(Duration::from_secs(5));
        drop(release);
        stuck.join().unwrap();
        free.join().unwrap();
        assert!(waited.is_ok(), "the other swarm waited for the device");
        assert!(swarm.driver.dispatched_prompts().iter().any(|(_, tab, text)| *tab == tid && text.contains("Swarm wake")));
    }
}
