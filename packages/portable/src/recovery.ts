import type { AgentEvent, RecoveryKind } from "./events";

export const RECOVERY_MESSAGES: Record<RecoveryKind, string> = {
  capacity: "The provider is at capacity. Retry or choose another available model.",
  usage_limit: "Your plan's usage limit is reached. Wait for it to reset, or continue on another model.",
  context_limit: "This chat reached the model's context limit. Compact the conversation to free up room here, or continue in a new session.",
  invalid_request: "The provider rejected this request payload (HTTP 400). This is commonly caused by long conversation history or oversized parallel tool calls — retrying in the same thread may repeat the error. Compact the conversation or continue in a new chat.",
  tool: "A tool or command failed. Review its outcome before continuing.",
  timeout: "No progress was confirmed before the timeout. The process outcome is unknown.",
  delivery_unconfirmed: "Prompt delivery could not be confirmed. Check the terminal: if your message is still in the agent's input, press Enter there to send it. To resend instead, stop the session, then press Up in the composer to recall your message.",
  unsent: "The agent never received your last prompt, so its conversation starts without it. Resend it, or send something new.",
  disconnected: "The connection was lost. The process outcome is unknown.",
  permission_expired: "The permission request expired. Check the terminal for a new request or stop the session.",
  signed_out: "The agent is signed out, or its sign-in expired. Sign in again, then retry.",
  failed: "The agent encountered an error. Review the conversation before continuing.",
};

/** What is said of a chat that goes on by itself, where nobody can stop its timer: on the phone, and of a chat on another computer. */
export const GOES_ON_SOON = { title: "Goes on soon", message: "This answer was cut off. The chat goes on by itself soon." } as const;

/**
 * A native Codex tab (#644) has no terminal until it is moved to one: what
 * the messages above send the reader to a terminal for, it says here instead.
 */
const NATIVE_RECOVERY_MESSAGES: Partial<Record<RecoveryKind, string>> = {
  delivery_unconfirmed: "Prompt delivery could not be confirmed. The agent may have acted on your message. Check the conversation and the outcome of its work before deciding whether to send it again.",
  permission_expired: "The permission request expired. Send a message to carry on, or stop the session.",
};
const NATIVE_WAITING = "Review the conversation above, then send a message or stop the session.";

/**
 * What native Codex says when a message arrives while its turn runs (#815,
 * `session_codex_stdio.rs` `Busy`): the request is refused, never the turn.
 * It is no recovery: the turn goes on, and the message is the sender's again.
 */
export const BUSY_REFUSAL = "Codex is still working on this turn, so this message was not sent.";
/** What the composer says for it, with the message back in the composer. */
export const BUSY_NOTICE = "Codex is still working on this turn, so your message was not sent. It is back in the composer: send it when the turn ends, or interrupt the turn first.";

export function isBusyRefusal(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(BUSY_REFUSAL);
}

/**
 * A slash command native Codex has no request for (#1498, `session_codex_stdio.rs` `UnsupportedCommand`), such as
 * `/clear`. Its words are the notice: they name the command and what to do instead.
 */
const UNSUPPORTED_COMMAND = /^Native Codex can't .+, so .+ was not sent\./;

/** The words of a refused command, as the composer shows them whether or not a turn runs; `null` for anything else. */
export function unsupportedCommandNotice(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return UNSUPPORTED_COMMAND.test(message) ? message : null;
}

const CHECKOUT_REFUSALS: readonly [prefix: string, notice: string][] = [
  [
    "This checkout is reserved for conflict resolution.",
    "This checkout is reserved for conflict resolution. Wait for the resolver to finish before starting another turn.",
  ],
  [
    "TerminalX is running checks on this checkout.",
    "TerminalX is running checks on this checkout. Wait for them to finish before starting another turn.",
  ],
  [
    "The conflict resolver is releasing this checkout.",
    "The conflict resolver is releasing this checkout. Retry in a moment.",
  ],
  [
    "TerminalX is merging an orchestration run's pieces into this checkout",
    "TerminalX is merging an orchestration run's pieces into this checkout and running its checks. Send it again once the merge has ended.",
  ],
  [
    "This workspace is being removed.",
    "This workspace is being removed. Nothing was sent.",
  ],
  [
    "This session is being deleted.",
    "This session is being deleted. Nothing was sent.",
  ],
  [
    "This conversation is moving to another folder.",
    "This conversation is moving to another folder. Send it again once it has moved.",
  ],
  [
    "This tab is closing.",
    "This tab is closing. Nothing was sent.",
  ],
  [
    "This tab's agent is being stopped.",
    "This tab's agent is being stopped. Send it again in a moment.",
  ],
  [
    "This chat is being reset.",
    "This chat is being reset. Try again when reset finishes.",
  ],
  [
    "Files in this checkout are being reset to an earlier turn.",
    "Files in this checkout are being reset to an earlier turn. Send it again once the reset finishes.",
  ],
];

