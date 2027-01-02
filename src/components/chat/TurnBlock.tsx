import { useToday } from "@/lib/statusTime";
import { errorMessage, fs, type ResetBoundary } from "@/lib/api";
import type { FileRef, ImageRef } from "@/types/events";
import type { TurnCheckpointApi } from "@/lib/turnCheckpoints";
import { PrivacyImage } from "@/components/ui/privacy-image";
import { TurnDetailsPopover, type TurnFallback } from "./UsagePopovers";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { draftHolds } from "@/lib/composerSends";
import { useDraft } from "@/lib/drafts";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { ForkedFromLine, useParentChat } from "./ForkedFromLine";
import { AgentMark, agentName as agentDisplayName } from "@/components/AgentMark";
import { modelLabel } from "@/lib/models";
import { WithTooltip } from "@/components/ui/tooltip";
import { ArrowLeftRight, Bookmark, Brain, Check, ChevronRight, Circle, CircleAlert, CircleX, Clock, EllipsisVertical, FileText, FolderGit2, GitFork, Image as ImageIcon, Keyboard, Link2, Navigation, Pencil, RotateCcw, Send, Shrink, X, TriangleAlert } from "@/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { buildTurnLink, ContextLimitActions, PromptHoverActions, ReadAloudButton, type EditablePromptFile } from "./MessageActions";
import { isPastedTextFileName } from "@/lib/smartPaste";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/time";
import { compactionStatus, lastActivityTs, latestSwarmLink, streamedSwarmId, swarmUpdate, withoutStatusBlock, type Delivery, type ToolCall, type Turn, type WorkItem } from "@/lib/transcript";
import { basename } from "@/lib/paths";
import { isShell, SHELL_TOOL_NAMES } from "@/lib/shellCommand";
import type { StreamBlock } from "@/lib/agentEvents";
import { MessageTime, shownTime } from "./MessageTime";
import { messageTime } from "@terminalx/portable/transcript";
import { Markdown } from "./Markdown";
import { usePacedTextReveal } from "@/lib/textReveal";
import { stripSycophanticOpener } from "@/lib/replyFilter";
import { LinkedText } from "./LinkedText";
import { ATTACHMENT_ONLY_MESSAGE, parseContinuationPrompt } from "@terminalx/portable/continuation";
import { ChatLink } from "./ChatLink";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { humanizeStreamingTool, ToolCallRow, ToolGroupRow } from "./ToolCallRow";
import { isProgressUpdateTool } from "./tools/TerminalxMcpCards";
import { swarmMcpToolName } from "./tools/SwarmToolCards";
import {
  extractTurnFocus,
  extractTurnSteps,
  RunningStepsBox,
  summarizeTurnSteps,
} from "./RunningStepsBox";
import { AnsweredAskRow } from "./AskCards";
import { ShellBlock } from "./ShellBlock";
import { CancelledBackgroundTaskRow } from "./CancelledBackgroundTaskRow";
import { usePrefs } from "@/lib/prefs";
import { turnFileChanges } from "@/lib/turnChanges";
import { TurnChanges } from "./TurnChanges";
import { DisclosureScope, useAnySearchRevealed, useDisclosure, useSearchSection } from "./disclosures";
import { ActivityList } from "./ActivityList";
import { ChatMedia } from "./ChatMedia";
import { ProcessingMark, StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { processingSignal } from "@/lib/statusSignals";
import { MessageFiles, PastedMessageBlocks } from "./MessageFiles";
import { mediaMentions } from "@/lib/chatMedia";
import {
  CONTEXT_LIMIT_MESSAGE,
  INVALID_REQUEST_MESSAGE,
  classifyRecovery,
  invokeRemoteAuthRelay,
  isContextLimitError,
  isInvalidRequestError,
  midTurnAuthReason,
  type RemoteAuthRelayHandler,
  type RemoteAuthRelayResult,
} from "@/lib/recovery";
import {
  autoResumeText,
  isAutoResumePending,
  type AutoResumeControls,
} from "@/lib/sessionAutoResume";
import {
  completePairedMachineCodeExchange,
  isRemoteAuthRelayCli,
  reportPairedMachineUnauthenticated,
} from "@/lib/remoteAuthRelay";
import { liveMachineClient } from "@/lib/machineCatalog";
import { InlineSignInAction, type InlineSignInState } from "@/components/session/InlineSignInAction";
import { useExposure, useInView, useRecoveryReporter } from "@/lib/recoveryReports";
import { openImageViewer, type ViewerImage } from "@/lib/imageViewer";
import { BotMessageCard, botAuthored, HandoffNoteRow } from "@/components/bots/BotMessageCards";
import { parseSwarmChatMessage, parseSwarmUserPrompt, SwarmLaunchBubble, SwarmMessageCard, swarmPromptCopyText } from "./SwarmMessageCard";

/**
 * One exchange: the prompt, the work under it, the answer, and a footer.
 *
 * Once the agent has answered, the work folds behind one header line that
 * says what it did ("> 6 tool calls · 2 files edited", then the kinds of
 * tools). Opened, it lists the internal work (tools, thoughts, subagents) in
 * the order the agent did it, while the agent's normal messages stay outside
 * the container. The footer is a single quiet row: how
 * long the turn took and when it ended, its cache hit and output speed, a
 * copy of the answer and a second opinion. A failed turn ends in one error
 * card, with Retry. The reader's own time sits inside their bubble.
 */
export const TurnBlock = memo(function TurnBlock(props: TurnProps) {
  // What is opened or folded in it outlives the turn being drawn (#727).
  return (
    <DisclosureScope value={props.turn.key}>
      <TurnBody {...props} />
    </DisclosureScope>
  );
});

/** Request emitted when the user submits an inline edit of a prompt bubble. */
export interface EditMessageRequest {
  seq: number;
  turnIndex: number;
  text: string;
  images?: ImageRef[];
  files?: FileRef[];
}

interface TurnProps {
  turn: Turn;
  /** Chat selects one turn for the whole transcript. Standalone blocks resolve their own board. */
  swarmBoardId?: string | null;
  liveSteps?: ReturnType<typeof extractTurnSteps>;
  /** The standing line over the message box shows the running turn's steps. */
  stepsInLine?: boolean;
  sessionId: string;
  /** Composite session key (`cloud:...` / `machine:...`) for Right Sidebar file & review routing. */
  linkSessionId?: string;
  fileSourceKey?: string;
  fileRoot?: string;
  gitSourceKey?: string;
  tabId?: string;
  checkpointTabId?: string;
  /** Where the turn card reads its checkpoint: the runtime's for a remote tab (#1326); this computer's when absent. */
  checkpoints?: TurnCheckpointApi;
  cwd?: string;
  stream: StreamBlock[];
  working: boolean;
  /** Whether the running turn is actively progressing (false while paused on recovery/waiting). Defaults to `working`. */
  progressing?: boolean;
  streamingTool?: StreamBlock;
  /** Send a message queued behind the running turn now; absent where that cannot be done (a cloud session). */
  onSendQueuedNow?: (seq: number) => void;
  /** Send a message the agent dropped unanswered again, as a new message (#722); absent where that cannot be done. */
  onSendAgain?: (seq: number) => void | Promise<boolean>;
  /** Prompt sequences currently sitting in the held queue (`item.replaces`), so withdrawn bubbles don't duplicate Send again. */
  heldReplacedSeqs?: ReadonlySet<number>;
  onSecondOpinion?: (turn: Turn) => void;
  /** Who a second opinion asks: "Codex" in "Second opinion from Codex". */
  secondOpinionAgent?: string;
  /** Fork the conversation as it stood at this turn's end (PRO-379); absent where that cannot be done. */
  onFork?: (endSeq: number, into: "tab" | "session") => void;
  /** Keep this turn's prompt as a snippet; absent where there is nowhere to keep it. */
  onSaveSnippet?: (text: string) => void;
  /** Populate the composer draft with this turn's prompt to edit and resend without wiping history (legacy fallback). */
  onEditPrompt?: (text: string, files?: readonly EditablePromptFile[]) => void;
  /** True in-place edit & rewind for this turn's user prompt. Return false if cancelled to keep the editor open. */
  onEditMessage?: (request: EditMessageRequest) => Promise<boolean | void> | boolean | void;
  /** What the turn details say for settings a turn's own record lacks. */
  turnFallback?: TurnFallback;
  onReset?: (endSeq: number) => void;
  /** Indexed reset callback (footer "Reset chat to here…", defaults to `afterTurn`). */
  onResetAt?: (endSeq: number, turnIndex: number, boundary?: ResetBoundary) => void;
  /** Prompt hover Undo ("Undo to this point", always `beforeTurn` using `turn.prompt.seq`). */
  onUndoTurn?: (promptSeq: number, turnIndex: number, boundary: "beforeTurn") => void;
  /** Called when hovering/focusing a turn's Undo button so Chat can dim affected turns. */
  onUndoHoverChange?: (promptSeq: number | null) => void;
  /** True when the user is hovering this turn's own Undo button (dims this turn's reply). */
  undoPreviewSelf?: boolean;
  /** True when the user is hovering an earlier turn's Undo button (dims this entire turn). */
  undoPreviewAfter?: boolean;
  turnIndex?: number;
  /** The agent's name, for what a message taken mid-turn says ("Codex reads it at its next tool call"). */
  agent?: { id: string; name: string };
  /** When the agent started working on the running turn (ms): the working line counts up from it. */
  workingSince?: number;
  /** Send a failed turn's prompt again, as a new message; absent where that cannot be done. */
  onRetry?: (seq: number) => void | Promise<boolean>;
  /** Take a failed turn's prompt to a new chat. */
  onRetryInNewChat?: (turn: Turn) => void;
  /** Open the summarized continuation / handoff flow for context-limit or HTTP 400 recovery. */
  onContinueInNewChat?: () => void;
  /** Compact the conversation in place when a turn fails with a context-limit or HTTP 400 invalid-request error (PRO-232). */
  onCompact?: () => void;
  /** Consecutive trailing turns in this tab that failed with HTTP 400 (`invalid_request`). */
  consecutiveInvalidRequestCount?: number;
  /**
   * Why an action this session cannot take here is off (#1289): shown as a
   * disabled control with that reason where the action would be, instead of
   * leaving it out. Each is ignored while its handler is given.
   */
  forkUnavailable?: string;
  resetUnavailable?: string;
  secondOpinionUnavailable?: string;
  retryInNewChatUnavailable?: string;
  /** How to sign the agent in again, offered on a signed-out turn's card. */
  signIn?: FailureSignIn;
  /** Active usage-limit auto-resume countdown and controls for this turn. */
  autoResume?: AutoResumeControls | null;
  /** Suppress the `ProviderSwitchMarker` on a consecutive Retry turn carrying the same handoff (A6). */
  suppressSwitchMarker?: boolean;
  /** After a failed cross-agent switch, offer returning to the original agent's tab (A11). */
  backToOriginalAgent?: { label: string; onBack: () => void };
  /** True when this turn belongs to a remote/cloud or paired-machine session. */
  remote?: boolean;
  webLinksOnly?: boolean;
  /** Briefly highlights this turn after jumping to it from the prompt rail or prompt shortcuts. */
  highlighted?: boolean;
}

function TurnBody({
  agent,
  turn,
  swarmBoardId,
  liveSteps,
  stepsInLine = false,
  sessionId,
  linkSessionId,
  fileSourceKey,
  fileRoot,
  gitSourceKey,
  tabId,
  checkpointTabId,
  checkpoints,
  cwd,
  stream,
  working,
  progressing,
  streamingTool,
  onSendQueuedNow,
  onSendAgain,
  heldReplacedSeqs,
  onSecondOpinion,
  secondOpinionAgent,
  onFork,
  onSaveSnippet,
  onEditPrompt,
  onEditMessage,
  turnFallback,
  onReset,
  onResetAt,
  onUndoTurn,
  onUndoHoverChange,
  undoPreviewSelf = false,
  undoPreviewAfter = false,
  turnIndex,
  workingSince,
  onRetry,
  onRetryInNewChat,
  onContinueInNewChat,
  onCompact,
  consecutiveInvalidRequestCount,
  forkUnavailable,
  resetUnavailable,
  secondOpinionUnavailable,
  retryInNewChatUnavailable,
  signIn,
  autoResume,
  suppressSwitchMarker = false,
  backToOriginalAgent,
  remote = false,
  webLinksOnly = false,
  highlighted = false,
}: TurnProps) {
  const prefs = usePrefs();
  const [expanded, setExpanded] = useDisclosure("fold");
  const {
    hasAnswer,
    toolItems,
    failure,
    work,
    completedLeadingOutside,
    completedAfterOutside,
    foldedSteps,
    leadingOutside,
    liveInnerSteps,
    liveInnerOutside,
    liveTrailing,
    liveQueued,
    hasRunningTool,
  } = useMemo(() => {
    const hasAnswer = turn.work.some((w) => w.kind === "text");
    const toolItems = turn.work.filter((w) => !outsideFold(w));
    const failure = failureOf(turn);
    const work = failure ? turn.work.filter((w) => !failure.merged.has(w.key)) : turn.work;
    const liveQueued = turn.live ? work.filter((w) => w.kind === "queued") : [];
    const liveFlowWork = turn.live ? work.filter((w) => w.kind !== "queued") : work;
    const firstStep = liveFlowWork.findIndex(inFoldSummary);
    const lastFoldStep = liveFlowWork.reduce((last, w, i) => (inFoldSummary(w) ? i : last), -1);
    const firstCompletedStep = work.findIndex((w) => !outsideFold(w));
    const leadingOutside = firstStep >= 0 ? liveFlowWork.slice(0, firstStep) : liveFlowWork;
    const liveInnerRange = firstStep >= 0 ? liveFlowWork.slice(firstStep, lastFoldStep + 1) : [];
    const liveInnerSteps = liveInnerRange.filter(inFoldSummary);
    const liveInnerOutside = liveInnerRange.filter((w) => !inFoldSummary(w));
    const liveTrailing = firstStep >= 0 ? liveFlowWork.slice(lastFoldStep + 1) : [];
    const completedLeadingOutside = firstCompletedStep > 0 ? work.slice(0, firstCompletedStep).filter(outsideFold) : [];
    const completedAfterOutside = (firstCompletedStep > 0 ? work.slice(firstCompletedStep) : work).filter(outsideFold);
    const hasRunningTool = work.some(
      (w) =>
        (w.kind === "tool" && !w.call.result && !w.call.abandoned) ||
        (w.kind === "tool_group" && w.calls.some((c) => !c.result && !c.abandoned)) ||
        (w.kind === "subagent" && !w.done),
    );
    return {
      hasAnswer,
      toolItems,
      failure,
      work,
      completedLeadingOutside,
      completedAfterOutside,
      foldedSteps: work.filter((w) => !outsideFold(w)),
      leadingOutside,
      liveInnerSteps,
      liveInnerOutside,
      liveTrailing,
      liveQueued,
      hasRunningTool,
    };
  }, [turn]);
  const isActivelyProgressing = progressing ?? working;
  const streamText = useMemo(
    () =>
      stream.length
        ? stream.flatMap((s) => {
            if (s.kind !== "text" || !s.text) return [];
            const text = withoutStatusBlock(s.text, { streaming: !s.done });
            return text ? [{ ...s, text }] : [];
          })
        : [],
    [stream],
  );
  const hasStreamingOrTrailingAnswer =
    streamText.length > 0 || liveTrailing.some((w) => w.kind === "text");
  const streamThinking = useMemo(() => {
    if (!turn.live || !isActivelyProgressing || hasStreamingOrTrailingAnswer || !stream.length) {
      return [];
    }
    return stream.filter((s) => s.kind === "thinking" && s.text && !s.done);
  }, [turn.live, isActivelyProgressing, hasStreamingOrTrailingAnswer, stream]);
  const knownCallIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of work) {
      if (item.kind === "tool") ids.add(item.call.callId);
      else if (item.kind === "tool_group") {
        for (const call of item.calls) ids.add(call.callId);
      }
    }
    return ids;
  }, [work]);
  const effectiveStreamingTool =
    turn.live && isActivelyProgressing && streamingTool && !(streamingTool.toolId && knownCallIds.has(streamingTool.toolId))
      ? streamingTool
      : undefined;
  const isClearCommand = turn.completed?.status === "ok" && turn.prompt?.text.trim() === "/clear";
  const turnDurationMs = effectiveTurnDurationMs(turn);
  const hasCompletedDuration =
    !turn.live &&
    !isClearCommand &&
    (!turn.completed || turn.completed.status === "ok") &&
    turnDurationMs != null &&
    turnDurationMs >= 1000;
  const hasFoldableWork = toolItems.some(inFoldSummary);
  const hasToolOrSubagentWork = work.some((w) => w.kind === "tool" || w.kind === "tool_group" || w.kind === "subagent");
  const liveFoldable = prefs.foldToolCalls && turn.live && (hasFoldableWork || !!effectiveStreamingTool || streamThinking.length > 0);
  const foldable = Boolean(
    prefs.foldToolCalls &&
      !turn.live &&
      (hasFoldableWork || ((hasAnswer || turn.completed) && hasCompletedDuration)),
  );
  const boardId = useMemo(() => {
    if (swarmBoardId !== undefined) return swarmBoardId;
    return streamedSwarmId(streamText) ?? latestSwarmLink([turn])?.id;
  }, [turn, swarmBoardId, streamText]);
  const linkContext = useMemo(
    () =>
      cwd || fileSourceKey || gitSourceKey
        ? {
            sessionId: linkSessionId ?? sessionId,
            cwd: cwd ?? fileRoot ?? "",
            fileSourceKey,
            fileRoot,
            gitSourceKey,
          }
        : undefined,
    [cwd, fileRoot, fileSourceKey, gitSourceKey, linkSessionId, sessionId],
  );
  const changes = useMemo(() => (prefs.turnChanges && turn.completed ? turnFileChanges(turn, cwd) : []), [prefs.turnChanges, turn, cwd]);
  const outcome = useMemo(() => turnOutcome(turn), [turn]);
  const effectiveOnReset = useMemo(
    () => (onReset ?? (onResetAt && turnIndex != null ? (endSeq: number) => onResetAt(endSeq, turnIndex, "afterTurn") : undefined)),
    [onReset, onResetAt, turnIndex],
  );
  const promptSeq = turn.prompt?.seq;
  const promptUndo = useMemo(() => {
    if (promptSeq == null) return undefined;
    if (onUndoTurn && turnIndex != null) return () => onUndoTurn(promptSeq, turnIndex, "beforeTurn");
    if (onResetAt && turnIndex != null) return () => onResetAt(promptSeq, turnIndex, "beforeTurn");
    if (onReset) return () => onReset(promptSeq);
    return undefined;
  }, [promptSeq, onUndoTurn, onResetAt, onReset, turnIndex]);
  const handleUndoHoverChange = useMemo(() => {
    if (!onUndoHoverChange || promptSeq == null) return undefined;
    return (hovering: boolean) => onUndoHoverChange(hovering ? promptSeq : null);
  }, [onUndoHoverChange, promptSeq]);
  const handleEditMessage = useMemo(() => {
    if (!onEditMessage || promptSeq == null || turnIndex == null) return undefined;
    return (nextText: string) =>
      onEditMessage({
        seq: promptSeq,
        turnIndex,
        text: nextText,
        images: turn.prompt?.images,
        files: turn.prompt?.files,
      });
  }, [onEditMessage, promptSeq, turnIndex, turn.prompt?.images, turn.prompt?.files]);
  const firstTextKey = useMemo(() => work.find((w) => w.kind === "text")?.key ?? null, [work]);
  const turnSteps = useMemo(() => liveSteps === undefined ? extractTurnSteps(work) : liveSteps, [liveSteps, work]);
  // Keep the panel below the reader's last follow-up as it moves from the
  // queue at the bottom of the turn into the activity timeline.
  const latestSteering = useMemo(() => {
    if (!turn.live || !turnSteps) return;
    for (let i = liveQueued.length - 1; i >= 0; i--) {
      const item = liveQueued[i];
      if (item.kind === "queued" && !item.bot && !item.replaced && !item.withdrawn) return item;
    }
    for (let i = work.length - 1; i >= 0; i--) {
      const item = work[i];
      if (item.kind === "message" && !item.bot && !item.replaced && !item.withdrawn) return item;
    }
  }, [work, liveQueued, turn.live, turnSteps]);
  const turnFocus = useMemo(() => extractTurnFocus(work), [work]);
  // Collapse superseded TodoWrite calls in the same turn so the checklist updates in place (PRO-227).
  const todoState = useMemo(() => {
    const todoKeys: string[] = [];
    for (const w of work) {
      if (w.kind === "tool" && w.call.name === "TodoWrite") todoKeys.push(w.key);
    }
    return { count: todoKeys.length, latestKey: todoKeys.at(-1) ?? null };
  }, [work]);
  // Collapse repeated TerminalX `update_progress` calls in the same turn so one card updates in place (PRO-229).
  const progressState = useMemo(() => {
    const progressKeys: string[] = [];
    for (const w of work) {
      if (w.kind === "tool" && isProgressUpdateTool(w.call.name)) progressKeys.push(w.key);
    }
    return { count: progressKeys.length, latestKey: progressKeys.at(-1) ?? null };
  }, [work]);
  const isVisibleWorkItem = useCallback((w: WorkItem): boolean => {
    if (w.kind === "tool" && turnSteps?.allKeys.has(w.key)) {
      return false;
    }
    if (w.kind === "tool" && turnFocus?.allKeys.has(w.key)) {
      return false;
    }
    if (w.kind === "tool" && w.call.name === "TodoWrite" && todoState.latestKey && w.key !== todoState.latestKey) {
      return false;
    }
    if (w.kind === "tool" && isProgressUpdateTool(w.call.name) && progressState.latestKey && w.key !== progressState.latestKey) {
      return false;
    }
    return true;
  }, [turnSteps, turnFocus, todoState.latestKey, progressState.latestKey]);
  const hasVisibleRunningTool = useMemo(
    () =>
      work.some((w) => {
        if (w.kind === "tool" && (turnSteps?.allKeys.has(w.key) || turnFocus?.allKeys.has(w.key))) {
          return false;
        }
        if (w.kind === "tool" && w.call.name === "TodoWrite" && todoState.latestKey && w.key !== todoState.latestKey) {
          return false;
        }
        if (w.kind === "tool" && isProgressUpdateTool(w.call.name) && progressState.latestKey && w.key !== progressState.latestKey) {
          return false;
        }
        return (
          (w.kind === "tool" && !w.call.result && !w.call.abandoned) ||
          (w.kind === "tool_group" && w.calls.some((c) => !c.result && !c.abandoned))
        );
      }),
    [work, turnSteps, turnFocus, todoState.latestKey, progressState.latestKey],
  );
  const hasActiveTool = hasVisibleRunningTool || !!effectiveStreamingTool;
  const hideOpener = prefs.hideSycophanticOpener;
  const shownText = useCallback((w: Extract<WorkItem, { kind: "text" }>) => {
    const update = swarmUpdate(withoutStatusBlock(w.text)).text;
    return hideOpener && w.key === firstTextKey ? stripSycophanticOpener(update) : update;
  }, [hideOpener, firstTextKey]);
  const timedTexts = useMemo(() => repliesWithTime(turn, (w) => !!shownText(w)), [turn, shownText]);
  const renderWorkItem = (w: WorkItem, compact = false) => {
    if (!isVisibleWorkItem(w)) return null;
    let item = w;
    if (w.kind === "text") {
      const text = shownText(w);
      if (!text) return null;
      if (text !== w.text) item = { ...w, text };
    }
    const row = (
      <WorkRow
        key={w.key}
        item={item}
        cwd={cwd}
        sessionId={sessionId}
        tabId={tabId}
        todoUpdateCount={w.kind === "tool" && w.call.name === "TodoWrite" ? todoState.count : undefined}
        progressUpdateCount={w.kind === "tool" && isProgressUpdateTool(w.call.name) ? progressState.count : undefined}
        linkContext={linkContext}
        onSendQueuedNow={onSendQueuedNow}
        onSendAgain={onSendAgain}
        heldReplacedSeqs={heldReplacedSeqs}
        agent={agent}
        steeringState={
          w.kind === "message" && awaitingSteeredKeys?.has(w.key)
            ? { awaitingReply: true, runningTool: hasRunningWork }
            : undefined
        }
        webLinksOnly={webLinksOnly}
        compactReasoning={compact}
        paused={turn.live && !isActivelyProgressing}
        showTime={timedTexts.has(w.key)}
      />
    );
    return w === latestSteering
      ? <div key={w.key}>{row}{runningStepsNode}</div>
      : row;
  };
  const row = (w: WorkItem) => renderWorkItem(w, false);

  const streamingThinkingNodes = streamThinking.map((s) => (
    <StreamingThinkingRow
      key={`${s.ref.messageId}:${s.ref.index}`}
      text={s.text}
      since={s.startedAt ?? (!hasToolOrSubagentWork ? workingSince : undefined)}
      active={isActivelyProgressing}
      linkContext={linkContext}
      defaultOpen={!prefs.foldToolCalls}
    />
  ));

  const streamingToolNode = effectiveStreamingTool ? (() => {
    const rawPreview = previewFromPartialJson(effectiveStreamingTool.partialJson);
    const { verb, preview } = humanizeStreamingTool(effectiveStreamingTool.toolName, rawPreview, effectiveStreamingTool.partialJson);
    const isShellStream = effectiveStreamingTool.toolName ? SHELL_TOOL_NAMES.has(effectiveStreamingTool.toolName) : false;
    return (
      <div className="mb-1 flex min-w-0 items-center gap-1.5 rounded-control py-1 text-body" data-testid="streaming-tool">
        <ProcessingMark state="working" tone="info" decorative className="size-3.5 shrink-0" />
        <span className="shrink-0 font-medium text-warning">{verb}</span>
        {preview && (
          <span className={cn("min-w-0 truncate text-support text-muted-foreground", !isShellStream && "font-mono")}>
            {isShellStream ? preview : <LinkedText text={preview} context={linkContext} />}
          </span>
        )}
      </div>
    );
  })() : null;

  const shellRows = useRef(new WeakMap<ToolCall, WorkItem>());
  const timelineItems = turn.live ? liveInnerSteps : foldedSteps;
  const timelineSegments = useMemo(() => {
    if (!expanded || (!liveFoldable && !foldable)) return [];
    // The timeline already groups consecutive activity. Unpack transcript
    // shell groups once per work update, keeping unchanged calls' row props
    // stable even when a neighbouring call is replaced by a committed event.
    const visible = timelineItems.filter(isVisibleWorkItem).flatMap<WorkItem>((item) =>
      item.kind === "tool_group" && item.calls.every(isShell)
        ? item.calls.map((call) => {
            let row = shellRows.current.get(call);
            if (!row) {
              row = { kind: "tool", key: call.callId || `seq-${call.seq}`, call };
              shellRows.current.set(call, row);
            }
            return row;
          })
        : [item],
    );
    return segmentTimelineWork(visible);
  }, [timelineItems, isVisibleWorkItem, expanded, liveFoldable, foldable]);
  const renderTimelineSteps = (trailingStreamTool?: ReactNode) => {
    const segments = timelineSegments;
    const lastSeg = segments[segments.length - 1];
    const attachStreamToLastGroup = Boolean(trailingStreamTool && lastSeg?.kind === "activity_group");
    return (
      <>
        {segments.map((segment, index) => {
          if (segment.kind === "item") {
            return renderWorkItem(segment.item, true);
          }
          const withStream = attachStreamToLastGroup && index === segments.length - 1 ? effectiveStreamingTool : undefined;
          const first = segment.items[0];
          if (!withStream && segment.items.length === 1 && first.kind === "tool" && isShell(first.call)) {
            return renderWorkItem(first, true);
          }
          const ordered = orderActivityGroupItems(segment.items);
          const label = summarizeActivityGroup(ordered, withStream);
          const groupHasRunning =
            isActivelyProgressing &&
            (Boolean(withStream) ||
              ordered.some(
                (item) =>
                  (item.kind === "tool" && !item.call.result && !item.call.abandoned) ||
                  (item.kind === "tool_group" && item.calls.some((c) => !c.result && !c.abandoned)),
              ));
          const revealNames: string[] = [];
          for (const item of ordered) {
            if (item.kind === "reasoning") {
              revealNames.push(item.key);
            } else if (item.kind === "tool") {
              revealNames.push(`call:${item.call.callId}`);
            } else if (item.kind === "tool_group" && item.calls.length > 0) {
              revealNames.push(`group:${item.calls[0].callId}`);
              for (const call of item.calls) revealNames.push(`call:${call.callId}`);
            }
          }
          return (
            <ActivityGroupRow key={`ag:${segment.key}`} name={`ag:${segment.key}`} label={label} running={groupHasRunning} revealNames={revealNames}>
              {ordered.map((item) => renderWorkItem(item, true))}
              {attachStreamToLastGroup && index === segments.length - 1 ? trailingStreamTool : null}
            </ActivityGroupRow>
          );
        })}
        {!attachStreamToLastGroup ? trailingStreamTool : null}
      </>
    );
  };

  const hasActiveChecklistStep = useMemo(
    () => Boolean(turnSteps?.items.some((step) => step.status === "in_progress")),
    [turnSteps],
  );
  const hasIncompleteChecklistStep = useMemo(
    () => Boolean(turnSteps?.items.some((step) => step.status === "in_progress" || step.status === "pending")),
    [turnSteps],
  );
  const effectiveFocus =
    turnFocus?.focus && (!turnSteps || hasIncompleteChecklistStep || !hasStreamingOrTrailingAnswer)
      ? turnFocus.focus
      : null;
  // A slow step (image reads) names itself as Processing in the live line, in the same mark.
  const liveProcessing = useMemo(
    () => (turn.live && isActivelyProgressing ? processingSignal(work.flatMap((w) => (w.kind === "tool" ? [w.call] : w.kind === "tool_group" ? w.calls : []))) : null),
    [turn.live, isActivelyProgressing, work],
  );
  const isLiveActivelyWorking = turn.live && isActivelyProgressing;
  const awaitingSteeredKeys = useMemo(() => {
    if (!isLiveActivelyWorking || streamText.length > 0) return null;
    const lastTextIndex = work.reduce((last, item, idx) => (item.kind === "text" ? idx : last), -1);
    let keys: Set<string> | null = null;
    for (let i = lastTextIndex + 1; i < work.length; i++) {
      const item = work[i];
      if (item.kind === "message" && !item.bot && !item.replaced && !item.withdrawn) {
        (keys ??= new Set()).add(item.key);
      }
    }
    return keys;
  }, [isLiveActivelyWorking, streamText.length, work]);
  const hasRunningWork = hasRunningTool || !!effectiveStreamingTool;
  const isLiveThinkingOnly =
    !hasToolOrSubagentWork &&
    !effectiveStreamingTool &&
    !effectiveFocus &&
    !hasActiveChecklistStep &&
    streamThinking.length > 0;
  const isLiveStepsDone =
    turn.live &&
    hasFoldableWork &&
    !(isActivelyProgressing && (hasRunningTool || effectiveStreamingTool)) &&
    !effectiveFocus &&
    !hasActiveChecklistStep &&
    !(isActivelyProgressing && working && hasIncompleteChecklistStep) &&
    !streamThinking.length &&
    (hasStreamingOrTrailingAnswer || !isActivelyProgressing || !working);
  const liveHeaderSince =
    workingSince != null && Number.isFinite(workingSince) ? workingSince : streamThinking[0]?.startedAt;
  const completedStepsSummary = useMemo(
    () => (!turn.live && turnSteps ? summarizeTurnSteps(turnSteps.items) : null),
    [turn.live, turnSteps],
  );
  const foldCounts = useMemo(() => (turn.live ? null : turnCounts(turn)), [turn]);
  const showWorkingLine =
    working && !liveFoldable && !streamText.length && !streamThinking.length && !hasActiveTool;
  const runningStepsNode = turnSteps && !(turn.live && stepsInLine) ? (
    <RunningStepsBox steps={turnSteps.items} active={isLiveActivelyWorking} />
  ) : null;

  // Collapse the live timeline automatically when steps finish and the reply starts streaming, or when the turn completes.
  const wasLiveRef = useRef(turn.live);
  const wasLiveStepsDoneRef = useRef(isLiveStepsDone);
  // Steps the reader opened stay open: only the reader closes what the reader opened.
  const openedByReader = useRef(false);
  const toggleExpanded = () => {
    openedByReader.current = !expanded;
    setExpanded((e) => !e);
  };
  useEffect(() => {
    const justEnteredLiveStepsDone = !wasLiveStepsDoneRef.current && isLiveStepsDone;
    const justCompletedTurn = wasLiveRef.current && !turn.live;
    if ((justEnteredLiveStepsDone || justCompletedTurn) && !openedByReader.current) {
      setExpanded(false);
    }
    wasLiveRef.current = turn.live;
    wasLiveStepsDoneRef.current = isLiveStepsDone;
  }, [turn.live, isLiveStepsDone, setExpanded]);

  const isStandaloneCancelledTaskTurn =
    !turn.prompt &&
    !turn.completed &&
    turn.work.length > 0 &&
    turn.work.every((w) => w.kind === "background_task_cancelled");

  return (
    // A block formatting context: a last row's margin stays inside, so the turn's measured height is all the room it takes (#727).
    <div
      className={cn(
        "transcript-turn group/turn relative flow-root transition-opacity",
        isStandaloneCancelledTaskTurn ? "pb-3" : "pb-9",
        highlighted && "turn-jump-highlight",
        undoPreviewAfter && "opacity-55",
      )}
      data-turn={turn.key}
      data-jump-highlighted={highlighted ? "true" : undefined}
      data-undo-preview={undoPreviewAfter ? "after" : undoPreviewSelf ? "self" : undefined}
    >
      {/* What TerminalX put in a bot's chat is a card on the left, never the reader's bubble (PRO-539, PRO-518). */}
      {turn.prompt && (botAuthored(turn.prompt) ? (
        <BotMessageCard message={turn.prompt} className="mb-5" />
      ) : (
        <ReaderMessage
          message={turn.prompt}
          cwd={cwd}
          linkContext={linkContext}
          className="mb-5"
          onSendAgain={onSendAgain}
          heldInQueue={turn.prompt.seq !== undefined && heldReplacedSeqs?.has(turn.prompt.seq)}
          turnKey={turn.key}
          speechKey={JSON.stringify([sessionId, tabId ?? null, turn.key, "prompt"])}
          onEditPrompt={onEditPrompt}
          onEditMessage={handleEditMessage}
          onSaveSnippet={onSaveSnippet}
          onUndo={promptUndo}
          onUndoHoverChange={handleUndoHoverChange}
          switchTo={{ agent: turn.agent ?? agent?.id ?? null, model: turn.model ?? null }}
          suppressSwitchMarker={suppressSwitchMarker}
        />
      ))}

      <div
        className={cn("transition-opacity", undoPreviewSelf && "opacity-55")}
        data-testid="turn-reply-content"
        data-turn-reply
      >

      {liveFoldable ? (
        <div className="mb-3.5">
          {/* The fold's button is not a live region, so a screen reader still hears the turn working: the same
              status the unfolded Working line gives, there while it is. */}
          {isLiveActivelyWorking && <span role="status" className="sr-only" data-testid="working-live-status">Working</span>}
          {leadingOutside.map(row)}
          {!latestSteering && runningStepsNode}
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            className="mb-1.5 inline-flex max-w-full min-w-0 items-center gap-2 rounded-lg -mx-2 px-2 py-1 text-left text-body font-normal text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            data-testid="turn-fold"
          >
            {isLiveActivelyWorking ? (
              isLiveThinkingOnly ? (
                <>
                  <StatusPinwheel state="thinking" decorative />
                  <span className="min-w-0 truncate tabular-nums">
                    Thinking<ThinkingElapsed since={liveHeaderSince} active={isActivelyProgressing} />
                  </span>
                  <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", expanded && "rotate-90")} />
                </>
              ) : (
                <>
                  <StatusPinwheel state={liveProcessing ? "processing" : "working"} decorative />
                  <span className={cn("min-w-0 truncate", !expanded && "text-shimmer")}>
                    {liveProcessing?.label ?? "Working"}
                  </span>
                  <CompactElapsed since={workingSince} active={isActivelyProgressing} />
                  <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", expanded && "rotate-90")} />
                </>
              )
            ) : (
              <>
                <span className="min-w-0 truncate tabular-nums">{summarize(turn)}</span>
                <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", expanded && "rotate-90")} />
              </>
            )}
          </button>
          {expanded && (
            <ActivityList
              className="mt-1 mb-2.5 min-w-0 space-y-1.5 pl-4 scroll-pt-8"
              testId="turn-fold-body"
              liveCount={isActivelyProgressing ? turn.toolCount : undefined}
            >
              {effectiveFocus && <div className="break-words py-1 text-body text-muted-foreground">{effectiveFocus}</div>}
              {renderTimelineSteps(streamingToolNode)}
              {streamingThinkingNodes}
            </ActivityList>
          )}
          {liveInnerOutside.map(row)}
          {liveTrailing.map(row)}
        </div>
      ) : foldable ? (
        <div className="mb-3.5">
          {completedLeadingOutside.map(row)}
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            className="mb-1.5 inline-flex max-w-full min-w-0 items-center gap-2 rounded-lg -mx-2 px-2 py-1 text-left text-body font-normal text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            data-testid="turn-fold"
          >
            <span className="min-w-0 truncate tabular-nums">{summarize(turn)}</span>
            {foldCounts && <span className="min-w-0 truncate tabular-nums text-faint" data-testid="turn-fold-counts">{foldCounts}</span>}
            <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", expanded && "rotate-90")} />
            {completedStepsSummary && (
              <span
                className="inline-flex shrink-0 items-center gap-1.5 tabular-nums text-faint"
                data-testid="turn-fold-steps-summary"
              >
                {completedStepsSummary.failed > 0 ? (
                  <CircleX className="size-3.5 text-destructive/75" aria-hidden />
                ) : (
                  <Circle className="size-3 text-faint" strokeWidth={3} aria-hidden />
                )}
                <span> {completedStepsSummary.label}</span>
              </span>
            )}
          </button>
          {expanded && (
            <ActivityList className="mt-1 mb-3 min-w-0 space-y-1.5 pl-4 scroll-pt-8" testId="turn-fold-body">
              {completedStepsSummary?.allDone && turnSteps ? (
                <ActivityGroupRow
                  key={turnSteps.latestKey}
                  name="completed-steps"
                  label={turnSteps.items.length === 1 ? "The one planned step is done" : `All ${turnSteps.items.length} planned steps are done`}
                  defaultOpen={false}
                >
                  {runningStepsNode}
                </ActivityGroupRow>
              ) : runningStepsNode}
              {foldedSteps.length > 0 ? (
                <div className="space-y-1.5">
                  {renderTimelineSteps()}
                </div>
              ) : !runningStepsNode ? (
                <p className="py-1 text-support text-faint">No tool calls or thinking steps in this turn.</p>
              ) : null}
            </ActivityList>
          )}
          {completedAfterOutside.map(row)}
        </div>
      ) : (
        <>
          {!latestSteering && runningStepsNode}
          <div className="mb-3.5 space-y-1">
            {orderContiguousActivityRuns(turn.live ? work.filter((w) => w.kind !== "queued") : work).map(row)}
          </div>
          {streamingThinkingNodes}
          {streamingToolNode}
        </>
      )}

      {streamText.map((s, index) => {
        const update = swarmUpdate(s.text).text;
        const text = prefs.hideSycophanticOpener && index === 0 && firstTextKey === null
          ? stripSycophanticOpener(update)
          : update;
        if (!text) return null;
        return (
          <StreamingMarkdownBlock
            key={`${s.ref.messageId}:${s.ref.index}`}
            text={text}
            streaming={!s.done}
            linkContext={linkContext}
            webLinksOnly={webLinksOnly}
          />
        );
      })}

      {boardId && !webLinksOnly && (
        <div className="mb-2 text-body" data-testid="turn-open-swarm">
          <ChatLink href={`terminalx://swarm/${boardId}`} context={linkContext}>Open the team</ChatLink>
        </div>
      )}

      {showWorkingLine ? (
        <div role="status" className="mb-3.5 inline-flex max-w-full min-w-0 items-center gap-1.5 text-body font-normal text-muted-foreground" data-testid="working-line">
          <span className="text-shimmer">Working</span>
          <CompactElapsed since={workingSince} active={isActivelyProgressing} immediate />
        </div>
      ) : working && !liveFoldable && hasActiveTool ? (
        <span role="status" className="sr-only" data-testid="working-live-status">Working</span>
      ) : null}

      {liveQueued.map(row)}

      {failure && (
        <FailureCard
          turn={turn}
          failure={failure}
          sessionId={sessionId}
          tabId={tabId}
          agent={agent}
          linkContext={linkContext}
          onRetry={onRetry}
          onRetryInNewChat={onRetryInNewChat}
          onContinueInNewChat={onContinueInNewChat}
          onCompact={onCompact}
          consecutiveInvalidRequestCount={consecutiveInvalidRequestCount}
          retryInNewChatUnavailable={retryInNewChatUnavailable}
          signIn={signIn}
          autoResume={autoResume}
          backToOriginalAgent={backToOriginalAgent}
          remote={remote}
        />
      )}

      {prefs.turnChanges && turn.completed && <TurnChanges key={`${sessionId}:${checkpointTabId ?? ""}:${turn.checkpointSeq ?? turn.seq}`} changes={changes} cwd={cwd} linkContext={linkContext} turnPrompt={turn.prompt?.text} checkpoint={checkpointTabId ? { sessionId, tabId: checkpointTabId, seq: turn.checkpointSeq ?? turn.seq, api: checkpoints } : undefined} range={turn.prompt?.baseline && turn.completed.head ? { base: turn.prompt.baseline, head: turn.completed.head } : null} />}

      {!isStandaloneCancelledTaskTurn && (turn.completed || !turn.live) && <TurnFooter showSecondOpinionButton={prefs.secondOpinionButton} hasWorkedHeader={foldable} turn={turn} sessionId={sessionId} tabId={tabId} outcome={outcome} fallback={turnFallback} onSecondOpinion={turn.completed && !turn.live ? onSecondOpinion : undefined} secondOpinionAgent={secondOpinionAgent} onReset={effectiveOnReset} onFork={onFork} onSaveSnippet={onSaveSnippet}
        unavailable={{ fork: forkUnavailable, reset: resetUnavailable, secondOpinion: turn.completed && !turn.live ? secondOpinionUnavailable : undefined }} />}
      </div>
    </div>
  );
}

