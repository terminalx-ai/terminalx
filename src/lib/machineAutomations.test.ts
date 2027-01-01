import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineConnectionsState } from "@/lib/machineConnections";
import { pairedMachine } from "@/components/machines/machineFixtures.test-utils";
import { FakeAutomationMachine, wireAutomation, wirePipeline } from "@/test/fakeAutomationMachine";
import type { AutomationInput } from "@/types/automations";

const mocks = vi.hoisted(() => ({
  connections: null as unknown as MachineConnectionsState,
  listeners: new Set<() => void>(),
  failure: vi.fn(),
  pipeline: vi.fn(),
}));
vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: () => mocks.connections,
  subscribeMachineConnections: (listener: () => void) => {
    mocks.listeners.add(listener);
    return () => mocks.listeners.delete(listener);
  },
}));
vi.mock("@/lib/notify", () => ({ noteMachineAutomationFailure: mocks.failure, noteMachinePipeline: mocks.pipeline }));

const store = await import("./machineAutomations");
const BOX = pairedMachine({ name: "build-box" });
const ID = store.machineAutomationId(BOX.machineId, "a1");
const PROJECT = `machine:${BOX.machineId}:P1`;

function pair(machine: FakeAutomationMachine | null, paired = true) {
  mocks.connections = { ready: true, error: null, machines: paired ? [BOX] : [], states: {}, attachErrors: {}, connections: machine ? { [BOX.machineId]: machine.asConnection() } : {} };
  for (const listener of [...mocks.listeners]) listener();
}
const settle = async () => {
  for (let turn = 0; turn < 4; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const entry = () => store.getMachineAutomations().machines[BOX.machineId];

async function connected(change?: (machine: FakeAutomationMachine) => void, capabilities?: string[]) {
  const machine = new FakeAutomationMachine(BOX.machineId, capabilities);
  machine.automations = [wireAutomation("a1")];
  change?.(machine);
  store.bootMachineAutomations();
  pair(machine);
  machine.connect();
  await settle();
  return machine;
}

function input(change: Partial<AutomationInput> = {}): AutomationInput {
  const { id: _id, projectId: _project, projectName: _name, revision: _revision, isDuty: _duty, nextRunAt: _next, created: _created, modified: _modified, ...rest } = wireAutomation("a1");
  return { ...(rest as unknown as AutomationInput), projectPath: PROJECT, ...change };
}

beforeEach(() => {
  localStorage.clear();
  mocks.failure.mockClear();
  mocks.pipeline.mockClear();
  mocks.listeners.clear();
  mocks.connections = { ready: false, error: null, machines: [], states: {}, attachErrors: {}, connections: {} };
});
afterEach(() => store.resetMachineAutomationsForTests());

describe("a machine's automations", () => {
  it("are read on connecting, under keys no local command takes", async () => {
    await connected((machine) => { machine.automations = [wireAutomation("a1", { sessionId: "s1" })]; });
    expect(entry()).toMatchObject({ source: "live", error: null });
    expect(entry()!.automations[0]).toMatchObject({
      id: ID, projectPath: PROJECT, sessionId: `machine:${BOX.machineId}:P1:s1`,
      machine: { machineId: BOX.machineId, automationId: "a1", projectName: "api", revision: "a1-r1" },
    });
  });

  it("are not asked for on a machine from before them", async () => {
    const machine = await connected(undefined, ["machine/1", "pipeline/1"]);
    machine.tell("pipeline.changed", { pipeline: wirePipeline("p1", "needsYou", "2026-12-24T01:00:00Z") });
    expect(machine.calls).toEqual([]);
    expect(entry()).toBeUndefined();
    expect(mocks.pipeline).not.toHaveBeenCalled();
  });

  it("go to the machine with its own ids and nothing of this computer's", async () => {
    const machine = await connected();
    await store.createMachineAutomation(input({ sessionId: `machine:${BOX.machineId}:P1:s9`, workspace: "session" }));
    const sent = machine.asked("automations.save")[0]!.input as Record<string, unknown>;
    expect(sent).toMatchObject({ projectId: "P1", sessionId: "s9" });
    expect(sent).not.toHaveProperty("projectPath");
    expect(entry()!.automations).toHaveLength(2);
  });

  it("are changed from the state they were opened at, whatever was read since", async () => {
    const machine = await connected();
    machine.automations = [wireAutomation("a1", { name: "Changed there", revision: "a1-r9" })];
    machine.tell("automations.changed", {});
    await settle();
    expect(entry()!.automations[0]!.name).toBe("Changed there");
    await store.updateMachineAutomation(ID, input(), "a1-r1");
    expect(machine.asked("automations.save")[0]).toMatchObject({ automationId: "a1", revision: "a1-r1" });
    machine.refuse["automations.save"] = new Error("This automation was changed since you opened it.");
    await expect(store.updateMachineAutomation(ID, input(), "a1-r1")).rejects.toThrow("changed since you opened it");
  });

  it("are switched without sending the rest of them", async () => {
    const machine = await connected();
    await store.setMachineAutomationEnabled(ID, false);
    expect(machine.asked("automations.setEnabled")).toEqual([{ automationId: "a1", revision: "a1-r1", enabled: false }]);
    expect(entry()!.automations[0]!.enabled).toBe(false);
  });

  it("stay known while the machine is away, cannot be changed then, and are saved without their instructions", async () => {
    const machine = await connected((it) => { it.automations = [wireAutomation("a1", { prompt: "SECRET-PLAN", precheck: { command: "SECRET-COMMAND", timeoutSeconds: 5 } })]; });
    machine.connect("reconnecting");
    expect(entry()).toMatchObject({ source: "cache" });
    expect(entry()!.automations).toHaveLength(1);
    await expect(store.setMachineAutomationEnabled(ID, false)).rejects.toThrow("build-box is not connected");
    expect(machine.asked("automations.setEnabled")).toEqual([]);
    expect(JSON.stringify(localStorage)).not.toContain("SECRET");
    // The app starts again with the machine away.
    store.resetMachineAutomationsForTests();
    pair(null);
    store.bootMachineAutomations();
    expect(entry()!.automations[0]).toMatchObject({ name: "Tickets", prompt: "" });
  });

  it("are forgotten with the machine", async () => {
    await connected();
    pair(null, false);
    expect(entry()).toBeUndefined();
    expect(localStorage.getItem("terminalx.machineAutomations.v1")).toBe("{}");
  });
});

describe("news of a machine nobody sits in front of", () => {
  it("tells a run that fails and an Autopilot run that comes to rest, each once", async () => {
    const machine = await connected((it) => { it.pipelines = [wirePipeline("p1", "working", "2026-12-24T01:00:00Z")]; });
    expect(mocks.pipeline).not.toHaveBeenCalled();
    const run = { runId: "r1", automationId: "a1", runNumber: 1, trigger: "issue", status: "failed", error: "It stopped.", sessionId: "s7", tabId: "t7", repeatCount: 1 };
    machine.tell("automations.run", { run });
    machine.tell("automations.run", { run });
    expect(mocks.failure).toHaveBeenCalledTimes(1);
    expect(mocks.failure).toHaveBeenCalledWith("Tickets", expect.objectContaining({ sessionId: `machine:${BOX.machineId}:P1:s7` }), "build-box");
    for (const state of ["merged", "merged"]) machine.tell("pipeline.changed", { pipeline: wirePipeline("p1", state, "2026-12-24T02:00:00Z") });
    expect(mocks.pipeline).toHaveBeenCalledTimes(1);
    expect(mocks.pipeline.mock.calls[0]![0]).toMatchObject({ state: "merged", author: { sessionId: `machine:${BOX.machineId}:P1:s7` } });
  });

  it("tells what came to rest while this computer was away, once, and nothing the first time it hears of the machine", async () => {
    const old = wirePipeline("p1", "working", "2026-12-24T01:00:00Z");
    const machine = await connected((it) => { it.pipelines = [old, wirePipeline("p0", "needsYou", "2026-12-20T00:00:00Z")]; });
    expect(mocks.pipeline).not.toHaveBeenCalled();
    machine.connect("reconnecting");
    const later = new Date(Date.now() + 60_000).toISOString();
    machine.pipelines = [{ ...old, state: "needsYou", modified: later }, wirePipeline("p0", "needsYou", "2026-12-20T00:00:00Z"), wirePipeline("p2", "merged", later)];
    machine.automations = [wireAutomation("a1", { lastOutcome: "failed", lastRunAt: later })];
    machine.connect();
    await settle();
    expect(mocks.pipeline.mock.calls.map(([pipeline]) => pipeline.id).sort()).toEqual(["p1", "p2"]);
    expect(mocks.failure).toHaveBeenCalledWith("Tickets", null, "build-box", expect.stringMatching(/^machine-automation:.*:a1$/));
    machine.connect("reconnecting");
    machine.connect();
    await settle();
    expect(mocks.pipeline).toHaveBeenCalledTimes(2);
  });

  it("counts the tickets Autopilot holds, which go on after a run's first turn", async () => {
    await connected((it) => {
      it.pipelines = [wirePipeline("p1", "needsYou", "2026-12-24T01:00:00Z"), wirePipeline("p2", "waiting", "2026-12-24T01:00:00Z"), wirePipeline("p3", "needsYou", "2026-12-24T01:00:00Z")];
      it.runs = ["p1", "p2"].map((awaitsPipeline, at) => ({ runId: `r${at}`, automationId: "a1", runNumber: at + 1, trigger: "issue", status: "completed", repeatCount: 1, awaitsPipeline }));
    });
    expect(store.machineTickets(entry(), ID)).toEqual({ needsYou: 1, working: 1 });
  });

  it("scopes resolver sessionId with the machine project session key", async () => {
    await connected((it) => {
      it.pipelines = [{
        ...wirePipeline("p-resolve", "working", "2026-12-24T01:00:00Z"),
        stage: "resolve",
        resolver: { sessionId: "s7", tabId: "resolver-tab" },
      }];
    });
    expect(entry()?.pipelines[0]?.resolver).toEqual({
      sessionId: `machine:${BOX.machineId}:P1:s7`,
      tabId: "resolver-tab",
    });
  });

  it("does not bring back a pending run removed before Run now or runs load answers", async () => {
    const machine = await connected();
    const folded = { runId: "folded", automationId: "a1", runNumber: 2, trigger: "scheduled", status: "pending", repeatCount: 1 };
    const kept = { runId: "kept", automationId: "a1", runNumber: 1, trigger: "scheduled", status: "failed", repeatCount: 2 };
    machine.runs = [folded, kept];
    machine.tell("automations.runRemoved", { automationId: "a1", runId: "folded" });
    await store.loadMachineAutomationRuns(ID);
    expect(entry()?.runs[ID]?.map((each) => each.runId)).toEqual(["kept"]);

    machine.runNow = () => {
      const quick = { runId: "quick-removed", automationId: "a1", runNumber: 3, trigger: "manual", status: "pending", repeatCount: 1 };
      machine.tell("automations.run", { run: quick });
      machine.tell("automations.runRemoved", { automationId: "a1", runId: "quick-removed" });
      return quick;
    };
    await store.runMachineAutomationNow(ID);
    expect(entry()?.runs[ID]?.some((each) => each.runId === "quick-removed")).toBe(false);
  });
});

describe("where a machine's Autopilot runs stand", () => {
  const ids = () => store.getMachinePipelines().map(({ id }) => id);
  const runs = () => [
    wirePipeline("ready", "readyToMerge", "2026-12-24T01:00:00Z"),
    wirePipeline("working", "working", "2026-12-24T01:00:00Z"),
    wirePipeline("checks", "waiting", "2026-12-24T01:00:00Z"),
    wirePipeline("merged", "merged", "2026-12-24T01:00:00Z"),
  ];

  it("is listed for every machine under its session keys, as the same list until one changes", async () => {
    const machine = await connected((it) => { it.pipelines = runs(); });
    expect(ids()).toEqual(["ready", "working", "checks", "merged"]);
    expect(store.getMachinePipelines()[0]).toMatchObject({ author: { sessionId: `machine:${BOX.machineId}:P1:s7` } });
    const before = store.getMachinePipelines();
    expect(store.getMachinePipelines()).toBe(before);
    machine.tell("pipeline.changed", { pipeline: wirePipeline("working", "merged", "2026-12-24T02:00:00Z") });
    expect(store.getMachinePipelines()).not.toBe(before);
  });

  it("does not claim that one still works on a machine that is away, but keeps what waits for a person", async () => {
    const machine = await connected((it) => { it.pipelines = runs(); });
    machine.connect("reconnecting");
    expect(ids()).toEqual(["ready", "merged"]);
    machine.connect();
    await settle();
    expect(ids()).toEqual(["ready", "working", "checks", "merged"]);
  });

  it("leaves out one of which only the state was saved, after the app starts again", async () => {
    await connected((it) => { it.pipelines = runs(); });
    store.resetMachineAutomationsForTests();
    pair(null);
    store.bootMachineAutomations();
    expect(entry()!.pipelines).toHaveLength(4);
    expect(ids()).toEqual([]);
  });
});
