import { StateWord } from "@/components/ui/page";
import type { ResetBoundary } from "@/lib/api";
import type { FileRef, ImageRef } from "@/types/events";
import type { TurnCheckpointApi } from "@/lib/turnCheckpoints";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowDown, ChevronRight, PanelRight, TriangleAlert, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { ProcessingMark, StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";
import { COMPACTING_LINE, latestSwarmLink, streamedSwarmId, stepsForLiveTurn, type Transcript, type Turn } from "@/lib/transcript";
import { extractTurnSteps } from "./RunningStepsBox";
import type { StreamBlock } from "@/lib/agentEvents";
import { sanitizeRemoteTurn } from "./remoteTurn";
import { countConsecutiveInvalidRequestFailures, isDuplicateSwitchTurn, SendingMessage, SentAgainContext, sentAgainSince, TurnBlock, type EditMessageRequest, type FailureSignIn } from "./TurnBlock";
import type { AutoResumeControls } from "@/lib/sessionAutoResume";
import type { ChatLinkContext } from "@/lib/chatLinks";
export type { EditMessageRequest };
import { parseTurnAnchorHash, TurnLinkContext, type EditablePromptFile } from "./MessageActions";
import { PermissionCard, QuestionCard } from "./AskCards";
import { PlanCard } from "./PlanCard";
import { SecretRequestApproval } from "@/components/session/SecretRequestApproval";
import type { PermissionAnswerOutcome } from "@/lib/agentEvents";
import { EXPIRED_DECISION_NOTE } from "@/lib/cloudAgents";
import { isSecretRequestAsk } from "@/lib/secretRequests";
import { useNoticeDeferral } from "@/lib/noticeDeferral";
import { READER_SCROLL_EVENT, scrollToInOwnScroller } from "@/lib/shellScroll";
import { elementWithId, SEEK_ANCHOR_EVENT } from "@/lib/chatLinks";
import { DisclosureBulk, DisclosureMemory, SearchDisclosures, type DisclosureBulkState, type Disclosures } from "./disclosures";
import { useChatFind } from "./ChatFind";
import { chatOwnsFocus } from "@/lib/chatSearchHighlights";
import { getPrefs, subscribePrefs } from "@/lib/prefs";
import { useShortcut } from "@/lib/hotkeys";
import { PromptMap } from "./PromptMap";
import { ReadingAloudBar } from "./ReadingAloudBar";
import { turnFileChanges } from "@/lib/turnChanges";
import { GoalBanner } from "./GoalBanner";
import { showPanelBackgroundTask } from "@/lib/panelTab";
import { quoteSelection } from "@/lib/selectionQuote";
import { documentSelection, SelectionToChat } from "./SelectionToChat";
import { extractBackgroundTasksFromTranscript } from "@/lib/rightPanelOverview";
import type { RightPanelBackgroundTask } from "@/components/layout/RightPanelNewTabHub";
import { InlineBackgroundTaskOutput, useBackgroundTaskKillState } from "@/components/session/BackgroundTaskOutputView";
import { SignalLine, useRowSignal } from "@/components/ui/StatusSignal";
import { useTerminals } from "@/lib/terminal";

const NEAR_BOTTOM_PX = 40;
/** Distance from the top of the scroller within which upward navigation loads the next older page. */
const LOAD_OLDER_THRESHOLD_PX = 240;
/** Height of the fade gradient (`-top-6`) extending above the floating footer. */
const FOOTER_FADE_PX = 24;
/** How many of the newest turns are drawn before the scroller has a size (a tab not on screen). */
const FIRST_MOUNT = 12;
/** Drawn beyond each edge of the view, so a scroll shows turns that are already laid out. */
const OVERSCAN_PX = 1200;
/** What a turn not drawn yet is taken to be, until turns have been measured. */
const ESTIMATED_TURN_PX = 240;
/** The stream of a turn that is not the live one: one array, so a memoised row is not drawn again for a new `[]`. */
const NO_STREAM: StreamBlock[] = [];

/** The first index whose value is past `at` in an ascending list. */
function firstAfter(values: number[], at: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] > at) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Each turn's top in the list, and, last, the list's end. */
function topsOf(turns: Transcript["turns"], measured: Map<string, number>, tops = [0], from = 0): number[] {
  for (let i = from; i < turns.length; i++) tops[i + 1] = tops[i] + (measured.get(turns[i].key) ?? ESTIMATED_TURN_PX);
  return tops;
}

/**
 * The turns to draw for a view of `viewport` pixels whose top is `top` pixels
 * into the list: those it shows, and `OVERSCAN_PX` either side (#727).
 * `tops` holds each turn's top and, last, the list's end.
 */
export function visibleTurns(tops: number[], top: number, viewport: number, tail: boolean): { start: number; end: number } {
  const count = tops.length - 1;
  if (viewport <= 0) return { start: Math.max(0, count - FIRST_MOUNT), end: count };
  const from = tail ? Math.max(0, tops[count] - viewport) : top;
  // The first turn whose bottom is below the band's top, through the last whose top is above its bottom.
  // The turn holding an edge is the one before `firstAfter` the edge: the start takes it, and so does the
  // end, which is exclusive. A turn taller than the overscan holds the lower edge while it is on screen (#771).
  const start = Math.min(Math.max(0, firstAfter(tops, from - OVERSCAN_PX) - 1), Math.max(0, count - 1));
  const end = tail ? count : Math.min(count, Math.max(start + 1, firstAfter(tops, from + viewport + OVERSCAN_PX)));
  return { start, end: Math.max(start, end) };
}

/**
 * The transcript scroller.
 *
 * Follow pin: a ref the reader's own input decides. An upward wheel (or an
 * upward scrollbar drag, or a key that scrolls up) unpins; a scroll re-pins
 * only when it moved down into the bottom zone, so a small upward step inside
 * that zone can't re-pin and be undone by the next render. Scrolls without
 * input never unpin, so a resize clamp or layout nudge can't fight the pin: a
 * pinned view takes the bottom back from one. Programmatic writes record the
 * position they set, so they never read as the reader moving. Whose turn it
 * is makes no difference: output from a turn someone else drives on a shared
 * workspace is followed exactly like the reader's own.
 * A ResizeObserver on both the scroller and its content re-takes the bottom
 * after async growth (highlighting, images) with no React commit involved.
 *
 * Only the turns in and near the view are drawn (#727): spacers stand for the
 * rest, at the heights the turns had when they were last drawn (or an
 * estimate for one never drawn). A turn that comes into view at a height
 * other than its spacer's moves the turn the reader is on by exactly that
 * much, so scrollTop is shifted to keep it where it was. What the reader
 * opened or folded in a turn is kept by the chat, not the turn, and a link to
 * a place in a turn not drawn draws every turn once to find it.
 */

