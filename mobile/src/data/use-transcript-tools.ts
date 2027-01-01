import { audioMediaTypeForExtension, mediaExtensionForMime } from "./media-types";
import { MEDIA_BLOCK_BYTES, mediaCacheExists, startMediaStream, type MediaStream } from "./media-stream";
/**
 * Data hooks and pure helpers for PRO-631 Transcript Tools & Checkpoints:
 * - In-chat search hit matcher & prev/next navigator (`buildTranscriptSearchHits`, `useChatFind`)
 * - Prompt map builder (`buildPromptMap`, `usePromptMap`)
 * - Ephemeral `SideQuestion` controller (`useSideQuestion`, `buildSideQuestionContext`)
 * - Turn checkpoints + undo/keep/restore/previewReset/resetChat/fork controller (`useTurnCheckpoints`)
 * - Lazy `session.mediaPreview` loader with path-confinement & wire-limit guard (`useMediaPreviewLoader`)
 *
 * All host RPCs are capability-gated on `sync.capabilities.transcriptTools === 1`,
 * and mutating actions are strictly Driver-gated (`canDrive`).
 */
import { Buffer } from "buffer";
import { documentLinkPath, isChatMediaToken, isSessionMediaPath } from "./media-path";
import * as Crypto from "expo-crypto";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentEvent } from "@terminalx/portable/events";
import { withoutStatusBlock } from "@terminalx/portable/transcript";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { readRemoteFile, remoteFilePath, RemotePathError } from "@terminalx/portable/workspaceFiles";
import type {
  ControlResult,
  DeviceScope,
  ForkInto,
  ForkSessionResult,
  HostApi,
  MediaPreviewResult,
  ResetBoundary,
  ResetChatInput,
  ResetChatPreviewResult,
  ResetChatResult,
  SideQuestionAnswer,
  SideQuestionResult,
  TurnCheckpointSummary,
  TurnRestoreResult,
  TurnUndoResult,
} from "./host-api";

export const TRANSCRIPT_TOOLS_UNAVAILABLE_MESSAGE = "Update TerminalX on this computer to use transcript tools and checkpoints from your phone.";
export const TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE = "This paired device is view-only and cannot run side questions, checkpoints, resets, or forks.";
export const MAX_TRANSCRIPT_SEARCH_HITS = 5_000;
export const DEFAULT_SIDE_QUESTION_CONTEXT_CHARS = 12_000;
export const MAX_MEDIA_PREVIEW_CACHE_ENTRIES = 32;
export const MAX_CONCURRENT_MEDIA_LOADS = 2;
export const MAX_CONCURRENT_THUMBNAIL_LOADS = 2;

// ---------------------------------------------------------------------------
// In-Chat Search Hit Matcher & Navigator (`ChatFind`)
// ---------------------------------------------------------------------------

export type TranscriptHitKind = "prompt" | "assistant" | "reasoning" | "tool" | "error";

export interface TranscriptSearchHit {
  /** Stable key for React/FlatList rendering. */
  id: string;
  eventId: string;
  seq: number;
  /** 0-based turn index (incremented on each non-subagent `user_message`). */
  turnIndex: number;
  kind: TranscriptHitKind;
  /** Normalized searchable text of the matched event segment. */
  text: string;
  /** Inclusive match start index inside `text`. */
  from: number;
  /** Exclusive match end index inside `text`. */
  to: number;
  /** 0-based occurrence index inside this event segment. */
  occurrence: number;
  /** Compact excerpt surrounding the match for mobile search result previews. */
  snippet: string;
}

export interface TranscriptSearchOptions {
  matchCase?: boolean;
  includeToolOutput?: boolean;
  maxHits?: number;
}

function normalizeWhitespace(text: string): string {
  return text.split(/\s+/).join(" ");
}

