//! `terminalx-workspace-rpc/1`: the contract both ends of a cloud workspace
//! connection share (terminalx-saas `apps/api/docs/cloud-workspace-remote-runtime-contract.md`).
//!
//! The runtime serves only the methods in [`METHODS`]; there is no generic
//! "invoke a desktop command". Every method names the namespace version it
//! belongs to and the least authority that may call it.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const PROTOCOL: &str = "terminalx-workspace-rpc/1";

/// Namespace versions this build speaks, in preference order. A newer
/// version adds methods or fields to its namespace; it never changes what the
/// older one means, so a client that asks only for `session/1` is served
/// exactly as before.
/// - `session/2`: `session.update`, `session.addTab`, `session.delete` and
///   the `session.sessions` notification.
/// - `session/3` (#427): `session.interrupt`, Escape for an agent tab's
///   running turn. Live only: it is never queued, receipted or resent.
/// - `session/4` (PRO-632): `session.setModel`, `session.setEffort` and
///   `session.setMode`, live model/effort/permission-mode switching for an
///   agent tab. Participate attachments require driver access, approval rights,
///   and the tab's driver lease, and are strictly refused Bypass mode.
/// - `session/5`: `session.resendMessage` (replays a prior message by `seq`
///   with its stored images and files on the runtime), `session.setFastMode`
///   and `session.dismissFastModeNotice` (Claude Fast mode toggle and notice
///   dismissal on remote runtimes).
/// - `session/6`: `session.answerTerminalPrompt` (answer a CLI terminal prompt
///   from chat) and `session.setUnread` (toggle unread state on a remote tab).
/// - `session/7`: `session.linkIssue` and `session.unlinkIssue`, linking or
///   unlinking a tracker issue on a remote session.
/// - `ai-assist/1`: ephemeral read-only side questions (`session.askSideQuestion`,
///   `session.cancelSideQuestion`) and composer AI Editor (`session.aiEdit`,
///   `session.aiEditDraft`, `session.aiEditCancel`) executed strictly on the
///   workspace runtime itself.
/// - `mcp-status/1`: `session.mcpStatus`, reading MCP server status from the
///   workspace runtime's own session checkout and configuration.
/// - `session-usage/1`: `session.usage` on cloud workspaces as well as paired
///   machines (`machine/8` remains accepted for older machine clients).
/// - `follow-ups/2`: extends `follow-ups/1` with `move` (reorder held
///   follow-ups) and `pause` (pause/resume a tab's held follow-up queue,
///   surfaced as `followUpsPaused`).
/// - `session-repository/1`: `session.create.repository` carries the selected
///   identity and advertised directory; mismatch/missing checkout fails closed.
/// - `session-base/1` (PRO-348): `session.create.baseRef` names the branch a
///   new worktree is cut from; without it the project's default branch is.
/// - `pty/2`: `pty.create` takes a `sessionId`, and `pty.list` returns it.
/// - `agents/1`: `runtime.agents`, the installed agents with their models,
///   efforts and modes.
/// - `collab/1` (PRO-30): presence, notes, tab leases and `collab.state`.
/// - `agent-pty/1` (PRO-86): the terminal an agent tab's CLI runs in is
///   reached through the `pty.*` methods as `tab:<tabId>`. It adds no method.
/// - `composer/1` (PRO-22): `session.commands`, the slash commands an agent
///   tab's composer offers its reader.
/// - `composer/2`: `session.files`, the session's files by name, for the
///   composer's `@` list.
/// - `composer/3`: `session.attach`, an image uploaded in parts for a
///   message that then names it (`images: [{ id }]`, in a mailbox `send` or
///   the live `session.send`).
/// - `composer/4` (PRO-407): files other than images. `session.attach` takes
///   `kind: "file"` (any media type, up to 25 MB, a name the session's
///   attachments folder can store), and a send names them (`files: [{ id }]`,
///   with its images at most 10). The runtime stores them in the session's
///   attachments folder on its own computer and hands the agent those paths.
/// - `composer/5` (#1329): the composer's `#` list, read with the runtime's
///   own `gh`. `session.prs` lists the pull requests a number or words match
///   in the session's checkout; `session.prContext` reads one's context file
///   (Markdown), which the composer then attaches as a file (`composer/4`).
/// - `composer/6`: pre-start attachments. `session.attach` allows omitted
///   `sessionId`/`tabId` to stage uploads before creation, and `session.create`
///   accepts uploaded `images` and `files` attachment IDs for the first prompt.
/// - `ports/1` (PRO-28): streams to TCP ports on the workspace's loopback,
///   for private previews (`remote/ports.rs`, docs/CLOUD-PREVIEWS.md).
/// - `mirror/1` (PRO-25): `mirror.manifest`, the files a desktop may copy
///   into its local mirror. Read-only; the copies are read with `fs.read`.
/// - `cleanup/1`: the bulk worktree clean-up (`worktree_cleanup.rs`). The
///   runtime inspects and removes its own worktrees; a client only names them.
///   While `cleanup.remove` runs, its caller is sent `cleanup.progress`
///   notifications (#426): added without a new version, since a client that
///   does not know them ignores them and one that does needs nothing from a
///   runtime that does not send them.
/// - `workspace/1`: one session's worktree, for the removal dialog a desktop
///   shows: `workspace.disposition` and `workspace.remove`. The worktree is
///   named by its session, never by a path.
/// - `workspace/2`: the removal that follows a merged pull request
///   (`merged_cleanup.rs`): `workspace.sweepMerged`, `workspace.holdMerged`,
///   `workspace.removedRecords` and `workspace.restoreRemoved`. The runtime
///   reads, removes and records its own worktrees; a client only says that
///   it is on, and how long the grace period is.
/// - `pipeline/1` (#433): the issue pipelines this runtime carries
///   (`issue_pipeline`). `pipeline.list` and the `pipeline.changed`
///   notification for anyone who may see the workspace's sessions;
///   `pipeline.act` (stop, resume, carry on, review again, look again) and
///   `pipeline.noteMerge` and `pipeline.noteTracker` for its manager. A
///   runtime never merges: the desktop does, with its reader's own `gh`, and
///   says so with `pipeline.noteMerge`; nor does it hold a Linear key, so a
///   desktop that does moves a Linear issue to review and says so with
///   `pipeline.noteTracker`. It also lets `session.create` take an issue, which
///   an older runtime would ignore: a client sends one only once this is granted.
/// - `pipeline/2`: paginated persistent reviewer identities, independent of pipeline history.
/// - `environment/1`: bounded installed-tool observations and cancellation.
/// - `session-status/1`: `session.update.manualStatus`, separate from agent activity.
/// - `agent-commands/1` (PRO-343): send, steer, stop and the permission
///   decision as live calls, for a runtime with no cloud mailbox (a machine,
///   docs/MACHINES.md decision 3). `session.steer`, `session.stop` and
///   `session.decide`; with it granted, `session.send` is held to the same
///   rules. Each outcome is a durable receipt per connection device and
///   `clientRequestId` (`agent_commands.rs`). A runtime with a mailbox never
///   offers it, so a cloud command has exactly one path.
/// - `checkpoints/1` (#1326): a tab's per-turn checkpoints, Reset and Fork,
///   as a local tab has them. `session.turnCheckpoint` reads what a finished
///   turn changed; `session.keepTurn`, `session.undoTurn` and
///   `session.restoreUndo` review it; `session.reset` cuts the conversation
///   (and, when asked, the checkout's files) back to a turn or undoes the last
///   reset; `session.fork` copies it up to a turn into a new tab or session.
///   The runtime keeps the checkpoints itself, at every turn's start and end.
///   A reset rewrites the tab's history: `session.tabs` then names a new
///   `history`, and a reader drops what it kept of the old one.
/// - `handoff/1` (#1327): a second opinion, Retry in a new chat and the
///   composer's agent handoff, as a local tab has them. `session.handoff`
///   adds an agent tab to a session and sends it its first prompt in the one
///   call, so a resend never makes a second tab and the prompt never waits on
///   a separate send; `session.handoffContext` reads a tab's conversation for
///   the handoff's prompt, with this runtime's own transcript path.
/// - `follow-ups/1` (#1328): the runtime takes the `follow-up` command, which
///   edits, withdraws or releases (sends next, interrupting the turn) a
///   follow-up it holds. A cloud runtime takes it through the mailbox, as it
///   takes a send; a runtime with no mailbox takes it live as
///   `session.followUp` with the receipts of `agent-commands/1`, and does not
///   serve that method without them.
///
/// - `bots/1` (PRO-482): the bots that live on the runtime, for the person
///   each belongs to, and moving one here or back (`super::bots`).
/// - `swarm/1`: live multi-agent swarm boards, snapshots, workers, messages,
///   per-scope sticky launch configuration (`swarm.list`, `swarm.getSnapshot`,
///   `swarm.create`, `swarm.postMessage`, `swarm.addWorker`,
///   `swarm.killWorker`, `swarm.getSticky`, `swarm.setSticky`), and the
///   `swarm.event` notification.
/// - `semantic-review/1`: remote semantic diff analysis (`semanticReview.analyze`)
///   and inline PR review comment posting (`semanticReview.postComment`).
/// - `verify-pr/1`: remote 1-click PR verification (`verifyPr.suggest`,
///   `verifyPr.run`, `verifyPr.status`, `verifyPr.cancel`, `verifyPr.list`).
/// - `automation-reviews/1`: remote `ReviewBeforeSend` approval queue
///   (`automations.pendingReviews.list`, `automations.pendingReviews.approve`,
///   `automations.pendingReviews.reject`).
/// - `automations/1`: a machine's automations, listed, changed, switched and
///   run from another computer that operates it, what that machine still needs
///   for one (`automations.readiness`), how Autopilot treats a project there
///   (`automations.saveAutopilot`, `automations.leaveTrial`), and the notifications
///   `automations.changed`, `automations.run`, `automations.runRemoved` and
///   `automations.issueState` (`super::automations_rpc`). Offered as
///   `machine/1` is, by a machine only: a cloud workspace's automations are
///   its organization's, on the server.
///
/// `machine/1` ([`super::machine::MACHINE`], PRO-340) is offered only by a
/// runtime that serves every project of its machine, so it is not in this
/// list, which every runtime of this build knows: see [`served`].
pub const CAPABILITIES: &[&str] = &[
    "pty/1", "pty/2", "fs/1", "git/1", "session/1", "session/2", "session/3", "session/4", "session/5", "session/6", "session/7", "session-usage/1", "ai-assist/1", "mcp-status/1", "session-status/1", "session-repository/1", "session-base/1", "session-cwd/1", "keys/1", "lifecycle/1", "agents/1", "antigravity-login/1", "auth-relay/1", "collab/1", "agent-pty/1", "composer/1", "composer/2", "composer/3", "composer/4", "composer/5", "composer/6", "ports/1",
    "mirror/1", "cleanup/1", "workspace/1", "workspace/2", "pipeline/1", "pipeline/2", "agent-commands/1", "environment/1", "git-pr-target/1", "checkpoints/1", "handoff/1", "follow-ups/1", "follow-ups/2", "bots/1", "swarm/1", "semantic-review/1", "verify-pr/1", "automation-reviews/1", "cloud-desktop/1", "workspace-transfer/3", "transfer/1", "ssh/1",
];

