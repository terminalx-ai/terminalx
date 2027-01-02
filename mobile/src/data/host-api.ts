import { answerOnce } from "./answered";
import { mediaExtensionForMime } from "./media-types";
import { MEDIA_BLOCK_BYTES, startMediaStream, type MediaStream } from "./media-stream";
import { Buffer } from "buffer";
import * as Crypto from "expo-crypto";
import type { ModelInfo } from "@terminalx/portable/agentSettings";
import type { ContinuationContext } from "@terminalx/portable/continuation";
import { mergeAgentEvents, type AgentEvent, type HeldQueue } from "@terminalx/portable/events";
import type { ManualStatus } from "@terminalx/portable/manualStatus";
import { isAgentEvent, isSyncCursor, type SyncCursor } from "./transcript-cache";
import type { HostConnection } from "../transport/connection";
import { recordStartedSessionOn } from "../notifications/store";
import { HostRefusal } from "./host-refusal";
import { readAnswer, readHome, readOverview, type BotAnswerResult, type BotHome, type BotsOverview } from "./bots";
import type {
  FsDeleteParams,
  FsDeleteResult,
  FsMkdirParams,
  FsMkdirResult,
  FsRenameParams,
  FsRenameResult,
  FsWriteParams,
  FsWriteResult,
  GitAbortMergeParams,
  GitAbortMergeResult,
  GitCheckoutParams,
  GitCheckoutResult,
  GitConflictsParams,
  GitConflictsResult,
  GitDiscardParams,
  GitDiscardResult,
  GitFetchParams,
  GitFetchResult,
  GitPullParams,
  GitPullResult,
  GitPushParams,
  GitPushResult,
  GitRenameBranchParams,
  GitRenameBranchResult,
  IssuesClaimsParams,
  IssuesClaimsResult,
  IssuesCommentDeleteParams,
  IssuesCommentDeleteResult,
  IssuesCommentEditParams,
  IssuesCommentParams,
  IssuesCommentResult,
  IssuesCommentsParams,
  IssuesCommentsResult,
  IssuesCreateParams,
  IssuesGetParams,
  IssuesGetResult,
  IssuesListParams,
  IssuesListResult,
  IssuesOptionsParams,
  IssuesOptionsResult,
  IssuesProjectsParams,
  IssuesProjectsResult,
  IssuesUpdateParams,
  NewSessionIssueRef,
  PipelineCancelResult,
  PipelineConfigureParams,
  PipelineConfigureResult,
  PipelineControlResult,
  PipelineRequestPlanChangesParams,
  PipelineStartParams,
  PipelineStartResult,
  PipelineStatusParams,
  PipelineStatusResult,
  PrCheckLogParams,
  PrCheckLogResult,
  PrChecksParams,
  PrChecksResult,
  PrCommentParams,
  PrCommentResult,
  PrConversationParams,
  PrConversationResult,
  PrCreateParams,
  PrCreateResult,
  PrInfoParams,
  PrInfoResult,
  PrMarkReadyParams,
  PrMarkReadyResult,
  PrMergeParams,
  PrMergeResult,
  PrReplyThreadParams,
  PrReplyThreadResult,
  PrReviewThreadsParams,
  PrReviewThreadsResult,
  PrSetAutopilotParams,
  PrSetAutopilotResult,
  PrStackParams,
  PrStackResult,
  ReviewAddCommentParams,
  ReviewDeleteCommentParams,
  ReviewDeleteCommentResult,
  ReviewListCommentsParams,
  ReviewListCommentsResult,
  ReviewMutateCommentResult,
  ReviewReviewedFilesParams,
  ReviewReviewedFilesResult,
  ReviewSetFileReviewedParams,
  ReviewSetFileReviewedResult,
  ReviewSubmitToAgentParams,
  ReviewSubmitToAgentResult,
  ReviewUpdateCommentParams,
  RpcMutationResult,
  SshFleetListParams,
  SshFleetListResult,
  TransferCancelParams,
  TransferCancelResult,
  TransferStartParams,
  TransferStartResult,
  TransferStatusParams,
  TransferStatusResult,
  TransferTargetsParams,
  TransferTargetsResult,
} from "./phase2-types";
import type {
  AutomationsCreateParams,
  AutomationsDeleteParams,
  AutomationsDeleteResult,
  AutomationsGetParams,
  AutomationsGetResult,
  AutomationsListParams,
  AutomationsListResult,
  AutomationsRunNowParams,
  AutomationsRunNowResult,
  AutomationsRunsParams,
  AutomationsRunsResult,
  AutomationsSetEnabledParams,
  AutomationsUpdateParams,
  BotsBriefResult,
  BotsChatAppUpdateParams,
  BotsChatAppsParams,
  BotsChatAppsResult,
  BotsCheckInActionParams,
  BotsCheckInActionResult,
  BotsCreateParams,
  BotsCreateResult,
  BotsDeleteParams,
  BotsDeleteResult,
  BotsDutyCreateParams,
  BotsDutyDeleteParams,
  BotsDutyDeleteResult,
  BotsDutyMutationResult,
  BotsDutyRunNowParams,
  BotsDutyRunNowResult,
  BotsDutyToggleParams,
  BotsDutyUpdateParams,
  BotsFixDismissParams,
  BotsFixDismissResult,
  BotsHandoffActionParams,
  BotsHandoffActionResult,
  BotsHandoffsParams,
  BotsHandoffsResult,
  BotsItemCommentParams,
  BotsItemDeliveryResult,
  BotsItemGiveParams,
  BotsItemReopenParams,
  BotsItemResendParams,
  BotsItemStopParams,
  BotsItemStopResult,
  BotsMemoryParams,
  BotsMemoryResult,
  BotsMoveParams,
  BotsMoveResult,
  BotsQuietHoursParams,
  BotsQuietHoursResult,
  BotsResumeAllResult,
  BotsSetQuietHoursParams,
  BotsSpendParams,
  BotsSpendResult,
  BotsSuggestionsParams,
  BotsSuggestionsResult,
  BotsTemplatesResult,
  BotsUpdateParams,
  BotsUpdateResult,
  BotsWriteBriefParams,
  BotsWriteMemoryParams,
  BotsWriteMemoryResult,
  BotsWriteRoleParams,
  BotsWriteRoleResult,
  ResidentsListResult,
  ResidentsMutationResult,
  ResidentsSetEnabledParams,
  ResidentsUpdateParams,
  RunsApprovePlanParams,
  RunsApprovePlanResult,
  RunsCancelParams,
  RunsCancelResult,
  RunsCreateParams,
  RunsCreateResult,
  RunsGetParams,
  RunsGetResult,
  RunsListParams,
  RunsListResult,
  RunsMergeParams,
  RunsMergeResult,
  RunsPiecesParams,
  RunsPiecesResult,
  RunsRejectPlanParams,
  RunsRejectPlanResult,
  RunsRetryPieceParams,
  RunsRetryPieceResult,
  RunsSendBackPieceParams,
  RunsSendBackPieceResult,
  RunsTakeOverPieceParams,
  RunsTakeOverPieceResult,
  RunsWidenScopeParams,
  RunsWidenScopeResult,
  SwarmAddWorkerParams,
  SwarmBoardParams,
  SwarmBoardResult,
  SwarmKillWorkerParams,
  SwarmMemberMutationResult,
  SwarmMembersParams,
  SwarmMembersResult,
  SwarmOverviewParams,
  SwarmOverviewResult,
  SwarmPostMessageParams,
  SwarmPostMessageResult,
  SwarmSetTitleParams,
  SwarmSetTitleResult,
  SwarmSubscribeParams,
  SwarmSubscribeResult,
  SwarmSwitchModelParams,
  SwarmUnsubscribeParams,
  SwarmUnsubscribeResult,
} from "./phase3-types";
import type {
  AccountsListParams,
  AccountsListResult,
  AccountsSetAutoSwitchParams,
  AccountsSetAutoSwitchResult,
  AccountsSetDefaultParams,
  AccountsSetDefaultResult,
  ActionsListParams,
  ActionsListResult,
  ActionsRunParams,
  ActionsRunResult,
  ActionsStatesParams,
  ActionsStatesResult,
  ArtifactContent,
  ArtifactsGetParams,
  ArtifactsListParams,
  ArtifactsListResult,
  CustomizationsListParams,
  CustomizationsListResult,
  CustomizationsSetEnabledParams,
  CustomizationsSetEnabledResult,
  DevicesListResult,
  DevicesRevokeParams,
  DevicesRevokeResult,
  MacSettingsPatch,
  McpProbeParams,
  McpProbeResult,
  PortsListParams,
  PortsListResult,
  SetupRerunParams,
  SetupStatusParams,
  SetupStatusResult,
  StatsUsageParams,
  StatsUsageResult,
  StatusKillProcessParams,
  StatusKillProcessResult,
  StatusQuotasParams,
  StatusQuotasResult,
  StatusResourcesResult,
  TeamArtifactContent,
  TeamArtifactsGetParams,
  TeamArtifactsListParams,
  TeamArtifactsListResult,
  UpdaterInstallParams,
  UpdaterInstallResult,
  UpdaterStatusParams,
  UpdaterStatusResult,
  VisualSnapshotParams,
  VisualSnapshotResult,
  VoiceInterruptParams,
  VoiceInterruptResult,
  VoiceSendAudioChunkParams,
  VoiceSendAudioChunkResult,
  VoiceStartParams,
  VoiceStartResult,
  VoiceStatusParams,
  VoiceStatusResult,
  VoiceStopParams,
  VoiceStopResult,
  VoiceTtsSynthesizeParams,
  VoiceTtsSynthesizeResult,
} from "./phase4-types";

export * from "./phase2-types";
export * from "./phase3-types";
export * from "./phase4-types";


/** A computer's answer to `host.describe`. */
export type HostDescription = { name: string | null; hasWindow: boolean | null; platform: string | null };
/** The paired device's authorization scope reported by `status.get` (`src-tauri/src/pairing/model.rs`). */
export type DeviceScope = "driver" | "viewer" | "session";
/** Answer to `status.get` (`src-tauri/src/phone/mod.rs`). */
export interface HostStatus {
  protocolVersion: number;
  product: string;
  deviceScope: DeviceScope;
}
export type SessionStatus = "idle" | "in_progress" | "completed" | "waiting";
export interface ClosedTabSummary {
  id: string;
  title: string | null;
  harness: string;
  closedAt: string;
}

/** A bot as a session's row names it: enough for its face and its name. */
export interface SessionBot { id: string; name: string; roleTemplateId: string; chat?: boolean }

export interface SessionSummary {
  rowStatus?: import("@terminalx/portable/sessionStatus").SessionStatusInput;
  manualStatus?: ManualStatus | null;
  /**
   * The Autopilot pipeline this session is the author of: only what the lists
   * sort and label it by. Absent when it has none, and from older Macs.
   */
  pipeline?: (import("@terminalx/portable/pipelineSummary").PipelineFacts & {
    id?: string;
    pr?: { number: number; url: string } | null;
    summary?: string | null;
    plan?: import("./plan-approval").PipelinePlanWire | null;
  }) | null;
  /** Scheduled bot check-in for this session, when applicable. */
  checkIn?: import("./bot-checkins").BotCheckIn | null;
  id: string;
  /** `quick`: a quick chat, filed under "Quick chats" rather than a project. */
  kind?: "quick" | "project";
  /**
   * What the Mac's project list names the row by: the branch, by its label when
   * the reader gave one; `null` when the branch is only a drawn worktree name,
   * so the title stands instead. Absent from older Macs.
   */
  branch?: string | null;
  title: string;
  project: string;
  worktree: string;
  modified: string;
  lastPrompt?: string;
  lastReply?: string;
  issueRef?: string;
  /** Pinned on the Mac (#1403): listed in the phone's Pinned section. Absent from older Macs: not pinned. */
  pinned?: boolean;
  /** An automation started it. Absent for any other, and from older Macs. */
  automation?: { id: string } | null;
  /** Archived on the Mac (PRO-629). Only present when `includeArchived: true` is requested; absent from older Macs. */
  archived?: boolean;
  /** Put aside by the person until a time, or until it wants them. Absent when it is not, and from older computers. */
  setAside?: import("@terminalx/portable/setAside").SetAsideMark | null;
  /** The session that started this one, whose mark holds for it too. Absent when none did, and from older computers. */
  parentId?: string | null;
  /** Recently closed tabs of this session that can be reopened via `session.reopenTab` (PRO-629). */
  closedTabs?: ClosedTabSummary[];
  /**
   * The bot the session works for: whose chat it is (`chat`), or that started it. Absent for any other session,
   * once the bot is gone, while Bots is off, and from older Macs.
   */
  bot?: SessionBot | null;
  /**
   * Where the Mac's Pinned group places it, from 0, while the sidebar is in
   * its custom (dragged) order; null or absent otherwise, and from older Macs.
   */
  pinnedRank?: number | null;
  tabs: {
    id: string;
    /** The tab's own title: the reader's, else the first words of its first request. */
    title?: string | null;
    /**
     * The name made for the tab once its conversation has one: a lone tab's
     * session title, else the ticket it names or the title its agent gave it.
     * Absent while nothing has been made, for a tab the reader named, and
     * from older Macs; `title` stands then.
     */
    generatedTitle?: string | null;
    /** Present when this tab was opened for a live Swarm worker (`@worker-1`, …). */
    swarmWorker?: string | null;
    harness: string;
    status: SessionStatus;
    markedUnread?: boolean;
    /** When a chat that was cut off goes on by itself, in ms (`@terminalx/portable/goesOn`); absent when it does not, and from older Macs. */
    goesOnAt?: number | null;
    /** Its last turn ended in an error and nobody has looked since, also beside `waiting` (`tabTurnFailed`); absent otherwise, and from older Macs. */
    turnFailed?: boolean;
    /** When the tab was last active (RFC 3339); absent from older Macs. */
    modified?: string;
    /** When something was last said in it (RFC 3339). Only sent for a session that is set aside. */
    lastMessageAt?: string | null;
  }[];
}

/** A note promoted to a tab's agent: the `seq` of the user message it became (#541). */
export interface NotePromotion { tabId: string; seq: number }
export interface ChatNote { id: string; body: string; createdAt: number; author: { userId: string; displayName?: string }; promotedTo?: NotePromotion[] }
export type PostNoteResult = { sent: true; note: ChatNote } | { sent: false; message: string };
/** Maximum notes accepted in a single `chat.promoteToAgent` call (`src-tauri/src/phone/rpc.rs`). */
export const MAX_PROMOTE_NOTES = 20;
export type PromoteNotesResult =
  | { sent: true; queued: boolean }
  | { sent: false; message: string; code?: string };
/** `code`: the Mac's refusal code, when it refused (for the connection log). */
/** `fromPhone`: it waits in the phones' own queue, which holds a message only while the agent is in a turn or asks something. */
export interface QueuedMessage { id: string; text: string; fromPhone?: boolean }
export interface MessageQueue { seq: number; held: HeldQueue; phone: QueuedMessage[] }
export type SendResult = { sent: true; queued: boolean } | { sent: false; message: string; code?: string };
export interface AttachmentInput { mediaType: string; data: string; name?: string }
export interface UploadedAttachmentRef { uploadId: string; name?: string; mediaType?: string }
export interface AttachmentUploadInitResult {
  uploadId: string;
  receivedBytes: number;
  totalBytes: number;
  chunkBytes: number;
  alreadyComplete: boolean;
}
export interface AttachmentUploadChunkResult {
  uploadId: string;
  receivedBytes: number;
  totalBytes: number;
  complete: boolean;
}
export interface AttachmentUploadFinishResult {
  uploadId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
}
/**
 * What the Mac understands beyond the first protocol. `sendIds`: sends and notes take a `clientMessageId` (#675).
 * `sessionControls`: stop, interrupt, recovery, settings and continuing in a new tab, as on the desktop.
 * `sessionCreate`: it starts sessions as its new-session view does. `macSettings`: it shows and changes its settings.
 * `terminal`: `terminal.open`, and terminal output that says the pane's size, which the terminal view needs.
 * `closeTab`: `session.closeTab` closes a tab as the desktop's tab strip does.
 * `promptImages`: `session.image` hands over an image a prompt carried, from the session's attachments.
 * `questions`: `questions.respond` answers an agent's question; without it the question is shown, and answered on the Mac (#979).
 * `bots`: the `bots.*` methods and `bot_question` notices (PRO-479). Named only while the Mac's Bots setting is on:
 * without it, nothing of the bots shows on the phone.
 * `pin`: `sessions.pin`, `cloud.pins` and `cloud.pin` read and set the Mac's pinned sessions and cloud projects (#1403).
 * Without it the Pinned section still shows what the Mac pinned, with no Pin or Unpin and no cloud rows.
 */
export interface HostFeatures {
  messageQueue?: number;
  promptImages?: number;
  transcript?: number;
  conditionalLists?: number;
  sendIds?: number;
  sessionControls?: number;
  sessionCreate?: number;
  macSettings?: number;
  terminal?: number;
  closeTab?: number;
  layeredConfiguration?: number;
  questions?: number;
  prefetch?: number;
  prefetchOpen?: number;
  prefetchTargets?: number;
  bots?: number;
  pin?: number;
  /** PRO-629: session rename/status/archive/delete/tab lifecycle + extended summaries/options/create. */
  sessionLifecycle?: number;
  /** PRO-630: session.files/commands, snippets.*, models.loadouts, held queue edits, fast mode. */
  composerExtras?: number;
  /** PRO-631: checkpoints, undo/keep/restore, resetChat, fork, sideQuestion, mediaPreview. */
  transcriptTools?: number;
  /** PRO-633: standalone session-scoped shell terminals (`pty.list/spawn/resize/rename/kill`). */
  shellTerminals?: number;
  /** PRO-634: PRs, CI checks, check logs, PR threads/stack, and git network/branch/conflict ops. */
  gitNetworkPr?: number;
  /** PRO-635: inline diff review comments, reviewed-files tracking, and batch submit to agent. */
  diffReview?: number;
  /** PRO-635: worktree-confined filesystem writes (`fs.write`, `fs.mkdir`, `fs.rename`, `fs.delete`). */
  fsWrite?: number;
  /** PRO-636: multi-tracker issues, work claims, issue pipeline, and `sessions.create.issue`. */
  issuesPipeline?: number;
  /** Auto PR in the chat box: `session.autoPr`, and `autoPr` on a send and a new session. */
  autoPr?: number;
  /** PRO-637: SSH fleet listing and host-to-host workspace transfers. */
  multiMachineTransfer?: number;
  /** PRO-638: Full bots authoring & management (only advertised while desktop Bots setting is enabled). */
  botsManage?: number;
  /** PRO-639: Live swarm Board and multi-agent Orchestrator Runs (`swarm.*`, `runs.*`, coalesced invalidations). */
  swarmOrchestration?: number;
  /** PRO-640: Local standalone automations and Resident Personas (`automations.*`, `residents.*`). */
  automations?: number;
  /** PRO-641: Local session artifacts and Team artifacts (`artifacts.*`, `teamArtifacts.*`). */
  artifacts?: number;
  /** PRO-641: Skills, Plugins & MCP servers listing, toggles, and probe (`customizations.*`, `mcp.probe`). */
  customizations?: number;
  /** PRO-641: Extended Mac settings, Run Actions, Setup rerun, Agent Accounts, Paired Devices, and Updater. */
  hostAdmin?: number;
  /** PRO-642: Full-duplex voice mode and Read Aloud TTS synthesis (`voice.*`). */
  voiceDuplex?: number;
  /** PRO-643: Usage statistics, quota windows, host process resources, and tracked-process kill. */
  statsResources?: number;
  /** PRO-643: Preview URLs / forwarded ports and read-only remote visual snapshots (`ports.list`, `visual.snapshot`). */
  previewsSnapshots?: number;
  /** Chunked, resumable mobile attachment uploads (`attachments.uploadInit/uploadChunk/uploadFinish/uploadCancel`). */
  resumableUploads?: number;
  /** Host-side lightweight video poster thumbnails (`session.mediaPreview` with `thumbnail: true`). */
  videoThumbnails?: number;
}
/** A terminal observation: retained output first, then live output, and the pane's size when it changes; `error` when the Mac refused or ended it. */
export interface TerminalPacket { type: string; chunk?: string; serialized?: string; cols?: number; rows?: number; message?: string }
/** What a tab runs, and what it was asked to switch to and has not yet: the desktop's pickers read the same. */
export interface TabControls {
  harness: string;
  model: string;
  effort?: string | null;
  permissionMode: string;
  requestedModel?: string | null;
  requestedEffort?: string | null;
  requestedPermissionMode?: string | null;
  /** Fast mode live & pending state (`composerExtras`, PRO-630). */
  fastMode?: boolean | null;
  requestedFastMode?: boolean | null;
  fastModeNotice?: string | null;
  status: SessionStatus;
  /** `experimentalCodexStdio`: native Codex (#644), with no terminal until it moves there. Absent from an older Mac. */
  transport?: string;
}
/** The agent and settings a new tab starts with. */
export interface NewTabSettings { harness: string; model: string; effort?: string | null; permissionMode?: string | null }
export type ControlResult = { done: true } | { done: false; message: string; code?: string };
/** "Continue in new session": the tab exists once `started`, whether or not the handoff was confirmed. */
export type ContinueResult = { started: true; tabId: string; delivered: boolean; inInput: boolean; message?: string } | { started: false; message: string; code?: string };

export type MobileProjectIcon =
  | { kind: "icon"; id: string }
  | { kind: "emoji"; value: string }
  | { kind: "github"; owner: string };

export interface ProjectBranchOption {
  name: string;
  current: boolean;
  remote: boolean;
  updated?: string;
  author?: string;
}

export interface ProjectOpenPrOption {
  number: number;
  title: string;
  head: string;
  base: string;
  headLabel: string;
  author: string;
  isDraft: boolean;
  url: string;
}