function buildExcerpt(text: string, from: number, to: number, radius = 36): string {
  const start = Math.max(0, from - radius);
  const end = Math.min(text.length, to + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function escapeLiteralRegex(query: string, matchCase: boolean): RegExp | null {
  const normalized = normalizeWhitespace(query).trim();
  if (!normalized) return null;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, matchCase ? "gu" : "giu");
}

function extractSearchableSegments(
  event: AgentEvent,
  includeToolOutput: boolean,
): { part: string; kind: TranscriptHitKind; text: string }[] {
  const payload = event.payload as Record<string, unknown>;
  const type = typeof payload?.type === "string" ? payload.type : "";
  switch (type) {
    case "user_message":
      return typeof payload.text === "string" && payload.text.trim()
        ? [{ part: "prompt", kind: "prompt", text: normalizeWhitespace(payload.text) }]
        : [];
    case "assistant_text":
    case "text": {
      if (typeof payload.text !== "string") return [];
      const visible = withoutStatusBlock(payload.text);
      return visible.trim()
        ? [{ part: "assistant", kind: "assistant", text: normalizeWhitespace(visible) }]
        : [];
    }
    case "assistant_reasoning":
    case "thinking":
      return typeof payload.text === "string" && payload.text.trim()
        ? [{ part: "reasoning", kind: "reasoning", text: normalizeWhitespace(payload.text) }]
        : [];
    case "tool_call": {
      if (!includeToolOutput) return [];
      const pieces: string[] = [];
      if (typeof payload.name === "string") pieces.push(payload.name);
      if (typeof payload.command === "string") pieces.push(payload.command);
      if (typeof payload.input === "string") pieces.push(payload.input);
      const joined = normalizeWhitespace(pieces.join(" ")).trim();
      return joined ? [{ part: "tool_call", kind: "tool", text: joined }] : [];
    }
    case "tool_result": {
      if (!includeToolOutput) return [];
      const result = payload.result as { text?: unknown } | undefined;
      const text = typeof result?.text === "string" ? result.text : (typeof payload.text === "string" ? payload.text : "");
      return text.trim() ? [{ part: "tool_result", kind: "tool", text: normalizeWhitespace(text) }] : [];
    }
    case "shell_output": {
      if (!includeToolOutput) return [];
      const combined = [payload.command, payload.stdout, payload.stderr]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .join(" ");
      return combined ? [{ part: "shell", kind: "tool", text: normalizeWhitespace(combined) }] : [];
    }
    case "turn_completed": {
      const out: { part: string; kind: TranscriptHitKind; text: string }[] = [];
      if (payload.status !== "ok" && typeof payload.finalText === "string") {
        const visible = withoutStatusBlock(payload.finalText);
        if (visible.trim()) out.push({ part: "failure", kind: "error", text: normalizeWhitespace(visible) });
      }
      if (typeof payload.detail === "string" && payload.detail.trim()) {
        out.push({ part: "failure_detail", kind: "error", text: normalizeWhitespace(payload.detail) });
      }
      return out;
    }
    case "error": {
      const text = typeof payload.message === "string" ? payload.message : (typeof payload.text === "string" ? payload.text : "");
      return text.trim() ? [{ part: "error", kind: "error", text: normalizeWhitespace(text) }] : [];
    }
    default:
      return [];
  }
}

/**
 * Search a mobile `AgentEvent[]` transcript with literal (non-regex) matching,
 * optional case sensitivity and tool-output toggle, capped at `MAX_TRANSCRIPT_SEARCH_HITS`.
 */
export function buildTranscriptSearchHits(
  events: readonly AgentEvent[],
  query: string,
  options: TranscriptSearchOptions = {},
): TranscriptSearchHit[] {
  const matchCase = options.matchCase === true;
  const includeToolOutput = options.includeToolOutput !== false;
  const maxHits = Math.max(1, options.maxHits ?? MAX_TRANSCRIPT_SEARCH_HITS);
  const regex = escapeLiteralRegex(query, matchCase);
  if (!regex) return [];

  const hits: TranscriptSearchHit[] = [];
  let turnIndex = -1;

  for (const event of events) {
    if (!event.subagent && event.payload.type === "user_message") {
      turnIndex += 1;
    }
    const segments = extractSearchableSegments(event, includeToolOutput);
    for (const seg of segments) {
      let occurrence = 0;
      for (const match of seg.text.matchAll(regex)) {
        const from = match.index ?? 0;
        const to = from + match[0].length;
        hits.push({
          id: `${event.id}:${seg.part}:${occurrence}`,
          eventId: event.id,
          seq: event.seq,
          turnIndex: Math.max(0, turnIndex),
          kind: seg.kind,
          text: seg.text,
          from,
          to,
          occurrence,
          snippet: buildExcerpt(seg.text, from, to),
        });
        occurrence += 1;
        if (hits.length >= maxHits) return hits;
      }
    }
  }

  return hits;
}

export interface ChatFindController {
  open: boolean;
  setOpen(open: boolean): void;
  query: string;
  setQuery(query: string): void;
  matchCase: boolean;
  setMatchCase(matchCase: boolean): void;
  includeToolOutput: boolean;
  setIncludeToolOutput(include: boolean): void;
  hits: TranscriptSearchHit[];
  activeIndex: number;
  activeHit: TranscriptSearchHit | null;
  /** Compact status label (`"3 / 12"`, `"No matches"`, or `""` when query is empty). */
  counterLabel: string;
  next(): void;
  prev(): void;
  jumpTo(index: number): void;
  clear(): void;
}

const EMPTY_SEARCH_HITS: TranscriptSearchHit[] = [];

export function useChatFind(events: readonly AgentEvent[]): ChatFindController {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [matchCase, setMatchCaseState] = useState(false);
  const [includeToolOutput, setIncludeToolOutputState] = useState(true);
  const [selected, setSelected] = useState(0);

  // Skip scanning all transcript events on every streaming tick while the Find bar is closed.
  const hits = useMemo(
    () => (open && query.trim() ? buildTranscriptSearchHits(events, query, { matchCase, includeToolOutput }) : EMPTY_SEARCH_HITS),
    [open, events, query, matchCase, includeToolOutput],
  );

  const activeIndex = hits.length > 0 ? Math.min(selected, hits.length - 1) : -1;
  const activeHit = activeIndex >= 0 ? hits[activeIndex] : null;

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    setSelected(0);
  }, []);

  const setMatchCase = useCallback((next: boolean) => {
    setMatchCaseState(next);
    setSelected(0);
  }, []);

  const setIncludeToolOutput = useCallback((next: boolean) => {
    setIncludeToolOutputState(next);
    setSelected(0);
  }, []);

  const next = useCallback(() => {
    if (!hits.length) return;
    setSelected((prev) => (prev + 1) % hits.length);
  }, [hits.length]);

  const prev = useCallback(() => {
    if (!hits.length) return;
    setSelected((prevIndex) => (prevIndex - 1 + hits.length) % hits.length);
  }, [hits.length]);

  const jumpTo = useCallback((index: number) => {
    if (!hits.length) return;
    setSelected(Math.max(0, Math.min(hits.length - 1, Math.floor(index))));
  }, [hits.length]);

  const clear = useCallback(() => {
    setQueryState("");
    setSelected(0);
  }, []);

  const counterLabel = useMemo(() => {
    if (!open || !query.trim()) return "";
    if (!hits.length) return "No matches";
    const capped = hits.length >= MAX_TRANSCRIPT_SEARCH_HITS ? "+" : "";
    return `${activeIndex + 1} / ${hits.length}${capped}`;
  }, [open, query, hits.length, activeIndex]);

  return useMemo(
    () => ({
      open,
      setOpen,
      query,
      setQuery,
      matchCase,
      setMatchCase,
      includeToolOutput,
      setIncludeToolOutput,
      hits,
      activeIndex,
      activeHit,
      counterLabel,
      next,
      prev,
      jumpTo,
      clear,
    }),
    [
      open,
      query,
      setQuery,
      matchCase,
      setMatchCase,
      includeToolOutput,
      setIncludeToolOutput,
      hits,
      activeIndex,
      activeHit,
      counterLabel,
      next,
      prev,
      jumpTo,
      clear,
    ],
  );
}

// ---------------------------------------------------------------------------
// Prompt map Builder (`buildPromptMap`, `usePromptMap`)
// ---------------------------------------------------------------------------

export type PromptTurnStatus = "idle" | "running" | "pending" | "error";

export interface PromptMapEntry {
  /** 1-based user turn number. */
  number: number;
  eventId: string;
  seq: number;
  text: string;
  /** Compact single-line preview (max 120 chars). */
  preview: string;
  timestamp: string;
  status: PromptTurnStatus;
  checkpoint: TurnCheckpointSummary | null;
}

export interface BuildPromptMapOptions {
  /** True when the active tab currently has an in-progress turn. */
  isRunning?: boolean;
  /** True when the active tab is waiting for permission or an agent question answer. */
  hasPendingAsk?: boolean;
  /** Optional turn checkpoints to attach by prompt `seq`. */
  checkpoints?: readonly TurnCheckpointSummary[];
  /**
   * When `false`, skips scanning `events` until the Prompt map sheet (or Find) opens.
   * Defaults to `true` so callers without visibility gating remain unchanged.
   */
  open?: boolean;
}

