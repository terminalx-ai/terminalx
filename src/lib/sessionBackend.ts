import type { AgentProcessState, AgentTabInfo, HeldFollowUpInfo, WorkspaceConnectionState, WorkspaceRpcClient, WorkspaceYou } from "@terminalx/portable/workspace";
import { primeSharedPrompts, withNewChatPrompts } from "@/lib/sharedSetups";
import { cloudComposerPeople, type ComposerPeople } from "@/lib/mentionSends";
import { agent, attachments, errorMessage, experimental, type FileInput, type ImageInput, type ResetBoundary, type ResetChatPreview, type SendOutcome } from "@/lib/api";
import type { ContinuationContext } from "@terminalx/portable/continuation";
import type { FileRef } from "@/types/events";
import type { WorkspaceStatus } from "@/lib/cloudPendingMessages";
import { showError } from "@/lib/errorToasts";
import { applyEvent, getTabLog, loadTab, markOptimisticTabLoaded, reloadTabHistory, setTabStatus, showFirstMessage } from "@/lib/agentEvents";
import { withoutAuthorBrief } from "@terminalx/portable/transcript";
import { SESSION_STARTING_REASON, isOptimisticSessionId } from "@/lib/optimisticSession";
import { forkTurn, patchTab, refreshSessions, selectCloudSession } from "@/lib/sessions";
import {
  followCloudAgentTab,
  configureCloudAgentTab,
  decideCloudAgent,
  discardPendingConfig,
  dismissCloudAgentCommand,
  hasExpiredDecision,
  isDeciding,
  isDevScope,
  markCloudAgentRead,
  markCloudAgentUnread,
  readCloudAgentTab,
  refreshFromCheckpoint,
  cancelCloudAgentCommand,
  sendAgain,
  sendToCloudAgent,
  setCloudAgentFastMode,
  dismissCloudAgentFastModeNotice,
  setCloudTabHistoryError,
  setViewing,
  steerCloudAgent,
  stopCloudAgent,
  applyLiveTab,
  changesFollowUpsV2,
  changeCloudFollowUp,
  changesFollowUps,
} from "@/lib/cloudAgents";
import type { CloudAgentScope, OutboxEntry } from "@/lib/cloudAgentApi";
import { APPROVE_BLOCKED_REASON, canApprove, mayConfigure, roleBlockReason } from "@/lib/cloudCollab";
import { CLOUD_FILES_NEED_RUNNING, MACHINE_FILES_OLD_RUNTIME, CLOUD_IMAGES_NEED_RUNNING, CloudImageError, cloudComposerCommands, cloudComposerFiles, cloudComposerPrs, cloudFilesBlocked, cloudImagesBlocked, type ComposerCommands, type ComposerFiles, type ComposerPrs } from "@/lib/cloudComposer";
import { isPtyFirst } from "@/lib/tabViews";
import { selectSessionTab, type TerminalInstance } from "@/lib/terminal";
import type { AgentEvent } from "@/types/events";
import type { TabEntry, TabStatus } from "@/types/session";
import type { MachineRunsAs } from "@/types/machines";
import { localTurnCheckpoints, type TurnCheckpointApi } from "@/lib/turnCheckpoints";
import type { HeldQueueChange } from "@/lib/heldQueue";

/**
 * What one session can do, wherever it runs (PRO-23 CS-10). SessionView,
 * TabView and the tab strip call a backend instead of `agent.*`, and gate
 * what they show on its capability flags:
 *
 * - `localSessionBackend` is today's Tauri calls, unchanged.
 * - `cloudSessionBackend` is a session in a cloud workspace: its agent tabs
 *   through the cloud agents store (the API mailbox, live RPC when the
 *   runtime is online), its terminals, and the workspace's Git and files.
 */
export interface SessionBackendCaps {
  /** Its tabs and paths are on this computer: terminal view, browser tabs, continuation and worktree rename. */
  local: boolean;
  /** Send, steer, stop, answer, configure, add tabs and open terminals. False for a view-only attachment. */
  write: boolean;
  /** A separate "steer into the running turn" command. */
  steer: boolean;
  /** Images go with a prompt. */
  images: boolean;
  /**
   * Files other than images go with a prompt: a local tab (PRO-290), a
   * machine that serves `composer/4` (PRO-407), and a cloud workspace whose
   * connected runtime serves it (#1329; while it is not connected, as for
   * images, none attach). While a machine is away it is true: the send is
   * held until it is back, and a machine from before `composer/4` then says
   * it needs an update.
   */
  files: boolean;
  /** The local recovery flows (retry safely, resume after a stop). */
  recovery: boolean;
  /**
   * `interrupt` reaches the agent: Escape in the chat does something. False
   * on a cloud tab while its runtime is not connected, or is one from before
   * `session/3`; there only the hard stop is offered.
   */
  interrupt: boolean;
}

/**
 * Why an option a local session has is off for this one (#1289). The control
 * is shown disabled with the reason where a local session has it, instead of
 * being left out. A key that is absent is either offered or does not apply.
 */
export interface SessionUnavailable {
  /** Turn menu: Fork to a new tab or session (PRO-379). */
  fork?: string;
  /** Turn menu: Reset chat to here. */
  reset?: string;
  /** Turn footer: a second opinion from another agent. */
  secondOpinion?: string;
  /** A failed turn: Retry in a new tab. */
  retryInNewChat?: string;
  /** Composer, Agent menu: hand the conversation off to another agent in a new tab (#1327). */
  agentHandoff?: string;
  /** Header: the project's saved actions and previews (PRO-363). */
  runMenu?: string;
  /** Held follow-ups: reordering them (#1328). */
  moveHeld?: string;
  /** Held follow-ups: pausing the queue (#1328). */
  pauseHeld?: string;
}

/**
 * What a session that runs on a workspace runtime or a paired machine cannot
 * do, and why. Fork and Reset are its runtime's (#1326): see `TURNS_*`; a
 * second opinion, Retry in a new tab and the agent handoff too (#1327): see `HANDOFF_*`.
 */
export const REMOTE_UNAVAILABLE: Readonly<SessionUnavailable> = Object.freeze({
  runMenu: "Saved actions and previews run on this computer. A cloud VM's ports and previews are in its menu.",
  moveHeld: "Held messages here go in the order they were sent. Send one now to put it first.",
  pauseHeld: "This session's runtime sends held messages one after each turn and cannot pause them. Delete one to keep it from going.",
});

/** Why Fork and Reset are off on a remote session that could offer them (#1326). */
export const TURNS_OFFLINE: Readonly<Pick<SessionUnavailable, "fork" | "reset">> = Object.freeze({
  fork: "Fork needs this session's runtime connected. It is offered once the workspace or machine is back.",
  reset: "Reset needs this session's runtime connected. It is offered once the workspace or machine is back.",
});
export const TURNS_OLD_RUNTIME: Readonly<Pick<SessionUnavailable, "fork" | "reset">> = Object.freeze({
  fork: "Fork needs a newer runtime. It is offered here once this session's runtime is updated.",
  reset: "Reset needs a newer runtime. It is offered here once this session's runtime is updated.",
});
export const TURNS_NEED_ADMIN: Readonly<Pick<SessionUnavailable, "fork" | "reset">> = Object.freeze({
  fork: "Forking a conversation changes the workspace's sessions, which needs a workspace admin.",
  reset: "Resetting a chat changes the workspace's files and conversation, which needs a workspace admin.",
});

type HandoffOff = Pick<SessionUnavailable, "secondOpinion" | "retryInNewChat" | "agentHandoff">;

/** Why a second opinion, Retry in a new tab and the agent handoff are off on a remote session that could offer them (#1327). */
export const HANDOFF_OFFLINE: Readonly<HandoffOff> = Object.freeze({
  secondOpinion: "A second opinion needs this session's runtime connected. It is offered once the workspace or machine is back.",
  retryInNewChat: "Retry in a new tab needs this session's runtime connected. Retry sends the prompt again in this tab.",
  agentHandoff: "Handing off to another agent needs this session's runtime connected. It is offered once the workspace or machine is back.",
});
export const HANDOFF_OLD_RUNTIME: Readonly<HandoffOff> = Object.freeze({
  secondOpinion: "A second opinion needs a newer runtime. It is offered here once this session's runtime is updated.",
  retryInNewChat: "Retry in a new tab needs a newer runtime. Retry sends the prompt again in this tab.",
  agentHandoff: "Handing off to another agent needs a newer runtime. It is offered here once this session's runtime is updated.",
});
export const HANDOFF_NEED_ADMIN: Readonly<HandoffOff> = Object.freeze({
  secondOpinion: "A second opinion opens a new tab in this session, which needs a workspace admin.",
  retryInNewChat: "Retry in a new tab needs a workspace admin. Retry sends the prompt again in this tab.",
  agentHandoff: "Handing off opens a new tab in this session, which needs a workspace admin.",
});

