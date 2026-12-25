/**
 * Typed IPC wrapper for ephemeral side questions (`ask_side_question` / `cancel_side_question`).
 *
 * Executes isolated, read-only side questions against the Rust backend without
 * mutating or polluting the active session's transcript, history, or files.
 */
import { invoke } from "@tauri-apps/api/core";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type {
  SideQuestionContextSnapshot,
  SideQuestionMessage,
  SideQuestionResponder,
} from "@/lib/sideQuestions";

export const DEFAULT_IPC_CONTEXT_MAX_CHARS = 12_000;

export interface AskSideQuestionRequest {
  question: string;
  contextSummary?: string;
  cwd?: string;
  harness?: string;
  model?: string;
  sessionId?: string;
  tabId?: string;
  requestId?: string;
}

export interface AskSideQuestionResponse {
  answer: string;
  harness: string;
  model: string;
  durationMs: number;
}

export interface SideQuestionResponderOptions {
  sessionId?: string;
  tabId?: string;
  cwd?: string;
  harness?: string;
  model?: string;
  maxContextChars?: number;
  /**
   * Invoked with the active requestId while in flight, and `(null, settledRequestId)` once that
   * request settles so callers can avoid clobbering a newer in-flight request ID.
   */
  onActiveRequestChange?: (requestId: string | null, settledRequestId?: string) => void;
}

let requestCounter = 0;

function nextRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `sq-${crypto.randomUUID()}`;
  }
  return `sq-${Date.now().toString(36)}-${++requestCounter}`;
}

function cleanOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Format a read-only context summary combining the bounded session snapshot and
 * any prior ephemeral Q&A in the side-question thread (excluding the newly asked question).
 */