function truncatePreview(text: string, limit = 120): string {
  const singleLine = normalizeWhitespace(text).trim();
  if (singleLine.length <= limit) return singleLine;
  return `${singleLine.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * Build a Prompt map list from `AgentEvent[]`, one entry per top-level user prompt,
 * with derived turn status (`idle | running | pending | error`) and matched checkpoint metadata.
 */
export function buildPromptMap(
  events: readonly AgentEvent[],
  options: BuildPromptMapOptions = {},
): PromptMapEntry[] {
  const { isRunning = false, hasPendingAsk = false, checkpoints = [] } = options;
  const checkpointBySeq = new Map<number, TurnCheckpointSummary>();
  for (const cp of checkpoints) {
    checkpointBySeq.set(cp.seq, cp);
  }

  interface RawTurn {
    event: AgentEvent;
    text: string;
    completedStatus: string | null;
    hasError: boolean;
  }

  const rawTurns: RawTurn[] = [];
  for (const event of events) {
    if (event.subagent) continue;
    const payload = event.payload as Record<string, unknown>;
    if (payload.type === "user_message" && typeof payload.text === "string" && payload.text.trim()) {
      rawTurns.push({
        event,
        text: payload.text.trim(),
        completedStatus: null,
        hasError: false,
      });
    } else if (rawTurns.length > 0) {
      const current = rawTurns[rawTurns.length - 1];
      if (payload.type === "turn_completed" && typeof payload.status === "string") {
        current.completedStatus = payload.status;
      } else if (payload.type === "error") {
        current.hasError = true;
      }
    }
  }

  const lastIndex = rawTurns.length - 1;
  return rawTurns.map((turn, idx): PromptMapEntry => {
    const isLast = idx === lastIndex;
    let status: PromptTurnStatus = "idle";
    if (isLast && hasPendingAsk) {
      status = "pending";
    } else if (isLast && isRunning && turn.completedStatus === null) {
      status = "running";
    } else if (turn.completedStatus && turn.completedStatus !== "ok" && turn.completedStatus !== "aborted") {
      status = "error";
    } else if (turn.completedStatus === null && turn.hasError) {
      status = "error";
    }

    return {
      number: idx + 1,
      eventId: turn.event.id,
      seq: turn.event.seq,
      text: turn.text,
      preview: truncatePreview(turn.text),
      timestamp: turn.event.messageTs ?? turn.event.ts,
      status,
      checkpoint: checkpointBySeq.get(turn.event.seq) ?? null,
    };
  });
}

const EMPTY_PROMPT_MAP: PromptMapEntry[] = [];

/** Count top-level user prompts matching `buildPromptMap`, evaluated on demand when the menu opens. */
export function countPromptTurns(events: readonly AgentEvent[]): number {
  let count = 0;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.subagent) continue;
    const payload = event.payload as Record<string, unknown>;
    if (payload.type === "user_message" && typeof payload.text === "string" && payload.text.trim()) {
      count += 1;
    }
  }
  return count;
}

/** Find the latest top-level user prompt `seq` from the tail of `events` on demand. */
export function latestPromptTurnSeq(events: readonly AgentEvent[]): number | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.subagent) continue;
    const payload = event.payload as Record<string, unknown>;
    if (payload.type === "user_message" && typeof payload.text === "string" && payload.text.trim()) {
      return event.seq;
    }
  }
  return null;
}

export function usePromptMap(events: readonly AgentEvent[], options: BuildPromptMapOptions = {}) {
  const { isRunning, hasPendingAsk, checkpoints, open = true } = options;
  const entries = useMemo(
    () => (open ? buildPromptMap(events, { isRunning, hasPendingAsk, checkpoints }) : EMPTY_PROMPT_MAP),
    [open, events, isRunning, hasPendingAsk, checkpoints],
  );
  return useMemo(
    () => ({
      entries,
      /** Desktop shows the prompt map rail once a conversation has at least 2 prompts. */
      hasMap: entries.length >= 2,
      count: entries.length,
    }),
    [entries],
  );
}

// ---------------------------------------------------------------------------
// Capability + Scope Helper
// ---------------------------------------------------------------------------

function useTranscriptToolsCapability(api: HostApi | null | undefined, deviceScope?: DeviceScope | null) {
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(!!api);

  const canDrive = deviceScope !== undefined ? deviceScope === "driver" : resolvedCanDrive;

  useEffect(() => {
    if (!api) {
      setSupported(false);
      setResolvedCanDrive(false);
      setChecking(false);
      return;
    }
    let cancelled = false;
    const refresh = async () => {
      setChecking(true);
      try {
        const [hasTools, drive] = await Promise.all([
          api.hasTranscriptTools().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasTools);
        setResolvedCanDrive(drive);
      } finally {
        if (!cancelled) setChecking(false);
      }
    };
    void refresh();
    const unsub = api.onFeaturesChanged(() => {
      void refresh();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [api, deviceScope]);

  return { supported, canDrive, checking };
}

// ---------------------------------------------------------------------------
// Ephemeral `SideQuestion` Controller (`sideQuestion.ask` / `sideQuestion.cancel`)
// ---------------------------------------------------------------------------

export type SideQuestionStatus = "idle" | "asking" | "answered" | "error";

export interface SideQuestionMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  harness?: string;
  model?: string;
  durationMs?: number;
}

/**
 * Build a bounded read-only context summary from recent transcript events and
 * prior ephemeral side-question messages (never mutates main thread).
 */
export function buildSideQuestionContext(
  events: readonly AgentEvent[],
  priorMessages: readonly SideQuestionMessage[] = [],
  maxChars = DEFAULT_SIDE_QUESTION_CONTEXT_CHARS,
): string | undefined {
  const turnLines: string[] = [];
  for (const event of events) {
    if (event.subagent) continue;
    const payload = event.payload as Record<string, unknown>;
    if (payload.type === "user_message" && typeof payload.text === "string" && payload.text.trim()) {
      turnLines.push(`User: ${payload.text.trim()}`);
    } else if (
      (payload.type === "assistant_text" || payload.type === "text")
      && typeof payload.text === "string"
    ) {
      const visible = withoutStatusBlock(payload.text).trim();
      if (visible) turnLines.push(`Assistant: ${visible}`);
    }
  }

  const sections: string[] = [];
  if (turnLines.length > 0) {
    // Keep the most recent turns first when truncating.
    const recent = turnLines.slice(-16);
    sections.push(`Recent session turns:\n${recent.join("\n")}`);
  }
  if (priorMessages.length > 0) {
    const prior = priorMessages.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text}`);
    sections.push(`Prior side-question exchange:\n${prior.join("\n")}`);
  }
  if (!sections.length) return undefined;

  const combined = sections.join("\n\n").trim();
  if (combined.length <= maxChars) return combined;
  if (maxChars <= 1) return "…";
  return `${combined.slice(0, maxChars - 1).trimEnd()}…`;
}

export interface SideQuestionController {
  supported: boolean;
  canDrive: boolean;
  canAsk: boolean;
  status: SideQuestionStatus;
  messages: SideQuestionMessage[];
  activeRequestId: string | null;
  lastAnswer: SideQuestionAnswer | null;
  error: string | null;
  ask(question: string, options?: { model?: string | null; contextSummary?: string | null }): Promise<SideQuestionResult>;
  cancel(): Promise<void>;
  clear(): void;
}