/**
 * Checkout/session admission refusals (`issue_pipeline/admission.rs`) happen
 * before anything reaches the agent. Match known prefixes and return the
 * allowlisted notice instead of echoing raw text or turning it into a generic
 * agent failure.
 */
export function checkoutRefusalNotice(error: unknown): string | null {
  const message = (error instanceof Error ? error.message : String(error)).trim();
  const matched = CHECKOUT_REFUSALS.find(([prefix]) => message.startsWith(prefix));
  return matched ? matched[1] : null;
}

/** Request-only refusals preserve the composer without failing the running turn. */
export function requestRefusalNotice(error: unknown): string | null {
  if (isBusyRefusal(error)) return BUSY_NOTICE;
  const otherCode = otherCodeNotice(error);
  if (otherCode) return otherCode;
  const message = error instanceof Error ? error.message : String(error);
  const command = unsupportedCommandNotice(message);
  if (command) return command;
  const checkout = checkoutRefusalNotice(message);
  if (checkout) return checkout;
  return message.includes("Codex's follow-up queue is full.")
    ? "Codex's follow-up queue is full. Your message is back in the composer. Wait for a queued message to be delivered, then send it again." : null;
}

/** Clear copy for a turn that failed because the conversation reached the model's context limit (PRO-232). */
export const CONTEXT_LIMIT_MESSAGE = "This chat reached the model's context limit. Compact the conversation to free up room here, or continue in a new session.";

/** Clear copy for a turn rejected with an HTTP 400 / invalid-request payload error. */
export const INVALID_REQUEST_MESSAGE =
  "The provider rejected this request payload (HTTP 400). This is commonly caused by long conversation history or oversized parallel tool calls — retrying in the same thread may repeat the error. Compact the conversation or continue in a new chat.";

const HEADLESS_ANTIGRAVITY_LOGIN_PATTERN =
  /agy\s+acp\s+--login|no browser is available.{0,120}(?:login|sign\s*in)/i;

/** True when raw agent output instructs the user to run headless Antigravity CLI login on a remote host. */
export function isHeadlessAntigravityLoginText(text: string): boolean {
  return HEADLESS_ANTIGRAVITY_LOGIN_PATTERN.test(text);
}

/**
 * The folder holds other code than the agent was started with, and it cannot start anew yet (`STILL_AT_WORK` in
 * `outside_code.rs`). Nothing went wrong: the words say what to do, and are shown whether or not a turn runs.
 */
const OTHER_CODE_IN_FOLDER = /^What may run in this folder has changed since the agent started, and it still has something open/;

export function otherCodeNotice(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return OTHER_CODE_IN_FOLDER.test(message) ? message : null;
}

const SIGNED_OUT_PATTERN =
  /run \/login|authentication_failed|token_expired|oauth token has expired|run codex login|agent is signed out|\bsigned_out\b|agy\s+acp\s+--login|no browser is available.{0,120}(?:login|sign\s*in)/i;

const MID_TURN_AUTH_401_PATTERN =
  /\(401\)|\b(?:status|http|code|error|returned|response)(?:\s+code)?[\s:=]*401\b|\b401\s+unauthorized\b|^401\b/i;

const AUTH_DETAIL_PATTERN =
  /api key not valid|invalid api key|please pass a valid api key|unauthenticated/i;

const CONTEXT_LIMIT_PATTERN =
  /prompt is too long|context[_\s-]?length[_\s-]?exceeded|maximum context length|context window (?:is )?(?:full|exceeded|limit)|conversation is too long|input is too long|exceeds (?:the |maximum )?context|context limit|out of room in the .{0,20}context window/i;

const INVALID_REQUEST_DIRECT_PATTERN =
  /\binvalid_argument\b|request contains an invalid argument|\binvalid_request_error\b|\b(?:code|error|http|status(?:\s+code)?)(?::\s*|\s+)400\b|\b400\s+bad\s+request\b/i;

