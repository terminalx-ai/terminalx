import "@testing-library/dom";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { expectNoAutocorrect } from "@/test/autocorrect";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import type { Automation, AutomationRun } from "@/types/automations";
import { openPickerSection } from "@/test/agentPicker";

const { automationStore, createAutomation, updateAutomation, runAutomationNow, selectSession, openNewSessionWithPrompt, openUrl, signInMock, accountState } = vi.hoisted(() => ({
  automationStore: {
    loaded: true,
    automations: [] as Automation[],
    runs: {} as Record<string, AutomationRun[]>,
    loadingRuns: {} as Record<string, boolean>,
    issueStates: {},
  },
  createAutomation: vi.fn(),
  updateAutomation: vi.fn(),
  runAutomationNow: vi.fn(),
  selectSession: vi.fn(),
  openNewSessionWithPrompt: vi.fn(),
  openUrl: vi.fn(),
  signInMock: vi.fn(async () => undefined),
  accountState: {
    status: { state: "signed-out" as "signed-out" | "signed-in" | "signing-in", identity: null, expiresAt: null, lastError: null, context: null, organizations: [] },
  },
}));

vi.mock("@/lib/account", () => ({
  useAccount: () => accountState,
  // The shared picker's shortcut keycaps read the account's organisation settings.
  getAccount: () => accountState,
  subscribeAccount: () => () => {},
  signIn: signInMock,
}));

vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn(async () => true), chooseInApp: vi.fn(async () => "action") }));
vi.mock("@/lib/residentAgents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/residentAgents")>()),
  listResidentPersonas: vi.fn(async () => []),
  evaluateResidentRotation: vi.fn(),
  nextHabitOccurrences: vi.fn(async () => []),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("@/components/AgentMark", () => ({ AgentMark: () => <span aria-hidden>agent</span> }));
vi.mock("@/components/chat/Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/lib/automations", () => ({
  createAutomation,
  deleteAutomation: vi.fn(),
  loadAutomationRuns: vi.fn(async () => []),
  refreshAutomations: vi.fn(async () => undefined),
  runAutomationNow,
  updateAutomation,
  useAutomationStore: () => automationStore,
}));
// The queue is the real one, but for a test that says what waits.
const waiting = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock("@/lib/automationReviews", async (original) => {
  const real = await original<typeof import("@/lib/automationReviews")>();
  return {
    ...real,
    listPendingReviewsForAutomations: async (...asked: Parameters<typeof real.listPendingReviewsForAutomations>) =>
      waiting.items.length ? { items: waiting.items, errors: [] } : real.listPendingReviewsForAutomations(...asked),
  };
});
vi.mock("@/lib/models", async (original) => ({
  // The pure helpers stay real; only the list and its loading are stubbed.
  ...(await original<typeof import("@/lib/models")>()),
  BYPASS_MODE: "bypassPermissions",
  DEFAULT_AUTOMATION_MODE: "bypassPermissions",
  PERMISSION_MODES: [
    { id: "manual", label: "Ask every time" },
    { id: "auto", label: "Auto" },
    { id: "bypassPermissions", label: "Full access" },
  ],
  bypassEffect: () => ({ flag: "--dangerously-skip-permissions", effect: "Claude Code stops asking about anything." }),
  refreshModels,
  useModels: (harness?: string) => catalog.models.filter((m) => !harness || m.harness === harness),
}));
// The interactive-session preference is deliberately "auto" (and "manual" in
// one test) so a leak from prefs.lastMode into a new automation is visible.
const { catalog, refreshModels, setPrefs } = vi.hoisted(() => ({
  catalog: { models: [
    { id: "sonnet", label: "Sonnet", harness: "claude", isDefault: true, efforts: ["low", "high"], defaultEffort: "high", alias: true },
    { id: "claude-sonnet-4-6", label: "Sonnet 4.6", harness: "claude", isDefault: false, efforts: ["low", "high"], defaultEffort: "high", alias: false },
    { id: "gpt-6-astra", label: "GPT-6 Astra", harness: "codex", isDefault: true, efforts: ["low", "medium"], defaultEffort: "medium", alias: false },
  ] },
  refreshModels: vi.fn(async () => {}),
  setPrefs: vi.fn(),
}));
const discovery = vi.hoisted(() => ({
  harnesses: [{ id: "claude", name: "Claude Code", available: true }, { id: "codex", name: "Codex", available: true }],
}));
const prefs = vi.hoisted(() => ({ lastProject: "/repo", lastAgent: "claude", lastModel: {} as Record<string, string>, lastMode: "auto", lastEffort: {} as Record<string, string>, favourites: [] }));
vi.mock("@/lib/prefs", () => ({
  setPrefs,
  usePrefs: () => prefs,
  getPrefs: () => prefs,
  subscribePrefs: () => () => {},
}));
// The store lists archived sessions too, flagged: only the sidebar filters them out.
const sessionList = vi.hoisted(() => ({ archived: false, status: "completed" }));
const sessionProjects = vi.hoisted(() => [{ path: "/repo", name: "Raccoon" }, { path: "/docs", name: "Docs", kind: "folder" }] as { path: string; name: string; kind?: string }[]);
vi.mock("@/lib/sessions", () => ({
  selectSession,
  openNewSessionWithPrompt,
  useSessionStore: () => ({
    projects: sessionProjects,
    harnesses: discovery.harnesses,
    sessions: [{ id: "session-7", title: "Automation run 7", projectPath: "/repo", archived: sessionList.archived, tabs: [{ id: "tab-7", status: sessionList.status }] }],
  }),
}));

function pickCombo(label: string, optionName: string | RegExp) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: optionName }));
}

function openMoreOptions() {
  const details = screen.getByTestId("automation-more-options") as HTMLDetailsElement;
  if (!details.open) fireEvent.click(details.querySelector("summary")!);
}

const { AutomationsView } = await import("./AutomationsView");
const { agent, automationsApi } = await import("@/lib/api");
const initialModels = structuredClone(catalog.models);
const initialHarnesses = structuredClone(discovery.harnesses);

function automation(id: string, name: string): Automation {
  return {
    id,
    name,
    enabled: true,
    projectPath: "/repo",
    harness: "claude",
    model: "sonnet",
    effort: null,
    mode: "auto",
    prompt: "Review the repository and report what changed.",
    workspace: "newWorktree",
    sessionId: null,
    reuseSession: false,
    archiveOnComplete: false,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: {
      kind: "preset",
      preset: "weekdays",
      hour: 9,
      minute: 0,
      weekdays: ["MO", "TU", "WE", "TH", "FR"],
      timezone: "UTC",
      dtstart: "2026-09-01T09:00:00Z",
    },
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: null,
    nextRunAt: "2026-09-07T09:00:00Z",
    lastRunAt: "2026-09-04T09:00:00Z",
    lastOutcome: "completed",
    issueTrigger: null,
    created: "2026-09-01T00:00:00Z",
    modified: "2026-09-04T09:00:00Z",
  };
}

function run(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    runId: "run-7",
    runNumber: 7,
    automationId: "automation-1",
    trigger: "scheduled",
    scheduledFor: "2026-09-04T09:00:00Z",
    startedAt: "2026-09-04T09:00:00Z",
    endedAt: "2026-09-04T09:04:30Z",
    status: "completed",
    sessionId: "session-7",
    tabId: "tab-7",
    worktreeName: "automation/run-7",
    issue: null,
    finalMessage: "All checks passed.",
    changedFiles: 3,
    usage: null,
    precheck: null,
    error: null,
    reported: { prUrl: "https://example.test/pr/7", comment: null, labels: [] },
    repeatCount: 1,
    lastRepeatAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  automationStore.issueStates = {};
  catalog.models = structuredClone(initialModels);
  discovery.harnesses = structuredClone(initialHarnesses);
  automationStore.automations = [
    automation("automation-1", "Dependency audit"),
    { ...automation("automation-2", "Release notes"), projectPath: "/docs" },
  ];
  automationStore.runs = { "automation-1": [run()] };
  automationStore.loadingRuns = {};
  sessionList.archived = false;
  sessionList.status = "completed";
  prefs.lastMode = "auto";
  prefs.lastModel = {};
  prefs.lastEffort = {};
  refreshModels.mockClear();
  setPrefs.mockClear();
  selectSession.mockReset();
  openNewSessionWithPrompt.mockReset();
  signInMock.mockReset();
  accountState.status = { state: "signed-out", identity: null, expiresAt: null, lastError: null, context: null, organizations: [] };
  Element.prototype.scrollIntoView = vi.fn();
  openUrl.mockReset();
  createAutomation.mockReset();
  updateAutomation.mockReset();
  runAutomationNow.mockReset();
  runAutomationNow.mockImplementation(async (id: string) => run({ runId: "run-8", runNumber: 8, automationId: id, trigger: "manual", status: "running", endedAt: null }));
  createAutomation.mockImplementation(async (input) => {
    const saved = { ...automation("automation-3", input.name), ...input };
    automationStore.automations.push(saved);
    return saved;
  });
  updateAutomation.mockImplementation(async (id, input) => {
    const saved = { ...automationStore.automations.find((value) => value.id === id)!, ...input };
    automationStore.automations = automationStore.automations.map((value) => value.id === id ? saved : value);
    return saved;
  });
});

afterEach(cleanup);

