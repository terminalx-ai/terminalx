import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus, CloudAutomationCreateInput, CloudAutomationDto, CloudScheduleRun } from "@/lib/api";
import type { ConfirmRequest } from "@/lib/confirm";
import type { CloudCatalogState } from "@/lib/cloudCatalog";

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
}));

const mocks = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn(), estimate: vi.fn(), create: vi.fn(), patch: vi.fn(), setActive: vi.fn(), stop: vi.fn(), startNow: vi.fn(), confirm: vi.fn(), openUrl: vi.fn(), openRun: vi.fn() }));
vi.mock("@/lib/api", () => ({
  api: {
    cloudAutomations: mocks.list,
    cloudAutomation: mocks.detail,
    cloudAutomationEstimate: mocks.estimate,
    cloudAutomationCreate: mocks.create,
    cloudAutomationPatch: mocks.patch,
    cloudAutomationSetActive: mocks.setActive,
    cloudAutomationRunStop: mocks.stop,
    cloudAutomationRunStartNow: mocks.startNow,
    cloudWorkspaceRepositories: async () => ({ configured: true, repositories: [
      { id: "row-1", fullName: "acme/app", cloneUrl: "https://github.com/acme/app.git", defaultBranch: "main", private: true, state: "accessible", reason: null },
      { id: "row-2", fullName: "acme/docs", cloneUrl: "https://github.com/acme/docs.git", defaultBranch: "main", private: true, state: "accessible", reason: null },
    ] }),
  },
}));
vi.mock("@/lib/confirm", () => ({ confirmInApp: mocks.confirm }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: mocks.openUrl }));
const scope = vi.hoisted(() => ({ status: {} as AccountStatus }));
vi.mock("@/lib/account", () => ({ getAccount: () => ({ status: scope.status, ready: true, busy: false }), subscribeAccount: () => () => undefined }));
vi.mock("@/lib/dataPrivacy", () => {
  const privacy = { enabled: false, ready: true, managed: false };
  return { getDataPrivacy: () => privacy, privacyEnabled: () => false, useDataPrivacy: () => privacy, subscribeDataPrivacy: () => () => undefined };
});
vi.mock("@/lib/errorToasts", () => ({ showError: vi.fn() }));
vi.mock("@/lib/cloudDashboard", () => ({ openCloudSession: mocks.openRun }));
const catalog: CloudCatalogState = { owner: "a@example.com", revision: "rev-1", loaded: true, orgs: {}, createMemory: {}, notices: [] };
/** The catalog with the dialog's workspace on a provider. */
const onProvider = (provider: string) => { catalog.orgs = { "org-1": { source: "live", workspaces: [{ workspace: { id: "ws-1", orgId: "org-1", name: "App", provider, state: "suspended", accessMode: "organization", createdAt: 1, updatedAt: 1 } }] } } as unknown as CloudCatalogState["orgs"]; };
vi.mock("@/lib/cloudCatalog", async (original) => ({ ...(await original<typeof import("@/lib/cloudCatalog")>()), useCloudCatalog: () => catalog, relistCloudCatalog: async () => undefined }));

import { rememberCloudProviders } from "@/lib/cloudProviders";
import type { CloudProviderSummary } from "@/lib/api";
import { describedAs } from "@/test/cloudProviderDescriptors";
import { TICKETS_REFRESH_MS } from "@/lib/ticketRefresh";
import { CloudSchedulesDialog, ESTIMATE_DELAY_MS, OrganizationAutomationEditor } from "./CloudSchedulesDialog";

const OLD_SERVER = ["cloud.automations.organization.v1", "cloud.automations.fresh-workspace.v1", "cloud.automations.github-trigger.v1"];
const NEW_SERVER = [...OLD_SERVER, "cloud.automations.tickets.v1"];
const ID = "schedule_0b9d6b1e-3f5a-4c1d-9f2e-7a1b2c3d4e5f";
const estimate = { currency: "EUR", hourlyMicros: 120_000, perRunMaxMinutes: 85, perRunMaxMicros: 170_000, monthlyRuns: 720, monthlyMaxMicros: 122_400_000, keepsMachineRunning: false, runningSlots: 1, maxRunsPerDay: 24 };
const label = { field: "label" as const, operator: "is" as const, value: "agent-ready" };

const ticketAutomation = (fields: Partial<CloudAutomationDto> = {}): CloudAutomationDto => ({
  id: ID, workspaceId: "ws-1", name: "Take ready tickets", createdBy: "u-1", agent: "claude", mode: "acceptEdits", promptBytes: 20,
  schedule: null, githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [label], allowForkPullRequests: false },
  workspaceMode: "fresh", missedRunPolicy: "skip", completionPolicy: "suspend", maxRunMinutes: 60, state: "active", estimate, lastRun: null,
  autopilot: { merge: "person", mergeMethod: "merge", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [] },
  ticketLimits: { maxParallel: 2, maxRunsPerDay: 12, maxAwakeMinutes: 240, maxDailySpendMicros: 5_000_000 },
  tickets: { working: 1, asleep: 3, needsYou: 1, queued: 4 },
  spend: { currency: "EUR", last24hMicros: 1_250_000, monthMicros: 9_000_000, dailyCapMicros: 5_000_000 },
  ...fields,
});
const run = (id: string, fields: Partial<CloudScheduleRun> = {}): CloudScheduleRun => ({
  id, scheduledFor: 1, trigger: "github", state: "working", workspaceId: `vm-${id}`,
  issue: { number: 12, title: "Fix the build", url: "https://github.com/acme/app/issues/12" }, phase: "working", awakeSeconds: 2700, costMicros: 90_000, ...fields,
});

