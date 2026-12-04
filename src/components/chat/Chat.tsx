import type { TurnCheckpointApi } from "@/lib/turnCheckpoints";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowDown, Loader2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { COMPACTING_LINE, type Transcript, type Turn } from "@/lib/transcript";
import type { StreamBlock } from "@/lib/agentEvents";
import { SendingMessage, TurnBlock } from "./TurnBlock";
import { PermissionCard, QuestionCard } from "./AskCards";
import { PlanCard } from "./PlanCard";
import { SecretRequestApproval } from "@/components/session/SecretRequestApproval";
import { isSecretRequestAsk } from "@/lib/secretRequests";
import { useNoticeDeferral } from "@/lib/noticeDeferral";
import { RaccoonRunner, RaccoonScene } from "@/components/raccoon/Raccoon";
import { READER_SCROLL_EVENT, scrollToInOwnScroller } from "@/lib/shellScroll";
import { elementWithId, SEEK_ANCHOR_EVENT } from "@/lib/chatLinks";
import { DisclosureBulk, DisclosureMemory, SearchDisclosures, type DisclosureBulkState, type Disclosures } from "./disclosures";
import { useChatFind } from "./ChatFind";
import { getPrefs, subscribePrefs } from "@/lib/prefs";
import { useShortcut } from "@/lib/hotkeys";
import { PromptMap } from "./PromptMap";
import { ReadingAloudBar } from "./ReadingAloudBar";
import { turnFileChanges } from "@/lib/turnChanges";
import { GoalBanner } from "./GoalBanner";