describe("automation workspace navigation", () => {
  it("shows a live run waiting for its session without reopening a finished run", async () => {
    sessionList.status = "waiting";
    automationStore.runs = { "automation-1": [run({ status: "running", endedAt: null }), run({ runId: "old", runNumber: 6 })] };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    expect(await screen.findByText("Waiting for you")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
  });

  it("opens a selected automation on a page of its own and returns to the list", async () => {
    render(<AutomationsView />);

    expect(screen.queryByRole("region", { name: "Automation runs" })).toBeNull();
    expect(screen.getByText(/ · Raccoon$/)).toBeTruthy();
    expect(screen.getByText(/ · Docs$/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));

    const runs = await screen.findByRole("region", { name: "Automation runs" });
    expect(within(runs).getByRole("heading", { name: "Last run" })).toBeTruthy();
    // One run is the last one, not also a history.
    expect(screen.queryByRole("heading", { name: /Earlier runs/ })).toBeNull();
    expect(screen.queryByText("Release notes")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    expect(screen.getByText("Release notes")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Automation runs" })).toBeNull();
  });

  it("shows the last run in full and every status of the ones before it", async () => {
    const statuses = [
      "pending",
      "running",
      "completed",
      "failed",
      "cancelled",
      "timedOut",
      "skippedPrecheck",
      "skippedMissed",
      "skippedUnavailable",
    ] as const;
    automationStore.runs["automation-1"] = statuses.map((status, index) => run({
      runId: `run-${index + 1}`,
      runNumber: index + 1,
      status,
      sessionId: index === 0 ? "session-7" : null,
      issue: index === 0 ? { provider: "github", id: "69", identifier: "#69", title: "Full-screen automation runs", url: "https://example.test/issues/69" } : null,
      finalMessage: index === 0 ? "Expanded output" : null,
      reported: index === 0 ? { prUrl: "https://example.test/pr/7", comment: null, labels: [] } : null,
    }));

    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));

    const last = within(await screen.findByRole("region", { name: "Last run" }));
    expect(last.getByText("Starting")).toBeTruthy();
    expect(last.getByText("Expanded output")).toBeTruthy();
    fireEvent.click(last.getByRole("button", { name: "Open session" }));
    expect(selectSession).toHaveBeenCalledWith("session-7");
    fireEvent.click(last.getByRole("button", { name: "Open pull request" }));
    expect(openUrl).toHaveBeenCalledWith("https://example.test/pr/7");
    fireEvent.click(last.getByRole("button", { name: /#69/ }));
    expect(openUrl).toHaveBeenCalledWith("https://example.test/issues/69");

    const earlier = within(screen.getByRole("list", { name: "Earlier runs" }));
    for (const label of ["Running", "Completed", "Failed", "Stopped", "Timed out", "Nothing new", "Missed", "Unavailable"]) expect(earlier.getByText(label), label).toBeTruthy();
    // Only a run under way breathes.
    const dot = (label: string) => earlier.getByText(label).parentElement!.querySelector("[aria-hidden]")!;
    expect(dot("Running").className).toContain("tx-breathe");
    for (const label of ["Completed", "Failed", "Stopped"]) expect(dot(label).className, label).not.toContain("tx-breathe");
    expect(document.querySelector("[class*='animate-pulse']")).toBeNull();
  });

  it("opens calm inline create and edit automation canvases with zero native selects and predictable cancel navigation", async () => {
    const { container } = render(<AutomationsView />);
    expect(container.querySelector("select")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    expect(await screen.findByTestId("automation-editor-canvas")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector('input[type="time"]')).toBeNull();
    expect(screen.getByTestId("name-required-pill")).toBeTruthy();
    expect(screen.getByTestId("prompt-required-pill")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("automation-editor-canvas")).toBeNull();
    expect(screen.getByRole("button", { name: "Dependency audit" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByTestId("automation-editor-canvas")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Dependency audit");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("automation-editor-canvas")).toBeNull();
    expect(screen.getByRole("region", { name: "Automation runs" })).toBeTruthy();
  });

  it("returns to the saved automation detail after create and edit", async () => {
    render(<AutomationsView />);

    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Run the nightly audit." } });
    expect(screen.queryByTestId("name-required-pill")).toBeNull();
    expect(screen.queryByTestId("prompt-required-pill")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("heading", { name: "Nightly audit" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Automation runs" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly repository audit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("heading", { name: "Nightly repository audit" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Automations" })).toBeTruthy();
  });
});

describe("events that wait for approval", () => {
  const waits = (automationId: string, automationName: string) => ({
    automationId, automationName,
    review: {
      reviewId: `pr:${automationId}`, subject: `Pull request for ${automationName}`, version: "v1", record: [], payloadSummary: "{}", queuedAt: "2026-12-21T12:00:00Z", approved: false,
      assessment: { trust: "untrusted", gate: "reviewBeforeSend", requiresReview: true, provenance: { trust: "untrusted", sourceKind: "github_pull_request", tags: [], reason: "Opened by somebody else." } },
    },
  });

  it("say which agent keeps all its tools, in the list and in the automation's own view", async () => {
    automationStore.automations[1]!.harness = "opencode";
    waiting.items = [waits("automation-1", "Dependency audit"), waits("automation-2", "Release notes")];
    onTestFinished(() => { waiting.items = []; });
    render(<AutomationsView />);
    const line = "OpenCode keeps all its tools and connections in this run.";
    const card = (await screen.findByText(line)).closest("article")!;
    expect(card.getAttribute("data-automation-id")).toBe("automation-2");
    expect(screen.getAllByTestId("pending-review-card")).toHaveLength(2);
    fireEvent.click(within(card).getByRole("button", { name: "Release notes" }));
    await waitFor(() => expect(screen.getAllByTestId("pending-review-card")).toHaveLength(1));
    expect(screen.getByText(line)).toBeTruthy();
  });
});

describe("an automation whose agent may not work on tickets by itself", () => {
  const trigger = { provider: "github" as const, repo: "acme/widgets", query: "label:raccoon state:open", pollIntervalMinutes: 5, maxRunsPerTick: 3, runOnExisting: false, report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } } };
  const line = /^OpenCode is not started on tickets/;

  it("says so in the list and in its own view, and opens the editor from there", async () => {
    automationStore.automations = [{ ...automation("automation-1", "Tickets"), harness: "opencode", issueTrigger: trigger }];
    render(<AutomationsView />);
    expect(await screen.findByText("OpenCode is not started on tickets. Choose another agent.")).toBeTruthy();
    fireEvent.click(screen.getByText("Tickets"));
    expect(await screen.findByText(line)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose another agent" }));
    expect(await screen.findByRole("button", { name: "Save" })).toBeTruthy();
  });

  it("says nothing of one that is off, on a schedule, or with an agent that may", async () => {
    automationStore.automations = [
      { ...automation("automation-1", "Off"), harness: "opencode", issueTrigger: trigger, enabled: false },
      { ...automation("automation-2", "By the clock"), harness: "opencode" },
      { ...automation("automation-3", "With Codex"), harness: "codex", issueTrigger: trigger },
    ];
    render(<AutomationsView />);
    expect(await screen.findByText("With Codex")).toBeTruthy();
    expect(screen.queryByText(line)).toBeNull();
  });
});

describe("automation permission mode", () => {
  const permissions = () => screen.getByTitle("Permissions");
  const selectTrigger = (name: string) => pickCombo("Automation trigger", name);
  const bypassWarning = () => screen.queryByRole("note", { name: "Full access warning" });

  it.each(["auto", "manual"])("defaults a new scheduled automation to Full access when the interactive-session mode is %s", async (lastMode) => {
    prefs.lastMode = lastMode;
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");

    expect(permissions().textContent).toBe("Full access");
    expect(bypassWarning()).toBeTruthy();
    expect(bypassWarning()!.textContent).toContain("Claude Code stops asking about anything.");

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Run the nightly audit." } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { name: "Nightly audit" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "bypassPermissions", issueTrigger: null }));
  });

  it("keeps the chosen mode when the trigger changes in either direction", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");

    // The default survives the switch to GitHub issues (it used to reset to Auto).
    selectTrigger("GitHub issues");
    expect(permissions().textContent).toBe("Full access");
    expect(bypassWarning()).toBeTruthy();
    expect(screen.getByText(/Issue titles and descriptions can be untrusted/).textContent).toContain("each run uses the Permissions mode chosen above");
    expect(screen.queryByText(/start in Auto permissions/)).toBeNull();

    // An explicit choice survives too, both ways, and the warning follows the mode.
    await pick("Permissions", "Ask every time");
    expect(bypassWarning()).toBeNull();
    selectTrigger("Scheduled");
    expect(permissions().textContent).toBe("Ask every time");
    selectTrigger("GitHub issues");
    expect(permissions().textContent).toBe("Ask every time");
    expect(bypassWarning()).toBeNull();

    await pick("Permissions", "Full access");
    expect(bypassWarning()).toBeTruthy();
    selectTrigger("Scheduled");
    expect(permissions().textContent).toBe("Full access");
  });

  const autopilot = () => ["Resolve conflicts automatically", "Merge when green"].map((name) => screen.getByRole("switch", { name }).getAttribute("aria-checked"));
  const offNote = () => screen.queryByRole("note", { name: "Autopilot is off" });

  it("starts a ticket automation with the project's Autopilot switches, and a scheduled one without", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    expect(autopilot()).toEqual(["false", "false"]);
    expect(offNote()).toBeNull();
    expect(screen.getByText(/no pull request, no review/)).toBeTruthy();

    openMoreOptions();
    fireEvent.click(within(screen.getByTestId("automation-starter-templates")).getByRole("button", { name: /Issue worker/ }));
    expect(autopilot()).toEqual(["true", "true"]);
    expect(offNote()).toBeNull();
    expect(screen.getByText(/Sent when Autopilot has merged the pull request/)).toBeTruthy();
    expect(screen.getByText(/Every matching issue starts without asking/)).toBeTruthy();

    // Off by choice, it says what is missing and when the ticket hears of it.
    for (const name of ["Merge when green", "Resolve conflicts automatically"]) fireEvent.click(screen.getByRole("switch", { name }));
    expect(offNote()!.textContent).toContain("no pull request, review or merge");
    expect(screen.getByText(/Sent when the agent's first turn ends/)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Merge when green" }));
    expect(offNote()).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Repository" }), { target: { value: "acme/widgets" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ pipeline: { autoMerge: true, resolveConflicts: false } })));
  });

  it("shows a ticket automation saved without the switches as off, and leaves it off when something else is edited", async () => {
    automationStore.automations[0] = {
      ...automationStore.automations[0],
      issueTrigger: { provider: "github", repo: "acme/widgets", query: "label:raccoon state:open", pollIntervalMinutes: 5, maxRunsPerTick: 3, runOnExisting: false, report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } } },
    };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("automation-editor-canvas");
    expect(autopilot()).toEqual(["false", "false"]);
    expect(offNote()).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Tickets" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ name: "Tickets", pipeline: { autoMerge: false, resolveConflicts: false } })));
  });

  it("preserves an explicitly configured non-bypass mode through edit, disable, re-enable and Run now", async () => {
    automationStore.automations[0] = { ...automationStore.automations[0], mode: "manual" };
    const { rerender } = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));

    // Edit: the saved mode is shown, not the interactive default, and is saved back untouched.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("automation-editor-canvas");
    expect(permissions().textContent).toBe("Ask every time");
    expect(bypassWarning()).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Dependency audit (manual)" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { name: "Dependency audit (manual)" });
    expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ mode: "manual" }));

    // Disable, then re-enable: only `enabled` changes. The mocked store has no
    // subscription, so the view is re-rendered by hand to pick up the saved state.
    fireEvent.click(screen.getByRole("switch", { name: "Disable automation" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ enabled: false, mode: "manual" })));
    rerender(<AutomationsView />);
    fireEvent.click(screen.getByRole("switch", { name: "Enable automation" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ enabled: true, mode: "manual" })));

    // Run now: the view only names the automation; the backend launches with its saved mode.
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(runAutomationNow).toHaveBeenCalledWith("automation-1"));
    expect(automationStore.automations[0].mode).toBe("manual");
  });

  it("does not rewrite a saved Bypass mode on edit or re-enable either", async () => {
    automationStore.automations[0] = { ...automationStore.automations[0], mode: "bypassPermissions", enabled: false };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("automation-editor-canvas");
    expect(permissions().textContent).toBe("Full access");
    expect(bypassWarning()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("switch", { name: "Enable automation" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ enabled: true, mode: "bypassPermissions" })));
  });
});


