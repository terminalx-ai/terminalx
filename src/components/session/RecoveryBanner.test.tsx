import { clockTime } from "@terminalx/portable/heldQueue";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyRecovery } from "@/lib/recovery";
import { RecoveryBanner } from "./RecoveryBanner";
import { askDetail } from "@/components/chat/AskCards";
import { buildTranscript, type PendingAsk } from "@/lib/transcript";
import type { AgentEvent } from "@/types/events";
import { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { FakeAgentRuntime } from "@/test/fakeAgentRuntime";
import { usePickerModels } from "@/lib/cloudModels";
import type { ModelInfo } from "@/lib/api";

const ask: PendingAsk = {
  seq: 1, kind: "permission", requestId: "request", toolUseId: "call", toolName: "Bash",
  input: { command: "TOKEN=secret /Users/private/run" }, description: "secret request details",
  options: [{ id: "allow", kind: "allow_once", label: "unsafe secret" }, { id: "deny", kind: "deny", label: "Deny" }],
};
const props = () => ({ kind: null, waiting: false, asks: [], busy: false, models: [], onPermission: vi.fn(), onQuestions: vi.fn(), onRetry: vi.fn(), onStop: vi.fn(), onContinue: vi.fn() });
afterEach(cleanup);

describe("session recovery UI smoke", () => {
  it("says the agent is signed out and offers to sign in before a retry", () => {
    for (const text of ["Login expired · Please run /login", "Invalid API key · Please run /login", "Not logged in · Please run /login", "Please run codex login"]) {
      expect(classifyRecovery(text)).toBe("signed_out");
    }
    expect(classifyRecovery("The agent is signed out, or its sign-in expired. Sign in again, then retry.")).toBe("signed_out");
    const p = { ...props(), onSignIn: vi.fn() };
    const { rerender } = render(<RecoveryBanner {...p} kind="signed_out" />);
    expect(screen.getByText("Signed out")).toBeTruthy();
    expect(screen.queryByText(/encountered an error/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry safely" })).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Sign in", "Retry", "Stop session", "Continue in new session"]);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(p.onSignIn).toHaveBeenCalledOnce();
    // An agent with no sign-in of its own here still says what is wrong, and leaves the retry.
    rerender(<RecoveryBanner {...props()} kind="signed_out" />);
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    // When local sign-in is blocked (e.g. worktree removed or gate), Sign in is disabled and says why.
    const blockedClick = vi.fn();
    rerender(<RecoveryBanner {...props()} kind="signed_out" onSignIn={blockedClick} signInDisabledReason="This session’s worktree was removed." />);
    const blockedWrap = screen.getByTestId("recovery-sign-in-unavailable");
    expect(blockedWrap.getAttribute("title")).toBe("This session’s worktree was removed.");
    const disabledBtn = blockedWrap.querySelector("button") as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    expect(screen.getByTestId("recovery-sign-in-note").textContent).toBe("This session’s worktree was removed.");
    fireEvent.click(disabledBtn);
    expect(blockedClick).not.toHaveBeenCalled();
  });

  it("offers a prompt the agent never received back, in place of a retry (#663)", () => {
    // Raised by a launch, never classified out of an error's text.
    expect(classifyRecovery("The agent never received your last prompt")).not.toBe("unsent");
    const p = { ...props(), onResend: vi.fn() };
    const { rerender } = render(<RecoveryBanner {...p} kind="unsent" />);
    expect(screen.getByText("Prompt not received")).toBeTruthy();
    expect(screen.getByText(/never received your last prompt/)).toBeTruthy();
    // There is no turn to retry: the prompt itself is what goes again.
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Resend last prompt", "Stop session", "Continue in new session"]);
    fireEvent.click(screen.getByRole("button", { name: "Resend last prompt" }));
    expect(p.onResend).toHaveBeenCalledOnce();
    // A tab that cannot resend (a cloud tab, a reader who may not send) still says what happened.
    rerender(<RecoveryBanner {...props()} kind="unsent" />);
    expect(screen.queryByRole("button", { name: "Resend last prompt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry safely" })).toBeNull();
    // While busy, it waits.
    rerender(<RecoveryBanner {...p} kind="unsent" busy />);
    expect((screen.getByRole("button", { name: "Resend last prompt" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("never sends a waiting native Codex tab to a terminal it does not have, and still sends a terminal tab there (#644)", () => {
    const { rerender } = render(<RecoveryBanner {...props()} waiting native />);
    expect(screen.getByText("Waiting for input")).toBeTruthy();
    expect(screen.getByText("Review the conversation above, then send a message or stop the session.")).toBeTruthy();
    expect(screen.queryByText(/Check the terminal/)).toBeNull();
    rerender(<RecoveryBanner {...props()} waiting />);
    expect(screen.getByText("Check the terminal for a pending decision, or stop the session.")).toBeTruthy();
  });

  it("keeps hook context through transcript replay and names an explicit workdir but not the session directory the header already names (PRO-382)", () => {
    // The real Codex PreToolUse event has Bash + command, not the original
    // exec_command arguments the previous UI-only fixture supplied.
    const event: AgentEvent = JSON.parse(`{
      "id":"permission-event", "sessionId":"s", "tabId":"t", "harness":"codex", "seq":1, "ts":"2026-10-26T00:00:00Z",
      "payload":{"type":"permission_requested", "requestId":"r", "toolUseId":"", "toolName":"Bash",
        "input":{"command":"git status --short --branch"}, "cwd":"/workspace/app",
        "reason":"Approval is required because this session is set to Ask every time.", "options":[]}
    }`);
    const { rerender } = render(<RecoveryBanner {...props()} waiting asks={buildTranscript([event], true).pendingAsks} />);
    expect(screen.queryByText("/workspace/app")).toBeNull();
    expect(screen.queryByText(/Session directory:/)).toBeNull();
    expect(screen.getByTestId("permission-reason").textContent).toBe("Approval is required because this session is set to Ask every time.");
    expect(screen.queryByTestId("permission-agent-note")).toBeNull();
    if (event.payload.type !== "permission_requested") throw new Error("permission fixture");
    event.payload.input = { command: "pwd", workdir: "/workspace/other", justification: "Inspect the selected checkout" };
    rerender(<RecoveryBanner {...props()} waiting asks={buildTranscript([event], true).pendingAsks} />);
    expect(screen.getByText("/workspace/other")).toBeTruthy();
    expect(screen.getByText(/Working directory:/)).toBeTruthy();
    expect(screen.queryByText("/workspace/app")).toBeNull();
    expect(screen.getByTestId("permission-agent-note").textContent).toBe("Agent: Inspect the selected checkout");
  });

  it("shows the full local Codex command, working directory and reason before approval", () => {
    const command = `printf 'keep  two spaces\\n'\n${"echo next\n".repeat(40)}echo final-command`;
    const local: PendingAsk = { ...ask, toolName: "exec_command", input: { cmd: command, workdir: "/workspace/app", justification: "Run the focused regression test" }, description: undefined };
    render(<RecoveryBanner {...props()} waiting asks={[local]} />);
    expect(screen.getByTestId("permission-detail").textContent).toBe(command);
    expect(screen.getByText("/workspace/app")).toBeTruthy();
    expect(screen.getByText("Run the focused regression test")).toBeTruthy();
    expect(screen.getByText("Run a command?")).toBeTruthy();
  });

  it("shows capacity recovery, model selection, then a permission request with allow, deny and stop", () => {
    const p = props();
    const { rerender, container } = render(<RecoveryBanner {...p} kind="capacity" models={[{ id: "available", label: "Available model" } as ModelInfo]} />);
    expect(screen.getByText(/provider is at capacity/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry safely" }));
    expect(p.onRetry).toHaveBeenCalledWith();
    expect(container.querySelector("select")).toBeNull();
    fireEvent.click(screen.getByRole("combobox", { name: "Choose another model" }));
    fireEvent.click(screen.getByRole("option", { name: "Available model" }));
    // Selecting an option must not immediately restart the agent until Switch & retry is clicked (U-34).
    expect(p.onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
    expect(p.onRetry).toHaveBeenCalledWith("available");
    rerender(<RecoveryBanner {...p} waiting asks={[ask]} />);
    expect(screen.getByText(/^Run a command\?$/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Allow/ }));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(p.onPermission.mock.calls).toEqual([["request", "allow"], ["request", "deny"]]);
    expect(p.onStop).toHaveBeenCalledOnce();
    expect(screen.getByTestId("permission-detail").textContent).toBe("TOKEN=secret /Users/private/run");
    expect(container.textContent).not.toContain("unsafe secret");
    expect(screen.queryByRole("button", { name: "Retry safely" })).toBeNull();
  });

  it("offers the workspace's pinned model for recovery, with aliases only offline", async () => {
    const p = props();
    const runtime = new FakeAgentRuntime();
    const alias: ModelInfo = { id: "opus", label: "Opus", harness: "claude", alias: true, resolved: "claude-opus-5-5", isDefault: true, efforts: [], defaultEffort: null, acceptsImages: true, upgrade: null, description: null };
    runtime.agents[0].models = [{ ...alias, resolved: "claude-opus-4-6" }, { ...alias, id: "claude-opus-4-6", label: "Opus 4.6", alias: false, isDefault: false }];
    const client = new WorkspaceRpcClient(runtime);
    runtime.connect();
    function CloudRecovery() {
      const { models, refresh } = usePickerModels([alias], true, client, "claude");
      return <RecoveryBanner {...p} kind="usage_limit" models={models} onOpenModels={refresh} />;
    }
    render(<CloudRecovery />);
    const picker = screen.getByRole("combobox", { name: "Choose another model" });
    fireEvent.click(picker);
    expect(await screen.findByRole("option", { name: "Opus (latest · Opus 4.6)" })).toBeTruthy();
    expect(screen.queryByText(/Retry/i)).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Opus 4.6" }));
    expect(p.onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
    expect(p.onRetry).toHaveBeenCalledWith("claude-opus-4-6");
    act(() => runtime.emit({ state: "suspended" }));
    fireEvent.click(picker);
    expect(screen.getByRole("option", { name: "Opus (latest)" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Opus 4.6" })).toBeNull();
  });

  it.each([
    ["usage_limit_reached", false],
    ["insufficient_quota", false],
    ["You've hit your weekly limit", false],
    ["429 Too many requests", true],
    ["529 overloaded", true],
    ["Network connection lost", true],
  ])("offers retry only for recoverable synthetic error: %s", (message, retryable) => {
    render(<RecoveryBanner {...props()} kind={classifyRecovery(message)} />);
    expect(screen.queryByRole("button", { name: /retry/i, hidden: true }) !== null).toBe(retryable);
  });

  it("keeps keyboard decisions on the focused permission button", () => {
    const p = props();
    render(<RecoveryBanner {...p} waiting asks={[ask]} />);
    const deny = screen.getByRole("button", { name: "Deny" });
    deny.focus();
    fireEvent.keyDown(deny, { key: "Enter" });
    expect(p.onPermission).not.toHaveBeenCalled();
    // Native buttons generate their own click for Enter; no ancestor may
    // substitute the first option for the reader's focused choice.
    fireEvent.click(deny);
    expect(p.onPermission).toHaveBeenCalledExactlyOnceWith("request", "deny");
  });

  it("keeps Stop available while a permission response is pending", () => {
    const p = props();
    render(<RecoveryBanner {...p} waiting answering asks={[ask]} />);
    expect((screen.getByRole("button", { name: /^Allow/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(p.onStop).toHaveBeenCalledOnce();
  });

  it("names the plan window that ran out and when it resets, and offers another model", () => {
    const p = props();
    const resetsAt = Date.now() + 23 * 3_600_000 + 5 * 60_000;
    render(<RecoveryBanner {...p} kind="usage_limit" limit={{ status: "rejected", resetsAt, window: "seven_day" }} models={[{ id: "other", label: "Other model" } as ModelInfo]} />);
    expect(screen.getByText("Usage limit reached")).toBeTruthy();
    expect(screen.queryByText(/Retry/i)).toBeNull();
    expect(screen.getByText(/plan's usage limit is reached/)).toBeTruthy();
    const reset = screen.getByTestId("usage-limit-reset").textContent!;
    expect(reset).toMatch(/^Weekly limit · resets .+ \(in 23h [45]m\)$/);
    expect(reset).toContain(new Date(resetsAt).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Choose another model" }));
    fireEvent.click(screen.getByRole("option", { name: "Other model" }));
    expect(p.onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
    expect(p.onRetry).toHaveBeenCalledWith("other");
    // Without a reset time there is nothing to count down to; the window alone is not worth a line.
    cleanup();
    render(<RecoveryBanner {...p} kind="usage_limit" limit={{ status: "rejected" }} />);
    expect(screen.queryByTestId("usage-limit-reset")).toBeNull();
    expect(screen.queryByText(/Retry/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(p.onStop).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "disconnected"] as const)("distinguishes unknown %s outcomes from exit", kind => {
    render(<RecoveryBanner {...props()} kind={kind} />);
    expect(screen.getByText(/process outcome is unknown/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry safely" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop session" })).toBeTruthy();
  });

  it.each([
    ["failed", ["Retry safely", "Continue here", "Stop session", "Continue in new session"]],
    ["capacity", ["Retry safely", "Continue here", "Stop session", "Continue in new session"]],
    ["disconnected", ["Retry safely", "Continue here", "Stop session", "Continue in new session"]],
    // After signing in: the step that follows it, beside the retry.
    ["signed_out", ["Sign in", "Retry", "Continue here", "Stop session", "Continue in new session"]],
  ] as const)("offers to send \"continue\" in the same conversation after %s", (kind, buttons) => {
    const p = { ...props(), onSendContinue: vi.fn(), onSignIn: vi.fn() };
    render(<RecoveryBanner {...p} kind={kind} />);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(buttons);
    fireEvent.click(screen.getByRole("button", { name: "Continue here" }));
    expect(p.onSendContinue).toHaveBeenCalledOnce();
    expect(p.onRetry).not.toHaveBeenCalled();
    expect(p.onContinue).not.toHaveBeenCalled();
  });

  // A turn still open would only queue it; an unconfirmed delivery's prompt would be cleared from the CLI's input;
  // an expired request may have a new one in the terminal that the word would answer.
  it.each(["timeout", "tool", "delivery_unconfirmed", "permission_expired"] as const)("does not send \"continue\" after %s", kind => {
    render(<RecoveryBanner {...props()} kind={kind} onSendContinue={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    expect(screen.getByRole("button", { name: "Continue in new session" })).toBeTruthy();
  });

  it("does not send \"continue\" over a pending request, without a recovery, or while settling", () => {
    const onSendContinue = vi.fn();
    const { rerender } = render(<RecoveryBanner {...props()} kind="capacity" asks={[ask]} onSendContinue={onSendContinue} />);
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    rerender(<RecoveryBanner {...props()} waiting onSendContinue={onSendContinue} />);
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    rerender(<RecoveryBanner {...props()} kind="failed" />);
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    rerender(<RecoveryBanner {...props()} kind="failed" busy onSendContinue={onSendContinue} />);
    const button = screen.getByRole("button", { name: "Continue here" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onSendContinue).not.toHaveBeenCalled();
  });

  it("offers \"continue\" after a usage limit only once its window has reset", () => {
    vi.useFakeTimers();
    try {
      const p = { ...props(), onSendContinue: vi.fn() };
      const resetsAt = Date.now() + 30_000;
      const { rerender } = render(<RecoveryBanner {...p} kind="usage_limit" limit={{ status: "rejected", resetsAt, window: "five_hour" }} />);
      expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
      // The countdown's own timer brings the banner round when the window resets.
      act(() => vi.advanceTimersByTime(31_000));
      expect(screen.getByTestId("usage-limit-reset").textContent).toContain("(now)");
      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Continue here", "Stop session", "Continue in new session"]);
      fireEvent.click(screen.getByRole("button", { name: "Continue here" }));
      expect(p.onSendContinue).toHaveBeenCalledOnce();
      // With no reset time there is no telling the limit is over.
      rerender(<RecoveryBanner {...p} kind="usage_limit" limit={{ status: "rejected" }} />);
      expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires expired permission controls and disables repeated actions while settling", () => {
    render(<RecoveryBanner {...props()} kind="permission_expired" busy />);
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect((screen.getByRole("button", { name: "Stop session" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("names the command to everyone on a shared cloud workspace, whether or not they may answer", () => {
    const p = props();
    const shared: PendingAsk = { ...ask, input: { command: "touch /tmp/bob-asked" } };
    const { rerender } = render(<RecoveryBanner {...p} waiting asks={[shared]} askDetail answerBlockedReason="Waiting for someone who can approve" />);
    expect(screen.getByTestId("permission-detail").textContent).toBe("touch /tmp/bob-asked");
    expect((screen.getByRole("button", { name: /^Allow/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("answer-blocked").textContent).toBe("Waiting for someone who can approve");
    // An approver reads the same line, with the buttons enabled.
    rerender(<RecoveryBanner {...p} waiting asks={[shared]} askDetail />);
    expect(screen.getByTestId("permission-detail").textContent).toBe("touch /tmp/bob-asked");
    expect((screen.getByRole("button", { name: /^Allow/ }) as HTMLButtonElement).disabled).toBe(false);
    // Local approvers need the same information before deciding.
    rerender(<RecoveryBanner {...p} waiting asks={[shared]} />);
    expect(screen.getByTestId("permission-detail").textContent).toBe("touch /tmp/bob-asked");
  });

  it("shows every option as off, with the reason, to someone who may not approve", () => {
    const p = props();
    const reason = "Waiting for someone who can approve";
    const { rerender } = render(<RecoveryBanner {...p} waiting asks={[ask]} askDetail answerBlockedReason={reason} />);
    const allow = screen.getByRole("button", { name: /^Allow/ }) as HTMLButtonElement;
    const deny = screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement;
    for (const button of [allow, deny]) {
      expect(button.disabled).toBe(true);
      expect(button.title).toBe(reason);
      // The same quiet outline: neither keeps the accent fill that reads as "press me".
      expect(button.className).not.toMatch(/\bbg-accent\b/);
      expect(button.className).toContain("tx-pressable");
      expect(button.className).toMatch(/\btext-muted-foreground\b/);
    }
    // No Return hint on a button Return cannot press.
    expect(allow.textContent).toBe("Allow");
    // The reason is written once, inside the card, under its buttons.
    const blocked = screen.getAllByTestId("answer-blocked");
    expect(blocked).toHaveLength(1);
    expect(blocked[0].textContent).toBe(reason);
    expect(allow.closest("[data-ask-card]")?.contains(blocked[0])).toBe(true);
    fireEvent.click(allow);
    expect(p.onPermission).not.toHaveBeenCalled();

    // An approver: Allow is the accent button again, enabled, with its Return hint and no reason.
    rerender(<RecoveryBanner {...p} waiting asks={[ask]} askDetail />);
    const enabled = screen.getByRole("button", { name: /^Allow/ }) as HTMLButtonElement;
    expect(enabled.disabled).toBe(false);
    expect(enabled.className).toMatch(/\bbg-accent\b/);
    expect(enabled.textContent).toContain("⏎");
    expect(screen.queryByTestId("answer-blocked")).toBeNull();

    // A question card for a non-approver: Answer and Skip are off the same way.
    const question: PendingAsk = { requestId: "q-1", kind: "question", questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "" }], multiSelect: false, freeText: false }] } as unknown as PendingAsk;
    rerender(<RecoveryBanner {...p} waiting asks={[question]} answerBlockedReason={reason} />);
    const answer = screen.getByRole("button", { name: "Answer" }) as HTMLButtonElement;
    expect(answer.disabled).toBe(true);
    expect(answer.className).not.toMatch(/\bbg-accent\b/);
    expect((screen.getByRole("button", { name: "Skip" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("answer-blocked").textContent).toBe(reason);
  });

  it("describes what a request is about by its tool: a command, a file, a URL, or the tool itself", () => {
    expect(askDetail({ toolName: "Bash", input: { command: "ls  -la\n/tmp" } })).toBe("ls  -la\n/tmp");
    expect(askDetail({ toolName: "Edit", input: { file_path: "/workspace/api/src/login.ts", old_string: "a" } })).toBe("/workspace/api/src/login.ts");
    expect(askDetail({ toolName: "WebFetch", input: { url: "https://example.com/docs" } })).toBe("https://example.com/docs");
    expect(askDetail({ toolName: "mcp__linear__create_issue", input: { title: "x" } })).toBe("linear · create_issue");
    expect(askDetail({ toolName: "Task", input: {} })).toBe("Task");
    expect(askDetail({ toolName: "Bash", input: { command: "x".repeat(500) } })).toHaveLength(500);
    expect(askDetail({ input: null })).toBeNull();
  });
});

// #980: at a usage limit, continue on another of the agent's accounts.
describe("continuing on another account", () => {
  const account = (id: string, label: string) => ({ id, agent: "claude" as const, kind: "subscription" as const, label, email: null, plan: null, organization: null, local: id === "local", isDefault: false, missing: false, addedAt: null });
  const spare = account("fedcba9876543210", "Spare · Pro");

  it("offers Continue with each account with room at a usage limit, and switches to the one clicked", () => {
    const onSwitch = vi.fn();
    const p = { ...props(), onPressed: vi.fn() };
    render(<RecoveryBanner {...p} kind="usage_limit" limit={{ window: "five_hour", resetsAt: Date.now() + 3_600_000 }}
      accounts={{ choices: [spare, account("local", "This Mac's login")], switching: null, onSwitch }} />);
    const offered = screen.getAllByTestId("continue-with-account").map((button) => button.textContent);
    expect(offered).toEqual(["Continue with Spare · Pro", "Continue with This Mac's login"]);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Spare · Pro" }));
    expect(onSwitch).toHaveBeenCalledWith(spare);
    expect(p.onPressed).toHaveBeenCalledOnce();
  });

  it("looks exactly as before with none to offer, and offers none for other stops", () => {
    const { rerender } = render(<RecoveryBanner {...props()} kind="usage_limit" limit={{ window: "five_hour", resetsAt: Date.now() + 3_600_000 }} />);
    const before = screen.getAllByRole("button").map((button) => button.textContent);
    rerender(<RecoveryBanner {...props()} kind="usage_limit" limit={{ window: "five_hour", resetsAt: Date.now() + 3_600_000 }} accounts={{ choices: [], switching: null, onSwitch: vi.fn() }} />);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(before);
    rerender(<RecoveryBanner {...props()} kind="failed" accounts={{ choices: [spare], switching: null, onSwitch: vi.fn() }} />);
    expect(screen.queryByTestId("continue-with-account")).toBeNull();
  });

  it("holds every choice while one switch runs, and says why one failed", () => {
    render(<RecoveryBanner {...props()} kind="usage_limit" limit={{ window: "five_hour", resetsAt: Date.now() + 3_600_000 }}
      accounts={{ choices: [spare], switching: spare.id, error: "Wait for the turn to end, or stop it, before switching accounts.", onSwitch: vi.fn() }} />);
    const button = screen.getByTestId("continue-with-account") as HTMLButtonElement;
    expect(button.textContent).toBe("Switching to Spare · Pro…");
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId("account-switch-error").textContent).toContain("Wait for the turn to end");
  });

  it("mounts SecretRequestCard in RecoveryBanner for pending 1Password secret requests with Stop session and never leaks raw secrets", () => {
    const leaked = "sk_live_RECOVERY_BANNER_MUST_NOT_LEAK";
    const secretAsk: PendingAsk = {
      seq: 2,
      kind: "permission",
      requestId: "sec-banner-1",
      toolUseId: "tu-sec-banner",
      toolName: "secret_request",
      input: {
        opUri: "op://Engineering/Stripe/API/secret_key",
        envVar: "STRIPE_API_KEY",
        command: "pnpm deploy:prod",
        reason: "Inject deploy key",
        requestedScopes: ["secrets:read"],
        parentScopes: ["secrets:read", "deploy:prod"],
        secret: leaked,
        value: leaked,
      },
      options: [
        { id: "allow_once", kind: "allow_once", label: "Allow" },
        { id: "deny", kind: "deny", label: "Deny" },
      ],
    };
    const p = props();
    const { container } = render(<RecoveryBanner {...p} waiting asks={[secretAsk]} />);
    expect(screen.getByTestId("secret-request-approval")).toBeTruthy();
    expect(screen.getByTestId("secret-request-card")).toBeTruthy();
    expect(screen.getByTestId("secret-request-scopes").textContent).toContain("secrets:read");
    expect(container.textContent).not.toContain(leaked);
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(p.onStop).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(p.onPermission).toHaveBeenCalledWith("sec-banner-1", "deny");
  });

  it("classifies HTTP 400 invalid_request and prioritizes Compact now and Continue in new session ahead of Retry", () => {
    expect(classifyRecovery("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")).toBe("invalid_request");
    expect(classifyRecovery("invalid_request_error: oversized tool payload")).toBe("invalid_request");
    expect(classifyRecovery("invalid_request_error (code 400): prompt is too long")).toBe("context_limit");

    const p = { ...props(), onCompact: vi.fn(), onSendContinue: vi.fn() };
    render(<RecoveryBanner {...p} kind="invalid_request" />);
    expect(screen.getByText("Request rejected (HTTP 400)")).toBeTruthy();
    expect(screen.getByText(/rejected this request payload/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent?.trim())).toEqual([
      "Compact now",
      "Continue in new session",
      "Retry",
      "Stop session",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Compact now" }));
    expect(p.onCompact).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Continue in new session" }));
    expect(p.onContinue).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(p.onRetry).toHaveBeenCalledOnce();
  });

  it("says the time of the reset once, and again only where the chat goes on at another one", () => {
    const now = Date.now();
    const resetsAt = now + 3 * 3_600_000;
    const entry = { sessionId: "s1", tabId: "t1", dispatchId: "d1", status: "armed" as const, resetsAtMs: resetsAt, resumeAtMs: resetsAt + 2_000, armedAtMs: now, updatedAtMs: now, window: "five_hour", capped: false, attemptsUsed: 0, maxAttempts: 3, snoozeCount: 0, isSwarmWorker: false };
    const card = (change: Partial<typeof entry> | { status: "snoozed"; resumeAtMs: number }, limit: { window: string; resetsAt?: number } = { window: "five_hour", resetsAt }) =>
      <RecoveryBanner {...props()} kind="usage_limit" limit={limit} autoResume={{ entry: { ...entry, ...change }, queued: 2 }} />;
    const { rerender } = render(card({}));
    const chip = () => screen.getByTestId("auto-resume-countdown-chip").textContent;
    expect(screen.getByTestId("usage-limit-reset").textContent).toMatch(/resets .+\(in /);
    expect(chip()).toBe("Goes on by itself, then your 2 messages follow");
    rerender(card({ status: "snoozed", resumeAtMs: resetsAt + 15 * 60_000 }));
    expect(chip()).toBe(`Goes on at ${clockTime(resetsAt + 15 * 60_000)}, then your 2 messages follow`);
    // The card does not know the reset: only this line has a time.
    rerender(card({}, { window: "five_hour" }));
    expect(screen.queryByTestId("usage-limit-reset")).toBeNull();
    expect(chip()).toContain(`Goes on at ${clockTime(resetsAt + 2_000)}`);
  });

  it("renders live auto-resume countdown chip with Cancel, Snooze, and Switch account controls on usage_limit", () => {
    const onCancel = vi.fn();
    const onSnooze = vi.fn();
    const onSwitchAccount = vi.fn();
    const now = Date.now();
    const baseEntry = {
      sessionId: "s1",
      tabId: "t1",
      dispatchId: "ar-banner-1",
      status: "armed" as const,
      resetsAtMs: now + 12 * 60_000,
      resumeAtMs: now + 12 * 60_000,
      armedAtMs: now,
      updatedAtMs: now,
      window: "five_hour",
      capped: true,
      attemptsUsed: 1,
      maxAttempts: 3,
      snoozeCount: 0,
      isSwarmWorker: false,
    };

    const { rerender } = render(
      <RecoveryBanner
        {...props()}
        kind="usage_limit"
        limit={{ status: "rejected", resetsAt: now + 12 * 60_000, window: "five_hour" }}
        autoResume={{
          entry: baseEntry,
          onCancel,
          onSnooze,
          onSwitchAccount,
          switchAccountLabel: "Switch to Work",
        }}
      />,
    );

    const chip = screen.getByTestId("auto-resume-countdown-chip");
    expect(chip.textContent).toMatch(/Goes on at \d{1,2}:\d{2}/);
    expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
    expect(chip.textContent).toContain("capped at 24h");

    fireEvent.click(screen.getByTestId("auto-resume-snooze"));
    expect(onSnooze).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("auto-resume-cancel"));
    expect(onCancel).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("auto-resume-switch-account"));
    expect(onSwitchAccount).toHaveBeenCalledOnce();

    // A lost connection has the same timer; one left from a limit says nothing of it, nor the other way round.
    const lost = { ...baseEntry, capped: false, cutOff: { cause: "disconnected" as const } };
    rerender(<RecoveryBanner {...props()} kind="disconnected" autoResume={{ entry: lost, onCancel }} />);
    expect(screen.getByTestId("auto-resume-countdown-chip").textContent).toContain("Goes on in 1");
    rerender(<RecoveryBanner {...props()} kind="disconnected" autoResume={{ entry: baseEntry, onCancel }} />);
    expect(screen.queryByTestId("auto-resume-countdown-chip")).toBeNull();
    rerender(<RecoveryBanner {...props()} kind="usage_limit" autoResume={{ entry: lost, onCancel }} />);
    expect(screen.queryByTestId("auto-resume-countdown-chip")).toBeNull();

    // Exhausted budget removes Cancel/Snooze and shows budget limit reached.
    rerender(
      <RecoveryBanner
        {...props()}
        kind="usage_limit"
        autoResume={{
          entry: { ...baseEntry, status: "exhausted", attemptsUsed: 3, maxAttempts: 3 },
          onCancel,
          onSnooze,
        }}
      />,
    );
    expect(screen.getByTestId("auto-resume-countdown-chip").textContent).toContain("It tried 3 times and does not go on by itself any more");
    expect(screen.queryByTestId("auto-resume-snooze")).toBeNull();
  });
});
