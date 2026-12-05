import "@testing-library/dom";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import type { Automation, AutomationRun } from "@/types/automations";

const { automationStore, createAutomation, updateAutomation, runAutomationNow, selectSession, openUrl } = vi.hoisted(() => ({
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
  openUrl: vi.fn(),
}));

vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn(async () => true), chooseInApp: vi.fn(async () => "action") }));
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
vi.mock("@/lib/models", async (original) => ({
  // The pure helpers stay real; only the list and its loading are stubbed.
  ...(await original<typeof import("@/lib/models")>()),
  BYPASS_MODE: "bypassPermissions",
  DEFAULT_AUTOMATION_MODE: "bypassPermissions",
  PERMISSION_MODES: [
    { id: "manual", label: "Ask every time" },
    { id: "auto", label: "Auto" },
    { id: "bypassPermissions", label: "Bypass permissions" },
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
const prefs = vi.hoisted(() => ({ lastProject: "/repo", lastAgent: "claude", lastModel: {} as Record<string, string>, lastMode: "auto", lastEffort: {} as Record<string, string> }));
vi.mock("@/lib/prefs", () => ({
  setPrefs,
  usePrefs: () => prefs,
  getPrefs: () => prefs,
  subscribePrefs: () => () => {},
}));
// The store lists archived sessions too, flagged: only the sidebar filters them out.
const sessionList = vi.hoisted(() => ({ archived: false, status: "completed" }));
vi.mock("@/lib/sessions", () => ({
  selectSession,
  useSessionStore: () => ({
    projects: [{ path: "/repo", name: "Raccoon" }, { path: "/docs", name: "Docs", kind: "folder" }],
    harnesses: discovery.harnesses,
    sessions: [{ id: "session-7", title: "Automation run 7", projectPath: "/repo", archived: sessionList.archived, tabs: [{ id: "tab-7", status: sessionList.status }] }],
  }),
}));

const { AutomationsView } = await import("./AutomationsView");
const { automationsApi } = await import("@/lib/api");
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
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    expect(await screen.findByText("Waiting")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
  });

  it("opens a selected automation in a dedicated run-table view and returns to the list", async () => {
    render(<AutomationsView />);

    expect(screen.queryByRole("table", { name: "Automation runs" })).toBeNull();
    expect(screen.getByText("Raccoon")).toBeTruthy();
    expect(screen.getByText("Docs")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));

    expect(await screen.findByRole("table", { name: "Automation runs" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Run" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Trigger or issue" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Status" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Timing" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Worktree or session" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Result or PR" })).toBeTruthy();
    expect(screen.queryByText("Release notes")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back to automations" }));
    expect(screen.getByText("Release notes")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Automation runs" })).toBeNull();
  });

  it("keeps every run status and expanded run actions available from the table", async () => {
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
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));

    for (const label of ["Starting", "Running", "Completed", "Failed", "Cancelled", "Timed out", "Nothing new", "Missed", "Unavailable"]) {
      expect(await screen.findByText(label)).toBeTruthy();
    }

    fireEvent.click(screen.getByRole("button", { name: "Expand run 1" }));
    expect(screen.getByText("Expanded output")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open run session" }));
    expect(selectSession).toHaveBeenCalledWith("session-7");
    fireEvent.click(screen.getByRole("button", { name: "Open PR" }));
    expect(openUrl).toHaveBeenCalledWith("https://example.test/pr/7");
    fireEvent.click(screen.getByRole("button", { name: /#69/ }));
    expect(openUrl).toHaveBeenCalledWith("https://example.test/issues/69");
  });

  it("opens 24px-radius create and edit automation modals with predictable cancel navigation", async () => {
    render(<AutomationsView />);

    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    expect(await screen.findByRole("heading", { name: "New automation" })).toBeTruthy();
    const createDialog = screen.getByRole("dialog");
    expect(createDialog.className).toContain("rounded-[24px]");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: /Dependency audit/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByRole("heading", { name: "Edit automation" })).toBeTruthy();
    const editDialog = screen.getByRole("dialog");
    expect(editDialog.className).toContain("rounded-[24px]");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("table", { name: "Automation runs" })).toBeTruthy();
  });

  it("returns to the saved automation detail after create and edit", async () => {
    render(<AutomationsView />);

    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Run the nightly audit." } });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));

    expect(await screen.findByRole("heading", { name: "Nightly audit" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "Automation runs" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly repository audit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("heading", { name: "Nightly repository audit" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to automations" })).toBeTruthy();
  });
});

describe("automation permission mode", () => {
  const permissions = () => screen.getByTitle("Permissions");
  const trigger = (name: string) => screen.getByRole("radio", { name });
  const bypassWarning = () => screen.queryByRole("note", { name: "Bypass permissions warning" });

  it.each(["auto", "manual"])("defaults a new scheduled automation to Bypass permissions when the interactive-session mode is %s", async (lastMode) => {
    prefs.lastMode = lastMode;
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });

    expect(permissions().textContent).toBe("Bypass permissions");
    expect(bypassWarning()).toBeTruthy();
    expect(bypassWarning()!.textContent).toContain("Claude Code stops asking about anything.");

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Run the nightly audit." } });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    await screen.findByRole("heading", { name: "Nightly audit" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "bypassPermissions", issueTrigger: null }));
  });

  it("keeps the chosen mode when the trigger changes in either direction", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });

    // The default survives the switch to GitHub issues (it used to reset to Auto).
    fireEvent.click(trigger("GitHub issues"));
    expect(permissions().textContent).toBe("Bypass permissions");
    expect(bypassWarning()).toBeTruthy();
    expect(screen.getByText(/Issue titles and descriptions can be untrusted/).textContent).toContain("each run uses the Permissions mode chosen above");
    expect(screen.queryByText(/start in Auto permissions/)).toBeNull();

    // An explicit choice survives too, both ways, and the warning follows the mode.
    await pick("Permissions", "Ask every time");
    expect(bypassWarning()).toBeNull();
    fireEvent.click(trigger("Schedule"));
    expect(permissions().textContent).toBe("Ask every time");
    fireEvent.click(trigger("GitHub issues"));
    expect(permissions().textContent).toBe("Ask every time");
    expect(bypassWarning()).toBeNull();

    await pick("Permissions", "Bypass permissions");
    expect(bypassWarning()).toBeTruthy();
    fireEvent.click(trigger("Schedule"));
    expect(permissions().textContent).toBe("Bypass permissions");
  });

  it("preserves an explicitly configured non-bypass mode through edit, disable, re-enable and Run now", async () => {
    automationStore.automations[0] = { ...automationStore.automations[0], mode: "manual" };
    const { rerender } = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));

    // Edit: the saved mode is shown, not the interactive default, and is saved back untouched.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("heading", { name: "Edit automation" });
    expect(permissions().textContent).toBe("Ask every time");
    expect(bypassWarning()).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Dependency audit (manual)" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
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
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("heading", { name: "Edit automation" });
    expect(permissions().textContent).toBe("Bypass permissions");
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
    await screen.findByRole("heading", { name: "New automation" });
    expect(screen.queryByRole("radio", { name: "New worktree per run" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "GitHub issues" })).toBeNull();
    expect(await screen.findByLabelText("Session")).toBeTruthy();
  } finally {
    prefs.lastProject = "/repo";
  }
});

async function pick(title: string, name: string) {
  fireEvent.click(screen.getByTitle(title));
  fireEvent.click(await screen.findByRole(title === "Agent" ? "menuitem" : "menuitemradio", { name }));
}

describe("automation launch controls", () => {
  async function edit() {
    const view = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("heading", { name: "Edit automation" });
    return view;
  }

  it.each([false, true])("seeds a discovered agent without clearing the draft (models arrive later: %s)", async (lateModels) => {
    discovery.harnesses = [];
    prefs.lastModel = { claude: "claude-sonnet-4-6" };
    if (lateModels) catalog.models = [];
    const view = render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Draft before discovery" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Keep this prompt." } });
    await pick("Permissions", "Ask every time");
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(true);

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
    expect((screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement).value).toBe("Keep this prompt.");
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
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
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("refreshes grouped, annotated models without resetting the edit and saves Default effort", async () => {
    await edit();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Changed audit" } });
    fireEvent.click(screen.getByTitle("Model"));
    expect(refreshModels).toHaveBeenCalledOnce();
    expect(await screen.findByText("Pinned version")).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "Sonnetlatest" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Sonnet 4.6" }));
    await pick("Effort", "High");
    await pick("Effort", "Default");
    await pick("Permissions", "Bypass permissions");
    expect(screen.getByRole("note", { name: "Bypass permissions warning" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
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
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    await pick("Model", "Sonnetlatest");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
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
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Audit" } });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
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
    await screen.findByRole("heading", { name: "New automation" });
    expect(archive().getAttribute("aria-checked")).toBe("true");
    expect(keepLatest()?.getAttribute("aria-checked")).toBe("false");

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Nightly audit" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Run the nightly audit." } });
    fireEvent.click(keepLatest()!);
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    await screen.findByRole("heading", { name: "Nightly audit" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ archiveOnComplete: true, keepLatestRunVisible: true }));
  });

  it("leaves an existing automation as it was until the switch is turned on", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("heading", { name: "Edit automation" });
    expect(archive().getAttribute("aria-checked")).toBe("false");
    expect(keepLatest()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("table", { name: "Automation runs" });
    expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ archiveOnComplete: false, keepLatestRunVisible: false }));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("heading", { name: "Edit automation" });
    fireEvent.click(archive());
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("table", { name: "Automation runs" });
    expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ archiveOnComplete: true }));
  });

  it("keeps the switches through Disable and Enable in the list", async () => {
    automationStore.automations[0] = { ...automationStore.automations[0], archiveOnComplete: true, keepLatestRunVisible: true };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    fireEvent.click(screen.getByRole("switch", { name: "Disable automation" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ enabled: false, archiveOnComplete: true, keepLatestRunVisible: true })));
  });

  it("says there is nothing to archive when every run reuses one session", async () => {
    automationStore.automations[0] = { ...automationStore.automations[0], workspace: "session", sessionId: "session-7", reuseSession: true, archiveOnComplete: true };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("heading", { name: "Edit automation" });
    expect(screen.queryByRole("switch", { name: "Archive each run when it completes" })).toBeNull();
    expect(screen.getByText(/nothing to archive/)).toBeTruthy();
  });

  it("lists an archived run in the history and opens its session", async () => {
    sessionList.archived = true;
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    expect(await screen.findByText("Archived")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Expand run 7" }));
    fireEvent.click(screen.getByRole("button", { name: "Open run session" }));
    expect(selectSession).toHaveBeenCalledWith("session-7");
  });

  it("marks no run archived while its session is in the sidebar", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    await screen.findByRole("table", { name: "Automation runs" });
    expect(screen.queryByText("Archived")).toBeNull();
  });
});