/// Semantic PR review analysis and inline PR review comments.
pub const SEMANTIC_REVIEW: &str = "semantic-review/1";
/// 1-Click Verify & Record PR workflow execution and status queries.
pub const VERIFY_PR: &str = "verify-pr/1";
/// Automation `ReviewBeforeSend` pending review queue and Manager decisions.
pub const AUTOMATION_REVIEWS: &str = "automation-reviews/1";
/// A machine's automations from another computer (spelled out in [`CAPABILITIES`]).
pub const AUTOMATIONS: &str = "automations/1";

/// Per-workspace Google Antigravity sign-in via the VM's own `agy acp --login`.
pub const ANTIGRAVITY_LOGIN: &str = "antigravity-login/1";

/// Zero-terminal subscription auth relay and opt-in ephemeral access-token
/// grants for paired SSH machines (`remote::auth_relay`).
pub const AUTH_RELAY: &str = "auth-relay/1";

/// Live multi-agent swarm board RPCs and `swarm.event` notifications.
pub const SWARM: &str = "swarm/1";
pub const SWARM_EVENT: &str = "swarm.event";

/// Private RFB transport for an eligible cloud workspace.
pub const CLOUD_DESKTOP: &str = "cloud-desktop/1";
pub const WORKSPACE_SSH: &str = "ssh/1";

/// The runtime edits, withdraws and releases its held follow-ups (#1328; spelled out in [`CAPABILITIES`]).
pub const FOLLOW_UPS: &str = "follow-ups/1";
/// Extends `follow-ups/1` with `move` (reorder) and `pause` (pause/resume queue).
pub const FOLLOW_UPS_2: &str = "follow-ups/2";
/// Its live call, on a runtime with no mailbox.
pub const FOLLOW_UP_METHOD: &str = "session.followUp";

/// Session usage (`session.usage`) on cloud workspaces as well as paired machines.
pub const SESSION_USAGE: &str = "session-usage/1";
/// VM-side ephemeral side questions and composer AI Editor (`ai-assist/1`).
pub const AI_ASSIST: &str = "ai-assist/1";
/// VM-side MCP status inspection (`mcp-status/1`).
pub const MCP_STATUS: &str = "mcp-status/1";

/// A tab's turn checkpoints, Reset and Fork (#1326; spelled out in [`CAPABILITIES`]).
pub const CHECKPOINTS: &str = "checkpoints/1";

/// Another agent's tab with its first prompt, and the context it is handed (#1327; spelled out in [`CAPABILITIES`]).
pub const HANDOFF: &str = "handoff/1";

/// URL-bound PR reads and writes and actionable machine association locators.
pub const GIT_PR_TARGET: &str = "git-pr-target/1";

/// The namespace of live agent commands (spelled out in [`CAPABILITIES`]).
pub const AGENT_COMMANDS: &str = "agent-commands/1";

/// The namespace that lets a connection address an agent tab's own terminal
/// (spelled out in [`CAPABILITIES`], which the client's tests read).
pub const AGENT_PTY: &str = "agent-pty/1";

/// What a runtime offers in `rpc.hello`. One that serves one root (a cloud
/// workspace, or `--project-root`) offers [`CAPABILITIES`], exactly as before
/// `machine/1`. One that serves its machine adds `machine/1` and withholds
/// the namespaces of a cloud workspace's API and organisation
/// ([`super::machine::WITHHELD`]).
pub fn served(machine: bool) -> Vec<&'static str> {
    if !machine {
        return CAPABILITIES.to_vec();
    }
    CAPABILITIES.iter().copied().filter(|capability| !super::machine::WITHHELD.contains(capability)).chain([super::machine::MACHINE, super::machine::MACHINE_2, super::machine::MACHINE_3, super::machine::MACHINE_4, super::machine::MACHINE_5, super::machine::MACHINE_6, super::machine::MACHINE_7, super::machine::MACHINE_8, super::machine::MACHINE_9, super::machine::MACHINE_10, super::machine::MACHINE_11, AUTOMATIONS])
        // Only a runtime on Unix serves phones itself.
        .filter(|capability| cfg!(unix) || *capability != super::machine::MACHINE_11)
        .collect()
}

/// Authority an attachment grants, from the API's `authority` (`manage` →
/// runtime scope, `participate` → session scope).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Authority {
    Participate,
    Manage,
}

impl Authority {
    /// The runtime's attachment scope, as the API's refresh reports it.
    pub fn from_scope(scope: &str) -> Option<Self> {
        match scope {
            "runtime" => Some(Self::Manage),
            "session" => Some(Self::Participate),
            _ => None,
        }
    }
}

/// Whether a machine-mode runtime serves a method, requires a `projectId`, or
/// withholds it. Making this a required field on [`Method`] enforces at compile
/// time that every new RPC method declares its machine classification (replacing
/// the Markdown table previously parsed from `docs/MACHINES.md`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MachineSupport {
    Served,
    NeedsProject,
    NotServed,
}

pub struct Method {
    pub name: &'static str,
    pub capability: &'static str,
    pub authority: Authority,
    /// Mutating calls carry a `clientRequestId` and are answered from the
    /// idempotency cache when resent.
    pub idempotent: bool,
    pub machine: MachineSupport,
}

const fn method(name: &'static str, capability: &'static str, authority: Authority, idempotent: bool, machine: MachineSupport) -> Method {
    Method { name, capability, authority, idempotent, machine }
}

use Authority::{Manage, Participate};
use MachineSupport::{NeedsProject, NotServed, Served};