export function useSideQuestion(
  api: HostApi | null | undefined,
  sessionId: string | null,
  tabId: string | null,
  options: { events?: readonly AgentEvent[]; deviceScope?: DeviceScope | null; maxContextChars?: number } = {},
): SideQuestionController {
  const { events = [], deviceScope, maxContextChars = DEFAULT_SIDE_QUESTION_CONTEXT_CHARS } = options;
  const { supported, canDrive } = useTranscriptToolsCapability(api, deviceScope);

  const [status, setStatus] = useState<SideQuestionStatus>("idle");
  const [messages, setMessages] = useState<SideQuestionMessage[]>([]);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [lastAnswer, setLastAnswer] = useState<SideQuestionAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeIdRef = useRef<string | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const eventsRef = useRef(events);
  eventsRef.current = events;

  // Cancel any in-flight side question on unmount or tab switch.
  useEffect(() => {
    return () => {
      const id = activeIdRef.current;
      activeIdRef.current = null;
      if (id && api) {
        void api.cancelSideQuestion(id).catch(() => undefined);
      }
    };
  }, [api, sessionId, tabId]);

  const ask = useCallback(
    async (
      rawQuestion: string,
      askOptions: { model?: string | null; contextSummary?: string | null } = {},
    ): Promise<SideQuestionResult> => {
      if (!api || !supported || !sessionId || !tabId) {
        setError(TRANSCRIPT_TOOLS_UNAVAILABLE_MESSAGE);
        setStatus("error");
        return { ok: false, message: TRANSCRIPT_TOOLS_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (!canDrive) {
        setError(TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE);
        setStatus("error");
        return { ok: false, message: TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      const question = rawQuestion.trim();
      if (!question) {
        const message = "Type a side question first.";
        setError(message);
        return { ok: false, message, code: "invalid_params" };
      }

      // Cancel any previous in-flight side question before starting a new one.
      if (activeIdRef.current) {
        const previousId = activeIdRef.current;
        void api.cancelSideQuestion(previousId).catch(() => undefined);
      }

      const requestId = `sq-${Crypto.randomUUID()}`;
      activeIdRef.current = requestId;
      setActiveRequestId(requestId);
      setStatus("asking");
      setError(null);

      const prior = messagesRef.current;
      const contextSummary =
        askOptions.contextSummary !== undefined
          ? askOptions.contextSummary
          : buildSideQuestionContext(eventsRef.current, prior, maxContextChars) ?? null;

      const userMsg: SideQuestionMessage = {
        id: `${requestId}:u`,
        role: "user",
        text: question,
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, userMsg]);

      try {
        const result = await api.askSideQuestion({
          sessionId,
          tabId,
          question,
          ...(contextSummary !== null ? { contextSummary } : {}),
          ...(askOptions.model !== undefined ? { model: askOptions.model } : {}),
          requestId,
        });

        // Dropped because cancelled or superseded by a newer question.
        if (activeIdRef.current !== requestId) {
          return { ok: false, message: "Side question was cancelled.", code: "cancelled" };
        }

        activeIdRef.current = null;
        setActiveRequestId(null);

        if (!result.ok) {
          setStatus("error");
          setError(result.message);
          return result;
        }

        const assistantMsg: SideQuestionMessage = {
          id: `${requestId}:a`,
          role: "assistant",
          text: result.response.answer,
          createdAt: Date.now(),
          harness: result.response.harness,
          model: result.response.model,
          durationMs: result.response.durationMs,
        };
        setMessages((prev) => [...prev, assistantMsg]);
        setLastAnswer(result.response);
        setStatus("answered");
        return result;
      } catch (cause) {
        if (activeIdRef.current !== requestId) {
          return { ok: false, message: "Side question was cancelled.", code: "cancelled" };
        }
        activeIdRef.current = null;
        setActiveRequestId(null);
        const message = cause instanceof Error ? cause.message : "Side question failed.";
        setStatus("error");
        setError(message);
        return { ok: false, message };
      }
    },
    [api, supported, canDrive, sessionId, tabId, maxContextChars],
  );

  const cancel = useCallback(async () => {
    const id = activeIdRef.current;
    activeIdRef.current = null;
    setActiveRequestId(null);
    setStatus(messagesRef.current.length ? "answered" : "idle");
    if (id && api) {
      await api.cancelSideQuestion(id).catch(() => undefined);
    }
  }, [api]);

  const clear = useCallback(() => {
    const id = activeIdRef.current;
    activeIdRef.current = null;
    setActiveRequestId(null);
    setMessages([]);
    setLastAnswer(null);
    setError(null);
    setStatus("idle");
    if (id && api) {
      void api.cancelSideQuestion(id).catch(() => undefined);
    }
  }, [api]);

  return {
    supported,
    canDrive,
    canAsk: supported && canDrive,
    status,
    messages,
    activeRequestId,
    lastAnswer,
    error,
    ask,
    cancel,
    clear,
  };
}

// ---------------------------------------------------------------------------
// Turn Checkpoints + Undo / Keep / Restore / Reset / Fork Controller
// ---------------------------------------------------------------------------

export interface TurnCheckpointsController {
  supported: boolean;
  canDrive: boolean;
  canMutate: boolean;
  checkpoints: TurnCheckpointSummary[];
  checkpointsBySeq: Map<number, TurnCheckpointSummary>;
  loading: boolean;
  busy: boolean;
  error: string | null;
  clearError(): void;
  refresh(): Promise<TurnCheckpointSummary[]>;
  undoTurn(seq: number, confirmed?: string | null): Promise<TurnUndoResult>;
  keepTurn(seq: number): Promise<ControlResult>;
  restoreUndo(seq: number, confirmed?: string | null): Promise<TurnRestoreResult>;
  previewReset(endSeq: number, boundary?: ResetBoundary): Promise<ResetChatPreviewResult>;
  resetChat(input?: ResetChatInput): Promise<ResetChatResult>;
  fork(into: ForkInto, atSeq?: number | null): Promise<ForkSessionResult>;
}

export function useTurnCheckpoints(
  api: HostApi | null | undefined,
  sessionId: string | null,
  tabId: string | null,
  options: { deviceScope?: DeviceScope | null; autoLoad?: boolean; onTranscriptMutated?: () => void } = {},
): TurnCheckpointsController {
  const { deviceScope, autoLoad = true, onTranscriptMutated } = options;
  const { supported, canDrive } = useTranscriptToolsCapability(api, deviceScope);

  const [checkpoints, setCheckpoints] = useState<TurnCheckpointSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<TurnCheckpointSummary[]> => {
    if (!api || !supported || !sessionId || !tabId) {
      setCheckpoints([]);
      return [];
    }
    setLoading(true);
    try {
      const list = await api.turnCheckpoints(sessionId, tabId);
      setCheckpoints(list);
      setError(null);
      return list;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load turn checkpoints.");
      return [];
    } finally {
      setLoading(false);
    }
  }, [api, supported, sessionId, tabId]);

  useEffect(() => {
    if (autoLoad && supported && sessionId && tabId) {
      void refresh();
    } else if (!supported || !sessionId || !tabId) {
      setCheckpoints([]);
    }
  }, [autoLoad, supported, sessionId, tabId, refresh]);

  const checkDriverGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !supported || !sessionId || !tabId) {
      return { ok: false, message: TRANSCRIPT_TOOLS_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, supported, canDrive, sessionId, tabId]);

  const undoTurn = useCallback(
    async (seq: number, confirmed?: string | null): Promise<TurnUndoResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { ok: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.undoTurn(sessionId!, tabId!, seq, confirmed);
        if (!res.ok) {
          setError(res.message);
        } else if (res.undone) {
          await refresh();
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not undo turn.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, tabId, checkDriverGate, refresh],
  );

  const keepTurn = useCallback(
    async (seq: number): Promise<ControlResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.keepTurn(sessionId!, tabId!, seq);
        if (res.done) {
          setCheckpoints((prev) => prev.map((cp) => (cp.seq === seq ? { ...cp, reviewed: true } : cp)));
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not keep turn.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, tabId, checkDriverGate],
  );

  const restoreUndo = useCallback(
    async (seq: number, confirmed?: string | null): Promise<TurnRestoreResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { ok: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.restoreUndo(sessionId!, tabId!, seq, confirmed);
        if (!res.ok) {
          setError(res.message);
        } else if (res.restored) {
          await refresh();
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not restore undone turn.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, tabId, checkDriverGate, refresh],
  );

  const previewReset = useCallback(
    async (endSeq: number, boundary?: ResetBoundary): Promise<ResetChatPreviewResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { ok: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.previewResetChat(sessionId!, tabId!, endSeq, boundary);
        if (!res.ok) setError(res.message);
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not preview chat reset.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, tabId, checkDriverGate],
  );

  const resetChat = useCallback(
    async (input?: ResetChatInput): Promise<ResetChatResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.resetChat(sessionId!, tabId!, input);
        if (res.done) {
          onTranscriptMutated?.();
          await refresh();
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not reset chat.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, tabId, checkDriverGate, onTranscriptMutated, refresh],
  );

  const fork = useCallback(
    async (into: ForkInto, atSeq?: number | null): Promise<ForkSessionResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.forkSession(sessionId!, tabId!, into, atSeq);
        if (!res.done) setError(res.message);
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not fork conversation.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, tabId, checkDriverGate],
  );

  const checkpointsBySeq = useMemo(() => {
    const map = new Map<number, TurnCheckpointSummary>();
    for (const cp of checkpoints) map.set(cp.seq, cp);
    return map;
  }, [checkpoints]);

  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    canDrive,
    canMutate: supported && canDrive,
    checkpoints,
    checkpointsBySeq,
    loading,
    busy: pendingCount > 0,
    error,
    clearError,
    refresh,
    undoTurn,
    keepTurn,
    restoreUndo,
    previewReset,
    resetChat,
    fork,
  };
}

// ---------------------------------------------------------------------------
// Lazy `session.mediaPreview` Loader with Path-Confinement & Wire-Limit Guard
// ---------------------------------------------------------------------------

/** Validate that a media preview path is strictly worktree-relative before calling the host. */
export function isSafeWorktreeRelativePath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  const segments = trimmed.split(/[\\/]+/);
  return !segments.some((seg) => seg === "..");
}