/**
 * `REMOTE_UNAVAILABLE` with why Fork and Reset, and the handoffs, are off:
 * one object per pair of reasons, so a rebuilt backend keeps the same one.
 */
const remoteOff = new Map<string, Readonly<SessionUnavailable>>();
const TURNS_REASONS = [TURNS_OFFLINE, TURNS_OLD_RUNTIME, TURNS_NEED_ADMIN];
const HANDOFF_REASONS = [HANDOFF_OFFLINE, HANDOFF_OLD_RUNTIME, HANDOFF_NEED_ADMIN];
function remoteUnavailable(turns: object | null, handoff: object | null, heldV2 = false): Readonly<SessionUnavailable> {
  if (!turns && !handoff && !heldV2) return REMOTE_UNAVAILABLE;
  const key = `${turns ? TURNS_REASONS.indexOf(turns) : -1}:${handoff ? HANDOFF_REASONS.indexOf(handoff) : -1}:${heldV2 ? 1 : 0}`;
  let off = remoteOff.get(key);
  if (!off) {
    const merged: SessionUnavailable = { ...REMOTE_UNAVAILABLE, ...turns, ...handoff };
    if (heldV2) {
      delete merged.moveHeld;
      delete merged.pauseHeld;
    }
    remoteOff.set(key, off = Object.freeze(merged));
  }
  return off;
}

/**
 * A second opinion, Retry in a new tab and the composer's agent handoff
 * (#1327) on a remote session: another agent's tab in it, opened with its
 * first prompt by the runtime in one call (`handoff/1`). A local session
 * takes them through `ContinuationDialog` on this computer.
 */
export interface HandoffActions {
  /**
   * Add a tab running `agent` with these settings, sent `prompt` as its first
   * message, and show it. `startError`: the tab was opened and its prompt
   * could not be sent; its chat says why, and it is never opened twice.
   * `requestId`: one id for every try of one handoff, so a try after an
   * unknown outcome gets the tab the first try made instead of a second.
   */
  open(params: { agent: string; model?: string; effort?: string | null; mode?: string; prompt: string; requestId?: string }): Promise<{ tabId: string; startError: string | null }>;
  /** What `tabId`'s conversation hands on, read on the runtime with its own transcript path. */
  context(tabId: string): Promise<ContinuationContext>;
}

/** A fork made (PRO-236, PRO-379): the session it is in, by its selection key, and its tab. */
export interface ForkedTab {
  key: string;
  tabId: string;
  /** Said beside the fork when its files are not the turn's. */
  note: string | null;
  /** The 1-based turn number forked from, when available. */
  turn?: number | null;
}

/**
 * Reset, Fork and the per-turn checkpoints a tab's turn cards review
 * (PRO-379, #1326), wherever the session runs: this computer's runtime for a
 * local session, the session's own runtime (`checkpoints/1`) for a cloud
 * workspace's or a machine's.
 */
export interface TurnActions {
  checkpoints: TurnCheckpointApi;
  /** Dry-run preview of resetting/undoing the chat to `endSeq`. */
  previewReset?: (tabId: string, endSeq: number, boundary?: ResetBoundary) => Promise<ResetChatPreview>;
  /**
   * Reset the chat to `endSeq` (before or after the turn per `boundary`), or with null undo the
   * last reset. Refused with `OVERLAP …` and a token when files would be
   * overwritten; sent again with that token as `confirm`, it goes ahead.
   * Resolves to a warning about what went wrong after the reset, or null.
   */
  reset(tabId: string, endSeq: number | null, resetFiles: boolean, confirm: string | null, boundary?: ResetBoundary): Promise<string | null>;
  /** Fork the conversation as it stood at the end of the turn `endSeq`; the caller shows the fork. */
  fork(tabId: string, endSeq: number, into: "tab" | "session"): Promise<ForkedTab>;
}

/**
 * What a cloud workspace session leaves on this computer (#1325, as
 * MACHINES.md decision 7 does for a machine): browser tabs and orchestration
 * runs act on the computer a person sits at, and a runtime answers
 * `browser.*` with `unsupported`. A workspace's port opens in this computer's
 * browser from Ports and previews.
 */
export const REMOTE_LOCAL_ONLY = "Browser tabs and runs stay on this computer. A workspace's port opens in this computer's browser from Ports and previews.";

/** Why a message cannot be sent again from its place in the chat. */
export const RESEND_ATTACHMENTS = "This message had attachments, which are not kept to send again. Attach them again in the composer and send it from there.";
export const RESEND_MISSING = "That message is not in this tab's conversation any more.";

/** Whether a tab's terminal view is offered, and why not when it is not. */
export interface TerminalViewOffer {
  available: boolean;
  /** Shown on the switch instead of offering it. Null while it is offered. */
  reason: string | null;
}

/** An agent that has no terminal to show (it is driven headless on the VM). */
export const TERMINAL_VIEW_NO_TERMINAL = "This agent does not run in a terminal, so it has no terminal view.";
/** A runtime from before `agent-pty/1`. */
export const TERMINAL_VIEW_OLD_RUNTIME = "Terminal view needs a newer workspace runtime. It appears here once this workspace's runtime is updated.";

/**
 * What the terminal view of a cloud agent tab attaches to (PRO-86): the
 * terminal the tab's own CLI runs in on the VM, through the runtime
 * (`agent-pty/1`). Looking at it never wakes or starts anything.
 */
export interface AgentTerminalTarget {
  /** `cloud:<orgId>:<workspaceId>`: where the terminal's view and stream are kept. */
  workspaceKey: string;
  /** The live connection, while the runtime serves `agent-pty/1`; null while not connected. */
  client: WorkspaceRpcClient | null;
  /** Stopped as far as this client knows. */
  asleep: boolean;
  /** Stopped, and on its way back: the header says so too. */
  comingUp: boolean;
  /** Makes the terminal's xterm, styled like every other terminal. */
  base: () => TerminalInstance;
  /** Whether the tab's CLI runs, as the runtime last said. */
  process(tabId: string): AgentProcessState | null;
  /** Typing on a stopped workspace: wake it, once, exactly as sending a message does. */
  wake(): void;
}

export type HandoffOffReason = "offline" | "old-runtime" | "need-admin";

/** Maximum text payload accepted by the cloud mailbox API (48 KB). */
export const CLOUD_MAILBOX_TEXT_LIMIT = 48 * 1024;
/** Safe upper bound for a single live `session.send` RPC carrying handoff history. */
export const CLOUD_LIVE_HANDOFF_TEXT_LIMIT = 256 * 1024;

const HANDOFF_TRIM_NOTICE = "\n\n[Earlier conversation trimmed to fit message limit; full transcript is saved on the workspace.]\n\n";
const utf8Encoder = new TextEncoder();

function isHandoffText(text: string): boolean {
  return text.includes("<continuation_context") || text.includes("[Handoff from");
}

/**
 * Trim a history-carrying prompt to fit within `maxBytes` UTF-8 bytes while preserving
 * the opening transcript reference and the trailing user message.
 */
export function boundHandoffText(text: string, maxBytes: number): string {
  if (utf8Encoder.encode(text).length <= maxBytes) return text;
  const noticeBytes = utf8Encoder.encode(HANDOFF_TRIM_NOTICE).length;
  const budget = Math.max(0, maxBytes - noticeBytes);
  const headBudget = Math.floor(budget * 0.25);
  const tailBudget = budget - headBudget;
  const slicePrefix = (src: string, bytes: number) => {
    let end = Math.min(src.length, bytes);
    while (end > 0 && utf8Encoder.encode(src.slice(0, end)).length > bytes) end = Math.floor(end * 0.9);
    return src.slice(0, end);
  };
  const sliceSuffix = (src: string, bytes: number) => {
    let start = Math.max(0, src.length - bytes);
    while (start < src.length && utf8Encoder.encode(src.slice(start)).length > bytes) {
      start += Math.max(1, Math.floor((src.length - start) * 0.1));
    }
    return src.slice(start);
  };
  return `${slicePrefix(text, headBudget)}${HANDOFF_TRIM_NOTICE}${sliceSuffix(text, tailBudget)}`;
}

export interface SendResult {
  events: AgentEvent[];
  queued: boolean;
}