pub const METHODS: &[Method] = &[
    method("environment.report", "environment/1", Manage, false, Served),
    method("environment.cancel", "environment/1", Manage, false, Served),
    method("session.list", "session/1", Participate, false, Served),
    method("session.get", "session/1", Participate, false, Served),
    // A manager's phone may call it too, in a narrow form ([`MANAGER_START`]).
    method("session.create", "session/1", Manage, true, NeedsProject),
    method("session.close", "session/1", Manage, true, Served),
    // Participate may send only to sessions shared with it; the server checks.
    method("session.send", "session/1", Participate, true, Served),
    method("session.subscribe", "session/1", Participate, false, Served),
    // PRO-22: agent tabs. In a cloud workspace, sends, steers, stops and
    // permission decisions come through the API mailbox, never as live calls
    // (docs/CLOUD-AGENT-TABS.md); a runtime with no mailbox takes them live
    // under `agent-commands/1` (PRO-343, below).
    method("session.tabs", "session/1", Participate, false, Served),
    method("session.configure", "session/1", Manage, true, Served),
    method("session.markRead", "session/1", Participate, false, Served),
    method("session.nudge", "session/1", Participate, false, NotServed),
    // The workspace content key travels only over the E2EE channel. It
    // opens every tab's checkpoint: a participant gets it only while the
    // workspace is shared with them (PRO-30; checked per call against their role).
    method("keys.get", "keys/1", Participate, false, NotServed),
    method("keys.rotate", "keys/1", Manage, true, NotServed),
    method("session.unsubscribe", "session/1", Participate, false, Served),
    // CS-12: the session index, through the same `session_ops` as local.
    // Participants never change it, but for a manager's phone adding a tab
    // ([`MANAGER_START`]).
    method("session.update", "session/2", Manage, true, Served),
    method("session.addTab", "session/2", Manage, true, Served),
    method("session.delete", "session/2", Manage, true, Served),
    // #427: Escape for the running turn. Not idempotent on purpose: a call
    // answered from a cache, or sent again after a drop, would interrupt
    // nothing or the wrong turn. A participant needs to be the tab's driver
    // (checked per call, as for a mailbox stop).
    method("session.interrupt", "session/3", Participate, false, Served),
    // #644: native Codex's terminal view moves the tab to Codex's own
    // terminal and starts it, as `pty.control` with `start` starts a CLI; held
    // to the same per-call rules. Only a runtime that makes native tabs has
    // any to move, so no newer version was needed. A resend changes nothing.
    method("session.toTerminal", "session/3", Participate, true, Served),
    // PRO-632: live model, effort and permission-mode switching for an agent
    // tab. Participate attachments need driver + configuration rights and the
    // tab's driver lease; phones and participate connections are strictly
    // refused Bypass mode.
    method("session.setModel", "session/4", Participate, true, Served),
    method("session.setEffort", "session/4", Participate, true, Served),
    method("session.setMode", "session/4", Participate, true, Served),
    // Remote resend with attachments + Claude Fast mode parity (`session/5`).
    method("session.resendMessage", "session/5", Participate, true, Served),
    method("session.setFastMode", "session/5", Participate, true, Served),
    method("session.dismissFastModeNotice", "session/5", Participate, true, Served),
    // Terminal prompt answering + mark unread (`session/6`).
    method("session.answerTerminalPrompt", "session/6", Participate, false, Served),
    method("session.setUnread", "session/6", Participate, false, Served),
    // Remote session issue linking (`session/7`).
    method("session.linkIssue", "session/7", Participate, true, Served),
    method("session.unlinkIssue", "session/7", Participate, true, Served),
    // VM-side ephemeral side questions and AI Editor (`ai-assist/1`).
    method("session.askSideQuestion", "ai-assist/1", Participate, false, Served),
    method("session.cancelSideQuestion", "ai-assist/1", Participate, false, Served),
    method("session.aiEdit", "ai-assist/1", Participate, false, Served),
    method("session.aiEditDraft", "ai-assist/1", Participate, false, Served),
    method("session.aiEditCancel", "ai-assist/1", Participate, false, Served),
    // VM-side MCP server status (`mcp-status/1`).
    method("session.mcpStatus", "mcp-status/1", Participate, false, Served),
    // #1326: what a finished turn changed is the conversation's to read;
    // reviewing it, resetting the chat or forking it changes the workspace's
    // files and sessions, which is a manager's, as `session.configure` is.
    // A resend is answered from the cache: an undo or a reset is not done twice.
    method("session.turnCheckpoint", "checkpoints/1", Participate, false, Served),
    method("session.keepTurn", "checkpoints/1", Manage, true, Served),
    method("session.undoTurn", "checkpoints/1", Manage, true, Served),
    method("session.restoreUndo", "checkpoints/1", Manage, true, Served),
    method("session.previewReset", "checkpoints/1", Manage, false, Served),
    method("session.reset", "checkpoints/1", Manage, true, Served),
    method("session.fork", "checkpoints/1", Manage, true, Served),
    // #1327: a handoff adds a tab, as `session.addTab` does, so it is a
    // manager's; a resend is answered from the cache, never a second tab.
    // Its context is read for that handoff only, so by the same manager.
    method("session.handoff", "handoff/1", Manage, true, Served),
    method("session.handoffContext", "handoff/1", Manage, false, Served),
    // PRO-482: the bots that live here, for the person they belong to (`remote::bots`).
    method("bots.list", "bots/1", Participate, false, Served),
    method("bots.home", "bots/1", Participate, false, Served),
    method("bots.answer", "bots/1", Participate, true, Served),
    method("bots.importPart", "bots/1", Manage, false, Served),
    method("bots.import", "bots/1", Manage, true, Served),
    method("bots.export", "bots/1", Manage, false, Served),
    method("bots.exportPart", "bots/1", Manage, false, Served),
    method("bots.remove", "bots/1", Manage, true, Served),
    // PRO-343: the mailbox's steer, stop and permission decision as live
    // calls, on a runtime with no mailbox. Each is decided by the mailbox's
    // own rules (a driver steers and stops, an approver decides) and
    // answered from its durable receipt when resent.
    method("session.steer", "agent-commands/1", Participate, true, Served),
    method("session.stop", "agent-commands/1", Participate, true, Served),
    method("session.decide", "agent-commands/1", Participate, true, Served),
    // #1328: a held follow-up edited, withdrawn or released, live on a
    // runtime with no mailbox (by the mailbox's rules, with its receipts).
    method("session.followUp", "follow-ups/1", Participate, true, Served),
    // What a new session or tab may run; read-only, like `harness::offered`.
    method("runtime.agents", "agents/1", Participate, false, Served),
    // Per-workspace Google Antigravity sign-in via the runtime's own `agy acp --login`.
    // Runs on the workspace itself so no Google OAuth secrets touch TerminalX servers.
    method("antigravity.status", "antigravity-login/1", Manage, false, Served),
    method("antigravity.start", "antigravity-login/1", Manage, false, Served),
    method("antigravity.complete", "antigravity-login/1", Manage, false, Served),
    method("antigravity.cancel", "antigravity-login/1", Manage, false, Served),
    method("antigravity.signOut", "antigravity-login/1", Manage, false, Served),
    // Zero-terminal subscription auth relay (`auth-relay/1`, `remote::auth_relay`).
    method("auth.relayStart", "auth-relay/1", Manage, false, Served),
    method("auth.relayCallback", "auth-relay/1", Manage, false, Served),
    method("auth.relayStatus", "auth-relay/1", Manage, false, Served),
    method("auth.relayCancel", "auth-relay/1", Manage, false, Served),
    method("auth.grantKey", "auth-relay/1", Manage, false, Served),
    method("auth.grantApply", "auth-relay/1", Manage, false, Served),
    method("auth.grantRevoke", "auth-relay/1", Manage, false, Served),
    // What the composer of an agent tab offers: read-only, and never more
    // than the caller may send (PRO-88).
    method("session.commands", "composer/1", Participate, false, Served),
    method("session.files", "composer/2", Participate, false, Served),
    method("session.attach", "composer/3", Participate, true, Served),
    method("session.prs", "composer/5", Participate, false, Served),
    method("session.prContext", "composer/5", Participate, false, Served),
    method("pty.create", "pty/1", Manage, true, NeedsProject),
    method("pty.list", "pty/1", Participate, false, Served),
    // Input and size belong to the terminal's controller; `pty.control`
    // takes them over explicitly. A participant may only if the workspace is
    // shared with them as a driver (PRO-30; checked per call against their role).
    method("pty.write", "pty/1", Participate, false, Served),
    method("pty.resize", "pty/1", Participate, false, Served),
    method("pty.control", "pty/1", Participate, false, Served),
    method("pty.kill", "pty/1", Manage, false, Served),
    method("pty.attach", "pty/1", Participate, false, Served),
    method("pty.detach", "pty/1", Participate, false, Served),
    method("fs.list", "fs/1", Participate, false, NeedsProject),
    method("fs.stat", "fs/1", Participate, false, NeedsProject),
    method("fs.read", "fs/1", Participate, false, NeedsProject),
    method("fs.write", "fs/1", Manage, true, NeedsProject),
    // PRO-24: large writes are staged part by part, then committed by fs.write.
    method("fs.writePart", "fs/1", Manage, true, NeedsProject),
    method("fs.search", "fs/1", Participate, false, NeedsProject),
    method("fs.cancel", "fs/1", Participate, false, Served),
    method("fs.rename", "fs/1", Manage, true, NeedsProject),
    method("fs.delete", "fs/1", Manage, true, NeedsProject),
    method("fs.mkdir", "fs/1", Manage, true, NeedsProject),
    // Desktop viewers may watch a shared workspace; phone (`terminalx-mobile`)
    // participate connections are refused in `authorize_participant` (PRO-626).
    method("fs.watch", "fs/1", Participate, false, NeedsProject),
    method("fs.unwatch", "fs/1", Participate, false, Served),
    // PRO-25: the file set of a local mirror. It lists what `fs.read`
    // already serves to the same caller, and takes no path.
    method("mirror.manifest", "mirror/1", Participate, false, NotServed),
    // PRO-27: every git call names its repository (`repo`) unless the
    // workspace has exactly one (`remote/git.rs`).
    method("git.repositories", "git/1", Participate, false, NeedsProject),
    method("git.status", "git/1", Participate, false, NeedsProject),
    method("git.branchBase", "git/1", Participate, false, NeedsProject),
    method("git.branchDiffSize", "git/1", Participate, false, NeedsProject),
    method("git.diff", "git/1", Participate, false, NeedsProject),
    method("git.workingChanges", "git/1", Participate, false, NeedsProject),
    method("git.reviewRange", "git/1", Participate, false, NeedsProject),
    method("git.changesBetween", "git/1", Participate, false, NeedsProject),
    method("git.fileContents", "git/1", Participate, false, NeedsProject),
    method("git.mediaContent", "git/1", Participate, false, NeedsProject),
    method("git.log", "git/1", Participate, false, NeedsProject),
    method("git.branches", "git/1", Participate, false, NeedsProject),
    method("git.prs", "git/1", Participate, false, NeedsProject),
    method("git.prConversation", "git/1", Participate, false, NeedsProject),
    method("git.prReviewerSearch", "git/1", Manage, false, NeedsProject),
    method("git.prConversationAction", "git/1", Manage, true, NeedsProject),
    method("git.prAssociations", "git/1", Participate, false, NeedsProject),
    method("git.prLanded", "git/1", Manage, false, NeedsProject),
    method("git.checkout", "git/1", Manage, true, NeedsProject),
    // The author comes from the client; credentials never do.
    method("git.commit", "git/1", Manage, true, NeedsProject),
    method("git.commitForPush", "git/1", Manage, true, NeedsProject),
    method("git.stage", "git/1", Manage, true, NeedsProject),
    method("git.unstage", "git/1", Manage, true, NeedsProject),
    method("git.fetch", "git/1", Manage, true, NeedsProject),
    method("git.push", "git/1", Manage, true, NeedsProject),
    method("git.pushHead", "git/1", Manage, true, NeedsProject),
    method("git.pull", "git/1", Manage, true, NeedsProject),
    method("git.prCreate", "git/1", Manage, true, NeedsProject),
    method("git.prCreateForSession", "git/1", Manage, true, NeedsProject),
    // Clears a pending create's cleanup guard once GitHub shows it merged or closed.
    method("git.prReconcileCreation", "git/1", Manage, true, NeedsProject),
    method("git.prLinkBranch", "git/1", Manage, true, NeedsProject),
    method("git.prUnlink", "git/1", Manage, true, NeedsProject),
    method("git.prReady", "git/1", Manage, true, NeedsProject),
    method("git.prMerge", "git/1", Manage, true, NeedsProject),
    // The bulk worktree clean-up. The scan fetches and names every session,
    // and the removal deletes checkouts: both are the manager's. A resent
    // removal is answered from the idempotency cache, and one that arrives
    // after it finds the worktrees gone and says so.
    method("cleanup.scan", "cleanup/1", Manage, false, Served),
    method("cleanup.size", "cleanup/1", Manage, false, Served),
    method("cleanup.cancel", "cleanup/1", Manage, false, Served),
    method("cleanup.remove", "cleanup/1", Manage, true, Served),
    // One session's worktree, as the desktop's removal dialog reads and
    // removes it. The read names every session in the worktree and the
    // removal deletes them with it: both are the manager's.
    method("workspace.disposition", "workspace/1", Manage, false, Served),
    method("workspace.remove", "workspace/1", Manage, true, Served),
    // The removal that follows a merged pull request. A pass removes
    // worktrees and their branches, and an undo makes them again: all of it
    // is the manager's, as `workspace.remove` is.
    method("workspace.sweepMerged", "workspace/2", Manage, true, Served),
    method("workspace.holdMerged", "workspace/2", Manage, true, Served),
    method("workspace.removedRecords", "workspace/2", Manage, false, Served),
    method("workspace.restoreRemoved", "workspace/2", Manage, true, Served),
    // An issue's pipeline: reading it is reading the sessions it names;
    // steering it is the manager's, as starting the sessions was.
    method("pipeline.reviewers", "pipeline/2", Participate, false, Served),
    method("pipeline.list", "pipeline/1", Participate, false, Served),
    method("pipeline.act", "pipeline/1", Manage, true, Served),
    method("pipeline.resolveConflicts", "pipeline/1", Manage, true, Served),
    method("pipeline.noteMerge", "pipeline/1", Manage, true, NotServed),
    method("pipeline.noteTracker", "pipeline/1", Manage, true, NotServed),
    // PRO-34 facts before archive or delete (saas contract 10.2): read-only.
    method("lifecycle.dispositionFacts", "lifecycle/1", Participate, false, NotServed),
    // PRO-33: free memory and disk of the machine; read-only. A runtime
    // from before it answers `method_not_found`.
    method("lifecycle.resources", "lifecycle/1", Participate, false, Served),
    // PRO-30 (saas contract §21.5): presence, notes and the tab driver
    // lease. Every call also needs the caller to have a role (not `none`).
    method("collab.state", "collab/1", Participate, false, NotServed),
    method("presence.update", "collab/1", Participate, false, NotServed),
    method("notes.list", "collab/1", Participate, false, NotServed),
    method("notes.post", "collab/1", Participate, true, NotServed),
    method("lease.acquire", "collab/1", Participate, false, NotServed),
    method("lease.release", "collab/1", Participate, false, NotServed),
    method("lease.takeOver", "collab/1", Participate, false, NotServed),
    // PRO-28: a stream to a port is input to whatever listens there, so a
    // participant needs driver access, as for typing into a terminal
    // (checked per call against their role). Listing is reading.
    method("ports.list", "ports/1", Participate, false, Served),
    method("ports.open", "ports/1", Participate, false, Served),
    method("ports.write", "ports/1", Participate, false, Served),
    method("ports.ack", "ports/1", Participate, false, Served),
    method("ports.close", "ports/1", Participate, false, Served),
    method("transfer.preview", "workspace-transfer/3", Manage, false, NotServed),
    method("transfer.open", "workspace-transfer/3", Manage, false, NotServed),
    method("transfer.read", "workspace-transfer/3", Manage, false, NotServed),
    method("transfer.close", "workspace-transfer/3", Manage, false, NotServed),
    // Bidirectional project and workspace transfers (`transfer/1`).
    method("transfer.pack", "transfer/1", Manage, false, Served),
    method("transfer.readChunk", "transfer/1", Manage, false, Served),
    method("transfer.beginApply", "transfer/1", Manage, false, Served),
    method("transfer.writeChunk", "transfer/1", Manage, false, Served),
    method("transfer.commitApply", "transfer/1", Manage, false, Served),
    method("transfer.cancel", "transfer/1", Manage, false, Served),
    method("ssh.open", "ssh/1", Participate, false, NotServed),
    method("ssh.info", "ssh/1", Participate, false, NotServed),
    method("desktop.open", "cloud-desktop/1", Participate, false, NotServed),
    method("desktop.write", "cloud-desktop/1", Participate, false, NotServed),
    method("desktop.ack", "cloud-desktop/1", Participate, false, NotServed),
    method("desktop.close", "cloud-desktop/1", Participate, false, NotServed),
    // PRO-209: a viewer with control stops the agent driving the cloud
    // browser, and hands the desktop back.
    method("desktop.takeControl", "cloud-desktop/1", Participate, false, NotServed),
    method("desktop.handBack", "cloud-desktop/1", Participate, false, NotServed),
    // PRO-340: the machine and its projects, read-only. Only a runtime that
    // serves its machine has them.
    method("machine.describe", "machine/1", Participate, false, Served),
    method("machine.projects", "machine/1", Participate, false, Served),
    // PRO-345: a paired computer's relay invite (docs/MACHINES.md).
    method("machine.relayAccess", "machine/2", Manage, false, Served),
    // PRO-354: what version the machine runs and what it could update to,
    // read by anyone who operates it; updating it is the manager's. Not
    // idempotent: an update is decided against the state of the moment
    // (blockers, other computers, one already under way).
    method("machine.updateStatus", "machine/3", Participate, false, Served),
    method("machine.update", "machine/3", Manage, false, Served),
    // PRO-350: an agent's install or sign-in on the machine runs a command
    // there, so starting one is the manager's, as `pty.create` is. Not
    // idempotent: a second start is refused while the first runs. Following
    // one is the manager's too: a sign-in shows a device code, and whoever
    // completes it chooses the account the machine's CLI signs in to.
    method("machine.agentSetup", "machine/4", Manage, false, Served),
    method("machine.agentSetupRunning", "machine/4", Manage, false, Served),
    // PRO-357: a fresh device token for the paired computer that asks, kept
    // beside the current one until it connects with it. Not idempotent: a
    // repeat makes another token, and the computer keeps the last it saved.
    method("machine.rotateCredential", "machine/5", Manage, false, Served),
    // PRO-351: a machine's projects from another computer. Each changes the
    // machine's store or names its folders, so all are the manager's. Not
    // idempotent: a browse reads the moment, add/remove answer as the store
    // now stands, and each clone is a new one.
    method("machine.browse", "machine/6", Manage, false, Served),
    method("machine.addProject", "machine/6", Manage, false, Served),
    method("machine.removeProject", "machine/6", Manage, false, Served),
    method("machine.cloneProject", "machine/6", Manage, false, Served),
    method("machine.cloneStatus", "machine/6", Manage, false, Served),
    method("machine.cloneCancel", "machine/6", Manage, false, Served),
    // PRO-403: a machine session's Setup and Run. What the session's project
    // saved on the machine, read there; its runs are the machine runtime's
    // own panes, listed by `pty.list` with the session and attached as any
    // terminal. Starting, rerunning or stopping one is the machine's to do.
    method("machine.sessionActions", "machine/7", Participate, false, Served),
    method("machine.runAction", "machine/7", Manage, false, Served),
    method("machine.setupRerun", "machine/7", Manage, false, Served),
    method("machine.setupStop", "machine/7", Manage, false, Served),
    // PRO-408: a machine session's cost, Continue in a new tab and Fix check
    // errors. Reading usage and a continuation's context is a participant's
    // read; reading check logs runs `gh` and writes a file there, so it is
    // the manager's. None is replayed: each reads the moment.
    method("session.usage", "machine/8", Participate, false, Served),
    method("session.prepareContinuation", "machine/8", Participate, false, Served),
    method("session.checkFailures", "machine/8", Manage, false, Served),
    // PRO-487: where the machine listens and whether it answers public
    // callers. It opens or closes ports there, so it is the manager's.
    method("machine.setListen", "machine/9", Manage, false, Served),
    method("machine.setKeepUpToDate", "machine/10", Manage, false, Served),
    // Letting a phone in is the person's at a paired computer: the manager's,
    // and refused to every caller this machine did not pair as a computer.
    // Never replayed: each code is new, and an Allow answers one phone.
    method("machine.phoneCode", "machine/11", Manage, false, Served),
    method("machine.phoneStatus", "machine/11", Manage, false, Served),
    method("machine.phoneAllow", "machine/11", Manage, false, Served),
    method("machine.phoneDecline", "machine/11", Manage, false, Served),
    method("machine.phones", "machine/11", Manage, false, Served),
    method("machine.phoneRemove", "machine/11", Manage, false, Served),
    method("session.handoffFence", "handoff/1", Manage, true, Served),
    // Live multi-agent swarm boards (`swarm/1`).
    method("swarm.list", "swarm/1", Participate, false, Served),
    method("swarm.getSnapshot", "swarm/1", Participate, false, Served),
    method("swarm.create", "swarm/1", Manage, true, Served),
    method("swarm.postMessage", "swarm/1", Participate, true, Served),
    method("swarm.addWorker", "swarm/1", Manage, true, Served),
    method("swarm.switchModel", "swarm/1", Manage, true, Served),
    method("swarm.killWorker", "swarm/1", Manage, true, Served),
    method("swarm.getSticky", "swarm/1", Participate, false, Served),
    method("swarm.setSticky", "swarm/1", Manage, true, Served),
    // Semantic PR review (`semantic-review/1`).
    method("semanticReview.analyze", "semantic-review/1", Participate, false, Served),
    method("semanticReview.postComment", "semantic-review/1", Manage, true, Served),
    // 1-Click Verify & Record PR (`verify-pr/1`).
    method("verifyPr.suggest", "verify-pr/1", Participate, false, Served),
    method("verifyPr.run", "verify-pr/1", Manage, true, Served),
    method("verifyPr.status", "verify-pr/1", Participate, false, Served),
    method("verifyPr.cancel", "verify-pr/1", Manage, true, Served),
    method("verifyPr.list", "verify-pr/1", Participate, false, Served),
    // Automation ReviewBeforeSend approval queue (`automation-reviews/1`).
    method("automations.pendingReviews.list", "automation-reviews/1", Participate, false, Served),
    method("automations.pendingReviews.approve", "automation-reviews/1", Manage, true, Served),
    method("automations.pendingReviews.reject", "automation-reviews/1", Manage, true, Served),
    // A machine's automations (`automations/1`). A definition holds a prompt
    // and may hold a command that runs there, so reading one is the manager's
    // as changing one is.
    method("automations.list", "automations/1", Manage, false, Served),
    method("automations.runs", "automations/1", Manage, false, Served),
    method("automations.readiness", "automations/1", Manage, false, Served),
    method("automations.save", "automations/1", Manage, true, Served),
    method("automations.setEnabled", "automations/1", Manage, true, Served),
    method("automations.delete", "automations/1", Manage, true, Served),
    method("automations.runNow", "automations/1", Manage, true, Served),
    method("automations.saveAutopilot", "automations/1", Manage, true, Served),
    // A person's, as on the machine itself: no save of the settings ends a Trial.
    method("automations.leaveTrial", "automations/1", Manage, true, Served),
];