export function isOversizedMediaCode(code?: string, message?: string): boolean {
  if (code === "too_large" || code === "payload_too_large") return true;
  if (!message) return false;
  return /too large|wire limit|exceeds .*limit|4413/i.test(message);
}

export type MediaPreviewEntry =
  | { status: "idle" }
  | { status: "loading"; loadedBytes?: number; totalBytes?: number }
  | { status: "loaded"; path: string; mediaType: string; sizeBytes: number; uri: string; stream?: MediaStream; downloading?: boolean; loadedBytes?: number }
  | { status: "oversized"; message: string }
  | { status: "forbidden"; message: string }
  | { status: "error"; message: string; code?: string };

export interface MediaPreviewLoader {
  supported: boolean;
  /** Read current cached state for a session media path. */
  get(path: string): MediaPreviewEntry;
  /** Lazily fetch `session.mediaPreview` for `path`, deduplicating in-flight requests and caching results. */
  load(path: string, options?: { force?: boolean; priority?: boolean }): Promise<MediaPreviewEntry>;
  /** Read current cached lightweight thumbnail state (e.g. host-extracted video poster frame). */
  getThumbnail?(path: string): MediaPreviewEntry;
  /** Fetch a lightweight host-extracted thumbnail without downloading the full video/media payload. */
  loadThumbnail?(path: string, options?: { force?: boolean }): Promise<MediaPreviewEntry>;
  /** Cancel an in-flight download for `path` (e.g. when closing a video player or switching videos). */
  cancel?(path: string): void;
  /** Keep a selected preview alive until the viewer releases it, independent of URI changes. */
  retain?(path: string): () => void;
  /** Evict cached previews (e.g. on session switch). */
  clear(): void;
}

function releaseCachedMediaUri(entry: MediaPreviewEntry | undefined) {
  if (entry?.status === "loaded" && entry.stream) { void entry.stream.close(true).catch(() => undefined); return; }
  if (!entry || entry.status !== "loaded" || !entry.uri.startsWith("file:")) return;
  const uri = entry.uri;
  void import("expo-file-system")
    .then((fsMod) => {
      const FileCtor = (fsMod as { File?: new (uri: string) => { exists?: boolean; delete?: () => void } }).File;
      if (!FileCtor) return;
      const file = new FileCtor(uri);
      if (file.exists) file.delete?.();
    })
    .catch(() => { /* The OS also purges cache files. */ });
}

/** Pending loads and open viewers do not consume the bounded inactive cache. */
function useMediaPreviewCache(maxEntries: number) {
  const [entries, setEntries] = useState<Map<string, MediaPreviewEntry>>(() => new Map());
  const entriesRef = useRef(entries);
  const retained = useRef(new Map<string, number>());

  const trim = useCallback((next: Map<string, MediaPreviewEntry>) => {
    const inactive = [...next].filter(([path, entry]) => !retained.current.has(path)
      && entry.status !== "loading" && !(entry.status === "loaded" && entry.downloading));
    for (const [path, entry] of inactive.slice(0, Math.max(0, inactive.length - maxEntries))) {
      releaseCachedMediaUri(entry);
      next.delete(path);
    }
    entriesRef.current = next;
    setEntries(next);
  }, [maxEntries]);

  const setEntry = useCallback((path: string, entry: MediaPreviewEntry) => {
    const current = entriesRef.current;
    const replaced = current.get(path);
    if (replaced && replaced !== entry && !(replaced.status === "loaded" && entry.status === "loaded" && replaced.stream && replaced.stream === entry.stream)) releaseCachedMediaUri(replaced);
    const next = new Map(current);
    next.delete(path);
    next.set(path, entry);
    trim(next);
  }, [trim]);

  const retain = useCallback((rawPath: string) => {
    const path = rawPath.trim();
    retained.current.set(path, (retained.current.get(path) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = retained.current.get(path) ?? 0;
      if (count > 1) retained.current.set(path, count - 1);
      else retained.current.delete(path);
      trim(new Map(entriesRef.current));
    };
  }, [trim]);

  return { entries, entriesRef, setEntries, setEntry, retain };
}

/** Bounded FIFO/priority concurrency queue so opening a session with 100+ items never floods the host RPC queue. */
function createConcurrencyLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= limit) return;
    const job = queue.shift();
    if (!job) return;
    active += 1;
    job();
  };
  return {
    run<T>(task: () => Promise<T>, priority = false): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const execute = () => {
          void Promise.resolve()
            .then(task)
            .then(resolve, reject)
            .finally(() => {
              active = Math.max(0, active - 1);
              next();
            });
        };
        if (active < limit) {
          active += 1;
          execute();
        } else if (priority) {
          queue.unshift(execute);
        } else {
          queue.push(execute);
        }
      });
    },
    clearPending() {
      // Each task checks its aborted controller or generation before issuing an RPC.
      // Let those checks settle the queued promises without occupying a network slot.
      const pending = queue.splice(0);
      for (const execute of pending) { active += 1; execute(); }
    },
  };
}

