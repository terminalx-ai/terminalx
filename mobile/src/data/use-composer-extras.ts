/**
 * Data hooks and pure helpers for PRO-630 Rich Composer:
 * - `@` mention & `/` slash-command trigger parser + replacement formatters
 * - Debounced `session.files` & `session.commands` autocomplete controller
 * - Saved prompt snippets (`snippets.list`/`save`/`delete`) + `{{var}}` extractor/interpolator
 * - Editable held-message queue controller (`session.cancelQueued`/`editQueued`/`sendQueuedNow`)
 * - Claude Fast Mode (`session.setFastMode`) & 5 Favourite Model Loadouts (`models.loadouts`)
 *
 * All RPCs are strictly capability-gated on `sync.capabilities.composerExtras === 1`,
 * and all mutating actions are Driver-gated (`canDrive`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ControlResult,
  DeviceScope,
  FastModeResult,
  HostApi,
  HostSnippet,
  MessageQueue,
  ModelLoadoutSlot,
  QueuedMutationResult,
  SaveHostSnippetInput,
  SaveSnippetResult,
  SendQueuedNowResult,
  SessionCommandsResult,
  SessionFileHit,
  SessionSlashCommand,
  SessionSubagent,
} from "./host-api";

export const COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE = "Update TerminalX on this computer to use rich composer tools from your phone.";
export const COMPOSER_EXTRAS_FORBIDDEN_MESSAGE = "This paired device is view-only and cannot modify snippets, queued messages, or agent settings.";
export const DEFAULT_MENTION_DEBOUNCE_MS = 180;
export const DEFAULT_FILE_SUGGESTION_LIMIT = 40;
export const MAX_SNIPPET_BODY_CHARS = 10_000;

// ---------------------------------------------------------------------------
// `@` Mention & `/` Slash-Command Trigger Parser
// ---------------------------------------------------------------------------

export type ComposerTriggerKind = "mention" | "slash";

export interface ComposerTrigger {
  kind: ComposerTriggerKind;
  /** The text typed after `@` or `/` up to the cursor (never contains whitespace). */
  query: string;
  /** Inclusive index of `@` or `/` in the draft string. */
  start: number;
  /** Exclusive end index (cursor position) in the draft string. */
  end: number;
}

/**
 * Inspect `text` at `cursor` (defaulting to end of string) to detect an active
 * `@` mention or leading `/` slash-command trigger.
 *
 * Rules matching desktop composer semantics:
 * - `@` triggers only at index 0 or immediately after whitespace (never inside emails like `a@b.com`).
 * - `/` triggers only as the first non-whitespace token on the first line (never mid-path like `src/foo`).
 * - Whitespace between the sigil and cursor ends the trigger.
 */
export function parseComposerTrigger(text: string, cursor: number = text.length): ComposerTrigger | null {
  const pos = Math.max(0, Math.min(text.length, cursor));
  const before = text.slice(0, pos);
  if (!before) return null;

  // Walk backwards from cursor until whitespace.
  let tokenStart = pos;
  while (tokenStart > 0 && !/\s/.test(before[tokenStart - 1])) {
    tokenStart -= 1;
  }

  const token = before.slice(tokenStart, pos);
  if (!token) return null;

  if (token.startsWith("@")) {
    return {
      kind: "mention",
      query: token.slice(1),
      start: tokenStart,
      end: pos,
    };
  }

  if (token.startsWith("/")) {
    const prefix = before.slice(0, tokenStart);
    // Leading slash command only: nothing non-whitespace and no newlines before `/`.
    if (/^[ \t]*$/.test(prefix)) {
      return {
        kind: "slash",
        query: token.slice(1),
        start: tokenStart,
        end: pos,
      };
    }
  }

  return null;
}