/// Method prefixes of a namespace: `collab/1` spans presence, notes and
/// leases.
pub fn namespace_prefixes(capability: &str) -> &'static [&'static str] {
    match capability {
        "workspace-transfer/3" => &["transfer."],
        "transfer/1" => &["transfer."],
        "collab/1" => &["collab.", "presence.", "notes.", "lease."],
        "pty/1" | "pty/2" => &["pty."],
        "fs/1" => &["fs."],
        "git/1" | GIT_PR_TARGET => &["git."],
        "session/1" | "session/2" | "session/3" | "session/4" | "session/5" | "session/6" | "session/7" | "session-repository/1" | "session-base/1" | "session-cwd/1" => &["session."],
        SESSION_USAGE => &["session.usage"],
        AI_ASSIST => &["session.askSideQuestion", "session.cancelSideQuestion", "session.aiEdit", "session.aiEditDraft", "session.aiEditCancel"],
        MCP_STATUS => &["session.mcpStatus"],
        // `agents/1` describes the runtime's agents: `runtime.agents`.
        "agents/1" => &["runtime.agents"],
        ANTIGRAVITY_LOGIN => &["antigravity."],
        AUTH_RELAY => &["auth."],
        "environment/1" => &["environment."],
        // The bots that live on the runtime (PRO-482, `remote::bots`).
        "bots/1" => &["bots."],
        "keys/1" => &["keys."],
        "lifecycle/1" => &["lifecycle."],
        "mirror/1" => &["mirror."],
        "cleanup/1" => &["cleanup."],
        "workspace/1" | "workspace/2" => &["workspace."],
        "pipeline/1" | "pipeline/2" => &["pipeline."],
        // `composer/N` adds what an agent tab's composer asks of its session.
        "composer/1" => &["session.commands"],
        "composer/2" => &["session.files"],
        "composer/3" => &["session.attach"],
        "composer/5" => &["session.prs", "session.prContext"],
        CHECKPOINTS => &["session.turnCheckpoint", "session.keepTurn", "session.undoTurn", "session.restoreUndo", "session.previewReset", "session.reset", "session.fork"],
        HANDOFF => &["session.handoff", "session.handoffContext"],
        // `composer/4` adds no method: `session.attach` takes `kind: "file"`
        // and `session.send` names `files` (PRO-407).
        // `composer/6` adds no method: `session.attach` allows omitted
        // `sessionId`/`tabId` and `session.create` accepts `images`/`files`.
        "ports/1" => &["ports."],
        WORKSPACE_SSH => &["ssh."],
        CLOUD_DESKTOP => &["desktop."],
        "machine/1" => &["machine."],
        "machine/2" => &["machine.relayAccess"],
        "machine/3" => &["machine.updateStatus", "machine.update"],
        "machine/4" => &["machine.agentSetup", "machine.agentSetupRunning"],
        "machine/5" => &["machine.rotateCredential"],
        "machine/6" => &["machine.browse", "machine.addProject", "machine.removeProject", "machine.cloneProject", "machine.cloneStatus", "machine.cloneCancel"],
        "machine/7" => &["machine.sessionActions", "machine.runAction", "machine.setupRerun", "machine.setupStop"],
        "machine/8" => &["session.usage", "session.prepareContinuation", "session.checkFailures"],
        "machine/9" => &["machine.setListen"],
        "machine/10" => &["machine.setKeepUpToDate"],
        super::machine::MACHINE_11 => &super::machine::PHONE_PAIRING,
        "agent-commands/1" => &["session.steer", "session.stop", "session.decide"],
        FOLLOW_UPS | FOLLOW_UPS_2 => &[FOLLOW_UP_METHOD],
        SWARM => &["swarm."],
        SEMANTIC_REVIEW => &["semanticReview."],
        VERIFY_PR => &["verifyPr."],
        AUTOMATION_REVIEWS => &["automations.pendingReviews."],
        AUTOMATIONS => &["automations.list", "automations.runs", "automations.readiness", "automations.save", "automations.setEnabled", "automations.delete", "automations.runNow", "automations.saveAutopilot", "automations.leaveTrial"],
        _ => &[],
    }
}