/** Live streaming assistant text paced at 60 Hz with grapheme-safe boundaries. */
function StreamingMarkdownBlock({
  text,
  streaming,
  linkContext,
  webLinksOnly,
}: {
  text: string;
  streaming: boolean;
  linkContext?: { sessionId: string; cwd: string };
  webLinksOnly?: boolean;
}) {
  const revealed = usePacedTextReveal(text, streaming);
  return (
    <div className="mb-3.5">
      <Markdown text={revealed} streaming={streaming} linkContext={linkContext} webLinksOnly={webLinksOnly} remoteImages={false} />
    </div>
  );
}

/**
 * When to count from. A time stamped on another computer whose clock runs ahead is still to come here, and
 * counting from it stands at 0s until this clock gets there: count from when it was first seen instead.
 */
function useCountedFrom(since?: number): number | null {
  const seen = useRef<{ since?: number; at: number } | null>(null);
  if (!seen.current || seen.current.since !== since) seen.current = { since, at: Date.now() };
  if (since == null || !Number.isFinite(since)) return null;
  return Math.min(since, seen.current.at);
}

/** Quiet "8s" elapsed timer shown beside a live running step header or Working status. */
function CompactElapsed({ since, active = true, immediate = false }: { since?: number; active?: boolean; immediate?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || since == null || !Number.isFinite(since)) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active, since]);
  const from = useCountedFrom(since);
  if (from == null) return null;
  const elapsed = Math.max(0, now - from);
  if (!immediate && elapsed < 1000) return null;
  const displayMs = immediate ? Math.floor(elapsed / 1000) * 1000 : elapsed;
  return <span className="shrink-0 pl-0.5 tabular-nums text-faint"> {formatDuration(displayMs)}</span>;
}