const INVALID_REQUEST_KEYWORD_PATTERN =
  /\b(?:invalid|payload|request|argument|tool)\b/i;

function matchesInvalidRequestText(text: string): boolean {
  if (INVALID_REQUEST_DIRECT_PATTERN.test(text)) return true;
  return text.includes("(400)") && INVALID_REQUEST_KEYWORD_PATTERN.test(text);
}

/** True when a failure message or agent detail reports hitting the model's context window limit. */
export function isContextLimitError(message: string, detail?: string): boolean {
  return CONTEXT_LIMIT_PATTERN.test(message) || (!!detail && CONTEXT_LIMIT_PATTERN.test(detail));
}

/** Normalized reason tag for a mid-turn authentication failure. */
export type MidTurnAuthReason = "401" | "authentication_failed" | "token_expired" | "signed_out";

/**
 * True when a turn failed mid-flight due to expired or rejected authentication
 * (`401`, `authentication_failed`, `token_expired`, or `signed_out`), eligible
 * for 1-click inline "Sign in & retry" recovery without losing chat context.
 */
export function isMidTurnAuthFailure(message: string, detail?: string): boolean {
  return midTurnAuthReason(message, detail) !== null;
}

/** Extract the normalized auth failure reason, or `null` if not an auth failure. */
export function midTurnAuthReason(message: string, detail?: string): MidTurnAuthReason | null {
  const combined = detail ? `${message}\n${detail}` : message;
  if (CONTEXT_LIMIT_PATTERN.test(combined)) return null;
  if (/authentication_failed/i.test(combined)) return "authentication_failed";
  if (/token_expired|oauth token has expired/i.test(combined)) return "token_expired";
  if (SIGNED_OUT_PATTERN.test(combined)) return "signed_out";
  if (MID_TURN_AUTH_401_PATTERN.test(combined)) return "401";
  return null;
}

/**
 * Payload sent to a pluggable remote auth-relay handler (e.g. `auth-relay/1`)
 * when a turn fails mid-flight on a remote machine or cloud workspace.
 */
export interface RemoteAuthRelayRequest {
  sessionId: string;
  tabId?: string;
  harness: string;
  machineId?: string;
  reason: MidTurnAuthReason;
  errorText: string;
  signal?: AbortSignal;
  /** Optional live progress callback for device codes and browser verification links. */
  onProgress?: (update: {
    attemptId?: string;
    verificationUrl?: string;
    userCode?: string;
    message?: string;
  }) => void;
}

/** Outcome returned by a pluggable remote auth-relay handler. */
export interface RemoteAuthRelayResult {
  status: "authenticated" | "pending" | "cancelled" | "failed";
  attemptId?: string;
  verificationUrl?: string;
  userCode?: string;
  message?: string;
}

/** Pluggable handler invoked for remote machine inline re-auth recovery. */
export type RemoteAuthRelayHandler = (
  request: RemoteAuthRelayRequest,
) => Promise<RemoteAuthRelayResult>;

/** DOM/global CustomEvent name allowing external remote auth-relay modules to hook in cleanly. */
export const REMOTE_AUTH_RELAY_EVENT = "terminalx:remote-auth-relay";

let registeredRemoteAuthRelay: RemoteAuthRelayHandler | null = null;

/**
 * Register a pluggable remote auth-relay handler (such as `auth-relay/1`).
 * Returns an unsubscribe function that restores the previous state.
 */
export function registerRemoteAuthRelay(handler: RemoteAuthRelayHandler | null): () => void {
  registeredRemoteAuthRelay = handler;
  return () => {
    if (registeredRemoteAuthRelay === handler) {
      registeredRemoteAuthRelay = null;
    }
  };
}

/** Return the currently registered remote auth-relay handler, if any. */
export function getRemoteAuthRelay(): RemoteAuthRelayHandler | null {
  return registeredRemoteAuthRelay;
}

/**
 * Invoke remote inline re-auth via the registered handler or a `REMOTE_AUTH_RELAY_EVENT`
 * listener, failing cleanly if no remote auth-relay integration is active yet.
 */
export async function invokeRemoteAuthRelay(
  request: RemoteAuthRelayRequest,
): Promise<RemoteAuthRelayResult> {
  if (registeredRemoteAuthRelay) {
    return registeredRemoteAuthRelay(request);
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    let delegated: Promise<RemoteAuthRelayResult> | null = null;
    const event = new CustomEvent(REMOTE_AUTH_RELAY_EVENT, {
      detail: {
        request,
        respond: (result: Promise<RemoteAuthRelayResult> | RemoteAuthRelayResult) => {
          delegated = Promise.resolve(result);
        },
      },
      cancelable: true,
    });
    window.dispatchEvent(event);
    if (delegated) {
      return delegated;
    }
  }
  return {
    status: "failed",
    message: "Remote sign-in relay is not available for this machine.",
  };
}

