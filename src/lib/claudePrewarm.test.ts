import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS,
  createClaudePrewarmController,
  serializeClaudePrewarmKey,
  type ClaudePrewarmParams,
  type ClaudePrewarmTransport,
} from "./claudePrewarm";

describe("claudePrewarm debounced standby controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTransport() {
    const prewarm = vi.fn<ClaudePrewarmTransport["prewarm"]>().mockResolvedValue({ outcome: "spawned" });
    const cancel = vi.fn<ClaudePrewarmTransport["cancel"]>().mockResolvedValue(1);
    return { transport: { prewarm, cancel }, prewarm, cancel };
  }

  const baseParams: ClaudePrewarmParams = {
    cwd: "/workspace/demo",
    model: "claude-sonnet-4-6",
    permissionMode: "acceptEdits",
    effort: "high",
    accountKey: "local",
  };

  it("debounces typing by 250ms and avoids duplicate prewarm calls while typing continues", () => {
    const { transport, prewarm, cancel } = makeTransport();
    const ctrl = createClaudePrewarmController(transport);

    ctrl.update({ enabled: true, draft: "H", params: baseParams });
    vi.advanceTimersByTime(150);
    expect(prewarm).not.toHaveBeenCalled();

    // Another keystroke resets the 250ms debounce timer.
    ctrl.update({ enabled: true, draft: "Hello", params: baseParams });
    vi.advanceTimersByTime(200);
    expect(prewarm).not.toHaveBeenCalled();

    vi.advanceTimersByTime(50);
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(prewarm).toHaveBeenCalledWith(baseParams);
    expect(ctrl.getActiveKey()).toBe(serializeClaudePrewarmKey(baseParams));

    // Additional typing with identical parameters does not re-trigger prewarm.
    ctrl.update({ enabled: true, draft: "Hello world!", params: baseParams });
    vi.advanceTimersByTime(DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS + 100);
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cancels pending timer and kills standby immediately when draft is cleared", () => {
    const { transport, prewarm, cancel } = makeTransport();
    const ctrl = createClaudePrewarmController(transport);

    // Clearing before debounce fires never spawns.
    ctrl.update({ enabled: true, draft: "Hi", params: baseParams });
    vi.advanceTimersByTime(100);
    ctrl.update({ enabled: true, draft: "   ", params: baseParams });
    vi.advanceTimersByTime(500);
    expect(prewarm).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    // Clearing after prewarm fired immediately cancels the standby.
    ctrl.update({ enabled: true, draft: "Fix tests", params: baseParams });
    vi.advanceTimersByTime(DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(1);

    ctrl.update({ enabled: true, draft: "", params: baseParams });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(baseParams);
    expect(ctrl.getActiveKey()).toBeNull();
  });

  it("cancels mismatched standby and re-warms when model or permission mode changes", () => {
    const { transport, prewarm, cancel } = makeTransport();
    const ctrl = createClaudePrewarmController(transport);

    ctrl.update({ enabled: true, draft: "Explain this", params: baseParams });
    vi.advanceTimersByTime(DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(1);

    const opusParams: ClaudePrewarmParams = { ...baseParams, model: "claude-opus-4-6" };
    ctrl.update({ enabled: true, draft: "Explain this", params: opusParams });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(baseParams);

    vi.advanceTimersByTime(DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm).toHaveBeenLastCalledWith(opusParams);
  });

  it("never prewarms when disabled (mid-chat / non-Claude / remote) and cancels on dispose", () => {
    const { transport, prewarm, cancel } = makeTransport();
    const ctrl = createClaudePrewarmController(transport);

    ctrl.update({ enabled: false, draft: "Existing chat", params: baseParams });
    vi.advanceTimersByTime(1000);
    expect(prewarm).not.toHaveBeenCalled();

    ctrl.update({ enabled: true, draft: "New chat", params: baseParams });
    vi.advanceTimersByTime(DEFAULT_CLAUDE_PREWARM_DEBOUNCE_MS);
    expect(prewarm).toHaveBeenCalledTimes(1);

    ctrl.dispose();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(ctrl.getActiveKey()).toBeNull();
  });
});