/** Replace the active trigger span with `insertion` and return the updated text + next cursor position. */
export function applyComposerTrigger(
  text: string,
  trigger: ComposerTrigger,
  insertion: string,
): { text: string; cursor: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const nextText = `${before}${insertion}${after}`;
  return { text: nextText, cursor: before.length + insertion.length };
}

/** Format a worktree-relative file mention, quoting paths that contain whitespace. */
export function formatFileMention(path: string): string {
  return `@${/\s/.test(path) ? JSON.stringify(path) : path} `;
}

/** Format a Claude subagent mention (`@agent-<name> `). */
export function formatSubagentMention(name: string): string {
  return `@agent-${name} `;
}

/** Format a slash command insertion (`/<name> `). */
export function formatSlashInsertion(name: string): string {
  return `/${name.replace(/^\/+/, "")} `;
}

// ---------------------------------------------------------------------------
// Saved Prompt Snippets & `{{var}}` Extractor / Interpolator
// ---------------------------------------------------------------------------

/** Matches desktop `src/lib/snippetVariables.ts` placeholder syntax. */
const SNIPPET_VARIABLE_RE = /\{\{\s*([A-Za-z][A-Za-z0-9_-]{0,39})\s*\}\}/g;

/** Extract unique `{{name}}` placeholder names in order of first appearance. */
export function extractSnippetVariables(body: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const match of body.matchAll(SNIPPET_VARIABLE_RE)) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  }
  return ordered;
}

/**
 * Single-pass `{{var}}` interpolation (matching desktop `fillSnippet`):
 * - Replacement values are never re-scanned as placeholders.
 * - Missing or empty values keep their original `{{var}}` placeholder intact.
 */
export function interpolateSnippet(body: string, values: Record<string, string>): string {
  return body.replace(SNIPPET_VARIABLE_RE, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) && values[name] ? values[name] : whole,
  );
}