/**
 * True when a failure message or agent detail reports a provider HTTP 400 /
 * `INVALID_ARGUMENT` / `invalid_request_error` payload or tool-call rejection,
 * distinct from `signed_out` and `context_limit`.
 */
export function isInvalidRequestError(message: string, detail?: string): boolean {
  const combined = detail ? `${message}\n${detail}` : message;
  if (SIGNED_OUT_PATTERN.test(combined) || AUTH_DETAIL_PATTERN.test(combined) || CONTEXT_LIMIT_PATTERN.test(combined)) {
    return false;
  }
  return matchesInvalidRequestText(message) || (!!detail && matchesInvalidRequestText(detail));
}

/** Never echo arbitrary IPC/provider errors in recovery controls. */
export function classifyRecovery(message: string): RecoveryKind {
  // The agents' own sign-in wording only, as `recovery.rs` reads it: another service's 401 is that tool's failure.
  if (SIGNED_OUT_PATTERN.test(message)) return "signed_out";
  if (CONTEXT_LIMIT_PATTERN.test(message)) return "context_limit";
  if (isInvalidRequestError(message)) return "invalid_request";
  if (/usage.?limit|hit your|limit reached|quota/i.test(message)) return "usage_limit";
  if (/capacity|overloaded|rate.?limit|too many requests|429|529/i.test(message)) return "capacity";
  if (/timeout|timed out|no progress/i.test(message)) return "timeout";
  // The last ones as the agents name it without the word. Twin of `RecoveryKind::classify` in recovery.rs.
  if (/network|disconnect|connection|broken pipe|closed|eof|econnreset|econnrefused|enotfound|enetunreach|unable to connect|could not connect|fetch failed|socket hang up|error sending request/i.test(message)) return "disconnected";
  return "failed";
}

interface RecoverySnapshotCache {
  len: number;
  first: AgentEvent | undefined;
  last: AgentEvent | undefined;
  kind: RecoveryKind | null;
}

const recoverySnapshotCache = new WeakMap<readonly AgentEvent[], RecoverySnapshotCache>();

/**
 * Record the exact recovery state for an immutable event snapshot (such as
 * `ConversationView.events()`), avoiding a rescan when callers pass it to
 * `recoveryFromEvents`.
 */
export function cacheRecoveryForSnapshot(events: readonly AgentEvent[], kind: RecoveryKind | null): void {
  recoverySnapshotCache.set(events, {
    len: events.length,
    first: events[0],
    last: events[events.length - 1],
    kind,
  });
}

/** Advance recovery state by one event in O(1), matching `recoveryFromEvents`. */
export function stepRecovery(current: RecoveryKind | null, event: AgentEvent): RecoveryKind | null {
  if (event.subagent) return current;
  const p = event.payload;
  if (p.type === "recovery") return p.kind;
  if (p.type === "user_message" && !p.queued) return null;
  if (current === "timeout" && isTimeoutClearingProgress(p)) return null;
  return current;
}

export function recoveryFromEvents(events: readonly AgentEvent[]): RecoveryKind | null {
  const len = events.length;
  if (len === 0) return null;
  const cached = recoverySnapshotCache.get(events);
  if (cached && cached.len === len && cached.first === events[0] && cached.last === events[len - 1]) {
    return cached.kind;
  }
  // Scan backwards from the tail: the latest `recovery` or non-queued `user_message`
  // fully determines the result, and any timeout-clearing progress after a `timeout`
  // clears it immediately.
  let sawTimeoutProgress = false;
  for (let i = len - 1; i >= 0; i--) {
    const event = events[i];
    if (event.subagent) continue;
    const p = event.payload;
    if (p.type === "user_message" && !p.queued) return null;
    if (p.type === "recovery") {
      return p.kind === "timeout" && sawTimeoutProgress ? null : p.kind;
    }
    if (!sawTimeoutProgress && isTimeoutClearingProgress(p)) {
      sawTimeoutProgress = true;
    }
  }
  return null;
}