describe("event trigger sources", () => {
  it("saves a GitHub pull request trigger from the picker and shows its pull request in the run history", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });
    expect(screen.getByRole("radio", { name: "Linear issue" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "GitHub pull request" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Repository" }), { target: { value: "acme/widgets" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Review pushes" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Review #{{number}}." } });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    await screen.findByRole("heading", { name: "Review pushes" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      issueTrigger: null,
      workspace: "newWorktree",
      eventTrigger: expect.objectContaining({ source: expect.objectContaining({ kind: "githubPullRequest", repo: "acme/widgets", events: ["opened", "pushed"] }) }),
    }));
    expect(screen.getByText("GitHub pull requests in acme/widgets: opened, new commits pushed, checked every 5 min")).toBeTruthy();
  });

  it("keeps the event trigger when the automation is switched off, and shows the trigger's notice", async () => {
    const eventTrigger = { source: { kind: "githubPullRequest" as const, repo: "acme/widgets", events: ["pushed" as const], base: null, author: null, labels: [], draft: null, fromForks: false }, pollIntervalMinutes: 5, maxRunsPerTick: 3 };
    automationStore.automations = automationStore.automations.map((value) => value.id === "automation-1" ? { ...value, workspace: "newWorktree", eventTrigger } : value);
    automationStore.issueStates = { "automation-1": { automationId: "automation-1", notice: "Stopped waking on pull request #2 after 3 runs in a row with no push from anyone else." } };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    expect(await screen.findByText(/Stopped waking on pull request #2/)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Disable automation" }));
    await waitFor(() => expect(updateAutomation).toHaveBeenLastCalledWith("automation-1", expect.objectContaining({ enabled: false, eventTrigger })));
  });

  it("sets an issue search's runs a day, empty for the default, and shows its day's hold (PRO-490 review)", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });
    fireEvent.click(screen.getByRole("radio", { name: "GitHub issues" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Repository" }), { target: { value: "acme/widgets" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Fix issues" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Fix it." } });
    const field = screen.getByRole("textbox", { name: "Runs a day, at most" });
    fireEvent.change(field, { target: { value: "1.5" } });
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    await screen.findByRole("heading", { name: "Fix issues" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ issueTrigger: expect.objectContaining({ maxRunsPerDay: 20 }) }));
  });

  it("shows an issue search's notice, as an event trigger's", async () => {
    automationStore.automations = automationStore.automations.map((value) => value.id === "automation-1" ? { ...value, workspace: "newWorktree", issueTrigger: { provider: "github" as const, repo: "acme/widgets", query: "label:bot", pollIntervalMinutes: 5, maxRunsPerTick: 3, runOnExisting: false, report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } } } } as never : value);
    automationStore.issueStates = { "automation-1": { automationId: "automation-1", notice: "Holding what it read until 2026-11-23 10:00 UTC: it started 48 runs in a day, the most this automation starts." } };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    expect(await screen.findByText(/it started 48 runs in a day/)).toBeTruthy();
  });

  it("links a pull request run to its pull request", async () => {
    automationStore.runs = { "automation-1": [run({ trigger: "pullRequest", pullRequest: { number: 12, title: "Add cache", url: "https://github.com/acme/widgets/pull/12", head: "cache", headSha: "abc", base: "main", event: "pushed" } })] };
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    fireEvent.click(await screen.findByText("Pushed · Add cache"));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/acme/widgets/pull/12");
  });
});