/** " for 1s" after Thinking, counting up each second while active from when this thinking block started. */
function ThinkingElapsed({ since, active = true }: { since?: number; active?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || since == null || !Number.isFinite(since)) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active, since]);
  const from = useCountedFrom(since);
  if (from == null) return <span>…</span>;
  return <span className="tabular-nums">{` for ${formatDuration(Math.max(1000, now - from))}`}</span>;
}

/** A failed turn's one error: its words, the error rows that said the same and fold into it, and when it ended. */
type Failure = { text: string; detail?: string; merged: Set<string>; seq?: number };

export function failureOf(turn: Turn): Failure | null {
  // A stopped turn did not fail: its reply reads as an answer and its footer says it stopped.
  if (!turn.completed || turn.completed.status === "ok" || turn.completed.status === "aborted") return null;
  const errors = turn.work.filter((w): w is Extract<WorkItem, { kind: "error" }> => w.kind === "error");
  const text = turn.finalText ?? errors.at(-1)?.text;
  if (!text?.trim()) return null;
  const same = errors.filter((e) => e.text.trim() === text.trim());
  return { text, detail: turn.detail ?? same.at(-1)?.detail, merged: new Set(same.map((e) => e.key)), seq: same.at(-1)?.seq ?? turn.completed.seq };
}

/**
 * Count consecutive trailing turns (up to `endIndex`, inclusive) in the same
 * tab that failed with a provider HTTP 400 / `INVALID_ARGUMENT`
 * (`invalid_request`) error. Stops on any non-400 failure, compaction, or
 * successful/aborted turn.
 */