let listed: CloudAutomationDto;
let runs: CloudScheduleRun[];
const openDialog = (onClose: () => void = () => undefined) => render(<CloudSchedulesDialog orgId="org-1" workspaceId="ws-1" name="Docs site" onClose={onClose} />);
const showTickets = async (onClose?: () => void) => {
  openDialog(onClose);
  fireEvent.click(await screen.findByRole("button", { name: "Show tickets" }));
  return screen.findByRole("list", { name: "Tickets" });
};
const rest = () => act(async () => { await vi.advanceTimersByTimeAsync(ESTIMATE_DELAY_MS); });

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
  scope.status = { state: "signed-in", identity: { email: "a@example.com", organizationId: "org-1", name: "A", organization: "One" }, context: { account: "a", scope: "p", revision: "rev-1" }, phase2Readiness: { "org-1": NEW_SERVER }, ticketAgents: { "org-1": ["claude"] }, expiresAt: null, lastError: null };
  for (const mock of Object.values(mocks)) mock.mockReset();
  catalog.orgs = {};
  listed = ticketAutomation();
  runs = [run("r1")];
  mocks.list.mockImplementation(async () => ({ schedules: [listed] }));
  mocks.detail.mockImplementation(async () => ({ schedule: listed, runs }));
  mocks.estimate.mockResolvedValue({ estimate, supported: true });
  mocks.create.mockImplementation(async () => listed);
  mocks.patch.mockImplementation(async () => listed);
  mocks.confirm.mockResolvedValue(true);
  mocks.openUrl.mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("a server without ticket runs", () => {
  it("shows nothing new and sends nothing new", async () => {
    scope.status.phase2Readiness = { "org-1": OLD_SERVER };
    listed = ticketAutomation({ name: "Nightly", githubTrigger: null, schedule: { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" }, workspaceMode: "existing", autopilot: undefined, ticketLimits: undefined, tickets: undefined, spend: undefined,
      lastRun: { id: "r0", scheduledFor: 1, trigger: "schedule", state: "completed" } });
    runs = [{ id: "r0", scheduledFor: 1, trigger: "schedule", state: "completed" }];
    openDialog();
    const row = await screen.findByTestId(`cloud-schedule-${ID}`);
    expect(row.textContent).not.toMatch(/ticket|awake|asleep/i);
    fireEvent.click(within(row).getByRole("button", { name: "Show runs" }));
    expect((await screen.findByTestId("automation-run-r0")).textContent).toContain("Completed");
    expect(within(row).queryByRole("button", { name: /^Stop/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /New scheduled task/ }));
    expect(screen.queryByRole("radio", { name: "A ticket is ready" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Report" } });
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Summarise." } });
    await rest();
    fireEvent.click(await screen.findByRole("checkbox", { name: /billed compute/ }));
    fireEvent.click(screen.getByRole("button", { name: /Create scheduled task/ }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    expect(Object.keys(mocks.create.mock.calls[0]![0])).not.toEqual(expect.arrayContaining(["autopilot"]));
    expect(Object.keys(mocks.create.mock.calls[0]![0])).not.toEqual(expect.arrayContaining(["ticketLimits"]));
  });

  it("lets a run be stopped and the automation paused after ticket runs were turned off, but not resumed", async () => {
    scope.status.phase2Readiness = { "org-1": OLD_SERVER };
    listed = ticketAutomation({ state: "paused", pausedReason: "by-user" });
    const list = await showTickets();
    expect(within(list).getByRole("button", { name: "Stop #12" })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Resume…/ }).disabled).toBe(true);
    expect(screen.getByTestId("cloud-schedule-resume-blocked").textContent).toContain("Ticket runs are turned off on this server");
  });
});

describe("an automation that tickets start", () => {
  it("shows its tickets, its spend against its cap, and that model usage is not in it", async () => {
    openDialog();
    const row = await screen.findByTestId(`cloud-schedule-${ID}`);
    expect(row.textContent).toContain("A ticket is ready · A VM per ticket");
    const summary = within(row).getByTestId("ticket-automation-summary").textContent;
    expect(summary).toContain("1 needs you · 1 working · 3 asleep · 4 queued");
    expect(summary).toContain("€1.25 of €5.00 in the last 24 hours");
    expect(summary).not.toContain("cap reached");
    // What a cost leaves out is said once for the page; the limits are there to open.
    expect(document.body.textContent!.match(/Storage and model usage are not included/g)).toHaveLength(1);
    expect(within(row).getByTestId("ticket-limits").hasAttribute("open")).toBe(false);
    // The figures of a timer say nothing about tickets.
    expect(row.textContent).not.toMatch(/720|24 runs|forks/);
    expect(row.textContent).toContain("at most 2 VMs awake at once");
  });

  it("says before it is deleted that its tickets stop, with their number", async () => {
    openDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Take ready tickets" }));
    expect(screen.getByTestId("cloud-schedule-delete-confirm").textContent).toContain("Its 9 tickets stop. VMs are switched off and archived.");
    expect(screen.getByTestId("cloud-schedule-delete-confirm").textContent).not.toContain("may prevent deletion");
  });

  it("says what becomes of the turns at work when it is paused", async () => {
    mocks.setActive.mockImplementation(async () => { listed = ticketAutomation({ state: "paused", pausedReason: "by-user" }); return listed; });
    openDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    expect(await screen.findByText("Paused. Running turns finish, for 30 minutes at most. Then the VMs sleep.")).toBeTruthy();
    expect(mocks.setActive).toHaveBeenCalledWith(ID, false, "org-1");
  });

  it("says when its cap is reached, and what that means", async () => {
    listed = ticketAutomation({ spend: { currency: "EUR", last24hMicros: 5_100_000, monthMicros: 9_000_000, dailyCapMicros: 5_000_000 } });
    openDialog();
    const summary = await screen.findByTestId("ticket-automation-summary");
    expect(within(summary).getByText("Daily cap reached").className).toContain("tx-pill-waiting");
    expect(summary.textContent).toContain("Nothing new starts and no sleeping VM is woken by itself");
  });
});

describe("the tickets", () => {
  it("makes way for the workspace it opens, but not for the price of a form half filled in", async () => {
    runs = [run("asks", { phase: "needs-you", needs: "person", awake: false, note: "Which port should it use?" })];
    const onClose = vi.fn();
    await showTickets(onClose);
    fireEvent.click(screen.getByRole("button", { name: /Open and answer/ }));
    // It opens behind this dialog: left open, nothing seems to have happened.
    expect(mocks.openRun).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();

    onClose.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "New scheduled task" }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Half filled in" } });
    fireEvent.click(screen.getByRole("button", { name: /Open and answer/ }));
    expect(onClose).not.toHaveBeenCalled();
    expect(within(screen.getByTestId("cloud-schedules-discard-confirm")).getByRole("button", { name: "Discard & close" })).toBeTruthy();
  });

  it("shows each with its phase, why it waits, its pull request, awake time and cost; what needs a person first, what is over last", async () => {
    runs = [
      run("over", { state: "completed", phase: "merged", issue: { number: 7, title: "Old one", url: "https://github.com/acme/app/issues/7" } }),
      run("asleep", { phase: "asleep", needs: "checks", issue: { number: 13, title: "Add a page", url: "https://github.com/acme/app/issues/13" }, pr: { number: 40, url: "https://github.com/acme/app/pull/40" } }),
      run("ready", { phase: "ready", needs: "person", awake: false, issue: { number: 14, title: "Store the time zone", url: "https://github.com/acme/app/issues/14" }, pr: { number: 41, url: "https://github.com/acme/app/pull/41" } }),
      run("queued", { state: "queued", phase: "queued", waitReason: "spend-cap", note: "The organization's daily cap.", workspaceId: null, awakeSeconds: 0, costMicros: 0 }),
      run("asks", { phase: "needs-you", needs: "person", awake: false, note: "Which port should it use?" }),
    ];
    const list = await showTickets();
    expect(within(list).getAllByRole("listitem").map((item) => item.getAttribute("data-testid"))).toEqual(["automation-run-ready", "automation-run-asks", "automation-run-asleep", "automation-run-queued", "automation-run-over"]);

    const asks = screen.getByTestId("automation-run-asks");
    expect(asks.textContent).toContain("Needs youVM asleep#12 Fix the build");
    expect(asks.textContent).toContain("Which port should it use?");
    expect(asks.textContent).toContain("Awake 45 min · €0.09");
    // The next step for each phase. A sleeping VM is not woken by a look: the workspace opens stopped.
    expect(asks.textContent).toContain("After opening, Start workspace wakes the VM; machine time counts again.");
    expect(list.textContent).not.toContain("Workspace ID");
    fireEvent.click(within(asks).getByRole("button", { name: /Open and answer/ }));
    expect(mocks.openRun).toHaveBeenCalledOnce();
    const ready = screen.getByTestId("automation-run-ready");
    expect(within(ready).getAllByRole("button").map((button) => button.textContent)).toEqual(expect.arrayContaining(["Open pull request ", "Open run workspace "]));
    fireEvent.click(within(ready).getByRole("button", { name: /Open pull request$/ }));
    expect(mocks.openUrl).toHaveBeenLastCalledWith("https://github.com/acme/app/pull/41");

    const asleep = screen.getByTestId("automation-run-asleep");
    expect(within(asleep).getByText("Asleep").className).toContain("tx-pill-neutral");
    expect(asleep.textContent).toContain("Its VM is asleep, no machine time is counted.");
    fireEvent.click(within(asleep).getByRole("button", { name: "Open pull request #40 on GitHub" }));
    expect(mocks.openUrl).toHaveBeenCalledWith("https://github.com/acme/app/pull/40");

    const queued = screen.getByTestId("automation-run-queued");
    expect(queued.textContent).not.toMatch(/Awake|€|wakes/);
    expect(queued.textContent).toContain("Waiting. The organization's daily cap.");
    // A cap cannot be skipped, so nothing is offered that would only be refused.
    expect(within(queued).queryByRole("button", { name: /Start/ })).toBeNull();
    expect(within(queued).getByRole("button", { name: "Stop #12" })).toBeTruthy();

    const over = screen.getByTestId("automation-run-over");
    expect(within(over).queryByRole("button", { name: /Stop|Start/ })).toBeNull();
    expect(within(over).getByRole("button", { name: /Open run workspace/ })).toBeTruthy();
  });

  it("shows a phase and a reason of a newer server in plain words, without alarm, and can still stop it", async () => {
    runs = [run("r1", { phase: "rehearsing-merge", waitReason: "moon-phase", needs: "astrologer" })];
    const list = await showTickets();
    expect(within(list).getByText("Rehearsing merge").className).toContain("tx-pill-neutral");
    expect(list.textContent).toContain("Waiting: moon phase.");
    expect(within(list).getByRole("button", { name: "Stop #12" })).toBeTruthy();
  });

  it("says where the unpushed work of a run without a result lies, and until when", async () => {
    const until = Date.UTC(2026, 11, 28, 12);
    runs = [
      run("failed", { state: "failed", phase: "ended", category: "agent-failed", archiveAt: until, skippedEvents: 2 }),
      run("merged", { state: "completed", phase: "merged", archiveAt: until }),
      run("gone", { state: "failed", phase: "ended", archiveAt: until, archivedAt: until }),
    ];
    await showTickets();
    const failed = screen.getByTestId("automation-run-failed");
    expect(failed.textContent).toMatch(/Work that was not pushed is still on this VM until Dec 28.*, then in the archive\./);
    expect(failed.textContent).toContain("2 more events on this ticket started nothing");
    expect(within(failed).getByRole("button", { name: /Open run workspace/ })).toBeTruthy();
    for (const id of ["merged", "gone"]) expect(screen.getByTestId(`automation-run-${id}`).textContent).not.toContain("not pushed");
    expect(document.body.textContent).not.toContain("archival not observed");
  });

  it("says when it is waiting because the automation is paused", async () => {
    runs = [run("r1", { phase: "asleep", waitReason: "paused" })];
    expect((await showTickets()).textContent).toContain("The automation is paused. Its VM is asleep, no machine time is counted.");
  });

  it("stops one only after a question that says what happens, and shows the server's reason when it refuses", async () => {
    await showTickets();
    fireEvent.click(screen.getByRole("button", { name: "Stop #12" }));
    expect(mocks.stop).not.toHaveBeenCalled();
    const question = screen.getByRole("alert");
    expect(question.textContent).toContain("the ticket is free to be taken again");
    fireEvent.click(within(question).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("alert")).toBeNull();

    mocks.stop.mockRejectedValueOnce({ code: "cloud_ticket_run_over" });
    fireEvent.click(screen.getByRole("button", { name: "Stop #12" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop the ticket" }));
    expect(await screen.findByText("This run is already over.")).toBeTruthy();

    const stopped = run("r1", { state: "canceled", phase: "ended", category: "stopped-by-user" });
    mocks.stop.mockImplementation(async () => { runs = [stopped]; return stopped; });
    fireEvent.click(screen.getByRole("button", { name: "Stop #12" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop the ticket" }));
    await waitFor(() => expect(screen.getByTestId("automation-run-r1").textContent).toContain("A person stopped it."));
    expect(mocks.stop).toHaveBeenLastCalledWith("org-1", ID, "r1");
    expect(screen.queryByRole("button", { name: "Stop #12" })).toBeNull();
    // The counts above are read again too.
    expect(mocks.list.mock.calls.length).toBeGreaterThan(1);
  });

  it("starts a ticket that waits for a free place now, after saying that it is billed", async () => {
    runs = [run("r1", { state: "queued", phase: "queued", waitReason: "parallel", workspaceId: null })];
    await showTickets();
    mocks.startNow.mockImplementation(async () => { runs = [run("r1", { phase: "starting" })]; return runs[0]; });
    fireEvent.click(screen.getByRole("button", { name: "Start #12 now" }));
    const question = screen.getByRole("alert");
    expect(question.textContent).toMatch(/billed.*spending caps still hold/);
    expect(mocks.startNow).not.toHaveBeenCalled();
    fireEvent.click(within(question).getByRole("button", { name: "Start now" }));
    await waitFor(() => expect(screen.getByText("Starting")).toBeTruthy());
    expect(mocks.startNow).toHaveBeenCalledWith("org-1", ID, "r1");
  });

  it("shows a VM that is on after its run ended, stops it, and keeps reading until it is off", async () => {
    runs = [run("r1", { state: "failed", phase: "ended", category: "agent-failed", awake: true })];
    const list = await showTickets();
    expect(list.textContent).toContain("VM still on");
    // And still why it ended.
    expect(list.textContent).toContain("The agent reported an error.");
    fireEvent.click(screen.getByRole("button", { name: "Stop #12" }));
    expect(screen.getByRole("alert").textContent).toContain("Switch off the VM of #12?");
    mocks.stop.mockImplementation(async () => runs[0]);
    fireEvent.click(screen.getByRole("button", { name: "Switch it off" }));
    await waitFor(() => expect(mocks.stop).toHaveBeenCalledWith("org-1", ID, "r1"));
    runs = [run("r1", { state: "failed", phase: "ended", awake: false })];
    await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
    await waitFor(() => expect(screen.queryByText("VM still on")).toBeNull());
    expect(screen.queryByRole("button", { name: "Stop #12" })).toBeNull();
  });

  it("sends whoever finds the alarm to the commit, not to a pull request", async () => {
    listed = ticketAutomation({ state: "paused", pausedReason: "merged-outside", pausedDetail: { ref: "main", kind: "branch", commit: "9c04be1aa77d0e55", at: Date.UTC(2026, 11, 24, 12), url: "https://github.com/acme/app/commit/9c04be1aa77d0e55" } });
    openDialog();
    const row = await screen.findByTestId(`cloud-schedule-${ID}`);
    expect(row.textContent).toContain("Something reached main (9c04be1aa7) that TerminalX did not decide. The automation is paused. Look at that commit before you resume.");
    expect(row.textContent).toContain("It was seen Dec 24");
    fireEvent.click(within(row).getByRole("button", { name: "Open commit 9c04be1aa7 on GitHub" }));
    expect(mocks.openUrl).toHaveBeenCalledWith("https://github.com/acme/app/commit/9c04be1aa77d0e55");
  });

  it("explains a start that finds no room for another workspace, not a limit of schedules", async () => {
    runs = [run("r1", { state: "queued", phase: "queued", waitReason: "parallel", workspaceId: null })];
    await showTickets();
    mocks.startNow.mockRejectedValueOnce({ code: "cloud_workspace_quota_exceeded" });
    fireEvent.click(screen.getByRole("button", { name: "Start #12 now" }));
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Start now" }));
    expect(await screen.findByText(/no room for another workspace/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("scheduled tasks as allowed");
  });

  it("shows the first ticket to whoever has looked since before it came, and what the automation counts", async () => {
    runs = [];
    listed = ticketAutomation({ tickets: { working: 0, asleep: 0, needsYou: 0, queued: 0 } });
    openDialog();
    const row = await screen.findByTestId(`cloud-schedule-${ID}`);
    fireEvent.click(within(row).getByRole("button", { name: "Show tickets" }));
    expect(await screen.findByText("No ticket has started yet.")).toBeTruthy();
    expect(row.textContent).toContain("No tickets at work");
    runs = [run("r1")];
    listed = ticketAutomation({ tickets: { working: 1, asleep: 0, needsYou: 0, queued: 0 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
    expect(await screen.findByTestId("automation-run-r1")).toBeTruthy();
    expect(screen.getByTestId(`cloud-schedule-${ID}`).textContent).toContain("1 working");
    // A look that fails says nothing and takes nothing away.
    mocks.list.mockRejectedValueOnce({ code: "cloud_workspace_unavailable" });
    mocks.detail.mockRejectedValueOnce({ code: "cloud_workspace_unavailable" });
    await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
    expect(screen.getByTestId("automation-run-r1")).toBeTruthy();
    expect(document.body.textContent).not.toContain("could not be reached");
  });

  it("does not let a slow look put an older state back", async () => {
    await showTickets();
    let late: (answer: unknown) => void = () => {};
    mocks.detail.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
    const old = { schedule: listed, runs };
    runs = [run("r1", { state: "completed", phase: "merged" })];
    await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
    expect(await screen.findByText("Merged")).toBeTruthy();
    await act(async () => { late(old); });
    expect(screen.getByText("Merged")).toBeTruthy();
  });

  it("reads the tickets again while some are at work, and rests once it is paused and all are over", async () => {
    listed = ticketAutomation({ state: "paused", pausedReason: "by-user", tickets: { working: 1, asleep: 0, needsYou: 0, queued: 0 } });
    await showTickets();
    expect(mocks.detail).toHaveBeenCalledTimes(1);
    runs = [run("r1", { state: "completed", phase: "merged" })];
    listed = ticketAutomation({ state: "paused", pausedReason: "by-user", tickets: { working: 0, asleep: 0, needsYou: 0, queued: 0 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS); });
    expect(await screen.findByText("Merged")).toBeTruthy();
    const reads = [mocks.detail.mock.calls.length, mocks.list.mock.calls.length];
    await act(async () => { await vi.advanceTimersByTimeAsync(TICKETS_REFRESH_MS * 3); });
    expect([mocks.detail.mock.calls.length, mocks.list.mock.calls.length]).toEqual(reads);
  });
});

describe("setting one up", () => {
  const pick = (name: string, option: string) => {
    fireEvent.click(screen.getByRole("combobox", { name }));
    fireEvent.click(screen.getByRole("option", { name: option }));
  };
  async function newTicketForm() {
    openDialog();
    fireEvent.click(await screen.findByRole("button", { name: /New scheduled task/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ready tickets" } });
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Fix the ticket." } });
    fireEvent.click(screen.getByRole("radio", { name: "A ticket is ready" }));
    await screen.findByRole("group", { name: "Ticket trigger" });
    fireEvent.click(screen.getByRole("combobox", { name: "GitHub repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "acme/app" }));
  }
  const agree = async () => {
    await rest();
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /every matching ticket starts a VM/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("checkbox", { name: /every matching ticket starts a VM/ }));
  };
  const save = (name = /Create automation/) => fireEvent.click(screen.getByRole("button", { name }));

  it("names the repositories a ticket's VM could not reach, and keeps what was written", async () => {
    await newTicketForm();
    fireEvent.change(screen.getByLabelText("Label that starts a ticket"), { target: { value: "agent-ready" } });
    await agree();
    mocks.create.mockRejectedValueOnce({ code: "cloud_ticket_repository_not_connected", repositories: ["acme/tools", "acme/docs"] });
    save();
    expect(await screen.findByText("Connect acme/tools and acme/docs through the GitHub App first. A ticket's VM gets no personal GitHub sign-in.")).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>("Prompt").value).toBe("Fix the ticket.");
  });

  it("needs the label, explains who can start one, and then sends the whole of it", async () => {
    await newTicketForm();
    const trigger = screen.getByRole("group", { name: "Ticket trigger" });
    expect(trigger.textContent).toContain("only if a member of the repository wrote it or a member adds the label");
    const reach = screen.getByRole("group", { name: "What a ticket's agent can reach" });
    expect(reach.textContent).toMatch(/writes to this repository alone.*can use the workspace's secrets, except GitHub tokens and private keys.*can push to the default branch, whoever merges/);
    expect(screen.queryByRole("combobox", { name: "Workspace mode" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "After a run" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /forks/ })).toBeNull();
    expect(screen.getByTestId("ticket-cleanup").textContent).toMatch(/Merged or closed: archived at once.*Everything else: kept 3 days/);
    // Without the label there is no cost to agree to, so nothing can be saved.
    await rest();
    expect(mocks.estimate).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Create automation/ }).disabled).toBe(true);
    expect(screen.getByTestId("cloud-schedule-cost").textContent).toContain("name the label");

    fireEvent.change(screen.getByLabelText("Label that starts a ticket"), { target: { value: "agent-ready" } });
    fireEvent.change(screen.getByLabelText("VMs at once"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Spend per day"), { target: { value: "7.50" } });
    await agree();
    expect(screen.getByTestId("cloud-schedule-cost").textContent).toContain("at most 3 VMs awake at once");
    expect(screen.getByRole("group", { name: "Limits" }).textContent).toContain("Spend per day (EUR)");
    save();
    await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    expect(mocks.create.mock.calls[0]![0]).toEqual({
      workspaceId: "ws-1", name: "Ready tickets", prompt: "Fix the ticket.", agent: "claude", mode: "bypassPermissions",
      githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [label], allowForkPullRequests: false },
      workspaceMode: "fresh", archiveOnPrMerge: true, archiveAfterDays: 3, missedRunPolicy: "skip", completionPolicy: "suspend", maxRunMinutes: 60,
      autopilot: { merge: "person", mergeMethod: "merge", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [] },
      ticketLimits: { maxParallel: 3, maxRunsPerDay: 12, maxAwakeMinutes: 240, maxDailySpendMicros: 7_500_000 },
    });
  });

  it("starts in Bypass permissions, warns about Accept edits, and offers no mode that cannot work", async () => {
    await newTicketForm();
    const mode = () => screen.getByRole("combobox", { name: "Permission mode" });
    expect(mode().textContent).toContain("Bypass permissions");
    expect(screen.getByTestId("cloud-schedule-mode-note").textContent).toContain("Bypass permissions runs edits and commands without asking inside the ticket's VM.");
    fireEvent.click(mode());
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Auto", "Accept edits", "Bypass permissions"]);
    fireEvent.click(screen.getByRole("option", { name: "Accept edits" }));
    expect(screen.getByRole("note").textContent).toBe("The agent asks before it runs commands, so most tickets will stop and wait for you.");
    // The timer's own choice comes back with it.
    fireEvent.click(screen.getByRole("radio", { name: "Schedule" }));
    fireEvent.click(mode());
    expect(screen.getAllByRole("option")).toHaveLength(5);
  });

  it("shows the agents that cannot work on tickets with the reason, and holds an automation that has one", async () => {
    await newTicketForm();
    expect(screen.getByTestId("ticket-agent-limit").textContent).toBe("Codex and Antigravity ask before they commit, so they cannot finish a ticket alone.");
    cleanup();
    edit(configuration({ agent: "codex" }));
    await rest();
    expect((await screen.findByTestId("ticket-agent-limit")).className).toContain("text-destructive");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Save changes/ }).disabled).toBe(true);
  });

  it("does not offer the trigger where the server names no agent for it", async () => {
    scope.status.ticketAgents = {};
    openDialog();
    fireEvent.click(await screen.findByRole("button", { name: /New scheduled task/ }));
    expect(screen.queryByRole("radio", { name: "A ticket is ready" })).toBeNull();
    cleanup();
    edit(configuration());
    expect((await screen.findByTestId("cloud-schedule-cost")).textContent).toContain("names no agent that can finish a ticket");
  });

  it("takes the agreement back when a limit changes, since it was given for that cost", async () => {
    await newTicketForm();
    fireEvent.change(screen.getByLabelText("Label that starts a ticket"), { target: { value: "agent-ready" } });
    await agree();
    fireEvent.change(screen.getByLabelText("Awake minutes per ticket"), { target: { value: "600" } });
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /every matching ticket/ }).checked).toBe(false);
    fireEvent.change(screen.getByLabelText("Spend per day"), { target: { value: "lots" } });
    expect(screen.getByRole("group", { name: "Limits" }).textContent).toContain("Write an amount above 0");
  });

  it("says beside the cap what an hour costs when the cap is below that, and saves nothing", async () => {
    await newTicketForm();
    fireEvent.change(screen.getByLabelText("Label that starts a ticket"), { target: { value: "agent-ready" } });
    await rest();
    fireEvent.change(screen.getByLabelText("Spend per day"), { target: { value: "0.10" } });
    await rest();
    await waitFor(() => expect(screen.getByRole("group", { name: "Limits" }).textContent).toContain("One hour of this machine costs €0.12; the cap has to be at least that."));
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /every matching ticket/ }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Spend per day"), { target: { value: "0.12" } });
    await agree();
    save();
    await waitFor(() => expect(mocks.create.mock.calls[0]?.[0].ticketLimits.maxDailySpendMicros).toBe(120_000));
  });

  it("merges without a person only after a deliberate yes that says what is verified and what never is", async () => {
    await newTicketForm();
    const choice = () => screen.getByRole("radiogroup", { name: "When a run is ready to merge" });
    const chosen = () => within(choice()).getByRole("radio", { checked: true }).textContent;
    expect(chosen()).toBe("I merge");
    expect(screen.queryByTestId("ticket-verified-rules")).toBeNull();

    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(within(choice()).getByRole("radio", { name: "Merge when verified" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    const asked = mocks.confirm.mock.calls[0]![0] as ConfirmRequest;
    expect(asked.body).toMatch(/there must be at least one[\s\S]*without write access to the repository/);
    expect(chosen()).toBe("I merge");

    fireEvent.click(within(choice()).getByRole("radio", { name: "Merge when verified" }));
    const rules = await screen.findByTestId("ticket-verified-rules");
    expect(rules.textContent).toContain("Every GitHub check has passed, and there is at least one.");
    expect(rules.textContent).toContain("Tickets written by somebody without write access to the repository.");
    expect(rules.textContent).toContain("Database migrations");
    expect(screen.getByRole("group", { name: "Autopilot" }).textContent).toContain("Weaker proof: the VM that wrote the change also runs this check.");

    // Going without a GitHub check is the same decision again; without a command it is not offered.
    const enough = () => screen.getByRole<HTMLButtonElement>("switch", { name: "Its result is enough without a GitHub check" });
    expect(enough().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Local check command"), { target: { value: "pnpm test" } });
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(enough());
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(3));
    expect((mocks.confirm.mock.calls[2]![0] as ConfirmRequest).body).toContain("nothing outside that VM has tested it");
    expect(enough().getAttribute("aria-checked")).toBe("false");

    // Back to a person needs no question.
    fireEvent.click(within(choice()).getByRole("radio", { name: "I merge" }));
    expect(chosen()).toBe("I merge");
    expect(mocks.confirm).toHaveBeenCalledTimes(3);
  });

  const configuration = (fields: Partial<CloudAutomationCreateInput> = {}) => ({
    workspaceId: "ws-1", name: "Take ready tickets", prompt: "Fix the ticket.", agent: "claude", mode: "auto",
    githubTrigger: { repositoryId: "row-1", event: "issueReady", filters: [label], allowForkPullRequests: false },
    workspaceMode: "fresh", archiveOnPrMerge: false, missedRunPolicy: "skip", completionPolicy: "suspend", maxRunMinutes: 60,
    autopilot: { merge: "queue", mergeMethod: "merge", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [], maxFixes: 4 },
    ticketLimits: { maxParallel: 30, maxRunsPerDay: 12, maxAwakeMinutes: 240, maxDailySpendMicros: 5_000_000, maxWeekly: 9 },
    ...fields,
  }) as CloudAutomationCreateInput;
  const edit = (config: CloudAutomationCreateInput, kind: "edit" | "duplicate" = "edit") =>
    render(<OrganizationAutomationEditor orgId="org-1" draft={{ kind, schedule: { ...listed, updatedAt: 10 }, configuration: config }} onClose={vi.fn()} onSaved={vi.fn()} />);

  it("saves a new name without touching any setting of a newer server, also when fields were visited", async () => {
    edit(configuration());
    expect(await screen.findByRole("radio", { name: "Queue", checked: true })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Renamed" } });
    const parallel = screen.getByLabelText<HTMLInputElement>("VMs at once");
    fireEvent.focus(parallel);
    fireEvent.blur(parallel);
    expect(parallel.value).toBe("30");
    await agree();
    save(/Save changes/);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
    expect(mocks.patch.mock.calls[0]).toEqual(["org-1", ID, { ...configuration(), name: "Renamed" }, 10]);
  });

  it("says to stop its tickets first before the repository changes, and lets a limit change meanwhile", async () => {
    edit(configuration());
    await screen.findByRole("group", { name: "Ticket trigger" });
    await waitFor(() => { fireEvent.click(screen.getByRole("combobox", { name: "GitHub repository" })); screen.getByRole("option", { name: "acme/docs" }); });
    fireEvent.click(screen.getByRole("option", { name: "acme/docs" }));
    expect(screen.getByTestId("ticket-bound").textContent).toBe("Stop its 9 tickets first: the repository cannot change while they are queued or at work.");
    await rest();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Save changes/ }).disabled).toBe(true);
    pick("GitHub repository", "acme/app");
    fireEvent.change(screen.getByLabelText("Tickets per day"), { target: { value: "20" } });
    expect(screen.queryByTestId("ticket-bound")).toBeNull();
    await agree();
    save(/Save changes/);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
    expect(mocks.patch.mock.calls[0]![2].ticketLimits).toEqual({ ...configuration().ticketLimits, maxRunsPerDay: 20 });
  });

  it("says before anything is saved that a provider charges for sleeping VMs, by its name, and offers no save", async () => {
    rememberCloudProviders([describedAs("hetzner"), describedAs("box")].map((descriptor) => ({ id: descriptor.id, descriptor }) as CloudProviderSummary));
    onProvider("hetzner");
    await newTicketForm();
    fireEvent.change(screen.getByLabelText("Label that starts a ticket"), { target: { value: "agent-ready" } });
    expect(screen.getByTestId("ticket-provider-hold").textContent).toMatch(/^Hetzner Cloud keeps charging for this machine after it is switched off, so ticket runs are not offered on it\.$/);
    await rest();
    expect(mocks.estimate).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Create automation/ }).disabled).toBe(true);
    // Any other trigger is as before.
    fireEvent.click(screen.getByRole("radio", { name: "Schedule" }));
    expect(screen.queryByTestId("ticket-provider-hold")).toBeNull();
    await rest();
    expect(mocks.estimate).toHaveBeenCalled();
  });

  it("says that the branch is not protected, whoever merges", async () => {
    const autopilot = { merge: "verified", mergeMethod: "merge", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [] };
    listed = ticketAutomation({ defaultBranchProtected: false, autopilot });
    edit(configuration({ autopilot }));
    expect((await screen.findByTestId("branch-protection-note")).textContent).toContain("only GitHub can prevent it");
    expect(screen.getByTestId("ticket-verified-rules").textContent).toContain("Workflows that run on pull requests should have a read-only token");
    expect(screen.getByText("It merges once verified. A ticket that changes an existing test waits for you; one that only adds tests does not.")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "I merge" }));
    expect(screen.getByTestId("branch-protection-note")).toBeTruthy();
    // Said of the saved repository, so not of another one.
    fireEvent.click(screen.getByRole("combobox", { name: "GitHub repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "acme/docs" }));
    expect(screen.queryByTestId("branch-protection-note")).toBeNull();
    expect(screen.getByRole("group", { name: "What a ticket's agent can reach" }).textContent).toContain("Only branch protection on GitHub prevents that");
    cleanup();
    listed = ticketAutomation({ defaultBranchProtected: false, withheld: [{ kind: "secret", name: "DEPLOY_PAT" }] });
    expect((await showTickets()).parentElement!.textContent).toContain("Held back from its VMs: DEPLOY_PAT");
    expect(screen.getByTestId("branch-protection-note").textContent).toContain("does not protect the default branch");
    cleanup();
    // The server could not read it: said as well, not taken for protected.
    listed = ticketAutomation({ defaultBranchProtected: null, autopilot });
    await showTickets();
    expect(screen.getByTestId("branch-protection-note").textContent).toContain("could not read");
  });

  it("lets changed tests through only beside merging without a person, and only after asking", async () => {
    const autopilot = { merge: "verified", mergeMethod: "merge", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [], mergeChangedTests: false };
    const name = "Also merge when existing tests were changed";
    edit(configuration({ autopilot }));
    const rules = await screen.findByTestId("ticket-verified-rules");
    expect(screen.getByRole("switch", { name }).getAttribute("aria-checked")).toBe("false");
    expect(rules.textContent).toContain("Off: such a ticket waits for you. On: an agent could change a test until it passes. Turning it on applies to tickets that start from now on, turning it off at once.");
    // Asked and refused: it stays off.
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("switch", { name }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("switch", { name }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("switch", { name }));
    await waitFor(() => expect(screen.getByRole("switch", { name }).getAttribute("aria-checked")).toBe("true"));
    expect(mocks.confirm.mock.calls.at(-1)![0].body).toContain("An agent could change a test until it passes");
    expect(screen.getByText("It merges once verified. A ticket that changes an existing test is merged too.")).toBeTruthy();
    // Hidden while a person merges; choosing it again names it in the question.
    fireEvent.click(screen.getByRole("radio", { name: "I merge" }));
    expect(screen.queryByRole("switch", { name })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Merge when verified" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(3));
    expect(mocks.confirm.mock.calls.at(-1)![0].body).toContain("You also let it merge tickets that change existing tests");
    await agree();
    save(/Save changes/);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
    expect(mocks.patch.mock.calls[0]![2].autopilot).toEqual({ ...autopilot, mergeChangedTests: true });
  });

  it("does not show the switch for changed tests where the server does not have it, and sends nothing about it", async () => {
    const autopilot = { merge: "verified", mergeMethod: "merge", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [] };
    edit(configuration({ autopilot }));
    await screen.findByTestId("ticket-verified-rules");
    expect(screen.queryByRole("switch", { name: /existing tests were changed/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Renamed" } });
    await agree();
    save(/Save changes/);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
    expect(mocks.patch.mock.calls[0]![2].autopilot).toEqual(autopilot);
  });

  it("copies an automation with a person merging, whatever the original does", async () => {
    edit(configuration({ autopilot: { merge: "verified", mergeMethod: "squash", maxReviewRounds: 3, acceptLocalChecks: false, protectedPaths: [], mergeChangedTests: true } }), "duplicate");
    expect(await screen.findByRole("radio", { name: "I merge", checked: true })).toBeTruthy();
    expect(screen.getByTestId("ticket-more-options").textContent).toContain("Squash");
    // Nor does the copy take over that changed tests go through.
    fireEvent.click(screen.getByRole("radio", { name: "Merge when verified" }));
    await screen.findByTestId("ticket-verified-rules");
    expect(mocks.confirm.mock.calls.at(-1)![0].body).not.toContain("You also let it merge tickets that change existing tests");
    expect(screen.getByRole("switch", { name: "Also merge when existing tests were changed" }).getAttribute("aria-checked")).toBe("false");
  });

  it("holds an edit with the reason while the server has ticket runs turned off", async () => {
    scope.status.phase2Readiness = { "org-1": OLD_SERVER };
    edit(configuration());
    expect((await screen.findByTestId("cloud-schedule-cost")).textContent).toContain("Ticket runs are turned off on this server");
    await rest();
    expect(mocks.estimate).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Save changes/ }).disabled).toBe(true);
  });
});