/** A project on the Mac, named by an id that is not its path. */
export interface NewSessionProject {
  id: string;
  name: string;
  git: boolean;
  /** Which repository it is a copy of, the same on every computer and opaque. Absent without a hosted remote, and from an older computer. */
  repository?: string;
  lastUsed: boolean;
  repositorySettings?: { filesToCopy: string[] };
  icon?: MobileProjectIcon;
  color?: string;
  mascot?: string;
  logoDataUrl?: string;
  /** Extended Git start targets advertised by hosts with `sessionLifecycle` (PRO-629). */
  defaultBranch?: string | null;
  branches?: ProjectBranchOption[];
  openPrs?: ProjectOpenPrOption[];
}
export interface NewSessionModel { id: string; label: string; isDefault: boolean; efforts: string[]; defaultEffort?: string | null }
/** One of an agent's accounts on the Mac (#980): its id, label and agent, never a token. */
export interface NewSessionAccount { id: string; label: string; agent: string }
export interface NewSessionAgent {
  id: string; name: string; available: boolean; installHint: string; effort: boolean; permissionModes: boolean; models: NewSessionModel[];
  /** Only when the agent has more than one account on the Mac: the person chooses one. */
  accounts?: NewSessionAccount[];
  /** The agent's default account; with `accounts` only. */
  defaultAccount?: string;
  /** Project id → that project's default account; with `accounts` only. */
  projectDefaults?: Record<string, string>;
}
/** What the Mac's new-session view lets a person choose. */
export interface NewSessionOptions {
  projects: NewSessionProject[];
  agents: NewSessionAgent[];
  modes: { id: string; label: string }[];
  defaultMode: string;
  nativeCodex: boolean;
  /** Default starting agent, model and effort from the desktop's Slot 1 default when configured. */
  defaultAgent?: string | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
}
export interface NewSessionRequest {
  /** A quick chat, or a project's session: in a new worktree, or on its checkout. */
  where: { quick: true } | { projectId: string; useWorktree: boolean };
  agent: string;
  model: string;
  effort?: string | null;
  mode?: string | null;
  /** The agent account it starts on (#980), one the options listed. Absent: the project's default, then the agent's. */
  account?: string | null;
  /** Start a new worktree from a specific base ref (PRO-629). Mutually exclusive with `checkoutBranch`/`checkoutPr`. */
  baseRef?: string | null;
  /** Start a new worktree checking out an existing branch (PRO-629). */
  checkoutBranch?: string | null;
  /** Start a new worktree checking out an open PR by number (PRO-629). */
  checkoutPr?: number | null;
  title?: string;
  text: string;
  attachments?: AttachmentInput[];
  /** Initial image attachments (PRO-629; combined with `attachments`, max 8 items / 5 MiB decoded). */
  images?: AttachmentInput[];
  /** Linked issue reference from GitHub, Linear, or Jira (PRO-636, requires `issuesPipeline: 1`). */
  issue?: NewSessionIssueRef | null;
  /** What the Auto PR sheet says for it, empty where nobody touched it; absent where the sheet is not offered, and nothing is started. */
  autoPr?: AutoPrChoice;
}

// ---------------------------------------------------------------------------
// Phase 1 Phone RPC Wire Types (PRO-629, PRO-630, PRO-631, PRO-633)
// ---------------------------------------------------------------------------

/** PRO-629: Tab returned by `session.reopenTab` and `session.addTab`. */
export interface LifecycleTabInfo {
  id: string;
  title: string | null;
  harness: string;
  model: string;
  effort: string | null;
  permissionMode: string;
  status: string;
  modified: string;
}

export interface SessionDeletePreflight {
  /** Lower bound from hosts that count scratch files, including moved quick chats. */
  scratchFiles?: number;
  sessionId: string;
  unpushedCommits: number;
  openPrUrl: string | null;
  dirtyFiles: number;
  isWorktree: boolean;
}

export interface AddTabInput {
  harness: string;
  model?: string;
  effort?: string | null;
  permissionMode?: string | null;
  account?: string | null;
}

export type SessionRenameResult =
  | { done: true; sessionId: string; title: string }
  | { done: false; message: string; code?: string };

export type SessionStatusResult =
  | { done: true; sessionId: string; manualStatus: ManualStatus | null }
  | { done: false; message: string; code?: string };

export type SessionArchivedResult =
  | { done: true; sessionId: string; archived: boolean }
  | { done: false; message: string; code?: string };

export type SessionDeletePreflightResult =
  | { ok: true; preflight: SessionDeletePreflight }
  | { ok: false; message: string; code?: string };

export type SessionDeleteResult =
  | { done: true; sessionId: string; deleted: true }
  | { done: false; message: string; code?: string };

export type TabRenameResult =
  | { done: true; sessionId: string; tabId: string; title: string | null }
  | { done: false; message: string; code?: string };

export type TabLifecycleResult =
  | { done: true; sessionId: string; tab: LifecycleTabInfo }
  | { done: false; message: string; code?: string };

/** PRO-630: Fuzzy worktree-relative file match (`session.files`). */
export interface SessionFileHit {
  path: string;
  name: string;
  score: number;
}

/** PRO-630: Harness slash command (`session.commands`). */
export interface SessionSlashCommand {
  name: string;
  description: string;
  argumentHint?: string;
  source: string;
}

/** PRO-630: Harness subagent (`session.commands`). */
export interface SessionSubagent {
  name: string;
  description: string;
  source: string;
}

export interface SessionCommandsResult {
  harness: string;
  commands: SessionSlashCommand[];
  subagents: SessionSubagent[];
}

/** PRO-630: Personal or organization prompt snippet (`snippets.list` / `snippets.save`). */
export interface HostSnippet {
  id: string;
  name: string;
  keyword: string;
  body: string;
  scope: "personal" | "organization";
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SaveHostSnippetInput {
  id?: string | null;
  name: string;
  keyword?: string;
  body: string;
}

export type SaveSnippetResult =
  | { saved: true; snippet: HostSnippet }
  | { saved: false; message: string; code?: string };

/** PRO-630: One of the 5 Favourite Model Loadout slots (`models.loadouts`). */
export interface ModelLoadoutSlot {
  slot: number;
  agent: string;
  model: string;
  effort: string | null;
  fast: boolean;
}

export type QueuedMutationResult =
  | { done: true; queue: MessageQueue }
  | { done: false; message: string; code?: string };

export type SendQueuedNowResult =
  | { done: true; queued: boolean; queue: MessageQueue }
  | { done: false; message: string; code?: string };

export type FastModeResult =
  | { done: true; sessionId: string; tabId: string; enabled: boolean; fastMode: boolean | null; requestedFastMode: boolean | null }
  | { done: false; message: string; code?: string };

/** PRO-631: Changed file metadata within a turn checkpoint (`session.checkpoints`). */
export interface TurnCheckpointFile {
  path: string;
  oldPath?: string | null;
  status: string;
  additions: number;
  deletions: number;
  binary?: boolean;
}

/** PRO-631: Per-turn checkpoint summary (`session.checkpoints`). */
export interface TurnCheckpointSummary {
  seq: number;
  number: number;
  reviewed: boolean;
  undone: boolean;
  restored: boolean;
  canRestoreUndo: boolean;
  fileCount: number;
  files: TurnCheckpointFile[];
  expiresIn: number | null;
  unavailableReason: string | null;
}

/** PRO-631: Worktree-confined media preview (`session.mediaPreview`). */
export type MediaPreviewResult =
  | { ok: true; path: string; mediaType: string; sizeBytes: number; data: string; uri: string; stream?: MediaStream }
  | { ok: false; message: string; code?: string };

export type MediaPreviewThumbnailResult =
  | { ok: true; path: string; mediaType: string; sizeBytes: number; uri: string }
  | { ok: false; message: string; code?: string; unsupported?: boolean; unavailable?: boolean; sizeBytes?: number };

export interface MediaPreviewOptions {
  onStream?: (preview: { path: string; mediaType: string; sizeBytes: number; uri: string; stream: MediaStream }) => void;
  allowDocuments?: boolean;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}

/** PRO-631: Ephemeral side question request/result (`sideQuestion.ask`). */
export interface AskSideQuestionInput {
  sessionId: string;
  tabId: string;
  question: string;
  contextSummary?: string | null;
  model?: string | null;
  requestId?: string | null;
}

export interface SideQuestionAnswer {
  requestId: string;
  answer: string;
  harness: string;
  model: string;
  durationMs: number;
}

export type SideQuestionResult =
  | { ok: true; response: SideQuestionAnswer }
  | { ok: false; message: string; code?: string };

export type TurnUndoResult =
  | { ok: true; overlap: string[]; token: string; undone: boolean; canRestoreUndo: boolean }
  | { ok: false; message: string; code?: string };

export type TurnRestoreResult =
  | { ok: true; overlap: string[]; token: string; restored: boolean }
  | { ok: false; message: string; code?: string };

export type ResetBoundary = "beforeTurn" | "afterTurn";
export type RewindStrategy = "nativeJsonl" | "freshSession" | "contextHandoff" | "none";

export interface ResetPreviewFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface ResetChatPreview {
  canRevertFiles: boolean;
  unavailableReason: string | null;
  files: ResetPreviewFile[];
  overlap: string[];
  overlapToken: string | null;
  isRunning: boolean;
  rewindStrategy: RewindStrategy;
}

export type ResetChatPreviewResult =
  | { ok: true; preview: ResetChatPreview }
  | { ok: false; message: string; code?: string };

export interface ResetChatInput {
  endSeq?: number | null;
  boundary?: ResetBoundary;
  resetFiles?: boolean;
  confirm?: string | null;
}

export type ResetChatResult =
  | { done: true; reset: true; warning: string | null }
  | { done: false; message: string; code?: string };

export type ForkInto = "tab" | "session";

export type ForkSessionResult =
  | { done: true; sessionId: string; tabId: string; title: string; into: ForkInto; note: string | null }
  | { done: false; message: string; code?: string };

/** PRO-633: Session-scoped standalone shell terminal (`pty.*`). Never includes host cwd. */
export interface ShellTerminalTab {
  tabId: string;
  title: string;
  shell: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode: number | null;
}

export interface SpawnShellTerminalInput {
  title?: string | null;
  cols?: number;
  rows?: number;
}

export type SpawnShellTerminalResult =
  | { done: true; sessionId: string; tab: ShellTerminalTab }
  | { done: false; message: string; code?: string };

export type ResizeShellTerminalResult =
  | { done: true; sessionId: string; tabId: string; cols: number; rows: number }
  | { done: false; message: string; code?: string };

export type RenameShellTerminalResult =
  | { done: true; sessionId: string; tabId: string; title: string }
  | { done: false; message: string; code?: string };
/** A session the Mac started. `sendError`: its first message was not sent, and the session is there to retry in. */
export type NewSessionResult =
  | { created: true; sessionId: string; tabId: string; title: string; native: boolean; queued?: boolean; sendError?: string }
  | { created: false; message: string };
/** This Mac's settings a phone shows and may change (extended with hostAdmin fields in PRO-641). */
export interface MacSettings {
  nativeCodex: boolean;
  defaultAgent?: string | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  dataPrivacyMode?: boolean;
  dataPrivacyManaged?: boolean;
}

/** What a person chooses for a session's Auto PR; what is absent follows its project. */
export interface AutoPrChoice { on?: boolean; resolveConflicts?: boolean; autoMerge?: boolean }

/** Auto PR of a session, or of one about to start (`session.autoPr`), as `auto_pr::View` on the Mac says it. */
export interface AutoPrView {
  /** Why it cannot be used here. */
  unavailable?: string;
  on: boolean;
  resolveConflicts: boolean;
  autoMerge: boolean;
  /** Why "Merge pull request" cannot be changed. */
  mergeLocked?: string;
  /** A run is there, and its switches are the ones shown. */
  running: boolean;
  /** What it is doing now. */
  note?: string;
}

export function isAutoPrView(value: unknown): value is AutoPrView {
  const view = value as Partial<AutoPrView> | null;
  return !!view && typeof view.on === "boolean" && typeof view.resolveConflicts === "boolean" && typeof view.autoMerge === "boolean" && typeof view.running === "boolean"
    && [view.unavailable, view.mergeLocked, view.note].every((text) => text === undefined || typeof text === "string");
}

export class HostApi {
  private readonly clientId = `mobile-${Crypto.randomUUID()}`;

  private capabilities?: Promise<HostFeatures>;
  private cachedStatus?: Promise<HostStatus | null>;
  private featureListeners = new Set<() => void>();
  private botListeners = new Set<() => void>();
  private swarmListeners = new Set<() => void>();
  private runsListeners = new Set<() => void>();
  private settingsListeners = new Set<() => void>();
  private notesListeners = new Set<(sessionId: string) => void>();
  private lists = new Map<string, { version: string; value: unknown }>();
  private pendingLists = new Map<string, Promise<{ value: unknown; notModified: boolean }>>();
  private cachedSummaries: { source: unknown; value: SessionSummary[] } | null = null;

  constructor(private readonly connection: HostConnection) {
    // What the Mac offers comes from its background runtime, which an update
    // replaces while the phone stays connected (#730).
    connection.onEvent((event) => {
      if (event.method === "sync.capabilitiesChanged") this.featuresChanged();
      if (event.method === "bots.changed") for (const listener of [...this.botListeners]) listener();
      if (event.method === "swarm.changed") for (const listener of [...this.swarmListeners]) listener();
      if (event.method === "runs.changed") for (const listener of [...this.runsListeners]) listener();
      if (event.method === "settings.changed") for (const listener of this.settingsListeners) listener();
      if (event.method === "chat.changed") {
        const worktreeId = (event.params as { worktreeId?: unknown } | null)?.worktreeId;
        if (typeof worktreeId === "string" && worktreeId.length > 0) {
          for (const listener of [...this.notesListeners]) listener(worktreeId);
        }
      }
    });
  }

  onNotesChanged(listener: (sessionId: string) => void): () => void {
    this.notesListeners.add(listener);
    return () => { this.notesListeners.delete(listener); };
  }

  onSettingsChanged(listener: () => void): () => void {
    this.settingsListeners.add(listener);
    return () => { this.settingsListeners.delete(listener); };
  }

  /** Subscribes to coalesced `swarm.changed` invalidation notifications (PRO-639). */
  onSwarmChanged(listener: () => void): () => void {
    this.swarmListeners.add(listener);
    return () => { this.swarmListeners.delete(listener); };
  }

  /** Subscribes to coalesced `runs.changed` invalidation notifications (PRO-639). */
  onRunsChanged(listener: () => void): () => void {
    this.runsListeners.add(listener);
    return () => { this.runsListeners.delete(listener); };
  }

  resetConnection(hostChanged = false): void {
    if (hostChanged) { this.lists = new Map(); this.pendingLists = new Map(); this.cachedSummaries = null; }
    this.featuresChanged();
  }

  /**
   * Called whenever what the Mac offers may have changed: on each new
   * connection, and when the Mac says its runtime changed (#730). Read
   * `features()` again then: a feature it no longer names is hidden, and
   * one it now names is offered, without restarting the app.
   */
  onFeaturesChanged(listener: () => void): () => void {
    this.featureListeners.add(listener);
    return () => { this.featureListeners.delete(listener); };
  }

  private featuresChanged(): void {
    this.capabilities = undefined;
    this.cachedStatus = undefined;
    for (const listener of [...this.featureListeners]) listener();
  }

  /**
   * Protocol identity and paired device scope (`status.get`).
   * Cached per connection and cleared whenever the connection resets.
   */
  status(): Promise<HostStatus | null> {
    if (this.cachedStatus) return this.cachedStatus;
    const pending = this.connection.request<unknown>("status.get")
      .then((result) => (result.ok ? readHostStatus(result.value) : null))
      .catch((cause) => {
        if (this.cachedStatus === pending) this.cachedStatus = undefined;
        throw cause;
      });
    this.cachedStatus = pending;
    return pending;
  }

  /** Paired device scope (`"driver"`, `"viewer"`, or `"session"`), or `null` if unavailable. */
  async deviceScope(): Promise<DeviceScope | null> {
    return (await this.status())?.deviceScope ?? null;
  }

  /** Whether this paired phone has Driver authority for mutating RPCs (`git.stage`, `git.unstage`, `git.commit`, `chat.promoteToAgent`). */
  async canDrive(): Promise<boolean> {
    return (await this.deviceScope()) === "driver";
  }

  /** The path requests go over right now; null while disconnected. */
  transport(): "direct" | "relay" | null {
    return this.connection.transport();
  }

  /** Whether the Mac reassembles fragments, which also means it sizes transcript pages to the connection (#669). */
  reassemblesFragments(): Promise<boolean> {
    return this.connection.reassemblesFragments();
  }

  features(): Promise<HostFeatures> {
    if (this.capabilities) return this.capabilities;
    const pending = this.connection.request<HostFeatures>("sync.capabilities")
      .then((result) => result.ok ? result.value : {})
      .catch((cause) => { if (this.capabilities === pending) this.capabilities = undefined; throw cause; });
    this.capabilities = pending;
    return pending;
  }

  private async listWithStatus(method: string, params: Record<string, unknown> = {}): Promise<{ value: unknown; notModified: boolean }> {
    const key = JSON.stringify([method, params]);
    const pending = this.pendingLists.get(key);
    if (pending) return pending;
    const cache = this.lists;
    const requests = this.pendingLists;
    const task = (async (): Promise<{ value: unknown; notModified: boolean }> => {
      const supported = (await this.features()).conditionalLists === 1;
      if (cache !== this.lists) return { value: null, notModified: false };
      const previous = cache.get(key);
      const result = await this.connection.request<Record<string, unknown>>(method, supported && previous ? { ...params, version: previous.version } : params);
      if (!result.ok) return { value: null, notModified: false };
      if (result.value.notModified === true) return { value: previous?.value ?? null, notModified: true };
      if (supported && typeof result.value.version === "string") cache.set(key, { version: result.value.version, value: result.value });
      return { value: result.value, notModified: false };
    })();
    requests.set(key, task);
    try { return await task; } finally { requests.delete(key); }
  }

  private async list(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return (await this.listWithStatus(method, params)).value;
  }

  /**
   * The version the last `method` list read carried, so it can be kept
   * across launches (#1283); null when there is none.
   */
  listVersion(method: string, params: Record<string, unknown> = {}): string | null {
    return this.lists.get(JSON.stringify([method, params]))?.version ?? null;
  }

  /**
   * A list kept from an earlier launch, with the version it was read at:
   * the first read after a launch asks for it only if it changed (#1283).
   * A list already read on this connection is not replaced.
   */
  rememberList(method: string, params: Record<string, unknown>, version: string, value: Record<string, unknown>): void {
    const key = JSON.stringify([method, params]);
    if (!this.lists.has(key)) {
      const stored = { ...value, version };
      this.lists.set(key, { version, value: stored });
      if (method === "sessions.summaries" && Array.isArray(value.sessions) && value.sessions.every(isSessionSummary)) {
        this.cachedSummaries = { source: stored, value: value.sessions };
      }
    }
  }

  async syncTranscript(sessionId: string, tabId: string, cursor?: SyncCursor): Promise<SyncPage> {
    const result = await this.connection.request<unknown>("session.sync", { sessionId, tabId, ...(cursor ? { cursor } : {}) });
    if (!result.ok) throw new Error(result.refusal.message);
    return checkSyncPage(result.value, sessionId, tabId, cursor);
  }

  /**
   * Asks the Mac to send the newest part of its most recently active
   * conversations (#1283), from `known` where the phone keeps them; or, with
   * `enabled` false, to stop. Only to a Mac that names `prefetch`. False when
   * it was not asked or did not start. `open` names the conversations on
   * screen, which read for themselves, to a Mac that names `prefetchOpen`
   * (#1337): it sends none of them, so no page is sent only to be dropped.
   * It is named even when empty: the Mac then takes it as the whole list,
   * not a guess from what was read a moment ago (#1381).
   */
  async prefetch(enabled: boolean, known: { sessionId: string; tabId: string; cursor: SyncCursor }[] = [], open: { sessionId: string; tabId: string }[] = []): Promise<boolean> {
    const features = await this.features();
    if (features.prefetch !== 1) return false;
    const named = enabled ? { known, ...(features.prefetchOpen === 1 ? { open } : {}) } : {};
    const result = await this.connection.request<{ enabled?: unknown }>("sync.prefetch", { enabled, ...named });
    return result.ok && result.value?.enabled === true;
  }

  /**
   * The conversations a prefetch started now would send (#1339), so the
   * phone names its checkpoints for those, among more it keeps than it can
   * name. Empty from a Mac that does not name `prefetchTargets`, or when the
   * Mac could not say: the prefetch then goes ahead from the newest saved.
   */
  async prefetchTargets(): Promise<{ sessionId: string; tabId: string }[]> {
    const features = await this.features();
    if (features.prefetchTargets !== 1) return [];
    const result = await this.connection.request<{ targets?: unknown }>("sync.prefetchTargets", {});
    const targets = result.ok ? result.value?.targets : undefined;
    if (!Array.isArray(targets)) return [];
    return targets.filter((target): target is { sessionId: string; tabId: string } =>
      typeof target?.sessionId === "string" && typeof target.tabId === "string").map(({ sessionId, tabId }) => ({ sessionId, tabId }));
  }

  /** Some session changed on the Mac: it does not say which. */
  onSessionsChanged(listener: () => void): () => void {
    return this.connection.onEvent((event) => { if (event.method === "sessions.changed") listener(); });
  }

  /** Each conversation a prefetch sends, as the page `session.sync` would have read from `after` (#1283). */
  onPrefetched(listener: (prefetched: Prefetched) => void): () => void {
    return this.connection.onEvent((event) => {
      if (event.method !== "session.prefetch") return;
      const params = event.params as { sessionId?: unknown; tabId?: unknown; after?: unknown; page?: unknown } | null;
      if (typeof params?.sessionId !== "string" || typeof params.tabId !== "string" || (params.after != null && !isSyncCursor(params.after))) return;
      const after = params.after == null ? undefined : params.after as SyncCursor;
      try {
        const page = checkSyncPage(params.page, params.sessionId, params.tabId, after);
        if (!page.deleted) listener({ sessionId: params.sessionId, tabId: params.tabId, after, page });
      } catch { /* Not a page the phone can keep: the conversation reads for itself when it opens. */ }
    });
  }

  /** What the computer calls itself (PRO-87). Null from a desktop that predates the question, or when it has no name to give. */
  async describe(): Promise<string | null> {
    return (await this.describeHost())?.name ?? null;
  }

