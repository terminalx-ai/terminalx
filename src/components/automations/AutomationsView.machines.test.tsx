import "@testing-library/dom";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineConnectionsState } from "@/lib/machineConnections";
import { pairedMachine } from "@/components/machines/machineFixtures.test-utils";
import { autopilotSettings, FakeAutomationMachine, wireAutomation, wirePipeline } from "@/test/fakeAutomationMachine";

vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/AgentMark", () => ({ AgentMark: () => <span aria-hidden>agent</span> }));
const mocks = vi.hoisted(() => ({
  connections: null as unknown as MachineConnectionsState,
  listeners: new Set<() => void>(),
  invoke: vi.fn(),
  confirm: vi.fn(async () => true),
  projects: [] as { path: string; name: string }[],
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: mocks.confirm, chooseInApp: vi.fn(async () => "action") }));
vi.mock("@/lib/machineConnections", async () => {
  const { useSyncExternalStore } = await import("react");
  const get = () => mocks.connections;
  const subscribe = (listener: () => void) => {
    mocks.listeners.add(listener);
    return () => void mocks.listeners.delete(listener);
  };
  return { getMachineConnections: get, subscribeMachineConnections: subscribe, useMachineConnections: () => useSyncExternalStore(subscribe, get) };
});
vi.mock("@/lib/machineCatalog", () => ({
  useMachineCatalog: () => ({ machines: { [BOX.machineId]: { projects: [{ projectId: "P1", name: "api", path: "/srv/api", kind: "git", defaultBranch: "main", archived: false }], sessions: [], unread: [], source: "live", syncedAt: 1 } } }),
}));
const AGENTS = vi.hoisted(() => ({ report: { agents: [{ id: "claude", name: "Claude Code" }], missing: null }, error: null, loading: false }));
vi.mock("@/lib/machineAgents", () => ({ useMachineAgents: (client: unknown) => (client ? AGENTS : { report: null, error: null, loading: false }) }));
vi.mock("@/lib/notify", () => ({ noteAutomationFailure: vi.fn(), noteMachineAutomationFailure: vi.fn(), noteMachinePipeline: vi.fn() }));
vi.mock("@/lib/machineDashboard", () => ({ openMachineSession: vi.fn() }));
vi.mock("@/lib/sessions", async (original) => ({
  ...(await original<typeof import("@/lib/sessions")>()),
  useSessionStore: () => ({ projects: mocks.projects, harnesses: [{ id: "claude", name: "Claude Code", available: true, caps: {} }], sessions: [] }),
}));

const BOX = pairedMachine({ name: "build-box" });
const store = await import("@/lib/machineAutomations");
const { bootAutomations } = await import("@/lib/automations");
const { AutomationsView } = await import("./AutomationsView");
let machine: FakeAutomationMachine;

async function show(change?: (machine: FakeAutomationMachine) => void, capabilities?: string[]) {
  machine = new FakeAutomationMachine(BOX.machineId, capabilities);
  machine.automations = [wireAutomation("a1")];
  change?.(machine);
  mocks.connections = { ready: true, error: null, machines: [BOX], states: {}, attachErrors: {}, connections: { [BOX.machineId]: machine.asConnection() } };
  machine.connect();
  await bootAutomations();
  render(<AutomationsView />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}
const notReady = { ready: false, repository: "acme/api", items: [{ id: "gh", standing: "missing", text: "The GitHub CLI is not signed in.", commands: ["gh auth login"] }] };
const pick = (label: string, option: string | RegExp) => {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: option }));
};
/** The calls that reached a command of this computer with a machine's key in them. */
const leaked = () => mocks.invoke.mock.calls.filter(([, params]) => JSON.stringify(params ?? {}).includes("machine:"));

beforeEach(() => {
  localStorage.clear();
  mocks.projects = [{ path: "/repo", name: "web" }];
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "automation_readiness") return { ready: true, items: [] };
    throw new Error(`not here: ${command}`);
  });
});
afterEach(() => {
  cleanup();
  store.resetMachineAutomationsForTests();
  mocks.listeners.clear();
});

const editFromList = async () => {
  fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Tickets" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
};