export const Chat = memo(function Chat({
  sessionId,
  linkSessionId,
  fileSourceKey,
  fileRoot,
  gitSourceKey,
  tabId,
  checkpointTabId,
  checkpoints,
  transcript,
  active = true,
  stream,
  cwd,
  remote = false,
  live,
  progressing = live,
  onAnswerPermission,
  onAnswerQuestions,
  onCancelAsk,
  onHandOffPlan,
  onSavePlan,
  stepsInLine = false,
  onLeavePlanMode,
  answering,
  answerBlockedReason,
  expiredDecisionIds,
  askDetail = false,
  askMeta = null,
  takesKeys = active,
  loading = false,
  loadError = null,
  onRetryLoad,
  hasMoreOlder = false,
  loadingOlder = false,
  olderLoadError = null,
  onLoadOlder,
  onEnsureAllLoaded,
  footer,
  onSendQueuedNow,
  sending = null,
  onCancelSending,
  turnLinkFor,
  pending,
  firstMessage,
  onSendAgain,
  heldReplacedSeqs,
  onSecondOpinion,
  secondOpinionAgent,
  onFork,
  onSaveSnippet,
  turnSettings,
  onReset,
  onRetryInNewChat,
  onContinueInNewChat,
  signIn,
  autoResume,
  backToOriginalAgent,
  onRetry,
  onCompact,
  unavailable,
  agent,
  onGoalCommand,
  onEditGoal,
  onEditPrompt,
  onEditMessage,
  webLinksOnly = false,
  onAddToChat,
  emptyState,
  beforeTurns,
  afterTurns,
  hideEmptyState = false,
}: {
  sessionId: string;
  /** Composite session key (`cloud:...` / `machine:...`) used for Right Sidebar file links and turn review scope. */
  linkSessionId?: string;
  fileSourceKey?: string;
  fileRoot?: string;
  gitSourceKey?: string;
  tabId?: string;
  checkpointTabId?: string;
  /** Where turn cards read and review their checkpoints: the runtime's for a remote tab (#1326); this computer's when absent. */
  checkpoints?: TurnCheckpointApi;
  transcript: Transcript;
  /** A kept chat can be hidden behind another workspace view. */
  active?: boolean;
  stream: StreamBlock[];
  cwd?: string;
  /** True when the session runs on a remote/cloud workspace (prevents local `convertFileSrc` calls and uses cloud loading copy). */
  remote?: boolean;
  live: boolean;
  progressing?: boolean;
  onAnswerPermission: (
    requestId: string,
    optionId: string,
    message?: string,
    secretHandleId?: string,
  ) => void | Promise<void | PermissionAnswerOutcome>;
  onAnswerQuestions: (requestId: string, answers: Record<string, string>) => void | Promise<void>;
  onCancelAsk?: () => void;
  onHandOffPlan?: (plan: string) => void;
  /** The footer's standing line shows the running turn's steps, so the turn does not. */
  stepsInLine?: boolean;
  onSavePlan?: (filename: string, content: string) => Promise<string | null>;
  onLeavePlanMode?: () => void;
  answering: boolean;
  /** Set when this reader may not answer permission requests or questions (a shared workspace's viewer). */
  answerBlockedReason?: string | null;
  /** Still-pending ask requestIds whose previous answer expired before reaching the workspace (S10). */
  expiredDecisionIds?: ReadonlySet<string>;
  /** Quote the command, file or tool a permission request is about (a shared cloud workspace). */
  askDetail?: boolean;
  /** At the end of a permission card's header: the session's permission mode and project. */
  askMeta?: string | null;
  /** This chat's view has the keys (focused and on screen): a permission card's Escape denies. */
  takesKeys?: boolean;
  /** The conversation is on its way (a cloud tab opened here for the first time): empty is not "nothing yet". */
  loading?: boolean;
  /** Why the saved conversation could not be read: drawn in place of the empty state, with Retry. */
  loadError?: string | null;
  /** Read the saved conversation again, offered once a load fails or runs long. */
  onRetryLoad?: () => void;
  /** Whether older saved turns remain before the currently loaded tail. */
  hasMoreOlder?: boolean;
  /** True while an older page of saved turns is currently loading. */
  loadingOlder?: boolean;
  /** Error from the last older-page fetch, offered with a Retry button. */
  olderLoadError?: string | null;
  /** Fetch the next older page of saved turns (on upward navigation near the top or manual retry after an error). */
  onLoadOlder?: () => void;
  /** Fetch all remaining older turns on demand (e.g. when Find in chat opens). */
  onEnsureAllLoaded?: () => void;
  footer: React.ReactNode;
  /** Send a message queued behind the running turn now, where the backend can (local). */
  onSendQueuedNow?: (seq: number) => void;
  /** A message sent from the composer that the runtime has not recorded yet: drawn last, as sending (#727). */
  /** `files`: the names of the files attached to it (PRO-290), drawn as chips that do not open yet. */
  sending?: { text: string; images: { url: string; name?: string }[]; files?: { name: string }[]; pressedAt: number } | null;
  /** Cancel an in-flight sending message before the runtime accepts it and restore its draft. */
  onCancelSending?: () => void;
  /** The app link to one of this chat's turns, for "Copy link to turn"; absent where no link can open it. */
  turnLinkFor?: (turnKey: string) => Promise<string>;
  /**
   * Messages on their way to a cloud tab's agent (#1291): drawn last, as the
   * Queued cards a local session draws, until the conversation has them.
   * Null when there are none: the empty chat's scene shows only then.
   */
  pending?: ReactNode;
  /** The local Create prompt and startup progress, until the transcript owns the prompt. */
  firstMessage?: ReactNode;
  /** Send a message the agent dropped unanswered again, as a new message, where the backend can (local, #722). */
  onSendAgain?: (seq: number) => void;
  /** Prompt sequences currently sitting in the held queue (`item.replaces`). */
  heldReplacedSeqs?: ReadonlySet<number>;
  onSecondOpinion?: (turn: Turn) => void;
  /** Who a second opinion asks, by name ("Codex"). */
  secondOpinionAgent?: string;
  /** Fork at a finished turn (PRO-379), where the backend can. */
  onFork?: (endSeq: number, into: "tab" | "session") => void;
  /** Keep a turn's prompt as a snippet. */
  onSaveSnippet?: (text: string) => void;
  /** The tab's settings now, for turns whose own record does not say. */
  turnSettings?: { effort?: string | null; permissionMode?: string | null };
  /** Reset to the end of a turn: which turn it is, which go, and how many files changed since, for the dialog to say. */
  onReset?: (endSeq: number, target: ResetTarget) => void;
  /** Take a failed turn's prompt to a new chat. */
  onRetryInNewChat?: (turn: Turn) => void;
  /** Open the summarized continuation / handoff flow for context-limit or HTTP 400 recovery. */
  onContinueInNewChat?: () => void;
  /** How to sign the agent in again, offered on the last turn's card when it failed signed out. */
  signIn?: FailureSignIn;
  /** Active usage-limit auto-resume state and controls for the latest failed turn. */
  autoResume?: AutoResumeControls | null;
  /** After a failed cross-agent switch, offer returning to the original agent's tab (A11). */
  backToOriginalAgent?: { label: string; onBack: () => void };
  /**
   * Send a failed turn's prompt again, as a new message. Not tied to `live`: a turn that failed with no recovery
   * standing leaves the tab idle, and sending wakes the agent as the composer would.
   */
  onRetry?: (seq: number) => void;
  /** Compact the conversation in place on a context-limit failure (PRO-232). */
  onCompact?: () => void;
  /**
   * Why each turn action this session cannot take here is off (#1289): it is
   * shown disabled, with the reason, where it would have been offered.
   */
  unavailable?: ChatActionsUnavailable;
  /** The agent's name, for what a message it took mid-turn says. */
  agent?: { id: string; name: string };
  /** Sends Codex's `/goal pause` or `/goal resume` from the goal card. */
  onGoalCommand?: (command: string) => void;
  /** Puts the goal in the composer to change. */
  onEditGoal?: (objective: string) => void;
  /** Loads an earlier turn's prompt into the composer to edit and resend without wiping history (legacy fallback). */
  onEditPrompt?: (text: string, files?: readonly EditablePromptFile[]) => void;
  /** True in-place edit & rewind for a user prompt bubble. */
  onEditMessage?: (request: EditMessageRequest) => Promise<boolean | void> | boolean | void;
  /** Restrict transcript Markdown to web links only (e.g. untrusted guest sessions). */
  webLinksOnly?: boolean;
  /** Puts text selected in a reply into the message box. Left out where there is none. */
  onAddToChat?: (text: string) => void;
  /** Custom empty-state content shown when the conversation has no turns yet. */
  emptyState?: ReactNode;
  /** What was said before this conversation, drawn above its turns in the same scroller (a switch of agent). */
  beforeTurns?: ReactNode;
  /** Quiet inline content drawn directly after the last turn in the same scroller (such as a bot's pending check-in). */
  afterTurns?: ReactNode;
  /** No "nothing here yet": the conversation so far is drawn above (a switch waiting for the next message). */
  hideEmptyState?: boolean;
}) {
  // Rebuilt only when a value changes: every turn is memoised on it.
  const [effort, permissionMode] = [turnSettings?.effort, turnSettings?.permissionMode];
  const [effortChanged, modeChanged] = [transcript.changedSettings?.effort, transcript.changedSettings?.permissionMode];
  const turnFallback = useMemo(() => turnSettings ? { effort, permissionMode, changed: { effort: effortChanged, permissionMode: modeChanged } } : undefined,
    [!!turnSettings, effort, permissionMode, effortChanged, modeChanged]);
  // Guest and workspace chats render requests here, without a TabView banner.
  // A kept, hidden workspace chat must not defer the visible view's notices.
  useNoticeDeferral(active && transcript.pendingAsks.length > 0);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  /** The scrollTop last seen or set; a scroll event's change from it is the reader's own movement. */
  const lastTop = useRef(0);
  const [following, setFollowing] = useState(true);
  /** The end of the chat is on screen, followed or not: a jump to a turn stops following, though a short chat cannot scroll away from its end. */
  const [endInView, setEndInView] = useState(true);
  const atBottom = following || endInView;
  const [hasUnread, setHasUnread] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const smoothToBottomUntil = useRef(0);
  const turns = transcript.turns;
  const sentAgainSeqsRef = useRef<ReadonlySet<number>>(new Set());
  const sentAgainSeqs = useMemo(() => {
    const next = sentAgainSince(turns);
    const prev = sentAgainSeqsRef.current;
    if (prev.size === next.size && [...prev].every((seq) => next.has(seq))) return prev;
    sentAgainSeqsRef.current = next;
    return next;
  }, [turns]);
  const sentAgain = useMemo(() => ({ tabId, sentAgain: sentAgainSeqs }), [tabId, sentAgainSeqs]);
  const board = useMemo(() => latestSwarmLink(turns), [turns]);
  const streamingBoard = useMemo(() => live ? streamedSwarmId(stream) : undefined, [live, stream]);
  const boardTurn = streamingBoard ? turns.at(-1) : board?.turn;
  const liveSteps = useMemo(() => stepsForLiveTurn(turns, extractTurnSteps), [turns]);
  const terminalsState = useTerminals();
  const { isKilled: isBackgroundTaskKilled, isKilling: isBackgroundTaskKilling, killTask: killBackgroundTask } = useBackgroundTaskKillState(sessionId);
  const quietSignal = useRowSignal(sessionId, false);
  const activeBackgroundTasks = useMemo<RightPanelBackgroundTask[]>(() => {
    const terminalTasks: RightPanelBackgroundTask[] = sessionId
      ? terminalsState.panes
          .filter((pane) => pane.sessionId === sessionId && !pane.hidden && !pane.exited)
          .map((pane, idx) => ({
            id: pane.id,
            paneId: pane.id,
            label: pane.title?.trim() || `Shell ${idx + 1}`,
            status: "running" as const,
            kind: "shell" as const,
          }))
      : [];
    const extracted = extractBackgroundTasksFromTranscript(transcript, terminalTasks);
    return extracted.filter((task) => task.status === "running" && !isBackgroundTaskKilled(task.id));
  }, [transcript, terminalsState.panes, sessionId, isBackgroundTaskKilled]);
  /** Each drawn turn's height as last measured, by key; one never drawn is taken to be `ESTIMATED_TURN_PX`. */
  const heights = useRef(new Map<string, number>());
  /** The turns drawn while the reader is off the bottom, and the scroller's height. */
  const [band, setBand] = useState({ start: 0, end: 0, height: 0 });
  const beforeTurnsRef = useRef<HTMLDivElement>(null);
  const beforeTurnsHeight = useRef(0);
  const topSpacer = useRef<HTMLDivElement>(null);
  /** Each turn's top and the list's end, on the heights in `heights`: worked out again whenever one changes. */
  const tops = useRef<number[]>([0]);
  const turnIndices = useRef(new Map<string, number>());
  /** The turns this render drew from, for working `tops` out again between renders. */
  const turnList = useRef(turns);
  const [disclosures] = useState<Disclosures>(() => new Map());
  const [bulkDisclosures, setBulkDisclosures] = useState<DisclosureBulkState>({ open: false, version: 0 });
  const toggleAllToolCalls = useCallback(() => {
    disclosures.clear();
    setBulkDisclosures((was) => ({ open: !was.open, version: was.version + 1 }));
  }, [disclosures]);
  useShortcut("session.expandAllToolCalls", toggleAllToolCalls, { enabled: takesKeys });
  /** An off-screen anchor. Search names its turn; ordinary links may need every turn drawn to locate it. */
  const [seeking, setSeeking] = useState<{ id: string; turnKey?: string } | null>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const [footerHeight, setFooterHeight] = useState(0);
  const find = useChatFind({ root, scroller, transcript, footerHeight, hasMoreOlder, olderLoadError, onEnsureAllLoaded });
  const olderState = useRef({ active, loading, loadError, hasMoreOlder, loadingOlder, olderLoadError, onLoadOlder });
  olderState.current = { active, loading, loadError, hasMoreOlder, loadingOlder, olderLoadError, onLoadOlder };
  /**
   * Guards against duplicate automatic `onLoadOlder` calls before React commits
   * `loadingOlder = true` (e.g. an upward wheel event followed immediately by
   * its scroll event, or consecutive resize/effect passes).
   */
  const olderLoadRequested = useRef(false);
  const requestLoadOlder = useCallback((manual = false): boolean => {
    const older = olderState.current;
    if (!older.onLoadOlder || older.loading || older.loadError != null || older.loadingOlder) return false;
    if (manual) {
      if (!older.hasMoreOlder && !older.olderLoadError) return false;
    } else {
      if (!older.active || !older.hasMoreOlder || older.olderLoadError || olderLoadRequested.current) return false;
    }
    olderLoadRequested.current = true;
    older.onLoadOlder();
    return true;
  }, []);
  const maybeAutoLoadOlder = useCallback(() => {
    const older = olderState.current;
    if (!older.active || older.loading || older.loadError != null) return;
    if (!older.hasMoreOlder || older.loadingOlder || older.olderLoadError || !older.onLoadOlder || olderLoadRequested.current) return;
    const el = scroller.current;
    if (!el) return;
    const emptyTail = turnList.current.length === 0;
    const underfilled = el.clientHeight > 0 && el.scrollHeight <= el.clientHeight;
    const unpinnedNearTop = !pinned.current && el.clientHeight > 0 && el.scrollTop < LOAD_OLDER_THRESHOLD_PX;
    if (emptyTail || underfilled || unpinnedNearTop) {
      requestLoadOlder();
    }
  }, [requestLoadOlder]);
  const prevHeadTurn = useRef<{ key: string | undefined; top: number }>({ key: undefined, top: 0 });

  const follow = useCallback((on: boolean) => {
    pinned.current = on;
    setFollowing(on);
    if (on) {
      setHasUnread(false);
      setUnreadCount(0);
    } else {
      smoothToBottomUntil.current = 0;
    }
  }, []);

  const pinToBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    const reduced = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (smooth && !reduced && typeof el.scrollTo === "function") {
      smoothToBottomUntil.current = Date.now() + 500;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      smoothToBottomUntil.current = 0;
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
  }, []);

  // Each turn's top in the list, and the list's end. A fixed estimate for
  // the turns never drawn keeps the spacer above the view from changing
  // while the view stays where it is.
  // Stream-only renders keep this array. Measurements update its affected suffix
  // in place, so readView and the next render share the same current offsets.
  const turnTops = useMemo(() => {
    turnIndices.current = new Map(turns.map((turn, index) => [turn.key, index]));
    return topsOf(turns, heights.current);
  }, [turns]);
  tops.current = turnTops;
  turnList.current = turns;
  // Re-pin only when the local reader explicitly submits a new prompt, not when
  // a remote turn arrives or an earlier send finishes landing in `turns`.
  const localSendAt = sending?.pressedAt ?? null;
  const followedSend = useRef<number | null>(localSendAt);
  const tail = pinned.current || (!find.hasMatch && localSendAt !== null && followedSend.current !== localSendAt);
  // Off the bottom, the band the view last asked for; one not worked out yet (or for a list since cut short) is the tail's.
  const known = band.end > band.start && band.end <= turns.length;
  const soughtTurn = seeking?.turnKey ? turns.findIndex((turn) => turn.key === seeking.turnKey) : -1;
  const { start, end } = seeking != null
    ? soughtTurn >= 0 ? { start: soughtTurn, end: soughtTurn + 1 } : { start: 0, end: turns.length }
    : tail || !known ? visibleTurns(turnTops, 0, band.height, true) : band;
  const startRef = useRef(start);
  startRef.current = start;

  /** Which turns the view needs drawn, from where it is over the list now. */
  const readView = useCallback(() => {
    const el = scroller.current;
    if (el) setEndInView(el.scrollHeight - el.scrollTop - el.clientHeight <= 1);
    const spacer = topSpacer.current;
    if (!el || !spacer) return;
    // The list starts below the content's padding and anything drawn ahead of it.
    const listTop = spacer.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    const height = el.clientHeight;
    const next = visibleTurns(tops.current, Math.max(0, el.scrollTop - listTop), height, false);
    setBand((was) => (was.start === next.start && was.end === next.end && was.height === height ? was : { ...next, height }));
  }, []);

  /**
   * Measure the turns drawn. One wholly above the view that is taller or
   * shorter than was taken for it (a turn drawn for the first time, or one
   * still settling) moved the turn the reader is on by the difference, so
   * scrollTop takes that back. A height that changed changes the turns'
   * tops, so they are worked out again here, before anything picks a band
   * from them: a band picked on the estimate a turn was drawn at can leave
   * the view over a spacer, and nothing picks again while the reader holds
   * still (#771). Says whether any height changed.
   */
  const measure = useCallback((): boolean => {
    const el = scroller.current;
    const c = content.current;
    if (!el || !c) return false;
    const box = el.getBoundingClientRect();
    let beforeShift = 0;
    let changed = false;
    const beforeNode = beforeTurnsRef.current;
    if (beforeNode) {
      const beforeRect = beforeNode.getBoundingClientRect();
      const prevHeight = beforeTurnsHeight.current;
      if (beforeRect.height !== prevHeight) {
        beforeTurnsHeight.current = beforeRect.height;
        // Compare the pre-growth bottom against the scroller's top so mounting
        // or growing above the viewport anchors scrollTop even when the new
        // height exceeds the remaining scrollTop.
        if (beforeRect.top + prevHeight <= box.top) beforeShift = beforeRect.height - prevHeight;
      }
    } else if (beforeTurnsHeight.current !== 0) {
      const prevHeight = beforeTurnsHeight.current;
      beforeTurnsHeight.current = 0;
      // When start moved past 0, beforeTurns unmounted strictly above the
      // viewport; subtract its removed height so scrollTop stays anchored.
      if (startRef.current > 0) beforeShift = -prevHeight;
    }
    let shift = beforeShift;
    let firstChanged = turnList.current.length;
    for (const node of c.querySelectorAll<HTMLElement>(":scope > [data-turn]")) {
      const rect = node.getBoundingClientRect();
      const key = node.dataset.turn!;
      const was = heights.current.get(key);
      if (rect.height <= 0 || rect.height === was) continue;
      heights.current.set(key, rect.height);
      changed = true;
      firstChanged = Math.min(firstChanged, turnIndices.current.get(key) ?? turnList.current.length);
      // Account for pending beforeShift so newly mounted turns are classified against their anchored viewport position.
      if (rect.bottom - beforeShift <= box.top) shift += rect.height - (was ?? ESTIMATED_TURN_PX);
    }
    if (changed) topsOf(turnList.current, heights.current, tops.current, firstChanged);
    if (shift && !pinned.current) {
      el.scrollTop = Math.max(0, el.scrollTop + shift);
      lastTop.current = el.scrollTop;
    }
    return changed;
  }, []);

  // Anchor viewport when older turns prepend at the top while unpinned so scrollTop
  // stays on the exact message the user was reading and does not re-trigger top loads.
  useLayoutEffect(() => {
    const prev = prevHeadTurn.current;
    const headKey = turns[0]?.key;
    const headTop = turnTops[0] ?? 0;
    if (prev.key && headKey && prev.key !== headKey && !pinned.current) {
      const shiftedIndex = turnIndices.current.get(prev.key);
      const el = scroller.current;
      if (shiftedIndex !== undefined && shiftedIndex > 0 && el) {
        const delta = (turnTops[shiftedIndex] ?? 0) - prev.top;
        if (delta > 0) {
          el.scrollTop += delta;
          lastTop.current = el.scrollTop;
          readView();
        }
      }
    }
    prevHeadTurn.current = { key: headKey, top: headTop };
  }, [turns, turnTops, readView]);

  // After commits that can change turn layout, measure drawn turns and refresh the band.
  useLayoutEffect(() => {
    if (measure()) readView();
  }, [turns, start, end, sending, pending, transcript.pendingAsks.length, activeBackgroundTasks.length, footerHeight, measure, readView]);
  // While streaming and unpinned, measure so above-viewport height shifts stay anchored;
  // when pinned to bottom, ResizeObserver already keeps scrollTop pinned without 60fps DOM queries.
  useLayoutEffect(() => {
    if (!pinned.current && measure()) readView();
  }, [stream, measure, readView]);

  // Wheel up unpins before the scroll lands, and so do the keys that scroll
  // up and a link that jumps within the transcript. A scroll only unpins while
  // the reader holds the scrollbar: layout can nudge scrollTop up on its own,
  // and a nudge while pinned is taken back at once, so a transcript that then
  // sits idle (or grows by a turn someone else drives) is still at its bottom.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let dragging = false;
    let lastHeight = el.scrollHeight;
    let touchY: number | null = null;
    // Browsing a long prompt or tool list should not unpin the conversation itself.
    const insideScrollableMessage = (event: Event) => {
      const box = event.target instanceof Element && event.target.closest("[data-chat-scrollbox]");
      return box && box.scrollHeight > box.clientHeight;
    };
    const canAutoLoadOlder = () => {
      const older = olderState.current;
      return older.active && !older.loading && older.loadError == null && older.hasMoreOlder && !older.olderLoadError;
    };
    const onWheel = (e: WheelEvent) => {
      pendingJump.current = null;
      lastPromptNav.current = null;
      if (e.deltaY < 0 && !insideScrollableMessage(e)) {
        if (el.scrollTop > 0 || canAutoLoadOlder()) follow(false);
        if (el.scrollTop < LOAD_OLDER_THRESHOLD_PX) requestLoadOlder();
      }
    };
    const onTouchStart = (e: TouchEvent) => {
      pendingJump.current = null;
      lastPromptNav.current = null;
      touchY = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (y == null || touchY == null) return;
      if (y > touchY + 2 && !insideScrollableMessage(e)) {
        if (el.scrollTop > 0 || canAutoLoadOlder()) follow(false);
        if (el.scrollTop < LOAD_OLDER_THRESHOLD_PX) requestLoadOlder();
      }
      touchY = y;
    };
    const onTouchEnd = () => {
      touchY = null;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [contenteditable]")) return;
      const up = e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home" || (e.key === " " && e.shiftKey);
      const down = e.key === "PageDown" || e.key === "ArrowDown" || e.key === "End" || (e.key === " " && !e.shiftKey);
      if (up || down) {
        pendingJump.current = null;
        lastPromptNav.current = null;
      }
      if (up && !insideScrollableMessage(e)) {
        if (el.scrollTop > 0 || canAutoLoadOlder()) follow(false);
        if (el.scrollTop < LOAD_OLDER_THRESHOLD_PX) requestLoadOlder();
      }
    };
    const onReaderScroll = () => {
      pendingJump.current = null;
      lastPromptNav.current = null;
      follow(false);
    };
    const onSeek = (e: Event) => {
      const detail = (e as CustomEvent<string | { id: string; turnKey: string }>).detail;
      pendingJump.current = null;
      lastPromptNav.current = null;
      follow(false);
      setSeeking(typeof detail === "string" ? { id: detail } : detail);
    };
    const onPointerDown = () => {
      pendingJump.current = null;
      lastPromptNav.current = null;
      smoothToBottomUntil.current = 0;
      dragging = true;
    };
    const onPointerUp = () => {
      dragging = false;
    };
    const onScroll = () => {
      const top = el.scrollTop;
      const moved = top - lastTop.current;
      const heightChanged = el.scrollHeight !== lastHeight;
      lastTop.current = top;
      lastHeight = el.scrollHeight;
      if (top >= LOAD_OLDER_THRESHOLD_PX && !olderState.current.loadingOlder) {
        olderLoadRequested.current = false;
      }
      const dist = el.scrollHeight - top - el.clientHeight;
      if (dist < NEAR_BOTTOM_PX) smoothToBottomUntil.current = 0;
      if (moved < 0 && (dragging || (!heightChanged && dist >= NEAR_BOTTOM_PX)) && dist >= 1) follow(false);
      else if (moved > 0 && dist < NEAR_BOTTOM_PX) follow(true);
      // Not the reader's doing (they would be unpinned by now): back to the bottom.
      else if (moved < 0 && pinned.current && dist >= 1 && Date.now() >= smoothToBottomUntil.current) pinToBottom();
      // User scrolled upward near the top of a tail-loaded conversation: fetch the next older page.
      if (moved < 0 && !pinned.current && top < LOAD_OLDER_THRESHOLD_PX) {
        requestLoadOlder();
      }
      readView();
    };
    const keyHost = root.current ?? el;
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    keyHost.addEventListener("keydown", onKeyDown);
    el.addEventListener(READER_SCROLL_EVENT, onReaderScroll);
    el.addEventListener(SEEK_ANCHOR_EVENT, onSeek);
    el.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      keyHost.removeEventListener("keydown", onKeyDown);
      el.removeEventListener(READER_SCROLL_EVENT, onReaderScroll);
      el.removeEventListener(SEEK_ANCHOR_EVENT, onSeek);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      el.removeEventListener("scroll", onScroll);
    };
  }, [follow, pinToBottom, readView, requestLoadOlder]);

  // Heights change without a commit: re-pin after layout, before paint.
  useLayoutEffect(() => {
    const el = scroller.current;
    const c = content.current;
    if (!el || !c) return;
    const ro = new ResizeObserver(() => {
      measure();
      if (pinned.current && Date.now() >= smoothToBottomUntil.current) pinToBottom();
      // The scroller gained a size (its tab came on screen) or changed it.
      readView();
      maybeAutoLoadOlder();
    });
    ro.observe(el);
    ro.observe(c);
    return () => ro.disconnect();
  }, [pinToBottom, readView, measure, maybeAutoLoadOlder]);

  // Reset the duplicate-call guard when an older-page read settles or the head
  // changes, then auto-load if the tail is empty, underfilled, or still near top.
  const prevOlderTracking = useRef<{
    sessionId: string;
    tabId: string | undefined;
    loadingOlder: boolean;
    hasMoreOlder: boolean;
    olderLoadError: string | null;
    turns: Transcript["turns"];
    headTurnKey: string | undefined;
  }>({
    sessionId,
    tabId,
    loadingOlder,
    hasMoreOlder,
    olderLoadError,
    turns,
    headTurnKey: hasMoreOlder || loadingOlder ? turns[0]?.key : undefined,
  });
  useEffect(() => {
    const prev = prevOlderTracking.current;
    const trackHead = hasMoreOlder || prev.hasMoreOlder || loadingOlder || prev.loadingOlder;
    const headTurnKey = !trackHead ? undefined : prev.turns === turns ? prev.headTurnKey : turns[0]?.key;
    if (
      prev.sessionId !== sessionId
      || prev.tabId !== tabId
      || (prev.loadingOlder && !loadingOlder)
      || prev.hasMoreOlder !== hasMoreOlder
      || prev.olderLoadError !== olderLoadError
      || prev.headTurnKey !== headTurnKey
    ) {
      olderLoadRequested.current = false;
    }
    prevOlderTracking.current = {
      sessionId,
      tabId,
      loadingOlder,
      hasMoreOlder,
      olderLoadError,
      turns,
      headTurnKey,
    };
    maybeAutoLoadOlder();
  }, [active, loading, loadError, hasMoreOlder, loadingOlder, olderLoadError, onLoadOlder, sessionId, tabId, turns, maybeAutoLoadOlder]);

  // New content while pinned keeps the bottom in view.
  useLayoutEffect(() => {
    if (pinned.current && Date.now() >= smoothToBottomUntil.current) pinToBottom();
  }, [turns, stream, sending, pending, firstMessage, transcript.pendingAsks.length, transcript.compacting, activeBackgroundTasks.length, footerHeight, pinToBottom]);

  useLayoutEffect(() => {
    if (localSendAt === null || followedSend.current === localSendAt) return;
    followedSend.current = localSendAt;
    if (find.hasMatch) return;
    follow(true);
    pinToBottom();
  }, [localSendAt, follow, pinToBottom, find.hasMatch]);

  // The requested turn(s) are drawn and measured now. Bring the anchor to the
  // top, then work out the band around it using the updated measurements.
  useLayoutEffect(() => {
    if (seeking == null) return;
    const el = scroller.current;
    const target = el && elementWithId(el, seeking.id);
    if (el && target) {
      if (seeking.turnKey) el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
      else scrollToInOwnScroller(target);
      lastTop.current = el.scrollTop;
      readView();
    }
    setSeeking(null);
  }, [seeking, readView]);

  /** Where the list of turns starts inside the scroller's content, in scroll coordinates. */
  const listTop = useCallback((el: HTMLElement) => {
    const spacer = topSpacer.current;
    return spacer ? spacer.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop : 0;
  }, []);

  // A prompt's dot was clicked (or jumped to via Prev/Next shortcut): bring its
  // turn's top under the top of the view, smooth when already mounted and
  // stabilized across virtualization when off-screen, with a brief pulse.
  const pendingJump = useRef<{ key: string; tries: number } | null>(null);
  const [jumpSignal, setJumpSignal] = useState<{ key: string; seq: number } | null>(null);
  const [highlightedTurn, setHighlightedTurn] = useState<string | null>(null);
  const highlightedTurnRef = useRef<string | null>(null);
  highlightedTurnRef.current = highlightedTurn;
  const highlightTimer = useRef<number | null>(null);
  const highlightFrame = useRef<number | null>(null);
  const footerHeightRef = useRef(footerHeight);
  footerHeightRef.current = footerHeight;

  const flashTurn = useCallback((key: string) => {
    if (highlightTimer.current !== null) {
      window.clearTimeout(highlightTimer.current);
      highlightTimer.current = null;
    }
    if (highlightFrame.current !== null) {
      cancelAnimationFrame(highlightFrame.current);
      highlightFrame.current = null;
    }
    if (highlightedTurnRef.current === key) {
      setHighlightedTurn(null);
      highlightFrame.current = requestAnimationFrame(() => {
        highlightFrame.current = null;
        setHighlightedTurn(key);
      });
    } else {
      setHighlightedTurn(key);
    }
    highlightTimer.current = window.setTimeout(() => {
      highlightTimer.current = null;
      setHighlightedTurn(null);
    }, 1150);
  }, []);

  useEffect(
    () => () => {
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      if (highlightFrame.current !== null) cancelAnimationFrame(highlightFrame.current);
    },
    [],
  );

  const jumpTo = useCallback(
    (key: string) => {
      const el = scroller.current;
      const index = turnList.current.findIndex((t) => t.key === key);
      if (!el || index < 0) return;
      follow(false);
      setJumpSignal((prev) => ({ key, seq: (prev?.seq ?? 0) + 1 }));
      const mounted = el.querySelector<HTMLElement>(`[data-turn="${CSS.escape(key)}"]`);
      if (mounted) {
        pendingJump.current = null;
        const delta = mounted.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
        const targetTop = Math.max(0, el.scrollTop + delta);
        const reduced = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        if (reduced || typeof el.scrollTo !== "function") {
          el.scrollTop = targetTop;
          lastTop.current = el.scrollTop;
        } else {
          el.scrollTo({ top: targetTop, behavior: "smooth" });
        }
        readView();
        flashTurn(key);
        return;
      }
      // Virtualized off-screen turn: move to estimated position so it mounts, then settle cleanly once measured.
      pendingJump.current = { key, tries: 0 };
      el.scrollTop = Math.max(0, listTop(el) + tops.current[index] - 12);
      lastTop.current = el.scrollTop;
      readView();
      flashTurn(key);
    },
    [follow, readView, listTop, flashTurn],
  );
  // Jump to `#turn=<encodedKey>` on initial mount (once turns load) and on `hashchange` (copied turn links).
  const lastHandledTurnHash = useRef<string | null>(null);
  const jumpToTurnHash = useCallback(
    (force = false) => {
      if (!active || typeof window === "undefined") return;
      const hash = window.location.hash;
      const targetKey = parseTurnAnchorHash(hash);
      if (!targetKey) {
        lastHandledTurnHash.current = null;
        return;
      }
      if (!force && lastHandledTurnHash.current === hash) return;
      if (!turnList.current.some((t) => t.key === targetKey)) return;
      lastHandledTurnHash.current = hash;
      jumpTo(targetKey);
    },
    [active, jumpTo],
  );
  useEffect(() => {
    jumpToTurnHash(false);
  }, [jumpToTurnHash, turns]);
  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const onHashChange = () => jumpToTurnHash(true);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [active, jumpToTurnHash]);
  useLayoutEffect(() => {
    const pending = pendingJump.current;
    if (!pending) return;
    const el = scroller.current;
    const node = el?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(pending.key)}"]`);
    if (!el || !node) {
      if (pending.tries >= 4) pendingJump.current = null;
      else pending.tries += 1;
      return;
    }
    pendingJump.current = null;
    const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    if (Math.abs(delta) > 1) {
      el.scrollTop = Math.max(0, el.scrollTop + delta);
      lastTop.current = el.scrollTop;
      readView();
    }
  }, [turns, start, end, readView]);
  /** The turn under the reading line, a third down the visible view (accounting for short chats, top/bottom edges and floating footer). */
  const readingTurn = useCallback(() => {
    const el = scroller.current;
    const count = turnList.current.length;
    if (!el || count <= 0) return 0;
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (el.clientHeight > 0 && maxScroll <= 2) return count - 1;
    if (el.scrollTop <= 2) return 0;
    if (maxScroll > 0 && el.scrollTop >= maxScroll - 4) return count - 1;
    const visibleHeight = Math.max(80, el.clientHeight - footerHeightRef.current);
    const line = el.scrollTop + visibleHeight / 3 - listTop(el);
    return Math.max(0, Math.min(count - 1, firstAfter(tops.current, line) - 1));
  }, [listTop]);
  const lastPromptNav = useRef<{ pos: number; until: number } | null>(null);
  const jumpAdjacentPrompt = useCallback(
    (direction: -1 | 1) => {
      if (!takesKeys && !chatOwnsFocus(root.current, document.activeElement)) return false;
      const list = turnList.current;
      const promptIndices: number[] = [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].prompt?.text.trim()) promptIndices.push(i);
      }
      if (promptIndices.length < 2) return false;
      let currentPos: number;
      if (lastPromptNav.current && Date.now() < lastPromptNav.current.until) {
        currentPos = Math.max(0, Math.min(promptIndices.length - 1, lastPromptNav.current.pos));
      } else {
        const currentTurn = readingTurn();
        currentPos = 0;
        for (let i = 0; i < promptIndices.length; i++) {
          if (promptIndices[i] <= currentTurn) currentPos = i;
          else break;
        }
      }
      const nextPos = Math.max(0, Math.min(promptIndices.length - 1, currentPos + direction));
      lastPromptNav.current = { pos: nextPos, until: Date.now() + 650 };
      jumpTo(list[promptIndices[nextPos]].key);
    },
    [takesKeys, readingTurn, jumpTo],
  );
  useShortcut("chat.previousPrompt", () => jumpAdjacentPrompt(-1), { enabled: takesKeys });
  useShortcut("chat.nextPrompt", () => jumpAdjacentPrompt(1), { enabled: takesKeys });
  const promptMap = useSyncExternalStore(subscribePrefs, () => getPrefs().promptMap, () => getPrefs().promptMap);
  const conversationWidth = useSyncExternalStore(subscribePrefs, () => getPrefs().conversationWidth, () => getPrefs().conversationWidth);
  const screenReaderMode = useSyncExternalStore(subscribePrefs, () => getPrefs().screenReaderMode, () => getPrefs().screenReaderMode);
  const promptCount = useMemo(() => turns.reduce((count, turn) => count + (turn.prompt?.text.trim() ? 1 : 0), 0), [turns]);
  const showPromptMap = promptMap && promptCount >= 2;
  const promptMapClearance = !showPromptMap
    ? null
    : conversationWidth === "full"
      ? "pr-7"
      : conversationWidth === "wide"
        ? "@max-[1040px]/chat-scroll:pr-6"
        : conversationWidth === "compact"
          ? "@max-[760px]/chat-scroll:pr-5"
          : "@max-[860px]/chat-scroll:pr-5";

  // The footer floats over the transcript's foot; the transcript ends in a spacer as tall as it.
  useLayoutEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const measureFooter = () => setFooterHeight(el.offsetHeight);
    measureFooter();
    const ro = new ResizeObserver(measureFooter);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hasActiveStream = stream.some((s) => !s.done || (s.kind === "text" && s.text.length > 0));
  const working = progressing && !!transcript.workingSince && (transcript.modelRequestOpen || !hasActiveStream);
  const [srAnnouncement, setSrAnnouncement] = useState("");
  const prevWorkingRef = useRef(working);
  useEffect(() => {
    if (!screenReaderMode) {
      prevWorkingRef.current = working;
      return;
    }
    if (working && !prevWorkingRef.current) {
      setSrAnnouncement("Agent is responding");
    } else if (!working && prevWorkingRef.current) {
      setSrAnnouncement("Agent finished responding");
    }
    prevWorkingRef.current = working;
  }, [screenReaderMode, working]);
  let streamingTool: StreamBlock | undefined;
  if (progressing) {
    for (let i = stream.length - 1; i >= 0; i--) {
      if (stream[i].kind === "tool_use" && !stream[i].done) {
        streamingTool = stream[i];
        break;
      }
    }
  }
  const hasPendingAsk = transcript.pendingAsks.length > 0;
  const isStreaming = live && (progressing || stream.length > 0);
  const lastTurn = turns[turns.length - 1];
  const streamSignature = stream.length > 0
    ? `${stream.length}:${stream[stream.length - 1]?.text.length ?? 0}:${stream[stream.length - 1]?.partialJson.length ?? 0}`
    : "";
  const activitySignature = `${turns.length}:${lastTurn?.key ?? ""}:${lastTurn?.work.length ?? 0}:${lastTurn?.completed?.seq ?? ""}:${streamSignature}`;
  const lastSeenActivity = useRef(activitySignature);
  const unreadAnchor = useRef({
    turns: turns.length,
    lastCompleted: Boolean(lastTurn?.completed),
  });
  const anchorTurnCompleted =
    unreadAnchor.current.turns > 0
    && Boolean(turns[unreadAnchor.current.turns - 1]?.completed);
  useEffect(() => {
    if (atBottom) {
      lastSeenActivity.current = activitySignature;
      unreadAnchor.current = {
        turns: turns.length,
        lastCompleted: Boolean(lastTurn?.completed),
      };
      if (hasUnread) setHasUnread(false);
      if (unreadCount !== 0) setUnreadCount(0);
    } else {
      const addedTurns = Math.max(0, turns.length - unreadAnchor.current.turns);
      const anchorFinished = !unreadAnchor.current.lastCompleted && anchorTurnCompleted ? 1 : 0;
      const nextCount = addedTurns + anchorFinished;
      if (nextCount !== unreadCount) setUnreadCount(nextCount);
      if (nextCount > 0 || activitySignature !== lastSeenActivity.current) {
        lastSeenActivity.current = activitySignature;
        if (!hasUnread) setHasUnread(true);
      }
    }
  }, [atBottom, activitySignature, hasUnread, unreadCount, turns.length, lastTurn?.completed, anchorTurnCompleted]);
  const latestState = hasPendingAsk ? "pending" : isStreaming ? "streaming" : hasUnread || unreadCount > 0 ? "unread" : "idle";
  const countSuffix = unreadCount > 0 ? ` · ${unreadCount} new` : "";
  const latestAriaLabel = hasPendingAsk
    ? `Jump to latest (approval or question waiting${countSuffix})`
    : isStreaming
      ? `Jump to latest (streaming response${countSuffix})`
      : unreadCount > 0
        ? `Jump to latest (${unreadCount} new)`
        : hasUnread
          ? "Jump to latest (new activity)"
          : "Jump to latest";
  const [undoPreviewSeq, setUndoPreviewSeq] = useState<number | null>(null);
  useEffect(() => {
    setUndoPreviewSeq(null);
  }, [turns.length]);
  const frame = useRef<HTMLDivElement>(null);
  const readSelection = useCallback(() => documentSelection(content.current, "[data-turn-reply]", quoteSelection), []);
  const handleResetAt = useCallback(
    (endSeq: number, turnIndex: number, boundary: ResetBoundary = "afterTurn") => {
      setUndoPreviewSeq(null);
      onReset?.(endSeq, resetTarget(turnList.current, turnIndex, boundary, cwd));
    },
    [onReset, cwd],
  );

  return (
    <TurnLinkContext.Provider value={turnLinkFor ?? null}>
    <SentAgainContext.Provider value={sentAgain}>
    <div ref={root} data-find-scope="chat" tabIndex={-1} className="@container/chat-scroll relative flex min-h-0 flex-1 flex-col outline-none"
      onPointerDown={(event) => {
        // Plain transcript text is not focusable. Clicking it gives this region Cmd+F,
        // while links, controls and the composer retain their normal focus behavior.
        if (event.target instanceof Element) {
          const control = event.target.closest('a, button, input, textarea, select, [contenteditable], [tabindex]');
          if (!control || control === root.current) root.current?.focus({ preventScroll: true });
        }
      }}>
      {find.bar}
      {transcript.goal && (
        <div className={cn("shrink-0 pr-(--scrollbar-size)", promptMapClearance)}>
          <GoalBanner goal={transcript.goal} onCommand={onGoalCommand} onEdit={onEditGoal} />
        </div>
      )}
      <div ref={frame} className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} data-chat-scroller style={footerHeight > 0 ? { scrollPaddingBottom: footerHeight + FOOTER_FADE_PX } : undefined} className={cn("min-h-0 flex-1 overflow-y-scroll overscroll-none scrollbar-visible [scrollbar-gutter:stable] [overflow-anchor:none]", promptMapClearance)}>
        {screenReaderMode && (
          <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="screen-reader-announcer">
            {srAnnouncement}
          </div>
        )}
        <div
          ref={content}
          role={screenReaderMode ? "log" : undefined}
          aria-live={screenReaderMode ? "polite" : undefined}
          aria-relevant={screenReaderMode ? "additions text" : undefined}
          className="mx-auto w-full max-w-[var(--conversation-max-width,780px)] px-6 pb-5 pt-6 max-[900px]:px-4"
        >
          <DisclosureMemory value={disclosures}>
          <DisclosureBulk value={bulkDisclosures}>
          <SearchDisclosures value={find.disclosures}>
          {!turns.length && !live && !sending && !pending && !firstMessage && loadError != null && (
            <ConversationLoadFailed error={loadError} onRetry={onRetryLoad} />
          )}
          {(turns.length > 0 || live || sending || pending || firstMessage) && loadError != null && (
            <InlineHistoryLoadFailed error={loadError} onRetry={onRetryLoad} />
          )}
          {!turns.length && !live && !sending && !pending && !firstMessage && loadError == null && loading && (
            <ConversationLoading remote={remote} onRetry={onRetryLoad} />
          )}
          {!turns.length && !hideEmptyState && !live && !sending && !pending && !firstMessage && loadError == null && !loading && !hasMoreOlder && !loadingOlder && !olderLoadError && (
            <div className="flex h-[52vh] min-h-[220px] flex-col items-center justify-center" data-testid="empty-chat-state">
              {emptyState ?? <p className="text-center text-support text-faint">Nothing here yet. Ask for something below.</p>}
            </div>
          )}
          {start === 0 && beforeTurns ? <div ref={beforeTurnsRef} data-before-turns>{beforeTurns}</div> : null}
          {!loading && loadError == null && (loadingOlder ? (
            <div role="status" data-testid="chat-load-earlier-loading" className="tx-late mb-4 flex items-center justify-center gap-1.5 text-support text-faint">
              <ProcessingMark tone="current" decorative className="size-3" />
              Loading earlier messages…
            </div>
          ) : olderLoadError ? (
            <div role="alert" data-testid="chat-load-earlier-error" className="mb-4 flex items-center justify-between gap-2 rounded-md px-3 py-2 text-body text-foreground bg-warning/8">
              <span className="flex min-w-0 items-center gap-1.5">
                <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
                <span className="truncate">Couldn't load earlier messages. Try again.</span>
              </span>
              {onLoadOlder && <Button variant="secondary" size="xs" className="shrink-0" onClick={() => { follow(false); requestLoadOlder(true); }}>Retry</Button>}
            </div>
          ) : null)}
          <div ref={topSpacer} data-spacer aria-hidden style={{ height: turnTops[start] }} />
          {turns.slice(start, end).map((rawTurn, i) => {
            const t = remote ? sanitizeRemoteTurn(rawTurn) : rawTurn;
            const isLast = start + i === turns.length - 1;
            return (
              <TurnBlock
                key={t.key}
                turn={t}
                consecutiveInvalidRequestCount={isLast ? countConsecutiveInvalidRequestFailures(turns) : undefined}
                swarmBoardId={rawTurn === boardTurn ? streamingBoard ?? board?.id : null}
                liveSteps={isLast && t.live ? liveSteps : undefined}
                stepsInLine={stepsInLine}
                cwd={cwd}
                sessionId={sessionId}
                linkSessionId={linkSessionId}
                fileSourceKey={fileSourceKey}
                fileRoot={fileRoot}
                gitSourceKey={gitSourceKey}
                tabId={tabId}
                checkpointTabId={checkpointTabId}
                checkpoints={checkpoints}
                stream={isLast && live ? stream : NO_STREAM}
                working={isLast && working && !transcript.pendingAsks.length && !transcript.compacting}
                progressing={isLast && progressing}
                streamingTool={isLast && live && progressing ? streamingTool : undefined}
                // Only what waits behind the running turn can go now; a note left in a turn that is over cannot (#551).
                onSendQueuedNow={live && t.live ? onSendQueuedNow : undefined}
                onSendAgain={live ? onSendAgain : undefined}
                heldReplacedSeqs={heldReplacedSeqs}
                onSecondOpinion={onSecondOpinion}
                secondOpinionAgent={secondOpinionAgent}
                onFork={onFork}
                onSaveSnippet={onSaveSnippet}
                onEditPrompt={!sending ? onEditPrompt : undefined}
                onEditMessage={!sending ? onEditMessage : undefined}
                turnFallback={turnFallback}
                onResetAt={!isLast && !live && !sending && onReset ? handleResetAt : undefined}
                onUndoTurn={!sending && onReset ? handleResetAt : undefined}
                onUndoHoverChange={!sending && onReset ? setUndoPreviewSeq : undefined}
                undoPreviewSelf={undoPreviewSeq != null && t.prompt?.seq === undoPreviewSeq}
                undoPreviewAfter={undoPreviewSeq != null && t.seq > undoPreviewSeq}
                turnIndex={start + i}
                workingSince={isLast ? transcript.workingSince : undefined}
                // A failed last turn can go again: its prompt, sent as a new message.
                onRetry={isLast && !t.live && !sending ? onRetry : undefined}
                onRetryInNewChat={isLast && !sending ? onRetryInNewChat : undefined}
                onContinueInNewChat={isLast && !sending ? onContinueInNewChat : undefined}
                onCompact={isLast && !sending ? onCompact : undefined}
                forkUnavailable={unavailable?.fork}
                resetUnavailable={!isLast && !live && !sending ? unavailable?.reset : undefined}
                secondOpinionUnavailable={unavailable?.secondOpinion}
                retryInNewChatUnavailable={isLast && !sending ? unavailable?.retryInNewChat : undefined}
                signIn={isLast && !sending ? signIn : undefined}
                autoResume={isLast && !sending ? autoResume : undefined}
                suppressSwitchMarker={isDuplicateSwitchTurn(turns, start + i)}
                backToOriginalAgent={isLast && !sending ? backToOriginalAgent : undefined}
                remote={remote}
                agent={agent}
                webLinksOnly={webLinksOnly}
                highlighted={highlightedTurn === t.key}
              />
            );
          })}
          <div data-spacer aria-hidden style={{ height: turnTops[turns.length] - turnTops[end] }} />
          {quietSignal && (
            <div className="mb-4" role="status" aria-live="polite" data-testid="chat-status-signal">
              <SignalLine signal={quietSignal} />
            </div>
          )}
          {afterTurns}
          {firstMessage}
          {sending && <SendingMessage message={sending} cwd={remote ? undefined : cwd} onCancel={onCancelSending} />}
          {pending}
          {transcript.compacting && (
            <div className="mb-3.5 text-support text-muted-foreground">
              <span className="text-shimmer">{COMPACTING_LINE}</span>
            </div>
          )}
          {transcript.retry && progressing && (
            <div className="mb-3.5">
              <StateWord tone="attention" live>
                Retrying ({transcript.retry.attempt}/{transcript.retry.maxRetries})
                {transcript.retry.reason ? ` · ${transcript.retry.reason}` : ""}
              </StateWord>
            </div>
          )}
          {transcript.pendingAsks.map((ask) => {
            const expiredNote = expiredDecisionIds?.has(ask.requestId) ? EXPIRED_DECISION_NOTE : null;
            return (
            <div key={ask.requestId} className="mb-3.5">
              {ask.kind === "permission" && ask.toolName === "ExitPlanMode" ? (
                <>
                  <PlanCard
                    ask={ask}
                    busy={answering}
                    blockedReason={answerBlockedReason}
                    meta={askMeta}
                    takesKeys={takesKeys}
                    linkContext={
                      cwd || fileSourceKey || gitSourceKey
                        ? {
                            sessionId: linkSessionId ?? sessionId,
                            cwd: cwd ?? fileRoot ?? "",
                            fileSourceKey,
                            fileRoot,
                            gitSourceKey,
                          }
                        : undefined
                    }
                    onAnswer={(o, msg) => onAnswerPermission(ask.requestId, o, msg)}
                    onHandOff={onHandOffPlan}
                    onSavePlan={onSavePlan}
                    onLeavePlanMode={onLeavePlanMode}
                  />
                  {expiredNote && <ExpiredDecisionNotice note={expiredNote} />}
                </>
              ) : isSecretRequestAsk(ask) ? (
                <>
                  <SecretRequestApproval
                    ask={ask}
                    busy={answering}
                    blockedReason={answerBlockedReason}
                    meta={askMeta}
                    onAnswer={(o, secretHandleId) =>
                      secretHandleId !== undefined
                        ? onAnswerPermission(ask.requestId, o, undefined, secretHandleId)
                        : onAnswerPermission(ask.requestId, o)
                    }
                  />
                  {expiredNote && <ExpiredDecisionNotice note={expiredNote} />}
                </>
              ) : ask.kind === "permission" ? (
                <PermissionCard ask={ask} busy={answering} blockedReason={answerBlockedReason} expiredNote={expiredNote} showDetail={askDetail} meta={askMeta} takesKeys={takesKeys} onAnswer={(o) => void onAnswerPermission(ask.requestId, o)} />
              ) : (
                <QuestionCard ask={ask} busy={answering} blockedReason={answerBlockedReason} expiredNote={expiredNote} takesKeys={takesKeys} onCancel={onCancelAsk} onAnswer={(a) => onAnswerQuestions(ask.requestId, a)} />
              )}
            </div>
            );
          })}
          {/* Room to scroll the last of the transcript clear of the footer and its top fade. Inside the content, so growing it re-pins. */}
          <div aria-hidden style={{ height: footerHeight > 0 ? footerHeight + FOOTER_FADE_PX : 0 }} />
          </SearchDisclosures>
          </DisclosureBulk>
          </DisclosureMemory>
        </div>
      </div>
      {onAddToChat && <SelectionToChat frame={frame} read={readSelection} onAdd={onAddToChat} enabled={active} bottomInset={footerHeight} />}
      {showPromptMap && (
        // Beside the scrollbar, never over it: the rail's dots take clicks and wheels the bar must get (#1287).
        <div
          className="@container/prompt-rail pointer-events-none absolute left-0 right-(--scrollbar-size)"
          style={{ top: find.bar ? 52 : 0, bottom: footerHeight }}
        >
          <PromptMap
            turns={turns}
            scroller={scroller}
            onJump={jumpTo}
            locate={readingTurn}
            footerHeight={footerHeight}
            live={live}
            progressing={progressing}
            hasPendingAsk={transcript.pendingAsks.length > 0}
            jumpSignal={jumpSignal}
          />
        </div>
      )}
      </div>
      {/* Over the transcript's foot: the 24px lip above the footer fades into the chat ground, and the footer
          itself sits on solid chat ground so banners and gaps above the composer never let scrolled text bleed through.
          It stops short of the scrollbar's gutter, so its fade never paints over the thumb at the end (#1287).
          Never taller than the chat: a short window (760×600 at 150% zoom) shrinks what stands above the composer, which
          scrolls, rather than running it up under the tab strip. Where it fits, the column changes nothing. */}
      <div ref={footerRef} className={cn("pointer-events-none absolute bottom-0 left-0 right-(--scrollbar-size) z-20 flex max-h-full flex-col justify-end [&>*]:pointer-events-auto", promptMapClearance)}>
        <div aria-hidden data-testid="chat-footer-backdrop" className="pointer-events-none! absolute inset-x-0 -top-6 bottom-0 -z-10 bg-[linear-gradient(to_bottom,transparent,var(--color-chat)_1.5rem)]" />
        {/* Above the footer, never covered by it. */}
        <div
          data-testid="latest-button-wrap"
          className={cn(
            "pointer-events-none! absolute bottom-full inset-x-0 z-10 mb-3 flex justify-center transition-[opacity,visibility]",
            promptMapClearance,
            atBottom ? "invisible opacity-0" : "opacity-100",
          )}
        >
          <Button
            size="sm"
            variant="secondary"
            aria-label={latestAriaLabel}
            title={latestAriaLabel}
            data-latest-state={latestState}
            // Solid, on the popover's opaque surface: it floats over the transcript, and text must not show through it. The
            // hover is a tint, so it is laid over that surface and does not take its place.
            className={cn(
              "gap-1.5 rounded-sm border bg-popover px-3 shadow-elevated transition-colors hover:bg-[linear-gradient(var(--surface-hover),var(--surface-hover))] hover:text-foreground",
              atBottom ? "pointer-events-none" : "pointer-events-auto",
              latestState === "pending"
                ? "border-warning/45 text-foreground"
                : latestState === "streaming" || latestState === "unread"
                  ? "border-info/40 text-foreground"
                  : "border-border-control text-muted-foreground",
            )}
            tabIndex={atBottom ? -1 : undefined}
            onClick={() => {
              follow(true);
              pinToBottom(!live);
            }}
          >
            {latestState === "pending" || latestState === "streaming" ? (
              <StatusPinwheel
                decorative
                state={latestState === "pending" ? "needs-you" : "working"}
                className="size-3"
                data-testid="latest-activity-dot"
              />
            ) : latestState === "unread" ? (
              <span aria-hidden data-testid="latest-activity-dot" className="size-1.5 shrink-0 rounded-full bg-accent" />
            ) : null}
            <ArrowDown /> Latest
            {unreadCount > 0 && (
              <span
                data-testid="latest-unread-count"
                className="rounded-sm bg-veil-raised px-1.5 py-0.5 text-support font-medium tabular-nums text-foreground"
              >
                {unreadCount} new
              </span>
            )}
          </Button>
        </div>
        <ReadingAloudBar sessionId={sessionId} tabId={tabId} />
        {activeBackgroundTasks.length > 0 && (
          <RunningTasksIndicator
            sessionId={sessionId}
            tabId={tabId}
            cwd={cwd}
            linkContext={
              !webLinksOnly && (cwd || fileSourceKey || gitSourceKey)
                ? {
                    sessionId: linkSessionId ?? sessionId,
                    cwd: cwd ?? fileRoot ?? "",
                    fileSourceKey,
                    fileRoot,
                    gitSourceKey,
                  }
                : undefined
            }
            tasks={activeBackgroundTasks}
            onOpenTask={showPanelBackgroundTask}
            onKillTask={(task) => void killBackgroundTask(task, tabId)}
            isKillingTask={isBackgroundTaskKilling}
          />
        )}
        {footer}
      </div>
    </div>
    </SentAgainContext.Provider>
    </TurnLinkContext.Provider>
  );
});