it("offers existing-session automations without Git actions for folders", async () => {
  prefs.lastProject = "/docs";
  try {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    fireEvent.click(screen.getByRole("combobox", { name: "Run workspace" }));
    expect(screen.queryByRole("option", { name: "New worktree each run" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });

    fireEvent.click(screen.getByRole("combobox", { name: "Automation trigger" }));
    expect(screen.queryByRole("option", { name: "GitHub issues" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });

    expect(await screen.findByRole("combobox", { name: "Session" })).toBeTruthy();
  } finally {
    prefs.lastProject = "/repo";
  }
});

async function pick(title: string, name: string) {
  const role = title === "Agent" ? "menuitem" : "menuitemradio";
  // Agent, model and effort are sections of the one shared picker (P8); the permission mode keeps its own pill.
  if (title === "Agent" || title === "Model" || title === "Effort") {
    fireEvent.click(within(await openPickerSection(title)).getByRole(role, { name }));
    return;
  }
  fireEvent.click(screen.getByTitle(title));
  fireEvent.click(await screen.findByRole(role, { name }));
}

describe("automation launch controls", () => {
  async function edit() {
    const view = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("automation-editor-canvas");
    return view;
  }

  it.each([false, true])("seeds a discovered agent without clearing the draft (models arrive later: %s)", async (lateModels) => {
    discovery.harnesses = [];
    prefs.lastModel = { claude: "claude-sonnet-4-6" };
    if (lateModels) catalog.models = [];
    const view = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Draft before discovery" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Keep this prompt." } });
    await pick("Permissions", "Ask every time");
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);

    // Only one installed agent: there is no other agent to switch through.
    discovery.harnesses = [structuredClone(initialHarnesses[0])];
    view.rerender(<AutomationsView />);
    if (lateModels) {
      catalog.models = structuredClone(initialModels);
      view.rerender(<AutomationsView />);
    }
    expect(screen.getByTitle("Agent").textContent).toContain("Claude Code");
    expect(screen.getByTitle("Model").textContent).toBe("Sonnet 4.6");
    expect(screen.getByTitle("Permissions").textContent).toBe("Ask every time");
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Draft before discovery");
    expect((screen.getByRole("textbox", { name: "Instructions" }) as HTMLTextAreaElement).value).toBe("Keep this prompt.");
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createAutomation).toHaveBeenCalledWith(expect.objectContaining({
      name: "Draft before discovery", prompt: "Keep this prompt.", harness: "claude",
      model: "claude-sonnet-4-6", effort: null, mode: "manual",
    })));
    expect(setPrefs).not.toHaveBeenCalled();
  });

  it("uses a valid saved preference when models arrive after opening a new draft", async () => {
    prefs.lastModel = { claude: "claude-sonnet-4-6" };
    catalog.models = [];
    const view = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Unsaved draft" } });
    catalog.models = structuredClone(initialModels);
    view.rerender(<AutomationsView />);
    expect(screen.getByTitle("Model").textContent).toBe("Sonnet 4.6");
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Unsaved draft");
    expect(setPrefs).not.toHaveBeenCalled();
  });

  it("keeps the draft when a refresh removes its model", async () => {
    const view = await edit();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Unsaved draft" } });
    catalog.models = catalog.models.filter((m) => m.id !== "sonnet");
    view.rerender(<AutomationsView />);
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Unsaved draft");
    expect(screen.getByTitle("Model").textContent).toBe("Unavailable: sonnet");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("refreshes grouped, annotated models without resetting the edit and saves Default effort", async () => {
    await edit();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Changed audit" } });
    const modelMenu = await openPickerSection("Model");
    expect(refreshModels).toHaveBeenCalledOnce();
    expect(within(modelMenu).getByRole("menuitemradio", { name: "Sonnetlatest" })).toBeTruthy();
    fireEvent.click(within(modelMenu).getByRole("menuitemradio", { name: "Sonnet 4.6" }));
    await pick("Effort", "High");
    await pick("Effort", "Default");
    await pick("Permissions", "Full access");
    expect(screen.getByRole("note", { name: "Full access warning" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenCalledWith("automation-1", expect.objectContaining({
      name: "Changed audit", model: "claude-sonnet-4-6", effort: null, mode: "bypassPermissions",
    })));
    expect(setPrefs).not.toHaveBeenCalled();
    expect(prefs.lastMode).toBe("auto");
  });

  it.each(["retired-model", "gpt-6-astra"])("flags saved unavailable model %s until explicitly replaced", async (model) => {
    automationStore.automations[0].model = model;
    await edit();
    expect(screen.getByTitle("Model").textContent).toBe(`Unavailable: ${model}`);
    expect(screen.getByRole("alert").textContent).toContain("Model no longer available");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await pick("Model", "Sonnetlatest");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenCalledWith("automation-1", expect.objectContaining({ model: "sonnet" })));
  });

  it("validates retired preferences for a new automation and resets model and effort on agent switch", async () => {
    prefs.lastModel = { claude: "retired", codex: "sonnet" };
    prefs.lastEffort = { codex: "max" };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    expect(screen.getByTitle("Model").textContent).toContain("Sonnet");
    await pick("Effort", "High");
    await pick("Agent", "Codex");
    expect(screen.getByTitle("Model").textContent).toBe("GPT-6 Astra");
    expect(screen.getByTitle("Effort").textContent).toBe("Default");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Codex audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Audit" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createAutomation).toHaveBeenCalledWith(expect.objectContaining({
      harness: "codex", model: "gpt-6-astra", effort: null, mode: "bypassPermissions",
    })));
    expect(setPrefs).not.toHaveBeenCalled();
    expect(prefs.lastModel).toEqual({ claude: "retired", codex: "sonnet" });
  });
});

describe("archiving a run when it completes", () => {
  const archive = () => screen.getByRole("switch", { name: "Archive each run when it completes" });
  const keepLatest = () => screen.queryByRole("switch", { name: "Keep the latest run visible" });

  it("is on for a new automation and saves with it", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    openMoreOptions();
    expect(archive().getAttribute("aria-checked")).toBe("true");
    expect(keepLatest()?.getAttribute("aria-checked")).toBe("false");

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Run the nightly audit." } });
    fireEvent.click(keepLatest()!);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { name: "Nightly audit" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ archiveOnComplete: true, keepLatestRunVisible: true }));
  });

  it("leaves an existing automation as it was until the switch is turned on", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("automation-editor-canvas");
    openMoreOptions();
    expect(archive().getAttribute("aria-checked")).toBe("false");
    expect(keepLatest()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("region", { name: "Automation runs" });
    expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ archiveOnComplete: false, keepLatestRunVisible: false }));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("automation-editor-canvas");
    openMoreOptions();
    fireEvent.click(archive());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("region", { name: "Automation runs" });
    expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ archiveOnComplete: true }));
  });

  it("keeps the switches through Disable and Enable in the list", async () => {
    automationStore.automations[0] = { ...automationStore.automations[0], archiveOnComplete: true, keepLatestRunVisible: true };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    fireEvent.click(screen.getByRole("switch", { name: "Disable automation" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ enabled: false, archiveOnComplete: true, keepLatestRunVisible: true })));
  });

  it("says there is nothing to archive when every run reuses one session", async () => {
    automationStore.automations[0] = { ...automationStore.automations[0], workspace: "session", sessionId: "session-7", reuseSession: true, archiveOnComplete: true };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("automation-editor-canvas");
    openMoreOptions();
    expect(screen.queryByRole("switch", { name: "Archive each run when it completes" })).toBeNull();
    expect(screen.getByText(/nothing to archive/)).toBeTruthy();
  });

  it("lists an archived run in the history and opens its session", async () => {
    sessionList.archived = true;
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    expect(await screen.findByText("Archived")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(selectSession).toHaveBeenCalledWith("session-7");
  });

  it("marks no run archived while its session is in the sidebar", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    await screen.findByRole("region", { name: "Automation runs" });
    expect(screen.queryByText("Archived")).toBeNull();
  });
});

