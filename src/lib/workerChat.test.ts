import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sessions: [] as { id: string; tabs: { id: string }[] }[],
  machines: [] as object[],
  clouds: [] as object[],
  openTarget: vi.fn(),
  setActiveTab: vi.fn(async () => {}),
  openSwarmWorkerTab: vi.fn(() => true),
  openMachineSession: vi.fn(),
  openCloudSession: vi.fn(),
  selectSessionTab: vi.fn(),
  showError: vi.fn(),
}));
vi.mock("@/lib/sessions", () => ({ getSessionStore: () => ({ sessions: mocks.sessions }), openTarget: mocks.openTarget, setActiveTab: mocks.setActiveTab }));
vi.mock("@/lib/tabActions", () => ({ openSwarmWorkerTab: mocks.openSwarmWorkerTab }));
vi.mock("@/lib/machineDashboard", () => ({ getMachineDashboard: () => mocks.machines, openMachineSession: mocks.openMachineSession }));
vi.mock("@/lib/cloudDashboard", () => ({ getCloudDashboard: () => mocks.clouds, openCloudSession: mocks.openCloudSession }));
vi.mock("@/lib/terminal", () => ({ selectSessionTab: mocks.selectSessionTab }));
vi.mock("@/lib/errorToasts", () => ({ showError: mocks.showError }));

const { openWorkerChat } = await import("./workerChat");

const machineRow = (machineId: string) => ({ key: `machine:${machineId}:p1:far`, machineId, sessionId: "far", tabs: [] });
const cloudRow = { key: "cloud:o1:w1:far", orgId: "o1", workspaceId: "w1", sessionId: "far", connected: false, stopped: true, tabs: [] };
const far = { name: "docs", sessionId: "far", tabId: "far-tab" };
/** Everything that moves the reader somewhere. */
const moved = () => [mocks.openTarget, mocks.setActiveTab, mocks.openSwarmWorkerTab, mocks.openMachineSession, mocks.openCloudSession, mocks.selectSessionTab].filter((mock) => mock.mock.calls.length);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openSwarmWorkerTab.mockReturnValue(true);
  mocks.sessions = [{ id: "lead", tabs: [{ id: "lead-tab" }, { id: "near-tab" }] }, { id: "other", tabs: [{ id: "other-tab" }] }];
  mocks.machines = [];
  mocks.clouds = [];
});

describe("the chat of a team's agent", () => {
  it("opens on the paired device it runs on, on the agent's own tab", () => {
    mocks.machines = [machineRow("m1"), machineRow("m2")];
    openWorkerChat({ ...far, machineTarget: { kind: "machine", hostId: "m2" } }, "lead", { keep: true });
    expect(mocks.openMachineSession).toHaveBeenCalledExactlyOnceWith("machine:m2:p1:far");
    expect(mocks.selectSessionTab).toHaveBeenCalledExactlyOnceWith("machine:m2:p1:far", { kind: "agent", id: "far-tab" });
    expect(moved()).toHaveLength(2);
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it("opens in its cloud VM, also while that sleeps", () => {
    mocks.clouds = [cloudRow];
    openWorkerChat({ ...far, machineTarget: { kind: "cloud-vm", hostId: "o1:w1" } }, "lead");
    expect(mocks.openCloudSession).toHaveBeenCalledExactlyOnceWith("cloud:o1:w1:far", "far-tab");
    expect(moved()).toHaveLength(1);
    expect(mocks.showError).not.toHaveBeenCalled();
  });

  it("says why it cannot be opened, and moves nothing", () => {
    openWorkerChat({ ...far, machineTarget: { kind: "machine", hostId: "m1" } }, "lead", { keep: true });
    expect(mocks.showError).toHaveBeenCalledExactlyOnceWith("Its device is not connected, or the chat was closed there", undefined, expect.objectContaining({ title: "The chat of @docs cannot be opened" }));
    openWorkerChat({ name: "docs", sessionId: "lead", tabId: "gone" }, "lead");
    expect(mocks.showError).toHaveBeenLastCalledWith("It was closed", undefined, expect.anything());
    expect(moved()).toEqual([]);
  });

  it("opens on this computer as before", async () => {
    openWorkerChat({ name: "docs", tabId: "near-tab" }, "lead");
    expect(mocks.setActiveTab).toHaveBeenCalledExactlyOnceWith("lead", "near-tab");
    openWorkerChat({ name: "docs", sessionId: "other", tabId: "other-tab" }, "lead");
    expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith({ sessionId: "other", tabId: "other-tab" });
    expect(mocks.openSwarmWorkerTab).not.toHaveBeenCalled();
    openWorkerChat({ name: "docs", sessionId: "lead", tabId: "near-tab" }, "lead", { keep: true });
    expect(mocks.openSwarmWorkerTab).toHaveBeenCalledExactlyOnceWith("lead", "near-tab");
    expect(mocks.showError).not.toHaveBeenCalled();
  });
});