export function useMediaPreviewLoader(
  api: HostApi | null | undefined,
  sessionId: string | null,
  options: { maxEntries?: number } = {},
): MediaPreviewLoader {
  const { maxEntries = 12 } = options;
  const { supported } = useTranscriptToolsCapability(api);
  const { entries, entriesRef, setEntries, setEntry, retain } = useMediaPreviewCache(maxEntries);
  const inFlightRef = useRef<Map<string, Promise<MediaPreviewEntry>>>(new Map());
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const loadLimiterRef = useRef(createConcurrencyLimiter(MAX_CONCURRENT_MEDIA_LOADS));

  const [thumbnails, setThumbnails] = useState<Map<string, MediaPreviewEntry>>(() => new Map());
  const thumbnailsRef = useRef(thumbnails);
  thumbnailsRef.current = thumbnails;
  const thumbInFlightRef = useRef<Map<string, Promise<MediaPreviewEntry>>>(new Map());
  const thumbLimiterRef = useRef(createConcurrencyLimiter(MAX_CONCURRENT_THUMBNAIL_LOADS));
  const lastSessionIdRef = useRef<string | null>(sessionId);
  const lastNonNullApiRef = useRef<HostApi | null | undefined>(api);

  const releaseAllEntries = useCallback(() => {
    const existing = entriesRef.current;
    for (const entry of existing.values()) releaseCachedMediaUri(entry);
  }, []);

  const abortAllInFlight = useCallback(() => {
    for (const controller of controllersRef.current.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    controllersRef.current.clear();
    inFlightRef.current = new Map();
    thumbInFlightRef.current = new Map();
    loadLimiterRef.current.clearPending();
    thumbLimiterRef.current.clearPending();
  }, []);

  // Wipe cached media files when switching sessions OR switching directly between
  // two different HostApi instances (another computer), while preserving loaded
  // disk cache URIs across transient disconnects/reconnects to the same host.
  useEffect(() => {
    const sessionChanged = lastSessionIdRef.current !== sessionId;
    const hostChanged = Boolean(
      api && lastNonNullApiRef.current && lastNonNullApiRef.current !== api,
    );
    if (sessionChanged || hostChanged) {
      lastSessionIdRef.current = sessionId;
      lastNonNullApiRef.current = api ?? null;
      abortAllInFlight();
      releaseAllEntries();
      entriesRef.current = new Map();
      setEntries(new Map());
      thumbnailsRef.current = new Map();
      setThumbnails(new Map());
      return;
    }
    if (api) {
      lastNonNullApiRef.current = api;
    }
  }, [api, sessionId, abortAllInFlight, releaseAllEntries]);

  // On disconnect (`!api`), abort in-flight calls and evict transient `loading`/`error`
  // entries (never evicting already-loaded local cache files). On reconnect (`api && supported`),
  // also clear any transient `error` entries so previews/thumbnails recover cleanly.
  useEffect(() => {
    const pruneTransient = (dropErrors: boolean) => {
      setEntries((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const [k, v] of next) {
          if (v.status === "loading" || (v.status === "loaded" && v.downloading) || (dropErrors && v.status === "error")) {
            releaseCachedMediaUri(v);
            next.delete(k);
            changed = true;
          }
        }
        if (changed) entriesRef.current = next;
        return changed ? next : prev;
      });
      setThumbnails((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const [k, v] of next) {
          if (v.status === "loading" || (dropErrors && v.status === "error")) {
            next.delete(k);
            changed = true;
          }
        }
        if (changed) thumbnailsRef.current = next;
        return changed ? next : prev;
      });
    };
    if (!api) {
      abortAllInFlight();
      pruneTransient(true);
    } else if (supported) {
      pruneTransient(true);
    }
  }, [api, supported, abortAllInFlight]);

  useEffect(() => () => {
    abortAllInFlight();
    releaseAllEntries();
  }, [abortAllInFlight, releaseAllEntries]);

  const setThumbEntry = useCallback((path: string, entry: MediaPreviewEntry) => {
    const next = new Map(thumbnailsRef.current);
    next.delete(path);
    next.set(path, entry);
    while (next.size > 128) {
      const oldest = next.keys().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
    thumbnailsRef.current = next;
    setThumbnails(next);
  }, []);

  const get = useCallback((path: string): MediaPreviewEntry => {
    return entries.get(path) ?? { status: "idle" };
  }, [entries]);

  const getThumbnail = useCallback((path: string): MediaPreviewEntry => {
    return thumbnails.get(path) ?? { status: "idle" };
  }, [thumbnails]);

  const cancel = useCallback((rawPath: string) => {
    const path = rawPath.trim();
    const controller = controllersRef.current.get(path);
    if (controller) {
      controllersRef.current.delete(path);
      try { controller.abort(); } catch { /* ignore */ }
    }
    inFlightRef.current.delete(path);
    const current = entriesRef.current.get(path);
    if (current?.status === "loading" || (current?.status === "loaded" && current.downloading)) {
      releaseCachedMediaUri(current);
      const next = new Map(entriesRef.current);
      next.delete(path);
      entriesRef.current = next;
      setEntries(next);
    }
  }, []);

  const loadThumbnail = useCallback(
    async (rawPath: string, loadOptions: { force?: boolean } = {}): Promise<MediaPreviewEntry> => {
      const path = rawPath.trim();
      if (!isSessionMediaPath(path)) {
        const forbidden: MediaPreviewEntry = {
          status: "forbidden",
          message: "Preview a file in this session’s workspace or attachments.",
        };
        setThumbEntry(rawPath, forbidden);
        return forbidden;
      }
      if (!api || !supported || !sessionId || typeof api.mediaPreviewThumbnail !== "function") {
        // Do not poison the cache with a transient unavailable error while disconnected.
        return { status: "error", message: "Video thumbnails unavailable." };
      }

      const cached = thumbnailsRef.current.get(path);
      if (!loadOptions.force && cached && (cached.status === "loaded" || cached.status === "error" || cached.status === "forbidden")) {
        return cached;
      }

      const requests = thumbInFlightRef.current;
      const existing = requests.get(path);
      if (existing) return existing;

      setThumbEntry(path, { status: "loading" });

      const task = thumbLimiterRef.current.run(async (): Promise<MediaPreviewEntry> => {
        try {
          if (requests !== thumbInFlightRef.current) {
            return { status: "idle" };
          }
          const res = await api.mediaPreviewThumbnail!(sessionId, path);
          let nextEntry: MediaPreviewEntry;
          if (res.ok) {
            nextEntry = {
              status: "loaded",
              path: res.path,
              mediaType: res.mediaType,
              sizeBytes: res.sizeBytes,
              uri: res.uri,
            };
          } else if (res.code === "path_forbidden" || res.code === "forbidden") {
            nextEntry = { status: "forbidden", message: res.message };
          } else {
            nextEntry = { status: "error", message: res.message, ...(res.code ? { code: res.code } : {}) };
          }
          if (requests === thumbInFlightRef.current) setThumbEntry(path, nextEntry);
          return nextEntry;
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "Thumbnail unavailable.";
          const nextEntry: MediaPreviewEntry = { status: "error", message };
          if (requests === thumbInFlightRef.current) setThumbEntry(path, nextEntry);
          return nextEntry;
        } finally {
          requests.delete(path);
        }
      });

      requests.set(path, task);
      return task;
    },
    [api, supported, sessionId, setThumbEntry],
  );

  const load = useCallback(
    async (rawPath: string, loadOptions: { force?: boolean; priority?: boolean } = {}): Promise<MediaPreviewEntry> => {
      const path = rawPath.trim();
      if (!isSessionMediaPath(path)) {
        const forbidden: MediaPreviewEntry = {
          status: "forbidden",
          message: "Preview a file in this session’s workspace or attachments.",
        };
        setEntry(rawPath, forbidden);
        return forbidden;
      }
      if (!api || !supported || !sessionId) {
        // Do not permanently cache an error while disconnected or before capabilities settle.
        return { status: "error", message: TRANSCRIPT_TOOLS_UNAVAILABLE_MESSAGE };
      }

      const cached = entriesRef.current.get(path);
      if (
        !loadOptions.force &&
        cached &&
        (cached.status === "loaded" ||
          cached.status === "error" ||
          cached.status === "forbidden" ||
          cached.status === "oversized")
      ) {
        const generation = inFlightRef.current;
        const available = cached.status !== "loaded" || await mediaCacheExists(cached.uri);
        if (generation !== inFlightRef.current) return { status: "idle" };
        if (available) return cached;
      }

      const requests = inFlightRef.current;
      const existingPromise = requests.get(path);
      if (existingPromise) return existingPromise;

      const controller = new AbortController();
      controllersRef.current.set(path, controller);
      setEntry(path, { status: "loading" });

      const task = loadLimiterRef.current.run(async (): Promise<MediaPreviewEntry> => {
        let lastProgressEmit = 0;
        try {
          if (controller.signal.aborted || requests !== inFlightRef.current) {
            return { status: "idle" };
          }
          const allowDocuments = Boolean(documentLinkPath(path) || isChatMediaToken(path));
          const onProgress = (loadedBytes: number, totalBytes: number) => {
            if (controller.signal.aborted || requests !== inFlightRef.current) return;
            const now = Date.now();
            if (now - lastProgressEmit >= 180 || loadedBytes >= totalBytes) {
              lastProgressEmit = now;
              const current = entriesRef.current.get(path);
              setEntry(path, current?.status === "loaded" && current.stream
                ? { ...current, loadedBytes } : { status: "loading", loadedBytes, totalBytes });
            }
          };
          const onStream = (preview: { path: string; mediaType: string; sizeBytes: number; uri: string; stream: MediaStream }) => {
            if (controller.signal.aborted || requests !== inFlightRef.current) { void preview.stream.close(true); return; }
            setEntry(path, { status: "loaded", ...preview, downloading: true, loadedBytes: 0 });
          };
          const res: MediaPreviewResult = allowDocuments
            ? await api.mediaPreview(sessionId, path, { allowDocuments: true, onProgress, onStream, signal: controller.signal })
            : await api.mediaPreview(sessionId, path, { onProgress, onStream, signal: controller.signal });
          if (controller.signal.aborted || res.ok === false && res.code === "cancelled") {
            if (res.ok) releaseCachedMediaUri({ status: "loaded", ...res });
            return { status: "idle" };
          }
          let nextEntry: MediaPreviewEntry;
          if (res.ok) {
            nextEntry = {
              status: "loaded",
              path: res.path,
              mediaType: res.mediaType,
              sizeBytes: res.sizeBytes,
              uri: res.uri,
              ...(res.stream ? { stream: res.stream, downloading: false, loadedBytes: res.sizeBytes } : {}),
            };
          } else if (isOversizedMediaCode(res.code, res.message)) {
            nextEntry = { status: "oversized", message: res.message };
          } else if (res.code === "path_forbidden" || res.code === "forbidden") {
            nextEntry = { status: "forbidden", message: res.message };
          } else {
            nextEntry = { status: "error", message: res.message, ...(res.code ? { code: res.code } : {}) };
          }
          if (requests === inFlightRef.current) setEntry(path, nextEntry);
          else releaseCachedMediaUri(nextEntry);
          return nextEntry;
        } catch (cause) {
          if (controller.signal.aborted) return { status: "idle" };
          const message = cause instanceof Error ? cause.message : "Could not load media preview.";
          const nextEntry: MediaPreviewEntry = isOversizedMediaCode(undefined, message)
            ? { status: "oversized", message }
            : { status: "error", message };
          if (requests === inFlightRef.current) setEntry(path, nextEntry);
          return nextEntry;
        } finally {
          if (controllersRef.current.get(path) === controller) {
            controllersRef.current.delete(path);
          }
          if (requests.get(path) === task) requests.delete(path);
        }
      }, loadOptions.priority === true);

      requests.set(path, task);
      return task;
    },
    [api, supported, sessionId, setEntry],
  );

  const clear = useCallback(() => {
    abortAllInFlight();
    releaseAllEntries();
    entriesRef.current = new Map();
    setEntries(new Map());
    thumbnailsRef.current = new Map();
    setThumbnails(new Map());
  }, [abortAllInFlight, releaseAllEntries]);

  return useMemo(
    () => ({ supported, get, load, getThumbnail, loadThumbnail, cancel, clear, retain }),
    [supported, get, load, getThumbnail, loadThumbnail, cancel, clear, retain],
  );
}

