import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { TICKETS_REFRESH_MS } from "@/lib/ticketRefresh";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationRowModel } from "./AutomationList";
import { OrganizationAutomationsList } from "./OrganizationAutomationsList";

const { cloudAutomations, pauseAll, readEdit, copyText, runNow, confirm, showError, opened, authority, catalog } = vi.hoisted(() => ({
  cloudAutomations: vi.fn(),
  pauseAll: vi.fn(),
  readEdit: vi.fn(),
  copyText: vi.fn().mockResolvedValue(undefined),
  runNow: vi.fn(),
  confirm: vi.fn(),
  showError: vi.fn(),
  opened: vi.fn(),
  authority: { stamp: "initial", allowed: true },
  catalog: {
    owner: null,
    revision: null,
    loaded: true,
    orgs: {} as Record<string, { workspaces: { workspace: { id: string; name: string; orgId: string; state: string } }[] }>,
    createMemory: {},
    notices: [],
  },
}));

vi.mock("@/lib/api", () => ({ api: { cloudAutomations, cloudAutomationRunNow: runNow, cloudAutomationEdit: readEdit, cloudSchedulesPauseAll: pauseAll } }));
vi.mock("@/lib/cloudCatalog", () => ({
  useCloudCatalog: () => catalog,
  findCloudWorkspace: (state: typeof catalog, orgId: string, workspaceId: string) =>
    state.orgs[orgId]?.workspaces.find((entry) => entry.workspace.id === workspaceId) ?? null,
}));
vi.mock("@/lib/clipboard", () => ({ copyText }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: confirm }));
vi.mock("@/lib/errorToasts", () => ({ showError }));
vi.mock("@/components/cloud/CloudSchedulesDialog", () => ({
  openSchedulesDialog: opened,
  OrganizationAutomationEditor: ({ draft, onClose }: { draft: { kind: string; schedule: { updatedAt: number }; configuration: { prompt: string } }; onClose: () => void }) => (
    <button onClick={onClose}>{draft.kind} {draft.schedule.updatedAt} {draft.configuration.prompt}</button>
  ),
}));
vi.mock("@/components/cloud/CloudAutomationScope", () => ({
  useAutomationScope: () => authority,
  useAutomationFence: () => capture,
}));

function capture() {
  const stamp = authority.stamp;
  return () => stamp === authority.stamp && authority.allowed;
}

const cloudRow = {
  id: "schedule-1",
  workspaceId: "workspace-1",
  name: "Cloud check",
  state: "active",
  webhookTrigger: {},
  creator: { userId: "user-1", displayName: "Sam" },
};

const localOpened = vi.fn();
const localRow: AutomationRowModel = { key: "local-1", name: "Local check", lead: null, note: "Every day · web", off: null, attention: false, kind: "schedule", where: "local", order: 1, onOpen: localOpened };
const props = { organizationId: "org-a", listVersion: 0, locals: [localRow], localLoading: false, empty: <p>Nothing yet</p> };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  authority.allowed = true;
  authority.stamp = "initial";
  catalog.orgs = {};
});