/** What a reset to the end of a turn does, in the reader's terms: its number, the later turns' numbers, the files they changed. */
/** Why each turn action a session cannot take here is off; absent ones are offered or simply not shown. */
export interface ChatActionsUnavailable {
  fork?: string;
  reset?: string;
  secondOpinion?: string;
  retryInNewChat?: string;
}

export interface ResetTarget {
  turn: number;
  removed: number[];
  files: number;
  boundary?: ResetBoundary;
  prompt?: {
    text: string;
    images?: ImageRef[];
    files?: FileRef[];
  };
}

/** `root`: the workspace; files outside it are not counted, as on the turn bar. */
export function resetTarget(turns: Turn[], index: number, boundary: ResetBoundary = "afterTurn", root?: string): ResetTarget {
  const affected = boundary === "beforeTurn" ? turns.slice(index) : turns.slice(index + 1);
  const files = new Set(affected.flatMap((t) => (t.completed ? turnFileChanges(t, root).map((change) => change.path) : [])));
  const removed = boundary === "beforeTurn"
    ? affected.map((_, i) => index + 1 + i)
    : affected.map((_, i) => index + 2 + i);
  const prompt = boundary === "beforeTurn" && turns[index]?.prompt
    ? {
        text: turns[index].prompt.text,
        images: turns[index].prompt.images,
        files: turns[index].prompt.files,
      }
    : undefined;
  return { turn: index + 1, removed, files: files.size, boundary, ...(prompt ? { prompt } : {}) };
}