const NEAR_BOTTOM_PX = 40;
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
function topsOf(turns: Transcript["turns"], measured: Map<string, number>): number[] {
  const tops = [0];
  for (const turn of turns) tops.push(tops[tops.length - 1] + (measured.get(turn.key) ?? ESTIMATED_TURN_PX));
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
  tabId,
  checkpointTabId,
  checkpoints,
  transcript,
  active = true,
  stream,
  cwd,
  live,
  progressing = live,
  onAnswerPermission,
  onAnswerQuestions,
  onCancelAsk,
  onHandOffPlan,
  onSavePlan,
  onLeavePlanMode,
  answering,
  answerBlockedReason,
  askDetail = false,
  askMeta = null,
  takesKeys = active,
  loading = false,
  footer,
  onSendQueuedNow,
  sending = null,
  onCancelSending,
  pending,
  firstMessage,
  onSendAgain,
  onSecondOpinion,
  secondOpinionAgent,
  onFork,
  onSaveSnippet,
  turnSettings,
  onReset,
  onRetryInNewChat,
  onRetry,
  onCompact,
  unavailable,
  agent,
  onGoalCommand,
  onEditGoal,
  webLinksOnly = false,
}: {
  sessionId: string;
  tabId?: string;
  checkpointTabId?: string;
  /** Where turn cards read and review their checkpoints: the runtime's for a remote tab (#1326); this computer's when absent. */
  checkpoints?: TurnCheckpointApi;
  transcript: Transcript;
  /** A kept chat can be hidden behind another workspace view. */
  active?: boolean;
  stream: StreamBlock[];
  cwd?: string;
  live: boolean;
  progressing?: boolean;
  onAnswerPermission: (requestId: string, optionId: string, message?: string) => void | Promise<void>;
  onAnswerQuestions: (requestId: string, answers: Record<string, string>) => void | Promise<void>;
  onCancelAsk?: () => void;
  onHandOffPlan?: (plan: string) => void;
  onSavePlan?: (filename: string, content: string) => Promise<string | null>;
  onLeavePlanMode?: () => void;
  answering: boolean;
  /** Set when this reader may not answer permission requests or questions (a shared workspace's viewer). */
  answerBlockedReason?: string | null;
  /** Quote the command, file or tool a permission request is about (a shared cloud workspace). */
  askDetail?: boolean;
  /** At the end of a permission card's header: the session's permission mode and project. */
  askMeta?: string | null;
  /** This chat's view has the keys (focused and on screen): a permission card's Escape denies. */
  takesKeys?: boolean;
  /** The conversation is on its way (a cloud tab opened here for the first time): empty is not "nothing yet". */
  loading?: boolean;
  footer: React.ReactNode;
  /** Send a message queued behind the running turn now, where the backend can (local). */
  onSendQueuedNow?: (seq: number) => void;
  /** A message sent from the composer that the runtime has not recorded yet: drawn last, as sending (#727). */
  /** `files`: the names of the files attached to it (PRO-290), drawn as chips that do not open yet. */
  sending?: { text: string; images: { url: string; name?: string }[]; files?: { name: string }[]; pressedAt: number } | null;
  /** Cancel an in-flight sending message before the runtime accepts it and restore its draft. */
  onCancelSending?: () => void;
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
  /** Restrict transcript Markdown to web links only (e.g. untrusted guest sessions). */
  webLinksOnly?: boolean;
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
  const [atBottom, setAtBottom] = useState(true);
  const turns = transcript.turns;
  /** Each drawn turn's height as last measured, by key; one never drawn is taken to be `ESTIMATED_TURN_PX`. */
  const heights = useRef(new Map<string, number>());
  /** The turns drawn while the reader is off the bottom, and the scroller's height. */
  const [band, setBand] = useState({ start: 0, end: 0, height: 0 });
  const topSpacer = useRef<HTMLDivElement>(null);
  /** Each turn's top and the list's end, on the heights in `heights`: worked out again whenever one changes. */
  const tops = useRef<number[]>([0]);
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
  const find = useChatFind({ root, scroller, transcript, footerHeight });

  const follow = useCallback((on: boolean) => {
    pinned.current = on;
    setAtBottom(on);
  }, []);

  const pinToBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
  }, []);

  // Each turn's top in the list, and the list's end. A fixed estimate for
  // the turns never drawn keeps the spacer above the view from changing
  // while the view stays where it is.
  const turnTops = topsOf(turns, heights.current);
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

  /** Which turns the view needs drawn, from where it is over the list now. */
  const readView = useCallback(() => {
    const el = scroller.current;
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
    let shift = 0;
    let changed = false;
    for (const node of c.querySelectorAll<HTMLElement>(":scope > [data-turn]")) {
      const rect = node.getBoundingClientRect();
      const key = node.dataset.turn!;
      const was = heights.current.get(key);
      if (rect.height <= 0 || rect.height === was) continue;
      heights.current.set(key, rect.height);
      changed = true;
      if (rect.bottom <= box.top) shift += rect.height - (was ?? ESTIMATED_TURN_PX);
    }
    if (changed) tops.current = topsOf(turnList.current, heights.current);
    if (shift && !pinned.current) {
      el.scrollTop += shift;
      lastTop.current = el.scrollTop;
    }
    return changed;
  }, []);

  // After commits that can change turn layout, measure drawn turns and refresh the band.
  useLayoutEffect(() => {
    if (measure()) readView();
  }, [turns, start, end, sending, pending, transcript.pendingAsks.length, footerHeight, measure, readView]);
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
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0 && el.scrollTop > 0) follow(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [contenteditable]")) return;
      const up = e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home" || (e.key === " " && e.shiftKey);
      if (up && el.scrollTop > 0) follow(false);
    };
    const onReaderScroll = () => follow(false);
    const onSeek = (e: Event) => {
      const detail = (e as CustomEvent<string | { id: string; turnKey: string }>).detail;
      follow(false);
      setSeeking(typeof detail === "string" ? { id: detail } : detail);
    };
    const onPointerDown = () => {
      dragging = true;
    };
    const onPointerUp = () => {
      dragging = false;
    };
    const onScroll = () => {
      const top = el.scrollTop;
      const moved = top - lastTop.current;
      lastTop.current = top;
      const dist = el.scrollHeight - top - el.clientHeight;
      if (moved < 0 && dragging && dist >= 1) follow(false);
      else if (moved > 0 && dist < NEAR_BOTTOM_PX) follow(true);
      // Not the reader's doing (they would be unpinned by now): back to the bottom.
      else if (moved < 0 && pinned.current && dist >= 1) pinToBottom();
      readView();
    };
    const keyHost = root.current ?? el;
    el.addEventListener("wheel", onWheel, { passive: true });
    keyHost.addEventListener("keydown", onKeyDown);
    el.addEventListener(READER_SCROLL_EVENT, onReaderScroll);
    el.addEventListener(SEEK_ANCHOR_EVENT, onSeek);
    el.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("wheel", onWheel);
      keyHost.removeEventListener("keydown", onKeyDown);
      el.removeEventListener(READER_SCROLL_EVENT, onReaderScroll);
      el.removeEventListener(SEEK_ANCHOR_EVENT, onSeek);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      el.removeEventListener("scroll", onScroll);
    };
  }, [follow, pinToBottom, readView]);

  // Heights change without a commit: re-pin after layout, before paint.
  useLayoutEffect(() => {
    const el = scroller.current;
    const c = content.current;
    if (!el || !c) return;
    const ro = new ResizeObserver(() => {
      measure();
      if (pinned.current) pinToBottom();
      // The scroller gained a size (its tab came on screen) or changed it.
      readView();
    });
    ro.observe(el);
    ro.observe(c);
    return () => ro.disconnect();
  }, [pinToBottom, readView, measure]);

  // New content while pinned keeps the bottom in view.
  useLayoutEffect(() => {
    if (pinned.current) pinToBottom();
  }, [turns, stream, sending, pending, firstMessage, transcript.pendingAsks.length, transcript.compacting, footerHeight, pinToBottom]);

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

  // A prompt's mark was clicked: its turn's top under the top of the view.
  // The view goes to where the list has the turn, then settles on it exactly
  // once it is drawn and measured.
  const pendingJump = useRef<string | null>(null);
  const jumpTo = useCallback(
    (key: string) => {
      const el = scroller.current;
      const index = turnList.current.findIndex((t) => t.key === key);
      if (!el || index < 0) return;
      follow(false);
      // Instant, then settled once drawn: turns drawn on the way are measured and shift
      // scrollTop, which would stop a smooth scroll short and move its destination.
      pendingJump.current = key;
      el.scrollTop = listTop(el) + tops.current[index] - 12;
      lastTop.current = el.scrollTop;
      readView();
    },
    [follow, readView, listTop],
  );
  useLayoutEffect(() => {
    const key = pendingJump.current;
    if (!key) return;
    const el = scroller.current;
    const node = el?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(key)}"]`);
    if (!el || !node) return;
    pendingJump.current = null;
    el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    lastTop.current = el.scrollTop;
    readView();
  });
  /** The turn under the reading line, a third down the view, from the list's tops: most turns are not drawn. */
  const readingTurn = useCallback(() => {
    const el = scroller.current;
    if (!el) return 0;
    const line = el.scrollTop + el.clientHeight / 3 - listTop(el);
    return Math.max(0, Math.min(turnList.current.length - 1, firstAfter(tops.current, line) - 1));
  }, [listTop]);
  const promptMap = useSyncExternalStore(subscribePrefs, () => getPrefs().promptMap, () => getPrefs().promptMap);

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

  const working = progressing && !!transcript.workingSince && (transcript.modelRequestOpen || !stream.length);
  const streamingTool = stream.find((s) => s.kind === "tool_use" && !s.done);
  const handleResetAt = useCallback(
    (endSeq: number, turnIndex: number) => {
      onReset?.(endSeq, resetTarget(turnList.current, turnIndex));
    },
    [onReset],
  );

  return (
    <div ref={root} data-find-scope="chat" tabIndex={-1} className="relative flex min-h-0 flex-1 flex-col outline-none"
      onPointerDown={(event) => {
        // Plain transcript text is not focusable. Clicking it gives this region Cmd+F,
        // while links, controls and the composer retain their normal focus behavior.
        if (event.target instanceof Element) {
          const control = event.target.closest('a, button, input, textarea, select, [contenteditable], [tabindex]');
          if (!control || control === root.current) root.current?.focus({ preventScroll: true });
        }
      }}>
      {find.bar}
      {transcript.goal && <GoalBanner goal={transcript.goal} onCommand={onGoalCommand} onEdit={onEditGoal} />}
      <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} data-chat-scroller className="min-h-0 flex-1 overflow-y-auto overscroll-none scrollbar-visible [scrollbar-gutter:stable] [overflow-anchor:none]">
        <div ref={content} className="mx-auto w-full max-w-[780px] px-6 pb-5 pt-6">
          <DisclosureMemory value={disclosures}>
          <DisclosureBulk value={bulkDisclosures}>
          <SearchDisclosures value={find.disclosures}>
          {!turns.length && !live && !sending && !pending && !firstMessage && loading && (
            // Loading is a label alone; the scene is for a conversation that really is empty.
            <p role="status" className="flex h-[40vh] min-h-[160px] items-center justify-center gap-1.5 text-xs text-faint">
              <Loader2 className="size-3 animate-spin" aria-hidden />
              Loading the conversation…
            </p>
          )}
          {!turns.length && !live && !sending && !pending && !firstMessage && !loading && (
            <div className="flex h-[40vh] min-h-[160px] flex-col justify-end">
              <RaccoonScene />
              <p className="mt-3 text-center text-xs text-faint">Nothing here yet. Ask for something below.</p>
            </div>
          )}
          <div ref={topSpacer} data-spacer aria-hidden style={{ height: turnTops[start] }} />
          {turns.slice(start, end).map((t, i) => {
            const isLast = start + i === turns.length - 1;
            return (
              <TurnBlock
                key={t.key}
                turn={t}
                cwd={cwd}
                sessionId={sessionId}
                tabId={tabId}
                checkpointTabId={checkpointTabId}
                checkpoints={checkpoints}
                stream={isLast && live ? stream : NO_STREAM}
                working={isLast && working && !transcript.pendingAsks.length && !transcript.compacting}
                streamingTool={isLast && live ? streamingTool : undefined}
                // Only what waits behind the running turn can go now; a note left in a turn that is over cannot (#551).
                onSendQueuedNow={live && t.live ? onSendQueuedNow : undefined}
                onSendAgain={live ? onSendAgain : undefined}
                onSecondOpinion={onSecondOpinion}
                secondOpinionAgent={secondOpinionAgent}
                onFork={onFork}
                onSaveSnippet={onSaveSnippet}
                turnFallback={turnFallback}
                onResetAt={!isLast && !live && !sending && onReset ? handleResetAt : undefined}
                turnIndex={start + i}
                workingSince={isLast ? transcript.workingSince : undefined}
                // A failed last turn can go again: its prompt, sent as a new message.
                onRetry={isLast && !t.live && !sending ? onRetry : undefined}
                onRetryInNewChat={isLast && !sending ? onRetryInNewChat : undefined}
                onCompact={isLast && !sending ? onCompact : undefined}
                forkUnavailable={unavailable?.fork}
                resetUnavailable={!isLast && !live && !sending ? unavailable?.reset : undefined}
                secondOpinionUnavailable={unavailable?.secondOpinion}
                retryInNewChatUnavailable={isLast && !sending ? unavailable?.retryInNewChat : undefined}
                agent={agent}
                webLinksOnly={webLinksOnly}
              />
            );
          })}
          <div data-spacer aria-hidden style={{ height: turnTops[turns.length] - turnTops[end] }} />
          {firstMessage}
          {sending && <SendingMessage message={sending} cwd={cwd} onCancel={onCancelSending} />}
          {pending}
          {transcript.compacting && (
            <div className="mb-3.5 inline-flex items-center gap-1.5 tx-status-pill tx-pill-working text-xs">
              <span className="text-shimmer">{COMPACTING_LINE}</span>
            </div>
          )}
          {transcript.retry && progressing && (
            <div className="mb-3.5 inline-flex items-center gap-1.5 tx-status-pill tx-pill-waiting text-xs">
              Retrying ({transcript.retry.attempt}/{transcript.retry.maxRetries})
              {transcript.retry.reason ? ` · ${transcript.retry.reason}` : ""}
            </div>
          )}
          {transcript.pendingAsks.map((ask) => (
            <div key={ask.requestId} className="mb-3.5">
              {ask.kind === "permission" && ask.toolName === "ExitPlanMode" ? (
                <PlanCard
                  ask={ask}
                  busy={answering}
                  blockedReason={answerBlockedReason}
                  meta={askMeta}
                  takesKeys={takesKeys}
                  linkContext={cwd ? { sessionId, cwd } : undefined}
                  onAnswer={(o, msg) => onAnswerPermission(ask.requestId, o, msg)}
                  onHandOff={onHandOffPlan}
                  onSavePlan={onSavePlan}
                  onLeavePlanMode={onLeavePlanMode}
                />
              ) : isSecretRequestAsk(ask) ? (
                <SecretRequestApproval
                  ask={ask}
                  busy={answering}
                  blockedReason={answerBlockedReason}
                  meta={askMeta}
                  onAnswer={(o) => onAnswerPermission(ask.requestId, o)}
                />
              ) : ask.kind === "permission" ? (
                <PermissionCard ask={ask} busy={answering} blockedReason={answerBlockedReason} showDetail={askDetail} meta={askMeta} takesKeys={takesKeys} onAnswer={(o) => void onAnswerPermission(ask.requestId, o)} />
              ) : (
                <QuestionCard ask={ask} busy={answering} blockedReason={answerBlockedReason} takesKeys={takesKeys} onCancel={onCancelAsk} onAnswer={(a) => onAnswerQuestions(ask.requestId, a)} />
              )}
            </div>
          ))}
          {/* Room to scroll the last of the transcript out from under the footer. Inside the content, so growing it re-pins. */}
          <div aria-hidden style={{ height: footerHeight }} />
          </SearchDisclosures>
          </DisclosureBulk>
          </DisclosureMemory>
        </div>
      </div>
      {promptMap && (
        // Beside the scrollbar, never over it: the rail's marks take clicks and wheels the bar must get (#1287).
        <div className="pointer-events-none absolute top-0 left-0 right-(--scrollbar-size)" style={{ bottom: footerHeight }}>
          <PromptMap turns={turns} scroller={scroller} onJump={jumpTo} locate={readingTurn} />
        </div>
      )}
      </div>
      {/* Over the transcript's foot: what scrolls down passes behind the see-through composer, fading into the chat as it goes.
          It stops short of the scrollbar's gutter, so its fade never paints over the thumb at the end (#1287).
          Never taller than the chat: a short window (760×600 at 150% zoom) shrinks what stands above the composer, which
          scrolls, rather than running it up under the tab strip. Where it fits, the column changes nothing. */}
      <div ref={footerRef} className="pointer-events-none absolute bottom-0 left-0 right-(--scrollbar-size) z-10 flex max-h-full flex-col justify-end [&>*]:pointer-events-auto">
        <div aria-hidden className="pointer-events-none! absolute inset-x-0 -top-6 bottom-0 -z-10 bg-[linear-gradient(to_bottom,transparent,var(--color-chat)_70%)]" />
        {/* Above the composer, never behind it: the composer is see-through. */}
        <div
          className={cn(
            "pointer-events-none absolute bottom-full left-1/2 z-10 mb-3 -translate-x-1/2 transition-[opacity,visibility]",
            atBottom ? "invisible opacity-0" : "opacity-100",
          )}
        >
          <Button
            size="sm"
            variant="secondary"
            // Solid, on the popover's opaque surface: it floats over the transcript, and text must not show through it.
            className="pointer-events-auto gap-1.5 rounded-full border border-border-control bg-popover px-3 text-muted-foreground shadow-elevated transition-colors hover:bg-surface-hover hover:text-foreground"
            tabIndex={atBottom ? -1 : undefined}
            onClick={() => {
              follow(true);
              pinToBottom(!live);
            }}
          >
            <ArrowDown /> Latest
          </Button>
        </div>
        <RaccoonRunner active={progressing} obstacle={!atBottom} />
        <ReadingAloudBar sessionId={sessionId} tabId={tabId} />
        {footer}
      </div>
    </div>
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
}

export function resetTarget(turns: Turn[], index: number): ResetTarget {
  const later = turns.slice(index + 1);
  const files = new Set(later.flatMap((t) => (t.completed ? turnFileChanges(t).map((change) => change.path) : [])));
  return { turn: index + 1, removed: later.map((_, i) => index + 2 + i), files: files.size };
}