function isTimeoutClearingProgress(p: AgentEvent["payload"]): boolean {
  switch (p.type) {
    case "tool_call_started":
    case "tool_call_completed":
    case "assistant_text":
    case "reasoning":
    case "file_edits":
    case "model_request_started":
    case "turn_started":
      return true;
    case "delta":
      return p.delta === "text_delta" || p.delta === "thinking_delta" || p.delta === "input_delta";
    case "turn_completed":
      return p.status === "ok";
    default:
      return false;
  }
}

// A new conversation turn, never a replay of tool input or the original prompt.
export const RECOVERY_PROMPT = "Review the previous interrupted or failed turn and check the current outcome first. Do not repeat completed tool calls. If a command may still be running or its side effects are unknown, verify its state before taking further action. Continue only the unfinished work; ask me if you cannot safely determine what remains.";

// The light nudge (#665): what a reader would type to have the agent carry on in the same conversation.
export const CONTINUE_PROMPT = "continue";

/** What the recovery banner offers, the same on every screen that draws one. */
export interface RecoveryOffer {
  title: string;
  message: string;
  signIn: boolean;
  /** Unsent: the last prompt goes again as it was sent; there is no turn to retry. */
  resend: boolean;
  /** Compact the conversation in place to trim oversized history before continuing. */
  compact: boolean;
  /** Signed out, a retry only fails again until the agent is signed in: it is offered second, for after. */
  retry: "Retry" | "Retry safely" | null;
  /** Send "continue" in this same conversation, with no stop first. */
  sendContinue: boolean;
  /** Retry on another model, for a provider at capacity or a plan out of usage. */
  chooseModel: boolean;
  continueInNewSession: boolean;
}

export function recoveryOffer(kind: RecoveryKind | null, { asks, limitReset = false, canResend = false, canSendContinue = false, canSignIn = false, native = false, goesOn = false }: {
  /** Requests waiting for an answer: the banner then only says so, and nothing else answers them by accident. */
  asks: number;
  /** A usage limit whose window has reset. */
  limitReset?: boolean;
  canResend?: boolean;
  canSendContinue?: boolean;
  canSignIn?: boolean;
  /** A native Codex tab (#644): it has no terminal until it is moved to one, so nothing points there. */
  native?: boolean;
  /** The chat goes on by itself soon (`goesOn.ts`): what sends a message, or starts the work elsewhere, would do it twice. */
  goesOn?: boolean;
}): RecoveryOffer {
  const open = asks === 0;
  if (goesOn && open && kind === "disconnected") {
    return { ...GOES_ON_SOON,
      signIn: false, resend: false, compact: false, retry: null, sendContinue: false, chooseModel: false, continueInNewSession: false };
  }
  return {
    title: asks ? "Waiting for input" : kind === "usage_limit" ? "Usage limit reached" : kind === "context_limit" ? "Context limit reached" : kind === "invalid_request" ? "Request rejected (HTTP 400)" : kind === "signed_out" ? "Signed out" : kind === "unsent" ? "Prompt not received" : kind ? "Needs attention" : "Waiting for input",
    message: kind ? (native ? NATIVE_RECOVERY_MESSAGES[kind] : undefined) ?? RECOVERY_MESSAGES[kind]
      : asks ? "Review the pending request to continue." : native ? NATIVE_WAITING : "Check the terminal for a pending decision, or stop the session.",
    signIn: kind === "signed_out" && canSignIn && open,
    resend: kind === "unsent" && canResend && open,
    compact: (kind === "context_limit" || kind === "invalid_request") && open,
    retry: kind && kind !== "usage_limit" && kind !== "context_limit" && kind !== "permission_expired" && kind !== "delivery_unconfirmed" && kind !== "unsent" && open
      ? (kind === "signed_out" || kind === "invalid_request" ? "Retry" : "Retry safely") : null,
    // "continue" only where the turn has ended or the agent's process has gone (a send starts it again): a usage
    // limit once its window has reset, and signed out as the step after signing in. Not on a turn still open (a
    // timeout, or an older log's failed tool), where it would queue behind it; not when delivery is unconfirmed,
    // where the unsent prompt may still be in the CLI's input and "continue" would only wait behind it (#722); not
    // over a request, which it would answer.
    sendContinue: canSendContinue && open && (kind === "failed" || kind === "capacity" || kind === "disconnected" || kind === "signed_out" || (kind === "usage_limit" && limitReset)),
    chooseModel: (kind === "capacity" || kind === "usage_limit") && open,
    continueInNewSession: kind !== null,
  };
}
