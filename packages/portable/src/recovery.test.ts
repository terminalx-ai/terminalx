import { describe, expect, it } from "vitest";
import type { AgentEvent } from "./events";
import {
  checkoutRefusalNotice,
  classifyRecovery,
  getRemoteAuthRelay,
  invokeRemoteAuthRelay,
  isContextLimitError,
  isInvalidRequestError,
  isMidTurnAuthFailure,
  midTurnAuthReason,
  RECOVERY_MESSAGES,
  recoveryFromEvents,
  recoveryOffer,
  registerRemoteAuthRelay,
  REMOTE_AUTH_RELAY_EVENT,
  requestRefusalNotice,
} from "./recovery";

describe("the recovery offer the desktop and the phone share", () => {
  it("says of a prompt that never arrived only that, since the conversation may have begun long before it", () => {
    const offer = recoveryOffer("unsent", { asks: 0, canResend: true });
    expect(offer).toMatchObject({ resend: true, message: "The agent never received your last prompt. Resend it, or send something new." });
  });
  it("preserves native delivery uncertainty without inviting an automatic resend", () => {
    const offer = recoveryOffer("delivery_unconfirmed", { asks: 0, native: true, canResend: true, canSendContinue: true });
    expect(offer).toMatchObject({ resend: false, retry: null, sendContinue: false });
    expect(offer.message).toContain("may have acted");
    expect(offer.message).not.toContain("if your message is not there");
  });
  it("retries a failed turn safely, continues it, or carries it into a new session", () => {
    const offer = recoveryOffer("failed", { asks: 0, canResend: true, canSendContinue: true });
    expect(offer).toMatchObject({ title: "Needs attention", retry: "Retry safely", sendContinue: true, resend: false, chooseModel: false, continueInNewSession: true });
  });

  it("offers nothing that sends or starts the work again while the chat goes on by itself", () => {
    const facts = { asks: 0, canResend: true, canSendContinue: true };
    expect(recoveryOffer("disconnected", facts)).toMatchObject({ retry: "Retry safely", sendContinue: true, continueInNewSession: true });
    expect(recoveryOffer("disconnected", { ...facts, goesOn: true })).toMatchObject({ title: "Goes on soon", retry: null, sendContinue: false, continueInNewSession: false });
    // A question comes first, and another warning is its own.
    expect(recoveryOffer("disconnected", { ...facts, asks: 1, goesOn: true }).title).toBe("Waiting for input");
    expect(recoveryOffer("signed_out", { ...facts, goesOn: true })).toEqual(recoveryOffer("signed_out", facts));
  });

  it("resends a prompt the agent never had instead of retrying a turn that never was", () => {
    expect(recoveryOffer("unsent", { asks: 0, canResend: true })).toMatchObject({ title: "Prompt not received", resend: true, retry: null });
    expect(recoveryOffer("unsent", { asks: 0, canResend: false }).resend).toBe(false);
  });

  it("offers another model at capacity or out of usage, and continue only once a usage window has reset", () => {
    expect(recoveryOffer("capacity", { asks: 0, canSendContinue: true })).toMatchObject({ chooseModel: true, sendContinue: true, retry: "Retry safely" });
    expect(recoveryOffer("usage_limit", { asks: 0, canSendContinue: true })).toMatchObject({ chooseModel: true, sendContinue: false, retry: null });
    expect(recoveryOffer("usage_limit", { asks: 0, canSendContinue: true, limitReset: true }).sendContinue).toBe(true);
  });

  it("puts a retry after signing in, and offers signing in only where it can be done", () => {
    expect(recoveryOffer("signed_out", { asks: 0, canSignIn: true })).toMatchObject({ signIn: true, retry: "Retry" });
    expect(recoveryOffer("signed_out", { asks: 0 }).signIn).toBe(false);
  });

  it("never offers an action that would answer a waiting request or clear an unsent prompt", () => {
    expect(recoveryOffer("failed", { asks: 1, canResend: true, canSendContinue: true })).toMatchObject({ title: "Waiting for input", retry: null, sendContinue: false, chooseModel: false });
    expect(recoveryOffer("delivery_unconfirmed", { asks: 0, canSendContinue: true })).toMatchObject({ retry: null, sendContinue: false });
    expect(recoveryOffer(null, { asks: 0 })).toMatchObject({ retry: null, continueInNewSession: false });
  });

  it("points a waiting native Codex tab at its conversation, not at a terminal it does not have (#644)", () => {
    const native = recoveryOffer(null, { asks: 0, native: true });
    expect(native).toMatchObject({ title: "Waiting for input", message: "Review the conversation above, then send a message or stop the session." });
    expect(native.message).not.toMatch(/terminal/i);
    // A tab whose agent runs in its terminal is told to look there, as before.
    expect(recoveryOffer(null, { asks: 0 }).message).toBe("Check the terminal for a pending decision, or stop the session.");
    // A request says the same on either.
    expect(recoveryOffer(null, { asks: 1, native: true }).message).toBe("Review the pending request to continue.");
  });

  it("never sends a native Codex tab to a terminal for any recovery, and leaves the rest as they are (#644)", () => {
    const kinds = Object.keys(RECOVERY_MESSAGES) as (keyof typeof RECOVERY_MESSAGES)[];
    for (const kind of kinds) {
      const native = recoveryOffer(kind, { asks: 0, native: true });
      expect(native.message, kind).not.toMatch(/terminal/i);
      // Only the wording changes: what is offered is the same.
      expect({ ...native, message: "" }, kind).toEqual({ ...recoveryOffer(kind, { asks: 0 }), message: "" });
      if (!/terminal/i.test(RECOVERY_MESSAGES[kind])) expect(native.message, kind).toBe(RECOVERY_MESSAGES[kind]);
    }
    expect(recoveryOffer("permission_expired", { asks: 0, native: true }).message).toBe("The permission request expired. Send a message to carry on, or stop the session.");
    // A terminal tab is still sent there.
    expect(recoveryOffer("permission_expired", { asks: 0 }).message).toMatch(/Check the terminal/);
  });

  it("classifies context overflow as context_limit and keeps Compact-in-place wording intact", () => {
    for (const msg of ["Prompt is too long", "context_length_exceeded", "context window limit reached", "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."]) {
      expect(classifyRecovery(msg)).toBe("context_limit");
    }
    const offer = recoveryOffer("context_limit", { asks: 0, canSendContinue: true });
    expect(offer).toMatchObject({
      title: "Context limit reached",
      compact: true,
      retry: null,
      sendContinue: false,
      continueInNewSession: true,
    });
    expect(isContextLimitError(offer.message)).toBe(true);
  });

  it.each([
    ["API Error: Unable to connect to API (ECONNRESET)", "disconnected"],
    ["getaddrinfo ENOTFOUND api.example.com", "disconnected"],
    ["TypeError: fetch failed", "disconnected"],
    ["socket hang up", "disconnected"],
    ["Unable to connect: 429 too many requests", "capacity"],
    ["failed to read the file", "failed"],
  ])("names a lost connection as the agents say it: %s", (message, kind) => {
    expect(classifyRecovery(message)).toBe(kind);
  });

  it("classifies HTTP 400 / INVALID_ARGUMENT / invalid_request_error distinctly from signed_out and context_limit", () => {
    for (const msg of [
      "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      "Error 400: Request contains an invalid argument.",
      "HTTP 400 Bad Request: oversized tool call payload",
      "invalid_request_error: messages.14.content: tool_use block malformed",
      "Provider returned code 400 while executing turn",
    ]) {
      expect(classifyRecovery(msg), msg).toBe("invalid_request");
      expect(isInvalidRequestError(msg), msg).toBe(true);
    }

    // Separate from context_limit even when wrapped inside invalid_request_error / HTTP 400.
    expect(classifyRecovery("invalid_request_error (code 400): prompt is too long")).toBe("context_limit");
    expect(isInvalidRequestError("Error 400: context_length_exceeded")).toBe(false);

    // Separate from signed_out and auth errors.
    expect(classifyRecovery("INVALID_ARGUMENT (code 400): Invalid API key · Please run /login")).toBe("signed_out");
    expect(isInvalidRequestError("INVALID_ARGUMENT (code 400): API key not valid")).toBe(false);

    // Unrelated numbers (e.g. port 4000) stay failed.
    expect(classifyRecovery("Server exited on port 4000")).toBe("failed");
    expect(isInvalidRequestError("Server exited on port 4000")).toBe(false);

    const offer = recoveryOffer("invalid_request", { asks: 0, canSendContinue: true });
    expect(offer).toMatchObject({
      title: "Request rejected (HTTP 400)",
      compact: true,
      retry: "Retry",
      sendContinue: false,
      chooseModel: false,
      continueInNewSession: true,
    });
    expect(offer.message).toContain("HTTP 400");
    expect(offer.message).toContain("Compact");
  });

  it("clears a stale timeout recovery when real agent progress arrives", () => {
    let seq = 1;
    const ev = (payload: AgentEvent["payload"], subagent?: AgentEvent["subagent"]): AgentEvent => ({
      id: `e-${seq}`,
      sessionId: "s1",
      tabId: "t1",
      harness: "antigravity",
      seq: seq++,
      ts: "2026-12-06T00:00:00Z",
      subagent,
      payload,
    });
    const timeout = ev({ type: "recovery", kind: "timeout" });

    expect(recoveryFromEvents([timeout])).toBe("timeout");
    expect(recoveryFromEvents([timeout, ev({ type: "tool_call_started", callId: "c1", name: "Bash", toolType: "shell", input: {} })])).toBeNull();
    expect(recoveryFromEvents([timeout, ev({ type: "tool_call_completed", callId: "c1", result: { text: "ok", isError: false } })])).toBeNull();
    expect(recoveryFromEvents([timeout, ev({ type: "assistant_text", text: "still running" })])).toBeNull();
    expect(recoveryFromEvents([timeout, ev({ type: "reasoning", text: "checking" })])).toBeNull();
    expect(recoveryFromEvents([timeout, ev({ type: "delta", delta: "text_delta", block: { messageId: "m1", index: 0 }, text: "chunk" })])).toBeNull();
    expect(recoveryFromEvents([timeout, ev({ type: "delta", delta: "thinking_delta", block: { messageId: "m1", index: 0 }, text: "thought" })])).toBeNull();
    expect(recoveryFromEvents([timeout, ev({ type: "turn_started" })])).toBeNull();
    expect(recoveryFromEvents([timeout, ev({ type: "turn_completed", status: "ok", authFailed: false })])).toBeNull();

    // Non-timeout recoveries (e.g. failed, signed_out) are not implicitly cleared by progress events.
    const failed = ev({ type: "recovery", kind: "failed" });
    expect(recoveryFromEvents([failed, ev({ type: "tool_call_completed", callId: "c1", result: { text: "late", isError: false } })])).toBe("failed");

    // Subagent events do not clear main-tab recovery.
    expect(
      recoveryFromEvents([
        timeout,
        ev({ type: "assistant_text", text: "subagent note" }, { id: "sub-1" }),
      ]),
    ).toBe("timeout");
  });

  it("detects mid-turn auth failures (401, authentication_failed, token_expired, signed_out) and invokes pluggable remote auth-relay", async () => {
    expect(midTurnAuthReason("HTTP 401 Unauthorized")).toBe("401");
    expect(midTurnAuthReason("authentication_failed: session expired")).toBe("authentication_failed");
    expect(midTurnAuthReason("provider error", "token_expired")).toBe("token_expired");
    expect(midTurnAuthReason("signed_out")).toBe("signed_out");
    expect(isMidTurnAuthFailure("API Error (401): invalid session")).toBe(true);
    // Avoid false positives on unrelated numbers or context overflows.
    expect(isMidTurnAuthFailure("Listening on port 4010")).toBe(false);
    expect(isMidTurnAuthFailure("panic at app.rs:401:9")).toBe(false);
    expect(isMidTurnAuthFailure("context_length_exceeded (401)")).toBe(false);

    // Without a registered handler, returns clean failed result.
    expect(getRemoteAuthRelay()).toBeNull();
    const missing = await invokeRemoteAuthRelay({
      sessionId: "s1",
      harness: "claude",
      reason: "401",
      errorText: "HTTP 401",
    });
    expect(missing.status).toBe("failed");

    // Pluggable handler (e.g. auth-relay/1) intercepts remote re-auth cleanly.
    const unsubscribe = registerRemoteAuthRelay(async (req) => ({
      status: "authenticated",
      message: `relayed:${req.machineId ?? "none"}:${req.reason}`,
    }));
    try {
      const ok = await invokeRemoteAuthRelay({
        sessionId: "s1",
        tabId: "t1",
        harness: "codex",
        machineId: "m-remote",
        reason: "token_expired",
        errorText: "token_expired",
      });
      expect(ok).toEqual({
        status: "authenticated",
        message: "relayed:m-remote:token_expired",
      });
    } finally {
      unsubscribe();
    }
    expect(getRemoteAuthRelay()).toBeNull();
    expect(REMOTE_AUTH_RELAY_EVENT).toBe("terminalx:remote-auth-relay");
  });

  it("classifies headless Antigravity CLI login instructions as signed_out (A5)", () => {
    const raw = "No browser is available here. Run `agy acp --login` in a terminal on this machine to authenticate.";
    expect(classifyRecovery(raw)).toBe("signed_out");
    expect(isMidTurnAuthFailure(raw)).toBe(true);
    expect(midTurnAuthReason(raw)).toBe("signed_out");
    expect(classifyRecovery("Please run agy acp --login first")).toBe("signed_out");
  });

  it("recognizes checkout admission refusals as allowlisted request notices instead of generic agent errors", () => {
    const conflict = "This checkout is reserved for conflict resolution. Wait for the resolver to finish before starting another turn.";
    const checks = "TerminalX is running checks on this checkout. Wait for them to finish before starting another turn.";
    const resetFiles = "Files in this checkout are being reset to an earlier turn. Send it again once the reset finishes.";
    expect(checkoutRefusalNotice(new Error(conflict))).toBe(conflict);
    expect(requestRefusalNotice(new Error(conflict))).toBe(conflict);
    expect(checkoutRefusalNotice(checks)).toBe(checks);
    expect(requestRefusalNotice(checks)).toBe(checks);
    expect(checkoutRefusalNotice(resetFiles)).toBe(resetFiles);
    expect(requestRefusalNotice(resetFiles)).toBe(resetFiles);
    // Returns allowlisted text only (never echoes arbitrary trailing text) and refuses substring smuggling.
    expect(checkoutRefusalNotice("This tab is closing. Extra untrusted detail")).toBe("This tab is closing. Nothing was sent.");
    expect(checkoutRefusalNotice("Provider error: This checkout is reserved for conflict resolution.")).toBeNull();
    expect(checkoutRefusalNotice("provider exited (1)")).toBeNull();
  });

  it("matches forward state-machine semantics when scanning backwards across queued prompts, subagent events, and multiple recoveries", () => {
    const mk = (seq: number, payload: AgentEvent["payload"], subagent?: { id: string }): AgentEvent => ({
      id: `r-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "", payload,
      ...(subagent ? { subagent } : {}),
    });
    expect(recoveryFromEvents([])).toBeNull();
    // Queued user_message does not clear an active recovery; non-queued user_message does.
    expect(recoveryFromEvents([
      mk(1, { type: "recovery", kind: "capacity" }),
      mk(2, { type: "user_message", text: "still queued", queued: true }),
    ])).toBe("capacity");
    expect(recoveryFromEvents([
      mk(1, { type: "recovery", kind: "capacity" }),
      mk(2, { type: "user_message", text: "sent", queued: false }),
      mk(3, { type: "assistant_text", text: "ok" }),
    ])).toBeNull();
    // Subagent recovery and subagent progress are ignored.
    expect(recoveryFromEvents([
      mk(1, { type: "recovery", kind: "timeout" }),
      mk(2, { type: "assistant_text", text: "child progress" }, { id: "sub-1" }),
      mk(3, { type: "recovery", kind: "failed" }, { id: "sub-1" }),
    ])).toBe("timeout");
    // A newer recovery overrides an older one even when progress happened between them.
    expect(recoveryFromEvents([
      mk(1, { type: "recovery", kind: "timeout" }),
      mk(2, { type: "assistant_text", text: "cleared timeout" }),
      mk(3, { type: "recovery", kind: "signed_out" }),
      mk(4, { type: "assistant_text", text: "does not clear signed_out" }),
    ])).toBe("signed_out");
  });
});