  /**
   * What the computer says of itself: its name (PRO-87), and since PRO-359
   * whether a TerminalX window runs there and its OS. A machine with no
   * window is a headless server. Null when it would not answer; a field an
   * older computer does not send is null.
   */
  async describeHost(): Promise<HostDescription | null> {
    const result = await this.connection.request<unknown>("host.describe");
    if (!result.ok) return null;
    const value = result.value as { name?: unknown; hasWindow?: unknown; platform?: unknown } | null;
    return {
      name: typeof value?.name === "string" ? value.name : null,
      hasWindow: typeof value?.hasWindow === "boolean" ? value.hasWindow : null,
      platform: typeof value?.platform === "string" && /^[a-z0-9_-]{1,32}$/.test(value.platform) ? value.platform : null,
    };
  }

  /** Ask the computer to drop this phone from its paired devices. Best effort: true only when it said it did. */
  async forgetPairing(): Promise<boolean> {
    const result = await this.connection.request<unknown>("pairing.forget");
    return result.ok && (result.value as { forgotten?: unknown } | null)?.forgotten === true;
  }

  private parseSummaries(value: unknown): SessionSummary[] | null {
    if (!value || typeof value !== "object") return null;
    if (this.cachedSummaries && this.cachedSummaries.source === value) return this.cachedSummaries.value;
    const raw = (value as { sessions?: unknown }).sessions;
    if (!Array.isArray(raw)) return null;
    const parsed = raw.filter(isSessionSummary);
    this.cachedSummaries = { source: value, value: parsed };
    return parsed;
  }

  async summaries(options?: { includeArchived?: boolean }): Promise<SessionSummary[] | null> {
    const params = await this.summariesParams(options);
    return this.parseSummaries(await this.list("sessions.summaries", params));
  }

  /** Like `summaries()`, plus whether the host answered `{ notModified: true }`. */
  async summariesWithStatus(options?: { includeArchived?: boolean }): Promise<{ notModified: true; sessions: SessionSummary[] | null } | { notModified: false; sessions: SessionSummary[] | null }> {
    const params = await this.summariesParams(options);
    const { value, notModified } = await this.listWithStatus("sessions.summaries", params);
    return { notModified, sessions: this.parseSummaries(value) };
  }

  private async summariesParams(options?: { includeArchived?: boolean }): Promise<Record<string, unknown>> {
    if (!options?.includeArchived) return {};
    return (await this.features()).sessionLifecycle === 1 ? { includeArchived: true } : {};
  }

  async tail(sessionId: string, tabId: string, before?: number): Promise<{ events: AgentEvent[]; hasMore: boolean }> {
    // Load the newest turns first and page backwards. Older Macs do not bound
    // transcript bytes, so asking for many tool-heavy turns can close the
    // socket: one turn at a time from those. A Mac that reassembles fragments
    // holds each page to what the connection carries (#669), so it is asked
    // for several turns a page (#1283).
    const limit = await this.reassemblesFragments().catch(() => false) ? EARLIER_TURNS : 1;
    const result = await this.connection.request<unknown>("session.tail", { sessionId, tabId, ...(before === undefined ? {} : { before }), limit });
    if (!result.ok) throw new Error(result.refusal.message);
    const value = result.value as { events?: unknown; hasMore?: unknown };
    if (!Array.isArray(value?.events) || !value.events.every(isAgentEvent) || typeof value.hasMore !== "boolean" || (value.hasMore && !value.events.length)) {
      throw new Error("The computer returned an invalid transcript page. Try loading it again.");
    }
    return { events: value.events, hasMore: value.hasMore };
  }

  async messageQueue(sessionId: string, tabId: string): Promise<MessageQueue> {
    const result = await this.connection.request<MessageQueue>("session.messageQueue", { sessionId, tabId });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  async markRead(sessionId: string, tabId: string): Promise<void> {
    const result = await this.connection.request("session.markRead", { sessionId, tabId });
    if (!result.ok) throw new Error(result.refusal.message);
  }

  subscribeSession(tabId: string, listener: (event: AgentEvent) => void, ready?: () => void): () => void {
    return this.connection.subscribe("session.subscribe", { tabId }, (result) => {
      if (result && typeof result === "object" && "subscriptionId" in result) ready?.();
      const event = result && typeof result === "object" && "event" in result ? (result as { event?: unknown }).event : result;
      if (isAgentEvent(event) && event.tabId === tabId) listener(event);
    });
  }

  async listNotes(sessionId: string): Promise<ChatNote[]> {
    const value = await this.list("chat.list", { worktreeId: sessionId, limit: 100 }) as { messages?: unknown } | null;
    const messages = value?.messages;
    return Array.isArray(messages) ? messages.flatMap(readNote).sort((left, right) => left.createdAt - right.createdAt) : [];
  }

  /**
   * `messageId` names the draft (#675): sending it again after a lost reply
   * gets the Mac's first reply instead of a second note or prompt. An older
   * Mac refuses the field, so it is sent only to one that reports `sendIds`.
   */
  async postNote(sessionId: string, text: string, messageId?: string): Promise<PostNoteResult> {
    const result = await this.connection.request<{ status?: unknown; message?: unknown }>("chat.post", { worktreeId: sessionId, body: text, ...await this.messageId(messageId) });
    if (!result.ok) return { sent: false, message: result.refusal.message };
    if (result.value.status === "sent" && isChatNote(result.value.message)) return { sent: true, note: result.value.message };
    return { sent: false, message: "The host did not add this note." };
  }

  /**
   * Promote 1–20 session notes to a tab's agent (`chat.promoteToAgent`, driver-only).
   * Wire shape: `{ worktreeId, tabId, messageIds, attachments? }` -> `{ status: "sent", queued: boolean }`.
   */
  async promoteNotes(
    sessionId: string,
    tabId: string,
    messageIds: string[],
    attachments: AttachmentInput[] = [],
    uploadedAttachments: UploadedAttachmentRef[] = [],
  ): Promise<PromoteNotesResult> {
    if (messageIds.length === 0) {
      return { sent: false, message: "Select at least one note to promote.", code: "invalid_params" };
    }
    if (messageIds.length > MAX_PROMOTE_NOTES) {
      return { sent: false, message: `You can promote at most ${MAX_PROMOTE_NOTES} notes at a time.`, code: "invalid_params" };
    }
    if (new Set(messageIds).size !== messageIds.length) {
      return { sent: false, message: "Promotion selection contains duplicate notes.", code: "invalid_params" };
    }
    const result = await this.connection.request<{ status?: unknown; queued?: unknown }>("chat.promoteToAgent", {
      worktreeId: sessionId,
      tabId,
      messageIds,
      ...(attachments.length ? { attachments } : {}),
      ...(uploadedAttachments.length ? { uploadedAttachments } : {}),
    });
    if (!result.ok) return { sent: false, message: result.refusal.message, code: result.refusal.code };
    if (result.value?.status === "sent" && typeof result.value.queued === "boolean") {
      return { sent: true, queued: result.value.queued };
    }
    return { sent: false, message: "The host did not promote these notes." };
  }

  /**
   * `messageId`: as for `postNote`. `autoPr`: the message is from a chat box
   * that shows the Auto PR menu (so its Mac names it), and may start what the
   * menu says; a message a button sends never does.
   */
  async sendSession(
    tabId: string,
    text: string,
    attachments: AttachmentInput[] = [],
    messageId?: string,
    autoPr = false,
    uploadedAttachments: UploadedAttachmentRef[] = [],
  ): Promise<SendResult> {
    const result = await this.connection.request<{ status?: unknown; queued?: unknown }>("session.send", {
      tabId,
      text,
      ...(attachments.length ? { attachments } : {}),
      ...(uploadedAttachments.length ? { uploadedAttachments } : {}),
      ...await this.messageId(messageId),
      // Asked of the Mac that takes it: a message held while offline can meet an older one, which refuses what it does not know.
      ...(autoPr && (await this.features()).autoPr === 1 ? { autoPr: true } : {}),
    });
    if (!result.ok) return { sent: false, message: result.refusal.message, code: result.refusal.code };
    if (result.value.status === "sent" && typeof result.value.queued === "boolean") return { sent: true, queued: result.value.queued };
    return { sent: false, message: "The host did not send this message to the agent." };
  }

  /** Whether this computer supports chunked, resumable mobile uploads (`resumableUploads: 1`). */
  async hasResumableUploads(): Promise<boolean> {
    return (await this.features()).resumableUploads === 1;
  }

  /** Whether this computer supports lightweight host-extracted video thumbnails (`videoThumbnails: 1`). */
  async hasVideoThumbnails(): Promise<boolean> {
    return (await this.features()).videoThumbnails === 1;
  }

  async attachmentUploadInit(params: {
    sessionId: string;
    uploadId?: string;
    name: string;
    mediaType: string;
    totalBytes: number;
  }): Promise<AttachmentUploadInitResult> {
    const result = await this.connection.request<Record<string, unknown>>("attachments.uploadInit", {
      sessionId: params.sessionId,
      ...(params.uploadId ? { uploadId: params.uploadId } : {}),
      name: params.name,
      mediaType: params.mediaType,
      totalBytes: params.totalBytes,
    });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    const v = result.value;
    if (
      typeof v?.uploadId !== "string"
      || typeof v.receivedBytes !== "number"
      || typeof v.totalBytes !== "number"
      || typeof v.chunkBytes !== "number"
    ) {
      throw new HostRefusal("The computer returned an invalid upload initialization response.", "invalid_response");
    }
    return {
      uploadId: v.uploadId,
      receivedBytes: v.receivedBytes,
      totalBytes: v.totalBytes,
      chunkBytes: v.chunkBytes,
      alreadyComplete: v.alreadyComplete === true,
    };
  }

  async attachmentUploadChunk(params: {
    sessionId: string;
    uploadId: string;
    offset: number;
    data: string;
  }): Promise<AttachmentUploadChunkResult> {
    const result = await this.connection.request<Record<string, unknown>>("attachments.uploadChunk", params);
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code, result.refusal.data);
    const v = result.value;
    if (
      typeof v?.uploadId !== "string"
      || typeof v.receivedBytes !== "number"
      || typeof v.totalBytes !== "number"
    ) {
      throw new HostRefusal("The computer returned an invalid upload chunk acknowledgement.", "invalid_response");
    }
    return {
      uploadId: v.uploadId,
      receivedBytes: v.receivedBytes,
      totalBytes: v.totalBytes,
      complete: v.complete === true,
    };
  }

  async attachmentUploadFinish(params: {
    sessionId: string;
    uploadId: string;
  }): Promise<AttachmentUploadFinishResult> {
    const result = await this.connection.request<Record<string, unknown>>("attachments.uploadFinish", params);
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code, result.refusal.data);
    const v = result.value;
    if (
      typeof v?.uploadId !== "string"
      || typeof v.name !== "string"
      || typeof v.mediaType !== "string"
      || typeof v.sizeBytes !== "number"
    ) {
      throw new HostRefusal("The computer did not confirm the finished upload.", "invalid_response");
    }
    return {
      uploadId: v.uploadId,
      name: v.name,
      mediaType: v.mediaType,
      sizeBytes: v.sizeBytes,
    };
  }

  async attachmentUploadCancel(params: {
    sessionId: string;
    uploadId: string;
  }): Promise<{ cancelled: boolean }> {
    const result = await this.connection.request<{ cancelled?: unknown }>("attachments.uploadCancel", params);
    if (!result.ok) return { cancelled: false };
    return { cancelled: result.value?.cancelled === true };
  }

  /** Auto PR of a session; null from a Mac that does not name `autoPr`. */
  async autoPr(sessionId: string): Promise<AutoPrView | null> {
    return this.readAutoPr({ sessionId });
  }

  /** The same for a session about to start in `projectId`, on a branch of its own or on the checkout. */
  async autoPrForNew(projectId: string, useWorktree: boolean): Promise<AutoPrView | null> {
    return this.readAutoPr({ projectId, useWorktree });
  }

  /** Changes what `set` names, on the Mac and every phone; how it then stands. */
  async setAutoPr(sessionId: string, set: AutoPrChoice): Promise<AutoPrView | null> {
    return this.readAutoPr({ sessionId, set });
  }

  private async readAutoPr(params: Record<string, unknown>): Promise<AutoPrView | null> {
    if ((await this.features()).autoPr !== 1) return null;
    const result = await this.connection.request<unknown>("session.autoPr", params);
    if (!result.ok) throw new Error(result.refusal.message);
    return isAutoPrView(result.value) ? result.value : null;
  }

  /** Waits for the connection while the phone reconnects (`RESUME_REQUEST_WAIT_MS` unless said); true once it is up (#1290). */
  awaitConnected(milliseconds?: number): Promise<boolean> {
    return this.connection.awaitConnected(milliseconds);
  }

  private async messageId(messageId: string | undefined): Promise<{ clientMessageId?: string }> {
    if (!messageId) return {};
    return (await this.features()).sendIds === 1 ? { clientMessageId: messageId } : {};
  }

  /** Whether this Mac pins and unpins from the phone, and says which cloud projects it pinned (`pin`, #1403). */
  async pins(): Promise<boolean> {
    return (await this.features()).pin === 1;
  }

  /** Pin or unpin a session as the Mac's sidebar does; the list moves once the Mac has confirmed it (`pin`). */
  async setPinned(sessionId: string, pinned: boolean): Promise<ControlResult> {
    return this.control("sessions.pin", { sessionId, pinned });
  }

  /**
   * The cloud projects the Mac pinned, by organization, each by its
   * repository identity (`pin`). Empty from a Mac that does not name `pin`;
   * null when the Mac would not say, so what was shown stays.
   */
  async cloudPins(): Promise<Record<string, string[]> | null> {
    if (!await this.pins()) return {};
    const result = await this.connection.request<{ orgs?: unknown }>("cloud.pins", {});
    if (!result.ok) return null;
    return readCloudPins(result.value?.orgs);
  }

  /** Pin or unpin a cloud project on the Mac, as its sidebar's "Pin project" does (`pin`). */
  async setCloudPinned(orgId: string, identity: string, pinned: boolean): Promise<ControlResult> {
    return this.control("cloud.pin", { orgId, identity, pinned });
  }

  /** Whether this Mac takes the session controls; an older one offers sending and answering only. */
  async sessionControls(): Promise<boolean> {
    return (await this.features()).sessionControls === 1;
  }

  async tabControls(sessionId: string, tabId: string): Promise<TabControls | null> {
    const result = await this.connection.request<TabControls>("session.tab", { sessionId, tabId });
    return result.ok && typeof result.value?.harness === "string" ? result.value : null;
  }

  /** The Mac's models, as its own pickers list them; `refresh` asks the agents again. */
  async models(refresh = false): Promise<ModelInfo[]> {
    const result = await this.connection.request<ModelInfo[]>("models.list", refresh ? { refresh } : {});
    return result.ok && Array.isArray(result.value) ? result.value.filter((model) => typeof model?.id === "string" && typeof model.harness === "string") : [];
  }

  async stop(sessionId: string, tabId: string): Promise<ControlResult> {
    return this.control("session.stop", { sessionId, tabId });
  }

  /** Escape, as the agent takes it: the running turn ends and the agent stays. */
  /** An image a prompt in this session carried, as a data or local cache URI; supports chunked transfer for any image size (`promptImages`). */
  async promptImage(sessionId: string, tabId: string, path: string): Promise<{ uri: string } | { error: string }> {
    type ChunkPayload = { mediaType?: unknown; data?: unknown; sizeBytes?: unknown; nextOffset?: unknown; hasMore?: unknown };
    const first = await this.connection.request<ChunkPayload>("session.image", { sessionId, tabId, path });
    if (!first.ok) return { error: first.refusal.message };
    const value = first.value;
    if (typeof value?.mediaType !== "string" || typeof value.data !== "string") {
      return { error: "The computer sent no image." };
    }
    if (value.hasMore !== true) {
      return { uri: `data:${value.mediaType};base64,${value.data}` };
    }
    const assembled = await reassembleChunkedMedia(
      value.mediaType,
      value.data,
      value.nextOffset,
      async (offset) => {
        const next = await this.connection.request<ChunkPayload>("session.image", { sessionId, tabId, path, offset });
        if (!next.ok) return { ok: false as const, message: next.refusal.message };
        return { ok: true as const, value: next.value };
      },
    );
    if (!assembled.ok) return { error: assembled.message };
    return { uri: assembled.uri };
  }

  /** Closes a tab as the desktop's tab strip does: its agent stops, its history stays on the Mac (`closeTab`). */
  async closeTab(sessionId: string, tabId: string): Promise<ControlResult> {
    return this.control("session.closeTab", { sessionId, tabId });
  }

  async interrupt(sessionId: string, tabId: string): Promise<ControlResult> {
    return this.control("session.interrupt", { sessionId, tabId });
  }

  async setModel(sessionId: string, tabId: string, model: string): Promise<ControlResult> {
    return this.control("session.setModel", { sessionId, tabId, model });
  }

  /** `null`: the agent's own default effort. */
  async setEffort(sessionId: string, tabId: string, effort: string | null): Promise<ControlResult> {
    return this.control("session.setEffort", { sessionId, tabId, effort });
  }

  async setMode(sessionId: string, tabId: string, mode: string): Promise<ControlResult> {
    return this.control("session.setMode", { sessionId, tabId, mode });
  }

  /** "Resend last prompt": the prompt the agent never received, as it was sent. */
  async resendUnsent(sessionId: string, tabId: string): Promise<SendResult> {
    const result = await this.connection.request<{ queued?: unknown }>("session.resendUnsent", { sessionId, tabId });
    if (!result.ok) return { sent: false, message: result.refusal.message, code: result.refusal.code };
    return typeof result.value?.queued === "boolean" ? { sent: true, queued: result.value.queued } : { sent: false, message: "The host did not send the prompt again." };
  }

  async prepareContinuation(sessionId: string, tabId: string): Promise<ContinuationContext> {
    const result = await this.connection.request<ContinuationContext>("session.prepareContinuation", { sessionId, tabId });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  async continueInNewTab(sessionId: string, tabId: string, tab: NewTabSettings, prompt: string): Promise<ContinueResult> {
    const result = await this.connection.request<{ tab?: { id?: unknown }; delivered?: unknown; inInput?: unknown; error?: unknown }>("session.continue", { sessionId, tabId, tab, prompt });
    if (!result.ok) return { started: false, message: result.refusal.message, code: result.refusal.code };
    const id = result.value?.tab?.id;
    if (typeof id !== "string") return { started: false, message: "The host did not open the new conversation." };
    return { started: true, tabId: id, delivered: result.value.delivered === true, inInput: result.value.inInput === true, ...(typeof result.value.error === "string" ? { message: result.value.error } : {}) };
  }

  private async control(method: string, params: Record<string, unknown>): Promise<ControlResult> {
    const result = await this.connection.request<unknown>(method, params);
    return result.ok ? { done: true } : { done: false, message: result.refusal.message, code: result.refusal.code };
  }

  async respondPermission(sessionId: string, tabId: string, requestId: string, optionId: string): Promise<{ answered: true } | { answered: false; message: string }> {
    return answerOnce({ hostId: this.connection.activeHostId?.(), sessionId, tabId, requestId }, async () => {
      const result = await this.connection.request<{ status?: string }>("permission.respond", { sessionId, tabId, requestId, optionId });
      if (result.ok && result.value.status === "answered") return { answered: true };
      return { answered: false, message: result.ok ? "The host did not answer this request." : result.refusal.message };
    });
  }

  /**
   * Answer an agent's question (#979), in the desktop card's format
   * (`questionAnswers`): each question's text to its answer. `{}` skips it.
   * Only for a Mac that names `questions`. A question the Mac or another
   * device answered first comes back as the Mac's own message.
   */
  async answerQuestions(sessionId: string, tabId: string, requestId: string, answers: Record<string, string>): Promise<{ answered: true } | { answered: false; message: string }> {
    return answerOnce({ hostId: this.connection.activeHostId?.(), sessionId, tabId, requestId }, async () => {
      const result = await this.connection.request<{ status?: string }>("questions.respond", { sessionId, tabId, requestId, answers });
      if (result.ok && result.value.status === "answered") return { answered: true };
      return { answered: false, message: result.ok ? "The host did not answer this question." : result.refusal.message };
    });
  }

  /** Start the tab's agent in its terminal, as opening the desktop's terminal view does; a native Codex tab moves there for good. */
  async openTerminal(sessionId: string, tabId: string): Promise<{ opened: true } | { opened: false; message: string }> {
    const result = await this.connection.request("terminal.open", { worktreeId: sessionId, tabId });
    return result.ok ? { opened: true } : { opened: false, message: result.refusal.message };
  }

  subscribeTerminal(sessionId: string, tabId: string, listener: (value: TerminalPacket) => void): () => void {
    return this.connection.subscribe("terminal.subscribe", {
      worktreeId: sessionId,
      tabId,
      attachMode: "observe",
      client: { id: this.clientId, type: "mobile" },
      capabilities: { terminalBinaryStream: 1, mobileInputLeaseOnly: 1, writeUnavailable: 1 },
    }, (result) => {
      if (!result || typeof result !== "object") return;
      const value = result as { type?: unknown; chunk?: unknown; serialized?: unknown; cols?: unknown; rows?: unknown; error?: { message?: unknown } };
      if (typeof value.type !== "string") return;
      if (value.type === "error") { listener({ type: "error", message: typeof value.error?.message === "string" ? value.error.message : "The computer ended the terminal view." }); return; }
      const size = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 1000;
      listener({ type: value.type, ...(typeof value.chunk === "string" ? { chunk: value.chunk } : {}), ...(typeof value.serialized === "string" ? { serialized: value.serialized } : {}),
        ...(size(value.cols) && size(value.rows) ? { cols: value.cols as number, rows: value.rows as number } : {}) });
    });
  }

  /** Type into the tab's terminal; the phone holds the tab's driver lease until it releases it. Refused with the Mac's reason. */
  async queueInput(sessionId: string, tabId: string, text: string): Promise<{ accepted: true } | { accepted: false; message: string }> {
    const result = await this.connection.request("steerLease.queueInput", { worktreeId: sessionId, tabId, text });
    return result.ok ? { accepted: true } : { accepted: false, message: result.refusal.message };
  }

  async releaseInput(sessionId: string, tabId: string): Promise<void> {
    await this.connection.request("steerLease.release", { worktreeId: sessionId, tabId }).catch(() => undefined);
  }

  /** What a new session can be started with; null from a Mac that cannot start one for a phone. */
  async newSessionOptions(projectId?: string): Promise<NewSessionOptions | null> {
    const features = await this.features();
    if (features.sessionCreate !== 1) return null;
    const result = projectId && features.sessionLifecycle === 1
      ? await this.connection.request<unknown>("sessions.options", { projectId })
      : await this.connection.request<unknown>("sessions.options");
    if (!result.ok) throw new Error(result.refusal.message);
    if (!isNewSessionOptions(result.value)) throw new Error("The computer returned new-session choices this phone cannot read.");
    return result.value;
  }

  /** `messageId` names the draft (#675): starting it again after a lost reply gets the first session, not a second one. */
  async createSession(request: NewSessionRequest, messageId?: string): Promise<NewSessionResult> {
    const features = await this.features();
    if (features.sessionCreate !== 1) return { created: false, message: "Update TerminalX on this computer to start sessions from your phone." };
    const where = "quick" in request.where ? { quick: true } : { projectId: request.where.projectId, useWorktree: request.where.useWorktree };
    const issue = request.issue && features.issuesPipeline === 1
      ? {
          provider: request.issue.provider,
          id: request.issue.id,
          identifier: request.issue.identifier,
          title: request.issue.title,
          url: request.issue.url,
        }
      : undefined;
    const result = await this.connection.request<Record<string, unknown>>("sessions.create", {
      ...where,
      agent: request.agent,
      model: request.model,
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.mode ? { mode: request.mode } : {}),
      // Only a chosen account is named: a Mac without accounts refuses a field it does not know.
      ...(request.account ? { account: request.account } : {}),
      ...(request.baseRef?.trim() ? { baseRef: request.baseRef.trim() } : {}),
      ...(request.checkoutBranch?.trim() ? { checkoutBranch: request.checkoutBranch.trim() } : {}),
      ...(typeof request.checkoutPr === "number" && Number.isInteger(request.checkoutPr) && request.checkoutPr > 0 ? { checkoutPr: request.checkoutPr } : {}),
      ...(request.title?.trim() ? { title: request.title.trim() } : {}),
      text: request.text,
      ...(request.attachments?.length ? { attachments: request.attachments } : {}),
      ...(request.images?.length ? { images: request.images } : {}),
      ...(issue ? { issue } : {}),
      ...(request.autoPr && features.autoPr === 1 ? { autoPr: request.autoPr } : {}),
      ...(messageId ? { clientMessageId: messageId } : {}),
    });
    if (!result.ok) return { created: false, message: result.refusal.message };
    const value = result.value;
    if (typeof value.sessionId !== "string" || typeof value.tabId !== "string") return { created: false, message: "The computer did not say which session it started." };
    // A session started here is one of "Sessions I started or follow" for notifications (#990).
    await recordStartedSessionOn(this.connection, value.sessionId).catch(() => undefined);
    const sent = value.sent as { status?: unknown; queued?: unknown } | undefined;
    return {
      created: true,
      sessionId: value.sessionId,
      tabId: value.tabId,
      title: typeof value.title === "string" ? value.title : "New session",
      native: value.native === true,
      ...(sent && typeof sent.queued === "boolean" ? { queued: sent.queued } : {}),
      ...(typeof value.sendError === "string" ? { sendError: value.sendError } : !sent ? { sendError: "The computer did not say whether it sent the first message." } : {}),
    };
  }