export interface SessionBackend {
  kind: "local" | "cloud";
  /** The selection key: a local `SessionEntry.id`, or `cloud:<orgId>:<workspaceId>:<sessionId>`. */
  key: string;
  /** Changes whenever what a tab should attach to changes (a cloud connection's runtime generation). */
  generation: string;
  caps: SessionBackendCaps;
  /** Why writes are off, shown wherever they would be. Null while they are allowed. */
  readOnlyReason: string | null;
  /**
   * Why a send waits (a machine that is away, 21.09): the composer keeps what
   * is typed and sends nothing until it is null. Absent where sends never wait.
   */
  sendHeldReason?: string | null;
  /** The project's name where `projectPath` is a key and not a folder (a session on a paired machine). */
  projectName?: string;
  /** The session id the agent event logs are keyed by (the runtime's own id for a cloud session). */
  logSessionId: string;
  /** Cloud only: the remote workspace checkout path for relative paths and file links. */
  checkoutPath?: string | null;
  /** Start showing a tab: load its log (local), or its checkpoint and live stream (cloud). Returns the cleanup. */
  openTab(tabId: string, onError: (error: unknown) => void): (() => void) | void;
  /** Read a tab's conversation without showing the tab, for one that goes on from it. Returns the cleanup. */
  readTab?(tabId: string): (() => void) | void;
  /** Cloud only: the last history/checkpoint load error for a tab that has not loaded yet, or null. */
  historyError?(tabId: string): string | null;
  /** Cloud only: retry loading a tab's checkpoint and/or live stream after a load failure. */
  retryLoad?(tabId: string): Promise<void> | void;
  /**
   * `wake: false` (cloud only; the CLI, against a server that takes it): the
   * message starts nothing. A workspace that is not running refuses it and
   * nothing is kept, so the caller can ask the person and send again.
   */
  /** `fromAgent`: an agent sends it (`terminalx send`), so it is no person's answer to an Autopilot run (#725). */
  /** `pressedAt`: when Send was pressed, which a local runtime notes with its own timings of the send (#727). */
  /**
   * `files` (local only, PRO-290): attached files other than images. They are
   * stored in the session's attachments folder first and the message carries
   * their references; a failed store sends nothing. A cloud session refuses them.
   */
  send(tabId: string, text: string, images: ImageInput[], options?: { wake?: boolean; pressedAt?: number; files?: FileInput[]; fromAgent?: boolean; handoff?: boolean }): Promise<SendResult>;
  steer(tabId: string, text: string): Promise<void>;
  /**
   * Persist and control messages held until the turn ends. A cloud or
   * machine tab's runtime holds them itself (#1328): a held message is
   * queued by a send, and edited, deleted or sent now by a command to it;
   * `unavailable` says what it cannot do (reorder, pause). Absent where the
   * runtime cannot take that command.
   */
  changeHeldQueue?(tabId: string, change: import("@/lib/heldQueue").HeldQueueChange): Promise<SendResult>;
  /** Local only (PRO-290): store files in the session's attachments folder, for a follow-up that is held rather than sent. */
  storeFiles?(files: FileInput[]): Promise<FileRef[]>;
  /**
   * Interrupt so the CLI sends input it already holds. On a cloud or machine
   * tab (#1328) it is Escape for the running turn, which needs a runtime
   * with `session/3` that is connected.
   */
  sendQueuedNow?(tabId: string, seq: number): Promise<void>;
  /** Local only: send the last prompt the agent never received again, as it was sent (#663). */
  resendUnsent?(tabId: string): Promise<SendResult>;
  /**
   * Send the message at `seq` again as a new message: one the agent dropped
   * unanswered (#722), or a failed turn's prompt (Retry). A cloud tab sends
   * its text through the mailbox as any message (#1289); one with
   * attachments is refused, since they are not kept to send again.
   */
  resendMessage?(tabId: string, seq: number): Promise<SendResult>;
  /**
   * Escape, as the agent's own screen takes it (#427): the running turn is
   * interrupted and the agent's process stays. Nothing is queued or dropped
   * by it, and nothing is woken for it; with no turn running it does nothing.
   */
  interrupt(tabId: string): Promise<void>;
  /** The hard stop: the agent's process is ended, and the conversation resumes with the next message. */
  stop(tabId: string): Promise<void>;
  respondPermission(tabId: string, requestId: string, optionId: string, message?: string, secretHandleId?: string): Promise<void>;
  answerQuestions(tabId: string, requestId: string, answers: Record<string, string>): Promise<void>;
  /**
   * Local only (PRO-460): answer a question the agent's CLI drew in its own
   * terminal, typed there as its keys: an option's index, or null for Escape.
   */
  answerTerminalPrompt?(tabId: string, promptId: string, choice: number | null): Promise<void>;
  setModel(tabId: string, model: string): Promise<void>;
  setEffort(tabId: string, effort: string | null): Promise<void>;
  setPermissionMode(tabId: string, mode: string): Promise<void>;
  /** Local Claude PTY (PRO-216): cycle permission modes live via Shift+Tab. */
  cyclePermissionMode?(tabId: string): Promise<void>;
  /** Local Claude PTY (PRO-216): toggle Claude Fast mode live via `/fast`. */
  setFastMode?(tabId: string, enabled: boolean): Promise<void>;
  /** Local Claude PTY (PRO-216): dismiss the CLI's Fast mode credit warning. */
  dismissFastModeNotice?(tabId: string): Promise<void>;
  markRead(tabId: string): Promise<void>;
  /** Mark a tab unread on runtimes that support `session/6` (C6). */
  markUnread?(tabId: string): Promise<void>;
  /** The UI's copy of a tab. A cloud tab's store updates itself, so this is local only. */
  patchTab(tabId: string, patch: Partial<TabEntry>): void;
  setTabStatus(tabId: string, status: TabStatus): void;
  /**
   * Cloud only: what happened to a model, effort or mode chosen here.
   * `pending`: it has not reached the agent yet and rides with the next
   * message (an approver's connection cannot configure a tab live, and
   * nobody's can while offline). `ignored`: it was dropped, because this
   * person may no longer change settings (the receipt's `settingsIgnored`).
   */
  settingsNotice?(tabId: string): "pending" | "ignored" | null;
  /**
   * Cloud only (PRO-78): why the tab's agent has no way to sign in in its
   * workspace, as the runtime last said, and the organization whose Agent
   * logins fix it; on a machine (PRO-347) the machine's name instead, where
   * it is signed in. Null when it can sign in.
   */
  signIn?(tabId: string): { signIn: NonNullable<AgentTabInfo["signIn"]>; organizationId: string; machine?: string } | null;
  /** Cloud only (PRO-200): which login the tab's agent started with, as the runtime last said. Null when it does not say. */
  agentLogin?(tabId: string): NonNullable<AgentTabInfo["login"]> | null;
  /** Options a local session has that this one cannot take, each with why (#1289). Absent on a local session. */
  unavailable?: Readonly<SessionUnavailable>;
  /** Reset, Fork and turn checkpoints (#1326). Absent where the session cannot take them; `unavailable` says why. */
  turns?: TurnActions;
  /**
   * Remote only (#1327): a second opinion, Retry in a new tab and the agent
   * handoff, on the session's runtime. Absent on a local session (it hands
   * off on this computer) and where the runtime cannot take them; `unavailable` says why.
   */
  handoff?: HandoffActions;
  /**
   * Where turn cards read what a turn changed when this person may not
   * review it (a viewer, #1326): `keep`, `undo` and `restore` refuse.
   * Absent where no checkpoint can be read; `turns.checkpoints` otherwise.
   */
  checkpoints?: TurnCheckpointApi;
  /** Why this person may not answer permission requests (a shared workspace's non-approver), or null. */
  approveBlockedReason?: string | null;
  /** Cloud only: why cross-agent handoff is currently unavailable, structured for the switch dialog (A13). */
  handoffOffReason?: HandoffOffReason | null;
  /** Cloud only: human-readable reason corresponding to `handoffOffReason`. */
  handoffOffMessage?: string | null;
  /** The workspace client for model discovery, independent of collaboration capabilities. */
  modelClient?: WorkspaceRpcClient | null;
  /** Paired machine only: who the remote runtime runs as, from `machine.describe`. */
  machineRunsAs?: MachineRunsAs | null;
  /**
   * Cloud only, PRO-30: where the workspace's presence, notes and tab leases
   * live, who this person is there (null when sharing does not apply, as on
   * an older runtime), and the connection while it is live with `collab/1`.
   */
  collab?: { key: string; you: WorkspaceYou | null; client: WorkspaceRpcClient | null };
  /**
   * Whether `tab` can switch between its chat and its terminal view here.
   * Absent on a backend made before PRO-86: then only a local session can.
   */
  terminalView?(tab: Pick<TabEntry, "harness">): TerminalViewOffer;
  /** Cloud only: what a tab's terminal view attaches to. */
  agentTerminal?: AgentTerminalTarget;
  /**
   * Cloud only (#644): move a native Codex tab to Codex's own terminal on the
   * same thread, for good, and start it, as opening its terminal view does on
   * a Mac. Refused mid-turn and to anyone who may not start its terminal.
   */
  toTerminal?(tabId: string, transitionId?: string): Promise<boolean | void>;
  /**
   * Cloud only (PRO-22): the slash commands the composer of `tab` offers,
   * from the runtime, which lists a plain driver only what it will accept
   * from them (PRO-88). Null when nothing can list them (a view-only reader,
   * a runtime from before `composer/1`). A local tab's composer asks its CLI.
   */
  commands?(tab: Pick<TabEntry, "id" | "harness">): ComposerCommands | null;
  /**
   * Cloud only (PRO-22): the session's files for the composer's `@` list,
   * searched by the runtime. Null while it is not connected (a stopped
   * workspace is not woken to list files), for a view-only reader, and on a
   * runtime from before `composer/2`.
   */
  files?(): ComposerFiles | null;
  /**
   * Cloud only (PRO-141): teammates for the composer's `@` list, ahead of
   * the files. Null for a view-only reader and a machine. Who is listed is
   * the organization roster, while the server says mentions are ready.
   */
  people?(): ComposerPeople | null;
  /**
   * Cloud and machine tabs (#1329): the composer's `#` list, from the
   * runtime's own `gh`, a picked pull request attached as a context file.
   * Null while it is not connected, for a view-only reader, and on a runtime
   * from before `composer/5`. A local tab's composer asks this computer.
   */
  prs?(): ComposerPrs | null;
  /** Cloud only: commands on their way for a tab, the runtime's queued follow-ups, and resending an unconfirmed one. */
  outbox?: {
    entries(tabId: string): OutboxEntry[];
    followUps(tabId: string): HeldFollowUpInfo[];
    /** Whether the runtime holds the tab's follow-ups back until the queue is resumed (`follow-ups/2`). */
    followUpsPaused?(tabId: string): boolean;
    /** Where the workspace stands, for the line under a queued message (#1291); null where nothing says (a machine). */
    workspaceStatus: WorkspaceStatus;
    deciding(requestId: string): boolean;
    /** Whether a previous permission decision for `requestId` expired without reaching the workspace (S10). */
    expiredDecision?(requestId: string): boolean;
    sendAgain(entry: OutboxEntry): Promise<void>;
    /** Cancel a command still on its way (#1582: one its workspace cannot take); never wakes anything. */
    remove(entry: OutboxEntry): Promise<void>;
    /** Dismiss a settled failed/expired/cancelled outbox entry locally. */
    dismiss?(entry: OutboxEntry): Promise<void>;
  };
}