/** Opens a row's "…" menu and picks one of its items. */
async function pick(row: string, item: string) {
  fireEvent.keyDown(await screen.findByRole("button", { name: `Actions for ${row}` }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

describe("Organization automations list", () => {
  it("lists this computer's and the cloud's together, and says of each where it runs", async () => {
    cloudAutomations.mockResolvedValue({ schedules: [cloudRow] });
    render(<OrganizationAutomationsList {...props} />);
    expect(await screen.findByText("Webhook · by Sam")).toBeTruthy();
    expect(cloudAutomations).toHaveBeenCalledWith(null, "org-a");
    fireEvent.click(screen.getByRole("button", { name: "Local check" }));
    expect(localOpened).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Cloud check" }));
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-a", workspaceId: "workspace-1" }));
  });

  it("puts a cloud automation whose last run failed before the ones that work, unless it is paused", async () => {
    const failed = { id: "r", scheduledFor: 1, trigger: "schedule", state: "failed" };
    cloudAutomations.mockResolvedValue({ schedules: [{ ...cloudRow, lastRun: failed }, { ...cloudRow, id: "s2", name: "Paused check", state: "paused", lastRun: failed }] });
    render(<OrganizationAutomationsList {...props} />);
    const names = (list: string) => within(screen.getByRole("list", { name: list })).getAllByTestId("automation-row").map((row) => row.getAttribute("data-automation-card"));
    await screen.findByText("Cloud check");
    expect(names("Needs a look")).toEqual(["cloud:schedule-1"]);
    expect(names("On")).toEqual(["local-1"]);
    expect(names("Off")).toEqual(["cloud:s2"]);
  });

  it("says what to do first when there is nothing on either side", async () => {
    cloudAutomations.mockResolvedValue({ schedules: [] });
    render(<OrganizationAutomationsList {...props} locals={[]} />);
    expect(await screen.findByText("Nothing yet")).toBeTruthy();
  });

  it("refreshes an empty organization list to show its first cloud automation", async () => {
    cloudAutomations.mockResolvedValueOnce({ schedules: [] }).mockResolvedValue({ schedules: [cloudRow] });
    function RefreshableList() {
      const [listVersion, setListVersion] = useState(0);
      return <OrganizationAutomationsList {...props} locals={[]} listVersion={listVersion}
        actions={<button onClick={() => setListVersion((version) => version + 1)}>Refresh automations</button>} />;
    }
    render(<RefreshableList />);
    await screen.findByText("Nothing yet");
    fireEvent.click(screen.getByRole("button", { name: "Refresh automations" }));
    expect(await screen.findByRole("button", { name: "Cloud check" })).toBeTruthy();
    expect(cloudAutomations).toHaveBeenCalledTimes(2);
    expect(cloudAutomations).toHaveBeenLastCalledWith(null, "org-a");
    expect(screen.queryByText("Nothing yet")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Refresh automations" })).toHaveLength(1);
  });

  it("confirms spend and reuses the request key when the first result is lost", async () => {
    cloudAutomations.mockResolvedValue({ schedules: [cloudRow] });
    confirm.mockResolvedValueOnce(false).mockResolvedValue(true);
    runNow.mockRejectedValueOnce(new Error("Connection ended")).mockResolvedValueOnce({ run: { id: "run-1", state: "queued", scheduledFor: 1 }, duplicate: true });
    render(<OrganizationAutomationsList {...props} />);
    await pick("Cloud check", "Run now");
    await act(async () => {});
    expect(runNow).not.toHaveBeenCalled();
    await pick("Cloud check", "Run now");
    await act(async () => {});
    expect(showError).toHaveBeenCalledOnce();
    await pick("Cloud check", "Run now");
    await act(async () => {});
    const [org, id, key, consent] = runNow.mock.calls[0];
    expect([org, id, typeof key, consent]).toEqual(["org-a", "schedule-1", "string", true]);
    expect(runNow.mock.calls[1]).toEqual(runNow.mock.calls[0]);
    expect(screen.getByText("The run was already requested.")).toBeTruthy();
    expect(screen.getByText(/Waiting to start/i)).toBeTruthy();
  });

  it("loads both drafts through the edit route and copies only the canonical link", async () => {
    const consoleUrl = "https://console.terminalx.ai/organizations/org-a/automations/schedule-1";
    cloudAutomations.mockResolvedValue({ schedules: [
      { ...cloudRow, updatedAt: 10, consoleUrl },
      { ...cloudRow, id: "other", name: "Unsafe", consoleUrl: "https://other.test/" },
    ] });
    readEdit.mockResolvedValue({ schedule: { ...cloudRow, updatedAt: 12 }, configuration: { prompt: "private prompt" } });
    render(<OrganizationAutomationsList {...props} />);
    await pick("Cloud check", "Edit");
    fireEvent.click(await screen.findByRole("button", { name: "edit 12 private prompt" }));
    await pick("Cloud check", "Duplicate");
    await screen.findByRole("button", { name: "duplicate 12 private prompt" });
    expect(readEdit.mock.calls).toEqual([["org-a", "schedule-1"], ["org-a", "schedule-1"]]);
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Unsafe" }), { key: "ArrowDown" });
    await screen.findByRole("menuitem", { name: "Run now" });
    expect(screen.queryByRole("menuitem", { name: "Copy link" })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await pick("Cloud check", "Copy link");
    await screen.findByText("Automation link copied.");
    expect(copyText).toHaveBeenCalledWith(consoleUrl);
  });

  it("discards a late response when authority changes and makes no request while unavailable", async () => {
    let resolve!: (value: { schedules: typeof cloudRow[] }) => void;
    cloudAutomations.mockReturnValue(new Promise((done) => { resolve = done; }));
    const view = render(<OrganizationAutomationsList {...props} />);
    authority.stamp = "signed-out";
    authority.allowed = false;
    view.rerender(<OrganizationAutomationsList {...props} />);
    await act(async () => { resolve({ schedules: [cloudRow] }); });
    expect(screen.queryByText("Cloud check")).toBeNull();
    expect(screen.getByText("Cloud automations unavailable.")).toBeTruthy();
    expect(cloudAutomations).toHaveBeenCalledTimes(1);
  });

  it("narrows a long list to the cloud and to what is off", async () => {
    cloudAutomations.mockResolvedValue({ schedules: [cloudRow, { ...cloudRow, id: "schedule-2", name: "Paused nightly", state: "paused" }] });
    render(<OrganizationAutomationsList {...props} locals={Array.from({ length: 7 }, (_, index) => ({ ...localRow, key: `local-${index}`, name: `Local ${index}` }))} />);
    await screen.findByText("Paused nightly");
    const filter = async (option: string) => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Filter" }), { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };

    await filter("The cloud");
    expect(screen.queryByText("Local 0")).toBeNull();
    expect(screen.getByText("Cloud check")).toBeTruthy();
    await filter("Only off");
    expect(screen.getByText("Paused nightly")).toBeTruthy();
    expect(screen.queryByText("Cloud check")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(screen.getByText("Local 0")).toBeTruthy();
    expect(screen.getByText("Cloud check")).toBeTruthy();
  });

  it("names the cloud workspace, and pauses all of the cloud's after asking", async () => {
    catalog.orgs["org-a"] = {
      workspaces: [{ workspace: { id: "workspace-1", name: "Production API", orgId: "org-a", state: "ready" } }],
    };
    cloudAutomations.mockResolvedValue({ schedules: [cloudRow] });
    pauseAll.mockResolvedValue({ paused: 2 });
    render(<OrganizationAutomationsList {...props} />);
    await screen.findByText("Webhook · Production API · by Sam");
    fireEvent.click(screen.getByRole("button", { name: "Cloud check" }));
    expect(opened).toHaveBeenCalledWith({ orgId: "org-a", workspaceId: "workspace-1", name: "Production API", onChanged: expect.any(Function) });

    const pause = async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "More for all automations" }), { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("menuitem", { name: /Pause all cloud automations/ }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    confirm.mockResolvedValueOnce(false);
    await pause();
    await act(async () => {});
    expect(pauseAll).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(true);
    await pause();
    await screen.findByText("Paused 2 cloud automations in the organization.");
    expect(pauseAll).toHaveBeenCalledWith("org-a");
  });

  it("shows a ticket automation by its tickets and its spend, and offers no run without a ticket", async () => {
    cloudAutomations.mockResolvedValue({ schedules: [{
      ...cloudRow, name: "Ready tickets", webhookTrigger: null, updatedAt: 1,
      githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [] },
      tickets: { working: 2, asleep: 1, needsYou: 1, queued: 0 },
      spend: { currency: "EUR", last24hMicros: 5_000_000, monthMicros: 9_000_000, dailyCapMicros: 5_000_000 },
      lastRun: { id: "r1", scheduledFor: 1, trigger: "github", state: "failed" },
    }] });
    render(<OrganizationAutomationsList {...props} />);
    const row = (await screen.findByText("Ready tickets")).closest("li")!;
    expect(row.textContent).toContain("A ticket is ready");
    expect(row.textContent).toContain("1 needs you · 2 working · 1 asleep");
    expect(row.textContent).toContain("€5.00 of €5.00 in the last 24 hours");
    expect(screen.getAllByText(/computer time only\. Storage and model usage are not included/)).toHaveLength(1);
    expect(row.textContent).toContain("Daily cap reached");
    // The newest of many runs would misreport the automation.
    expect(row.textContent).not.toContain("Failed");
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Ready tickets" }), { key: "ArrowDown" });
    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Run now" })).toBeNull();
  });

  it("counts a ticket that comes while the list is on screen, and reads nothing again for other automations", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const ofTickets = (working: number) => ({ schedules: [{ ...cloudRow, name: "Ready tickets", webhookTrigger: null, githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [] }, tickets: { working, asleep: 0, needsYou: 0, queued: 0 } }] });
      cloudAutomations.mockResolvedValue(ofTickets(0));
      const list = render(<OrganizationAutomationsList {...props} />);
      expect((await screen.findByText("Ready tickets")).closest("li")!.textContent).toContain("No tickets at work");
      cloudAutomations.mockResolvedValue(ofTickets(1));
      await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
      expect(screen.getByText("Ready tickets").closest("li")!.textContent).toContain("1 working");
      // A look that fails leaves what was read.
      cloudAutomations.mockRejectedValueOnce(new Error("offline"));
      await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
      expect(screen.getByText("Ready tickets").closest("li")!.textContent).toContain("1 working");
      list.unmount();

      cloudAutomations.mockClear();
      cloudAutomations.mockResolvedValue({ schedules: [cloudRow] });
      render(<OrganizationAutomationsList {...props} />);
      await screen.findByText("Cloud check");
      await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS * 3); });
      expect(cloudAutomations).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("shows a ticket automation's last run where the server says nothing about its tickets", async () => {
    cloudAutomations.mockResolvedValue({ schedules: [{ ...cloudRow, name: "Ready tickets", webhookTrigger: null, githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [] }, lastRun: { id: "r1", scheduledFor: 1, trigger: "github", state: "completed" } }] });
    render(<OrganizationAutomationsList {...props} />);
    const row = (await screen.findByText("Ready tickets")).closest("li")!;
    expect(within(row).getByText(/^Completed/)).toBeTruthy();
  });
});
