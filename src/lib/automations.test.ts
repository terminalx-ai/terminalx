import { describe, expect, it, vi } from "vitest";
import type { AutomationRun } from "@/types/automations";

const handlers = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(name, handler);
    return () => {};
  }),
}));
const noteAutomationFailure = vi.hoisted(() => vi.fn());
const noteAutomationWaits = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notify", () => ({ noteAutomationFailure, noteAutomationWaits }));
const runNow = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
const runs = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
  automationsApi: { list, issueStates: vi.fn(async () => []), runNow, runs },
  errorMessage: (cause: unknown) => String(cause),
}));

const { bootAutomations, getAutomationStore, loadAutomationRuns, runAutomationNow } = await import("./automations");

function run(runId: string, runNumber: number): AutomationRun {
  return { runId, runNumber, automationId: "a1", trigger: "manual", status: "pending", repeatCount: 1 };
}

describe("automation run history", () => {
  it("drops a pending run the backend folded into an earlier record", async () => {
    await bootAutomations();
    handlers.get("automation_run")!({ payload: { ...run("old", 1), status: "skippedPrecheck" } });
    handlers.get("automation_run")!({ payload: run("pending", 2) });
    expect(getAutomationStore().runs.a1.map((value) => value.runId)).toEqual(["pending", "old"]);

    handlers.get("automation_run_removed")!({ payload: { automationId: "a1", runId: "pending" } });
    handlers.get("automation_run")!({ payload: { ...run("old", 1), status: "skippedPrecheck", repeatCount: 2 } });
    expect(getAutomationStore().runs.a1.map((value) => [value.runId, value.repeatCount])).toEqual([["old", 2]]);
  });

  it("does not let Run now's pending answer undo events that arrived first", async () => {
    await bootAutomations();
    runNow.mockImplementationOnce(async () => {
      handlers.get("automation_run")!({ payload: { ...run("quick", 5), status: "skippedPrecheck" } });
      return run("quick", 5);
    });
    await runAutomationNow("a1");
    expect(getAutomationStore().runs.a1.find((value) => value.runId === "quick")?.status).toBe("skippedPrecheck");

    runNow.mockImplementationOnce(async () => {
      handlers.get("automation_run")!({ payload: run("folded", 6) });
      handlers.get("automation_run_removed")!({ payload: { automationId: "a1", runId: "folded" } });
      return run("folded", 6);
    });
    await runAutomationNow("a1");
    expect(getAutomationStore().runs.a1.some((value) => value.runId === "folded")).toBe(false);
  });

  it("does not let an in-flight runs load bring back a pending run already removed", async () => {
    await bootAutomations();
    let resolveRuns!: (value: AutomationRun[]) => void;
    runs.mockImplementationOnce(() => new Promise<AutomationRun[]>((resolve) => { resolveRuns = resolve; }));

    const pending = loadAutomationRuns("a1");
    handlers.get("automation_run_removed")!({ payload: { automationId: "a1", runId: "stale-pending" } });
    resolveRuns([run("stale-pending", 10), { ...run("kept", 9), status: "failed", repeatCount: 2 }]);
    await pending;

    expect(getAutomationStore().runs.a1.map((value) => value.runId)).toEqual(["kept"]);
  });
});

describe("a run behind a paused queue", () => {
  it("is told once for each message, however often the queue is paused", async () => {
    await bootAutomations();
    handlers.get("automations_changed")!({ payload: [{ id: "a3", name: "Issues" }] });
    const tell = (continued: AutomationRun["continued"], status: AutomationRun["status"] = "pending") =>
      handlers.get("automation_run")!({ payload: { ...run("w1", 1), automationId: "a3", status, continued } });
    tell({ item: "held-1" });
    expect(noteAutomationWaits).not.toHaveBeenCalled();
    tell({ item: "held-1", paused: true });
    tell({ item: "held-1", paused: true });
    expect(noteAutomationWaits.mock.calls.map(([name, told]) => [name, told.runId])).toEqual([["Issues", "w1"]]);
    tell({ item: "held-1" });
    tell({ item: "held-1", paused: true });
    tell({ item: "held-1", message: 7 }, "running");
    expect(noteAutomationWaits).toHaveBeenCalledTimes(1);
    handlers.get("automation_run")!({ payload: { ...run("w2", 2), automationId: "a3", continued: { item: "held-2", paused: true } } });
    expect(noteAutomationWaits).toHaveBeenCalledTimes(2);
  });
});

describe("a list that cannot be read", () => {
  it("is not an empty one: it says why, keeps what was read, and is well again once it is read", async () => {
    await bootAutomations();
    handlers.get("automations_changed")!({ payload: [{ id: "a1", name: "Nightly" }] });
    list.mockRejectedValueOnce("the runtime does not answer");
    handlers.get("local_runtime_reattached")!({ payload: null });
    await vi.waitFor(() => expect(getAutomationStore().error).toBe("the runtime does not answer"));
    expect(getAutomationStore().automations.map((automation) => automation.name)).toEqual(["Nightly"]);
    handlers.get("local_runtime_reattached")!({ payload: null });
    await vi.waitFor(() => expect(getAutomationStore()).toMatchObject({ error: null, loaded: true, automations: [] }));
  });
});

describe("a failed run's notice (PRO-492)", () => {
  it("is raised for an automation, and left to a bot's duty, which reports within its bot's quiet hours", async () => {
    await bootAutomations();
    handlers.get("automations_changed")!({ payload: [
      { id: "a1", name: "Nightly" },
      { id: "d1", name: "Watch CI", bot: { id: "b1", reportsTo: "terminalx" } },
    ] });
    noteAutomationFailure.mockClear();
    handlers.get("automation_run")!({ payload: { ...run("r1", 1), status: "failed" } });
    expect(noteAutomationFailure).toHaveBeenCalledTimes(1);
    handlers.get("automation_run")!({ payload: { ...run("r2", 1), automationId: "d1", status: "failed" } });
    expect(noteAutomationFailure).toHaveBeenCalledTimes(1);
  });

  it("is raised for a run that ran out of time, and once for an agent that is not there", async () => {
    await bootAutomations();
    handlers.get("automations_changed")!({ payload: [{ id: "a2", name: "Nightly" }] });
    noteAutomationFailure.mockClear();
    const tell = (runId: string, runNumber: number, patch: Partial<AutomationRun>) =>
      handlers.get("automation_run")!({ payload: { ...run(runId, runNumber), automationId: "a2", trigger: "scheduled", ...patch } });
    tell("t1", 1, { status: "timedOut", sessionId: "s1" });
    tell("t1", 1, { status: "timedOut", sessionId: "s1", finalMessage: "Late." });
    expect(noteAutomationFailure.mock.calls.map(([name, told]) => [name, told.runId])).toEqual([["Nightly", "t1"]]);

    // Each time that passes without the agent is a run of its own: said once, until a run had an agent again.
    for (const [index, id] of ["u1", "u2", "u3"].entries()) tell(id, 2 + index, { status: "skippedUnavailable" });
    expect(noteAutomationFailure).toHaveBeenCalledTimes(2);
    tell("ok", 5, { status: "completed", sessionId: "s2" });
    tell("u4", 6, { status: "skippedUnavailable" });
    expect(noteAutomationFailure).toHaveBeenCalledTimes(3);

    // A look for tickets that could not be made is said in the list, and no run was due.
    tell("p1", 7, { status: "skippedUnavailable", trigger: "issue" });
    tell("c1", 8, { status: "cancelled" });
    expect(noteAutomationFailure).toHaveBeenCalledTimes(3);
  });
});