pub fn find_method(name: &str) -> Option<&'static Method> {
    METHODS.iter().find(|method| method.name == name)
}

/// PRO-546: the `manage` methods a `participate` connection may also call
/// while its person is a workspace manager. A phone is always `participate`,
/// whoever holds it, so without this a manager on a phone could start
/// nothing in a workspace that has no conversation yet. Every other `manage`
/// method stays with a `manage` attachment: this list is the whole exception,
/// and a name taken out of it is refused as before.
pub const MANAGER_START: [&str; 2] = ["session.create", "session.addTab"];

/// What such a call may carry: the agent and its settings, and for a new
/// session its title and first prompt. Any other field of the method (a
/// worktree, a repository, an issue and its pipeline, the native Codex
/// engine, a project) decides where code runs or what is carried on from
/// it, and is a `manage` attachment's to send. `session.addTab` reads no
/// title or prompt, so it takes none here rather than drop one unsaid.
pub fn manager_start_fields(method: &str) -> Option<&'static [&'static str]> {
    match method {
        "session.create" => Some(&["agent", "model", "effort", "mode", "title", "prompt", "clientRequestId"]),
        "session.addTab" => Some(&["sessionId", "agent", "model", "effort", "mode", "clientRequestId"]),
        _ => None,
    }
}

/// The error codes of the contract. Clients branch on `code`, never on text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcError {
    pub code: &'static str,
    pub message: String,
    /// Structured detail for the client (`lease_held` carries the lease).
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), data: None }
    }
    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_params", message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("forbidden", message)
    }
    pub fn internal(error: impl std::fmt::Display) -> Self {
        Self::new("internal", format!("{error:#}"))
    }
}

impl From<anyhow::Error> for RpcError {
    fn from(error: anyhow::Error) -> Self {
        Self::internal(error)
    }
}

pub fn success(id: &str, result: Value) -> Value {
    json!({ "id": id, "ok": true, "result": result })
}

pub fn failure(id: &str, error: &RpcError) -> Value {
    let mut body = json!({ "code": error.code, "message": error.message });
    if let Some(data) = &error.data {
        body["data"] = data.clone();
    }
    json!({ "id": id, "ok": false, "error": body })
}

/// `rpc.hello`: the intersection of what the client wants and what this
/// runtime offers (`offered`: [`served`], less `agent-commands/1` beside a
/// mailbox). No overlap at all is `update_required`.
///
/// `update_required` carries `{ runtimeVersion, offered }` (PRO-354), so a
/// client can tell whether the runtime or it is the older one.
pub fn negotiate(params: &Value, offered: &[&str]) -> Result<Vec<String>, RpcError> {
    let update_required = |message: String| RpcError::new("update_required", message).with_data(json!({ "runtimeVersion": env!("CARGO_PKG_VERSION"), "offered": offered }));
    if params.get("protocol").and_then(Value::as_str) != Some(PROTOCOL) {
        return Err(update_required(format!("this runtime speaks {PROTOCOL}")));
    }
    let wanted: Vec<&str> = params
        .get("want")
        .and_then(Value::as_array)
        .ok_or_else(|| RpcError::invalid("want must list namespace versions"))?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let granted: Vec<String> =
        offered.iter().filter(|capability| wanted.contains(capability)).map(|capability| capability.to_string()).collect();
    if granted.is_empty() {
        return Err(update_required("no namespace version in common with this runtime".into()));
    }
    Ok(granted)
}

pub const IDEMPOTENCY_TTL: Duration = Duration::from_secs(10 * 60);
const IDEMPOTENCY_MAX: usize = 4096;

/// Results of mutating calls by `(attachment, clientRequestId)`, kept for at
/// least ten minutes so a resend after a reconnect returns the first result
/// instead of writing or prompting twice.
/// A stored outcome: the result, or an error's code and message.
type Outcome = Result<Value, (String, String)>;

#[derive(Default)]
pub struct IdempotencyCache {
    entries: HashMap<(String, String), (Instant, Outcome)>,
}

impl IdempotencyCache {
    pub fn get(&mut self, scope: &str, request_id: &str, now: Instant) -> Option<Result<Value, RpcError>> {
        self.evict(now);
        self.entries.get(&(scope.to_string(), request_id.to_string())).map(|(_, result)| match result {
            Ok(value) => Ok(value.clone()),
            Err((code, message)) => Err(RpcError::new(leak_code(code), message.clone())),
        })
    }

    pub fn put(&mut self, scope: &str, request_id: &str, result: &Result<Value, RpcError>, now: Instant) {
        self.evict(now);
        if self.entries.len() >= IDEMPOTENCY_MAX {
            // Drop the oldest; the TTL is a floor only while there is room.
            if let Some(oldest) = self.entries.iter().min_by_key(|(_, (at, _))| *at).map(|(key, _)| key.clone()) {
                self.entries.remove(&oldest);
            }
        }
        let stored = match result {
            Ok(value) => Ok(value.clone()),
            Err(error) => Err((error.code.to_string(), error.message.clone())),
        };
        self.entries.insert((scope.to_string(), request_id.to_string()), (now, stored));
    }

    fn evict(&mut self, now: Instant) {
        self.entries.retain(|_, (at, _)| now.duration_since(*at) < IDEMPOTENCY_TTL);
    }
}

/// Error codes are a closed set; map a stored one back to its static name.
pub(crate) fn leak_code(code: &str) -> &'static str {
    const CODES: &[&str] = &[
        "invalid_params",
        "not_found",
        "forbidden",
        "internal",
        "conflict",
        "path_forbidden",
        "capability_not_granted",
        "method_not_found",
        "cursor_expired",
        "update_required",
        "unavailable",
        "hello_required",
        "too_large",
        "git_failed",
        "not_controller",
        "backpressure",
        "ambiguous_repository",
        "auth_failed",
        "outcome_unknown",
        "unpushed",
        "lease_held",
        "update_confirm",
        "update_busy",
        "update_unavailable",
        "invalid_project",
        "not_ready",
    ];
    CODES.iter().find(|known| **known == code).copied().unwrap_or("internal")
}

pub fn valid_client_request_id(value: &str) -> bool {
    (8..=128).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Typed close reasons (terminalx-saas `packages/shared/src/runtimeCloseReason.ts`),
/// plus the older relay codes a client still meets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CloseAction {
    /// 4100: re-check readiness via `open`, retry with backoff. Never replace the runtime.
    RecheckReadiness,
    /// 4101: the attachment belongs to an older generation; `open` again for a new one.
    Reattach,
    /// 4102: fetch a new ticket; keep the relay credential.
    RefreshTicket,
    /// 4103: stop and prompt for an app update.
    UpdateRequired,
    /// 4104, 4408, 4503, network drops: reconnect with the same credential.
    Reconnect,
    /// 4401: the relay credential itself was refused; it is gone.
    CredentialRejected,
    /// 4409: ask the director for the right cell.
    Reassign,
}

pub fn close_action(code: u16) -> CloseAction {
    match code {
        4100 | 4404 => CloseAction::RecheckReadiness,
        4101 => CloseAction::Reattach,
        4102 => CloseAction::RefreshTicket,
        4103 => CloseAction::UpdateRequired,
        4401 => CloseAction::CredentialRejected,
        4409 => CloseAction::Reassign,
        _ => CloseAction::Reconnect,
    }
}