/** Normalize a snippet keyword (`;Review PR` -> `review-pr`), matching desktop `snippetKeyword`. */
export function normalizeSnippetKeyword(raw: string): string {
  return raw
    .trim()
    .replace(/^[;/]+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** Filter snippets by query against keyword, name, and body. */
export function filterSnippets(snippets: readonly HostSnippet[], rawQuery: string): HostSnippet[] {
  const query = rawQuery.trim().replace(/^[;/]+/, "").toLowerCase();
  if (!query) return [...snippets];
  return snippets.filter(
    (snippet) =>
      snippet.keyword.toLowerCase().includes(query)
      || snippet.name.toLowerCase().includes(query)
      || snippet.body.toLowerCase().includes(query),
  );
}

/** Filter slash commands by query against name and description. */
export function filterSlashCommands(commands: readonly SessionSlashCommand[], rawQuery: string): SessionSlashCommand[] {
  const query = rawQuery.trim().replace(/^\/+/, "").toLowerCase();
  if (!query) return [...commands];
  return commands.filter(
    (cmd) => cmd.name.toLowerCase().includes(query) || cmd.description.toLowerCase().includes(query),
  );
}

/** Filter subagents by query against name and description. */
export function filterSubagents(subagents: readonly SessionSubagent[], rawQuery: string): SessionSubagent[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...subagents];
  return subagents.filter(
    (agent) => agent.name.toLowerCase().includes(query) || agent.description.toLowerCase().includes(query),
  );
}

/** Find the 1..5 loadout slot matching the current `(agent, model, effort, fast)` tuple, or `null`. */
export function findMatchingLoadoutSlot(
  slots: readonly (ModelLoadoutSlot | null)[],
  current: { agent: string; model: string; effort?: string | null; fast?: boolean | null },
): ModelLoadoutSlot | null {
  const normAgent = current.agent.toLowerCase();
  const normEffort = current.effort ?? null;
  const normFast = current.fast === true;
  for (const slot of slots) {
    if (!slot) continue;
    if (
      slot.agent.toLowerCase() === normAgent
      && slot.model === current.model
      && (slot.effort ?? null) === normEffort
      && slot.fast === normFast
    ) {
      return slot;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Capability + Scope Hook Helper
// ---------------------------------------------------------------------------

function useComposerExtrasCapability(api: HostApi | null | undefined, deviceScope?: DeviceScope | null) {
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
        const [hasExtras, drive] = await Promise.all([
          api.hasComposerExtras().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasExtras);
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
// Debounced `@` Mention & `/` Slash Autocomplete Hook
// ---------------------------------------------------------------------------

export interface UseComposerAutocompleteOptions {
  sessionId: string | null;
  tabId?: string | null;
  harness?: string | null;
  /** Draft text currently in the composer. */
  draft: string;
  /** Current cursor offset in `draft` (defaults to end of `draft`). */
  cursor?: number;
  /** Optional snippets list to include in `/` slash filtering. */
  snippets?: readonly HostSnippet[];
  /** Debounce delay in ms for `session.files` queries (default 180 ms). */
  debounceMs?: number;
  /** Max file hits per `session.files` query (default 40, clamped 1..100). */
  fileLimit?: number;
  /** Explicit override for capability availability (when called from a parent that already checked). */
  enabled?: boolean;
}

export interface ComposerAutocompleteState {
  supported: boolean;
  trigger: ComposerTrigger | null;
  files: SessionFileHit[];
  commands: SessionSlashCommand[];
  subagents: SessionSubagent[];
  matchingSnippets: HostSnippet[];
  loadingFiles: boolean;
  loadingCommands: boolean;
  error: string | null;
  /** Force-refresh `session.commands` for the active session/tab. */
  refreshCommands(): Promise<void>;
}

/**
 * Parses `@` / `/` triggers from the composer draft, debounces `session.files`,
 * lazily fetches & caches `session.commands` (slash commands + Claude subagents),
 * and drops stale out-of-order results via a monotonic generation guard.
 */
export function useComposerAutocomplete(
  api: HostApi | null | undefined,
  options: UseComposerAutocompleteOptions,
): ComposerAutocompleteState {
  const {
    sessionId,
    tabId = null,
    harness = null,
    draft,
    cursor = draft.length,
    snippets = [],
    debounceMs = DEFAULT_MENTION_DEBOUNCE_MS,
    fileLimit = DEFAULT_FILE_SUGGESTION_LIMIT,
    enabled,
  } = options;

  const cap = useComposerExtrasCapability(enabled === undefined ? api : null);
  const supported = enabled ?? cap.supported;

  const trigger = useMemo(() => parseComposerTrigger(draft, cursor), [draft, cursor]);
  const [files, setFiles] = useState<SessionFileHit[]>([]);
  const [commandsData, setCommandsData] = useState<SessionCommandsResult | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [loadingCommands, setLoadingCommands] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fileGenRef = useRef(0);
  const commandsKeyRef = useRef<string | null>(null);
  const commandsGenRef = useRef(0);

  // Reset cached commands when session/tab/harness changes.
  const commandsKey = sessionId ? `${sessionId}:${tabId ?? ""}:${harness ?? ""}` : null;
  useEffect(() => {
    commandsKeyRef.current = null;
    setCommandsData(null);
  }, [commandsKey]);

  const loadCommands = useCallback(async (force = false) => {
    if (!api || !supported || !sessionId || !commandsKey) return;
    if (!force && commandsKeyRef.current === commandsKey) return;
    const myGen = ++commandsGenRef.current;
    setLoadingCommands(true);
    try {
      const result = await api.sessionCommands(sessionId, {
        ...(tabId ? { tabId } : {}),
        ...(harness ? { harness } : {}),
      });
      if (myGen !== commandsGenRef.current) return;
      commandsKeyRef.current = commandsKey;
      setCommandsData(result);
      setError(null);
    } catch (cause) {
      if (myGen !== commandsGenRef.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load slash commands.");
    } finally {
      if (myGen === commandsGenRef.current) {
        setLoadingCommands(false);
      }
    }
  }, [api, supported, sessionId, tabId, harness, commandsKey]);

  // Trigger-driven fetch for `session.files` (debounced) and `session.commands` (cached).
  const triggerKind = trigger?.kind ?? null;
  const triggerQuery = trigger?.query ?? "";

  useEffect(() => {
    if (!api || !supported || !sessionId || !triggerKind) {
      fileGenRef.current += 1;
      setFiles([]);
      setLoadingFiles(false);
      return;
    }

    // Both `/` (slash commands) and `@` (subagents) use `session.commands`.
    void loadCommands(false);

    if (triggerKind !== "mention") {
      fileGenRef.current += 1;
      setFiles([]);
      setLoadingFiles(false);
      return;
    }

    const myGen = ++fileGenRef.current;
    setLoadingFiles(true);

    const run = async () => {
      try {
        const hits = await api.sessionFiles(sessionId, {
          ...(triggerQuery ? { query: triggerQuery } : {}),
          limit: fileLimit,
        });
        if (myGen !== fileGenRef.current) return;
        setFiles(hits);
        setError(null);
      } catch (cause) {
        if (myGen !== fileGenRef.current) return;
        setFiles([]);
        setError(cause instanceof Error ? cause.message : "Could not search session files.");
      } finally {
        if (myGen === fileGenRef.current) {
          setLoadingFiles(false);
        }
      }
    };

    if (debounceMs <= 0) {
      void run();
      return () => {
        fileGenRef.current += 1;
      };
    }

    const timer = setTimeout(() => {
      void run();
    }, debounceMs);

    return () => {
      clearTimeout(timer);
      fileGenRef.current += 1;
    };
  }, [api, supported, sessionId, triggerKind, triggerQuery, debounceMs, fileLimit, loadCommands]);

  const commands = useMemo(
    () => (trigger?.kind === "slash" && commandsData ? filterSlashCommands(commandsData.commands, trigger.query) : []),
    [trigger, commandsData],
  );

  const subagents = useMemo(
    () => (trigger?.kind === "mention" && commandsData ? filterSubagents(commandsData.subagents, trigger.query) : []),
    [trigger, commandsData],
  );

  const matchingSnippets = useMemo(
    () => (trigger?.kind === "slash" ? filterSnippets(snippets, trigger.query) : []),
    [trigger, snippets],
  );

  const refreshCommands = useCallback(() => loadCommands(true), [loadCommands]);

  return {
    supported,
    trigger,
    files,
    commands,
    subagents,
    matchingSnippets,
    loadingFiles,
    loadingCommands,
    error,
    refreshCommands,
  };
}

// ---------------------------------------------------------------------------
// Saved Prompt Snippets Controller (`snippets.list` / `save` / `delete`)
// ---------------------------------------------------------------------------

export interface PromptSnippetsController {
  supported: boolean;
  canDrive: boolean;
  canEdit: boolean;
  snippets: HostSnippet[];
  personalSnippets: HostSnippet[];
  organizationSnippets: HostSnippet[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  refresh(): Promise<HostSnippet[]>;
  save(input: SaveHostSnippetInput): Promise<SaveSnippetResult>;
  remove(id: string): Promise<ControlResult>;
}

export function usePromptSnippets(
  api: HostApi | null | undefined,
  options: { deviceScope?: DeviceScope | null; autoLoad?: boolean } = {},
): PromptSnippetsController {
  const { deviceScope, autoLoad = true } = options;
  const { supported, canDrive } = useComposerExtrasCapability(api, deviceScope);
  const [snippets, setSnippets] = useState<HostSnippet[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<HostSnippet[]> => {
    if (!api || !supported) {
      setSnippets([]);
      return [];
    }
    setLoading(true);
    try {
      const list = await api.listSnippets();
      setSnippets(list);
      setError(null);
      return list;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load saved snippets.");
      return [];
    } finally {
      setLoading(false);
    }
  }, [api, supported]);

  useEffect(() => {
    if (autoLoad && supported) {
      void refresh();
    } else if (!supported) {
      setSnippets([]);
    }
  }, [autoLoad, supported, refresh]);

  const save = useCallback(
    async (input: SaveHostSnippetInput): Promise<SaveSnippetResult> => {
      if (!api || !supported) {
        return { saved: false, message: COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (!canDrive) {
        return { saved: false, message: COMPOSER_EXTRAS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      const name = input.name.trim();
      const body = input.body.trim();
      if (!name) return { saved: false, message: "Give the snippet a name.", code: "invalid_params" };
      if (!body) return { saved: false, message: "Snippet body cannot be empty.", code: "invalid_params" };
      if (body.length > MAX_SNIPPET_BODY_CHARS) {
        return { saved: false, message: `Snippet body cannot exceed ${MAX_SNIPPET_BODY_CHARS} characters.`, code: "invalid_params" };
      }
      setBusy(true);
      setError(null);
      try {
        const res = await api.saveSnippet({
          ...(input.id !== undefined ? { id: input.id } : {}),
          name,
          ...(input.keyword !== undefined ? { keyword: normalizeSnippetKeyword(input.keyword) } : {}),
          body,
        });
        if (res.saved) {
          setSnippets((prev) => {
            const others = prev.filter((item) => item.id !== res.snippet.id);
            return [...others, res.snippet].sort((a, b) => a.keyword.localeCompare(b.keyword));
          });
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not save snippet.";
        setError(message);
        return { saved: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, supported, canDrive],
  );

  const remove = useCallback(
    async (id: string): Promise<ControlResult> => {
      if (!api || !supported) {
        return { done: false, message: COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (!canDrive) {
        return { done: false, message: COMPOSER_EXTRAS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      const existing = snippets.find((s) => s.id === id);
      if (existing?.readOnly) {
        return { done: false, message: "Organization snippets are read-only and cannot be deleted from mobile.", code: "forbidden" };
      }
      setBusy(true);
      setError(null);
      try {
        const res = await api.deleteSnippet(id);
        if (res.done) {
          setSnippets((prev) => prev.filter((item) => item.id !== id));
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not delete snippet.";
        setError(message);
        return { done: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, supported, canDrive, snippets],
  );

  const personalSnippets = useMemo(() => snippets.filter((s) => s.scope === "personal"), [snippets]);
  const organizationSnippets = useMemo(() => snippets.filter((s) => s.scope === "organization"), [snippets]);

  return {
    supported,
    canDrive,
    canEdit: supported && canDrive,
    snippets,
    personalSnippets,
    organizationSnippets,
    loading,
    busy,
    error,
    refresh,
    save,
    remove,
  };
}

// ---------------------------------------------------------------------------
// Editable Held-Message Queue Controller (`cancelQueued`/`editQueued`/`sendQueuedNow`)
// ---------------------------------------------------------------------------

export interface HeldQueueController {
  supported: boolean;
  canDrive: boolean;
  canEdit: boolean;
  queue: MessageQueue | null;
  pendingItemId: string | null;
  error: string | null;
  /** Sync the latest `MessageQueue` observed from transcript/poll events. */
  setQueue(queue: MessageQueue | null): void;
  refresh(): Promise<MessageQueue | null>;
  cancelQueued(itemId: string): Promise<QueuedMutationResult>;
  editQueued(itemId: string, text: string): Promise<QueuedMutationResult>;
  sendQueuedNow(itemId: string): Promise<SendQueuedNowResult>;
}

export function useHeldQueueController(
  api: HostApi | null | undefined,
  sessionId: string | null,
  tabId: string | null,
  options: { deviceScope?: DeviceScope | null; initialQueue?: MessageQueue | null; onQueueChanged?: (queue: MessageQueue) => void } = {},
): HeldQueueController {
  const { deviceScope, initialQueue = null, onQueueChanged } = options;
  const { supported, canDrive } = useComposerExtrasCapability(api, deviceScope);
  const [queue, setQueue] = useState<MessageQueue | null>(initialQueue);
  const [pendingItemId, setPendingItemId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<MessageQueue | null> => {
    if (!api || !sessionId || !tabId) return null;
    try {
      const latest = await api.messageQueue(sessionId, tabId);
      setQueue(latest);
      onQueueChanged?.(latest);
      setError(null);
      return latest;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load queued messages.");
      return null;
    }
  }, [api, sessionId, tabId, onQueueChanged]);

  const checkGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !supported || !sessionId || !tabId) {
      return { ok: false, message: COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: COMPOSER_EXTRAS_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, supported, canDrive, sessionId, tabId]);

  const cancelQueued = useCallback(
    async (itemId: string): Promise<QueuedMutationResult> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingItemId(itemId);
      setError(null);
      try {
        const res = await api!.cancelQueuedMessage(sessionId!, tabId!, itemId);
        if (res.done) {
          setQueue(res.queue);
          onQueueChanged?.(res.queue);
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not cancel queued message.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingItemId((prev) => (prev === itemId ? null : prev));
      }
    },
    [api, sessionId, tabId, checkGate, onQueueChanged],
  );

  const editQueued = useCallback(
    async (itemId: string, text: string): Promise<QueuedMutationResult> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      const trimmed = text.trim();
      if (!trimmed) {
        const message = "Queued message cannot be empty.";
        setError(message);
        return { done: false, message, code: "invalid_params" };
      }
      setPendingItemId(itemId);
      setError(null);
      try {
        const res = await api!.editQueuedMessage(sessionId!, tabId!, itemId, trimmed);
        if (res.done) {
          setQueue(res.queue);
          onQueueChanged?.(res.queue);
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not edit queued message.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingItemId((prev) => (prev === itemId ? null : prev));
      }
    },
    [api, sessionId, tabId, checkGate, onQueueChanged],
  );

  const sendQueuedNow = useCallback(
    async (itemId: string): Promise<SendQueuedNowResult> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingItemId(itemId);
      setError(null);
      try {
        const res = await api!.sendQueuedMessageNow(sessionId!, tabId!, itemId);
        if (res.done) {
          setQueue(res.queue);
          onQueueChanged?.(res.queue);
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not send queued message now.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingItemId((prev) => (prev === itemId ? null : prev));
      }
    },
    [api, sessionId, tabId, checkGate, onQueueChanged],
  );

  return {
    supported,
    canDrive,
    canEdit: supported && canDrive,
    queue,
    pendingItemId,
    error,
    setQueue,
    refresh,
    cancelQueued,
    editQueued,
    sendQueuedNow,
  };
}

// ---------------------------------------------------------------------------
// Fast Mode & 5 Favourite Model Loadouts (`session.setFastMode`, `models.loadouts`)
// ---------------------------------------------------------------------------

export interface FastModeAndLoadoutsController {
  supported: boolean;
  canDrive: boolean;
  canMutate: boolean;
  /** Always length 5 (`slots[0]` = Slot 1 .. `slots[4]` = Slot 5). */
  slots: (ModelLoadoutSlot | null)[];
  /** Non-null loadout slots in slot order. */
  filledSlots: ModelLoadoutSlot[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  refreshLoadouts(): Promise<(ModelLoadoutSlot | null)[]>;
  setFastMode(sessionId: string, tabId: string, enabled: boolean): Promise<FastModeResult>;
  /**
   * Apply a Favourite Model Loadout slot to the active tab: switches model, effort,
   * and (for Claude) Fast Mode. Returns `{ done: false }` if the slot targets a
   * different harness than `currentHarness` (when provided).
   */
  applyLoadout(
    sessionId: string,
    tabId: string,
    slot: ModelLoadoutSlot,
    options?: { currentHarness?: string | null },
  ): Promise<ControlResult>;
}

const EMPTY_SLOTS: (ModelLoadoutSlot | null)[] = [null, null, null, null, null];

export function useFastModeAndLoadouts(
  api: HostApi | null | undefined,
  options: { deviceScope?: DeviceScope | null; autoLoad?: boolean } = {},
): FastModeAndLoadoutsController {
  const { deviceScope, autoLoad = true } = options;
  const { supported, canDrive } = useComposerExtrasCapability(api, deviceScope);
  const [slots, setSlots] = useState<(ModelLoadoutSlot | null)[]>(EMPTY_SLOTS);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshLoadouts = useCallback(async (): Promise<(ModelLoadoutSlot | null)[]> => {
    if (!api || !supported) {
      setSlots(EMPTY_SLOTS);
      return EMPTY_SLOTS;
    }
    setLoading(true);
    try {
      const next = await api.modelLoadouts();
      setSlots(next);
      setError(null);
      return next;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load favourite model loadouts.");
      return EMPTY_SLOTS;
    } finally {
      setLoading(false);
    }
  }, [api, supported]);

  useEffect(() => {
    if (autoLoad && supported) {
      void refreshLoadouts();
    } else if (!supported) {
      setSlots(EMPTY_SLOTS);
    }
  }, [autoLoad, supported, refreshLoadouts]);

  const setFastMode = useCallback(
    async (sessionId: string, tabId: string, enabled: boolean): Promise<FastModeResult> => {
      if (!api || !supported) {
        return { done: false, message: COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (!canDrive) {
        return { done: false, message: COMPOSER_EXTRAS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setBusy(true);
      setError(null);
      try {
        const res = await api.setFastMode(sessionId, tabId, enabled);
        if (!res.done) setError(res.message);
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not update Fast Mode.";
        setError(message);
        return { done: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, supported, canDrive],
  );

  const applyLoadout = useCallback(
    async (
      sessionId: string,
      tabId: string,
      slot: ModelLoadoutSlot,
      applyOptions: { currentHarness?: string | null } = {},
    ): Promise<ControlResult> => {
      if (!api || !supported) {
        return { done: false, message: COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (!canDrive) {
        return { done: false, message: COMPOSER_EXTRAS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      if (
        applyOptions.currentHarness
        && applyOptions.currentHarness.toLowerCase() !== slot.agent.toLowerCase()
      ) {
        const message = `Slot ${slot.slot} is configured for ${slot.agent}, which does not match this ${applyOptions.currentHarness} tab.`;
        setError(message);
        return { done: false, message, code: "harness_mismatch" };
      }
      setBusy(true);
      setError(null);
      try {
        const modelRes = await api.setModel(sessionId, tabId, slot.model);
        if (!modelRes.done) {
          setError(modelRes.message);
          return modelRes;
        }
        const effortRes = await api.setEffort(sessionId, tabId, slot.effort);
        if (!effortRes.done) {
          setError(effortRes.message);
          return effortRes;
        }
        if (slot.agent.toLowerCase() === "claude") {
          const fastRes = await api.setFastMode(sessionId, tabId, slot.fast);
          if (!fastRes.done) {
            setError(fastRes.message);
            return { done: false, message: fastRes.message, code: fastRes.code };
          }
        }
        return { done: true };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not apply model loadout.";
        setError(message);
        return { done: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, supported, canDrive],
  );

  const filledSlots = useMemo(() => slots.filter((s): s is ModelLoadoutSlot => s !== null), [slots]);

  return {
    supported,
    canDrive,
    canMutate: supported && canDrive,
    slots,
    filledSlots,
    loading,
    busy,
    error,
    refreshLoadouts,
    setFastMode,
    applyLoadout,
  };
}