/** How long the plain loading label stands before the wait is counted and Retry offered. */
const SLOW_LOAD_MS = 8_000;

function elapsedLabel(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function ExpiredDecisionNotice({ note }: { note: string }) {
  return (
    <p
      role="status"
      data-testid="expired-decision-note"
      className="mt-1.5 flex items-center gap-1.5 rounded-control px-3 py-2 text-body text-foreground bg-warning/8"
    >
      <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
      <span>{note}</span>
    </p>
  );
}

/**
 * The saved conversation on its way. A label alone at first; after a few seconds the wait is counted, with a
 * hint why it can be slow and a Retry that reads it again.
 */
function ConversationLoading({ remote = false, onRetry }: { remote?: boolean; onRetry?: () => void }) {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = now - startedAt;
  if (elapsed < SLOW_LOAD_MS) {
    // Loading is a label alone; the scene is for a conversation that really is empty.
    return (
      <p role="status" className="tx-late flex h-[40vh] min-h-[160px] items-center justify-center gap-1.5 text-support text-faint">
        <ProcessingMark tone="current" decorative className="size-3" />
        Loading the conversation…
      </p>
    );
  }
  return (
    <div role="status" className="flex h-[40vh] min-h-[160px] flex-col items-center justify-center gap-2 text-center" data-testid="chat-load-slow">
      <p className="flex items-center gap-1.5 text-support text-muted-foreground">
        <ProcessingMark tone="current" decorative className="size-3" />
        Still loading the conversation…
        <span className="tabular-nums text-faint" data-testid="chat-load-elapsed">{elapsedLabel(elapsed)}</span>
      </p>
      <p className="max-w-80 text-support text-faint">
        {remote ? "Reconnecting to the cloud VM and loading history…" : "This can take a while after the app or PC closed unexpectedly."}
      </p>
      {onRetry && <Button variant="secondary" size="sm" onClick={onRetry}>Retry</Button>}
    </div>
  );
}

/** The saved conversation could not be read: said plainly, never drawn as an empty chat. */
function ConversationLoadFailed({ error, onRetry }: { error?: string | null; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex h-[40vh] min-h-[160px] flex-col items-center justify-center gap-2 text-center" data-testid="chat-load-error">
      <p className="flex items-center gap-1.5 text-body text-foreground">
        <span aria-hidden className="flex text-warning" data-testid="chat-load-error-icon"><TriangleAlert className="size-3.5" /></span>
        Couldn't load this conversation.
      </p>
      <p className="max-w-80 text-support text-faint">Your messages are still saved. Try again in a moment.</p>
      {error?.trim() && (
        <p className="max-w-96 break-words font-mono text-code text-muted-foreground" data-testid="chat-load-error-detail">
          {error}
        </p>
      )}
      {onRetry && <Button variant="secondary" size="sm" onClick={onRetry}>Retry</Button>}
    </div>
  );
}

/** Compact history-load error shown when the chat is already active or has turns on screen. */
function InlineHistoryLoadFailed({ error, onRetry }: { error?: string | null; onRetry?: () => void }) {
  return (
    <div role="alert" className="mb-3 flex items-center gap-2 rounded-md px-3 py-2 text-body text-foreground bg-warning/8" data-testid="chat-load-error-inline">
      <span aria-hidden className="flex shrink-0 text-warning"><TriangleAlert className="size-3.5" /></span>
      <div className="min-w-0 flex-1">
        <span>Couldn't load earlier messages.</span>
        {error?.trim() && (
          <span className="ml-1.5 break-words font-mono text-muted-foreground" data-testid="chat-load-error-detail">{error}</span>
        )}
      </div>
      {onRetry && <Button variant="secondary" size="xs" className="shrink-0" onClick={onRetry}>Retry</Button>}
    </div>
  );
}

/**
 * What still runs for this session, on one line above the message box: there wherever the reader has scrolled to. Its
 * list opens upwards and scrolls by itself, and in a short window it gives up its height before the message box does.
 */
function RunningTasksIndicator({
  sessionId,
  tabId,
  cwd,
  linkContext,
  tasks,
  onOpenTask,
  onKillTask,
  isKillingTask,
}: {
  sessionId?: string;
  tabId?: string;
  cwd?: string;
  linkContext?: ChatLinkContext;
  tasks: RightPanelBackgroundTask[];
  onOpenTask?: (taskId: string) => void;
  onKillTask?: (task: RightPanelBackgroundTask) => void;
  isKillingTask?: (taskId: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [expandedTaskIds, setExpandedTaskIds] = useState<Set<string>>(() => new Set());
  const toggleTask = (taskId: string) => {
    setExpandedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };
  const count = tasks.length;
  const label = count === 1 ? "1 task running" : `${count} tasks running`;
  return (
    // The list comes after its button in the page, so Tab goes from one into the other, and is drawn above it.
    <div className="relative z-10 mx-auto flex min-h-8 w-full max-w-[var(--conversation-max-width,780px)] shrink-[999] flex-col-reverse px-6 pt-1 max-[900px]:px-4" data-testid="chat-background-tasks" role="status" aria-live="polite">
      <button
        type="button"
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        data-testid="chat-background-tasks-toggle"
        className="group/tasks -mx-2 inline-flex max-w-full min-w-0 shrink-0 items-center self-start gap-1.5 rounded-lg px-2 py-1 text-body text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <StatusPinwheel decorative state="working" className="size-3" />
        <span className="min-w-0 truncate tabular-nums">{label}</span>
        <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "-rotate-90")} />
      </button>
      {open && (
        <ul className="mb-1 max-h-[min(40vh,20rem)] min-h-0 space-y-1 overflow-y-auto overscroll-contain pl-2 text-support text-muted-foreground scrollbar-thin" data-testid="chat-background-tasks-list" data-chat-scrollbox>
          {tasks.map((task) => {
            const taskText = task.label?.trim() || task.command?.trim() || task.kind?.trim() || task.id;
            const expanded = expandedTaskIds.has(task.id);
            const killing = isKillingTask?.(task.id) ?? false;
            return (
              <li key={task.id} className="min-w-0">
                <div className="group/task-row flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    title={task.command && task.command !== taskText ? `${taskText}\n$ ${task.command}` : taskText}
                    aria-expanded={expanded}
                    data-testid={`chat-background-task-item-${task.id}`}
                    onClick={() => toggleTask(task.id)}
                    className="-ml-1.5 inline-flex min-w-0 flex-1 items-center gap-1.5 truncate rounded-md px-1.5 py-0.5 text-left font-mono text-support transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <ChevronRight
                      aria-hidden
                      className={cn("size-3 shrink-0 text-faint transition-transform duration-150", expanded && "rotate-90")}
                    />
                    <span className="min-w-0 truncate">{taskText}</span>
                    {task.command && task.command !== taskText && (
                      <span className="hidden min-w-0 truncate text-faint sm:inline">— {task.command}</span>
                    )}
                  </button>
                  {onOpenTask && (
                    <button
                      type="button"
                      data-testid={`chat-background-task-panel-${task.id}`}
                      aria-label={`Open ${taskText} in right panel`}
                      title="Open live output in right panel"
                      onClick={() => onOpenTask(task.id)}
                      className="flex size-5 shrink-0 items-center justify-center rounded text-faint opacity-75 transition-colors hover:bg-surface-hover hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <PanelRight aria-hidden className="size-3" />
                    </button>
                  )}
                  {onKillTask && (
                    <button
                      type="button"
                      data-testid={`chat-background-task-kill-${task.id}`}
                      aria-label={`Stop ${taskText}`}
                      title="Stop background task"
                      disabled={killing}
                      onClick={() => onKillTask(task)}
                      className="flex size-5 shrink-0 items-center justify-center rounded text-faint opacity-75 transition-colors hover:bg-destructive/15 hover:text-destructive hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40"
                    >
                      {killing ? <ProcessingMark size={12} tone="destructive" decorative /> : <X aria-hidden className="size-3" />}
                    </button>
                  )}
                </div>
                {expanded && (
                  <InlineBackgroundTaskOutput
                    sessionId={sessionId}
                    tabId={tabId}
                    task={task}
                    cwd={cwd}
                    linkContext={linkContext}
                    onOpenInPanel={onOpenTask ? () => onOpenTask(task.id) : undefined}
                    onKill={onKillTask ? () => onKillTask(task) : undefined}
                    killing={killing}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