// ---------------------------------------------------------------------------
// Cloud Workspace Media Preview Loader (`fs/1` `readRemoteFile`)
// ---------------------------------------------------------------------------

export interface CloudMediaSnapshotLike {
  connection?: { state?: string };
  capabilities?: { hasFiles?: boolean };
}

export interface CloudMediaSessionLike {
  client?: WorkspaceRpcClient | null;
  getSnapshot?: () => CloudMediaSnapshotLike;
  subscribe?: (listener: () => void) => () => void;
}

function inferMediaTypeFromPath(path: string): string {
  const ext = path.split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase() ?? "";
  const audioType = audioMediaTypeForExtension(ext);
  if (audioType) return audioType;
  switch (ext) {
    case "png": case "apng": return "image/png";
    case "jpg": case "jpeg": case "jfif": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "avif": return "image/avif";
    case "bmp": return "image/bmp";
    case "ico": return "image/x-icon";
    case "tif": case "tiff": return "image/tiff";
    case "heic": return "image/heic";
    case "heif": return "image/heif";
    case "mp4": case "m4v": return "video/mp4";
    case "mov": return "video/quicktime";
    case "webm": return "video/webm";
    case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "usdz": return "model/vnd.usdz+zip";
    case "pdf": return "application/pdf";
    case "md": case "markdown": return "text/markdown";
    case "html": case "htm": return "text/html";
    case "txt": return "text/plain";
    case "json": return "application/json";
    case "csv": return "text/csv";
    case "svg": return "image/svg+xml";
    case "rtf": return "application/rtf";
    default: return "application/octet-stream";
  }
}

async function writeBytesToCacheUri(bytes: Uint8Array, mediaType: string): Promise<string | null> {
  try {
    const fsMod = (await import("expo-file-system")) as {
      File?: new (...args: unknown[]) => {
        uri: string;
        exists?: boolean;
        create?: (options?: { overwrite?: boolean }) => void;
        open?: () => { writeBytes?: (chunk: Uint8Array) => Promise<void> | void; close?: () => void };
        delete?: () => void;
      };
      Paths?: { cache?: unknown };
    };
    if (!fsMod.File || !fsMod.Paths?.cache) return null;
    const ext = mediaExtensionForMime(mediaType);
    const file = new fsMod.File(fsMod.Paths.cache, `cloud-media-${Crypto.randomUUID()}.${ext}`);
    if (typeof file.open !== "function" || typeof file.uri !== "string" || !file.uri) return null;
    file.create?.({ overwrite: true });
    const handle = file.open();
    if (!handle || typeof handle.writeBytes !== "function") {
      handle?.close?.();
      try { if (file.exists) file.delete?.(); } catch { /* ignore */ }
      return null;
    }
    try {
      // ExpoModulesJSI expects a plain native Uint8Array (not a polyfilled Buffer or offset slice).
      const plain = Object.getPrototypeOf(bytes) === Uint8Array.prototype
        && bytes.byteOffset === 0
        && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : new Uint8Array(bytes);
      await handle.writeBytes(plain);
      handle.close?.();
      return file.uri;
    } catch {
      handle.close?.();
      try { if (file.exists) file.delete?.(); } catch { /* ignore */ }
      return null;
    }
  } catch {
    return null;
  }
}

const NOOP_SUBSCRIBE = () => () => {};

/**
 * Lazy media & document preview loader for cloud workspaces backed by `fs/1`
 * (`readRemoteFile` from `@terminalx/portable/workspaceFiles`).
 */