const LOCAL_CAPS: SessionBackendCaps = { local: true, write: true, steer: true, images: true, files: true, recovery: true, interrupt: true };
const OFFERED: TerminalViewOffer = { available: true, reason: null };

/** The terminal view switch for `tab` on `backend`: every local tab has one. */
export function terminalViewOf(backend: SessionBackend, tab: Pick<TabEntry, "harness">): TerminalViewOffer {
  return backend.terminalView?.(tab) ?? (backend.caps.local ? OFFERED : { available: false, reason: TERMINAL_VIEW_OLD_RUNTIME });
}

const localBackends = new Map<string, SessionBackend>();

/** A local session: every call goes to the existing Tauri commands, exactly as before. */
export function localSessionBackend(sessionId: string): SessionBackend {
  const known = localBackends.get(sessionId);
  if (known) return known;
  // A session still being created has only this window's id: nothing may reach
  // the backend under it. The composer keeps what is typed (`sendHeldReason`)
  // and it moves to the real tab once the session exists.
  const starting = isOptimisticSessionId(sessionId);
  const whenStarted = <T>(run: () => Promise<T>): Promise<T> => (starting ? Promise.reject(new Error(SESSION_STARTING_REASON)) : run());
  const backend: SessionBackend = {
    kind: "local",
    key: sessionId,
    generation: "local",
    caps: LOCAL_CAPS,
    readOnlyReason: null,
    ...(starting ? { sendHeldReason: SESSION_STARTING_REASON } : {}),
    logSessionId: sessionId,
    openTab: (tabId, onError) => {
      if (starting) {
        markOptimisticTabLoaded(sessionId, tabId);
        return;
      }
      void loadTab(sessionId, tabId).catch(onError);
    },
    readTab: (tabId) => void loadTab(sessionId, tabId).catch(() => undefined),
    send: (tabId, text, images, options) => whenStarted(async () => {
      if (!options?.files?.length) return agent.send(sessionId, tabId, text, images, false, options?.pressedAt);
      const stored = await storeOnce(sessionId, options.files);
      return agent.send(sessionId, tabId, text, images, false, options.pressedAt, stored);
    }),
    steer: (tabId, text) => whenStarted(() => agent.send(sessionId, tabId, text, []).then(() => undefined)),
    changeHeldQueue: (tabId, change) => whenStarted(() => agent.changeHeldQueue(sessionId, tabId, change)),
    storeFiles: (files) => whenStarted(() => storeOnce(sessionId, files)),
    sendQueuedNow: (tabId, seq) => whenStarted(() => agent.sendQueuedNow(sessionId, tabId, seq)),
    resendUnsent: (tabId) => whenStarted(() => agent.resendUnsent(sessionId, tabId)),
    resendMessage: (tabId, seq) => whenStarted(() => agent.resendMessage(sessionId, tabId, seq)),
    interrupt: (tabId) => whenStarted(() => agent.interrupt(sessionId, tabId).then(() => undefined)),
    stop: (tabId) => whenStarted(() => agent.stop(sessionId, tabId)),
    respondPermission: (tabId, requestId, optionId, message, secretHandleId) =>
      whenStarted(() => agent.respondPermission(sessionId, tabId, requestId, optionId, message, secretHandleId)),
    answerQuestions: (tabId, requestId, answers) => whenStarted(() => agent.answerQuestions(sessionId, tabId, requestId, answers)),
    answerTerminalPrompt: (tabId, promptId, choice) => whenStarted(() => agent.answerTerminalPrompt(sessionId, tabId, promptId, choice)),
    setModel: (tabId, model) => whenStarted(() => agent.setModel(sessionId, tabId, model)),
    setEffort: (tabId, effort) => whenStarted(() => agent.setEffort(sessionId, tabId, effort)),
    setPermissionMode: (tabId, mode) => whenStarted(() => agent.setPermissionMode(sessionId, tabId, mode)),
    cyclePermissionMode: (tabId) => whenStarted(() => agent.cyclePermissionMode(sessionId, tabId)),
    setFastMode: (tabId, enabled) => whenStarted(() => agent.setFastMode(sessionId, tabId, enabled)),
    dismissFastModeNotice: (tabId) => whenStarted(() => agent.dismissFastModeNotice(sessionId, tabId)),
    markRead: (tabId) => (starting ? Promise.resolve() : agent.markRead(sessionId, tabId)),
    patchTab: (tabId, patch) => patchTab(sessionId, tabId, patch),
    setTabStatus: (tabId, status) => setTabStatus(sessionId, tabId, status),
    terminalView: () => OFFERED,
    turns: localTurnActions(sessionId),
  };
  if (localBackends.size > 256) localBackends.clear();
  localBackends.set(sessionId, backend);
  return backend;
}

/** Notify Changes & Review panels whenever a reset or undo-reset modifies workspace files. */
function notifyWorkspaceFilesChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("workspace-files-changed"));
}

/** A local session's Reset and Fork: this computer's runtime, then the window's copy of the tab and the session list. */
function localTurnActions(sessionId: string): TurnActions {
  return {
    checkpoints: localTurnCheckpoints,
    previewReset: (tabId, endSeq, boundary) => agent.previewResetChat(sessionId, tabId, endSeq, boundary),
    reset: async (tabId, endSeq, resetFiles, confirm, boundary) => {
      const warning = await agent.resetChat(sessionId, tabId, endSeq, resetFiles, confirm, boundary);
      if (resetFiles || endSeq === null) notifyWorkspaceFilesChanged();
      // Also refresh directly: the window may have missed the owner event.
      const refreshed = await Promise.allSettled([reloadTabHistory(sessionId, tabId), refreshSessions()]);
      if (warning) return warning;
      return refreshed.some((result) => result.status === "rejected") ? "Chat reset. Reopen the tab if its history has not refreshed yet." : null;
    },
    fork: async (tabId, endSeq, into) => {
      const forked = await forkTurn(sessionId, tabId, endSeq, into);
      return { key: forked.session.id, tabId: forked.tabId, note: forked.note ?? null, turn: forked.turn ?? null };
    },
  };
}

/**
 * Files already copied into a session's attachments folder, by the composer's
 * own `FileInput` object (PRO-290). A send or hold that fails after its files
 * were stored gives the composer the very same objects back, so trying again
 * reuses those copies instead of storing the files into another new folder.
 */
const storedFiles = new WeakMap<FileInput, { sessionId: string; ref: FileRef }>();

