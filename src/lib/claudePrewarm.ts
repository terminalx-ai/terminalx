/**
 * Debounced invisible standby Claude Code pre-warm trigger for empty new-chat
 * composers.
 *
 * When a user begins typing in an empty local Claude chat tab, this controller
 * waits `DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS` (250 ms) before invoking the
 * backend `prewarm_claude_standby` command so the CLI completes its
 * `initialize` handshake before Enter is pressed. Clearing the draft, changing
 * launch parameters (`cwd`, `model`, `permissionMode`, `effort`), switching
 * away, or unmounting cancels any pending timer and immediately reaps the
 * standby process via `cancel_claude_prewarm`.
 *
 * The New Session box warms one the same way for a session that will run in a
 * folder that is there already, and `release`s it when the session is created,
 * so the session's agent takes it up instead of starting one of its own.
 */

import { useCallback, useEffect, useRef } from "react";
import { structuredChat } from "@/lib/api";

export const DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS = 250;

/**
 * Typing on asks for the standby again this long after it was last asked for.
 * The backend reaps one left alone for 15 s (`DEFAULT_CLAUDE_PREWARM_IDLE_TTL`),
 * which a long prompt takes longer than.
 */
export const CLAUDE_PREWARM_RENEW_MS = 8_000;

export interface ClaudePrewarmParams {
  cwd: string;
  model?: string | null;
  permissionMode?: string | null;
  effort?: string | null;
  accountKey?: string | null;
}

export interface ClaudePrewarmUpdate {
  /** True only for empty, enabled, non-remote, non-busy local Claude new-chat drafts. */
  enabled: boolean;
  draft: string;
  params: ClaudePrewarmParams | null;
}

export interface ClaudePrewarmTransport {
  prewarm(params: ClaudePrewarmParams): Promise<unknown>;
  cancel(params?: Partial<ClaudePrewarmParams>): Promise<unknown>;
}

export interface ClaudePrewarmController {
  update(input: ClaudePrewarmUpdate): void;
  /** Let go of the standby without reaping it: the session being started takes it up, or it expires by itself. */
  release(): void;
  dispose(): void;
  getActiveKey(): string | null;
}

function normalizeOptional(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed.toLowerCase() === "default") return "";
  return trimmed;
}

export function serializeClaudePrewarmKey(params: ClaudePrewarmParams): string {
  return JSON.stringify([
    params.cwd.trim(),
    normalizeOptional(params.model),
    params.permissionMode?.trim() ?? "",
    normalizeOptional(params.effort),
    params.accountKey?.trim() || "local",
  ]);
}

function hasTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

const defaultTransport: ClaudePrewarmTransport = {
  prewarm(params) {
    if (!hasTauriRuntime()) return Promise.resolve(null);
    return structuredChat.prewarmClaudeStandby(params);
  },
  cancel(params) {
    if (!hasTauriRuntime()) return Promise.resolve(0);
    return structuredChat.cancelClaudePrewarm(params);
  },
};

export function createClaudePrewarmController(
  transport: ClaudePrewarmTransport = defaultTransport,
  debounceMs = DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS,
): ClaudePrewarmController {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeKey: string | null = null;
  let activeParams: ClaudePrewarmParams | null = null;
  let scheduledKey: string | null = null;
  let disposed = false;
  let askedAt = 0;
  let lastDraft = "";
  /** The draft a standby was let go with: until it changes, none is warmed or reaped for it. */
  let released: string | null = null;

  const ask = (key: string, params: ClaudePrewarmParams) => {
    askedAt = Date.now();
    void Promise.resolve(transport.prewarm(params)).catch(() => {
      if (activeKey === key) {
        activeKey = null;
        activeParams = null;
      }
    });
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    scheduledKey = null;
  };

  const cancelActive = () => {
    if (activeKey !== null) {
      const prev = activeParams ?? undefined;
      activeKey = null;
      activeParams = null;
      void Promise.resolve(transport.cancel(prev)).catch(() => {});
    }
  };

  return {
    update({ enabled, draft, params }) {
      if (disposed) return;
      lastDraft = draft;
      if (released !== null) {
        if (draft === released || !draft.trim()) return;
        released = null;
      }

      const trimmedCwd = params?.cwd?.trim() ?? "";
      const hasDraft = draft.trim().length > 0;

      if (!enabled || !hasDraft || !trimmedCwd || !params) {
        clearTimer();
        cancelActive();
        return;
      }

      const normalizedParams: ClaudePrewarmParams = {
        cwd: trimmedCwd,
        model: params.model ?? null,
        permissionMode: params.permissionMode ?? null,
        effort: params.effort ?? null,
        accountKey: params.accountKey ?? null,
      };
      const key = serializeClaudePrewarmKey(normalizedParams);

      if (activeKey !== null && activeKey !== key) {
        cancelActive();
      }

      if (activeKey === key) {
        clearTimer();
        if (Date.now() - askedAt >= CLAUDE_PREWARM_RENEW_MS) ask(key, normalizedParams);
        return;
      }

      // Reset the debounce window on each keystroke or parameter change until
      // the user pauses typing for `debounceMs`.
      if (timer !== null && scheduledKey !== key) {
        clearTimer();
      } else if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }

      scheduledKey = key;
      timer = setTimeout(() => {
        timer = null;
        scheduledKey = null;
        if (disposed) return;
        activeKey = key;
        activeParams = normalizedParams;
        ask(key, normalizedParams);
      }, debounceMs);
    },

    release() {
      clearTimer();
      activeKey = null;
      activeParams = null;
      released = lastDraft;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer();
      cancelActive();
    },

    getActiveKey() {
      return activeKey;
    },
  };
}

export interface UseClaudeStandbyPrewarmOptions {
  enabled: boolean;
  draft: string;
  cwd?: string | null;
  model?: string | null;
  permissionMode?: string | null;
  effort?: string | null;
  accountKey?: string | null;
  debounceMs?: number;
  transport?: ClaudePrewarmTransport;
}

/**
 * Invisible React hook wired into `Composer` that triggers debounced Claude
 * standby pre-warming when the user starts typing in an empty new chat.
 */
export function useClaudeStandbyPrewarm({
  enabled,
  draft,
  cwd,
  model,
  permissionMode,
  effort,
  accountKey,
  debounceMs = DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS,
  transport,
}: UseClaudeStandbyPrewarmOptions): { release: () => void } {
  const controllerRef = useRef<ClaudePrewarmController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createClaudePrewarmController(transport, debounceMs);
  }

  useEffect(() => {
    controllerRef.current?.update({
      enabled,
      draft,
      params: cwd
        ? {
            cwd,
            model: model ?? null,
            permissionMode: permissionMode ?? null,
            effort: effort ?? null,
            accountKey: accountKey ?? null,
          }
        : null,
    });
  }, [enabled, draft, cwd, model, permissionMode, effort, accountKey]);

  useEffect(() => {
    return () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
    };
  }, []);

  return { release: useCallback(() => controllerRef.current?.release(), []) };
}
