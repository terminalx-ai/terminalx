import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CloudSchedulesDialogHost, openSchedulesDialog } from "@/components/cloud/CloudSchedulesDialog";
import { AutomationsView } from "./AutomationsView";

const { create, list, setActive } = vi.hoisted(() => ({ create: vi.fn(), list: vi.fn(), setActive: vi.fn() }));
const estimate = { currency: "USD", hourlyMicros: 120000, perRunMaxMinutes: 85, perRunMaxMicros: 170000, monthlyRuns: 30, monthlyMaxMicros: 5100000, keepsMachineRunning: false, runningSlots: 1, maxRunsPerDay: 24 };
const account = { ready: true, status: { state: "signed-in", identity: { email: "a@example.com", organizationId: "org-1" }, context: { account: "user", scope: "profile", revision: "rev" } } };
const catalog = {
  loaded: true, owner: "a@example.com", revision: "rev",
  orgs: { "org-1": { workspaces: [{ workspace: { id: "ws", orgId: "org-1", name: "Test VM", state: "running" } }] } },
};
vi.mock("@/lib/dataPrivacy", async (original) => ({
  ...(await original<typeof import("@/lib/dataPrivacy")>()),
  getDataPrivacy: () => ({ ready: true, enabled: false }),
}));
vi.mock("@/lib/account", () => ({
  getAccount: () => account, useAccount: () => account, subscribeAccount: () => () => {},
}));
vi.mock("@/lib/cloudCatalog", async (original) => ({
  ...(await original<typeof import("@/lib/cloudCatalog")>()), useCloudCatalog: () => catalog,
}));
vi.mock("@/lib/automations", () => ({
  useAutomationStore: () => ({ loaded: true, automations: [], issueStates: {}, runs: {} }),
  refreshAutomations: vi.fn(async () => undefined),
}));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  api: {
    cloudAutomations: list,
    cloudAutomationCreate: create,
    cloudAutomationSetActive: setActive,
    cloudWorkspaceRepositories: async () => ({ configured: true, repositories: [] }),
    cloudAutomationEstimate: async () => ({
      estimate,
      supported: true, nextRunAt: Date.UTC(2027, 9, 13, 7),
    }),
  },
}));
vi.mock("./ResidentPersonasSection", () => ({ ResidentPersonasSection: () => null }));

afterEach(() => {
  cleanup();
  openSchedulesDialog(null);
  vi.clearAllMocks();
});

it.each(["saved", "cancelled", "failed"])("reads the organization's list again only after a task was created (%s)", async (result) => {
  const schedule = { id: "one", name: "Morning report", estimate, agent: "claude", maxRunMinutes: 60, completionPolicy: "suspend", workspaceId: "ws", state: "active", schedule: { preset: "daily", hour: 9, minute: 0, timezone: "UTC" } };
  let saved = false;
  list.mockImplementation(async () => ({ schedules: saved ? [schedule] : [] }));
  create.mockImplementation(async () => { saved = true; return schedule; });
  const { container } = render(
    <TooltipProvider>
      <AutomationsView organizationId="org-1" />
      <CloudSchedulesDialogHost />
    </TooltipProvider>,
  );
  await waitFor(() => expect(list).toHaveBeenCalledWith(null, "org-1"));
  fireEvent.keyDown(screen.getByRole("button", { name: "New automation" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Test VM" }));
  fireEvent.click(await screen.findByRole("button", { name: "New scheduled task" }));
  if (result === "cancelled") {
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(create).not.toHaveBeenCalled();
    expect(list.mock.calls.filter(([workspace]) => workspace === null)).toHaveLength(1);
    return;
  }
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: schedule.name } });
  fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Summarise changes." } });
  await waitFor(() => expect(screen.getByTestId("cloud-schedule-cost").textContent).toContain("Each run wakes this VM"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /starts the VM and billed compute by itself/ }));
  const submit = screen.getByRole<HTMLButtonElement>("button", { name: "Create scheduled task" });
  await waitFor(() => expect(submit.disabled).toBe(false));
  if (result === "failed") create.mockRejectedValueOnce(new Error("Failed to save"));
  fireEvent.click(submit);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  if (result === "failed") {
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(await screen.findByRole("button", { name: "Discard & close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(list.mock.calls.filter(([workspace]) => workspace === null)).toHaveLength(1);
    return;
  }
  await screen.findByTestId("cloud-schedule-one");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await within(container).findByRole("button", { name: schedule.name })).toBeTruthy();
  expect(list.mock.calls.filter(([workspace]) => workspace === null)).toHaveLength(2);
});

/** Opens the dialog from the row of the list, as a person does. */
async function openFromRow(state: "active" | "paused" = "active") {
  const task = (now: string) => ({ id: "one", name: "Morning report", estimate, agent: "claude", maxRunMinutes: 60, completionPolicy: "suspend", workspaceId: "ws", state: now, schedule: { preset: "daily", hour: 9, minute: 0, timezone: "UTC" } });
  let now: string = state;
  list.mockImplementation(async () => ({ schedules: [task(now)] }));
  setActive.mockImplementation(async (_id: string, active: boolean) => { now = active ? "active" : "paused"; return task(now); });
  const { container } = render(
    <TooltipProvider>
      <AutomationsView organizationId="org-1" />
      <CloudSchedulesDialogHost />
    </TooltipProvider>,
  );
  const open = async () => {
    fireEvent.click(await within(container).findByRole("button", { name: "Morning report" }));
    await screen.findByTestId("cloud-schedule-one");
  };
  const close = async () => {
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };
  const listReads = () => list.mock.calls.filter(([workspace]) => workspace === null).length;
  await open();
  return { container, open, close, listReads };
}

it("shows a task as paused in the list once it was paused in the dialog its row opened", async () => {
  const { container, close, listReads } = await openFromRow();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^Pause(?! all)/ }));
  await waitFor(() => expect(setActive).toHaveBeenCalledWith("one", false, "org-1"));
  await within(screen.getByRole("dialog")).findByRole("button", { name: /^Resume/ });
  await close();
  expect(await within(container).findByRole("list", { name: "Off" })).toBeTruthy();
  expect(listReads()).toBe(2);
});

it("tells the list about a pause that was still on its way when the dialog closed", async () => {
  const { container, close, listReads } = await openFromRow();
  const pause = setActive.getMockImplementation()!;
  let answer = () => {};
  setActive.mockImplementationOnce((...args) => new Promise((resolve) => { answer = () => resolve(pause(...args)); }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^Pause(?! all)/ }));
  await waitFor(() => expect(setActive).toHaveBeenCalled());
  await close();
  expect(listReads()).toBe(1);
  answer();
  expect(await within(container).findByRole("list", { name: "Off" })).toBeTruthy();
  expect(listReads()).toBe(2);
});

it("reads nothing again when a pause failed, and the row still opens", async () => {
  const { open, close, listReads } = await openFromRow();
  setActive.mockRejectedValueOnce(new Error("Failed to pause"));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^Pause(?! all)/ }));
  await within(screen.getByRole("dialog")).findByText(/Failed to pause|Could not|couldn/i);
  await close();
  expect(listReads()).toBe(1);
  await open();
});