/** Store the files not stored for this session yet, in one new folder, and return every file's reference in order. */
export async function storeOnce(sessionId: string, files: FileInput[]): Promise<FileRef[]> {
  const fresh = files.filter((file) => storedFiles.get(file)?.sessionId !== sessionId);
  if (fresh.length) {
    const refs = await attachments.store(sessionId, fresh);
    if (refs.length !== fresh.length) throw new Error("The attachments folder did not take every file.");
    fresh.forEach((file, index) => storedFiles.set(file, { sessionId, ref: refs[index] }));
  }
  return files.map((file) => storedFiles.get(file)!.ref);
}

/**
 * The first message of a session just created from the new-session screen:
 * it had no session to store files in until now (PRO-290), so they are stored
 * here and go with the message by reference. Without files it is sent exactly
 * as any first prompt was.
 */
export async function sendFirstMessage(sessionId: string, tabId: string, text: string, images?: ImageInput[], files?: FileInput[], promptRequestId?: string): Promise<SendOutcome> {
  // Tell the reader which attachments could not be stored.
  const stored = files?.length ? await storeOnce(sessionId, files).catch((error) => {
    showError(`Couldn't attach ${files.length === 1 ? files[0].name : `${files.length} files`} to the first message`, error);
    throw error;
  }) : undefined;
  // PRO-154: general instructions and branch names, the organization's then the person's.
  if (text.trim()) await primeSharedPrompts(sessionId);
  const sent = withNewChatPrompts(text, sessionId);
  return agent.send(sessionId, tabId, sent, images, false, undefined, stored, promptRequestId);
}

/** Show the local Create prompt immediately, using the same send and attachment storage as before. */
export async function sendHeldFirstMessage(sessionId: string, tabId: string, text: string, images?: ImageInput[], files?: FileInput[]): Promise<void> {
  const requestId = crypto.randomUUID();
  const finish = showFirstMessage(sessionId, tabId, {
    requestId,
    // As the message itself is shown once it arrives.
    text: withoutAuthorBrief(text),
    images: (images ?? []).map(({ mediaType, data, name }) => ({ url: `data:${mediaType};base64,${data}`, name })),
    files: (files ?? []).map(({ name }) => ({ name })),
    startedAt: Date.now(),
    error: null,
  });
  try {
    const { events } = await sendFirstMessage(sessionId, tabId, text, images, files, requestId);
    events.forEach(applyEvent);
    finish();
  } catch (error) {
    finish(errorMessage(error) || "The agent did not take the message.");
    throw error;
  }
}

// ---- cloud

/**
 * Why a cloud session is view-only, or null when this person may drive it.
 * On a shared workspace (PRO-30) the collaboration role decides: a driver's
 * participate attachment may send to agents, a viewer's may not. `you` null
 * (an older server or runtime, or no member list yet) keeps the attachment
 * rule: only `manage` drives.
 */
export function cloudReadOnlyReason(
  authority: string | null | undefined,
  workspaceState: string | null | undefined,
  you: WorkspaceYou | null = null,
): string | null {
  if (workspaceState === "archived") return "Archived: unarchive the workspace to send messages or run anything in it.";
  if (workspaceState === "destroyed") return "This workspace was deleted.";
  if (you && you.listed !== false) return roleBlockReason(you);
  if (authority === "participate") return "View only: you can read this workspace, but only someone with manage access can send, stop, answer or change anything in it.";
  return null;
}

/**
 * Wake requests in flight, per workspace: several sends, or several surfaces,
 * while a stopped workspace resumes still wake it once.
 */
const waking = new Map<string, Promise<void>>();

/** Wake a workspace at most once until its runtime is back (`clearCloudWake`). */
export function wakeCloudWorkspaceOnce(workspaceKey: string, wake: () => Promise<void>): Promise<void> {
  const pending = waking.get(workspaceKey);
  if (pending) return pending;
  const next = wake().catch((error: unknown) => {
    // A wake that failed may be asked for again.
    waking.delete(workspaceKey);
    throw error;
  });
  waking.set(workspaceKey, next);
  return next;
}

/** The workspace is connected again (or was deleted): a later stop needs a new wake. */
export function clearCloudWake(workspaceKey: string) {
  waking.delete(workspaceKey);
}

/** Tests only. */
export function resetCloudWakes() {
  waking.clear();
  agentPtySeen.clear();
  followUpsSeen.clear();
  followUpsV2Seen.clear();
}

/**
 * Whether each workspace's runtime served `agent-pty/1` when this desktop
 * was last connected to it (PRO-86). A stopped workspace's terminal view
 * switch follows it; nothing is asked of the server to find out.
 */
const agentPtySeen = new Map<string, boolean>();

/** `served` when connected (and remembered); else the last word, or null when there is none. */
export function agentPtyServed(workspaceKey: string, served: boolean | null): boolean | null {
  if (served !== null) agentPtySeen.set(workspaceKey, served);
  return served ?? agentPtySeen.get(workspaceKey) ?? null;
}

/**
 * Whether each cloud workspace's runtime took changes to its held
 * follow-ups (`follow-ups/1`, #1328) when last connected. They go through
 * the mailbox, so a workspace that is asleep or reconnecting still takes
 * them; one never connected to here is not offered them until it says so.
 */
const followUpsSeen = new Map<string, boolean>();
const followUpsV2Seen = new Map<string, boolean>();
/**
 * Active `openTab` retry callbacks keyed by client, then `${backendKey}\0${tabId}`,
 * so rebuilding a `cloudSessionBackend` wrapper on the same live client (while
 * `backend.key` and `backend.generation` stay unchanged) never loses Retry.
 */
const clientOpenRetries = new WeakMap<WorkspaceRpcClient, Map<string, () => void>>();

/** The mailbox kind that changes a held follow-up. */
const FOLLOW_UP_KIND = "follow-up";

export interface CloudSessionContext {
  key: string;
  /** `cloud:<orgId>:<workspaceId>`. */
  workspaceKey: string;
  scope: CloudAgentScope;
  /** The runtime's id for this session. */
  sessionId: string;
  state: WorkspaceConnectionState;
  /** Null until the connection exists. */
  client: WorkspaceRpcClient | null;
  /** The API's workspace state (ready, suspended, archived, …), when known. */
  workspaceState: string | null;
  /** What the connection granted, else what the list says opening would grant. */
  authority: string | null;
  outbox: OutboxEntry[] | (() => OutboxEntry[]);
  followUps: (tabId: string) => HeldFollowUpInfo[];
  followUpsPaused?: (tabId: string) => boolean;
  /**
   * The agent command kinds the cloud API takes for this workspace, as its
   * list says (terminalx-saas#289); absent from an API that takes only the
   * first four. Held follow-ups are changed only where it lists `follow-up`.
   */
  mailboxKinds?: readonly string[] | null;
  /** The header chip's state, for the line under a queued message (#1291). */
  workspaceStatus?: WorkspaceStatus;
  /** Stopped, and on its way back (`cloudComingUp`). */
  comingUp?: boolean;
  /** Raise the connection to `wake`: only called for an interactive command on a stopped workspace. */
  wake: () => Promise<void>;
  /** What became of a tab's last setting change (see `SessionBackend.settingsNotice`). */
  settingsNotice?: (tabId: string) => "pending" | "ignored" | null;
  /** PRO-30: this person's access (live, last known or from the list); null when sharing does not apply. */
  you?: WorkspaceYou | null;
  /** The connection, when it was granted `collab/1`. */
  collabClient?: WorkspaceRpcClient | null;
  /** How many times the connection connected: a tab attaches again after each (a reconnect, a new attachment). */
  connects?: number;
  /**
   * PRO-86: whether the runtime serves `agent-pty/1`. While not connected,
   * what it last said; null when it never said (a stopped workspace this
   * desktop has not been connected to): the switch is then offered, and the
   * terminal view only says Stopped.
   */
  agentPty?: boolean | null;
  /** Makes a terminal view's xterm. Without it no terminal view is offered. */
  terminalBase?: () => TerminalInstance;
  /** Whether a tab's CLI runs, as the runtime last said. */
  agentProcess?: (tabId: string) => AgentProcessState | null;
  /** Why a tab's agent cannot sign in, as the runtime last said (see `SessionBackend.signIn`). */
  signIn?: (tabId: string) => AgentTabInfo["signIn"];
  /** Which login a tab's agent started with, as the runtime last said (see `SessionBackend.agentLogin`). */
  agentLogin?: (tabId: string) => AgentTabInfo["login"] | null;
  /** Last history/checkpoint load error for a tab that has not loaded yet. */
  historyError?: (tabId: string) => string | null;
  /** Remote workspace checkout path for relative paths and file links. */
  checkoutPath?: string | null;
}

/** Why reviewing a turn is refused to a reader who may only read it. */
export const REVIEW_NEEDS_ADMIN = "Keeping or undoing a turn's changes needs a workspace admin.";