export function useCloudMediaPreviewLoader(
  session: CloudMediaSessionLike | null | undefined,
  workspaceClient?: WorkspaceRpcClient | null,
  options: { maxEntries?: number; supported?: boolean } = {},
): MediaPreviewLoader {
  const { maxEntries = 12, supported: supportedOverride } = options;
  const client = workspaceClient ?? session?.client ?? null;
  const subscribe = session?.subscribe ?? NOOP_SUBSCRIBE;
  const getLiveFs = useCallback((): boolean => {
    if (!session?.getSnapshot) return true;
    const snap = session.getSnapshot();
    return snap.connection?.state === "connected" && snap.capabilities?.hasFiles !== false;
  }, [session]);
  const hasLiveFs = useSyncExternalStore(subscribe, getLiveFs, getLiveFs);
  const supported = supportedOverride !== undefined ? (supportedOverride && Boolean(client)) : (Boolean(client) && hasLiveFs);

  const { entries, entriesRef, setEntries, setEntry, retain } = useMediaPreviewCache(maxEntries);
  const inFlightRef = useRef<Map<string, Promise<MediaPreviewEntry>>>(new Map());
  const controllers = useRef(new Map<string, AbortController>());

  const releaseAllEntries = useCallback(() => {
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
    for (const entry of entriesRef.current.values()) releaseCachedMediaUri(entry);
  }, []);

  useEffect(() => {
    inFlightRef.current = new Map();
    releaseAllEntries();
    if (entriesRef.current.size > 0) {
      entriesRef.current = new Map();
      setEntries(new Map());
    }
  }, [client, releaseAllEntries]);

  useEffect(() => () => {
    releaseAllEntries();
  }, [releaseAllEntries]);

  const get = useCallback((path: string): MediaPreviewEntry => {
    return entries.get(path) ?? { status: "idle" };
  }, [entries]);

  const load = useCallback(
    async (rawPath: string, loadOptions: { force?: boolean } = {}): Promise<MediaPreviewEntry> => {
      const path = rawPath.trim();
      if (!isSessionMediaPath(path) || isChatMediaToken(path) || /^[A-Za-z]:[\\/]/.test(path)) {
        const forbidden: MediaPreviewEntry = {
          status: "forbidden",
          message: "Only files inside this cloud VM can be previewed.",
        };
        setEntry(rawPath, forbidden);
        return forbidden;
      }
      if (!client || !supported) {
        const unavailable: MediaPreviewEntry = {
          status: "error",
          message: "Connect to this cloud VM to preview files.",
        };
        setEntry(path, unavailable);
        return unavailable;
      }

      const cached = entriesRef.current.get(path);
      if (
        !loadOptions.force &&
        cached &&
        (cached.status === "loaded" ||
          cached.status === "error" ||
          cached.status === "forbidden" ||
          cached.status === "oversized")
      ) {
        const generation = inFlightRef.current;
        const available = cached.status !== "loaded" || await mediaCacheExists(cached.uri);
        if (generation !== inFlightRef.current) return { status: "idle" };
        if (available) return cached;
      }

      const requests = inFlightRef.current;
      const existing = requests.get(path);
      if (existing) return existing;

      const controller = new AbortController();
      controllers.current.set(path, controller);
      setEntry(path, { status: "loading" });

      const task = (async (): Promise<MediaPreviewEntry> => {
        await Promise.resolve();
        try {
          if (controller.signal.aborted) return { status: "idle" };
          const normalized = path.replace(/\\/g, "/");
          const native = (await import("../../modules/tx-media")).nativeMedia();
          if (!native && /^(video|audio)\//.test(inferMediaTypeFromPath(normalized))) throw new Error("Streaming workspace media requires an updated TerminalX app build.");
          if (native && /^(video|audio)\//.test(inferMediaTypeFromPath(normalized))) {
            type Part = { dataB64?: string; text?: string; offset: number; size: number; version: string; mediaType?: string };
            let remote = remoteFilePath(normalized.startsWith("/workspace/") ? normalized.slice(11) : normalized, normalized.startsWith("/"));
            const read = async (offset: number, length: number, version?: string) => {
              if (controller.signal.aborted) throw new Error("Download cancelled.");
              const part = await client.call<Part>("fs.read", { path: remote, offset, length, mediaRange: true, ...(version ? { version } : {}) });
              if (controller.signal.aborted) throw new Error("Download cancelled.");
              return part;
            };
            let first: Part;
            try { first = await read(0, MEDIA_BLOCK_BYTES); }
            catch (error) {
              if (controller.signal.aborted || !normalized.startsWith("/workspace/")) throw error;
              remote = remoteFilePath(normalized, true);
              first = await read(0, MEDIA_BLOCK_BYTES);
            }
            const convert = (part: Part) => ({ data: part.dataB64 ?? Buffer.from(part.text ?? "").toString("base64"), offset: part.offset, sizeBytes: part.size, mediaVersion: part.version, mediaType: part.mediaType || inferMediaTypeFromPath(normalized) });
            const stream = await startMediaStream(native, convert(first), async (offset, length) => convert(await read(offset, length, first.version)), {
              signal: controller.signal,
              onProgress: (loadedBytes) => {
                const entry = entriesRef.current.get(path);
                if (requests === inFlightRef.current && !controller.signal.aborted && entry?.status === "loaded") setEntry(path, { ...entry, loadedBytes });
              },
            });
            const entry: MediaPreviewEntry = { status: "loaded", path: normalized, mediaType: convert(first).mediaType, sizeBytes: first.size, uri: stream.uri, stream, downloading: true };
            if (requests === inFlightRef.current && !controller.signal.aborted) setEntry(path, entry);
            else { await stream.close(true); return { status: "idle" }; }
            await stream.done;
            const completed = { ...entry, uri: stream.fileUri, downloading: false, loadedBytes: first.size };
            if (requests === inFlightRef.current && !controller.signal.aborted) setEntry(path, completed);
            else { releaseCachedMediaUri(completed); return { status: "idle" }; }
            return completed;
          }
          if (controller.signal.aborted) return { status: "idle" };
          let file;
          if (normalized.startsWith("/")) {
            if (normalized.startsWith("/workspace/")) {
              const rel = normalized.slice("/workspace/".length);
              try {
                file = await readRemoteFile(client, rel, { signal: controller.signal });
              } catch (error) {
                if (controller.signal.aborted) throw error;
                file = await readRemoteFile(client, normalized, { absolute: true, signal: controller.signal });
              }
            } else {
              file = await readRemoteFile(client, normalized, { absolute: true, signal: controller.signal });
            }
          } else {
            file = await readRemoteFile(client, normalized, { signal: controller.signal });
          }

          if (controller.signal.aborted) return { status: "idle" };
          const mediaType = file.mediaType || inferMediaTypeFromPath(file.path || normalized);
          let uri: string | null = null;
          if (mediaType.startsWith("video/") || file.bytes.byteLength > 512 * 1024) {
            uri = await writeBytesToCacheUri(file.bytes, mediaType);
          }
          if (!uri) {
            uri = `data:${mediaType};base64,${Buffer.from(file.bytes).toString("base64")}`;
          }
          const loaded: MediaPreviewEntry = {
            status: "loaded",
            path: file.path || normalized,
            mediaType,
            sizeBytes: file.size ?? file.bytes.byteLength,
            uri,
          };
          if (requests === inFlightRef.current && !controller.signal.aborted) setEntry(path, loaded);
          else { releaseCachedMediaUri(loaded); return { status: "idle" }; }
          return loaded;
        } catch (cause) {
          if (controller.signal.aborted) return { status: "idle" };
          const code = cause instanceof RemotePathError
            ? cause.code
            : (cause && typeof cause === "object" && "code" in cause && typeof (cause as { code?: unknown }).code === "string"
              ? (cause as { code: string }).code
              : undefined);
          const message = cause instanceof Error ? cause.message : "Could not load this file.";
          let nextEntry: MediaPreviewEntry;
          if (code === "path_forbidden" || code === "forbidden") {
            nextEntry = { status: "forbidden", message: "Only files inside this cloud VM can be previewed." };
          } else if (isOversizedMediaCode(code, message)) {
            nextEntry = { status: "oversized", message };
          } else {
            nextEntry = { status: "error", message, ...(code ? { code } : {}) };
          }
          if (requests === inFlightRef.current) setEntry(path, nextEntry);
          return nextEntry;
        } finally {
          if (controllers.current.get(path) === controller) {
            controllers.current.delete(path);
            requests.delete(path);
          }
        }
      })();

      requests.set(path, task);
      return task;
    },
    [client, supported, setEntry],
  );

  const clear = useCallback(() => {
    inFlightRef.current = new Map();
    releaseAllEntries();
    entriesRef.current = new Map();
    setEntries(new Map());
  }, [releaseAllEntries]);

  const cancel = useCallback((path: string) => {
    controllers.current.get(path)?.abort();
    controllers.current.delete(path);
    inFlightRef.current.delete(path);
    const entry = entriesRef.current.get(path);
    if (entry?.status === "loading" || (entry?.status === "loaded" && entry.downloading)) setEntry(path, { status: "idle" });
  }, [setEntry]);

  return useMemo(
    () => ({ supported, get, load, clear, cancel, retain }),
    [supported, get, load, clear, cancel, retain],
  );
}