describe("a machine's automations on the page", () => {
  it("stand in the list with the machine's name and how their tickets are", async () => {
    await show((it) => {
      it.automations = [wireAutomation("a1", { lastOutcome: "completed", lastRunAt: "2026-12-24T01:00:00Z" })];
      it.pipelines = [wirePipeline("p1", "needsYou", "2026-12-24T01:00:00Z")];
      it.runs = [{ runId: "r1", automationId: "a1", runNumber: 1, trigger: "issue", status: "completed", repeatCount: 1, awaitsPipeline: "p1" }];
    });
    expect(screen.getByText(/ · api on build-box$/)).toBeTruthy();
    expect(screen.getAllByText("1 needs you").length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Completed/)).toBeNull();
  });

  it("say that a machine which is away was last heard running, and cannot be changed", async () => {
    await show((it) => { it.automations = [wireAutomation("a1", { lastOutcome: "running" })]; });
    act(() => machine.connect("reconnecting"));
    expect(screen.getAllByText("Was running").length).toBeGreaterThan(0);
    expect(screen.getByText(/Last heard from build-box .* It goes on there\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Actions for Tickets" })).toBeNull();
    fireEvent.click(screen.getByText("Tickets"));
    expect(screen.getByText("build-box is not connected")).toBeTruthy();
    expect(screen.getByText("Its runs show once build-box is connected.")).toBeTruthy();
    expect(screen.getByText(/What shows here is from the last connection/)).toBeTruthy();
    for (const name of ["Run now", "Edit"]) expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("switch", { name: "Disable automation" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("choosing where an automation runs", () => {
  const newOnTheBox = async () => {
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    pick("Runs on", "build-box");
    pick("Project", "api");
    pick("Automation trigger", "GitHub issues");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Night shift" } });
    fireEvent.change(screen.getByPlaceholderText(/What should the agent do/), { target: { value: "Work on it." } });
  };

  it("takes the machine's project, agent and repository, and saves there", async () => {
    await show();
    await newOnTheBox();
    await waitFor(() => expect((screen.getByPlaceholderText("owner/repo") as HTMLInputElement).value).toBe("acme/api"), { timeout: 3000 });
    await waitFor(() => expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(machine.asked("automations.save")).toHaveLength(1));
    expect(machine.asked("automations.save")[0]!.input).toMatchObject({ name: "Night shift", projectId: "P1", harness: "claude", enabled: true, issueTrigger: { repo: "acme/api" } });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "automation_create")).toBe(false);
    expect(leaked()).toEqual([]);
  });

  it("says what is missing on a machine that is not ready, and saves it switched off", async () => {
    await show((it) => { it.readiness = notReady; });
    await newOnTheBox();
    expect(await screen.findByText(/build-box is not ready for this yet/, undefined, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText("gh auth login")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(machine.asked("automations.save")[0]?.input).toMatchObject({ enabled: false }));
  });

  it("shows a project in Trial as that, and leaves it there from here", async () => {
    await show((it) => {
      it.autopilot = { P1: autopilotSettings({ autoMerge: false, trial: true, trialSessions: "issues" }) };
      it.readiness = { ready: true, repository: "acme/api", items: [{ id: "trial", standing: "advice", text: "This project is in Trial: it stops at Ready to merge." }] };
    });
    await newOnTheBox();
    const note = await screen.findByTestId("automation-readiness", undefined, { timeout: 3000 });
    expect(screen.getAllByRole("button", { name: "Autopilot settings" })).toHaveLength(1);
    fireEvent.click(within(note).getByRole("button", { name: "Autopilot settings" }));
    const dialog = screen.getByRole("dialog", { name: "Autopilot · api on build-box" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch to Auto" }));
    await waitFor(() => expect(within(dialog).queryByTestId("project-trial")).toBeNull());
    expect(machine.asked("automations.leaveTrial")).toEqual([{ projectId: "P1" }]);
    const command = within(dialog).getByRole("textbox", { name: "Local check command" });
    fireEvent.change(command, { target: { value: "make check" } });
    fireEvent.blur(command);
    await waitFor(() => expect(machine.autopilot.P1).toMatchObject({ localCheckCommand: "make check" }));
    expect(machine.autopilot.P1!.trial).toBeUndefined();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(machine.asked("automations.save")[0]?.input).toMatchObject({ enabled: true, pipeline: { autoMerge: true } }));
    expect((machine.asked("automations.save")[0]!.input as { pipeline: { trial?: boolean } }).pipeline.trial).toBeFalsy();
    expect(leaked()).toEqual([]);
  });

  it("switches over what was saved in Trial, by a click where the project left it", async () => {
    await show((it) => {
      it.autopilot = { P1: autopilotSettings({ autoMerge: false, trial: true, trialSessions: "issues" }) };
      it.readiness = { ready: true, repository: "acme/api", items: [{ id: "trial", standing: "advice", text: "This project is in Trial." }] };
      it.automations = [wireAutomation("a1", { pipeline: { autoMerge: false, resolveConflicts: true, trial: true, fixChecks: true } }), wireAutomation("a2", { name: "Other", projectId: "P2", pipeline: { autoMerge: false, resolveConflicts: true, trial: true } })];
    });
    await newOnTheBox();
    fireEvent.click(within(await screen.findByTestId("automation-readiness", undefined, { timeout: 3000 })).getByRole("button", { name: "Autopilot settings" }));
    const dialog = screen.getByRole("dialog", { name: "Autopilot · api on build-box" });
    expect(within(dialog).queryByTestId("automations-in-trial")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch to Auto" }));
    const note = await within(dialog).findByTestId("automations-in-trial");
    expect(note.textContent).toContain("1 automation still starts its runs in Trial");
    expect(note.textContent).not.toContain("Other");
    expect(machine.asked("automations.save")).toEqual([]);
    fireEvent.click(within(note).getByRole("button", { name: "Switch it to Auto" }));
    await waitFor(() => expect(within(dialog).queryByTestId("automations-in-trial")).toBeNull());
    expect(machine.asked("automations.save")).toHaveLength(1);
    expect(machine.asked("automations.save")[0]).toMatchObject({ automationId: "a1", revision: "a1-r1", input: { name: "Tickets", prompt: "Work on {{title}}.", projectId: "P1", pipeline: { autoMerge: true, resolveConflicts: true, trial: false, fixChecks: true } } });
    expect(leaked()).toEqual([]);
  });

  it("starts tickets in Trial while the machine's project is in it", async () => {
    await show((it) => { it.autopilot = { P1: autopilotSettings({ autoMerge: false, trial: true, trialSessions: "issues" }) }; });
    await newOnTheBox();
    await waitFor(() => expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false), { timeout: 3000 });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(machine.asked("automations.save")[0]?.input).toMatchObject({ pipeline: { autoMerge: false, trial: true } }));
  });

  it("does not save before the machine has said how Autopilot treats the project", async () => {
    await show((it) => { it.autopilot = {}; });
    await newOnTheBox();
    await waitFor(() => expect(screen.getByTestId("automation-validation-hint").textContent).toBe("build-box has not said yet how Autopilot treats this project"), { timeout: 3000 });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    machine.autopilot = { P1: autopilotSettings() };
    act(() => machine.tell("machine.changed", { projects: [] }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("lets one that was saved in Trial merge once its project has left, by a person's click", async () => {
    await show((it) => { it.automations = [wireAutomation("a1", { pipeline: { autoMerge: false, resolveConflicts: true, trial: true } })]; });
    await editFromList();
    const note = screen.getByRole("note", { name: "Saved in Trial" });
    fireEvent.click(within(note).getByRole("button", { name: "Merge when green" }));
    expect(screen.queryByRole("note", { name: "Saved in Trial" })).toBeNull();
    await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(machine.asked("automations.save")[0]?.input).toMatchObject({ pipeline: { autoMerge: true, resolveConflicts: true, trial: false } }));
  });

  it("offers a machine that is away or older with the reason, and not to be chosen", async () => {
    await show(undefined, ["machine/1", "agents/1"]);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Runs on" }));
    const option = screen.getByRole("option", { name: /build-box/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(option.textContent).toContain("Needs an update");
    expect(option.getAttribute("title")).toBe("build-box runs TerminalX 0.2.40. Update it to manage its automations from here.");
  });

  it("keeps a saved one where it is, and changes it from the state it was opened at", async () => {
    await show();
    await editFromList();
    expect((screen.getByRole("combobox", { name: "Runs on" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(machine.asked("automations.save")[0]).toMatchObject({ automationId: "a1", revision: "a1-r1", input: { name: "Renamed" } }));
    expect(leaked()).toEqual([]);
  });

  it("checks this computer the same way, by its own background service", async () => {
    mocks.invoke.mockImplementation(async (command: string) => (command === "automation_readiness" ? notReady : Promise.reject(new Error(command))));
    await show();
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    expect(await screen.findByText(/is not ready for this yet/, undefined, { timeout: 3000 })).toBeTruthy();
    expect(machine.asked("automations.readiness")).toEqual([]);
  });
});