/** A runtime's checkpoints of a tab's turns (`checkpoints/1`); `review: false` reads them only. */
function remoteTurnCheckpoints(client: WorkspaceRpcClient, review: boolean): TurnCheckpointApi {
  const refuse = () => Promise.reject(new Error(REVIEW_NEEDS_ADMIN));
  return {
    readOnly: !review,
    get: (sessionId, tabId, seq) => client.turnCheckpoint(sessionId, tabId, seq),
    keep: review ? (sessionId, tabId, seq) => client.keepTurn(sessionId, tabId, seq) : refuse,
    undo: review ? (sessionId, tabId, seq, confirmed) => client.undoTurn(sessionId, tabId, seq, confirmed) : refuse,
    restore: review ? (sessionId, tabId, seq, confirmed) => client.restoreUndo(sessionId, tabId, seq, confirmed) : refuse,
  };
}

/**
 * A cloud or machine session's Reset and Fork (#1326), on its runtime. The
 * new history a reset leaves reaches every reader through `session.tabs`
 * (`AgentTabInfo.history`), and a fork's tab or session through the
 * runtime's tab and session lists, as a tab added any other way does.
 */
type ResetAwareWorkspaceClient = WorkspaceRpcClient & {
  previewResetAgentTab?: (params: { sessionId: string; tabId: string; endSeq: number; boundary?: ResetBoundary }) => Promise<ResetChatPreview>;
  resetAgentTab: (params: { sessionId: string; tabId: string; endSeq: number | null; resetFiles: boolean; confirm?: string | null; boundary?: ResetBoundary }) => Promise<{ warning: string | null; tab: AgentTabInfo | null }>;
};

function cloudTurnActions(ctx: CloudSessionContext, client: WorkspaceRpcClient): TurnActions {
  const sessionKey = (sessionId: string) => `${ctx.key.slice(0, ctx.key.length - ctx.sessionId.length)}${sessionId}`;
  const resetClient = client as ResetAwareWorkspaceClient;
  return {
    checkpoints: remoteTurnCheckpoints(client, true),
    previewReset: (tabId, endSeq, boundary) =>
      resetClient.previewResetAgentTab
        ? resetClient.previewResetAgentTab({ sessionId: ctx.sessionId, tabId, endSeq, boundary })
        : client.call<ResetChatPreview>("session.previewReset", {
            sessionId: ctx.sessionId,
            tabId,
            endSeq,
            ...(boundary ? { boundary } : {}),
          }),
    reset: async (tabId, endSeq, resetFiles, confirm, boundary) => {
      const { warning, tab } = await resetClient.resetAgentTab({ sessionId: ctx.sessionId, tabId, endSeq, resetFiles, confirm, boundary });
      if (resetFiles || endSeq === null) notifyWorkspaceFilesChanged();
      // The runtime's own account of the tab, at once: its new history replaces the turns that went.
      if (tab) applyLiveTab(ctx.scope, tab);
      return warning;
    },
    fork: async (tabId, endSeq, into) => {
      const forked = await client.forkAgentTab({ sessionId: ctx.sessionId, tabId, endSeq, into });
      if (forked.tab) applyLiveTab(ctx.scope, forked.tab);
      // Shown at once, as a local fork is: its session (when it is a new one) on its tab.
      const key = sessionKey(forked.sessionId);
      if (key !== ctx.key) selectCloudSession(key);
      selectSessionTab(key, { kind: "agent", id: forked.tabId });
      return { key, tabId: forked.tabId, note: forked.note };
    },
  };
}

/** A remote session's handoffs (#1327): the runtime adds the tab and sends its first prompt, and it is shown at once. */
function cloudHandoff(ctx: CloudSessionContext, client: WorkspaceRpcClient): HandoffActions {
  return {
    open: async ({ prompt, requestId, ...settings }) => {
      // The desktop's Native Codex setting, as a tab added from the "+" menu takes it.
      const nativeCodex = (await experimental.nativeCodexFor(settings.agent)) || undefined;
      const made = await client.handoffAgentTab(ctx.sessionId, { ...settings, nativeCodex, prompt }, requestId);
      if (made.tab) applyLiveTab(ctx.scope, made.tab);
      selectSessionTab(ctx.key, { kind: "agent", id: made.tabId });
      return { tabId: made.tabId, startError: made.startError };
    },
    context: (tabId) => client.handoffContext(ctx.sessionId, tabId),
  };
}

/** Whether a cloud workspace's compute is asleep as far as this client knows. */
/**
 * Whether a stopped workspace is on its way back, by the header chip's own
 * state: a page never says stopped while the header says starting. A resume
 * the list says failed is over, so the page offers the start again.
 */
export function cloudComingUp(asleep: boolean, status: WorkspaceStatus | undefined, failed: boolean): boolean {
  return asleep && !failed && (status === "starting" || status === "resuming" || status === "connecting");
}

export function cloudAsleep(state: WorkspaceConnectionState, workspaceState: string | null): boolean {
  if (state.state === "connected") return false;
  return state.state === "suspended" || workspaceState === "suspended";
}

/**
 * A session in a cloud workspace. Reading never wakes compute; a prompt, a
 * steer or a decision goes through the mailbox (which may wake it on the
 * server), and the connection follows with one `wake` so the live stream
 * attaches as soon as the runtime is back.
 */