describe("an automation's first check", () => {
  const firstCheck = () => screen.getByRole("switch", { name: "Run a first check" });
  const openNew = async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Review duty" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Review what is new." } });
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
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    await screen.findByRole("heading", { name: "Review duty" });
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ precheck: null }));
  });

  it("saves the command and timeout, and needs a command once turned on", async () => {
    await openNew();
    fireEvent.click(firstCheck());
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "gh pr list --json number" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Timeout (seconds)" }), { target: { value: "5000" } });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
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
    fireEvent.click(screen.getByRole("button", { name: /Dependency audit/ }));
    const status = await screen.findByText("Nothing new");
    expect(status.parentElement?.querySelector(".bg-destructive, .bg-warning")).toBeNull();
    expect(screen.queryByText("Error")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check output" }));
    expect(screen.getByText(/no session started and no model was called/)).toBeTruthy();
    expect(screen.getByText("checked 4 PRs")).toBeTruthy();
    expect(screen.getByText(/First check · exit 0/)).toBeTruthy();
  });

  it("handles clearing Starts datetime-local without RangeError and formats local wall-clock time (U-07)", async () => {
    await openNew();
    const starts = screen.getByLabelText("Starts") as HTMLInputElement;
    expect(starts.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(() => fireEvent.change(starts, { target: { value: "" } })).not.toThrow();
    expect(starts.value).toBe("");
    fireEvent.change(starts, { target: { value: "2026-06-15T14:30" } });
    expect(starts.value).toBe("2026-06-15T14:30");
  });

  it("preserves commas and spaces while typing multi-label GitHub report fields (U-08)", async () => {
    await openNew();
    fireEvent.click(screen.getByRole("radio", { name: "GitHub issues" }));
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
  it("filters automations by search query, status, and trigger kind with a reset empty state", () => {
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
    ];
    render(<AutomationsView />);

    // Status filter: Paused
    fireEvent.click(screen.getByRole("radio", { name: "Paused" }));
    expect(screen.getByText("Paused digest")).toBeTruthy();
    expect(screen.queryByText("Dependency audit")).toBeNull();

    // Status filter back to All + Trigger filter: GitHub PRs
    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Filter automations by trigger" }), { target: { value: "pullRequests" } });
    expect(screen.getByText("PR review bot")).toBeTruthy();
    expect(screen.queryByText("Dependency audit")).toBeNull();

    // Search query yields empty filter state, Clear filters restores all
    const search = screen.getByRole("searchbox", { name: "Search automations" });
    fireEvent.change(search, { target: { value: "nonexistent-query" } });
    expect(screen.getByText("No matching automations")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("Dependency audit")).toBeTruthy();
    expect(screen.getByText("Paused digest")).toBeTruthy();
    expect(screen.getByText("PR review bot")).toBeTruthy();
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

    expect(screen.getByText("win-workbench")).toBeTruthy();
    expect(screen.getByText("GitHub API rate limit exceeded")).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "Pause Dependency audit" }));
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
    expect(screen.queryByRole("table", { name: "Automation runs" })).toBeNull();
  });

  it("expands a run by clicking its table row, filters run history, and displays usage metrics", async () => {
    automationStore.runs = {
      "automation-1": [
        run({ runId: "r-ok", runNumber: 10, status: "completed", finalMessage: "Summary output", usage: { model: "sonnet", inputTokens: 1200, outputTokens: 340 } }),
        run({ runId: "r-fail", runNumber: 11, status: "failed", finalMessage: null, error: "Build exited 1" }),
      ],
    };
    render(<AutomationsView initialAutomationId="automation-1" />);
    await screen.findByRole("table", { name: "Automation runs" });

    // Click row directly to expand
    fireEvent.click(screen.getByText("#10").closest("tr")!);
    expect(screen.getByText("Summary output")).toBeTruthy();
    expect(screen.getByText(/1,200 in/)).toBeTruthy();

    // Filter runs to Errors
    fireEvent.click(screen.getByRole("radio", { name: "Errors" }));
    expect(screen.queryByText("#10")).toBeNull();
    expect(screen.getByText("#11")).toBeTruthy();

    // Filter to In progress (empty) and reset
    fireEvent.click(screen.getByRole("radio", { name: "In progress" }));
    expect(screen.getByText("No runs match the selected status filter.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all runs" }));
    expect(screen.getByText("#10")).toBeTruthy();
  });

  it("validates cron as the scheduler reads it and spells out the days a weekday field means", async () => {
    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Cron days" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Check build" } });
    fireEvent.click(screen.getByRole("radio", { name: "Cron" }));
    const cronInput = screen.getByRole("textbox", { name: "Five-field cron expression" });
    const create = () => screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement;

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

  it("validates 5-field cron & timezone, inserts prompt tokens, supports Cmd/Ctrl+Enter, and guards dirty close", async () => {
    const { confirmInApp } = await import("@/lib/confirm");
    const confirmMock = vi.mocked(confirmInApp);
    confirmMock.mockReset();

    render(<AutomationsView />);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });

    // Clean close does NOT prompt confirmInApp
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirmMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Reopen and validate cron + timezone + zero empty spacers
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    await screen.findByRole("heading", { name: "New automation" });
    const grid = document.querySelector(".automation-editor-grid")!;
    const emptySpacers = [...grid.children].filter((el) => el.tagName === "DIV" && el.children.length === 0 && (el.textContent?.trim() ?? "") === "");
    expect(emptySpacers.length).toBe(0);

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Cron test" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Check build" } });

    // Switch to Cron and enter invalid 3-field cron
    fireEvent.click(screen.getByRole("radio", { name: "Cron" }));
    const cronInput = screen.getByRole("textbox", { name: "Five-field cron expression" });
    fireEvent.change(cronInput, { target: { value: "* * *" } });
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Enter 5 space-separated fields/)).toBeTruthy();

    fireEvent.change(cronInput, { target: { value: "*/15 * * * *" } });
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(false);

    // Invalid timezone blocks save
    const tzInput = screen.getByLabelText("Timezone");
    fireEvent.change(tzInput, { target: { value: "Mars/Olympus" } });
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(tzInput, { target: { value: "UTC" } });
    expect((screen.getByRole("button", { name: "Create automation" }) as HTMLButtonElement).disabled).toBe(false);

    // Dirty cancel prompts confirmInApp; declining keeps modal open
    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Ctrl+Enter submits the valid form
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", ctrlKey: true });
    expect(await screen.findByRole("heading", { name: "Cron test" })).toBeTruthy();
    expect(createAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "Cron test",
      schedule: expect.objectContaining({ kind: "cron", cron: "*/15 * * * *", timezone: "UTC" }),
    }));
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
    expect(within(enabledCard).getByText("Scheduled")).toBeTruthy();
    expect(enabledCard.textContent).not.toMatch(/\bNext\b/);
    // The [Schedule] badge appears once; there is no duplicate "Schedule" subtitle underneath it.
    expect(within(enabledCard).getAllByText("Schedule")).toHaveLength(1);

    const pausedCard = document.querySelector<HTMLElement>('[data-automation-card="automation-paused-next"]')!;
    expect(pausedCard.textContent).not.toMatch(/\bNext\b/);
    expect(within(pausedCard).getByText("Daily at 08:30")).toBeTruthy();

    // Even when a paused scheduled automation still carries a stale future nextRunAt, it shows Paused (never "Next in ...").
    const pausedFutureCard = document.querySelector<HTMLElement>('[data-automation-card="automation-paused-future"]')!;
    expect(pausedFutureCard.textContent).not.toMatch(/\bNext\b/);
    expect(within(pausedFutureCard).getAllByText("Paused").length).toBeGreaterThanOrEqual(1);

    // Detail view omits ", next ()" when nextRunAt is empty/invalid.
    fireEvent.click(screen.getByRole("button", { name: /Nightly sweep/ }));
    expect(await screen.findByRole("heading", { name: "Nightly sweep" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(", next");
    expect(document.body.textContent).not.toContain("()");

    // Detail view also omits ", next ..." for a paused automation with a stale future nextRunAt.
    fireEvent.click(screen.getByRole("button", { name: /Back to automations/i }));
    fireEvent.click(screen.getByRole("button", { name: /Paused future sweep/ }));
    expect(await screen.findByRole("heading", { name: "Paused future sweep" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(", next");
  });

  it("gives the New automation modal an explicit height (never h-fit + container-type collapse)", async () => {
    automationStore.automations = [];
    automationStore.runs = {};
    render(<AutomationsView />);

    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    const modal = await screen.findByTestId("automation-editor-modal");

    expect(modal.className).toContain("h-[min(48rem,calc(100dvh-2.5rem))]");
    expect(modal.className).not.toMatch(/\bh-fit\b/);
    // Keep container-type: inline-size (.automation-workspace) on an inner wrapper, never on the fixed inset-0 dialog.
    expect(modal.classList.contains("automation-workspace")).toBe(false);
    const workspace = modal.querySelector(".automation-workspace");
    expect(workspace).toBeTruthy();
    expect(workspace?.querySelector("header")).toBeTruthy();
    expect(workspace?.querySelector("footer")).toBeTruthy();
    expect(workspace?.querySelector("[data-dialog-scroll-area]")).toBeTruthy();
  });
});