export function buildSideQuestionContextSummary(
  snapshot: SideQuestionContextSnapshot,
  priorMessages: readonly SideQuestionMessage[] = [],
  currentQuestion?: string,
  maxChars = DEFAULT_IPC_CONTEXT_MAX_CHARS,
): string | undefined {
  const sections: string[] = [];

  if (snapshot.turns.length > 0) {
    const turnLines = snapshot.turns.map(
      (entry) => `${entry.role === "user" ? "User" : "Assistant"}: ${entry.text}`,
    );
    if (snapshot.truncated) {
      turnLines.push("(Earlier session turns omitted to stay within snapshot budget.)");
    }
    sections.push(`Recent session turns:\n${turnLines.join("\n")}`);
  }

  // `askSideQuestion` appends the current user question to `thread.messages` before invoking
  // the responder; exclude that trailing entry so it is not duplicated in `contextSummary`.
  const trimmedCurrent = currentQuestion?.trim();
  const previous =
    trimmedCurrent &&
    priorMessages.length > 0 &&
    priorMessages[priorMessages.length - 1]?.role === "user" &&
    priorMessages[priorMessages.length - 1]?.text.trim() === trimmedCurrent
      ? priorMessages.slice(0, -1)
      : priorMessages;

  if (previous.length > 0) {
    const priorLines = previous.map(
      (msg) => `${msg.role === "user" ? "User" : "Assistant"}: ${msg.text}`,
    );
    sections.push(`Prior side-question exchange:\n${priorLines.join("\n")}`);
  }

  if (sections.length === 0) return undefined;
  const combined = sections.join("\n\n").trim();
  if (combined.length <= maxChars) return combined;
  if (maxChars <= 1) return "…";
  return `${combined.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Invoke the Rust `ask_side_question` Tauri command cleanly. */
export async function invokeAskSideQuestion(
  request: AskSideQuestionRequest,
): Promise<AskSideQuestionResponse> {
  const question = request.question.trim();
  if (!question) {
    throw new Error("Type a side question first.");
  }

  const payload: Record<string, string> = { question };
  const contextSummary = cleanOptional(request.contextSummary);
  const cwd = cleanOptional(request.cwd);
  const harness = cleanOptional(request.harness);
  const model = cleanOptional(request.model);
  const sessionId = cleanOptional(request.sessionId);
  const tabId = cleanOptional(request.tabId);
  const requestId = cleanOptional(request.requestId);

  if (contextSummary) payload.contextSummary = contextSummary;
  if (cwd) payload.cwd = cwd;
  if (harness) payload.harness = harness;
  if (model) payload.model = model;
  if (sessionId) payload.sessionId = sessionId;
  if (tabId) payload.tabId = tabId;
  if (requestId) payload.requestId = requestId;

  const response = await invoke<AskSideQuestionResponse | string>("ask_side_question", {
    request: payload,
  });
  if (typeof response === "string") {
    const trimmed = response.trim();
    if (!trimmed) throw new Error("No answer was returned. Try again.");
    return {
      answer: trimmed,
      harness: harness ?? "claude",
      model: model ?? "",
      durationMs: 0,
    };
  }
  const answer = response?.answer?.trim() ?? "";
  if (!answer) {
    throw new Error("No answer was returned. Try again.");
  }
  return {
    answer,
    harness: response.harness ?? harness ?? "claude",
    model: response.model ?? model ?? "",
    durationMs: typeof response.durationMs === "number" ? response.durationMs : 0,
  };
}

/** Best-effort cancel for an in-flight side question request. */
export function cancelSideQuestion(requestId: string): void {
  const trimmed = requestId.trim();
  if (!trimmed) return;
  void invoke("cancel_side_question", { requestId: trimmed }).catch(() => undefined);
}

/**
 * Create a live `SideQuestionResponder` backed by the `ask_side_question` Tauri command
 * for use in `TabView` → `Composer` → `SideQuestionDrawer`.
 */
export function createSideQuestionResponder(
  options: SideQuestionResponderOptions = {},
): SideQuestionResponder {
  return async ({ question, snapshot, thread }) => {
    const requestId = nextRequestId();
    options.onActiveRequestChange?.(requestId);
    try {
      const contextSummary = buildSideQuestionContextSummary(
        snapshot,
        thread.messages,
        question,
        options.maxContextChars,
      );
      const response = await invokeAskSideQuestion({
        question,
        contextSummary,
        cwd: options.cwd,
        harness: options.harness,
        model: options.model,
        sessionId: options.sessionId,
        tabId: options.tabId,
        requestId,
      });
      return response.answer;
    } finally {
      options.onActiveRequestChange?.(null, requestId);
    }
  };
}

/** Best-effort cancel for an in-flight VM side question (`ai-assist/1`, C7). Never calls local Tauri invoke. */
export async function cancelRemoteSideQuestion(client: WorkspaceRpcClient, requestId: string): Promise<void> {
  const trimmed = requestId.trim();
  if (!trimmed) return;
  await client.cancelSideQuestion(trimmed).catch(() => undefined);
}

/**
 * Create a `SideQuestionResponder` backed strictly by the remote runtime's `ai-assist/1` RPC
 * (`session.askSideQuestion`). Cloud session text is NEVER sent to local Tauri commands.
 */
export function createRemoteSideQuestionResponder(
  client: WorkspaceRpcClient,
  options: {
    sessionId: string;
    tabId: string;
    model?: string;
    maxContextChars?: number;
    onActiveRequestChange?: (requestId: string | null, settledRequestId?: string) => void;
  },
): SideQuestionResponder {
  return async ({ question, snapshot, thread }) => {
    const trimmed = question.trim();
    if (!trimmed) throw new Error("Type a side question first.");
    const requestId = nextRequestId();
    options.onActiveRequestChange?.(requestId);
    try {
      const contextSummary = buildSideQuestionContextSummary(
        snapshot,
        thread.messages,
        trimmed,
        options.maxContextChars,
      );
      const response = await client.askSideQuestion({
        sessionId: options.sessionId,
        tabId: options.tabId,
        question: trimmed,
        contextSummary,
        model: cleanOptional(options.model),
        requestId,
      });
      const answer = response?.answer?.trim() ?? "";
      if (!answer) throw new Error("No answer was returned. Try again.");
      return answer;
    } finally {
      options.onActiveRequestChange?.(null, requestId);
    }
  };
}