/// Long opaque tokens (credentials, tickets) are cut from logged errors.
pub fn redact(message: &str) -> String {
    static TOKEN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    TOKEN.get_or_init(|| regex::Regex::new(r"[A-Za-z0-9_\-.]{32,}").expect("valid pattern")).replace_all(message, "[redacted]").into_owned()
}

pub const BACKOFF_FLOOR: Duration = Duration::from_millis(250);
pub const BACKOFF_CEILING: Duration = Duration::from_secs(10);

/// Exponential from 250 ms to 10 s with equal jitter: half the step is fixed,
/// half is `jitter` (0..1), so clients that dropped together spread out.
pub fn backoff(attempt: u32, jitter: f64) -> Duration {
    let step = BACKOFF_FLOOR.as_millis() as u64 * 2u64.saturating_pow(attempt.min(16));
    let step = step.min(BACKOFF_CEILING.as_millis() as u64);
    let half = step / 2;
    Duration::from_millis(half + (half as f64 * jitter.clamp(0.0, 1.0)) as u64).max(BACKOFF_FLOOR)
}

/// The relay's typed runtime close reasons (`RUNTIME_CLOSE` in the relay's
/// `close-codes.ts`). Its other reasons all start with `relay_`.
const RUNTIME_CLOSE_REASONS: &[&str] = &["runtime_unavailable", "stale_generation", "auth_expired", "update_required", "backpressure"];

/// The reason text of a relay close frame, kept only when it is one of the
/// relay's own reason codes: `relay_` and lowercase words and underscores
/// (`relay_unknown_control_message`), at most 64 bytes, or one of its typed
/// runtime reasons. Anything else, which could carry an identifier or a
/// credential, is dropped (#1579).
pub fn close_reason(reason: &str) -> Option<String> {
    let relay_code = reason.len() <= 64
        && reason.strip_prefix("relay_").is_some_and(|rest| {
            rest.bytes().next().is_some_and(|byte| byte.is_ascii_lowercase())
                && rest.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        });
    (relay_code || RUNTIME_CLOSE_REASONS.contains(&reason)).then(|| reason.to_string())
}

/// The wait before registering again after the relay refused `refusals`
/// registrations in a row with 4401 (#1579). The first may be a race with a
/// credential rotating, so it waits as for a drop; from the second the wait
/// doubles from 30 s to 30 min, so a refusal that does not clear by itself
/// costs a few registrations an hour, not hundreds.
pub const REFUSED_BACKOFF_FLOOR: Duration = Duration::from_secs(30);
pub const REFUSED_BACKOFF_CEILING: Duration = Duration::from_secs(30 * 60);

pub fn refused_backoff(refusals: u32, jitter: f64) -> Duration {
    if refusals <= 1 {
        return backoff(refusals, jitter);
    }
    let step = REFUSED_BACKOFF_FLOOR.saturating_mul(2u32.saturating_pow((refusals - 2).min(16))).min(REFUSED_BACKOFF_CEILING);
    // Up to a tenth later, so hosts refused together do not return together.
    step + step.mul_f64(jitter.clamp(0.0, 1.0) / 10.0)
}