  async configuration(projectId?: string): Promise<import("../../../src/types/configuration").Configuration | null> {
    if ((await this.features()).layeredConfiguration !== 1) return null;
    const result = await this.connection.request<import("../../../src/types/configuration").Configuration>("configuration.resolve", { projectId: projectId ?? null });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  /** This Mac's settings; null from a Mac that does not offer them to a phone. */
  async macSettings(): Promise<MacSettings | null> {
    if ((await this.features()).macSettings !== 1) return null;
    const result = await this.connection.request<unknown>("mac.settings");
    if (!result.ok) throw new Error(result.refusal.message);
    if (!isMacSettings(result.value)) throw new Error("The computer returned settings this phone cannot read.");
    return result.value;
  }

  /**
   * A bot or a bot's list changed on the Mac (`bots.changed`, PRO-479): read
   * what is on screen again. A Mac without `bots` never sends it.
   */
  onBotsChanged(listener: () => void): () => void {
    this.botListeners.add(listener);
    return () => { this.botListeners.delete(listener); };
  }

  private async bots(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if ((await this.features()).bots !== 1) throw new HostRefusal(BOTS_OFF, "bots_off");
    const result = await this.connection.request<unknown>(method, params);
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  /** The Bots tab: every bot, what needs you across them, and what each is doing. Null from a Mac without `bots`. */
  async botsOverview(): Promise<BotsOverview | null> {
    if ((await this.features()).bots !== 1) return null;
    const overview = readOverview(await this.bots("bots.list"));
    if (!overview) throw new Error("The computer returned bots this phone cannot read.");
    return overview;
  }

  /** A bot's home: its record, list, chats, duties and role. */
  async botHome(botId: string): Promise<BotHome> {
    const home = readHome(await this.bots("bots.home", { id: botId }));
    if (!home) throw new Error("The computer returned a bot this phone cannot read.");
    return home;
  }

  /**
   * Answer a bot's question as its owner, by one of its answers (`answer`, its
   * index on the Mac) or in your own words, to the question shown (`question`,
   * `questionKey`): the Mac records and sends it as the window does. One
   * answered meanwhile, or asked again, comes back as the Mac's refusal.
   */
  async answerBot(botId: string, number: number, reply: { answer: number } | { text: string }, question: string): Promise<BotAnswerResult> {
    const key = { hostId: this.connection.activeHostId?.(), sessionId: "", tabId: botId, requestId: JSON.stringify([number, question]) };
    let received: BotAnswerResult | null = null;
    const result = await answerOnce(key, async () => {
      received = readAnswer(await this.bots("bots.answer", { id: botId, number, ...reply, question }));
      if (!received) throw new Error("The computer did not say how the answer went.");
      return { answered: true };
    });
    if (!result.answered) throw new Error(result.message);
    return received!;
  }

  async pauseBot(botId: string): Promise<void> { await this.bots("bots.pause", { id: botId }); }
  async resumeBot(botId: string): Promise<void> { await this.bots("bots.resume", { id: botId }); }
  /** Every bot not already paused is paused now. */
  async pauseAllBots(): Promise<void> { await this.bots("bots.pauseAll"); }

  async setNativeCodex(on: boolean): Promise<MacSettings> {
    return this.setMacSettings({ nativeCodex: on });
  }

  /** Updates one or more host settings (`mac.setSettings`, extended in PRO-641 with `hostAdmin: 1`). */
  async setMacSettings(patch: MacSettingsPatch): Promise<MacSettings> {
    const result = await this.connection.request<unknown>("mac.setSettings", compactParams({
      nativeCodex: patch.nativeCodex,
      defaultAgent: patch.defaultAgent,
      defaultModel: patch.defaultModel,
      defaultEffort: patch.defaultEffort,
      dataPrivacyMode: patch.dataPrivacyMode,
    }));
    if (!result.ok) throw new Error(result.refusal.message);
    if (!isMacSettings(result.value)) throw new Error("The computer returned settings this phone cannot read.");
    return result.value;
  }

  // -------------------------------------------------------------------------
  // Phase 1 Capability Queries (PRO-629, PRO-630, PRO-631, PRO-633)
  // -------------------------------------------------------------------------

  /** Whether this computer supports PRO-629 session & tab lifecycle RPCs (`sessionLifecycle: 1`). */
  async hasSessionLifecycle(): Promise<boolean> {
    return (await this.features()).sessionLifecycle === 1;
  }

  /** Whether this computer supports PRO-630 rich composer extras (`composerExtras: 1`). */
  async hasComposerExtras(): Promise<boolean> {
    return (await this.features()).composerExtras === 1;
  }

  /** Whether this computer supports PRO-631 transcript tools & checkpoints (`transcriptTools: 1`). */
  async hasTranscriptTools(): Promise<boolean> {
    return (await this.features()).transcriptTools === 1;
  }

  /** Whether this computer supports PRO-633 standalone shell terminals (`shellTerminals: 1`). */
  async hasShellTerminals(): Promise<boolean> {
    return (await this.features()).shellTerminals === 1;
  }

  // -------------------------------------------------------------------------
  // PRO-629 — Session & Worktree Lifecycle (`sessionLifecycle: 1`)
  // -------------------------------------------------------------------------

  async renameSession(sessionId: string, title: string): Promise<SessionRenameResult> {
    const trimmed = title.trim();
    if (!trimmed || trimmed.length > 200) {
      return { done: false, message: "Session title must be between 1 and 200 characters.", code: "invalid_params" };
    }
    const result = await this.connection.request<{ sessionId?: unknown; title?: unknown }>("sessions.rename", { sessionId, title: trimmed });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string" && typeof result.value.title === "string") {
      return { done: true, sessionId: result.value.sessionId, title: result.value.title };
    }
    return { done: false, message: "The host did not confirm the new session title." };
  }

  async setSessionStatus(sessionId: string, manualStatus: ManualStatus | null): Promise<SessionStatusResult> {
    const result = await this.connection.request<{ sessionId?: unknown; manualStatus?: unknown }>("sessions.setStatus", { sessionId, manualStatus });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string") {
      return { done: true, sessionId: result.value.sessionId, manualStatus: (result.value.manualStatus as ManualStatus | null) ?? null };
    }
    return { done: false, message: "The host did not confirm the workflow status." };
  }