export function countConsecutiveInvalidRequestFailures(
  turns: readonly Turn[],
  endIndex: number = turns.length - 1,
): number {
  if (!turns.length || endIndex < 0) return 0;
  const start = Math.min(endIndex, turns.length - 1);
  let count = 0;
  for (let i = start; i >= 0; i--) {
    const turn = turns[i];
    const failure = failureOf(turn);
    if (!failure) break;
    // Stop counting if compaction happened within this turn.
    if (turn.work.some((item) => item.kind === "compaction")) {
      if (!isContextLimitError(failure.text, failure.detail) && isInvalidRequestError(failure.text, failure.detail)) {
        count += 1;
      }
      break;
    }
    if (!isContextLimitError(failure.text, failure.detail) && isInvalidRequestError(failure.text, failure.detail)) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

/**
 * True when `turns[index]` carries the same handoff header (`originalProvider`,
 * `sessionId`, `tabId`) as the immediately preceding turn — e.g. after Retry
 * re-sent a handoff prompt — so the duplicate `ProviderSwitchMarker` can be suppressed (A6).
 */
export function isDuplicateSwitchTurn(turns: readonly Turn[], index: number): boolean {
  if (index <= 0 || index >= turns.length) return false;
  const currText = turns[index]?.prompt?.text;
  const prevText = turns[index - 1]?.prompt?.text;
  if (!currText || !prevText) return false;
  const curr = parseContinuationPrompt(currText);
  const prev = parseContinuationPrompt(prevText);
  if (!curr || !prev) return false;
  return (
    curr.originalProvider === prev.originalProvider &&
    curr.sessionId === prev.sessionId &&
    curr.tabId === prev.tabId
  );
}

function isHeadlessAntigravityAuthError(text: string, detail?: string): boolean {
  const combined = `${text}\n${detail ?? ""}`;
  return /agy\s+acp\s+--login/i.test(combined) || /no browser is available/i.test(combined);
}

/**
 * The way to sign an agent in again, from a signed-out turn's card: a button that does it (the app's own sign-in, or
 * the organization's agent logins), or, for someone who may not, a note saying who can.
 */
export interface FailureSignIn {
  label?: string;
  onSignIn?: () => void | Promise<void>;
  /** 1-click inline re-auth + retry without losing chat context. */
  onSignInAndRetry?: () => void | Promise<void>;
  /** Target is a remote machine: invoke the pluggable remote auth-relay hook. */
  remote?: boolean;
  harness?: string;
  machineId?: string;
  onRemoteAuthRelay?: RemoteAuthRelayHandler;
  /** Optional live headless OAuth / device-code status rendered inline on the card. */
  inlineSignIn?: InlineSignInState | null;
  pending?: boolean;
  note?: string;
  disabledReason?: string;
}

/**
 * A failed turn's error, once: what went wrong and when, then Retry (the same prompt, sent again) and Retry in a new
 * chat. Its time in view, in the tab in front, is told to the tab's recovery incidents (#815), as the error row was.
 */
function FailureCard({
  turn,
  failure,
  sessionId,
  tabId,
  agent,
  linkContext,
  onRetry,
  onRetryInNewChat,
  onContinueInNewChat,
  onCompact,
  consecutiveInvalidRequestCount,
  retryInNewChatUnavailable,
  signIn,
  autoResume,
  backToOriginalAgent,
  remote = false,
}: {
  turn: Turn;
  failure: Failure;
  sessionId: string;
  tabId?: string;
  agent?: { id: string; name: string };
  linkContext?: { sessionId: string; cwd: string };
  onRetry?: (seq: number) => void | Promise<boolean>;
  onRetryInNewChat?: (turn: Turn) => void;
  onContinueInNewChat?: () => void;
  onCompact?: () => void;
  consecutiveInvalidRequestCount?: number;
  retryInNewChatUnavailable?: string;
  signIn?: FailureSignIn;
  autoResume?: AutoResumeControls | null;
  backToOriginalAgent?: { label: string; onBack: () => void };
  remote?: boolean;
}) {
  useToday();
  const section = useSearchSection("failure");
  const reporter = useRecoveryReporter();
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, !!reporter?.active);
  const contextLimit = isContextLimitError(failure.text, failure.detail);
  const invalidRequest = !contextLimit && isInvalidRequestError(failure.text, failure.detail);
  const repeatedInvalidRequest = invalidRequest && (consecutiveInvalidRequestCount ?? 0) >= 2;
  const detectedAuthReason = !contextLimit && !invalidRequest ? midTurnAuthReason(failure.text, failure.detail) : null;
  const authReason = detectedAuthReason ?? (!contextLimit && !invalidRequest && isHeadlessAntigravityAuthError(failure.text, failure.detail) ? "signed_out" : null);
  const isRemoteSession = Boolean(remote || signIn?.remote || sessionId.startsWith("cloud:") || sessionId.startsWith("machine:"));
  const isAntigravityAgent = (signIn?.harness ?? agent?.id) === "antigravity";
  const remoteAntigravityAuth = Boolean(authReason && isRemoteSession && isAntigravityAgent);
  const exposureReason = contextLimit
    ? "context_limit"
    : invalidRequest
      ? "invalid_request"
      : authReason
        ? "signed_out"
        : classifyRecovery(failure.text);
  useExposure({ reporter, surface: "error_row", present: true, reason: exposureReason, eventSeq: failure.seq, inView });
  const [retrying, setRetrying] = useState(false);
  const [remoteAuthPending, setRemoteAuthPending] = useState(false);
  const [remoteAuthResult, setRemoteAuthResult] = useState<RemoteAuthRelayResult | null>(null);
  const [remoteExchangeCode, setRemoteExchangeCode] = useState("");
  const [submittingRemoteCode, setSubmittingRemoteCode] = useState(false);
  const remoteAuthOpRef = useRef(0);
  const remoteAuthAbortRef = useRef<AbortController | null>(null);
  const seq = turn.prompt?.seq;
  const retry = onRetry && seq != null && !turn.prompt?.withdrawn ? () => {
    if (retrying) return;
    setRetrying(true);
    // Not sent, no new turn comes to take this card's place: the button is there to press again.
    const again = () => { if (activeIncidentRef.current === incidentKey) setRetrying(false); };
    void Promise.resolve(onRetry(seq)).then((sent) => { if (sent === false) again(); }, again);
  } : undefined;
  const canRetry = Boolean(retry);
  const incidentKey = `${sessionId ?? ""}:${tabId ?? ""}:${turn.key}:${failure.seq}:${canRetry ? "1" : "0"}`;
  const activeIncidentRef = useRef(incidentKey);
  activeIncidentRef.current = incidentKey;
  const autoResumePending = isAutoResumePending(autoResume?.entry);
  const [autoResumeNow, setAutoResumeNow] = useState(() => Date.now());
  useEffect(() => {
    remoteAuthOpRef.current += 1;
    remoteAuthAbortRef.current?.abort();
    remoteAuthAbortRef.current = null;
    setRetrying(false);
    setRemoteAuthPending(false);
    setRemoteAuthResult(null);
    setRemoteExchangeCode("");
    setSubmittingRemoteCode(false);
    return () => {
      remoteAuthOpRef.current += 1;
      remoteAuthAbortRef.current?.abort();
      remoteAuthAbortRef.current = null;
    };
  }, [incidentKey]);
  useEffect(() => {
    if (!autoResumePending) return;
    setAutoResumeNow(Date.now());
    const id = window.setInterval(() => setAutoResumeNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [autoResumePending, autoResume?.entry.resumeAtMs]);
  const time = messageTime(turn.completed?.ts);
  const fresh = onRetryInNewChat && turn.prompt ? () => onRetryInNewChat(turn) : undefined;
  const continueFresh = onContinueInNewChat ?? fresh;
  // Not offered here: the control stays, off, with why (#1289).
  const freshOff = !fresh && turn.prompt ? (retryInNewChatUnavailable ?? null) : null;
  const continueFreshOff = !continueFresh && turn.prompt ? (retryInNewChatUnavailable ?? null) : null;
  // Signed out or mid-turn 401/token_expired/authentication_failed: sign in & retry comes first.
  const signedOut = authReason ? signIn : undefined;
  useEffect(() => {
    if (!authReason || !signedOut?.remote || !signedOut.machineId) return;
    const cli = signedOut.harness ?? agent?.id ?? "";
    if (!isRemoteAuthRelayCli(cli)) return;
    reportPairedMachineUnauthenticated({
      machineId: signedOut.machineId,
      machineName: signedOut.machineId,
      cli,
      reason: failure.text,
    });
  }, [authReason, signedOut?.remote, signedOut?.machineId, signedOut?.harness, agent?.id, failure.text]);
  const canInvokeSignIn = !!(signedOut && (signedOut.onSignInAndRetry || signedOut.onSignIn || signedOut.remote));
  const signInLabel = signedOut?.label ?? "Sign in & retry";
  const handleSignInClick = () => {
    if (!signedOut || signedOut.disabledReason || signedOut.pending || remoteAuthPending) return;
    if (signedOut.remote && authReason) {
      const opId = remoteAuthOpRef.current + 1;
      remoteAuthOpRef.current = opId;
      remoteAuthAbortRef.current?.abort();
      const abortController = new AbortController();
      remoteAuthAbortRef.current = abortController;
      const boundIncident = incidentKey;
      setRemoteAuthPending(true);
      setRemoteAuthResult(null);
      const relay = signedOut.onRemoteAuthRelay ?? invokeRemoteAuthRelay;
      void relay({
        sessionId,
        tabId,
        harness: signedOut.harness ?? agent?.id ?? "agent",
        machineId: signedOut.machineId,
        reason: authReason,
        errorText: failure.text,
        signal: abortController.signal,
        onProgress: (update) => {
          if (
            abortController.signal.aborted ||
            remoteAuthOpRef.current !== opId ||
            activeIncidentRef.current !== boundIncident
          ) {
            return;
          }
          setRemoteAuthResult({
            status: "pending",
            attemptId: update.attemptId,
            verificationUrl: update.verificationUrl,
            userCode: update.userCode,
            message: update.message,
          });
        },
      })
        .then((result) => {
          if (
            abortController.signal.aborted ||
            remoteAuthOpRef.current !== opId ||
            activeIncidentRef.current !== boundIncident
          ) {
            return;
          }
          setRemoteAuthResult(result);
          if (result.status === "authenticated") {
            retry?.();
          }
        })
        .catch((err) => {
          if (
            abortController.signal.aborted ||
            remoteAuthOpRef.current !== opId ||
            activeIncidentRef.current !== boundIncident
          ) {
            return;
          }
          setRemoteAuthResult({
            status: "failed",
            message: errorMessage(err),
          });
        })
        .finally(() => {
          if (remoteAuthOpRef.current === opId) {
            setRemoteAuthPending(false);
          }
        });
      return;
    }
    if (signedOut.onSignInAndRetry) {
      void signedOut.onSignInAndRetry();
      return;
    }
    void signedOut.onSignIn?.();
  };
  const handleSubmitRemoteExchangeCode = async () => {
    const attemptId = remoteAuthResult?.attemptId;
    const code = remoteExchangeCode.trim();
    const machineId = signedOut?.machineId;
    const cli = signedOut?.harness ?? agent?.id ?? "";
    if (!attemptId || !code || !machineId || !isRemoteAuthRelayCli(cli)) return;
    const client = liveMachineClient(machineId);
    if (!client) {
      setRemoteAuthResult({ status: "failed", message: "Paired machine is not connected right now." });
      return;
    }
    const opId = remoteAuthOpRef.current;
    const boundIncident = incidentKey;
    setSubmittingRemoteCode(true);
    try {
      const done = await completePairedMachineCodeExchange(client, {
        machineId,
        cli,
        attemptId,
        exchangeResponse: code,
      });
      if (remoteAuthOpRef.current !== opId || activeIncidentRef.current !== boundIncident) return;
      if (done.phase === "completed") {
        setRemoteExchangeCode("");
        setRemoteAuthResult({ status: "authenticated" });
        retry?.();
      } else {
        setRemoteAuthResult({ status: "failed", message: `Remote sign-in did not complete (${done.phase}).` });
      }
    } catch (err) {
      if (remoteAuthOpRef.current !== opId || activeIncidentRef.current !== boundIncident) return;
      setRemoteAuthResult({ status: "failed", message: errorMessage(err) });
    } finally {
      if (remoteAuthOpRef.current === opId) setSubmittingRemoteCode(false);
    }
  };
  const showAutoResumeChip =
    !!autoResume &&
    (isAutoResumePending(autoResume.entry) ||
      autoResume.entry.status === "dispatching" ||
      autoResume.entry.status === "exhausted");
  const hasActions = contextLimit || invalidRequest
    ? !!(onCompact || continueFresh || continueFreshOff || retry || backToOriginalAgent)
    : !!(canInvokeSignIn || retry || fresh || freshOff || backToOriginalAgent);
  const invalidRequestRawDetail = failure.detail || (failure.text.trim() !== INVALID_REQUEST_MESSAGE ? failure.text : undefined);
  const remoteAntigravityRawDetail = remoteAntigravityAuth
    ? (failure.detail && failure.detail.trim() !== failure.text.trim() ? `${failure.text}\n${failure.detail}` : failure.text)
    : null;
  return (
    <div
      ref={ref}
      role="alert"
      className="mb-3.5 rounded-xl px-4 py-3.5 text-body bg-destructive/8"
      data-testid="turn-failure"
      data-context-limit={contextLimit || undefined}
      data-invalid-request={invalidRequest || undefined}
      data-repeated-invalid-request={repeatedInvalidRequest || undefined}
      data-mid-turn-auth={authReason || undefined}
    >
      <div className="flex items-start gap-2">
        <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1 select-text text-foreground">
          <div {...section} className="whitespace-pre-wrap wrap-anywhere font-medium">
            {contextLimit
              ? CONTEXT_LIMIT_MESSAGE
              : invalidRequest
                ? "The provider rejected this request payload (HTTP 400)."
                : remoteAntigravityAuth
                  ? "Antigravity isn't signed in on this workspace"
                  : <LinkedText text={failure.text} context={linkContext} citations />}
          </div>
          {remoteAntigravityRawDetail && (
            <details className="mt-1.5 text-support text-muted-foreground" data-testid="turn-failure-details">
              <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
                Details
              </summary>
              <div className="mt-1">
                <AgentSaid text={remoteAntigravityRawDetail} searchPart="failure-detail" />
              </div>
            </details>
          )}
          {invalidRequest && (
            <p className="mt-1 leading-relaxed text-foreground/85" data-testid="invalid-request-explanation">
              This is commonly caused by long conversation history or oversized parallel tool calls — retrying in the same thread may repeat the error.
            </p>
          )}
          {repeatedInvalidRequest && (
            <div
              className="mt-2 flex items-start gap-1.5 rounded-control px-2.5 py-1.5 text-body text-warning bg-warning/8"
              data-testid="invalid-request-repeat-notice"
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 text-foreground">
                {consecutiveInvalidRequestCount} consecutive turns failed with HTTP 400 in this thread. Continuing in a new chat with a fresh context summary is recommended.
              </span>
            </div>
          )}
          {contextLimit && failure.text.trim() !== CONTEXT_LIMIT_MESSAGE && <AgentSaid text={failure.detail || failure.text} searchPart="failure-detail" />}
          {invalidRequest && invalidRequestRawDetail && <AgentSaid text={invalidRequestRawDetail} searchPart="failure-detail" />}
          {!contextLimit && !invalidRequest && !remoteAntigravityAuth && failure.detail && <AgentSaid text={failure.detail} searchPart="failure-detail" />}
          {signedOut?.note && !canInvokeSignIn && <p className="mt-1 text-support text-muted-foreground" data-testid="turn-failure-sign-in-note">{signedOut.note}</p>}
          {canInvokeSignIn && signedOut?.disabledReason && <p className="mt-1 text-support text-muted-foreground" data-testid="turn-failure-sign-in-note">{signedOut.disabledReason}</p>}
          {signedOut?.inlineSignIn && <InlineSignInAction state={signedOut.inlineSignIn} />}
          {(remoteAuthPending || remoteAuthResult) && (
            <div
              role={remoteAuthResult?.status === "failed" ? "alert" : "status"}
              data-testid="turn-failure-remote-auth-status"
              className="mt-2 rounded-control border border-border-control bg-popover px-3 py-2 text-body text-foreground"
            >
              {remoteAuthPending && !remoteAuthResult
                ? "Starting remote sign-in relay…"
                : remoteAuthResult?.status === "authenticated"
                  ? "Remote sign-in verified. Retrying turn…"
                  : remoteAuthResult?.status === "pending"
                    ? (
                      <div className="space-y-1.5">
                        <p>{remoteAuthResult.message ?? "Finish signing in in your browser to resume this remote turn."}</p>
                        {remoteAuthResult.userCode && (
                          <code className="tx-quiet inline-block rounded-control px-2 py-0.5 font-mono text-code">
                            {remoteAuthResult.userCode}
                          </code>
                        )}
                        {remoteAuthResult.verificationUrl && (
                          <p className="truncate font-mono text-support text-muted-foreground">
                            {remoteAuthResult.verificationUrl}
                          </p>
                        )}
                        {remoteAuthResult.attemptId && !remoteAuthPending && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5" data-testid="turn-failure-remote-code-exchange">
                            <input
                              type="text"
                              value={remoteExchangeCode}
                              onChange={(e) => setRemoteExchangeCode(e.target.value)}
                              placeholder="Paste authorization code"
                              aria-label="Remote authorization code"
                              className="min-w-0 flex-1 rounded-control border border-border-control bg-background px-2 py-1 text-body text-foreground"
                            />
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={!remoteExchangeCode.trim() || submittingRemoteCode}
                              onClick={() => void handleSubmitRemoteExchangeCode()}
                            >
                              {submittingRemoteCode ? "Verifying…" : "Complete & retry"}
                            </Button>
                          </div>
                        )}
                      </div>
                    )
                    : (remoteAuthResult?.message ?? "Remote sign-in did not complete.")}
            </div>
          )}
          {showAutoResumeChip && autoResume && (
            <div
              role="status"
              data-testid="turn-failure-auto-resume"
              className="mt-2 flex flex-wrap items-center gap-2 rounded-control border border-border-control bg-popover px-2.5 py-2 text-body text-foreground"
            >
              <span className="inline-flex items-center gap-1.5 font-medium tabular-nums">
                <Clock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                {autoResumeText(autoResume, autoResumeNow)}
              </span>
              {autoResume.entry.capped && isAutoResumePending(autoResume.entry) && (
                <span className="text-support text-muted-foreground">(capped at 24h)</span>
              )}
              {isAutoResumePending(autoResume.entry) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {autoResume.onSnooze && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={autoResume.busy}
                      data-testid="turn-auto-resume-snooze"
                      onClick={() => void autoResume.onSnooze?.()}
                    >
                      Snooze 15m
                    </Button>
                  )}
                  {autoResume.onCancel && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={autoResume.busy}
                      data-testid="turn-auto-resume-cancel"
                      onClick={() => void autoResume.onCancel?.()}
                    >
                      Not now
                    </Button>
                  )}
                  {autoResume.onSwitchAccount && (
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      disabled={autoResume.busy}
                      data-testid="turn-auto-resume-switch-account"
                      onClick={() => autoResume.onSwitchAccount?.()}
                    >
                      {autoResume.switchAccountLabel ?? "Switch account"}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
        {time && <time dateTime={time.iso} title={time.full} className="shrink-0 text-support tabular-nums text-faint">{shownTime(time)}</time>}
      </div>
      {hasActions && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 pl-6">
          {contextLimit ? (
            <ContextLimitActions onCompact={onCompact} onContinueInNewSession={continueFresh} continueUnavailable={continueFreshOff} />
          ) : invalidRequest ? (
            repeatedInvalidRequest ? (
              <>
                {continueFresh && (
                  <Button
                    size="xs"
                    variant="accent"
                    onClick={continueFresh}
                    data-testid="invalid-request-continue-recommended"
                    data-recommended="true"
                  >
                    Continue in a new chat
                    <span className="ml-0.5 rounded-sm bg-accent-foreground/15 px-1.5 py-0.5 text-support font-medium">Recommended</span>
                  </Button>
                )}
                {continueFreshOff && (
                  <span title={continueFreshOff} data-testid="retry-in-new-chat-unavailable">
                    <Button size="xs" variant="outline" disabled aria-label={`Continue in a new chat: ${continueFreshOff}`}>Continue in a new chat</Button>
                  </span>
                )}
                {onCompact && (
                  <Button size="xs" variant="secondary" onClick={onCompact}>
                    <Shrink /> Compact now
                  </Button>
                )}
                {retry && (
                  <Button size="xs" variant="ghost" disabled={retrying} onClick={retry}>
                    <RotateCcw /> Retry
                  </Button>
                )}
              </>
            ) : (
              <>
                {onCompact && (
                  <Button size="xs" variant="default" onClick={onCompact}>
                    <Shrink /> Compact now
                  </Button>
                )}
                {continueFresh && (
                  <Button size="xs" variant={onCompact ? "secondary" : "default"} onClick={continueFresh}>
                    Continue in a new chat
                  </Button>
                )}
                {continueFreshOff && (
                  <span title={continueFreshOff} data-testid="retry-in-new-chat-unavailable">
                    <Button size="xs" variant="outline" disabled aria-label={`Continue in a new chat: ${continueFreshOff}`}>Continue in a new chat</Button>
                  </span>
                )}
                {retry && (
                  <Button size="xs" variant="outline" disabled={retrying} onClick={retry}>
                    <RotateCcw /> Retry
                  </Button>
                )}
              </>
            )
          ) : (
            <>
              {canInvokeSignIn && (signedOut?.disabledReason ? (
                <span title={signedOut.disabledReason} data-testid="turn-failure-sign-in-unavailable">
                  <Button size="xs" disabled aria-label={`${signInLabel}: ${signedOut.disabledReason}`} data-testid="turn-failure-sign-in">{signInLabel}</Button>
                </span>
              ) : (
                <Button size="xs" disabled={signedOut?.pending || remoteAuthPending} onClick={handleSignInClick} data-testid="turn-failure-sign-in">{signInLabel}</Button>
              ))}
              {retry && <Button size="xs" variant="secondary" disabled={retrying} onClick={retry}><RotateCcw /> Retry</Button>}
              {fresh && <Button size="xs" variant="outline" onClick={fresh}>Retry in a new chat</Button>}
              {freshOff && (
                // A disabled button takes no hover, so the reason is on a wrapper that does.
                <span title={freshOff} data-testid="retry-in-new-chat-unavailable">
                  <Button size="xs" variant="outline" disabled aria-label={`Retry in a new chat: ${freshOff}`}>Retry in a new chat</Button>
                </span>
              )}
            </>
          )}
          {backToOriginalAgent && (
            <Button size="xs" variant="outline" onClick={backToOriginalAgent.onBack} data-testid="turn-failure-back-to-agent">
              Back to {backToOriginalAgent.label}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The agent's own last line under an error (#667): "update Codex" or "unauthorized (401)" without opening its terminal.
 * Plain text, already bounded and redacted by the runtime.
 */
function AgentSaid({ text, searchPart }: { text: string; searchPart: string }) {
  const section = useSearchSection(searchPart);
  return (
    <p className="mt-1 break-words wrap-anywhere font-mono text-code text-destructive/80" data-testid="agent-said">
      <span className="sr-only">The agent said: </span>
      <span {...section}>{text}</span>
    </p>
  );
}

/** The steps a fold is for: a turn with none of these has nothing to fold. */
function inFoldSummary(item: WorkItem): boolean {
  return item.kind === "tool" || item.kind === "tool_group" || item.kind === "reasoning" || item.kind === "subagent";
}

/** What a folded turn still shows: the answer, and the reader's own words (#551), `!` commands (#1294), and cancelled background task events. */
function outsideFold(item: WorkItem): boolean {
  return (
    item.kind === "text" ||
    item.kind === "message" ||
    item.kind === "queued" ||
    item.kind === "media" ||
    item.kind === "shell" ||
    item.kind === "background_task_cancelled"
  );
}

type Outcome = { tone: "ok" | "stopped" | "failed"; word: string; label: string; duration: string | null };

/** How a settled turn went, in the words its header or footer uses. */
function turnOutcome(turn: Turn): Outcome | null {
  const done = turn.completed;
  if (!done) return null;
  const duration = done.durationMs != null ? formatDuration(done.durationMs) : null;
  // `/clear` (#1498) is a command that ran, not work the agent did.
  if (done.status === "ok" && turn.prompt?.text.trim() === "/clear") return { tone: "ok", word: "Conversation cleared", label: "Conversation cleared", duration: null };
  if (done.status === "ok") return { tone: "ok", word: "Worked", label: duration ? `Worked for ${duration}` : "Worked", duration: duration && `for ${duration}` };
  const tone = done.status === "aborted" ? "stopped" : "failed";
  const word = tone === "stopped" ? "Stopped" : "Failed";
  return { tone, word, label: duration ? `${word} after ${duration}` : word, duration: duration && `after ${duration}` };
}

function OutcomeIcon({ tone }: { tone: Outcome["tone"] }) {
  if (tone === "ok") return <Check className="size-3.5 shrink-0" />;
  // The label beside it names the outcome, so the glyph stays out of the reading order.
  return <StatusPinwheel state={tone === "stopped" ? "stopped" : "failed"} decorative />;
}

/**
 * A settled turn's one footer row: how long it took and when it ended (which opens the turn's details), its cache hit
 * and output speed (PRO-378), a copy of the answer, read aloud on hover, a "…" menu with what can be done from this
 * turn (PRO-379), and a second opinion.
 */
function TurnFooter({ showSecondOpinionButton, hasWorkedHeader, turn, sessionId, tabId, outcome, fallback, onSecondOpinion, secondOpinionAgent, onReset, onFork, onSaveSnippet, unavailable }: {
  showSecondOpinionButton: boolean;
  hasWorkedHeader: boolean;
  turn: Turn;
  sessionId: string;
  tabId?: string;
  outcome: Outcome | null;
  fallback?: TurnFallback;
  onSecondOpinion?: (turn: Turn) => void;
  secondOpinionAgent?: string;
  onReset?: (endSeq: number) => void;
  onFork?: (endSeq: number, into: "tab" | "session") => void;
  onSaveSnippet?: (text: string) => void;
  /** Why each action this session cannot take is off, shown as a disabled item with that reason (#1289). */
  unavailable?: { fork?: string; reset?: string; secondOpinion?: string };
}) {
  useToday();
  const answer = turn.work.flatMap((w) => (w.kind === "text" && w.text.trim() ? [w] : []));
  const ts = answer.at(-1)?.messageTs;
  const text = answer.map((w) => w.text).join("\n\n");
  const [copied, setCopied] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const speechKey = JSON.stringify([sessionId, tabId ?? null, turn.key]);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);
  const settled = !!turn.completed && !turn.live;
  const endSeq = turn.completed?.status === "ok" ? turn.completed.seq : undefined;
  const prompt = turn.prompt?.text.trim();
  const fork = endSeq != null ? onFork : undefined;
  const reset = endSeq != null ? onReset : undefined;
  const snippet = prompt ? onSaveSnippet : undefined;
  // Off with a reason only where the action would have been offered.
  const forkOff = !fork && endSeq != null ? unavailable?.fork : undefined;
  const resetOff = !reset && endSeq != null ? unavailable?.reset : undefined;
  const opinionOff = !onSecondOpinion ? unavailable?.secondOpinion : undefined;
  const branching = !!(fork || reset || forkOff || resetOff);
  const hasMenu = !!(branching || text || snippet || onSecondOpinion || opinionOff);
  const ended = messageTime(turn.completed?.ts ?? ts);
  if (!messageTime(ts) && !outcome && !text && !turn.completed && !onSecondOpinion && !onReset) return null;
  const quiet = outcome?.tone === "ok";
  const suppressWorkedLabel = hasWorkedHeader && quiet;
  const outcomePart = outcome
    ? suppressWorkedLabel
      ? null
      : quiet
        ? outcome.word === "Conversation cleared"
          ? outcome.word
          : (outcome.duration?.replace(/^for /, "") ?? (ended ? null : outcome.word))
        : outcome.label
    : null;
  // The card above has said that it failed, when and why; here it is only the way to the details.
  const saidAbove = outcome?.tone === "failed" && failureOf(turn) !== null;
  const label = saidAbove ? "Details" : [outcomePart, ended ? shownTime(ended) : null].filter(Boolean).join(" · ") || (settled && quiet ? "Details" : "");
  const icon = "-my-1 flex size-6 items-center justify-center rounded-control text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40";
  const hover = "opacity-0 transition-opacity duration-150 focus-visible:opacity-100 group-hover/turn:opacity-100";
  return (
    <div className="mt-1 flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-support text-faint" data-testid="turn-footer">
      {settled ? (
        <TurnDetailsPopover turn={turn} fallback={fallback} label={label}>
          {outcome && !quiet && !saidAbove && <OutcomeIcon tone={outcome.tone} />}
          <span className={cn("tabular-nums", outcome?.tone === "failed" && !saidAbove && "text-destructive")}>{label}</span>
        </TurnDetailsPopover>
      ) : (
        <MessageTime ts={ts} inline />
      )}
      {text && (
        <WithTooltip label={copied ? "Copied" : "Copy answer"}>
          <button type="button" aria-label="Copy answer" onClick={() => void copyText(text).then(() => setCopied(true))} className={icon}>
            <CopySwap copied={copied} />
          </button>
        </WithTooltip>
      )}
      {text && <ReadAloudButton speechKey={speechKey} text={text} className={icon} hoverClassName={hover} />}
      {settled && hasMenu && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <WithTooltip label="Turn actions">
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="Turn actions" className={cn(icon, !menuOpen && hover, "data-[state=open]:bg-veil-strong data-[state=open]:text-foreground")}>
                <EllipsisVertical className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
          </WithTooltip>
          <DropdownMenuContent align="start" className="w-80 shadow-elevated">
            {fork && <>
              <TurnMenuItem icon={<GitFork />} label="Fork to new tab" hint="Same worktree · knows the chat up to here" onSelect={() => fork(endSeq!, "tab")} />
              <TurnMenuItem icon={<FolderGit2 />} label="Fork to new session" hint="New worktree with this turn's files" onSelect={() => fork(endSeq!, "session")} />
            </>}
            {forkOff && <TurnMenuItem icon={<GitFork />} label="Fork" hint={forkOff} disabled />}
            {(reset || resetOff) && <>
              {(fork || forkOff) && <DropdownMenuSeparator />}
              {reset
                ? <TurnMenuItem icon={<RotateCcw />} label="Reset chat to here…" hint="Removes later turns; can reset files too" onSelect={() => reset(endSeq!)} />
                : <TurnMenuItem icon={<RotateCcw />} label="Reset chat to here…" hint={resetOff} disabled />}
            </>}
            {branching && (text || snippet || onSecondOpinion || opinionOff) && <DropdownMenuSeparator />}
            {text && <TurnMenuItem icon={<FileText />} label="Copy answer as Markdown" onSelect={() => void copyText(text).then(() => setCopied(true))} />}
            <TurnMenuItem icon={<Link2 />} label="Copy link to turn" onSelect={() => void copyText(buildTurnLink(turn.key))} />
            {snippet && <TurnMenuItem icon={<Bookmark />} label="Save the prompt as a snippet…" onSelect={() => snippet(prompt!)} />}
            {onSecondOpinion && <TurnMenuItem icon={<ArrowLeftRight />} label={secondOpinionAgent ? `Second opinion from ${secondOpinionAgent}` : "Second opinion"}
              hint={`Opens ${secondOpinionAgent ? `a ${secondOpinionAgent}` : "another agent's"} tab with this turn's diff`} onSelect={() => onSecondOpinion(turn)} />}
            {opinionOff && <TurnMenuItem icon={<ArrowLeftRight />} label="Second opinion" hint={opinionOff} disabled />}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {showSecondOpinionButton && onSecondOpinion && (
        <button type="button" onClick={() => onSecondOpinion(turn)} title={secondOpinionAgent ? `Second opinion from ${secondOpinionAgent}` : undefined}
          className="-mx-0.5 flex items-center gap-1 rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
          <ArrowLeftRight className="size-3.5" />
          Second opinion
        </button>
      )}
    </div>
  );
}

/** A turn action; `disabled`, its hint says why it cannot be taken here. */
function TurnMenuItem({ icon, label, hint, onSelect, disabled = false }: { icon: ReactNode; label: string; hint?: string; onSelect?: () => void; disabled?: boolean }) {
  return (
    <DropdownMenuItem onSelect={onSelect} disabled={disabled} className={cn(hint && "items-start whitespace-normal")}>
      <span className={cn(hint && "mt-0.5")}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block">{label}</span>
        {hint && <span className="block text-support text-muted-foreground">{hint}</span>}
      </span>
    </DropdownMenuItem>
  );
}

const MAX_DERIVED_TURN_DURATION_MS = 24 * 60 * 60 * 1000;

/**
 * Effective turn duration in ms: prefers explicit `completed.durationMs`, and falls back
 * to `end - start` timestamps when valid (`>= 1000ms` and `< 24h`) for persisted turns.
 *
 * A turn that failed or stopped without a duration ends at the agent's last activity,
 * not at its end stamp: that stamp is when the end was noticed, which can be hours later
 * (a runtime restart after the machine slept). With no activity there is no duration.
 */
export function effectiveTurnDurationMs(turn: Turn): number | null {
  const explicit = turn.completed?.durationMs;
  if (explicit != null && Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }
  const startIso = turn.prompt?.messageTs ?? turn.prompt?.ts ?? turn.ts;
  const endedBadly = !!turn.completed && turn.completed.status !== "ok";
  const endIso = endedBadly
    ? lastActivityTs(turn.work)
    : turn.completed?.ts ||
      (!turn.live
        ? [...turn.work].reverse().find((w): w is Extract<WorkItem, { kind: "text" }> => w.kind === "text" && !!w.messageTs)?.messageTs
        : undefined);
  if (!startIso || !endIso) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const diff = endMs - startMs;
  if (diff < 1000 || diff >= MAX_DERIVED_TURN_DURATION_MS) return null;
  return diff;
}

/** A prompt-less turn with no assistant reply that only ran background/watcher tool or subagent calls. */
function isBackgroundActivityTurn(turn: Turn): boolean {
  if (turn.prompt) return false;
  if (turn.work.some((w) => w.kind === "text" && w.text.trim().length > 0)) return false;
  return (
    turn.toolCount > 0 ||
    turn.work.some((w) => w.kind === "tool" || w.kind === "tool_group" || w.kind === "subagent")
  );
}

/** What a finished turn did, in numbers, beside how long it took: "2 files edited, 5 commands". Null when there is nothing to count. */
export function turnCounts(turn: Turn): string | null {
  // Without a time the line already counts its tool calls.
  if (isBackgroundActivityTurn(turn) || (effectiveTurnDurationMs(turn) ?? 0) < 1000) return null;
  const calls = turn.work.flatMap((item) => (item.kind === "tool" ? [item.call] : item.kind === "tool_group" ? item.calls : []));
  const commands = calls.filter((call) => isShell(call)).length;
  const parts: string[] = [];
  if (turn.editedFiles > 0) parts.push(`${turn.editedFiles} ${turn.editedFiles === 1 ? "file" : "files"} edited`);
  if (commands > 0) parts.push(`${commands} ${commands === 1 ? "command" : "commands"}`);
  const reads = calls.filter((call) => call.toolType === "file_read" || call.toolType === "search").length;
  if (!parts.length && reads > 0) parts.push(`${reads} ${reads === 1 ? "lookup" : "lookups"}`);
  return parts.length ? parts.join(", ") : null;
}

function summarize(turn: Turn): string {
  const reasoningItems = turn.work.filter((w): w is Extract<WorkItem, { kind: "reasoning" }> => w.kind === "reasoning");
  const reasoningOnly = turn.toolCount === 0 && !turn.editedFiles && reasoningItems.length > 0 && !turn.work.some((w) => w.kind === "subagent");

  if (reasoningOnly) {
    const reasoningDurationMs = reasoningItems.reduce((total, item) => total + (item.durationMs ?? 0), 0);
    const totalMs = reasoningDurationMs >= 1000 ? reasoningDurationMs : effectiveTurnDurationMs(turn);
    if (totalMs != null && totalMs >= 1000) {
      return `Thought for ${formatDuration(totalMs)}`;
    }
    return "Thought";
  }

  // A call an agent's safety check held is why the turn waited on the reader (#775): said while its row is folded away.
  const held = turn.work.flatMap((w) => (w.kind === "tool" && w.call.result?.safetyCheck ? [w.call.result.safetyCheck] : []));
  const heldPart = held.length === 1 ? held[0] : held.length > 1 ? `${held.length} held by a safety check` : null;

  const durationMs = effectiveTurnDurationMs(turn);
  if (isBackgroundActivityTurn(turn)) {
    const parts = ["Background activity"];
    if (turn.toolCount > 0) parts.push(`${turn.toolCount} tool call${turn.toolCount === 1 ? "" : "s"}`);
    if (heldPart) parts.push(heldPart);
    if (turn.editedFiles > 0) parts.push(`${turn.editedFiles} file${turn.editedFiles === 1 ? "" : "s"} edited`);
    if (durationMs != null && durationMs >= 1000) {
      const status = turn.completed?.status;
      parts.push(
        status === "aborted"
          ? `Stopped after ${formatDuration(durationMs)}`
          : status && status !== "ok"
            ? `Failed after ${formatDuration(durationMs)}`
            : formatDuration(durationMs),
      );
    }
    return parts.join(" · ");
  }

  if (durationMs != null && durationMs >= 1000) {
    const status = turn.completed?.status;
    const primary =
      status === "aborted"
        ? `Stopped after ${formatDuration(durationMs)}`
        : status && status !== "ok"
          ? `Failed after ${formatDuration(durationMs)}`
          : `Worked for ${formatDuration(durationMs)}`;
    return heldPart ? `${primary} · ${heldPart}` : primary;
  }

  const parts: string[] = [];
  if (turn.toolCount) parts.push(`${turn.toolCount} tool call${turn.toolCount === 1 ? "" : "s"}`);
  if (heldPart) parts.push(heldPart);
  if (turn.editedFiles) parts.push(`${turn.editedFiles} file${turn.editedFiles === 1 ? "" : "s"} edited`);
  if (!parts.length && reasoningItems.length) parts.push("Thought");
  return parts.join(" · ") || "Worked";
}

export function previewFromPartialJson(partial: string): string {
  // Read the accumulated prefix without parsing it: the first string value of
  // a target-ish key is usually the whole story.
  for (const key of ["file_path", "command", "pattern", "query", "url", "path", "prompt", "description"]) {
    const i = partial.indexOf(`"${key}"`);
    if (i < 0) continue;
    const colon = partial.indexOf(":", i);
    const q = partial.indexOf('"', colon + 1);
    if (q < 0) continue;
    let end = q + 1;
    while (end < partial.length && !(partial[end] === '"' && partial[end - 1] !== "\\")) end++;
    return partial.slice(q + 1, end).replace(/\\n/g, " ").slice(0, 120);
  }
  return "";
}

const WorkRow = memo(function WorkRow({ item, cwd, sessionId, tabId, todoUpdateCount, progressUpdateCount, linkContext, onSendQueuedNow, onSendAgain, heldReplacedSeqs, agent, steeringState, webLinksOnly = false, compactReasoning = false, paused = false, showTime = false }: { item: WorkItem; cwd?: string; sessionId?: string; tabId?: string; todoUpdateCount?: number; progressUpdateCount?: number; linkContext?: { sessionId: string; cwd: string }; onSendQueuedNow?: (seq: number) => void; onSendAgain?: (seq: number) => void | Promise<boolean>; heldReplacedSeqs?: ReadonlySet<number>; agent?: { id: string; name: string }; steeringState?: SteeringNoteState; webLinksOnly?: boolean; compactReasoning?: boolean; paused?: boolean; showTime?: boolean }) {
  const section = useSearchSection(item.kind === "queued" ? `message:${item.seq}` : item.key);
  switch (item.kind) {
    case "text":
      return <div className={showTime ? "timed-message mb-5" : "mb-3.5"}><div {...section}><Markdown text={item.text} linkContext={linkContext} webLinksOnly={webLinksOnly} remoteImages={false} /></div>{!webLinksOnly && linkContext && <MentionedMedia text={item.text} linkContext={linkContext} />}{showTime && <BubbleTime ts={item.messageTs} side="start" />}</div>;
    case "reasoning":
      return <ReasoningRow name={item.key} text={item.text} durationMs={item.durationMs} linkContext={linkContext} compact={compactReasoning} />;
    case "tool":
      return <ToolCallRow call={item.call} cwd={cwd} sessionId={sessionId} tabId={tabId} todoUpdateCount={todoUpdateCount} progressUpdateCount={progressUpdateCount} linkContext={linkContext} paused={paused} />;
    case "tool_group":
      return <ToolGroupRow name={item.name} calls={item.calls} cwd={cwd} sessionId={sessionId} tabId={tabId} linkContext={linkContext} paused={paused} />;
    case "message":
      // Taken while the agent worked (#551): steering, said above the bubble (PRO-380, 03.12).
      if (botAuthored(item)) return <BotMessageCard message={item} className="my-3" />;
      return <ReaderMessage message={item} cwd={cwd} linkContext={linkContext} className="my-3" onSendAgain={onSendAgain} heldInQueue={item.seq !== undefined && heldReplacedSeqs?.has(item.seq)} steered={item.withdrawn ? undefined : steeringNote(agent, steeringState)} switchTo={{ agent: agent?.id ?? null }} />;
    case "queued":
      if (botAuthored(item)) return <BotMessageCard message={item} queued={!item.withdrawn} className="my-3" />;
      return (
        <QueuedCard
          label={item.withdrawn ? null : "Queued"}
          author={item.author}
          text={item.text}
          section={section}
          linkContext={linkContext}
          time={<MessageTime ts={item.messageTs} />}
          files={item.files?.length ? <MessageFiles files={item.files} sessionId={linkContext?.sessionId} sentAt={item.messageTs} cwd={cwd} open={!!linkContext} /> : null}
          onSendNow={onSendQueuedNow && !item.inputOccupied && !item.withdrawn ? () => onSendQueuedNow(item.seq) : undefined}
        >
          {item.inputOccupied && <InputOccupiedNote choice={item.inputChoice} />}
          {item.withdrawn && <WithdrawnNote text={item.text} unconfirmed={item.unconfirmed} seq={item.seq} heldInQueue={item.seq !== undefined && heldReplacedSeqs?.has(item.seq)} onSendAgain={onSendAgain} />}
        </QueuedCard>
      );
    case "status":
      // A hand-off's line in a bot's chat is drawn from what it is about (PRO-539); one a card already says is not drawn.
      if (item.handoff) return <HandoffNoteRow note={item.handoff} text={item.text} ts={item.ts} name={item.key} className="my-3" />;
      return (
        <div className="-mx-1.5 px-1.5 py-1 text-support text-faint">
          <LinkedText text={item.text} context={linkContext} />
          {item.initiatingPrompt?.trim() && <InitiatingPrompt name={item.key} text={item.initiatingPrompt} linkContext={linkContext} />}
        </div>
      );
    case "error":
      return <ErrorRow item={item} linkContext={linkContext} />;
    case "compaction":
      return <CompactionRow item={item} linkContext={linkContext} />;
    case "retry":
      return (
        <div className="my-1 flex min-w-0 items-center gap-2 -mx-1.5 px-1.5 py-1 text-body text-warning">
          <StatusPinwheel state="retrying" decorative />
          <span className="min-w-0 wrap-anywhere">Retrying ({item.attempt}/{item.maxRetries}){item.reason ? <>: <LinkedText text={item.reason} context={linkContext} /></> : null}</span>
        </div>
      );
    case "subagent":
      return (
        <div className="flex min-w-0 items-center gap-2 -mx-1.5 px-1.5 py-1 text-body text-muted-foreground">
          <StatusPinwheel state={item.done ? "done" : "subagent"} decorative />
          <span className="sr-only">{item.done ? "Subagent done" : "Subagent running"}</span>
          <span className={cn("min-w-0 truncate", !item.done && "text-shimmer")}><LinkedText text={item.label ?? "Subagent"} context={linkContext} /></span>
        </div>
      );
    case "shell":
      return <ShellBlock item={item} linkContext={linkContext} />;
    case "background_task_cancelled":
      return <CancelledBackgroundTaskRow item={item} cwd={cwd} linkContext={linkContext} />;
    case "media":
      return linkContext ? <div className="mb-3"><ChatMedia paths={item.paths} context={linkContext} /></div> : null;
    case "decision":
      return <AnsweredAskRow item={item} linkContext={linkContext} />;
  }
});

/** The prompt an automation or a handoff started the session with, folded under its status line. */
/** An error in the conversation. Its time in view, in the tab in front, is told to the tab's recovery incidents (#815). */
function ErrorRow({ item, linkContext }: { item: Extract<WorkItem, { kind: "error" }>; linkContext?: { sessionId: string; cwd: string } }) {
  const section = useSearchSection(item.key);
  const reporter = useRecoveryReporter();
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, !!reporter?.active);
  useExposure({ reporter, surface: "error_row", present: true, reason: classifyRecovery(item.text), eventSeq: item.seq, inView });
  return (
    <div ref={ref} className="my-1.5 flex items-start gap-2 rounded-control px-3.5 py-2.5 text-body text-destructive bg-pill-error-bg">
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1 select-text">
        <span {...section} className="whitespace-pre-wrap wrap-anywhere"><LinkedText text={item.text} context={linkContext} /></span>
        {item.detail && <AgentSaid text={item.detail} searchPart={`${item.key}:detail`} />}
      </div>
    </div>
  );
}

/**
 * A provider switch, drawn once where it happened. The handoff prompt that
 * started the new agent carries the earlier conversation for that agent; the
 * reader only needs to see that the conversation moved, so none of that text,
 * and no bubble or message actions, are shown.
 */
export function ProviderSwitchMarker({
  from,
  to,
  model,
  conversation,
  source,
  ts,
  section,
}: {
  from: string | null;
  /** The chat it was handed over from, for the Forked from link. */
  source?: { sessionId: string | null; tabId: string | null };
  /** Title of the conversation it continues, said when the agent did not change, as a fork is. */
  conversation?: string | null;
  to?: string | null;
  model?: string | null;
  ts?: string;
  section?: ReturnType<typeof useSearchSection>;
}) {
  const toModel = to && model ? modelLabel(to, model) : null;
  // A new agent is a switch; the same agent (a new session, another computer) reads as a fork of it.
  const switched = !!from && !!to && from !== to;
  const openParent = useParentChat(source ?? {});
  return (
    <div role="note" data-testid="provider-switch-marker" className="flex w-full items-center gap-3 self-stretch text-support text-muted-foreground">
      <div className="h-px flex-1 bg-hairline" aria-hidden />
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {switched && <AgentMark id={from!} className="size-3.5 shrink-0" decorative brand />}
        <span {...section} className="min-w-0 truncate">
          {switched ? (
            <>
              {`Switched from ${agentDisplayName(from!)} to `}
              <span className="font-medium text-foreground/90">{agentDisplayName(to!)}{toModel ? ` · ${toModel}` : ""}</span>
            </>
          ) : (
            <ForkedFromLine title={conversation?.trim() || (from ? agentDisplayName(from) : "an earlier chat")} onOpen={openParent} />
          )}
        </span>
        {switched && <AgentMark id={to!} className="size-3.5 shrink-0" decorative brand />}
        <BubbleTime ts={ts} inline />
      </span>
      <div className="h-px flex-1 bg-hairline" aria-hidden />
    </div>
  );
}

function InitiatingPrompt({ name, text, linkContext }: { name: string; text: string; linkContext?: { sessionId: string; cwd: string } }) {
  const [open, setOpen] = useDisclosure(name);
  return (
    <details className="mt-1" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">Initiating prompt</summary>
      <div className="mt-2 whitespace-pre-wrap break-words select-text"><LinkedText text={text} context={linkContext} /></div>
    </details>
  );
}

/**
 * A message the agent has not taken yet: queued behind the running turn in a
 * local session, or on its way to a cloud workspace (#1291). One card for
 * both; what is under it (`children`) says why it waits.
 */
export function QueuedCard({
  label,
  author,
  text,
  section,
  linkContext,
  time,
  files,
  onSendNow,
  onCancel,
  children,
  ...data
}: {
  /** "Queued", or what else it is ("Steer"); null for none (a message withdrawn). */
  label: string | null;
  author?: { userId: string; displayName: string } | null;
  text: string;
  section?: ReturnType<typeof useSearchSection>;
  linkContext?: { sessionId: string; cwd: string };
  time?: ReactNode;
  files?: ReactNode;
  /** Interrupt the agent's turn so this goes now; absent where it cannot. */
  onSendNow?: () => void;
  /** Cancel/remove this queued message before the agent starts it. */
  onCancel?: () => void;
  children?: ReactNode;
  [key: `data-${string}`]: string | undefined;
}) {
  return (
    <div className="tx-quiet my-3 rounded-panel px-3.5 py-2.5 text-support text-muted-foreground" data-testid="queued-message" {...data}>
      <div className="flex flex-wrap items-center gap-2">
        <Clock className="size-3.5 shrink-0" />
        {label && <span className="text-body font-medium text-foreground/85">{label}</span>}
        {author && <span className="min-w-0 wrap-anywhere" data-user-id={author.userId}>{author.displayName}:</span>}
        {(onSendNow || onCancel) && (
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {onSendNow && (
              <WithTooltip label="Stop the agent and send this now">
                <Button size="xs" variant="outline" className="shrink-0" onClick={onSendNow}>
                  <Send /> Send now
                </Button>
              </WithTooltip>
            )}
            {onCancel && (
              <Button size="xs" variant="ghost" className="shrink-0 text-muted-foreground hover:text-foreground" aria-label="Cancel queued message" data-testid="queued-cancel" onClick={onCancel}>
                <X /> Cancel
              </Button>
            )}
          </div>
        )}
      </div>
      {files ? <div className="mt-1.5">{files}</div> : null}
      {(() => {
        const swarmUserPrompt = parseSwarmUserPrompt(text);
        if (swarmUserPrompt) {
          return (
            <div data-chat-scrollbox="prompt" className="mt-1 min-w-0 whitespace-pre-wrap wrap-anywhere select-text scrollbar-visible">
              <span className="mr-1.5 font-medium text-foreground">swarm</span>
              <span {...section}><LinkedText text={swarmUserPrompt.goal} context={linkContext} /></span>
              {time}
            </div>
          );
        }
        const swarmParsed = parseSwarmChatMessage(text);
        if (swarmParsed) {
          return (
            <div className="mt-1.5">
              <SwarmMessageCard parsed={swarmParsed} linkContext={linkContext} time={time} />
            </div>
          );
        }
        return (
          <div data-chat-scrollbox="prompt" className="mt-1 min-w-0 whitespace-pre-wrap wrap-anywhere select-text scrollbar-visible">
            <span {...section}><LinkedText text={text} context={linkContext} /></span>{time}
          </div>
        );
      })()}
      {children}
    </div>
  );
}

/**
 * Why a message has not been typed yet (#722): the agent's input box holds something else, and typing would send
 * the two as one prompt. It goes in once the box is empty. With `choice`, the box is not there at all: the agent
 * drew a question of its own in its place (PRO-462), and typing would answer that instead.
 */
function InputOccupiedNote({ choice }: { choice?: boolean }) {
  return (
    <p className="mt-2 flex items-start gap-1.5 text-body text-warning" data-testid="input-occupied">
      <Keyboard className="mt-0.5 size-3.5 shrink-0" />
      <span>{choice
        ? "Waiting: the agent is asking a question in its terminal. Answer it there, and this message goes in after."
        : "Waiting: the agent's input box already has text in it. Send or clear that text in the terminal, and this message goes in after it."}</span>
    </p>
  );
}

/** A message stopped before the agent took it (#722, #746): not sent, and offered again. */
const NONE_SENT: ReadonlySet<number> = new Set();
/** What `SendAgainButton` asks before it offers itself: the tab, for its draft, and the messages that went again since. */
export const SentAgainContext = createContext<{ tabId?: string; sentAgain: ReadonlySet<number> }>({ sentAgain: NONE_SENT });

/**
 * The messages the agent never took whose same words went to it later, typed again or sent from the message box:
 * offered here as well, they would go twice.
 */
export function sentAgainSince(turns: readonly Turn[]): ReadonlySet<number> {
  let undelivered: { seq: number; text: string }[] | null = null;
  for (const turn of turns) {
    if (turn.prompt && (turn.prompt.withdrawn || turn.prompt.replaced) && turn.prompt.seq !== undefined && turn.prompt.text.trim()) {
      (undelivered ??= []).push({ seq: turn.prompt.seq, text: turn.prompt.text });
    }
    for (const item of turn.work) {
      if ((item.kind === "queued" || item.kind === "message") && (item.withdrawn || item.replaced) && item.seq !== undefined && item.text.trim()) {
        (undelivered ??= []).push({ seq: item.seq, text: item.text });
      }
    }
  }
  if (!undelivered) return NONE_SENT;
  const delivered = new Map<string, number>();
  const noteDelivered = (message: { seq?: number; text: string; withdrawn?: boolean; replaced?: boolean }) => {
    if (message.seq === undefined || message.withdrawn || message.replaced || !message.text.trim()) return;
    delivered.set(message.text, Math.max(message.seq, delivered.get(message.text) ?? 0));
  };
  for (const turn of turns) {
    if (turn.prompt) noteDelivered(turn.prompt);
    for (const item of turn.work) if (item.kind === "queued" || item.kind === "message") noteDelivered(item);
  }
  const again = undelivered.filter(({ seq, text }) => (delivered.get(text) ?? 0) > seq);
  return again.length ? new Set(again.map(({ seq }) => seq)) : NONE_SENT;
}

/**
 * Off from the press on, and on again only when the message was not sent: a second press would send it twice.
 * Absent while the message box has the message, and once it went again: one place sends it.
 */
function SendAgainButton({ seq, text, onSendAgain }: { seq: number; text: string; onSendAgain: (seq: number) => void | Promise<boolean> }) {
  const { tabId, sentAgain } = useContext(SentAgainContext);
  const draft = useDraft(tabId ?? "");
  const [pressed, setPressed] = useState(false);
  const press = () => {
    setPressed(true);
    void Promise.resolve(onSendAgain(seq)).then((sent) => { if (sent === false) setPressed(false); }, () => setPressed(false));
  };
  if (sentAgain.has(seq) || draftHolds(draft, text)) return null;
  return (
    <Button size="xs" variant="outline" className="shrink-0" busy={pressed} disabled={pressed} onClick={press}>
      <Send /> Send again
    </Button>
  );
}

function WithdrawnNote({ seq, text, unconfirmed, heldInQueue = false, onSendAgain }: { seq?: number; text: string; unconfirmed?: boolean; heldInQueue?: boolean; onSendAgain?: (seq: number) => void | Promise<boolean> }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-body text-warning" data-testid="prompt-withdrawn">
      <CircleAlert className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        {heldInQueue
          ? "Not sent yet: moved to Queued messages below."
          : unconfirmed
            ? "Delivery was not confirmed. Check the conversation before sending again."
            : "Not sent: the agent was stopped before it took this message."}
      </span>
      {onSendAgain && seq !== undefined && !unconfirmed && !heldInQueue && (
        <SendAgainButton seq={seq} text={text} onSendAgain={onSendAgain} />
      )}
    </div>
  );
}

function MentionedMedia({ text, linkContext }: { text: string; linkContext: ChatLinkContext }) {
  const paths = useMemo(() => mediaMentions(text, linkContext.cwd), [text, linkContext.cwd]);
  return <ChatMedia paths={paths} context={linkContext} />;
}

/** The reader's own words: a turn's prompt, or a message the agent took while the turn ran. */
/**
 * A message the reader has just sent, before the runtime has it (#727): it is
 * in the chat at once with the live Working status and elapsed timer, and is
 * seamlessly replaced by the turn the runtime records.
 */
export function SendingMessage({
  message,
  cwd,
  failed = false,
  onCancel,
}: {
  message: {
    text: string;
    images: { url: string; name?: string }[];
    files?: { name: string; size?: number }[];
    startedAt?: number;
    pressedAt?: number;
  };
  cwd?: string;
  failed?: boolean;
  onCancel?: () => void;
}) {
  const [mountedAt] = useState(() => Date.now());
  const since = message.startedAt ?? message.pressedAt ?? mountedAt;
  return (
    <div className="transcript-turn flow-root" data-testid="sending-message" aria-busy={!failed}>
      <ReaderMessage message={message} cwd={cwd} className="mb-5" />
      {!failed && (
        <div className="mb-3.5 flex flex-wrap items-center gap-2">
          <div role="status" className="inline-flex items-center gap-1.5 text-body font-normal text-muted-foreground" data-testid="working-line">
            <span className="text-shimmer">Working</span>
            <CompactElapsed since={since} immediate />
          </div>
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              data-testid="sending-cancel"
              className="rounded-sm px-2 py-0.5 text-body font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            >
              Cancel
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** A table's row of dashes: cells of `-` (with `:` for alignment) between pipes, at least one pipe. */
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * A message split into its GitHub-style tables and the text around them: a table is a row with a pipe, the row of
 * dashes under it, and the rows with pipes after that.
 */
export function splitMarkdownTables(text: string): { table: boolean; text: string }[] {
  const lines = text.split("\n");
  const parts: { table: boolean; text: string }[] = [];
  const push = (table: boolean, line: string) => {
    const last = parts.at(-1);
    if (last && last.table === table) last.text += `\n${line}`;
    else parts.push({ table, text: line });
  };
  for (let i = 0; i < lines.length; i++) {
    const rule = lines[i + 1];
    if (lines[i].includes("|") && rule !== undefined && rule.includes("|") && TABLE_RULE.test(rule)) {
      // A new block even right after another table, so two tables stay two.
      parts.push({ table: true, text: `${lines[i]}\n${rule}` });
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) parts.at(-1)!.text += `\n${lines[i++]}`;
      i--;
    } else push(false, lines[i]);
  }
  return parts;
}

export function hasMarkdownTable(text: string): boolean {
  return splitMarkdownTables(text).some((part) => part.table);
}

/**
 * A reader's message. One the switch of agent waited for carries the history before it: drawn as the
 * switch line, then the reader's own words as their bubble, never the history itself.
 */
function ReaderMessage(props: Parameters<typeof ReaderMessageBody>[0]) {
  const waited = useMemo(() => parseContinuationPrompt(props.message.text)?.message ?? null, [props.message.text]);
  if (!waited) return <ReaderMessageBody {...props} />;
  return (
    <>
      {!props.suppressSwitchMarker && (
        <ReaderMessageBody
          {...props}
          message={{ ...props.message, seq: undefined, images: undefined, files: undefined }}
          onSendAgain={undefined}
          onEditPrompt={undefined}
          onEditMessage={undefined}
          onSaveSnippet={undefined}
          onUndo={undefined}
          onUndoHoverChange={undefined}
        />
      )}
      <ReaderMessageBody {...props} message={{ ...props.message, text: waited === ATTACHMENT_ONLY_MESSAGE ? "" : waited }} switchTo={undefined} />
    </>
  );
}

function ReaderMessageBody({
  message,
  cwd,
  linkContext,
  className,
  onSendAgain,
  heldInQueue = false,
  steered,
  turnKey,
  speechKey,
  onEditPrompt,
  onEditMessage,
  onSaveSnippet,
  onUndo,
  onUndoHoverChange,
  switchTo,
  suppressSwitchMarker = false,
}: {
  /** The agent (and model) a handoff prompt switched to: drawn as a switch marker, not a bubble. */
  switchTo?: { agent?: string | null; model?: string | null };
  /** Suppress rendering the ProviderSwitchMarker for a duplicate consecutive Retry turn (A6). */
  suppressSwitchMarker?: boolean;
  /** Said above a message the agent took mid-turn; the bubble is edged in blue and keeps its time inside. */
  steered?: string;
  message: { seq?: number; messageTs?: string; author?: { userId: string; displayName: string }; text: string; images?: { url: string; name?: string }[]; files?: readonly EditablePromptFile[] } & Delivery;
  cwd?: string;
  linkContext?: { sessionId: string; cwd: string };
  className: string;
  onSendAgain?: (seq: number) => void | Promise<boolean>;
  heldInQueue?: boolean;
  turnKey?: string;
  speechKey?: string;
  onEditPrompt?: (text: string, files?: readonly EditablePromptFile[]) => void;
  onEditMessage?: (nextText: string) => Promise<boolean | void> | boolean | void;
  onSaveSnippet?: (text: string) => void;
  onUndo?: () => void;
  onUndoHoverChange?: (hovering: boolean) => void;
}) {
  const layout = usePrefs().transcriptLayout;
  const section = useSearchSection(`message:${message.seq}`);
  const swarmUserPrompt = useMemo(() => parseSwarmUserPrompt(message.text), [message.text]);
  // A provider switch sends the whole earlier conversation as context: show where it came from, not all of it.
  const handoff = useMemo(() => (swarmUserPrompt ? null : parseContinuationPrompt(message.text)), [message.text, swarmUserPrompt]);
  const swarmMessage = useMemo(
    () => (swarmUserPrompt || handoff ? null : parseSwarmChatMessage(message.text)),
    [message.text, swarmUserPrompt, handoff],
  );
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const hasAttachments = Boolean(message.images?.length || message.files?.length);

  useEffect(() => {
    if (!editing) return;
    const raf = requestAnimationFrame(() => {
      const el = editTextareaRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(raf);
  }, [editing]);

  const startEditing = () => {
    setEditText(message.text);
    setEditError(null);
    setEditing(true);
  };

  const cancelEditing = () => {
    if (savingEdit) return;
    setEditing(false);
    setEditError(null);
  };

  const submitEditing = async () => {
    if (savingEdit || !onEditMessage) return;
    if (!editText.trim() && !hasAttachments) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      const result = await onEditMessage(editText);
      if (result !== false) {
        setEditing(false);
      }
    } catch (error) {
      setEditError(errorMessage(error));
    } finally {
      setSavingEdit(false);
    }
  };

  const mediaNode = message.images?.length ? (
    <div className="mb-2 flex flex-wrap gap-2">
      {message.images.map((im, i) =>
        // A cloud tab's image is a file on its workspace, not here: its name, not a broken thumbnail.
        cwd || isLoadableUrl(im.url) ? (
          <button
            key={i}
            type="button"
            aria-label={`View ${im.name || "image"}`}
            onClick={() => {
              const all = viewable(message.images ?? [], cwd);
              openImageViewer(all, all.findIndex((v) => v.src === toAssetUrl(im.url)));
            }}
            className="cursor-zoom-in rounded-md outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            <PrivacyImage src={toAssetUrl(im.url)} alt="" className="size-20 rounded-md object-cover hairline" />
          </button>
        ) : (
          <span key={i} className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-veil-raised px-2 py-1 text-support text-muted-foreground" data-testid="prompt-image-name">
            <ImageIcon className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{im.name || "Image"}</span>
          </span>
        ),
      )}
    </div>
  ) : null;

  const hasBodyText = message.text.trim().length > 0;
  const regularFiles = useMemo(
    () => (message.files ?? []).filter((f) => !isPastedTextFileName(f.name)),
    [message.files],
  );
  const pastedFiles = useMemo(
    () => (message.files ?? []).filter((f) => isPastedTextFileName(f.name)),
    [message.files],
  );
  const openLocalFiles = !!linkContext && message.seq != null;
  const filesNode = regularFiles.length ? (
    <MessageFiles files={regularFiles} sessionId={linkContext?.sessionId} sentAt={message.messageTs} cwd={cwd} open={openLocalFiles} hasText={hasBodyText || pastedFiles.length > 0} />
  ) : null;
  const pastedFilesNode = pastedFiles.length ? (
    <PastedMessageBlocks files={pastedFiles} open={openLocalFiles} hasTextAbove={hasBodyText} />
  ) : null;

  const authorNode = message.author ? (
    <div className="mb-1 text-support text-muted-foreground" data-user-id={message.author.userId}>{message.author.displayName}</div>
  ) : null;

  const deliveryNotes = (
    <>
      {message.sent !== undefined && (
        <details className="mt-2 text-support text-muted-foreground" data-testid="prompt-changed">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
            <Pencil className="size-3.5 shrink-0" />
            Changed on the way: this is what the agent received. Show what was sent
          </summary>
          <div className="mt-1.5 border-l border-hairline pl-2 whitespace-pre-wrap wrap-anywhere select-text"><LinkedText text={message.sent} context={linkContext} /></div>
        </details>
      )}
      {message.inputOccupied && <InputOccupiedNote choice={message.inputChoice} />}
      {message.withdrawn && <WithdrawnNote text={message.text} unconfirmed={message.unconfirmed} seq={message.seq} heldInQueue={heldInQueue} onSendAgain={onSendAgain} />}
      {message.replaced && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-body text-warning" data-testid="prompt-replaced">
          <CircleAlert className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">Not answered: the agent dropped this turn before replying, and took a later prompt in its place.</span>
          {onSendAgain && message.seq !== undefined && (
            <SendAgainButton seq={message.seq} text={message.text} onSendAgain={onSendAgain} />
          )}
        </div>
      )}
    </>
  );

  return (
    <div className={cn(className, "group/msg relative flex flex-col", layout === "chat" ? "items-end" : "items-stretch")} data-testid="reader-message">
      {steered && (
        <p className="mb-1 flex items-center justify-end gap-1.5 text-body text-info" data-testid="steered-note">
          <Navigation aria-hidden className="size-3 shrink-0" />
          {steered}
        </p>
      )}
      {editing ? (
        <div
          data-testid="inline-edit-bubble"
          className={cn(
            "min-w-0 rounded-composer border border-ring bg-composer px-4 pt-3 pb-2.5 text-(length:--type-prose) leading-relaxed ring-2 ring-ring/30",
            layout === "chat" ? "w-full max-w-[min(85%,560px)]" : "w-full",
          )}
        >
          {mediaNode}
          {filesNode}
          <textarea
            ref={editTextareaRef}
            aria-label="Edit message"
            data-testid="inline-edit-textarea"
            value={editText}
            disabled={savingEdit}
            rows={Math.max(2, Math.min(10, editText.split("\n").length))}
            placeholder={hasAttachments ? "Add a message for these attachments…" : "Edit your message…"}
            onChange={(event) => {
              setEditText(event.target.value);
              if (editError) setEditError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelEditing();
                return;
              }
              if (event.key === "Enter" && (!event.shiftKey || event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                void submitEditing();
              }
            }}
            className="w-full resize-none bg-transparent text-body leading-relaxed text-foreground placeholder:text-faint outline-none disabled:opacity-60"
          />
          {editError && (
            <p role="alert" data-testid="inline-edit-error" className="mt-1.5 text-body text-destructive">
              {editError}
            </p>
          )}
          <div className="mt-2 flex items-center justify-end gap-2">
            <Button size="xs" variant="ghost" disabled={savingEdit} onClick={cancelEditing}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant="accent"
              data-testid="inline-edit-save"
              disabled={savingEdit || (!editText.trim() && !hasAttachments)}
              onClick={() => void submitEditing()}
            >
              {savingEdit ? "Sending…" : "Send"}
            </Button>
          </div>
        </div>
      ) : swarmUserPrompt ? (
        <SwarmLaunchBubble
          goal={swarmUserPrompt.goal}
          linkContext={linkContext}
          layout={layout}
          media={mediaNode}
          files={filesNode}
          author={authorNode}
          footerNotes={<>{deliveryNotes}<BubbleTime ts={message.messageTs} /></>}
          section={message.seq == null ? undefined : section}
          dimmed={Boolean(message.replaced || message.withdrawn)}
          steered={Boolean(steered)}
        />
      ) : handoff ? (
        suppressSwitchMarker ? null : (
          <ProviderSwitchMarker
            from={handoff.originalProvider}
            conversation={handoff.conversation}
            source={{ sessionId: handoff.sessionId, tabId: handoff.tabId }}
            to={switchTo?.agent}
            model={switchTo?.model}
            ts={message.messageTs}
            section={message.seq == null ? undefined : section}
          />
        )
      ) : swarmMessage ? (
        <div
          className={cn(
            "min-w-0",
            // A wake is a one-line marker: let it hug its content so it sits flush with the bubbles.
            layout === "chat"
              ? cn("max-w-[min(92%,640px)]", swarmMessage.kind !== "wake" && "w-full")
              : "w-full",
          )}
        >
          <SwarmMessageCard
            parsed={swarmMessage}
            linkContext={linkContext}
            media={mediaNode}
            files={filesNode}
            author={authorNode}
            footerNotes={deliveryNotes}
            time={<BubbleTime ts={message.messageTs} inline />}
            dimmed={Boolean(message.replaced || message.withdrawn)}
            steered={Boolean(steered)}
          />
        </div>
      ) : (
        <div
          className={cn(
            "min-w-0 select-text whitespace-pre-wrap wrap-anywhere flex flex-col prompt-bubble rounded-composer rounded-br-sm border-[0.5px] bg-(--control) px-4 py-2.5 text-(length:--type-prose) leading-relaxed",
            layout === "chat" ? "max-w-[min(85%,560px)]" : "w-full",
            steered ? "border-info/40" : "border-transparent",
          )}
        >
          <div data-chat-scrollbox="prompt" className="min-h-0 -mr-3 pr-3 scrollbar-visible">
            {mediaNode}
            {filesNode}
            {authorNode}
            {hasBodyText && (
              <div {...(message.seq == null ? {} : section)} className={cn((message.replaced || message.withdrawn) && "text-muted-foreground")}>
                {/* A pasted table reads as a table; every other line stays the plain text that was typed. Web links only, no
                    remote images: it is someone's paste, not the agent's reply. */}
                {hasMarkdownTable(message.text)
                  ? splitMarkdownTables(message.text).map((part, i) =>
                      part.table
                        ? <div key={i} className="my-2 whitespace-normal"><Markdown text={part.text} streaming={false} linkContext={linkContext} webLinksOnly remoteImages={false} /></div>
                        : <LinkedText key={i} text={part.text.replace(/^\n+|\n+$/g, "")} context={linkContext} mentions />)
                  : <LinkedText text={message.text} context={linkContext} mentions />}
              </div>
            )}
            {pastedFilesNode}
          </div>
          {deliveryNotes}
          <BubbleTime ts={message.messageTs} />
        </div>
      )}
      {!editing && !handoff && (turnKey || speechKey || onEditMessage || onEditPrompt || onSaveSnippet || onUndo) && (() => {
        const promptText = swarmUserPrompt ? swarmPromptCopyText(message.text) : message.text;
        const pastedFiles = (message.files ?? []).filter((f) => isPastedTextFileName(f.name) && Boolean(f.path));
        const copyPromptWithPasted = pastedFiles.length > 0
          ? async () => {
              const parts: string[] = [];
              if (promptText.trim()) parts.push(promptText);
              for (const file of pastedFiles) {
                try {
                  const read = await fs.readText(file.path!);
                  if (read && !read.binary && read.content) parts.push(read.content);
                } catch {
                  // Skip unreadable pasted-text files gracefully.
                }
              }
              await copyText(parts.length ? parts.join("\n\n") : promptText);
            }
          : undefined;
        return (
          <PromptHoverActions
            text={promptText}
            files={message.files}
            onCopy={copyPromptWithPasted}
            hasAttachments={hasAttachments}
            turnKey={turnKey}
            speechKey={speechKey}
            onEditPrompt={onEditMessage ? startEditing : onEditPrompt}
            editLabel={onEditMessage ? "Edit message" : "Edit & resend"}
            onUndo={onUndo}
            onUndoHoverChange={onUndoHoverChange}
            onSaveSnippet={onSaveSnippet}
            align={layout === "chat" ? "end" : "start"}
          />
        );
      })()}
    </div>
  );
}

/**
 * Which of the agent's messages say when they were written. Of several within one minute the last says it for all, and
 * the footer says it for the answer of a turn that ended well.
 */
function repliesWithTime(turn: Turn, shown: (item: Extract<WorkItem, { kind: "text" }>) => boolean): ReadonlySet<string> {
  const timed = new Set<string>();
  const footerSaysIt = turn.completed ? turn.completed.status === "ok" : !turn.live;
  let nextMinute: string | null = null;
  let last = true;
  for (let i = turn.work.length - 1; i >= 0; i--) {
    const item = turn.work[i];
    // The reader's own message has a time of its own, so the minute is said again before it.
    if (item.kind === "message") nextMinute = null;
    if (item.kind !== "text" || !shown(item)) continue;
    const minute = messageTime(item.messageTs)?.iso.slice(0, 16) ?? null;
    if (minute && minute !== nextMinute && !(last && footerSaysIt)) timed.add(item.key);
    nextMinute = minute;
    last = false;
  }
  return timed;
}

/** A message's time, always there: under the reader's words at the right, under the agent's at the left. The time today, with the day before that. */
function BubbleTime({ ts, inline = false, side = "end" }: { ts?: string; inline?: boolean; side?: "start" | "end" }) {
  useToday();
  const time = messageTime(ts);
  if (!time) return null;
  const el = (
    <time dateTime={time.iso} title={time.full} aria-label={`Message time: ${time.full}`} className="text-support leading-4 tabular-nums text-faint" data-testid="message-time">
      {shownTime(time)}
    </time>
  );
  if (inline) return el;
  return (
    <div className={cn("mt-1 flex whitespace-normal", side === "end" && "justify-end")}>
      {el}
    </div>
  );
}

export interface SteeringNoteState {
  /** The turn is still actively running and no assistant text has followed this steered message yet. */
  awaitingReply?: boolean;
  /** A tool call or subagent is currently running and must finish before the agent can read this message. */
  runningTool?: boolean;
}

/** What a message the agent took mid-turn says above it. */
export function steeringNote(agent?: { id: string; name: string }, state?: SteeringNoteState): string {
  if (state?.awaitingReply) {
    if (state.runningTool) {
      return agent
        ? `Sent mid-turn · ${agent.name} reads it after the current tool finishes`
        : "Sent mid-turn · waiting for the current tool to finish";
    }
    if (agent?.id === "codex") return `Sent mid-turn · ${agent.name} reads it at its next tool call`;
    return agent ? `Sent mid-turn · ${agent.name} reads it at its next step` : "Sent mid-turn";
  }
  if (agent?.id === "codex") return `Sent mid-turn · ${agent.name} reads it at its next tool call`;
  return agent ? `Sent mid-turn · ${agent.name} read it while it worked` : "Sent mid-turn";
}

/**
 * The line a compaction leaves in the chat. What the agent kept of the
 * conversation is its own memory, not anybody's message (#524): it folds
 * under the line, as Claude Code keeps it behind ctrl+o.
 */
function CompactionRow({ item, linkContext }: { item: Extract<WorkItem, { kind: "compaction" }>; linkContext?: { sessionId: string; cwd: string } }) {
  const [open, setOpen] = useDisclosure(item.key);
  // The existing Chat indicator owns animation; do not add a second spinner.
  const status = compactionStatus(item);
  if (status === null) return null;
  const count = (value: number) => value < 1000 ? String(value) : `${Math.round(value / 1000)}K`;
  const tokens = item.preTokens != null && item.postTokens != null
    ? ` · ${count(item.preTokens)} → ${count(item.postTokens)} tokens`
    : item.preTokens != null ? ` · from ${count(item.preTokens)} tokens` : item.postTokens != null ? ` · ${count(item.postTokens)} tokens` : "";
  const label = <>{status === "Context compacted" ? "Chat compacted" : status}{tokens}</>;
  // A divider across the column: what came before it is the agent's summary now, not its memory of each message.
  return (
    <div className="my-3.5">
      <div className="flex min-w-0 items-center gap-3 text-support text-faint" data-testid="compaction-row">
        <span aria-hidden className="h-px flex-1 bg-border-subtle" />
        {item.summary ? (
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex max-w-full min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 rounded-control px-2 py-0.5 transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
            <Shrink className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{label}</span>
            <span className="shrink-0">· {open ? "Hide summary" : "Show summary"}</span>
          </button>
        ) : (
          <span className="flex max-w-full min-w-0 items-center gap-1.5">
            <Shrink className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{label}</span>
          </span>
        )}
        <span aria-hidden className="h-px flex-1 bg-border-subtle" />
      </div>
      {open && item.summary && (
        <div data-testid="compaction-summary" className="mt-2 mb-2 max-h-72 overflow-auto scrollbar-thin border-l border-border-subtle pl-3.5 text-support leading-relaxed whitespace-pre-wrap wrap-anywhere text-faint select-text">
          <LinkedText text={item.summary} context={linkContext} />
        </div>
      )}
    </div>
  );
}

type TimelineSegment =
  | { kind: "activity_group"; key: string; items: WorkItem[] }
  | { kind: "item"; item: WorkItem };

function isActivityStep(item: WorkItem): boolean {
  return item.kind === "tool" || item.kind === "tool_group" || item.kind === "subagent";
}

function isRunningWorkItem(item: WorkItem): boolean {
  return (
    (item.kind === "tool" && !item.call.result && !item.call.abandoned) ||
    (item.kind === "tool_group" && item.calls.some((c) => !c.result && !c.abandoned)) ||
    (item.kind === "subagent" && !item.done)
  );
}

/**
 * Keep completed steps in chronological order ahead of any still-running steps
 * within an activity group so a long-running or unresolved step never stays
 * stuck above steps that have already finished.
 */
export function orderActivityGroupItems(items: WorkItem[]): WorkItem[] {
  if (items.length <= 1) return items;
  const completed: WorkItem[] = [];
  const running: WorkItem[] = [];
  for (const item of items) {
    if (isRunningWorkItem(item)) running.push(item);
    else completed.push(item);
  }
  if (running.length === 0 || completed.length === 0) return items;
  return [...completed, ...running];
}

/** Order completed steps ahead of still-running steps within each contiguous activity run without crossing prose. */
function orderContiguousActivityRuns(items: WorkItem[]): WorkItem[] {
  if (items.length <= 1) return items;
  const out: WorkItem[] = [];
  let i = 0;
  while (i < items.length) {
    if (!isActivityStep(items[i])) {
      out.push(items[i]);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < items.length && isActivityStep(items[j])) j++;
    out.push(...orderActivityGroupItems(items.slice(i, j)));
    i = j;
  }
  return out;
}

/**
 * Partition folded timeline steps into collapsible activity groups (consecutive tool/subagent
 * runs, bridging intermediate thoughts between tools) while keeping leading/trailing thoughts
 * and prose at the top level of the expanded turn timeline.
 */
export function segmentTimelineWork(items: WorkItem[]): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (!isActivityStep(item)) {
      segments.push({ kind: "item", item });
      i++;
      continue;
    }
    const group: WorkItem[] = [item];
    let j = i + 1;
    while (j < items.length) {
      const next = items[j];
      if (isActivityStep(next)) {
        group.push(next);
        j++;
        continue;
      }
      if (next.kind === "reasoning") {
        let lookahead = j + 1;
        while (lookahead < items.length && items[lookahead].kind === "reasoning") lookahead++;
        if (lookahead < items.length && isActivityStep(items[lookahead])) {
          while (j < lookahead) {
            group.push(items[j]);
            j++;
          }
          continue;
        }
      }
      break;
    }
    segments.push({ kind: "activity_group", key: group[0].key, items: group });
    i = j;
  }
  return segments;
}

const EDIT_TOOL_NAMES = new Set(["Edit", "Write", "MultiEdit", "apply_patch", "NotebookEdit", "fileChange", "edit"]);
const EXPLORE_TOOL_NAMES = new Set([
  "Read",
  "read",
  "read_file",
  "view_file",
  "Glob",
  "Grep",
  "search",
  "LS",
  "WebSearch",
  "web_search",
  "webSearch",
  "WebFetch",
  "fetch",
  "ToolSearch",
  "tool_search",
  "mcp__terminalx__workspace_diff",
  "mcp__terminalx__terminal_output",
  "mcp__terminalx__diff_comments",
]);
const SUBAGENT_TOOL_NAMES = new Set(["Task", "Agent", "spawn_agent"]);

function collectEditPaths(call: ToolCall, targetSet: Set<string>) {
  if (call.edits?.length) {
    for (const edit of call.edits) {
      if (edit.path) targetSet.add(edit.path);
    }
    return;
  }
  const input = call.input && typeof call.input === "object" ? (call.input as Record<string, unknown>) : null;
  if (Array.isArray(input?.paths)) {
    for (const p of input.paths) {
      if (typeof p === "string" && p.trim()) targetSet.add(p.trim());
    }
  }
  const path =
    typeof input?.file_path === "string"
      ? input.file_path
      : typeof input?.path === "string"
        ? input.path
        : typeof input?.notebook_path === "string"
          ? input.notebook_path
          : "";
  if (path.trim()) targetSet.add(path.trim());
}

/**
 * Produce a calm human summary for a nested activity group
 * (e.g. "Explored, edited file", "Explored", "Edited 2 files", "Ran commands", "Coordinated swarm").
 */
export function summarizeActivityGroup(items: WorkItem[], streamingTool?: StreamBlock): string {
  let exploreCount = 0;
  let editCount = 0;
  let commandCount = 0;
  let swarmActionCount = 0;
  let readBoardCount = 0;
  let subagentCount = 0;
  let otherCount = 0;
  const editedPaths = new Set<string>();

  const classifyTool = (call: ToolCall) => {
    const swarmTool = swarmMcpToolName(call.name);
    if (swarmTool) {
      if (swarmTool === "read_board") readBoardCount++;
      else swarmActionCount++;
      return;
    }
    if (call.toolType === "file_edit" || call.toolType === "file_write" || EDIT_TOOL_NAMES.has(call.name)) {
      editCount++;
      collectEditPaths(call, editedPaths);
      return;
    }
    if (isShell(call) || call.name === "BashOutput") {
      commandCount++;
      return;
    }
    if (
      call.toolType === "file_read" ||
      call.toolType === "search" ||
      call.toolType === "web" ||
      EXPLORE_TOOL_NAMES.has(call.name)
    ) {
      exploreCount++;
      return;
    }
    if (call.toolType === "subagent_spawn" || SUBAGENT_TOOL_NAMES.has(call.name)) {
      subagentCount++;
      return;
    }
    otherCount++;
  };

  for (const item of items) {
    if (item.kind === "tool") classifyTool(item.call);
    else if (item.kind === "tool_group") {
      for (const call of item.calls) classifyTool(call);
    } else if (item.kind === "subagent") {
      subagentCount++;
    }
  }

  if (streamingTool?.toolName) {
    const name = streamingTool.toolName;
    const swarmTool = swarmMcpToolName(name);
    if (swarmTool) {
      if (swarmTool === "read_board") readBoardCount++;
      else swarmActionCount++;
    } else if (EDIT_TOOL_NAMES.has(name)) {
      editCount++;
    } else if (SHELL_TOOL_NAMES.has(name)) {
      commandCount++;
    } else if (EXPLORE_TOOL_NAMES.has(name)) {
      exploreCount++;
    } else if (SUBAGENT_TOOL_NAMES.has(name)) {
      subagentCount++;
    } else {
      otherCount++;
    }
  }

  if (readBoardCount > 0 && swarmActionCount === 0) {
    exploreCount += readBoardCount;
  }

  const parts: string[] = [];
  if (exploreCount > 0) parts.push("explored");
  if (swarmActionCount > 0) parts.push("coordinated the team");
  if (editCount > 0) {
    const fileCount = editedPaths.size || editCount;
    parts.push(fileCount > 1 ? `edited ${fileCount} files` : "edited file");
  }
  if (commandCount > 0) {
    parts.push(commandCount === 1 ? "ran command" : "ran commands");
  }
  if (subagentCount > 0 && parts.length < 2) {
    parts.push(subagentCount === 1 ? "delegated task" : "delegated tasks");
  }
  if (parts.length === 0) {
    const total = otherCount || items.length;
    parts.push(total === 1 ? "ran step" : "ran steps");
  }

  const joined = parts.slice(0, 3).join(", ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function ActivityGroupRow({
  name,
  label,
  running = false,
  defaultOpen = false,
  revealNames,
  children,
}: {
  name: string;
  label: string;
  running?: boolean;
  defaultOpen?: boolean;
  revealNames?: readonly string[];
  children: ReactNode;
}) {
  const [disclosureOpen, setOpen] = useDisclosure(name, defaultOpen);
  const searchOpen = useAnySearchRevealed(revealNames);
  const open = disclosureOpen || searchOpen;
  return (
    <div className="min-w-0" data-testid="activity-group">
      <div className="sticky top-0 z-10 bg-chat">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-busy={running}
          data-testid="activity-group-toggle"
          className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md -mx-1.5 px-1.5 py-1 text-body font-normal text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          {running && !open && <ProcessingMark decorative className="size-3.5 shrink-0 text-muted-foreground" />}
          <span className="min-w-0 truncate">{label}</span>
          <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />
        </button>
      </div>
      {open && (
        <div className="mt-1 min-w-0 space-y-1 pl-4" data-testid="activity-group-body">
          {children}
        </div>
      )}
    </div>
  );
}

function StreamingThinkingRow({
  text,
  since,
  active = true,
  linkContext,
  defaultOpen = false,
}: {
  text: string;
  since?: number;
  active?: boolean;
  linkContext?: { sessionId: string; cwd: string };
  defaultOpen?: boolean;
}) {
  const [mountedAt] = useState(() => Date.now());
  const effectiveSince = since != null && Number.isFinite(since) ? since : mountedAt;
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);
  return (
    <div className="min-w-0" data-testid="streaming-thinking">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md -mx-1.5 px-1.5 py-1 text-body font-normal text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <span className="min-w-0 truncate">
          Thinking<ThinkingElapsed since={effectiveSince} active={active} />
        </span>
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />
      </button>
      {open && (
        <div className="mt-1 mb-2 pl-4 whitespace-pre-wrap wrap-anywhere text-body leading-relaxed text-muted-foreground select-text">
          <LinkedText text={text} context={linkContext} />
        </div>
      )}
    </div>
  );
}

function ReasoningRow({ name, text, durationMs, linkContext, compact = false }: { name: string; text: string; durationMs?: number; linkContext?: { sessionId: string; cwd: string }; compact?: boolean }) {
  const [open, setOpen] = useDisclosure(name);
  const section = useSearchSection(name);
  const first = text.split("\n").find((l) => l.trim()) ?? "";
  const label = durationMs != null && durationMs >= 1000 ? `Thought for ${formatDuration(durationMs)}` : "Thought";
  if (compact) {
    return (
      <div className="min-w-0" data-testid="reasoning-row">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-label={open ? "Collapse reasoning" : "Expand reasoning"}
          className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md -mx-1.5 px-1.5 py-1 text-left text-body font-normal text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          <span className="min-w-0 truncate">{label}</span>
          <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />
        </button>
        {open && (
          <div {...section} className="mt-1 mb-2 pl-4 whitespace-pre-wrap wrap-anywhere text-body leading-relaxed text-muted-foreground select-text" data-testid="reasoning-body">
            <LinkedText text={text} context={linkContext} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div data-testid="reasoning-row" className="min-w-0">
      <div
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-control -mx-2 px-2 py-1.5 text-left text-body transition-colors hover:bg-surface-hover"
      >
        <button type="button" onClick={(event) => { event.stopPropagation(); setOpen((o) => !o); }} aria-expanded={open} aria-label={open ? "Collapse reasoning" : "Expand reasoning"} className="flex shrink-0 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
          <Brain className="size-4 shrink-0 text-thinking" />
          <span className="shrink-0 text-thinking">{label}</span>
        </button>
        {!open && first && <span className="min-w-0 truncate text-support italic text-muted-foreground"><LinkedText text={first} context={linkContext} /></span>}
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />
      </div>
      {open && <div {...section} className="ml-6 mb-2 border-l border-border-subtle pl-3 whitespace-pre-wrap wrap-anywhere text-body leading-relaxed italic text-thinking/90 select-text" data-testid="reasoning-body"><LinkedText text={text} context={linkContext} /></div>}
    </div>
  );
}

/** A URL the web view loads as it is, rather than a path on some computer. */
function isLoadableUrl(p: string): boolean {
  // `blob:`: a composer's own thumbnail, on a message drawn while it is being sent (#727).
  return p.startsWith("data:") || p.startsWith("blob:") || p.startsWith("http") || p.startsWith("asset:");
}

/** A message's images the viewer can draw: loadable ones, or files when there is a checkout to read them from. */
function viewable(images: { url: string; name?: string | null }[], cwd?: string): ViewerImage[] {
  return images
    .filter((im) => cwd || isLoadableUrl(im.url))
    .map((im) => ({ src: toAssetUrl(im.url), name: im.name || (isLoadableUrl(im.url) ? "Image" : basename(im.url) || "Image"), path: isLoadableUrl(im.url) ? undefined : im.url }));
}

export function toAssetUrl(p: string): string {
  if (isLoadableUrl(p)) return p;
  try {
    return convertFileSrc(p);
  } catch {
    return p;
  }
}