/// How much a caller may cost: reading a cache never connects, and only an
/// interactive action may resume a suspended workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Activation {
    CacheOnly,
    Sync,
    Connect,
    Wake,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_method_names_a_served_capability_and_mutations_are_idempotent() {
        for method in METHODS {
            // Only a runtime on Unix serves phones itself.
            if cfg!(not(unix)) && method.capability == super::super::machine::MACHINE_11 {
                continue;
            }
            assert!(served(true).contains(&method.capability) || served(false).contains(&method.capability), "{}", method.name);
            assert!(namespace_prefixes(method.capability).iter().any(|prefix| method.name.starts_with(prefix)), "{}", method.name);
        }
        for name in ["session.update", "session.addTab", "session.delete"] {
            let method = find_method(name).unwrap();
            assert!(method.idempotent, "{name}");
            assert_eq!((method.capability, method.authority), ("session/2", Manage), "{name}");
        }
        for name in ["pty.create", "fs.write", "git.commit", "session.send", "session.create", "notes.post"] {
            assert!(find_method(name).unwrap().idempotent, "{name}");
        }
        assert_eq!(find_method("git.prAssociations").unwrap().authority, Participate);
        assert_eq!(find_method("git.prConversation").unwrap().authority, Participate);
        assert_eq!(find_method("git.prReviewerSearch").unwrap().authority, Manage);
        let conversation_action = find_method("git.prConversationAction").unwrap();
        assert_eq!(conversation_action.authority, Manage);
        assert!(conversation_action.idempotent);
        assert_eq!(find_method("git.prLanded").unwrap().authority, Manage);
        // A pipeline is read by whoever sees the sessions and steered by the manager.
        assert_eq!(find_method("pipeline.list").map(|method| (method.capability, method.authority, method.idempotent)), Some(("pipeline/1", Participate, false)));
        for name in ["pipeline.act", "pipeline.resolveConflicts", "pipeline.noteMerge", "pipeline.noteTracker"] {
            let method = find_method(name).unwrap();
            assert_eq!((method.capability, method.authority, method.idempotent), ("pipeline/1", Manage, true), "{name}");
        }
        assert!(find_method("pipeline.merge").is_none(), "a runtime never merges");
        // An interrupt is for the turn running now: never replayed from a cache.
        let interrupt = find_method("session.interrupt").unwrap();
        assert_eq!((interrupt.capability, interrupt.authority, interrupt.idempotent), ("session/3", Participate, false));
        for name in ["environment.report", "environment.cancel"] {
            let method = find_method(name).unwrap();
            assert_eq!((method.capability, method.authority, method.idempotent), ("environment/1", Manage, false));
        }
        assert!(find_method("environment.exec").is_none());
        // The mailbox's other commands, live for a runtime without one:
        // each carries a request id and is answered from its receipt.
        for name in ["session.steer", "session.stop", "session.decide"] {
            let method = find_method(name).unwrap();
            assert_eq!((method.capability, method.authority, method.idempotent), (AGENT_COMMANDS, Participate, true), "{name}");
        }
        assert!(CAPABILITIES.contains(&AGENT_COMMANDS));
        // A held follow-up's change, by the same rules (#1328).
        let follow_up = find_method(FOLLOW_UP_METHOD).unwrap();
        assert_eq!((follow_up.capability, follow_up.authority, follow_up.idempotent), (FOLLOW_UPS, Participate, true));
        assert!(CAPABILITIES.contains(&FOLLOW_UPS));
        assert!(find_method("runtime.exec").is_none());
        assert!(find_method("invoke").is_none());
    }

    /// PRO-546: the exception names two methods and no others. Both stay
    /// `manage` in the table, so a runtime without the exception refuses
    /// them, and both are answered from the cache when resent. What a
    /// participate caller may send leaves out every field that says where
    /// code runs or what is carried on from it.
    #[test]
    fn a_managers_participate_connection_starts_two_methods_with_narrow_fields() {
        assert_eq!(MANAGER_START, ["session.create", "session.addTab"]);
        for name in MANAGER_START {
            let method = find_method(name).unwrap();
            assert_eq!(method.authority, Manage, "{name}");
            assert!(method.idempotent, "{name}");
            let fields = manager_start_fields(name).unwrap();
            for sent in ["agent", "model", "effort", "mode", "clientRequestId"] {
                assert!(fields.contains(&sent), "{name}: {sent}");
            }
            for held_back in ["useWorktree", "worktreeName", "repository", "baseRef", "issue", "issueBody", "pipeline", "pipelineOptions", "pipelineSettings", "nativeCodex", "projectId"] {
                assert!(!fields.contains(&held_back), "{name}: {held_back}");
            }
        }
        assert!(manager_start_fields("session.create").unwrap().contains(&"prompt"));
        assert!(manager_start_fields("session.create").unwrap().contains(&"title"));
        assert!(manager_start_fields("session.addTab").unwrap().contains(&"sessionId"));
        // A tab is added without a prompt: `session.handoff` sends one, and stays `manage`.
        assert!(!manager_start_fields("session.addTab").unwrap().contains(&"prompt"));
        for method in METHODS {
            assert_eq!(manager_start_fields(method.name).is_some(), MANAGER_START.contains(&method.name), "{}", method.name);
        }
    }

    /// Every method in [`METHODS`] declares its [`MachineSupport`] at compile
    /// time; this test checks consistency with `machine::WITHHELD` so a
    /// withheld capability can never be marked as served on a machine.
    #[test]
    fn every_method_is_classified_for_machines() {
        let mut seen = std::collections::HashSet::new();
        for method in METHODS {
            assert!(seen.insert(method.name), "duplicate method {}", method.name);
            if crate::remote::machine::WITHHELD.contains(&method.capability) {
                assert_eq!(
                    method.machine,
                    MachineSupport::NotServed,
                    "{} belongs to withheld capability {} and must be MachineSupport::NotServed",
                    method.name,
                    method.capability,
                );
            }
        }
    }

    #[test]
    fn negotiation_grants_the_intersection_and_refuses_no_overlap() {
        let workspace = served(false);
        let granted = negotiate(&json!({"protocol": PROTOCOL, "want": ["pty/1", "fs/2", "session/1"]}), &workspace).unwrap();
        assert_eq!(granted, vec!["pty/1", "session/1"]);
        // A session/1-only client is not handed the additions.
        let old = negotiate(&json!({"protocol": PROTOCOL, "want": ["pty/1", "fs/1", "git/1", "session/1", "keys/1", "lifecycle/1"]}), &workspace).unwrap();
        assert!(!old.iter().any(|capability| ["pty/2", "session/2", "session/3", "agents/1", AGENT_PTY, GIT_PR_TARGET].contains(&capability.as_str())));
        let new = negotiate(&json!({"protocol": PROTOCOL, "want": CAPABILITIES}), &workspace).unwrap();
        assert_eq!(new, CAPABILITIES.to_vec());
        assert!(CAPABILITIES.contains(&AGENT_PTY));
        assert!(served(true).contains(&GIT_PR_TARGET));
        assert_eq!(negotiate(&json!({"protocol": PROTOCOL, "want": ["pty/9"]}), &workspace).unwrap_err().code, "update_required");
        assert_eq!(negotiate(&json!({"protocol": "terminalx-workspace-rpc/2", "want": ["pty/1"]}), &workspace).unwrap_err().code, "update_required");
        // A runtime grants only what it offers, whatever this build knows.
        let offered: Vec<&str> = workspace.iter().copied().filter(|capability| *capability != AGENT_COMMANDS).collect();
        let cloud = negotiate(&json!({"protocol": PROTOCOL, "want": CAPABILITIES}), &offered).unwrap();
        assert!(!cloud.iter().any(|capability| capability == AGENT_COMMANDS));
        assert_eq!(negotiate(&json!({"protocol": PROTOCOL, "want": [AGENT_COMMANDS]}), &offered).unwrap_err().code, "update_required");
    }

    /// PRO-340: `machine/1` is offered only where it is served, and a client
    /// without it gets `update_required` only when nothing else is shared.
    #[test]
    fn machine_1_is_offered_only_by_a_machine_and_never_alone_decides_an_update() {
        let (workspace, machine) = (served(false), served(true));
        assert!(!workspace.contains(&"machine/1"));
        assert_eq!(workspace, CAPABILITIES.to_vec(), "a one-root runtime offers exactly what it did");
        assert!(machine.contains(&"machine/1"));
        for withheld in ["keys/1", "mirror/1", "collab/1"] {
            assert!(!machine.contains(&withheld), "{withheld}");
        }
        assert_eq!(negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1"]}), &workspace).unwrap_err().code, "update_required");
        assert_eq!(negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "session/1"]}), &workspace).unwrap(), vec!["session/1"]);
        // Today's desktop and phone ask for CAPABILITIES: a machine serves them what it shares.
        let today = negotiate(&json!({"protocol": PROTOCOL, "want": CAPABILITIES}), &machine).unwrap();
        assert!(!today.iter().any(|capability| capability == "machine/1" || capability == "keys/1"));
        assert!(today.iter().any(|capability| capability == "session/2"));
        assert_eq!(negotiate(&json!({"protocol": PROTOCOL, "want": ["keys/1", "collab/1"]}), &machine).unwrap_err().code, "update_required");
        for name in ["machine.describe", "machine.projects"] {
            let method = find_method(name).unwrap();
            assert_eq!((method.capability, method.authority, method.idempotent), ("machine/1", Participate, false), "{name}");
        }
    }

    /// PRO-354: `machine/3` is offered by a machine only, adds to
    /// `machine/2`, and `update_required` says which side is older.
    #[test]
    fn machine_3_adds_updates_and_update_required_names_the_runtime() {
        let (workspace, machine) = (served(false), served(true));
        assert!(machine.contains(&"machine/3") && machine.contains(&"machine/2") && machine.contains(&"machine/1"));
        assert!(!workspace.contains(&"machine/3"));
        let status = find_method("machine.updateStatus").unwrap();
        assert_eq!((status.capability, status.authority, status.idempotent), ("machine/3", Participate, false));
        let update = find_method("machine.update").unwrap();
        assert_eq!((update.capability, update.authority, update.idempotent), ("machine/3", Manage, false));
        // A machine/2 client is granted what it asked for, and nothing of machine/3.
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "machine/2"]}), &machine).unwrap();
        assert_eq!(older, vec!["machine/1", "machine/2"]);
        let refused = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/99"]}), &machine).unwrap_err();
        assert_eq!(refused.code, "update_required");
        let data = refused.data.clone().expect("update_required carries data");
        assert_eq!(data["runtimeVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(data["offered"], json!(machine));
        let wrong = negotiate(&json!({"protocol": "terminalx-workspace-rpc/2", "want": ["machine/1"]}), &machine).unwrap_err();
        assert_eq!(wrong.data.unwrap()["runtimeVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(failure("1", &refused)["error"]["data"]["runtimeVersion"], env!("CARGO_PKG_VERSION"), "the data goes out with the error");
        for code in ["update_confirm", "update_busy", "update_unavailable"] {
            assert_eq!(leak_code(code), code);
        }
    }

    /// PRO-408: `machine/8` is offered by a machine only; reading usage and
    /// a continuation is a participant's, reading check logs the manager's.
    #[test]
    fn machine_8_is_a_machines_session_parity_only() {
        let (workspace, machine) = (served(false), served(true));
        assert!(machine.contains(&"machine/8"));
        assert!(!workspace.contains(&"machine/8"));
        for (name, authority) in [("session.usage", Participate), ("session.prepareContinuation", Participate), ("session.checkFailures", Manage)] {
            let method = find_method(name).unwrap();
            assert_eq!((method.capability, method.authority, method.idempotent), ("machine/8", authority, false), "{name}");
            assert!(namespace_prefixes("machine/8").contains(&name), "{name}");
        }
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "machine/6"]}), &machine).unwrap();
        assert_eq!(older, vec!["machine/1", "machine/6"], "an older desktop is not handed machine/8");
    }

    /// A machine's automations are its manager's, to read too, and no cloud
    /// workspace offers them.
    #[test]
    fn automations_are_offered_by_a_machine_only_and_every_call_is_the_managers() {
        let (workspace, machine) = (served(false), served(true));
        assert!(machine.contains(&AUTOMATIONS) && !workspace.contains(&AUTOMATIONS));
        let methods: Vec<_> = METHODS.iter().filter(|method| method.capability == AUTOMATIONS).collect();
        assert_eq!(methods.len(), 9);
        for method in methods {
            assert_eq!(method.authority, Manage, "{}", method.name);
            assert_eq!(method.idempotent, super::super::automations_rpc::is_configuration_method(method.name), "{}", method.name);
            assert!(namespace_prefixes(AUTOMATIONS).contains(&method.name), "{}", method.name);
        }
        assert_eq!(leak_code("not_ready"), "not_ready");
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "automation-reviews/1"]}), &machine).unwrap();
        assert_eq!(older, vec!["automation-reviews/1", "machine/1"], "an older desktop is not handed automations/1");
    }

    /// PRO-487: `machine/9` is offered by a machine only, and choosing where
    /// it listens is the manager's.
    #[test]
    fn machine_9_is_a_machines_listen_choice_for_its_manager() {
        let (workspace, machine) = (served(false), served(true));
        assert!(machine.contains(&"machine/9") && !workspace.contains(&"machine/9"));
        let method = find_method("machine.setListen").unwrap();
        assert_eq!((method.capability, method.authority, method.idempotent), ("machine/9", Manage, false));
        assert!(namespace_prefixes("machine/9").contains(&"machine.setListen"));
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "machine/8"]}), &machine).unwrap();
        assert_eq!(older, vec!["machine/1", "machine/8"], "an older desktop is not handed machine/9");
    }

    /// #2149: whether a server updates itself is its manager's to say, and an
    /// older desktop is not handed the switch.
    #[test]
    fn machine_10_is_a_servers_own_updates_for_its_manager() {
        let (workspace, machine) = (served(false), served(true));
        assert!(machine.contains(&"machine/10") && !workspace.contains(&"machine/10"));
        let method = find_method("machine.setKeepUpToDate").unwrap();
        assert_eq!((method.capability, method.authority, method.idempotent), ("machine/10", Manage, false));
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "machine/9"]}), &machine).unwrap();
        assert_eq!(older, vec!["machine/1", "machine/9"]);
    }

    /// Pairing a phone from another computer is a machine's to offer, its
    /// manager's to do, and never answered from the replay cache.
    #[cfg(unix)]
    #[test]
    fn machine_11_pairs_a_phone_for_the_manager_only() {
        let (workspace, machine) = (served(false), served(true));
        assert!(machine.contains(&"machine/11") && !workspace.contains(&"machine/11"));
        for name in super::super::machine::PHONE_PAIRING {
            let method = find_method(name).unwrap();
            assert_eq!((method.capability, method.authority, method.idempotent), ("machine/11", Manage, false), "{name}");
        }
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "machine/10"]}), &machine).unwrap();
        assert_eq!(older, vec!["machine/1", "machine/10"], "an older desktop is not handed machine/11");
    }

    /// PRO-351: `machine/6` is offered by a machine only, and every one of
    /// its methods is the manager's.
    #[test]
    fn machine_6_adds_a_machines_projects_for_the_manager_only() {
        let (workspace, machine) = (served(false), served(true));
        assert!(machine.contains(&"machine/6") && machine.contains(&"machine/4"));
        assert!(!workspace.contains(&"machine/6"));
        assert!(machine.contains(&"machine/5"), "machine/5 (PRO-357) is served beside it");
        for name in ["machine.browse", "machine.addProject", "machine.removeProject", "machine.cloneProject", "machine.cloneStatus", "machine.cloneCancel"] {
            let method = find_method(name).unwrap();
            assert_eq!((method.capability, method.authority, method.idempotent), ("machine/6", Manage, false), "{name}");
        }
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["machine/1", "machine/4"]}), &machine).unwrap();
        assert_eq!(older, vec!["machine/1", "machine/4"], "an older desktop is not handed machine/6");
        assert_eq!(leak_code("invalid_project"), "invalid_project");
    }

    #[test]
    fn idempotency_replays_results_and_errors_until_they_expire() {
        let mut cache = IdempotencyCache::default();
        let start = Instant::now();
        cache.put("device-a", "request-0001", &Ok(json!({"ptyId": "p1"})), start);
        cache.put("device-a", "request-0002", &Err(RpcError::new("conflict", "etag")), start);
        assert_eq!(cache.get("device-a", "request-0001", start).unwrap().unwrap(), json!({"ptyId": "p1"}));
        assert_eq!(cache.get("device-a", "request-0002", start).unwrap().unwrap_err().code, "conflict");
        assert!(cache.get("device-b", "request-0001", start).is_none(), "scoped per attachment");
        assert!(cache.get("device-a", "request-0001", start + IDEMPOTENCY_TTL).is_none());
    }

    #[test]
    fn close_codes_map_to_recovery_and_a_socket_failure_never_replaces_the_runtime() {
        assert_eq!(close_action(4100), CloseAction::RecheckReadiness);
        assert_eq!(close_action(4101), CloseAction::Reattach);
        assert_eq!(close_action(4102), CloseAction::RefreshTicket);
        assert_eq!(close_action(4103), CloseAction::UpdateRequired);
        assert_eq!(close_action(4104), CloseAction::Reconnect);
        assert_eq!(close_action(1006), CloseAction::Reconnect);
        assert_eq!(close_action(4401), CloseAction::CredentialRejected);
    }

    #[test]
    fn close_reasons_keep_relay_codes_and_drop_anything_else() {
        assert_eq!(close_reason("relay_unknown_control_message").as_deref(), Some("relay_unknown_control_message"));
        assert_eq!(close_reason("relay_control_not_active").as_deref(), Some("relay_control_not_active"));
        assert_eq!(close_reason("stale_generation").as_deref(), Some("stale_generation"));
        let long = format!("relay_{}", "a".repeat(59));
        for unsafe_reason in ["", "Relay closed", "relay host abcDEF0123456789", "token=secret", "relay-x", "_relay", "relay_", "relay__x", "relay_ü", &long, "abcdef0123456789", "user_1234", "draining"] {
            assert_eq!(close_reason(unsafe_reason), None, "{unsafe_reason:?}");
        }
    }

    #[test]
    fn repeated_refusals_back_off_from_30s_to_30min() {
        assert!(refused_backoff(1, 1.0) <= BACKOFF_CEILING, "one refusal retries as a drop does");
        assert_eq!(refused_backoff(2, 0.0), Duration::from_secs(30));
        assert_eq!(refused_backoff(3, 0.0), Duration::from_secs(60));
        assert_eq!(refused_backoff(7, 0.0), Duration::from_secs(16 * 60));
        assert_eq!(refused_backoff(8, 0.0), REFUSED_BACKOFF_CEILING);
        assert_eq!(refused_backoff(u32::MAX, 0.0), REFUSED_BACKOFF_CEILING);
        assert_eq!(refused_backoff(8, 1.0), REFUSED_BACKOFF_CEILING + REFUSED_BACKOFF_CEILING / 10);
    }

    #[test]
    fn backoff_is_jittered_between_250ms_and_10s() {
        assert_eq!(backoff(0, 0.0), BACKOFF_FLOOR);
        assert_eq!(backoff(0, 1.0), Duration::from_millis(250));
        assert_eq!(backoff(3, 1.0), Duration::from_secs(2));
        assert_eq!(backoff(30, 1.0), BACKOFF_CEILING);
        assert_eq!(backoff(30, 0.0), BACKOFF_CEILING / 2);
    }

    #[test]
    fn activation_levels_are_ordered() {
        assert!(Activation::CacheOnly < Activation::Sync);
        assert!(Activation::Sync < Activation::Connect);
        assert!(Activation::Connect < Activation::Wake);
    }

    /// PRO-626: read-only `fs/1` and `git/1` methods are `participate` so a
    /// phone attachment may inspect files and diffs, while every filesystem
    /// write and git write/network operation stays `manage`.
    #[test]
    fn phone_read_only_fs_and_git_methods_stay_separated_from_writes() {
        for name in [
            "fs.list",
            "fs.read",
            "fs.stat",
            "fs.search",
            "fs.cancel",
            "git.repositories",
            "git.status",
            "git.workingChanges",
            "git.diff",
            "git.fileContents",
            "git.mediaContent",
            "git.reviewRange",
            "git.changesBetween",
            "git.log",
            "git.branches",
            "git.branchBase",
            "git.branchDiffSize",
        ] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!(method.authority, Participate, "{name} should be readable by participate attachments");
            assert!(matches!(method.capability, "fs/1" | "git/1"), "{name}");
        }
        for name in [
            "fs.write",
            "fs.writePart",
            "fs.delete",
            "fs.rename",
            "fs.mkdir",
            "git.stage",
            "git.unstage",
            "git.commit",
            "git.commitForPush",
            "git.push",
            "git.pushHead",
            "git.fetch",
            "git.pull",
            "git.checkout",
        ] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!(method.authority, Manage, "{name} must require manage authority");
            assert!(!MANAGER_START.contains(&name), "{name} must not bypass manage authority");
        }
    }

    /// PRO-632: phone cloud parity methods (`session/4`, `pty/1–2`, `agent-pty/1`,
    /// `composer/3–4`) are negotiated explicitly while PTY creation/kill stay `manage`.
    #[test]
    fn phone_session_controls_pty_and_attachment_methods_are_classified_and_negotiated() {
        let workspace = served(false);
        let machine = served(true);
        for cap in ["session/4", "pty/1", "pty/2", AGENT_PTY, "composer/3", "composer/4"] {
            assert!(workspace.contains(&cap), "workspace must offer {cap}");
            assert!(machine.contains(&cap), "machine must offer {cap}");
        }
        for name in ["session.setModel", "session.setEffort", "session.setMode"] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!((method.capability, method.authority, method.idempotent, method.machine), ("session/4", Participate, true, Served), "{name}");
        }
        for name in ["pty.list", "pty.attach", "pty.detach", "pty.write", "pty.resize", "pty.control"] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!((method.capability, method.authority), ("pty/1", Participate), "{name}");
        }
        for name in ["pty.create", "pty.kill"] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!(method.authority, Manage, "{name} must stay manage");
        }
        let attach = find_method("session.attach").unwrap();
        assert_eq!((attach.capability, attach.authority, attach.idempotent), ("composer/3", Participate, true));

        // Older phone client not requesting session/4 does not receive it.
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1", "session/2", "session/3"]}), &workspace).unwrap();
        assert!(!older.iter().any(|cap| cap == "session/4"));
        let current = negotiate(
            &json!({"protocol": PROTOCOL, "want": ["session/1", "session/4", "pty/1", "pty/2", AGENT_PTY, "composer/3", "composer/4"]}),
            &workspace,
        )
        .unwrap();
        for cap in ["session/4", "pty/1", "pty/2", AGENT_PTY, "composer/3", "composer/4"] {
            assert!(current.iter().any(|granted| granted == cap), "expected {cap} in {current:?}");
        }
    }

    #[test]
    fn swarm_1_methods_are_classified_idempotent_and_negotiated() {
        let workspace = served(false);
        let machine = served(true);
        assert!(workspace.contains(&SWARM));
        assert!(machine.contains(&SWARM));
        assert_eq!(SWARM_EVENT, "swarm.event");

        for (name, authority, idempotent) in [
            ("swarm.list", Participate, false),
            ("swarm.getSnapshot", Participate, false),
            ("swarm.create", Manage, true),
            ("swarm.postMessage", Participate, true),
            ("swarm.addWorker", Manage, true),
            ("swarm.killWorker", Manage, true),
            ("swarm.getSticky", Participate, false),
            ("swarm.setSticky", Manage, true),
        ] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!(
                (method.capability, method.authority, method.idempotent, method.machine),
                (SWARM, authority, idempotent, Served),
                "{name}"
            );
            assert!(namespace_prefixes(SWARM).iter().any(|prefix| name.starts_with(prefix)));
        }

        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1"]}), &workspace).unwrap();
        assert!(!older.iter().any(|cap| cap == SWARM));
        let granted = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1", SWARM]}), &workspace).unwrap();
        assert_eq!(granted, vec!["session/1", SWARM]);
    }

    #[test]
    fn phase1a_cloud_parity_capabilities_and_methods_are_classified_and_negotiated() {
        let workspace = served(false);
        let machine = served(true);
        for cap in ["session/5", FOLLOW_UPS_2, SESSION_USAGE] {
            assert!(workspace.contains(&cap), "workspace must offer {cap}");
            assert!(machine.contains(&cap), "machine must offer {cap}");
        }
        for name in ["session.resendMessage", "session.setFastMode", "session.dismissFastModeNotice"] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!((method.capability, method.authority, method.idempotent, method.machine), ("session/5", Participate, true, Served), "{name}");
            assert!(namespace_prefixes("session/5").iter().any(|prefix| name.starts_with(prefix)));
        }
        assert!(namespace_prefixes(SESSION_USAGE).contains(&"session.usage"));
        assert!(namespace_prefixes(FOLLOW_UPS_2).contains(&FOLLOW_UP_METHOD));
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1", "session/4", FOLLOW_UPS]}), &workspace).unwrap();
        assert!(!older.iter().any(|cap| cap == "session/5" || cap == FOLLOW_UPS_2 || cap == SESSION_USAGE));
    }

    #[test]
    fn phase1b_cloud_parity_capabilities_and_methods_are_classified_and_negotiated() {
        let workspace = served(false);
        let machine = served(true);
        for cap in ["session/6", AI_ASSIST, MCP_STATUS] {
            assert!(workspace.contains(&cap), "workspace must offer {cap}");
            assert!(machine.contains(&cap), "machine must offer {cap}");
        }
        for (name, cap) in [
            ("session.answerTerminalPrompt", "session/6"),
            ("session.setUnread", "session/6"),
            ("session.askSideQuestion", AI_ASSIST),
            ("session.cancelSideQuestion", AI_ASSIST),
            ("session.aiEdit", AI_ASSIST),
            ("session.aiEditDraft", AI_ASSIST),
            ("session.aiEditCancel", AI_ASSIST),
            ("session.mcpStatus", MCP_STATUS),
        ] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!((method.capability, method.authority, method.idempotent, method.machine), (cap, Participate, false, Served), "{name}");
            assert!(namespace_prefixes(cap).iter().any(|prefix| name.starts_with(prefix)));
        }
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1", "session/5"]}), &workspace).unwrap();
        assert!(!older.iter().any(|cap| cap == "session/6" || cap == AI_ASSIST || cap == MCP_STATUS));
    }

    #[test]
    fn session_7_issue_linking_methods_are_classified_and_negotiated() {
        let workspace = served(false);
        let machine = served(true);
        assert!(workspace.contains(&"session/7"));
        assert!(machine.contains(&"session/7"));
        for name in ["session.linkIssue", "session.unlinkIssue"] {
            let method = find_method(name).unwrap_or_else(|| panic!("missing method {name}"));
            assert_eq!((method.capability, method.authority, method.idempotent, method.machine), ("session/7", Participate, true, Served), "{name}");
            assert!(namespace_prefixes("session/7").iter().any(|prefix| name.starts_with(prefix)));
        }
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1", "session/6"]}), &workspace).unwrap();
        assert!(!older.iter().any(|cap| cap == "session/7"));
    }

    #[test]
    fn composer_6_pre_start_attachments_is_offered_and_negotiated() {
        let workspace = served(false);
        let machine = served(true);
        assert!(workspace.contains(&"composer/6"));
        assert!(machine.contains(&"composer/6"));
        let older = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1", "composer/3", "composer/4", "composer/5"]}), &workspace).unwrap();
        assert!(!older.iter().any(|cap| cap == "composer/6"));
        let current = negotiate(&json!({"protocol": PROTOCOL, "want": ["session/1", "composer/3", "composer/4", "composer/6"]}), &machine).unwrap();
        assert!(current.iter().any(|cap| cap == "composer/6"));
    }
}