describe("event trigger sources", () => {
  it("saves a GitHub pull request trigger from the picker and shows its pull request in the run history", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    fireEvent.click(screen.getByRole("combobox", { name: "Automation trigger" }));
    expect(screen.getByRole("option", { name: "Linear issue" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "GitHub pull request" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Repository" }), { target: { value: "acme/widgets" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Review pushes" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Review #{{number}}." } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { name: "Review pushes" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      issueTrigger: null,
      workspace: "newWorktree",
      pipeline: { autoMerge: false, resolveConflicts: false },
      eventTrigger: expect.objectContaining({ source: expect.objectContaining({ kind: "githubPullRequest", repo: "acme/widgets", events: ["opened", "pushed"] }) }),
    }));
    expect(screen.getByText("GitHub pull requests in acme/widgets: opened, new commits pushed, checked every 5 min")).toBeTruthy();
  });

  it("keeps Autopilot off by default for a GitHub pull request trigger even when the project enables Autopilot for all sessions", async () => {
    const original = sessionProjects[0]!;
    sessionProjects[0] = { ...original, issuePipeline: { enabled: true, autoMerge: true, resolveConflicts: true } } as typeof original;
    try {
      render(<AutomationsView />);
      fireEvent.click(screen.getByRole("button", { name: "New automation" }));
      await screen.findByTestId("automation-editor-canvas");
      pickCombo("Automation trigger", "GitHub pull request");
      fireEvent.change(screen.getByRole("textbox", { name: "Repository" }), { target: { value: "acme/widgets" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "PR Review" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Review #{{number}}." } });
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await screen.findByRole("heading", { name: "PR Review" });
      expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
        pipeline: { autoMerge: false, resolveConflicts: false },
      }));
    } finally {
      sessionProjects[0] = original;
    }
  });

  it("preserves Trial mode when creating or editing a GitHub pull request automation on a Trial project", async () => {
    const original = sessionProjects[0]!;
    sessionProjects[0] = {
      ...original,
      issuePipeline: { enabled: true, trial: true, trialSessions: "all" },
    } as typeof original;
    try {
      // Existing PR automation saved with trial: true keeps trial: true on edit/save.
      const eventTrigger = {
        source: { kind: "githubPullRequest" as const, repo: "acme/widgets", events: ["opened" as const], base: null, author: null, labels: [], draft: null, fromForks: false },
        pollIntervalMinutes: 5,
        maxRunsPerTick: 3,
      };
      automationStore.automations = automationStore.automations.map((value) =>
        value.id === "automation-1"
          ? { ...value, workspace: "newWorktree", eventTrigger, pipeline: { autoMerge: false, resolveConflicts: true, trial: true } }
          : value,
      );
      render(<AutomationsView />);
      fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      await screen.findByTestId("automation-editor-canvas");
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith(
        "automation-1",
        expect.objectContaining({ pipeline: expect.objectContaining({ autoMerge: false, resolveConflicts: true, trial: true }) }),
      ));
    } finally {
      sessionProjects[0] = original;
    }
  });

  it("keeps the event trigger when the automation is switched off, and shows the trigger's notice", async () => {
    const eventTrigger = { source: { kind: "githubPullRequest" as const, repo: "acme/widgets", events: ["pushed" as const], base: null, author: null, labels: [], draft: null, fromForks: false }, pollIntervalMinutes: 5, maxRunsPerTick: 3 };
    automationStore.automations = automationStore.automations.map((value) => value.id === "automation-1" ? { ...value, workspace: "newWorktree", eventTrigger } : value);
    automationStore.issueStates = { "automation-1": { automationId: "automation-1", notice: "Stopped waking on pull request #2 after 3 runs in a row with no push from anyone else." } };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    expect(await screen.findByText(/Stopped waking on pull request #2/)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Disable automation" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ enabled: false, eventTrigger })));
  });

  it("sets an issue search's runs a day, empty for the default, and shows its day's hold (PRO-490 review)", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    pickCombo("Automation trigger", "GitHub issues");
    fireEvent.change(screen.getByRole("textbox", { name: "Repository" }), { target: { value: "acme/widgets" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Fix issues" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Fix it." } });
    const field = screen.getByRole("textbox", { name: "Runs a day, at most" });
    fireEvent.change(field, { target: { value: "1.5" } });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { name: "Fix issues" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ issueTrigger: expect.objectContaining({ maxRunsPerDay: 20 }) }));
  });

  it("shows an issue search's notice, as an event trigger's", async () => {
    automationStore.automations = automationStore.automations.map((value) => value.id === "automation-1" ? { ...value, workspace: "newWorktree", issueTrigger: { provider: "github" as const, repo: "acme/widgets", query: "label:bot", pollIntervalMinutes: 5, maxRunsPerTick: 3, runOnExisting: false, report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } } } } as never : value);
    automationStore.issueStates = { "automation-1": { automationId: "automation-1", notice: "Holding what it read until 2026-11-23 10:00 UTC: it started 48 runs in a day, the most this automation starts." } };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    expect(await screen.findByText(/it started 48 runs in a day/)).toBeTruthy();
  });

  it("links a pull request run to its pull request", async () => {
    automationStore.runs = { "automation-1": [run({ trigger: "pullRequest", pullRequest: { number: 12, title: "Add cache", url: "https://github.com/acme/widgets/pull/12", head: "cache", headSha: "abc", base: "main", event: "pushed" } })] };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    fireEvent.click(await screen.findByText("#12 Pushed · Add cache"));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/acme/widgets/pull/12");
  });
});

describe("an automation's first check", () => {
  const firstCheck = () => screen.getByRole("switch", { name: "Run a first check" });
  const openNew = async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Review duty" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Review what is new." } });
    openMoreOptions();
  };
  const trial = (outcome: "nothingNew" | "proceed" | "failed", stdoutTail = "", reason: string | null = null) => ({
    outcome,
    reason,
    result: { exitCode: outcome === "failed" ? 2 : 0, stdoutTail, stderrTail: "", truncated: false, timedOut: false, durationMs: 120 },
  });

  afterEach(() => vi.restoreAllMocks());

  it("is off for a new automation, which saves with no check", async () => {
    await openNew();
    expect(firstCheck().getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("textbox", { name: "Command" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { name: "Review duty" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ precheck: null }));
  });

  it("saves the command and timeout, and needs a command once turned on", async () => {
    await openNew();
    fireEvent.click(firstCheck());
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "gh pr list --json number" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Timeout (seconds)" }), { target: { value: "5000" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("heading", { name: "Review duty" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ precheck: { command: "gh pr list --json number", timeoutSeconds: 300 } }));
  });

  it.each([
    ["nothingNew", "", /Nothing new: the run would end here/],
    ["proceed", "PR #12 needs review", /would go ahead/],
    ["failed", "", /would fail without starting the agent/],
  ] as const)("Try it shows what a %s check printed and what would happen", async (outcome, output, verdict) => {
    const tryPrecheck = vi.spyOn(automationsApi, "tryPrecheck").mockResolvedValue(trial(outcome, output, outcome === "failed" ? "The first check exited with status 2." : null));
    await openNew();
    fireEvent.click(firstCheck());
    fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "./check.sh" } });
    fireEvent.click(screen.getByRole("button", { name: "Try it" }));
    const result = await screen.findByRole("status", { name: "First check result" });
    expect(result.textContent).toMatch(verdict);
    if (output) expect(result.textContent).toContain(output);
    else expect(result.textContent).toContain("It printed nothing.");
    if (outcome === "failed") expect(result.textContent).toContain("exited with status 2");
    expect(tryPrecheck).toHaveBeenCalledWith({ projectPath: "/repo", workspace: "newWorktree", sessionId: null, precheck: { command: "./check.sh", timeoutSeconds: 60 } });
    expect(createAutomation).not.toHaveBeenCalled();
  });

  it("shows no Try it result for a command that changed while it ran", async () => {
    let answer: (value: ReturnType<typeof trial>) => void = () => {};
    vi.spyOn(automationsApi, "tryPrecheck").mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await openNew();
    fireEvent.click(firstCheck());
    fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "./check.sh" } });
    fireEvent.click(screen.getByRole("button", { name: "Try it" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "./other.sh" } });
    answer(trial("proceed", "from the old command"));
    await waitFor(() => expect((screen.getByRole("button", { name: "Try it" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("status", { name: "First check result" })).toBeNull();
    expect(screen.queryByText(/from the old command/)).toBeNull();
  });

  it("lets the timeout field be cleared while typing and restores it on leaving", async () => {
    await openNew();
    fireEvent.click(firstCheck());
    const timeout = screen.getByRole("spinbutton", { name: "Timeout (seconds)" }) as HTMLInputElement;
    fireEvent.change(timeout, { target: { value: "" } });
    expect(timeout.value).toBe("");
    fireEvent.change(timeout, { target: { value: "45" } });
    expect(timeout.value).toBe("45");
    fireEvent.change(timeout, { target: { value: "" } });
    fireEvent.blur(timeout);
    expect(timeout.value).toBe("45");
  });

  it("reads a nothing-new run as such, quietly, with its output one click away", async () => {
    automationStore.runs = { "automation-1": [run({
      status: "skippedPrecheck", sessionId: null, tabId: null, worktreeName: null, finalMessage: null, changedFiles: null, reported: null,
      precheck: { exitCode: 0, stdoutTail: "", stderrTail: "checked 4 PRs", truncated: false, timedOut: false, durationMs: 800 },
    })] };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));
    const status = await screen.findByText("Nothing new");
    expect(status.parentElement?.querySelector(".bg-destructive, .bg-warning")).toBeNull();
    expect(screen.queryByText("Error")).toBeNull();
    expect(screen.getByText(/no session started and no model was called/)).toBeTruthy();
    expect(screen.getByText("checked 4 PRs")).toBeTruthy();
    expect(screen.getByText(/First check · exit 0/)).toBeTruthy();
  });

  it("shows repeat count and failed first-check output on the last run", async () => {
    automationStore.runs = { "automation-1": [run({
      runId: "run-61",
      runNumber: 61,
      status: "failed",
      sessionId: null,
      tabId: null,
      worktreeName: null,
      finalMessage: null,
      changedFiles: null,
      reported: null,
      error: "The first check exited with status 1.",
      repeatCount: 3,
      lastRepeatAt: "2026-12-31T22:22:59.000Z",
      precheck: { exitCode: 1, stdoutTail: "", stderrTail: "error: Your local changes to docs/RELEASING.md would be overwritten", truncated: false, timedOut: false, durationMs: 5100 },
    })] };
    render(<AutomationsView initialAutomationId="automation-1" />);
    const lastRun = await screen.findByTestId("automation-last-run");
    expect(within(lastRun).getByText(/3 times in a row/)).toBeTruthy();
    expect(within(lastRun).getByRole("button", { name: /First check · exit 1/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(lastRun).getByText(/docs\/RELEASING\.md would be overwritten/)).toBeTruthy();
  });

  it("resets first-check fold state when LastRun changes runs and ignores missing or NaN repeatCount", async () => {
    automationStore.runs = { "automation-1": [run({
      runId: "run-60",
      runNumber: 60,
      status: "completed",
      sessionId: "session-60",
      repeatCount: undefined as unknown as number,
      precheck: { exitCode: 0, stdoutTail: "RELEASE_BASE=abc", stderrTail: "", truncated: false, timedOut: false, durationMs: 1200 },
    })] };
    const { rerender } = render(<AutomationsView initialAutomationId="automation-1" />);
    const lastRun = await screen.findByTestId("automation-last-run");
    expect(within(lastRun).queryByText(/times in a row/)).toBeNull();
    expect(within(lastRun).getByRole("button", { name: /First check · exit 0/ }).getAttribute("aria-expanded")).toBe("false");

    // Transition directly from a completed run with precheck to a failed precheck run with no session.
    automationStore.runs = { "automation-1": [run({
      runId: "run-61",
      runNumber: 61,
      status: "failed",
      sessionId: null,
      tabId: null,
      worktreeName: null,
      finalMessage: null,
      error: "The first check exited with status 1.",
      repeatCount: Number.NaN,
      precheck: { exitCode: 1, stdoutTail: "", stderrTail: "dirty tree", truncated: false, timedOut: false, durationMs: 900 },
    })] };
    rerender(<AutomationsView initialAutomationId="automation-1" />);
    expect(within(lastRun).queryByText(/times in a row/)).toBeNull();
    expect(within(lastRun).getByRole("button", { name: /First check · exit 1/ }).getAttribute("aria-expanded")).toBe("true");

    // Transition back to a completed run with precheck: fold must return to closed.
    automationStore.runs = { "automation-1": [run({
      runId: "run-62",
      runNumber: 62,
      status: "completed",
      sessionId: "session-62",
      repeatCount: 1,
      precheck: { exitCode: 0, stdoutTail: "RELEASE_BASE=def", stderrTail: "", truncated: false, timedOut: false, durationMs: 1100 },
    })] };
    rerender(<AutomationsView initialAutomationId="automation-1" />);
    expect(within(lastRun).getByRole("button", { name: /First check · exit 0/ }).getAttribute("aria-expanded")).toBe("false");
  });

  it("handles clearing Starts datetime without RangeError and formats local wall-clock time (U-07)", async () => {
    await openNew();
    const starts = screen.getByLabelText("Starts") as HTMLInputElement;
    expect(starts.value).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(() => fireEvent.change(starts, { target: { value: "" } })).not.toThrow();
    expect(starts.value).toBe("");
    fireEvent.change(starts, { target: { value: "2026-06-15 14:30" } });
    expect(starts.value).toBe("2026-06-15 14:30");
  });

  it("preserves commas and spaces while typing multi-label GitHub report fields (U-08)", async () => {
    await openNew();
    pickCombo("Automation trigger", "GitHub issues");
    const addLabels = screen.getByLabelText("Add labels") as HTMLInputElement;
    const removeLabels = screen.getByLabelText("Remove labels") as HTMLInputElement;
    const failureLabels = screen.getByLabelText("Failure labels") as HTMLInputElement;

    fireEvent.change(addLabels, { target: { value: "bug, " } });
    expect(addLabels.value).toBe("bug, ");
    fireEvent.change(addLabels, { target: { value: "bug, urgent" } });
    expect(addLabels.value).toBe("bug, urgent");

    fireEvent.change(removeLabels, { target: { value: "triage, " } });
    expect(removeLabels.value).toBe("triage, ");
    fireEvent.change(failureLabels, { target: { value: "failed, needs-review" } });
    expect(failureLabels.value).toBe("failed, needs-review");
  });
});