  async setSessionArchived(sessionId: string, archived: boolean): Promise<SessionArchivedResult> {
    const result = await this.connection.request<{ sessionId?: unknown; archived?: unknown }>("sessions.setArchived", { sessionId, archived });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string" && typeof result.value.archived === "boolean") {
      return { done: true, sessionId: result.value.sessionId, archived: result.value.archived };
    }
    return { done: false, message: "The host did not confirm the archive change." };
  }

  async deleteSessionPreflight(sessionId: string): Promise<SessionDeletePreflightResult> {
    const result = await this.connection.request<unknown>("sessions.deletePreflight", { sessionId });
    if (!result.ok) return { ok: false, message: result.refusal.message, code: result.refusal.code };
    const preflight = readDeletePreflight(result.value);
    if (!preflight) return { ok: false, message: "The computer returned an invalid delete safety check." };
    return { ok: true, preflight };
  }

  async deleteSession(sessionId: string, options: { confirmDirty?: boolean } = {}): Promise<SessionDeleteResult> {
    const params: Record<string, unknown> = { sessionId };
    if (options.confirmDirty !== undefined) params.confirmDirty = options.confirmDirty;
    const result = await this.connection.request<{ sessionId?: unknown; deleted?: unknown }>("sessions.delete", params);
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string" && result.value.deleted === true) {
      return { done: true, sessionId: result.value.sessionId, deleted: true };
    }
    return { done: false, message: "The host did not confirm deleting this session." };
  }

  async renameTab(sessionId: string, tabId: string, title: string | null): Promise<TabRenameResult> {
    const normalized = title === null ? null : title.trim() || null;
    const result = await this.connection.request<{ sessionId?: unknown; tabId?: unknown; title?: unknown }>("session.renameTab", {
      sessionId,
      tabId,
      title: normalized,
    });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string" && typeof result.value.tabId === "string") {
      return { done: true, sessionId: result.value.sessionId, tabId: result.value.tabId, title: typeof result.value.title === "string" ? result.value.title : null };
    }
    return { done: false, message: "The host did not confirm the tab rename." };
  }

  async reopenTab(sessionId: string, tabId?: string | null): Promise<TabLifecycleResult> {
    const params: Record<string, unknown> = { sessionId };
    if (tabId !== undefined) params.tabId = tabId;
    const result = await this.connection.request<{ sessionId?: unknown; tab?: unknown }>("session.reopenTab", params);
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    const tab = readLifecycleTab(result.value?.tab);
    if (typeof result.value?.sessionId === "string" && tab) {
      return { done: true, sessionId: result.value.sessionId, tab };
    }
    return { done: false, message: "The host did not reopen the tab." };
  }

  async addTab(sessionId: string, input: AddTabInput): Promise<TabLifecycleResult> {
    const params: Record<string, unknown> = { sessionId, harness: input.harness };
    if (input.model !== undefined) params.model = input.model;
    if (input.effort !== undefined) params.effort = input.effort;
    if (input.permissionMode !== undefined) params.permissionMode = input.permissionMode;
    if (input.account !== undefined) params.account = input.account;
    const result = await this.connection.request<{ sessionId?: unknown; tab?: unknown }>("session.addTab", params);
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    const tab = readLifecycleTab(result.value?.tab);
    if (typeof result.value?.sessionId === "string" && tab) {
      return { done: true, sessionId: result.value.sessionId, tab };
    }
    return { done: false, message: "The host did not create the new tab." };
  }

  // -------------------------------------------------------------------------
  // PRO-630 — Rich Composer (`composerExtras: 1`)
  // -------------------------------------------------------------------------

  async sessionFiles(
    sessionId: string,
    options: { query?: string; limit?: number; includeIgnored?: boolean } = {},
  ): Promise<SessionFileHit[]> {
    const params: Record<string, unknown> = { sessionId };
    if (options.query !== undefined) params.query = options.query;
    if (options.limit !== undefined) params.limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
    if (options.includeIgnored !== undefined) params.includeIgnored = options.includeIgnored;
    const result = await this.connection.request<{ files?: unknown }>("session.files", params);
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    const files = result.value?.files;
    return Array.isArray(files) ? files.filter(isSessionFileHit) : [];
  }

  async sessionCommands(
    sessionId: string,
    options: { tabId?: string | null; harness?: string | null } = {},
  ): Promise<SessionCommandsResult> {
    const params: Record<string, unknown> = { sessionId };
    if (options.tabId !== undefined) params.tabId = options.tabId;
    if (options.harness !== undefined) params.harness = options.harness;
    const result = await this.connection.request<{ harness?: unknown; commands?: unknown; subagents?: unknown }>("session.commands", params);
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return {
      harness: typeof result.value?.harness === "string" ? result.value.harness : (options.harness ?? ""),
      commands: Array.isArray(result.value?.commands) ? result.value.commands.filter(isSessionSlashCommand) : [],
      subagents: Array.isArray(result.value?.subagents) ? result.value.subagents.filter(isSessionSubagent) : [],
    };
  }

  async listSnippets(): Promise<HostSnippet[]> {
    const result = await this.connection.request<{ snippets?: unknown }>("snippets.list", {});
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return Array.isArray(result.value?.snippets) ? result.value.snippets.filter(isHostSnippet) : [];
  }

  async saveSnippet(input: SaveHostSnippetInput): Promise<SaveSnippetResult> {
    const params: Record<string, unknown> = { name: input.name, body: input.body };
    if (input.id !== undefined) params.id = input.id;
    if (input.keyword !== undefined) params.keyword = input.keyword;
    const result = await this.connection.request<{ snippet?: unknown }>("snippets.save", params);
    if (!result.ok) return { saved: false, message: result.refusal.message, code: result.refusal.code };
    if (isHostSnippet(result.value?.snippet)) {
      return { saved: true, snippet: result.value.snippet };
    }
    return { saved: false, message: "The host did not save the snippet." };
  }

  async deleteSnippet(id: string): Promise<ControlResult> {
    const result = await this.connection.request<{ id?: unknown; deleted?: unknown }>("snippets.delete", { id });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    return result.value?.deleted === true ? { done: true } : { done: false, message: "The host did not delete the snippet." };
  }

  async modelLoadouts(): Promise<(ModelLoadoutSlot | null)[]> {
    const result = await this.connection.request<{ slots?: unknown }>("models.loadouts", {});
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    const raw = result.value?.slots;
    if (!Array.isArray(raw)) return [null, null, null, null, null];
    const slots: (ModelLoadoutSlot | null)[] = [null, null, null, null, null];
    for (let i = 0; i < 5; i++) {
      const candidate = raw[i];
      slots[i] = isModelLoadoutSlot(candidate) ? candidate : null;
    }
    return slots;
  }

  async cancelQueuedMessage(sessionId: string, tabId: string, itemId: string): Promise<QueuedMutationResult> {
    const result = await this.connection.request<{ cancelled?: unknown; queue?: unknown }>("session.cancelQueued", {
      sessionId,
      tabId,
      itemId,
    });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (result.value?.cancelled === true && isMessageQueue(result.value.queue)) {
      return { done: true, queue: result.value.queue };
    }
    return { done: false, message: "The host did not cancel the queued message." };
  }

  async editQueuedMessage(sessionId: string, tabId: string, itemId: string, text: string): Promise<QueuedMutationResult> {
    const result = await this.connection.request<{ edited?: unknown; queue?: unknown }>("session.editQueued", {
      sessionId,
      tabId,
      itemId,
      text,
    });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (result.value?.edited === true && isMessageQueue(result.value.queue)) {
      return { done: true, queue: result.value.queue };
    }
    return { done: false, message: "The host did not update the queued message." };
  }

  async sendQueuedMessageNow(sessionId: string, tabId: string, itemId: string): Promise<SendQueuedNowResult> {
    const result = await this.connection.request<{ queued?: unknown; queue?: unknown }>("session.sendQueuedNow", {
      sessionId,
      tabId,
      itemId,
    });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.queued === "boolean" && isMessageQueue(result.value.queue)) {
      return { done: true, queued: result.value.queued, queue: result.value.queue };
    }
    return { done: false, message: "The host did not send the queued message." };
  }

  async setFastMode(sessionId: string, tabId: string, enabled: boolean): Promise<FastModeResult> {
    const result = await this.connection.request<{
      sessionId?: unknown;
      tabId?: unknown;
      enabled?: unknown;
      fastMode?: unknown;
      requestedFastMode?: unknown;
    }>("session.setFastMode", { sessionId, tabId, enabled });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string" && typeof result.value.tabId === "string" && typeof result.value.enabled === "boolean") {
      return {
        done: true,
        sessionId: result.value.sessionId,
        tabId: result.value.tabId,
        enabled: result.value.enabled,
        fastMode: typeof result.value.fastMode === "boolean" ? result.value.fastMode : null,
        requestedFastMode: typeof result.value.requestedFastMode === "boolean" ? result.value.requestedFastMode : null,
      };
    }
    return { done: false, message: "The host did not confirm the Fast mode change." };
  }

  // -------------------------------------------------------------------------
  // PRO-631 — Transcript Tools & Checkpoints (`transcriptTools: 1`)
  // -------------------------------------------------------------------------

  async turnCheckpoints(sessionId: string, tabId: string): Promise<TurnCheckpointSummary[]> {
    const result = await this.connection.request<{ checkpoints?: unknown }>("session.checkpoints", { sessionId, tabId });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return Array.isArray(result.value?.checkpoints) ? result.value.checkpoints.filter(isTurnCheckpointSummary) : [];
  }

  async mediaPreviewThumbnail(sessionId: string, path: string): Promise<MediaPreviewThumbnailResult> {
    type ThumbPayload = {
      path?: unknown;
      mediaType?: unknown;
      sizeBytes?: unknown;
      data?: unknown;
      thumbnailUnavailable?: unknown;
    };
    const result = await this.connection.request<ThumbPayload>("session.mediaPreview", {
      sessionId,
      path,
      thumbnail: true,
    });
    if (!result.ok) {
      if (isUnknownFieldRefusal(result.refusal, ["thumbnail"])) {
        return { ok: false, message: "Host does not support video thumbnails.", code: "unsupported", unsupported: true };
      }
      return { ok: false, message: result.refusal.message, code: result.refusal.code };
    }
    const value = result.value;
    if (
      typeof value?.path !== "string"
      || typeof value.mediaType !== "string"
      || typeof value.sizeBytes !== "number"
    ) {
      return { ok: false, message: "The computer sent an invalid video thumbnail." };
    }
    if (value.thumbnailUnavailable === true || typeof value.data !== "string" || value.data.length === 0) {
      return {
        ok: false,
        message: "Video thumbnail is unavailable.",
        code: "unavailable",
        unavailable: true,
        sizeBytes: value.sizeBytes,
      };
    }
    if (!value.mediaType.startsWith("image/")) {
      return {
        ok: false,
        message: "Video thumbnail is unavailable.",
        code: "unavailable",
        unavailable: true,
        sizeBytes: value.sizeBytes,
      };
    }
    return {
      ok: true,
      path: value.path,
      mediaType: value.mediaType,
      sizeBytes: value.sizeBytes,
      uri: `data:${value.mediaType};base64,${value.data}`,
    };
  }

  async mediaPreview(
    sessionId: string,
    path: string,
    options?: MediaPreviewOptions,
  ): Promise<MediaPreviewResult> {
    type PreviewPayload = {
      path?: unknown;
      mediaType?: unknown;
      sizeBytes?: unknown;
      data?: unknown;
      nextOffset?: unknown;
      hasMore?: unknown;
      offset?: number;
      mediaVersion?: string;
    };
    if (options?.signal?.aborted) {
      return { ok: false, message: "Download cancelled.", code: "cancelled" };
    }
    const native = options?.onStream ? (await import("../../modules/tx-media")).nativeMedia() : null;
    const bounded = native ? { maxBytes: MEDIA_BLOCK_BYTES, offset: 0 } : {};
    let useAllowDocuments = options?.allowDocuments === true;
    let result = await this.connection.request<PreviewPayload>(
      "session.mediaPreview",
      useAllowDocuments ? { sessionId, path, allowDocuments: true, ...bounded } : { sessionId, path, ...bounded },
    );
    // Older hosts enforce `deny_unknown_fields` on `session.mediaPreview` and reject `allowDocuments`.
    if (!result.ok && useAllowDocuments && isUnknownFieldRefusal(result.refusal, ["allowDocuments"])) {
      useAllowDocuments = false;
      result = await this.connection.request<PreviewPayload>("session.mediaPreview", { sessionId, path, ...bounded });
    }
    if (!result.ok) return { ok: false, message: result.refusal.message, code: result.refusal.code };
    const value = result.value;
    if (
      typeof value?.path !== "string"
      || typeof value.mediaType !== "string"
      || typeof value.sizeBytes !== "number"
      || typeof value.data !== "string"
    ) {
      return { ok: false, message: "The computer sent an invalid media preview." };
    }
    if (value.hasMore !== true) {
      options?.onProgress?.(value.sizeBytes, value.sizeBytes);
      if (/^(video|audio)\//i.test(value.mediaType.trim()) || options?.allowDocuments) {
        const cachedUri = await writeSingleChunkCacheMedia(value.mediaType, value.data);
        if (cachedUri) {
          return {
            ok: true,
            path: value.path,
            mediaType: value.mediaType,
            sizeBytes: value.sizeBytes,
            data: "",
            uri: cachedUri,
          };
        }
      }
      return {
        ok: true,
        path: value.path,
        mediaType: value.mediaType,
        sizeBytes: value.sizeBytes,
        data: value.data,
        uri: `data:${value.mediaType};base64,${value.data}`,
      };
    }
    if (native && options?.onStream && /^(video|audio)\//i.test(value.mediaType.trim())) {
      try {
        const first = { data: value.data, offset: value.offset ?? 0, sizeBytes: value.sizeBytes, mediaType: value.mediaType, mediaVersion: value.mediaVersion };
        const stream = await startMediaStream(native, first, async (offset, length) => {
          const next = await this.connection.request<PreviewPayload>("session.mediaPreview", {
            sessionId, path, offset, maxBytes: length, ...(useAllowDocuments ? { allowDocuments: true } : {}),
          });
          if (!next.ok) throw new HostRefusal(next.refusal.message, next.refusal.code);
          const part = next.value;
          if (typeof part?.data !== "string" || typeof part.sizeBytes !== "number" || typeof part.mediaType !== "string" || typeof part.offset !== "number") {
            throw new Error("The computer sent an invalid media range.");
          }
          return { data: part.data, offset: part.offset, sizeBytes: part.sizeBytes, mediaType: part.mediaType, mediaVersion: part.mediaVersion };
        }, options);
        try { options.onStream({ path: value.path, mediaType: value.mediaType, sizeBytes: value.sizeBytes, uri: stream.uri, stream }); }
        catch (error) { await stream.close(true); throw error; }
        await stream.done;
        return { ok: true, path: value.path, mediaType: value.mediaType, sizeBytes: value.sizeBytes, data: "", uri: stream.fileUri, stream };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : "Could not stream media. Retry to reload it.", code: options.signal?.aborted ? "cancelled" : "stream_failed" };
      }
    }
    const totalSize = value.sizeBytes;
    const assembled = await reassembleChunkedMedia(
      value.mediaType,
      value.data,
      value.nextOffset,
      async (offset) => {
        for (let attempt = 0; attempt < 4; attempt++) {
          if (options?.signal?.aborted) {
            return { ok: false as const, message: "Download cancelled.", code: "cancelled" };
          }
          try {
            const next = await this.connection.request<PreviewPayload>(
              "session.mediaPreview",
              useAllowDocuments ? { sessionId, path, offset, allowDocuments: true } : { sessionId, path, offset },
            );
            if (!next.ok) return { ok: false as const, message: next.refusal.message, code: next.refusal.code };
            return { ok: true as const, value: next.value };
          } catch (cause) {
            if (options?.signal?.aborted) {
              return { ok: false as const, message: "Download cancelled.", code: "cancelled" };
            }
            // Wait for reconnect and resume from this exact offset instead of discarding downloaded chunks.
            const reconnected = attempt < 3 && typeof this.connection.awaitConnected === "function"
              ? await this.connection.awaitConnected(20_000).catch(() => false)
              : false;
            if (!reconnected) {
              const message = cause instanceof Error ? cause.message : "Connection lost while downloading media.";
              return { ok: false as const, message, code: "disconnected" };
            }
          }
        }
        return { ok: false as const, message: "Connection lost while downloading media.", code: "disconnected" };
      },
      {
        totalBytes: totalSize,
        onProgress: options?.onProgress,
        signal: options?.signal,
      },
    );
    if (!assembled.ok) return { ok: false, message: assembled.message, code: assembled.code };
    return {
      ok: true,
      path: value.path,
      mediaType: value.mediaType,
      sizeBytes: value.sizeBytes,
      data: assembled.data,
      uri: assembled.uri,
    };
  }

  async askSideQuestion(input: AskSideQuestionInput): Promise<SideQuestionResult> {
    const question = input.question.trim();
    if (!question) {
      return { ok: false, message: "Type a side question first.", code: "invalid_params" };
    }
    const params: Record<string, unknown> = {
      sessionId: input.sessionId,
      tabId: input.tabId,
      question,
    };
    if (input.contextSummary !== undefined) params.contextSummary = input.contextSummary;
    if (input.model !== undefined) params.model = input.model;
    if (input.requestId !== undefined) params.requestId = input.requestId;
    const result = await this.connection.request<unknown>("sideQuestion.ask", params);
    if (!result.ok) return { ok: false, message: result.refusal.message, code: result.refusal.code };
    const response = readSideQuestionAnswer(result.value);
    if (!response) return { ok: false, message: "The computer returned an empty side-question answer." };
    return { ok: true, response };
  }

  async cancelSideQuestion(requestId: string): Promise<ControlResult> {
    const result = await this.connection.request<{ requestId?: unknown; cancelled?: unknown }>("sideQuestion.cancel", { requestId });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    return result.value?.cancelled === true ? { done: true } : { done: false, message: "The host did not cancel the side question." };
  }

  async undoTurn(sessionId: string, tabId: string, seq: number, confirmed?: string | null): Promise<TurnUndoResult> {
    const params: Record<string, unknown> = { sessionId, tabId, seq };
    if (confirmed !== undefined) params.confirmed = confirmed;
    const result = await this.connection.request<{ overlap?: unknown; token?: unknown; undone?: unknown; canRestoreUndo?: unknown }>(
      "session.undoTurn",
      params,
    );
    if (!result.ok) return { ok: false, message: result.refusal.message, code: result.refusal.code };
    const value = result.value;
    if (Array.isArray(value?.overlap) && typeof value.token === "string" && typeof value.undone === "boolean") {
      return {
        ok: true,
        overlap: value.overlap.filter((p): p is string => typeof p === "string"),
        token: value.token,
        undone: value.undone,
        canRestoreUndo: value.canRestoreUndo === true,
      };
    }
    return { ok: false, message: "The host returned an invalid undo response." };
  }

  async keepTurn(sessionId: string, tabId: string, seq: number): Promise<ControlResult> {
    const result = await this.connection.request<{ reviewed?: unknown }>("session.keepTurn", { sessionId, tabId, seq });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    return result.value?.reviewed === true ? { done: true } : { done: false, message: "The host did not mark the turn kept." };
  }

  async restoreUndo(sessionId: string, tabId: string, seq: number, confirmed?: string | null): Promise<TurnRestoreResult> {
    const params: Record<string, unknown> = { sessionId, tabId, seq };
    if (confirmed !== undefined) params.confirmed = confirmed;
    const result = await this.connection.request<{ overlap?: unknown; token?: unknown; restored?: unknown }>(
      "session.restoreUndo",
      params,
    );
    if (!result.ok) return { ok: false, message: result.refusal.message, code: result.refusal.code };
    const value = result.value;
    if (Array.isArray(value?.overlap) && typeof value.token === "string" && typeof value.restored === "boolean") {
      return {
        ok: true,
        overlap: value.overlap.filter((p): p is string => typeof p === "string"),
        token: value.token,
        restored: value.restored,
      };
    }
    return { ok: false, message: "The host returned an invalid restore response." };
  }

  async previewResetChat(
    sessionId: string,
    tabId: string,
    endSeq: number,
    boundary?: ResetBoundary,
  ): Promise<ResetChatPreviewResult> {
    const params: Record<string, unknown> = { sessionId, tabId, endSeq };
    if (boundary !== undefined) params.boundary = boundary;
    const result = await this.connection.request<unknown>("session.previewReset", params);
    if (!result.ok) return { ok: false, message: result.refusal.message, code: result.refusal.code };
    const preview = readResetChatPreview(result.value);
    if (!preview) return { ok: false, message: "The computer returned an invalid reset preview." };
    return { ok: true, preview };
  }

  async resetChat(sessionId: string, tabId: string, options: ResetChatInput = {}): Promise<ResetChatResult> {
    const params: Record<string, unknown> = { sessionId, tabId };
    if (options.endSeq !== undefined) params.endSeq = options.endSeq;
    if (options.boundary !== undefined) params.boundary = options.boundary;
    if (options.resetFiles !== undefined) params.resetFiles = options.resetFiles;
    if (options.confirm !== undefined) params.confirm = options.confirm;
    const result = await this.connection.request<{ reset?: unknown; warning?: unknown }>("session.resetChat", params);
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (result.value?.reset === true) {
      return { done: true, reset: true, warning: typeof result.value.warning === "string" ? result.value.warning : null };
    }
    return { done: false, message: "The host did not confirm the chat reset." };
  }

  async forkSession(sessionId: string, tabId: string, into: ForkInto, atSeq?: number | null): Promise<ForkSessionResult> {
    const params: Record<string, unknown> = { sessionId, tabId, into };
    if (atSeq !== undefined) params.atSeq = atSeq;
    const result = await this.connection.request<{
      sessionId?: unknown;
      tabId?: unknown;
      title?: unknown;
      into?: unknown;
      note?: unknown;
    }>("session.fork", params);
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    const value = result.value;
    if (
      typeof value?.sessionId === "string"
      && typeof value.tabId === "string"
      && typeof value.title === "string"
      && (value.into === "tab" || value.into === "session")
    ) {
      return {
        done: true,
        sessionId: value.sessionId,
        tabId: value.tabId,
        title: value.title,
        into: value.into,
        note: typeof value.note === "string" ? value.note : null,
      };
    }
    return { done: false, message: "The host did not confirm forking this conversation." };
  }

  // -------------------------------------------------------------------------
  // PRO-633 — Standalone Shell Terminals (`shellTerminals: 1`)
  // -------------------------------------------------------------------------

  async listShellTerminals(sessionId: string): Promise<ShellTerminalTab[]> {
    const result = await this.connection.request<{ sessionId?: unknown; tabs?: unknown }>("pty.list", { sessionId });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return Array.isArray(result.value?.tabs) ? result.value.tabs.filter(isShellTerminalTab) : [];
  }

  async spawnShellTerminal(sessionId: string, options: SpawnShellTerminalInput = {}): Promise<SpawnShellTerminalResult> {
    const params: Record<string, unknown> = { sessionId };
    if (options.title !== undefined) params.title = options.title;
    if (options.cols !== undefined) params.cols = Math.max(20, Math.min(300, Math.floor(options.cols)));
    if (options.rows !== undefined) params.rows = Math.max(5, Math.min(120, Math.floor(options.rows)));
    const result = await this.connection.request<{ sessionId?: unknown; tab?: unknown }>("pty.spawn", params);
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string" && isShellTerminalTab(result.value.tab)) {
      return { done: true, sessionId: result.value.sessionId, tab: result.value.tab };
    }
    return { done: false, message: "The host did not start the shell terminal." };
  }

  async resizeShellTerminal(
    sessionId: string,
    tabId: string,
    cols: number,
    rows: number,
    options: { allowSharedResize?: boolean } = {},
  ): Promise<ResizeShellTerminalResult> {
    const boundedCols = Math.max(20, Math.min(300, Math.floor(cols)));
    const boundedRows = Math.max(5, Math.min(120, Math.floor(rows)));
    const params: Record<string, unknown> = { sessionId, tabId, cols: boundedCols, rows: boundedRows };
    if (options.allowSharedResize !== undefined) params.allowSharedResize = options.allowSharedResize;
    const result = await this.connection.request<{ sessionId?: unknown; tabId?: unknown; cols?: unknown; rows?: unknown }>(
      "pty.resize",
      params,
    );
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    const value = result.value;
    if (
      typeof value?.sessionId === "string"
      && typeof value.tabId === "string"
      && typeof value.cols === "number"
      && typeof value.rows === "number"
    ) {
      return { done: true, sessionId: value.sessionId, tabId: value.tabId, cols: value.cols, rows: value.rows };
    }
    return { done: false, message: "The host did not confirm the terminal resize." };
  }

  async renameShellTerminal(sessionId: string, tabId: string, title: string): Promise<RenameShellTerminalResult> {
    const trimmed = title.trim();
    if (!trimmed || trimmed.length > 120) {
      return { done: false, message: "Terminal title must be between 1 and 120 characters.", code: "invalid_params" };
    }
    const result = await this.connection.request<{ sessionId?: unknown; tabId?: unknown; title?: unknown }>("pty.rename", {
      sessionId,
      tabId,
      title: trimmed,
    });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    if (typeof result.value?.sessionId === "string" && typeof result.value.tabId === "string" && typeof result.value.title === "string") {
      return { done: true, sessionId: result.value.sessionId, tabId: result.value.tabId, title: result.value.title };
    }
    return { done: false, message: "The host did not confirm the terminal rename." };
  }

  async killShellTerminal(sessionId: string, tabId: string): Promise<ControlResult> {
    const result = await this.connection.request<{ killed?: unknown }>("pty.kill", { sessionId, tabId });
    if (!result.ok) return { done: false, message: result.refusal.message, code: result.refusal.code };
    return result.value?.killed === true ? { done: true } : { done: false, message: "The host did not close the shell terminal." };
  }

  // -------------------------------------------------------------------------
  // Phase 2 Capability Queries (PRO-634, PRO-635, PRO-636, PRO-637)
  // -------------------------------------------------------------------------

  /** Whether this computer supports PRO-634 PR, CI checks, and git network/branch RPCs (`gitNetworkPr: 1`). */
  async hasGitNetworkPr(): Promise<boolean> {
    return (await this.features()).gitNetworkPr === 1;
  }

  /** Whether this computer supports PRO-635 inline diff comments & reviewed-files RPCs (`diffReview: 1`). */
  async hasDiffReview(): Promise<boolean> {
    return (await this.features()).diffReview === 1;
  }

  /** Whether this computer supports PRO-635 worktree-confined filesystem writes (`fsWrite: 1`). */
  async hasFsWrite(): Promise<boolean> {
    return (await this.features()).fsWrite === 1;
  }

  /** Whether this computer supports PRO-636 multi-tracker issues, work claims & pipeline RPCs (`issuesPipeline: 1`). */
  async hasIssuesPipeline(): Promise<boolean> {
    return (await this.features()).issuesPipeline === 1;
  }

  /** Whether this computer supports PRO-637 SSH fleet & workspace transfer RPCs (`multiMachineTransfer: 1`). */
  async hasMultiMachineTransfer(): Promise<boolean> {
    return (await this.features()).multiMachineTransfer === 1;
  }

  private async phase2Read<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const result = await this.connection.request<T>(method, compactParams(params));
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  private async phase2Mutate<T>(method: string, params: Record<string, unknown>): Promise<RpcMutationResult<T>> {
    const result = await this.connection.request<T>(method, compactParams(params));
    if (!result.ok) return { ok: false, message: result.refusal.message, code: result.refusal.code };
    return { ok: true, value: result.value };
  }

  // -------------------------------------------------------------------------
  // PRO-634 — PRs, CI checks & Git Sync (`gitNetworkPr: 1`)
  // -------------------------------------------------------------------------

  prInfo(params: PrInfoParams): Promise<PrInfoResult> {
    return this.phase2Read<PrInfoResult>("pr.info", {
      sessionId: params.sessionId,
      number: params.number,
      url: params.url,
    });
  }

  prChecks(params: PrChecksParams): Promise<PrChecksResult> {
    return this.phase2Read<PrChecksResult>("pr.checks", {
      sessionId: params.sessionId,
      number: params.number,
      url: params.url,
    });
  }

  prCheckLog(params: PrCheckLogParams): Promise<PrCheckLogResult> {
    return this.phase2Read<PrCheckLogResult>("pr.checkLog", {
      sessionId: params.sessionId,
      prUrl: params.prUrl,
      checkUrl: params.checkUrl,
      failedOnly: params.failedOnly,
      offsetLines: params.offsetLines,
      maxLines: params.maxLines,
      tailLines: params.tailLines,
      stripAnsi: params.stripAnsi,
    });
  }

  prConversation(params: PrConversationParams): Promise<PrConversationResult> {
    return this.phase2Read<PrConversationResult>("pr.conversation", {
      sessionId: params.sessionId,
      prUrl: params.prUrl,
    });
  }

  prReviewThreads(params: PrReviewThreadsParams): Promise<PrReviewThreadsResult> {
    return this.phase2Read<PrReviewThreadsResult>("pr.reviewThreads", {
      sessionId: params.sessionId,
      prUrl: params.prUrl,
      unresolvedOnly: params.unresolvedOnly,
    });
  }

  prStack(params: PrStackParams): Promise<PrStackResult> {
    return this.phase2Read<PrStackResult>("pr.stack", {
      sessionId: params.sessionId,
      number: params.number,
    });
  }

  gitConflicts(params: GitConflictsParams = {}): Promise<GitConflictsResult> {
    return this.phase2Read<GitConflictsResult>("git.conflicts", {
      sessionId: params.sessionId,
      repo: params.repo,
      path: params.path,
    });
  }

  prCreate(params: PrCreateParams): Promise<RpcMutationResult<PrCreateResult>> {
    return this.phase2Mutate<PrCreateResult>("pr.create", {
      sessionId: params.sessionId,
      title: params.title,
      body: params.body,
      base: params.base,
      draft: params.draft,
    });
  }

  prMarkReady(params: PrMarkReadyParams): Promise<RpcMutationResult<PrMarkReadyResult>> {
    return this.phase2Mutate<PrMarkReadyResult>("pr.markReady", {
      sessionId: params.sessionId,
      number: params.number,
      url: params.url,
    });
  }

  prMerge(params: PrMergeParams): Promise<RpcMutationResult<PrMergeResult>> {
    return this.phase2Mutate<PrMergeResult>("pr.merge", {
      sessionId: params.sessionId,
      number: params.number,
      strategy: params.strategy,
      url: params.url,
      headSha: params.headSha,
    });
  }

  prComment(params: PrCommentParams): Promise<RpcMutationResult<PrCommentResult>> {
    return this.phase2Mutate<PrCommentResult>("pr.comment", {
      sessionId: params.sessionId,
      number: params.number,
      body: params.body,
    });
  }

  prReplyThread(params: PrReplyThreadParams): Promise<RpcMutationResult<PrReplyThreadResult>> {
    return this.phase2Mutate<PrReplyThreadResult>("pr.replyThread", {
      sessionId: params.sessionId,
      prUrl: params.prUrl,
      threadId: params.threadId,
      body: params.body,
      resolve: params.resolve,
    });
  }

  prSetAutopilot(params: PrSetAutopilotParams): Promise<RpcMutationResult<PrSetAutopilotResult>> {
    return this.phase2Mutate<PrSetAutopilotResult>("pr.setAutopilot", {
      sessionId: params.sessionId,
      number: params.number,
      enable: params.enable,
      method: params.method,
      url: params.url,
    });
  }

  gitPush(params: GitPushParams = {}): Promise<RpcMutationResult<GitPushResult>> {
    return this.phase2Mutate<GitPushResult>("git.push", {
      sessionId: params.sessionId,
      repo: params.repo,
      branch: params.branch,
      head: params.head,
      setUpstream: params.setUpstream,
      force: params.force,
      forceWithLease: params.forceWithLease,
    });
  }

  gitPull(params: GitPullParams = {}): Promise<RpcMutationResult<GitPullResult>> {
    return this.phase2Mutate<GitPullResult>("git.pull", {
      sessionId: params.sessionId,
      repo: params.repo,
      rebase: params.rebase,
    });
  }

  gitFetch(params: GitFetchParams = {}): Promise<RpcMutationResult<GitFetchResult>> {
    return this.phase2Mutate<GitFetchResult>("git.fetch", {
      sessionId: params.sessionId,
      repo: params.repo,
      prune: params.prune,
    });
  }

  gitCheckout(params: GitCheckoutParams): Promise<RpcMutationResult<GitCheckoutResult>> {
    return this.phase2Mutate<GitCheckoutResult>("git.checkout", {
      sessionId: params.sessionId,
      repo: params.repo,
      branch: params.branch,
      create: params.create,
      from: params.from,
    });
  }

  gitRenameBranch(params: GitRenameBranchParams): Promise<RpcMutationResult<GitRenameBranchResult>> {
    return this.phase2Mutate<GitRenameBranchResult>("git.renameBranch", {
      sessionId: params.sessionId,
      repo: params.repo,
      oldName: params.oldName,
      newName: params.newName,
    });
  }

  gitDiscard(params: GitDiscardParams = {}): Promise<RpcMutationResult<GitDiscardResult>> {
    return this.phase2Mutate<GitDiscardResult>("git.discard", {
      sessionId: params.sessionId,
      repo: params.repo,
      paths: params.paths,
      includeUntracked: params.includeUntracked,
    });
  }

  gitAbortMerge(params: GitAbortMergeParams = {}): Promise<RpcMutationResult<GitAbortMergeResult>> {
    return this.phase2Mutate<GitAbortMergeResult>("git.abortMerge", {
      sessionId: params.sessionId,
      repo: params.repo,
      head: params.head,
      mergeHead: params.mergeHead,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-635 — Inline Diff Comments, Reviewed Files (`diffReview: 1`) & Scoped FS Writes (`fsWrite: 1`)
  // -------------------------------------------------------------------------

  reviewListComments(params: ReviewListCommentsParams): Promise<ReviewListCommentsResult> {
    return this.phase2Read<ReviewListCommentsResult>("review.listComments", {
      sessionId: params.sessionId,
      path: params.path,
      includeSent: params.includeSent,
    });
  }

  reviewReviewedFiles(params: ReviewReviewedFilesParams): Promise<ReviewReviewedFilesResult> {
    return this.phase2Read<ReviewReviewedFilesResult>("review.reviewedFiles", {
      sessionId: params.sessionId,
    });
  }

  reviewAddComment(params: ReviewAddCommentParams): Promise<RpcMutationResult<ReviewMutateCommentResult>> {
    return this.phase2Mutate<ReviewMutateCommentResult>("review.addComment", {
      sessionId: params.sessionId,
      path: params.path,
      side: params.side,
      startLine: params.startLine,
      endLine: params.endLine,
      lineText: params.lineText,
      note: params.note,
      base: params.base,
      originalPath: params.originalPath,
      contextBefore: params.contextBefore,
      contextAfter: params.contextAfter,
    });
  }

  reviewUpdateComment(params: ReviewUpdateCommentParams): Promise<RpcMutationResult<ReviewMutateCommentResult>> {
    return this.phase2Mutate<ReviewMutateCommentResult>("review.updateComment", {
      sessionId: params.sessionId,
      id: params.id,
      revision: params.revision,
      note: params.note,
    });
  }

  reviewDeleteComment(params: ReviewDeleteCommentParams): Promise<RpcMutationResult<ReviewDeleteCommentResult>> {
    return this.phase2Mutate<ReviewDeleteCommentResult>("review.deleteComment", {
      sessionId: params.sessionId,
      id: params.id,
      revision: params.revision,
    });
  }

  reviewSetFileReviewed(params: ReviewSetFileReviewedParams): Promise<RpcMutationResult<ReviewSetFileReviewedResult>> {
    return this.phase2Mutate<ReviewSetFileReviewedResult>("review.setFileReviewed", {
      sessionId: params.sessionId,
      path: params.path,
      reviewed: params.reviewed,
      fingerprint: params.fingerprint,
    });
  }

  reviewSubmitToAgent(params: ReviewSubmitToAgentParams): Promise<RpcMutationResult<ReviewSubmitToAgentResult>> {
    return this.phase2Mutate<ReviewSubmitToAgentResult>("review.submitToAgent", {
      sessionId: params.sessionId,
      tabId: params.tabId,
      commentIds: params.commentIds,
      preamble: params.preamble,
    });
  }

  fsWrite(params: FsWriteParams): Promise<RpcMutationResult<FsWriteResult>> {
    return this.phase2Mutate<FsWriteResult>("fs.write", {
      sessionId: params.sessionId,
      path: params.path,
      text: params.text,
      dataB64: params.dataB64,
      expectedMtimeMs: params.expectedMtimeMs,
      expectedEtag: params.expectedEtag,
      createParents: params.createParents,
    });
  }

  fsMkdir(params: FsMkdirParams): Promise<RpcMutationResult<FsMkdirResult>> {
    return this.phase2Mutate<FsMkdirResult>("fs.mkdir", {
      sessionId: params.sessionId,
      path: params.path,
      recursive: params.recursive,
    });
  }

  fsRename(params: FsRenameParams): Promise<RpcMutationResult<FsRenameResult>> {
    return this.phase2Mutate<FsRenameResult>("fs.rename", {
      sessionId: params.sessionId,
      from: params.from,
      to: params.to,
    });
  }

  fsDelete(params: FsDeleteParams): Promise<RpcMutationResult<FsDeleteResult>> {
    return this.phase2Mutate<FsDeleteResult>("fs.delete", {
      sessionId: params.sessionId,
      path: params.path,
      recursive: params.recursive,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-636 — Multi-Tracker Issues & Issue Pipeline (`issuesPipeline: 1`)
  // -------------------------------------------------------------------------

  issuesList(params: IssuesListParams): Promise<IssuesListResult> {
    return this.phase2Read<IssuesListResult>("issues.list", {
      provider: params.provider,
      projectId: params.projectId,
      sessionId: params.sessionId,
      state: params.state,
      search: params.search,
      assignedToMe: params.assignedToMe,
      assignee: params.assignee,
      labels: params.labels,
      teamId: params.teamId,
      jiraProjectKey: params.jiraProjectKey,
      sort: params.sort,
    });
  }

  issuesGet(params: IssuesGetParams): Promise<IssuesGetResult> {
    return this.phase2Read<IssuesGetResult>("issues.get", {
      provider: params.provider,
      id: params.id,
      projectId: params.projectId,
      sessionId: params.sessionId,
    });
  }

  issuesComments(params: IssuesCommentsParams): Promise<IssuesCommentsResult> {
    return this.phase2Read<IssuesCommentsResult>("issues.comments", {
      provider: params.provider,
      id: params.id,
      cursor: params.cursor,
      projectId: params.projectId,
      sessionId: params.sessionId,
    });
  }

  issuesClaims(params: IssuesClaimsParams): Promise<IssuesClaimsResult> {
    return this.phase2Read<IssuesClaimsResult>("issues.claims", {
      provider: params.provider,
      projectId: params.projectId,
      sessionId: params.sessionId,
      issueUrls: params.issueUrls,
    });
  }

  pipelineStatus(params: PipelineStatusParams = {}): Promise<PipelineStatusResult> {
    return this.phase2Read<PipelineStatusResult>("pipeline.status", {
      sessionId: params.sessionId,
      pipelineId: params.pipelineId,
      projectId: params.projectId,
    });
  }

  issuesCreate(params: IssuesCreateParams): Promise<RpcMutationResult<IssuesGetResult>> {
    return this.phase2Mutate<IssuesGetResult>("issues.create", {
      provider: params.provider,
      projectId: params.projectId,
      sessionId: params.sessionId,
      title: params.title,
      description: params.description,
      teamId: params.teamId,
      assignees: params.assignees,
      labels: params.labels,
      stateId: params.stateId,
      priority: params.priority,
    });
  }

  issuesUpdate(params: IssuesUpdateParams): Promise<RpcMutationResult<IssuesGetResult>> {
    return this.phase2Mutate<IssuesGetResult>("issues.update", {
      provider: params.provider,
      id: params.id,
      projectId: params.projectId,
      sessionId: params.sessionId,
      title: params.title,
      description: params.description,
      expectedUpdatedAt: params.expectedUpdatedAt,
      expectedDescription: params.expectedDescription,
      state: params.state,
      assignees: params.assignees,
      labels: params.labels,
      priority: params.priority,
    });
  }

  issuesComment(params: IssuesCommentParams): Promise<RpcMutationResult<IssuesCommentResult>> {
    return this.phase2Mutate<IssuesCommentResult>("issues.comment", {
      provider: params.provider,
      id: params.id,
      body: params.body,
      projectId: params.projectId,
      sessionId: params.sessionId,
    });
  }

  issuesCommentEdit(params: IssuesCommentEditParams): Promise<RpcMutationResult<IssuesCommentResult>> {
    return this.phase2Mutate<IssuesCommentResult>("issues.commentEdit", {
      provider: params.provider,
      id: params.id,
      commentId: params.commentId,
      body: params.body,
      projectId: params.projectId,
      sessionId: params.sessionId,
    });
  }

  issuesCommentDelete(params: IssuesCommentDeleteParams): Promise<RpcMutationResult<IssuesCommentDeleteResult>> {
    return this.phase2Mutate<IssuesCommentDeleteResult>("issues.commentDelete", {
      provider: params.provider,
      id: params.id,
      commentId: params.commentId,
      projectId: params.projectId,
      sessionId: params.sessionId,
    });
  }

  issuesOptions(params: IssuesOptionsParams): Promise<IssuesOptionsResult> {
    return this.phase2Read<IssuesOptionsResult>("issues.options", {
      provider: params.provider,
      id: params.id,
      teamId: params.teamId,
      refresh: params.refresh,
      projectId: params.projectId,
      sessionId: params.sessionId,
    });
  }

  issuesProjects(params: IssuesProjectsParams): Promise<IssuesProjectsResult> {
    return this.phase2Read<IssuesProjectsResult>("issues.projects", {
      provider: params.provider,
    });
  }

  pipelineStart(params: PipelineStartParams): Promise<RpcMutationResult<PipelineStartResult>> {
    return this.phase2Mutate<PipelineStartResult>("pipeline.start", {
      sessionId: params.sessionId,
      tabId: params.tabId,
      autoMerge: params.autoMerge,
      resolveConflicts: params.resolveConflicts,
      adoptPr: params.adoptPr,
    });
  }

  pipelinePause(pipelineId: string): Promise<RpcMutationResult<PipelineControlResult>> {
    return this.phase2Mutate<PipelineControlResult>("pipeline.pause", { pipelineId });
  }

  pipelineResume(pipelineId: string): Promise<RpcMutationResult<PipelineControlResult>> {
    return this.phase2Mutate<PipelineControlResult>("pipeline.resume", { pipelineId });
  }

  pipelineCancel(pipelineId: string): Promise<RpcMutationResult<PipelineCancelResult>> {
    return this.phase2Mutate<PipelineCancelResult>("pipeline.cancel", { pipelineId });
  }

  pipelineConfigure(params: PipelineConfigureParams): Promise<RpcMutationResult<PipelineConfigureResult>> {
    return this.phase2Mutate<PipelineConfigureResult>("pipeline.configure", {
      pipelineId: params.pipelineId,
      projectId: params.projectId,
      autoMerge: params.autoMerge,
      resolveConflicts: params.resolveConflicts,
      enabled: params.enabled,
      requirePerson: params.requirePerson,
      maxRounds: params.maxRounds,
      maxResolutions: params.maxResolutions,
      mergeMethod: params.mergeMethod,
    });
  }

  pipelineApprovePlan(pipelineId: string): Promise<RpcMutationResult<PipelineControlResult>> {
    return this.phase2Mutate<PipelineControlResult>("pipeline.approvePlan", { pipelineId });
  }

  pipelineRequestPlanChanges(params: PipelineRequestPlanChangesParams): Promise<RpcMutationResult<PipelineControlResult>> {
    return this.phase2Mutate<PipelineControlResult>("pipeline.requestPlanChanges", {
      pipelineId: params.pipelineId,
      feedback: params.feedback,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-637 — SSH Fleet & Workspace Transfer (`multiMachineTransfer: 1`)
  // -------------------------------------------------------------------------

  sshFleetList(params: SshFleetListParams = {}): Promise<SshFleetListResult> {
    return this.phase2Read<SshFleetListResult>("sshFleet.list", {
      includeDiscovered: params.includeDiscovered,
    });
  }

  transferTargets(params: TransferTargetsParams = {}): Promise<TransferTargetsResult> {
    return this.phase2Read<TransferTargetsResult>("transfer.targets", {
      sessionId: params.sessionId,
    });
  }

  transferStatus(params: TransferStatusParams = {}): Promise<TransferStatusResult> {
    return this.phase2Read<TransferStatusResult>("transfer.status", {
      transferId: params.transferId,
      sessionId: params.sessionId,
    });
  }

  transferStart(params: TransferStartParams): Promise<RpcMutationResult<TransferStartResult>> {
    return this.phase2Mutate<TransferStartResult>("transfer.start", {
      sessionId: params.sessionId,
      targetId: params.targetId,
      includeUncommitted: params.includeUncommitted,
      includeConversation: params.includeConversation,
      createWorktree: params.createWorktree,
      branch: params.branch,
    });
  }

  transferCancel(params: TransferCancelParams): Promise<RpcMutationResult<TransferCancelResult>> {
    return this.phase2Mutate<TransferCancelResult>("transfer.cancel", {
      transferId: params.transferId,
    });
  }

  // -------------------------------------------------------------------------
  // Phase 3 Capabilities & RPCs (PRO-638, PRO-639, PRO-640)
  // -------------------------------------------------------------------------

  /** Whether this computer supports PRO-638 full bots authoring & management (`botsManage: 1`). */
  async hasBotsManage(): Promise<boolean> {
    return (await this.features()).botsManage === 1;
  }

  /** Whether this computer supports PRO-639 live Swarm Board & Orchestrator Runs (`swarmOrchestration: 1`). */
  async hasSwarmOrchestration(): Promise<boolean> {
    return (await this.features()).swarmOrchestration === 1;
  }

  /** Whether this computer supports PRO-640 local automations & Resident Personas (`automations: 1`). */
  async hasAutomations(): Promise<boolean> {
    return (await this.features()).automations === 1;
  }

  // -------------------------------------------------------------------------
  // PRO-638 — Bots Authoring & Management (`botsManage: 1`)
  // -------------------------------------------------------------------------

  botsTemplates(): Promise<BotsTemplatesResult> {
    return this.phase2Read<BotsTemplatesResult>("bots.templates", {});
  }

  botsSuggestions(params: BotsSuggestionsParams): Promise<BotsSuggestionsResult> {
    return this.phase2Read<BotsSuggestionsResult>("bots.suggestions", { id: params.id });
  }

  botsFixDismiss(params: BotsFixDismissParams): Promise<RpcMutationResult<BotsFixDismissResult>> {
    return this.phase2Mutate<BotsFixDismissResult>("bots.fixDismiss", {
      id: params.id,
      fixId: params.fixId,
    });
  }

  botsCheckInNow(params: BotsCheckInActionParams): Promise<RpcMutationResult<BotsCheckInActionResult>> {
    return this.phase2Mutate<BotsCheckInActionResult>("bots.checkInNow", {
      id: params.id,
      checkInId: params.checkInId,
      sessionId: params.sessionId,
    });
  }

  botsCheckInCancel(params: BotsCheckInActionParams): Promise<RpcMutationResult<BotsCheckInActionResult>> {
    return this.phase2Mutate<BotsCheckInActionResult>("bots.checkInCancel", {
      id: params.id,
      checkInId: params.checkInId,
      sessionId: params.sessionId,
    });
  }

  botsMemory(params: BotsMemoryParams): Promise<BotsMemoryResult> {
    return this.phase2Read<BotsMemoryResult>("bots.memory", { id: params.id });
  }

  botsBrief(): Promise<BotsBriefResult> {
    return this.phase2Read<BotsBriefResult>("bots.brief", {});
  }

  botsHandoffs(params: BotsHandoffsParams = {}): Promise<BotsHandoffsResult> {
    return this.phase2Read<BotsHandoffsResult>("bots.handoffs", { id: params.id });
  }

  botsSpend(params: BotsSpendParams = {}): Promise<BotsSpendResult> {
    return this.phase2Read<BotsSpendResult>("bots.spend", { id: params.id });
  }

  botsChatApps(params: BotsChatAppsParams): Promise<BotsChatAppsResult> {
    return this.phase2Read<BotsChatAppsResult>("bots.chatApps", { id: params.id });
  }

  botsQuietHours(params: BotsQuietHoursParams): Promise<BotsQuietHoursResult> {
    return this.phase2Read<BotsQuietHoursResult>("bots.quietHours", { id: params.id });
  }

  botsCreate(params: BotsCreateParams): Promise<RpcMutationResult<BotsCreateResult>> {
    return this.phase2Mutate<BotsCreateResult>("bots.create", {
      roleTemplateId: params.roleTemplateId,
      name: params.name,
      roleTitle: params.roleTitle,
      harness: params.harness,
      model: params.model,
      effort: params.effort,
      access: params.access,
      reportsTo: params.reportsTo,
      worksIn: params.worksIn,
      roleText: params.roleText,
      quietHours: params.quietHours,
    });
  }

  botsUpdate(params: BotsUpdateParams): Promise<RpcMutationResult<BotsUpdateResult>> {
    return this.phase2Mutate<BotsUpdateResult>("bots.update", {
      id: params.id,
      patch: compactParams(params.patch as Record<string, unknown>),
    });
  }

  botsDelete(params: BotsDeleteParams): Promise<RpcMutationResult<BotsDeleteResult>> {
    return this.phase2Mutate<BotsDeleteResult>("bots.delete", { id: params.id });
  }

  botsMove(params: BotsMoveParams): Promise<RpcMutationResult<BotsMoveResult>> {
    return this.phase2Mutate<BotsMoveResult>("bots.move", {
      id: params.id,
      destination: params.destination,
    });
  }

  botsResumeAll(): Promise<RpcMutationResult<BotsResumeAllResult>> {
    return this.phase2Mutate<BotsResumeAllResult>("bots.resumeAll", {});
  }

  botsWriteRole(params: BotsWriteRoleParams): Promise<RpcMutationResult<BotsWriteRoleResult>> {
    return this.phase2Mutate<BotsWriteRoleResult>("bots.writeRole", {
      id: params.id,
      text: params.text,
      expectedHash: params.expectedHash,
      expectedMtimeMs: params.expectedMtimeMs,
    });
  }

  botsWriteMemory(params: BotsWriteMemoryParams): Promise<RpcMutationResult<BotsWriteMemoryResult>> {
    return this.phase2Mutate<BotsWriteMemoryResult>("bots.writeMemory", {
      id: params.id,
      place: params.place,
      text: params.text,
      addNote: params.addNote,
      forgetLine: params.forgetLine,
      forgetIndex: params.forgetIndex,
      undoChange: params.undoChange,
      expectedHash: params.expectedHash,
      expectedMtimeMs: params.expectedMtimeMs,
    });
  }

  botsWriteBrief(params: BotsWriteBriefParams): Promise<RpcMutationResult<BotsBriefResult>> {
    return this.phase2Mutate<BotsBriefResult>("bots.writeBrief", {
      text: params.text,
      expectedHash: params.expectedHash,
      expectedMtimeMs: params.expectedMtimeMs,
    });
  }

  botsDutyCreate(params: BotsDutyCreateParams): Promise<RpcMutationResult<BotsDutyMutationResult>> {
    return this.phase2Mutate<BotsDutyMutationResult>("bots.dutyCreate", {
      id: params.id,
      input: compactParams(params.input as unknown as Record<string, unknown>),
    });
  }

  botsDutyUpdate(params: BotsDutyUpdateParams): Promise<RpcMutationResult<BotsDutyMutationResult>> {
    return this.phase2Mutate<BotsDutyMutationResult>("bots.dutyUpdate", {
      id: params.id,
      dutyId: params.dutyId,
      input: compactParams(params.input as unknown as Record<string, unknown>),
    });
  }

  botsDutyDelete(params: BotsDutyDeleteParams): Promise<RpcMutationResult<BotsDutyDeleteResult>> {
    return this.phase2Mutate<BotsDutyDeleteResult>("bots.dutyDelete", {
      id: params.id,
      dutyId: params.dutyId,
    });
  }

  botsDutyToggle(params: BotsDutyToggleParams): Promise<RpcMutationResult<BotsDutyMutationResult>> {
    return this.phase2Mutate<BotsDutyMutationResult>("bots.dutyToggle", {
      id: params.id,
      dutyId: params.dutyId,
      enabled: params.enabled,
    });
  }

  botsDutyRunNow(params: BotsDutyRunNowParams): Promise<RpcMutationResult<BotsDutyRunNowResult>> {
    return this.phase2Mutate<BotsDutyRunNowResult>("bots.dutyRunNow", {
      id: params.id,
      dutyId: params.dutyId,
    });
  }

  botsItemGive(params: BotsItemGiveParams): Promise<RpcMutationResult<BotsItemDeliveryResult>> {
    return this.phase2Mutate<BotsItemDeliveryResult>("bots.itemGive", {
      id: params.id,
      title: params.title,
      summary: params.summary,
      start: params.start,
    });
  }

  botsItemComment(params: BotsItemCommentParams): Promise<RpcMutationResult<BotsItemDeliveryResult>> {
    return this.phase2Mutate<BotsItemDeliveryResult>("bots.itemComment", {
      id: params.id,
      number: params.number,
      text: params.text,
    });
  }

  botsItemStop(params: BotsItemStopParams): Promise<RpcMutationResult<BotsItemStopResult>> {
    return this.phase2Mutate<BotsItemStopResult>("bots.itemStop", {
      id: params.id,
      number: params.number,
    });
  }

  botsItemResend(params: BotsItemResendParams): Promise<RpcMutationResult<BotsItemDeliveryResult>> {
    return this.phase2Mutate<BotsItemDeliveryResult>("bots.itemResend", {
      id: params.id,
      number: params.number,
    });
  }

  botsItemReopen(params: BotsItemReopenParams): Promise<RpcMutationResult<BotsItemDeliveryResult>> {
    return this.phase2Mutate<BotsItemDeliveryResult>("bots.itemReopen", {
      id: params.id,
      number: params.number,
    });
  }

  botsHandoffAction(params: BotsHandoffActionParams): Promise<RpcMutationResult<BotsHandoffActionResult>> {
    if (params.action === "stop") {
      return this.phase2Mutate<BotsHandoffActionResult>("bots.handoffAction", {
        action: "stop",
        number: params.number,
      });
    }
    if (params.action === "resend") {
      return this.phase2Mutate<BotsHandoffActionResult>("bots.handoffAction", {
        action: "resend",
        message: params.message,
      });
    }
    return this.phase2Mutate<BotsHandoffActionResult>("bots.handoffAction", {
      action: "handItem",
      id: params.id,
      to: params.to,
      number: params.number,
      note: params.note,
      due: params.due,
    });
  }

  botsChatAppUpdate(params: BotsChatAppUpdateParams): Promise<RpcMutationResult<BotsChatAppsResult>> {
    switch (params.action) {
      case "alsoSends":
        return this.phase2Mutate<BotsChatAppsResult>("bots.chatAppUpdate", {
          id: params.id,
          action: "alsoSends",
          services: params.services,
        });
      case "link":
        return this.phase2Mutate<BotsChatAppsResult>("bots.chatAppUpdate", {
          id: params.id,
          action: "link",
          service: params.service,
        });
      case "unlink":
        return this.phase2Mutate<BotsChatAppsResult>("bots.chatAppUpdate", {
          id: params.id,
          action: "unlink",
          service: params.service,
          chat: params.chat,
        });
      case "connect":
        return this.phase2Mutate<BotsChatAppsResult>("bots.chatAppUpdate", {
          id: params.id,
          action: "connect",
          service: params.service,
          token: params.token,
          botToken: params.botToken,
          appToken: params.appToken,
        });
      case "disconnect":
        return this.phase2Mutate<BotsChatAppsResult>("bots.chatAppUpdate", {
          id: params.id,
          action: "disconnect",
          service: params.service,
        });
    }
  }

  botsSetQuietHours(params: BotsSetQuietHoursParams): Promise<RpcMutationResult<BotsQuietHoursResult>> {
    return this.phase2Mutate<BotsQuietHoursResult>("bots.setQuietHours", {
      id: params.id,
      quietHours: params.quietHours,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-639 — Live swarm Board & Orchestrator Runs (`swarmOrchestration: 1`)
  // -------------------------------------------------------------------------

  swarmOverview(params: SwarmOverviewParams = {}): Promise<SwarmOverviewResult> {
    return this.phase2Read<SwarmOverviewResult>("swarm.overview", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
    });
  }

  swarmBoard(params: SwarmBoardParams = {}): Promise<SwarmBoardResult> {
    return this.phase2Read<SwarmBoardResult>("swarm.board", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
      since: params.since,
      limit: params.limit,
      channel: params.channel,
      threadId: params.threadId,
    });
  }

  swarmMembers(params: SwarmMembersParams = {}): Promise<SwarmMembersResult> {
    return this.phase2Read<SwarmMembersResult>("swarm.members", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
      includeKilled: params.includeKilled,
    });
  }

  swarmSubscribe(params: SwarmSubscribeParams = {}): Promise<SwarmSubscribeResult> {
    return this.phase2Read<SwarmSubscribeResult>("swarm.subscribe", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
    });
  }

  swarmUnsubscribe(params: SwarmUnsubscribeParams): Promise<SwarmUnsubscribeResult> {
    return this.phase2Read<SwarmUnsubscribeResult>("swarm.unsubscribe", {
      subscriptionId: params.subscriptionId,
    });
  }

  swarmPostMessage(params: SwarmPostMessageParams): Promise<RpcMutationResult<SwarmPostMessageResult>> {
    return this.phase2Mutate<SwarmPostMessageResult>("swarm.postMessage", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
      text: params.text,
      author: params.author,
      threadId: params.threadId,
      replyToSeq: params.replyToSeq,
      tags: params.tags,
      channel: params.channel,
    });
  }

  swarmAddWorker(params: SwarmAddWorkerParams): Promise<RpcMutationResult<SwarmMemberMutationResult>> {
    return this.phase2Mutate<SwarmMemberMutationResult>("swarm.addWorker", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
      name: params.name,
      brief: params.brief,
      role: params.role,
      model: params.model,
      workspaceMode: params.workspaceMode,
      ownedSlice: params.ownedSlice,
      threadId: params.threadId,
    });
  }

  swarmSwitchModel(params: SwarmSwitchModelParams): Promise<RpcMutationResult<SwarmMemberMutationResult>> {
    return this.phase2Mutate<SwarmMemberMutationResult>("swarm.switchModel", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
      name: params.name,
      model: params.model,
    });
  }

  swarmKillWorker(params: SwarmKillWorkerParams): Promise<RpcMutationResult<SwarmMemberMutationResult>> {
    return this.phase2Mutate<SwarmMemberMutationResult>("swarm.killWorker", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
      name: params.name,
    });
  }

  swarmSetTitle(params: SwarmSetTitleParams): Promise<RpcMutationResult<SwarmSetTitleResult>> {
    return this.phase2Mutate<SwarmSetTitleResult>("swarm.setTitle", {
      swarmId: params.swarmId,
      sessionId: params.sessionId,
      title: params.title,
    });
  }

  runsList(params: RunsListParams = {}): Promise<RunsListResult> {
    return this.phase2Read<RunsListResult>("runs.list", {
      sessionId: params.sessionId,
      state: params.state,
    });
  }

  runsGet(params: RunsGetParams): Promise<RunsGetResult> {
    return this.phase2Read<RunsGetResult>("runs.get", {
      runId: params.runId,
      sessionId: params.sessionId,
    });
  }

  runsPieces(params: RunsPiecesParams): Promise<RunsPiecesResult> {
    return this.phase2Read<RunsPiecesResult>("runs.pieces", {
      runId: params.runId,
    });
  }

  runsCreate(params: RunsCreateParams): Promise<RpcMutationResult<RunsCreateResult>> {
    return this.phase2Mutate<RunsCreateResult>("runs.create", {
      sessionId: params.sessionId,
      plan: params.plan,
    });
  }

  runsApprovePlan(params: RunsApprovePlanParams): Promise<RpcMutationResult<RunsApprovePlanResult>> {
    return this.phase2Mutate<RunsApprovePlanResult>("runs.approvePlan", {
      runId: params.runId,
    });
  }

  runsRejectPlan(params: RunsRejectPlanParams): Promise<RpcMutationResult<RunsRejectPlanResult>> {
    return this.phase2Mutate<RunsRejectPlanResult>("runs.rejectPlan", {
      runId: params.runId,
      reason: params.reason,
    });
  }

  runsRetryPiece(params: RunsRetryPieceParams): Promise<RpcMutationResult<RunsRetryPieceResult>> {
    return this.phase2Mutate<RunsRetryPieceResult>("runs.retryPiece", {
      runId: params.runId,
      pieceId: params.pieceId,
      note: params.note,
    });
  }

  runsSendBackPiece(params: RunsSendBackPieceParams): Promise<RpcMutationResult<RunsSendBackPieceResult>> {
    return this.phase2Mutate<RunsSendBackPieceResult>("runs.sendBackPiece", {
      runId: params.runId,
      pieceId: params.pieceId,
      note: params.note,
    });
  }

  runsTakeOverPiece(params: RunsTakeOverPieceParams): Promise<RpcMutationResult<RunsTakeOverPieceResult>> {
    return this.phase2Mutate<RunsTakeOverPieceResult>("runs.takeOverPiece", {
      runId: params.runId,
      pieceId: params.pieceId,
    });
  }

  runsWidenScope(params: RunsWidenScopeParams): Promise<RpcMutationResult<RunsWidenScopeResult>> {
    return this.phase2Mutate<RunsWidenScopeResult>("runs.widenScope", {
      runId: params.runId,
      pieceId: params.pieceId,
      own: params.own,
    });
  }

  runsMerge(params: RunsMergeParams): Promise<RpcMutationResult<RunsMergeResult>> {
    return this.phase2Mutate<RunsMergeResult>("runs.merge", {
      runId: params.runId,
      skip: params.skip,
      recheck: params.recheck,
    });
  }

  runsCancel(params: RunsCancelParams): Promise<RpcMutationResult<RunsCancelResult>> {
    return this.phase2Mutate<RunsCancelResult>("runs.cancel", {
      runId: params.runId,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-640 — Standalone Automations & Resident Personas (`automations: 1`)
  // -------------------------------------------------------------------------

  automationsList(params: AutomationsListParams = {}): Promise<AutomationsListResult> {
    return this.phase2Read<AutomationsListResult>("automations.list", {
      includeDuties: params.includeDuties,
    });
  }

  automationsGet(params: AutomationsGetParams): Promise<AutomationsGetResult> {
    return this.phase2Read<AutomationsGetResult>("automations.get", { id: params.id });
  }

  automationsRuns(params: AutomationsRunsParams): Promise<AutomationsRunsResult> {
    return this.phase2Read<AutomationsRunsResult>("automations.runs", {
      id: params.id,
      limit: params.limit,
    });
  }

  residentsList(): Promise<ResidentsListResult> {
    return this.phase2Read<ResidentsListResult>("residents.list", {});
  }

  automationsCreate(params: AutomationsCreateParams): Promise<RpcMutationResult<AutomationsGetResult>> {
    return this.phase2Mutate<AutomationsGetResult>("automations.create", {
      input: compactParams(params.input as unknown as Record<string, unknown>),
    });
  }

  automationsUpdate(params: AutomationsUpdateParams): Promise<RpcMutationResult<AutomationsGetResult>> {
    return this.phase2Mutate<AutomationsGetResult>("automations.update", {
      id: params.id,
      input: compactParams(params.input as unknown as Record<string, unknown>),
    });
  }

  automationsDelete(params: AutomationsDeleteParams): Promise<RpcMutationResult<AutomationsDeleteResult>> {
    return this.phase2Mutate<AutomationsDeleteResult>("automations.delete", { id: params.id });
  }

  automationsSetEnabled(params: AutomationsSetEnabledParams): Promise<RpcMutationResult<AutomationsGetResult>> {
    return this.phase2Mutate<AutomationsGetResult>("automations.setEnabled", {
      id: params.id,
      enabled: params.enabled,
    });
  }

  automationsRunNow(params: AutomationsRunNowParams): Promise<RpcMutationResult<AutomationsRunNowResult>> {
    return this.phase2Mutate<AutomationsRunNowResult>("automations.runNow", { id: params.id });
  }

  residentsUpdate(params: ResidentsUpdateParams): Promise<RpcMutationResult<ResidentsMutationResult>> {
    return this.phase2Mutate<ResidentsMutationResult>("residents.update", {
      id: params.id,
      name: params.name,
      role: params.role,
      model: params.model,
      enabled: params.enabled,
      habits: params.habits,
      heartbeat: params.heartbeat,
      operatorScope: params.operatorScope,
      rotationPolicy: params.rotationPolicy,
    });
  }

  residentsSetEnabled(params: ResidentsSetEnabledParams): Promise<RpcMutationResult<ResidentsMutationResult>> {
    return this.phase2Mutate<ResidentsMutationResult>("residents.setEnabled", {
      id: params.id,
      enabled: params.enabled,
    });
  }

  // -------------------------------------------------------------------------
  // Phase 4 Capability Queries (PRO-641, PRO-642, PRO-643)
  // -------------------------------------------------------------------------

  /** Whether this computer supports PRO-641 Local & Team Artifacts (`artifacts: 1`). */
  async hasArtifacts(): Promise<boolean> {
    return (await this.features()).artifacts === 1;
  }

  /** Whether this computer supports PRO-641 Skills, Plugins & MCP Customizations (`customizations: 1`). */
  async hasCustomizations(): Promise<boolean> {
    return (await this.features()).customizations === 1;
  }

  /** Whether this computer supports PRO-641 Host & Project Admin RPCs (`hostAdmin: 1`). */
  async hasHostAdmin(): Promise<boolean> {
    return (await this.features()).hostAdmin === 1;
  }

  /** Whether this computer supports PRO-642 Full-Duplex Voice & Read Aloud TTS (`voiceDuplex: 1`). */
  async hasVoiceDuplex(): Promise<boolean> {
    return (await this.features()).voiceDuplex === 1;
  }

  /** Whether this computer supports PRO-643 Usage Stats, Quotas & Host Resources (`statsResources: 1`). */
  async hasStatsResources(): Promise<boolean> {
    return (await this.features()).statsResources === 1;
  }

  /** Whether this computer supports PRO-643 Forwarded Ports & Visual Snapshots (`previewsSnapshots: 1`). */
  async hasPreviewsSnapshots(): Promise<boolean> {
    return (await this.features()).previewsSnapshots === 1;
  }

  // -------------------------------------------------------------------------
  // PRO-641 — Artifacts (`artifacts: 1`)
  // -------------------------------------------------------------------------

  artifactsList(params: ArtifactsListParams): Promise<ArtifactsListResult> {
    return this.phase2Read<ArtifactsListResult>("artifacts.list", {
      sessionId: params.sessionId,
    });
  }

  async artifactsGet(params: ArtifactsGetParams, options?: { signal?: AbortSignal; onStream?: (content: ArtifactContent) => void; onProgress?: (loaded: number, total: number) => void }): Promise<ArtifactContent> {
    const checkCancelled = () => { if (options?.signal?.aborted) throw new Error("Download cancelled."); };
    checkCancelled();
    const native = options?.onStream ? (await import("../../modules/tx-media")).nativeMedia() : null;
    if (native) params = { ...params, chunked: true, offset: 0, maxBytes: MEDIA_BLOCK_BYTES };
    type ArtifactChunkPayload = ArtifactContent & {
      offset?: unknown;
      nextOffset?: unknown;
      hasMore?: unknown;
    };
    const baseParams: Record<string, unknown> = {
      sessionId: params.sessionId,
      slug: params.slug,
      version: params.version,
    };
    const explicitChunked = params.chunked === true;
    const firstParams = explicitChunked
      ? { ...baseParams, chunked: true, offset: params.offset, maxBytes: params.maxBytes }
      : { ...baseParams, offset: params.offset, maxBytes: params.maxBytes };
    let firstRes = await this.connection.request<ArtifactChunkPayload>("artifacts.get", compactParams(firstParams));
    if (
      !firstRes.ok
      && (explicitChunked || params.offset !== undefined || params.maxBytes !== undefined)
      && isUnknownFieldRefusal(firstRes.refusal, ["chunked", "offset", "maxBytes"])
    ) {
      // Older hosts reject `chunked` via `deny_unknown_fields`; fall back to the legacy inline request.
      const legacyRes = await this.connection.request<ArtifactChunkPayload>("artifacts.get", compactParams(baseParams));
      if (!legacyRes.ok) throw new HostRefusal(legacyRes.refusal.message, legacyRes.refusal.code);
      firstRes = legacyRes;
    } else if (!firstRes.ok) {
      throw new HostRefusal(firstRes.refusal.message, firstRes.refusal.code);
    }

    let first = firstRes.value;
    // If a default inline request hit the host's inline truncation limit, upgrade to chunked streaming.
    if (!explicitChunked && params.chunked !== false && first?.truncated === true && first.hasMore !== true) {
      const upgradedRes = await this.connection.request<ArtifactChunkPayload>(
        "artifacts.get",
        compactParams({ ...baseParams, chunked: true, offset: 0, maxBytes: params.maxBytes }),
      );
      if (upgradedRes.ok) {
        first = upgradedRes.value;
      } else if (!isUnknownFieldRefusal(upgradedRes.refusal, ["chunked", "offset", "maxBytes"])) {
        throw new HostRefusal(upgradedRes.refusal.message, upgradedRes.refusal.code);
      }
    }

    checkCancelled();
    if (!first || typeof first !== "object") {
      return first;
    }
    const baseContent = stripArtifactChunkFields(first);
    const contentType = typeof first.contentType === "string" ? first.contentType : "";
    const playbackType = /^(video|audio)\//i.test(contentType.trim());
    const isVideo = first.kind === "video" || contentType.startsWith("video/");
    if (first.hasMore !== true) {
      if (typeof first.dataBase64 === "string" && first.dataBase64.length > 0 && !first.localUri) {
        const cachedUri = await writeSingleChunkCacheMedia(contentType || "video/mp4", first.dataBase64);
        if (cachedUri) {
          return { ...baseContent, localUri: cachedUri };
        }
      }
      return baseContent;
    }

    if (native && options?.onStream && (isVideo || playbackType) && typeof first.dataBase64 === "string") {
      const stream = await startMediaStream(native, {
        data: first.dataBase64, offset: Number(first.offset ?? 0), sizeBytes: first.sizeBytes, mediaType: contentType, mediaVersion: String(first.version),
      }, async (offset, length) => {
        const next = await this.connection.request<ArtifactChunkPayload>("artifacts.get", {
          ...baseParams, version: first.version, chunked: true, offset, maxBytes: length,
        });
        if (!next.ok) throw new HostRefusal(next.refusal.message, next.refusal.code);
        const part = next.value;
        if (typeof part?.dataBase64 !== "string" || typeof part.offset !== "number") throw new Error("Invalid artifact range. Retry to reload it.");
        return { data: part.dataBase64, offset: part.offset, sizeBytes: part.sizeBytes, mediaType: part.contentType, mediaVersion: String(part.version) };
      }, options);
      const content = { ...baseContent, dataBase64: null, truncated: false, stream };
      try { options.onStream({ ...content, localUri: stream.uri, downloading: true }); }
      catch (error) { await stream.close(true); throw error; }
      await stream.done;
      return { ...content, localUri: stream.fileUri, downloading: false };
    }

    const initialOffset = typeof first.offset === "number" && Number.isFinite(first.offset) ? first.offset : 0;
    if (typeof first.nextOffset !== "number" || !Number.isFinite(first.nextOffset) || first.nextOffset <= initialOffset) {
      throw new HostRefusal("The computer sent an invalid artifact chunk.", "invalid_response");
    }

    const fetchNext = async (offset: number): Promise<ArtifactChunkPayload> => {
      checkCancelled();
      const nextRes = await this.connection.request<ArtifactChunkPayload>(
        "artifacts.get",
        compactParams({ ...baseParams, version: first.version, chunked: true, offset, maxBytes: params.maxBytes }),
      );
      checkCancelled();
      if (!nextRes.ok) throw new HostRefusal(nextRes.refusal.message, nextRes.refusal.code);
      if (nextRes.value.version !== first.version || nextRes.value.sizeBytes !== first.sizeBytes || nextRes.value.offset !== offset) {
        throw new Error("The artifact changed or returned an invalid range. Retry to reload it.");
      }
      return nextRes.value;
    };

    if (typeof first.text === "string" && first.dataBase64 === null) {
      const textParts: string[] = [first.text];
      let offset = first.nextOffset;
      while (true) {
        const chunk = await fetchNext(offset);
        if (typeof chunk.text === "string") {
          textParts.push(chunk.text);
        } else if (typeof chunk.dataBase64 === "string" && chunk.dataBase64.length > 0) {
          textParts.push(Buffer.from(chunk.dataBase64, "base64").toString("utf8"));
        }
        if (chunk.hasMore !== true) break;
        if (typeof chunk.nextOffset !== "number" || !Number.isFinite(chunk.nextOffset) || chunk.nextOffset <= offset) {
          throw new HostRefusal("The computer sent a non-advancing artifact chunk.", "invalid_response");
        }
        offset = chunk.nextOffset;
      }
      return {
        ...baseContent,
        truncated: false,
        text: textParts.join(""),
        dataBase64: null,
      };
    }

    const inlineLimit = first.inlineLimitBytes > 0 ? first.inlineLimitBytes : 512 * 1024;
    const writer = await openCacheMediaWriter(contentType);
    if (!writer && first.sizeBytes > 512 * 1024) throw new Error("Could not create a media cache file. Free some storage and retry.");
    const keepInlineBuffer = !writer || (!isVideo && first.sizeBytes > 0 && first.sizeBytes <= inlineLimit);
    const parts: Buffer[] = [];
    let totalBytes = 0;

    const appendBase64 = async (chunkBase64: string) => {
      const decoded = Buffer.from(chunkBase64, "base64");
      checkCancelled();
      totalBytes += decoded.length;
      if (totalBytes > first.sizeBytes) throw new Error("The artifact grew during download. Retry to reload it.");
      if (writer) await writer.write(decoded);
      options?.onProgress?.(totalBytes, first.sizeBytes);
      if (keepInlineBuffer && totalBytes <= inlineLimit) {
        parts.push(decoded);
      } else if (!writer) {
        parts.push(decoded);
      }
    };

    try {
      if (typeof first.dataBase64 === "string" && first.dataBase64.length > 0) {
        await appendBase64(first.dataBase64);
      }
      let offset = first.nextOffset;
      while (true) {
        const chunk = await fetchNext(offset);
        if (typeof chunk.dataBase64 === "string" && chunk.dataBase64.length > 0) {
          await appendBase64(chunk.dataBase64);
        } else if (chunk.dataBase64 !== "" && chunk.dataBase64 !== null) {
          throw new HostRefusal("The computer sent an invalid binary artifact chunk.", "invalid_response");
        }
        if (chunk.hasMore !== true) break;
        if (typeof chunk.nextOffset !== "number" || !Number.isFinite(chunk.nextOffset) || chunk.nextOffset <= offset) {
          throw new HostRefusal("The computer sent a non-advancing artifact chunk.", "invalid_response");
        }
        offset = chunk.nextOffset;
      }
      checkCancelled();
      if (totalBytes !== first.sizeBytes) throw new Error("The artifact download is incomplete. Retry to reload it.");
      if (writer) {
        writer.close();
        const inlineData = keepInlineBuffer && totalBytes <= inlineLimit
          ? Buffer.concat(parts).toString("base64")
          : null;
        return {
          ...baseContent,
          truncated: false,
          text: null,
          dataBase64: inlineData,
          localUri: writer.uri,
        };
      }
      return {
        ...baseContent,
        truncated: false,
        text: null,
        dataBase64: Buffer.concat(parts).toString("base64"),
      };
    } catch (cause) {
      writer?.remove();
      throw cause;
    }
  }

  teamArtifactsList(params: TeamArtifactsListParams = {}): Promise<TeamArtifactsListResult> {
    return this.phase2Read<TeamArtifactsListResult>("teamArtifacts.list", {
      orgId: params.orgId,
      includeTemplates: params.includeTemplates,
    });
  }

  teamArtifactsGet(params: TeamArtifactsGetParams): Promise<TeamArtifactContent> {
    return this.phase2Read<TeamArtifactContent>("teamArtifacts.get", {
      orgId: params.orgId,
      artifactId: params.artifactId,
      version: params.version,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-641 — Customizations (`customizations: 1`)
  // -------------------------------------------------------------------------

  customizationsList(params: CustomizationsListParams = {}): Promise<CustomizationsListResult> {
    return this.phase2Read<CustomizationsListResult>("customizations.list", {
      sessionId: params.sessionId,
      projectId: params.projectId,
      refresh: params.refresh,
    });
  }

  customizationsSetEnabled(
    params: CustomizationsSetEnabledParams,
  ): Promise<RpcMutationResult<CustomizationsSetEnabledResult>> {
    return this.phase2Mutate<CustomizationsSetEnabledResult>("customizations.setEnabled", {
      kind: params.kind,
      id: params.id,
      enabled: params.enabled,
    });
  }

  mcpProbe(params: McpProbeParams = {}): Promise<RpcMutationResult<McpProbeResult>> {
    return this.phase2Mutate<McpProbeResult>("mcp.probe", {
      id: params.id,
      sessionId: params.sessionId,
      harness: params.harness,
      forceRefresh: params.forceRefresh,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-641 — Host & Project Admin (`hostAdmin: 1`)
  // -------------------------------------------------------------------------

  actionsList(params: ActionsListParams = {}): Promise<ActionsListResult> {
    return this.phase2Read<ActionsListResult>("actions.list", {
      sessionId: params.sessionId,
      projectId: params.projectId,
    });
  }

  actionsStates(params: ActionsStatesParams): Promise<ActionsStatesResult> {
    return this.phase2Read<ActionsStatesResult>("actions.states", {
      sessionId: params.sessionId,
    });
  }

  actionsRun(params: ActionsRunParams): Promise<RpcMutationResult<ActionsRunResult>> {
    return this.phase2Mutate<ActionsRunResult>("actions.run", {
      sessionId: params.sessionId,
      actionId: params.actionId,
      restart: params.restart,
    });
  }

  setupStatus(params: SetupStatusParams): Promise<SetupStatusResult> {
    return this.phase2Read<SetupStatusResult>("setup.status", {
      sessionId: params.sessionId,
    });
  }

  setupRerun(params: SetupRerunParams): Promise<RpcMutationResult<SetupStatusResult>> {
    return this.phase2Mutate<SetupStatusResult>("setup.rerun", {
      sessionId: params.sessionId,
    });
  }

  accountsList(params: AccountsListParams = {}): Promise<AccountsListResult> {
    return this.phase2Read<AccountsListResult>("accounts.list", {
      provider: params.provider,
    });
  }

  accountsSetDefault(
    params: AccountsSetDefaultParams,
  ): Promise<RpcMutationResult<AccountsSetDefaultResult>> {
    return this.phase2Mutate<AccountsSetDefaultResult>("accounts.setDefault", {
      provider: params.provider,
      accountId: params.accountId,
      projectId: params.projectId,
    });
  }

  accountsSetAutoSwitch(
    params: AccountsSetAutoSwitchParams,
  ): Promise<RpcMutationResult<AccountsSetAutoSwitchResult>> {
    return this.phase2Mutate<AccountsSetAutoSwitchResult>("accounts.setAutoSwitch", {
      provider: params.provider,
      enabled: params.enabled,
      threshold: params.threshold,
      order: params.order,
      notifySwitch: params.notifySwitch,
      notifyNoneLeft: params.notifyNoneLeft,
      accountIds: params.accountIds,
    });
  }

  devicesList(): Promise<DevicesListResult> {
    return this.phase2Read<DevicesListResult>("devices.list", {});
  }

  devicesRevoke(params: DevicesRevokeParams): Promise<RpcMutationResult<DevicesRevokeResult>> {
    return this.phase2Mutate<DevicesRevokeResult>("devices.revoke", {
      deviceId: params.deviceId,
    });
  }

  updaterStatus(params: UpdaterStatusParams = {}): Promise<UpdaterStatusResult> {
    return this.phase2Read<UpdaterStatusResult>("updater.status", {
      checkNow: params.checkNow,
      channel: params.channel,
    });
  }

  updaterInstall(params: UpdaterInstallParams = {}): Promise<RpcMutationResult<UpdaterInstallResult>> {
    return this.phase2Mutate<UpdaterInstallResult>("updater.install", {
      updateId: params.updateId,
      channel: params.channel,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-642 — Full-Duplex Voice Mode & Read Aloud TTS (`voiceDuplex: 1`)
  // -------------------------------------------------------------------------

  voiceStatus(params: VoiceStatusParams = {}): Promise<VoiceStatusResult> {
    return this.phase2Read<VoiceStatusResult>("voice.status", {
      sessionId: params.sessionId,
    });
  }

  voiceStart(params: VoiceStartParams): Promise<RpcMutationResult<VoiceStartResult>> {
    return this.phase2Mutate<VoiceStartResult>("voice.start", {
      sessionId: params.sessionId,
      tabId: params.tabId,
      sampleRateHz: params.sampleRateHz,
      bargeInEnabled: params.bargeInEnabled,
      vadMode: params.vadMode,
    });
  }

  voiceStop(params: VoiceStopParams = {}): Promise<RpcMutationResult<VoiceStopResult>> {
    return this.phase2Mutate<VoiceStopResult>("voice.stop", {
      voiceSessionId: params.voiceSessionId,
      sessionId: params.sessionId,
      flush: params.flush,
    });
  }

  voiceInterrupt(params: VoiceInterruptParams = {}): Promise<RpcMutationResult<VoiceInterruptResult>> {
    return this.phase2Mutate<VoiceInterruptResult>("voice.interrupt", {
      voiceSessionId: params.voiceSessionId,
      sessionId: params.sessionId,
      reason: params.reason,
    });
  }

  voiceSendAudioChunk(
    params: VoiceSendAudioChunkParams,
  ): Promise<RpcMutationResult<VoiceSendAudioChunkResult>> {
    return this.phase2Mutate<VoiceSendAudioChunkResult>("voice.sendAudioChunk", {
      voiceSessionId: params.voiceSessionId,
      seq: params.seq,
      pcm16Base64: params.pcm16Base64,
      sampleRateHz: params.sampleRateHz,
      isFinal: params.isFinal,
      agentSpeaking: params.agentSpeaking,
    });
  }

  voiceTtsSynthesize(
    params: VoiceTtsSynthesizeParams,
  ): Promise<RpcMutationResult<VoiceTtsSynthesizeResult>> {
    return this.phase2Mutate<VoiceTtsSynthesizeResult>("voice.ttsSynthesize", {
      text: params.text,
      voiceId: params.voiceId,
      rate: params.rate,
      maxChunkChars: params.maxChunkChars,
      preferAudio: params.preferAudio,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-643 — Stats & Host Resources (`statsResources: 1`)
  // -------------------------------------------------------------------------

  statsUsage(params: StatsUsageParams = {}): Promise<StatsUsageResult> {
    return this.phase2Read<StatsUsageResult>("stats.usage", {
      days: params.days,
      refresh: params.refresh,
    });
  }

  statusQuotas(params: StatusQuotasParams = {}): Promise<StatusQuotasResult> {
    return this.phase2Read<StatusQuotasResult>("status.quotas", {
      refresh: params.refresh,
    });
  }

  statusResources(): Promise<StatusResourcesResult> {
    return this.phase2Read<StatusResourcesResult>("status.resources", {});
  }

  statusKillProcess(
    params: StatusKillProcessParams,
  ): Promise<RpcMutationResult<StatusKillProcessResult>> {
    return this.phase2Mutate<StatusKillProcessResult>("status.killProcess", {
      processId: params.processId,
      confirmed: params.confirmed,
    });
  }

  // -------------------------------------------------------------------------
  // PRO-643 — Previews & Visual Snapshots (`previewsSnapshots: 1`)
  // -------------------------------------------------------------------------

  portsList(params: PortsListParams = {}): Promise<PortsListResult> {
    return this.phase2Read<PortsListResult>("ports.list", {
      sessionId: params.sessionId,
    });
  }

  visualSnapshot(params: VisualSnapshotParams = {}): Promise<VisualSnapshotResult> {
    return this.phase2Read<VisualSnapshotResult>("visual.snapshot", {
      source: params.source,
      targetId: params.targetId,
      sessionId: params.sessionId,
      maxWidth: params.maxWidth,
    });
  }
}

/** Strips keys whose value is `undefined` while preserving explicit `null` values (e.g. `fs.write.expectedMtimeMs: null`). */
function compactParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Said when the computer stopped naming `bots`: its Bots setting is off, its system has no Bots yet (Windows), or it is older. */
export const BOTS_OFF = "Bots are off on this computer, or its system does not have them yet. Where it does, turn them on in Settings → Bots.";

function isNewSessionOptions(value: unknown): value is NewSessionOptions {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const strings = (item: unknown, ...keys: string[]) => !!item && typeof item === "object" && keys.every((key) => typeof (item as Record<string, unknown>)[key] === "string");
  return Array.isArray(record.projects) && record.projects.every((project) => strings(project, "id", "name") && typeof (project as NewSessionProject).git === "boolean")
    && Array.isArray(record.agents) && record.agents.every((agent) => strings(agent, "id", "name") && typeof (agent as NewSessionAgent).available === "boolean"
      && Array.isArray((agent as NewSessionAgent).models) && (agent as NewSessionAgent).models.every((model) => strings(model, "id", "label") && Array.isArray(model.efforts))
      && accountsReadable(agent as NewSessionAgent, strings))
    && Array.isArray(record.modes) && record.modes.every((mode) => strings(mode, "id", "label"))
    && typeof record.defaultMode === "string" && typeof record.nativeCodex === "boolean";
}

/** An agent's accounts, when listed: ids, labels and agents, a default among them, and project defaults that are ids. */
function accountsReadable(agent: NewSessionAgent, strings: (item: unknown, ...keys: string[]) => boolean): boolean {
  if (agent.accounts === undefined) return true;
  return Array.isArray(agent.accounts) && agent.accounts.every((account) => strings(account, "id", "label", "agent"))
    && (agent.defaultAccount === undefined || typeof agent.defaultAccount === "string")
    && (agent.projectDefaults === undefined || (!!agent.projectDefaults && typeof agent.projectDefaults === "object" && Object.values(agent.projectDefaults).every((id) => typeof id === "string")));
}

function isMacSettings(value: unknown): value is MacSettings {
  return !!value && typeof value === "object" && typeof (value as Record<string, unknown>).nativeCodex === "boolean";
}

export function mergeEvents(existing: AgentEvent[], incoming: AgentEvent[]): AgentEvent[] {
  return mergeAgentEvents(existing, incoming);
}

export type SyncPage = { deleted: true } | { deleted?: false; events: AgentEvent[]; cursor: SyncCursor; reset: boolean; hasMore: boolean; hasEarlier: boolean };
/** A conversation a prefetch sent (#1283): the page `session.sync` would have read from `after`. */
export interface Prefetched { sessionId: string; tabId: string; after?: SyncCursor; page: Exclude<SyncPage, { deleted: true }> }
/** The turns one "Load earlier" asks a Mac that bounds its pages for (#1283). */
export const EARLIER_TURNS = 10;

/** A `session.sync` page for this conversation, contiguous with `cursor`; throws on anything else. */
export function checkSyncPage(value: unknown, sessionId: string, tabId: string, cursor?: SyncCursor): SyncPage {
  const page = value as SyncPage;
  if (page?.deleted === true) return page;
  if (!page || !Array.isArray(page.events) || page.events.length > 500 || !page.events.every((e) => isAgentEvent(e) && e.sessionId === sessionId && e.tabId === tabId) || !isSyncCursor(page.cursor) || typeof page.reset !== "boolean" || typeof page.hasMore !== "boolean" || typeof page.hasEarlier !== "boolean") throw new Error("Invalid transcript sync response");
  if (!page.reset && (!cursor || page.cursor.offset !== cursor.offset + page.events.length || (page.hasMore && !page.events.length))) throw new Error("Non-contiguous transcript sync response");
  return page;
}

/** Only lists of names, per organization, are cloud pins; anything else of a reply is left out. */
export function readCloudPins(value: unknown): Record<string, string[]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const pins: Record<string, string[]> = {};
  for (const [orgId, list] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const names = list.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    if (names.length) pins[orgId] = names;
  }
  return pins;
}

export function isSessionSummary(value: unknown): value is SessionSummary {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.title === "string" && typeof record.project === "string" && typeof record.worktree === "string" && typeof record.modified === "string" && Array.isArray(record.tabs) && record.tabs.every(isSummaryTab);
}

function isSummaryTab(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.harness === "string" && ["idle", "in_progress", "completed", "waiting"].includes(String(record.status));
}

function isChatNote(value: unknown): value is ChatNote {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const author = record.author as Record<string, unknown> | undefined;
  return typeof record.id === "string" && typeof record.body === "string" && typeof record.createdAt === "number" && !!author && typeof author.userId === "string" && (author.displayName === undefined || typeof author.displayName === "string");
}

/** A promotion this phone cannot read only costs the note its de-duplication; the note is still shown. */
function readNote(value: unknown): ChatNote[] {
  if (!isChatNote(value)) return [];
  const { promotedTo, ...note } = value as ChatNote & { promotedTo?: unknown };
  const promotions = Array.isArray(promotedTo) ? promotedTo.filter(isNotePromotion) : [];
  return [promotions.length ? { ...note, promotedTo: promotions } : note];
}

function isNotePromotion(value: unknown): value is NotePromotion {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.tabId === "string" && typeof record.seq === "number";
}

function readHostStatus(value: unknown): HostStatus | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.protocolVersion !== "number"
    || typeof record.product !== "string"
    || (record.deviceScope !== "driver" && record.deviceScope !== "viewer" && record.deviceScope !== "session")
  ) {
    return null;
  }
  return {
    protocolVersion: record.protocolVersion,
    product: record.product,
    deviceScope: record.deviceScope,
  };
}

function readDeletePreflight(value: unknown): SessionDeletePreflight | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (
    typeof r.sessionId !== "string"
    || typeof r.unpushedCommits !== "number"
    || (r.openPrUrl !== null && r.openPrUrl !== undefined && typeof r.openPrUrl !== "string")
    || typeof r.dirtyFiles !== "number"
    || typeof r.isWorktree !== "boolean"
  ) {
    return null;
  }
  return {
    sessionId: r.sessionId,
    unpushedCommits: r.unpushedCommits,
    openPrUrl: typeof r.openPrUrl === "string" ? r.openPrUrl : null,
    dirtyFiles: r.dirtyFiles,
    isWorktree: r.isWorktree,
    ...(typeof r.scratchFiles === "number" && Number.isSafeInteger(r.scratchFiles) && r.scratchFiles > 0
      ? { scratchFiles: r.scratchFiles } : {}),
  };
}

function readLifecycleTab(value: unknown): LifecycleTabInfo | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (
    typeof r.id !== "string"
    || typeof r.harness !== "string"
    || typeof r.model !== "string"
    || typeof r.permissionMode !== "string"
    || typeof r.status !== "string"
    || typeof r.modified !== "string"
  ) {
    return null;
  }
  return {
    id: r.id,
    title: typeof r.title === "string" ? r.title : null,
    harness: r.harness,
    model: r.model,
    effort: typeof r.effort === "string" ? r.effort : null,
    permissionMode: r.permissionMode,
    status: r.status,
    modified: r.modified,
  };
}

function isSessionFileHit(value: unknown): value is SessionFileHit {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.path === "string" && typeof r.name === "string" && typeof r.score === "number";
}

function isSessionSlashCommand(value: unknown): value is SessionSlashCommand {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.name === "string" && typeof r.description === "string" && typeof r.source === "string"
    && (r.argumentHint === undefined || typeof r.argumentHint === "string");
}

function isSessionSubagent(value: unknown): value is SessionSubagent {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.name === "string" && typeof r.description === "string" && typeof r.source === "string";
}

function isHostSnippet(value: unknown): value is HostSnippet {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.id === "string"
    && typeof r.name === "string"
    && typeof r.keyword === "string"
    && typeof r.body === "string"
    && (r.scope === "personal" || r.scope === "organization")
    && typeof r.readOnly === "boolean"
    && typeof r.createdAt === "string"
    && typeof r.updatedAt === "string";
}

function isModelLoadoutSlot(value: unknown): value is ModelLoadoutSlot {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.slot === "number"
    && typeof r.agent === "string"
    && typeof r.model === "string"
    && (r.effort === null || typeof r.effort === "string")
    && typeof r.fast === "boolean";
}

function isMessageQueue(value: unknown): value is MessageQueue {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.seq === "number" && !!r.held && typeof r.held === "object" && Array.isArray(r.phone);
}

function isTurnCheckpointFile(value: unknown): value is TurnCheckpointFile {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.path === "string"
    && typeof r.status === "string"
    && typeof r.additions === "number"
    && typeof r.deletions === "number";
}

function isTurnCheckpointSummary(value: unknown): value is TurnCheckpointSummary {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.seq === "number"
    && typeof r.number === "number"
    && typeof r.reviewed === "boolean"
    && typeof r.undone === "boolean"
    && typeof r.restored === "boolean"
    && typeof r.canRestoreUndo === "boolean"
    && typeof r.fileCount === "number"
    && Array.isArray(r.files)
    && r.files.every(isTurnCheckpointFile);
}

function readSideQuestionAnswer(value: unknown): SideQuestionAnswer | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (
    typeof r.requestId !== "string"
    || typeof r.answer !== "string"
    || typeof r.harness !== "string"
    || typeof r.model !== "string"
    || typeof r.durationMs !== "number"
  ) {
    return null;
  }
  return {
    requestId: r.requestId,
    answer: r.answer,
    harness: r.harness,
    model: r.model,
    durationMs: r.durationMs,
  };
}

function readResetChatPreview(value: unknown): ResetChatPreview | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const strategies: RewindStrategy[] = ["nativeJsonl", "freshSession", "contextHandoff", "none"];
  if (
    typeof r.canRevertFiles !== "boolean"
    || !Array.isArray(r.files)
    || !Array.isArray(r.overlap)
    || typeof r.isRunning !== "boolean"
    || !strategies.includes(r.rewindStrategy as RewindStrategy)
  ) {
    return null;
  }
  return {
    canRevertFiles: r.canRevertFiles,
    unavailableReason: typeof r.unavailableReason === "string" ? r.unavailableReason : null,
    files: r.files.filter((f): f is ResetPreviewFile =>
      !!f && typeof f === "object"
      && typeof (f as ResetPreviewFile).path === "string"
      && typeof (f as ResetPreviewFile).status === "string"
      && typeof (f as ResetPreviewFile).additions === "number"
      && typeof (f as ResetPreviewFile).deletions === "number"),
    overlap: r.overlap.filter((p): p is string => typeof p === "string"),
    overlapToken: typeof r.overlapToken === "string" ? r.overlapToken : null,
    isRunning: r.isRunning,
    rewindStrategy: r.rewindStrategy as RewindStrategy,
  };
}

function isShellTerminalTab(value: unknown): value is ShellTerminalTab {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.tabId === "string"
    && typeof r.title === "string"
    && typeof r.shell === "string"
    && typeof r.cols === "number"
    && typeof r.rows === "number"
    && typeof r.running === "boolean"
    && (r.exitCode === null || typeof r.exitCode === "number");
}

function isUnknownFieldRefusal(
  refusal: { code?: string; message?: string },
  fieldNames: readonly string[],
): boolean {
  if (refusal.code !== "invalid_params") return false;
  const message = refusal.message ?? "";
  if (/unknown field/i.test(message)) return true;
  return fieldNames.some((name) => message.includes(name));
}

function stripArtifactChunkFields(
  payload: ArtifactContent & { offset?: unknown; nextOffset?: unknown; hasMore?: unknown },
): ArtifactContent {
  const { offset: _offset, nextOffset: _nextOffset, hasMore: _hasMore, ...rest } = payload;
  return rest;
}

async function writeSingleChunkCacheMedia(mediaType: string, dataBase64: string): Promise<string | null> {
  const writer = await openCacheMediaWriter(mediaType);
  if (!writer) return null;
  try {
    await writer.write(Buffer.from(dataBase64, "base64"));
    writer.close();
    return writer.uri;
  } catch {
    writer.remove();
    return null;
  }
}

interface MediaChunkWriter {
  uri: string;
  write(bytes: Uint8Array): Promise<void>;
  close(): void;
  remove(): void;
}

async function openCacheMediaWriter(mediaType: string): Promise<MediaChunkWriter | null> {
  try {
    const fsMod = (await import("expo-file-system")) as {
      File?: new (...uris: unknown[]) => {
        uri: string;
        exists?: boolean;
        create?: (options?: { overwrite?: boolean }) => void;
        open?: () => { writeBytes?: (bytes: Uint8Array) => Promise<void> | void; close?: () => void };
        delete?: () => void;
      };
      Paths?: { cache?: unknown };
    };
    if (!fsMod.File || !fsMod.Paths?.cache) return null;
    const ext = mediaExtensionForMime(mediaType);
    const file = new fsMod.File(fsMod.Paths.cache, `media-${Crypto.randomUUID()}.${ext}`);
    if (typeof file.open !== "function" || typeof file.uri !== "string" || !file.uri) return null;
    file.create?.({ overwrite: true });
    const handle = file.open();
    if (!handle || typeof handle.writeBytes !== "function") {
      handle?.close?.();
      try { if (file.exists) file.delete?.(); } catch { /* best-effort */ }
      return null;
    }
    let closed = false;
    return {
      uri: file.uri,
      async write(bytes: Uint8Array) {
        // ExpoModulesJSI expects a plain native Uint8Array; polyfilled Buffer instances
        // (with Buffer.prototype or pooled ArrayBuffer offsets) crash JavaScriptTypedArray.init on iOS.
        const plain = Object.getPrototypeOf(bytes) === Uint8Array.prototype
          && bytes.byteOffset === 0
          && bytes.byteLength === bytes.buffer.byteLength
          ? bytes
          : new Uint8Array(bytes);
        await handle.writeBytes!(plain);
      },
      close() {
        if (closed) return;
        closed = true;
        handle.close?.();
      },
      remove() {
        try {
          if (!closed) {
            closed = true;
            handle.close?.();
          }
          if (file.exists) file.delete?.();
        } catch {
          // Best-effort cleanup of partial cache file.
        }
      },
    };
  } catch {
    return null;
  }
}

async function reassembleChunkedMedia(
  mediaType: string,
  firstData: string,
  firstNextOffset: unknown,
  fetchNext: (offset: number) => Promise<
    | { ok: true; value: { data?: unknown; nextOffset?: unknown; hasMore?: unknown } | undefined }
    | { ok: false; message: string; code?: string }
  >,
  progressOpts?: {
    totalBytes?: number;
    onProgress?: (loadedBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  },
): Promise<{ ok: true; data: string; uri: string } | { ok: false; message: string; code?: string }> {
  if (typeof firstNextOffset !== "number" || !Number.isFinite(firstNextOffset) || firstNextOffset <= 0) {
    return { ok: false, message: "The computer sent an invalid media preview chunk." };
  }
  const writer = await openCacheMediaWriter(mediaType);
  if (!writer && (progressOpts?.totalBytes ?? 0) > 512 * 1024) return { ok: false, message: "Could not create a media cache file. Free some storage and retry." };
  const parts: Buffer[] = [];
  let loadedBytes = 0;
  const totalBytes = progressOpts?.totalBytes ?? 0;
  const appendChunk = async (chunkBase64: string) => {
    const decoded = Buffer.from(chunkBase64, "base64");
    loadedBytes += decoded.byteLength;
    if (writer) await writer.write(decoded);
    else parts.push(decoded);
    if (progressOpts?.onProgress) {
      progressOpts.onProgress(loadedBytes, Math.max(totalBytes, loadedBytes));
    }
  };
  try {
    await appendChunk(firstData);
    let offset = firstNextOffset;
    while (true) {
      if (progressOpts?.signal?.aborted) {
        writer?.remove();
        return { ok: false, message: "Download cancelled.", code: "cancelled" };
      }
      const next = await fetchNext(offset);
      if (!next.ok) {
        writer?.remove();
        return { ok: false, message: next.message, code: next.code };
      }
      const chunk = next.value;
      if (typeof chunk?.data !== "string") {
        writer?.remove();
        return { ok: false, message: "The computer sent an invalid media preview chunk." };
      }
      if (chunk.data.length > 0) await appendChunk(chunk.data);
      if (chunk.hasMore !== true) break;
      if (typeof chunk.nextOffset !== "number" || !Number.isFinite(chunk.nextOffset) || chunk.nextOffset <= offset) {
        writer?.remove();
        return { ok: false, message: "The computer sent a non-advancing media preview chunk." };
      }
      offset = chunk.nextOffset;
    }
    if (writer) {
      writer.close();
      return { ok: true, data: "", uri: writer.uri };
    }
    const combined = Buffer.concat(parts).toString("base64");
    return { ok: true, data: combined, uri: `data:${mediaType};base64,${combined}` };
  } catch (cause) {
    writer?.remove();
    return { ok: false, message: cause instanceof Error ? cause.message : "Could not save media preview." };
  }
}