export function cloudSessionBackend(ctx: CloudSessionContext): SessionBackend {
  const { scope } = ctx;
  const live = ctx.state.state === "connected" ? ctx.state : null;
  const connected = !!live;
  const client = connected ? ctx.client : null;
  const you = ctx.you ?? null;
  const readOnlyReason = cloudReadOnlyReason(ctx.authority, ctx.workspaceState, you);
  const approveBlockedReason = you && !canApprove(you) ? APPROVE_BLOCKED_REASON : null;
  const write = readOnlyReason === null;
  const guard = () => {
    if (readOnlyReason) throw new Error(readOnlyReason);
  };
  const followWake = () => {
    if (!cloudAsleep(ctx.state, ctx.workspaceState)) return;
    void wakeCloudWorkspaceOnce(ctx.workspaceKey, ctx.wake).catch(() => undefined);
  };
  const interactive = async (run: () => Promise<unknown>) => {
    guard();
    await run();
    followWake();
  };
  const agentPty = ctx.agentPty ?? null;
  const terminalBase = ctx.terminalBase;
  // An interrupt is a live call: there is a turn to interrupt only on a runtime that is up.
  const interrupts = write && !!client?.hasCapability("session/3");
  // Reset and Fork (#1326): live calls to a runtime that keeps the turns' checkpoints, by a workspace admin.
  const turnsOff = !client ? TURNS_OFFLINE : !client.hasCapability("checkpoints/1") ? TURNS_OLD_RUNTIME : ctx.authority !== "manage" ? TURNS_NEED_ADMIN : null;
  const turns = !turnsOff && write && client ? cloudTurnActions(ctx, client) : undefined;
  // A second opinion, Retry in a new tab and the agent handoff (#1327): a new tab with its first prompt, by a workspace admin.
  const handoffOffReason: HandoffOffReason | null = !client
    ? "offline"
    : !client.hasCapability("handoff/1")
      ? "old-runtime"
      : ctx.authority !== "manage"
        ? "need-admin"
        : null;
  const handoffOff = handoffOffReason === "offline"
    ? HANDOFF_OFFLINE
    : handoffOffReason === "old-runtime"
      ? HANDOFF_OLD_RUNTIME
      : handoffOffReason === "need-admin"
        ? HANDOFF_NEED_ADMIN
        : null;
  const handoff = !handoffOff && write && client ? cloudHandoff(ctx, client) : undefined;
  // Turn cards read what a turn changed while the runtime is up, whoever may read the chat.
  const readsCheckpoints = !!client?.hasCapability("checkpoints/1");
  // Held follow-ups (#1328): a machine's change is a live call; a cloud workspace's goes through the mailbox
  // whether or not it is connected now, to a runtime that last said it takes it, through an API that lists
  // the `follow-up` kind (one that does not refuses every such change for good).
  if (client && !isDevScope(scope)) {
    followUpsSeen.set(ctx.workspaceKey, changesFollowUps(scope, client));
    followUpsV2Seen.set(ctx.workspaceKey, changesFollowUpsV2(scope, client));
  }
  const heldChanges = write && (isDevScope(scope)
    ? changesFollowUps(scope, client)
    : (followUpsSeen.get(ctx.workspaceKey) ?? false) && !!ctx.mailboxKinds?.includes(FOLLOW_UP_KIND));
  const heldChangesV2 = heldChanges && (isDevScope(scope)
    ? changesFollowUpsV2(scope, client)
    : (followUpsV2Seen.get(ctx.workspaceKey) ?? false));
  const changeHeld = async (tabId: string, change: HeldQueueChange): Promise<SendResult> => {
    guard();
    switch (change.type) {
      case "enqueue": {
        // A held message is a send, which the runtime holds while a turn runs (or others wait).
        const sent = await sendHeld(tabId, change.text, change.images, change.files ?? []);
        // "Interrupt and send": it goes first, and the turn is interrupted. Not awaited:
        // its receipt is the outbox's to show; one that found the tab idle has nothing to do.
        if (change.sendNow && sent) {
          void interactive(() => changeCloudFollowUp(scope, tabId, { op: "release", followUpId: sent.clientCommandId }, client)).catch(() => undefined);
        }
        break;
      }
      case "edit":
        await interactive(() => changeCloudFollowUp(scope, tabId, { op: "edit", followUpId: change.id, text: change.text }, client));
        break;
      case "delete":
        await interactive(() => changeCloudFollowUp(scope, tabId, { op: "withdraw", followUpId: change.id }, client));
        break;
      case "sendNow":
        await interactive(() => changeCloudFollowUp(scope, tabId, { op: "release", followUpId: change.id }, client));
        break;
      case "move":
        if (!heldChangesV2) throw new Error(REMOTE_UNAVAILABLE.moveHeld);
        await interactive(() => changeCloudFollowUp(scope, tabId, { op: "move", followUpId: change.id, beforeId: change.beforeId }, client));
        break;
      case "pause":
        if (!heldChangesV2) throw new Error(REMOTE_UNAVAILABLE.pauseHeld);
        await interactive(() => changeCloudFollowUp(scope, tabId, { op: "pause", paused: change.paused }, client));
        break;
    }
    return { events: [], queued: true };
  };
  /** A prompt as `send` makes it, with its images and files; the outbox entry of a mailbox send. */
  const sendHeld = async (tabId: string, text: string, images: ImageInput[], files: FileInput[]) => {
    if (files.length && isDevScope(scope) && client?.connection.state === "connected" && !client.hasCapability("composer/4")) throw new CloudImageError(MACHINE_FILES_OLD_RUNTIME);
    const asleep = cloudAsleep(ctx.state, ctx.workspaceState);
    const blocked = (images.length ? cloudImagesBlocked(client, asleep) : null) ?? (files.length && !isDevScope(scope) ? cloudFilesBlocked(client, asleep) : null);
    if (blocked) {
      if (blocked === CLOUD_IMAGES_NEED_RUNNING || blocked === CLOUD_FILES_NEED_RUNNING) followWake();
      throw new CloudImageError(blocked);
    }
    if (!mayConfigure(you)) discardPendingConfig(scope, tabId);
    let entry: OutboxEntry | undefined;
    await interactive(async () => {
      entry = await sendToCloudAgent(scope, tabId, text, client, images, { files });
    });
    return entry;
  };
  let openRetries: Map<string, () => void>;
  if (client) {
    let existing = clientOpenRetries.get(client);
    if (!existing) {
      existing = new Map();
      clientOpenRetries.set(client, existing);
    }
    openRetries = existing;
  } else {
    openRetries = new Map<string, () => void>();
  }
  const retryKey = (tabId: string) => `${ctx.key}\0${tabId}`;
  const readOutbox = () => (typeof ctx.outbox === "function" ? ctx.outbox() : ctx.outbox);
  let lastOutboxRef: OutboxEntry[] | null = null;
  let outboxByTab = new Map<string, OutboxEntry[]>();
  const entriesForTab = (tabId: string): OutboxEntry[] => {
    const current = readOutbox();
    if (current !== lastOutboxRef) {
      lastOutboxRef = current;
      outboxByTab = new Map();
    }
    let list = outboxByTab.get(tabId);
    if (!list) {
      list = current.filter((entry) => entry.tabId === tabId);
      outboxByTab.set(tabId, list);
    }
    return list;
  };
  const asleep = cloudAsleep(ctx.state, ctx.workspaceState);
  return {
    kind: "cloud",
    key: ctx.key,
    generation: live ? `${live.runtimeGeneration}:${live.runtimeEpoch ?? ""}:${ctx.connects ?? 0}` : `offline:${ctx.client ? "client" : "none"}`,
    caps: { local: false, write, steer: !asleep && connected, images: !!client?.hasCapability("composer/3"), files: isDevScope(scope) ? !client || client.hasCapability("composer/4") : !!client?.hasCapability("composer/4"), recovery: false, interrupt: interrupts },
    readOnlyReason,
    approveBlockedReason,
    unavailable: remoteUnavailable(turnsOff, handoffOff, heldChangesV2),
    turns,
    handoff,
    handoffOffReason,
    handoffOffMessage: handoffOff?.agentHandoff ?? null,
    checkpoints: turns?.checkpoints ?? (readsCheckpoints && client ? remoteTurnCheckpoints(client, false) : undefined),
    collab: { key: ctx.workspaceKey, you, client: ctx.collabClient ?? null },
    logSessionId: ctx.sessionId,
    checkoutPath: ctx.checkoutPath ?? null,
    modelClient: asleep ? null : client,
    historyError: (tabId) => ctx.historyError?.(tabId) ?? null,
    retryLoad: async (tabId) => {
      client?.resetSessionOversized?.(ctx.sessionId, tabId);
      setCloudTabHistoryError(scope, tabId, null);
      const retry = openRetries.get(retryKey(tabId));
      if (retry) {
        retry();
        return;
      }
      await refreshFromCheckpoint(scope, tabId).catch((error: unknown) => {
        if (!client) setCloudTabHistoryError(scope, tabId, error);
      });
    },
    readTab: (tabId) => readCloudAgentTab(scope, tabId, client, ctx.sessionId),
    openTab: (tabId, onError) => {
      setViewing(scope, tabId, true);
      let cancelled = false;
      let stop: (() => void) | null = null;
      const start = () => {
        // Cache first (already loaded), then the checkpoint when it is newer;
        // live only while the runtime is already online.
        void refreshFromCheckpoint(scope, tabId).catch((error: unknown) => {
          if (cancelled) return;
          if (!client) setCloudTabHistoryError(scope, tabId, error);
        });
        if (client) {
          void followCloudAgentTab(scope, tabId, client, (error) => {
            if (!cancelled) onError(error);
          })
            .then((unsubscribe) => (cancelled ? unsubscribe() : (stop = unsubscribe)))
            .catch((error: unknown) => {
              if (cancelled) return;
              setCloudTabHistoryError(scope, tabId, error);
              onError(error);
            });
        }
      };
      const retry = () => {
        if (cancelled) return;
        stop?.();
        stop = null;
        start();
      };
      const k = retryKey(tabId);
      openRetries.set(k, retry);
      start();
      return () => {
        cancelled = true;
        if (openRetries.get(k) === retry) openRetries.delete(k);
        stop?.();
        setViewing(scope, tabId, false);
      };
    },
    send: async (tabId, text, images, options) => {
      guard();
      // Files other than images are uploaded to the runtime and stored in the session's attachments
      // folder there: a machine's (PRO-407) and a cloud workspace's (#1329).
      const files = options?.files ?? [];
      if (files.length && isDevScope(scope) && client?.connection.state === "connected" && !client.hasCapability("composer/4")) throw new CloudImageError(MACHINE_FILES_OLD_RUNTIME);
      // Images and files are uploaded straight to a cloud runtime (PRO-22): a stopped workspace is started
      // for them, by the same single wake a message asks for, and the message stays in the composer.
      const asleep = cloudAsleep(ctx.state, ctx.workspaceState);
      const blocked = (images.length ? cloudImagesBlocked(client, asleep) : null) ?? (files.length && !isDevScope(scope) ? cloudFilesBlocked(client, asleep) : null);
      if (blocked) {
        if (blocked === CLOUD_IMAGES_NEED_RUNNING || blocked === CLOUD_FILES_NEED_RUNNING) followWake();
        throw new CloudImageError(blocked);
      }
      // Settings chosen while this person could approve are not sent once they cannot: the runtime would ignore them.
      if (!mayConfigure(you)) discardPendingConfig(scope, tabId);
      const carriesHistory = options?.handoff === true || isHandoffText(text);
      const textBytes = utf8Encoder.encode(text).length;
      if ((carriesHistory || textBytes > CLOUD_MAILBOX_TEXT_LIMIT) && images.length === 0 && files.length === 0) {
        if (client && client.connection.state === "connected" && client.hasCapability("session/1") && typeof client.mutate === "function") {
          const requestId = `send-${crypto.randomUUID().replace(/-/g, "")}`;
          const payloadText = boundHandoffText(text, CLOUD_LIVE_HANDOFF_TEXT_LIMIT);
          await client.mutate("session.send", {
            sessionId: ctx.sessionId,
            tabId,
            text: payloadText,
            ...(options?.fromAgent ? { fromAgent: true } : {}),
          }, requestId);
          return { events: [], queued: true };
        }
        const bounded = boundHandoffText(text, CLOUD_MAILBOX_TEXT_LIMIT - 512);
        if (options?.wake === false) await sendToCloudAgent(scope, tabId, bounded, client, images, { wake: false, files, fromAgent: options.fromAgent });
        else await interactive(() => sendToCloudAgent(scope, tabId, bounded, client, images, { files, fromAgent: options?.fromAgent }));
        return { events: [], queued: true };
      }
      // Told not to start anything: the server refuses a stopped workspace, and no wake follows from here either.
      if (options?.wake === false) await sendToCloudAgent(scope, tabId, text, client, images, { wake: false, files, fromAgent: options.fromAgent });
      else await interactive(() => sendToCloudAgent(scope, tabId, text, client, images, { files, fromAgent: options?.fromAgent }));
      return { events: [], queued: true };
    },
    steer: (tabId, text) => interactive(() => steerCloudAgent(scope, tabId, text, client)),
    changeHeldQueue: heldChanges ? changeHeld : undefined,
    // A message the CLI already holds goes when the turn is interrupted: Escape, live only.
    sendQueuedNow: interrupts
      ? async (tabId) => {
          guard();
          await client!.interruptAgentTab({ sessionId: ctx.sessionId, tabId });
        }
      : undefined,
    // Retry and Send again (#1289, A7, C1): use live `session.resendMessage` on `session/5` (preserves attachments),
    // falling back to live `session.send` for oversized/handoff prompts or text-only mailbox send on older runtimes.
    resendMessage: async (tabId, seq) => {
      guard();
      if (client && client.connection.state === "connected" && client.hasCapability("session/5") && typeof client.resendAgentMessage === "function") {
        await client.resendAgentMessage(ctx.sessionId, tabId, seq);
        return { events: [], queued: true };
      }
      const event = getTabLog(ctx.sessionId, tabId).events.find((candidate) => candidate.seq === seq && candidate.payload.type === "user_message");
      if (!event || event.payload.type !== "user_message") throw new Error(RESEND_MISSING);
      const { text, images, files } = event.payload;
      if (images?.length || files?.length) throw new Error(RESEND_ATTACHMENTS);
      const carriesHistory = isHandoffText(text) || utf8Encoder.encode(text).length > CLOUD_MAILBOX_TEXT_LIMIT;
      if (carriesHistory && client && client.connection.state === "connected" && client.hasCapability("session/1") && typeof client.mutate === "function") {
        const requestId = `send-${crypto.randomUUID().replace(/-/g, "")}`;
        await client.mutate("session.send", {
          sessionId: ctx.sessionId,
          tabId,
          text: boundHandoffText(text, CLOUD_LIVE_HANDOFF_TEXT_LIMIT),
        }, requestId);
        return { events: [], queued: true };
      }
      const sendText = carriesHistory ? boundHandoffText(text, CLOUD_MAILBOX_TEXT_LIMIT - 512) : text;
      await interactive(() => sendToCloudAgent(scope, tabId, sendText, client, []));
      return { events: [], queued: true };
    },
    // Never through the mailbox: a queued Escape would land in some later turn. A runtime that cannot take it is left alone.
    interrupt: async (tabId) => {
      guard();
      if (interrupts) await client!.interruptAgentTab({ sessionId: ctx.sessionId, tabId });
    },
    // Stopping needs no compute: a sleeping workspace runs nothing to stop.
    stop: async (tabId) => {
      guard();
      await stopCloudAgent(scope, tabId, client);
    },
    toTerminal: async (tabId, transitionId) => {
      guard();
      if (!client) throw new Error("A tab moves to its terminal once the workspace is connected.");
      return !(await client.moveAgentTabToTerminal(ctx.sessionId, tabId, { transitionId, deferUntilIdle: true })).waitingForTurn;
    },
    respondPermission: (tabId, requestId, optionId, message) => {
      if (approveBlockedReason) return Promise.reject(new Error(approveBlockedReason));
      return interactive(() => decideCloudAgent(scope, tabId, message ? { requestId, optionId, message } : { requestId, optionId }, client));
    },
    answerQuestions: (tabId, requestId, answers) => {
      if (approveBlockedReason) return Promise.reject(new Error(approveBlockedReason));
      return interactive(() => decideCloudAgent(scope, tabId, { requestId, answers }, client));
    },
    answerTerminalPrompt: write && client?.hasCapability("session/6")
      ? async (tabId, promptId, choice) => {
          guard();
          await client.answerTerminalPrompt(ctx.sessionId, tabId, promptId, choice);
        }
      : undefined,
    setModel: async (tabId, model) => {
      guard();
      await configureCloudAgentTab(scope, tabId, { model }, client);
    },
    setEffort: async (tabId, effort) => {
      guard();
      await configureCloudAgentTab(scope, tabId, { effort }, client);
    },
    setPermissionMode: async (tabId, mode) => {
      guard();
      await configureCloudAgentTab(scope, tabId, { mode }, client);
    },
    setFastMode: write && client?.hasCapability("session/5")
      ? async (tabId, enabled) => {
          guard();
          await setCloudAgentFastMode(scope, tabId, enabled, client, ctx.sessionId);
        }
      : undefined,
    dismissFastModeNotice: write && client?.hasCapability("session/5")
      ? async (tabId) => {
          guard();
          await dismissCloudAgentFastModeNotice(scope, tabId, client, ctx.sessionId);
        }
      : undefined,
    settingsNotice: (tabId) => {
      const notice = ctx.settingsNotice?.(tabId) ?? null;
      // Someone who may no longer configure is not told their change "applies with the next message".
      return notice === "pending" && !mayConfigure(you) ? null : notice;
    },
    signIn: (tabId) => {
      const signIn = ctx.signIn?.(tabId);
      return signIn ? { signIn, organizationId: scope.organizationId } : null;
    },
    agentLogin: (tabId) => ctx.agentLogin?.(tabId) ?? null,
    markRead: (tabId) => markCloudAgentRead(scope, tabId, client),
    markUnread: client?.hasCapability("session/6")
      ? (tabId) => markCloudAgentUnread(scope, tabId, client)
      : undefined,
    patchTab: () => undefined,
    setTabStatus: () => undefined,
    terminalView: (tab) => {
      if (!terminalBase) return { available: false, reason: TERMINAL_VIEW_OLD_RUNTIME };
      if (!isPtyFirst(tab.harness)) return { available: false, reason: TERMINAL_VIEW_NO_TERMINAL };
      // A connected runtime decides. Not connected and never told: offered, and the view says Stopped.
      const served = connected ? !!ctx.client?.hasCapability("agent-pty/1") : agentPty;
      return served === false ? { available: false, reason: TERMINAL_VIEW_OLD_RUNTIME } : OFFERED;
    },
    commands: (tab) =>
      write ? cloudComposerCommands({ workspaceKey: ctx.workspaceKey, sessionId: ctx.sessionId, tabId: tab.id, harness: tab.harness, client, you }) : null,
    files: () => (write ? cloudComposerFiles({ workspaceKey: ctx.workspaceKey, sessionId: ctx.sessionId, client }) : null),
    people: () => (write && !isDevScope(scope)
      ? cloudComposerPeople({ orgId: scope.organizationId, workspaceId: scope.workspaceId, sessionId: ctx.sessionId, collabKey: ctx.workspaceKey, selfUserId: you?.userId ?? null })
      : null),
    prs: () => (write ? cloudComposerPrs({ workspaceKey: ctx.workspaceKey, sessionId: ctx.sessionId, client }) : null),
    agentTerminal: terminalBase && {
      workspaceKey: ctx.workspaceKey,
      client: client?.hasCapability("agent-pty/1") ? client : null,
      asleep: cloudAsleep(ctx.state, ctx.workspaceState),
      comingUp: !!ctx.comingUp,
      base: terminalBase,
      process: (tabId) => ctx.agentProcess?.(tabId) ?? null,
      // The same single wake a send asks for; only ever from a keystroke of someone who may type.
      wake: () => {
        if (readOnlyReason) return;
        followWake();
      },
    },
    outbox: {
      entries: entriesForTab,
      followUps: ctx.followUps,
      followUpsPaused: ctx.followUpsPaused,
      workspaceStatus: ctx.workspaceStatus ?? null,
      deciding: (requestId) => isDeciding(scope, requestId),
      expiredDecision: (requestId) => hasExpiredDecision(scope, requestId),
      sendAgain: (entry) => interactive(() => sendAgain(scope, entry, client)),
      remove: (entry) => cancelCloudAgentCommand(scope, entry.clientCommandId),
      dismiss: (entry) => dismissCloudAgentCommand(scope, entry.clientCommandId),
    },
  };
}