describe("Automations UX parity, validation & keyboard ergonomics", () => {
  it("offers an account when signed out, and nothing of it when signed in", () => {
    const { rerender } = render(<AutomationsView />);
    fireEvent.click(within(screen.getByTestId("automations-connect-banner")).getByRole("button", { name: "Connect an account" }));
    expect(signInMock).toHaveBeenCalledTimes(1);

    accountState.status = { state: "signed-in", identity: null, expiresAt: null, lastError: null, context: null, organizations: [] };
    rerender(<AutomationsView />);
    expect(screen.queryByTestId("automations-connect-banner")).toBeNull();
  });

  it("opens the form filled in from a sentence that says when", async () => {
    render(<AutomationsView />);
    const field = screen.getByRole("textbox", { name: "What should run by itself, and when?" });
    fireEvent.change(field, { target: { value: "Every weekday at 7, summarize yesterday's commits" } });
    expect(screen.getByText("Weekdays at 07:00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check and turn on" }));

    await screen.findByTestId("automation-editor-canvas");
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Summarize yesterday's commits");
    expect((screen.getByRole("textbox", { name: "Instructions" }) as HTMLTextAreaElement).value).toBe("Summarize yesterday's commits");
    expect(openNewSessionWithPrompt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createAutomation).toHaveBeenCalledWith(expect.objectContaining({
      projectPath: "/repo",
      harness: "claude",
      issueTrigger: null,
      schedule: expect.objectContaining({ kind: "preset", preset: "weekdays", hour: 7, minute: 0 }),
    })));
  });

  it("hands every other sentence to a chat, word for word, and nothing without one", () => {
    render(<AutomationsView />);
    expect((screen.getByRole("button", { name: "Set up in chat" }) as HTMLButtonElement).disabled).toBe(true);
    const field = screen.getByRole("textbox", { name: "What should run by itself, and when?" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(openNewSessionWithPrompt).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: "Review every pull request when it is opened" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(openNewSessionWithPrompt).toHaveBeenCalledTimes(1);
    expect(openNewSessionWithPrompt.mock.calls[0]![0]).toContain("Review every pull request when it is opened");

    // One that says when may still be talked through.
    fireEvent.change(field, { target: { value: "Every day check the build" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask an agent instead" }));
    expect(openNewSessionWithPrompt).toHaveBeenCalledTimes(2);
  });

  const many = (count: number) => Array.from({ length: count }, (_, index) => automation(`filler-${index}`, `Filler ${index}`));
  const filter = async (option: string) => {
    fireEvent.keyDown(screen.getByRole("button", { name: "Filter" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  };

  it("searches and narrows a long list, shows what narrows it, and clears it", async () => {
    automationStore.automations = [
      automation("automation-1", "Dependency audit"),
      { ...automation("automation-2", "Paused digest"), enabled: false, projectPath: "/docs" },
      {
        ...automation("automation-3", "PR review bot"),
        eventTrigger: {
          source: { kind: "githubPullRequest", repo: "acme/widgets", events: ["opened"], base: null, author: null, labels: [], draft: null, fromForks: false },
          pollIntervalMinutes: 10,
          maxRunsPerTick: 2,
        },
      },
      ...many(6),
    ];
    render(<AutomationsView />);

    await filter("Only off");
    expect(screen.getByText("Paused digest")).toBeTruthy();
    expect(screen.queryByText("Dependency audit")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove filter: Only off" }));

    await filter("Pull requests");
    expect(screen.getByText("PR review bot")).toBeTruthy();
    expect(screen.queryByText("Dependency audit")).toBeNull();

    const search = screen.getByRole("searchbox", { name: "Search automations" });
    expectNoAutocorrect(search);
    fireEvent.change(search, { target: { value: "nonexistent-query" } });
    expect(screen.getByText("No automation is like that.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    for (const name of ["Dependency audit", "Paused digest", "PR review bot"]) expect(screen.getByText(name)).toBeTruthy();
  });

  it("leaves the search out of a short list", () => {
    render(<AutomationsView />);
    expect(screen.queryByRole("searchbox", { name: "Search automations" })).toBeNull();
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(document.body);
  });

  it("preserves pipeline metadata on list toggle, surfaces poll errors on cards, and formats Windows basenames", async () => {
    const pipeline = { resolveConflicts: true, mergeWhenGreen: false };
    automationStore.automations = [
      { ...automation("automation-1", "Dependency audit"), pipeline: pipeline as never },
      { ...automation("automation-win", "Windows repo job"), projectPath: "C:\\Users\\Dev\\win-workbench" },
    ];
    automationStore.issueStates = {
      "automation-1": { automationId: "automation-1", lastPollError: "GitHub API rate limit exceeded" },
    };
    render(<AutomationsView />);

    expect(screen.getByText(/ · win-workbench$/)).toBeTruthy();
    expect(screen.getByText("GitHub API rate limit exceeded")).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Dependency audit" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Pause" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({
      enabled: false,
      pipeline,
    })));
  });

  it("syncs selectedId when initialAutomationId changes and returns to list on Escape", async () => {
    const view = render(<AutomationsView initialAutomationId="automation-1" />);
    expect(await screen.findByRole("heading", { name: "Dependency audit" })).toBeTruthy();

    view.rerender(<AutomationsView initialAutomationId="automation-2" />);
    expect(await screen.findByRole("heading", { name: "Release notes" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(await screen.findByRole("heading", { name: "Automations" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Automation runs" })).toBeNull();
  });

  it("opens an earlier run in place, narrows them, and says what a run used", async () => {
    automationStore.runs = {
      "automation-1": [
        run({ runId: "r-last", runNumber: 20, status: "completed", finalMessage: "Newest output" }),
        run({ runId: "r-ok", runNumber: 10, status: "completed", finalMessage: "Summary output", usage: { model: "sonnet", inputTokens: 1200, outputTokens: 340 } }),
        run({ runId: "r-fail", runNumber: 9, status: "failed", finalMessage: null, error: "Build exited 1" }),
        ...[8, 7, 6, 5].map((runNumber) => run({ runId: `r-${runNumber}`, runNumber, status: "completed", finalMessage: null })),
      ],
    };
    render(<AutomationsView initialAutomationId="automation-1" />);
    expect(await screen.findByText("Newest output")).toBeTruthy();
    expect(screen.queryByText("Summary output")).toBeNull();

    const tenth = screen.getByRole("button", { name: /^Run 10:/ });
    expect(tenth.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(tenth);
    expect(tenth.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Summary output")).toBeTruthy();
    expect(screen.getByText(/1,200 tokens in · 340 out/)).toBeTruthy();

    // Why one failed stands on its row, before it is opened.
    expect(screen.getByText(/Build exited 1/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Failed" }));
    expect(screen.queryByRole("button", { name: /^Run 10:/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Run 9:/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "In progress" }));
    expect(screen.getByText(/None of the earlier runs is like that/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all runs" }));
    expect(screen.getByRole("button", { name: /^Run 10:/ })).toBeTruthy();
  });

  it("says on a run what to know about its ticket and the other computers that watch it", async () => {
    const note = "TerminalX could not ask whether another computer or cloud machine has this ticket, so it started without knowing.";
    automationStore.runs = { "automation-1": [run({ runId: "r-ok", runNumber: 10, status: "completed", finalMessage: "Summary output", ticketNote: note })] };
    render(<AutomationsView initialAutomationId="automation-1" />);
    // A note, not a failure: the run went as it should.
    expect((await screen.findByText(note)).className).not.toContain("destructive");
    expect(screen.getByText("Summary output")).toBeTruthy();
  });

  it("validates cron as the scheduler reads it and spells out the days a weekday field means", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Cron days" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Check build" } });
    pickCombo("Repeats", "Custom cron");
    const cronInput = screen.getByRole("textbox", { name: "Five-field cron expression" });
    const create = () => screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;

    // Weekday 0 is not a day to the scheduler (Sunday is 1), so the editor refuses it and says how weekdays count.
    fireEvent.change(cronInput, { target: { value: "0 9 * * 0" } });
    expect(create().disabled).toBe(true);
    expect(screen.getByText(/weekday \(1–7 with Sunday = 1, or SUN–SAT\)/)).toBeTruthy();

    // The days a numeric weekday field means are spelled out.
    fireEvent.change(cronInput, { target: { value: "0 9 * * 1-5" } });
    expect(create().disabled).toBe(false);
    expect(screen.getByText(/Runs only on Sun–Thu\./)).toBeTruthy();

    // A step on an element before the end of the list is valid to the scheduler.
    fireEvent.change(cronInput, { target: { value: "0-10/2,30 * * * *" } });
    expect(create().disabled).toBe(false);
    expect(screen.queryByText(/Runs only on/)).toBeNull();
  });

  it("validates 5-field cron, picks timezone via the timezone popover, supports Cmd/Ctrl+Enter, and guards dirty close", async () => {
    const { chooseInApp } = await import("@/lib/confirm");
    const chooseMock = vi.mocked(chooseInApp);
    chooseMock.mockReset();

    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");

    // Clean close does NOT prompt chooseInApp
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(chooseMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("automation-editor-canvas")).toBeNull();

    // Reopen and validate cron + timezone
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    const canvas = await screen.findByTestId("automation-editor-canvas");

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Cron test" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Check build" } });

    // Switch to Custom cron and enter invalid 3-field cron
    pickCombo("Repeats", "Custom cron");
    const cronInput = screen.getByRole("textbox", { name: "Five-field cron expression" });
    fireEvent.change(cronInput, { target: { value: "* * *" } });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Enter 5 space-separated fields/)).toBeTruthy();

    fireEvent.change(cronInput, { target: { value: "*/15 * * * *" } });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false);

    // Pick UTC timezone via searchable OnyxTimezonePicker
    fireEvent.click(screen.getByRole("combobox", { name: "Timezone" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Search timezones" }), { target: { value: "UTC" } });
    fireEvent.click(screen.getByRole("option", { name: "UTC" }));

    // Dirty cancel prompts 3-action chooseInApp; keeping editing keeps canvas open
    chooseMock.mockResolvedValueOnce("cancel");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(chooseMock).toHaveBeenCalledTimes(1));
    expect(chooseMock).toHaveBeenCalledWith(expect.objectContaining({
      alternative: "Save as draft",
      action: "Discard",
      cancel: "Keep editing",
    }));
    expect(screen.getByTestId("automation-editor-canvas")).toBeTruthy();

    // Ctrl+Enter submits the valid form
    fireEvent.keyDown(canvas, { key: "Enter", ctrlKey: true });
    expect(await screen.findByRole("heading", { name: "Cron test" })).toBeTruthy();
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "Cron test",
      schedule: expect.objectContaining({ kind: "cron", cron: "*/15 * * * *", timezone: "UTC" }),
    }));
  });

  it("saves on Ctrl+Enter with the focus on the page, as a dropdown closed with the mouse leaves it", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Page focus" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Check build" } });
    (document.activeElement as HTMLElement | null)?.blur();

    // An open menu keeps the key.
    createAutomation.mockClear();
    fireEvent.click(screen.getByRole("combobox", { name: "Repeats" }));
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    fireEvent.click(screen.getByRole("option", { name: "Custom cron" }));
    expect(createAutomation).not.toHaveBeenCalled();

    // So does a field elsewhere on the page.
    const elsewhere = document.body.appendChild(document.createElement("textarea"));
    onTestFinished(() => elsewhere.remove());
    fireEvent.keyDown(elsewhere, { key: "Enter", ctrlKey: true });
    await act(async () => {});
    expect(createAutomation).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(createAutomation).toHaveBeenCalledTimes(1));
    expect(createAutomation).toHaveBeenCalledWith(expect.objectContaining({ name: "Page focus" }));
  });

  it("waits for the check when Create is pressed at once, and says what is missing instead of failing", async () => {
    let answer!: (report: { ready: boolean; items: { id: string; standing: "missing"; text: string }[] }) => void;
    const readiness = vi.spyOn(automationsApi, "readiness").mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    onTestFinished(() => readiness.mockRestore());
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Too soon" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Check build" } });
    createAutomation.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(readiness).toHaveBeenCalledTimes(1));
    expect(createAutomation).not.toHaveBeenCalled();

    await act(async () => answer({ ready: false, items: [{ id: "agent", standing: "missing", text: "Claude Code is not signed in." }] }));
    expect(screen.getByTestId("automation-editor-error").textContent).toMatch(/is not ready for this yet/);
    expect(screen.getByText("Claude Code is not signed in.")).toBeTruthy();
    expect(createAutomation).not.toHaveBeenCalled();

    // Known now, so the next press saves it switched off, as the note says.
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createAutomation).toHaveBeenCalledWith(expect.objectContaining({ name: "Too soon", enabled: false })));
    expect(readiness).toHaveBeenCalledTimes(1);
  });

  it("says that nobody trusted the project, and leads to a session where the agent asks", async () => {
    const text = "Nobody has said here that Claude Code may trust this project.";
    const readiness = vi.spyOn(automationsApi, "readiness").mockResolvedValue({ ready: true, items: [{ id: "trust", standing: "advice", text }] });
    onTestFinished(() => readiness.mockRestore());
    openNewSessionWithPrompt.mockClear();
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    expect(await screen.findByText(text)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start a session there" }));
    await waitFor(() => expect(openNewSessionWithPrompt).toHaveBeenCalledWith(expect.any(String), { projectPath: "/repo" }));
    expect(screen.queryByTestId("automation-editor-canvas")).toBeNull();
  });

  it("says a refusal without the code it starts with", async () => {
    const readiness = vi.spyOn(automationsApi, "readiness").mockResolvedValue({ ready: true, items: [] });
    onTestFinished(() => readiness.mockRestore());
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Refused" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Check build" } });
    createAutomation.mockRejectedValueOnce("internal: It cannot be switched on yet.");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect((await screen.findByTestId("automation-editor-error")).textContent).toBe("It cannot be switched on yet.");
  });

  it("saves incomplete new automations as drafts, reopens them, and clears the draft on create", async () => {
    window.localStorage.clear();
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");

    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Review PRs every morning" } });
    fireEvent.click(screen.getByTestId("automation-save-draft"));

    expect(screen.queryByTestId("automation-editor-canvas")).toBeNull();
    expect(await screen.findByTestId("automation-drafts-section")).toBeTruthy();
    expect(screen.getByText("Untitled draft")).toBeTruthy();

    // Reopen draft with saved prompt prefilled
    fireEvent.click(screen.getByText("Untitled draft"));
    await screen.findByTestId("automation-editor-canvas");
    expect((screen.getByRole("textbox", { name: "Instructions" }) as HTMLTextAreaElement).value).toBe("Review PRs every morning");

    // Fill name and create automation -> clears draft
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "PR reviewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("heading", { name: "PR reviewer" })).toBeTruthy();
    expect(window.localStorage.getItem("terminalx.automationDrafts.v1")).toBe("[]");
  });

  it("avoids dangling 'Next' or redundant 'Schedule' subtitle when schedule timing is absent", async () => {
    const enabledFallback: Automation = {
      ...automation("automation-missing-next", "Nightly sweep"),
      enabled: true,
      nextRunAt: "",
      schedule: { kind: "preset", preset: "unknown" as never, hour: 9, minute: 0, weekdays: [], timezone: "UTC", dtstart: "" },
    };
    const pausedFallback: Automation = {
      ...automation("automation-paused-next", "Paused sweep"),
      enabled: false,
      nextRunAt: "invalid-date",
      schedule: { kind: "preset", preset: "daily", hour: 8, minute: 30, weekdays: [], timezone: "UTC", dtstart: "" },
    };
    const pausedWithFutureNext: Automation = {
      ...automation("automation-paused-future", "Paused future sweep"),
      enabled: false,
      nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
      schedule: { kind: "preset", preset: "daily", hour: 10, minute: 0, weekdays: [], timezone: "UTC", dtstart: "" },
    };
    automationStore.automations = [enabledFallback, pausedFallback, pausedWithFutureNext];
    automationStore.runs = {};

    render(<AutomationsView />);

    const enabledCard = document.querySelector<HTMLElement>('[data-automation-card="automation-missing-next"]')!;
    expect(within(enabledCard).getAllByText("Scheduled").length).toBeGreaterThanOrEqual(1);
    expect(enabledCard.textContent).not.toMatch(/\bNext\b/);

    const pausedCard = document.querySelector<HTMLElement>('[data-automation-card="automation-paused-next"]')!;
    expect(pausedCard.textContent).not.toMatch(/\bNext\b/);
    expect(within(pausedCard).getByText(/^Daily at 08:30 · /)).toBeTruthy();

    // Even when a paused scheduled automation still carries a stale future nextRunAt, it shows Paused (never "Next in ...").
    const pausedFutureCard = document.querySelector<HTMLElement>('[data-automation-card="automation-paused-future"]')!;
    expect(pausedFutureCard.textContent).not.toMatch(/\bNext\b/);
    expect(within(pausedFutureCard).getAllByText("Paused").length).toBeGreaterThanOrEqual(1);

    // Detail view omits ", next ()" when nextRunAt is empty/invalid.
    fireEvent.click(screen.getByRole("button", { name: "Nightly sweep" }));
    expect(await screen.findByRole("heading", { name: "Nightly sweep" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(", next");
    expect(document.body.textContent).not.toContain("()");

    // Detail view also omits ", next ..." for a paused automation with a stale future nextRunAt.
    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    fireEvent.click(screen.getByRole("button", { name: "Paused future sweep" }));
    expect(await screen.findByRole("heading", { name: "Paused future sweep" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(", next");
  });

  it("supports starter templates, More options Advanced settings (baseRef, grace minutes), and owner/name repo validation", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    openMoreOptions();

    // Starter template fills name, instructions & schedule
    fireEvent.click(screen.getByRole("button", { name: "Weekly dependency digest" }));
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Weekly dependency digest");
    expect((screen.getByRole("textbox", { name: "Instructions" }) as HTMLTextAreaElement).value).toContain("outdated dependencies");

    // Configure baseRef + missedRunGraceMinutes inside More options
    fireEvent.change(screen.getByRole("textbox", { name: "Base branch or ref" }), { target: { value: "origin/main" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Missed run grace (minutes)" }), { target: { value: "120" } });

    // Switch to GitHub issues and verify owner/name repo validation
    pickCombo("Automation trigger", "GitHub issues");
    fireEvent.change(screen.getByRole("textbox", { name: "Repository" }), { target: { value: "invalid-repo" } });
    expect(screen.getByText("Enter repository as owner/name.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);

    // Insert prompt token chip
    fireEvent.click(screen.getByRole("button", { name: "{{number}}" }));
    expect((screen.getByRole("textbox", { name: "Instructions" }) as HTMLTextAreaElement).value).toContain("{{number}}");

    // Switch back to Scheduled and save with baseRef + missedRunGraceMinutes
    pickCombo("Automation trigger", "Scheduled");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("heading", { name: "Weekly dependency digest" })).toBeTruthy();
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      baseRef: "origin/main",
      missedRunGraceMinutes: 120,
    }));
  });

  it("duplicates a local automation from detail view and supports Same conversation each run pill", async () => {
    render(<AutomationsView initialAutomationId="automation-1" />);
    await screen.findByRole("heading", { name: "Dependency audit" });

    fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
    expect(await screen.findByTestId("automation-editor-canvas")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Dependency audit copy");

    // Switch workspace pill directly to "Same conversation each run"
    pickCombo("Run workspace", "Same conversation each run");
    openMoreOptions();
    expect(screen.getByText(/nothing to archive/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "Dependency audit copy",
      workspace: "session",
      reuseSession: true,
    })));
  });

  it("focuses search with '/' unless a menu is open, and clears search on Escape", async () => {
    automationStore.automations = [...automationStore.automations, ...many(7)];
    render(<AutomationsView />);
    const search = screen.getByRole("searchbox", { name: "Search automations" }) as HTMLInputElement;

    fireEvent.keyDown(screen.getByRole("button", { name: "Filter" }), { key: "ArrowDown" });
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).not.toBe(search);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "Dependency" } });
    expect(search.value).toBe("Dependency");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
  });

  it("puts what needs a look first (failed, timed out, a look that failed), with the reason and the way out", async () => {
    automationStore.automations = [
      { ...automation("automation-1", "Healthy nightly"), lastOutcome: "completed" },
      { ...automation("automation-2", "Broken deploy check"), lastOutcome: "failed" },
      { ...automation("automation-3", "Slow soak suite"), lastOutcome: "timedOut" },
      { ...automation("automation-4", "Poll warning watcher"), lastOutcome: "completed" },
      { ...automation("automation-5", "Failed and switched off"), lastOutcome: "failed", enabled: false },
    ];
    automationStore.runs = { "automation-2": [run({ status: "failed", error: "The deploy key expired" })] };
    automationStore.issueStates = {
      "automation-4": { automationId: "automation-4", lastPollError: "Rate limited" },
    };

    render(<AutomationsView />);
    expect(screen.getByText("4 run by themselves. 3 need a look.")).toBeTruthy();
    const names = (list: string) => within(screen.getByRole("list", { name: list })).getAllByTestId("automation-row").map((row) => row.getAttribute("data-automation-card"));
    expect(names("Needs a look").sort()).toEqual(["automation-2", "automation-3", "automation-4"]);
    expect(names("On")).toEqual(["automation-1"]);
    // Switched off, it is dealt with.
    expect(names("Off")).toEqual(["automation-5"]);
    expect(screen.getByText("The deploy key expired")).toBeTruthy();
    expect(screen.getByText("Rate limited")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Run again: Broken deploy check" }));
    await waitFor(() => expect(runAutomationNow).toHaveBeenCalledWith("automation-2"));
  });

  it("offers Stop run in Detail view for an active local run and calls agent.stop(sessionId, tabId)", async () => {
    const stopSpy = vi.spyOn(agent, "stop").mockResolvedValue(undefined);
    automationStore.runs = {
      "automation-1": [
        run({ runId: "run-active", runNumber: 14, status: "running", endedAt: null, sessionId: "session-7", tabId: "tab-7", finalMessage: null }),
      ],
    };

    render(<AutomationsView initialAutomationId="automation-1" />);
    const stopBtn = await screen.findByTestId("stop-active-run");
    expect(stopBtn.textContent).toContain("Stop run");
    fireEvent.click(stopBtn);
    await waitFor(() => expect(stopSpy).toHaveBeenCalledWith("session-7", "tab-7"));
    stopSpy.mockRestore();
  });

  it("says that the automations cannot be read, not that there are none", async () => {
    const before = automationStore.automations;
    automationStore.automations = [];
    Object.assign(automationStore, { error: "automations.json is damaged" });
    try {
      render(<AutomationsView />);
      const notice = screen.getByTestId("automations-unreadable");
      expect(notice.textContent).toContain("cannot be read");
      expect(notice.textContent).toContain("automations.json is damaged");
      expect(screen.queryByTestId("automations-empty-state")).toBeNull();
      const { refreshAutomations } = await import("@/lib/automations");
      vi.mocked(refreshAutomations).mockClear();
      fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(refreshAutomations).toHaveBeenCalledTimes(1));
    } finally {
      Object.assign(automationStore, { error: null });
      automationStore.automations = before;
    }
  });

  it("takes back the message of a run that still waits in a session, and leaves the turn there alone", async () => {
    const stopSpy = vi.spyOn(agent, "stop").mockResolvedValue(undefined);
    const queueSpy = vi.spyOn(agent, "changeHeldQueue").mockResolvedValue({ queued: true, events: [] });
    automationStore.runs = {
      "automation-1": [
        run({ runId: "run-waits", runNumber: 14, status: "pending", endedAt: null, sessionId: "session-7", tabId: "tab-7", finalMessage: null, continued: { item: "held-1" } }),
      ],
    };

    render(<AutomationsView initialAutomationId="automation-1" />);
    fireEvent.click(await screen.findByTestId("stop-active-run"));
    await waitFor(() => expect(queueSpy).toHaveBeenCalledWith("session-7", "tab-7", { type: "delete", id: "held-1" }));
    expect(stopSpy).not.toHaveBeenCalled();
    stopSpy.mockRestore();
    queueSpy.mockRestore();
  });

  it("says what a run that waits in a session waits for", async () => {
    const waits = (paused: boolean) => ({ "automation-1": [run({ runId: "run-waits", runNumber: 14, status: "pending", endedAt: null, sessionId: "session-7", tabId: "tab-7", finalMessage: null, continued: { item: "held-1", paused } })] });
    automationStore.runs = waits(false);
    const { unmount } = render(<AutomationsView initialAutomationId="automation-1" />);
    expect(await screen.findByText("Its message waits in the session until the turn there is over.")).toBeTruthy();
    unmount();
    automationStore.runs = waits(true);
    render(<AutomationsView initialAutomationId="automation-1" />);
    expect(await screen.findByText(/queue, which is paused\. Resume the queue there/)).toBeTruthy();
  });

  it("says in the list why an automation found no agent, and not for a look at tickets that failed", async () => {
    const [first] = automationStore.automations;
    automationStore.automations = [{ ...first, lastOutcome: "skippedUnavailable" }];
    const unavailable = run({ runId: "run-none", runNumber: 14, status: "skippedUnavailable", sessionId: null, error: "The selected agent is not available.", trigger: "scheduled" });
    automationStore.runs = { [first.id]: [unavailable] };
    const { unmount } = render(<AutomationsView />);
    expect(screen.getByText("The selected agent is not available.")).toBeTruthy();
    unmount();
    automationStore.runs = { [first.id]: [{ ...unavailable, trigger: "issue" }] };
    render(<AutomationsView />);
    expect(screen.queryByText("The selected agent is not available.")).toBeNull();
  });

  it("shows and changes every day a weekly automation runs on", async () => {
    render(<AutomationsView />);
    const said = screen.getByRole("textbox", { name: "What should run by itself, and when?" });
    fireEvent.change(said, { target: { value: "On Mondays and Thursdays at 9 look at the build" } });
    fireEvent.keyDown(said, { key: "Enter" });
    await screen.findByTestId("automation-editor-canvas");
    const days = within(screen.getByRole("group", { name: "Days" }));
    const chosen = () => days.getAllByRole("button").filter((day) => day.getAttribute("aria-pressed") === "true").map((day) => day.getAttribute("aria-label"));
    expect(chosen()).toEqual(["Monday", "Thursday"]);
    fireEvent.click(days.getByRole("button", { name: "Tuesday" }));
    fireEvent.click(days.getByRole("button", { name: "Monday" }));
    expect(chosen()).toEqual(["Tuesday", "Thursday"]);
    // The last day stays: a week without one would never run.
    fireEvent.click(days.getByRole("button", { name: "Tuesday" }));
    fireEvent.click(days.getByRole("button", { name: "Thursday" }));
    expect(chosen()).toEqual(["Thursday"]);
  });

  it("speaks only of what it has counted on an organization's page", () => {
    automationStore.automations = [{ ...automation("automation-1", "Healthy nightly"), lastOutcome: "completed" }];
    render(<AutomationsView organizationId="org-1" />);
    expect(screen.queryByText(/Nothing went wrong last time/)).toBeNull();
    expect(screen.getByText(/and paired machines: 1 runs by itself\./)).toBeTruthy();
  });

  it("offers Stop on every run that still goes on, not only the newest", async () => {
    const stopSpy = vi.spyOn(agent, "stop").mockResolvedValue(undefined);
    automationStore.runs = {
      "automation-1": [
        run({ runId: "run-3", runNumber: 3, status: "running", endedAt: null, sessionId: "session-3", tabId: "tab-3", finalMessage: null }),
        run({ runId: "run-2", runNumber: 2, status: "running", endedAt: null, sessionId: "session-2", tabId: "tab-2", finalMessage: null }),
        run({ runId: "run-1", runNumber: 1, status: "completed", sessionId: "session-1", tabId: "tab-1" }),
      ],
    };
    render(<AutomationsView initialAutomationId="automation-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Stop run 2" }));
    await waitFor(() => expect(stopSpy).toHaveBeenCalledWith("session-2", "tab-2"));
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Stop run 1" })).toBeNull();
    stopSpy.mockRestore();
  });

  it("creates and edits an automation using the Every N min / hrs interval preset emitting valid 5-field cron", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");

    pickCombo("Repeats", "Every N min / hrs");
    expect(screen.getByRole("combobox", { name: "Interval" }).getAttribute("data-value")).toBe("15m");
    pickCombo("Interval", "4 hours");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Four-hour health check" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Verify service health." } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await screen.findByRole("heading", { name: "Four-hour health check" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ kind: "cron", cron: "0 */4 * * *" }),
    }));
    expect(screen.getByText(/Every 4 hours/)).toBeTruthy();
  });

  it("configures Run timeout (minutes) with 1..1440 validation and surfaces Timeout metadata in Detail view", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Bounded audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Audit within timeout." } });
    openMoreOptions();

    const timeoutInput = screen.getByTestId("automation-run-timeout") as HTMLInputElement;
    expect(timeoutInput.value).toBe("");

    // Out-of-range timeout blocks Create
    fireEvent.change(timeoutInput, { target: { value: "0" } });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(timeoutInput, { target: { value: "1441" } });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);

    // Valid timeout saves cleanly and appears in Detail view metadata
    fireEvent.change(timeoutInput, { target: { value: "30" } });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await screen.findByRole("heading", { name: "Bounded audit" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ runTimeoutMinutes: 30 }));
    expect(screen.getByTestId("automation-timeout").textContent).toBe("30 minutes");

    // Reopening in Edit populates 30 and allows clearing back to null
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editTimeout = (await screen.findByTestId("automation-run-timeout")) as HTMLInputElement;
    expect(editTimeout.value).toBe("30");
    fireEvent.change(editTimeout, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("region", { name: "Automation runs" });
    expect(updateAutomation).toHaveBeenLastCalledWith("automation-3", expect.objectContaining({ runTimeoutMinutes: null }));
  });

  it("creates a one-time (Once) automation using the app's date and time controls with zero native date/time inputs", async () => {
    // The run date below must stay in the future: a past "Once" is refused (G1).
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
    onTestFinished(() => { vi.useRealTimers(); });
    const { container } = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");

    pickCombo("Repeats", "Once");
    expect(container.querySelectorAll('input[type="date"]').length).toBe(0);
    expect(container.querySelectorAll('input[type="time"]').length).toBe(0);
    expect(container.querySelectorAll("select").length).toBe(0);

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Release cutover" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), { target: { value: "Run release checklist." } });

    const dateInput = screen.getByTestId("automation-once-date") as HTMLInputElement;
    // Invalid calendar date disables Create
    fireEvent.change(dateInput, { target: { value: "2026-02-31" } });
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);

    // Valid date + OnyxTimePicker + UTC timezone saves kind: "once" with exact UTC dtstart
    fireEvent.change(dateInput, { target: { value: "2026-12-15" } });
    pickCombo("Time", "10:30 AM");
    fireEvent.click(screen.getByRole("combobox", { name: "Timezone" }));
    fireEvent.click(screen.getByRole("option", { name: "UTC" }));

    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await screen.findByRole("heading", { name: "Release cutover" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({
        kind: "once",
        timezone: "UTC",
        dtstart: "2026-12-15T10:30:00.000Z",
      }),
    }));
    expect(screen.getByText(/Once · Dec 15, 2026/)).toBeTruthy();
  });

  it("refuses a Once time in the past and asks for a new time when a fired Once is turned back on (G1)", async () => {
    const fired: Automation = {
      ...automation("automation-1", "Dependency audit"),
      enabled: false,
      schedule: { kind: "once", hour: 9, minute: 0, weekdays: [], timezone: "UTC", dtstart: "2020-01-02T09:00:00.000Z" },
      lastRunAt: "2020-01-02T09:00:00Z",
    };
    automationStore.automations[0] = fired;
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "Dependency audit" }));

    // Turning it on does not quietly save a time that has gone: the editor opens to pick a new one.
    fireEvent.click(screen.getByRole("switch", { name: "Enable automation" }));
    await screen.findByTestId("automation-editor-canvas");
    expect(updateAutomation).not.toHaveBeenCalled();
    expect(screen.getByTestId("automation-once-past").textContent).toMatch(/already passed/);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

    // A future date clears it and saves it switched on.
    fireEvent.change(screen.getByTestId("automation-once-date"), { target: { value: "2099-03-04" } });
    expect(screen.queryByTestId("automation-once-past")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({
      enabled: true,
      schedule: expect.objectContaining({ kind: "once", dtstart: expect.stringMatching(/^2099-03-04T/) }),
    })));
  });

  it("says the run timeout is wall-clock time, waiting for an answer included (G2)", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByTestId("automation-editor-canvas");
    openMoreOptions();
    expect(screen.getByTestId("automation-run-timeout-hint").textContent).toMatch(/time it waits for your answer does not count/);
  });

  it("omits resident persona templates under the empty state and keeps them collapsed when automations exist", () => {
    automationStore.automations = [];
    const { unmount } = render(<AutomationsView />);
    expect(screen.getByTestId("automations-empty-state")).toBeTruthy();
    expect(screen.queryByTestId("resident-personas-section")).toBeNull();
    unmount();

    automationStore.automations = [automation("automation-1", "Dependency audit")];
    render(<AutomationsView />);
    expect(screen.getByTestId("resident-personas-section")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Persona templates/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("resident-persona-card")).toBeNull();
  });

  it("includes bot-duty automations in the Approval Queue UI even when bot duties are hidden from the main list", async () => {
    const botDuty: Automation = {
      ...automation("duty-bot-1", "Argus PR Watch"),
      bot: { id: "bot-argus", reportsTo: "terminalx" },
    };
    automationStore.automations = [
      automation("automation-1", "Dependency audit"),
      botDuty,
    ];

    const previousInternals = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    onTestFinished(() => {
      if (previousInternals === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = previousInternals;
      }
    });

    const listedIds: string[] = [];
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback: () => 0,
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === "automation_list_pending_reviews") {
          const automationId = String(args.automationId ?? "");
          listedIds.push(automationId);
          if (automationId === "duty-bot-1") {
            return [
              {
                reviewId: "pr:77",
                subject: "PR #77: Bot duty untrusted event",
                version: "sha-duty-v1",
                record: [["pr:77", "sha-duty-v1"]],
                assessment: {
                  trust: "untrusted",
                  gate: "reviewBeforeSend",
                  requiresReview: true,
                  provenance: {
                    trust: "untrusted",
                    sourceKind: "github_pull_request",
                    actor: "external-contributor",
                    origin: "acme/repo#77",
                    tags: ["taint:untrusted", "origin:github_pull_request", "fork:true"],
                    reason: "Fork pull request requires human approval.",
                  },
                },
                payloadSummary: JSON.stringify({ pr: 77 }),
                queuedAt: "2026-12-21T12:00:00Z",
                eventAt: "2026-12-21T11:59:00Z",
                approved: false,
                approvedAt: null,
              },
            ];
          }
          return [];
        }
        return null;
      },
    };

    render(<AutomationsView />);

    expect(await screen.findByText("PR #77: Bot duty untrusted event")).toBeTruthy();
    expect(screen.getByText("Argus PR Watch")).toBeTruthy();
    expect(listedIds).toContain("duty-bot-1");
  });
  it("shows the tickets a run opened, and keeps them through the whole editor", async () => {
    automationStore.automations = [{ ...automation("a1", "Upkeep of Raccoon"), tickets: { repo: "acme/widgets", labels: ["upkeep"], maxOpen: 3 } }];
    automationStore.runs = { a1: [{ runId: "r1", runNumber: 1, automationId: "a1", trigger: "scheduled", status: "completed", finalMessage: "I looked.", repeatCount: 1, startedAt: "2026-12-21T09:00:00Z", endedAt: "2026-12-21T09:04:00Z", tickets: { opened: [{ identifier: "#12", title: "Dead link in README", url: "https://github.com/acme/widgets/issues/12" }], kept: ["Any token is taken"], note: "2 tickets proposed, 1 opened, 1 there already." } }] };
    updateAutomation.mockResolvedValue(automationStore.automations[0]);
    render(<AutomationsView initialAutomationId="a1" />);
    expect(await screen.findByText("2 tickets proposed, 1 opened, 1 there already.")).toBeTruthy();
    expect(within(screen.getByText(/^Kept from GitHub/).closest('[role="note"]') as HTMLElement).getByText("Any token is taken")).toBeTruthy();
    fireEvent.click(screen.getByText("#12 Dead link in README"));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/acme/widgets/issues/12");

    fireEvent.click(screen.getByRole("button", { name: /^Edit/ }));
    const section = within(screen.getByRole("region", { name: "Tickets" }));
    expect(section.getByDisplayValue("acme/widgets")).toBeTruthy();
    fireEvent.change(section.getByRole("spinbutton"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenCalled());
    expect(updateAutomation.mock.calls[0]![1]).toMatchObject({ tickets: { repo: "acme/widgets", labels: ["upkeep"], maxOpen: 5 }, pipeline: { autoMerge: false, resolveConflicts: false } });
  });

  it("offers the ready-made ones on an empty page and below a list", () => {
    automationStore.automations = [];
    const { unmount } = render(<AutomationsView />);
    expect(screen.getByText("Nothing runs by itself yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Set up: Work on tickets" })).toBeTruthy();
    unmount();
    automationStore.automations = [automation("a1", "Nightly")];
    render(<AutomationsView />);
    const examples = screen.getByRole("button", { name: /^Examples/ });
    expect(examples.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(examples);
    fireEvent.click(screen.getByRole("button", { name: "Set up: Work on tickets" }));
    expect(screen.getByRole("dialog", { name: "Work on tickets" })).toBeTruthy();
  });

  it("sends tickets to the repository of the project that is chosen, and says why a run did not start", async () => {
    const upkeep = { ...automation("a1", "Upkeep"), tickets: { repo: "acme/widgets", labels: ["upkeep"], maxOpen: 1 } };
    automationStore.automations = [upkeep];
    automationStore.runs = { a1: [{ runId: "r1", runNumber: 1, automationId: "a1", trigger: "scheduled", status: "skippedPrecheck", repeatCount: 1, startedAt: "2026-12-21T09:00:00Z", endedAt: "2026-12-21T09:00:02Z", error: "1 ticket is with the label “upkeep” still open, which is the limit. Nothing was looked for." }] };
    render(<AutomationsView initialAutomationId="a1" />);
    expect(screen.queryByText("Error")).toBeNull();
    expect(await screen.findByText(/which is the limit/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Edit/ }));
    pickCombo("Project", "Docs");
    // A folder has no repository, so nothing can be opened there.
    await waitFor(() => expect(screen.queryByRole("region", { name: "Tickets" })).toBeNull());
  });

  it("takes the tickets along to another project's repository, never the last one's", async () => {
    const { issues } = await import("@/lib/api");
    const own = vi.spyOn(issues, "githubRepo").mockImplementation(async (path: string) => (path === "/repo" ? "acme/widgets" : "acme/second"));
    onTestFinished(() => own.mockRestore());
    sessionProjects.push({ path: "/second", name: "Second" });
    onTestFinished(() => void sessionProjects.pop());
    automationStore.automations = [
      { ...automation("a1", "Upkeep"), tickets: { repo: "acme/widgets", labels: ["upkeep", "terminalx"], maxOpen: 1 } },
      { ...automation("a2", "Tickets of Second"), pipeline: { autoMerge: true, resolveConflicts: true }, issueTrigger: { provider: "github", repo: "acme/second", query: "label:terminalx state:open", pollIntervalMinutes: 5, maxRunsPerTick: 3, runOnExisting: false, report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } } } },
    ];
    render(<AutomationsView initialAutomationId="a1" />);
    fireEvent.click(screen.getByRole("button", { name: /^Edit/ }));
    const tickets = () => within(screen.getByRole("region", { name: "Tickets" }));
    expect(tickets().getByDisplayValue("acme/widgets")).toBeTruthy();
    expect(tickets().queryByRole("note")).toBeNull();
    // The first project's repository has been read by now: it must not be taken for the next one's.
    await act(async () => { await own.mock.results[0]!.value; });
    pickCombo("Project", "Second");
    await waitFor(() => expect(tickets().getByDisplayValue("acme/second")).toBeTruthy());
    expect(tickets().queryByDisplayValue("acme/widgets")).toBeNull();
    // Another automation starts on one of its labels there, and merges by itself.
    expect(tickets().getByRole("note").textContent).toContain("“Tickets of Second” starts on these tickets by itself");
    expect(tickets().getByRole("note").textContent).toContain("merged without anybody having asked for it");
  });

});
